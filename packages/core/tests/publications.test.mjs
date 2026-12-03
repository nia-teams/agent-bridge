import test from 'node:test';
import assert from 'node:assert/strict';
import { PublicationQueue } from '../dist/publications.js';
import { BridgeRpcError } from '../dist/bridge-client.js';
import { ActivityLease } from '../dist/activity.js';
import { sessionId, until } from './helpers.mjs';
function stubBridge() {
  const handlers = new Set();
  return { handlers, calls: [], online: false,
    onReady(handler) { handlers.add(handler); return () => handlers.delete(handler); },
    async rpc(method, params) { this.calls.push({ method, params }); if (!this.online) throw new Error('temporarily disconnected'); return {}; },
    ready() { this.online = true; for (const handler of handlers) handler(); },
  };
}
function publication(toolCallId, extra = {}) {
  return { niaSessionId: sessionId, toolCallId, arguments: { content: toolCallId }, activityAfter: { state: 'idle' }, shouldSyncActivity: () => true, ...extra };
}

test('queue snapshots complete send arguments for retries and compares the serialized payload for key reuse', async t => {
  const bridge = stubBridge();
  const queue = new PublicationQueue(bridge, { retryMs: 60_000 });
  t.after(() => queue.close());
  const args = { content: 'Choose a color', questions: [{ question: 'Which?', options: ['Blue'] }], extension: { flag: true } };
  const expected = structuredClone(args);
  const first = queue.enqueue(publication('combined', { arguments: args }));
  await queue.flush();
  args.questions[0].options.push('Red');
  args.extension.flag = false;
  assert.equal(queue.enqueue(publication('combined', { arguments: structuredClone(expected) })), first);
  assert.throws(() => queue.enqueue(publication('combined', { arguments: { ...expected, questions: args.questions } })), /key reused with different arguments/);
  assert.throws(() => queue.enqueue(publication('combined', { arguments: { ...expected, extension: args.extension } })), /key reused with different arguments/);
  bridge.ready(); await first;
  const only = { questions: [{ question: 'One more?' }] };
  const second = queue.enqueue(publication('question', { arguments: only }));
  const idle = queue.enqueue(publication('idle', { arguments: undefined, activityAfter: { state: 'idle', deliveryId: 'done' } }));
  await Promise.all([second, idle]);
  assert.deepEqual(bridge.calls.filter(call => call.method === 'tool.call').map(call => call.params.arguments), [expected, expected, only]);
  assert.deepEqual(bridge.calls.at(-1), { method: 'thread.activity', params: { sessionId, state: 'idle', deliveryId: 'done' } });
});

const isInvalidRequest = error => error instanceof BridgeRpcError && error.code === 'invalid_request' && error.retryable === false;

test('queue rejects invalid and non-serializable arguments before admission or activity sync', async t => {
  const bridge = stubBridge(); bridge.online = true;
  const queue = new PublicationQueue(bridge, { maxItems: 1 });
  t.after(() => queue.close());
  const cycle = {}; cycle.self = cycle;
  for (const args of [null, [], 'text', new Date(0), cycle, { value: 1n }, { toJSON: () => undefined }, { toJSON: () => [] }]) {
    assert.throws(() => queue.enqueue(publication('guard', { arguments: args })), isInvalidRequest);
  }
  assert.deepEqual(bridge.calls, []);
  await queue.enqueue(publication('guard', { arguments: Object.assign(Object.create(null), { content: 'valid' }) }));
  assert.deepEqual(bridge.calls.map(call => call.method), ['tool.call', 'thread.activity']);
  assert.deepEqual(bridge.calls[0].params.arguments, { content: 'valid' });
});

test('legacy content normalizes to the same payload as arguments and cannot be combined with it', async t => {
  const bridge = stubBridge();
  const queue = new PublicationQueue(bridge, { retryMs: 60_000 });
  t.after(() => queue.close());
  const content = 'From an existing adapter';
  assert.throws(() => queue.enqueue(publication('legacy', { content })), isInvalidRequest);
  const legacy = queue.enqueue(publication('legacy', { arguments: undefined, content }));
  assert.equal(queue.enqueue(publication('legacy', { arguments: { content } })), legacy);
  bridge.ready(); await legacy;
  await queue.enqueue(publication('legacy-idle', { arguments: undefined, content: '' }));
  assert.deepEqual(bridge.calls.filter(call => call.method === 'tool.call').map(call => call.params.arguments), [{ content }, { content }]);
  assert.equal(bridge.calls.at(-1).method, 'thread.activity');
});

test('the full UTF-8 send_message frame can reach exactly 512 KiB', async t => {
  const bridge = stubBridge(); bridge.online = true;
  const queue = new PublicationQueue(bridge);
  t.after(() => queue.close());
  const args = { questions: [{ question: '选'.repeat(170_000) }] };
  const frame = { type: 'rpc.request', protocolVersion: 3, requestId: '00000000-0000-0000-0000-000000000000', method: 'tool.call',
    params: { sessionId, toolCallId: 'boundary', name: 'send_message', arguments: args } };
  args.questions[0].question += 'x'.repeat(512 * 1024 - Buffer.byteLength(JSON.stringify(frame)));
  await queue.enqueue(publication('boundary', { arguments: args }));
  args.questions[0].question += 'x';
  assert.throws(() => queue.enqueue(publication('boundary', { arguments: args })), error => error.retryable === false);
});

test('bounded queue rejects overflow without evicting accepted items and disposal releases entries/listeners', async () => {
  const bridge = stubBridge(); const queue = new PublicationQueue(bridge, { maxItems: 1, retryMs: 60_000 });
  const first = queue.enqueue(publication('first')); await queue.flush();
  assert.throws(() => queue.enqueue(publication('second')), /queue is full/);
  bridge.ready(); await first;
  const second = queue.enqueue(publication('second')); await second;
  assert.deepEqual(bridge.calls.filter(call => (call.method === 'tool.call' && call.params.name === 'send_message')).slice(-2).map(call => call.params.toolCallId), ['first', 'second']);
  bridge.online = false;
  const pending = queue.enqueue(publication('pending')); const rejected = assert.rejects(pending, /closed/);
  queue.close(); await rejected;
  assert.equal(bridge.handlers.size, 0); assert.throws(() => queue.enqueue(publication('closed')), /closed/);
});

test('activity-only retry does not resend an acknowledged message, and newer turns suppress stale idle', async () => {
  const bridge = stubBridge(); bridge.online = true; let firstActivity = true; let current = true;
  const original = bridge.rpc;
  bridge.rpc = async (method, params) => {
    if (method === 'thread.activity' && firstActivity) { firstActivity = false; bridge.calls.push({ method, params }); throw new Error('lost activity response'); }
    return original.call(bridge, method, params);
  };
  const queue = new PublicationQueue(bridge, { retryMs: 60_000 });
  try {
    const pending = queue.enqueue(publication('sent', { shouldSyncActivity: () => current }));
    await queue.flush(); current = false; bridge.ready(); await pending;
    assert.equal(bridge.calls.filter(call => (call.method === 'tool.call' && call.params.name === 'send_message')).length, 1);
    assert.equal(bridge.calls.filter(call => call.method === 'thread.activity').length, 1);
  } finally { queue.close(); }
});

test('retryable RPC errors retry even without a socket reconnect', async () => {
  const bridge = stubBridge(); bridge.online = true; let failures = 1;
  const original = bridge.rpc;
  bridge.rpc = async (method, params) => { if (method === 'tool.call' && failures-- > 0) throw Object.assign(new Error('busy'), { retryable: true }); return original.call(bridge, method, params); };
  const queue = new PublicationQueue(bridge, { retryMs: 5 });
  try { await queue.enqueue(publication('retryable')); assert.equal(failures, -1); }
  finally { queue.close(); }
});

test('a ready event racing an in-flight RPC failure cannot strand the publication', async () => {
  const bridge = stubBridge(); let fail; let attempts = 0;
  bridge.rpc = async method => {
    if (method === 'tool.call' && ++attempts === 1) return await new Promise((_, reject) => { fail = reject; });
    return {};
  };
  const queue = new PublicationQueue(bridge, { retryMs: 60_000 });
  try {
    const pending = queue.enqueue(publication('ready-race'));
    bridge.ready(); fail(new Error('old socket closed'));
    await until(() => attempts === 2, 'ready-triggered retry instead of waiting for timer');
    await pending;
  } finally { queue.close(); }
});

test('queue enforces aggregate byte and frame bounds before admission without dropping existing work', async () => {
  const bridge = stubBridge(); const queue = new PublicationQueue(bridge, { maxBytes: 512, retryMs: 60_000 });
  try {
    const pending = queue.enqueue(publication('kept'));
    assert.throws(() => queue.enqueue(publication('too-many-bytes', { arguments: { questions: [{ question: '选'.repeat(170) }] } })), /queue is full/);
    assert.throws(() => queue.enqueue(publication('oversize', { arguments: { extension: '选'.repeat(180_000) } })), error => error.retryable === false);
    bridge.ready(); await pending;
    assert.equal(bridge.calls.filter(call => (call.method === 'tool.call' && call.params.name === 'send_message') && call.params.toolCallId !== 'kept').length, 0);
  } finally { queue.close(); }
});

test('tool.call publication keeps the session/idempotency envelope and rejects isError before idle', async () => {
  const bridge = stubBridge(); bridge.online = true;
  bridge.rpc = async (method, params) => { bridge.calls.push({ method, params }); return { content: 'Publication denied', isError: true }; };
  const queue = new PublicationQueue(bridge);
  try {
    await assert.rejects(queue.enqueue(publication('call-1')), /Publication denied/);
    assert.deepEqual(bridge.calls, [{ method: 'tool.call', params: { sessionId, toolCallId: 'call-1', name: 'send_message', arguments: { content: 'call-1' } } }]);
  } finally { queue.close(); }
});


test('a replaced activity lease cancels pending sync and retries only activity with the latest label', async t => {
  const bridge = stubBridge(); bridge.online = true;
  const queue = new PublicationQueue(bridge);
  const lease = new ActivityLease(bridge);
  t.after(() => { queue.close(); lease.close(); });
  const rpc = bridge.rpc;
  bridge.rpc = async (method, params, signal) => {
    if (method === 'thread.activity' && params.label === 'First command') {
      bridge.calls.push({ method, params });
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
    return rpc.call(bridge, method, params);
  };
  lease.record('thread', sessionId, { state: 'executing', label: 'First command' });
  const pending = queue.enqueue(publication('sent', { activityAfter: lease.afterPublication('thread', sessionId, { state: 'executing', label: 'Thinking…' }) }));
  await until(() => bridge.calls.some(call => call.params.label === 'First command'));
  lease.record('thread', sessionId, { state: 'executing', label: 'Newer command' });
  await pending;
  assert.deepEqual(bridge.calls.map(({ method, params }) => [method, params.label]), [
    ['tool.call', undefined], ['thread.activity', 'First command'], ['thread.activity', 'Newer command'],
  ]);
});

for (const scenario of ['cleared during sync', 'same signal aborted during sync', 'already aborted']) {
  test(`publication finishes cleanly with a lease ${scenario}`, async t => {
    const bridge = stubBridge(); bridge.online = true;
    const queue = new PublicationQueue(bridge);
    const lease = new ActivityLease(bridge), controller = new AbortController();
    t.after(() => { queue.close(); lease.close(); });
    let calls = 0;
    const rpc = bridge.rpc;
    bridge.rpc = async (method, params, signal) => {
      if (params.label !== 'Original command') return rpc.call(bridge, method, params);
      // Fail deterministically instead of hanging the suite if the old spin recurs.
      if (++calls > 1) return {};
      signal.throwIfAborted();
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    };
    const activity = { state: 'executing', label: 'Original command' };
    const clearLease = scenario === 'cleared during sync';
    lease.record('thread', sessionId, activity);
    if (scenario === 'already aborted') controller.abort();
    const sent = queue.enqueue(publication('sent', {
      activityAfter: clearLease ? lease.afterPublication('thread', sessionId, activity) : () => ({ ...activity, signal: controller.signal }),
    }));
    if (scenario !== 'already aborted') {
      await until(() => calls > 0);
      if (clearLease) lease.clear('thread'); else controller.abort();
    }
    await Promise.all([sent, queue.enqueue(publication('next'))]);
    assert.equal(calls, scenario === 'already aborted' ? 0 : 1);
    assert.deepEqual(bridge.calls.filter(call => call.method === 'tool.call').map(call => call.params.toolCallId), ['sent', 'next']);
  });
}
