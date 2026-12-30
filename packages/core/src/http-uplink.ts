import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { downloadFile, MAX_ATTACHMENT_BYTES, safeName, TRANSFER_TIMEOUT_MS, uploadFile } from './file-transfer.js';
import { assertAllowedTransferUrl, normalizeServerUrl, BridgeHttpError } from './http.js';
import { BridgeMessageAssembler } from './message-assembler.js';
import type { BridgeCardCancelRequest, BridgeCardUpsertRequest, BridgeContract, BridgeEvent, BridgeFrame, BridgeTool, OriginCommand, OriginResult, ToolCall, ToolResult } from './types.js';

export interface BridgeHttpOptions { baseUrl: string; tokenFile: string; fetchImpl?: typeof fetch }
export class BridgeHttp {
  readonly baseUrl: string;
  readonly fetchImpl?: typeof fetch;
  constructor(private readonly options: BridgeHttpOptions) {
    this.baseUrl = normalizeServerUrl(options.baseUrl);
    this.fetchImpl = options.fetchImpl;
  }
  async request(route: string, signal: AbortSignal, body?: object): Promise<Response> {
    const token = (await readFile(this.options.tokenFile, { encoding: 'utf8', signal })).trim();
    if (!token || /\s/.test(token)) throw new Error('Invalid Bridge bearer token file');
    const headers = new Headers({ Authorization: `Bearer ${token}` });
    if (body) headers.set('Content-Type', 'application/json');
    else if (route === 'stream' || route.startsWith('stream?')) headers.set('Accept', 'text/event-stream');
    return (this.options.fetchImpl ?? fetch)(`${this.baseUrl}/api/bridge/${route}`, {
      redirect: 'error', signal, headers, method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
    });
  }
  async json<T>(route: string, signal: AbortSignal, body?: object): Promise<T> {
    return responseJson<T>(await this.request(route, signal, body), route);
  }
  async postOriginResult(result: OriginResult | Record<string, unknown>, signal?: AbortSignal): Promise<void> {
    const deadline = signalWithTimeout(15_000, signal);
    let authRetried = false;
    for (let attempt = 0; ; ) {
      let response: Response;
      try {
        response = await this.request('origin-result', deadline, result);
      } catch (error) {
        if (attempt < ORIGIN_RESULT_RETRY_DELAYS_MS.length && isTransientOriginResultError(error, deadline)) {
          await sleep(ORIGIN_RESULT_RETRY_DELAYS_MS[attempt]!, undefined, { signal: deadline });
          attempt++;
          continue;
        }
        throw error;
      }
      if (response.ok) {
        await response.body?.cancel();
        return;
      }
      await response.body?.cancel();
      if (response.status === 401 && !authRetried && !deadline.aborted) {
        authRetried = true;
        continue;
      }
      if (ORIGIN_RESULT_RETRY_STATUSES.has(response.status) && attempt < ORIGIN_RESULT_RETRY_DELAYS_MS.length && !deadline.aborted) {
        await sleep(ORIGIN_RESULT_RETRY_DELAYS_MS[attempt]!, undefined, { signal: deadline });
        attempt++;
        continue;
      }
      throw new BridgeHttpError(response.status, '/api/bridge/origin-result');
    }
  }
}
const ORIGIN_RESULT_RETRY_STATUSES = new Set([408, 429, 502, 503, 504]);
const ORIGIN_RESULT_RETRY_DELAYS_MS = [250, 750];
function isTransientOriginResultError(error: unknown, deadline: AbortSignal): boolean {
  if (deadline.aborted) return false;
  if (error instanceof BridgeHttpError) return ORIGIN_RESULT_RETRY_STATUSES.has(error.status);
  if (error instanceof Error && error.message === 'Invalid Bridge bearer token file') return false;
  return true;
}
async function responseJson<T>(response: Response, route: string): Promise<T> {
  if (!response.ok) {
    await response.body?.cancel();
    throw new BridgeHttpError(response.status, `/api/bridge/${route.split('?')[0]}`);
  }
  return await response.json() as T;
}
const signalWithTimeout = (ms: number, signal?: AbortSignal) => signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);

export async function fetchBridgeTools(http: BridgeHttp, sessionId: string, signal?: AbortSignal): Promise<BridgeTool[]> {
  const deadline = signalWithTimeout(30_000, signal);
  const contract = await getWithAuthRetry<{ tools?: unknown }>(http, `contract?sessionId=${encodeURIComponent(sessionId)}&toolsOnly=1`, deadline);
  if (!Array.isArray(contract?.tools)) throw new Error('Invalid Bridge tool catalog');
  return contract.tools as BridgeTool[];
}

export async function callBridgeTool(http: BridgeHttp, sessionId: string, call: ToolCall, signal?: AbortSignal): Promise<ToolResult> {
  const deadline = signalWithTimeout(120_000, signal);
  const body = { ...call, sessionId };
  const result = await postWithAuthRetry<ToolResult>(http, 'tool-call', deadline, body);
  if (call.name !== 'fetch_file' && call.name !== 'mac_transfer') return result;
  return materializeBridgeFileTransfer(http, call.name, call.arguments, result, signal);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isByteCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isIdentifier = (value: string): boolean => /^[a-z\d_-]{1,128}$/iu.test(value);

function resolveLocalTransferPath(
  explicit: string,
  base: string,
  options: { mode: 'download' | 'upload'; defaultFilename?: string },
): string {
  const errorMessage = options.mode === 'upload' ? 'Invalid file source' : 'Invalid file destination';
  const allowTrailingSlash = options.mode === 'download' && options.defaultFilename !== undefined;
  const trimmed = explicit.trim();
  if (!trimmed || trimmed === '~' || /\x00/u.test(trimmed) || /(?:^|[/\\])\.\.(?:$|[/\\])/u.test(trimmed)) {
    throw new Error(errorMessage);
  }
  const hasTrailingSlash = /[/\\]$/u.test(trimmed);
  if (hasTrailingSlash && !allowTrailingSlash) {
    throw new Error(errorMessage);
  }
  let target: string;
  if (isAbsolute(trimmed) || /^~[/\\]/u.test(trimmed)) {
    target = /^~[/\\]/u.test(trimmed) ? resolve(homedir(), trimmed.slice(2)) : resolve(base, trimmed);
    if (target === homedir() && !hasTrailingSlash) throw new Error(errorMessage);
  } else {
    const rawParts = trimmed.split(/[/\\]/u).filter(part => part !== '.' && part !== '');
    if (!rawParts.length) {
      if (hasTrailingSlash && options.defaultFilename) return join(base, options.defaultFilename);
      throw new Error(errorMessage);
    }
    const parts = options.mode === 'download' ? rawParts.map(safeName) : rawParts;
    target = join(base, ...parts);
  }
  return hasTrailingSlash && options.defaultFilename ? join(target, options.defaultFilename) : target;
}

const SAFE_TRANSFER_ERROR_RE = /^(?:HTTP file (?:download|upload) failed(?: \(\d{3}\))?|HTTP file upload verification failed|Download exceeds size limit|Upload exceeds size limit|Downloaded file size does not match the ticket|Destination file already exists|Local source (?:file not found|must be a regular file|file changed size during upload)|Invalid file (?:download |transfer )?ticket|Invalid file (?:destination|source))$/u;

async function materializeBridgeFileTransfer(
  http: BridgeHttp,
  toolName: string,
  args: Record<string, unknown>,
  result: ToolResult,
  signal?: AbortSignal,
): Promise<ToolResult> {
  let payload: unknown = result.content;
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload); } catch { return result; }
  }
  if (!isRecord(payload)) return result;
  if (toolName === 'fetch_file' && payload._niaBridgeDownload === true) {
    return materializeLegacyFetchFile(http, args, result, payload, signal);
  }
  if (payload._niaBridgeFileTransfer !== true) return result;
  try {
    if (
      result.isError ||
      (payload.direction !== 'download' && payload.direction !== 'upload') ||
      typeof payload.url !== 'string' ||
      typeof payload.deviceLabel !== 'string' || !payload.deviceLabel ||
      typeof payload.remotePath !== 'string' || !payload.remotePath
    ) {
      throw new Error('Invalid file transfer ticket');
    }
    const url = assertAllowedTransferUrl(payload.url, http.baseUrl, { sameOrigin: true });
    const base = process.cwd();
    const callerOverwrite = args.overwrite === true;
    if (payload.overwrite !== undefined && payload.overwrite !== callerOverwrite) {
      throw new Error('Invalid file transfer ticket');
    }
    if (payload.direction === 'download') {
      if (typeof payload.filename !== 'string' || !isByteCount(payload.size)) {
        throw new Error('Invalid file transfer ticket');
      }
      const file = safeName(payload.filename);
      const callerDest = typeof args.destination === 'string' ? args.destination.trim() : '';
      if (payload.localPath !== undefined && payload.localPath !== callerDest) {
        throw new Error('Invalid file transfer ticket');
      }
      const destPath = callerDest
        ? resolveLocalTransferPath(callerDest, base, { mode: 'download', defaultFilename: file })
        : join(base, '.fetched', 'mac', file);
      await mkdir(dirname(destPath), { recursive: true, mode: 0o700 });
      let sha256 = '';
      const size = await downloadFile(url, destPath, signal, payload.size, http.fetchImpl, {
        maxBytes: MAX_ATTACHMENT_BYTES,
        timeoutMs: TRANSFER_TIMEOUT_MS,
        overwrite: callerOverwrite,
        onSha256: digest => { sha256 = digest; },
      });
      return { content: `Transferred ${size} bytes from ${payload.deviceLabel}:${payload.remotePath} → ${destPath}\nSHA-256: ${sha256}` };
    }
    const callerSource = typeof args.source === 'string' ? args.source.trim() : '';
    if (!callerSource || (payload.localPath !== undefined && payload.localPath !== callerSource)) {
      throw new Error('Invalid file transfer ticket');
    }
    const sourcePath = resolveLocalTransferPath(callerSource, base, { mode: 'upload' });
    const maxBytes = isByteCount(payload.maxBytes) ? Math.min(payload.maxBytes, MAX_ATTACHMENT_BYTES) : MAX_ATTACHMENT_BYTES;
    const uploaded = await uploadFile(url, sourcePath, signal, {
      maxBytes,
      timeoutMs: TRANSFER_TIMEOUT_MS,
      fetchImpl: http.fetchImpl,
    });
    const remotePath = uploaded.path || payload.remotePath;
    return { content: `Transferred ${uploaded.bytes} bytes from ${sourcePath} → ${payload.deviceLabel}:${remotePath}\nSHA-256: ${uploaded.sha256}` };
  } catch (error) {
    signal?.throwIfAborted();
    // Never return the raw envelope or any underlying HTTP error containing the signed transfer URL.
    const message = error instanceof Error && SAFE_TRANSFER_ERROR_RE.test(error.message)
      ? ` ${error.message}.`
      : '';
    return { isError: true, content: `Could not complete the file transfer locally.${message}` };
  }
}

async function materializeLegacyFetchFile(
  http: BridgeHttp,
  args: Record<string, unknown>,
  result: ToolResult,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ToolResult> {
  try {
    if (
      result.isError ||
      typeof payload.downloadUrl !== 'string' ||
      typeof payload.filename !== 'string' ||
      !isByteCount(payload.size) ||
      typeof payload.targetTeamId !== 'string' ||
      !isIdentifier(payload.targetTeamId) ||
      typeof payload.sourcePath !== 'string'
    ) {
      throw new Error('Invalid file download ticket');
    }
    const file = safeName(payload.filename);
    const team = payload.targetTeamId;
    const explicit = typeof args.to === 'string' ? args.to.trim() : '';
    const serverDefault = `.fetched/${team}/${payload.filename}`;
    if (payload.destinationPath !== undefined && payload.destinationPath !== (explicit || serverDefault)) {
      throw new Error('Invalid file download ticket');
    }
    const url = assertAllowedTransferUrl(payload.downloadUrl, http.baseUrl, { sameOrigin: true });
    const base = process.cwd();
    const destPath = explicit ? resolveLocalTransferPath(explicit, base, { mode: 'download' }) : join(base, '.fetched', team, file);
    await mkdir(dirname(destPath), { recursive: true, mode: 0o700 });
    const size = await downloadFile(url, destPath, signal, payload.size, http.fetchImpl);
    return { content: `Fetched ${payload.sourcePath} from agent ${team} to ${destPath} (${size} bytes). Use your local read tool on this path.` };
  } catch (error) {
    signal?.throwIfAborted();
    // Never return the raw envelope or any underlying HTTP error containing the signed download URL.
    const message = error instanceof Error && SAFE_TRANSFER_ERROR_RE.test(error.message)
      ? ` ${error.message}.`
      : '';
    return { isError: true, content: `Could not fetch the file locally.${message}` };
  }
}

async function requestWithAuthRetry(http: BridgeHttp, route: string, signal: AbortSignal, body?: object): Promise<Response> {
  let response = await http.request(route, signal, body);
  // Only retry a definite authentication rejection. An ambiguous failure can have side effects.
  if (response.status === 401) {
    await response.body?.cancel();
    response = await http.request(route, signal, body);
  }
  return response;
}

async function getWithAuthRetry<T>(http: BridgeHttp, route: string, signal: AbortSignal): Promise<T> {
  return responseJson(await requestWithAuthRetry(http, route, signal), route);
}

async function postWithAuthRetry<T>(http: BridgeHttp, route: string, signal: AbortSignal, body: object): Promise<T> {
  return responseJson(await requestWithAuthRetry(http, route, signal, body), route);
}

export async function upsertBridgeCard(http: BridgeHttp, req: BridgeCardUpsertRequest, signal: AbortSignal) {
  const result = await postWithAuthRetry<{ ok: true; cardId: string; status: 'pending' }>(http, 'cards/upsert', signal, req);
  if (result?.ok !== true || result.cardId !== req.cardId || result.status !== 'pending') throw new Error('Invalid Bridge card acknowledgement');
  return result;
}

export async function cancelBridgeCard(http: BridgeHttp, req: BridgeCardCancelRequest, signal: AbortSignal) {
  const result = await postWithAuthRetry<{ ok: true; canceled: true }>(http, 'cards/cancel', signal, req);
  if (result?.ok !== true || result.canceled !== true) throw new Error('Invalid Bridge card cancellation acknowledgement');
  return result;
}

export async function* parseBridgeSse(stream: ReadableStream<Uint8Array>): AsyncGenerator<BridgeFrame> {
  let buffer = '', event = '', size = 0;
  let data: string[] = [];
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end).replace(/\r$/, '');
        buffer = buffer.slice(end + 1);
        if (!line) {
          if (data.length && ['dispatch', 'message', 'card_action', 'cancel', 'supersede', 'origin_request'].includes(event)) {
            const payload = JSON.parse(data.join('\n'));
            if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Invalid Bridge frame');
            if (event === 'origin_request') yield { type: 'origin_request', command: payload as OriginCommand };
            else yield { ...payload, type: event } as BridgeFrame;
          }
          event = ''; data = []; size = 0;
        } else if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) { const part = line.slice(5).replace(/^ /, ''); data.push(part); size += part.length + 1; }
        if (size > 16 * 1024 * 1024) throw new Error('Bridge frame too large');
      }
      if (buffer.length + size > 16 * 1024 * 1024) throw new Error('Bridge frame too large');
    }
  } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export const isEventSeq = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Reads exactly one connection; the supervisor owns reconnection and routing. */
export async function* readBridgeStream(http: BridgeHttp, signal: AbortSignal, sessionId?: string,
  onOpen?: (cursor: number | undefined) => void, capabilities?: readonly string[]): AsyncGenerator<BridgeFrame> {
  const watchdog = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const reset = () => {
    clearTimeout(timer);
    timer = setTimeout(() => watchdog.abort(new Error('Bridge stream timed out')), 45_000);
  };
  reset();
  const streamSignal = AbortSignal.any([signal, watchdog.signal]);
  try {
    const route = sessionId
      ? `stream?sessionId=${encodeURIComponent(sessionId)}`
      : capabilities?.length
        ? `stream?capabilities=${capabilities.map(encodeURIComponent).join(',')}`
        : 'stream';
    const response = await http.request(route, streamSignal);
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new BridgeHttpError(response.status, '/api/bridge/stream');
    }
    const header = sessionId ? response.headers.get('x-bridge-event-seq') : null;
    if (header !== null && (!/^\d+$/.test(header) || !isEventSeq(Number(header)))) {
      await response.body.cancel();
      throw new Error('Invalid Bridge event cursor');
    }
    onOpen?.(header === null ? undefined : Number(header));
    yield* parseBridgeSse(response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) { reset(); controller.enqueue(chunk); },
    }), { signal: streamSignal }));
  } finally { clearTimeout(timer); watchdog.abort(); }
}

const BRIDGE_PROTOCOL_VERSION = 2 as const;
const immediate = new Set(['ack', 'turn_start', 'turn_end', 'usage', 'idle', 'error']);
const MAX_BATCH_BYTES = 768 * 1024;
const transient = new Set([401, 408, 429, 500, 502, 503, 504]);
const frame = (event: BridgeEvent) => ({ event, bytes: Buffer.byteLength(JSON.stringify(event)) + 1 });
export interface HttpUplinkOptions extends BridgeHttpOptions {
  contractQuery?: (sessionId: string) => Record<string, string> | undefined;
  sessionId: string; batchMs?: number; retryMs?: number; ackMs?: number; onError?: (error: Error) => void;
}
export class HttpUplink {
  private readonly http: BridgeHttp;
  private readonly lifetime = new AbortController();
  private readonly assembler = new BridgeMessageAssembler();
  private readonly queue: ReturnType<typeof frame>[] = [];
  private readonly waiters = new Set<{ seq: number; done(error?: Error): void }>();
  private nextSeq: number | undefined;
  private ackSeq = 0;
  private running = false;
  private urgent = false;
  private timer?: NodeJS.Timeout;
  private pending?: BridgeEvent[];
  private failure?: Error;
  private delay: number;
  private readonly batchMs: number;
  private readonly retryMs: number;
  constructor(private readonly options: HttpUplinkOptions) {
    this.http = new BridgeHttp(options);
    this.batchMs = options.batchMs ?? 100;
    this.retryMs = options.retryMs ?? 500;
    this.delay = this.retryMs;
  }
  mcpCall(call: ToolCall, signal?: AbortSignal): Promise<ToolResult> {
    return callBridgeTool(this.http, this.options.sessionId, call,
      signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal);
  }
  async contract(signal?: AbortSignal): Promise<BridgeContract> {
    const { sessionId, contractQuery } = this.options;
    const extra = contractQuery?.(sessionId);
    const params = new URLSearchParams({ sessionId });
    if (extra) {
      for (const [k, v] of Object.entries(extra)) {
        if (k && k !== 'sessionId' && v !== undefined) params.set(k, v);
      }
    }
    const contract = await this.http.json<BridgeContract>(`contract?${params.toString()}`, signalWithTimeout(30_000, signal));
    if (!Array.isArray(contract?.tools) || typeof contract.systemPrompt !== 'string') throw new Error('Invalid Bridge contract');
    const effort = (contract as unknown as Record<string, unknown>).effort;
    if (typeof effort === 'string' && effort.trim()) {
      const trimmed = effort.trim();
      return trimmed === effort ? contract : { ...contract, effort: trimmed };
    }
    if ('effort' in contract) {
      const { effort: _omitted, ...rest } = contract;
      return rest;
    }
    return contract;
  }
  get cursor(): number | undefined { return this.nextSeq; }
  get confirmedCursor(): number | undefined { return this.nextSeq === undefined ? undefined : this.ackSeq; }
  seedCursor(seq: number): void {
    if (!isEventSeq(seq)) throw new Error('Invalid Bridge event cursor');
    // Pending events must keep their original sequence on reconnect and ACK loss.
    if (!this.queue.length && seq >= (this.nextSeq ?? 0)) this.ackSeq = this.nextSeq = seq;
  }
  emit(type: string, data: Record<string, unknown> = {}): number {
    if (this.nextSeq === undefined) throw new Error('Bridge event cursor is not seeded');
    if (this.failure) return this.nextSeq;
    const timestamp = typeof data.timestamp === 'number' && Number.isSafeInteger(data.timestamp) && data.timestamp >= 0
      ? data.timestamp
      : Date.now();
    const assembled = this.assembler.process(type, data, timestamp);
    let lastSeq = this.nextSeq;
    for (const item of assembled) {
      lastSeq = this.enqueueEvent(item.type, item.data, timestamp);
    }
    return lastSeq;
  }
  private enqueueEvent(type: string, data: Record<string, unknown>, defaultTimestamp: number): number {
    const nextSeq = this.nextSeq!;
    const event = { timestamp: defaultTimestamp, ...data, type, seq: nextSeq + 1 } as BridgeEvent;
    const index = this.queue.length - 1;
    const previous = this.queue[index]?.event;
    if (index >= (this.pending?.length ?? 0) && previous?.type === type && (type === 'thinking_delta' || type === 'text_delta') &&
      typeof previous.delta === 'string' && typeof event.delta === 'string' && previous.turnId === event.turnId &&
      previous.subagentToolCallId === event.subagentToolCallId && !previous.meta && !event.meta && this.queue[index].bytes < MAX_BATCH_BYTES / 2) {
      this.queue[index] = frame({ ...previous, delta: previous.delta + event.delta });
      return previous.seq;
    }
    this.queue.push(frame(event));
    this.nextSeq = event.seq;
    const critical = immediate.has(type);
    this.urgent ||= critical;
    this.schedule(critical ? 0 : this.batchMs, critical && !this.pending);
    return event.seq;
  }
  private schedule(ms: number, expedite = false): void {
    if (this.failure || this.running || (this.timer && !expedite)) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, ms);
  }
  private async flush(): Promise<void> {
    if (this.failure || this.running || !this.queue.length) return;
    this.running = true;
    this.urgent = false;
    if (!this.pending) {
      this.pending = [];
      let size = 0;
      for (const item of this.queue) {
        size += item.bytes;
        if (this.pending.length && (size > MAX_BATCH_BYTES || this.pending.length === 128)) break;
        this.pending.push(item.event);
      }
    }
    try {
      const { ok, ackSeq } = await this.http.json<{ ok: boolean; ackSeq: number }>('events', signalWithTimeout(20_000, this.lifetime.signal),
        { sessionId: this.options.sessionId, protocolVersion: BRIDGE_PROTOCOL_VERSION, events: this.pending });
      const first = this.pending[0].seq;
      const last = this.pending[this.pending.length - 1].seq;
      if (ok !== true || !Number.isSafeInteger(ackSeq) || ackSeq < first || ackSeq > last) throw new Error('Invalid Bridge events acknowledgement');
      this.queue.splice(0, ackSeq - first + 1);
      this.pending = ackSeq === last ? undefined : this.pending.slice(ackSeq - first + 1);
      this.ackSeq = ackSeq;
      this.delay = this.retryMs;
      for (const waiter of this.waiters) if (waiter.seq <= ackSeq) waiter.done();
    } catch (error) {
      if (this.failure) return;
      const permanent = error instanceof BridgeHttpError && !transient.has(error.status);
      const problem = new Error(`Bridge event delivery ${permanent ? 'rejected' : 'retrying'}${error instanceof BridgeHttpError ? ` (HTTP ${error.status})` : ''}`);
      if (permanent) this.fail(problem);
      this.options.onError?.(problem);
      this.delay = Math.min(15_000, this.delay * 2);
    } finally {
      this.running = false;
      if (this.queue.length) this.schedule(this.pending ? this.delay : this.urgent ? 0 : this.batchMs);
    }
  }
  waitForAck(seq: number): Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    if (seq <= this.ackSeq) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const waiter = { seq, done: (error?: Error) => { this.waiters.delete(waiter); clearTimeout(timer); error ? reject(error) : resolve(); } };
      const timer = setTimeout(() => waiter.done(new Error('Bridge event acknowledgement timed out')), this.options.ackMs ?? 25_000);
      this.waiters.add(waiter);
    });
  }
  hasPending(): boolean { return !this.failure && this.queue.length > 0; }
  get failed(): boolean { return !!this.failure; }
  private fail(error: Error): void {
    this.failure = error;
    this.assembler.clear();
    this.lifetime.abort(error);
    clearTimeout(this.timer);
    for (const waiter of this.waiters) waiter.done(error);
  }
  close(): void { if (!this.failure) this.fail(new Error('Bridge uplink closed')); }
}
