import { spawn, type ChildProcess } from 'node:child_process';
import { access, realpath, open, stat, mkdir, lstat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { delimiter, dirname, extname, join, resolve } from 'node:path';

/** One guard per host; count active turns, not incoming messages. Best effort on macOS. */
export class IdleSleepGuard {
  private child?: ChildProcess;
  constructor(private readonly pid = process.pid) {}
  setActive(active: boolean): void {
    if (process.platform !== 'darwin') return;
    if (active && !this.child) {
      const child = spawn('caffeinate', ['-i', '-w', String(this.pid)], { stdio: 'ignore' });
      this.child = child;
      child.on('error', () => { if (this.child === child) this.child = undefined; });
      child.on('exit', () => { if (this.child === child) this.child = undefined; });
    } else if (!active) this.close();
  }
  close(): void { this.child?.kill(); this.child = undefined; }
}
/** Resolve npm/pnpm/yarn shims without invoking a shell or evaluating their contents. */
async function unwrapShim(path: string, platform: NodeJS.Platform): Promise<string> {
  const batch = /\.(?:cmd|bat)$/i.test(path);
  if (!batch && extname(path)) return path;
  const handle = await open(path, 'r');
  let text: string;
  try {
    const buffer = Buffer.alloc(16 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    text = buffer.subarray(0, bytesRead).toString('utf8');
  } finally { await handle.close(); }
  // Quoted paths may contain spaces; unquoted paths must stop at whitespace.
  // Keep the forms separate so a partial unquoted match cannot win inside quotes.
  const lookupEnv = (name: string) => {
    const direct = process.env[name];
    if (direct) return direct;
    const upper = name.toUpperCase();
    for (const [k, v] of Object.entries(process.env)) {
      if (v && k.toUpperCase() === upper) return v;
    }
    return undefined;
  };
  const resolveBatchTarget = (match: RegExpMatchArray): string | undefined => {
    const raw = match.groups?.target;
    if (!raw) return undefined;
    const normalized = raw.replace(/\\/g, '/');
    const envName = match.groups?.env;
    if (envName) {
      const base = lookupEnv(envName);
      return base ? resolve(base, normalized) : undefined;
    }
    if (/^[a-zA-Z]:\//.test(normalized)) return resolve(normalized);
    return resolve(dirname(path), normalized);
  };
  const patterns = batch ? [
    /(["'])%(?:dp0%|~dp0%?)[\\/]*(?<target>[^"'%\r\n]+?\.(?:mjs|cjs|js|exe))\1/gi,
    /(?:^|\s)%(?:dp0%|~dp0%?)[\\/]*(?<target>[^\s"'%\r\n]+?\.(?:mjs|cjs|js|exe))(?=\s|$)/gi,
    /(["'])%(?<env>[A-Za-z_][A-Za-z0-9_]*)%[\\/]*(?<target>[^"'%\r\n]+?\.(?:mjs|cjs|js|exe))\1/gi,
    /(?:^|\s)%(?<env>[A-Za-z_][A-Za-z0-9_]*)%[\\/]*(?<target>[^\s"'%\r\n]+?\.(?:mjs|cjs|js|exe))(?=\s|$)/gi,
    /(["'])(?<target>[a-zA-Z]:[\\/][^"'%\r\n]+?\.(?:mjs|cjs|js|exe))\1/gi,
    /(?:^|\s)(?<target>[a-zA-Z]:[\\/][^\s"'%\r\n]+?\.(?:mjs|cjs|js|exe))(?=\s|$)/gi,
  ] : [
    /(["'])\$basedir[\\/](?<target>[^"'\r\n]+?\.(?:mjs|cjs|js|exe))\1/gi,
    /(?:^|\s)\$basedir[\\/](?<target>[^\s"'\r\n]+?\.(?:mjs|cjs|js|exe))(?=\s|$)/gi,
  ];
  if (batch || /^#!\s*(?:\/bin\/sh|\/usr\/bin\/env\s+sh)\b/.test(text)) {
    for (const match of patterns.flatMap(pattern => [...text.matchAll(pattern)])) {
      const target = batch ? resolveBatchTarget(match) : resolve(dirname(path), match.groups!.target!.replace(/\\/g, '/'));
      if (!target) continue;
      // node.exe and cmd.exe are shim interpreters, not CLI entrypoints.
      if (/(?:^|[/\\])(?:node|cmd)\.exe$/i.test(target)) continue;
      try { if ((await stat(target)).isFile()) return await realpath(target); } catch { /* Try the next literal target. */ }
    }
  }
  if (!batch) {
    try { return await unwrapShim(await realpath(`${path}.cmd`), platform); } catch { /* No batch sibling. */ }
  }
  return path;
}
export async function findExecutable(name: string, explicit?: string, candidates: string[] = [], platform: NodeJS.Platform = process.platform): Promise<string> {
  const probe = (path: string) => platform === 'win32' && !extname(path) ? [`${path}.exe`, `${path}.cmd`, `${path}.bat`, path] : [path];
  const paths = explicit ? probe(explicit) : [
    ...(process.env.PATH ?? '').split(platform === 'win32' ? ';' : delimiter).filter(Boolean).flatMap(dir => probe(join(dir, name))),
    ...candidates.flatMap(probe),
  ];
  for (const path of paths) {
    try {
      const readableScript = /\.(?:[cm]?js|cmd|bat)$/i.test(path);
      await access(path, platform === 'win32' || readableScript ? constants.F_OK : constants.X_OK);
      const canonical = await realpath(resolve(path));
      if (!(await stat(canonical)).isFile()) continue;
      return await unwrapShim(canonical, platform);
    } catch { /* Probe next supported installation location. */ }
  }
  throw new Error(`Cannot find ${name}${explicit ? ` at ${explicit}` : ''}; install it or select its binary path`);
}

/** JS entrypoints always use Node, including non-executable scripts on POSIX. */
export function executableCommand(binary: string, args: string[], platform: NodeJS.Platform = process.platform): { file: string; args: string[]; options: { windowsHide: boolean; windowsVerbatimArguments?: boolean } } {
  const options = { windowsHide: true };
  if (/\.(?:mjs|cjs|js)$/i.test(binary)) return { file: process.execPath, args: [binary, ...args], options };
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(binary)) {
    // cmd.exe parses a command string, not argv. Refuse shell syntax rather than
    // allowing prompts/paths to become executable commands. npm shims bypass cmd.
    const quote = (value: string) => {
      if (/["%!^&|<>\r\n\0]/u.test(value)) throw new Error('Unsafe batch argument; select the underlying .js or .exe entrypoint instead');
      return `"${value}"`;
    };
    return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${[binary, ...args].map(quote).join(' ')}"`], options: { ...options, windowsVerbatimArguments: true } };
  }
  return { file: binary, args, options };
}

/** A short survival check, not a claim that the remote bridge is online. */
export async function maybeRespawnDaemon(args: string[], defaultLogPath: string): Promise<boolean> {
  if (!args.includes('--daemon')) return false;
  let logPath = defaultLogPath;
  const childArgs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--daemon') continue;
    if (args[i] === '--log-file') {
      if (!args[i + 1] || args[i + 1]!.startsWith('-')) throw new Error('--log-file requires a path');
      logPath = args[++i]!;
    } else if (args[i]!.startsWith('--log-file=')) {
      logPath = args[i]!.slice('--log-file='.length);
      if (!logPath) throw new Error('--log-file requires a path');
    }
    else childArgs.push(args[i]!);
  }
  logPath = resolve(logPath);
  await mkdir(dirname(logPath), { recursive: true, mode: 0o700 });
  const existing = await lstat(logPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error('Refusing to write daemon logs to a symlink or non-regular file');
  }
  const log = await open(logPath, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600);
  const entrypoint = process.argv[1];
  if (!entrypoint) { await log.close(); throw new Error('Cannot determine CLI entrypoint for daemon'); }
  let child: ChildProcess;
  try {
    if (!(await log.stat()).isFile()) throw new Error('Refusing to write daemon logs to a non-regular file');
    await log.chmod(0o600);
    child = spawn(process.execPath, [entrypoint, ...childArgs], {
      cwd: process.cwd(), detached: true, stdio: ['ignore', log.fd, log.fd], windowsHide: true,
    });
    await new Promise<void>((resolveStart, reject) => {
      const timer = setTimeout(() => { cleanup(); resolveStart(); }, 500);
      const cleanup = () => { clearTimeout(timer); child.removeListener('error', fail); child.removeListener('exit', exited); };
      const fail = (error: Error) => { cleanup(); reject(error); };
      const exited = (code: number | null, signal: NodeJS.Signals | null) => fail(new Error(`Daemon exited during startup (${code ?? signal}); see ${logPath}`));
      child.once('error', fail); child.once('exit', exited);
    });
  } finally { await log.close(); }
  child.unref();
  console.log(`Started daemon (pid ${child.pid}, log: ${logPath}). Check the log and Nia Teams for readiness.`);
  return true;
}

export const chatStoreCliOptions = { 'chat-store-dir': { type: 'string' } } as const;

/** Validate and resolve --chat-store-dir or NIA_CHAT_STORE_DIR, refusing use with --session. */
export function resolveChatStoreDir(
  explicit: string | undefined,
  scoped: boolean,
  envValue = process.env.NIA_CHAT_STORE_DIR,
): string | undefined {
  if (scoped) {
    if (explicit !== undefined) throw new Error('--chat-store-dir cannot be used with --session');
    return undefined;
  }
  if (explicit !== undefined) {
    const trimmed = explicit.trim();
    if (!trimmed) throw new Error('--chat-store-dir requires a nonempty path');
    return resolve(trimmed);
  }
  const trimmedEnv = envValue?.trim();
  return trimmedEnv ? resolve(trimmedEnv) : undefined;
}

/** Rewrite any relative --chat-store-dir flag to an absolute path before daemon respawn. */
export function normalizeChatStoreArgs(args: string[], resolvedDir?: string): string[] {
  if (!resolvedDir) return args;
  const normalized: string[] = [];
  let replaced = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') {
      if (!replaced) { normalized.push('--chat-store-dir', resolvedDir); replaced = true; }
      normalized.push(...args.slice(i));
      break;
    }
    if (arg === '--chat-store-dir' && i + 1 < args.length) {
      if (!replaced) { normalized.push('--chat-store-dir', resolvedDir); replaced = true; }
      i++;
    } else if (arg.startsWith('--chat-store-dir=')) {
      if (!replaced) { normalized.push(`--chat-store-dir=${resolvedDir}`); replaced = true; }
    } else {
      normalized.push(arg);
    }
  }
  if (!replaced) normalized.push('--chat-store-dir', resolvedDir);
  return normalized;
}

export const localMcpCliOptions = {
  'mcp-config': { type: 'string' },
  'mcp-proxy': { type: 'string' },
} as const;

/** Validate and resolve --mcp-config / --mcp-proxy or NIA_MCP_CONFIG, refusing use with --session. */
export function resolveLocalMcpConfigPath(
  values: { 'mcp-config'?: string; 'mcp-proxy'?: string },
  scoped: boolean,
  envValue = process.env.NIA_MCP_CONFIG,
): string | undefined {
  const explicitConfig = values['mcp-config'];
  const explicitProxy = values['mcp-proxy'];
  if (explicitConfig !== undefined && explicitProxy !== undefined) {
    throw new Error('Cannot pass both --mcp-config and --mcp-proxy');
  }
  const explicit = explicitConfig ?? explicitProxy;
  const flagName = explicitConfig !== undefined ? '--mcp-config' : '--mcp-proxy';
  if (scoped) {
    if (explicit !== undefined) throw new Error(`${flagName} cannot be used with --session`);
    return undefined;
  }
  if (explicit !== undefined) {
    const trimmed = explicit.trim();
    if (!trimmed) throw new Error(`${flagName} requires a nonempty config path`);
    return resolve(trimmed);
  }
  const trimmedEnv = envValue?.trim();
  return trimmedEnv ? resolve(trimmedEnv) : undefined;
}

/** Rewrite any relative --mcp-config / --mcp-proxy flag to an absolute --mcp-config path before daemon respawn. */
export function normalizeLocalMcpArgs(args: string[], resolvedPath?: string): string[] {
  if (!resolvedPath) return args;
  const normalized: string[] = [];
  let replaced = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') {
      if (!replaced) { normalized.push('--mcp-config', resolvedPath); replaced = true; }
      normalized.push(...args.slice(i));
      break;
    }
    if ((arg === '--mcp-config' || arg === '--mcp-proxy') && i + 1 < args.length) {
      if (!replaced) { normalized.push('--mcp-config', resolvedPath); replaced = true; }
      i++;
    } else if (arg.startsWith('--mcp-config=') || arg.startsWith('--mcp-proxy=')) {
      if (!replaced) { normalized.push(`--mcp-config=${resolvedPath}`); replaced = true; }
    } else {
      normalized.push(arg);
    }
  }
  if (!replaced) normalized.push('--mcp-config', resolvedPath);
  return normalized;
}
