import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { diagnosticText, executableCommand, findExecutable } from '@nia-teams/agent-bridge-core';

// Floor for app-server v2, including MCP elicitation.
const minimum = '0.167.0';
const VERSION_CHECK_TIMEOUT_MS = 12_000;
const exec = promisify(execFile);
const versionLine = /^(?:codex(?:-cli)?\s+)?v?((0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?)$/i;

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
