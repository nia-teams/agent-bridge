#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AskUserResultSchema } from '@factory/droid-sdk/node';

const envelope = { jsonrpc: '2.0', factoryApiVersion: '1.0.0', factoryProtocolVersion: '1.269.0' };
const logPath = process.env.FIXTURE_LOG || join(process.cwd(), 'mock-log.jsonl');
const log = data => appendFileSync(logPath, `${JSON.stringify({ pid: process.pid, ...data })}\n`);
const emit = data => process.stdout.write(`${JSON.stringify({ ...envelope, ...data })}\n`);
const pending = new Map();
let id, config, turnId, settings;

const sessionFile = sid => join(process.cwd(), `mock-session-${sid}.json`);
const notify = notification => emit({ type: 'notification', method: 'droid.session_notification', params: { sessionId: id, notification } });
const complete = (reason = 'completed') => notify({
  type: 'agent_turn_completed',
  turnId,
  reason,
  tokenUsage: { inputTokens: 8, outputTokens: 10, cacheCreationTokens: 2, cacheReadTokens: 5, thinkingTokens: 3 },
});
const request = (method, params) => new Promise((resolve, reject) => {
  const rid = randomUUID();
  pending.set(rid, { resolve, reject });
  emit({ type: 'request', id: rid, method, params });
});

async function callStdioMcp(calls) {
  const server = config.mcpServers?.find(s => s.name === 'nia');
  if (!server || !server.command) throw new Error('Missing stdio nia MCP server config');
  log({ mcp: { name: server.name, command: server.command, hasSocket: Boolean(server.env?.NIA_BRIDGE_MCP_SOCKET) } });
  const child = spawn(server.command, server.args ?? [], {
    env: { ...process.env, ...(server.env ?? {}) },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let nextId = 1;
  const rpc = async (method, params) => {
    const reqId = nextId++;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: reqId, method, params })}\n`);
    const next = await lines.next();
    if (next.done) throw new Error('MCP server closed stdout unexpectedly');
    const parsed = JSON.parse(next.value);
    if (parsed.error) throw new Error(JSON.stringify(parsed.error));
    return parsed.result;
  };
  try {
    await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'mock-droid', version: '1.0.0' } });
    const listed = await rpc('tools/list', {});
    log({ tools: listed });
    const results = [];
    for (const { name, arguments: args } of calls) {
      const result = await rpc('tools/call', { name, arguments: args });
      log({ mcpCall: name, mcpResult: result });
      if (result.isError) throw new Error(JSON.stringify(result));
      results.push(result);
    }
    return { listed: listed.tools.map(t => t.name), results };
  } finally {
    child.stdin.end();
    await exited;
  }
}

async function handlePrompt(text) {
  notify({ type: 'thinking_text_delta', messageId: 'm1', blockIndex: 0, textDelta: 'Planning…' });
  notify({ type: 'thinking_text_complete', messageId: 'm1', blockIndex: 0, durationMs: 10 });
  notify({ type: 'assistant_text_delta', messageId: 'm1', blockIndex: 1, textDelta: 'Droid response: ' });
  notify({ type: 'assistant_text_delta', messageId: 'm1', blockIndex: 1, textDelta: text });
  notify({ type: 'assistant_text_complete', messageId: 'm1', blockIndex: 1 });

  if (text.includes('hold')) return;
  if (text.includes('crash turn')) process.exit(2);

  if (text.includes('activity copy')) {
    notify({ type: 'tool_call', toolUse: { type: 'tool_use', id: 'copy-1', name: 'Read', input: { filePath: '/workspace/readme.md' } } });
    notify({ type: 'tool_result', messageId: 'm1', toolUseId: 'copy-1', content: 'README contents', isError: false });
  }

  if (text.includes('question')) {
    const questions = text.includes('multi-question')
      ? [
          { index: 2, topic: 'Color', question: 'Choose a color', options: ['Blue', 'Red'] },
          { index: 5, topic: 'Task', question: 'Describe the task', options: [] },
        ]
      : [{ index: 1, topic: 'Color', question: 'Choose a color', options: ['Blue', 'Red'] }];
    const result = await request('droid.ask_user', { toolCallId: 'question-tool', questions });
    log({ askResult: AskUserResultSchema.parse(result) });
  }

  if (text.includes('permission') || text.includes('collaboration')) {
    const name = text.includes('collaboration future') ? 'mcp__nia__future_tool'
      : text.includes('collaboration scoped') ? 'send_message'
      : text.includes('collaboration mcp') ? 'mcp__nia__chat_history'
      : text.includes('collaboration') ? 'nia___send_message'
      : text.includes('spoof') ? 'AskUserQuestion'
      : 'Execute';
    const large = text.includes('large-input');
    const input = large ? { command: 'echo', payload: 'x'.repeat(26_000) } : { command: 'echo test' };
    notify({ type: 'tool_call', toolUse: { type: 'tool_use', id: 'exec-1', name, input } });
    const result = await request('droid.request_permission', {
      toolUses: [{
        toolUse: { type: 'tool_use', id: 'exec-1', name, ...(text.includes('scoped') ? { namespace: 'nia' } : {}), input },
        confirmationType: 'exec',
        details: { type: 'exec', fullCommand: 'echo test', command: 'echo test' },
      }],
      options: [{ label: 'Allow once', value: 'proceed_once' }, { label: 'Cancel', value: 'cancel' }],
    });
    log({ permissionResult: result });
    notify({ type: 'tool_result', messageId: 'm1', toolUseId: 'exec-1', content: result.selectedOption, isError: result.selectedOption !== 'proceed_once' });
  }

  if (text.includes('use tools') || text.includes('hosted')) {
    const calls = [{ name: 'read_history', arguments: { limit: 1 } }];
    if (text.includes('deferred')) {
      calls.push({ name: 'nia_search_tools', arguments: { query: 'future' } });
      calls.push({ name: 'nia_call_tool', arguments: { name: 'future_tool', arguments: { value: 'new' } } });
    }
    const mcp = await callStdioMcp(calls);
    log({ mcpSummary: mcp });
  }

  if (text.includes('fail turn')) complete('error');
  else complete('completed');
}

async function handle(frame) {
  log({ frame });
  if (frame.type === 'response') {
    const p = pending.get(frame.id);
    pending.delete(frame.id);
    if (frame.error) p?.reject(new Error(JSON.stringify(frame.error)));
    else p?.resolve(frame.result);
    return;
  }
  const reply = result => emit({ type: 'response', id: frame.id, result });
  switch (frame.method) {
    case 'droid.initialize_session':
      id = randomUUID();
      config = frame.params;
      settings = {
        modelId: config.modelId ?? 'mock-model',
        reasoningEffort: config.reasoningEffort ?? 'medium',
        autonomyLevel: config.autonomyLevel ?? 'medium',
        systemPrompt: config.systemPrompt,
      };
      writeFileSync(sessionFile(id), JSON.stringify(settings));
      reply({ sessionId: id, session: { messages: [] }, settings });
      break;
    case 'droid.load_session':
      id = frame.params.sessionId;
      config = frame.params;
      if (existsSync(join(process.cwd(), 'mock-load-error'))) {
        emit({ type: 'response', id: frame.id, error: { code: -32603, message: 'Load rejected' } });
        break;
      }
      if (!existsSync(sessionFile(id))) {
        emit({ type: 'response', id: frame.id, error: { code: -32004, message: 'Session missing' } });
        break;
      }
      settings = JSON.parse(readFileSync(sessionFile(id), 'utf8'));
      reply({ session: { messages: [] }, settings, cwd: process.cwd() });
      break;
    case 'droid.update_session_settings':
      settings = { ...settings, ...frame.params };
      writeFileSync(sessionFile(id), JSON.stringify(settings));
      reply({});
      break;
    case 'droid.add_user_message':
      turnId = frame.params.messageId;
      reply({});
      void handlePrompt(frame.params.text).catch(error => {
        log({ error: error.stack });
        complete('error');
      });
      break;
    case 'droid.interrupt_session':
      reply({});
      log({ interrupted: true });
      complete('cancelled');
      break;
    case 'droid.close_session':
      reply({});
      break;
    default:
      reply({});
  }
}

log({ started: true, argv: process.argv.slice(2), disableUpdate: process.env.DROID_DISABLE_AUTO_UPDATE });
createInterface({ input: process.stdin }).on('line', line => {
  void handle(JSON.parse(line)).catch(error => {
    log({ error: error.stack });
    process.exitCode = 1;
  });
});
process.on('exit', () => log({ exited: true }));
