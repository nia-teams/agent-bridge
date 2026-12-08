import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { executableCommand, findExecutable } from '@nia-teams/agent-bridge-core';

// Minimum version whose session/prompt waits for active subagents before end_turn.
const minimum = '1.5.20';
const exec = promisify(execFile);
const versionLine = /^(?:(?:agy|antigravity(?: cli)?)(?: version)?\s+)?v?((0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?)$/i;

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

export async function findSupportedAgy(explicit?: string): Promise<string> {
  let binary: string;
  try { binary = await findExecutable('agy', explicit); }
  catch (error) { throw versionError(explicit ? `not found at ${explicit}` : 'not found', error); }

  const command = executableCommand(binary, ['--version']);
  let output: string;
  try {
    const { stdout, stderr } = await exec(command.file, command.args, { ...command.options, timeout: 5000, maxBuffer: 64 * 1024 });
    output = `${stdout}\n${stderr}`;
  } catch (error) { throw versionError('unknown; agy --version failed', error); }

  const detected = parseAgyVersion(output);
  if (!detected) throw versionError(`unparseable agy --version output ${JSON.stringify(output.trim().slice(0, 160))}`);
  const [minMajor, minMinor, minPatch] = minimum.split('.').map(Number);
  const order = detected.major - minMajor || detected.minor - minMinor || detected.patch - minPatch;
  if (order < 0 || (order === 0 && detected.prerelease)) throw versionError(detected.version);
  return binary;
}
