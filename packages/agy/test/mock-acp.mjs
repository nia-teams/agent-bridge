import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

if (process.argv[2] === '--version') {
  console.log('agy 1.5.20');
  process.exit(0);
}
assert.deepEqual(process.argv.slice(2), ['acp',
  ...(process.env.MOCK_ACP_SKIP_PERMISSIONS === '1' ? ['--dangerously-skip-permissions'] : []),
  ...(process.env.MOCK_ACP_NATIVE ? ['--gemini-dir', `.gemini/nia-${process.env.MOCK_ACP_NATIVE}`, '--app-data-dir', '../antigravity-cli'] : [])]);

let conversationId = randomUUID();
let mcp, resumed;
const send = (frame, done) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n', done);
const update = text => ({ method: 'session/update', params: { sessionId: conversationId,
  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  const reply = result => send({ id: frame.id, result });
  if (frame.method === 'session/new' || frame.method === 'session/resume') {
    mcp = frame.params.mcpServers[0];
    assert.equal(mcp?.name, 'nia');
    resumed = frame.method === 'session/resume';
    if (resumed && process.env.MOCK_ACP_NATIVE) assert.equal(frame.params._meta, undefined);
    else assert.equal(frame.params._meta?.antigravity?.systemPrompt?.append, 'Test contract');
    if (resumed) conversationId = frame.params.sessionId;
    reply(resumed ? {} : { sessionId: conversationId });
  } else if (frame.method === 'session/prompt') {
    const prompt = frame.params.prompt[0].text;
    if (resumed) {
      if (!prompt.includes('resumed history') || prompt.includes('prompt-')) throw new Error('Expected a continuation without replaying the original delivery');
      send(update(' | resumed'));
      reply({ stopReason: 'end_turn' });
      continue;
    }
    const env = { ...process.env, ...Object.fromEntries(mcp.env.map(({ name, value }) => [name, value])) };
    const child = spawn(mcp.command, mcp.args, { env,
      stdio: ['pipe', 'pipe', 'inherit'] });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'send_message', arguments: { text: prompt } } }) + '\n');
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const { value } = await lines.next();
    child.stdin.end();
    const text = JSON.parse(value).result.content[0].text;
    if (env.NIA_BRIDGE_SESSION_ID === process.env.MOCK_ACP_RESTART_SESSION) {
      await new Promise(resolve => send(update(text), resolve));
      process.exit(1);
    }
    send(update(text));
    reply({ stopReason: 'end_turn' });
  } else if (frame.id) reply({});
}
