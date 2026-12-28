import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { loadRuntime, cdpFixture } from './helpers.mjs';
import { resolveDoubaoPlatform, resolveDoubaoBinary, createDoubaoRuntime } from '../dist/runner.js';

const require = createRequire(import.meta.url);
const { parseOptions } = await import(pathToFileURL(require.resolve('doubao-cli/src/cli.mjs')).href);
const installed = (...paths) => path => paths.includes(path);

test('macOS prefers DoubaoWork, selects Doubao, respects explicit desktop selection, and fails clearly when absent', () => {
  const both = installed('/Applications/DoubaoWork.app', '/Applications/Doubao.app');
  assert.equal(resolveDoubaoPlatform(undefined, 'darwin', both), 'work');
  assert.equal(resolveDoubaoPlatform('doubao', 'darwin', both), 'doubao');
  assert.equal(resolveDoubaoPlatform(undefined, 'darwin', installed('/Applications/Doubao.app')), 'doubao');
  assert.equal(resolveDoubaoPlatform(undefined, 'darwin', installed()), 'cli');
  assert.equal(resolveDoubaoPlatform('auto', 'darwin', both, '/official/doubao'), 'cli');
  assert.throws(() => resolveDoubaoPlatform('work', 'darwin', installed('/Applications/Doubao.app')), /Install and sign in/);
  assert.equal(resolveDoubaoPlatform(undefined, 'linux', installed()), 'cli');
  assert.equal(resolveDoubaoPlatform('headless', 'darwin', installed()), 'headless');
  assert.throws(() => resolveDoubaoPlatform('work', 'linux', both), /requires macOS/);
});

test('default executable is the bundled unified driver, never PATH or @bytedance CLI', async () => {
  assert.match(resolveDoubaoBinary(), /doubao-cli\/bin\/doubao\.mjs$/);
  assert.equal(JSON.parse(await readFile(require.resolve('doubao-cli/package.json'), 'utf8')).version, '0.23.3');
});

async function setup(t, os = 'darwin') {
  const dir = await mkdtemp(join(tmpdir(), 'nia-doubao-unit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keys = ['NIA_MOCK_LOG', 'NIA_MOCK_WAIT', 'NIA_MOCK_CDP', 'NIA_MOCK_NO_LOGIN', 'NIA_MOCK_STOP', 'DOUBAO_CDP_ENDPOINT'];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  t.after(() => { for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
  process.env.NIA_MOCK_LOG = join(dir, 'calls.jsonl');
  process.env.NIA_MOCK_CDP = 'ready';
  const cdp = os === 'darwin' ? await cdpFixture(t) : undefined;
  if (cdp) process.env.DOUBAO_CDP_ENDPOINT = cdp.endpoint;
  const create = await loadRuntime(os);
  const make = options => create({ cwd: dir, platform: os === 'linux' ? 'headless' : 'auto', ...options });
  const calls = async () => (await readFile(join(dir, 'calls.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line).args);
  const turnInput = overrides => ({ systemPrompt: 'Server policy', prompt: 'hi --full-auto -literal', signal: new AbortController().signal, onSession: async () => {}, ...overrides });
  return { dir, make, calls, turnInput, cdp };
}

test('desktop create then send persists receipt and returns reply.text without navigation; exact flags match real parser', async t => {
  const { dir, make, calls, turnInput } = await setup(t);
  const runtime = make();
  const sessions = [];
  await Promise.all([runtime.ready(), runtime.ready()]);
  const result = await runtime.runTurn(turnInput({ onSession: async id => { sessions.push(id); } }));
  assert.equal(result.text, 'Doubao final reply');
  assert.equal(result.sessionId, sessions[0]);
  await runtime.runTurn(turnInput({ resume: sessions[0] }));
  const records = await calls();
  assert.equal(records.filter(a => a.includes('cdp')).length, 1);
  assert.equal(records.filter(a => a.includes('models')).length, 0);
  const create = records.find(a => a.includes('create'));
  assert.equal(create[create.indexOf('--platform') + 1], 'headless');
  assert.equal(create[create.indexOf('--workspace') + 1], dir);
  assert.equal(create[create.indexOf('--runtime') + 1], 'local');
  assert.equal(create[create.indexOf('--permission') + 1], 'FullAccess');
  assert.equal(create.at(-1), 'Server policy\n\nhi --full-auto -literal');
  assert.ok(records.some(a => a.includes('send') && a.includes(sessions[0].split(':')[1])));
  for (const args of records) assert.doesNotThrow(() => parseOptions(args));
  for (const args of records.filter(a => a.includes('--wait'))) {
    assert.equal(args[args.indexOf('--timeout') + 1], '86400');
    assert.equal(parseOptions(args).timeoutMs, 86_400_000);
  }
  assert.equal(records.some(a => a.includes('launch') || a.includes('open') || a.includes('login')), false);
});

test('Doubao.app explicit selection, model and full-auto map to local FullAccess using supported driver flags', async t => {
  const { make, calls, turnInput } = await setup(t);
  const second = await cdpFixture(t, 'doubao');
  process.env.DOUBAO_CDP_ENDPOINT = second.endpoint;
  await make({ platform: 'doubao', model: '豆包', fullAuto: true }).runTurn(turnInput());
  const args = (await calls()).find(a => a.includes('create'));
  assert.equal(args[args.indexOf('--platform') + 1], 'headless');
  assert.equal(args[args.indexOf('--permission') + 1], 'FullAccess');
  assert.equal(args[args.indexOf('--model') + 1], '豆包');
  assert.doesNotThrow(() => parseOptions(args));
});

for (const [state, restart, succeeds] of [['down', false, true], ['running', false, false], ['running', true, true], ['wrong', true, false]]) {
  test(`CDP startup ${state}, restart consent ${restart}`, async t => {
    const { make, calls } = await setup(t);
    process.env.NIA_MOCK_CDP = state;
    const runtime = make({ restartApp: restart });
    if (succeeds) await runtime.ready();
    else await assert.rejects(runtime.ready(), /restart-app|wrong CDP/);
    const launch = (await calls()).find(a => a.includes('launch'));
    if (state === 'wrong') assert.equal(launch, undefined);
    else { assert.ok(launch); assert.equal(launch.includes('--yes'), restart); }
  });
}

for (const os of ['darwin', 'linux']) {
  test(`${os} unauthenticated startup gives sign-in instructions, never runs QR login`, async t => {
    const { make, calls, cdp } = await setup(t, os);
    process.env.NIA_MOCK_NO_LOGIN = '1';
    if (cdp) cdp.login = true;
    await assert.rejects(make().ready(), /[Ss]ign.in/);
    assert.equal((await calls()).some(a => a.includes('login') || a.includes('create')), false);
  });
}

test('headless default uses cloud; explicit local FullAccess is authorized programmatically', async t => {
  const { make, calls, turnInput } = await setup(t, 'linux');
  await make().runTurn(turnInput());
  const args = (await calls()).find(a => a.includes('create'));
  assert.equal(args[args.indexOf('--runtime') + 1], 'cloud');
  assert.equal(args.includes('--workspace'), false);
  assert.equal(args.includes('--permission'), false);
  await make({ runtime: 'local', fullAuto: true }).runTurn(turnInput());
});

test('abort during first submission still collects receipt and stops its exact run, no premature persistence', async t => {
  const { make, calls, turnInput } = await setup(t);
  const runtime = make();
  await runtime.ready();
  const controller = new AbortController();
  let persisted = false;
  const turn = runtime.runTurn(turnInput({ prompt: 'hold-submit', signal: controller.signal, onSession: async () => { persisted = true; } }));
  const timer = setTimeout(() => controller.abort(new Error('cancelled')), 80);
  await assert.rejects(turn, /cancelled/);
  clearTimeout(timer);
  const stopped = (await calls()).find(a => a.includes('stop'));
  assert.ok(stopped);
  assert.ok(stopped.includes('--run'));
  assert.equal(persisted, false);
});

for (const scenario of ['malformed', 'missing-receipt', 'authfail']) {
  test(`submission ${scenario} is never resent or published`, async t => {
    const { make, calls, turnInput } = await setup(t);
    await assert.rejects(make().runTurn(turnInput({ prompt: scenario })), /no valid|sign-in/);
    assert.equal((await calls()).filter(a => a.includes('create')).length, 1);
  });
}

for (const scenario of ['mismatch', 'empty', 'approval']) {
  test(`wait ${scenario} refuses a false final`, async t => {
    const { make, calls, turnInput } = await setup(t);
    process.env.NIA_MOCK_WAIT = scenario;
    await assert.rejects(make().runTurn(turnInput()), /mismatched|without assistant|interactive input/);
    if (scenario === 'approval') assert.ok((await calls()).some(a => a.includes('stop')));
  });
}

test('acceptanceTimeoutMs and promptTimeoutMs enforce watchdogs and validate positive finite values', async t => {
  assert.throws(() => createDoubaoRuntime({ cwd: '.', acceptanceTimeoutMs: 0 }), /timeouts must be positive/);
  assert.throws(() => createDoubaoRuntime({ cwd: '.', promptTimeoutMs: -5 }), /timeouts must be positive/);
  const { make, calls, turnInput } = await setup(t, 'linux');
  await assert.rejects(make({ acceptanceTimeoutMs: 120 }).runTurn(turnInput({ prompt: 'unaccepted-hang' })), /acceptance timed out/);
  process.env.NIA_MOCK_WAIT = 'hold';
  await assert.rejects(make({ promptTimeoutMs: 120 }).runTurn(turnInput({ prompt: 'hold-turn' })), /task timed out/);
  assert.ok((await calls()).some(a => a.includes('stop')));
});

test('ready() resets cached promise on failure so subsequent retries can succeed', async t => {
  const { make } = await setup(t, 'linux');
  process.env.NIA_MOCK_NO_LOGIN = '1';
  const runtime = make();
  await assert.rejects(runtime.ready(), /not signed in/);
  delete process.env.NIA_MOCK_NO_LOGIN;
  await runtime.ready();
  assert.equal(runtime.backend, 'headless');
});
