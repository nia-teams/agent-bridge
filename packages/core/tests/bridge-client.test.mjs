import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeClient, formatError } from '../dist/index.js';
import { fixture, message, until, sessionId, contract } from './helpers.mjs';

test('challenge → signed lease → hello/ready, heartbeat, concurrent dedup, and reconnect replay', async t => {
  const f = await fixture(t); const errors = [];
  const bridge = new BridgeClient(f.credentials, { heartbeatMs: 15, reconnectBaseMs: 10, onError: error => errors.push(error) });
  t.after(() => bridge.close());
  let count = 0; let accept;
  bridge.onThreadMessage(async () => { count++; await new Promise(resolve => { accept = resolve; }); });
  await bridge.start();
  assert.deepEqual(await bridge.rpc('group_chat.history', { sessionId }), { text: 'Earlier chat' });
  const frame = message(); f.send(frame); f.send(frame);
  await until(() => count === 1); assert.equal(f.frames.filter(frame => frame.type === 'ack').length, 0);
  accept();
  await until(() => f.frames.filter(frame => frame.type === 'ack').length === 2);
  await until(() => f.frames.some(frame => frame.type === 'heartbeat'));
  f.holdRpc.add('group_chat.history');
  const failed = assert.rejects(bridge.rpc('group_chat.history', { sessionId }), /disconnected/);
  await until(() => f.rpcs.filter(rpc => rpc.method === 'group_chat.history').length === 2);
  const old = f.socket; f.socket.terminate(); await failed;
  await until(() => f.socket !== old, 'new handshake');
  f.send(frame);
  await until(() => f.frames.filter(frame => frame.type === 'ack').length === 3);
  assert.equal(count, 1); assert.equal(f.connections, 2);
  assert.equal(f.requests.filter(request => request.path.endsWith('/challenge')).length, 2);
  bridge.close(); await assert.rejects(bridge.start(), /closed/);
});
test('a socket error before ready rejects start without waiting for close', async t => {
  const f = await fixture(t); f.holdReady = true;
  const errors = [];
  const bridge = new BridgeClient(f.credentials, { reconnectBaseMs: 30_000, onError: error => errors.push(error) });
  t.after(() => bridge.close());
  const startResult = bridge.start().catch(error => error);
  await until(() => f.waitingReady, 'hello before ready');
  const socket = bridge.socket;
  const terminate = t.mock.method(socket, 'terminate', () => {});
  try {
    const error = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    socket.emit('error', error);
    await until(() => errors.length === 1, 'pre-ready error before close');
    assert.equal(await startResult, error);
    assert.equal(errors[0], error);
    assert.equal(terminate.mock.callCount(), 1);
  } finally {
    terminate.mock.restore(); socket.terminate();
  }
});

test('an abnormal WebSocket close combines its reason and local error, without carrying it to the next socket', async t => {
  const f = await fixture(t); const errors = [];
  const bridge = new BridgeClient(f.credentials, { reconnectBaseMs: 10, onError: error => errors.push(formatError(error)) });
  t.after(() => bridge.close()); await bridge.start();
  // Let the peer's close frame arrive after the local error so both are present.
  const socket = bridge.socket;
  const terminate = t.mock.method(socket, 'terminate', () => {});
  socket.emit('error', Object.assign(new Error('read failed'), { code: 'ECONNRESET', syscall: 'read' }));
  terminate.mock.restore();
  f.socket.close(1011, ' réstarting\r\n token=do-not-log ');
  await until(() => errors.length > 0);
  assert.match(errors[0], /^Agent Bridge disconnected \(1011, reason=réstarting token=\[redacted\]\); reconnecting; cause: read failed \(ECONNRESET\)/);
  assert.doesNotMatch(errors[0], /[\r\n]|do-not-log/);
  await until(() => f.connections === 2 && bridge.isReady());
  assert.equal(errors.length, 1);
  f.socket.close(1012, 'restarting again');
  await until(() => errors.length > 1);
  assert.equal(errors[1].split('; proxy=')[0], 'Agent Bridge disconnected (1012, reason=restarting again); reconnecting');
});

test('heartbeat idle timeout is reported before termination, without a duplicate generic disconnect', async t => {
  const f = await fixture(t); f.ignoreHeartbeats = true;
  const errors = [];
  const bridge = new BridgeClient(f.credentials, { heartbeatMs: 10, idleTimeoutMs: 100, reconnectBaseMs: 10,
    onError: error => errors.push({ message: error.message, wasReady: bridge.isReady() }),
  });
  t.after(() => bridge.close()); await bridge.start();
  await until(() => errors.length > 0);
  f.ignoreHeartbeats = false;
  await until(() => f.connections === 2 && bridge.isReady());
  assert.deepEqual(errors, [{ message: 'Agent Bridge heartbeat idle timeout (100ms without incoming frames); reconnecting', wasReady: true }]);
});

test('failed acceptance is retried and RPC timeout/abort clean up', async t => {
  const f = await fixture(t); const bridge = new BridgeClient(f.credentials, { rpcTimeoutMs: 40 });
  t.after(() => bridge.close()); let attempts = 0;
  bridge.onThreadMessage(() => { if (++attempts === 1) throw new Error('transient'); });
  await bridge.start(); const frame = message(); f.send(frame);
  await until(() => attempts === 1); assert.equal(f.frames.filter(frame => frame.type === 'ack').length, 0);
  f.send(frame); await until(() => f.frames.some(frame => frame.type === 'ack')); assert.equal(attempts, 2);
  f.holdRpc.add('group_chat.history');
  await assert.rejects(bridge.rpc('group_chat.history', { sessionId }), /timeout/);
  const abort = new AbortController();
  const pending = bridge.rpc('group_chat.history', { sessionId }, abort.signal); abort.abort();
  await assert.rejects(pending, /aborted/);
});
test('rotated keys fail before lease and superseded host stops reconnecting', async t => {
  const f = await fixture(t); const bridge = new BridgeClient(f.credentials, { reconnectBaseMs: 10 });
  t.after(() => bridge.close()); f.keyGeneration = 2;
  await assert.rejects(bridge.start(), /generation/); bridge.close();
  assert.equal(f.requests.filter(request => request.path.endsWith('/lease')).length, 0);
  f.keyGeneration = 1;
  const replacement = new BridgeClient(f.credentials, { reconnectBaseMs: 10 }); t.after(() => replacement.close());
  await replacement.start(); f.socket.close(4409, 'superseded');
  await until(() => f.sockets.size === 0);
  await assert.rejects(replacement.start(), /closed/);
  assert.equal(f.connections, 1);
});

test('structured RPC errors preserve code and retryability', async t => {
  const f = await fixture(t); const bridge = new BridgeClient(f.credentials); t.after(() => bridge.close());
  await bridge.start();
  f.handleRpc = (rpc, ws) => { ws.send(JSON.stringify({ type: 'rpc.response', protocolVersion: 3, requestId: rpc.requestId, ok: false, error: { code: 'invalid_request', message: 'Invalid parameters', retryable: false } })); return true; };
  await assert.rejects(bridge.rpc('group_chat.history', { sessionId }), error => error.code === 'invalid_request' && error.retryable === false && error.message === 'Invalid parameters');
});

test('RPC waits through reconnect handshake instead of failing not-ready', async t => {
  const f = await fixture(t);
  const bridge = new BridgeClient(f.credentials, { reconnectBaseMs: 5, rpcTimeoutMs: 1000 });
  t.after(() => bridge.close());
  await bridge.start();
  const old = f.socket; f.holdReady = true; old.terminate();
  await until(() => f.socket !== old && f.waitingReady);
  let settled = false;
  const rpc = bridge.rpc('group_chat.history', { sessionId }).finally(() => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(settled, false);
  assert.equal(f.rpcs.length, 0);
  f.waitingReady();
  assert.deepEqual(await rpc, { text: 'Earlier chat' });
  assert.equal(f.rpcs.length, 1);
});

test('ready waits are bounded, abortable, released on close, and never send before ready', async t => {
  const f = await fixture(t); f.holdReady = true;
  const bridge = new BridgeClient(f.credentials, { rpcTimeoutMs: 30 });
  t.after(() => bridge.close());
  const start = bridge.start(); void start.catch(() => {});
  await until(() => f.waitingReady);
  await assert.rejects(bridge.rpc('group_chat.history', { sessionId }), /ready timeout/);
  const controller = new AbortController();
  const rpc = bridge.rpc('group_chat.history', { sessionId }, controller.signal);
  controller.abort(); await assert.rejects(rpc, /aborted/);
  const closed = assert.rejects(bridge.rpc('group_chat.history', { sessionId }), /closed/);
  bridge.close(); await closed; await assert.rejects(start, /before ready/);
  assert.equal(await bridge.whenClosed(), undefined);
  assert.equal(f.rpcs.length, 0);
});

test('supersession has an explicit terminal failure and does not reconnect', async t => {
  const f = await fixture(t); const bridge = new BridgeClient(f.credentials, { reconnectBaseMs: 5 });
  t.after(() => bridge.close()); await bridge.start();
  f.socket.close(4409, 'replacement host');
  const error = await bridge.whenClosed();
  assert.equal(error.code, 'host_superseded');
  assert.equal(error.retryable, false);
  assert.match(error.message, /4409.*replacement host/);
  await assert.rejects(bridge.rpc('group_chat.history', { sessionId }), /superseded/);
  assert.equal(f.connections, 1);
});

test('every authenticated reconnect reports installed client branding for already-paired hosts', async t => {
  const f = await fixture(t);
  const metadata = { clientName: 'Future product #99', avatar: 'data:image/png;base64,aW1hZ2U=' };
  const bridge = new BridgeClient(f.credentials, { ...metadata, reconnectBaseMs: 5 });
  t.after(() => bridge.close());
  await bridge.start();
  const old = f.socket; old.terminate();
  await until(() => f.connections === 2);
  const requests = f.requests.filter(r => r.path.endsWith('/lease'));
  assert.equal(requests.length, 2);
  for (const { body } of requests) {
    assert.equal(body.clientName, metadata.clientName);
    assert.equal(body.avatar, metadata.avatar);
    assert.ok(body.signature);
  }
});


test('ready contract is exposed and refreshed on reconnect', async t => {
  const f = await fixture(t), bridge = new BridgeClient(f.credentials, { reconnectBaseMs: 5 });
  t.after(() => bridge.close()); assert.equal(bridge.getContract(), undefined);
  await bridge.start(); assert.deepEqual(bridge.getContract(), contract);
  const old = f.socket;
  const next = { systemPrompt: 'Latest server policy', tools: [{ name: 'custom', description: '', inputSchema: {} }] };
  f.readyOverrides = next; old.terminate();
  await until(() => bridge.getContract()?.systemPrompt === next.systemPrompt);
  assert.deepEqual(bridge.getContract(), next);
});

for (const invalid of [
  { systemPrompt: undefined }, { systemPrompt: '' }, { systemPrompt: '  ' }, { systemPrompt: 7 },
  { tools: undefined }, { tools: {} }, { tools: [null] }, { tools: [{ name: '', description: '', inputSchema: {} }] },
  { tools: [{ name: 'x', description: 2, inputSchema: {} }] },
  { tools: [{ name: 'x', description: '', inputSchema: [] }] },
]) test(`invalid ready contract closes 4401: ${JSON.stringify(invalid)}`, async t => {
  const f = await fixture(t); f.readyOverrides = invalid;
  const bridge = new BridgeClient(f.credentials, { reconnectBaseMs: 60_000 });
  t.after(() => bridge.close());
  let closed; f.onReady = ws => ws.on('close', (code, reason) => { closed = { code, reason: reason.toString() }; });
  await assert.rejects(bridge.start(), /4401/);
  await until(() => closed); assert.deepEqual(closed, { code: 4401, reason: 'invalid ready' });
  assert.equal(bridge.getContract(), undefined);
});

for (const type of ['ready', 'heartbeat', 'ack', 'rpc.request', 'rpc.response', 'thread.message', 'card.action', 'thread.cancel']) {
  test(`reject non-v3 ${type} with 4400 invalid frame`, async t => {
    const f = await fixture(t), bridge = new BridgeClient(f.credentials, { reconnectBaseMs: 60_000 });
    t.after(() => bridge.close()); await bridge.start(); let closed;
    f.socket.on('close', (code, reason) => { closed = { code, reason: reason.toString() }; });
    f.send({ ...message(), type, protocolVersion: 1 });
    await until(() => closed); assert.deepEqual(closed, { code: 4400, reason: 'invalid frame' });
  });
}

test('nonstring thread prompt is invalid and is never acknowledged', async t => {
  const f = await fixture(t), bridge = new BridgeClient(f.credentials, { reconnectBaseMs: 60_000 });
  t.after(() => bridge.close()); let accepted = false; bridge.onThreadMessage(() => { accepted = true; });
  await bridge.start(); let code; f.socket.on('close', value => { code = value; });
  f.send({ ...message(), prompt: {} }); await until(() => code);
  assert.equal(code, 4400); assert.equal(accepted, false); assert.ok(!f.frames.some(f => f.type === 'ack'));
});

for (const deferLoading of [true, false, undefined]) test(`v3 handshake retains deferLoading=${deferLoading}`, async t => {
  const f = await fixture(t); const tool = { name: 'future', description: 'Future server tool', inputSchema: { type: 'object' }, ...(deferLoading === undefined ? {} : { deferLoading }) };
  f.readyOverrides = { tools: [tool] };
  const bridge = new BridgeClient(f.credentials); t.after(() => bridge.close()); await bridge.start();
  assert.deepEqual(bridge.getContract().tools, [tool]); assert.equal(f.frames.find(frame => frame.type === 'hello').protocolVersion, 3);
});
for (const deferLoading of ['true', 1, null, {}]) test(`invalid loading hint ${JSON.stringify(deferLoading)} rejects ready`, async t => {
  const f = await fixture(t); f.readyOverrides = { tools: [{ name: 'future', description: 'Future', inputSchema: {}, deferLoading }] };
  const bridge = new BridgeClient(f.credentials, { reconnectBaseMs: 60000 }); t.after(() => bridge.close());
  await assert.rejects(bridge.start(), /4401/); assert.equal(bridge.getContract(), undefined);
});

for (const ready of [false, true]) test(`RPC signal timeout differs from caller abort (ready=${ready})`, async t => {
  const f = await fixture(t), b = new BridgeClient(f.credentials);
  t.after(() => b.close());
  if (ready) { await b.start(); f.holdRpc.add('thread.activity'); }
  const params = { sessionId, state: 'executing' };
  await assert.rejects(b.rpc('thread.activity', params, AbortSignal.timeout(20)), e => e.message === 'Agent Bridge RPC timeout' && e.cause?.name === 'TimeoutError');
  const stop = new AbortController(), reason = new Error('cancelled');
  const pending = b.rpc('thread.activity', params, stop.signal); stop.abort(reason);
  await assert.rejects(pending, e => e.message === 'Agent Bridge RPC aborted' && e.cause === reason);
  await assert.rejects(b.rpc('thread.activity', params, stop.signal), e => e.message === 'Agent Bridge RPC aborted' && e.cause === reason);
});

test('thread.message preserves optional tool definitions and rejects malformed entries', async t => {
  const f = await fixture(t), messages = [];
  const bridge = new BridgeClient(f.credentials, { reconnectBaseMs: 30_000 });
  t.after(() => bridge.close());
  bridge.onThreadMessage(frame => { messages.push(frame); });
  await bridge.start();
  const tool = { name: 'routine_lookup', description: 'Look up an item', inputSchema: { type: 'object' }, deferLoading: true };
  const frames = [{ ...message(), tools: [tool] }, message(), { ...message(), tools: [] }];
  for (const frame of frames) f.send(frame);
  await until(() => f.frames.filter(frame => frame.type === 'ack').length === 3);
  assert.deepEqual(messages, frames);
  let closed;
  f.socket.once('close', (code, reason) => { closed = [code, reason.toString()]; });
  const malformed = { ...message(), tools: [{ ...tool, inputSchema: [] }] };
  f.send(malformed);
  await until(() => closed);
  assert.deepEqual(closed, [4400, 'invalid push']);
  assert.equal(messages.length, 3);
  assert.ok(!f.frames.some(frame => frame.type === 'ack' && frame.deliveryId === malformed.deliveryId));
});

for (const source of ['ready', 'thread.message']) test(`${source} rejects whitespace-only tool names`, async t => {
  const f = await fixture(t), messages = [];
  const tool = { name: ' \t\n ', description: 'Tool', inputSchema: { type: 'object' } };
  const bridge = new BridgeClient(f.credentials, { reconnectBaseMs: 30_000 });
  t.after(() => bridge.close());
  bridge.onThreadMessage(frame => { messages.push(frame); });
  if (source === 'ready') {
    f.readyOverrides = { tools: [tool] };
    await assert.rejects(bridge.start(), /4401, reason=invalid ready/);
    assert.equal(bridge.getContract(), undefined);
    return;
  }
  await bridge.start();
  const frame = { ...message(), tools: [tool] };
  let closed;
  f.socket.once('close', (code, reason) => { closed = [code, reason.toString()]; });
  f.send(frame);
  await until(() => closed);
  assert.deepEqual(closed, [4400, 'invalid push']);
  assert.deepEqual(messages, []);
  assert.ok(!f.frames.some(ack => ack.type === 'ack' && ack.deliveryId === frame.deliveryId));
});
