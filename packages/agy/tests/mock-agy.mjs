#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { setTimeout as delay } from 'node:timers/promises';
import { mcpHttp } from './mcp-http.mjs';
const log = value => { if (process.env.AGY_TEST_LOG) appendFileSync(process.env.AGY_TEST_LOG, JSON.stringify({ pid: process.pid, ...value }) + '\n'); };
log({ kind: 'spawn', args: process.argv.slice(2) });
const sessions = new Map(), pending = new Map(), held = new Map(); let serverId = 0, failedResume;
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
const result = (id, value) => send({ id, result: value });
const update = (sid, value) => send({ method: 'session/update', params: { sessionId: sid, update: value } });
const finish = (id, sid, text = 'Hello from Antigravity') => {
  for (const textPart of [text.slice(0, 7), text.slice(7)]) update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: textPart } });
  result(id, { stopReason: 'end_turn', usage: { inputTokens: 9, outputTokens: 3 } });
};
const mcpHeaders = config => Object.fromEntries(config.headers.map(({ name, value }) => [name, value]));
const mcpStatus = async config => {
  const response = await mcpHttp(config, { body: { id: 1, method: 'ping' } });
  await response.text();
  return response.status;
};
async function request(m) {
  log({ kind: 'request', id: m.id, method: m.method, params: m.params }); const p = m.params ?? {};
  switch (m.method) {
    case 'initialize':
      if (process.env.AGY_TEST_INIT === 'hang') return;
      if (process.env.AGY_TEST_INIT === 'malformed') { process.stdout.write('not json\n'); return; }
      if (process.env.AGY_TEST_INIT === 'wrong-version') return result(m.id, { protocolVersion: 3 });
      return result(m.id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: true } }, agentInfo: { name: 'mock-acp' }, authMethods: [] });
    case 'session/new': {
      if (typeof p.systemPromptAppend !== 'string' || !p.systemPromptAppend) throw new Error('Missing server system prompt');
      if (failedResume) {
        log({ kind: 'failed-resume-at-new', status: await mcpStatus(failedResume) });
        failedResume = undefined;
      }
      if (process.env.AGY_TEST_NEW === 'missing-id') return result(m.id, {});
      const sid = randomUUID(); sessions.set(sid, p);
      const opened = () => result(m.id, { sessionId: sid, models: { availableModels: [] }, modes: { currentModeId: 'default' } });
      if (process.env.AGY_TEST_OPEN_DELAY) return setTimeout(opened, Number(process.env.AGY_TEST_OPEN_DELAY));
      return opened();
    }
    case 'session/resume':
      if (typeof p.systemPromptAppend !== 'string' || !p.systemPromptAppend) throw new Error('Missing resumed server system prompt');
      if (process.env.AGY_TEST_RESUME === 'crash') process.exit(7);
      if (process.env.AGY_TEST_RESUME === 'error') {
        failedResume = p.mcpServers[0];
        log({ kind: 'failed-resume-before-error', status: await mcpStatus(failedResume) });
      }
      if (process.env.AGY_TEST_RESUME === 'error' || (!sessions.has(p.sessionId) && !['ok', 'mismatch'].includes(process.env.AGY_TEST_RESUME))) return send({ id: m.id, error: { code: -32002, message: 'Session missing' } });
      sessions.set(p.sessionId, p);
      const resumed = () => result(m.id, { sessionId: process.env.AGY_TEST_RESUME === 'mismatch' ? 'wrong' : p.sessionId });
      if (process.env.AGY_TEST_OPEN_DELAY) return setTimeout(resumed, Number(process.env.AGY_TEST_OPEN_DELAY));
      return resumed();
    case 'session/set_mode': case 'session/set_model': return result(m.id, {});
    case 'session/cancel':
      if (process.env.AGY_TEST_IGNORE_CANCEL === '1') return;
      for (const [id, sid] of held) if (sid === p.sessionId) { result(id, { stopReason: 'cancelled' }); held.delete(id); }
      for (const [id, request] of pending) if (request.sid === p.sessionId) { result(request.id, { stopReason: 'cancelled' }); pending.delete(id); }
      return;
    case 'session/prompt': {
      const text = p.prompt?.[0]?.text ?? '', sid = p.sessionId;
      update(sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'private thought' } });
      update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'activity', name: 'read_file', title: 'Read project', status: 'in_progress', rawInput: { AbsolutePath: '/work/src/project.ts' } });
      if (text === 'activity copy') {
        await delay(20);
        update(sid, { sessionUpdate: 'tool_call', toolCallId: 'shell', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'TOKEN="fixture secret" echo hello' } });
        await delay(20);
        update(sid, { sessionUpdate: 'tool_call', toolCallId: 'search', title: 'MCP Tool chat_search', status: 'in_progress', rawInput: { server: 'nia-teams', tool: 'chat_search', arguments: { query: 'release notes' } } });
        await delay(20);
        update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'search', title: 'Completed search', status: 'completed' });
      }
      update('foreign-session', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DO NOT PUBLISH' } });
      if (text.includes('crash child')) process.exit(8);
      if (text.includes('oversized')) { update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x'.repeat(481 * 1024) } }); return result(m.id, { stopReason: 'end_turn' }); }
      if (text.includes('supersede first')) { held.set(m.id, sid); return; }
      if (text.includes('supersede second')) {
        for (const [id, heldSid] of held) if (heldSid === sid) {
          send({ id, error: { code: -32000, message: 'Superseded' } }); held.delete(id);
        }
        log({ kind: 'superseded' });
      }
      if (text.includes('hold')) { held.set(m.id, sid); return; }
      if (text.includes('permission')) {
        // Deliberately collide with a client request ID; bidirectional IDs are separate.
        const id = text.includes('numeric permission') ? 1 : String(++serverId);
        pending.set(id, { sid, id: m.id });
        const options = text.includes('no once permission') ? [{ optionId: 'always', kind: 'allow_always', name: 'Always' }] : [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }, { optionId: 'deny', kind: 'reject_once', name: 'Deny' }];
        send({ id, method: 'session/request_permission', params: { sessionId: sid, toolCall: { sessionUpdate: 'tool_call', toolCallId: 'call-'+randomUUID(), name: text.includes('nia permission') ? 'mcp__nia-teams__future_tool' : 'run_command', args: { CommandLine: 'echo HELLO_AGY' }, rawInput: { CommandLine: 'echo HELLO_AGY' }, status: 'pending', kind: 'execute', title: 'echo HELLO_AGY' }, options } });
        return;
      }
      if (text.includes('tools')) {
        const config = sessions.get(sid).mcpServers[0];
        const transport = new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: mcpHeaders(config), redirect: 'error' } });
        const client = new Client({ name: 'agy-mock', version: '1' });
        try {
          await client.connect(transport);
          log({ kind: 'tools', result: await client.listTools() });
          if (text.includes('future tools')) log({ kind: 'future', result: await client.callTool({ name: 'future_tool', arguments: { value: 'new' } }) });
          log({ kind: 'history', result: await client.callTool({ name: 'chat_history', arguments: { limit: 3 } }) });
          const content = text.includes('second-tools') ? 'Second scoped update' : 'ACP interim';
          log({ kind: 'send', result: await client.callTool({ name: 'send_message', arguments: { content } }) });
          if (text.includes('supersede second')) {
            held.set(m.id, sid);
            const wait = setInterval(() => {
              if (!held.has(m.id)) return clearInterval(wait);
              if (existsSync(`${process.env.AGY_TEST_LOG}.release`)) {
                clearInterval(wait); held.delete(m.id); finish(m.id, sid);
              }
            }, 10);
            return;
          }
        } finally { await client.close(); }
        return finish(m.id, sid, 'Internal status only');
      }
      if (text.includes('parallel-A')) return setTimeout(() => finish(m.id, sid, 'Reply A'), 75);
      if (text.includes('parallel-B')) return setTimeout(() => finish(m.id, sid, 'Reply B'), 5);
      return finish(m.id, sid);
    }
    default: return send({ id: m.id, error: { code: -32601, message: 'Unknown method' } });
  }
}
createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  const m = JSON.parse(line);
  if (m.method) void request(m).catch(error => { console.error(error.message); process.exitCode = 1; });
  else {
    log({ kind: 'response', frame: m }); const req = pending.get(m.id);
    if (req) { pending.delete(m.id); finish(req.id, req.sid, m.result?.outcome?.optionId === 'allow' ? 'Allowed' : 'Denied'); }
  }
});
