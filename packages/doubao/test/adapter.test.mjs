import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BridgeSupervisor } from '@nia-teams/agent-bridge-core';
import { json, readJson, server, session, sse, temp, waitFor } from '../../core/test/helpers.mjs';
import { createDoubaoAdapter, isDoubaoSessionId, sessionState } from '../dist/index.js';
import { loadRuntime } from './helpers.mjs';

const dispatch = (turnId, text, id = turnId) => ({
  type: 'dispatch',
  sessionId: session,
  turnId,
  deliveries: [{ id, text, messageId: `m-${id}` }],
});

async function setupBridge(t, extra = {}) {
  const dir = await temp(t);
  const stateDir = join(dir, 'state');
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, 'test-bearer-token\n');

  const keys = ['NIA_MOCK_LOG', 'NIA_MOCK_WAIT', 'NIA_MOCK_STOP'];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  t.after(() => { for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
  process.env.NIA_MOCK_LOG = join(dir, 'driver.jsonl');
  delete process.env.NIA_MOCK_WAIT;
  delete process.env.NIA_MOCK_STOP;

  const events = [];
  const toolCalls = [];
  const errors = [];
  let stream;
  let seq = 0;

  const baseUrl = await server(t, async (req, res, target) => {
    assert.equal(req.headers.authorization, 'Bearer test-bearer-token');
    if (target.pathname === '/api/bridge/stream') {
      stream = res;
      return res.writeHead(200, { 'content-type': 'text/event-stream', 'x-bridge-event-seq': '0' }).flushHeaders();
    }
    if (target.pathname === '/api/bridge/contract') {
      assert.equal(target.searchParams.get('sessionId'), session);
      return json(res, {
        eventSeq: seq,
        model: 'contract-model',
        systemPrompt: 'Server policy',
        tools: [{ name: 'send_message', description: 'Send message', inputSchema: { type: 'object' }, namespace: 'chat', deferLoading: false }],
      });
    }
    const body = await readJson(req);
    assert.equal(body.sessionId, session);
    if (target.pathname === '/api/bridge/events') {
      for (const event of body.events) {
        assert.equal(event.seq, ++seq);
        events.push(event);
      }
      return json(res, { ok: true, ackSeq: seq });
    }
    if (target.pathname === '/api/bridge/tool-call') {
      assert.ok(events.some(e => e.type === 'turn_start' && e.turnId === body.turnId));
      toolCalls.push(body);
      return json(res, extra.toolCallResponse ?? { content: 'ok' });
    }
    assert.fail(`Unexpected request: ${target.pathname}`);
  });

  const createRuntime = await loadRuntime('linux');
  const runtime = createRuntime({ cwd: dir, platform: 'headless', ...extra.runtimeOptions });
  await runtime.ready();

  const supervisor = new BridgeSupervisor({
    baseUrl,
    tokenFile,
    sessionId: session,
    onError: error => errors.push(error),
    createAdapter: options => createDoubaoAdapter(options, {
      stateDir,
      runtime,
      model: extra.model,
      onError: error => errors.push(error),
    }),
  });

  const running = supervisor.start();
  t.after(async () => {
    await supervisor.close();
    await running.catch(() => {});
  });
  await waitFor(() => Boolean(stream), 5000);

  const records = async () => (await readFile(join(dir, 'driver.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line).args);
  const savedSession = async () => JSON.parse(await readFile(join(stateDir, 'sessions', `${session}.json`), 'utf8')).session_id;

  return { dir, stateDir, stream, events, toolCalls, errors, records, savedSession };
}

test('sessionState validates Doubao namespaced IDs and persists atomically', async t => {
  assert.equal(isDoubaoSessionId('work:123456789012345678'), true);
  assert.equal(isDoubaoSessionId('doubao:123456789012345678'), true);
  assert.equal(isDoubaoSessionId('headless:123456789012345678'), true);
  assert.equal(isDoubaoSessionId('cli:00000000-0000-4000-8000-000000000001'), true);
  assert.equal(isDoubaoSessionId('invalid-id'), false);
  assert.equal(isDoubaoSessionId('work:short'), false);
  assert.equal(isDoubaoSessionId('cli:has space'), false);

  const dir = await temp(t);
  await assert.rejects(sessionState(dir, '../escape'), /Invalid Bridge session ID/);
  await assert.rejects(sessionState(dir, 'not-a-24-hex-id'), /Invalid Bridge session ID/);
  const state = await sessionState(dir, session);
  assert.equal(await state.load(), undefined);
  await state.save('cli:session-abc');
  assert.equal(await state.load(), 'cli:session-abc');
  await assert.rejects(state.save('bad'), /Invalid Doubao session ID/);
});

test('v2 adapter publishes clean reply via send_message tool-call, persists session, resumes next turn, and runs startup once', async t => {
  const f = await setupBridge(t);
  f.stream.write(sse('dispatch', dispatch('turn-1', 'hello')));
  await waitFor(() => f.events.some(e => e.type === 'idle' && e.turnId === 'turn-1'), 10000);

  const first = await f.savedSession();
  assert.match(first, /^headless:\d{12,24}$/);

  f.stream.write(sse('dispatch', dispatch('turn-2', 'again')));
  await waitFor(() => f.events.some(e => e.type === 'idle' && e.turnId === 'turn-2'), 10000);

  assert.equal(await f.savedSession(), first);
  assert.deepEqual(f.toolCalls.map(c => [c.turnId, c.name, c.arguments]), [
    ['turn-1', 'send_message', { content: 'Doubao final reply' }],
    ['turn-2', 'send_message', { content: 'Doubao final reply' }],
  ]);
  assert.deepEqual(f.errors, []);

  // Duplicate deliveryId for same turn is ignored.
  f.stream.write(sse('dispatch', dispatch('turn-2', 'again')));
  await new Promise(r => setTimeout(r, 150));
  assert.equal(f.toolCalls.length, 2);

  const calls = await f.records();
  assert.equal(calls.filter(a => a.includes('status')).length, 1);
  assert.equal(calls.filter(a => a.includes('create')).length, 1);
  assert.ok(calls.some(a => a.includes('send') && a.includes(first.split(':')[1])));
  assert.ok(calls.filter(a => a.includes('--wait')).every(a => !a.includes('--run') && a[a.indexOf('--timeout') + 1] === '86400'));
});

test('v2 cancel stops the accepted remote run, suppresses stale final, then resumes on next turn', async t => {
  const f = await setupBridge(t);
  process.env.NIA_MOCK_WAIT = 'hold';
  f.stream.write(sse('dispatch', dispatch('turn-cancel', 'hold')));

  let first;
  await waitFor(async () => {
    try {
      first = await f.savedSession();
      return Boolean(first) && (await f.records()).some(a => a.includes('--wait'));
    } catch {
      return false;
    }
  }, 10000);
  assert.match(first, /^headless:/);

  f.stream.write(sse('cancel', { sessionId: session, deliveryId: 'cancel-1' }));
  await waitFor(() => f.events.some(e => e.type === 'ack' && e.deliveryId === 'cancel-1'), 10000);
  await waitFor(() => f.events.some(e => e.type === 'idle' && e.turnId === 'turn-cancel'), 10000);

  delete process.env.NIA_MOCK_WAIT;
  f.stream.write(sse('dispatch', dispatch('turn-next', 'next')));
  await waitFor(() => f.events.some(e => e.type === 'idle' && e.turnId === 'turn-next'), 10000);

  const calls = await f.records();
  const stopped = calls.find(a => a.includes('stop'));
  assert.ok(stopped);
  assert.ok(stopped.includes(first.split(':')[1]));
  assert.ok(stopped.includes('--run'));
  assert.deepEqual(f.toolCalls.map(c => [c.turnId, c.arguments.content]), [['turn-next', 'Doubao final reply']]);
  assert.ok(f.events.some(e => e.type === 'turn_end' && e.turnId === 'turn-cancel' && e.stopReason === 'cancelled'));
});

test('v2 auth failure reports error and idle once without resend or send_message publication', async t => {
  const f = await setupBridge(t);
  f.stream.write(sse('dispatch', dispatch('turn-auth', 'authfail')));
  await waitFor(() => f.events.some(e => e.type === 'idle' && e.turnId === 'turn-auth'), 10000);

  const errEvent = f.events.find(e => e.type === 'error' && e.turnId === 'turn-auth');
  assert.ok(errEvent);
  assert.match(errEvent.message, /sign-in/);
  assert.equal(f.toolCalls.length, 0);
  assert.equal((await f.records()).filter(a => a.includes('create')).length, 1);
  assert.equal(f.errors.length, 1);
});

test('v2 pending native approval fails closed and stops the live task with no send_message publication', async t => {
  const f = await setupBridge(t, { runtimeOptions: { fullAuto: false } });
  process.env.NIA_MOCK_WAIT = 'approval';
  f.stream.write(sse('dispatch', dispatch('turn-approval', 'approval-needed')));
  await waitFor(() => f.events.some(e => e.type === 'idle' && e.turnId === 'turn-approval'), 10000);

  assert.equal(f.toolCalls.length, 0);
  assert.ok(f.events.some(e => e.type === 'error' && e.turnId === 'turn-approval' && /interactive input/.test(e.message)));
  assert.ok((await f.records()).some(a => a.includes('stop')));
});
