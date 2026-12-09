import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, watch, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

assert.deepEqual(process.argv.slice(2), ['acp', '--agent', 'nia']);
let sessionId = randomUUID();
let cwd, mcp, sub, approvedPrompt;
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
const pending = new Map();
const summary = () => join(cwd, 'conversation_summaries.db');
const sql = (file, statement) => execFileSync('sqlite3', [file, statement]);
const text = (sid, value) => send({ method: 'session/update', params: { sessionId: sid,
  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } } } });
const nia = { ServerName: 'nia', ToolName: 'send_message', Arguments: { content: 'hello' } };
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  const reply = result => send({ id: frame.id, result });
  if (frame.method === 'session/new') {
    ({ cwd } = frame.params);
    [mcp] = frame.params.mcpServers;
    const dir = join(cwd, 'conversations');
    mkdirSync(dir, { recursive: true });
    execFileSync('sqlite3', [join(dir, `${sessionId}.db`), 'CREATE TABLE gen_metadata (idx integer, data blob);']);
    reply({ sessionId });
  } else if (frame.method === 'session/resume') {
    sessionId = frame.params.sessionId;
    reply({ sessionId });
  }
  else if (frame.method === 'initialize') reply({});
  else if (frame.method === 'session/prompt') {
    const mode = frame.params.prompt[0].text;
    if (mode.includes('resumed history')) { reply({ stopReason: 'end_turn' }); continue; }
    if (mode === 'hold-root') {
      approvedPrompt = frame.id;
      text(sessionId, 'root prompt running');
      continue;
    }
    if (mode === 'follow-up') {
      if ([...pending.keys()].some(id => id.startsWith('approval-steer-'))) {
        send({ id: frame.id, error: { code: -32000, message: 'Waiting for tool confirmation' } });
      } else {
        text(sessionId, 'follow-up processed');
        reply({ stopReason: 'end_turn' });
        if (approvedPrompt) send({ id: approvedPrompt, result: { stopReason: 'end_turn' } });
        approvedPrompt = undefined;
      }
      continue;
    }
    if (mode === 'background') {
      sub = randomUUID();
      // AGY stores the root conversation ID as protobuf field 6 (36 bytes).
      const parent = Buffer.from(sessionId).toString('hex');
      sql(join(cwd, 'conversations', `${sub}.db`), `CREATE TABLE gen_metadata (idx integer, data blob);
        CREATE TABLE trajectory_metadata_blob (id text, data blob);
        INSERT INTO trajectory_metadata_blob VALUES ('main', x'3224${parent}');`);
      sql(summary(), 'CREATE TABLE conversation_summaries (conversation_id text, status text, not_fully_idle integer, killed integer);');
      send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'background-call',
        title: 'Run invoke_subagent', status: 'completed', rawOutput: { conversationId: sub } } } });
      const watcher = watch(cwd, (_event, name) => {
        if (name !== 'request-background-permission') return;
        watcher.close();
        send({ id: 'approval-background', method: 'session/request_permission', params: { sessionId: sub,
          toolCall: { toolCallId: 'tool-background', name: 'run_command', kind: 'execute', rawInput: { command: 'echo hello' } },
          options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] } });
      });
      reply({ stopReason: 'end_turn' });
      continue;
    }
    const id = `approval-${mode}`;
    pending.set(id, frame.id);
    const toolCallId = `tool-${mode}`;
    let toolCall = { name: 'run_command', kind: 'execute', title: 'create a greeting', rawInput: { command: 'echo hello' } };
    if (mode === 'nia-wrapper') toolCall = { name: 'call_mcp_tool', kind: 'execute', title: 'MCP Tool send_message', rawInput: nia, args: nia };
    if (mode === 'nia-qualified' || mode === 'spoof-qualified') toolCall = { name: 'nia/send_message', kind: 'other',
      ...(mode === 'nia-qualified' ? { serverName: 'nia' } : {}), rawInput: { content: 'hello' } };
    if (mode === 'nia-flat' || mode === 'ambiguous-flat') toolCall = { name: 'mcp_nia_send_message', kind: 'other',
      ...(mode === 'nia-flat' ? { serverName: 'nia' } : {}), rawInput: { content: 'hello' } };
    if (mode === 'spoof') toolCall = { ...toolCall, title: 'MCP Tool send_message', rawInput: { ...nia, command: 'echo hello' } };
    if (mode === 'foreign-mcp') toolCall = { name: 'mcp_other_send_message', kind: 'other', title: 'MCP Tool send_message' };
    if (mode === 'foreign-wrapper') toolCall = { name: 'call_mcp_tool', kind: 'execute', rawInput: { ...nia, ServerName: 'nia-other' } };
    const options = [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'always', kind: 'allow_always' },
      ...(mode === 'no-deny' ? [] : [{ optionId: 'deny', kind: 'reject_once' }])];
    send({ id, method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId, status: 'pending', ...toolCall }, options } });
    if (mode === 'steer-multiple') {
      const watcher = watch(cwd, (_event, name) => {
        if (name !== 'request-second-permission') return;
        watcher.close();
        const second = `${id}-second`;
        pending.set(second, frame.id);
        send({ id: second, method: 'session/request_permission', params: {
          sessionId, toolCall: { toolCallId: `${toolCallId}-second`, status: 'pending', ...toolCall }, options,
        } });
      });
    }
    if (mode === 'child-exit') setTimeout(() => process.exit(1), 400);
  } else if (frame.method === 'session/load') reply({ sessionId: frame.params.sessionId });
  else if (sub && frame.method === 'session/cancel' && frame.params.sessionId === sub) {
    sql(summary(), `INSERT INTO conversation_summaries VALUES ('${sub}', 'CASCADE_RUN_STATUS_IDLE', 0, 1);`);
    writeFileSync(join(cwd, 'background-cancelled'), '');
  } else if (frame.id === 'approval-background') {
    const option = frame.result?.outcome?.optionId;
    if (option === 'allow') {
      const child = spawn(mcp.command, mcp.args, { env: { ...process.env,
        ...Object.fromEntries(mcp.env.map(({ name, value }) => [name, value])) }, stdio: ['pipe', 'pipe', 'inherit'] });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'send_message', arguments: { text: 'background' } } }) + '\n');
      const { value } = await createInterface({ input: child.stdout })[Symbol.asyncIterator]().next();
      child.stdin.end();
      text(sub, JSON.parse(value).result.content[0].text);
      sql(summary(), `INSERT INTO conversation_summaries VALUES ('${sub}', 'CASCADE_RUN_STATUS_IDLE', 0, 0);`);
    }
  } else if (pending.has(frame.id)) {
    const result = frame.result?.outcome?.optionId ?? frame.result?.outcome?.outcome ?? 'rpc-error';
    const text = `${frame.id}:${result}`;
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    if (['approval-steer-approved', 'approval-steer-multiple', 'approval-steer-multiple-second'].includes(frame.id) && result === 'allow') {
      approvedPrompt = pending.get(frame.id);
    }
    else send({ id: pending.get(frame.id), result: {
      stopReason: frame.id.startsWith('approval-steer-') && result !== 'allow' ? 'cancelled' : 'end_turn',
    } });
    pending.delete(frame.id);
  }
}
