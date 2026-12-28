import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { BridgeSupervisor } from '../dist/index.js';
import { json, server, session, sse, temp, waitFor } from './helpers.mjs';

for (const status of [403, 404]) {
  test(`HTTP ${status} on stream exits immediately without refreshing and cleanly closes workers`, async t => {
    const tokenFile = join(await temp(t), 'token');
    await writeFile(tokenFile, 'tok-1\n');
    const errors = [];
    let streamAttempts = 0;
    let refreshCalls = 0;
    let workerClosed = 0;
    let dispatched = false;
    let firstStream;

    const baseUrl = await server(t, (_req, res, url) => {
      if (url.pathname === '/api/bridge/contract') return json(res, { tools: [], systemPrompt: '' });
      if (url.pathname === '/api/bridge/events') return json(res, { ok: true, ackSeq: 1 });
      assert.equal(url.pathname, '/api/bridge/stream');
      streamAttempts++;
      if (streamAttempts === 1) {
        firstStream = res;
        res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
        return;
      }
      res.writeHead(status).end();
    });

    const supervisor = new BridgeSupervisor({
      baseUrl,
      tokenFile,
      idleMs: 60_000,
      reconnectMs: 10,
      refreshToken: async () => { refreshCalls++; },
      onError: error => errors.push(error.message),
      createAdapter: () => ({
        async dispatch() { dispatched = true; },
        cancel() {},
        isActive: () => false,
        close() { workerClosed++; },
      }),
    });

    const running = supervisor.start();
    await waitFor(() => firstStream);
    firstStream.write(sse('dispatch', {
      sessionId: session, eventSeq: 0, turnId: 'turn-1', deliveries: [{ id: 'd1', text: 'hello' }],
    }));
    await waitFor(() => dispatched);
    assert.deepEqual(supervisor.sessionIds, [session]);
    firstStream.end();
    await running;

    assert.equal(streamAttempts, 2);
    assert.equal(refreshCalls, 0);
    assert.equal(workerClosed, 1);
    assert.deepEqual(supervisor.sessionIds, []);
    assert.equal(errors.length, 1);
    assert.match(errors[0], new RegExp(`HTTP ${status}`));
  });
}

test('401 without refreshToken retries once immediately and exits cleanly if token is unchanged', async t => {
  const tokenFile = join(await temp(t), 'token');
  await writeFile(tokenFile, 'stale-token\n');
  const auths = [];
  const errors = [];
  const baseUrl = await server(t, (req, res, url) => {
    assert.equal(url.pathname, '/api/bridge/stream');
    auths.push(req.headers.authorization);
    res.writeHead(401).end();
  });

  const supervisor = new BridgeSupervisor({
    baseUrl,
    tokenFile,
    sessionId: session,
    reconnectMs: 60_000,
    onError: error => errors.push(error.message),
    createAdapter: () => assert.fail('must not create adapter'),
  });

  await supervisor.start();
  assert.deepEqual(auths, ['Bearer stale-token', 'Bearer stale-token']);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /HTTP 401/);
});

test('401 without refreshToken recovers when token file rotates concurrently and resets authRetried on open', async t => {
  const tokenFile = join(await temp(t), 'token');
  await writeFile(tokenFile, 'tok-1\n');
  const auths = [];
  const errors = [];
  const baseUrl = await server(t, async (req, res, url) => {
    assert.equal(url.pathname, '/api/bridge/stream');
    auths.push(req.headers.authorization);
    if (auths.length === 1) {
      await writeFile(tokenFile, 'tok-2\n');
      return res.writeHead(401).end();
    }
    if (auths.length === 2) {
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end();
      return;
    }
    if (auths.length === 3) {
      await writeFile(tokenFile, 'tok-3\n');
      return res.writeHead(401).end();
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(sse('supersede', { sessionId: session }));
  });

  const supervisor = new BridgeSupervisor({
    baseUrl,
    tokenFile,
    sessionId: session,
    reconnectMs: 10,
    onError: error => errors.push(error.message),
    createAdapter: () => assert.fail('must not create adapter'),
  });

  await supervisor.start();
  assert.deepEqual(auths, ['Bearer tok-1', 'Bearer tok-2', 'Bearer tok-2', 'Bearer tok-3']);
  assert.deepEqual(errors, []);
});

test('401 with refreshToken refreshes once, recovers immediately, and resets authRetried for later 401s', async t => {
  const tokenFile = join(await temp(t), 'token');
  await writeFile(tokenFile, 'tok-0\n');
  const auths = [];
  const errors = [];
  let refreshCalls = 0;
  const baseUrl = await server(t, (req, res, url) => {
    assert.equal(url.pathname, '/api/bridge/stream');
    auths.push(req.headers.authorization);
    if (auths.length === 1 || auths.length === 3) return res.writeHead(401).end();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (auths.length === 2) return res.end();
    res.end(sse('supersede'));
  });

  const supervisor = new BridgeSupervisor({
    baseUrl,
    tokenFile,
    reconnectMs: 10,
    refreshToken: async () => {
      refreshCalls++;
      await writeFile(tokenFile, `tok-${refreshCalls}\n`);
    },
    onError: error => errors.push(error.message),
    createAdapter: () => assert.fail('must not create adapter'),
  });

  await supervisor.start();
  assert.equal(refreshCalls, 2);
  assert.deepEqual(auths, ['Bearer tok-0', 'Bearer tok-1', 'Bearer tok-1', 'Bearer tok-2']);
  assert.deepEqual(errors, []);
});

test('401 with refreshToken exits cleanly when 2nd stream attempt still returns 401', async t => {
  const tokenFile = join(await temp(t), 'token');
  await writeFile(tokenFile, 'tok-0\n');
  const auths = [];
  const errors = [];
  let refreshCalls = 0;
  const baseUrl = await server(t, (req, res, url) => {
    assert.equal(url.pathname, '/api/bridge/stream');
    auths.push(req.headers.authorization);
    res.writeHead(401).end();
  });

  const supervisor = new BridgeSupervisor({
    baseUrl,
    tokenFile,
    reconnectMs: 60_000,
    refreshToken: async () => {
      refreshCalls++;
      await writeFile(tokenFile, `tok-${refreshCalls}\n`);
    },
    onError: error => errors.push(error.message),
    createAdapter: () => assert.fail('must not create adapter'),
  });

  await supervisor.start();
  assert.equal(refreshCalls, 1);
  assert.deepEqual(auths, ['Bearer tok-0', 'Bearer tok-1']);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /HTTP 401/);
});

test('401 with refreshToken that throws reports error and exits cleanly without retrying', async t => {
  const tokenFile = join(await temp(t), 'token');
  await writeFile(tokenFile, 'tok-0\n');
  const auths = [];
  const errors = [];
  let refreshCalls = 0;
  const baseUrl = await server(t, (req, res, url) => {
    assert.equal(url.pathname, '/api/bridge/stream');
    auths.push(req.headers.authorization);
    res.writeHead(401).end();
  });

  const supervisor = new BridgeSupervisor({
    baseUrl,
    tokenFile,
    reconnectMs: 60_000,
    refreshToken: async () => {
      refreshCalls++;
      throw new Error('pairing revoked');
    },
    onError: error => errors.push(error.message),
    createAdapter: () => assert.fail('must not create adapter'),
  });

  await supervisor.start();
  assert.equal(refreshCalls, 1);
  assert.deepEqual(auths, ['Bearer tok-0']);
  assert.deepEqual(errors, ['pairing revoked']);
});

test('non-auth stream error (503) continues backoff retry without refreshing and recovers', async t => {
  const tokenFile = join(await temp(t), 'token');
  await writeFile(tokenFile, 'tok-0\n');
  const errors = [];
  let attempts = 0;
  let refreshCalls = 0;
  const baseUrl = await server(t, (_req, res, url) => {
    assert.equal(url.pathname, '/api/bridge/stream');
    attempts++;
    if (attempts <= 2) return res.writeHead(503).end();
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end(sse('supersede'));
  });

  const supervisor = new BridgeSupervisor({
    baseUrl,
    tokenFile,
    reconnectMs: 10,
    refreshToken: async () => { refreshCalls++; },
    onError: error => errors.push(error.message),
    createAdapter: () => assert.fail('must not create adapter'),
  });

  await supervisor.start();
  assert.equal(attempts, 3);
  assert.equal(refreshCalls, 0);
  assert.equal(errors.length, 2);
  assert.ok(errors.every(message => /HTTP 503/.test(message)));
});

test('exponentially backs off when replayed dispatch frames fail and resets backoff after a frame succeeds', async t => {
  const tokenFile = join(await temp(t), 'token');
  await writeFile(tokenFile, 'tok-0\n');
  const connectTimes = [];
  const errors = [];
  let dispatchCalls = 0;
  let successStream;
  let successEndedAt = 0;

  const baseUrl = await server(t, (_req, res, url) => {
    if (url.pathname === '/api/bridge/contract') return json(res, { tools: [], systemPrompt: '', eventSeq: 0 });
    if (url.pathname === '/api/bridge/events') return json(res, { ok: true, ackSeq: 1 });
    assert.equal(url.pathname, '/api/bridge/stream');
    connectTimes.push(Date.now());
    const attempt = connectTimes.length;
    res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
    if (attempt <= 4) {
      if (attempt === 4) successStream = res;
      res.write(sse('dispatch', {
        sessionId: session, eventSeq: 0, turnId: 'turn-1', deliveries: [{ id: 'd1', text: 'hello' }],
      }));
      return;
    }
    res.end(sse('supersede'));
  });

  const supervisor = new BridgeSupervisor({
    baseUrl,
    tokenFile,
    reconnectMs: 40,
    onError: error => errors.push(error.message),
    createAdapter: () => ({
      async dispatch() {
        dispatchCalls++;
        if (dispatchCalls <= 3) throw new Error(`transient failure #${dispatchCalls}`);
        // 4th attempt succeeds; end the stream after settlement (onSettled) to verify delay was reset.
        setImmediate(() => {
          successEndedAt = Date.now();
          successStream?.end();
        });
      },
      cancel() {},
      isActive: () => false,
      close() {},
    }),
  });

  await supervisor.start();
  assert.equal(connectTimes.length, 5);
  assert.equal(dispatchCalls, 4);
  assert.equal(errors.length, 3);

  const gap1 = connectTimes[1] - connectTimes[0]; // ~40ms
  const gap2 = connectTimes[2] - connectTimes[1]; // ~80ms
  const gap3 = connectTimes[3] - connectTimes[2]; // ~160ms
  const gapAfterSuccess = connectTimes[4] - successEndedAt; // reset to ~40ms (would be ~320ms without reset)

  assert.ok(gap1 >= 30, `expected first backoff >= 30ms, got ${gap1}ms`);
  assert.ok(gap2 >= 65, `expected second backoff >= 65ms, got ${gap2}ms`);
  assert.ok(gap3 >= 130, `expected third backoff >= 130ms, got ${gap3}ms`);
  assert.ok(gap3 > gap1 * 2, `expected exponential growth: gap1=${gap1}ms, gap2=${gap2}ms, gap3=${gap3}ms`);
  assert.ok(gapAfterSuccess < 140, `expected backoff reset after success (< 140ms), got ${gapAfterSuccess}ms`);
});

for (const kind of ['cancel', 'card_action']) {
  test(`resets reconnect backoff after ${kind} frame succeeds`, async t => {
    const tokenFile = join(await temp(t), 'token');
    await writeFile(tokenFile, 'tok-0\n');
    const connectTimes = [];
    let ackCount = 0;
    let resetStream;
    let resetEndedAt = 0;
    let dispatchCalls = 0;

    const baseUrl = await server(t, (req, res, url) => {
      if (url.pathname === '/api/bridge/contract') return json(res, { tools: [], systemPrompt: '', eventSeq: 0 });
      if (url.pathname === '/api/bridge/events') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}');
          const seq = parsed.events?.at(-1)?.seq ?? ++ackCount;
          ackCount = Math.max(ackCount, seq);
          json(res, { ok: true, ackSeq: ackCount });
        });
        return;
      }
      assert.equal(url.pathname, '/api/bridge/stream');
      connectTimes.push(Date.now());
      const attempt = connectTimes.length;
      res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
      if (attempt <= 2) {
        res.write(sse('dispatch', {
          sessionId: session, eventSeq: 0, turnId: 'turn-1', deliveries: [{ id: 'd1', text: 'hello' }],
        }));
        return;
      }
      if (attempt === 3) {
        resetStream = res;
        if (kind === 'cancel') {
          res.write(sse('cancel', { sessionId: session, eventSeq: 0, deliveryId: 'cancel-1' }));
        } else {
          res.write(sse('card_action', {
            sessionId: session, eventSeq: 0, deliveryId: 'card-1', cardId: 'c1', decision: 'approved',
          }));
        }
        return;
      }
      res.end(sse('supersede'));
    });

    const supervisor = new BridgeSupervisor({
      baseUrl,
      tokenFile,
      reconnectMs: 40,
      onError: () => {},
      createAdapter: () => ({
        async dispatch() {
          dispatchCalls++;
          throw new Error('fail dispatch to grow backoff');
        },
        cancel() {},
        cardAction() {},
        isActive: () => false,
        close() {},
      }),
    });

    const running = supervisor.start();
    await waitFor(() => ackCount >= 1 && resetStream);
    await new Promise(resolve => setTimeout(resolve, 15));
    resetEndedAt = Date.now();
    resetStream.end();

    await running;
    assert.equal(dispatchCalls, 2);
    assert.equal(connectTimes.length, 4);
    const gapBeforeReset = connectTimes[2] - connectTimes[1]; // ~80ms (next delay would be ~160ms without reset)
    const gapAfterReset = connectTimes[3] - resetEndedAt; // reset to ~40ms
    assert.ok(gapBeforeReset >= 65, `expected backoff to have grown before ${kind} (>= 65ms), got ${gapBeforeReset}ms`);
    assert.ok(gapAfterReset < 120, `expected backoff reset after ${kind} (< 120ms), got ${gapAfterReset}ms`);
  });
}
