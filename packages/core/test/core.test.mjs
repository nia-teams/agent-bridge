import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { verify } from 'node:crypto';
import { once } from 'node:events';
import { chmod, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { BridgeHttp, BridgeSupervisor, Ed25519TokenRefresher, HttpUplink, challengeMessage, createMcpSession, generateEd25519KeyPair, loadCredentials,
  mcpEntry, parseBridgeSse, readBridgeStream, saveCredentials, signMessage } from '../dist/index.js';
import { liveOriginSupported } from '../dist/workspace.js';
import { json, readJson, secondSession, server, session, sse, temp, waitFor } from './helpers.mjs';

test('SSE handles Unicode split across chunks, CRLF, multiple data lines, keepalive and incomplete records', async () => {
  const bytes = Buffer.from(': heartbeat\r\n\r\nevent: dispatch\r\ndata: {"text":\r\ndata: "你好"}\r\n\r\nevent: message\r\ndata: {"text":"旧"}\r\n\r\nevent: cancel\ndata: {}\n');
  const stream = new ReadableStream({ start(c) { for (const byte of bytes) c.enqueue(Uint8Array.of(byte)); c.close(); } });
  const messages = [];
  for await (const frame of parseBridgeSse(stream)) messages.push(frame);
  assert.deepEqual(messages, [{ type: 'dispatch', text: '你好' }, { type: 'message', text: '旧' }]);
});

test('uplink seeds and resumes event sequence; retries exact batch, honors partial ACK and rereads the Bearer token', async t => {
  const tokenFile = join(await temp(t), 'token');
  await writeFile(tokenFile, 'initial');
  const posts = [];
  let cursor = 6;
  const baseUrl = await server(t, async (req, res, url) => {
    if (url.pathname.endsWith('/stream')) {
      assert.equal(url.searchParams.get('sessionId'), session);
      res.writeHead(200, { 'X-Bridge-Event-Seq': cursor }).end(sse('cancel', { sessionId: session, deliveryId: 'one' }));
      return;
    }
    const body = await readJson(req);
    assert.equal(body.sessionId, session);
    posts.push({ events: body.events, auth: req.headers.authorization });
    if (posts.length === 1) { await writeFile(tokenFile, 'rotated'); return json(res, {}, 503); }
    const ackSeq = posts.length === 2 ? 6 : posts.length === 3 ? 7 : body.events.at(-1).seq;
    json(res, { ok: true, ackSeq });
  });
  const uplink = new HttpUplink({ baseUrl, tokenFile, sessionId: session, retryMs: 5 });
  t.after(() => uplink.close());
  const http = new BridgeHttp({ baseUrl, tokenFile });
  const receive = async () => {
    for await (const frame of readBridgeStream(http, new AbortController().signal, session, seq => uplink.seedCursor(seq))) {
      assert.equal(frame.deliveryId, 'one');
    }
  };
  await receive();
  const first = uplink.emit('turn_start', { turnId: 'one', deliveryIds: ['one'] });
  const last = uplink.emit('ack', { deliveryId: 'one' });
  assert.deepEqual([first, last], [7, 8]);
  await uplink.waitForAck(first);
  await uplink.waitForAck(last);
  assert.deepEqual(posts.map(p => p.events.map(e => e.seq)), [[7, 8], [7, 8], [7, 8], [8]]);
  assert.deepEqual(posts[0].events, posts[1].events);
  assert.deepEqual(posts.map(p => p.auth), ['Bearer initial', 'Bearer rotated', 'Bearer rotated', 'Bearer rotated']);
  cursor = 12;
  await receive();
  assert.equal(uplink.emit('idle'), 13);
  await uplink.waitForAck(13);
});

test('Ed25519 exchange verifies exact challenge signature, rotates the atomically replaced 0600 token', async t => {
  const dir = await temp(t);
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, 'previous', { mode: 0o644 });
  const { privateKeyPem, publicKeyPem } = generateEd25519KeyPair();
  let current, count = 0;
  const baseUrl = await server(t, async (req, res, url) => {
    assert.equal(req.method, 'POST');
    const body = await readJson(req);
    assert.equal(body.teamId, session);
    if (url.pathname === '/api/agent-bridge/challenge') {
      current = { teamId: session, keyGeneration: 2, challengeId: `c-${++count}`, nonce: `n-${count}`,
        ...(count === 1 ? { expiresInSeconds: 60 } : { expiresAt: new Date(Date.now() + 60_000).toISOString() }) };
      assert.deepEqual(body, { teamId: session });
      return json(res, current);
    }
    assert.equal(url.pathname, '/api/bridge/token');
    assert.equal(body.challengeId, current.challengeId);
    assert.equal(verify(null, Buffer.from(`nia-agent-bridge-auth-v1\n${current.challengeId}\n${session}\n2\n${current.nonce}`),
      publicKeyPem, Buffer.from(body.signature, 'base64')), true);
    return json(res, { token: `token-${count}`, expiresAt: Date.now() + 60 * 60_000 });
  });
  const refresher = new Ed25519TokenRefresher({ credentials: { teamId: session, privateKeyPem, keyGeneration: 2, serverUrl: baseUrl },
    tokenFile, refreshEveryMs: 300 });
  t.after(() => refresher.close());
  const previous = await stat(tokenFile);
  await refresher.start();
  assert.equal((await readFile(tokenFile, 'utf8')).trim(), 'token-1');
  const first = await stat(tokenFile);
  assert.notEqual(previous.ino, first.ino);
  assert.equal(first.mode & 0o777, 0o600);
  await waitFor(async () => (await readFile(tokenFile, 'utf8')).trim() === 'token-2');
  assert.notEqual(first.ino, (await stat(tokenFile)).ino);
  assert.deepEqual(await readdir(dir), ['token']);
});

test('credentials validate keypair, private permissions and symlinks', async t => {
  const configDir = join(await temp(t), 'config');
  const keys = generateEd25519KeyPair();
  const credentials = { ...keys, teamId: session, agentSlug: 'test-agent', agentName: 'Test agent', hostLabel: 'host', issuer: 'issuer',
    serverUrl: 'https://example.test', keyGeneration: 1, pairedAt: new Date().toISOString() };
  const challenge = { teamId: session, challengeId: 'id', nonce: 'nonce', keyGeneration: 1 };
  const message = challengeMessage(challenge);
  assert.ok(verify(null, Buffer.from(message), keys.publicKeyPem, Buffer.from(signMessage(message, keys.privateKeyPem), 'base64')));
  await saveCredentials(credentials, configDir);
  assert.deepEqual(await loadCredentials(configDir), credentials);
  const path = join(configDir, 'credentials.json');
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  await symlink(configDir, `${configDir}-link`);
  await assert.rejects(loadCredentials(`${configDir}-link`), /symbolic link/);
  await chmod(path, 0o644);
  await assert.rejects(loadCredentials(configDir), /private file/);
});

test('one unscoped SSE dispatches independently, uses contract cursor fallback and reaps workers without reconnecting', async t => {
  const tokenFile = join(await temp(t), 'token');
  await writeFile(tokenFile, 'bearer');
  const opened = [], posts = [], contracts = [], dispatches = [], reaped = [];
  let response, release;
  const gate = new Promise(resolve => { release = resolve; });
  const baseUrl = await server(t, async (req, res, url) => {
    assert.equal(req.headers.authorization, 'Bearer bearer');
    if (url.pathname === '/api/bridge/stream') {
      assert.equal(url.search, liveOriginSupported ? '?capabilities=live-origin' : '');
      assert.equal(req.headers.accept, 'text/event-stream');
      opened.push(req);
      response = res;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-bridge-event-seq': 999 });
      res.flushHeaders();
      return;
    }
    if (url.pathname === '/api/bridge/contract') {
      const id = url.searchParams.get('sessionId'); contracts.push(id);
      return json(res, { tools: [], systemPrompt: '', ...(id === secondSession ? { eventSeq: 40 } : {}) });
    }
    assert.equal(url.pathname, '/api/bridge/events');
    const post = await readJson(req);
    posts.push(...post.events.map(event => [post.sessionId, event.seq, event.deliveryId]));
    return json(res, { ok: true, ackSeq: post.events.at(-1).seq });
  });
  const supervisor = new BridgeSupervisor({ baseUrl, tokenFile, idleMs: 60,
    createAdapter: ({ sessionId, uplink }) => ({
      async dispatch(command) {
        assert.equal(command.sessionId, sessionId);
        dispatches.push([sessionId, command.deliveries[0].id]);
        await gate;
        await uplink.waitForAck(uplink.emit('ack', { deliveryId: command.deliveries[0].id }));
      }, cancel() {}, isActive: () => false, close() { reaped.push(sessionId); },
    }),
  });
  const running = supervisor.start();
  const deliver = (type, sessionId, id, eventSeq) => response.write(sse(type, {
    sessionId, eventSeq, turnId: `turn-${id}`, deliveries: [{ id, text: 'test' }],
  }));
  try {
    await waitFor(() => response);
    assert.deepEqual(supervisor.sessionIds, []);
    deliver('message', session, 'one', 4);
    deliver('dispatch', secondSession, 'two');
    await waitFor(() => dispatches.length === 2); // Both entered before either can complete.
    release();
    await waitFor(() => posts.length === 2 && supervisor.sessionIds.length === 0);
    assert.deepEqual(posts.sort(), [[session, 5, 'one'], [secondSession, 41, 'two']]);
    assert.deepEqual([...new Set(reaped)].sort(), [session, secondSession]);
    assert.deepEqual(contracts.sort(), [session, secondSession]);
    deliver('message', session, 'again', 5);
    await waitFor(() => posts.length === 3);
    assert.deepEqual(posts[2], [session, 6, 'again']);
    assert.equal(opened.length, 1);
  } finally { release(); await supervisor.close(); await running; }
});

test('supervisor reports the sanitized delivery rejection and reconnects for replay', async t => {
  const tokenFile = join(await temp(t), 'token');
  await writeFile(tokenFile, 'bearer');
  const errors = [], connections = [];
  const baseUrl = await server(t, (_req, res, url) => {
    if (url.pathname === '/api/bridge/contract') return json(res, { tools: [], systemPrompt: '' });
    assert.equal(url.pathname, '/api/bridge/stream');
    connections.push(res);
    res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
    if (connections.length === 1) res.write(sse('dispatch', {
      sessionId: session, eventSeq: 0, turnId: 'turn', deliveries: [{ id: 'one', text: 'test' }],
    }));
  });
  const supervisor = new BridgeSupervisor({ baseUrl, tokenFile, reconnectMs: 10,
    onError: error => errors.push(error.message),
    createAdapter: () => ({
      async dispatch() { throw new Error('ACP rejected the prompt\n token=private-token'); },
      cancel() {}, isActive: () => false, close() {},
    }),
  });
  const running = supervisor.start();
  try {
    await waitFor(() => connections.length === 2);
    assert.deepEqual(errors, ['Bridge session delivery failed; reconnecting for replay: ACP rejected the prompt token=[redacted]']);
  } finally { await supervisor.close(); await running; }
});

for (const seedFromHeader of [true, false]) test(`scoped SSE reconnects with file token, filters frames and seeds from ${seedFromHeader ? 'header' : 'payload'}`, async t => {
  const tokenFile = join(await temp(t), 'token');
  await writeFile(tokenFile, 'bearer');
  const opened = [], eventPosts = [];
  let response;
  const baseUrl = await server(t, async (req, res, url) => {
    if (url.pathname === '/api/bridge/events') {
      assert.equal(req.headers.authorization, 'Bearer rotated');
      const body = await readJson(req);
      eventPosts.push(body);
      return json(res, { ok: true, ackSeq: body.events.at(-1).seq });
    }
    assert.equal(url.pathname, '/api/bridge/stream');
    assert.equal(url.search, `?sessionId=${session}`);
    opened.push(req.headers.authorization);
    res.writeHead(200, seedFromHeader ? { 'X-Bridge-Event-Seq': 4 } : {});
    if (opened.length === 1) { await writeFile(tokenFile, 'rotated'); return res.end(); }
    response = res;
    res.write(sse('cancel', { sessionId: secondSession, deliveryId: 'ignored', eventSeq: 200 }));
    res.write(sse('cancel', { sessionId: session, deliveryId: 'accepted', ...(seedFromHeader ? {} : { eventSeq: 4 }) }));
  });
  const supervisor = new BridgeSupervisor({ baseUrl, tokenFile, sessionId: session,
    createAdapter: () => assert.fail('cancel must not create an adapter'), idleMs: 40, reconnectMs: 10 });
  const running = supervisor.start();
  try {
    await waitFor(() => eventPosts.length === 1 && supervisor.sessionIds.length === 0);
    assert.deepEqual(opened, ['Bearer bearer', 'Bearer rotated']);
    assert.equal(eventPosts[0].sessionId, session);
    assert.deepEqual(eventPosts[0].events.map(({ seq, deliveryId }) => [seq, deliveryId]), [[5, 'accepted']]);
    response.write(sse('cancel', { sessionId: session, deliveryId: 'after-reap' }));
    await waitFor(() => eventPosts.length === 2);
    assert.deepEqual(eventPosts[1].events.map(({ seq, deliveryId }) => [seq, deliveryId]), [[6, 'after-reap']]);
    assert.equal(opened.length, 2);
  } finally { await supervisor.close(); await running; }
});

test('multiplexed SSE lets cancel overtake a stuck dispatch and fences only that session until the ACK', async t => {
  const tokenFile = join(await temp(t), 'token');
  await writeFile(tokenFile, 'bearer');
  const calls = [], posts = [];
  let stream, staleSignal, cancelReply;
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const baseUrl = await server(t, async (req, res, url) => {
    assert.equal(req.headers.authorization, 'Bearer bearer');
    if (url.pathname === '/api/bridge/stream') {
      assert.equal(url.search, liveOriginSupported ? '?capabilities=live-origin' : '');
      assert.equal(stream, undefined, 'cancellation must not reconnect the shared stream');
      stream = res;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.flushHeaders();
      return;
    }
    if (url.pathname === '/api/bridge/contract') return json(res, { tools: [], systemPrompt: '' });
    assert.equal(url.pathname, '/api/bridge/events');
    const { sessionId, events } = await readJson(req);
    posts.push(...events.map(event => [sessionId, event.seq, event.deliveryId]));
    const respond = () => json(res, { ok: true, ackSeq: events.at(-1).seq });
    if (events.some(event => event.deliveryId === 'cancel')) cancelReply = respond;
    else respond();
  });
  const supervisor = new BridgeSupervisor({ baseUrl, tokenFile,
    createAdapter: ({ sessionId, uplink }) => ({
      async dispatch({ deliveries: [{ id }] }, signal) {
        calls.push([sessionId, id]);
        if (id === 'stale') { staleSignal = signal; await blocked; }
        signal.throwIfAborted();
        await uplink.waitForAck(uplink.emit('ack', { deliveryId: id }));
      },
      cancel() { calls.push([sessionId, 'cancel']); }, isActive: () => false, close() {},
    }),
  });
  const running = supervisor.start();
  const dispatch = (sessionId, id, eventSeq) => stream.write(sse('message', {
    sessionId, eventSeq, turnId: `turn-${id}`, deliveries: [{ id, text: id }],
  }));
  try {
    await waitFor(() => stream);
    dispatch(session, 'stale', 4);
    await waitFor(() => staleSignal);
    stream.write(sse('cancel', { sessionId: session, eventSeq: 4, deliveryId: 'cancel' }));
    dispatch(session, 'fresh', 4);
    dispatch(secondSession, 'independent', 40);
    await waitFor(() => cancelReply && posts.some(([, , id]) => id === 'independent'));
    assert.ok(staleSignal.aborted);
    assert.deepEqual(calls.filter(([id]) => id === session), [[session, 'stale'], [session, 'cancel']]);
    cancelReply();
    cancelReply = undefined;
    await waitFor(() => posts.some(([, , id]) => id === 'fresh'));
    release();
    assert.deepEqual(posts.filter(([id]) => id === session), [[session, 5, 'cancel'], [session, 6, 'fresh']]);
    assert.deepEqual(posts.filter(([id]) => id === secondSession), [[secondSession, 41, 'independent']]);
  } finally { cancelReply?.(); release(); await supervisor.close(); await running; }
});

test('stdio MCP exposes direct and progressive tools, rereads tokens and preserves content blocks', async t => {
  const tokenFile = join(await temp(t), 'token');
  await writeFile(tokenFile, 'initial');
  const requests = [];
  const baseUrl = await server(t, async (req, res, url) => {
    assert.equal(url.pathname, '/api/bridge/tool-call');
    requests.push({ auth: req.headers.authorization, ...await readJson(req) });
    json(res, { content: [{ type: 'text', text: 'success' }], isError: false });
  });
  const tool = (name, deferLoading, namespace) => ({ name, deferLoading, namespace, description: 'Example', inputSchema: { type: 'object' } });
  let turnLookups = 0;
  const relay = await createMcpSession({ tools: [tool('send_message', false, 'nia-core'), tool('list_items', true, 'inventory')],
    getTurnId: async () => { turnLookups++; return 'turn'; } });
  const child = spawn(process.execPath, [mcpEntry], { env: { ...process.env, NIA_BRIDGE_MCP_SOCKET: relay.socketPath,
    NIA_BRIDGE_SERVER_URL: baseUrl, NIA_BRIDGE_SESSION_ID: session, NIA_BRIDGE_TOKEN_FILE: tokenFile }, stdio: ['pipe', 'pipe', 'inherit'] });
  const exit = once(child, 'exit');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const call = async (method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id: ++id }) + '\n');
    const { value } = await lines.next();
    const frame = JSON.parse(value);
    assert.equal(frame.id, id);
    return frame.result;
  };
  try {
    assert.equal((await call('initialize', { protocolVersion: '2024-11-05' })).serverInfo.name, 'nia');
    assert.deepEqual((await call('tools/list')).tools.map(tool => tool.name), ['send_message', 'nia_search_tools', 'nia_call_tool']);
    const found = await call('tools/call', { name: 'nia_search_tools', arguments: { query: 'items Example', namespace: 'inventory' } });
    assert.equal(JSON.parse(found.content[0].text)[0].inputSchema.type, 'object');
    assert.equal((await call('tools/call', { name: 'list_items' })).isError, true);
    assert.equal((await call('tools/call', { name: 'not_in_catalog' })).isError, true);
    assert.equal((await call('tools/call', { name: 'nia_call_tool', arguments: { name: 'not_in_catalog', arguments: {} } })).isError, true);
    assert.equal((await call('tools/call', { name: 'send_message', arguments: [] })).isError, true);
    assert.equal((await call('tools/call', { name: 'nia_call_tool', arguments: { name: 'send_message', arguments: [] } })).isError, true);
    assert.equal(turnLookups, 0, 'catalog searches and invalid tools cannot prove prompt admission');
    await call('tools/call', { name: 'send_message', arguments: { text: 'hello' } });
    await writeFile(tokenFile, 'rotated');
    const invoked = await call('tools/call', { name: 'nia_call_tool', arguments: { name: 'list_items', arguments: { page: 3 } } });
    assert.deepEqual(invoked.content, [{ type: 'text', text: 'success' }]);
    assert.deepEqual(requests.map(({ auth, name }) => [auth, name]), [['Bearer initial', 'send_message'], ['Bearer rotated', 'list_items']]);
    assert.deepEqual(requests[1].arguments, { page: 3 });
    assert.equal(requests[1].sessionId, session);
    assert.equal(requests[1].turnId, 'turn');
    assert.equal(turnLookups, 2);
  } finally { child.stdin.end(); await exit; await relay.close(); }
});
