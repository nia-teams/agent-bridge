import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { connectFixture, startPath, statusPath } from '../../core/tests/connect-fixture.mjs';

const exec = promisify(execFile);
const entry = fileURLToPath(new URL('../bin/nia-workbuddy.mjs', import.meta.url));
const runner = new URL('../dist/runner.js', import.meta.url).href;
const terminalHint = /WorkBuddy’s built-in sandbox or terminal, run nia-workbuddy start from your system terminal \(macOS Terminal or iTerm, Windows PowerShell or Terminal\)/;

async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), 'nia-workbuddy-preflight-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const authDir = join(home, process.platform === 'darwin' ? 'Library/Application Support'
    : process.platform === 'win32' ? 'AppData/Local' : '.local/share', 'CodeBuddyExtension/Data/Public/auth');
  const authFile = join(authDir, 'workbuddy-desktop.info');
  const binary = join(home, 'standalone.mjs');
  const preload = join(home, 'permissions.mjs');
  const configDir = join(home, 'unpaired');
  await writeFile(binary, '');
  // Target only the desktop credential paths. chmod is unreliable under root or Windows.
  await writeFile(preload, `
    import fs from 'node:fs/promises';
    import child from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const fail = process.env.MOCK_WORKBUDDY_AUTH;
    const errno = code => Object.assign(new Error(code), { code });
    const readdir = fs.readdir, readFile = fs.readFile;
    fs.readdir = (path, ...args) => {
      if (path === ${JSON.stringify(authDir)} && fail === 'directory') return Promise.reject(errno('EPERM'));
      if (path === ${JSON.stringify(authDir)} && fail === 'hang') return new Promise(() => {});
      return readdir(path, ...args);
    };
    fs.readFile = (path, ...args) => path === ${JSON.stringify(authFile)} && fail === 'file'
      ? Promise.reject(errno('EACCES')) : readFile(path, ...args);
    if (fail === 'decrypt') {
      const execFile = child.execFile;
      child.execFile = (file, args, options, callback) => {
        if (args.at(-1) !== ${JSON.stringify(authFile)}) return execFile(file, args, options, callback);
        queueMicrotask(() => callback(errno('EPERM'), 'mock-secret-stdout'));
        return {};
      };
    }
    if (fail === 'hang') {
      const timeout = AbortSignal.timeout;
      AbortSignal.timeout = ms => timeout(ms === 20_000 ? 20 : ms);
    }
    syncBuiltinESMExports();
  `);
  function run(args, { fail = '', token } = {}) {
    const env = { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, 'AppData/Local'), MOCK_WORKBUDDY_AUTH: fail };
    delete env.NODE_OPTIONS;
    if (token === undefined) delete env.CODEBUDDY_AUTH_TOKEN;
    else env.CODEBUDDY_AUTH_TOKEN = token;
    return exec(process.execPath, ['--import', pathToFileURL(preload).href, ...args], { env, timeout: 10_000 });
  }
  const cli = (args, options) => run([entry, ...args], options);
  const start = ['start', '--config-dir', configDir, '--model', 'glm-5.3', '--codebuddy-bin', binary];
  async function saveCredential(accessToken) {
    await mkdir(authDir, { recursive: true });
    await writeFile(authFile, JSON.stringify({ auth: { accessToken } }));
  }
  return { run, cli, start, configDir, binary, saveCredential };
}

for (const [fail, message] of [
  ['directory', 'Unable to read WorkBuddy desktop auth directory'],
  ['file', 'Unable to read WorkBuddy desktop credentials'],
  ['decrypt', 'Unable to decrypt WorkBuddy desktop credentials'],
]) {
  test(`start --daemon rejects a blocked desktop credential ${fail} before respawning`, async t => {
    const f = await setup(t);
    await f.saveCredential({ $wbEncrypted: 1, envelope: 'test-envelope' });
    await assert.rejects(f.cli([...f.start, '--daemon'], { fail }), error => {
      assert.equal(error.code, 1);
      assert.equal(error.stdout, '');
      assert.ok(error.stderr.startsWith(message), error.stderr);
      assert.match(error.stderr, terminalHint);
      assert.doesNotMatch(error.stderr, /mock-secret-stdout/);
      return true;
    });
    for (const filename of ['daemon.log', 'daemon.pid']) {
      await assert.rejects(access(join(f.configDir, filename)), { code: 'ENOENT' });
    }
  });
}

test('start continues to bridge setup with an explicit token or missing desktop auth directory', async t => {
  const f = await setup(t);
  // No pairing credentials: reaching bridge setup, rather than credential preflight, is the expected error.
  const expected = { code: 1, stdout: '', stderr: /^Config directory does not exist\r?\n$/ };
  await assert.rejects(f.cli(f.start), expected);
  await f.saveCredential('desktop-test-token');
  await assert.rejects(f.cli(f.start, { fail: 'directory', token: 'explicit-test-token' }), expected);
});

test('connect checks desktop credentials before pairing only when auto-starting', async t => {
  const f = await setup(t);
  const connection = await connectFixture(t);
  const args = ['connect', '--server-url', connection.url, '--config-dir', connection.dir, '--no-browser',
    '--model', 'glm-5.3', '--codebuddy-bin', f.binary];
  await assert.rejects(f.cli(args, { fail: 'directory' }), { code: 1, stdout: '', stderr: terminalHint });
  assert.deepEqual(connection.requests, []);
  for (const filename of ['credentials.json', 'daemon.log']) {
    await assert.rejects(access(join(connection.dir, filename)), { code: 'ENOENT' });
  }
  const { stdout } = await f.cli([...args, '--no-start'], { fail: 'directory' });
  assert.match(stdout, /GroupChat: Local Chat/);
  assert.deepEqual(connection.requests.map(request => request.path), [startPath, statusPath]);
});

test('preflight bounds a stalled desktop auth directory read and honors caller abort', async t => {
  const f = await setup(t);
  await f.run(['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import { preflightWorkBuddyEnvironment } from ${JSON.stringify(runner)};
    const binary = ${JSON.stringify(f.binary)};
    const controller = new AbortController();
    const reason = new Error('cancelled by caller');
    const pending = preflightWorkBuddyEnvironment(binary, controller.signal);
    controller.abort(reason);
    await assert.rejects(pending, error => error === reason);
    // The mocked read never resolves and doesn't keep Node alive like filesystem I/O.
    const keepAlive = setInterval(() => {}, 1000);
    try {
      await assert.rejects(preflightWorkBuddyEnvironment(binary), /WorkBuddy credential preflight timed out/);
    } finally { clearInterval(keepAlive); }
  `], { fail: 'hang' });
});
