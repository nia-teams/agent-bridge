import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { diagnosticText, executableCommand, findExecutable } from '@nia-teams/agent-bridge-core';

// Floor for app-server v2, including MCP elicitation.
const minimum = '0.167.0';
const VERSION_CHECK_TIMEOUT_MS = 12_000;
const exec = promisify(execFile);
const versionLine = /^(?:codex(?:-cli)?\s+)?v?((0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?)$/i;
const WINDOWS_CODEX_TARGETS: Record<string, { triple: string; pkg: string }> = {
  x64: { triple: 'x86_64-pc-windows-msvc', pkg: '@openai/codex-win32-x64' },
  arm64: { triple: 'aarch64-pc-windows-msvc', pkg: '@openai/codex-win32-arm64' },
};

async function existingFile(candidate: string): Promise<string | undefined> {
  try {
    const canonical = await realpath(candidate);
    if ((await stat(canonical)).isFile()) return canonical;
  } catch { /* Probe next candidate. */ }
  return undefined;
}

async function resolveNativeFromJs(jsPath: string, target: { triple: string; pkg: string } | undefined): Promise<string | undefined> {
  if (!target) return undefined;
  const vendorRoots: string[] = [];
  try {
    const pkgJson = createRequire(jsPath).resolve(`${target.pkg}/package.json`);
    vendorRoots.push(join(dirname(pkgJson), 'vendor'));
  } catch { /* Optional platform package not resolvable from this entrypoint. */ }
  vendorRoots.push(join(dirname(jsPath), '..', 'vendor'));
  for (const vendorRoot of vendorRoots) {
    for (const subdir of ['bin', 'codex']) {
      const found = await existingFile(join(vendorRoot, target.triple, subdir, 'codex.exe'));
      if (found) return found;
    }
  }
  return undefined;
}

/**
 * On Windows, prefer the native codex.exe over .cmd/.bat shims or bin/codex.js
 * so quoted -c TOML arguments are passed directly via CreateProcess without cmd.exe.
 */
export async function resolveNativeCodexBinary(
  binary: string,
  options: { platform?: NodeJS.Platform; arch?: string } = {},
): Promise<string> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32' || /\.exe$/i.test(binary)) return binary;
  const target = WINDOWS_CODEX_TARGETS[options.arch ?? process.arch];
  if (/\.(?:mjs|cjs|js)$/i.test(binary)) {
    return (await resolveNativeFromJs(binary, target)) ?? binary;
  }
  if (/\.(?:cmd|bat)$/i.test(binary)) {
    const dir = dirname(binary);
    if (/^codex\.(?:cmd|bat)$/i.test(basename(binary))) {
      const siblingExe = await existingFile(join(dir, 'codex.exe'));
      if (siblingExe) return siblingExe;
    }
    const siblingJs = await existingFile(join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'));
    if (siblingJs) return (await resolveNativeFromJs(siblingJs, target)) ?? siblingJs;
    if (target) {
      const pkgDir = join(dir, 'node_modules', ...target.pkg.split('/'));
      for (const subdir of ['bin', 'codex']) {
        const found = await existingFile(join(pkgDir, 'vendor', target.triple, subdir, 'codex.exe'));
        if (found) return found;
      }
    }
  }
  return binary;
}

function describeExecFailure(error: unknown, timeoutMs: number): string {
  if (!error || typeof error !== 'object') return diagnosticText(String(error)).slice(0, 120) || 'unknown error';
  const err = error as { killed?: boolean; signal?: string | null; code?: number | string | null; stderr?: string | Buffer; message?: string };
  const parts: string[] = [];
  if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') parts.push('maxBuffer exceeded');
  else if (err.killed && err.signal === 'SIGTERM') parts.push(`timed out after ${timeoutMs}ms`);
  else if (err.signal) parts.push(`signal=${err.signal}`);
  else if (err.code !== undefined && err.code !== null) parts.push(`code=${err.code}`);
  const rawStderr = typeof err.stderr === 'string'
    ? err.stderr
    : Buffer.isBuffer(err.stderr) ? err.stderr.toString('utf8') : '';
  const stderr = diagnosticText(rawStderr).slice(0, 120);
  if (stderr) parts.push(`stderr=${JSON.stringify(stderr)}`);
  const fallback = err.message ? diagnosticText(err.message.split(/\r?\n/, 1)[0]).slice(0, 120) : '';
  return parts.length > 0 ? parts.join(', ') : (fallback || 'unknown error');
}

export function parseCodexVersion(output: string) {
  for (const line of output.split(/\r?\n/)) {
    const match = versionLine.exec(line.trim());
    if (!match) continue;
    const [, version, major, minor, patch, prerelease] = match;
    const numbers = [major, minor, patch].map(Number);
    if (numbers.every(Number.isSafeInteger) && !prerelease?.split('.').some(part => /^0\d+$/.test(part))) {
      return { version, numbers, prerelease: Boolean(prerelease) };
    }
  }
}

function versionError(detected: string, cause?: unknown) {
  return new Error(`Codex CLI >= ${minimum} is required (detected: ${detected}). Install or upgrade it with npm install -g @openai/codex.`, { cause });
}

export async function findSupportedCodex(explicit?: string, timeoutMs = VERSION_CHECK_TIMEOUT_MS) {
  let binary: string;
  try { binary = await findExecutable('codex', explicit); }
  catch (error) { throw versionError('not found', error); }
  binary = await resolveNativeCodexBinary(binary);
  const command = executableCommand(binary, ['--version']);
  let output: string;
  try {
    const { stdout, stderr } = await exec(command.file, command.args, { ...command.options, timeout: timeoutMs, maxBuffer: 64 * 1024 });
    output = `${stdout}\n${stderr}`;
  } catch (error) {
    throw versionError(`codex --version failed (${describeExecFailure(error, timeoutMs)})`, error);
  }
  const detected = parseCodexVersion(output);
  if (!detected) throw versionError('unparseable codex --version output');
  const [major, minor, patch] = detected.numbers;
  const [minMajor, minMinor, minPatch] = minimum.split('.').map(Number);
  const order = major - minMajor || minor - minMinor || patch - minPatch;
  if (order < 0 || (order === 0 && detected.prerelease)) throw versionError(detected.version);
  return binary;
}
