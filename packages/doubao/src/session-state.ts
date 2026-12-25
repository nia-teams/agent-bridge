import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { configDirectory, isBridgeSessionId } from '@nia-teams/agent-bridge-core';

export const isDoubaoSessionId = (value: unknown): value is string =>
  typeof value === 'string' && (
    /^(?:work|doubao|headless):\d{12,24}$/.test(value) ||
    /^cli:\S{1,256}$/.test(value)
  );

const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

export async function sessionState(stateDir: string, id: string) {
  if (!isBridgeSessionId(id)) throw new Error('Invalid Bridge session ID');
  const path = join(stateDir, 'sessions');
  const directory = await configDirectory(path, true);
  const target = join(directory, `${id}.json`);
  const checkDirectory = async () => {
    if (await configDirectory(path, false) !== directory) throw new Error('Doubao session directory changed');
    const stat = await lstat(directory);
    if (typeof process.getuid === 'function' && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) {
      throw new Error('Doubao session directory must be private (chmod 700)');
    }
  };
  const checkTarget = async () => {
    const stat = await lstat(target).catch(error => { if (!missing(error)) throw error; });
    if (stat && !stat.isFile()) throw new Error('Doubao session state must be a regular file');
  };
  return {
    async load(): Promise<string | undefined> {
      await checkDirectory();
      await checkTarget();
      const file = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
        .catch(error => { if (!missing(error)) throw error; });
      if (!file) return;
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > 4096) throw new Error('Invalid Doubao session state file');
        const { session_id } = JSON.parse(await file.readFile('utf8'));
        if (!isDoubaoSessionId(session_id)) throw new Error('Invalid saved Doubao session ID');
        return session_id;
      } finally { await file.close(); }
    },
    async save(sessionId: string) {
      if (!isDoubaoSessionId(sessionId)) throw new Error('Invalid Doubao session ID');
      await checkDirectory();
      const temp = join(directory, `.doubao-${randomUUID()}.tmp`);
      await writeFile(temp, `${JSON.stringify({ session_id: sessionId })}\n`, { mode: 0o600, flag: 'wx' });
      try {
        await checkDirectory();
        await checkTarget();
        await rename(temp, target);
      } finally { await rm(temp, { force: true }); }
    },
  };
}
