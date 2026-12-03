import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { request } from 'node:http';
import { permissionOption, AgyHost, resolveAgyBinary } from '../dist/host.js';
import { McpRelay } from '../dist/mcp-relay.js';
import { mcpHttp } from './mcp-http.mjs';
import { fixture, contract, message, until } from '../../core/tests/helpers.mjs';
const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/nia-agy.mjs', import.meta.url));
test('permission decisions select only once options, preserve IDs and never widen to always', () => {
  const options = [{ optionId:'persist',kind:'allow_always' }, { optionId:'one-shot',kind:'allow_once' }, { optionId:'no',kind:'reject_once' }];
  assert.equal(permissionOption(options,true),'one-shot'); assert.equal(permissionOption(options,false),'no');
  assert.equal(permissionOption([{optionId:'allow',kind:'allow_always'}],true),undefined);
  assert.equal(permissionOption([{optionId:'allow'}],true),'allow');
  assert.equal(permissionOption([{optionId:'deny'}],false),'deny');
  for (const value of [null,{},[],[{optionId:3,kind:'allow_once'}]]) assert.equal(permissionOption(value,true),undefined);
});
test('invalid modes and nonpositive request timeouts fail before any process starts', () => {
  for (const options of [{mode:'unsafe'}, {requestTimeoutMs:0}, {promptTimeoutMs:-1}]) assert.throws(() => new AgyHost({}, { configDir: tmpdir(), cwd: tmpdir(), ...options }));
});
const textResult = (text, isError = false) => ({ ...(isError ? { isError: true } : {}), content: [{ type: 'text', text }] });
const mcpCall = (config, name, args, id = 1) => mcpHttp(config, { body: { id, method: 'tools/call', params: { name, arguments: args } } });
const mcpCancel = (config, requestId) => mcpHttp(config, { body: { method: 'notifications/cancelled', params: { requestId } } });
const abortOnly = signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));

test('MCP Streamable HTTP supports initialization, notifications, discovery and RPC errors', async t => {
  const relay = new McpRelay(); await relay.start(); t.after(() => relay.close());
  const tools = contract.tools.map(tool => ({ ...tool, deferLoading: true }));
  const { mcpServer, url, token, revoke } = relay.register({ tools, current: () => undefined });
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  assert.deepEqual(mcpServer, { type: 'http', name: 'nia-teams', url, headers: [{ name: 'Authorization', value: `Bearer ${token}` }] });
  const post = body => mcpHttp(mcpServer, { body });
  const initialize = await post({ id: 'init', method: 'initialize', params: { protocolVersion: '2025-11-25' } });
  assert.equal(initialize.status, 200);
  assert.equal(initialize.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(initialize.headers.has('mcp-session-id'), false);
  assert.deepEqual(await initialize.json(), { jsonrpc: '2.0', id: 'init', result: {
    protocolVersion: '2025-11-25', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'nia-teams', version: '0.3.9' },
  } });
  assert.equal((await (await post({ id: 1, method: 'initialize' })).json()).result.protocolVersion, '2025-03-26');
  for (const method of ['notifications/initialized', 'notifications/cancelled']) {
    const response = await post({ method });
    assert.equal(response.status, 202);
    assert.equal(await response.text(), '');
  }
  assert.deepEqual(await (await post({ id: 0, method: 'tools/list' })).json(), { jsonrpc: '2.0', id: 0, result: { tools: contract.tools } });
  for (const id of [null, {}, true]) {
    assert.deepEqual(await (await post({ id, method: 'ping' })).json(), { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request ID' } });
  }
  const nonfinite = await mcpHttp(mcpServer, { rawBody: '{"jsonrpc":"2.0","method":"ping","id":1e1000}' });
  assert.deepEqual(await nonfinite.json(), { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request ID' } });
  for (const params of [[], null, 0, 'bad']) {
    assert.deepEqual(await (await post({ id: 0, method: 'ping', params })).json(), { jsonrpc: '2.0', id: 0, error: { code: -32602, message: 'Invalid params' } });
  }
  assert.equal((await (await post({ id: 1, method: 'unknown' })).json()).error.code, -32601);
  assert.equal((await (await post({ id: 1 })).json()).error.code, -32600);
  const parseError = await mcpHttp(mcpServer, { rawBody: '{' });
  assert.deepEqual(await parseError.json(), { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  const unsupported = await mcpHttp(mcpServer, { method: 'PUT' });
  assert.equal(unsupported.status, 405);
  assert.equal(unsupported.headers.get('allow'), 'GET, POST, DELETE');
  assert.equal((await mcpHttp(mcpServer, { method: 'DELETE' })).status, 200);
  assert.equal((await post({ id: 1, method: 'ping' })).status, 200, 'DELETE does not revoke the scope');
  assert.equal((await mcpHttp(mcpServer, { url: new URL('/wrong', url) })).status, 404);
  for (const config of [{ ...mcpServer, headers: [] }, { ...mcpServer, headers: [{ name: 'Authorization', value: token }] },
    { ...mcpServer, headers: [{ name: 'Authorization', value: 'Bearer unknown' }] }]) {
    const unauthorized = await mcpHttp(config, { body: { id: 1, method: 'ping' } });
    assert.equal(unauthorized.status, 403);
    assert.equal(typeof (await unauthorized.json()).error, 'string');
  }
  const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  const max = ping.padEnd(512 * 1024);
  assert.equal((await mcpHttp(mcpServer, { rawBody: max })).status, 200);
  assert.equal((await mcpHttp(mcpServer, { rawBody: max + ' ' })).status, 413);
  revoke();
  assert.equal((await post({ id: 1, method: 'ping' })).status, 403);
});

test('MCP sends 413 and closes the connection even when the oversized upload never ends', { timeout: 5000 }, async t => {
  const relay = new McpRelay(); await relay.start(); t.after(() => relay.close());
  const { url, token } = relay.register({ tools: [], current: () => undefined });
  const closed = deferred();
  const body = await new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000) });
    req.once('close', closed.resolve);
    req.once('error', reject);
    req.once('response', async res => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks)) });
      } catch (error) { reject(error); }
    });
    req.write(Buffer.alloc(512 * 1024 + 1));
  });
  assert.deepEqual(body, { status: 413, body: { error: 'MCP request too large' } });
  await closed.promise;
});

test('MCP scopes isolate tools and calls, preserve tool errors, and reject inactive turns', async t => {
  const relay = new McpRelay(); await relay.start(); t.after(() => relay.close());
  const controller = new AbortController(), calls = [], pending = deferred(), entered = deferred();
  const context = { signal: controller.signal, callTool: async (name, args) => {
    calls.push({ name, args });
    if (args.fail) throw new Error('Agent Bridge disconnected');
    if (args.wait) { entered.resolve(); await pending.promise; }
    return { content: JSON.stringify(args) };
  } };
  let active = context;
  const scope = relay.register({ tools: contract.tools, current: () => active });
  const other = relay.register({ tools: contract.tools.filter(tool => tool.name === 'chat_history'), current: () => ({
    signal: new AbortController().signal, callTool: async () => ({ content: 'other session', isError: true }),
  }) });
  const call = async (name, args, config = scope.mcpServer) => (await mcpCall(config, name, args)).json();
  assert.notEqual(scope.token, other.token);
  assert.deepEqual((await call('chat_history')).result, textResult('{}'));
  assert.deepEqual((await call('chat_history', { limit: 3 })).result, textResult('{"limit":3}'));
  assert.deepEqual(calls, [{ name: 'chat_history', args: {} }, { name: 'chat_history', args: { limit: 3 } }]);
  for (const [name, args] of [['unknown', {}], [0, {}], ['chat_history', []], ['chat_history', null], ['chat_history', 'x']]) {
    assert.equal((await call(name, args)).error.code, -32602);
  }
  assert.equal((await call('send_message', {}, other.mcpServer)).error.code, -32602);
  assert.deepEqual((await call('chat_history', { fail: true })).result, textResult('Agent Bridge disconnected', true));
  assert.deepEqual((await call('chat_history', {}, other.mcpServer)).result, textResult('other session', true));
  active = undefined;
  assert.deepEqual((await call('chat_history')).result, textResult('Inactive tool scope', true));
  active = context;
  const inFlight = call('chat_history', { wait: true });
  await entered.promise;
  controller.abort(new Error('Turn canceled')); pending.resolve();
  assert.deepEqual((await inFlight).result, textResult('Turn canceled', true));
  assert.deepEqual((await call('chat_history')).result, textResult('Inactive tool scope', true));
  scope.revoke();
  assert.equal((await mcpCall(scope.mcpServer, 'chat_history')).status, 403);
  assert.deepEqual((await call('chat_history', {}, other.mcpServer)).result, textResult('other session', true));
});
test('MCP cancellation matches request ID and authenticated scope without aborting the turn', { timeout: 5000 }, async t => {
  const relay = new McpRelay(); await relay.start(); t.after(() => relay.close());
  const turn = new AbortController(), started = deferred();
  const scope = relay.register({ tools: contract.tools, current: () => ({ signal: turn.signal, async callTool(_name, args, signal) {
    if (!args.wait) return { content: 'still active' };
    started.resolve(signal);
    return abortOnly(signal);
  } }) });
  const other = relay.register({ tools: contract.tools, current: () => undefined });
  const inFlight = mcpCall(scope.mcpServer, 'chat_history', { wait: true }, 0);
  void inFlight.catch(() => {});
  const signal = await started.promise;
  for (const [config, id] of [[scope.mcpServer, '0'], [other.mcpServer, 0]]) {
    assert.equal((await mcpCancel(config, id)).status, 202);
    assert.equal(signal.aborted, false);
  }
  assert.equal((await (await mcpCall(scope.mcpServer, 'chat_history', {}, 0)).json()).error.code, -32600);
  const canceled = await mcpCancel(scope.mcpServer, 0);
  assert.equal(canceled.status, 202);
  assert.equal(await canceled.text(), '');
  assert.equal(signal.aborted, true);
  assert.equal(turn.signal.aborted, false);
  assert.deepEqual((await (await inFlight).json()).result, textResult('MCP tool call canceled', true));
  assert.deepEqual((await (await mcpCall(scope.mcpServer, 'chat_history', {}, 0)).json()).result, textResult('still active'));
});

for (const boundary of ['revoke', 'close']) test(`MCP ${boundary} aborts in-flight calls`, { timeout: 5000 }, async t => {
  const relay = new McpRelay(); await relay.start(); t.after(() => relay.close());
  const started = deferred();
  const scope = relay.register({ tools: contract.tools, current: () => ({ signal: new AbortController().signal, callTool(_name, _args, signal) {
    started.resolve(signal);
    return abortOnly(signal);
  } }) });
  const inFlight = mcpCall(scope.mcpServer, 'chat_history', {}, 'pending').catch(() => undefined);
  const signal = await started.promise;
  if (boundary === 'revoke') {
    scope.revoke();
    assert.equal((await mcpCall(scope.mcpServer, 'chat_history', {})).status, 403);
    assert.deepEqual((await (await inFlight).json()).result, textResult('MCP scope revoked', true));
  } else {
    await relay.close();
    await inFlight;
  }
  assert.equal(signal.aborted, true);
});

test('explicit binary discovery uses the selected executable and fails for missing paths', async t => {
  const dir=await mkdtemp(join(tmpdir(),'agy-discovery-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'agy');await writeFile(path,'#!/bin/sh\nexit 0\n',{mode:0o755});
  assert.equal(await resolveAgyBinary(path),path);
  await assert.rejects(resolveAgyBinary(join(dir,'missing')),/Cannot find agy/);
});
test('CLI help lists all commands; pair label/name aliases, private credentials and status work', async t => {
  const f=await fixture(t); f.pendingPolls=0;
  const help=(await exec(process.execPath,[cli,'--help'])).stdout;
  for (const flag of ['pair','status','start','--mode','--sandbox','--full-auto','--bypass-approvals','--agy-bin','--timeout-ms','--label']) assert.ok(help.includes(flag));
  await exec(process.execPath,[cli,'pair','--server-url',f.url,'--config-dir',f.dir,'--label','Label','--name','Name','--timeout-ms','3000']);
  f.credentials=JSON.parse(await readFile(join(f.dir,'credentials.json'),'utf8'));
  assert.equal(f.credentials.hostLabel,'Name');
  const status=(await exec(process.execPath,[cli,'status','--config-dir',f.dir])).stdout;
  assert.match(status,/Agent: Helper/);assert.ok(status.includes(f.url));assert.doesNotMatch(status,/PRIVATE KEY/);
  for (const args of [['start','--mode','bad'],['pair','--timeout-ms','0'],['unknown'],['start','--sandbox','bad']]) await assert.rejects(exec(process.execPath,[cli,...args]));
});

test('ACP null prompt timeout arms no timer; control requests retain their default timeout and fail the generation', async t => {
  const { AcpClient } = await import('../dist/acp-client.js');
  const client = new AcpClient(process.execPath, ['-e', 'process.stdin.resume()'], 37);
  t.after(() => client.close());
  const original = globalThis.setTimeout, timers = [];
  t.mock.method(globalThis, 'setTimeout', (...args) => { timers.push(args[1]); return original(...args); });
  const prompt = client.request('session/prompt', { sessionId: 'long' }, null);
  assert.deepEqual(timers, []);
  const init = client.request('initialize', {});
  assert.deepEqual(timers, [37]);
  await Promise.all([
    assert.rejects(init, /ACP request timeout: initialize/),
    assert.rejects(prompt, /ACP request timeout: initialize/),
  ]);
  assert.equal(client.available, false);
});

test('oversized explicit ACP request budgets clamp without overflow warnings or immediate generation failure', async t => {
  const { AcpClient } = await import('../dist/acp-client.js');
  const client = new AcpClient(process.execPath, ['-e', 'process.stdin.resume()'], 3_000_000_000);
  t.after(() => client.close());
  const warnings = [], delays = [], original = globalThis.setTimeout;
  const warning = value => { if (value.name === 'TimeoutOverflowWarning') warnings.push(value); };
  process.on('warning', warning); t.after(() => process.off('warning', warning));
  t.mock.method(globalThis, 'setTimeout', (...args) => { delays.push(args[1]); return original(...args); });
  const defaultBudget = assert.rejects(client.request('initialize', {}), /ACP child closed/);
  const explicitBudget = assert.rejects(client.request('session/new', {}, 4_000_000_000), /ACP child closed/);
  assert.deepEqual(delays, [2_147_483_647, 2_147_483_647]);
  await new Promise(resolve => original(resolve, 20));
  assert.equal(client.available, true);
  assert.deepEqual(warnings, []);
  await client.close(); await Promise.all([defaultBudget, explicitBudget]);
});

test('AgyHost retires older pending requests when the latest completes and applies only an explicit, clamped watchdog', async t => {
  const f = await fixture(t);
  const done = [], requests = [];
  const bridge = {
    credentials: f.credentials, getContract: () => contract,
    onReady: () => () => {}, onThreadMessage: () => () => {}, onThreadCancel: () => () => {}, onCardAction: () => () => {},
    async rpc(method, params) { if (method === 'thread.activity' && params.state === 'idle') done.push(params); return {}; },
  };
  const original = globalThis.setTimeout, delays = [];
  t.mock.method(globalThis, 'setTimeout', (...args) => { delays.push(args[1]); return original(...args); });
  for (const promptTimeoutMs of [undefined, 3_000_000_000]) {
    const host = new AgyHost(bridge, { configDir: f.dir, cwd: f.dir, promptTimeoutMs });
    try {
      await host.start(); await host.relay.start();
      host.ready = async () => ({
        available: true,
        request(method, _params, timeout, signal) {
          if (method === 'session/new') return Promise.resolve({ sessionId: 'mock-session' });
          if (method === 'session/resume' || method === 'session/set_mode') return Promise.resolve({});
          let resolve, reject;
          const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
          const pending = { promise, resolve, reject };
          requests.push({ ...pending, timeout, signal });
          signal.addEventListener('abort', () => pending.reject(signal.reason), { once: true });
          return pending.promise;
        },
      });
      const sent = requests.length;
      host.message(message('original'));
      await until(() => requests.length === sent + 1);
      const latest = message('steer'); host.message(latest);
      assert.equal(requests.length, sent + 2);
      const [older, newer] = requests.slice(sent);
      assert.equal(older.timeout, null); assert.equal(newer.timeout, null);
      newer.resolve({ stopReason: 'end_turn' });
      await until(() => done.at(-1)?.deliveryId === latest.deliveryId);
      assert.equal(older.signal.aborted, true);
      assert.equal(done.at(-1).errorMessage, undefined);
      assert.equal(delays.filter(delay => delay === 2_147_483_647).length, promptTimeoutMs ? 2 : 0);
    } finally { await host.close(); }
  }
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function controlledHost(t, rpc, options = {}) {
  const f = await fixture(t), calls = [], errors = [];
  const bridge = {
    credentials: f.credentials, getContract: () => contract,
    onReady: () => () => {}, onThreadMessage: () => () => {}, onThreadCancel: () => () => {}, onCardAction: () => () => {},
    rpc: async (method, params, signal) => { calls.push({ method, params }); await rpc?.(method, params, signal); return {}; },
  };
  const host = new AgyHost(bridge, { configDir: f.dir, cwd: f.dir, onError: e => errors.push(e), ...options });
  t.after(() => host.close());
  await host.start(); await host.relay.start();
  return { host, calls, errors, dir: f.dir };
}

test('MCP cancellation reaches AgyHost bridge RPCs for direct tools and queued publication', { timeout: 8000 }, async t => {
  const prompt = deferred(), ready = deferred(), pending = new Map();
  const { host, calls, errors } = await controlledHost(t, async (method, params, signal) => {
    if (method !== 'tool.call') return;
    pending.set(params.name, signal);
    return abortOnly(signal);
  });
  let config;
  host.ready = async () => ({
    available: true,
    notify() { prompt.resolve({ stopReason: 'cancelled' }); },
    async request(method, params) {
      if (method === 'session/new') {
        config = params.mcpServers[0];
        return { sessionId: 'cancel-test' };
      }
      if (method === 'session/prompt') { ready.resolve(); return prompt.promise; }
      return {};
    },
  });
  const frame = message('wait for MCP tool calls');
  host.message(frame);
  try {
    await ready.promise;
    for (const [name, args] of [['chat_history', {}], ['send_message', { content: 'cancel this publication' }]]) {
      const inFlight = mcpCall(config, name, args, name);
      void inFlight.catch(() => {});
      await until(() => pending.has(name));
      assert.equal((await mcpCancel(config, name)).status, 202);
      assert.deepEqual((await (await inFlight).json()).result, textResult('MCP tool call canceled', true));
      assert.equal(pending.get(name).aborted, true);
      assert.equal(host.threads.get(frame.agentThreadId).turn.accepting, true);
    }
  } finally {
    prompt.resolve({ stopReason: 'end_turn' });
  }
  await until(() => calls.some(c => c.params.deliveryId === frame.deliveryId));
  assert.deepEqual(errors, []);
});

const abortFrame = frame => ({ ...frame, type: 'thread.cancel', reason: 'user_aborted' });

test('rotation aborts an old cancel-idle RPC and lets the replacement turn keep its activity and delivery', { timeout: 8000 }, async t => {
  const first = message('original'), next = { ...message('replacement'), sessionId: 'abcdefabcdefabcdefabcdef' };
  const oldIdle = deferred(), releaseIdle = deferred(), oldPrompt = deferred(), newPrompt = deferred();
  const delivered = [];
  t.after(() => { releaseIdle.resolve(); oldPrompt.resolve({ stopReason: 'cancelled' }); newPrompt.resolve({ stopReason: 'end_turn' }); });
  const { host, calls, errors } = await controlledHost(t, async (method, params, signal) => {
    if (method !== 'thread.activity' || params.state !== 'idle') return;
    if (params.sessionId === first.sessionId) { oldIdle.resolve(signal); await releaseIdle.promise; }
    signal.throwIfAborted(); delivered.push(params);
  });
  const prompts = [];
  let session = 0;
  host.ready = async () => ({
    available: true,
    notify() { oldPrompt.resolve({ stopReason: 'cancelled' }); },
    request: async (method, params) => {
      if (method === 'session/new') return { sessionId: `mock-${++session}` };
      if (method !== 'session/prompt') return {};
      prompts.push(params); return params.sessionId === 'mock-1' ? oldPrompt.promise : newPrompt.promise;
    },
  });
  host.message(first);
  await until(() => prompts.length === 1);
  const oldThread = host.threads.get(first.agentThreadId), retiring = oldThread.worker;
  await host.cancel(abortFrame(first));
  await until(() => calls.some(c => c.params.deliveryId === first.deliveryId));
  const idleSignal = await oldIdle.promise;
  host.message(next);
  await until(() => prompts.length === 2);
  const replacement = host.threads.get(next.agentThreadId), active = replacement.turn;
  assert.equal(idleSignal.aborted, true);
  releaseIdle.resolve(); await retiring;
  assert.equal(replacement.turn, active);
  assert.equal(active.controller.signal.aborted, false);
  assert.deepEqual(delivered, []);
  newPrompt.resolve({ stopReason: 'end_turn' });
  await until(() => delivered.length === 1);
  assert.deepEqual(delivered[0], { sessionId: next.sessionId, state: 'idle', deliveryId: next.deliveryId });
  assert.deepEqual(errors, []);
});

for (const boundary of ['session/new', 'store.set']) test(`cancel at ${boundary} abandons setup and starts a fresh turn`, { timeout: 8000 }, async t => {
  const entered = deferred(), release = deferred();
  t.after(() => release.resolve());
  const { host, calls, errors, dir } = await controlledHost(t, undefined, { model: 'configured' });
  const requested = [];
  let n = 0;
  host.ready = async () => ({
    available: true,
    request: async (method, params) => {
      requested.push({ method, params });
      if (method === 'session/new') {
        const sessionId = `mock-${++n}`;
        if (n === 1 && boundary === 'session/new') { entered.resolve(); await release.promise; }
        return { sessionId };
      }
      return method === 'session/prompt' ? { stopReason: 'end_turn' } : {};
    },
  });
  if (boundary === 'store.set') {
    const set = host.store.set.bind(host.store);
    host.store.set = async (id, entry) => {
      const write = set(id, entry);
      if (entry.sessionId === 'v2:mock-1') { entered.resolve(); await release.promise; }
      return write;
    };
  }
  const first = message('canceled opening'), next = message('fresh opening');
  host.message(first);
  await entered.promise;
  await host.cancel(abortFrame(first));
  const canceledConfig = requested.find(r => r.method === 'session/new').params.mcpServers[0];
  assert.equal((await mcpCall(canceledConfig, 'chat_history')).status, 403);
  host.message(next); release.resolve();
  await until(() => calls.some(c => c.params.deliveryId === next.deliveryId));
  assert.deepEqual(requested.filter(r => r.method === 'session/prompt').map(r => r.params.sessionId), ['mock-2']);
  assert.equal(requested.some(r => r.method === 'session/resume'), false);
  if (boundary === 'session/new') assert.equal(requested.some(r => r.params.sessionId === 'mock-1'), false);
  const stored = JSON.parse(await readFile(join(dir, 'threads.json'), 'utf8'))[next.agentThreadId];
  assert.equal(stored.sessionId, 'v2:mock-2');
  assert.deepEqual(calls.filter(c => c.params.state === 'idle').map(c => c.params.deliveryId), [first.deliveryId, next.deliveryId]);
  assert.deepEqual(errors, []);
});
