import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';

const MAX_ATTACHMENT_BYTES = 1024 ** 3;
const MAX_FETCH_BYTES = 128 * 1024 ** 2;
const HTTP_TIMEOUT_MS = 60_000;
export const ATTACHMENT_TIMEOUT_MS = 600_000;

export function safeName(name: string): string {
  if (!name || name === '.' || name === '..' || /[/\\\x00-\x1f\x7f]/u.test(name)) throw new Error('Unsafe file name');
  const sanitized = name.replace(/[<>:"|?*]/gu, '_').replace(/[. ]+$/u, '');
  if (!sanitized || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(sanitized) || Buffer.byteLength(sanitized) > 240) throw new Error('Unsafe file name');
  return sanitized;
}
export async function inspect(path: string) {
  try { return await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}
export async function privateDirectory(base: string, ...parts: string[]): Promise<string> {
  for (const part of parts) {
    base = join(base, part);
    try { await mkdir(base, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const info = await lstat(base);
    if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) {
      throw new Error('File staging directory must be private and cannot be a symbolic link');
    }
  }
  return base;
}
export function transferSignal(timeout: number, signal?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(timeout);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}
export async function downloadFile(url: URL, path: string, signal?: AbortSignal, expectedSize?: number, fetchImpl?: typeof fetch): Promise<number> {
  const maxBytes = expectedSize === undefined ? MAX_ATTACHMENT_BYTES : MAX_FETCH_BYTES;
  const active = transferSignal(expectedSize === undefined ? ATTACHMENT_TIMEOUT_MS : HTTP_TIMEOUT_MS, signal);
  if (expectedSize !== undefined && expectedSize > maxBytes) throw new Error('Download exceeds size limit');
  const current = await inspect(path);
  if (current && !current.isFile()) throw new Error('Download destination must be a regular file');
  let response: Response;
  try { response = await (fetchImpl ?? fetch)(url, { redirect: 'error', signal: active }); }
  catch { throw new Error('HTTP file download failed'); }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`HTTP file download failed (${response.status})`);
  }
  const length = response.headers.get('content-length');
  if (length !== null && Number(length) > maxBytes) {
    await response.body.cancel();
    throw new Error('Download exceeds size limit');
  }
  const temporary = join(dirname(path), `.nia-${randomUUID()}.tmp`);
  let size = 0;
  const limit = new Transform({ transform(chunk: Buffer, _encoding, done) {
    size += chunk.length;
    if (size > maxBytes) return done(new Error('Download exceeds size limit'));
    if (expectedSize !== undefined && size > expectedSize) return done(new Error('Downloaded file size does not match the ticket'));
    done(null, chunk);
  } });
  try {
    await pipeline(Readable.fromWeb(response.body as NodeReadableStream), limit, createWriteStream(temporary, { mode: 0o600, flags: 'wx' }), { signal: active });
    if (expectedSize !== undefined && size !== expectedSize) throw new Error('Downloaded file size does not match the ticket');
    active.throwIfAborted();
    await rename(temporary, path);
    return size;
  } finally { await rm(temporary, { force: true }); }
}
