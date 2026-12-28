import { constants } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { lstat, open, readlink, realpath } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { posix, win32 } from 'node:path';
import { assertAllowedTransferUrl } from './http.js';
import type { WorkspaceErrorCode, WorkspaceRequest, WorkspaceResult } from './types.js';

export type WorkspaceHandler = (request: WorkspaceRequest, signal: AbortSignal) => Promise<WorkspaceResult | undefined>;
const hostPlatform = process.platform;
const windows = hostPlatform === 'win32';
const { isAbsolute, join, sep } = windows ? win32 : posix;
export const liveOriginSupported = windows || hostPlatform === 'linux' || hostPlatform === 'darwin';
export const ORIGIN_DEADLINE_MS = 28_000;
const MAX_ACTIVE = 8;
const MAX_WAITING = 32;
// Darwin opens the canonical path without following symlinks in any component.
// O_NOFOLLOW_ANY already covers the final component and cannot be combined with O_NOFOLLOW (EINVAL).
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;

export function openWorkspaceFlags(platform: NodeJS.Platform = hostPlatform): number {
  if (platform === 'win32') return constants.O_RDONLY;
  // NONBLOCK prevents a concurrent replacement with a FIFO from hanging the worker.
  return constants.O_RDONLY | constants.O_NONBLOCK
    | (platform === 'darwin' ? DARWIN_O_NOFOLLOW_ANY : constants.O_NOFOLLOW);
}
type ErrorCode = WorkspaceErrorCode | 'limit_exceeded';
export class WorkspaceError extends Error { constructor(readonly code: ErrorCode) { super(code); } }

export function originFailure(error: unknown): ErrorCode {
  if (error instanceof WorkspaceError) return error.code;
  switch ((error as NodeJS.ErrnoException | undefined)?.code) {
    case 'ENOTDIR': case 'ENOENT': return 'not_found';
    case 'EACCES': case 'EPERM': case 'ELOOP': return 'forbidden';
    case 'ENAMETOOLONG': return 'invalid_path';
    default: return 'unavailable';
  }
}
function windowsComponent(part: string): boolean {
  // Avoid Win32 aliases for devices, alternate streams and names ending in dots/spaces.
  return !/[<>:"|?*\x00-\x1f]|[. ]$/u.test(part)
    && !/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$/iu.test(part.split('.')[0]!.trimEnd());
}
export function windowsAbsolute(path: string): string | undefined {
  // Keep '..' components for workspaceTarget to walk in order; normalizing them
  // lexically here could skip a link before that component.
  const plain = path.replaceAll('/', '\\').replace(/^\\\\\?\\UNC\\/iu, '\\\\').replace(/^\\\\\?\\(?=[a-z]:\\)/iu, '');
  if (/^[a-z]:\\/iu.test(plain)) return plain;
  const unc = /^\\\\([^\\]+)\\([^\\]+)(?:\\|$)/u.exec(plain);
  if (unc && windowsComponent(unc[1]!) && windowsComponent(unc[2]!)) return plain;
}
/** Return the target suffix if the target is at or below the root. */
function relativeInside(root: string, target: string): string | undefined {
  if (windows) {
    const base = windowsAbsolute(root), path = windowsAbsolute(target);
    if (base === undefined || path === undefined) return;
    root = base; target = path;
  }
  const prefix = root.endsWith(sep) ? root : root + sep;
  const key = (path: string) => windows ? path.toLowerCase() : path;
  if (key(target) === key(root)) return '';
  if (key(target).startsWith(key(prefix))) return target.slice(prefix.length);
}
function validatePath(path: string): string[] {
  const parts = path.split('/');
  if (Buffer.byteLength(path) > 4096 || /[\\\0]/u.test(path) || /^[a-z]:/iu.test(path)
    || parts.some(part => !part || part === '.' || part === '..' || (windows && !windowsComponent(part)))) throw new WorkspaceError('invalid_path');
  return parts;
}

async function workspaceRoot(cwd: string): Promise<string> {
  try {
    const root = await realpath(cwd);
    if ((!windows || windowsAbsolute(root) !== undefined) && (await lstat(root)).isDirectory()) return root;
  } catch { /* Root errors must not be mistaken for a missing requested path. */ }
  throw new WorkspaceError('unavailable');
}

/** Inspect links before following them, including dangling links to locations outside the root. */
async function workspaceTarget(root: string, cwd: string, parts: string[], signal: AbortSignal): Promise<string> {
  let pending = parts;
  const segments: string[] = [];
  let links = 0;
  for (let index = 0; index < pending.length; index++) {
    signal.throwIfAborted();
    const part = pending[index]!;
    if (part === '' || part === '.') continue; // Can occur inside a symlink destination.
    if (part === '..') {
      if (!segments.length) throw new WorkspaceError('forbidden');
      segments.pop(); continue;
    }
    if (windows && !windowsComponent(part)) throw new WorkspaceError('forbidden');
    const candidate = join(root, ...segments, part);
    const info = await lstat(candidate);
    if (!info.isSymbolicLink()) {
      if (index < pending.length - 1 && !info.isDirectory()) throw new WorkspaceError('not_found');
      segments.push(part); continue;
    }
    if (++links > 40) throw new WorkspaceError('forbidden');
    let destination = await readlink(candidate);
    if (isAbsolute(destination)) {
      let relative = relativeInside(root, destination);
      if (relative === undefined) {
        relative = relativeInside(cwd, destination);
        const canonicalCwd = relative === undefined ? undefined : await realpath(cwd).catch(() => undefined);
        if (relative === undefined || canonicalCwd === undefined || relativeInside(root, canonicalCwd) !== '') throw new WorkspaceError('forbidden');
      }
      destination = relative;
      segments.length = 0;
    }
    pending = [...(windows ? destination.split(/[/\\]/u) : destination.split(sep)), ...pending.slice(index + 1)];
    index = -1;
  }
  const target = await realpath(join(root, ...segments));
  if (relativeInside(root, target) === undefined) throw new WorkspaceError('forbidden');
  return target;
}

function sameFile(expected: BigIntStats, actual: BigIntStats): boolean {
  return (expected.isFile() ? actual.isFile() : expected.isDirectory() && actual.isDirectory())
    && expected.dev === actual.dev
    // A zero device ID is possible on Windows; without an inode we cannot verify identity.
    && expected.ino !== 0n && expected.ino === actual.ino;
}

async function openWorkspaceFile(root: string, target: string, candidate: BigIntStats, signal: AbortSignal): Promise<FileHandle> {
  signal.throwIfAborted();
  if (!liveOriginSupported) throw new WorkspaceError('unavailable');
  const file = await open(target, openWorkspaceFlags());
  try {
    if (hostPlatform === 'linux') {
      // O_NOFOLLOW covers the final component only. Check the opened descriptor,
      // not the requested name, before handling metadata or streaming any bytes.
      let openedPath: string;
      try { openedPath = await readlink(`/proc/self/fd/${file.fd}`); }
      catch { throw new WorkspaceError('unavailable'); }
      if (relativeInside(root, openedPath) === undefined) throw new WorkspaceError('forbidden');
      if (openedPath !== target) throw new WorkspaceError('unavailable');
    } else if (windows) {
      // Windows has no O_NOFOLLOW or descriptor path. Check the handle against
      // both observations of the name before returning metadata or reading it.
      const opened = await file.stat({ bigint: true });
      const current = await lstat(target, { bigint: true });
      if (current.isSymbolicLink() || !sameFile(candidate, opened) || !sameFile(opened, current)) {
        throw new WorkspaceError('forbidden');
      }
      const resolved = await realpath(target);
      if (relativeInside(root, resolved) === undefined || relativeInside(target, resolved) !== '') {
        throw new WorkspaceError('forbidden');
      }
    }
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function upload(
  file: FileHandle,
  url: URL,
  size: number,
  mtimeMs: number,
  signal: AbortSignal,
  closeEarly: () => void,
  fetchImpl?: typeof fetch,
  startOffset = 0,
): Promise<void> {
  let bytesSent = 0;
  let stopped = false;
  let stop: ((reason: unknown) => void) | undefined;
  const body = size === 0 ? Buffer.alloc(0) : new ReadableStream<Uint8Array>({
    start(controller) {
      stop = reason => {
        if (stopped) return;
        stopped = true;
        controller.error(reason);
      };
    },
    async pull(controller) {
      signal.throwIfAborted();
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, size - bytesSent));
      const { bytesRead } = await file.read(chunk, 0, chunk.length, startOffset + bytesSent);
      if (stopped) return;
      signal.throwIfAborted();
      if (!bytesRead) throw new Error('File changed size');
      bytesSent += bytesRead;
      controller.enqueue(chunk.subarray(0, bytesRead));
      if (bytesSent === size) { stopped = true; controller.close(); }
    },
    cancel() { stopped = true; closeEarly(); },
  }, { highWaterMark: 0 });
  const init: RequestInit & { duplex: 'half' } = {
    method: 'POST', body, duplex: 'half', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size),
      'X-Nia-File-Size': String(size), 'X-Nia-File-Mtime': String(Math.trunc(mtimeMs)) },
  };
  const abort = () => stop?.(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    const response = await (fetchImpl ?? fetch)(url, init);
    await response.body?.cancel().catch(() => {});
    if (!response.ok || bytesSent !== size) throw new WorkspaceError('unavailable');
  } finally {
    signal.removeEventListener('abort', abort);
    stop?.(new WorkspaceError('unavailable'));
  }
}

/** Let the wire reply on time even if a native filesystem operation is still draining. */
export async function untilAbort<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([task, aborted]); }
  finally { signal.removeEventListener('abort', abort); }
}

/** Bound the active jobs and backlog; do not release an active job until its cleanup completes. */
export function originLimiter() {
  type Waiter = (acquire: boolean) => boolean;
  let active = 0;
  const pending = new Set<Waiter>();
  function release(): void {
    for (const settle of pending) if (settle(true)) return;
    active--;
  }
  return async function run<T>(job: () => Promise<T>, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    if (active < MAX_ACTIVE) active++;
    else {
      if (pending.size >= MAX_WAITING) throw new WorkspaceError('unavailable');
      await new Promise<void>((resolve, reject) => {
        const abort = () => { settle(false); };
        const settle: Waiter = acquire => {
          // Dequeue exactly once before either returning the reservation or rejecting.
          if (!pending.delete(settle)) return false;
          signal.removeEventListener('abort', abort);
          if (acquire && !signal.aborted) { resolve(); return true; }
          reject(signal.reason);
          return false;
        };
        pending.add(settle);
        signal.addEventListener('abort', abort, { once: true });
      });
    }
    try { signal.throwIfAborted(); return await job(); }
    finally { release(); }
  };
}

export interface OriginReadRange {
  offset: number;
  length: number;
}

export async function streamOriginFile(
  file: FileHandle,
  url: URL,
  maxBytes: number,
  signal: AbortSignal,
  closeEarly: () => void,
  fetchImpl?: typeof fetch,
  range?: OriginReadRange,
): Promise<void> {
  const info = await file.stat();
  if (!info.isFile()) throw new WorkspaceError('forbidden');
  if (!Number.isSafeInteger(info.size) || info.size < 0) throw new WorkspaceError('limit_exceeded');
  if (!range) {
    if (info.size > maxBytes) throw new WorkspaceError('limit_exceeded');
    await upload(file, url, info.size, info.mtimeMs, signal, closeEarly, fetchImpl);
    return;
  }
  const { offset, length } = range;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0 || length > maxBytes) {
    throw new WorkspaceError('limit_exceeded');
  }
  const available = Math.max(0, info.size - offset);
  const sliceLength = Math.min(length, available);
  await upload(file, url, sliceLength, info.mtimeMs, signal, closeEarly, fetchImpl, offset);
}

export function workspaceHandler(cwd: string, serverUrl: string, exclude?: (target: string) => Promise<boolean>, fetchImpl?: typeof fetch): WorkspaceHandler {
  const stat = originLimiter(), read = originLimiter();
  // Pin the canonical root at registration; replacing cwd with a symlink cannot move the boundary.
  const rootPath = workspaceRoot(cwd).catch(() => undefined);
  return async (request, connectionSignal) => {
    const { type, requestId } = request;
    const base = { protocolVersion: 3 as const, requestId };
    try {
      const parts = validatePath(request.path);
      const signal = AbortSignal.any([connectionSignal, AbortSignal.timeout(ORIGIN_DEADLINE_MS)]);
      const task = (type === 'workspace.stat' ? stat : read)<WorkspaceResult | undefined>(async () => {
        let url: URL | undefined;
        if (type === 'workspace.read') {
          try { url = assertAllowedTransferUrl(request.uploadUrl, serverUrl, { sameOrigin: true }); }
          catch { throw new WorkspaceError('forbidden'); }
        }
        const root = await rootPath;
        if (root === undefined || relativeInside(root, await workspaceRoot(root)) !== '') throw new WorkspaceError('unavailable');
        const target = await workspaceTarget(root, cwd, parts, signal);
        if (await exclude?.(target)) throw new WorkspaceError('forbidden');
        // Avoid opening an observed device, socket or pipe.
        const candidate = await lstat(target, { bigint: true });
        if (!candidate.isFile() && !candidate.isDirectory()) throw new WorkspaceError('forbidden');
        if (windows && candidate.isDirectory()) {
          // A read-only file handle is not available for directories on Windows.
          if (type === 'workspace.read') throw new WorkspaceError('forbidden');
          signal.throwIfAborted();
          const info = await lstat(target, { bigint: true });
          if (!sameFile(candidate, info)) throw new WorkspaceError('forbidden');
          const resolved = await realpath(target);
          if (relativeInside(root, resolved) === undefined || relativeInside(target, resolved) !== '' || await exclude?.(resolved)) {
            throw new WorkspaceError('forbidden');
          }
          signal.throwIfAborted();
          return { ...base, type: 'workspace.stat.result', ok: true, isFile: false, size: 0, modifiedAt: Math.trunc(Number(info.mtimeMs)) };
        }
        const file = await openWorkspaceFile(root, target, candidate, signal);
        // Node defers the actual close until any native read has returned.
        let closing: Promise<void> | undefined;
        const close = () => closing ??= file.close();
        const closeEarly = () => { void close().catch(() => {}); };
        signal.addEventListener('abort', closeEarly, { once: true });
        try {
          signal.throwIfAborted();
          if (type === 'workspace.stat') {
            const info = await file.stat();
            const isFile = info.isFile();
            if (!isFile && !info.isDirectory()) throw new WorkspaceError('forbidden');
            signal.throwIfAborted();
            return { ...base, type: 'workspace.stat.result', ok: true, isFile, size: isFile ? info.size : 0, modifiedAt: Math.trunc(info.mtimeMs) };
          }
          const hasRange = request.offset !== undefined || request.length !== undefined;
          let range: OriginReadRange | undefined;
          if (hasRange) {
            if (request.offset === undefined || request.length === undefined) throw new WorkspaceError('unavailable');
            range = { offset: request.offset, length: request.length };
          }
          await streamOriginFile(file, url!, request.maxBytes, signal, closeEarly, fetchImpl, range);
        } finally {
          signal.removeEventListener('abort', closeEarly);
          await close();
        }
      }, signal);
      return await untilAbort(task, signal);
    } catch (error) {
      const errorCode = originFailure(error);
      return type === 'workspace.stat'
        ? { ...base, type: 'workspace.stat.result', ok: false, errorCode: errorCode === 'limit_exceeded' ? 'unavailable' : errorCode }
        : { ...base, type: 'workspace.read.result', ok: false, errorCode };
    }
  };
}
