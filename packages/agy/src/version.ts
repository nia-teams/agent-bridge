import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { diagnosticText, executableCommand, findExecutable } from '@nia-teams/agent-bridge-core';

// Minimum version whose session/prompt waits for active subagents before end_turn.
const minimum = '1.5.20';
const VERSION_CHECK_TIMEOUT_MS = 12_000;
const exec = promisify(execFile);
const versionLine = /^(?:(?:agy|antigravity(?: cli)?)(?: version)?\s+)?v?((0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?)$/i;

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

export function parseAgyVersion(output: string) {
  for (const line of output.split(/\r?\n/)) {
    const match = versionLine.exec(line.trim());
    if (!match) continue;
    const [, version, major, minor, patch, prerelease] = match;
    if (!prerelease?.split('.').some(part => /^0\d+$/.test(part))) {
      return { version, major: Number(major), minor: Number(minor), patch: Number(patch), prerelease: Boolean(prerelease) };
    }
  }
}

function versionError(detected: string, cause?: unknown): Error {
  return new Error(`agy >= ${minimum} is required (detected: ${detected}). Install or upgrade agy:\n` +
    '  curl -fsSL https://antigravity.google/cli/install.sh | bash\n' +
    '  Or run a downloaded installer: bash install.sh --dir ~/.local/bin', { cause });
}

export async function findSupportedAgy(explicit?: string, timeoutMs = VERSION_CHECK_TIMEOUT_MS): Promise<string> {
  let binary: string;
  try { binary = await findExecutable('agy', explicit); }
  catch (error) { throw versionError(explicit ? `not found at ${explicit}` : 'not found', error); }

  const command = executableCommand(binary, ['--version']);
  let output: string;
  try {
    const { stdout, stderr } = await exec(command.file, command.args, { ...command.options, timeout: timeoutMs, maxBuffer: 64 * 1024 });
    output = `${stdout}\n${stderr}`;
  } catch (error) {
    throw versionError(`unknown; agy --version failed (${describeExecFailure(error, timeoutMs)})`, error);
  }

  const detected = parseAgyVersion(output);
  if (!detected) throw versionError(`unparseable agy --version output ${JSON.stringify(output.trim().slice(0, 160))}`);
  const [minMajor, minMinor, minPatch] = minimum.split('.').map(Number);
  const order = detected.major - minMajor || detected.minor - minMinor || detected.patch - minPatch;
  if (order < 0 || (order === 0 && detected.prerelease)) throw versionError(detected.version);
  return binary;
}
