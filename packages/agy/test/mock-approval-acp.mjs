import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

assert.deepEqual(process.argv.slice(2), ['acp', '--agent', 'nia']);
let sessionId = randomUUID();
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
const pending = new Map();
const nia = { ServerName: 'nia', ToolName: 'send_message', Arguments: { content: 'hello' } };
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  const reply = result => send({ id: frame.id, result });
  if (frame.method === 'session/new') {
    const dir = join(frame.params.cwd, 'conversations');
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
    if (mode === 'child-exit') setTimeout(() => process.exit(1), 400);
  } else if (pending.has(frame.id)) {
    const result = frame.result?.outcome?.optionId ?? frame.result?.outcome?.outcome ?? 'rpc-error';
    const text = `${frame.id}:${result}`;
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    send({ id: pending.get(frame.id), result: { stopReason: 'end_turn' } });
    pending.delete(frame.id);
  }
}
