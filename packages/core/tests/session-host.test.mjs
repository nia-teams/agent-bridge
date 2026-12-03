import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import fs, { writeFile, readFile } from 'node:fs/promises';
import { SessionHost, RuntimeInvalidResumeError, RuntimeMissingResultError, consumeSdkQuery, BridgeClient, stableExternalAgentThreadId, mergeTools, resolveThreadPrompt, formatThreadMessage } from '../dist/index.js';
import { agentThreadId, teamId, fixture, message, until, contract } from './helpers.mjs';

test('activity transport failures cannot turn a successful SDK result into a failed turn', async t => {
  const f = await fixture(t), errors = [], calls = [];
  let activityFailures = 2;
  const bridge = {
    getContract: () => contract,
    credentials: f.credentials,
    onReady: () => () => {}, onThreadMessage: () => () => {}, onThreadCancel: () => () => {}, onCardAction: () => () => {},
    async rpc(method, params) {
      calls.push({ method, params });
      if (method === 'thread.activity' && activityFailures-- > 0) throw new Error('Agent Bridge is not ready');
      return {};
    },
  };
  let closed = 0;
  const host = new SessionHost(bridge, context => consumeSdkQuery({
    async *[Symbol.asyncIterator]() {
      yield { type: 'tool_progress', tool_name: 'Bash' };
      yield { type: 'result', subtype: 'success', result: 'Completed reply' };
    }, close() { closed++; },
  }, context), { configDir: f.dir, runtime: 'Test', approvalTool: 'test', onError: e => errors.push(e) });
  await host.start(); t.after(() => host.close()); host.message(message());
  await until(() => calls.some(c => c.method === 'thread.activity' && c.params.state === 'idle'));
  assert.deepEqual(calls.filter(c => (c.method === 'tool.call' && c.params.name === 'send_message')).map(c => c.params.arguments.content), []);
  assert.deepEqual(calls.filter(c => c.method === 'thread.activity').map(c => c.params.label), ['Thinking…', 'Running command…', undefined]);
  assert.equal(errors.length, 2); assert.equal(closed, 1);
  // A later turn still runs after those errors.
  host.message(message('next'));
  await until(() => calls.filter(c => c.method === 'thread.activity' && c.params.state === 'idle').length === 2);
});

for (const [label, events, expected] of [
  ['runtime error', [{ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['model unavailable'] }], /model unavailable/],
  ['missing result', [{ type: 'assistant', message: { content: [{ type: 'text', text: 'partial' }] } }], /without a result/],
]) test(`SDK ${label} is surfaced and query is closed`, async () => {
  let closed = 0;
  await assert.rejects(consumeSdkQuery({ async *[Symbol.asyncIterator]() { yield* events; }, close() { closed++; } }, { signal: new AbortController().signal }), expected);
  assert.equal(closed, 1);
});


for (const sendFirst of [true, false]) test(`SDK preserves each command's progress label with send_message ${sendFirst ? 'first' : 'after bash'}`, async () => {
  const activities = [];
  const send = { type: 'tool_use', id: 'send', name: 'mcp__nia-teams__send_message' };
  const first = { type: 'tool_use', id: 'first', name: 'Bash', input: { command: 'pwd' } };
  const second = { type: 'tool_use', id: 'second', name: 'Bash', input: { command: 'ls' } };
  const events = [
    { type: 'assistant', message: { content: sendFirst ? [send, first] : [first, send] } },
    { type: 'tool_progress', tool_name: 'bash', tool_use_id: 'first' },
    { type: 'tool_progress', tool_name: 'nia___send_message', tool_use_id: 'send' },
    { type: 'assistant', message: { content: sendFirst ? [send, first, second] : [first, send, second] } },
    { type: 'tool_progress', tool_name: 'Bash', tool_use_id: 'second' },
    { type: 'tool_progress', tool_use_id: 'send' },
    { type: 'tool_progress', tool_name: 'bash', tool_use_id: 'first' },
    { type: 'result', subtype: 'success' },
  ];
  await consumeSdkQuery({ async *[Symbol.asyncIterator]() { yield* events; } }, {
    signal: new AbortController().signal,
    activity: async (state, label) => activities.push([state, label]),
  });
  assert.deepEqual(activities, ['pwd', 'pwd', 'pwd', 'ls', 'pwd'].map(label => ['executing', label]));
});

test('server reminder resumes the local session; only explicit send publishes and idle is delivery-scoped', async t => {
  const f = await fixture(t), contexts = [];
  const bridge = new BridgeClient(f.credentials);
  const host = new SessionHost(bridge, async context => {
    contexts.push(context);
    if (!context.resume) await context.session('local-session');
    else { await context.history(3, 0); await context.send('Explicit reply', 'send-1'); }
    // Runtime JS can still return an obsolete shape; core must never publish it.
    return { text: 'PRIVATE TERMINAL TEXT' };
  }, { configDir: f.dir, runtime: 'Test', approvalTool: 'test' });
  t.after(async () => { await host.close(); bridge.close(); });
  await host.start(); await bridge.start();
  const first = message(); f.send(first);
  const idle = () => f.rpcs.filter(r => r.method === 'thread.activity' && r.params.state === 'idle');
  await until(() => idle().length === 1);
  assert.equal(f.rpcs.filter(r => (r.method === 'tool.call' && r.params.name === 'send_message')).length, 0);
  assert.equal(idle()[0].params.deliveryId, first.deliveryId);
  const reminder = { ...message(), prompt: '<system-reminder>Use send_message to reply.</system-reminder>' };
  f.send(reminder); await until(() => idle().length === 2);
  assert.equal(contexts[1].prompt, reminder.prompt); assert.equal(contexts[1].resume, 'local-session');
  assert.equal(contexts[1].deliveryId, reminder.deliveryId);
  assert.deepEqual(contexts[1].tools, contract.tools); assert.equal(contexts[1].systemPrompt, contract.systemPrompt);
  assert.equal(idle()[1].params.deliveryId, reminder.deliveryId);
  assert.deepEqual(f.rpcs.filter(r => (r.method === 'tool.call' && r.params.name === 'send_message')).map(r => r.params.arguments.content), ['Explicit reply']);
  assert.deepEqual(resolveThreadPrompt({ ...first, prompt: '' }), formatThreadMessage(first));
  assert.equal(resolveThreadPrompt({ ...first, prompt: '  ' }), '  ');
});

test('turn errors report idle with deliveryId', async t => {
  const f = await fixture(t), errors = [];
  const bridge = new BridgeClient(f.credentials);
  const host = new SessionHost(bridge, async () => { throw new Error('runtime failure'); }, { configDir: f.dir, runtime: 'Test', approvalTool: 'test', onError: e => errors.push(e) });
  t.after(async () => { await host.close(); bridge.close(); });
  await host.start(); await bridge.start(); const frame = message(); f.send(frame);
  await until(() => f.rpcs.some(r => r.params.errorMessage));
  const error = f.rpcs.find(r => r.params.errorMessage);
  assert.equal(error.params.deliveryId, frame.deliveryId); assert.equal(error.params.state, 'idle');
  assert.equal(errors[0].message, 'runtime failure');
});

test('missing ready contract fails the turn before calling a runtime', async t => {
  const f = await fixture(t), calls = [], errors = [];
  const bridge = {
    credentials: f.credentials, getContract: () => undefined,
    onReady: () => () => {}, onThreadMessage: () => () => {}, onThreadCancel: () => () => {}, onCardAction: () => () => {},
    rpc: async (method, params) => { calls.push({ method, params }); return {}; },
  };
  const host = new SessionHost(bridge, async () => assert.fail('must not run'), { configDir: f.dir, runtime: 'Test', approvalTool: 'test', onError: e => errors.push(e) });
  await host.start(); t.after(() => host.close()); const frame = message(); host.message(frame);
  await until(() => calls.some(c => c.params.state === 'idle'));
  assert.equal(errors[0].message, 'Bridge contract is missing');
  assert.equal(calls.at(-1).params.deliveryId, frame.deliveryId);
});

test('arbitrary handshake tools use tool.call and preserve JSON-string content and isError', async t => {
  const f = await fixture(t), errors = [], results = [];
  f.readyOverrides = { tools: [...contract.tools, { name: 'future_tool', description: 'Future', inputSchema: { type: 'object' }, deferLoading: true }] };
  f.handleRpc = (frame, ws) => {
    if (frame.method !== 'tool.call' || frame.params.name !== 'future_tool') return false;
    ws.send(JSON.stringify({ type: 'rpc.response', protocolVersion: 3, requestId: frame.requestId, ok: true, result: { content: '{"card":"value"}', isError: true } })); return true;
  };
  const bridge = new BridgeClient(f.credentials);
  const host = new SessionHost(bridge, async ctx => {
    results.push(await ctx.callTool('future_tool', { value: 7 }, 'future-call'));
    await assert.rejects(ctx.callTool('unknown', {}), /Unknown/);
    results.push(await ctx.callTool('send_message', { content: 'Visible' }, 'send-call'));
  }, { configDir: f.dir, runtime: 'test', approvalTool: 'test', onError: e => errors.push(e) });
  t.after(async () => { await host.close(); bridge.close(); }); await host.start(); await bridge.start(); f.send(message());
  await until(() => f.rpcs.some(r => r.method === 'thread.activity' && r.params.state === 'idle'));
  assert.deepEqual(results, [{ content: '{"card":"value"}', isError: true }, { content: '消息已发布到聊天' }]);
  assert.deepEqual(f.rpcs.find(r => r.params.name === 'future_tool').params.arguments, { value: 7 });
  assert.ok(f.rpcs.findIndex(r => r.params.name === 'send_message') < f.rpcs.findIndex(r => r.params.state === 'idle'));
  assert.deepEqual(errors, []);
});

test('SessionHost forwards send_message questions with omitted, empty, and nonempty content', async t => {
  const f = await fixture(t), errors = [];
  const questions = [{ question: 'Which color?', options: ['Blue'] }];
  const payloads = [{ questions }, { content: '', questions }, { content: 'Pick a color', questions, extension: { color: true } }];
  const bridge = new BridgeClient(f.credentials);
  const host = new SessionHost(bridge, async ctx => {
    for (const args of payloads) assert.equal((await ctx.callTool('send_message', args)).isError, undefined);
  }, { configDir: f.dir, runtime: 'test', approvalTool: 'test', onError: e => errors.push(e) });
  t.after(async () => { await host.close(); bridge.close(); });
  await host.start(); await bridge.start(); f.send(message());
  await until(() => f.rpcs.some(r => r.method === 'thread.activity' && r.params.state === 'idle'));
  assert.deepEqual(f.rpcs.filter(r => r.method === 'tool.call').map(r => r.params.arguments), payloads);
  assert.deepEqual(errors, []);
});

for (const outcome of ['complete', 'cancel']) test(`active SDK executing and question leases renew, reconnect, and stop on ${outcome}`, async t => {
  const f = await fixture(t);
  const bridge = new BridgeClient(f.credentials, { reconnectBaseMs: 10 });
  let context, release;
  const hold = new Promise(resolve => { release = resolve; });
  const host = new SessionHost(bridge, async ctx => {
    context = ctx;
    await hold;
    if (!ctx.signal.aborted) await ctx.permission('AskUserQuestion', { questions: [{ question: 'Continue?' }] });
  }, { configDir: f.dir, runtime: 'Test', approvalTool: 'test', activityRefreshMs: 40 });
  t.after(async () => { release(); await host.close(); bridge.close(); });
  await host.start(); await bridge.start();
  const frame = message(); host.message(frame);
  const activities = state => f.rpcs.filter(r => r.method === 'thread.activity' && r.params.state === state);
  await until(() => context && activities('executing').length >= 3);
  let connections = f.connections;
  f.socket.terminate();
  await until(() => f.connections > connections);
  await until(() => activities('executing').length >= 4);
  release();
  await until(() => activities('waiting').filter(r => r.params.label === '等待回答').length >= 3);
  connections = f.connections;
  f.socket.terminate();
  await until(() => f.connections > connections);
  await until(() => activities('waiting').length >= 4);
  if (outcome === 'cancel') host.cancel({ ...frame, type: 'thread.cancel', reason: 'user_aborted' });
  else host.message({ ...message('answer'), invokedBy: frame.invokedBy });
  await until(() => context.signal.aborted);
  // Cancellation uses best-effort idle; successful completion uses the queue.
  await new Promise(resolve => setTimeout(resolve, 80));
  const count = f.rpcs.filter(r => r.method === 'thread.activity').length;
  f.socket.terminate();
  await new Promise(resolve => setTimeout(resolve, 160));
  assert.equal(f.rpcs.filter(r => r.method === 'thread.activity').length, count);
  if (outcome === 'complete') assert.equal(activities('idle').at(-1).params.deliveryId, frame.deliveryId);
});

for (const scenario of ['send alone', 'command already running', 'command starts during send']) test(`message publication reasserts current activity: ${scenario}`, async t => {
  const f = await fixture(t), bridge = new BridgeClient(f.credentials);
  let context, release;
  const hold = new Promise(resolve => { release = resolve; });
  const host = new SessionHost(bridge, async ctx => { context = ctx; await hold; }, { configDir: f.dir, runtime: 'Test', approvalTool: 'test' });
  t.after(async () => { release(); await host.close(); bridge.close(); });
  await host.start(); await bridge.start(); host.message(message());
  await until(() => context);
  const command = 'Running command…';
  if (scenario === 'command already running') await context.activity('executing', command);
  f.holdRpc.add('tool.call');
  const sending = context.send('Progress', 'held-send');
  await until(() => f.rpcs.some(r => r.params.name === 'send_message'));
  const held = f.rpcs.find(r => r.params.name === 'send_message');
  if (scenario === 'command starts during send') await context.activity('executing', command);
  const offset = f.rpcs.length;
  f.socket.send(JSON.stringify({ type: 'rpc.response', protocolVersion: 3, requestId: held.requestId, ok: true, result: { published: true } }));
  await sending;
  assert.deepEqual(f.rpcs.slice(offset).map(r => [r.method, r.params.state, r.params.label]), [
    ['thread.activity', 'executing', scenario === 'send alone' ? 'Thinking…' : command],
  ]);
  release(); await until(() => context.signal.aborted);
});

test('thread.cancel sends idle with an independent non-aborted signal', async t => {
  const f = await fixture(t), bridge = new BridgeClient(f.credentials), errors = [];
  let context;
  const host = new SessionHost(bridge, async c => {
    context = c;
    await new Promise(resolve => c.signal.addEventListener('abort', resolve, { once: true }));
  }, { configDir: f.dir, runtime: 'Test', approvalTool: 'test', onError: e => errors.push(e) });
  t.after(async () => { await host.close(); bridge.close(); });
  await host.start(); await bridge.start();
  const frame = message(); f.send(frame);
  await until(() => context);
  f.send({ ...frame, type: 'thread.cancel', deliveryId: 'cancel-delivery', reason: 'user_aborted' });
  await until(() => f.rpcs.some(r => r.method === 'thread.activity' && r.params.state === 'idle'));
  assert.equal(context.signal.aborted, true);
  const idle = f.rpcs.find(r => r.params.state === 'idle');
  assert.equal(idle.params.deliveryId, frame.deliveryId);
  assert.deepEqual(errors, []);
});

test('runtime failure during 1001 reconnect queues error idle behind pending send_message', async t => {
  const f = await fixture(t), bridge = new BridgeClient(f.credentials, { reconnectBaseMs: 10, rpcTimeoutMs: 10000 });
  const errors = []; let fail, sending;
  const failure = new Promise(resolve => { fail = resolve; });
  f.handleRpc = frame => frame.method === 'tool.call' && frame.params.name === 'send_message';
  const host = new SessionHost(bridge, async c => {
    sending = c.send('reply before failure');
    void sending.catch(() => {});
    await failure; throw new Error('runtime disconnected');
  }, { configDir: f.dir, runtime: 'Test', approvalTool: 'test', onError: e => errors.push(e) });
  t.after(async () => { await host.close(); bridge.close(); });
  await host.start(); await bridge.start();
  const frame = message(); host.message(frame);
  await until(() => f.rpcs.some(r => r.params.name === 'send_message'));
  const first = f.rpcs.find(r => r.params.name === 'send_message');
  f.holdReady = true; f.socket.close(1001, 'transient disconnect');
  await until(() => !bridge.isReady());
  fail(); await until(() => errors.some(e => e.message === 'runtime disconnected'));
  await until(() => f.waitingReady);
  // Exceed the old one-shot idle's five-second signal deadline.
  await new Promise(resolve => setTimeout(resolve, 5200));
  assert.equal(f.rpcs.filter(r => r.params.state === 'idle').length, 0);
  f.handleRpc = undefined;
  const offset = f.rpcs.length; f.waitingReady();
  await until(() => f.rpcs.some(r => r.params.state === 'idle'));
  await sending;
  const delivered = f.rpcs.slice(offset);
  assert.deepEqual(delivered.map(r => r.method === 'tool.call' ? r.params.name : r.params.state), ['send_message', 'idle']);
  assert.equal(delivered[0].params.toolCallId, first.params.toolCallId);
  assert.deepEqual(delivered[1].params, { sessionId: frame.sessionId, state: 'idle', deliveryId: frame.deliveryId, errorMessage: 'runtime disconnected' });
  assert.deepEqual(errors.map(e => e.message), ['runtime disconnected']);
});

for (const cancelAfterReady of [false, true]) test(`cancel during queued error idle still delivers cleanup idle (reconnected=${cancelAfterReady})`, async t => {
  const f = await fixture(t), bridge = new BridgeClient(f.credentials, { reconnectBaseMs: 5 });
  const errors = []; let context, fail;
  const failure = new Promise(resolve => { fail = resolve; });
  const host = new SessionHost(bridge, async c => {
    context = c; await failure; throw new Error('runtime failed before cancellation');
  }, { configDir: f.dir, runtime: 'Test', approvalTool: 'test', onError: e => errors.push(e) });
  t.after(async () => { await host.close(); bridge.close(); });
  await host.start(); await bridge.start();
  const frame = message(); host.message(frame); await until(() => context);
  f.holdReady = true; f.socket.close(1001, 'transient disconnect');
  await until(() => !bridge.isReady()); await until(() => f.waitingReady);
  fail(); await until(() => errors.length === 1);
  assert.equal(context.signal.aborted, false);
  if (cancelAfterReady) {
    // Leave error-idle's RPC pending after reconnect so cancellation races its acknowledgment.
    f.holdRpc.add('thread.activity'); f.waitingReady();
    await until(() => f.rpcs.some(r => r.params.errorMessage));
    f.holdRpc.delete('thread.activity');
  }
  const offset = f.rpcs.length;
  host.cancel({ ...frame, type: 'thread.cancel', reason: 'user_aborted' });
  assert.equal(context.signal.aborted, true);
  if (!cancelAfterReady) f.waitingReady();
  await until(() => f.rpcs.slice(offset).some(r => r.params.state === 'idle'));
  const idle = f.rpcs.slice(offset).find(r => r.params.state === 'idle');
  assert.deepEqual(idle.params, { sessionId: frame.sessionId, state: 'idle', deliveryId: frame.deliveryId });
  await host.close();
  assert.deepEqual(errors.map(e => e.message), ['runtime failed before cancellation']);
});

for (const scenario of ['changed cwd', 'same cwd', 'stale legacy', 'fresh retry fails', 'OIDC auth', 'after send', 'after tool', 'after SDK tool']) {
  test(`cwd-aware resume: ${scenario}`, async t => {
    const f = await fixture(t), errors = [], attempts = [];
    const frame = message();
    const cwd = join(f.dir, 'current');
    const entry = { sessionId: 'saved', groupChatId: frame.groupChatId, updatedAt: 'old' };
    if (scenario === 'changed cwd') entry.cwd = join(f.dir, 'old');
    if (scenario === 'same cwd') entry.cwd = (process.platform === 'win32' ? cwd.toUpperCase() : cwd) + '/subdir/..';
    const path = join(f.dir, 'threads.json');
    await writeFile(path, JSON.stringify({ [frame.agentThreadId]: entry }), { mode: 0o600 });
    const saved = async () => JSON.parse(await readFile(path, 'utf8'))[frame.agentThreadId];
    const bridge = new BridgeClient(f.credentials);
    const host = new SessionHost(bridge, async context => {
      attempts.push(context.resume);
      if (scenario === 'stale legacy' && context.resume) throw new RuntimeMissingResultError(false, 'No session found');
      if (scenario === 'fresh retry fails') throw new Error('Runtime stream ended without a result');
      if (scenario === 'OIDC auth') throw new Error('WorkBuddy desktop authentication expired or invalid (Invalid OIDC token).');
      if (scenario === 'after send') { await context.send('Already published'); throw new RuntimeMissingResultError(false); }
      if (scenario === 'after tool') { await context.history(); throw new RuntimeMissingResultError(false); }
      if (scenario === 'after SDK tool') return consumeSdkQuery({ async *[Symbol.asyncIterator]() { yield { type: 'tool_progress', tool_name: 'Bash' }; } }, context);
      if (scenario === 'stale legacy') assert.equal(await saved(), undefined);
      await context.session(context.resume ?? 'new');
    }, { configDir: f.dir, cwd, runtime: 'Test', approvalTool: 'test', onError: e => errors.push(e) });
    t.after(async () => { await host.close(); bridge.close(); });
    await host.start(); await bridge.start(); f.send(frame);
    const idle = () => f.rpcs.filter(r => r.method === 'thread.activity' && r.params.state === 'idle');
    await until(() => idle().length === 1);
    switch (scenario) {
      case 'changed cwd': assert.deepEqual(attempts, [undefined]); break;
      case 'stale legacy': case 'fresh retry fails': assert.deepEqual(attempts, ['saved', undefined]); break;
      default: assert.deepEqual(attempts, ['saved']);
    }
    if (['changed cwd', 'same cwd', 'stale legacy'].includes(scenario)) {
      assert.deepEqual(errors, []);
      const stored = await saved();
      assert.equal(stored.sessionId, scenario === 'same cwd' ? 'saved' : 'new');
      assert.equal(stored.cwd, cwd);
    } else {
      assert.match(idle()[0].params.errorMessage, /Invalid OIDC token|Runtime stream ended without a result/);
      assert.equal(errors.length, 1);
      assert.deepEqual(await saved(), scenario === 'fresh retry fails' ? undefined : entry);
    }
  });
}

for (const rotate of [false, true]) test(`SDK drains same-session backlog without crossing session rotation (${rotate})`, async t => {
  const f = await fixture(t), bridge = new BridgeClient(f.credentials), contexts = [];
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const host = new SessionHost(bridge, async context => { contexts.push(context); if (contexts.length === 1) await held; },
    { configDir: f.dir, runtime: 'Test', approvalTool: 'test' });
  t.after(async () => { release(); bridge.close(); await host.close(); });
  await host.start(); await bridge.start();
  const first = { ...message(), prompt: 'ready' };
  host.message(first); await until(() => contexts.length === 1);
  const queued = { ...message(), prompt: 'discard on rotation' };
  if (rotate) host.message(queued);
  const sessionId = rotate ? 'abcdefabcdefabcdefabcdef' : first.sessionId;
  const next = { ...message(), sessionId, prompt: 'Backlog one' };
  const latest = { ...message('formattable fallback'), sessionId };
  host.message(next); host.message(latest);
  assert.equal(contexts[0].signal.aborted, rotate);
  release();
  const idles = () => f.rpcs.filter(r => r.params.state === 'idle');
  await until(() => idles().length === (rotate ? 1 : 2));
  assert.deepEqual(contexts.map(ctx => ctx.prompt), [first.prompt, `${next.prompt}\n\n${resolveThreadPrompt(latest)}`]);
  assert.equal(contexts[1].deliveryId, latest.deliveryId);
  assert.equal(idles().at(-1).params.deliveryId, latest.deliveryId);
  assert.equal(idles().at(-1).params.sessionId, sessionId);
});

test('rotation waits for both an in-flight session write and durable invalidation', async t => {
  const f = await fixture(t);
  const path = join(f.dir, 'threads.json');
  const renames = [];
  const rename = fs.rename;
  const mockedRename = t.mock.method(fs, 'rename', async (from, to) => {
    if (to === path && renames.length < 2) await new Promise(resolve => renames.push(resolve));
    await rename(from, to);
  });
  syncBuiltinESMExports();
  const activities = [], contexts = [];
  const bridge = {
    getContract: () => contract,
    credentials: f.credentials,
    onReady: () => () => {}, onThreadMessage: () => () => {}, onThreadCancel: () => () => {}, onCardAction: () => () => {},
    async rpc(method, params) { if (method === 'thread.activity') activities.push(params); return {}; },
  };
  let oldWrite;
  const host = new SessionHost(bridge, async context => {
    contexts.push(context);
    if (contexts.length === 1) {
      oldWrite = context.session('old-claude-session').then(() => undefined, error => error);
      // The runner can exit on abort while a previously-started write is still settling.
      await new Promise(resolve => context.signal.addEventListener('abort', resolve, { once: true }));
      return;
    }
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), {});
    await context.session('new-claude-session');
  }, { configDir: f.dir, runtime: 'Test', approvalTool: 'test' });
  t.after(async () => {
    mockedRename.mock.restore(); syncBuiltinESMExports();
    for (const release of renames) release();
    await host.close();
  });
  await host.start();
  const first = message(), next = { ...message(), sessionId: 'abcdefabcdefabcdefabcdef' };
  host.message(first);
  await until(() => renames.length === 1, 'first session write');
  host.message(next);
  await new Promise(setImmediate);
  assert.equal(contexts[0].signal.aborted, true);
  assert.equal(contexts.length, 1);
  assert.equal(activities.some(r => r.sessionId === next.sessionId), false);
  renames[0]();
  await until(() => renames.length === 2, 'queued invalidation');
  assert.equal((await oldWrite)?.name, 'AbortError');
  assert.equal(JSON.parse(await readFile(path, 'utf8'))[first.agentThreadId].sessionId, 'old-claude-session');
  assert.equal(contexts.length, 1, 'new runner must not run before invalidation commits');
  renames[1]();
  await until(() => activities.some(r => r.deliveryId === next.deliveryId && r.state === 'idle'), 'rotated turn');
  assert.equal(contexts[1].resume, undefined);
  await assert.rejects(contexts[0].session('late-old-session'), { name: 'AbortError' });
  const mapping = JSON.parse(await readFile(path, 'utf8'))[next.agentThreadId];
  assert.equal(mapping.sessionId, 'new-claude-session');
  assert.equal(mapping.niaSessionId, next.sessionId);
});

test('AskUserQuestion consumes the human reply without including it in the next backlog batch', async t => {
  const f = await fixture(t), bridge = new BridgeClient(f.credentials), prompts = [];
  let answer;
  const host = new SessionHost(bridge, async ctx => {
    prompts.push(ctx.prompt);
    if (prompts.length === 1) answer = await ctx.permission('AskUserQuestion', { questions: [{ question: 'Continue?' }] });
  }, { configDir: f.dir, runtime: 'Test', approvalTool: 'test' });
  t.after(async () => { bridge.close(); await host.close(); });
  await host.start(); await bridge.start();
  const first = { ...message(), prompt: 'Ask' };
  host.message(first);
  await until(() => f.rpcs.some(r => r.params.state === 'waiting'));
  host.message({ ...message(), messages: [], prompt: 'Queued one' });
  host.message({ ...message('yes'), prompt: 'This reply must not be sent as a prompt' });
  host.message({ ...message(), messages: [], prompt: 'Queued two' });
  await until(() => f.rpcs.filter(r => r.params.state === 'idle').length === 2);
  assert.equal(answer.updatedInput.answers['Continue?'], 'yes');
  assert.deepEqual(prompts, ['Ask', 'Queued one\n\nQueued two']);
});

test('a non-answer tool update survives a pending question even if its prompt is not admitted', async t => {
  const f = await fixture(t), bridge = new BridgeClient(f.credentials), turns = [];
  const tool = { name: 'routine_lookup', description: 'Look up an item', inputSchema: { type: 'object' } };
  let answer;
  const host = new SessionHost(bridge, async ctx => {
    turns.push({ prompt: ctx.prompt, tools: ctx.tools });
    if (turns.length === 1) answer = await ctx.permission('AskUserQuestion', { questions: [{ question: 'Continue?' }] });
  }, { configDir: f.dir, runtime: 'Test', approvalTool: 'test', maxQueuedMessages: 1 });
  t.after(async () => { await host.close(); bridge.close(); });
  await host.start(); await bridge.start();
  host.message({ ...message(), prompt: 'Ask' });
  await until(() => f.rpcs.some(r => r.params.state === 'waiting'));
  host.message({ ...message(), messages: [], prompt: 'Queued' });
  assert.throws(() => host.message({ ...message(), messages: [], prompt: 'Not admitted', tools: [tool] }), /queue is full/);
  host.message(message('yes'));
  await until(() => f.rpcs.filter(r => r.params.state === 'idle').length === 2);
  assert.equal(answer.updatedInput.answers['Continue?'], 'yes');
  assert.deepEqual(turns, [
    { prompt: 'Ask', tools: contract.tools },
    { prompt: 'Queued', tools: [...contract.tools, tool] },
  ]);
});

test('mergeTools keeps the first session definition and gives connection tools priority', () => {
  const first = { name: 'routine_lookup', description: 'First', inputSchema: { type: 'object' } };
  const duplicate = { ...first, description: 'Duplicate', inputSchema: { type: 'object', required: ['id'] } };
  const builtInCollision = { ...first, name: 'send_message' };
  assert.deepEqual(mergeTools(contract.tools, [builtInCollision, first, duplicate]), [...contract.tools, first]);
});

for (const mode of ['cold', 'warm', 'tool', 'steer', 'fresh', 'retry-fails', 'auth']) test(`SessionHost recovery: ${mode}`, async t => {
  const f = await fixture(t), bridge = new BridgeClient(f.credentials), calls = [], errors = [];
  const seed = message('seed'), request = message('run'), steer = message('steer');
  const path = join(f.dir, 'threads.json');
  const mapping = async () => JSON.parse(await readFile(path, 'utf8'))[agentThreadId];
  const cold = ['cold', 'retry-fails'].includes(mode);
  if (cold) await writeFile(path, JSON.stringify({ [agentThreadId]: { sessionId: 'old', groupChatId: request.groupChatId, updatedAt: new Date().toISOString() } }), { mode: 0o600 });
  let ready = false, resumeSteered;
  const steered = new Promise(resolve => { resumeSteered = resolve; });
  t.after(resumeSteered);
  const host = new SessionHost(bridge, async ctx => {
    if (ctx.deliveryId === seed.deliveryId) return ctx.session('old');
    calls.push(ctx.resume);
    if (mode === 'tool') await ctx.history();
    if (mode === 'steer') { ctx.onSteer(() => true); ready = true; await steered; }
    if (mode === 'auth') throw new Error('403 Forbidden');
    if (ctx.resume || mode === 'fresh' || mode === 'retry-fails') throw new RuntimeInvalidResumeError('history rejected');
    assert.equal(await mapping(), undefined);
    await ctx.session('replacement');
  }, { configDir: f.dir, runtime: 'test', approvalTool: 'test', onError: e => errors.push(e) });
  t.after(async () => { await host.close(); bridge.close(); });
  await host.start(); await bridge.start();
  const idle = id => f.rpcs.find(r => r.params.deliveryId === id && r.params.state === 'idle');
  if (!cold && mode !== 'fresh') { host.message(seed); await until(() => idle(seed.deliveryId)); }
  host.message(request);
  if (mode === 'steer') { await until(() => ready); host.message(steer); resumeSteered(); }
  await until(() => idle(mode === 'steer' ? steer.deliveryId : request.deliveryId));
  const success = ['cold', 'warm'].includes(mode);
  assert.deepEqual(calls, success || mode === 'retry-fails' ? ['old', undefined] : [mode === 'fresh' ? undefined : 'old']);
  assert.equal(errors.length, success ? 0 : 1);
  if (mode !== 'fresh') assert.equal((await mapping())?.sessionId, success ? 'replacement' : mode === 'retry-fails' ? undefined : 'old');
});

test('session tools merge, invoke and persist only within their thread until cleared', async t => {
  const f = await fixture(t), contexts = [], errors = [];
  const bridge = new BridgeClient(f.credentials);
  const tool = { name: 'routine_lookup', description: 'Look up an item', inputSchema: { type: 'object' }, deferLoading: true };
  const host = new SessionHost(bridge, async context => {
    contexts.push(context.tools);
    if (context.tools.some(t => t.name === tool.name)) await context.callTool(tool.name, { id: 1 }, context.deliveryId);
    else await assert.rejects(context.callTool(tool.name, {}), /Unknown collaboration tool/);
  }, { configDir: f.dir, runtime: 'Test', approvalTool: 'test', onError: e => errors.push(e) });
  t.after(async () => { await host.close(); bridge.close(); });
  await host.start(); await bridge.start();
  const send = async (frame, expected) => {
    f.send(frame);
    await until(() => f.rpcs.some(r => r.method === 'thread.activity' && r.params.state === 'idle' && r.params.deliveryId === frame.deliveryId));
    assert.deepEqual(contexts.at(-1), expected);
  };
  const first = { ...message(), tools: [{ ...tool, name: 'send_message' }, tool, { ...tool, description: 'duplicate' }] };
  const expected = [...contract.tools, tool];
  await send(first, expected);
  const groupChatId = 'abcdef123456abcdef123456';
  await send({ ...message(), groupChatId, agentThreadId: stableExternalAgentThreadId(groupChatId, teamId), sessionId: 'abcdefabcdefabcdefabcdef' }, contract.tools);
  const retained = message();
  await send(retained, expected);
  await send({ ...message(), tools: [] }, contract.tools);
  const reintroduced = { ...message(), tools: [tool] };
  await send(reintroduced, expected);
  const cancel = { ...message(), type: 'thread.cancel', reason: 'user_aborted' };
  f.send(cancel);
  await until(() => f.frames.some(frame => frame.type === 'ack' && frame.deliveryId === cancel.deliveryId));
  await send(message(), contract.tools);
  const reintroducedAfterCancel = { ...message(), tools: [tool] };
  await send(reintroducedAfterCancel, expected);
  await send({ ...message(), sessionId: '333333333333333333333333' }, contract.tools);
  assert.deepEqual(errors, []);
  assert.deepEqual(f.rpcs.filter(r => r.method === 'tool.call').map(r => r.params),
    [first, retained, reintroduced, reintroducedAfterCancel].map(({ sessionId, deliveryId }) => ({ sessionId, toolCallId: deliveryId, name: tool.name, arguments: { id: 1 } })));
});
