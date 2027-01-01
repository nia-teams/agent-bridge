import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { resolveCodeBuddyBinary, resolveWorkBuddyModel } from '../dist/index.js';

const exec = promisify(execFile);
const envModuleUrl = new URL('../dist/environment.js', import.meta.url);
const require = createRequire(envModuleUrl);
const cliEntry = fileURLToPath(new URL('../bin/nia-workbuddy.mjs', import.meta.url));
const terminalHint = /WorkBuddy’s built-in sandbox or terminal, run nia-workbuddy start from your system terminal \(macOS Terminal or iTerm, Windows PowerShell or Terminal\)/;

async function loadWindowsEnvironment(home, nativeWindowsPaths = false) {
  const source = (await readFile(envModuleUrl, 'utf8'))
    .replace("import { homedir, platform } from 'node:os';", `const homedir = () => ${JSON.stringify(home)}, platform = () => 'win32';`)
    .replace("'@nia-teams/agent-bridge-core'", JSON.stringify(new URL('../../core/dist/index.js', envModuleUrl).href))
    .replace("import { basename, dirname, join } from 'node:path';", nativeWindowsPaths ? "import { win32 } from 'node:path'; const { basename, dirname, join } = win32;" : '$&');
  return import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
}

test('resolveWorkBuddyModel accepts concrete model IDs and rejects missing, auto, and generic aliases', t => {
  const prev = process.env.CODEBUDDY_MODEL;
  t.after(() => {
    if (prev === undefined) delete process.env.CODEBUDDY_MODEL;
    else process.env.CODEBUDDY_MODEL = prev;
  });
  delete process.env.CODEBUDDY_MODEL;
  assert.throws(() => resolveWorkBuddyModel(), /No WorkBuddy model specified/);
  for (const auto of ['auto', 'AUTO', 'auto-chat', 'fast-model', 'balanced-model', 'deep-model']) {
    assert.throws(() => resolveWorkBuddyModel(auto), /Auto routing/);
  }
  for (const generic of ['default-model', 'primary-model']) {
    assert.throws(() => resolveWorkBuddyModel(generic), /generic alias/);
  }
  assert.equal(resolveWorkBuddyModel(' glm-5.3 '), 'glm-5.3');
  process.env.CODEBUDDY_MODEL = 'kimi-k2.6';
  assert.equal(resolveWorkBuddyModel(), 'kimi-k2.6');
});

test('resolveCodeBuddyBinary accepts readable JS entrypoints and rejects batch wrappers', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workbuddy-bin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, 'codebuddy-lite-wb.mjs');
  const batch = join(dir, 'codebuddy.cmd');
  await writeFile(script, '// entry\n');
  await writeFile(batch, '@echo off\n');
  assert.equal(await resolveCodeBuddyBinary(script), await realpath(script));
  await assert.rejects(resolveCodeBuddyBinary(batch), /batch wrapper/);
});

test('Windows discovers desktop bundles and wrappers in standard installation roots', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workbuddy-win-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = await realpath(dir);
  const env = {
    ProgramFiles: join(root, 'Program Files'),
    'ProgramFiles(x86)': join(root, 'Program Files (x86)'),
    LOCALAPPDATA: join(root, 'Local AppData'),
    PATH: '',
    NIA_WORKBUDDY_BIN: undefined,
    CODEBUDDY_BIN: undefined,
    CODEBUDDY_CONFIG_DIR: undefined,
    WORKBUDDY_CONFIG_DIR: undefined,
    ACC_PRODUCT_CONFIG_PATH: undefined,
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const setEnv = entries => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  t.after(() => setEnv(previous));
  setEnv(env);
  const home = join(root, 'home');
  const { resolveCodeBuddyBinary: resolveWinBin, workBuddyBundleEnvironment } = await loadWindowsEnvironment(home);
  for (const [index, parent] of [env.ProgramFiles, env['ProgramFiles(x86)'], join(env.LOCALAPPDATA, 'Programs')].entries()) {
    const install = join(parent, 'WorkBuddy');
    const cli = join(install, 'resources', 'app.asar.unpacked', 'cli');
    const bundle = join(cli, 'dist', 'codebuddy-lite-wb.mjs');
    const wrapper = join(cli, 'bin', index === 1 ? 'codebuddy' : 'codebuddy.exe');
    await mkdir(dirname(wrapper), { recursive: true });
    await writeFile(wrapper, 'fixture');
    assert.equal(await resolveWinBin(), wrapper);
    await mkdir(dirname(bundle), { recursive: true });
    await writeFile(bundle, '// non-executable bundle');
    assert.equal(await resolveWinBin(), bundle);
    assert.equal(await resolveWinBin(wrapper), bundle);
    assert.deepEqual(await workBuddyBundleEnvironment(bundle), {
      CODEBUDDY_FORCE_LITE_WB_BUNDLE: '1',
      CODEBUDDY_FORCE_HEADLESS_BUNDLE: '1',
      CODEBUDDY_CONFIG_DIR: join(home, '.workbuddy'),
      WORKBUDDY_CONFIG_DIR: join(home, '.workbuddy'),
    });
    await rm(install, { recursive: true });
  }
});

test('Windows Electron path is the desktop executable for either CLI entry', async () => {
  const install = 'C:\\Program Files\\WorkBuddy';
  const { workBuddyElectron } = await loadWindowsEnvironment('C:\\Users\\Bob', true);
  for (const entry of ['dist\\codebuddy-lite-wb.mjs', 'bin\\codebuddy', 'bin\\codebuddy.exe']) {
    assert.equal(
      workBuddyElectron(win32.join(install, 'resources\\app.asar.unpacked\\cli', entry)),
      win32.join(install, 'WorkBuddy.exe'),
    );
  }
});

async function setupPreflight(t) {
  const home = await mkdtemp(join(tmpdir(), 'nia-workbuddy-preflight-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const authDir = join(
    home,
    process.platform === 'darwin' ? 'Library/Application Support'
      : process.platform === 'win32' ? 'AppData/Local' : '.local/share',
    'CodeBuddyExtension/Data/Public/auth',
  );
  const authFile = join(authDir, 'workbuddy-desktop.info');
  const binary = join(home, 'standalone.mjs');
  const preload = join(home, 'permissions.mjs');
  const configDir = join(home, 'unpaired');
  await writeFile(binary, '');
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
    if (fail === 'decrypt' || fail === 'decrypt-ok') {
      const execFile = child.execFile;
      let calls = 0;
      child.execFile = (file, args, options, callback) => {
        if (args.at(-1) !== ${JSON.stringify(authFile)}) return execFile(file, args, options, callback);
        calls++;
        if (fail === 'decrypt') queueMicrotask(() => callback(errno('EPERM'), 'mock-secret-stdout'));
        else queueMicrotask(() => callback(null, JSON.stringify({ token: 'decrypted-tok-' + calls }) + '\\n'));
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
  async function saveCredential(accessToken, uid) {
    await mkdir(authDir, { recursive: true });
    await writeFile(authFile, JSON.stringify({ auth: { accessToken }, ...(uid ? { account: { uid } } : {}) }));
  }
  return { run, cli: (args, options) => run([cliEntry, ...args], options), configDir, binary, saveCredential };
}

for (const [fail, message] of [
  ['directory', 'Unable to read WorkBuddy desktop auth directory'],
  ['file', 'Unable to read WorkBuddy desktop credentials'],
  ['decrypt', 'Unable to decrypt WorkBuddy desktop credentials'],
]) {
  test(`start rejects a blocked desktop credential ${fail} before respawning and never leaks stdout`, async t => {
    const f = await setupPreflight(t);
    await f.saveCredential({ $wbEncrypted: 1, envelope: 'test-envelope' });
    await assert.rejects(
      f.cli(['start', '--config-dir', f.configDir, '--model', 'glm-5.3', '--codebuddy-bin', f.binary], { fail }),
      error => {
        assert.equal(error.code, 1);
        assert.equal(error.stdout, '');
        assert.ok(error.stderr.startsWith(message), error.stderr);
        assert.match(error.stderr, terminalHint);
        assert.doesNotMatch(error.stderr, /mock-secret-stdout/);
        return true;
      },
    );
  });
}

test('workBuddyEnvironment caches decrypted desktop token by mtime, supports cache clear, and extracts ACC_USER_ID', async t => {
  const f = await setupPreflight(t);
  await f.saveCredential({ $wbEncrypted: 1, envelope: 'test-envelope' }, 'u-12345');
  await f.run(['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import { clearDesktopTokenCache, workBuddyEnvironment } from ${JSON.stringify(envModuleUrl.href)};
    const binary = ${JSON.stringify(f.binary)};
    const first = await workBuddyEnvironment(binary, new AbortController().signal);
    const second = await workBuddyEnvironment(binary, new AbortController().signal);
    assert.equal(first.CODEBUDDY_AUTH_TOKEN, 'decrypted-tok-1');
    assert.equal(second.CODEBUDDY_AUTH_TOKEN, 'decrypted-tok-1');
    assert.equal(first.ACC_USER_ID, 'u-12345');
    clearDesktopTokenCache();
    const third = await workBuddyEnvironment(binary, new AbortController().signal);
    assert.equal(third.CODEBUDDY_AUTH_TOKEN, 'decrypted-tok-2');
  `], { fail: 'decrypt-ok' });
});

test('workBuddyEnvironment skips timestamped backup .info files and expired desktop tokens', async t => {
  const f = await setupPreflight(t);
  const authDir = join(
    dirname(f.binary),
    process.platform === 'darwin' ? 'Library/Application Support'
      : process.platform === 'win32' ? 'AppData/Local' : '.local/share',
    'CodeBuddyExtension/Data/Public/auth',
  );
  await mkdir(authDir, { recursive: true });
  await writeFile(
    join(authDir, 'workbuddy-desktop.2026-10-30T16-52-44-857Z.1354.c6a4482a.info'),
    JSON.stringify({ auth: { accessToken: 'stale-backup-token', expiresAt: Date.now() + 86_400_000 } }),
  );
  await writeFile(
    join(authDir, 'workbuddy-desktop.info'),
    JSON.stringify({ auth: { accessToken: 'expired-desktop-token', expiresAt: Date.now() - 1000 } }),
  );
  await f.run(['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import { workBuddyEnvironment } from ${JSON.stringify(envModuleUrl.href)};
    const env = await workBuddyEnvironment(${JSON.stringify(f.binary)}, new AbortController().signal);
    assert.equal(env?.CODEBUDDY_AUTH_TOKEN, undefined);
  `]);

  await writeFile(
    join(authDir, 'workbuddy-desktop.info'),
    JSON.stringify({ auth: { accessToken: 'fresh-desktop-token', expiresAt: Date.now() + 60_000 }, account: { uid: 'u-fresh' } }),
  );
  await f.run(['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import { workBuddyEnvironment } from ${JSON.stringify(envModuleUrl.href)};
    const env = await workBuddyEnvironment(${JSON.stringify(f.binary)}, new AbortController().signal);
    assert.equal(env?.CODEBUDDY_AUTH_TOKEN, 'fresh-desktop-token');
    assert.equal(env?.ACC_USER_ID, 'u-fresh');
  `]);
});

test('preflight bounds a stalled desktop auth directory read and honors caller abort', async t => {
  const f = await setupPreflight(t);
  await f.run(['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import { preflightWorkBuddyEnvironment } from ${JSON.stringify(envModuleUrl.href)};
    const binary = ${JSON.stringify(f.binary)};
    const controller = new AbortController();
    const reason = new Error('cancelled by caller');
    const pending = preflightWorkBuddyEnvironment(binary, controller.signal);
    controller.abort(reason);
    await assert.rejects(pending, error => error === reason);
    const keepAlive = setInterval(() => {}, 1000);
    try {
      await assert.rejects(preflightWorkBuddyEnvironment(binary), /WorkBuddy credential preflight timed out/);
    } finally { clearInterval(keepAlive); }
  `], { fail: 'hang' });
});
