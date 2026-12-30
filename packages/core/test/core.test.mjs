import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { verify } from 'node:crypto';
import { once } from 'node:events';
import { chmod, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { BridgeHttp, BridgeSupervisor, Ed25519TokenRefresher, HttpUplink, challengeMessage, createMcpSession, fetchBridgeTools, generateEd25519KeyPair, loadCredentials,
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

test('contractQuery appends custom parameters on full contracts only', async t => {
  const tokenFile = join(await temp(t), 'token');
  await writeFile(tokenFile, 'bearer');
  const queries = [];
  const baseUrl = await server(t, (_req, res, url) => {
    queries.push(url.search);
    json(res, { systemPrompt: 'p', tools: [], ...(url.searchParams.get('mode') === 'ext' && { ext: true }) });
  });
  const ordinary = new HttpUplink({ baseUrl, tokenFile, sessionId: session });
  const custom = new HttpUplink({ baseUrl, tokenFile, sessionId: session, contractQuery: id => (id === session ? { mode: 'ext' } : undefined) });
  t.after(() => { ordinary.close(); custom.close(); });
  assert.equal((await ordinary.contract()).ext, undefined);
  assert.equal((await custom.contract()).ext, true);
  await fetchBridgeTools(new BridgeHttp({ baseUrl, tokenFile }), session);
  assert.deepEqual(queries, [`?sessionId=${session}`, `?sessionId=${session}&mode=ext`, `?sessionId=${session}&toolsOnly=1`]);
});

test('HttpUplink.contract preserves non-empty effort and omits empty or non-string effort', async t => {
  const tokenFile = join(await temp(t), 'token');
  await writeFile(tokenFile, 'bearer');
  const payloads = [
    { systemPrompt: 'p', tools: [], effort: 'high' },
    { systemPrompt: 'p', tools: [], effort: '  medium  ' },
    { systemPrompt: 'p', tools: [], effort: '' },
    { systemPrompt: 'p', tools: [], effort: '   ' },
    { systemPrompt: 'p', tools: [], effort: null },
    { systemPrompt: 'p', tools: [] },
  ];
  let index = 0;
  const baseUrl = await server(t, (_req, res, url) => {
    assert.equal(url.pathname, '/api/bridge/contract');
    json(res, payloads[index++]);
  });
  const uplink = new HttpUplink({ baseUrl, tokenFile, sessionId: session });
  t.after(() => uplink.close());
  assert.equal((await uplink.contract()).effort, 'high');
  assert.equal((await uplink.contract()).effort, 'medium');
  for (let i = 2; i < payloads.length; i++) {
    const c = await uplink.contract();
    assert.equal(Object.hasOwn(c, 'effort'), false);
    assert.equal(c.effort, undefined);
  }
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
      assert.equal(url.search, liveOriginSupported ? '?capabilities=file-transfer,live-origin,live-origin-range' : '?capabilities=file-transfer');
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
      assert.equal(url.search, liveOriginSupported ? '?capabilities=file-transfer,live-origin,live-origin-range' : '?capabilities=file-transfer');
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
  const tool = (name, deferLoading, namespace) => ({ name, deferLoading, namespace, description: 'Example', inputSchema: { type: 'object' } });
  const initialTools = [tool('send_message', false, 'nia-core'), tool('list_items', true, 'inventory')];
  const requests = [];
  const contractRequests = [];
  const baseUrl = await server(t, async (req, res, url) => {
    if (url.pathname === '/api/bridge/contract') {
      assert.equal(req.method, 'GET');
      assert.equal(url.searchParams.get('sessionId'), session);
      assert.equal(url.searchParams.get('toolsOnly'), '1');
      contractRequests.push(req.headers.authorization);
      return json(res, { tools: initialTools });
    }
    assert.equal(url.pathname, '/api/bridge/tool-call');
    requests.push({ auth: req.headers.authorization, ...await readJson(req) });
    json(res, { content: [{ type: 'text', text: 'success' }], isError: false });
  });
  let turnLookups = 0;
  const relay = await createMcpSession({ tools: initialTools,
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
    assert.equal(contractRequests.length, 0, 'tools/list uses the local socket without HTTP');
    const found = await call('tools/call', { name: 'nia_search_tools', arguments: { query: 'items Example', namespace: 'inventory' } });
    assert.equal(JSON.parse(found.content[0].text)[0].inputSchema.type, 'object');
    assert.equal(contractRequests.length, 1);
    assert.equal((await call('tools/call', { name: 'list_items' })).isError, true);
    assert.equal((await call('tools/call', { name: 'not_in_catalog' })).isError, true);
    assert.equal(contractRequests.length, 1, 'direct non-eager calls fail locally without refreshing');
    assert.equal((await call('tools/call', { name: 'nia_call_tool', arguments: { name: 'not_in_catalog', arguments: {} } })).isError, true);
    assert.equal(contractRequests.length, 2, 'nia_call_tool refreshes once on local miss');
    assert.equal((await call('tools/call', { name: 'send_message', arguments: [] })).isError, true);
    assert.equal((await call('tools/call', { name: 'nia_call_tool', arguments: { name: 'send_message', arguments: [] } })).isError, true);
    assert.equal((await call('tools/call', { name: 'nia_call_tool', arguments: { name: '', arguments: {} } })).isError, true);
    assert.equal(contractRequests.length, 2, 'invalid arguments and empty names fail without refreshing');
    assert.equal(turnLookups, 0, 'catalog searches and invalid tools cannot prove prompt admission');
    await call('tools/call', { name: 'send_message', arguments: { text: 'hello' } });
    await writeFile(tokenFile, 'rotated');
    const invoked = await call('tools/call', { name: 'nia_call_tool', arguments: { name: 'list_items', arguments: { page: 3 } } });
    assert.deepEqual(invoked.content, [{ type: 'text', text: 'success' }]);
    assert.equal(contractRequests.length, 2, 'local catalog hit skips extra contract fetch');
    assert.deepEqual(requests.map(({ auth, name }) => [auth, name]), [['Bearer initial', 'send_message'], ['Bearer rotated', 'list_items']]);
    assert.deepEqual(requests[1].arguments, { page: 3 });
    assert.equal(requests[1].sessionId, session);
    assert.equal(requests[1].turnId, 'turn');
    assert.equal(turnLookups, 2);
  } finally { child.stdin.end(); await exit; await relay.close(); }
});

test('stdio MCP hot-refreshes tools on search, coalesces concurrent searches, refreshes on call miss and surfaces refresh errors', async t => {
  const tokenFile = join(await temp(t), 'token');
  await writeFile(tokenFile, 'bearer');
  const tool = (name, deferLoading, namespace, description = 'Example', inputSchema = { type: 'object' }) =>
    ({ name, deferLoading, namespace, description, inputSchema });
  const initialTools = [
    tool('send_message', false, 'nia-core'),
    tool('list_items', true, 'inventory', 'List v1', { type: 'object', properties: { v1: { type: 'string' } } }),
    tool('legacy_tool', true, 'legacy', 'To be removed'),
  ];
  let liveTools = [
    tool('send_message', false, 'nia-core'),
    tool('list_items', true, 'inventory', 'List v2', { type: 'object', properties: { v2: { type: 'number' } } }),
    tool('mac_read', true, 'mac', 'Read Mac file', { type: 'object', properties: { path: { type: 'string' } } }),
  ];
  let contractStatus = 200;
  let contractGate;
  let contractCalls = 0;
  const toolCalls = [];
  const baseUrl = await server(t, async (req, res, url) => {
    if (url.pathname === '/api/bridge/contract') {
      assert.equal(req.method, 'GET');
      assert.equal(url.searchParams.get('sessionId'), session);
      assert.equal(url.searchParams.get('toolsOnly'), '1');
      contractCalls++;
      if (contractGate) await contractGate;
      if (contractStatus !== 200) return json(res, { error: 'boom' }, contractStatus);
      return json(res, { tools: liveTools });
    }
    assert.equal(url.pathname, '/api/bridge/tool-call');
    const body = await readJson(req);
    toolCalls.push(body);
    return json(res, { content: `called:${body.name}` });
  });
  let turnLookups = 0;
  const relay = await createMcpSession({ tools: initialTools,
    getTurnId: async () => { turnLookups++; return 'turn-hot'; } });
  const child = spawn(process.execPath, [mcpEntry], { env: { ...process.env, NIA_BRIDGE_MCP_SOCKET: relay.socketPath,
    NIA_BRIDGE_SERVER_URL: baseUrl, NIA_BRIDGE_SESSION_ID: session, NIA_BRIDGE_TOKEN_FILE: tokenFile }, stdio: ['pipe', 'pipe', 'inherit'] });
  const exit = once(child, 'exit');
  const pending = new Map();
  const rl = createInterface({ input: child.stdout });
  rl.on('line', line => {
    const frame = JSON.parse(line);
    const resolve = pending.get(frame.id);
    if (resolve) { pending.delete(frame.id); resolve(frame.result); }
  });
  let nextId = 0;
  const call = (method, params) => {
    const id = ++nextId;
    return new Promise(resolve => {
      pending.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n');
    });
  };
  try {
    assert.deepEqual((await call('tools/list')).tools.map(entry => entry.name), ['send_message', 'nia_search_tools', 'nia_call_tool']);
    assert.equal(contractCalls, 0);

    // Direct nia_call_tool on a newly added tool refreshes once on local cache miss and succeeds.
    const directNew = await call('tools/call', { name: 'nia_call_tool', arguments: { name: 'mac_read', arguments: { path: '/tmp/a' } } });
    assert.deepEqual(directNew.content, [{ type: 'text', text: 'called:mac_read' }]);
    assert.equal(contractCalls, 1);
    assert.equal(turnLookups, 1);

    // Second nia_call_tool on the same tool hits the updated local catalog without another contract request.
    const cachedHit = await call('tools/call', { name: 'nia_call_tool', arguments: { name: 'mac_read', arguments: { path: '/tmp/b' } } });
    assert.deepEqual(cachedHit.content, [{ type: 'text', text: 'called:mac_read' }]);
    assert.equal(contractCalls, 1);
    assert.equal(turnLookups, 2);

    // Still-missing tool refreshes once, rejects, and never looks up turnId.
    const stillMissing = await call('tools/call', { name: 'nia_call_tool', arguments: { name: 'does_not_exist', arguments: {} } });
    assert.equal(stillMissing.isError, true);
    assert.equal(contractCalls, 2);
    assert.equal(turnLookups, 2);

    // Dynamic add / schema update / removal + coalescing of concurrent nia_search_tools calls.
    liveTools = [
      tool('send_message', false, 'nia-core'),
      tool('list_items', true, 'inventory', 'List v3', { type: 'object', properties: { v3: { type: 'boolean' } } }),
      tool('mcp_extra', true, 'custom', 'Added dynamically', { type: 'object', properties: { id: { type: 'string' } } }),
    ];
    let release;
    contractGate = new Promise(resolve => { release = resolve; });
    const searchA = call('tools/call', { name: 'nia_search_tools', arguments: { query: 'list' } });
    const searchB = call('tools/call', { name: 'nia_search_tools', arguments: { namespace: 'custom' } });
    const searchRemoved = call('tools/call', { name: 'nia_search_tools', arguments: { query: 'legacy' } });
    await waitFor(() => contractCalls === 3);
    release();
    contractGate = undefined;
    const [resA, resB, resRemoved] = await Promise.all([searchA, searchB, searchRemoved]);
    assert.equal(contractCalls, 3, 'concurrent searches share a single in-flight contract refresh');
    assert.equal(turnLookups, 2, 'search never looks up turnId');
    assert.deepEqual(JSON.parse(resA.content[0].text), [liveTools[1]]);
    assert.deepEqual(JSON.parse(resB.content[0].text), [liveTools[2]]);
    assert.deepEqual(JSON.parse(resRemoved.content[0].text), []);

    // HTTP 500 during refresh returns an explicit error instead of stale results, and keeps local catalog intact.
    contractStatus = 500;
    const failedSearch = await call('tools/call', { name: 'nia_search_tools', arguments: { query: 'list' } });
    assert.equal(failedSearch.isError, true);
    assert.equal(contractCalls, 4);
    const localAfterError = await call('tools/call', { name: 'nia_call_tool', arguments: { name: 'mcp_extra', arguments: { id: '1' } } });
    assert.deepEqual(localAfterError.content, [{ type: 'text', text: 'called:mcp_extra' }]);
    assert.equal(contractCalls, 4, 'failed refresh did not clear the last valid local catalog');
    assert.equal(turnLookups, 3);

    // Subsequent search recovers cleanly once the server returns 200 again.
    contractStatus = 200;
    const recoveredSearch = await call('tools/call', { name: 'nia_search_tools', arguments: { namespace: 'custom' } });
    assert.equal(recoveredSearch.isError, undefined);
    assert.deepEqual(JSON.parse(recoveredSearch.content[0].text), [liveTools[2]]);
    assert.equal(contractCalls, 5);
    assert.deepEqual(toolCalls.map(c => [c.name, c.arguments]), [
      ['mac_read', { path: '/tmp/a' }],
      ['mac_read', { path: '/tmp/b' }],
      ['mcp_extra', { id: '1' }],
    ]);
  } finally { rl.close(); child.stdin.end(); await exit; await relay.close(); }
});

test('fetchBridgeTools retries once on HTTP 401 with reread token and rejects invalid payloads', async t => {
  const tokenFile = join(await temp(t), 'token');
  await writeFile(tokenFile, 'expired');
  const authHeaders = [];
  const expectedTools = [{ name: 'mac_read', description: 'Read', namespace: 'mac', deferLoading: true, inputSchema: { type: 'object' } }];
  let mode = 'rotate';
  const baseUrl = await server(t, async (req, res, url) => {
    assert.equal(req.method, 'GET');
    assert.equal(url.pathname, '/api/bridge/contract');
    assert.equal(url.searchParams.get('sessionId'), session);
    assert.equal(url.searchParams.get('toolsOnly'), '1');
    authHeaders.push(req.headers.authorization);
    if (mode === 'rotate' && authHeaders.length === 1) {
      await writeFile(tokenFile, 'rotated');
      return json(res, { error: 'unauthorized' }, 401);
    }
    if (mode === 'invalid') return json(res, { systemPrompt: 'missing tools' });
    return json(res, { tools: expectedTools });
  });
  const http = new BridgeHttp({ baseUrl, tokenFile });
  const tools = await fetchBridgeTools(http, session);
  assert.deepEqual(tools, expectedTools);
  assert.deepEqual(authHeaders, ['Bearer expired', 'Bearer rotated']);
  mode = 'invalid';
  await assert.rejects(fetchBridgeTools(http, session), /Invalid Bridge tool catalog/);
});

test('nia_search_tools lists full compact directory on empty query, ranks name/namespace hits first, and discloses remaining matches above 25', async t => {
  const tokenFile = join(await temp(t), 'token');
  await writeFile(tokenFile, 'bearer');
  const tool = (name, namespace, description, deferLoading = true, inputSchema = { type: 'object', properties: { x: { type: 'string' } } }) =>
    ({ name, deferLoading, namespace, description, inputSchema });
  const longFirstLine = 'A'.repeat(250);
  const liveTools = [
    tool('send_message', 'nia-core', 'Eager tool', false),
    ...Array.from({ length: 26 }, (_, i) =>
      tool(`alpha_${String(i).padStart(2, '0')}`, 'alpha', `Alpha tool ${i} mentions mac in description\nSecond line details`)),
    tool('hmac_sign', 'crypto', 'Sign HMAC payload'),
    tool('mac_shell', 'mac', `\n  Run command on connected Mac\nSecond line omitted`),
    tool('mac_shell_helper', 'mac', 'Helper for mac_shell'),
    tool('mac_read', 'mac', `${longFirstLine}\nSecond line`),
    tool('no_desc_tool', 'custom', undefined),
  ];
  const baseUrl = await server(t, async (_req, res, url) => {
    assert.equal(url.pathname, '/api/bridge/contract');
    assert.equal(url.searchParams.get('toolsOnly'), '1');
    return json(res, { tools: liveTools });
  });
  const relay = await createMcpSession({ tools: liveTools, getTurnId: async () => 'turn-search' });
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
    const listed = await call('tools/list');
    const searchTool = listed.tools.find(entry => entry.name === 'nia_search_tools');
    assert.match(searchTool.description, /mid-session/i);

    // Empty / whitespace query returns full untruncated compact catalog (all 31 deferred tools, no inputSchema).
    const emptyRes = await call('tools/call', { name: 'nia_search_tools', arguments: {} });
    const catalog = JSON.parse(emptyRes.content[0].text);
    assert.equal(catalog.length, 31);
    assert.deepEqual(catalog[27], { name: 'mac_shell', namespace: 'mac', description: 'Run command on connected Mac' });
    assert.equal(catalog[29].name, 'mac_read');
    assert.equal(catalog[29].description.length, 200);
    assert.ok(catalog[29].description.endsWith('...'));
    assert.deepEqual(catalog[30], { name: 'no_desc_tool', namespace: 'custom', description: '' });
    assert.equal('inputSchema' in catalog[0], false);

    const blankRes = await call('tools/call', { name: 'nia_search_tools', arguments: { query: '   ', namespace: '  ' } });
    assert.deepEqual(JSON.parse(blankRes.content[0].text), catalog);

    // Non-string query or namespace is rejected explicitly without hiding errors.
    assert.equal((await call('tools/call', { name: 'nia_search_tools', arguments: { query: 123 } })).isError, true);
    assert.equal((await call('tools/call', { name: 'nia_search_tools', arguments: { namespace: true } })).isError, true);

    // Filtered query > 25 matches: ranks namespace/name hits ahead of description-only hits and discloses remaining.
    const macRes = await call('tools/call', { name: 'nia_search_tools', arguments: { query: 'mac' } });
    const macPayload = JSON.parse(macRes.content[0].text);
    assert.equal(macPayload.total, 30);
    assert.equal(macPayload.tools.length, 25);
    assert.equal(macPayload.remainingCount, 5);
    assert.deepEqual(macPayload.tools.slice(0, 4).map(entry => entry.name), ['mac_shell', 'mac_shell_helper', 'mac_read', 'hmac_sign']);
    assert.equal(macPayload.tools[0].inputSchema.type, 'object');
    assert.deepEqual(macPayload.remaining, [
      { name: 'alpha_21', namespace: 'alpha' },
      { name: 'alpha_22', namespace: 'alpha' },
      { name: 'alpha_23', namespace: 'alpha' },
      { name: 'alpha_24', namespace: 'alpha' },
      { name: 'alpha_25', namespace: 'alpha' },
    ]);

    // Namespace filter > 25 matches also discloses remaining tools explicitly.
    const nsRes = await call('tools/call', { name: 'nia_search_tools', arguments: { namespace: 'alpha' } });
    const nsPayload = JSON.parse(nsRes.content[0].text);
    assert.equal(nsPayload.total, 26);
    assert.equal(nsPayload.tools.length, 25);
    assert.equal(nsPayload.remainingCount, 1);
    assert.deepEqual(nsPayload.remaining, [{ name: 'alpha_25', namespace: 'alpha' }]);

    // Exact name match ranks ahead of prefix match and returns plain array when <= 25.
    const exactRes = await call('tools/call', { name: 'nia_search_tools', arguments: { query: 'mac_shell' } });
    const exactPayload = JSON.parse(exactRes.content[0].text);
    assert.equal(Array.isArray(exactPayload), true);
    assert.deepEqual(exactPayload.map(entry => entry.name), ['mac_shell', 'mac_shell_helper']);
  } finally { child.stdin.end(); await exit; await relay.close(); }
});

test('supervisor opens unified /api/mcp-tunnel/stream for localMcpConfig and forwards JSON-RPC calls to local HTTP MCP', async t => {
  const tokenFile = join(await temp(t), 'token');
  await writeFile(tokenFile, 'bearer');
  const localRequests = [];
  const localMcpUrl = await server(t, async (req, res) => {
    const body = await readJson(req);
    localRequests.push({ method: body.method, sessionId: req.headers['mcp-session-id'] });
    if (body.method === 'initialize') {
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'local-sess-1' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'local-demo', version: '1.0.0' } } }));
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'ping', inputSchema: { type: 'object' } }] } }));
  });

  let tunnelStream;
  let tunnelQuery;
  const tunnelResults = [];
  const baseUrl = await server(t, async (req, res, url) => {
    if (url.pathname === '/api/bridge/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
      return;
    }
    if (url.pathname === '/api/mcp-tunnel/stream') {
      assert.equal(req.headers.authorization, 'Bearer bearer');
      tunnelQuery = Object.fromEntries(url.searchParams.entries());
      tunnelStream = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
      return;
    }
    if (url.pathname === '/api/mcp-tunnel/result') {
      assert.equal(req.headers.authorization, 'Bearer bearer');
      tunnelResults.push(await readJson(req));
      return json(res, { ok: true });
    }
    return json(res, { error: `unexpected ${url.pathname}` }, 404);
  });

  const supervisor = new BridgeSupervisor({
    baseUrl,
    tokenFile,
    idleMs: 60_000,
    localMcpConfig: {
      'wechat-reply': { url: localMcpUrl },
    },
    createAdapter: () => ({
      async dispatch() {},
      cancel() {},
      isActive: () => false,
      close() {},
    }),
  });
  const running = supervisor.start();
  try {
    await waitFor(() => tunnelStream);
    assert.deepEqual(tunnelQuery, { servers: 'wechat-reply' });
    tunnelStream.write(sse('mcp_rpc', {
      protocolVersion: 1,
      requestId: 'req-init',
      serverName: 'wechat-reply',
      message: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'nia-teams', version: '1.0.0' } } },
    }));
    await waitFor(() => tunnelResults.length === 1);
    assert.equal(tunnelResults[0].requestId, 'req-init');
    assert.equal(tunnelResults[0].ok, true);
    tunnelStream.write(sse('mcp_rpc', {
      protocolVersion: 1,
      requestId: 'req-list',
      serverName: 'wechat-reply',
      message: { jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} },
    }));
    await waitFor(() => tunnelResults.length === 2);
    assert.equal(tunnelResults[1].protocolVersion, 1);
    assert.equal(tunnelResults[1].requestId, 'req-list');
    assert.equal(tunnelResults[1].ok, true);
    assert.deepEqual(tunnelResults[1].message, {
      jsonrpc: '2.0',
      id: 7,
      result: { tools: [{ name: 'ping', inputSchema: { type: 'object' } }] },
    });
    assert.deepEqual(localRequests.map(r => r.method), ['initialize', 'tools/list']);
    assert.equal(localRequests[1].sessionId, 'local-sess-1');
  } finally {
    await supervisor.close();
    await running;
  }
});
