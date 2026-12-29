import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { generateEd25519KeyPair, saveCredentials } from '@nia-teams/agent-bridge-core';
import { json, readJson, server, session, sse, temp, waitFor } from '../../core/test/helpers.mjs';

const cli = fileURLToPath(new URL('../bin/nia-pi.mjs', import.meta.url));
const mock = fileURLToPath(new URL('./mock-pi.mjs', import.meta.url));
const exec = promisify(execFile);
const timeout = { timeout: 20_000 };

const tools = [
  { name: 'send_message', description: 'Send a chat message', inputSchema: { type: 'object', properties: { content: { type: 'string' } } }, namespace: 'chat', deferLoading: false },
  { name: 'read_history', description: 'Read chat history', inputSchema: { type: 'object', properties: { limit: { type: 'number' } } }, namespace: 'chat', deferLoading: true },
];

async function fixture(t) {
  const dir = await temp(t);
  const home = join(dir, 'home');
  const cwd = join(dir, 'workspace');
  const configDir = join(dir, 'nia-pi-config');
  const logPath = join(dir, 'mock-pi.jsonl');
  await Promise.all([mkdir(home), mkdir(cwd)]);
  const env = {
    ...process.env,
    HOME: home,
    NIA_PI_CONFIG_DIR: configDir,
    NIA_PI_BIN: mock,
    MOCK_PI_LOG: logPath,
  };

  const run = (...args) => exec(process.execPath, [cli, ...args], { env, cwd, timeout: 12_000 });
  const log = async () =>
    (await readFile(logPath, 'utf8').catch(err => (err.code === 'ENOENT' ? '' : Promise.reject(err))))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line));

  function start(...args) {
    const proc = spawn(process.execPath, [cli, 'start', '--foreground', ...args], {
      env,
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    proc.stdout.on('data', d => { out += d; });
    proc.stderr.on('data', d => { out += d; });
    const exited = once(proc, 'exit');
    t.after(async () => {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
      await exited;
    });
    return { proc, exited, output: () => out };
  }

  return { dir, home, cwd, configDir, env, run, start, log };
}

test('CLI shows usage and stopped state; rejects removed and invalid flags', timeout, async t => {
  const f = await fixture(t);
  const help = (await f.run('--help')).stdout;
  assert.doesNotMatch(help, /--chat-store-dir/);
  assert.doesNotMatch(help, /--session/);
  assert.doesNotMatch(help, /--token-file/);
  assert.match(help, /--provider/);
  assert.match(help, /--model/);
  assert.match(help, /--thinking/);
  assert.match(help, /--foreground/);
  assert.equal((await f.run('status')).stdout.trim(), 'Stopped');
  assert.equal((await f.run('stop')).stdout.trim(), 'Stopped');

  await assert.rejects(f.run('start', '--session', session), /Unknown option/);
  await assert.rejects(f.run('start', '--token-file', '/tmp/t'), /Unknown option/);
  await assert.rejects(f.run('start', '--chat-store-dir', '/tmp/cs'), /Unknown option/);
  await assert.rejects(f.run('start', '--provider', 'anthropic'), /--provider requires --model/);
  await assert.rejects(f.run('start', '--thinking', 'invalid'), /Invalid --thinking/);
  await assert.rejects(f.run('bogus'), /Unknown command/);
});

test('paired CLI forwards --provider/--model/--thinking/--cwd, runs v2 events and tool calls', timeout, async t => {
  const f = await fixture(t);
  const events = [];
  const calls = [];
  const streams = [];
  let cursor = 5;

  const baseUrl = await server(t, async (req, res, url) => {
    if (url.pathname === '/api/agent-bridge/challenge') {
      return json(res, { teamId: session, keyGeneration: 1, challengeId: 'c1', nonce: 'n1', expiresInSeconds: 60 });
    }
    if (url.pathname === '/api/bridge/token') {
      return json(res, { token: 'paired-token', expiresAt: Date.now() + 300_000 });
    }
    assert.equal(req.headers.authorization, 'Bearer paired-token');
    if (url.pathname === '/api/bridge/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': connected\n\n');
      streams.push(res);
      return;
    }
    if (url.pathname === '/api/bridge/contract') {
      return json(res, { systemPrompt: 'System prompt', tools, eventSeq: cursor });
    }
    const body = await readJson(req);
    if (url.pathname === '/api/bridge/events') {
      assert.equal(body.protocolVersion, 2);
      for (const ev of body.events) {
        assert.equal(ev.seq, ++cursor);
        events.push(ev);
      }
      return json(res, { ok: true, ackSeq: cursor });
    }
    if (url.pathname === '/api/bridge/tool-call') {
      calls.push(body);
      return json(res, { content: `ok:${body.name}` });
    }
    assert.fail(`Unexpected route ${url.pathname}`);
  });
  await saveCredentials({
    ...generateEd25519KeyPair(), serverUrl: baseUrl, teamId: session, agentSlug: 'pi', agentName: 'Pi',
    issuer: baseUrl, keyGeneration: 1, hostLabel: 'host', pairedAt: new Date().toISOString(),
  }, f.configDir);

  const daemon = f.start(
    '--cwd', f.cwd,
    '--pi-bin', mock,
    '--provider', 'anthropic',
    '--model', 'claude-sonnet-4-5',
    '--thinking', 'high',
    '--config-dir', f.configDir,
  );
  const down = await waitFor(() => streams[0], 5000);
  assert.match((await f.run('status')).stdout.trim(), new RegExp(`^Running \\(PID ${daemon.proc.pid}\\)`));

  down.write(sse('dispatch', {
    sessionId: session,
    turnId: 'turn-cli-1',
    deliveries: [{ id: 'del-1', text: 'use tools', messageId: 'm-1' }],
  }));

  await waitFor(() => events.some(e => e.type === 'idle' && e.turnId === 'turn-cli-1'), 8000);
  assert.deepEqual(
    calls.map(c => [c.name, c.turnId, c.arguments]),
    [
      ['send_message', 'turn-cli-1', { content: 'Hello from Pi' }],
      ['read_history', 'turn-cli-1', { limit: 3 }],
    ],
  );
  assert.ok(events.some(e => e.type === 'message' && e.message?.type === 'assistant'));
  assert.ok(events.some(e => e.type === 'message' && e.message?.type === 'tool'));

  const entries = await f.log();
  const start = entries.find(e => e.type === 'start');
  assert.equal(start.flags['--provider'], 'anthropic');
  assert.equal(start.flags['--model'], 'claude-sonnet-4-5');
  assert.equal(start.flags['--thinking'], 'high');
  assert.equal(start.cwd, f.cwd);

  const stopOut = (await f.run('stop')).stdout.trim();
  assert.equal(stopOut, `Stopped (PID ${daemon.proc.pid})`);
  await daemon.exited;
});
