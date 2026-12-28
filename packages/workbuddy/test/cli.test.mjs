import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { json, readJson, secondSession, server, session, sse, temp, waitFor } from '../../core/test/helpers.mjs';
import { dispatch } from './fixtures.mjs';

const cli = fileURLToPath(new URL('../bin/nia-workbuddy.mjs', import.meta.url));
const mock = fileURLToPath(new URL('./mock-codebuddy.mjs', import.meta.url));
const exec = promisify(execFile);

async function setup(t) {
  const dir = await temp(t);
  const configDir = join(dir, 'bridge');
  const tokenFile = join(dir, 'token');
  const logFile = join(dir, 'codebuddy.jsonl');
  await writeFile(tokenFile, 'mounted-bearer\n');
  const env = {
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    LOCALAPPDATA: join(dir, 'AppData/Local'),
    NIA_WORKBUDDY_CONFIG_DIR: configDir,
    NIA_MCP_TOKEN_FILE: tokenFile,
    CODEBUDDY_AUTH_TOKEN: 'cli-test-token',
    FIXTURE_LOG: logFile,
  };
  delete env.NIA_WORKBUDDY_BIN;
  delete env.CODEBUDDY_BIN;
  delete env.CODEBUDDY_MODEL;
  const run = (...args) => exec(process.execPath, [cli, ...args], { env, cwd: dir, timeout: 10_000 });
  return { env, cwd: dir, tokenFile, run, configDir, logFile };
}

test('CLI help, status/stop, and flag validation', { timeout: 15000 }, async t => {
  const f = await setup(t);
  const help = (await f.run('start', '--help')).stdout;
  for (const value of ['nia-workbuddy connect', 'nia-workbuddy start', '--model', '--codebuddy-bin', '--require-approval', '--chat-store-dir']) {
    assert.ok(help.includes(value), `Missing ${value} in help`);
  }
  assert.equal((await f.run('status')).stdout.trim(), 'Stopped');
  assert.equal((await f.run('stop')).stdout.trim(), 'Stopped');
  await assert.rejects(f.run('start', '--session', 'wrong'), /24-character hex/);
  await assert.rejects(f.run('start', '--token-file', f.tokenFile), /requires a nonempty path and --session/);
  await assert.rejects(f.run('start', '--model', 'auto', '--codebuddy-bin', mock), /Auto routing/);
  await assert.rejects(f.run('start', '--model=', '--codebuddy-bin', mock), /require a nonempty value/);
  await assert.rejects(f.run('start', '--cwd', '', '--model', 'glm-5.3', '--codebuddy-bin', mock), /--cwd must not be empty/);
  await assert.rejects(f.run('start', '--codebuddy-bin', mock), /No WorkBuddy model specified/);
  await assert.rejects(f.run('start', '--session', session, '--chat-store-dir', join(f.cwd, 'store')), /--chat-store-dir cannot be used with --session/);
});

test('hosted CLI runs real @tencent-ai/agent-sdk + stdio MCP end-to-end across two turns and stops cleanly', { timeout: 25000 }, async t => {
  const f = await setup(t);
  const events = [];
  const calls = [];
  let stream;
  let seq = 0;

  const url = await server(t, async (req, res, target) => {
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
        model: 'glm-5.3',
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

  const child = spawn(
    process.execPath,
    [cli, 'start', '--foreground', '--session', session.toUpperCase(), '--server', url, '--model', 'glm-5.3', '--codebuddy-bin', mock],
    { cwd: f.cwd, env: f.env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const exited = once(child, 'exit');
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited; });

  await waitFor(() => stream || child.exitCode !== null, 8000);
  assert.ok(stream, stderr);
  assert.equal((await f.run('status')).stdout.trim(), `Running (PID ${child.pid})`);

  stream.write(sse('dispatch', { ...dispatch('foreign'), sessionId: secondSession }) + sse('dispatch', dispatch('hosted-1')));
  await waitFor(() => events.some(e => e.type === 'idle' && e.turnId === 'hosted-1'), 12000);

  stream.write(sse('dispatch', dispatch('hosted-2')));
  await waitFor(() => events.some(e => e.type === 'idle' && e.turnId === 'hosted-2'), 12000);

  const log = (await readFile(f.logFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  // Resident process spawned once across both turns.
  assert.equal(log.filter(entry => entry.args).length, 1);
  assert.equal(events.find(e => e.type === 'text_delta')?.delta, 'WorkBuddy host received the message.');
  assert.deepEqual(log.find(entry => entry.mcp).mcp, {
    listed: ['read_history', 'nia_search_tools', 'nia_call_tool'],
    called: [{ type: 'text', text: 'fixture reply' }],
  });
  assert.deepEqual(calls.map(({ name, turnId, arguments: args }) => [name, turnId, args]), [
    ['read_history', 'hosted-1', { limit: 1 }],
    ['read_history', 'hosted-2', { limit: 1 }],
  ]);
  assert.ok(!events.some(e => e.turnId === 'foreign'));

  assert.match((await f.run('stop')).stdout, /Stopped \(PID/);
  assert.deepEqual(await exited, [0, null]);
});

test('start refreshes token on 401 in paired mode and exits cleanly on persistent 401 in scoped mode', { timeout: 15000 }, async t => {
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
    agentSlug: 'workbuddy',
    agentName: 'WorkBuddy',
    issuer: pairedUrl,
    keyGeneration: 1,
    hostLabel: 'host',
    pairedAt: new Date().toISOString(),
  }, paired.configDir);

  const statusOut = (await paired.run('status')).stdout;
  assert.match(statusOut, /Stopped/);
  assert.match(statusOut, /Agent: WorkBuddy \(@workbuddy\)/);
  assert.match(statusOut, new RegExp(`Server: ${pairedUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(statusOut, /Config: /);

  const envPaired = { ...paired.env };
  delete envPaired.NIA_MCP_TOKEN_FILE;
  const pairedChild = spawn(
    process.execPath,
    [cli, 'start', '--foreground', '--model', 'glm-5.3', '--codebuddy-bin', mock],
    { cwd: paired.cwd, env: envPaired, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const pairedExit = once(pairedChild, 'exit');
  t.after(async () => { if (pairedChild.exitCode === null && pairedChild.signalCode === null) pairedChild.kill('SIGKILL'); await pairedExit; });
  assert.deepEqual(await pairedExit, [0, null]);
  assert.equal(tokenCount, 2);
  assert.deepEqual(pairedAuths, ['Bearer paired-1', 'Bearer paired-2']);

  // Scoped --token-file mode: persistent 401 exits cleanly.
  const scoped = await setup(t);
  const scopedAuths = [];
  const scopedUrl = await server(t, (req, res, target) => {
    assert.equal(target.pathname, '/api/bridge/stream');
    scopedAuths.push(req.headers.authorization);
    res.writeHead(401).end();
  });
  const envScoped = { ...scoped.env };
  delete envScoped.NIA_MCP_TOKEN_FILE;
  const scopedChild = spawn(
    process.execPath,
    [cli, 'start', '--foreground', '--session', session, '--server', scopedUrl, '--token-file', scoped.tokenFile, '--model', 'glm-5.3', '--codebuddy-bin', mock],
    { cwd: scoped.cwd, env: envScoped, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stderr = '';
  scopedChild.stderr.on('data', chunk => { stderr += chunk; });
  const scopedClosed = once(scopedChild, 'close');
  t.after(async () => { if (scopedChild.exitCode === null && scopedChild.signalCode === null) scopedChild.kill('SIGKILL'); await scopedClosed; });
  assert.deepEqual(await scopedClosed, [0, null]);
  assert.deepEqual(scopedAuths, ['Bearer mounted-bearer', 'Bearer mounted-bearer']);
  assert.match(stderr, /HTTP 401/);
});
