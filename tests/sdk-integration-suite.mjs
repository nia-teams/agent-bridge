import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { BridgeClient, SessionHost, stableExternalAgentThreadId } from '@nia-teams/agent-bridge-core';
import { fixture, message, until, agentThreadId, sessionId, teamId, contract } from '../packages/core/tests/helpers.mjs';
const binary = fileURLToPath(new URL('./fixtures/mock-sdk-cli.mjs', import.meta.url));
export function sessionIntegrationSetup(runtime, createRunner, binKey, approvalTool, { executable = binary, ...runnerOptions } = {}) {
  return async function setup(t, extra = {}, prepare) {
    const f = await fixture(t), errors = [];
    await prepare?.(f);
    const bridge = new BridgeClient(f.credentials, { rpcTimeoutMs: 300, reconnectBaseMs: 10 });
    const contexts = [], runner = createRunner({ cwd: f.dir, [binKey]: executable, ...runnerOptions, ...extra });
    const host = new SessionHost(bridge, Object.assign(context => { contexts.push(context); return runner(context); }, { close: runner.close }), { configDir: f.dir, runtime, approvalTool, approvalTimeoutMs: 2000, onError: e => errors.push(e), ...extra });
    await host.start(); await bridge.start(); t.after(async () => { await host.close(); bridge.close(); });
    return { f, host, errors, contexts };
  }
}

export function sdkIntegrationSuite(runtime, createRunner, binKey, approvalTool) {
  const setup = sessionIntegrationSetup(runtime, createRunner, binKey, approvalTool);
  const idle = f => f.rpcs.filter(r => r.method === 'thread.activity' && r.params.state === 'idle');
  const sends = f => f.rpcs.filter(r => (r.method === 'tool.call' && r.params.name === 'send_message'));
  test(`${runtime}: server reminder resumes local SDK session and only explicit tools publish`, async t => {
    const { f, contexts } = await setup(t);
    const first = message(); f.send(first); await until(() => idle(f).length === 1);
    assert.equal(idle(f)[0].params.deliveryId, first.deliveryId); assert.equal(sends(f).length, 0);
    const reminder = { ...message(), prompt: '<system-reminder>use tools to reply</system-reminder>' };
    f.send(reminder); await until(() => idle(f).length === 2);
    assert.equal(contexts[1].prompt, reminder.prompt); assert.ok(contexts[1].resume);
    assert.equal(contexts[1].systemPrompt, contract.systemPrompt); assert.deepEqual(contexts[1].tools, contract.tools);
    assert.equal(idle(f)[1].params.deliveryId, reminder.deliveryId);
    assert.deepEqual(sends(f).map(r => r.params.arguments.content), ['SDK interim']);
  });
  test(`${runtime}: real SDK initialize, query, private result and durable resume`, async t => {
    const { f, host, errors } = await setup(t); host.message(message('hello'));
    await until(() => idle(f).length === 1, 'first idle', 10000);
    await until(() => f.rpcs.some(r => r.method === 'thread.activity' && r.params.state === 'idle'));
    const saved = JSON.parse(await readFile(`${f.dir}/threads.json`, 'utf8'));
    assert.ok(saved[agentThreadId].sessionId);
    host.message(message('second'));
    await until(() => idle(f).length === 2, 'second idle', 10000);
    assert.equal(JSON.parse(await readFile(`${f.dir}/threads.json`, 'utf8'))[agentThreadId].sessionId, saved[agentThreadId].sessionId);
    assert.deepEqual(sends(f).map(r => r.params.arguments.content), []);
    assert.deepEqual(errors, []);
  });
  test(`${runtime}: real in-process MCP history/send tool routing and no duplicate natural final`, async t => {
    const { f, host, errors } = await setup(t); host.message(message('use tools'));
    await until(() => sends(f).length === 1, 'MCP publication', 10000);
    await until(() => f.rpcs.some(r => r.method === 'thread.activity' && r.params.state === 'idle'), 'MCP idle', 10000);
    assert.equal(sends(f)[0].params.arguments.content, 'SDK interim');
    assert.equal(f.rpcs.find(r => (r.method === 'tool.call' && r.params.name === 'chat_history')).params.sessionId, sessionId);
    assert.deepEqual(errors, []);
  });
  test(`${runtime}: default runner handles a tool permission without a TaskBar card`, async t => {
    const { f, host, errors } = await setup(t); host.message(message('permission'));
    await until(() => idle(f).length === 1, 'full-auto idle', 10000);
    assert.equal(f.rpcs.some(r => r.method === 'card.upsert'), false);
    assert.deepEqual(errors, []);
  });
  for (const outcome of ['approved', 'tampered', 'canceled']) test(`${runtime}: canUseTool → signed TaskBar ${outcome}`, async t => {
    const { f, host, errors } = await setup(t, { fullAuto: false }); host.message(message('permission'));
    await until(() => f.rpcs.some(r => r.method === 'card.upsert'), 'permission card', 10000);
    const card = f.rpcs.find(r => r.method === 'card.upsert');
    assert.equal(card.params.verifyToolName, approvalTool);
    await f.confirm(card, { tamper: outcome === 'tampered', decision: outcome === 'canceled' ? 'canceled' : 'approved' });
    await until(() => idle(f).length === 1, 'permission idle', 10000);
    assert.ok(f.rpcs.some(r => r.method === 'card.cancel'));
    assert.equal(errors.length > 0, outcome === 'tampered');
  });
  test(`${runtime}: cancel aborts SDK query and pending approval without publishing final`, async t => {
    const { f, host } = await setup(t, { fullAuto: false }); host.message(message('permission'));
    await until(() => f.rpcs.some(r => r.method === 'card.upsert'), 'pending card', 10000);
    host.cancel({ ...message(), type: 'thread.cancel', reason: 'user_aborted' });
    await until(() => f.rpcs.some(r => r.method === 'card.cancel'));
    const next = message('next'); host.message(next);
    await until(() => idle(f).some(r => r.params.deliveryId === next.deliveryId), 'next turn', 10000);
    assert.equal(sends(f).length, 0);
  });
  test(`${runtime}: AskUserQuestion waits for invoking human's GroupChat answer`, async t => {
    const { f, host } = await setup(t); host.message(message('question'));
    await until(() => sends(f).length === 1, 'question published', 10000);
    assert.match(sends(f)[0].params.arguments.content, /Choose a color/);
    await until(() => f.rpcs.some(r => r.method === 'thread.activity' && r.params.state === 'waiting'), 'question waiting activity', 10000);
    host.message(message('Blue'));
    await until(() => idle(f).length === 1, 'answered idle', 10000);
    assert.equal(sends(f).length, 1);
    assert.equal(f.rpcs.filter(r => r.method === 'card.upsert').length, 0);
  });
  test(`${runtime}: new GroupChat gets separate session, rotated Nia session cancels old query`, async t => {
    const { f, host } = await setup(t); host.message(message('hold'));
    await until(() => f.rpcs.some(r => r.method === 'thread.activity' && r.params.state === 'executing'));
    host.message({ ...message('new turn'), sessionId: 'abcdefabcdefabcdefabcdef' });
    await until(() => idle(f).some(r => r.params.sessionId === 'abcdefabcdefabcdefabcdef'), 'rotated turn idle', 10000);
    assert.equal(idle(f).at(-1).params.sessionId, 'abcdefabcdefabcdefabcdef');
    const group = 'abcdef123456abcdef123456';
    host.message({ ...message('other group'), groupChatId: group, agentThreadId: stableExternalAgentThreadId(group, teamId) });
    await until(() => idle(f).length >= 2, 'other chat idle', 10000);
    const saved = JSON.parse(await readFile(`${f.dir}/threads.json`, 'utf8'));
    assert.equal(Object.keys(saved).length, 2); assert.notEqual(...Object.values(saved).map(v => v.sessionId));
  });
}

export function sdkResumeRecoverySuite(runtime, createRunner, binKey, approvalTool) {
  const setup = sessionIntegrationSetup(runtime, createRunner, binKey, approvalTool);
  for (const mode of ['cold', 'warm', 'native-tool', 'assistant-tool', 'fresh', 'retry-fails', 'auth', 'config']) test(`${runtime}: ${mode} resume recovery`, async t => {
    const cold = mode === 'cold' || mode === 'retry-fails';
    const staleId = '14f37059-205b-4bf1-9cf9-4bccb827506b';
    const { f, host, contexts, errors } = await setup(t, {}, async f => {
      const previous = process.env.NIA_MOCK_LOG;
      process.env.NIA_MOCK_LOG = `${f.dir}/cli.jsonl`;
      t.after(() => { if (previous === undefined) delete process.env.NIA_MOCK_LOG; else process.env.NIA_MOCK_LOG = previous; });
      if (cold) await writeFile(`${f.dir}/threads.json`, JSON.stringify({
        [agentThreadId]: { sessionId: staleId, groupChatId: message().groupChatId, updatedAt: new Date().toISOString() },
      }), { mode: 0o600 });
    });
    const mapping = async () => JSON.parse(await readFile(`${f.dir}/threads.json`, 'utf8'))[agentThreadId];
    const idle = deliveryId => f.rpcs.find(r => r.params.state === 'idle' && r.params.deliveryId === deliveryId);
    const seed = message('seed');
    if (!cold && mode !== 'fresh') {
      host.message(seed);
      await until(() => idle(seed.deliveryId), 'seed idle', 10000);
    }
    const old = cold ? staleId : mode === 'fresh' ? undefined : (await mapping()).sessionId;
    const retried = cold || mode === 'warm';
    const request = message(`resume-recovery ${mode === 'fresh' || mode === 'retry-fails' ? 'always' : mode}`);
    host.message(request);
    await until(() => idle(request.deliveryId), 'test idle', 10000);
    assert.deepEqual(contexts.filter(c => c.deliveryId === request.deliveryId).map(c => c.resume), retried ? [old, undefined] : [old], errors.map(e => e.message).join('; '));
    assert.equal(errors.length, mode === 'warm' || mode === 'cold' ? 0 : 1);
    if (retried) {
      assert.notEqual((await mapping()).sessionId, old);
      const launches = (await readFile(`${f.dir}/cli.jsonl`, 'utf8')).trim().split('\n').map(JSON.parse)
        .filter(row => row.kind === 'spawn' && row.args.some(arg => arg === '--input-format' || arg === '--input-format=stream-json'));
      assert.equal(launches.length, 2);
      assert.throws(() => process.kill(launches[0].pid, 0), { code: 'ESRCH' });
    } else if (old) assert.equal((await mapping()).sessionId, old);
  });
}
