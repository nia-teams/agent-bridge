import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { saveCredentials } from '@nia-teams/agent-bridge-core';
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
  const tokenFile = join(dir, 'token');
  const logPath = join(dir, 'mock-pi.jsonl');
  await Promise.all([mkdir(home), mkdir(cwd), writeFile(tokenFile, 'scoped-token\n', { mode: 0o600 })]);
  const env = {
    ...process.env,
    HOME: home,
    NIA_PI_CONFIG_DIR: configDir,
    NIA_PI_BIN: mock,
    MOCK_PI_LOG: logPath,
  };
  delete env.NIA_MCP_TOKEN_FILE;
  delete env.NIA_CHAT_STORE_DIR;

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

  return { dir, home, cwd, configDir, tokenFile, env, run, start, log };
}

test('CLI shows usage and stopped state; rejects invalid flags', timeout, async t => {
  const f = await fixture(t);
  const help = (await f.run('--help')).stdout;
  assert.match(help, /--chat-store-dir/);
  assert.match(help, /--provider/);
  assert.match(help, /--model/);
  assert.match(help, /--thinking/);
  assert.match(help, /--foreground/);
  assert.equal((await f.run('status')).stdout.trim(), 'Stopped');
  assert.equal((await f.run('stop')).stdout.trim(), 'Stopped');

  await assert.rejects(f.run('start', '--session', 'bad-id'), /24-character hex/);
  await assert.rejects(f.run('start', '--token-file', f.tokenFile), /requires a nonempty path and --session/);
  await assert.rejects(f.run('start', '--session', session, '--chat-store-dir', '/tmp/cs'), /cannot be used with --session/);
  await assert.rejects(f.run('start', '--provider', 'anthropic'), /--provider requires --model/);
  await assert.rejects(f.run('start', '--thinking', 'invalid'), /Invalid --thinking/);
  await assert.rejects(f.run('bogus'), /Unknown command/);
});

test('scoped CLI forwards --provider/--model/--thinking/--cwd, runs v2 events and tool calls', timeout, async t => {
  const f = await fixture(t);
  const events = [];
  const calls = [];
  const streams = [];
  let cursor = 5;

  const baseUrl = await server(t, async (req, res, url) => {
    assert.equal(req.headers.authorization, 'Bearer scoped-token');
    if (url.pathname === '/api/bridge/stream') {
      assert.equal(url.searchParams.get('sessionId'), session);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-bridge-event-seq': String(cursor) });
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

  const daemon = f.start(
    '--session', session,
    '--token-file', f.tokenFile,
    '--server', baseUrl,
    '--cwd', f.cwd,
    '--pi-bin', mock,
    '--provider', 'anthropic',
    '--model', 'claude-sonnet-4-5',
    '--thinking', 'high',
    '--config-dir', f.configDir,
  );
  const down = await waitFor(() => streams[0], 5000);
  assert.match((await f.run('status')).stdout.trim(), new RegExp(`^Running \\(PID ${daemon.proc.pid}\\)$`));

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
  // Protocol v2 assembler must emit complete type:'message' events alongside deltas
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

test('paired mode with --chat-store-dir advertises external-chat-storage & external-doc-store and serves DocStore', timeout, async t => {
  const f = await fixture(t);
  const chatStoreDir = join(f.dir, 'chat-store');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const teamId = '0123456789abcdef01234567';
  const originResults = [];
  const streams = [];
  let advertisedCaps = '';

  const baseUrl = await server(t, async (req, res, url) => {
    if (url.pathname === '/api/agent-bridge/challenge') {
      return json(res, {
        challengeId: 'ch-1',
        teamId,
        keyGeneration: 1,
        nonce: 'nonce-1',
        expiresInSeconds: 300,
      });
    }
    if (url.pathname === '/api/bridge/token') {
      return json(res, { token: 'paired-token', expiresAt: Date.now() + 3600_000 });
    }
    if (url.pathname === '/api/bridge/stream') {
      assert.equal(req.headers.authorization, 'Bearer paired-token');
      advertisedCaps = url.searchParams.get('capabilities') ?? '';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': connected\n\n');
      streams.push(res);
      return;
    }
    if (url.pathname === '/api/bridge/origin-result') {
      originResults.push(await readJson(req));
      return json(res, { ok: true });
    }
    assert.fail(`Unexpected route ${url.pathname}`);
  });

  await saveCredentials(
    {
      serverUrl: baseUrl,
      teamId,
      agentSlug: 'example-pi',
      agentName: 'Example Pi',
      issuer: baseUrl,
      keyGeneration: 1,
      hostLabel: 'pi@test',
      publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString().trim(),
      privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      pairedAt: new Date().toISOString(),
    },
    f.configDir,
  );

  const daemon = f.start('--chat-store-dir', chatStoreDir, '--config-dir', f.configDir);
  const down = await waitFor(() => streams[0], 5000);

  assert.ok(advertisedCaps.includes('external-chat-storage'), `expected external-chat-storage in ${advertisedCaps}`);
  assert.ok(advertisedCaps.includes('external-doc-store'), `expected external-doc-store in ${advertisedCaps}`);

  // Exercise local DocStore origin_request through BridgeSupervisor
  down.write(sse('origin_request', {
    protocolVersion: 3,
    requestId: 'req-doc-1',
    type: 'doc.insert_one',
    collection: 'sessions',
    sessionId: session,
    doc: { _id: session, status: 'active' },
  }));
  await waitFor(() => originResults.some(r => r.requestId === 'req-doc-1'), 5000);
  assert.equal(originResults.find(r => r.requestId === 'req-doc-1').ok, true);

  down.write(sse('origin_request', {
    protocolVersion: 3,
    requestId: 'req-doc-2',
    type: 'doc.find_one',
    collection: 'sessions',
    sessionId: session,
    filter: { _id: session },
  }));
  await waitFor(() => originResults.some(r => r.requestId === 'req-doc-2'), 5000);
  const found = originResults.find(r => r.requestId === 'req-doc-2');
  assert.equal(found.ok, true);
  assert.equal(found.doc._id, session);

  const statusOut = (await f.run('status')).stdout;
  assert.match(statusOut, /Running \(PID/);
  assert.match(statusOut, /Agent: Example Pi \(@example-pi\)/);

  await f.run('stop');
  await daemon.exited;
});

test('nia-pi start runs in foreground by default without --foreground (launchd compatibility)', timeout, async t => {
  const f = await fixture(t);
  const streams = [];
  const baseUrl = await server(t, async (req, res, url) => {
    assert.equal(req.headers.authorization, 'Bearer scoped-token');
    if (url.pathname === '/api/bridge/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-bridge-event-seq': '0' });
      res.write(': connected\n\n');
      streams.push(res);
      return;
    }
    assert.fail(`Unexpected route ${url.pathname}`);
  });

  // Spawn `nia-pi start` WITHOUT --foreground or --daemon
  const proc = spawn(
    process.execPath,
    [cli, 'start', '--session', session, '--token-file', f.tokenFile, '--server', baseUrl, '--config-dir', f.configDir],
    { env: f.env, cwd: f.cwd, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const exited = once(proc, 'exit');
  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    await exited;
  });

  await waitFor(() => streams[0], 5000);
  // Process must remain alive in foreground and own the daemon PID directly
  assert.equal(proc.exitCode, null);
  assert.match((await f.run('status')).stdout.trim(), new RegExp(`^Running \\(PID ${proc.pid}\\)$`));

  await f.run('stop');
  await exited;
});

