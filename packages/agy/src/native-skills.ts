import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { configDirectory, isBridgeSessionId } from '@nia-teams/agent-bridge-core';
import type { BridgeContract } from '@nia-teams/agent-bridge-core';

function geminiDir(sessionId: string) {
  if (!isBridgeSessionId(sessionId)) throw new Error('Invalid Bridge session ID');
  return join('.gemini', `nia-${sessionId}`);
}

// Older conversations already persisted their XML index in the opening prompt.
// Negotiate per worker, not per daemon: a server upgrade can happen between turns.
export function acceptsNativeSkills(stateDir: string, sessionId: string): boolean {
  const dir = geminiDir(sessionId);
  return !existsSync(join(stateDir, 'sessions', sessionId)) || existsSync(join(homedir(), dir, 'config'));
}

export function skillManifest(skills: NonNullable<BridgeContract['nativeSkills']>, cwd: string) {
  if (!Array.isArray(skills?.managed) || !Array.isArray(skills.local)) throw new Error('Invalid native skill lists');
  const entries = [];
  for (const [path, names] of [['/managed-skills', skills.managed], [join(cwd, 'skills'), skills.local]] as const) {
    // AGY interprets an empty include_only as an unrestricted directory scan.
    if (!names.length) continue;
    if (names.some(name => typeof name !== 'string' || !name || name === '.' || name === '..' || /[\/\\\p{Cc}]/u.test(name))) {
      throw new Error('Invalid native skill directory name');
    }
    entries.push({ path, include_only: names });
  }
  return { entries };
}

export async function prepareNativeSkills(stateDir: string, sessionId: string, skills: BridgeContract['nativeSkills'], cwd: string) {
  const dir = geminiDir(sessionId);
  const path = join(homedir(), dir, 'config');
  // Retain the opening conversation's native index if an older server answers
  // during rollout. Its inline replacement cannot be appended on resume.
  const restoring = existsSync(join(stateDir, 'sessions', sessionId));
  if (skills === undefined && (!restoring || !existsSync(join(path, 'skills.json')))) return;
  const configDir = await configDirectory(path, skills !== undefined);
  // CLI directories are relative to HOME and the Gemini directory respectively.
  // Keep the original OAuth file, conversation DBs and usage watcher in place.
  const result = { configDir, args: ['--gemini-dir', dir, '--app-data-dir', '../antigravity-cli'] };
  if (skills === undefined) return result;
  const manifest = skillManifest(skills, cwd);
  const tmp = join(configDir, `.skills.${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, JSON.stringify(manifest) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(tmp, join(configDir, 'skills.json'));
  } finally { await rm(tmp, { force: true }); }
  return result;
}
