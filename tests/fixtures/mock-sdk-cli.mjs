#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
const args = process.argv.slice(2);
const log = value => { if (process.env.NIA_MOCK_LOG) appendFileSync(process.env.NIA_MOCK_LOG, JSON.stringify(value) + '\n'); };
log({ kind: 'spawn', args });
log({ kind: 'pid', pid: process.pid });
if (args.includes('--version')) { console.log('2.1.0 (Claude Code)'); process.exit(0); }
const flag = name => { const i = args.indexOf(name); return i < 0 ? args.find(a => a.startsWith(name + '='))?.slice(name.length + 1) : args[i+1]; };
const session = flag('--resume') ?? randomUUID();
const send = x => process.stdout.write(JSON.stringify(x) + '\n');
let prompt = '', next = 0, mcpReady = false; const pending = new Map();
const steers = []; let held;
const result = (ids, error) => send({ type: 'result', subtype: error ? 'error_during_execution' : 'success', is_error: !!error, session_id: session, uuid: randomUUID(), result: 'SDK final reply', errors: error ? [error] : [], duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, permission_denials: [], user_message_uuid: ids.at(-1), user_message_uuids: ids, queued_turn_count: 0 });
const request = payload => new Promise(resolve => { const id = `mock-${++next}`; pending.set(id, resolve); send({ type: 'control_request', request_id: id, request: payload }); });
const mcp = async (method, params, id = ++next) => {
 const r = await request({ subtype: 'mcp_message', server_name: 'nia', message: { jsonrpc: '2.0', id, method, params } });
 return r.mcp_response;
};
let inputId;
async function turn() {
 const id = inputId;
 if (prompt.includes('stale-check') && flag('--resume') && existsSync('.mock-stale')) {
  process.stderr.write(`No conversation found with session ID: ${session}\n`, () => process.exit(1)); return;
 }
 send({ type: 'system', subtype: 'init', session_id: session, uuid: randomUUID(), tools: [], mcp_servers: [], cwd: process.cwd() });
 if (prompt.includes('steer-hold')) { held = id; return; }
 if (prompt.includes('hold')) return;
 if (prompt.includes('crash-once')) process.exit(17);
 if (prompt.includes('clean-exit')) process.exit(0);
 if (prompt.includes('sdk-error')) { result([id], 'Mock runtime error'); return; }
 if (prompt.includes('permission') || prompt.includes('question')) {
  const question = prompt.includes('question');
  const result = await request({ subtype: 'can_use_tool', tool_name: question ? 'AskUserQuestion' : 'Bash', input: question ? { questions: [{ question: 'Choose a color', options: [{ label: 'Blue' }, { label: 'Green' }] }] } : { command: 'ls -la' }, tool_use_id: 'mock-tool-1', permission_suggestions: [] });
  log({ kind: 'permission', result });
 }
 if (prompt.includes('tools')) {
  if (!mcpReady) {
   await mcp('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'mock', version: '1' } });
   await request({ subtype: 'mcp_message', server_name: 'nia', message: { jsonrpc: '2.0', method: 'notifications/initialized' } });
   mcpReady = true;
  }
  log({ kind: 'history', result: await mcp('tools/call', { name: 'chat_history', arguments: { limit: 3 } }) });
  log({ kind: 'send', result: await mcp('tools/call', { name: 'send_message', arguments: { content: 'SDK interim' } }) });
 }
 send({ type: 'assistant', session_id: session, parent_tool_use_id: null, uuid: randomUUID(), message: { id: 'msg', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'SDK final reply' }], model: 'mock', stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
 result([id]);
}
createInterface({ input: process.stdin }).on('line', line => {
 const m = JSON.parse(line); log({ kind: 'in', message: m });
 if (m.type === 'control_response') { const r = m.response; pending.get(r.request_id)?.(r.response ?? {}); pending.delete(r.request_id); }
 if (m.type === 'control_request' && m.request.subtype === 'interrupt') { send({ type: 'result', subtype: 'success', is_error: false, session_id: session, result: '', uuid: randomUUID() }); setTimeout(() => process.exit(0), 20); }
 if (m.type === 'control_request') send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { commands: [], models: [], account: {}, ...(m.request.subtype === 'initialize' ? { supportedCommands: [], supportedModels: [] } : {}) } } });
 if (m.type === 'user') { prompt = typeof m.message.content === 'string' ? m.message.content : m.message.content.map(b => b.text ?? '').join('\n'); inputId = m.uuid;
  if (held) {
   if (prompt === 'steer-crash') process.exit(17);
   steers.push(inputId);
   if (steers.length === 1) {
    result([held]);
    send({ type: 'tool_progress', session_id: session, tool_name: 'MockSteer', tool_use_id: 'steer', parent_tool_use_id: null, elapsed_time_seconds: 1, uuid: randomUUID() });
   }
   if (steers.length === 2) { result(steers); held = undefined; }
  } else void turn().catch(e => { console.error(e); process.exit(1); });
 }
});
