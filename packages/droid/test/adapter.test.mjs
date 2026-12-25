import assert from 'node:assert/strict';
import { chmod, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BridgeSupervisor } from '@nia-teams/agent-bridge-core';
import { clientBranding, createDroidAdapter, resolveDroidBinary, validateDroidOptions } from '../dist/index.js';
import { json, readJson, server, session, sse, temp, waitFor } from '../../core/test/helpers.mjs';

const binary = fileURLToPath(new URL('./mock-droid.mjs', import.meta.url));
await chmod(binary, 0o755);

const teamId = 'd'.repeat(24);
const groupChatId = 'e'.repeat(24);

async function setup(t, adapterOptions = {}) {
  const dir = await temp(t);
  const tokenFile = join(dir, 'token');
  const token = `fixture.${Buffer.from(JSON.stringify({ teamId })).toString('base64url')}.fixture`;
  await writeFile(tokenFile, token);
  const events = [], calls = [], warnings = [];
  let stream, seq = 0;

  const tools = [
    { name: 'read_history', description: 'Read chat history', inputSchema: { type: 'object', properties: { limit: { type: 'number' } } }, namespace: 'chat', deferLoading: false },
    { name: 'future_tool', description: 'Future Droid tool', inputSchema: { type: 'object', properties: { value: { enum: ['new'] } } }, namespace: 'future', deferLoading: true },
  ];

  const baseUrl = await server(t, async (req, res, url) => {
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    switch (url.pathname) {
      case '/api/bridge/stream':
        stream = res;
        return res.writeHead(200, { 'content-type': 'text/event-stream', 'x-bridge-event-seq': '0' }).flushHeaders();
      case '/api/bridge/contract':
        return json(res, { issuer: baseUrl, eventSeq: seq, systemPrompt: 'Droid contract prompt.', tools });
      case '/api/bridge/events': {
        const body = await readJson(req);
        assert.equal(body.protocolVersion, 2);
        for (const event of body.events) {
          assert.equal(event.seq, ++seq);
          events.push(event);
        }
        return json(res, { ok: true, ackSeq: seq });
      }
      case '/api/bridge/tool-call': {
        const body = await readJson(req);
        calls.push(body);
        if (body.name === 'future_tool') return json(res, { content: '{"future":true}' });
        return json(res, { content: 'history ok' });
      }
      default:
        assert.fail(`Unexpected path ${url.pathname}`);
    }
  });

  const supervisor = new BridgeSupervisor({
    baseUrl,
    tokenFile,
    sessionId: session,
    batchMs: 5,
    createAdapter: options => createDroidAdapter(options, {
      stateDir: dir,
      cwd: dir,
      droidBin: binary,
      approvalTimeoutMs: 1000,
      onError: error => warnings.push(error.message),
      ...adapterOptions,
    }),
  });
  const running = supervisor.start();
  const close = async () => {
    const stop = supervisor.close();
    stream?.end();
    await stop;
    await running;
  };
  t.after(close);
  await waitFor(() => stream);

  const send = (type, body) => stream.write(sse(type, { sessionId: session, ...body }));
  const dispatch = (turnId, text, deliveryId = turnId) =>
    send('dispatch', { turnId, groupChatId, deliveries: [{ id: deliveryId, text, messageId: `m-${deliveryId}` }] });
  const idle = turnId => waitFor(() => events.some(e => e.type === 'idle' && e.turnId === turnId), 10_000);
  const logs = async () => (await readFile(join(dir, 'mock-log.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));

  return { dir, events, calls, warnings, send, dispatch, idle, logs, close };
}

test('validateDroidOptions accepts all Factory effort/autonomy values and rejects invalid ones', () => {
  for (const effort of ['none', 'dynamic', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    validateDroidOptions({ cwd: '.', effort });
  }
  for (const autonomy of ['off', 'low', 'medium', 'high']) {
    validateDroidOptions({ cwd: '.', autonomy });
  }
  validateDroidOptions({ cwd: '.', model: 'claude-sonnet-4-5' });
  for (const bad of [{ effort: 'unsafe' }, { autonomy: 'bypass' }, { effort: '' }, { autonomy: '' }, { model: '' }]) {
    assert.throws(() => validateDroidOptions({ cwd: '.', ...bad }), /Invalid/);
  }
});

test('resolveDroidBinary accepts executable Unix scripts and rejects non-executable, missing, and batch launchers', async t => {
  const dir = await temp(t);
  const ok = join(dir, 'mock.mjs');
  await writeFile(ok, '#!/usr/bin/env node\n', { mode: 0o755 });
  assert.equal(await resolveDroidBinary(ok), ok);

  const nonExec = join(dir, 'readable.mjs');
  await writeFile(nonExec, '#!/usr/bin/env node\n', { mode: 0o644 });
  await assert.rejects(resolveDroidBinary(nonExec), /make .* executable/);
  await assert.rejects(resolveDroidBinary(join(dir, 'missing')), /Cannot find droid/);

  const batch = join(dir, 'droid.cmd');
  await writeFile(batch, '@echo off\n');
  await assert.rejects(resolveDroidBinary(batch), /native executable/);

  const prevDroid = process.env.DROID_BIN;
  const prevNia = process.env.NIA_DROID_BIN;
  delete process.env.NIA_DROID_BIN;
  process.env.DROID_BIN = ok;
  try {
    assert.equal(await resolveDroidBinary(), ok);
  } finally {
    if (prevDroid === undefined) delete process.env.DROID_BIN; else process.env.DROID_BIN = prevDroid;
    if (prevNia === undefined) delete process.env.NIA_DROID_BIN; else process.env.NIA_DROID_BIN = prevNia;
  }
});

test('Factory branding is a 256x256 PNG below 64 KiB', () => {
  assert.equal(clientBranding.clientName, 'Factory Droid');
  const bytes = Buffer.from(clientBranding.avatar.split(',')[1], 'base64');
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.ok(bytes.length < 65536);
  assert.equal(bytes.readUInt32BE(16), 256);
  assert.equal(bytes.readUInt32BE(20), 256);
});

test('real SDK initializes, streams v2 events, routes stdio MCP, resumes durably, and falls back only on SessionNotFoundError', { timeout: 20_000 }, async t => {
  const h = await setup(t);

  h.dispatch('t1', 'hello');
  await h.idle('t1');

  let log = await h.logs();
  const init = log.find(e => e.frame?.method === 'droid.initialize_session').frame.params;
  assert.equal(init.autonomyLevel, 'high');
  assert.deepEqual(init.systemPrompt, { type: 'preset', preset: 'droid', append: 'Droid contract prompt.' });
  assert.equal(log.find(e => e.started).disableUpdate, 'true');

  const saved = JSON.parse(await readFile(join(h.dir, 'sessions', `${session}.json`), 'utf8')).session_id;
  assert.ok(saved);

  // Verify v2 streaming and assembled message events
  const t1Events = h.events.filter(e => e.turnId === 't1');
  assert.ok(t1Events.some(e => e.type === 'thinking_delta' && e.delta === 'Planning…'));
  assert.equal(t1Events.filter(e => e.type === 'text_delta').map(e => e.delta).join(''), 'Droid response: hello');
  assert.ok(t1Events.some(e => e.type === 'usage' && e.uncachedInput === 10 && e.cachedRead === 5 && e.output === 7 && e.thought === 3));
  assert.ok(t1Events.some(e => e.type === 'message' && e.message?.type === 'assistant' && e.message?.content === 'Droid response: hello'));

  // Second turn resumes saved session and invokes eager + deferred MCP tools
  h.dispatch('t2', 'use tools deferred');
  await h.idle('t2');

  log = await h.logs();
  assert.ok(log.some(e => e.frame?.method === 'droid.load_session' && e.frame.params.sessionId === saved));
  assert.deepEqual(h.calls.map(c => [c.name, c.turnId, c.arguments]), [
    ['read_history', 't2', { limit: 1 }],
    ['future_tool', 't2', { value: 'new' }],
  ]);

  // Deleting persisted Droid session triggers SessionNotFoundError (-32004) -> fallback createSession
  await unlink(join(h.dir, `mock-session-${saved}.json`));
  h.dispatch('t3', 'third');
  await h.idle('t3');

  const fresh = JSON.parse(await readFile(join(h.dir, 'sessions', `${session}.json`), 'utf8')).session_id;
  assert.notEqual(fresh, saved);
  log = await h.logs();
  assert.equal(log.filter(e => e.frame?.method === 'droid.initialize_session').length, 2);
  assert.equal(log.filter(e => e.frame?.method === 'droid.add_user_message').length, 3);
  assert.deepEqual(h.warnings, []);
});

test('explicit model, effort, and autonomy apply on create and updateSettings on resume', { timeout: 15_000 }, async t => {
  const h = await setup(t, { model: 'mock-custom', effort: 'high', autonomy: 'low' });
  h.dispatch('t1', 'first');
  await h.idle('t1');
  h.dispatch('t2', 'second');
  await h.idle('t2');

  const log = await h.logs();
  const init = log.find(e => e.frame?.method === 'droid.initialize_session').frame.params;
  assert.equal(init.modelId, 'mock-custom');
  assert.equal(init.reasoningEffort, 'high');
  assert.equal(init.autonomyLevel, 'low');

  const updated = log.find(e => e.frame?.method === 'droid.update_session_settings').frame.params;
  assert.equal(updated.modelId, 'mock-custom');
  assert.equal(updated.reasoningEffort, 'high');
  assert.equal(updated.autonomyLevel, 'low');
});

test('non-missing load errors fail without creating a replacement session', { timeout: 15_000 }, async t => {
  const h = await setup(t);
  h.dispatch('t1', 'first');
  await h.idle('t1');

  await writeFile(join(h.dir, 'mock-load-error'), 'true');
  h.dispatch('t2', 'second');
  await h.idle('t2');

  const log = await h.logs();
  assert.equal(log.filter(e => e.frame?.method === 'droid.initialize_session').length, 1);
  assert.equal(log.filter(e => e.frame?.method === 'droid.add_user_message').length, 1);
  assert.ok(h.events.some(e => e.type === 'error' && e.turnId === 't2'));
  assert.equal(h.events.find(e => e.type === 'turn_end' && e.turnId === 't2')?.stopReason, 'error');
});

test('tool activity, failed turn, crash turn, duplicate delivery, and cancel behave cleanly', { timeout: 20_000 }, async t => {
  const h = await setup(t);

  // Tool activity + canonical mapping
  h.dispatch('t-act', 'activity copy');
  await h.idle('t-act');
  assert.ok(h.events.some(e => e.type === 'activity' && e.turnId === 't-act' && e.toolName === 'read' && e.arguments?.path === '/workspace/readme.md'));
  assert.ok(h.events.some(e => e.type === 'tool_call_end' && e.turnId === 't-act' && e.toolCallId === 'copy-1' && e.output === 'README contents'));

  // Duplicate delivery ID is ignored
  h.dispatch('t-act', 'activity copy');
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(h.events.filter(e => e.type === 'turn_start' && e.turnId === 't-act').length, 1);

  // Failed turn surfaces error without replaying prompt
  h.dispatch('t-fail', 'fail turn');
  await h.idle('t-fail');
  assert.ok(h.events.some(e => e.type === 'error' && e.turnId === 't-fail'));

  // Crash turn surfaces error without replaying prompt
  h.dispatch('t-crash', 'crash turn');
  await h.idle('t-crash');
  assert.ok(h.events.some(e => e.type === 'error' && e.turnId === 't-crash'));

  // Cancel interrupts native session
  h.dispatch('t-hold', 'hold');
  await waitFor(async () => {
    const entries = await h.logs().catch(() => []);
    return entries.some(e => e.frame?.method === 'droid.add_user_message' && e.frame.params.text === 'hold');
  }, 5000);
  h.send('cancel', { deliveryId: 'cancel-hold' });
  await h.idle('t-hold');
  assert.ok(h.events.some(e => e.type === 'ack' && e.deliveryId === 'cancel-hold'));
  assert.equal(h.events.find(e => e.type === 'turn_end' && e.turnId === 't-hold')?.stopReason, 'cancelled');
});

test('require-approval mode downgrades autonomyLevel to off when resuming a prior fullAuto session', { timeout: 15_000 }, async t => {
  const dir = await temp(t);
  const h1 = await setup(t, { stateDir: dir, cwd: dir, fullAuto: true });
  h1.dispatch('t1', 'hello');
  await h1.idle('t1');
  await h1.close();

  const h2 = await setup(t, { stateDir: dir, cwd: dir, fullAuto: false });
  h2.dispatch('t2', 'second');
  await h2.idle('t2');

  const log = (await readFile(join(dir, 'mock-log.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(log.find(e => e.frame?.method === 'droid.initialize_session')?.frame.params.autonomyLevel, 'high');
  const updated = log.find(e => e.frame?.method === 'droid.update_session_settings')?.frame.params;
  assert.equal(updated?.autonomyLevel, 'off');
});

test('teardown errors in session.close() and transport.close() are caught and reported via onError', { timeout: 10_000 }, async t => {
  const h = await setup(t, {
    sdk: {
      createTransport: () => ({
        async connect() {},
        async close() { throw new Error('transport close failed'); },
      }),
      createSession: async () => ({
        id: 'mock-teardown-session',
        async updateSettings() {},
        async *stream() {
          yield {
            type: 'result',
            subtype: 'success',
            success: true,
            interrupted: false,
            sessionId: 'mock-teardown-session',
            durationMs: 1,
            tokenUsage: null,
            messages: [],
            text: '',
            turnCount: 1,
            error: null,
          };
        },
        async close() { throw new Error('session close failed'); },
      }),
    },
  });
  h.dispatch('t-teardown', 'hello');
  await h.idle('t-teardown');
  assert.equal(h.events.find(e => e.type === 'turn_end' && e.turnId === 't-teardown')?.stopReason, 'end_turn');
  assert.ok(h.warnings.includes('session close failed'));
  assert.ok(h.warnings.includes('transport close failed'));
});
