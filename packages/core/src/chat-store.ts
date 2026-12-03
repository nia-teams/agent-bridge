import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rmdir, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { applyPatch, jsonObject, matches, nonempty, unsigned, validPaths } from './chat-patch.js';
import { downloadFile, inspect, safeName } from './file-transfer.js';
import { assertAllowedTransferUrl } from './http.js';
import { MAX_FRAME_BYTES } from './rpc-frame.js';
import type { ChatErrorCode, ChatMessage, ChatRequest, ChatResult } from './types.js';
import { ORIGIN_DEADLINE_MS, originFailure, originLimiter, streamOriginFile, untilAbort } from './workspace.js';

const MAX_LOG_LINE_BYTES = MAX_FRAME_BYTES * 2;
const TEMP_NAME = /^\.nia-[a-f\d-]{36}\.tmp$/iu;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const NONBLOCK = constants.O_NONBLOCK ?? 0;
export function isChatRequestType(type: unknown): type is ChatRequest['type'] {
  return type === 'chat.list_messages' || type === 'chat.get_message' || type === 'chat.append_message'
    || type === 'chat.update_message' || type === 'chat.read_attachment';
}
class ChatStoreError extends Error { constructor(readonly code: ChatErrorCode) { super(code); } }
class LogRollbackError extends ChatStoreError { constructor() { super('unavailable'); } }
function requireValue(valid: unknown, code: ChatErrorCode = 'invalid_request'): asserts valid {
  if (!valid) throw new ChatStoreError(code);
}
// Lowercase prevents distinct IDs from aliasing on case-insensitive filesystems.
function pathId(value: unknown): asserts value is string {
  requireValue(typeof value === 'string' && /^[a-z0-9_-]{1,128}$/u.test(value), 'invalid_path');
  filename(value);
}
function filename(value: unknown): string {
  requireValue(typeof value === 'string', 'invalid_path');
  try {
    const name = safeName(value);
    if (TEMP_NAME.test(name)) throw new Error();
    return name;
  } catch { throw new ChatStoreError('invalid_path'); }
}
function privateMode(info: { uid: number; mode: number }): boolean {
  return !process.getuid || (info.uid === process.getuid() && (info.mode & 0o077) === 0);
}
async function directory(path: string, create: boolean, created?: string[]): Promise<string> {
  if (create) {
    try { await mkdir(path, { mode: 0o700 }); created?.push(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  const info = await lstat(path);
  requireValue(info.isDirectory() && privateMode(info), 'forbidden');
  return path;
}
async function privateFile(path: string, flags: number): Promise<FileHandle> {
  const candidate = await inspect(path);
  const allowed = (info: NonNullable<typeof candidate>) => info.isFile() && info.nlink === 1 && privateMode(info);
  requireValue(!candidate || allowed(candidate), 'forbidden');
  const file = await open(path, flags | NOFOLLOW | NONBLOCK, 0o600);
  try {
    const info = await file.stat();
    requireValue(allowed(info) && (!candidate || (candidate.dev === info.dev && candidate.ino === info.ino)), 'forbidden');
    requireValue(await realpath(path) === path, 'forbidden');
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}
type AppendRequest = Extract<ChatRequest, { type: 'chat.append_message' }>;
interface DownloadPlan { attachmentId: string; name: string; url: URL }
type PreparedRequest = Exclude<ChatRequest, AppendRequest> | (Omit<AppendRequest, 'attachmentDownloads'> & { attachmentDownloads: DownloadPlan[] });
function parseRequest(value: Record<string, unknown>, serverUrl: string): PreparedRequest {
  pathId(value.groupChatId);
  switch (value.type) {
    case 'chat.list_messages':
      requireValue((value.before === undefined || nonempty(value.before)) && (value.through === undefined || nonempty(value.through))
        && (value.limit === undefined || (unsigned(value.limit) && value.limit >= 1 && value.limit <= 100)));
      break;
    case 'chat.get_message':
      requireValue((value.messageId === undefined || nonempty(value.messageId)) && (value.publishKey === undefined || nonempty(value.publishKey))
        && (value.messageId !== undefined || value.publishKey !== undefined));
      break;
    case 'chat.append_message': {
      const downloads = value.attachmentDownloads === undefined ? [] : value.attachmentDownloads;
      requireValue(jsonObject(value.message) && nonempty(value.message.id) && (value.publishKey === undefined || nonempty(value.publishKey))
        && Array.isArray(downloads) && downloads.length <= 32);
      const ids = new Set<string>();
      const attachmentDownloads = downloads.map((descriptor: unknown): DownloadPlan => {
        requireValue(jsonObject(descriptor) && nonempty(descriptor.downloadUrl));
        const { attachmentId } = descriptor;
        pathId(attachmentId);
        requireValue(!ids.has(attachmentId));
        ids.add(attachmentId);
        const name = filename(descriptor.filename);
        let url: URL;
        try { url = assertAllowedTransferUrl(descriptor.downloadUrl, serverUrl); }
        catch { throw new ChatStoreError('forbidden'); }
        return { attachmentId, name, url };
      });
      return { ...(value as unknown as AppendRequest), attachmentDownloads };
    }
    case 'chat.update_message':
      requireValue(nonempty(value.messageId) && validPaths(value.patch, true) && (value.if === undefined || validPaths(value.if, false)));
      break;
    case 'chat.read_attachment':
      pathId(value.attachmentId);
      requireValue(nonempty(value.uploadUrl) && unsigned(value.maxBytes));
      break;
  }
  return value as unknown as PreparedRequest;
}

type LogRecord = { op: 'append'; seq: number; message: ChatMessage }
  | { op: 'patch'; id: string; patch: Record<string, unknown>; updatedAt: string };
interface Index { messages: ChatMessage[]; ids: Map<string, number>; keys: Map<string, number> }
interface Group { tail?: Promise<unknown>; index?: Index; unavailable?: boolean }
async function withGroup<T>(state: Group, run: () => Promise<T>): Promise<T> {
  const task = (state.tail ?? Promise.resolve()).catch(() => {}).then(() => {
    requireValue(!state.unavailable, 'unavailable');
    return run();
  });
  state.tail = task;
  try { return await task; }
  finally { if (state.tail === task) state.tail = undefined; }
}

class AttachmentWrites {
  readonly files: string[] = [];
  readonly directories: string[] = [];
  async rollback(): Promise<void> {
    const remove = async (paths: string[], operation: (path: string) => Promise<void>) => {
      let failed = false;
      for (const path of paths.reverse()) {
        try { await operation(path); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failed = true; }
      }
      return failed;
    };
    const filesFailed = await remove(this.files, unlink);
    const directoriesFailed = await remove(this.directories, rmdir);
    requireValue(!filesFailed && !directoriesFailed, 'unavailable');
  }
}

function add(index: Index, message: ChatMessage): void {
  index.messages.push(message);
  index.ids.set(message.id, message.seq);
  if (message.publishKey !== undefined) index.keys.set(message.publishKey, message.seq);
}
function latest(index: Index): number { return index.messages.length; }
function at(index: Index, seq?: number): ChatMessage | undefined {
  return seq === undefined ? undefined : index.messages[seq - 1];
}
function fromLog(index: Index, entry: unknown): void {
  // A well-formed JSON record with invalid semantics indicates damage, even at the tail.
  requireValue(jsonObject(entry), 'unavailable');
  if (entry.op === 'append') {
    requireValue(entry.seq === latest(index) + 1 && jsonObject(entry.message) && nonempty(entry.message.id)
      && !index.ids.has(entry.message.id) && (entry.message.publishKey === undefined
        || (nonempty(entry.message.publishKey) && !index.keys.has(entry.message.publishKey))), 'unavailable');
    add(index, { ...entry.message, id: entry.message.id, seq: entry.seq });
  } else {
    requireValue(entry.op === 'patch' && nonempty(entry.id) && validPaths(entry.patch, true) && nonempty(entry.updatedAt), 'unavailable');
    const existing = at(index, index.ids.get(entry.id));
    const next = existing && applyPatch(existing, entry.patch);
    requireValue(next, 'unavailable');
    index.messages[next.seq - 1] = next;
  }
}
async function loadIndex(file: FileHandle): Promise<Index> {
  const index: Index = { messages: [], ids: new Map(), keys: new Map() };
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const chunk = Buffer.alloc(64 * 1024);
  let position = 0, lineLength = 0, lineStart = 0;
  let pieces: Buffer[] = [];
  let pending: { data: Buffer | undefined; start: number } | undefined;
  const decode = (data: Buffer | undefined): unknown => {
    if (!data) throw new SyntaxError('Oversized log line');
    const text = decoder.decode(data);
    return JSON.parse(text) as unknown;
  };
  for (;;) {
    const { bytesRead } = await file.read(chunk, 0, chunk.length, position);
    if (!bytesRead) break;
    for (let offset = 0; offset < bytesRead;) {
      // Any bytes after a complete record make it an interior record.
      if (pending) { fromLog(index, decode(pending.data)); pending = undefined; }
      const newline = chunk.indexOf(0x0a, offset);
      const complete = newline !== -1 && newline < bytesRead;
      const end = complete ? newline : bytesRead;
      lineLength += end - offset;
      if (lineLength <= MAX_LOG_LINE_BYTES) pieces.push(Buffer.from(chunk.subarray(offset, end)));
      if (!complete) break;
      pending = { data: lineLength <= MAX_LOG_LINE_BYTES ? Buffer.concat(pieces) : undefined, start: lineStart };
      offset = end + 1;
      lineStart = position + offset;
      lineLength = 0;
      pieces = [];
    }
    position += bytesRead;
  }
  let truncateAt: number | undefined;
  if (pending) {
    let value: unknown;
    try { value = decode(pending.data); }
    catch { truncateAt = pending.start; }
    if (truncateAt === undefined) fromLog(index, value);
  } else if (lineLength) truncateAt = lineStart;
  if (truncateAt !== undefined) { await file.truncate(truncateAt); await file.sync(); }
  return index;
}
// Reserve room for the WS result envelope (including the validated requestId).
const MESSAGE_BUDGET = MAX_FRAME_BYTES - 4096;
function messageSize(message: ChatMessage): number { return Buffer.byteLength(JSON.stringify(message)); }
async function appendRecord(path: string, entry: LogRecord): Promise<void> {
  const line = JSON.stringify(entry) + '\n';
  requireValue(Buffer.byteLength(line) <= MAX_LOG_LINE_BYTES, 'limit_exceeded');
  const file = await privateFile(path, constants.O_WRONLY | constants.O_APPEND);
  try {
    const { size } = await file.stat();
    try { await file.writeFile(line, 'utf8'); await file.sync(); }
    catch (error) {
      // Restore the pre-append boundary before removing any files referenced by this record.
      try { await file.truncate(size); await file.sync(); }
      catch { throw new LogRollbackError(); }
      throw error;
    }
  } finally { await file.close().catch(() => { /* fsync determines the commit outcome. */ }); }
}

/** One bridge process owns a store; the log is authoritative and the indices are disposable. */
export class ChatStore {
  private rootPath?: Promise<string>;
  private readonly groups = new Map<string, Group>();
  private readonly run = originLimiter();
  constructor(private readonly configuredDir: string, private readonly serverUrl: string) {
    this.configuredDir = resolve(configuredDir);
  }
  initialize(): Promise<string> {
    return this.rootPath ??= (async () => {
      await mkdir(dirname(this.configuredDir), { recursive: true, mode: 0o700 });
      await directory(this.configuredDir, true);
      return realpath(this.configuredDir);
    })().catch(() => { this.rootPath = undefined; throw new Error('Chat store must be an accessible, private directory'); });
  }
  async excludesWorkspaceTarget(path: string): Promise<boolean> {
    const root = await this.initialize();
    const comparable = (name: string) => process.platform === 'linux' ? name : name.toLowerCase();
    const fromRoot = relative(comparable(root), comparable(path));
    return fromRoot === '' || (!fromRoot.startsWith('..' + sep) && fromRoot !== '..' && !fromRoot.startsWith(sep));
  }
  private async groupPath(id: string, create: boolean): Promise<string> {
    const root = await this.initialize();
    await directory(root, false);
    requireValue(await realpath(root) === root, 'forbidden');
    return directory(join(root, id), create);
  }
  private group(id: string): Group {
    let state = this.groups.get(id);
    if (!state) { state = {}; this.groups.set(id, state); }
    return state;
  }
  private async attachmentDirectory(groupPath: string, attachmentId: string, created?: string[]): Promise<string> {
    const create = created !== undefined;
    const root = await directory(join(groupPath, 'attachments'), create, created);
    return directory(join(root, attachmentId), create, created);
  }
  async localAttachment(groupChatId: string, attachmentId: string, name: string): Promise<string | undefined> {
    try {
      pathId(groupChatId); pathId(attachmentId);
      const safe = filename(name);
      return await withGroup(this.group(groupChatId), async () => {
        const dir = await this.attachmentDirectory(await this.groupPath(groupChatId, false), attachmentId);
        const path = join(dir, safe);
        const file = await privateFile(path, constants.O_RDONLY);
        await file.close();
        return path;
      });
    } catch { return undefined; }
  }
  private async transferAttachment(state: Group, request: Extract<ChatRequest, { type: 'chat.read_attachment' }>, signal: AbortSignal): Promise<void> {
    let url: URL;
    try { url = assertAllowedTransferUrl(request.uploadUrl, this.serverUrl, { sameOrigin: true }); }
    catch { throw new ChatStoreError('forbidden'); }
    const file = await withGroup(state, async () => {
      signal.throwIfAborted();
      const path = await this.groupPath(request.groupChatId, false);
      const dir = await this.attachmentDirectory(path, request.attachmentId);
      const names = (await readdir(dir)).filter(name => !TEMP_NAME.test(name));
      requireValue(names.length > 0, 'not_found');
      requireValue(names.length === 1 && filename(names[0]) === names[0], 'forbidden');
      signal.throwIfAborted();
      return privateFile(join(dir, names[0]!), constants.O_RDONLY);
    });
    let closed: Promise<void> | undefined;
    const close = () => closed ??= file.close();
    const closeEarly = () => { void close().catch(() => {}); };
    signal.addEventListener('abort', closeEarly, { once: true });
    try { signal.throwIfAborted(); await streamOriginFile(file, url, request.maxBytes, signal, closeEarly); }
    finally { signal.removeEventListener('abort', closeEarly); await close(); }
  }
  private async downloadAttachments(groupPath: string, plans: DownloadPlan[], writes: AttachmentWrites, signal: AbortSignal): Promise<void> {
    for (const { attachmentId, name, url } of plans) {
      signal.throwIfAborted();
      const dir = await this.attachmentDirectory(groupPath, attachmentId, writes.directories);
      const names = (await readdir(dir)).filter(value => !TEMP_NAME.test(value));
      const path = join(dir, name);
      if (names.length) {
        requireValue(names.length === 1 && names[0] === name, 'conflict');
        const file = await privateFile(path, constants.O_RDONLY);
        await file.close();
      } else {
        // Track the previously absent path before downloading, including failures after rename.
        writes.files.push(path);
        await downloadFile(url, path, signal);
      }
    }
  }
  async handle(value: Record<string, unknown>, connection: AbortSignal): Promise<ChatResult | undefined> {
    const requestId = value.requestId as string;
    const failureType = `${value.type as ChatRequest['type']}.result` as const;
    try {
      const request = parseRequest(value, this.serverUrl);
      const signal = AbortSignal.any([connection, AbortSignal.timeout(ORIGIN_DEADLINE_MS)]);
      const task = this.run(async () => {
        const state = this.group(request.groupChatId);
        if (request.type === 'chat.read_attachment') return this.transferAttachment(state, request, signal).then(() => undefined);
        return this.indexRequest(state, request, signal);
      }, signal);
      return await untilAbort(task, signal);
    } catch (error) {
      return { type: failureType, protocolVersion: 3, requestId, ok: false,
        errorCode: error instanceof ChatStoreError ? error.code : originFailure(error) };
    }
  }
  private async indexRequest(state: Group, request: Exclude<PreparedRequest, { type: 'chat.read_attachment' }>, signal: AbortSignal): Promise<ChatResult> {
    const base = { protocolVersion: 3 as const, requestId: request.requestId, ok: true as const };
    const perform = async (snapshot?: Index): Promise<ChatResult> => {
      signal.throwIfAborted();
      const path = await this.groupPath(request.groupChatId, true);
      const log = join(path, 'messages.jsonl');
      requireValue(!state.unavailable, 'unavailable');
      let index = snapshot ?? state.index;
      if (!index) {
        const file = await privateFile(log, constants.O_RDWR | constants.O_CREAT);
        try { index = await loadIndex(file); }
        finally { await file.close(); }
        state.index = index;
      }
      signal.throwIfAborted();
      const persist = async (entry: LogRecord) => {
        try { await appendRecord(log, entry); }
        catch (error) {
          state.index = undefined;
          if (error instanceof LogRollbackError) state.unavailable = true;
          throw error;
        }
      };
      switch (request.type) {
        case 'chat.list_messages': {
          const endFor = (cursor: string | undefined, exclusive: boolean): number => {
            if (cursor === undefined) return latest(index);
            const seq = index.ids.get(cursor);
            requireValue(seq !== undefined, 'not_found');
            return seq - Number(exclusive);
          };
          const end = Math.min(endFor(request.before, true), endFor(request.through, false));
          const earliest = Math.max(0, end - (request.limit ?? 50));
          let start = end, bytes = 0;
          while (start > earliest) {
            bytes += messageSize(index.messages[start - 1]!) + 1;
            if (bytes > MESSAGE_BUDGET) {
              requireValue(start < end, 'limit_exceeded');
              break;
            }
            start--;
          }
          return { ...base, type: 'chat.list_messages.result', messages: index.messages.slice(start, end), hasMoreMessages: start > 0, latestSeq: latest(index) };
        }
        case 'chat.get_message': {
          const idSeq = request.messageId === undefined ? undefined : index.ids.get(request.messageId);
          const keySeq = request.publishKey === undefined ? undefined : index.keys.get(request.publishKey);
          const seq = request.messageId !== undefined && request.publishKey !== undefined ? (idSeq === keySeq ? idSeq : undefined) : idSeq ?? keySeq;
          return { ...base, type: 'chat.get_message.result', message: at(index, seq) ?? null };
        }
        case 'chat.append_message': {
          const existing = at(index, request.publishKey === undefined ? undefined : index.keys.get(request.publishKey));
          if (existing) return { ...base, type: 'chat.append_message.result', status: 'replay', message: existing, seq: existing.seq };
          requireValue(!index.ids.has(request.message.id), 'conflict');
          const seq = latest(index) + 1;
          const message: ChatMessage = { ...request.message, seq };
          delete message.publishKey;
          if (request.publishKey !== undefined) message.publishKey = request.publishKey;
          requireValue(messageSize(message) + 1 <= MESSAGE_BUDGET, 'limit_exceeded');
          const writes = new AttachmentWrites();
          try {
            if (request.attachmentDownloads.length) await this.downloadAttachments(path, request.attachmentDownloads, writes, signal);
            signal.throwIfAborted();
            await persist({ op: 'append', seq, message });
          } catch (error) {
            try { await writes.rollback(); }
            catch (failure) { state.unavailable = true; throw failure; }
            throw error;
          }
          add(index, message);
          return { ...base, type: 'chat.append_message.result', status: 'appended', message, seq };
        }
        case 'chat.update_message': {
          const existing = at(index, index.ids.get(request.messageId));
          requireValue(existing, 'not_found');
          requireValue(request.if === undefined || matches(existing, request.if), 'conflict');
          const message = applyPatch(existing, request.patch);
          requireValue(message);
          requireValue(messageSize(message) + 1 <= MESSAGE_BUDGET, 'limit_exceeded');
          await persist({ op: 'patch', id: message.id, patch: request.patch, updatedAt: new Date().toISOString() });
          index.messages[message.seq - 1] = message;
          return { ...base, type: 'chat.update_message.result', message };
        }
      }
    };
    // Reads can use a committed snapshot while a download is in progress. First access is serialized too.
    if (state.index && (request.type === 'chat.get_message' || request.type === 'chat.list_messages')) return perform(state.index);
    return withGroup(state, perform);
  }
}
