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

const cli = fileURLToPath(new URL('../bin/nia-claude.mjs', import.meta.url));
const mock = fileURLToPath(new URL('./mock-claude.mjs', import.meta.url));
const exec = promisify(execFile);
async function setup(t) {
  const dir = await temp(t), configDir = join(dir, 'bridge'), tokenFile = join(dir, 'token'), logFile = join(dir, 'claude.jsonl');
  await writeFile(tokenFile, 'mounted-bearer\n');
  const env = { ...process.env, NIA_CLAUDE_CONFIG_DIR: configDir, NIA_MCP_TOKEN_FILE: tokenFile, FIXTURE_LOG: logFile };
  delete env.NIA_CLAUDE_BIN;
  delete env.CLAUDE_BIN;
  const run = (...args) => exec(process.execPath, [cli, ...args], { env, cwd: dir, timeout: 8000 });
  return { env, cwd: dir, tokenFile, run, configDir, logFile };
}

test('CLI documents the single permission switch and rejects invalid flags', { timeout: 15000 }, async t => {
  const f = await setup(t);
  const help = (await f.run('start', '--help')).stdout;
  for (const value of ['signed Nia Teams', 'nia-claude start --dangerously-skip-permissions', '--claude-bin', '--model']) {
    assert.ok(help.includes(value));
  }
  assert.equal((await f.run('status')).stdout.trim(), 'Stopped');
  assert.equal((await f.run('stop')).stdout.trim(), 'Stopped');
  assert.ok(!help.includes('--permission-mode'));
  await assert.rejects(f.run('start', '--permission-mode', 'default'), /Unknown option/);
  await assert.rejects(f.run('start', '--session', 'wrong'), /24-character hex/);
  await assert.rejects(f.run('start', '--token-file', f.tokenFile), /requires a nonempty path and --session/);
  await assert.rejects(f.run('start', '--claude-bin', '/missing/claude'), /Cannot find claude/);
  await assert.rejects(f.run('start', '--model='), /require a nonempty value/);
});

test('hosted CLI uses a scoped token and starts the SDK with the chosen executable, model, and native permission mode', { timeout: 20000 }, async t => {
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
      return json(res, { eventSeq: seq, model: 'contract-model', systemPrompt: 'Fixture contract.', tools: [{
        name: 'read_history', description: 'Read chat history', inputSchema: { type: 'object' }, namespace: 'chat', deferLoading: false,
      }] });
    }
    const body = await readJson(req);
    assert.equal(body.sessionId, session);
    if (target.pathname === '/api/bridge/events') {
      for (const event of body.events) { assert.equal(event.seq, ++seq); events.push(event); }
      return json(res, { ok: true, ackSeq: seq });
    }
    if (target.pathname === '/api/bridge/tool-call') {
      assert.ok(events.some(e => e.type === 'turn_start' && e.turnId === body.turnId));
      calls.push(body);
      return json(res, { content: 'fixture reply' });
    }
    assert.fail(`Unexpected hosted request: ${target.pathname}`);
  });
  const child = spawn(process.execPath, [cli, 'start', '--foreground', '--session', session.toUpperCase(), '--server', url,
    '--model', 'fixture-model', '--dangerously-skip-permissions', '--claude-bin', mock],
  { cwd: f.cwd, env: { ...f.env, NIA_CLAUDE_BIN: '/should-not-be-used', CLAUDE_BIN: '/should-not-be-used-either' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  let output = '';
  child.stderr.on('data', data => { output += data; });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited; });
  await waitFor(() => stream || child.exitCode !== null, 8000);
  assert.ok(stream, output);
  assert.equal((await f.run('status')).stdout.trim(), `Running (PID ${child.pid})`);
  stream.write(sse('dispatch', { ...dispatch('foreign'), sessionId: secondSession }) + sse('dispatch', dispatch('hosted')));
  await waitFor(() => events.some(e => e.type === 'idle' && e.turnId === 'hosted'), 9000);
  stream.write(sse('dispatch', dispatch('hosted-again')));
  await waitFor(() => events.some(e => e.type === 'idle' && e.turnId === 'hosted-again'), 9000);
  const log = (await readFile(f.logFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(log.filter(entry => entry.args).length, 1);
  const args = log[0].args;
  assert.ok(args.includes('--model=fixture-model'));
  assert.ok(args.includes('--permission-mode=bypassPermissions'));
  assert.ok(!args.includes('--strict-mcp-config'));
  assert.deepEqual(log.find(entry => entry.initialize)?.initialize.systemPrompt, ['Fixture contract.']);
  assert.ok(!args.some(arg => arg.includes('nia_search_tools')));
  assert.ok(args.includes('--include-partial-messages'));
  assert.equal(events.find(e => e.type === 'text_delta')?.delta, 'Host received the message.', JSON.stringify(events));
  assert.deepEqual(log.find(entry => entry.mcp).mcp, { listed: ['read_history', 'nia_search_tools', 'nia_call_tool'], called: [{ type: 'text', text: 'fixture reply' }] });
  assert.deepEqual(calls.map(({ name, turnId, arguments: args }) => [name, turnId, args]), [
    ['read_history', 'hosted', { limit: 1 }], ['read_history', 'hosted-again', { limit: 1 }],
  ]);
  assert.ok(!paths.includes('/api/bridge/token'));
  assert.ok(!events.some(e => e.turnId === 'foreign'));
  assert.match((await f.run('stop')).stdout, /Stopped \(PID/);
  assert.deepEqual(await exited, [0, null]);
});

test('start documents --chat-store-dir, enforces --session exclusion, and supports NIA_CHAT_STORE_DIR', { timeout: 15000 }, async t => {
  const f = await setup(t);
  const help = (await f.run('--help')).stdout;
  assert.match(help, /--chat-store-dir/);
  await assert.rejects(f.run('start', '--session', session, '--chat-store-dir', join(f.cwd, 'store')), /--chat-store-dir cannot be used with --session/);
  await assert.rejects(f.run('start', '--chat-store-dir', ''), /--chat-store-dir requires a nonempty path/);

  // Scoped mode ignores NIA_CHAT_STORE_DIR and omits capabilities
  const scopedQueries = [];
  const scopedUrl = await server(t, (_req, res, target) => {
    if (target.pathname === '/api/bridge/stream') {
      scopedQueries.push(target.search);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-bridge-event-seq': '0' });
      res.write(sse('supersede', { sessionId: session }));
      return;
    }
    res.writeHead(404).end();
  });
  const scopedChild = spawn(process.execPath, [cli, 'start', '--foreground', '--session', session, '--server', scopedUrl, '--claude-bin', mock], {
    cwd: f.cwd, env: { ...f.env, NIA_CHAT_STORE_DIR: join(f.cwd, 'env-store') }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const scopedExit = once(scopedChild, 'exit');
  t.after(async () => { if (scopedChild.exitCode === null && scopedChild.signalCode === null) scopedChild.kill('SIGKILL'); await scopedExit; });
  assert.deepEqual(await scopedExit, [0, null]);
  assert.deepEqual(scopedQueries, [`?sessionId=${session}`]);

  // Unscoped paired mode with NIA_CHAT_STORE_DIR advertises live-origin,external-chat-storage
  const { generateEd25519KeyPair, saveCredentials } = await import('@nia-teams/agent-bridge-core');
  const liveOriginSupported = ['linux', 'darwin', 'win32'].includes(process.platform);
  const keys = generateEd25519KeyPair();
  const unscopedQueries = [];
  const unscopedUrl = await server(t, (_req, res, target) => {
    if (target.pathname === '/api/agent-bridge/challenge') {
      return json(res, { teamId: session, keyGeneration: 1, challengeId: 'c1', nonce: 'n1', expiresInSeconds: 60 });
    }
    if (target.pathname === '/api/bridge/token') {
      return json(res, { token: 'paired-token', expiresAt: Date.now() + 300_000 });
    }
    if (target.pathname === '/api/bridge/stream') {
      unscopedQueries.push(target.searchParams.get('capabilities'));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sse('supersede'));
      return;
    }
    res.writeHead(404).end();
  });
  await saveCredentials({
    ...keys, serverUrl: unscopedUrl, teamId: session, agentSlug: 'claude', agentName: 'Claude',
    issuer: unscopedUrl, keyGeneration: 1, hostLabel: 'host', pairedAt: new Date().toISOString(),
  }, f.configDir);
  const envUnscoped = { ...f.env, NIA_CHAT_STORE_DIR: join(f.cwd, 'claude-chat-store') };
  delete envUnscoped.NIA_MCP_TOKEN_FILE;
  const unscopedChild = spawn(process.execPath, [cli, 'start', '--foreground', '--claude-bin', mock], {
    cwd: f.cwd, env: envUnscoped, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const unscopedExit = once(unscopedChild, 'exit');
  t.after(async () => { if (unscopedChild.exitCode === null && unscopedChild.signalCode === null) unscopedChild.kill('SIGKILL'); await unscopedExit; });
  assert.deepEqual(await unscopedExit, [0, null]);
  assert.deepEqual(unscopedQueries, [liveOriginSupported ? 'live-origin,live-origin-range,external-chat-storage,external-doc-store' : 'external-chat-storage,external-doc-store']);
});

test('start refreshes token on 401 in paired mode and exits cleanly on persistent 401 in scoped --token-file mode', { timeout: 15000 }, async t => {
  const { generateEd25519KeyPair, saveCredentials } = await import('@nia-teams/agent-bridge-core');

  // Paired mode: 401 on stream triggers refresher.refresh() and recovers with the rotated token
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
    ...generateEd25519KeyPair(), serverUrl: pairedUrl, teamId: session, agentSlug: 'claude', agentName: 'Claude',
    issuer: pairedUrl, keyGeneration: 1, hostLabel: 'host', pairedAt: new Date().toISOString(),
  }, paired.configDir);
  const envPaired = { ...paired.env };
  delete envPaired.NIA_MCP_TOKEN_FILE;
  const pairedChild = spawn(process.execPath, [cli, 'start', '--foreground', '--claude-bin', mock], {
    cwd: paired.cwd, env: envPaired, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const pairedExit = once(pairedChild, 'exit');
  t.after(async () => { if (pairedChild.exitCode === null && pairedChild.signalCode === null) pairedChild.kill('SIGKILL'); await pairedExit; });
  assert.deepEqual(await pairedExit, [0, null]);
  assert.equal(tokenCount, 2);
  assert.deepEqual(pairedAuths, ['Bearer paired-1', 'Bearer paired-2']);

  // Scoped --token-file mode: persistent 401 retries once and exits cleanly without refreshing
  const scoped = await setup(t);
  const scopedAuths = [];
  const scopedUrl = await server(t, (req, res, target) => {
    assert.equal(target.pathname, '/api/bridge/stream');
    scopedAuths.push(req.headers.authorization);
    res.writeHead(401).end();
  });
  const envScoped = { ...scoped.env };
  delete envScoped.NIA_MCP_TOKEN_FILE;
  const scopedChild = spawn(process.execPath, [cli, 'start', '--foreground', '--session', session, '--server', scopedUrl,
    '--token-file', scoped.tokenFile, '--claude-bin', mock], {
    cwd: scoped.cwd, env: envScoped, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  scopedChild.stderr.on('data', chunk => { stderr += chunk; });
  const scopedClosed = once(scopedChild, 'close');
  t.after(async () => { if (scopedChild.exitCode === null && scopedChild.signalCode === null) scopedChild.kill('SIGKILL'); await scopedClosed; });
  assert.deepEqual(await scopedClosed, [0, null]);
  assert.deepEqual(scopedAuths, ['Bearer mounted-bearer', 'Bearer mounted-bearer']);
  assert.match(stderr, /HTTP 401/);
});
