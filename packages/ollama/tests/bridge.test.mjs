import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { BridgeClient, loadCredentials, stableExternalAgentThreadId } from '@nia-teams/agent-bridge-core';
import { contract, fixture, message, teamId, until } from '../../core/tests/helpers.mjs';
import { createOllamaHost, OllamaClient } from '../dist/index.js';
import { mockOllama } from './mock-ollama.mjs';

const bin = fileURLToPath(new URL('../bin/nia-ollama.mjs', import.meta.url));
const exec = promisify(execFile);
const cli = async args => (await exec(process.execPath, [bin, ...args], { timeout: 10_000 })).stdout;
const system = `${contract.systemPrompt}\n\nUse short answers.`;

async function setup(t, localSystem = 'Use short answers.') {
  const gateway = await fixture(t);
  const ollama = await mockOllama(t);
  const bridge = new BridgeClient(gateway.credentials);
  const host = createOllamaHost(bridge, new OllamaClient(ollama.url), { configDir: gateway.dir, system: localSystem });
  t.after(async () => { bridge.close(); await host.close(); });
  await host.start();
  await bridge.start();
  const idle = frame => gateway.rpcs.find(rpc => rpc.method === 'thread.activity' && rpc.params.deliveryId === frame.deliveryId && rpc.params.state === 'idle');
  async function send(frame) {
    gateway.send(frame);
    await until(() => idle(frame), 'idle completion');
    return idle(frame).params;
  }
  const replies = () => gateway.rpcs.filter(rpc => rpc.method === 'tool.call' && rpc.params.name === 'send_message').map(rpc => rpc.params);
  return { bridge, gateway, ollama, send, idle, replies };
}

test('core WebSocket delivers group and direct-style chats, publishes replies, and isolates model/history', async t => {
  const { gateway, ollama, send, replies } = await setup(t);
  const directChat = 'abcd123456789abcdef01234';
  const direct = content => ({ ...message(content), sessionId: 'cdef123456789abcdef01234', groupChatId: directChat,
    agentThreadId: stableExternalAgentThreadId(directChat, teamId),
    groupChat: { title: 'Direct conversation', url: 'https://nia-teams.com/chat/example', members: [] },
  });
  const first = { ...message('group secret'), prompt: 'This existing transcript is not replayed', tools: [] };
  assert.equal((await send(first)).errorMessage, undefined);
  assert.deepEqual(ollama.chats[0].messages[0], { role: 'system', content: system });
  const dm = direct('separate direct chat');
  assert.equal((await send(dm)).errorMessage, undefined);
  assert.deepEqual(ollama.chats[1].messages.map(m => m.content), [system, 'separate direct chat']);
  const second = message('follow-up');
  await send(second);
  assert.deepEqual(ollama.chats[2].messages.map(m => m.content), [system, 'group secret', '你好!', 'follow-up']);
  await send(message(`<mention userId="${teamId}" /> /models`));
  await send(message('@Helper /model gemma3:4b'));
  await send(message('new model'));
  assert.equal(ollama.chats[3].model, 'gemma3:4b');
  assert.deepEqual(ollama.chats[3].messages.map(m => m.content), [system, 'new model']);
  await send(message('/reset'));
  await send(message('after reset'));
  assert.deepEqual(ollama.chats[4].messages.map(m => m.content), [system, 'after reset']);
  await send(direct('direct follow-up'));
  assert.equal(ollama.chats[5].model, 'qwen3');
  assert.deepEqual(ollama.chats[5].messages.map(m => m.content), [system, 'separate direct chat', '你好!', 'direct follow-up']);
  assert.deepEqual(replies().slice(0, 2).map(r => [r.sessionId, r.arguments.content]), [[first.sessionId, '你好!'], [dm.sessionId, '你好!']]);
  assert.match(replies()[3].arguments.content, /Available models/);
  assert.ok(gateway.rpcs.every(rpc => rpc.method === 'tool.call' || rpc.method === 'thread.activity'));
});

test('a mention-only voice message sends its transcript to Ollama and publishes the reply', async t => {
  const { ollama, send, replies } = await setup(t);
  const voice = { name: 'voice.m4a', mimeType: 'audio/mp4', size: 1234, url: 'https://example.com/voice.m4a' };
  const frame = message(`<mention userId="${teamId}" />`);
  frame.messages[0].attachments = [
    { ...voice, transcript: '  hello from voice  ' },
    { ...voice, transcript: '   ' },
    { ...voice },
  ];
  assert.equal((await send(frame)).errorMessage, undefined);
  assert.equal(ollama.chats.length, 1);
  assert.deepEqual(ollama.chats[0].messages.at(-1), { role: 'user', content: 'hello from voice' });
  assert.deepEqual(replies().map(r => [r.sessionId, r.arguments.content]), [[frame.sessionId, '你好!']]);

  const captioned = message(`<mention userId="${teamId}" /> typed caption`);
  captioned.messages[0].attachments = [{ ...voice, transcript: ' first ' }, { ...voice, transcript: ' second ' }];
  assert.equal((await send(captioned)).errorMessage, undefined);
  assert.equal(ollama.chats[1].messages.at(-1).content, 'typed caption\nfirst\nsecond');

  const spokenCommand = message(`<mention userId="${teamId}" />`);
  spokenCommand.messages[0].attachments = [{ ...voice, transcript: '/reset' }];
  assert.equal((await send(spokenCommand)).errorMessage, undefined);
  assert.equal(ollama.chats[2].messages.at(-1).content, '/reset');
});

test('core preserves queued multiline user inputs and commands; clears state on session rotation', async t => {
  const { gateway, ollama, send, idle } = await setup(t);
  let held;
  ollama.handleChat = (body, res) => {
    if (body.messages.at(-1).content === 'held') { held = res; return true; }
  };
  const first = message('held');
  gateway.send(first);
  await until(() => held, 'held generation');
  const multiline = 'line one\n\n{"text":"/model gemma3:4b","commands":true}\r\n\nline two';
  const lines = message(multiline);
  const reset = message('/reset');
  const after = message('only new history');
  for (const f of [lines, reset, after]) gateway.send(f);
  await until(() => [lines, reset, after].every(f => gateway.frames.some(frame => frame.deliveryId === f.deliveryId && frame.type === 'ack')), 'queued push acknowledgments');
  held.end('{"message":{"content":"done"},"done":true}\n');
  await until(() => idle(after), 'batch completion');
  assert.deepEqual(ollama.chats[1].messages.map(m => m.content), [system, 'held', 'done', multiline]);
  assert.deepEqual(ollama.chats[2].messages.map(m => m.content), [system, 'only new history']);
  await send({ ...message('fresh session'), sessionId: 'dabc123456789abcdef01234' });
  assert.deepEqual(ollama.chats[3].messages.map(m => m.content), [system, 'fresh session']);
});

test('core cancels unfinished generation and reports unreachable Ollama as turn failure', async t => {
  const { gateway, ollama, send, idle, replies } = await setup(t);
  let started = false, closed = false;
  ollama.handleChat = (_body, res) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    res.write('{"done":false,"message":{"content":"unfinished"}}\n');
    res.once('close', () => { closed = true; });
    started = true;
    return true;
  };
  const frame = message('cancel me');
  gateway.send(frame);
  await until(() => started, 'in-flight generation');
  gateway.send({ ...frame, type: 'thread.cancel', reason: 'user_aborted', deliveryId: randomUUID() });
  await until(() => closed && idle(frame), 'generation canceled');
  assert.equal(replies().length, 0);
  await ollama.close();
  assert.match((await send(message('test reachability'))).errorMessage, /Cannot reach Ollama/);
  assert.equal(replies().length, 0);
});

test('pair, status, connect --no-start, start, and stop use the CLI and core lifecycle', { timeout: 15_000 }, async t => {
  const gateway = await fixture(t);
  const ollama = await mockOllama(t);
  const opts = [`--config-dir=${gateway.dir}`];
  gateway.pendingPolls = 0;
  const pair = await cli(['pair', ...opts, '--server-url', gateway.url, '--name', 'Example Ollama']);
  assert.match(pair, /Paired: Helper/);
  assert.equal(gateway.registration.clientName, 'Ollama');
  gateway.credentials = await loadCredentials(gateway.dir);
  assert.match(await cli(['status', ...opts]), /Agent: Helper \(@helper\)/);
  gateway.handleHttp = async (req, res, url) => {
    if (url.pathname !== '/api/agent-bridge/connect/join-group') return false;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(body.teamId, gateway.credentials.teamId);
    assert.equal(typeof body.signature, 'string');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, teamId: body.teamId, agentSlug: gateway.credentials.agentSlug, agentName: gateway.credentials.agentName, userId: 'fictional-user', groupChatId: 'fictional-chat', groupChatTitle: 'Example chat', handoffUrl: `${gateway.url}/api/agent-bridge/handoff?code=fixture` }));
    return true;
  };
  assert.match(await cli(['connect', ...opts, '--no-start', '--no-browser']), /GroupChat: Example chat/);
  assert.equal(ollama.tags, 0);
  const child = spawn(process.execPath, [bin, 'start', ...opts, '--host', ollama.url, '--model', 'gemma3:4b'], { stdio: 'ignore' });
  const exited = once(child, 'close');
  t.after(async () => { if (child.exitCode === null) child.kill(); await exited; });
  await until(() => gateway.socket, 'CLI daemon ready');
  const turn = message('CLI daemon request');
  gateway.send(turn);
  await until(() => gateway.rpcs.some(rpc => rpc.method === 'tool.call' && rpc.params.name === 'send_message'), 'CLI daemon reply');
  assert.equal(ollama.chats[0].model, 'gemma3:4b');
  assert.deepEqual(ollama.chats[0].messages[0], { role: 'system', content: contract.systemPrompt });
  assert.match(await cli(['stop', ...opts]), /Stopped daemon/);
  assert.deepEqual(await exited, [0, null]);
});
