import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { executableCommand, findExecutable } from '@nia-teams/agent-bridge-core';

// Floor for app-server v2, including MCP elicitation.
const minimum = '0.167.0';
const exec = promisify(execFile);
const versionLine = /^(?:codex(?:-cli)?\s+)?v?((0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?)$/i;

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

export async function findSupportedCodex(explicit?: string) {
  let binary: string;
  try { binary = await findExecutable('codex', explicit); }
  catch (error) { throw versionError('not found', error); }
  const command = executableCommand(binary, ['--version']);
  let output: string;
  try {
    const { stdout, stderr } = await exec(command.file, command.args, { ...command.options, timeout: 5000, maxBuffer: 64 * 1024 });
    output = `${stdout}\n${stderr}`;
  } catch (error) { throw versionError('codex --version failed', error); }
  const detected = parseCodexVersion(output);
  if (!detected) throw versionError('unparseable codex --version output');
  const [major, minor, patch] = detected.numbers;
  const [minMajor, minMinor, minPatch] = minimum.split('.').map(Number);
  const order = major - minMajor || minor - minMinor || patch - minPatch;
  if (order < 0 || (order === 0 && detected.prerelease)) throw versionError(detected.version);
  return binary;
}
