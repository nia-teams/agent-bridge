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
