import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BridgeClient, SessionHost } from '@nia-teams/agent-bridge-core';
import { contract, fixture, message, until } from '../../core/tests/helpers.mjs';
import { createWorkBuddyRunner } from '../dist/runner.js';
import { fileURLToPath } from 'node:url';

const binary = fileURLToPath(new URL('../../../tests/fixtures/mock-sdk-cli.mjs', import.meta.url));
const idKey = 'codebuddy.ai/conversationRequestId';
const deferredTool = { name: 'deferred_test', description: 'A deferred collaboration tool', inputSchema: { type: 'object' }, deferLoading: true };

async function setup(t, tools = contract.tools) {
  const f = await fixture(t);
  f.readyOverrides = { tools };
  const path = join(f.dir, 'cli.jsonl');
  const previous = process.env.NIA_MOCK_LOG;
  process.env.NIA_MOCK_LOG = path;
  const errors = [], turns = [];
  const runner = createWorkBuddyRunner({ cwd: f.dir, model: 'glm-5.3', codebuddyBin: binary });
  const bridge = new BridgeClient(f.credentials, { rpcTimeoutMs: 1000 });
  const host = new SessionHost(bridge, Object.assign(context => { turns.push(context); return runner(context); }, { close: runner.close }), {
    configDir: f.dir, cwd: f.dir, runtime: 'WorkBuddy', approvalTool: 'workbuddy.approval', onError: error => errors.push(error),
  });
  t.after(async () => {
    await host.close(); bridge.close();
    if (previous === undefined) delete process.env.NIA_MOCK_LOG;
    else process.env.NIA_MOCK_LOG = previous;
  });
  await host.start(); await bridge.start();
  const rows = () => existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const prompts = () => rows().filter(row => row.message?.type === 'user').map(row => row.message);
  const controls = () => rows().filter(row => row.message?.request?.subtype === 'steer').map(row => row.message.request);
  const spawns = () => rows().filter(row => row.kind === 'spawn').map(row => row.args);
  const pids = () => rows().filter(row => row.kind === 'pid').map(row => row.pid);
  const idle = () => f.rpcs.filter(rpc => rpc.method === 'thread.activity' && rpc.params.state === 'idle').map(rpc => rpc.params);
  const stored = frame => existsSync(join(f.dir, 'threads.json')) && JSON.parse(readFileSync(join(f.dir, 'threads.json'), 'utf8'))[frame.agentThreadId];
  const prompt = text => ({ ...message(text), prompt: text });
  const start = async frame => {
    host.message(frame);
    await until(() => stored(frame)?.niaSessionId === frame.sessionId && prompts().some(m => m.message.content === frame.prompt), 'runtime session ready', 10000);
  };
  return { f, host, errors, turns, prompts, controls, spawns, pids, idle, stored, prompt, start };
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

test('WorkBuddy steers multiple messages in turn and reuses the stream for startup backlog', async t => {
  const { f, host, errors, turns, prompts, controls, spawns, idle, stored, prompt } = await setup(t);
  const first = prompt('startup turn'), second = prompt('queued first'), third = prompt('queued second');
  host.message(first); host.message(second); host.message(third);
  await until(() => idle().length === 2, 'startup and queued batch');
  assert.deepEqual(prompts().map(m => m.message.content), ['startup turn', 'queued first\n\nqueued second']);
  assert.equal(idle()[1].deliveryId, third.deliveryId);
  assert.equal(spawns().length, 1);

  const active = prompt('steer-hold'), a = prompt('first live'), b = prompt('second live');
  host.message(active);
  await until(() => f.rpcs.some(r => r.params.label === 'Using MockWorkBuddy…'), 'steer gate is open');
  host.message(a); host.message(b);
  await until(() => idle().length === 3, 'steered delivery completion');
  assert.deepEqual(controls().map(r => r.content_blocks[0].text), ['first live', 'second live']);
  assert.ok(controls().every(r => r.expected_request_id === prompts()[2]._meta[idKey] && r.session_id === stored(active).sessionId));
  assert.equal(prompts().length, 3);
  assert.equal(idle()[2].deliveryId, b.deliveryId);
  assert.equal(turns.length, 3);
  assert.deepEqual(errors, []);
});

for (const mode of ['crash', 'error']) test(`WorkBuddy ${mode} after live inputs reports the latest delivery without replay`, async t => {
  const { f, host, errors, prompts, controls, spawns, idle, stored, prompt, start } = await setup(t);
  const first = prompt('steer-hold'); await start(first);
  await until(() => f.rpcs.some(r => r.params.label === 'Using MockWorkBuddy…'), 'steer gate is open');
  host.message(prompt('accepted live'));
  await until(() => controls().length === 1, 'first control request');
  const failed = prompt(`steer-${mode}`); host.message(failed);
  await until(() => idle().length === 1, 'failure idle');
  assert.equal(idle()[0].deliveryId, failed.deliveryId);
  assert.match(idle()[0].errorMessage, mode === 'error' ? /Mock runtime error/ : /steering failed|ended without a result/);
  assert.equal(errors.length, 1);
  const saved = stored(first).sessionId;
  const recovered = prompt('recover'); host.message(recovered);
  await until(() => idle().length === 2, 'recovery idle');
  assert.equal(idle()[1].deliveryId, recovered.deliveryId);
  assert.equal(idle()[1].errorMessage, undefined);
  assert.deepEqual(prompts().map(m => m.message.content), ['steer-hold', 'recover']);
  assert.deepEqual(controls().map(r => r.content_blocks[0].text), ['accepted live', `steer-${mode}`]);
  assert.equal(spawns().length, 2);
  assert.equal(spawns()[1][spawns()[1].indexOf('--resume') + 1], saved);
});

test('WorkBuddy batches only explicit CLI boundary declines as the next runtime request', async t => {
  const { f, host, errors, prompt, start, idle, prompts, controls, spawns } = await setup(t);
  await start(prompt('steer-hold'));
  await until(() => f.rpcs.some(r => r.params.label === 'Using MockWorkBuddy…'), 'steer gate is open');
  const last = prompt('steer-race second');
  host.message(prompt('steer-race first')); host.message(last);
  await until(() => idle().length === 1, 'next SDK request finished');
  assert.equal(idle()[0].deliveryId, last.deliveryId);
  assert.deepEqual(prompts().map(m => m.message.content), ['steer-hold', 'steer-race first\n\nsteer-race second']);
  assert.equal(controls().length, 2);
  assert.equal(spawns().length, 1);
  assert.deepEqual(errors, []);
});

test('WorkBuddy retries explicit missing resume once, but never retries a generic EOF', async t => {
  const { f, host, errors, prompt, idle, stored, prompts, spawns } = await setup(t);
  const seed = prompt('seed'); host.message(seed);
  await until(() => idle().length === 1, 'seed');
  const saved = stored(seed).sessionId;
  host.message(prompt('clean-exit'));
  await until(() => idle().length === 2, 'tear down warm session');
  assert.equal(spawns().length, 1);
  // Even on a resumed session a clean EOF before init is not proof of stale history.
  host.message(prompt('exit-before-init'));
  await until(() => idle().length === 3, 'generic resume EOF');
  assert.equal(spawns().length, 2);
  assert.equal(stored(seed).sessionId, saved);
  await writeFile(join(f.dir, '.mock-stale'), '');
  host.message(prompt('stale-check'));
  await until(() => idle().length === 4, 'stale resume retried once');
  assert.equal(spawns().length, 4);
  assert.equal(spawns()[2][spawns()[2].indexOf('--resume') + 1], saved);
  assert.equal(spawns()[3].includes('--resume'), false);
  assert.notEqual(stored(seed).sessionId, saved);
  assert.deepEqual(prompts().map(m => m.message.content), ['seed', 'clean-exit', 'exit-before-init', 'stale-check', 'stale-check']);
  assert.equal(errors.length, 2);
});

test('WorkBuddy rotation, removal, and shutdown close idle CLI processes and revoke their deferred tool scopes', async t => {
  const { host, prompt, idle, stored, spawns, pids, errors } = await setup(t, [...contract.tools, deferredTool]);
  const endpoint = index => {
    const args = spawns()[index];
    return JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers.nia_deferred;
  };
  const tool = async (index, method = 'tools/list') => {
    const { url, headers } = endpoint(index);
    const res = await fetch(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: method === 'tools/call' ? { name: deferredTool.name, arguments: {} } : {} }) });
    assert.equal(res.status, 200);
    return (await res.json()).result;
  };
  const closed = async index => {
    await until(() => !isAlive(pids()[index]), 'closed CodeBuddy child');
    await assert.rejects(fetch(endpoint(index).url));
  };
  const first = prompt('first scope'); host.message(first);
  await until(() => idle().length === 1, 'first idle');
  assert.deepEqual((await tool(0)).tools.map(tool => tool.name), [deferredTool.name]);
  assert.match((await tool(0, 'tools/call')).content[0].text, /No active WorkBuddy turn/);
  const rotated = { ...prompt('rotated scope'), sessionId: 'abcdefabcdefabcdefabcdef' }; host.message(rotated);
  await until(() => idle().length === 2, 'rotated idle');
  await closed(0);
  assert.equal(spawns()[1].includes('--resume'), false);
  await host.cancel({ ...rotated, type: 'thread.cancel', reason: 'removed_from_group' });
  await closed(1);
  assert.equal(stored(rotated), undefined);
  host.message({ ...rotated, deliveryId: 'rejoined', prompt: 'rejoined scope' });
  await until(() => idle().length === 3, 'rejoin idle');
  await host.close(); await closed(2);
  assert.equal(spawns().length, 3);
  assert.deepEqual(errors, []);
});

test('WorkBuddy completion-boundary deliveries stay in the SessionHost backlog', async t => {
  const { f, host, prompt, idle, prompts, controls } = await setup(t);
  const first = prompt('finish first');
  let reply;
  f.handleRpc = (rpc, ws) => {
    if (rpc.method !== 'thread.activity' || rpc.params.deliveryId !== first.deliveryId || rpc.params.state !== 'idle') return false;
    reply = () => ws.send(JSON.stringify({ type: 'rpc.response', protocolVersion: 3, requestId: rpc.requestId, ok: true, result: {} }));
    return true;
  };
  host.message(first);
  await until(() => reply, 'completion publication in flight');
  const last = prompt('completion queued second');
  host.message(prompt('completion queued first')); host.message(last);
  reply();
  await until(() => idle().some(event => event.deliveryId === last.deliveryId), 'completion batch finished');
  assert.deepEqual(prompts().map(m => m.message.content), ['finish first', 'completion queued first\n\ncompletion queued second']);
  assert.deepEqual(controls(), []);
});

test('WorkBuddy opens a fresh runtime when the runner workspace changes in the same Nia session', async t => {
  const f = await fixture(t);
  const newCwd = join(f.dir, 'workspace');
  await mkdir(newCwd);
  const log = join(f.dir, 'cwd-cli.jsonl');
  const previous = process.env.NIA_MOCK_LOG;
  process.env.NIA_MOCK_LOG = log;
  const options = { cwd: f.dir, model: 'glm-5.3', codebuddyBin: binary };
  const runner = createWorkBuddyRunner(options);
  t.after(async () => {
    await runner.close();
    if (previous === undefined) delete process.env.NIA_MOCK_LOG;
    else process.env.NIA_MOCK_LOG = previous;
  });

  const sessionSignal = new AbortController().signal;
  const runtimeIds = [];
  const run = (prompt, resume) => runner({ ...contract, prompt, resume, signal: new AbortController().signal, sessionSignal,
    session: async id => { runtimeIds.push(id); }, activity: async () => {} });
  await run('first workspace');
  await run('same workspace', runtimeIds[0]);
  assert.equal(runtimeIds.length, 1);
  options.cwd = newCwd;
  await run('new workspace', runtimeIds[0]);
  assert.equal(runtimeIds.length, 2);
  assert.notEqual(runtimeIds[0], runtimeIds[1]);
  const spawns = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.kind === 'spawn');
  assert.equal(spawns.length, 2);
  assert.equal(spawns[1].args.includes('--resume'), false);
  assert.equal(await realpath(spawns[0].cwd), await realpath(f.dir));
  assert.equal(await realpath(spawns[1].cwd), await realpath(newCwd));
});
