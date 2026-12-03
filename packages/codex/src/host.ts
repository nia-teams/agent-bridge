import { isDeepStrictEqual } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { ActivityLease, IdleSleepGuard, PublicationQueue, FileChannel, hasDownloadableAttachments, mergeTools, resolveThreadPrompt, formatCurrentToolActivity, THINKING_ACTIVITY, type BridgeClient, type BridgeToolDefinition, type ThreadMessage, type CardAction, type ThreadCancel, type ActivityState } from '@nia-teams/agent-bridge-core';
import { AppServer, type JsonObject, type ServerMessage } from './app-server.js';
import { ThreadStore } from './threads.js';

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => JSON.stringify(key) + ':' + canonicalJson(item)).join(',') + '}';
  return JSON.stringify(value);
}
const NIA_TOOL_NAMESPACE = 'nia';
const NIA_TOOL_NAMESPACE_DESCRIPTION = 'Nia Teams GroupChat collaboration tools for reading or searching conversations, looking up organization members, creating chats or inviting members, canceling pending cards, reading share links, and invoking routines.';

export function dynamicToolSpecs(tools: BridgeToolDefinition[], provider: string) {
  if (provider !== 'openai') {
    return tools.map(({ name, description, inputSchema }) => ({ type: 'function' as const, name, description, inputSchema }));
  }
  const immediate = tools.filter(t => !t.deferLoading).map(({ name, description, inputSchema }) => ({ type: 'function' as const, name, description, inputSchema }));
  const deferred = tools.filter(t => t.deferLoading).map(({ name, description, inputSchema }) => ({ type: 'function' as const, name, description, inputSchema, deferLoading: true as const }));
  return deferred.length ? [...immediate, { type: 'namespace' as const, name: NIA_TOOL_NAMESPACE, description: NIA_TOOL_NAMESPACE_DESCRIPTION, tools: deferred }] : immediate;
}
export function toolsFingerprint(tools: unknown): string { return createHash('sha256').update(canonicalJson(tools)).digest('hex'); }

export type CodexBridge = Pick<BridgeClient, 'getContract' | 'credentials' | 'rpc' | 'onReady' | 'onThreadMessage' | 'onCardAction' | 'onThreadCancel' | 'verifyCardApproval'> & Partial<Pick<BridgeClient, 'registerWorkspaceHandler'>>;
export interface CodexOptions { configDir: string; cwd: string; model?: string; sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access'; fullAuto?: boolean; codexBin?: string; approvalTimeoutMs?: number; activityRefreshMs?: number; onError?: (error: Error) => void }
interface Turn { tools: BridgeToolDefinition[]; frame: ThreadMessage; batch: ThreadMessage[]; resumed: boolean; finishing?: boolean; id?: string; controller: AbortController; usedTool?: boolean; admitted?: boolean }
interface Thread { sessionTools?: BridgeToolDefinition[]; frame: ThreadMessage; codexId?: string; turn?: Turn; queued: ThreadMessage[]; items: Map<string, JsonObject> }
interface Approval { id: string | number; method: string; thread: Thread; turn: Turn; args: JsonObject; timer: ReturnType<typeof setTimeout> }

// Only known dialogue/bookkeeping items are safe to replay. New item types
// must be treated as potential tools until their side effects are understood.
function nonToolItem(item: JsonObject): boolean {
  return ['userMessage', 'agentMessage', 'reasoning', 'plan', 'contextCompaction'].includes(item?.type);
}

function itemActivity(item: JsonObject | undefined): string | undefined {
  switch (item?.type) {
    case 'reasoning': return THINKING_ACTIVITY;
    case 'commandExecution': return formatCurrentToolActivity('shell', { command: item.command });
    case 'fileChange': return formatCurrentToolActivity('edit', { path: Array.isArray(item.changes) ? item.changes[0]?.path : undefined });
    case 'webSearch': return formatCurrentToolActivity('web_search', { query: item.query });
    case 'mcpToolCall': {
      const name = typeof item.tool === 'string' && !item.tool.startsWith('mcp__') && typeof item.server === 'string' && item.server
        ? `mcp__${item.server}__${item.tool}` : item.tool;
      return formatCurrentToolActivity(name, item.arguments);
    }
    case 'dynamicToolCall': return formatCurrentToolActivity(item.tool, item.arguments);
    default: return undefined;
  }
}

/** Owns one Codex process with isolated durable GroupChat threads. */
export class CodexHost {
  readonly app: AppServer;
  private readonly lease: ActivityLease;
  private readonly store: ThreadStore;
  private readonly files: FileChannel;
  private readonly publications: PublicationQueue;
  private readonly threads = new Map<string, Thread>();
  private readonly operations = new Map<string, Promise<void>>();
  private readonly cards = new Map<string, Approval>();
  private readonly unregister: Array<() => void> = [];
  private readonly fullAuto: boolean;
  private closed = false;
  private readonly sleep = new IdleSleepGuard();
  constructor(private readonly bridge: CodexBridge, private readonly options: CodexOptions) {
    this.fullAuto = options.fullAuto ?? true;
    this.lease = new ActivityLease(bridge, { intervalMs: options.activityRefreshMs, onError: error => this.report(error) });
    this.app = new AppServer(options.codexBin);
    this.store = new ThreadStore(options.configDir);
    this.files = new FileChannel(bridge, options.configDir, options.cwd);
    this.publications = new PublicationQueue(bridge);
    this.app.onMessage = message => this.receive(message);
    this.app.onExit = error => { if (!this.closed) { this.report(error); void this.failTurns(error); } };
  }
  private report(error: unknown): void { this.options.onError?.(error instanceof Error ? error : new Error(String(error))); }
  async start(): Promise<void> {
    await this.store.load();
    await this.app.start();
    this.unregister.push(this.bridge.onThreadMessage(frame => this.message(frame)), this.bridge.onThreadCancel(frame => this.cancel(frame)), this.bridge.onCardAction(frame => this.action(frame)));
  }
  private serialize(id: string, fn: () => Promise<void>): Promise<void> {
    const task = (this.operations.get(id) ?? Promise.resolve()).catch(() => {}).then(fn);
    this.operations.set(id, task);
    void task.finally(() => { if (this.operations.get(id) === task) this.operations.delete(id); }).catch(() => {});
    return task;
  }
  private activity(thread: Thread, state: ActivityState, label?: string, errorMessage?: string): Promise<unknown> {
    if (state !== 'idle') {
      if (!thread.turn || thread.turn.finishing || thread.turn.controller.signal.aborted) return Promise.resolve();
      return this.lease.report(thread.frame.agentThreadId, thread.frame.sessionId, state, { label, signal: thread.turn.controller.signal });
    }
    this.lease.clear(thread.frame.agentThreadId);
    const frame = thread.turn?.frame ?? thread.frame;
    return this.bridge.rpc('thread.activity', { sessionId: frame.sessionId, state, deliveryId: frame.deliveryId, ...(label ? { label } : {}), ...(errorMessage ? { errorMessage } : {}) });
  }
  private sleepGuard(): void {
    const active = [...this.threads.values()].some(t => t.turn);
    this.sleep.setActive(active);
  }
  message(frame: ThreadMessage): Promise<void> {
    const previous = this.threads.get(frame.agentThreadId);
    if (previous && previous.frame.sessionId !== frame.sessionId) { this.lease.clear(frame.agentThreadId); previous.turn?.controller.abort(); }
    return this.serialize(frame.agentThreadId, async () => {
      if (this.closed) throw new Error('Codex host is closed');
      let thread = this.threads.get(frame.agentThreadId);
      if (thread && thread.frame.groupChatId !== frame.groupChatId) throw new Error('Thread GroupChat identity changed');
      if (thread && thread.frame.sessionId !== frame.sessionId) {
        await this.stopTurn(thread);
        thread.sessionTools = undefined;
      }
      if (!thread) { thread = { frame, queued: [], items: new Map() }; this.threads.set(frame.agentThreadId, thread); }
      thread.frame = frame;
      thread.sessionTools = frame.tools ?? thread.sessionTools;
      if (thread.turn) {
        try {
          if (!thread.turn.id || thread.turn.finishing || thread.queued.length || hasDownloadableAttachments(frame)) throw new Error('Turn cannot accept steering');
          const contract = this.bridge.getContract();
          if (contract && !isDeepStrictEqual(thread.turn.tools, mergeTools(contract.tools, thread.sessionTools))) throw new Error('Turn tool definitions changed');
          // An interrupted request may have reached Codex before its reply was lost.
          thread.turn.admitted = true;
          await this.app.request('turn/steer', { threadId: thread.codexId, expectedTurnId: thread.turn.id, input: this.input(resolveThreadPrompt(frame)) });
          thread.turn.frame = frame;
        } catch { thread.queued.push(frame); }
        return;
      }
      await this.begin(thread, [frame]);
    });
  }
  private input(text: string): JsonObject[] { return [{ type: 'text', text, text_elements: [] }]; }
  private async begin(thread: Thread, batch: ThreadMessage[], recovering?: Turn): Promise<void> {
    const frame = batch.at(-1)!;
    // Attempts share the delivery lifetime so cancellation also covers the handoff.
    const controller = recovering?.controller ?? new AbortController();
    controller.signal.throwIfAborted();
    const contract = this.bridge.getContract();
    if (!contract) throw new Error('Bridge contract is missing');
    // Resolve the effective provider before thread/start: custom providers may not
    // understand deferred dynamic tools (Codex #44984).
    const config = await this.app.request('config/read', { includeLayers: false, cwd: this.options.cwd });
    const provider = config.config?.model_provider ?? 'openai';
    const tools = recovering?.tools ?? mergeTools(contract.tools, thread.sessionTools);
    const dynamicTools = dynamicToolSpecs(tools, provider);
    const fingerprint = toolsFingerprint(dynamicTools);
    const common = { cwd: this.options.cwd, model: this.options.model, sandbox: this.options.sandbox ?? (this.fullAuto ? 'workspace-write' : 'read-only'), approvalPolicy: this.fullAuto ? 'never' : 'on-request', approvalsReviewer: 'user', developerInstructions: contract.systemPrompt };
    const saved = recovering ? undefined : this.store.get(frame.agentThreadId);
    if (saved && saved.groupChatId !== frame.groupChatId) throw new Error('Thread mapping belongs to a different GroupChat');
    // Register before resume so cancel/rotation can abort an in-flight open.
    const turn: Turn = { frame, tools, batch, resumed: false, controller };
    thread.turn = turn; thread.codexId = undefined; thread.items.clear(); this.sleepGuard();
    let codexId: string | undefined;
    try {
      let result: JsonObject | undefined;
      if (saved && saved.toolsFingerprint === fingerprint) {
        try { result = await this.app.request('thread/resume', { ...common, threadId: saved.codexThreadId }); }
        catch (error) { controller.signal.throwIfAborted(); this.report(error); }
      }
      controller.signal.throwIfAborted();
      turn.resumed = !!result;
      if (!result) result = await this.app.request('thread/start', { ...common, dynamicTools });
      const id = result.thread?.id ?? result.threadId;
      if (typeof id !== 'string' || !id) throw new Error('Codex did not return a thread id');
      codexId = id;
      controller.signal.throwIfAborted();
      const mapping = { protocolVersion: 3 as const, toolsFingerprint: fingerprint, codexThreadId: id, groupChatId: frame.groupChatId, updatedAt: new Date().toISOString() };
      if (!recovering) await this.store.set(frame.agentThreadId, mapping);
      controller.signal.throwIfAborted();
      thread.codexId = id;
      await this.activity(thread, 'executing', THINKING_ACTIVITY);
      controller.signal.throwIfAborted();
      const prompt = await this.files.batchPrompt(batch, controller.signal);
      controller.signal.throwIfAborted();
      const started = await this.app.request('turn/start', { threadId: id, input: this.input(prompt) });
      turn.id ??= started.turn?.id ?? started.turnId;
      if (!turn.id) throw new Error('Codex did not return a turn id');
      if (recovering) await this.store.set(frame.agentThreadId, mapping);
    } catch (error) {
      if (recovering) {
        if (thread.turn === turn) { thread.turn = recovering; thread.codexId = undefined; }
        if (codexId) {
          try { await this.app.request('thread/unsubscribe', { threadId: codexId }); }
          catch (cleanupError) { if (!controller.signal.aborted) this.report(cleanupError); }
        }
        throw error;
      }
      // The queued cancel/rotation owns final idle for an aborted opening.
      if (controller.signal.aborted) return;
      if (thread.turn === turn) thread.turn = undefined;
      turn.controller.abort(); this.sleepGuard();
      if (thread.codexId) await this.activity(thread, 'idle', undefined, String(error));
      throw error;
    }
  }

  private find(params: JsonObject): Thread | undefined { return [...this.threads.values()].find(t => t.codexId === (params.threadId ?? params.conversationId)); }
  private async receive(message: ServerMessage): Promise<void> {
    const p = message.params ?? {};
    const thread = this.find(p);
    if (message.id !== undefined) {
      if (message.method === 'item/tool/call') { await this.tool(message, thread); return; }
      if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'execCommandApproval', 'applyPatchApproval'].includes(message.method)) {
        await this.approval(message, thread); return;
      }
      this.app.respond(message.id, undefined, { code: -32601, message: 'Unsupported server request' }); return;
    }
    if (!thread?.turn || thread.turn.finishing) return;
    const turn = thread.turn;
    if (p.turnId && turn.id && p.turnId !== turn.id) return;
    turn.id ??= p.turnId ?? p.turn?.id;
    if (message.method === 'item/started' || message.method === 'item/completed') {
      if (p.item?.id) thread.items.set(p.item.id, p.item);
      if (p.item && !nonToolItem(p.item)) turn.usedTool = true;
      if (message.method === 'item/started') {
        const label = itemActivity(p.item);
        if (label && ![...this.cards.values()].some(c => c.thread === thread)) await this.activity(thread, 'executing', label);
      }
    }
    if (message.method === 'turn/completed') {
      if (turn.id && p.turn?.id !== turn.id) return;
      turn.finishing = true;
      const codexId = thread.codexId;
      this.lease.clear(thread.frame.agentThreadId);
      await this.serialize(thread.frame.agentThreadId, async () => {
        if (thread.turn !== turn) return;
        const frame = turn.frame;
        this.lease.clear(frame.agentThreadId);
        await this.cancelCards(thread);
        let failure = p.turn?.error ? p.turn.error.message ?? String(p.turn.error) : undefined;
        if (turn.resumed && !turn.usedTool && !turn.admitted && !turn.controller.signal.aborted &&
            p.turn?.status === 'failed' && p.turn.error?.codexErrorInfo === 'contextWindowExceeded' &&
            Array.isArray(p.turn.items) && p.turn.items.every(nonToolItem)) {
          try {
            await this.store.delete(frame.agentThreadId);
            turn.controller.signal.throwIfAborted();
            await this.app.request('thread/unsubscribe', { threadId: codexId });
            if (thread.turn === turn) thread.codexId = undefined;
            await this.begin(thread, turn.batch, turn);
            return;
          } catch (error) {
            if (turn.controller.signal.aborted || thread.turn !== turn) return;
            failure = error instanceof Error ? error.message : String(error);
          }
        }
        try {
          this.lease.clear(frame.agentThreadId);
          await this.publications.enqueue({ niaSessionId: frame.sessionId, toolCallId: `turn:${codexId}:${turn.id}`, activityAfter: { state: 'idle', deliveryId: frame.deliveryId, ...(failure !== undefined ? { errorMessage: failure } : {}) }, shouldSyncActivity: () => thread.turn === turn && thread.frame.sessionId === frame.sessionId, signal: turn.controller.signal });
        } catch (error) {
          if (turn.controller.signal.aborted) return;
          this.report(error);
          await this.activity(thread, 'idle', undefined, String(error));
        }
        turn.controller.abort();
        thread.turn = undefined; this.sleepGuard();
        if (thread.queued.length) {
          const sessionId = thread.queued[0]!.sessionId;
          const boundary = thread.queued.findIndex(frame => frame.sessionId !== sessionId);
          await this.begin(thread, thread.queued.splice(0, boundary === -1 ? thread.queued.length : boundary));
        }
      });
    }
  }
  private async tool(message: ServerMessage, thread?: Thread): Promise<void> {
    const p = message.params ?? {};
    const id = message.id!;
    try {
      if (!thread?.turn || thread.turn.finishing || p.turnId !== thread.turn.id) throw new Error('No matching active GroupChat turn');
      const turn = thread.turn;
      turn.usedTool = true;
      const args = p.arguments;
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Expected object arguments');
      if (p.namespace !== null && p.namespace !== undefined && p.namespace !== NIA_TOOL_NAMESPACE) throw new Error('Unknown GroupChat tool namespace');
      turn.controller.signal.throwIfAborted();
      if (!turn.tools.some(tool => tool.name === p.tool)) throw new Error('Unknown GroupChat tool');
      let content: string; let isError = false;
      const toolCallId = String(p.callId ?? randomUUID());
      if (p.tool === 'send_message') {
        const frame = thread.frame;
        const activityAfter = this.lease.afterPublication(frame.agentThreadId, frame.sessionId, { state: 'executing', label: THINKING_ACTIVITY }, turn.controller.signal);
        await this.publications.enqueue({ niaSessionId: frame.sessionId, toolCallId, arguments: args, activityAfter, shouldSyncActivity: () => !turn.controller.signal.aborted && thread.turn === turn && !turn.finishing && thread.frame.sessionId === frame.sessionId, signal: turn.controller.signal });
        content = '消息已发布到聊天';
      } else {
        const result = await this.files.callTool(thread.frame.sessionId, toolCallId, p.tool, args, turn.controller.signal);
        content = typeof result.content === 'string' ? result.content : JSON.stringify(result);
        isError = Boolean(result.isError);
      }
      this.app.respond(id, { contentItems: [{ type: 'inputText', text: content }], success: !isError });
    } catch (error) { this.app.respond(id, { contentItems: [{ type: 'inputText', text: String(error) }], success: false }); }
  }
  private decision(method: string, accepted: boolean): JsonObject {
    return { decision: method.startsWith('item/') ? (accepted ? 'accept' : 'decline') : (accepted ? 'approved' : { denied: { rejection: 'Not approved by Nia Teams' } }) };
  }
  private async approval(message: ServerMessage, thread?: Thread): Promise<void> {
    const p = message.params ?? {}, id = message.id!;
    if (!thread?.turn || thread.turn.finishing || thread.turn.controller.signal.aborted || (p.turnId && p.turnId !== thread.turn.id)) { this.app.respond(id, this.decision(message.method, false)); return; }
    thread.turn.usedTool = true;
    if (this.fullAuto) { this.app.respond(id, this.decision(message.method, true)); return; }
    const cardId = `agent_bridge:${this.bridge.credentials.teamId}:codex:${randomUUID()}`;
    const item = thread.items.get(p.itemId ?? p.callId);
    const args = { threadId: thread.codexId, turnId: thread.turn.id, requestId: id, method: message.method, request: p, ...(item ? { item } : {}) };
    const card: Approval = { id, method: message.method, thread, turn: thread.turn, args, timer: setTimeout(() => { void this.finishCard(cardId, false).catch(e => this.report(e)); }, this.options.approvalTimeoutMs ?? 300_000) };
    this.cards.set(cardId, card);
    try {
      await this.activity(thread, 'waiting', '等待确认');
      const command = Array.isArray(p.command) ? p.command.join(' ') : p.command;
      await this.bridge.rpc('card.upsert', { sessionId: thread.frame.sessionId, toolCallId: `approval:${cardId}`, cardId, title: command ? 'Allow Codex command?' : 'Allow Codex file changes?', subtitle: command ?? p.grantRoot ?? p.cwd ?? this.options.cwd, description: JSON.stringify({ request: p, item }, null, 2).slice(0, 48_000), actionLabel: '允许执行', verifyToolName: 'codex.approval', verifyArguments: args }, AbortSignal.timeout(10_000));
      if (!this.cards.has(cardId)) await this.bridge.rpc('card.cancel', { sessionId: thread.frame.sessionId, cardId });
    } catch (error) { await this.finishCard(cardId, false); this.report(error); }
  }
  async action(action: CardAction): Promise<void> {
    const card = this.cards.get(action.cardId);
    if (!card || action.sessionId !== card.thread.frame.sessionId || action.agentThreadId !== card.thread.frame.agentThreadId || action.groupChatId !== card.thread.frame.groupChatId) return;
    let accepted = false;
    if (action.decision === 'approved') {
      try { await this.bridge.verifyCardApproval(action._meta, { server: 'agent-bridge', tool: 'codex.approval', arguments: card.args, expectedCardId: action.cardId }); accepted = true; }
      catch (error) { this.report(error); }
    }
    await this.finishCard(action.cardId, accepted);
  }
  private async finishCard(cardId: string, accepted: boolean): Promise<void> {
    const card = this.cards.get(cardId); if (!card) return;
    this.cards.delete(cardId); clearTimeout(card.timer);
    this.app.respond(card.id, this.decision(card.method, accepted));
    try { await this.bridge.rpc('card.cancel', { sessionId: card.thread.frame.sessionId, cardId }, AbortSignal.timeout(5000)); }
    catch (error) { this.report(error); }
    if (card.thread.turn === card.turn && !card.turn.controller.signal.aborted && ![...this.cards.values()].some(c => c.thread === card.thread)) await this.activity(card.thread, 'executing', THINKING_ACTIVITY);
  }
  private async cancelCards(thread: Thread): Promise<void> {
    await Promise.all([...this.cards].filter(([, c]) => c.thread === thread).map(([id]) => this.finishCard(id, false)));
  }
  private async stopTurn(thread: Thread): Promise<void> {
    const turn = thread.turn;
    turn?.controller.abort(); thread.queued.length = 0;
    await this.cancelCards(thread);
    if (turn?.id && thread.codexId) { try { await this.app.request('turn/interrupt', { threadId: thread.codexId, turnId: turn.id }); } catch (error) { this.report(error); } }
    thread.turn = undefined; this.sleepGuard();
    await this.activity(thread, 'idle');
  }
  cancel(frame: ThreadCancel): Promise<void> {
    // Abort before taking the per-thread lock: a publication retry must not block cancellation.
    const thread = this.threads.get(frame.agentThreadId);
    const matches = (candidate?: Thread): candidate is Thread => candidate?.frame.sessionId === frame.sessionId && candidate.frame.groupChatId === frame.groupChatId;
    if (matches(thread)) thread.turn?.controller.abort();
    return this.serialize(frame.agentThreadId, async () => {
      const current = this.threads.get(frame.agentThreadId);
      if (!matches(current)) return;
      current.sessionTools = undefined;
      await this.stopTurn(current);
    });
  }
  private async failTurns(error: Error): Promise<void> {
    for (const thread of this.threads.values()) {
      thread.turn?.controller.abort(); thread.turn = undefined; thread.queued.length = 0;
      for (const [id, card] of this.cards) if (card.thread === thread) { clearTimeout(card.timer); this.cards.delete(id); void this.bridge.rpc('card.cancel', { sessionId: thread.frame.sessionId, cardId: id }).catch(e => this.report(e)); }
      await this.activity(thread, 'idle', undefined, error.message).catch(e => this.report(e));
    }
    this.sleepGuard();
  }
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const off of this.unregister) off();
    this.lease.close();
    this.publications.close(); this.files.close();
    await Promise.all([...this.threads.values()].map(t => this.stopTurn(t).catch(e => this.report(e))));
    this.threads.clear(); this.app.close(); this.sleep.close();
  }
}
