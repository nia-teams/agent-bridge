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
