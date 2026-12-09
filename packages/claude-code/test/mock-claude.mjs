import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const args = process.argv.slice(2);
const native = '00000000-0000-4000-8000-000000000042';
const reply = data => console.log(JSON.stringify({ session_id: native, ...data }));
const log = data => appendFileSync(process.env.FIXTURE_LOG, `${JSON.stringify(data)}\n`);
log({ args });
async function mcpCall() {
  const config = JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers.nia;
  const child = spawn(config.command, config.args, { env: { ...process.env, ...config.env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const request = async (id, method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return JSON.parse((await lines.next()).value).result;
  };
  try {
    const listed = await request(1, 'tools/list');
    const called = await request(2, 'tools/call', { name: 'read_history', arguments: { limit: 1 } });
    return { listed: listed.tools.map(tool => tool.name), called: called.content };
  } finally { child.stdin.end(); await exited; }
}

for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.type === 'control_request') {
    if (frame.request.subtype === 'initialize') {
      log({ initialize: frame.request });
      reply({ type: 'system', subtype: 'init', model: 'fixture-model' });
    }
    reply({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: {} } });
  } else if (frame.type === 'user') {
    // Perform one genuine core stdio MCP request; no provider/network calls beyond the local fixture.
    const mcp = await mcpCall();
    log({ user: frame.message, mcp });
    const usage = { input_tokens: 3, output_tokens: 2 };
    reply({ type: 'assistant', uuid: frame.uuid, parent_tool_use_id: null, message: {
      id: `msg_${frame.uuid}`, model: 'fixture-model', usage, content: [{ type: 'text', text: 'Host received the message.' }],
    } });
    reply({ type: 'result', subtype: 'success', is_error: false, result: 'ok', usage, stop_reason: 'end_turn', user_message_uuids: [frame.uuid] });
    reply({ type: 'system', subtype: 'session_state_changed', state: 'idle' });
  }
}
