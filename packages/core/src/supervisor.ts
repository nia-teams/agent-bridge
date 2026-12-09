import { setTimeout as sleep } from 'node:timers/promises';
import { BridgeHttp, isEventSeq, readBridgeStream } from './http-uplink.js';
import { formatError } from './errors.js';
import { isBridgeSessionId, SessionWorker } from './session-worker.js';
import type { SessionWorkerOptions } from './session-worker.js';

export interface BridgeSupervisorOptions extends Omit<SessionWorkerOptions, 'sessionId'> {
  sessionId?: string; idleMs?: number; reconnectMs?: number;
}
export class BridgeSupervisor {
  private readonly controller = new AbortController();
  private readonly http: BridgeHttp;
  private readonly workers = new Map<string, SessionWorker>();
  private readonly retiring = new Map<string, Promise<void>>();
  private scopedCursor?: number;
  private running?: Promise<void>;
  constructor(private readonly options: BridgeSupervisorOptions) {
    this.http = new BridgeHttp(options);
    if (options.sessionId !== undefined && !isBridgeSessionId(options.sessionId)) throw new Error('Invalid Bridge session ID');
  }
  get sessionIds(): readonly string[] { return [...this.workers.keys()]; }
  private getWorker(sessionId: string): SessionWorker {
    let worker = this.workers.get(sessionId);
    if (!worker) {
      worker = new SessionWorker({ ...this.options, sessionId }, this.retiring.get(sessionId));
      this.workers.set(sessionId, worker);
    }
    return worker;
  }
  private retire(id: string, worker: SessionWorker): void {
    if (id === this.options.sessionId && worker.confirmedCursor !== undefined) {
      // A scoped peer may send its cursor only at connection open. Keep the
      // latest acknowledged value across idle worker eviction on that stream.
      this.scopedCursor = Math.max(this.scopedCursor ?? 0, worker.confirmedCursor);
    }
    this.workers.delete(id);
    const closing = worker.close().catch(error => {
      this.options.onError?.(error instanceof Error ? error : new Error('Bridge worker cleanup failed'));
    }).finally(() => { if (this.retiring.get(id) === closing) this.retiring.delete(id); });
    this.retiring.set(id, closing);
  }
  start(): Promise<void> { return this.running ??= this.run(); }
  private async run(): Promise<void> {
    const signal = this.controller.signal;
    const scope = this.options.sessionId;
    const idleMs = this.options.idleMs ?? 60_000;
    const sweep = setInterval(() => {
      const now = Date.now();
      for (const [id, worker] of this.workers) if (worker.failed || worker.idleFor(now) >= idleMs) this.retire(id, worker);
    }, Math.max(10, Math.min(1_000, idleMs / 2)));
    sweep.unref();
    let delay = this.options.reconnectMs ?? 1_000;
    try {
      while (!signal.aborted) {
        const attempt = new AbortController();
        const streamSignal = AbortSignal.any([signal, attempt.signal]);
        try {
          for await (const frame of readBridgeStream(this.http, streamSignal, scope, cursor => {
            if (scope && cursor !== undefined) {
              this.scopedCursor = Math.max(this.scopedCursor ?? 0, cursor);
              this.workers.get(scope)?.seedCursor(this.scopedCursor);
            }
          })) {
            if (streamSignal.aborted) break;
            if (frame.type === 'supersede') {
              if (!frame.sessionId || frame.sessionId === scope) return;
              if (!scope) {
                const worker = this.workers.get(frame.sessionId);
                if (worker) this.retire(frame.sessionId, worker);
              }
              continue;
            }
            if (!isBridgeSessionId(frame.sessionId) || (scope && frame.sessionId !== scope)) continue;
            if (frame.eventSeq !== undefined && !isEventSeq(frame.eventSeq)) throw new Error('Invalid Bridge event cursor');
            delay = this.options.reconnectMs ?? 1_000;
            const cursor = this.scopedCursor === undefined ? frame.eventSeq : Math.max(this.scopedCursor, frame.eventSeq ?? 0);
            this.getWorker(frame.sessionId).receive(frame, cursor, error => {
              if (!streamSignal.aborted) {
                this.options.onError?.(new Error(`Bridge session delivery failed; reconnecting for replay: ${formatError(error)}`));
                attempt.abort();
              }
            });
          }
        } catch (error) {
          if (!streamSignal.aborted) this.options.onError?.(error instanceof Error ? error : new Error('Bridge stream failed'));
        }
        if (signal.aborted) break;
        await sleep(delay, undefined, { signal }).catch(() => {});
        delay = Math.min(delay * 2, 15_000);
      }
    } finally {
      clearInterval(sweep);
      for (const [id, worker] of this.workers) this.retire(id, worker);
      await Promise.all(this.retiring.values());
    }
  }
  async close(): Promise<void> {
    this.controller.abort();
    await this.running;
  }
}
