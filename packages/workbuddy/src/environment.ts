import { execFile } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { access, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { SessionOptions } from '@tencent-ai/agent-sdk';
import { findExecutable } from '@nia-teams/agent-bridge-core';

const autoModels = new Set(['auto', 'auto-chat', 'fast-model', 'balanced-model', 'deep-model']);
const genericModels = new Set(['default-model', 'primary-model']);
const modelHint = 'Pass --model <model-id> or set CODEBUDDY_MODEL to a concrete model ID available to your account (e.g. glm-5.3, kimi-k2.6, or deepseek-v4.1-flash).';
const systemTerminalHint = 'If you are using WorkBuddy’s built-in sandbox or terminal, run nia-workbuddy start from your system terminal (macOS Terminal or iTerm, Windows PowerShell or Terminal).';

export function resolveWorkBuddyModel(explicit?: string): string {
  const model = (explicit ?? process.env.CODEBUDDY_MODEL)?.trim();
  if (!model) {
    throw new Error(`No WorkBuddy model specified. Without one, WorkBuddy can fall back to Auto routing, which can loop on MCP tool calls under large context. ${modelHint}`);
  }
  const normalized = model.toLowerCase();
  if (autoModels.has(normalized)) {
    throw new Error(`WorkBuddy model ${JSON.stringify(model)} uses Auto routing and is not supported by nia-workbuddy. ${modelHint}`);
  }
  if (genericModels.has(normalized)) {
    throw new Error(`WorkBuddy model ${JSON.stringify(model)} is a generic alias, not a concrete model ID. ${modelHint}`);
  }
  return model;
}

export async function resolveCodeBuddyBinary(explicit?: string): Promise<string> {
  const selected = explicit ?? (process.env.NIA_WORKBUDDY_BIN || process.env.CODEBUDDY_BIN);
  // SDK scripts are read by Node, not executed by the OS; dist/*.mjs need no +x.
  if (selected && /\.(?:mjs|cjs|js)$/i.test(selected)) {
    const script = await realpath(selected);
    await access(script, constants.R_OK);
    if (!(await stat(script)).isFile()) throw new Error(`CodeBuddy script is not a file: ${script}`);
    return script;
  }
  const windows = platform() === 'win32';
  const installRoots = windows
    ? [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs')]
        .filter((root): root is string => Boolean(root))
    : [];
  const binary = await findExecutable('codebuddy', selected, [
    '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy',
    join(homedir(), 'Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy'),
    ...installRoots.flatMap(root => {
      const cli = join(root, 'WorkBuddy', 'resources', 'app.asar.unpacked', 'cli');
      return [join(cli, 'dist', 'codebuddy-lite-wb.mjs'), join(cli, 'bin', 'codebuddy')]; // Windows also probes .exe.
    }),
    '/opt/homebrew/bin/codebuddy',
    '/usr/local/bin/codebuddy',
  ], platform());
  if (/\.(?:cmd|bat)$/i.test(binary)) {
    throw new Error('CodeBuddy SDK cannot run a custom batch wrapper; pass --codebuddy-bin with the underlying .js, .mjs, .cjs, or .exe entrypoint');
  }
  // agent-sdk unconditionally rewrites bin/codebuddy to dist/codebuddy-headless.js.
  // Desktop WorkBuddy ships only this ESM bundle. Select its real entrypoint before
  // handing the path to the SDK, including when discovery followed a PATH symlink.
  if ((windows ? /^codebuddy(?:\.exe)?$/i : /^codebuddy$/).test(basename(binary)) && basename(dirname(binary)).toLowerCase() === 'bin') {
    const lite = join(dirname(binary), '../dist/codebuddy-lite-wb.mjs');
    try {
      if (!(await stat(lite)).isFile()) throw new Error(`CodeBuddy bundle is not a file: ${lite}`);
      await access(lite, constants.R_OK);
      return await realpath(lite);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return binary;
}

export async function workBuddyBundleEnvironment(binary: string): Promise<SessionOptions['env']> {
  const defaultConfigDir = join(homedir(), '.workbuddy');
  const bundled = binary.includes('WorkBuddy.app') || /[\\/]WorkBuddy[\\/]resources[\\/]app\.asar\.unpacked[\\/]cli[\\/]/i.test(binary);
  if (!bundled && !existsSync(defaultConfigDir)) return undefined;
  const configDir = process.env.CODEBUDDY_CONFIG_DIR || process.env.WORKBUDDY_CONFIG_DIR || defaultConfigDir;
  const env: NonNullable<SessionOptions['env']> = {
    CODEBUDDY_FORCE_LITE_WB_BUNDLE: '1',
    CODEBUDDY_FORCE_HEADLESS_BUNDLE: '1',
    CODEBUDDY_CONFIG_DIR: configDir,
    WORKBUDDY_CONFIG_DIR: configDir,
  };
  if (!process.env.ACC_PRODUCT_CONFIG_PATH) {
    const cacheDir = join(configDir, 'cache');
    const entries = await readdir(cacheDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const configs = await Promise.all(entries
      .filter(entry => entry.isFile() && /^acc-product-config-v3-.*\.json$/.test(entry.name))
      .map(async entry => {
        const path = join(cacheDir, entry.name);
        return { path, mtime: (await stat(path)).mtimeMs };
      }));
    configs.sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path));
    if (configs[0]) env.ACC_PRODUCT_CONFIG_PATH = configs[0].path;
  }
  return env;
}

// Electron NodeMain exposes the storage binding without starting the desktop UI.
// Only the existing credential file path is passed in argv; keys/tokens stay in memory.
const decryptDesktopTokenScript = String.raw`
const crypto = require('node:crypto');
try {
  const rawKey = JSON.parse(process._linkedBinding('electron_browser_workbuddy_storage').loggerGet());
  if (typeof rawKey.atRestSecretKey !== 'string' || !rawKey.atRestSecretKey) throw new Error();
  const key = crypto.createHash('sha256').update(rawKey.atRestSecretKey, 'utf8').digest();
  const keyId = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
  const doc = JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8'));
  const accessToken = doc?.auth?.accessToken;
  if (accessToken?.$wbEncrypted !== 1 || typeof accessToken.envelope !== 'string') throw new Error();
  const env = JSON.parse(Buffer.from(accessToken.envelope, 'base64').toString('utf8'));
  function encodeUint32(v) { const b = Buffer.allocUnsafe(4); b.writeUInt32BE(v, 0); return b; }
  function encodeLP(s) { const b = Buffer.from(s, 'utf8'); return Buffer.concat([encodeUint32(b.length), b]); }
  const aad = Buffer.concat([
    Buffer.from('WB-AAD\0', 'ascii'), Buffer.from([1]), encodeLP('WBEV1'), encodeLP('sym-v1'),
    encodeUint32(env.suite), encodeLP(keyId), Buffer.from([2]), Buffer.from([0]), Buffer.from([0]),
  ]);
  const nonce = Buffer.from(env.nonce, 'base64'), tag = Buffer.from(env.authTag, 'base64');
  if (nonce.length !== 12 || tag.length !== 16) throw new Error();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  decipher.setAAD(aad); decipher.setAuthTag(tag);
  const token = Buffer.concat([decipher.update(Buffer.from(env.ciphertext, 'base64')), decipher.final()]).toString('utf8');
  if (!token.trim()) throw new Error();
  process.stdout.write(JSON.stringify({ token }) + '\n', () => process.exit(0));
} catch { process.exit(1); }
`;

const desktopTokenCache = new Map<string, { mtimeMs: number; token: Promise<string> }>();
const backupAuthFilePattern = /\.\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}/;

export function clearDesktopTokenCache(): void {
  desktopTokenCache.clear();
}

function isExpiredAuthTimestamp(value: unknown, nowMs: number = Date.now()): boolean {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return false;
  const expiresAtMs = value > 1e11 ? value : value * 1000;
  return expiresAtMs <= nowMs;
}

function desktopAuthDirectory(): string | undefined {
  switch (platform()) {
    case 'darwin': return join(homedir(), 'Library/Application Support/CodeBuddyExtension/Data/Public/auth');
    case 'win32': return process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'CodeBuddyExtension/Data/Public/auth') : undefined;
    default: return join(homedir(), '.local/share/CodeBuddyExtension/Data/Public/auth');
  }
}

export function workBuddyElectron(binary: string): string {
  const app = binary.indexOf('WorkBuddy.app');
  if (app !== -1) {
    const electron = join(binary.slice(0, app + 'WorkBuddy.app'.length), 'Contents/MacOS/Electron');
    if (existsSync(electron)) return electron;
  }
  if (platform() === 'darwin') return '/Applications/WorkBuddy.app/Contents/MacOS/Electron';
  // Both cli/bin/codebuddy(.exe) and cli/dist/codebuddy-lite-wb.mjs are four directories below the install root.
  return join(dirname(binary), '../../../..', platform() === 'win32' ? 'WorkBuddy.exe' : 'workbuddy');
}

async function decryptDesktopToken(binary: string, authFilePath: string, signal: AbortSignal): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '' };
  return new Promise<string>((resolve, reject) => {
    const child = execFile(
      workBuddyElectron(binary),
      ['-e', decryptDesktopTokenScript, authFilePath],
      { env, signal, timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        // execFile errors include captured output: do not propagate them or their cause.
        if (error) {
          reject(new Error(`Unable to decrypt WorkBuddy desktop credentials; log in to WorkBuddy or set CODEBUDDY_AUTH_TOKEN. ${systemTerminalHint}`));
          return;
        }
        try {
          const result = JSON.parse(stdout);
          if (typeof result.token !== 'string' || !result.token.trim()) throw new Error();
          resolve(result.token);
        } catch {
          reject(new Error(`Unable to decrypt WorkBuddy desktop credentials: WorkBuddy desktop credential decryption returned no token. ${systemTerminalHint}`));
        }
      },
    );
    child.stdin?.end();
  });
}

export async function workBuddyEnvironment(binary: string, signal: AbortSignal): Promise<SessionOptions['env']> {
  signal.throwIfAborted();
  const env = await workBuddyBundleEnvironment(binary);
  signal.throwIfAborted();
  if (process.env.CODEBUDDY_AUTH_TOKEN) return env;
  const authDir = desktopAuthDirectory();
  if (!authDir) return env;
  const files = await readdir(authDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw new Error(`Unable to read WorkBuddy desktop auth directory. ${systemTerminalHint}`);
  });
  const names = files
    .filter(file => file.isFile() && file.name.endsWith('.info') && !backupAuthFilePattern.test(file.name))
    .map(file => file.name)
    .sort((a, b) => Number(b === 'workbuddy-desktop.info') - Number(a === 'workbuddy-desktop.info') || a.localeCompare(b));
  for (const name of names) {
    signal.throwIfAborted();
    const path = join(authDir, name);
    let text: string;
    let mtimeMs: number;
    try {
      mtimeMs = (await stat(path)).mtimeMs;
      text = await readFile(path, { encoding: 'utf8', signal });
    } catch {
      signal.throwIfAborted();
      throw new Error(`Unable to read WorkBuddy desktop credentials. ${systemTerminalHint}`);
    }
    signal.throwIfAborted();
    let doc: { auth?: { accessToken?: unknown; expiresAt?: unknown }; account?: { uid?: unknown } };
    try { doc = JSON.parse(text); } catch { continue; }
    if (isExpiredAuthTimestamp(doc?.auth?.expiresAt)) continue;
    const accessToken = doc?.auth?.accessToken as string | { $wbEncrypted?: number; envelope?: string } | undefined;
    let token: string;
    if (typeof accessToken === 'string' && accessToken.trim()) {
      token = accessToken;
    } else if (typeof accessToken === 'object' && accessToken?.$wbEncrypted === 1 && typeof accessToken.envelope === 'string') {
      const cacheKey = JSON.stringify([path, binary]);
      let cached = desktopTokenCache.get(cacheKey);
      if (!cached || cached.mtimeMs !== mtimeMs) {
        const pending = decryptDesktopToken(binary, path, signal);
        cached = { mtimeMs, token: pending };
        desktopTokenCache.set(cacheKey, cached);
        void pending.catch(() => {
          if (desktopTokenCache.get(cacheKey) === cached) desktopTokenCache.delete(cacheKey);
        });
      }
      token = await cached.token;
    } else {
      continue;
    }
    const result = { ...env, CODEBUDDY_AUTH_TOKEN: token };
    const uid = doc?.account?.uid;
    if (!process.env.ACC_USER_ID && (typeof uid === 'string' || typeof uid === 'number') && String(uid)) {
      return { ...result, ACC_USER_ID: String(uid) };
    }
    return result;
  }
  return env;
}

export async function preflightWorkBuddyEnvironment(binary: string, signal?: AbortSignal): Promise<void> {
  const timeout = AbortSignal.timeout(20_000);
  const preflightSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  preflightSignal.throwIfAborted();
  // readdir and stat do not take an AbortSignal, so bound the wait as well.
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(preflightSignal.reason === timeout.reason
      ? new Error(`WorkBuddy credential preflight timed out. ${systemTerminalHint}`)
      : preflightSignal.reason);
    preflightSignal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([workBuddyEnvironment(binary, preflightSignal), aborted]);
  } finally {
    preflightSignal.removeEventListener('abort', onAbort);
  }
}
