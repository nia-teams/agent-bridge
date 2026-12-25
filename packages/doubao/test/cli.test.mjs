import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { json, readJson, secondSession, server, session, sse, temp, waitFor } from '../../core/test/helpers.mjs';

const cli = fileURLToPath(new URL('../bin/nia-doubao.mjs', import.meta.url));
const mockNative = fileURLToPath(new URL('./mock-doubao-native.mjs', import.meta.url));
const exec = promisify(execFile);

async function setup(t) {
  const dir = await temp(t);
  const configDir = join(dir, 'bridge');
  const tokenFile = join(dir, 'token');
  const logFile = join(dir, 'native.jsonl');
  await writeFile(tokenFile, 'mounted-bearer\n');
  const env = {
    ...process.env,
    NIA_DOUBAO_CONFIG_DIR: configDir,
    NIA_MCP_TOKEN_FILE: tokenFile,
    NIA_MOCK_LOG: logFile,
  };
  delete env.NIA_NATIVE_AUTH;
  delete env.NIA_NATIVE_VERIFY;
  const run = (...args) => exec(process.execPath, [cli, ...args], { env, cwd: dir, timeout: 10000 });
  return { env, cwd: dir, tokenFile, run, configDir, logFile };
}

test('CLI documents v2 commands (including stop) and validates flags', { timeout: 15000 }, async t => {
  const f = await setup(t);
  const help = (await f.run('--help')).stdout;
  for (const text of ['nia-doubao connect', 'nia-doubao pair', 'nia-doubao start', 'nia-doubao status', 'nia-doubao stop', '--chat-store-dir', '--require-approval']) {
    assert.ok(help.includes(text), `missing ${text}`);
  }
  assert.equal((await f.run('status')).stdout.trim(), 'Stopped');
  assert.equal((await f.run('stop')).stdout.trim(), 'Stopped');
  await assert.rejects(f.run('start', '--require-approval', '--full-auto'), /cannot be combined/);
  await assert.rejects(f.run('start', '--platform', 'invalid'), /--platform must be/);
  await assert.rejects(f.run('start', '--runtime', 'invalid'), /--runtime must be/);
  await assert.rejects(f.run('start', '--session', 'wrong'), /24-character hex/);
  await assert.rejects(f.run('start', '--token-file', f.tokenFile), /requires a nonempty path and --session/);
  await assert.rejects(f.run('start', '--session', session, '--chat-store-dir', join(f.cwd, 'store')), /--chat-store-dir cannot be used with --session/);
  await assert.rejects(f.run('start', '--chat-store-dir', ''), /--chat-store-dir requires a nonempty path/);
  await assert.rejects(f.run('start', '--cwd='), /--cwd must not be empty/);
  await assert.rejects(f.run('start', '--model='), /--model must not be empty/);
  await assert.rejects(f.run('start', '--doubao-bin='), /--doubao-bin must not be empty/);
  await assert.rejects(f.run('start', '--log-file='), /--log-file must not be empty/);
  await assert.rejects(f.run('connect', '--no-start', '--daemon'), /--no-start cannot be combined/);
  await assert.rejects(f.run('connect', '--no-start', '--log-file', join(f.cwd, 'a.log')), /--no-start cannot be combined/);
  await assert.rejects(f.run('unknown'), /Unknown command/);
});

test('hosted CLI runs v2 HTTP/SSE with native Doubao CLI, handles status/stop, and resumes across turns', { timeout: 20000 }, async t => {
  const f = await setup(t);
  const events = [];
  const calls = [];
  const paths = [];
  let stream;
  let seq = 0;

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
        tools: [{ name: 'send_message', description: 'Send message', inputSchema: { type: 'object' }, namespace: 'chat', deferLoading: false }],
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
      return json(res, { content: 'ok' });
    }
    assert.fail(`Unexpected hosted request: ${target.pathname}`);
  });

  const child = spawn(
    process.execPath,
    [cli, 'start', '--foreground', '--session', session.toUpperCase(), '--server', url, '--cwd', f.cwd, '--model', 'doubao-pro', '--platform', 'cli', '--doubao-bin', mockNative],
    { cwd: f.cwd, env: f.env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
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

  stream.write(
    sse('dispatch', { type: 'dispatch', sessionId: secondSession, turnId: 'foreign', deliveries: [{ id: 'f1', text: 'ignore me' }] }) +
    sse('dispatch', { type: 'dispatch', sessionId: session, turnId: 'hosted-1', deliveries: [{ id: 'd1', text: 'first hello', messageId: 'm1' }] }),
  );
  await waitFor(() => events.some(e => e.type === 'idle' && e.turnId === 'hosted-1'), 9000);

  stream.write(
    sse('dispatch', { type: 'dispatch', sessionId: session, turnId: 'hosted-2', deliveries: [{ id: 'd2', text: 'second hello', messageId: 'm2' }] }),
  );
  await waitFor(() => events.some(e => e.type === 'idle' && e.turnId === 'hosted-2'), 9000);

  const log = (await readFile(f.logFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const turns = log.filter(entry => entry.args?.includes('-p')).map(entry => entry.args);
  assert.equal(turns.length, 2);
  assert.ok(turns[0].includes('--model') && turns[0].includes('doubao-pro'));
  assert.ok(turns[0].includes('always_allow'));
  assert.equal(turns[0].at(-1), 'Fixture contract.\n\nfirst hello');
  assert.ok(turns[1].includes('--resume'));
  assert.equal(turns[1].at(-1), 'second hello');

  assert.deepEqual(calls.map(({ name, turnId, arguments: args }) => [name, turnId, args]), [
    ['send_message', 'hosted-1', { content: 'Doubao final reply' }],
    ['send_message', 'hosted-2', { content: 'Doubao final reply' }],
  ]);
  assert.ok(!paths.includes('/api/bridge/token'));
  assert.ok(!events.some(e => e.turnId === 'foreign'));

  assert.match((await f.run('stop')).stdout, /Stopped \(PID/);
  assert.deepEqual(await exited, [0, null]);
});

test('connect checks unavailable host before creating an account and honors DOUBAO_BIN', { timeout: 15000 }, async t => {
  const f = await setup(t);
  let hits = 0;
  const url = await server(t, (_req, res) => { hits++; json(res, {}); });
  await assert.rejects(
    f.run('connect', '--agent-name', 'Local Helper', '--server', url, '--config-dir', f.configDir, '--doubao-bin', '/does/not/exist', '--no-browser'),
    /Cannot find official/,
  );
  await assert.rejects(
    exec(process.execPath, [cli, 'connect', '--agent-name', 'Local Helper', '--server', url, '--config-dir', f.configDir, '--no-browser'], {
      env: { ...f.env, DOUBAO_BIN: '/missing/from/env' },
      cwd: f.cwd,
      timeout: 10000,
    }),
    /Cannot find official.*\/missing\/from\/env/,
  );
  assert.equal(hits, 0);
});
