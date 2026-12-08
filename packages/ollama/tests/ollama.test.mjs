import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Conversation, DEFAULT_HOST, OllamaClient, normalizeHost } from '../dist/index.js';
import { mockOllama } from './mock-ollama.mjs';

const bin = fileURLToPath(new URL('../bin/nia-ollama.mjs', import.meta.url));
async function cli(args, options = {}) {
  const child = spawn(process.execPath, [bin, ...args], { env: { ...process.env, ...options.env }, timeout: 10_000 });
  child.stdin.end(options.input);
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const [code] = await once(child, 'close');
  return { code, stdout, stderr };
}

test('normalizes trusted Ollama endpoints and rejects credentials, fragments, and unrelated schemes', () => {
  assert.equal(normalizeHost(), DEFAULT_HOST);
  assert.equal(normalizeHost('ollama.lan'), 'http://ollama.lan:11434');
  assert.equal(normalizeHost('localhost:8181'), 'http://localhost:8181');
  assert.equal(normalizeHost('https://ollama.example/proxy/'), 'https://ollama.example/proxy');
  for (const input of ['', 'file:///tmp/ollama', 'http://user:secret@localhost', 'http://localhost/?x=1', 'http://localhost/#x']) {
    assert.throws(() => normalizeHost(input), /Ollama host/);
  }
});

test('lists model tags and decodes NDJSON across UTF-8 and line boundaries', async t => {
  const mock = await mockOllama(t);
  const client = new OllamaClient(mock.url);
  assert.deepEqual(await client.models(), ['gemma3:4b', 'qwen3:latest']);
  const chunks = [];
  const messages = [{ role: 'user', content: 'Hello' }];
  for await (const chunk of client.chat('qwen3', messages)) chunks.push(chunk);
  assert.deepEqual(chunks, ['你好', '!']);
  assert.deepEqual(mock.chats[0], { model: 'qwen3', messages, stream: true });
});

test('handles a final record without LF and rejects cancellation while yielding it', async t => {
  const mock = await mockOllama(t);
  const client = new OllamaClient(mock.url);
  const messages = [{ role: 'user', content: 'Hello' }];
  mock.handleChat = (_body, res) => res.end('{"message":{"content":"last"},"done":true}');
  const received = [];
  for await (const chunk of client.chat('qwen3', messages)) received.push(chunk);
  assert.deepEqual(received, ['last']);
  const controller = new AbortController();
  const stream = client.chat('qwen3', messages, controller.signal);
  assert.deepEqual(await stream.next(), { value: 'last', done: false });
  controller.abort();
  await assert.rejects(stream.next(), { name: 'AbortError' });
  mock.handleChat = (_body, res) => res.end('{"message":{"content":"partial"},"done":false}');
  await assert.rejects(new Conversation(client).reply('Hello'), /before its done record/);
});

test('distinguishes an empty tags response from an empty installed model list', async t => {
  const mock = await mockOllama(t);
  const client = new OllamaClient(mock.url);
  for (const body of ['', ' \r\n\t ']) {
    mock.handleTags = res => res.end(body);
    await assert.rejects(client.models(), /Ollama \/api\/tags returned an empty response/);
  }
  mock.handleTags = res => res.end('{"models":[]}');
  assert.deepEqual(await client.models(), []);
});

test('/models limits the number of entries and never clips a model name', async t => {
  const mock = await mockOllama(t);
  const chat = new Conversation(new OllamaClient(mock.url));
  const names = Array.from({ length: 55 }, (_, i) => `model-${String(i).padStart(2, '0')}:latest`);
  mock.models = names.map(name => ({ name }));
  const lines = (await chat.reply('/models')).split('\n');
  assert.deepEqual(lines.slice(1), [...names.slice(0, 50), '... and 5 more']);
  mock.models = [{ name: 'a' }, { name: 'b'.repeat(32 * 1024) }];
  assert.deepEqual((await chat.reply('/models')).split('\n').slice(1), ['a', '... and 1 more']);
});

test('windows complete turns; supports commands, reset, and model overrides', async t => {
  const mock = await mockOllama(t);
  const chat = new Conversation(new OllamaClient(mock.url), { history: 1, system: 'Be concise.' });
  assert.match(await chat.reply('/models'), /gemma3:4b\nqwen3:latest/);
  assert.match(await chat.reply('/model missing'), /not installed/);
  assert.match(await chat.reply('/model qwen3'), /Current model/);
  assert.match(await chat.reply('/model two names'), /Usage/);
  assert.equal(mock.chats.length, 0);
  await chat.reply('one'); await chat.reply('two'); await chat.reply('three');
  assert.deepEqual(mock.chats[2].messages, [
    { role: 'system', content: 'Be concise.' }, { role: 'user', content: 'two' },
    { role: 'assistant', content: '你好!' }, { role: 'user', content: 'three' },
  ]);
  assert.match(await chat.reply('/reset'), /cleared/);
  await chat.reply('four');
  assert.deepEqual(mock.chats[3].messages.map(m => m.content), ['Be concise.', 'four']);
  assert.match(await chat.reply('/model gemma3:4b'), /Switched to gemma3:4b/);
  await chat.reply('five');
  assert.equal(mock.chats[4].model, 'gemma3:4b');
  assert.deepEqual(mock.chats[4].messages.map(m => m.content), ['Be concise.', 'five']);
});

test('does not commit malformed, aborted, or unpublished turns to history', async t => {
  const mock = await mockOllama(t);
  const chat = new Conversation(new OllamaClient(mock.url));
  mock.handleChat = (body, res) => {
    if (body.messages.at(-1).content === 'partial') return res.end('{"done":false,"message":{"content":"partial"}}\n');
    if (body.messages.at(-1).content === 'broken') return res.end('not json\n');
    if (body.messages.at(-1).content === 'error') return res.end('{"error":"simulated failure"}\n');
  };
  await assert.rejects(chat.reply('partial'), /before its done record/);
  await assert.rejects(chat.reply('broken'), /malformed JSON/);
  await assert.rejects(chat.reply('error'), /error during generation/);
  const controller = new AbortController();
  await assert.rejects(chat.reply('canceled', { signal: controller.signal, onDelta: () => controller.abort() }), { name: 'AbortError' });
  await assert.rejects(chat.reply('unpublished', { publish: async () => { throw new Error('publishing failed'); } }), /publishing failed/);
  assert.equal(await chat.reply('fresh'), '你好!');
  assert.deepEqual(mock.chats.at(-1).messages, [{ role: 'user', content: 'fresh' }]);
});

test('surfaces HTTP model errors and an unreachable host without retrying', async t => {
  const mock = await mockOllama(t);
  const client = new OllamaClient(mock.url);
  mock.handleChat = (_body, res) => res.writeHead(404).end();
  await assert.rejects(new Conversation(client).reply('hello'), /HTTP 404.*\/models/);
  assert.equal(mock.chats.length, 1);
  await mock.close();
  await assert.rejects(client.models(), /Cannot reach Ollama/);
  await assert.rejects(new Conversation(client).reply('hello'), /Cannot reach Ollama/);
});

test('CLI check honors --host over OLLAMA_HOST and CLI chat consumes piped input', async t => {
  const mock = await mockOllama(t);
  const check = await cli(['check', '--host', mock.url, '--prompt', 'smoke', '--system', 'optional'], { env: { OLLAMA_HOST: 'http://127.0.0.1:1' } });
  assert.equal(check.code, 0, check.stderr);
  assert.match(check.stdout, /qwen3:latest\n你好!/);
  assert.deepEqual(mock.chats[0].messages.map(m => m.content), ['optional', 'smoke']);
  const chat = await cli(['chat', '--history', '0'], { env: { OLLAMA_HOST: mock.url }, input: '/models\nhello\nworld\n/quit\nignored\n' });
  assert.equal(chat.code, 0, chat.stderr);
  assert.match(chat.stdout, /qwen3:latest\n你好!\n你好!/);
  assert.deepEqual(mock.chats.slice(1).map(c => c.messages.map(m => m.content)), [['hello'], ['world']]);
  await mock.close();
  const failure = await cli(['check', '--host', mock.url]);
  assert.equal(failure.code, 1);
  assert.match(failure.stderr, /Cannot reach Ollama/);
});
