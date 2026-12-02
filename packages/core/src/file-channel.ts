import { createHash, randomUUID } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';
import mime from 'mime';
import { configDirectory } from './credentials.js';
import { resolveThreadPrompt } from './format.js';
import type { BridgeToolDefinition, RpcMethod, ThreadAttachment, ThreadMessage } from './types.js';

const MAX_ATTACHMENT_BYTES = 1024 ** 3;
const MAX_FETCH_BYTES = 128 * 1024 ** 2;
const HTTP_TIMEOUT_MS = 60_000;
const ATTACHMENT_TIMEOUT_MS = 600_000;
interface FileBridge {
  credentials: { serverUrl: string };
  rpc(method: RpcMethod, params: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>>;
}
interface UploadedFile { url: string; name: string; mimeType: string; size: number }

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function byteCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function safeName(name: string): string {
  if (!name || name === '.' || name === '..' || /[/\\\x00-\x1f\x7f]/u.test(name)) throw new Error('Unsafe file name');
  const sanitized = name.replace(/[<>:"|?*]/gu, '_').replace(/[. ]+$/u, '');
  if (!sanitized || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(sanitized) || Buffer.byteLength(sanitized) > 240) throw new Error('Unsafe file name');
  return sanitized;
}
function identifier(value: string): string {
  if (!/^[a-z\d_-]{1,128}$/iu.test(value)) throw new Error('Invalid file staging identifier');
  return value;
}
async function inspect(path: string) {
  try { return await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}
async function privateDirectory(base: string, ...parts: string[]): Promise<string> {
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
function transferSignal(timeout: number, signal?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(timeout);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}
const ticketQuery = /[?&]ticket=[^&#]+/u;
function attachmentUrl(attachment: ThreadAttachment): string | undefined {
  if (attachment.downloadUrl) return attachment.downloadUrl;
  if (!attachment.url) return;
  if (/^https?:\/\//iu.test(attachment.url) || ticketQuery.test(attachment.url)) return attachment.url;
}
export function hasDownloadableAttachments(frame: ThreadMessage): boolean {
  return frame.messages.some(message => message.attachments?.some(attachmentUrl));
}
function localFile(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !/^(?:https?:\/\/|\/api\/|\/\/)/iu.test(value);
}

/** Send at most the validated size, even if the opened file grows during the POST. */
async function* multipartFile(file: FileHandle, size: number, head: Buffer, tail: Buffer, signal: AbortSignal) {
  yield head;
  for (let offset = 0; offset < size;) {
    signal.throwIfAborted();
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, size - offset));
    const { bytesRead } = await file.read(chunk, 0, chunk.length, offset);
    if (!bytesRead) throw new Error('Upload source was truncated');
    offset += bytesRead;
    yield chunk.subarray(0, bytesRead);
  }
  signal.throwIfAborted();
  if ((await file.stat()).size !== size) throw new Error('Upload source changed size');
  yield tail;
}

/** Present local paths on the existing tools while keeping the RPC arguments canonical. */
export function fileChannelTool(tool: BridgeToolDefinition): BridgeToolDefinition {
  const properties = tool.inputSchema.properties;
  if (!record(properties)) return tool;
  if (tool.name === 'fetch_file' && record(properties.to)) {
    return { ...tool, inputSchema: { ...tool.inputSchema, properties: { ...properties, to: {
      ...properties.to, description: 'Local destination path. Relative paths resolve in this session’s staging directory; ~/ resolves in your home directory. Existing files are overwritten.',
    } } } };
  }
  if (tool.name !== 'send_message' || !record(properties.attachments) || !record(properties.attachments.items)) return tool;
  const attachments = properties.attachments;
  return { ...tool, inputSchema: { ...tool.inputSchema, properties: { ...properties, attachments: {
    ...attachments,
    description: 'Files to publish with this message. Pass local paths as strings or as {path, name?}.',
    items: { anyOf: [
      { type: 'string', minLength: 1 },
      { type: 'object', properties: { path: { type: 'string', minLength: 1 }, name: { type: 'string' } }, required: ['path'], additionalProperties: false },
      attachments.items,
    ] },
  } } } };
}

/** Host-only file staging and materialization of collaboration tool inputs/results. */
export class FileChannel {
  constructor(private readonly bridge: FileBridge, private readonly configDir: string, private readonly cwd = process.cwd()) {}

  private async sessionDirectory(sessionId: string, ...parts: string[]): Promise<string> {
    return privateDirectory(await configDirectory(this.configDir, true), 'files', identifier(sessionId), ...parts);
  }

  private url(input: string): URL {
    const origin = new URL(this.bridge.credentials.serverUrl).origin;
    let url: URL;
    try { url = new URL(input, origin); } catch { throw new Error('Invalid file transfer URL'); }
    if (url.username || url.password || url.hash || (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.origin === origin))) {
      throw new Error('Invalid file transfer URL');
    }
    // URLs are issued by the authenticated server. Do not follow redirects or attach bridge credentials.
    return url;
  }

  private async download(url: URL, path: string, signal?: AbortSignal, expectedSize?: number): Promise<number> {
    const maxBytes = expectedSize === undefined ? MAX_ATTACHMENT_BYTES : MAX_FETCH_BYTES;
    const active = transferSignal(expectedSize === undefined ? ATTACHMENT_TIMEOUT_MS : HTTP_TIMEOUT_MS, signal);
    if (expectedSize !== undefined && expectedSize > maxBytes) throw new Error('Download exceeds size limit');
    const current = await inspect(path);
    if (current && !current.isFile()) throw new Error('Download destination must be a regular file');
    let response: Response;
    try { response = await fetch(url, { redirect: 'error', signal: active }); }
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

  async batchPrompt(frames: readonly ThreadMessage[], signal?: AbortSignal): Promise<string> {
    const prompts: string[] = [];
    for (const frame of frames) prompts.push(hasDownloadableAttachments(frame) ? await this.prompt(frame, signal) : resolveThreadPrompt(frame));
    signal?.throwIfAborted();
    return prompts.join('\n\n');
  }

  async prompt(frame: ThreadMessage, signal?: AbortSignal): Promise<string> {
    const details: string[] = [];
    let prompt = resolveThreadPrompt(frame);
    for (const message of frame.messages) {
      for (const attachment of message.attachments ?? []) {
        signal?.throwIfAborted();
        const input = attachmentUrl(attachment);
        if (!input) continue;
        for (const url of [attachment.downloadUrl, attachment.url && ticketQuery.test(attachment.url) ? attachment.url : undefined]) {
          if (url && prompt.includes(url)) prompt = prompt.replaceAll(url, '[attachment link]');
        }
        const label = `Attachment ${JSON.stringify(attachment.name)} [message ${JSON.stringify(message.id)}] (${attachment.mimeType}, ${attachment.size} bytes)`;
        try {
          const name = safeName(attachment.name);
          const url = this.url(input);
          const key = createHash('sha256').update(JSON.stringify([url.href, attachment.name])).digest('hex');
          const path = join(await this.sessionDirectory(frame.sessionId, 'attachments', key), name);
          const existing = await inspect(path);
          if (!existing || !existing.isFile() || (process.getuid && (existing.uid !== process.getuid() || (existing.mode & 0o077) !== 0))) {
            await this.download(url, path, signal);
          }
          details.push(`${label}\nLocal path: ${path}`);
        } catch {
          signal?.throwIfAborted();
          details.push(`${label}\nLocal download unavailable.`);
        }
      }
    }
    return [prompt, ...details].join('\n\n');
  }

  async uploadLocalFile(sessionId: string, localPath: string, signal?: AbortSignal): Promise<UploadedFile> {
    signal?.throwIfAborted();
    const path = this.localPath(localPath, this.cwd);
    // Nonblocking open lets fstat reject FIFOs without waiting for a writer.
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => undefined);
    if (!file) throw new Error('Upload source must be an existing regular file');
    try {
      const info = await file.stat();
      if (!info.isFile()) throw new Error('Upload source must be an existing regular file');
      const name = safeName(basename(path));
      const ticket = await this.bridge.rpc('file.upload_ticket', { sessionId }, signal);
      if (typeof ticket.uploadUrl !== 'string' || !byteCount(ticket.maxBytes)) throw new Error('Invalid file upload ticket');
      const { size } = await file.stat();
      if (!byteCount(size) || size > ticket.maxBytes) throw new Error('File exceeds upload size limit');

      const active = transferSignal(ATTACHMENT_TIMEOUT_MS, signal);
      const boundary = `nia-${randomUUID()}`;
      const mimeType = mime.getType(name) ?? 'application/octet-stream';
      const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${mimeType}\r\n\r\n`);
      const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
      const stream = Readable.from(multipartFile(file, size, head, tail, active), { objectMode: false });
      const init: RequestInit & { duplex: 'half' } = {
        method: 'POST', body: Readable.toWeb(stream, { strategy: { highWaterMark: 1 } }) as ReadableStream, duplex: 'half', redirect: 'error', signal: active,
        headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': String(head.length + size + tail.length) },
      };
      let response: Response;
      try { response = await fetch(this.url(ticket.uploadUrl), init); }
      catch { throw new Error('HTTP file upload failed'); }
      finally { stream.destroy(); }
      if (response.status !== 201) { await response.body?.cancel(); throw new Error(`HTTP file upload failed (${response.status})`); }
      const receipt: unknown = await response.json().catch(() => undefined);
      if (!record(receipt) || typeof receipt.url !== 'string' || typeof receipt.name !== 'string' || typeof receipt.mimeType !== 'string' || !byteCount(receipt.size)) throw new Error('Invalid file upload response');
      return { url: receipt.url, name: receipt.name, mimeType: receipt.mimeType, size: receipt.size };
    } finally { await file.close(); }
  }

  async prepareArguments(sessionId: string, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const uploads = new Map<string, UploadedFile>();
    const upload = async (path: string): Promise<UploadedFile> => {
      const uploaded = uploads.get(path) ?? await this.uploadLocalFile(sessionId, path, signal);
      uploads.set(path, uploaded);
      return uploaded;
    };
    const url = async (value: unknown): Promise<unknown> => localFile(value) ? (await upload(value)).url : value;
    const map = async (value: unknown, rewrite: (item: unknown) => Promise<unknown>) => {
      if (!Array.isArray(value)) return value;
      const items = [];
      for (const item of value) items.push(await rewrite(item));
      return items;
    };
    switch (name) {
      case 'send_message':
        if (!Array.isArray(args.attachments)) return args;
        return { ...args, attachments: await map(args.attachments, async item => {
          if (localFile(item)) return upload(item);
          if (!record(item) || !localFile(item.path)) return item;
          const received = await upload(item.path);
          return { ...received, ...(typeof item.name === 'string' && item.name.trim() ? { name: item.name } : {}) };
        }) };
      case 'update_agent_avatar': return localFile(args.path) ? { ...args, path: await url(args.path) } : args;
      case 'image': return {
        ...args,
        ...(args.url !== undefined ? { url: await url(args.url) } : {}),
        ...(args.urls !== undefined ? { urls: await map(args.urls, url) } : {}),
      };
      case 'video': return Array.isArray(args.materials) ? { ...args, materials: await map(args.materials, async item => (
        record(item) && localFile(item.file) ? { ...item, file: await url(item.file) } : item
      )) } : args;
      default: return args;
    }
  }

  async callTool(sessionId: string, toolCallId: string, name: string, args: Record<string, unknown>, signal?: AbortSignal) {
    const prepared = await this.prepareArguments(sessionId, name, args, signal);
    const result = await this.bridge.rpc('tool.call', { sessionId, toolCallId, name, arguments: prepared }, signal);
    if (name !== 'fetch_file') return result;
    let payload: unknown = result._niaBridgeDownload === true ? result : result.content;
    if (typeof payload === 'string') {
      try { payload = JSON.parse(payload); } catch { return result; }
    }
    if (!record(payload) || payload._niaBridgeDownload !== true) return result;
    try {
      if (result.isError || typeof payload.downloadUrl !== 'string' || typeof payload.filename !== 'string' || !byteCount(payload.size) || typeof payload.targetTeamId !== 'string' || typeof payload.sourcePath !== 'string') throw new Error('Invalid file download ticket');
      const file = safeName(payload.filename);
      const team = identifier(payload.targetTeamId);
      const explicit = typeof args.to === 'string' ? args.to.trim() : '';
      const serverDefault = `.fetched/${team}/${payload.filename}`;
      if (payload.destinationPath !== undefined && payload.destinationPath !== (explicit || serverDefault)) {
        throw new Error('Invalid file download ticket');
      }
      let path: string;
      if (explicit && (isAbsolute(explicit) || explicit === '~' || /^~[/\\]/u.test(explicit))) {
        path = this.localPath(explicit, this.cwd);
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      } else {
        // Only the local caller can choose an explicit output path. The server's default is a projection of this identity.
        const parts = explicit ? explicit.split(/[/\\]/u).filter(part => part !== '.' && part !== '').map(safeName) : ['.fetched', team, file];
        if (!parts.length || /[/\\]$/u.test(explicit)) throw new Error('Invalid file destination');
        path = join(await this.sessionDirectory(sessionId, ...parts.slice(0, -1)), parts.at(-1)!);
      }
      const size = await this.download(this.url(payload.downloadUrl), path, signal, payload.size);
      return { content: `Fetched ${payload.sourcePath} from team ${team} to ${path} (${size} bytes). Use your local read tool on this path.` };
    } catch (error) {
      signal?.throwIfAborted();
      // Do not return the envelope or any underlying HTTP error containing the signed URL.
      const message = error instanceof Error && /^(?:HTTP file download failed|Download exceeds size limit|Downloaded file size does not match the ticket|Invalid file download ticket)/u.test(error.message) ? ` ${error.message}.` : '';
      return { isError: true, content: `Could not fetch the file locally.${message}` };
    }
  }

  private localPath(path: string, base: string): string {
    return path === '~' ? homedir() : /^~[/\\]/u.test(path) ? resolve(homedir(), path.slice(2)) : resolve(base, path);
  }
}
