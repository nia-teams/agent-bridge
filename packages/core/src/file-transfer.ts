import { createHash, randomUUID } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { copyFile, link, lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';

export const MAX_ATTACHMENT_BYTES = 1024 ** 3;
const MAX_FETCH_BYTES = 128 * 1024 ** 2;
const HTTP_TIMEOUT_MS = 60_000;
export const ATTACHMENT_TIMEOUT_MS = 600_000;
export const TRANSFER_TIMEOUT_MS = 30 * 60_000;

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

export interface DownloadFileOptions {
  maxBytes?: number;
  timeoutMs?: number;
  overwrite?: boolean;
  onSha256?: (sha256: string) => void;
}

async function commitDownloadedFile(temporary: string, destination: string, overwrite: boolean): Promise<void> {
  if (overwrite) {
    await rename(temporary, destination);
    return;
  }
  try {
    if (process.platform === 'win32') {
      await copyFile(temporary, destination, constants.COPYFILE_EXCL);
    } else {
      await link(temporary, destination);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error('Destination file already exists');
    }
    throw error;
  }
}

export async function downloadFile(
  url: URL,
  path: string,
  signal?: AbortSignal,
  expectedSize?: number,
  fetchImpl?: typeof fetch,
  options?: DownloadFileOptions,
): Promise<number> {
  const maxBytes = options?.maxBytes ?? (expectedSize === undefined ? MAX_ATTACHMENT_BYTES : MAX_FETCH_BYTES);
  const timeoutMs = options?.timeoutMs ?? (expectedSize === undefined ? ATTACHMENT_TIMEOUT_MS : HTTP_TIMEOUT_MS);
  const overwrite = options?.overwrite ?? true;
  const active = transferSignal(timeoutMs, signal);
  if (expectedSize !== undefined && expectedSize > maxBytes) throw new Error('Download exceeds size limit');
  const current = await inspect(path);
  if (current) {
    if (!overwrite) throw new Error('Destination file already exists');
    if (!current.isFile()) throw new Error('Download destination must be a regular file');
  }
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
  const hash = options?.onSha256 ? createHash('sha256') : undefined;
  const limit = new Transform({ transform(chunk: Buffer, _encoding, done) {
    size += chunk.length;
    if (size > maxBytes) return done(new Error('Download exceeds size limit'));
    if (expectedSize !== undefined && size > expectedSize) return done(new Error('Downloaded file size does not match the ticket'));
    hash?.update(chunk);
    done(null, chunk);
  } });
  try {
    await pipeline(Readable.fromWeb(response.body as NodeReadableStream), limit, createWriteStream(temporary, { mode: 0o600, flags: 'wx' }), { signal: active });
    if (expectedSize !== undefined && size !== expectedSize) throw new Error('Downloaded file size does not match the ticket');
    active.throwIfAborted();
    await commitDownloadedFile(temporary, path, overwrite);
    if (hash) options?.onSha256?.(hash.digest('hex'));
    return size;
  } finally { await rm(temporary, { force: true }); }
}

async function hashOpenedFile(handle: FileHandle, maxBytes: number, signal: AbortSignal): Promise<{ bytes: number; sha256: string }> {
  const info = await handle.stat();
  if (!info.isFile()) throw new Error('Local source must be a regular file');
  if (info.size > maxBytes) throw new Error('Upload exceeds size limit');
  const hash = createHash('sha256');
  const chunk = Buffer.allocUnsafe(64 * 1024);
  let bytes = 0;
  for (;;) {
    signal.throwIfAborted();
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, bytes);
    if (!bytesRead) break;
    bytes += bytesRead;
    if (bytes > maxBytes) throw new Error('Upload exceeds size limit');
    hash.update(chunk.subarray(0, bytesRead));
  }
  return { bytes, sha256: hash.digest('hex') };
}

export interface UploadFileResult {
  bytes: number;
  sha256: string;
  path?: string;
}

export async function uploadFile(
  url: URL,
  path: string,
  signal?: AbortSignal,
  options?: { maxBytes?: number; timeoutMs?: number; fetchImpl?: typeof fetch },
): Promise<UploadFileResult> {
  const maxBytes = options?.maxBytes ?? MAX_ATTACHMENT_BYTES;
  const timeoutMs = options?.timeoutMs ?? TRANSFER_TIMEOUT_MS;
  const active = transferSignal(timeoutMs, signal);
  const openFlags = process.platform === 'win32'
    ? constants.O_RDONLY
    : constants.O_RDONLY | constants.O_NONBLOCK;
  let handle: FileHandle;
  try { handle = await open(path, openFlags); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new Error('Local source file not found');
    if (code === 'EISDIR') throw new Error('Local source must be a regular file');
    throw error;
  }
  let closing: Promise<void> | undefined;
  const closeHandle = () => closing ??= handle.close().catch(() => {});
  let bytesSent = 0;
  let stopped = false;
  let stop: ((reason: unknown) => void) | undefined;
  let streamError: Error | undefined;
  const onAbort = () => stop?.(active.reason);
  active.addEventListener('abort', onAbort, { once: true });
  try {
    const digest = await hashOpenedFile(handle, maxBytes, active);
    const body = digest.bytes === 0 ? Buffer.alloc(0) : new ReadableStream<Uint8Array>({
      start(controller) {
        stop = reason => {
          if (stopped) return;
          stopped = true;
          controller.error(reason);
        };
      },
      async pull(controller) {
        active.throwIfAborted();
        const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, digest.bytes - bytesSent));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, bytesSent);
        if (stopped) return;
        active.throwIfAborted();
        if (!bytesRead) {
          streamError = new Error('Local source file changed size during upload');
          throw streamError;
        }
        bytesSent += bytesRead;
        controller.enqueue(chunk.subarray(0, bytesRead));
        if (bytesSent === digest.bytes) {
          stopped = true;
          controller.close();
        }
      },
      cancel() {
        stopped = true;
        void closeHandle();
      },
    }, { highWaterMark: 0 });
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      body,
      duplex: 'half',
      redirect: 'error',
      signal: active,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(digest.bytes),
        'X-Nia-File-Size': String(digest.bytes),
        'X-Nia-File-Sha256': digest.sha256,
      },
    };
    active.throwIfAborted();
    let response: Response;
    try { response = await (options?.fetchImpl ?? fetch)(url, init); }
    catch {
      if (streamError) throw streamError;
      active.throwIfAborted();
      throw new Error('HTTP file upload failed');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (streamError) throw streamError;
      throw new Error(`HTTP file upload failed (${response.status})`);
    }
    if (digest.bytes > 0 && bytesSent !== digest.bytes) {
      await response.body?.cancel().catch(() => {});
      throw new Error('Local source file changed size during upload');
    }
    const payload = await response.json().catch(() => undefined) as { ok?: unknown; bytes?: unknown; sha256?: unknown; path?: unknown } | undefined;
    if (payload?.ok !== true || payload.bytes !== digest.bytes || payload.sha256 !== digest.sha256) {
      throw new Error('HTTP file upload verification failed');
    }
    return {
      bytes: digest.bytes,
      sha256: digest.sha256,
      ...(typeof payload.path === 'string' && payload.path ? { path: payload.path } : {}),
    };
  } finally {
    active.removeEventListener('abort', onAbort);
    stop?.(new Error('Upload closed'));
    await closeHandle();
  }
}
