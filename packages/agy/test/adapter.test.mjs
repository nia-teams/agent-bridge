import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { session, temp } from '../../core/test/helpers.mjs';
import { createAgyAdapter } from '../dist/adapter.js';

async function createModelRecordingAcp(dir, logFile) {
  const binary = join(dir, 'record-model-acp.mjs');
  await writeFile(binary, `
import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

if (process.argv[2] === '--version') {
  console.log('agy 1.5.20');
  process.exit(0);
}
const conversationId = randomUUID();
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  const reply = result => send({ id: frame.id, result });
  if (frame.method === 'session/new') {
    reply({ sessionId: conversationId });
  } else if (frame.method === 'session/set_model') {
    appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(frame.params) + '\\n');
    reply({});
  } else if (frame.method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: conversationId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
    reply({ stopReason: 'end_turn' });
  } else if (frame.id) {
    reply({});
  }
}
`);
  return binary;
}

async function runDispatch(t, { contractModel, adapterModel }) {
  const dir = await temp(t);
  const logFile = join(dir, 'set-model.jsonl');
  const binary = await createModelRecordingAcp(dir, logFile);
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, 'test-token\n');
  const events = [];
  const contract = Object.freeze({
    ...(contractModel !== undefined ? { model: contractModel } : {}),
    systemPrompt: 'Test contract',
    tools: [],
  });
  const adapter = await createAgyAdapter({
    sessionId: session,
    baseUrl: 'http://127.0.0.1:1',
    tokenFile,
    fetchImpl: fetch,
    contract,
    uplink: {
      emit(event) { events.push(event); return events.length; },
      async waitForAck() {},
      async flush() {},
    },
  }, {
    binary,
    stateDir: join(dir, 'state'),
    cwd: dir,
    agyHome: join(dir, '.gemini', 'antigravity-cli'),
    model: adapterModel,
  });
  try {
    await adapter.dispatch({
      type: 'dispatch',
      sessionId: session,
      turnId: 'turn-1',
      deliveries: [{ id: 'delivery-1', text: 'hello' }],
    });
  } finally {
    await adapter.close();
  }
  let calls = [];
  try {
    const raw = (await readFile(logFile, 'utf8')).trim();
    if (raw) calls = raw.split('\n').map(line => JSON.parse(line));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return { calls, contract, events };
}

test('createAgyAdapter prefers contract.model over agy.model and does not mutate contract', { timeout: 10_000 }, async t => {
  const { calls, contract } = await runDispatch(t, {
    contractModel: 'agy-sandbox/contract-model',
    adapterModel: 'local-fallback-model',
  });
  assert.deepEqual(calls.map(c => c.modelId), ['contract-model']);
  assert.equal(contract.model, 'agy-sandbox/contract-model');
});

test('createAgyAdapter falls back to agy.model when contract.model is missing or blank', { timeout: 10_000 }, async t => {
  for (const contractModel of [undefined, '', '   ']) {
    const { calls, contract } = await runDispatch(t, {
      contractModel,
      adapterModel: '  local-fallback-model  ',
    });
    assert.deepEqual(calls.map(c => c.modelId), ['local-fallback-model']);
    assert.equal(contract.model, contractModel);
  }
});

test('createAgyAdapter omits session/set_model when both contract.model and agy.model are empty', { timeout: 10_000 }, async t => {
  for (const [contractModel, adapterModel] of [[undefined, undefined], ['', '   '], ['  ', undefined]]) {
    const { calls } = await runDispatch(t, { contractModel, adapterModel });
    assert.deepEqual(calls, []);
  }
});
