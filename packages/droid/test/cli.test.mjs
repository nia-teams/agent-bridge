import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { generateEd25519KeyPair, saveCredentials } from '@nia-teams/agent-bridge-core';
import { json, readJson, server, session, sse, temp, waitFor } from '../../core/test/helpers.mjs';

const cli = fileURLToPath(new URL('../bin/nia-droid.mjs', import.meta.url));
const mock = fileURLToPath(new URL('./mock-droid.mjs', import.meta.url));
await chmod(mock, 0o755);
const exec = promisify(execFile);

const dispatch = (turnId, id = turnId) => ({
  type: 'dispatch',
  sessionId: session,
  turnId,
  deliveries: [{ text: id, id, messageId: `m-${id}` }],
});

async function setup(t) {
  const dir = await temp(t);
  const configDir = join(dir, 'bridge');
  const logFile = join(dir, 'droid.jsonl');
  const env = { ...process.env, NIA_DROID_CONFIG_DIR: configDir, FIXTURE_LOG: logFile };
  delete env.NIA_DROID_BIN;
  delete env.DROID_BIN;
  const run = (...args) => exec(process.execPath, [cli, ...args], { env, cwd: dir, timeout: 8000 });
  return { env, cwd: dir, run, configDir, logFile };
}

test('CLI documents Droid options and rejects removed/invalid flags', { timeout: 30_000 }, async t => {
  const f = await setup(t);
  const [helpRes, statusRes, stopRes] = await Promise.all([
    f.run('start', '--help'),
    f.run('status'),
    f.run('stop'),
  ]);
  const help = helpRes.stdout;
  for (const value of ['nia-droid connect', 'nia-droid pair', 'nia-droid start', 'nia-droid status', 'nia-droid stop', '--require-approval', '--droid-bin', '--model', '--effort', '--autonomy']) {
    assert.ok(help.includes(value), `Missing ${value} in help`);
  }
  assert.ok(!help.includes('--session'));
  assert.ok(!help.includes('--token-file'));
  assert.ok(!help.includes('--chat-store-dir'));
  assert.equal(statusRes.stdout.trim(), 'Stopped');
  assert.equal(stopRes.stdout.trim(), 'Stopped');

  await Promise.all([
    assert.rejects(f.run('unknown'), /Unknown command/),
    assert.rejects(f.run('start', '--session', session), /Unknown option/),
    assert.rejects(f.run('start', '--token-file', '/tmp/t'), /Unknown option/),
    assert.rejects(f.run('start', '--chat-store-dir', '/tmp/s'), /Unknown option/),
    assert.rejects(f.run('start', '--effort', 'bad', '--droid-bin', mock), /Invalid --effort/),
    assert.rejects(f.run('start', '--autonomy', 'bad', '--droid-bin', mock), /Invalid --autonomy/),
    assert.rejects(f.run('start', '--model=', '--droid-bin', mock), /Invalid --model/),
    assert.rejects(f.run('start', '--cwd=', '--droid-bin', mock), /--cwd requires a nonempty path/),
    assert.rejects(f.run('start', '--droid-bin', '/missing/droid'), /Cannot find droid/),
  ]);
});

test('paired CLI runs real Droid SDK + stdio MCP and stops cleanly', { timeout: 20_000 }, async t => {
  const f = await setup(t);
  const events = [], calls = [];
  let stream, seq = 0;

  const url = await server(t, async (req, res, target) => {
    if (target.pathname === '/api/agent-bridge/challenge') {
      return json(res, { teamId: session, keyGeneration: 1, challengeId: 'c1', nonce: 'n1', expiresInSeconds: 60 });
    }
    if (target.pathname === '/api/bridge/token') {
      return json(res, { token: 'paired-bearer', expiresAt: Date.now() + 300_000 });
    }
    assert.equal(req.headers.authorization, 'Bearer paired-bearer');
    if (target.pathname === '/api/bridge/stream') {
      stream = res;
      return res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
    }
    if (target.pathname === '/api/bridge/contract') {
      return json(res, {
        eventSeq: seq,
        model: 'contract-model',
        systemPrompt: 'Fixture contract.',
        tools: [{
          name: 'read_history',
          description: 'Read chat history',
          inputSchema: { type: 'object' },
          namespace: 'chat',
          deferLoading: false,
        }],
      });
    }
    const body = await readJson(req);
    assert.equal(body.sessionId, session);
    if (target.pathname === '/api/bridge/events') {
      for (const event of body.events) {
        assert.equal(event.seq, ++seq);
        events.push(event);
      }
      return json(res, { ok: true, ackSeq: seq });
    }
    if (target.pathname === '/api/bridge/tool-call') {
      assert.ok(events.some(e => e.type === 'turn_start' && e.turnId === body.turnId));
      calls.push(body);
      return json(res, { content: 'fixture reply' });
    }
    assert.fail(`Unexpected request: ${target.pathname}`);
  });
  await saveCredentials({
    ...generateEd25519KeyPair(), serverUrl: url, teamId: session, agentSlug: 'droid', agentName: 'Factory Droid',
    issuer: url, keyGeneration: 1, hostLabel: 'host', pairedAt: new Date().toISOString(),
  }, f.configDir);

  const child = spawn(process.execPath, [
    cli, 'start', '--foreground',
    '--model', 'fixture-model', '--effort', 'high', '--autonomy', 'low', '--droid-bin', mock,
  ], {
    cwd: f.cwd,
    env: { ...f.env, NIA_DROID_BIN: '/should-not-be-used', DROID_BIN: '/should-not-be-used-either' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  let output = '';
  child.stderr.on('data', data => { output += data; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });

  await waitFor(() => stream || child.exitCode !== null, 8000);
  assert.ok(stream, output);
  assert.equal((await f.run('status')).stdout.trim(), `Running (PID ${child.pid})`);

  stream.write(sse('dispatch', dispatch('hosted')));
  await waitFor(() => events.some(e => e.type === 'idle' && e.turnId === 'hosted'), 9000);

  stream.write(sse('dispatch', dispatch('hosted-again')));
  await waitFor(() => events.some(e => e.type === 'idle' && e.turnId === 'hosted-again'), 9000);

  const log = (await readFile(f.logFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const init = log.find(e => e.frame?.method === 'droid.initialize_session').frame.params;
  assert.equal(init.modelId, 'fixture-model');
  assert.equal(init.reasoningEffort, 'high');
  assert.equal(init.autonomyLevel, 'low');
  assert.ok(log.some(e => e.frame?.method === 'droid.load_session'));
  assert.deepEqual(calls.map(({ name, turnId, arguments: args }) => [name, turnId, args]), [
    ['read_history', 'hosted', { limit: 1 }],
    ['read_history', 'hosted-again', { limit: 1 }],
  ]);
  assert.match((await f.run('stop')).stdout, /Stopped \(PID/);
  assert.deepEqual(await exited, [0, null]);
});

test('start refreshes token on 401 in paired mode', { timeout: 15_000 }, async t => {
  const paired = await setup(t);
  let tokenCount = 0;
  const pairedAuths = [];
  const pairedUrl = await server(t, (req, res, target) => {
    if (target.pathname === '/api/agent-bridge/challenge') {
      return json(res, { teamId: session, keyGeneration: 1, challengeId: `c-${tokenCount + 1}`, nonce: `n-${tokenCount + 1}`, expiresInSeconds: 60 });
    }
    if (target.pathname === '/api/bridge/token') {
      return json(res, { token: `paired-${++tokenCount}`, expiresAt: Date.now() + 300_000 });
    }
    if (target.pathname === '/api/bridge/stream') {
      pairedAuths.push(req.headers.authorization);
      if (req.headers.authorization === 'Bearer paired-1') return res.writeHead(401).end();
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(sse('supersede'));
      return;
    }
    res.writeHead(404).end();
  });
  await saveCredentials({
    ...generateEd25519KeyPair(), serverUrl: pairedUrl, teamId: session, agentSlug: 'droid', agentName: 'Factory Droid',
    issuer: pairedUrl, keyGeneration: 1, hostLabel: 'host', pairedAt: new Date().toISOString(),
  }, paired.configDir);
  const pairedChild = spawn(process.execPath, [cli, 'start', '--foreground', '--droid-bin', mock], {
    cwd: paired.cwd, env: paired.env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const pairedExit = once(pairedChild, 'exit');
  t.after(async () => { if (pairedChild.exitCode === null && pairedChild.signalCode === null) pairedChild.kill('SIGKILL'); await pairedExit; });
  assert.deepEqual(await pairedExit, [0, null]);
  assert.equal(tokenCount, 2);
  assert.deepEqual(pairedAuths, ['Bearer paired-1', 'Bearer paired-2']);
});
