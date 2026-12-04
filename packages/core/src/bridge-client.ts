import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { createWorkloadOidcVerifier } from '@nia-teams/mcp-sdk/auth';
import type { ExpectedHumanActionContext, WorkloadOidcVerifier } from '@nia-teams/mcp-sdk/auth';
import { ChatStore, isChatRequestType } from './chat-store.js';
import { unsigned } from './chat-patch.js';
import { acquireLease } from './pairing.js';
import { diagnosticText } from './errors.js';
import { fileChannelTool } from './file-channel.js';
import { formatThreadMessage } from './format.js';
import { stableExternalAgentThreadId } from './crypto.js';
import { MAX_FRAME_BYTES, rpcRequest } from './rpc-frame.js';
import type { BridgeContract, BridgeToolDefinition, Credentials, ThreadMessage, CardAction, ThreadCancel, PushFrame, ReadyFrame, RpcMethod, WorkspaceRequest, WorkspaceResult, ChatRequest, ChatResult, ChatMessage, AgentBridgeThreadMessage, AgentBridgeThreadMessageFrame, ThreadAttachment } from './types.js';
import type { WorkspaceHandler } from './workspace.js';

type Handler<T> = (frame: T) => void | Promise<void>;
interface WorkspaceRegistration { handler: WorkspaceHandler; controller: AbortController }
interface PendingRpc { resolve: (result: Record<string, unknown>) => void; reject: (error: Error) => void }
export interface BridgeClientOptions {
  clientName?: string; avatar?: string; chatStoreDir?: string;
  heartbeatMs?: number; idleTimeoutMs?: number; reconnectBaseMs?: number; reconnectMaxMs?: number;
  rpcTimeoutMs?: number; dedupLimit?: number; onError?: (error: Error) => void;
}
export class BridgeRpcError extends Error {
  constructor(readonly code: string, message: string, readonly retryable: boolean) { super(message); }
}
function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function validTools(value: unknown): value is BridgeToolDefinition[] {
  return Array.isArray(value) && value.every(t => record(t) && typeof t.name === 'string' && t.name.trim().length > 0
    && typeof t.description === 'string' && record(t.inputSchema) && (t.deferLoading === undefined || typeof t.deferLoading === 'boolean'));
}
type WirePush = AgentBridgeThreadMessageFrame | CardAction | ThreadCancel;
const WAKEUP_LIMIT = 21; // Up to 20 prior messages and the trigger.
function validThreadTrigger(value: Record<string, unknown>, localStorage: boolean, hasMessages: boolean): boolean {
  const { triggerMessageId, throughSeq, triggerOnly } = value;
  const hasWatermark = typeof throughSeq === 'number';
  if (hasMessages || (!hasWatermark && triggerOnly !== true)) return typeof triggerMessageId === 'string';
  if (!localStorage) return false;
  // Only a numeric watermark gives ChatStore enough information to recover an omitted trigger ID.
  if (triggerMessageId === undefined || triggerMessageId === '') return hasWatermark;
  return typeof triggerMessageId === 'string';
}
function validPush(value: Record<string, unknown>, teamId: string, localStorage: boolean): value is Record<string, unknown> & WirePush {
  if (value.protocolVersion !== 3 || typeof value.deliveryId !== 'string' || !value.deliveryId || typeof value.sessionId !== 'string' || !/^[a-f\d]{24}$/i.test(value.sessionId)
    || typeof value.groupChatId !== 'string' || !/^[a-f\d]{24}$/i.test(value.groupChatId)
    || value.agentThreadId !== stableExternalAgentThreadId(value.groupChatId, teamId)) return false;
  switch (value.type) {
    case 'thread.message': return (value.prompt === undefined || typeof value.prompt === 'string') && (value.reason === 'message' || value.reason === 'joined')
      && (value.afterSeq === undefined || unsigned(value.afterSeq)) && (value.throughSeq === undefined || unsigned(value.throughSeq))
      && (value.triggerOnly === undefined || typeof value.triggerOnly === 'boolean')
      && (value.extraContext === undefined || typeof value.extraContext === 'string')
      && (value.tools === undefined || validTools(value.tools))
      && record(value.groupChat) && typeof value.groupChat.title === 'string' && typeof value.groupChat.url === 'string'
      && Array.isArray(value.groupChat.members) && value.groupChat.members.every(m => record(m) && typeof m.name === 'string' && typeof m.id === 'string')
      && (value.invokedBy === undefined || (record(value.invokedBy) && typeof value.invokedBy.userName === 'string' && (value.invokedBy.userId === undefined || typeof value.invokedBy.userId === 'string')))
      && Array.isArray(value.messages)
      && validThreadTrigger(value, localStorage, value.messages.length > 0)
      && value.messages.every(m => record(m) && typeof m.id === 'string' && typeof m.content === 'string' && typeof m.authorName === 'string' && typeof m.createdAt === 'string'
        && ['human', 'agent', 'system'].includes(String(m.kind)) && (m.attachments === undefined || (Array.isArray(m.attachments) && m.attachments.every(a => record(a) && typeof a.name === 'string' && (typeof a.url === 'string' || typeof a.downloadUrl === 'string' || (localStorage && typeof a.attachmentId === 'string')) && (a.downloadUrl === undefined || typeof a.downloadUrl === 'string')))));
    case 'card.action': return typeof value.cardId === 'string' && value.cardId.startsWith(`agent_bridge:${teamId}:`)
      && ['approved', 'canceled'].includes(String(value.decision)) && record(value.clickedBy) && typeof value.clickedBy.userId === 'string' && typeof value.clickedBy.name === 'string'
      && (value._meta === undefined || record(value._meta));
    case 'thread.cancel': return value.reason === 'user_aborted' || value.reason === 'removed_from_group';
    default: return false;
  }
}

function storedAttachment(value: unknown): ThreadAttachment[] {
  if (!record(value) || typeof value.name !== 'string') return [];
  // Pull deliveries only use ChatStore files, including when a local download failed.
  const { name, attachmentId, mimeType, size, transcript } = value;
  return [{ name, mimeType: typeof mimeType === 'string' ? mimeType : 'application/octet-stream', size: unsigned(size) ? size : 0,
    ...(typeof attachmentId === 'string' && { attachmentId }), ...(typeof transcript === 'string' && { transcript }) }];
}
function storedMessage(value: ChatMessage): AgentBridgeThreadMessage[] {
  const { id, kind, authorId, authorName, replyToMessageId, content, createdAt, attachments, questions } = value;
  if ((kind !== 'human' && kind !== 'agent' && kind !== 'system') || typeof authorName !== 'string'
    || typeof content !== 'string' || typeof createdAt !== 'string') return [];
  return [{ id, kind, authorName, content, createdAt,
    ...(typeof authorId === 'string' && { authorId }), ...(typeof replyToMessageId === 'string' && { replyToMessageId }),
    ...(Array.isArray(attachments) && { attachments: attachments.flatMap(storedAttachment) }),
    ...(Array.isArray(questions) && { questions: structuredClone(questions) }) }];
}

async function hydrateThreadMessage(frame: AgentBridgeThreadMessageFrame, store: ChatStore): Promise<ThreadMessage> {
  let messages: AgentBridgeThreadMessage[];
  try { messages = (await store.wakeupMessages(frame.groupChatId, { ...frame, limit: WAKEUP_LIMIT })).flatMap(storedMessage); }
  catch { throw new Error('Could not read the local GroupChat wakeup slice'); }
  const trigger = frame.triggerMessageId ? messages.find(message => message.id === frame.triggerMessageId) : messages.at(-1);
  const triggerMessageId = frame.triggerMessageId || trigger?.id || '';
  if (frame.extraContext) {
    messages.splice(trigger ? messages.indexOf(trigger) : 0, 0, {
      id: `system:extra-context:${triggerMessageId}`, kind: 'system', authorName: 'Nia Teams', content: frame.extraContext,
      createdAt: trigger?.createdAt ?? messages[0]?.createdAt ?? new Date().toISOString(),
    });
  }
  const invokedBy = frame.invokedBy ?? (trigger && { userId: trigger.authorId, userName: trigger.authorName });
  const hydrated: ThreadMessage = { ...frame, triggerMessageId, messages, ...(invokedBy && { invokedBy }) };
  hydrated.prompt = [frame.prompt, formatThreadMessage(hydrated, { includeQuestions: true })].filter(Boolean).join('\n\n');
  return hydrated;
}

function rpcAbortError(signal: AbortSignal): Error {
  const timeout = signal.reason instanceof Error && signal.reason.name === 'TimeoutError';
  return new Error(timeout ? 'Agent Bridge RPC timeout' : 'Agent Bridge RPC aborted', { cause: signal.reason });
}

/** One host connection. Call start after installing push handlers; close is terminal. */
export class BridgeClient {
  private contract?: BridgeContract;
  getContract(): BridgeContract | undefined { return this.contract; }
  isReady(): boolean { return this.ready && this.socket?.readyState === WebSocket.OPEN; }
  private socket?: WebSocket;
  private workspace?: WorkspaceRegistration;
  private readonly chatStore?: ChatStore;
  readonly resolveStoredAttachment?: ChatStore['localAttachment'];
  private verifier?: WorkloadOidcVerifier;
  private readonly lifetime = new AbortController();
  private connecting?: Promise<void>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private attempt = 0;
  private ready = false;
  private lastReceived = 0;
  private readonly pending = new Map<string, PendingRpc>();
  private readonly delivered = new Map<string, string>();
  private readonly accepting = new Map<string, Promise<void>>();
  private readonly preparing = new Map<string, Promise<ThreadMessage>>();
  private readonly readyHandlers = new Set<Handler<ReadyFrame>>();
  private readonly messageHandlers = new Set<Handler<ThreadMessage>>();
  private readonly cardHandlers = new Set<Handler<CardAction>>();
  private readonly cancelHandlers = new Set<Handler<ThreadCancel>>();
  private readonly closed: Promise<Error | undefined>;
  private resolveClosed!: (error?: Error) => void;
  constructor(readonly credentials: Credentials, private readonly options: BridgeClientOptions = {}) {
    const chatStoreDir = options.chatStoreDir ?? process.env.NIA_CHAT_STORE_DIR;
    if (options.chatStoreDir !== undefined && !options.chatStoreDir.trim()) throw new Error('--chat-store-dir requires a path');
    if (chatStoreDir?.trim()) {
      this.chatStore = new ChatStore(chatStoreDir, credentials.serverUrl, this.lifetime.signal, error => this.report(error));
      this.resolveStoredAttachment = this.chatStore.localAttachment.bind(this.chatStore);
    }
    this.closed = new Promise(resolve => { this.resolveClosed = resolve; });
  }
  /** Resolves only on terminal shutdown, never on a reconnectable disconnect. */
  whenClosed(): Promise<Error | undefined> { return this.closed; }
  onReady(handler: Handler<ReadyFrame>): () => void { this.readyHandlers.add(handler); return () => { this.readyHandlers.delete(handler); }; }
  onThreadMessage(handler: Handler<ThreadMessage>): () => void { this.messageHandlers.add(handler); return () => { this.messageHandlers.delete(handler); }; }
  onCardAction(handler: Handler<CardAction>): () => void { this.cardHandlers.add(handler); return () => { this.cardHandlers.delete(handler); }; }
  onThreadCancel(handler: Handler<ThreadCancel>): () => void { this.cancelHandlers.add(handler); return () => { this.cancelHandlers.delete(handler); }; }
  /** Register before start so hello advertises support on the first connection. */
  registerWorkspaceHandler(handler: WorkspaceHandler): () => void {
    if (this.workspace) throw new Error('Agent Bridge workspace handler is already registered');
    const workspace = { handler, controller: new AbortController() };
    this.workspace = workspace;
    return () => {
      workspace.controller.abort();
      if (this.workspace === workspace) this.workspace = undefined;
    };
  }
  workspaceExcludes(target: string): Promise<boolean> {
    return this.chatStore?.excludesWorkspaceTarget(target) ?? Promise.resolve(false);
  }
  private report(error: unknown): void {
    try { this.options.onError?.(error instanceof Error ? error : new Error(String(error))); } catch { /* Diagnostics must not break delivery. */ }
  }
  /** Initial failure is surfaced to the caller and also schedules a reconnect. */
  start(): Promise<void> {
    if (this.lifetime.signal.aborted) return Promise.reject(new Error('Agent Bridge is closed'));
    if (this.ready) return Promise.resolve();
    if (this.connecting) return this.connecting;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; }
    const task = this.connect();
    this.connecting = task;
    void task.then(() => { this.connecting = undefined; }, error => {
      this.connecting = undefined; this.report(error); this.scheduleReconnect();
    });
    return task;
  }
  private scheduleReconnect(): void {
    if (this.lifetime.signal.aborted || this.reconnectTimer) return;
    const maximum = this.options.reconnectMaxMs ?? 30_000;
    const base = Math.min(maximum, (this.options.reconnectBaseMs ?? 1000) * 2 ** Math.min(this.attempt++, 12));
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = undefined; void this.start().catch(() => {}); }, base * (0.75 + Math.random() * 0.5));
  }
  private async connect(): Promise<void> {
    if (this.chatStore) { await this.chatStore.initialize(); this.lifetime.signal.throwIfAborted(); }
    const lease = await acquireLease(this.credentials, this.lifetime.signal, this.options);
    this.lifetime.signal.throwIfAborted();
    const socket = new WebSocket(lease.gatewayUrl, { maxPayload: MAX_FRAME_BYTES, handshakeTimeout: 15_000, followRedirects: false });
    this.socket = socket;
    await new Promise<void>((resolve, reject) => {
      let established = false, idleTimeout = false;
      let workspace: WorkspaceRegistration | undefined;
      const connection = new AbortController();
      let lastSocketError: unknown;
      const timer = setTimeout(() => { reject(new Error('Agent Bridge ready timeout')); socket.terminate(); }, 15_000);
      const stop = (): void => { socket.terminate(); };
      this.lifetime.signal.addEventListener('abort', stop, { once: true });
      socket.on('open', () => {
        workspace = this.workspace;
        const capabilities = [...(workspace ? ['live-origin'] : []), ...(this.chatStore ? ['external-chat-storage'] : [])];
        try { this.send({ type: 'hello', protocolVersion: 3, teamId: this.credentials.teamId, lease: lease.lease, hostLabel: this.credentials.hostLabel,
          ...(capabilities.length ? { capabilities } : {}) }); }
        catch (error) { reject(error); socket.terminate(); }
      });
      socket.on('message', (data, binary) => {
        if (binary) { socket.close(4400, 'binary frames unsupported'); return; }
        let value: unknown;
        try { value = JSON.parse(data.toString()); } catch { socket.close(4400, 'invalid JSON'); return; }
        if (!record(value) || value.protocolVersion !== 3) { socket.close(4400, 'invalid frame'); return; }
        this.lastReceived = Date.now();
        if (!established) {
          const frame = value as unknown as ReadyFrame;
          if (frame.type !== 'ready' || frame.agent?.teamId !== this.credentials.teamId || frame.issuer !== this.credentials.issuer || typeof frame.connectionGeneration !== 'string'
            || typeof frame.systemPrompt !== 'string' || !frame.systemPrompt.trim() || !validTools(frame.tools)) {
            socket.close(4401, 'invalid ready'); return;
          }
          this.contract = { systemPrompt: frame.systemPrompt, tools: frame.tools.map(fileChannelTool) };
          this.verifier = createWorkloadOidcVerifier({ issuer: frame.issuer, jwksUrl: new URL('/oauth2/jwks', this.credentials.serverUrl).href });
          established = true; this.ready = true; this.attempt = 0; clearTimeout(timer);
          const idleTimeoutMs = this.options.idleTimeoutMs ?? 60_000;
          this.heartbeat = setInterval(() => {
            if (Date.now() - this.lastReceived > idleTimeoutMs) {
              if (!idleTimeout) {
                idleTimeout = true;
                this.report(new Error(`Agent Bridge heartbeat idle timeout (${idleTimeoutMs}ms without incoming frames); reconnecting`));
              }
              socket.terminate(); return;
            }
            try { this.send({ type: 'heartbeat', protocolVersion: 3, at: Date.now() }); }
            catch (error) { lastSocketError = error; socket.terminate(); }
          }, this.options.heartbeatMs ?? 20_000);
          resolve();
          for (const handler of this.readyHandlers) void Promise.resolve().then(() => handler(frame)).catch(error => this.report(error));
          return;
        }
        if (value.type === 'workspace.stat' || value.type === 'workspace.read') {
          void this.receiveWorkspace(value, socket, connection.signal, workspace).catch(error => this.report(error));
          return;
        }
        if (this.chatStore && isChatRequestType(value.type)) {
          void this.receiveChat(value, socket, connection.signal, this.chatStore).catch(error => this.report(error));
          return;
        }
        void this.receive(value, socket).catch(error => this.report(error));
      });
      socket.on('error', error => {
        if (established) lastSocketError = error;
        else reject(error);
        socket.terminate();
      });
      socket.on('close', (code, reason) => {
        connection.abort();
        clearTimeout(timer); this.lifetime.signal.removeEventListener('abort', stop);
        const closeReason = diagnosticText(reason.toString('utf8'));
        const details = `${code}${closeReason ? `, reason=${closeReason}` : ''}`;
        const cause = code === 1000 || code === 1001 ? undefined : lastSocketError;
        if (this.socket === socket) {
          this.ready = false; this.verifier = undefined; this.socket = undefined;
          if (this.heartbeat) clearInterval(this.heartbeat);
          this.heartbeat = undefined;
          for (const pending of this.pending.values()) pending.reject(new Error('Agent Bridge disconnected'));
          this.pending.clear();
          // A superseded host must not compete with its replacement indefinitely.
          if (code === 4409) this.close(new BridgeRpcError('host_superseded', `Agent Bridge host superseded (4409${closeReason ? ': ' + closeReason : ''}); another host replaced this daemon`, false));
          else {
            if (established && !this.lifetime.signal.aborted && (!idleTimeout || closeReason || cause !== undefined)) {
              this.report(new Error(`Agent Bridge disconnected (${details}); reconnecting`, cause === undefined ? undefined : { cause }));
            }
            this.scheduleReconnect();
          }
        }
        if (!established) reject(new Error(`Agent Bridge disconnected before ready (${details})`));
      });
    });
  }
  private send(frame: unknown): void {
    if (this.socket?.readyState !== WebSocket.OPEN) throw new Error('Agent Bridge is not connected');
    const text = JSON.stringify(frame);
    if (Buffer.byteLength(text) > MAX_FRAME_BYTES) throw new BridgeRpcError('invalid_request', 'Agent Bridge frame exceeds 512 KB', false);
    this.socket.send(text);
  }
  private async receiveWorkspace(value: Record<string, unknown>, socket: WebSocket, signal: AbortSignal, workspace?: WorkspaceRegistration): Promise<void> {
    if (typeof value.requestId !== 'string' || !value.requestId || typeof value.path !== 'string'
      || (value.type === 'workspace.read' && (typeof value.uploadUrl !== 'string' || typeof value.maxBytes !== 'number' || !Number.isSafeInteger(value.maxBytes) || value.maxBytes < 0))) {
      socket.close(4400, 'invalid workspace request'); return;
    }
    const request = value as unknown as WorkspaceRequest;
    const unavailable: WorkspaceResult = { type: request.type === 'workspace.stat' ? 'workspace.stat.result' : 'workspace.read.result',
      protocolVersion: 3, requestId: request.requestId, ok: false, errorCode: 'unavailable' };
    let result: WorkspaceResult | undefined = unavailable;
    if (workspace && !workspace.controller.signal.aborted) {
      try { result = await workspace.handler(request, AbortSignal.any([signal, workspace.controller.signal])); }
      catch { /* Do not send or log the local path, URL or ticket. */ }
    }
    if (result && this.socket === socket && this.isReady()) this.send(result);
  }
  private async receiveChat(value: Record<string, unknown>, socket: WebSocket, signal: AbortSignal, store: ChatStore): Promise<void> {
    if (typeof value.requestId !== 'string' || !value.requestId || value.requestId.length > 128) {
      socket.close(4400, 'invalid chat request'); return;
    }
    const result = await store.handle(value, signal);
    if (!result || this.socket !== socket || !this.isReady()) return;
    try { this.send(result); }
    catch (error) {
      if (!(error instanceof BridgeRpcError) || error.code !== 'invalid_request') throw error;
      const type = `${value.type as ChatRequest['type']}.result` as const;
      const failure: ChatResult = { type, protocolVersion: 3, requestId: value.requestId, ok: false, errorCode: 'limit_exceeded' };
      this.send(failure);
    }
  }
  private async receive(value: Record<string, unknown>, socket: WebSocket): Promise<void> {
    if (value.type === 'heartbeat') return;
    if (value.type === 'rpc.response') {
      if (typeof value.requestId !== 'string' || typeof value.ok !== 'boolean') { socket.close(4400, 'invalid RPC response'); return; }
      const pending = this.pending.get(value.requestId);
      if (!pending) return;
      this.pending.delete(value.requestId);
      if (value.ok) pending.resolve(record(value.result) ? value.result : {});
      else {
        const error = record(value.error) ? value.error : {};
        pending.reject(new BridgeRpcError(String(error.code ?? 'RPC_ERROR'), String(error.message ?? 'Agent Bridge RPC failed'), error.retryable === true));
      }
      return;
    }
    if (!validPush(value, this.credentials.teamId, this.chatStore !== undefined)) { socket.close(4400, 'invalid push'); return; }
    const frame = value;
    const key = `${frame.sessionId}:${frame.deliveryId}`;
    if (!this.delivered.has(key)) {
      let task = this.accepting.get(key);
      if (!task) {
        task = (async () => {
          const handlers = frame.type === 'thread.message' ? this.messageHandlers : frame.type === 'card.action' ? this.cardHandlers : this.cancelHandlers;
          if (handlers.size === 0) throw new Error(`No handler for ${frame.type}; delivery not acknowledged`);
          const prior = this.preparing.get(frame.agentThreadId);
          let accepted: PushFrame;
          if (frame.type === 'thread.message' && !frame.messages.length && (frame.throughSeq !== undefined || frame.triggerOnly) && this.chatStore) {
            const store = this.chatStore;
            const preparation = prior ? prior.catch(() => {}).then(() => hydrateThreadMessage(frame, store)) : hydrateThreadMessage(frame, store);
            this.preparing.set(frame.agentThreadId, preparation);
            try { accepted = await preparation; }
            finally { if (this.preparing.get(frame.agentThreadId) === preparation) this.preparing.delete(frame.agentThreadId); }
          } else {
            // Don't let a following push overtake a local read. Never wait for handler completion here.
            if (prior) await prior.catch(() => {});
            accepted = frame as PushFrame; // Validation requires a string trigger ID for non-pull deliveries.
          }
          this.lifetime.signal.throwIfAborted();
          for (const handler of handlers) await (handler as Handler<PushFrame>)(accepted);
          this.delivered.set(key, frame.sessionId);
          while (this.delivered.size > (this.options.dedupLimit ?? 2000)) this.delivered.delete(this.delivered.keys().next().value!);
        })();
        this.accepting.set(key, task);
        void task.finally(() => { this.accepting.delete(key); }).catch(() => {});
      }
      await task;
    }
    // Reply only to the delivering socket. Reconnect replay gets its own ack.
    if (this.socket === socket && this.ready) this.send({ type: 'ack', protocolVersion: 3, sessionId: frame.sessionId, deliveryId: frame.deliveryId });
  }
  private waitUntilReady(signal?: AbortSignal): Promise<void> {
    if (this.lifetime.signal.aborted) return Promise.reject(this.lifetime.signal.reason);
    if (signal?.aborted) return Promise.reject(rpcAbortError(signal));
    if (this.ready && this.socket?.readyState === WebSocket.OPEN) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const finish = (error?: unknown): void => {
        clearTimeout(timer); off();
        signal?.removeEventListener('abort', aborted);
        this.lifetime.signal.removeEventListener('abort', closed);
        if (error !== undefined) reject(error); else resolve();
      };
      const off = this.onReady(() => finish());
      const aborted = (): void => finish(rpcAbortError(signal!));
      const closed = (): void => finish(this.lifetime.signal.reason);
      const timer = setTimeout(() => finish(new Error('Agent Bridge ready timeout')), this.options.rpcTimeoutMs ?? 30_000);
      signal?.addEventListener('abort', aborted, { once: true });
      this.lifetime.signal.addEventListener('abort', closed, { once: true });
    });
  }
  async rpc(method: RpcMethod, params: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    // Wait for the handshake when reconnecting. Never replay an RPC already sent:
    // only the publication owner can safely retry with its idempotency key.
    await this.waitUntilReady(signal);
    if (signal?.aborted) throw rpcAbortError(signal);
    this.lifetime.signal.throwIfAborted();
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const finish = (error?: Error, result?: Record<string, unknown>): void => {
        clearTimeout(timer); signal?.removeEventListener('abort', aborted); this.pending.delete(requestId);
        if (error) reject(error); else resolve(result ?? {});
      };
      const aborted = (): void => finish(rpcAbortError(signal!));
      const timer = setTimeout(() => finish(new Error('Agent Bridge RPC timeout')), this.options.rpcTimeoutMs ?? 30_000);
      this.pending.set(requestId, { resolve: result => finish(undefined, result), reject: error => finish(error) });
      signal?.addEventListener('abort', aborted, { once: true });
      try { this.send(rpcRequest(requestId, method, params)); }
      catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
    });
  }
  verifyCardApproval(meta: Record<string, unknown> | undefined, expected: ExpectedHumanActionContext) {
    if (!this.verifier) return Promise.reject(new Error('Agent Bridge OIDC verifier is not ready'));
    return this.verifier.verifyHumanActionContext(meta, expected);
  }
  close(error?: Error): void {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort(error ?? new Error('Agent Bridge closed'));
    this.resolveClosed(error); this.ready = false; this.verifier = undefined;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const pending of this.pending.values()) pending.reject(new Error('Agent Bridge closed'));
    this.pending.clear(); this.readyHandlers.clear(); this.socket?.terminate();
  }
}
