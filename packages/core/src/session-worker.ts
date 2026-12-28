import { jsonObject, nonempty, unsigned } from './chat-patch.js';
import type { ChatStore } from './chat-store.js';
import { formatThreadMessage } from './format.js';
import { HttpUplink, isEventSeq } from './http-uplink.js';
import type { HttpUplinkOptions } from './http-uplink.js';
import type {
  BridgeCardAction, BridgeContract, BridgeDelivery, BridgeDeliveryFrame, BridgeDispatch,
  BridgeLocalPull, ChatMessage, ThreadAttachment, ThreadMessageItem,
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
  chatStore?: ChatStore;
  createAdapter(options: SessionAdapterOptions, signal: AbortSignal): SessionAdapter | Promise<SessionAdapter>;
  handleCardAction?(action: BridgeCardAction, signal: AbortSignal): boolean | void | Promise<boolean | void>;
}
export const isBridgeSessionId = (id: unknown): id is string => typeof id === 'string' && /^[a-f\d]{24}$/i.test(id);

const WAKEUP_LIMIT = 21; // Up to 20 prior messages and the trigger.

function validLocalPull(pull: unknown, messageId: unknown): pull is BridgeLocalPull {
  if (!jsonObject(pull) || !nonempty(pull.groupChatId) || typeof pull.reason !== 'string') return false;
  if (pull.afterSeq !== undefined && !unsigned(pull.afterSeq)) return false;
  if (pull.throughSeq !== undefined && !unsigned(pull.throughSeq)) return false;
  if (pull.triggerOnly !== undefined && typeof pull.triggerOnly !== 'boolean') return false;
  if (pull.extraContext !== undefined && typeof pull.extraContext !== 'string') return false;
  if (messageId !== undefined && typeof messageId !== 'string') return false;
  if (!jsonObject(pull.groupChat) || typeof pull.groupChat.title !== 'string' || typeof pull.groupChat.url !== 'string'
    || !Array.isArray(pull.groupChat.members)
    || !pull.groupChat.members.every(m => jsonObject(m) && typeof m.id === 'string' && typeof m.name === 'string'
      && (m.kind === 'human' || m.kind === 'agent') && (m.orgName === undefined || typeof m.orgName === 'string'))) {
    return false;
  }
  const hasWatermark = pull.throughSeq !== undefined;
  const hasTriggerId = typeof messageId === 'string' && messageId.length > 0;
  return hasWatermark || (pull.triggerOnly === true && hasTriggerId);
}

function storedAttachment(value: unknown): ThreadAttachment[] {
  if (!jsonObject(value) || typeof value.name !== 'string') return [];
  // Pull deliveries only use ChatStore files, including when a local download failed.
  const { name, attachmentId, mimeType, size, transcript } = value;
  return [{
    name,
    mimeType: typeof mimeType === 'string' ? mimeType : 'application/octet-stream',
    size: unsigned(size) ? size : 0,
    ...(typeof attachmentId === 'string' && { attachmentId }),
    ...(typeof transcript === 'string' && { transcript }),
  }];
}

function storedMessage(value: ChatMessage): ThreadMessageItem[] {
  const { id, kind, authorId, authorName, replyToMessageId, content, createdAt, attachments, questions } = value;
  if ((kind !== 'human' && kind !== 'agent' && kind !== 'system') || typeof authorName !== 'string'
    || typeof content !== 'string' || typeof createdAt !== 'string') return [];
  return [{
    id, kind, authorName, content, createdAt,
    ...(typeof authorId === 'string' && { authorId }),
    ...(typeof replyToMessageId === 'string' && { replyToMessageId }),
    ...(Array.isArray(attachments) && { attachments: attachments.flatMap(storedAttachment) }),
    ...(Array.isArray(questions) && { questions: structuredClone(questions) }),
  }];
}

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
  private async hydrateDelivery(delivery: BridgeDelivery, signal: AbortSignal): Promise<BridgeDelivery> {
    if (delivery.localPull === undefined) return delivery;
    const store = this.options.chatStore;
    if (!store) throw new Error('Cannot hydrate localPull delivery without an external ChatStore');
    if (!validLocalPull(delivery.localPull, delivery.messageId)) throw new Error('Invalid Bridge localPull delivery');
    const { localPull } = delivery;
    let stored: ChatMessage[];
    try {
      stored = await store.wakeupMessages(localPull.groupChatId, {
        afterSeq: localPull.afterSeq,
        throughSeq: localPull.throughSeq,
        triggerOnly: localPull.triggerOnly,
        triggerMessageId: delivery.messageId || undefined,
        limit: WAKEUP_LIMIT,
      });
    } catch (error) {
      signal.throwIfAborted();
      throw new Error('Could not read the local GroupChat wakeup slice', { cause: error });
    }
    signal.throwIfAborted();
    const messages = stored.flatMap(storedMessage);
    for (const message of messages) {
      for (const attachment of message.attachments ?? []) {
        signal.throwIfAborted();
        if (!attachment.attachmentId) continue;
        const localPath = await store.localAttachment(localPull.groupChatId, attachment.attachmentId, attachment.name, signal);
        signal.throwIfAborted();
        if (localPath) attachment.localPath = localPath;
        else {
          try { this.options.onError?.(new Error(`Chat attachment unavailable for wakeup: ${localPull.groupChatId}/${attachment.attachmentId}`)); }
          catch { /* Diagnostics must not abort a degraded attachment wakeup. */ }
        }
      }
    }
    const trigger = delivery.messageId ? messages.find(message => message.id === delivery.messageId) : messages.at(-1);
    const triggerMessageId = delivery.messageId || trigger?.id || '';
    if (localPull.extraContext) {
      messages.splice(trigger ? messages.indexOf(trigger) : 0, 0, {
        id: `system:extra-context:${triggerMessageId}`, kind: 'system', authorName: 'Nia Teams', content: localPull.extraContext,
        createdAt: trigger?.createdAt ?? messages[0]?.createdAt ?? new Date().toISOString(),
      });
    }
    const formatted = formatThreadMessage({ reason: localPull.reason, groupChat: localPull.groupChat, messages }, { includeQuestions: true });
    const text = [delivery.text, formatted].filter(Boolean).join('\n\n');
    const { localPull: _removed, ...rest } = delivery;
    return { ...rest, ...(triggerMessageId ? { messageId: triggerMessageId } : {}), text };
  }
  private async hydrateDeliveries(deliveries: readonly BridgeDelivery[], signal: AbortSignal): Promise<BridgeDelivery[]> {
    const hydrated: BridgeDelivery[] = [];
    for (const delivery of deliveries) {
      signal.throwIfAborted();
      hydrated.push(await this.hydrateDelivery(delivery, signal));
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
      const matched = this.adapter?.cardAction?.(frame);
      const matchedPromise = Promise.resolve(matched);
      matchedPromise.catch(() => {});
      this.enqueue(this.prepare(lifetime).then(async () => {
        const handled = await matchedPromise;
        if (handled !== true && this.options.handleCardAction) {
          await this.options.handleCardAction(frame, lifetime);
        }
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
