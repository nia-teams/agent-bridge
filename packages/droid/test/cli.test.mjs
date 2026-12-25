import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { json, readJson, secondSession, server, session, sse, temp, waitFor } from '../../core/test/helpers.mjs';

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
  const tokenFile = join(dir, 'token');
  const logFile = join(dir, 'droid.jsonl');
  await writeFile(tokenFile, 'mounted-bearer\n');
  const env = { ...process.env, NIA_DROID_CONFIG_DIR: configDir, NIA_MCP_TOKEN_FILE: tokenFile, FIXTURE_LOG: logFile };
  delete env.NIA_DROID_BIN;
  delete env.DROID_BIN;
  const run = (...args) => exec(process.execPath, [cli, ...args], { env, cwd: dir, timeout: 8000 });
  return { env, cwd: dir, tokenFile, run, configDir, logFile };
}

test('CLI documents Droid options and rejects invalid flags', { timeout: 30_000 }, async t => {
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
  assert.equal(statusRes.stdout.trim(), 'Stopped');
  assert.equal(stopRes.stdout.trim(), 'Stopped');

  await Promise.all([
    assert.rejects(f.run('unknown'), /Unknown command/),
    assert.rejects(f.run('start', '--session', 'wrong'), /24-character hex/),
    assert.rejects(f.run('start', '--token-file', f.tokenFile), /requires a nonempty path and --session/),
    assert.rejects(f.run('start', '--effort', 'bad', '--droid-bin', mock), /Invalid --effort/),
    assert.rejects(f.run('start', '--autonomy', 'bad', '--droid-bin', mock), /Invalid --autonomy/),
    assert.rejects(f.run('start', '--model=', '--droid-bin', mock), /Invalid --model/),
    assert.rejects(f.run('start', '--cwd=', '--droid-bin', mock), /--cwd requires a nonempty path/),
    assert.rejects(f.run('start', '--droid-bin', '/missing/droid'), /Cannot find droid/),
  ]);
});

test('hosted CLI uses scoped token, runs real Droid SDK + stdio MCP, and stops cleanly', { timeout: 20_000 }, async t => {
  const f = await setup(t);
  const events = [], calls = [], paths = [];
  let stream, seq = 0;

  const url = await server(t, async (req, res, target) => {
    paths.push(target.pathname);
    assert.equal(req.headers.authorization, 'Bearer mounted-bearer');
    if (target.pathname === '/api/bridge/stream') {
      assert.equal(target.searchParams.get('sessionId'), session);
      stream = res;
      return res.writeHead(200, { 'content-type': 'text/event-stream', 'x-bridge-event-seq': '0' }).flushHeaders();
    }
    if (target.pathname === '/api/bridge/contract') {
      assert.equal(target.searchParams.get('sessionId'), session);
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
    assert.fail(`Unexpected hosted request: ${target.pathname}`);
  });

  const child = spawn(process.execPath, [
    cli, 'start', '--foreground', '--session', session.toUpperCase(), '--server', url,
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

  stream.write(sse('dispatch', { ...dispatch('foreign'), sessionId: secondSession }) + sse('dispatch', dispatch('hosted')));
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
  assert.ok(!paths.includes('/api/bridge/token'));
  assert.ok(!events.some(e => e.turnId === 'foreign'));
  assert.match((await f.run('stop')).stdout, /Stopped \(PID/);
  assert.deepEqual(await exited, [0, null]);
});

test('start enforces --chat-store-dir exclusion with --session and supports NIA_CHAT_STORE_DIR', { timeout: 15_000 }, async t => {
  const f = await setup(t);
  await assert.rejects(f.run('start', '--session', session, '--chat-store-dir', join(f.cwd, 'store'), '--droid-bin', mock), /--chat-store-dir cannot be used with --session/);
  await assert.rejects(f.run('start', '--chat-store-dir', '', '--droid-bin', mock), /--chat-store-dir requires a nonempty path/);

  const { generateEd25519KeyPair, saveCredentials } = await import('@nia-teams/agent-bridge-core');
  const liveOriginSupported = ['linux', 'darwin', 'win32'].includes(process.platform);
  const queries = [];
  const url = await server(t, (_req, res, target) => {
    if (target.pathname === '/api/agent-bridge/challenge') {
      return json(res, { teamId: session, keyGeneration: 1, challengeId: 'c1', nonce: 'n1', expiresInSeconds: 60 });
    }
    if (target.pathname === '/api/bridge/token') {
      return json(res, { token: 'paired-token', expiresAt: Date.now() + 300_000 });
    }
    if (target.pathname === '/api/bridge/stream') {
      queries.push(target.searchParams.get('capabilities'));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sse('supersede'));
      return;
    }
    res.writeHead(404).end();
  });
  await saveCredentials({
    ...generateEd25519KeyPair(),
    serverUrl: url,
    teamId: session,
    agentSlug: 'droid',
    agentName: 'Factory Droid',
    issuer: url,
    keyGeneration: 1,
    hostLabel: 'host',
    pairedAt: new Date().toISOString(),
  }, f.configDir);

  const envUnscoped = { ...f.env, NIA_CHAT_STORE_DIR: join(f.cwd, 'droid-chat-store') };
  delete envUnscoped.NIA_MCP_TOKEN_FILE;
  const child = spawn(process.execPath, [cli, 'start', '--foreground', '--droid-bin', mock], {
    cwd: f.cwd,
    env: envUnscoped,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  assert.deepEqual(await exited, [0, null]);
  assert.deepEqual(queries, [
    liveOriginSupported ? 'live-origin,live-origin-range,external-chat-storage,external-doc-store' : 'external-chat-storage,external-doc-store',
  ]);
});

test('start refreshes token on 401 in paired mode and exits cleanly on persistent 401 in scoped mode', { timeout: 15_000 }, async t => {
  const { generateEd25519KeyPair, saveCredentials } = await import('@nia-teams/agent-bridge-core');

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
    ...generateEd25519KeyPair(),
    serverUrl: pairedUrl,
    teamId: session,
    agentSlug: 'droid',
    agentName: 'Factory Droid',
    issuer: pairedUrl,
    keyGeneration: 1,
    hostLabel: 'host',
    pairedAt: new Date().toISOString(),
  }, paired.configDir);
  const envPaired = { ...paired.env };
  delete envPaired.NIA_MCP_TOKEN_FILE;
  const pairedChild = spawn(process.execPath, [cli, 'start', '--foreground', '--droid-bin', mock], {
    cwd: paired.cwd,
    env: envPaired,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const pairedExit = once(pairedChild, 'exit');
  t.after(async () => {
    if (pairedChild.exitCode === null && pairedChild.signalCode === null) pairedChild.kill('SIGKILL');
    await pairedExit;
  });
  assert.deepEqual(await pairedExit, [0, null]);
  assert.equal(tokenCount, 2);
  assert.deepEqual(pairedAuths, ['Bearer paired-1', 'Bearer paired-2']);

  const scoped = await setup(t);
  const scopedAuths = [];
  const scopedUrl = await server(t, (req, res, target) => {
    assert.equal(target.pathname, '/api/bridge/stream');
    scopedAuths.push(req.headers.authorization);
    res.writeHead(401).end();
  });
  const envScoped = { ...scoped.env };
  delete envScoped.NIA_MCP_TOKEN_FILE;
  const scopedChild = spawn(process.execPath, [
    cli, 'start', '--foreground', '--session', session, '--server', scopedUrl,
    '--token-file', scoped.tokenFile, '--droid-bin', mock,
  ], {
    cwd: scoped.cwd,
    env: envScoped,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  scopedChild.stderr.on('data', chunk => { stderr += chunk; });
  const scopedClosed = once(scopedChild, 'close');
  t.after(async () => {
    if (scopedChild.exitCode === null && scopedChild.signalCode === null) scopedChild.kill('SIGKILL');
    await scopedClosed;
  });
  assert.deepEqual(await scopedClosed, [0, null]);
  assert.deepEqual(scopedAuths, ['Bearer mounted-bearer', 'Bearer mounted-bearer']);
  assert.match(stderr, /HTTP 401/);
});
