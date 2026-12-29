import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { generateEd25519KeyPair, saveCredentials } from '@nia-teams/agent-bridge-core';
import { json, readJson, server, session, sse, temp, waitFor } from '../../core/test/helpers.mjs';
import { dispatch } from './fixtures.mjs';

const cli = fileURLToPath(new URL('../bin/nia-claude.mjs', import.meta.url));
const mock = fileURLToPath(new URL('./mock-claude.mjs', import.meta.url));
const exec = promisify(execFile);

async function setup(t) {
  const dir = await temp(t), configDir = join(dir, 'bridge'), logFile = join(dir, 'claude.jsonl');
  const env = { ...process.env, NIA_CLAUDE_CONFIG_DIR: configDir, FIXTURE_LOG: logFile };
  delete env.NIA_CLAUDE_BIN;
  delete env.CLAUDE_BIN;
  const run = (...args) => exec(process.execPath, [cli, ...args], { env, cwd: dir, timeout: 8000 });
  return { env, cwd: dir, run, configDir, logFile };
}

test('CLI documents the single permission switch and rejects removed hosted/invalid flags', { timeout: 15000 }, async t => {
  const f = await setup(t);
  const help = (await f.run('start', '--help')).stdout;
  for (const value of ['signed Nia Teams', 'nia-claude start --dangerously-skip-permissions', '--claude-bin', '--model']) {
    assert.ok(help.includes(value));
  }
  assert.equal((await f.run('status')).stdout.trim(), 'Stopped');
  assert.equal((await f.run('stop')).stdout.trim(), 'Stopped');
  assert.ok(!help.includes('--permission-mode'));
  assert.ok(!help.includes('--session'));
  assert.ok(!help.includes('--token-file'));
  assert.ok(!help.includes('--chat-store-dir'));
  await assert.rejects(f.run('start', '--permission-mode', 'default'), /Unknown option/);
  await assert.rejects(f.run('start', '--session', session), /Unknown option/);
  await assert.rejects(f.run('start', '--token-file', '/tmp/t'), /Unknown option/);
  await assert.rejects(f.run('start', '--chat-store-dir', '/tmp/s'), /Unknown option/);
  await assert.rejects(f.run('start', '--claude-bin', '/missing/claude'), /Cannot find claude/);
  await assert.rejects(f.run('start', '--model='), /require a nonempty value/);
});

test('paired CLI starts the SDK with the chosen executable, model, and native permission mode', { timeout: 20000 }, async t => {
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
    assert.fail(`Unexpected request: ${target.pathname}`);
  });
  await saveCredentials({
    ...generateEd25519KeyPair(), serverUrl: url, teamId: session, agentSlug: 'claude', agentName: 'Claude',
    issuer: url, keyGeneration: 1, hostLabel: 'host', pairedAt: new Date().toISOString(),
  }, f.configDir);
  const child = spawn(process.execPath, [cli, 'start', '--foreground',
    '--model', 'fixture-model', '--dangerously-skip-permissions', '--claude-bin', mock],
  { cwd: f.cwd, env: { ...f.env, NIA_CLAUDE_BIN: '/should-not-be-used', CLAUDE_BIN: '/should-not-be-used-either' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  let output = '';
  child.stderr.on('data', data => { output += data; });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited; });
  await waitFor(() => stream || child.exitCode !== null, 8000);
  assert.ok(stream, output);
  assert.equal((await f.run('status')).stdout.trim(), `Running (PID ${child.pid})`);
  stream.write(sse('dispatch', dispatch('paired-1')));
  await waitFor(() => events.some(e => e.type === 'idle' && e.turnId === 'paired-1'), 9000);
  stream.write(sse('dispatch', dispatch('paired-2')));
  await waitFor(() => events.some(e => e.type === 'idle' && e.turnId === 'paired-2'), 9000);
  const log = (await readFile(f.logFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(log.filter(entry => entry.args).length, 1);
  const args = log[0].args;
  assert.ok(args.includes('--model=fixture-model'));
  assert.ok(args.includes('--permission-mode=bypassPermissions'));
  assert.deepEqual(log.find(entry => entry.initialize)?.initialize.systemPrompt, ['Fixture contract.']);
  assert.equal(events.find(e => e.type === 'text_delta')?.delta, 'Host received the message.', JSON.stringify(events));
  assert.deepEqual(log.find(entry => entry.mcp).mcp, { listed: ['read_history', 'nia_search_tools', 'nia_call_tool'], called: [{ type: 'text', text: 'fixture reply' }] });
  assert.deepEqual(calls.map(({ name, turnId, arguments: args }) => [name, turnId, args]), [
    ['read_history', 'paired-1', { limit: 1 }], ['read_history', 'paired-2', { limit: 1 }],
  ]);
  assert.match((await f.run('stop')).stdout, /Stopped \(PID/);
  assert.deepEqual(await exited, [0, null]);
});

test('start refreshes token on 401 in paired mode', { timeout: 15000 }, async t => {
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
  const pairedChild = spawn(process.execPath, [cli, 'start', '--foreground', '--claude-bin', mock], {
    cwd: paired.cwd, env: paired.env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const pairedExit = once(pairedChild, 'exit');
  t.after(async () => { if (pairedChild.exitCode === null && pairedChild.signalCode === null) pairedChild.kill('SIGKILL'); await pairedExit; });
  assert.deepEqual(await pairedExit, [0, null]);
  assert.equal(tokenCount, 2);
  assert.deepEqual(pairedAuths, ['Bearer paired-1', 'Bearer paired-2']);
});
