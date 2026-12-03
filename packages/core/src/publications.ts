import { BridgeRpcError } from './bridge-client.js';
import type { RpcMethod } from './types.js';
import { MAX_FRAME_BYTES, rpcRequest } from './rpc-frame.js';

interface PublicationBridge {
  onReady(handler: () => void): () => void;
  rpc(method: RpcMethod, params: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>>;
}
type ActivityAfter = { state: 'idle' | 'waiting' | 'executing'; label?: string; errorMessage?: string; deliveryId?: string };
type LiveActivityAfter = ActivityAfter & { signal?: AbortSignal };
export interface Publication {
  niaSessionId: string;
  toolCallId: string;
  /** Omit for activity-only entries. The server validates send_message arguments. */
  arguments?: Record<string, unknown>;
  /** @deprecated Use `arguments: { content }`. Retained in 0.3.x for legacy adapters. */
  content?: string;
  /** Resolve fresh activity on each attempt. A missing or aborted lease has ended. */
  activityAfter: ActivityAfter | (() => LiveActivityAfter | undefined);
  shouldSyncActivity: () => boolean;
  signal?: AbortSignal;
}
interface PendingPublication extends Omit<Publication, 'arguments' | 'content'> {
  payload?: string;
  published: boolean;
  controller: AbortController;
  completion: Promise<void>;
  finish(error?: unknown): void;
}
export interface PublicationQueueOptions { maxItems?: number; maxBytes?: number; retryMs?: number }

// Request IDs are always UUIDs, so the envelope size is fixed for each method.
const sampleRequestId = '00000000-0000-0000-0000-000000000000';
const rpcOverhead = (method: RpcMethod) => Buffer.byteLength(JSON.stringify(rpcRequest(sampleRequestId, method, {}))) - 2; // exclude {}
const messageOverhead = rpcOverhead('tool.call');
const activityOverhead = rpcOverhead('thread.activity');

function serializeArguments(args: Record<string, unknown>): string {
  try {
    if (args !== null && typeof args === 'object' && !Array.isArray(args)) {
      const prototype = Object.getPrototypeOf(args);
      if (prototype === Object.prototype || prototype === null) {
        const json = JSON.stringify(args);
        // A custom toJSON can omit the arguments or replace the object with another JSON type.
        if (typeof json === 'string' && json.startsWith('{')) return json;
      }
    }
  } catch { /* Treat serialization errors as invalid input, not transient publication errors. */ }
  throw new BridgeRpcError('invalid_request', 'Publication arguments must be a JSON-serializable plain object', false);
}

/** Process-local, FIFO, idempotent publication retries. Never evicts an accepted publication. */
export class PublicationQueue {
  private readonly pendingPublications = new Map<string, PendingPublication>();
  private bytes = 0;
  private closed = false;
  private flushing?: Promise<void>;
  private flushRequested = false;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private readonly unregisterReady: () => void;
  constructor(private readonly bridge: PublicationBridge, private readonly options: PublicationQueueOptions = {}) {
    this.unregisterReady = bridge.onReady(() => { this.flushRequested = true; void this.flush(); });
  }
  /** Admission errors are synchronous; accepted entries survive transient failures until completion or cancellation. */
  enqueue(publication: Publication): Promise<void> {
    if (this.closed) throw new Error('Publication queue is closed');
    publication.signal?.throwIfAborted();
    // Session identity is part of the key because Nia sessions can rotate independently of the host thread.
    const key = JSON.stringify([publication.niaSessionId, publication.toolCallId]);
    // Snapshot the wire payload so retries, admission and the key reuse check agree.
    const { arguments: args, content, ...metadata } = publication;
    if (args !== undefined && content !== undefined) throw new BridgeRpcError('invalid_request', 'Specify publication arguments or legacy content, not both', false);
    const input = args === undefined && content ? { content } : args;
    const { signal } = metadata;
    const payload = input === undefined ? undefined : JSON.stringify({
      sessionId: publication.niaSessionId, toolCallId: publication.toolCallId, name: 'send_message', arguments: JSON.parse(serializeArguments(input)),
    });
    const previous = this.pendingPublications.get(key);
    if (previous) {
      if (previous.payload !== payload) throw new Error('Publication idempotency key reused with different arguments');
      return previous.completion;
    }
    const messageBytes = payload === undefined ? 0 : messageOverhead + Buffer.byteLength(payload);
    // A live activity value isn't retained in the queue. Its RPC still has the bridge frame limit.
    const activityBytes = typeof publication.activityAfter === 'function' ? 0
      : activityOverhead + Buffer.byteLength(JSON.stringify({ sessionId: publication.niaSessionId, ...publication.activityAfter }));
    const bytes = messageBytes + activityBytes;
    if (Math.max(messageBytes, activityBytes) > MAX_FRAME_BYTES) throw new BridgeRpcError('invalid_request', 'Publication exceeds the Agent Bridge frame limit', false);
    if (this.pendingPublications.size >= (this.options.maxItems ?? 256) || this.bytes + bytes > (this.options.maxBytes ?? 16 * 1024 * 1024)) {
      throw new Error('Publication queue is full; no accepted publications were discarded');
    }
    let resolve!: () => void; let reject!: (error: unknown) => void;
    const completion = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    // Detached final publications are still observed by their owner, but cancellation may happen before it attaches.
    void completion.catch(() => {});
    const controller = new AbortController();
    const abort = (): void => entry.finish(signal?.reason ?? new Error('Publication aborted'));
    const entry: PendingPublication = { ...metadata, payload, published: false, controller, completion,
      finish: error => {
        if (this.pendingPublications.get(key) !== entry) return;
        this.pendingPublications.delete(key); this.bytes -= bytes;
        signal?.removeEventListener('abort', abort);
        controller.abort();
        if (error === undefined) resolve(); else reject(error);
      },
    };
    this.pendingPublications.set(key, entry); this.bytes += bytes;
    signal?.addEventListener('abort', abort, { once: true });
    this.flushRequested = true;
    void this.flush();
    return completion;
  }
  /** One worker serializes initial sends, retries and ready notifications, preserving FIFO order. */
  flush(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.flushing) return this.flushing;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = undefined; }
    const task = this.drain();
    this.flushing = task;
    void task.finally(() => {
      this.flushing = undefined;
      // A ready notification can race a rejected in-flight RPC. Do not lose that wakeup.
      if (this.flushRequested && this.pendingPublications.size && !this.closed) void this.flush();
    });
    return task;
  }
  private async drain(): Promise<void> {
    while (!this.closed && this.pendingPublications.size) {
      this.flushRequested = false;
      const entry = this.pendingPublications.values().next().value!;
      try {
        if (entry.payload !== undefined && !entry.published) {
          const result = await this.bridge.rpc('tool.call', JSON.parse(entry.payload), entry.controller.signal);
          if (result.isError) throw new BridgeRpcError('publication_failed', String(result.content ?? result.message ?? 'Message publication failed'), false);
          entry.published = true;
        }
        await this.syncActivity(entry);
        entry.finish();
      } catch (error) {
        if (entry.controller.signal.aborted) continue;
        if (error !== null && typeof error === 'object' && 'retryable' in error && error.retryable === false) {
          entry.finish(error); continue;
        }
        if (this.flushRequested) continue;
        // Also retry RPC timeouts / retryable server failures when the socket never closes.
        this.retryTimer = setTimeout(() => { this.retryTimer = undefined; void this.flush(); }, this.options.retryMs ?? 2000);
        return;
      }
    }
    this.flushRequested = false;
  }
  private async syncActivity(entry: PendingPublication): Promise<void> {
    const { activityAfter, controller, niaSessionId } = entry;
    for (let attempt = 0; !controller.signal.aborted && entry.shouldSyncActivity(); attempt++) {
      const activity: LiveActivityAfter | undefined = typeof activityAfter === 'function' ? activityAfter() : activityAfter;
      if (!activity || activity.signal?.aborted) return;
      // Try one fresh lease immediately; further churn uses the normal queue retry delay.
      if (attempt === 2) throw new Error('Activity lease changed repeatedly during publication');
      const { signal, ...params } = activity;
      try {
        await this.bridge.rpc('thread.activity', { sessionId: niaSessionId, ...params }, signal ? AbortSignal.any([controller.signal, signal]) : controller.signal);
        return;
      } catch (error) {
        if (!signal?.aborted) throw error;
      }
    }
  }
  close(): void {
    if (this.closed) return;
    this.closed = true; this.unregisterReady();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    for (const entry of this.pendingPublications.values()) entry.finish(new Error('Publication queue is closed'));
  }
}
