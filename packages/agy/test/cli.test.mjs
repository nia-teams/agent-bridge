import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { promisify } from 'node:util';
import { json, server, session, sse, temp, waitFor } from '../../core/test/helpers.mjs';
import { findSupportedAgy, parseAgyVersion } from '../dist/version.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/nia-agy.mjs', import.meta.url));
const mock = fileURLToPath(new URL('./mock-acp.mjs', import.meta.url));

async function versionBinary(dir, name, output, stream = 'stdout') {
  const binary = join(dir, `${name}.mjs`);
  await writeFile(binary, `if (process.argv[2] !== '--version') process.exit(1);\nprocess.${stream}.write(${JSON.stringify(output)});`);
  return binary;
}

test('parses standalone and labeled SemVer lines, ignoring unrelated diagnostics', () => {
  assert.equal(parseAgyVersion('1.5.20\n')?.version, '1.5.20');
  assert.equal(parseAgyVersion('agy 1.5.20')?.version, '1.5.20');
  assert.equal(parseAgyVersion('agy 1.5.20-beta.1')?.version, '1.5.20-beta.1');
  assert.equal(parseAgyVersion('Dependency 9.0.0 detected\r\nagy v1.5.20+build.9\r\n')?.version, '1.5.20+build.9');
  for (const output of ['Dependency 9.0.0 detected', '1.05.20', '1.5.20-beta.01', '1.5.20.1', '1.5.20-beta..1']) {
    assert.equal(parseAgyVersion(output), undefined);
  }
});

test('requires AGY 1.5.20 using SemVer precedence and reports upgrade steps', async t => {
  const dir = await temp(t);
  const cases = [
    ['1.5.20', true], ['1.5.21', true], ['2.0.0', true], ['1.5.20+build.1', true], ['1.5.21-beta.1', true],
    ['1.5.4', false], ['1.5.19', false], ['1.5.20-beta.1', false], ['unparseable', false],
  ];
  await Promise.all(cases.map(async ([version, supported], i) => {
    const binary = await versionBinary(dir, i, `agy ${version}\n`, i === 2 ? 'stderr' : 'stdout');
    if (supported) assert.equal(await findSupportedAgy(binary), await realpath(binary));
    else await assert.rejects(findSupportedAgy(binary), error => {
      assert.match(error.message, /agy >= 1\.5\.20 is required/);
      assert.ok(error.message.includes(version));
      assert.match(error.message, /bash install\.sh --dir ~\/\.local\/bin/);
      return true;
    });
  }));
  await assert.rejects(findSupportedAgy(join(dir, 'missing-agy')), /agy >= 1\.5\.20 is required \(detected: not found/);

  const slow = join(dir, 'slow-agy.mjs');
  await writeFile(slow, 'setTimeout(() => console.log("1.5.23"), 5000);');
  await assert.rejects(
    findSupportedAgy(slow, 50),
    /agy >= 1\.5\.20 is required \(detected: unknown; agy --version failed \(timed out after 50ms\)\)/,
  );

  const failing = join(dir, 'failing-agy.mjs');
  await writeFile(failing, 'process.stderr.write("loader error\\n"); process.exit(2);');
  await assert.rejects(
    findSupportedAgy(failing),
    /agy >= 1\.5\.20 is required \(detected: unknown; agy --version failed \(code=2, stderr="loader error"\)\)/,
  );
});

test('connect, pair, and start check AGY before pairing or touching bridge state', async t => {
  const dir = await temp(t);
  const configDir = join(dir, 'config');
  const binary = await versionBinary(dir, 'old', 'agy 1.5.19');
  const env = { ...process.env, NIA_AGY_BIN: binary, NIA_AGY_CONFIG_DIR: configDir };
  await Promise.all(['connect', 'pair', 'start'].map(command =>
    assert.rejects(exec(process.execPath, [cli, command, '--server', 'invalid-url'], { env, timeout: 5000 }),
      { code: 1, stderr: /agy >= 1\.5\.20 is required \(detected: 1\.5\.19\)/ })));
  await assert.rejects(access(configDir), { code: 'ENOENT' });
});

test('background start forwards the permission opt-in on the foreground daemon argv', async t => {
  const dir = await temp(t);
  const entry = join(dir, 'record-daemon-args.mjs');
  await writeFile(entry, `
    import { main } from ${JSON.stringify(new URL('../dist/cli.js', import.meta.url).href)};
    const args = process.argv.slice(2);
    if (args.includes('--foreground')) {
      console.log(JSON.stringify(args));
      // Stay alive during the daemon launcher survival check, then exit naturally.
      setTimeout(() => console.log('done'), 1000);
    } else await main(args);
  `);
  const configDir = join(dir, 'config');
  const args = ['start', '--session', 'a'.repeat(24), '--token-file', join(dir, 'token'), '--dangerously-skip-permissions'];
  const env = { ...process.env, NIA_AGY_BIN: mock, NIA_AGY_CONFIG_DIR: configDir };
  const { stdout } = await exec(process.execPath, [entry, ...args], { env, timeout: 5000 });
  assert.match(stdout, /Started daemon/);
  const log = await waitFor(async () => {
    const text = await readFile(join(configDir, 'bridge.log'), 'utf8');
    return text.includes('done\n') && text;
  });
  assert.deepEqual(JSON.parse(log.split('\n')[0]), [...args, '--foreground']);
});

test('start exposes --chat-store-dir, rejects --session + --chat-store-dir, and resolves relative daemon paths', async t => {
  const dir = await temp(t);
  const configDir = join(dir, 'config');
  const env = { ...process.env, NIA_AGY_BIN: mock, NIA_AGY_CONFIG_DIR: configDir };
  const help = (await exec(process.execPath, [cli, '--help'], { env, timeout: 5000 })).stdout;
  assert.match(help, /--chat-store-dir/);
  await assert.rejects(
    exec(process.execPath, [cli, 'start', '--session', 'a'.repeat(24), '--chat-store-dir', join(dir, 'store')], { env, timeout: 5000 }),
    { code: 1, stderr: /--chat-store-dir cannot be used with --session/ },
  );
  await assert.rejects(
    exec(process.execPath, [cli, 'start', '--chat-store-dir', ''], { env, timeout: 5000 }),
    { code: 1, stderr: /--chat-store-dir requires a nonempty path/ },
  );

  // Background respawn normalizes relative --chat-store-dir and NIA_CHAT_STORE_DIR to absolute paths
  const entry = join(dir, 'record-chat-store-args.mjs');
  await writeFile(entry, `
    import { main } from ${JSON.stringify(new URL('../dist/cli.js', import.meta.url).href)};
    const args = process.argv.slice(2);
    if (args.includes('--foreground')) {
      console.log(JSON.stringify(args));
      setTimeout(() => console.log('done'), 1000);
    } else await main(args);
  `);
  const { generateEd25519KeyPair, saveCredentials } = await import('@nia-teams/agent-bridge-core');
  const keys = generateEd25519KeyPair();
  await saveCredentials({
    ...keys, serverUrl: 'http://127.0.0.1:1', teamId: 'a'.repeat(24), agentSlug: 'agy', agentName: 'AGY',
    issuer: 'http://127.0.0.1:1', keyGeneration: 1, hostLabel: 'test', pairedAt: new Date().toISOString(),
  }, configDir);
  const { stdout } = await exec(process.execPath, [entry, 'start', '--chat-store-dir', './rel-chat-store'], { env, cwd: dir, timeout: 5000 });
  assert.match(stdout, /Started daemon/);
  const log = await waitFor(async () => {
    const text = await readFile(join(configDir, 'bridge.log'), 'utf8');
    return text.includes('done\n') && text;
  });
  assert.deepEqual(JSON.parse(log.split('\n')[0]), ['start', '--chat-store-dir', join(dir, 'rel-chat-store'), '--foreground']);
});

test('start refreshes token on 401 in paired mode and exits cleanly on persistent 401 in scoped --token-file mode', async t => {
  const dir = await temp(t);
  const { generateEd25519KeyPair, saveCredentials } = await import('@nia-teams/agent-bridge-core');

  // Paired mode: 401 on stream triggers refresher.refresh() and recovers with the rotated token
  let tokenCount = 0;
  const pairedAuths = [];
  const pairedUrl = await server(t, (req, res, url) => {
    if (url.pathname === '/api/agent-bridge/challenge') {
      return json(res, { teamId: session, keyGeneration: 1, challengeId: `c-${tokenCount + 1}`, nonce: `n-${tokenCount + 1}`, expiresInSeconds: 60 });
    }
    if (url.pathname === '/api/bridge/token') {
      return json(res, { token: `paired-${++tokenCount}`, expiresAt: Date.now() + 300_000 });
    }
    if (url.pathname === '/api/bridge/stream') {
      pairedAuths.push(req.headers.authorization);
      if (req.headers.authorization === 'Bearer paired-1') return res.writeHead(401).end();
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(sse('supersede'));
      return;
    }
    res.writeHead(404).end();
  });
  const pairedConfig = join(dir, 'paired-config');
  await saveCredentials({
    ...generateEd25519KeyPair(), serverUrl: pairedUrl, teamId: session, agentSlug: 'agy', agentName: 'AGY',
    issuer: pairedUrl, keyGeneration: 1, hostLabel: 'test', pairedAt: new Date().toISOString(),
  }, pairedConfig);
  const pairedProc = spawn(process.execPath, [cli, 'start', '--foreground'], {
    env: { ...process.env, NIA_AGY_BIN: mock, NIA_AGY_CONFIG_DIR: pairedConfig },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const pairedExit = once(pairedProc, 'exit');
  t.after(async () => { if (pairedProc.exitCode === null && pairedProc.signalCode === null) pairedProc.kill('SIGKILL'); await pairedExit; });
  assert.deepEqual(await pairedExit, [0, null]);
  assert.equal(tokenCount, 2);
  assert.deepEqual(pairedAuths, ['Bearer paired-1', 'Bearer paired-2']);

  // Scoped --token-file mode: persistent 401 retries once and exits cleanly without refreshing
  const tokenFile = join(dir, 'scoped-token');
  await writeFile(tokenFile, 'stale-token\n');
  const scopedAuths = [];
  const scopedUrl = await server(t, (req, res, url) => {
    assert.equal(url.pathname, '/api/bridge/stream');
    scopedAuths.push(req.headers.authorization);
    res.writeHead(401).end();
  });
  const scopedProc = spawn(process.execPath, [cli, 'start', '--foreground', '--session', session, '--server', scopedUrl, '--token-file', tokenFile], {
    env: { ...process.env, NIA_AGY_BIN: mock, NIA_AGY_CONFIG_DIR: join(dir, 'scoped-config') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  scopedProc.stderr.on('data', chunk => { stderr += chunk; });
  const scopedClosed = once(scopedProc, 'close');
  t.after(async () => { if (scopedProc.exitCode === null && scopedProc.signalCode === null) scopedProc.kill('SIGKILL'); await scopedClosed; });
  assert.deepEqual(await scopedClosed, [0, null]);
  assert.deepEqual(scopedAuths, ['Bearer stale-token', 'Bearer stale-token']);
  assert.match(stderr, /HTTP 401/);
});

test('start supports --model and NIA_AGY_DEFAULT_MODEL fallback, validates empty --model, and ignores blank env', { timeout: 15_000 }, async t => {
  const dir = await temp(t);
  const configDir = join(dir, 'config');
  const baseEnv = { ...process.env, NIA_AGY_BIN: mock, NIA_AGY_CONFIG_DIR: configDir };
  delete baseEnv.NIA_AGY_DEFAULT_MODEL;

  const help = (await exec(process.execPath, [cli, '--help'], { env: baseEnv, timeout: 5000 })).stdout;
  assert.match(help, /--model <model>/);
  assert.match(help, /NIA_AGY_DEFAULT_MODEL/);

  await assert.rejects(
    exec(process.execPath, [cli, 'start', '--model', ''], { env: baseEnv, timeout: 5000 }),
    { code: 1, stderr: /--model requires a nonempty value/ },
  );
  await assert.rejects(
    exec(process.execPath, [cli, 'start', '--model', '   '], { env: baseEnv, timeout: 5000 }),
    { code: 1, stderr: /--model requires a nonempty value/ },
  );

  // Verify --model, NIA_AGY_DEFAULT_MODEL fallback, --model override, and blank env ignore end-to-end
  const acpBinary = join(dir, 'model-acp.mjs');
  await writeFile(acpBinary, `
import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

if (process.argv[2] === '--version') { console.log('agy 1.5.20'); process.exit(0); }
const conversationId = randomUUID();
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  const reply = result => send({ id: frame.id, result });
  if (frame.method === 'session/new') reply({ sessionId: conversationId });
  else if (frame.method === 'session/set_model') {
    appendFileSync(process.env.MODEL_LOG_FILE, JSON.stringify(frame.params.modelId) + '\\n');
    reply({});
  } else if (frame.method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: conversationId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
    reply({ stopReason: 'end_turn' });
  } else if (frame.id) reply({});
}
`);
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, 'bridge-token\n');

  const cases = [
    { name: 'flag-only', extraArgs: ['--model', 'cli-model'], envModel: undefined, expected: ['cli-model'] },
    { name: 'env-fallback', extraArgs: [], envModel: 'env-model', expected: ['env-model'] },
    { name: 'flag-overrides-env', extraArgs: ['--model', 'cli-override'], envModel: 'env-model', expected: ['cli-override'] },
    { name: 'blank-env-ignored', extraArgs: [], envModel: '   ', expected: [] },
  ];

  for (const tc of cases) {
    const caseDir = join(dir, tc.name);
    const logFile = join(dir, `${tc.name}-models.jsonl`);
    const events = [];
    const baseUrl = await server(t, async (req, res, url) => {
      if (url.pathname === '/api/bridge/stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Bridge-Event-Seq': '0' });
        res.write(sse('message', { sessionId: session, turnId: `turn-${tc.name}`, deliveries: [{ id: `d-${tc.name}`, text: 'hi' }] }));
        return;
      }
      if (url.pathname === '/api/bridge/contract') {
        return json(res, { systemPrompt: 'Test contract', tools: [] });
      }
      if (url.pathname === '/api/bridge/events') {
        const body = await new Promise((resolve, reject) => {
          let data = '';
          req.setEncoding('utf8');
          req.on('data', chunk => { data += chunk; });
          req.on('end', () => resolve(JSON.parse(data)));
          req.on('error', reject);
        });
        events.push(...body.events);
        return json(res, { ok: true, ackSeq: events.at(-1).seq });
      }
      res.writeHead(404).end();
    });
    const env = {
      ...process.env,
      HOME: caseDir,
      USERPROFILE: caseDir,
      NIA_AGY_BIN: acpBinary,
      NIA_AGY_CONFIG_DIR: join(caseDir, 'config'),
      MODEL_LOG_FILE: logFile,
    };
    if (tc.envModel === undefined) delete env.NIA_AGY_DEFAULT_MODEL;
    else env.NIA_AGY_DEFAULT_MODEL = tc.envModel;
    const child = spawn(process.execPath, [cli, 'start', '--foreground', '--session', session, '--token-file', tokenFile, '--server', baseUrl, ...tc.extraArgs], {
      cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const exit = once(child, 'exit');
    try {
      await waitFor(() => events.some(e => e.type === 'turn_end'), 5000);
    } catch (error) {
      error.message += `\n${tc.name} events=${JSON.stringify(events)} stderr=${stderr}`;
      throw error;
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      assert.deepEqual(await exit, [0, null], `${tc.name}: ${stderr}`);
    }
    let recorded = [];
    try {
      const text = (await readFile(logFile, 'utf8')).trim();
      if (text) recorded = text.split('\n').map(line => JSON.parse(line));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    assert.deepEqual(recorded, tc.expected, tc.name);
  }
});
