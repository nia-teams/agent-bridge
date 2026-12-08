import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { configDirectory } from './credentials.js';
import { pidFilename, processIdentity, readPid, removePid, signalPid, writePid } from './daemon-pid.js';

/** Stop the registered daemon; undefined means no matching daemon was running. */
export async function stopBridgeDaemon(configDir: string): Promise<number | undefined> {
  const dir = await configDirectory(configDir, false).catch((error: Error) => {
    if (error.message !== 'Config directory does not exist') throw error;
    return undefined;
  });
  if (!dir) return undefined;
  const path = join(dir, pidFilename);
  const record = readPid(path);
  if (!record) return undefined;
  const { pid } = record;
  if (pid === process.pid || pid === 1) throw new Error(`Refusing to signal daemon PID ${pid} from this process`);
  // Keep identity verification adjacent to the signal; Node exposes no process handle for kill.
  if (await processIdentity(pid) !== record.identity) {
    removePid(path, record);
    return undefined;
  }
  const signaled = signalPid(pid, 'SIGTERM');
  if (signaled) {
    const deadline = Date.now() + 9000;
    // Releasing the PID file is not the same as exiting. On Windows SIGTERM
    // is forceful and the daemon may not run its cleanup at all.
    while (signalPid(pid, 0)) {
      if (Date.now() >= deadline) throw new Error(`Daemon (pid ${pid}) did not stop within 9 seconds`);
      await delay(50);
    }
  }
  removePid(path, record);
  return signaled ? pid : undefined;
}

export async function bridgeDaemonPid(configDir: string): Promise<number | undefined> {
  const dir = await configDirectory(configDir, false).catch((error: Error) => {
    if (error.message !== 'Config directory does not exist') throw error;
    return undefined;
  });
  if (!dir) return undefined;
  const record = readPid(join(dir, pidFilename));
  if (record && await processIdentity(record.pid) === record.identity) return record.pid;
  return undefined;
}

export async function runBridgeDaemon(configDir: string, run: (signal: AbortSignal) => Promise<void>): Promise<void> {
  const path = join(await configDirectory(configDir, true), pidFilename);
  const identity = await processIdentity(process.pid);
  if (!identity) throw new Error('Cannot register daemon process identity');
  const record = { pid: process.pid, identity, token: randomUUID() };
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
  let registered = false;
  try {
    const previous = readPid(path);
    if (previous) {
      if (await processIdentity(previous.pid) === previous.identity) throw new Error('Bridge daemon is already running');
      removePid(path, previous);
    }
    writePid(path, record);
    registered = true;
    await run(controller.signal);
  } finally {
    try { if (registered) removePid(path, record); }
    finally { process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt); }
  }
}
