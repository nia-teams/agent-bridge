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
