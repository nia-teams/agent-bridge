import { HttpUplink, isEventSeq } from './http-uplink.js';
import type { HttpUplinkOptions } from './http-uplink.js';
import type {
  BridgeCardAction, BridgeContract, BridgeDelivery, BridgeDeliveryFrame, BridgeDispatch,
} from './types.js';

export interface SessionAdapter {
  dispatch(command: BridgeDispatch, signal: AbortSignal): Promise<void>;
  cancel(): void;
  cardAction?(action: BridgeCardAction): boolean | void | Promise<boolean | void>;
  isActive(): boolean;
  close(): void | Promise<void>;
}
export interface SessionAdapterOptions {
  sessionId: string; baseUrl: string; tokenFile: string; contract: BridgeContract;
  fetchImpl?: typeof fetch;
  uplink: Pick<HttpUplink, 'emit' | 'waitForAck'>;
}
export interface SessionWorkerOptions extends HttpUplinkOptions {
  hydrateDelivery?: (delivery: BridgeDelivery, signal: AbortSignal) => Promise<BridgeDelivery>;
  createAdapter(options: SessionAdapterOptions, signal: AbortSignal): SessionAdapter | Promise<SessionAdapter>;
}
export const isBridgeSessionId = (id: unknown): id is string => typeof id === 'string' && /^[a-f\d]{24}$/i.test(id);

export class SessionWorker {
  private readonly lifetime = new AbortController();
  private readonly uplink: HttpUplink;
  private contract?: BridgeContract;
  private adapter?: SessionAdapter;
  private readonly tasks = new Set<Promise<void>>();
  private dispatchTail = Promise.resolve();
  private cancelTail = Promise.resolve();
  private generation = new AbortController();
  private lastActivity = Date.now();
  private cleanup?: Promise<void>;
  constructor(private readonly options: SessionWorkerOptions, private readonly ready?: Promise<void>) {
    if (!isBridgeSessionId(options.sessionId)) throw new Error('Invalid Bridge session ID');
    this.uplink = new HttpUplink(options);
  }
  get failed(): boolean { return this.uplink.failed; }
  get confirmedCursor(): number | undefined { return this.uplink.confirmedCursor; }
  seedCursor(cursor: number): void { this.uplink.seedCursor(cursor); }
  idleFor(now: number): number {
    if (this.tasks.size || this.adapter?.isActive() || this.uplink.hasPending()) this.lastActivity = now;
    return now - this.lastActivity;
  }
  private enqueue(task: Promise<void>, signal: AbortSignal, onReplay: (error: unknown) => void, onSettled?: () => void): Promise<void> {
    const handled = task.then(
      () => { if (!signal.aborted && !this.failed) onSettled?.(); },
      error => { if (!signal.aborted && !this.failed) onReplay(error); },
    );
    this.tasks.add(handled);
    void handled.then(() => { this.lastActivity = Date.now(); this.tasks.delete(handled); });
    return handled;
  }
  private async loadContract(signal: AbortSignal): Promise<BridgeContract> {
    if (this.contract) return this.contract;
    const contract = await this.uplink.contract(signal);
    signal.throwIfAborted();
    this.contract = contract;
    return contract;
  }
  private async hydrateDeliveries(deliveries: readonly BridgeDelivery[], signal: AbortSignal): Promise<BridgeDelivery[]> {
    const hydrate = this.options.hydrateDelivery;
    if (!hydrate) return [...deliveries];
    const hydrated: BridgeDelivery[] = [];
    for (const delivery of deliveries) {
      signal.throwIfAborted();
      hydrated.push(await hydrate(delivery, signal));
    }
    return hydrated;
  }
  private async prepare(signal: AbortSignal): Promise<void> {
    await this.ready;
    signal.throwIfAborted();
    if (this.uplink.cursor === undefined) {
      const contract = await this.loadContract(signal);
      if (!isEventSeq(contract.eventSeq)) throw new Error('Bridge event cursor is missing');
      this.seedCursor(contract.eventSeq);
    }
  }
  receive(frame: BridgeDeliveryFrame, cursor: number | undefined, onReplay: (error: unknown) => void, onSettled?: () => void): void {
    const lifetime = this.lifetime.signal;
    if (lifetime.aborted || this.failed || frame.sessionId !== this.options.sessionId) return;
    this.lastActivity = Date.now();
    if (cursor !== undefined) this.seedCursor(cursor);
    if (frame.type === 'cancel') {
      if (typeof frame.deliveryId !== 'string' || !frame.deliveryId) throw new Error('Invalid Bridge cancellation');
      this.generation.abort();
      this.generation = new AbortController();
      this.dispatchTail = Promise.resolve();
      this.cancelTail = this.enqueue(this.cancelTail.then(async () => {
        await this.prepare(lifetime);
        this.adapter?.cancel();
        await this.uplink.waitForAck(this.uplink.emit('ack', { deliveryId: frame.deliveryId }));
      }), lifetime, onReplay, onSettled);
      return;
    }
    if (frame.type === 'card_action') {
      if (typeof frame.deliveryId !== 'string' || !frame.deliveryId || typeof frame.cardId !== 'string' || !frame.cardId ||
        (frame.decision !== 'approved' && frame.decision !== 'canceled')) throw new Error('Invalid Bridge card action');
      // Match against an existing adapter immediately. Preparation is only for
      // the ACK cursor; it must not block delivery to a waiting permission.
      void Promise.resolve(this.adapter?.cardAction?.(frame)).catch(() => {});
      this.enqueue(this.prepare(lifetime).then(async () => {
        await this.uplink.waitForAck(this.uplink.emit('ack', { deliveryId: frame.deliveryId }));
      }), lifetime, onReplay, onSettled);
      return;
    }
    if (typeof frame.turnId !== 'string' || !frame.turnId || !Array.isArray(frame.deliveries) || !frame.deliveries.length ||
      frame.deliveries.some(item => !item || typeof item.id !== 'string' || typeof item.text !== 'string')) throw new Error('Invalid Bridge delivery');
    const signal = AbortSignal.any([lifetime, this.generation.signal]);
    const scheduled = Promise.all([this.dispatchTail, this.cancelTail]).then(async () => {
      await this.prepare(signal);
      const deliveries = await this.hydrateDeliveries(frame.deliveries, signal);
      signal.throwIfAborted();
      if (!this.adapter) {
        const contract = await this.loadContract(signal);
        const adapter = await this.options.createAdapter({ sessionId: this.options.sessionId, baseUrl: this.options.baseUrl,
          tokenFile: this.options.tokenFile, fetchImpl: this.options.fetchImpl, contract, uplink: this.uplink }, signal);
        if (signal.aborted) { await adapter.close(); signal.throwIfAborted(); }
        this.adapter = adapter;
      }
      await this.adapter.dispatch({ ...frame, type: 'dispatch', deliveries }, signal);
    });
    this.dispatchTail = this.enqueue(scheduled, signal, onReplay, onSettled);
  }
  close(): Promise<void> {
    return this.cleanup ??= (async () => {
      this.lifetime.abort();
      this.generation.abort();
      this.uplink.close();
      try { await this.adapter?.close(); }
      finally { await Promise.all(this.tasks); }
    })();
  }
}
