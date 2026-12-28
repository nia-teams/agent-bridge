import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import {
  BridgeHttp,
  callBridgeTool,
  cancelBridgeCard,
  fetchBridgeTools,
  formatError,
  isBridgeSessionId,
  upsertBridgeCard,
  verifyConfirmationToken,
} from '@nia-teams/agent-bridge-core';
import type {
  BridgeCardAction,
  BridgeCardCancelRequest,
  BridgeDelivery,
  BridgeDispatch,
  BridgeTool,
  Credentials,
  SessionAdapter,
  SessionAdapterOptions,
} from '@nia-teams/agent-bridge-core';
import type {
  Agent,
  AgentContext,
  AgentHandle,
  AgentOptions,
  ApprovalOutcome,
  ApprovalRequest,
  AssistantStreamFrame,
  HostContext,
  QuestionAnswer,
  QuestionIntent,
  QuestionRequest,
  SessionEvent,
  ToolContext,
  ToolDefinition,
  UserMessage,
} from './dsh-types.js';
import { DshTranscript, dshFailure, sanitizeModel, validId } from './events.js';
import { UserQuestionError, formatQuestions, parseQuestionReply } from './questions.js';
import {
  NIA_CALL_TOOL_DESCRIPTION,
  NIA_CALL_TOOL_NAME,
  NIA_CALL_TOOL_SCHEMA,
  NIA_SEARCH_TOOLS_DESCRIPTION,
  NIA_SEARCH_TOOLS_NAME,
  NIA_SEARCH_TOOLS_SCHEMA,
  formatToolResult,
  searchDeferredTools,
} from './tools.js';

export interface PluginConfig {
  configDir?: string;
  serverUrl?: string;
  cwd?: string;
  chatStoreDir?: string;
  agentPreset?: string;
  agentOptions?: AgentOptions;
  /** Explicit host-operator preauthorization; empty by default. Never populated by a one-shot card. */
  sessionAllowTools?: string[];
  /** Timeout in ms for human approval cards (default: 300_000). */
  approvalTimeoutMs?: number;
}

interface Turn {
  bridgeId: string;
  model: string;
  startSeq: number;
  ended: Promise<void>;
  done(): void;
  cancelled: boolean;
  abort: AbortController;
  transcript: DshTranscript;
  toolSent: boolean;
}

interface QuestionWait {
  request: QuestionRequest;
  resolve(answer: QuestionAnswer): void;
  reject(error: Error): void;
}

const DEFAULT_APPROVAL_TIMEOUT_MS = 300_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const HEARTBEAT_INTERVAL_MS = 12_000;
const MAX_RECEIVED_DELIVERIES = 1024;

function missingSession(error: unknown, id: string): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as Error & { code?: string }).code;
  return (
    code === 'ENOENT' ||
    code === 'SESSION_NOT_FOUND' ||
    error.message === `session "${id}" not found` ||
    error.message === 'cannot resume: session persistence is not configured (load a dsh-session-persistence backend)'
  );
}

function userMessage(text: string): UserMessage {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]) as unknown as UserMessage['content'],
    source: Object.freeze({ kind: 'user' }),
  });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function deliveryText(deliveries: readonly BridgeDelivery[]): string {
  return deliveries.map(d => d.text).join('\n\n');
}

function extractReplyText(deliveries: readonly BridgeDelivery[]): string {
  const last = deliveries.at(-1);
  if (!last) return '';
  const text = last.text.trim();
  if (!text) return '';
  if (last.messageId) {
    const escaped = last.messageId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`\\[${escaped}\\][^\\n]*:\\n([\\s\\S]*)$`).exec(text);
    if (match?.[1]) {
      return match[1].split(/\n\nAttachment:/)[0]!.trim();
    }
  }
  const blocks = text.split(/\n\n/);
  const tail = blocks.at(-1) ?? text;
  const headerMatch = /^[^\n]+ \[[^\]]+\] [^\n]+:\n([\s\S]*)$/.exec(tail);
  if (headerMatch?.[1]) {
    return headerMatch[1].split(/\nAttachment:/)[0]!.trim();
  }
  return text;
}

function roomId(value: unknown): string | undefined {
  return isBridgeSessionId(value) ? value.toLowerCase() : undefined;
}

/** Per-session adapter bridging one Nia v2 24-hex session 1:1 to a DSH agent session. */
export class DshSessionAdapter implements SessionAdapter {
  readonly sessionId: string;
  private readonly http: BridgeHttp;
  private readonly allow: Set<string>;
  private readonly approvalTimeoutMs: number;
  private readonly adapterAbort = new AbortController();
  private readonly receivedDeliveries = new Set<string>();
  private readonly pendingCards = new Map<string, (action: BridgeCardAction | undefined) => void>();
  private readonly cardRequests = new Set<Promise<'approved' | 'rejected' | 'cancelled'>>();
  private readonly cardWithdrawals = new Set<Promise<void>>();
  private readonly pendingQuestions: QuestionWait[] = [];
  private readonly toolContexts = new Set<{
    ctx: ToolContext;
    registered: Map<string, () => void>;
  }>();
  private readonly agentDisposers = new Set<() => void>();
  private catalog: BridgeTool[];
  private refreshingCatalog?: Promise<BridgeTool[]>;
  private handle?: AgentHandle;
  private opening?: Promise<AgentHandle>;
  private active?: Turn;
  private heartbeat: NodeJS.Timeout;
  private closed = false;
  private closing?: Promise<void>;

  constructor(
    private readonly host: NiaTeamsHost,
    private readonly options: SessionAdapterOptions,
    private readonly config: PluginConfig,
    private readonly credentials?: Pick<Credentials, 'issuer' | 'teamId'>,
  ) {
    if (!isBridgeSessionId(options.sessionId)) throw new Error('Invalid Bridge session ID');
    const timeoutMs = config.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new RangeError('approvalTimeoutMs must be a positive 32-bit safe integer');
    }
    this.approvalTimeoutMs = timeoutMs;
    this.sessionId = options.sessionId;
    this.http = new BridgeHttp({
      baseUrl: options.baseUrl,
      tokenFile: options.tokenFile,
      fetchImpl: options.fetchImpl,
    });
    this.catalog = [...options.contract.tools];
    this.allow = new Set(config.sessionAllowTools ?? []);
    this.heartbeat = setInterval(() => {
      if (this.active?.startSeq && !this.active.cancelled && !this.closed) {
        this.publish(this.active, 'heartbeat');
      }
    }, HEARTBEAT_INTERVAL_MS);
    this.heartbeat.unref();
  }

  get rootAgent(): Agent | undefined {
    return this.handle?.agent;
  }

  private publish(turn: Turn, type: string, data: Record<string, unknown> = {}): number {
    return this.options.uplink.emit(type, { ...data, turnId: turn.bridgeId });
  }

  listedTools(): Array<{ name: string; description: string; parameters: Record<string, unknown> }> {
    const tools = this.catalog
      .filter(tool => tool.deferLoading !== true)
      .map(tool => ({
        name: tool.name,
        description: tool.description || tool.name,
        parameters: tool.inputSchema ?? { type: 'object', properties: {} },
      }));
    tools.push(
      {
        name: NIA_SEARCH_TOOLS_NAME,
        description: NIA_SEARCH_TOOLS_DESCRIPTION,
        parameters: NIA_SEARCH_TOOLS_SCHEMA,
      },
      {
        name: NIA_CALL_TOOL_NAME,
        description: NIA_CALL_TOOL_DESCRIPTION,
        parameters: NIA_CALL_TOOL_SCHEMA,
      },
    );
    return tools;
  }

  exposesTool(name: string): boolean {
    if (name === NIA_SEARCH_TOOLS_NAME || name === NIA_CALL_TOOL_NAME) {
      return true;
    }
    return this.catalog.some(tool => tool.name === name && tool.deferLoading !== true);
  }

  getToolDefinition(name: string): { description: string; parameters: Record<string, unknown> } | undefined {
    if (name === NIA_SEARCH_TOOLS_NAME) {
      return { description: NIA_SEARCH_TOOLS_DESCRIPTION, parameters: NIA_SEARCH_TOOLS_SCHEMA };
    }
    if (name === NIA_CALL_TOOL_NAME) {
      return { description: NIA_CALL_TOOL_DESCRIPTION, parameters: NIA_CALL_TOOL_SCHEMA };
    }
    const found = this.catalog.find(tool => tool.name === name && tool.deferLoading !== true);
    if (!found) return undefined;
    return {
      description: found.description || found.name,
      parameters: found.inputSchema ?? { type: 'object', properties: {} },
    };
  }

  private refreshCatalog(): Promise<BridgeTool[]> {
    return (this.refreshingCatalog ??= fetchBridgeTools(this.http, this.sessionId, this.adapterAbort.signal)
      .then(fresh => {
        this.catalog = fresh;
        this.syncTools();
        return fresh;
      })
      .finally(() => {
        this.refreshingCatalog = undefined;
      }));
  }

  private syncTools(): void {
    for (const entry of this.toolContexts) {
      this.syncToolsForContext(entry);
    }
  }

  private syncToolsForContext(entry: { ctx: ToolContext; registered: Map<string, () => void> }): void {
    const needed = new Set(this.listedTools().map(tool => tool.name));
    for (const [name, remove] of entry.registered) {
      if (!needed.has(name)) {
        remove();
        entry.registered.delete(name);
      }
    }
    for (const name of needed) {
      if (!entry.registered.has(name)) {
        entry.registered.set(name, this.registerTool(entry.ctx, name));
      }
    }
  }

  private registerTool(toolCtx: ToolContext, name: string): () => void {
    const adapter = this;
    const definition: ToolDefinition = {
      name,
      get description() {
        return adapter.getToolDefinition(name)?.description ?? name;
      },
      get parameters() {
        return adapter.getToolDefinition(name)?.parameters ?? { type: 'object', properties: {} };
      },
      output: {
        schema: {},
        render: (_args, value) => [
          { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) },
        ],
      },
      execute: async (args, exec) => {
        if (exec.agent && adapter.host.adapterForAgent(exec.agent) !== adapter) {
          throw new Error('This Agent does not own this Nia Teams session');
        }
        return adapter.executeTool(name, args, exec.callId, exec.signal);
      },
    };
    return toolCtx.tools.register(definition);
  }

  private attachToolContext(toolCtx: ToolContext): void {
    const entry = { ctx: toolCtx, registered: new Map<string, () => void>() };
    this.toolContexts.add(entry);
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      this.agentDisposers.delete(dispose);
      this.toolContexts.delete(entry);
      for (const remove of entry.registered.values()) remove();
      entry.registered.clear();
    };
    this.agentDisposers.add(dispose);
    toolCtx.effect?.(() => dispose);
    try {
      this.syncToolsForContext(entry);
    } catch (error) {
      dispose();
      throw error;
    }
  }

  private bindAgentTools(agentCtx: AgentContext | undefined): Promise<void> | void {
    if (!agentCtx) {
      this.host.warn('Agent context is unavailable; Nia tools were not registered');
      return;
    }
    if (typeof agentCtx.inject === 'function') {
      const fork = agentCtx.inject(['tools'], toolCtx => {
        if (this.closed || this.host.lifetimeSignal.aborted) return;
        this.attachToolContext(toolCtx);
      });
      if (typeof fork === 'function') {
        this.agentDisposers.add(fork);
      } else if (fork && typeof fork.dispose === 'function') {
        this.agentDisposers.add(() => {
          void fork.dispose?.();
        });
      }
      if (fork && typeof fork !== 'function' && typeof fork.then === 'function') {
        return Promise.resolve(fork).then(() => {});
      }
      return;
    }
    if (typeof agentCtx.tools?.register === 'function') {
      this.attachToolContext({
        tools: agentCtx.tools,
        effect: agentCtx.effect?.bind(agentCtx),
      });
      return;
    }
    this.host.warn('Agent context does not expose tools; Nia tools were not registered');
  }

  private disposeAgentBindings(): void {
    const disposers = [...this.agentDisposers].reverse();
    this.agentDisposers.clear();
    for (const dispose of disposers) {
      try {
        dispose();
      } catch (error) {
        this.host.warn(error);
      }
    }
    for (const entry of this.toolContexts) {
      for (const remove of entry.registered.values()) {
        try {
          remove();
        } catch (error) {
          this.host.warn(error);
        }
      }
      entry.registered.clear();
    }
    this.toolContexts.clear();
  }

  private async waitForTurnId(signal?: AbortSignal): Promise<{ turn: Turn; turnId: string }> {
    const turn = this.active;
    if (this.closed || !turn || !turn.startSeq || turn.cancelled || turn.abort.signal.aborted || signal?.aborted) {
      throw new Error('No active Nia turn');
    }
    await this.options.uplink.waitForAck(turn.startSeq);
    if (this.closed || turn.cancelled || turn.abort.signal.aborted || signal?.aborted || this.active !== turn) {
      throw new Error('No active Nia turn');
    }
    return { turn, turnId: turn.bridgeId };
  }

  async executeTool(name: string, rawArgs: unknown, callId: string, signal?: AbortSignal): Promise<string> {
    const args = rawArgs === undefined ? {} : asRecord(rawArgs);
    if (!args) throw new Error('Tool arguments must be an object');
    const combined = this.combineSignal(signal);

    if (name === NIA_SEARCH_TOOLS_NAME) {
      const fresh = await this.refreshCatalog();
      combined.throwIfAborted();
      return searchDeferredTools(fresh, args);
    }

    if (name === NIA_CALL_TOOL_NAME) {
      const targetName = args.name;
      const targetArgs = asRecord(args.arguments);
      if (typeof targetName !== 'string' || !targetName || !targetArgs) {
        throw new Error('Unknown platform tool or invalid arguments');
      }
      const hasTool = (list: readonly BridgeTool[]) => list.some(tool => tool.name === targetName);
      if (!hasTool(this.catalog)) {
        const refreshed = await this.refreshCatalog();
        combined.throwIfAborted();
        if (!hasTool(refreshed)) {
          throw new Error('Unknown platform tool or invalid arguments');
        }
      }
      return this.invokeBridgeTool(targetName, targetArgs, callId, combined);
    }

    if (!this.exposesTool(name)) throw new Error('Unknown collaboration tool');
    return this.invokeBridgeTool(name, args, callId, combined);
  }

  private async invokeBridgeTool(
    name: string,
    args: Record<string, unknown>,
    callId: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const { turn, turnId } = await this.waitForTurnId(signal);
    const toolCallId = validId(callId) ? callId : randomUUID();
    const result = await callBridgeTool(
      this.http,
      this.sessionId,
      { turnId, toolCallId, name, arguments: args },
      signal,
    );
    if (name === 'send_message' && !result?.isError) {
      turn.toolSent = true;
    }
    return formatToolResult(result);
  }

  private combineSignal(callerSignal?: AbortSignal): AbortSignal {
    const signals: AbortSignal[] = [this.host.lifetimeSignal, this.adapterAbort.signal];
    if (this.active) signals.push(this.active.abort.signal);
    if (callerSignal) signals.push(callerSignal);
    return AbortSignal.any(signals);
  }

  private resolveAgentOptions(): AgentOptions | undefined {
    const explicit = this.config.agentOptions;
    const base =
      explicit?.provider && explicit?.model
        ? { ...explicit }
        : this.host.defaultModelSelection();
    if (!base) return undefined;
    const effort = base.reasoningEffort ?? this.options.contract.effort;
    return {
      provider: base.provider,
      model: base.model,
      ...(effort !== undefined ? { reasoningEffort: effort } : {}),
    };
  }

  private resolveModelName(agentOptions?: AgentOptions): string {
    return (
      sanitizeModel(agentOptions?.model) ??
      sanitizeModel(this.handle?.agent.model?.current?.()?.model) ??
      (this.options.contract.model && this.options.contract.model !== 'external'
        ? sanitizeModel(this.options.contract.model)
        : undefined) ??
      'external'
    );
  }

  private async open(): Promise<AgentHandle> {
    if (this.handle && this.host.isLiveAgent(this.handle.agent)) return this.handle;
    if (this.opening) return this.opening;
    if (this.handle) {
      this.disposeAgentBindings();
      this.handle = undefined;
    }
    this.opening = (async () => {
      const presets = this.host.agentPresets();
      const presetId = presets ? (await presets.resolve(this.config.agentPreset)).id : undefined;
      const agentOptions = this.resolveAgentOptions();
      const systemPrompt = this.options.contract.systemPrompt;

      let setupAgentCtx: AgentContext | undefined;
      const setupDisposers: Array<() => void> = [];
      const cleanupSetup = () => {
        for (const dispose of setupDisposers.splice(0).reverse()) {
          try {
            dispose();
          } catch (error) {
            this.host.warn(error);
          }
        }
        setupAgentCtx = undefined;
      };

      const setup = async (agentCtx: AgentContext, agent: Agent) => {
        setupAgentCtx = agentCtx;
        if (agentOptions?.provider && agentOptions?.model) {
          agent.model?.select?.({
            provider: agentOptions.provider,
            model: agentOptions.model,
            ...(agentOptions.reasoningEffort === undefined
              ? {}
              : { reasoningEffort: agentOptions.reasoningEffort }),
          });
          const disposeReq = agentCtx.on?.(
            'agent/request',
            (async (_payload: unknown, next: () => Promise<Record<string, unknown>>) => {
              const resolved = await next();
              const { reasoningEffort: _inheritedEffort, ...rest } = resolved;
              return {
                ...rest,
                provider: agentOptions.provider!,
                model: agentOptions.model!,
                ...(agentOptions.reasoningEffort === undefined
                  ? {}
                  : { reasoningEffort: agentOptions.reasoningEffort }),
              };
            }) as never,
          );
          if (typeof disposeReq === 'function') setupDisposers.push(disposeReq);
        }
        const disposePrompt = agentCtx.on?.(
          'system-prompt/assemble',
          (async (
            _assembly: unknown,
            _context: unknown,
            next: () => Promise<{
              sections?: Array<{ name: string; text: string; interpolate?: boolean }>;
              variables?: Record<string, string>;
            }>,
          ) => {
            const assembled = await next();
            const sections = Array.isArray(assembled.sections)
              ? [
                  ...assembled.sections.filter(section => section.name !== 'nia-teams:group-chat'),
                  { name: 'nia-teams:group-chat', text: systemPrompt, interpolate: false },
                ]
              : [{ name: 'nia-teams:group-chat', text: systemPrompt, interpolate: false }];
            return {
              ...assembled,
              sections,
              ...(agentOptions?.provider && agentOptions?.model
                ? {
                    variables: {
                      ...assembled.variables,
                      provider: agentOptions.provider,
                      model: agentOptions.model,
                    },
                  }
                : {}),
            };
          }) as never,
        );
        if (typeof disposePrompt === 'function') setupDisposers.push(disposePrompt);
        if (presets && presetId) await presets.mount(agentCtx, presetId);
      };

      let handle: AgentHandle;
      try {
        handle = await this.host.agents.resume({
          resumeSessionId: this.sessionId,
          ...(agentOptions === undefined ? {} : { agentOptions }),
          setup,
        });
      } catch (error) {
        cleanupSetup();
        if (!missingSession(error, this.sessionId)) throw error;
        if (this.closed || this.host.lifetimeSignal.aborted) throw new Error('Nia Teams plugin disposed');
        const cwd = this.config.cwd ?? process.cwd();
        await mkdir(cwd, { recursive: true });
        try {
          handle = await this.host.agents.create({
            sessionId: this.sessionId,
            meta: { cwd, ...(presetId === undefined ? {} : { agentPreset: presetId }) },
            ...(agentOptions === undefined ? {} : { agentOptions }),
            setup,
          });
        } catch (createError) {
          cleanupSetup();
          throw createError;
        }
      }
      if (this.closed || this.host.lifetimeSignal.aborted) {
        cleanupSetup();
        await handle.dispose();
        throw new Error('Nia Teams plugin disposed');
      }
      for (const dispose of setupDisposers.splice(0)) {
        this.agentDisposers.add(dispose);
      }
      this.handle = handle;
      try {
        await this.bindAgentTools(handle.agent.ctx ?? setupAgentCtx);
      } catch (error) {
        this.disposeAgentBindings();
        this.handle = undefined;
        await handle.dispose().catch(() => {});
        throw error;
      }
      if (this.closed || this.host.lifetimeSignal.aborted) {
        this.disposeAgentBindings();
        this.handle = undefined;
        await handle.dispose();
        throw new Error('Nia Teams plugin disposed');
      }
      return handle;
    })();
    try {
      return await this.opening;
    } finally {
      this.opening = undefined;
    }
  }

  private recordDelivery(deliveryId: string): void {
    this.receivedDeliveries.add(deliveryId);
    if (this.receivedDeliveries.size > MAX_RECEIVED_DELIVERIES) {
      this.receivedDeliveries.delete(this.receivedDeliveries.values().next().value!);
    }
  }

  private acknowledge(turn: Turn, deliveries: readonly BridgeDelivery[], mode: 'start' | 'steer' | 'question'): void {
    const deliveryIds = deliveries.map(({ id }) => id);
    const messageIds = [...new Set(deliveries.flatMap(({ messageId }) => (messageId ? [messageId] : [])))];
    if (mode === 'start') {
      const startModel = sanitizeModel(turn.model);
      turn.startSeq = this.publish(turn, 'turn_start', {
        deliveryIds,
        ...(startModel ? { model: startModel } : {}),
      });
    } else if (mode === 'steer') {
      turn.transcript.endSegment();
      this.publish(turn, 'interleave_start', { messageIds });
    }
    for (const deliveryId of deliveryIds) {
      this.recordDelivery(deliveryId);
      this.publish(turn, 'ack', { deliveryId });
    }
    if (messageIds.length) {
      this.publish(turn, 'messages_consumed', { messageIds });
    }
  }

  private finish(turn: Turn, stopReason: string, failure?: ReturnType<typeof dshFailure>): void {
    if (this.active !== turn) return;
    this.active = undefined;
    turn.done();
    if (this.closed) return;
    turn.transcript.close();
    if (failure) this.publish(turn, 'error', failure);
    const finalModel = sanitizeModel(turn.transcript.model) ?? sanitizeModel(turn.model);
    const boundedStopReason = stopReason.slice(0, 64);
    const inputTokens = turn.transcript.inputTokens;
    this.publish(turn, 'turn_end', {
      ...(boundedStopReason ? { stopReason: boundedStopReason } : {}),
      ...(finalModel ? { model: finalModel } : {}),
      ...(typeof inputTokens === 'number' && Number.isSafeInteger(inputTokens) && inputTokens >= 0
        ? { inputTokens }
        : {}),
    });
    this.publish(turn, 'idle');
  }

  private cancelPendingCards(): void {
    for (const [, settle] of this.pendingCards) {
      settle(undefined);
    }
  }

  private rejectPendingQuestions(message: string, code: string): void {
    const pending = this.pendingQuestions.splice(0);
    for (const wait of pending) {
      wait.reject(new UserQuestionError(message, code));
    }
  }

  async dispatch(command: BridgeDispatch, signal: AbortSignal): Promise<void> {
    if (command.sessionId !== this.sessionId) throw new Error('Invalid DSH session dispatch');
    const check = () => {
      if (this.closed) throw new Error('DSH session closed');
      signal.throwIfAborted();
    };

    // Wait for a previous distinct turn to settle unless a human question is waiting for this reply.
    while (this.active && this.active.bridgeId !== command.turnId && this.pendingQuestions.length === 0) {
      await this.active.ended;
      check();
    }
    check();

    const batchSeen = new Set<string>();
    const deliveries = command.deliveries.filter(
      d => !this.receivedDeliveries.has(d.id) && !batchSeen.has(d.id) && Boolean(batchSeen.add(d.id)),
    );
    if (!deliveries.length) return;

    // 1. If a non-approval human question is awaiting an answer, parse the reply first.
    const pendingQuestion = this.pendingQuestions[0];
    if (pendingQuestion && this.active) {
      this.acknowledge(this.active, deliveries, 'question');
      const replyText = extractReplyText(deliveries);
      const parsed = parseQuestionReply(pendingQuestion.request.questions, replyText);
      if (parsed) {
        pendingQuestion.resolve(parsed);
        return;
      }
      await this.invokeBridgeTool(
        'send_message',
        { content: 'Please answer each question on a separate line (for example Q1=1).' },
        `question-retry:${deliveries[0]!.id}`,
        signal,
      ).catch(error => this.host.warn(error));
      return;
    }

    const prompt = deliveryText(deliveries);

    // 2. If the same turn is already active (steering or superseding a pending card):
    if (this.active && this.active.bridgeId === command.turnId) {
      const turn = this.active;
      if (this.pendingCards.size > 0) {
        this.cancelPendingCards();
      }
      const handle = await this.open();
      check();
      if (turn.cancelled) return;
      if (this.active === turn) {
        if (typeof handle.agent.steer === 'function') {
          this.acknowledge(turn, deliveries, 'steer');
          handle.agent.steer(userMessage(prompt));
          return;
        }
        // DSH 0.2.x without steer(): wait for the active turn to finish, then start a fresh turn below.
        await turn.ended;
        check();
      }
      // If the active turn finished while opening or awaiting turn.ended, fall through to branch 3.
    }

    // 3. Start a new turn.
    let done!: () => void;
    const ended = new Promise<void>(resolve => {
      done = resolve;
    });
    const agentOptions = this.resolveAgentOptions();
    const initialModel = this.resolveModelName(agentOptions);
    const turn: Turn = {
      bridgeId: command.turnId,
      model: initialModel,
      startSeq: 0,
      ended,
      done,
      cancelled: false,
      abort: new AbortController(),
      transcript: new DshTranscript(
        (type, data) => this.publish(turn, type, data),
        initialModel,
        [this.sessionId, command.turnId],
      ),
      toolSent: false,
    };
    this.active = turn;

    try {
      const handle = await this.open();
      if (this.closed || turn.cancelled || signal.aborted) {
        if (this.active === turn) this.finish(turn, 'cancelled');
        return;
      }
      const liveModel = this.resolveModelName(agentOptions);
      turn.model = liveModel;
      turn.transcript.model = liveModel;
      this.acknowledge(turn, deliveries, 'start');
      handle.agent.followup(userMessage(prompt));
    } catch (error) {
      if (this.active !== turn) return;
      if (this.closed || turn.cancelled || signal.aborted) {
        this.finish(turn, 'cancelled');
        return;
      }
      if (!turn.startSeq) this.acknowledge(turn, deliveries, 'start');
      this.finish(turn, 'error', dshFailure(error));
    }
  }

  cancel(): void {
    const turn = this.active;
    if (!turn || turn.cancelled) return;
    turn.cancelled = true;
    turn.abort.abort();
    this.cancelPendingCards();
    this.rejectPendingQuestions('Question aborted', 'ASK_ABORTED');
    void Promise.resolve(this.handle?.agent.cancel?.({ kind: 'user' })).catch(error => this.host.warn(error));
    this.finish(turn, 'cancelled');
  }

  cardAction(action: BridgeCardAction): void {
    if (action.sessionId !== this.sessionId) return;
    const settle = this.pendingCards.get(action.cardId);
    if (settle) settle(action);
  }

  isActive(): boolean {
    return Boolean(this.active || this.pendingCards.size > 0 || this.pendingQuestions.length > 0);
  }

  handleAssistantStream(agent: Agent, frame: AssistantStreamFrame): void {
    if (this.closed || agent !== this.handle?.agent) return;
    const turn = this.active;
    if (!turn || turn.cancelled) return;
    turn.transcript.handleStreamFrame(frame);
  }

  handleAgentError(agent: Agent, error: unknown): void {
    if (this.closed || agent !== this.handle?.agent) return;
    const turn = this.active;
    if (!turn || turn.cancelled) return;
    turn.transcript.lastError = dshFailure(error);
  }

  handleSessionEvent(agent: Agent, event: SessionEvent): void {
    if (this.closed || agent !== this.handle?.agent) return;
    const turn = this.active;
    if (!turn || turn.cancelled) return;

    if (event.type === 'turn/end') {
      const reason = event.data?.reason;
      const kind = reason?.kind;
      const silentPostToolStop =
        turn.toolSent && kind === 'error' && reason?.error?.code === 'EMPTY_RESPONSE';

      if (kind === 'error' && !silentPostToolStop) {
        const failure = dshFailure(reason?.error ?? turn.transcript.lastError ?? 'DSH turn failed');
        this.finish(turn, 'error', failure);
      } else if (kind === 'max-tokens') {
        this.finish(turn, 'max_tokens');
      } else if (kind === 'aborted') {
        this.finish(turn, 'cancelled');
      } else {
        this.finish(turn, 'end_turn');
      }
      return;
    }

    turn.transcript.handleSessionEvent(event);
  }

  private async resolveTeamId(signal: AbortSignal): Promise<string | undefined> {
    const explicit = roomId(this.options.contract.teamId ?? this.credentials?.teamId);
    if (explicit) return explicit;
    try {
      const bearer = (await readFile(this.options.tokenFile, { encoding: 'utf8', signal })).trim();
      const payload = JSON.parse(Buffer.from(bearer.split('.')[1] ?? '', 'base64url').toString('utf8')) as {
        teamId?: unknown;
      };
      return roomId(payload.teamId);
    } catch {
      return undefined;
    }
  }

  private requestCard(
    tool: string,
    args: Record<string, unknown>,
    details: { title: string; subtitle: string; description?: string; callId?: string },
    callerSignal?: AbortSignal,
  ): Promise<'approved' | 'rejected' | 'cancelled'> {
    const task = this.runCardRequest(tool, args, details, callerSignal);
    this.cardRequests.add(task);
    void task.finally(() => this.cardRequests.delete(task));
    return task;
  }

  private async runCardRequest(
    tool: string,
    args: Record<string, unknown>,
    details: { title: string; subtitle: string; description?: string; callId?: string },
    callerSignal?: AbortSignal,
  ): Promise<'approved' | 'rejected' | 'cancelled'> {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), this.approvalTimeoutMs);
    timer.unref();
    const signal = AbortSignal.any([this.combineSignal(callerSignal), deadline.signal]);
    if (signal.aborted) {
      clearTimeout(timer);
      return 'cancelled';
    }

    let target: BridgeCardCancelRequest | undefined;
    let approved = false;
    const issuer = this.options.contract.issuer ?? this.credentials?.issuer ?? this.options.baseUrl;

    try {
      const teamId = await this.resolveTeamId(signal);
      if (!teamId) throw new Error('Bridge approval identity is missing');
      const cardId = `agent_bridge:${teamId}:${randomUUID()}`;
      target = { sessionId: this.sessionId, cardId };

      let settle!: (action: BridgeCardAction | undefined) => void;
      const decision = new Promise<BridgeCardAction | undefined>(resolve => {
        settle = resolve;
      });
      const onAbort = () => settle(undefined);
      signal.addEventListener('abort', onAbort, { once: true });
      this.pendingCards.set(cardId, settle);

      try {
        const rawDesc = details.description;
        const description =
          rawDesc && rawDesc.length > 20_000 ? `${rawDesc.slice(0, 19_980)}\n…(truncated)` : rawDesc;
        await upsertBridgeCard(
          this.http,
          {
            ...target,
            toolCallId: validId(details.callId) ? details.callId : cardId,
            title: details.title.slice(0, 200),
            subtitle: details.subtitle.slice(0, 200),
            ...(description ? { description } : {}),
            actionLabel: '允许执行',
            verifyToolName: tool,
            verifyArguments: args,
          },
          AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        );
        const action = await decision;
        if (signal.aborted || !action) return 'cancelled';
        if (action.decision !== 'approved') return 'rejected';
        await verifyConfirmationToken(
          action._meta,
          { issuer, cardId, tool, arguments: args },
          { signal, fetchImpl: this.options.fetchImpl },
        );
        if (signal.aborted) return 'cancelled';
        approved = true;
        return 'approved';
      } finally {
        this.pendingCards.delete(cardId);
        signal.removeEventListener('abort', onAbort);
      }
    } catch (error) {
      if (!signal.aborted) {
        this.host.warn(`DSH approval could not be verified: ${formatError(error)}`);
      }
      return signal.aborted ? 'cancelled' : 'rejected';
    } finally {
      clearTimeout(timer);
      if (target && !approved) {
        const task = cancelBridgeCard(this.http, target, AbortSignal.timeout(5_000)).then(
          () => {},
          error => this.host.warn(`DSH approval card could not be withdrawn: ${formatError(error)}`),
        );
        this.cardWithdrawals.add(task);
        void task.finally(() => this.cardWithdrawals.delete(task));
      }
    }
  }

  async handleApproval(request: ApprovalRequest): Promise<ApprovalOutcome> {
    if (this.combineSignal(request.signal).aborted) return 'cancelled';
    if (this.exposesTool(request.toolName)) return 'allowed-once';
    if (this.allow.has(request.toolName)) return 'allowed-once';

    const result = await this.requestCard(
      'dsh.approval',
      {
        sessionId: this.sessionId,
        toolName: request.toolName,
        callId: request.callId ?? '',
        reason: request.reason ?? '',
      },
      {
        title: `Allow ${request.toolName}?`,
        subtitle: request.reason || 'This Agent needs permission to continue.',
        callId: request.callId,
      },
      request.signal,
    );
    return result === 'approved' ? 'allowed-once' : result;
  }

  async handleQuestion(request: QuestionRequest): Promise<QuestionAnswer> {
    const intent = request.intent ?? request.questions.find(q => q.intent?.kind === 'approval')?.intent;
    if (intent?.kind === 'approval') {
      if (!request.intent && request.questions.some(q => q.intent?.kind !== 'approval')) {
        throw new UserQuestionError('Approval and ordinary questions must be asked separately', 'BAD_ANSWER');
      }
      const result = await this.requestCard(
        'dsh.question_approval',
        {
          sessionId: this.sessionId,
          questionIds: request.questions.map(q => q.id),
        },
        {
          title: 'Agent permission request',
          subtitle: request.questions.map(q => q.question).join('\n'),
          description: request.questions
            .map(q => q.detail)
            .filter(Boolean)
            .join('\n\n'),
          callId: request.wait?.callId,
        },
        request.signal,
      );
      if (result === 'cancelled') {
        throw new UserQuestionError('The permission request was aborted', 'ASK_ABORTED');
      }
      return {
        answers: request.questions.map(question => {
          const choices = question.options ?? [];
          const ownIntent: QuestionIntent = question.intent ?? intent;
          const deny =
            choices.find(option => option.label === ownIntent.reject) ??
            choices.find(option => /^(deny|reject|cancel|no)(\b|$)/i.test(option.label));
          const allow =
            choices.find(option => option.label === ownIntent.approve) ??
            choices.find(option => option !== deny && /\ballow\s*once\b/i.test(option.label)) ??
            choices.find(option => option !== deny && !/\b(?:session|always)\b/i.test(option.label)) ??
            choices.find(option => option !== deny);
          const option = result === 'approved' ? allow : deny;
          if (!option) throw new UserQuestionError('The permission request was dismissed', 'ASK_CANCELLED');
          return { id: question.id, selected: [option.label] };
        }),
      };
    }

    const signal = this.combineSignal(request.signal);
    if (signal.aborted) throw new UserQuestionError('Question aborted', 'ASK_ABORTED');

    let wait!: QuestionWait;
    const removeWait = () => {
      const idx = this.pendingQuestions.indexOf(wait);
      if (idx >= 0) this.pendingQuestions.splice(idx, 1);
    };
    const answer = new Promise<QuestionAnswer>((resolve, reject) => {
      wait = {
        request,
        resolve: value => {
          removeWait();
          resolve(value);
        },
        reject: error => {
          removeWait();
          reject(error);
        },
      };
    });
    void answer.catch(() => {});
    this.pendingQuestions.push(wait);

    const onAbort = () => wait.reject(new UserQuestionError('Question aborted', 'ASK_ABORTED'));
    signal.addEventListener('abort', onAbort, { once: true });

    try {
      const sendTask = this.invokeBridgeTool(
        'send_message',
        { content: formatQuestions(request.questions) },
        request.wait?.callId ?? `question:${randomUUID()}`,
        signal,
      );
      void sendTask.catch(() => {});
      await Promise.race([sendTask, answer]);
      return await answer;
    } catch (error) {
      if (signal.aborted) throw new UserQuestionError('Question aborted', 'ASK_ABORTED');
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
      removeWait();
    }
  }

  close(): Promise<void> {
    return (this.closing ??= (async () => {
      this.closed = true;
      clearInterval(this.heartbeat);
      this.adapterAbort.abort();
      if (this.active) {
        this.active.cancelled = true;
        this.active.abort.abort();
        this.finish(this.active, 'cancelled');
      }
      this.cancelPendingCards();
      this.rejectPendingQuestions('Question aborted', 'ASK_ABORTED');
      if (this.opening) {
        await this.opening.catch(() => {});
      }
      await Promise.allSettled(this.cardRequests);
      this.disposeAgentBindings();
      const handle = this.handle;
      this.handle = undefined;
      await Promise.allSettled([
        handle ? handle.dispose() : Promise.resolve(),
        ...this.cardWithdrawals,
      ]);
      this.host.detachAdapter(this);
    })());
  }
}

/** Owns every DSH session adapter, Cordis listener, and in-process tool registration for this plugin instance. */
export class NiaTeamsHost {
  private readonly adapters = new Map<string, DshSessionAdapter>();
  private readonly disposers = new Set<() => void>();
  private readonly lifetime = new AbortController();
  private disposal?: Promise<void>;

  constructor(
    private readonly ctx: HostContext,
    private readonly config: PluginConfig = {},
    private readonly credentials?: Pick<Credentials, 'issuer' | 'teamId'>,
  ) {
    for (const dispose of [
      ctx.on('approval/request', (request, next) => this.handleApproval(request, next), {
        global: true,
        prepend: true,
      }),
      ctx.on('user-questions/request', (request, next) => this.handleQuestion(request, next), {
        global: true,
        prepend: true,
      }),
      ctx.on(
        'agent/assistant-stream',
        ({ agent, frame }) => {
          const adapter = this.adapterForAgent(agent);
          adapter?.handleAssistantStream(agent, frame);
        },
        { global: true },
      ),
      ctx.on(
        'agent/error',
        ({ agent, error }) => {
          const adapter = this.adapterForAgent(agent);
          adapter?.handleAgentError(agent, error);
        },
        { global: true },
      ),
      ctx.on(
        'session/event',
        (session, event) => {
          const agent = this.ctx.agents.get(session.id);
          const adapter = agent ? this.adapterForAgent(agent) : this.adapters.get(session.id);
          if (adapter && agent) {
            adapter.handleSessionEvent(agent, event);
          }
        },
        { global: true },
      ),
    ]) {
      this.disposers.add(dispose);
    }
  }

  get lifetimeSignal(): AbortSignal {
    return this.lifetime.signal;
  }

  get agents(): HostContext['agents'] {
    return this.ctx.agents;
  }

  warn(error: unknown): void {
    this.ctx.logger.warn(`Nia Teams: ${formatError(error)}`);
  }

  isLiveAgent(agent: Agent): boolean {
    return this.ctx.agents.get(agent.id) === agent;
  }

  defaultModelSelection() {
    return this.ctx.get?.('agentDefaultModel')?.currentSelection();
  }

  agentPresets() {
    return this.ctx.get?.('agentPresets');
  }

  createAdapter(options: SessionAdapterOptions): DshSessionAdapter {
    if (this.lifetime.signal.aborted) throw new Error('Nia Teams plugin disposed');
    const adapter = new DshSessionAdapter(this, options, this.config, this.credentials);
    this.adapters.set(options.sessionId, adapter);
    return adapter;
  }

  detachAdapter(adapter: DshSessionAdapter): void {
    if (this.adapters.get(adapter.sessionId) === adapter) {
      this.adapters.delete(adapter.sessionId);
    }
  }

  adapterForAgent(agent: Agent): DshSessionAdapter | undefined {
    if (this.ctx.agents.get(agent.id) !== agent) return undefined;
    for (const adapter of this.adapters.values()) {
      const root = adapter.rootAgent;
      if (!root || this.ctx.agents.get(root.id) !== root) continue;
      const candidates = [root];
      const visited = new Set<Agent>();
      while (candidates.length) {
        const parent = candidates.pop()!;
        if (visited.has(parent)) continue;
        visited.add(parent);
        if (agent === parent || this.ctx.agents.isOwnedBy(agent.id, parent)) return adapter;
        candidates.push(...this.ctx.agents.list().filter(child => this.ctx.agents.isOwnedBy(child.id, parent)));
      }
    }
    return undefined;
  }

  ownsAgent(agent: Agent): boolean {
    return this.adapterForAgent(agent) !== undefined;
  }

  private async handleApproval(
    request: ApprovalRequest,
    next: () => Promise<ApprovalOutcome>,
  ): Promise<ApprovalOutcome> {
    const adapter = this.adapterForAgent(request.agent);
    if (!adapter) return next();
    return adapter.handleApproval(request);
  }

  private async handleQuestion(
    request: QuestionRequest,
    next: () => Promise<QuestionAnswer>,
  ): Promise<QuestionAnswer> {
    const adapter = request.agent && this.adapterForAgent(request.agent);
    if (!adapter) return next();
    return adapter.handleQuestion(request);
  }

  close(): Promise<void> {
    return (this.disposal ??= (async () => {
      this.lifetime.abort();
      const disposers = [...this.disposers].reverse();
      this.disposers.clear();
      for (const dispose of disposers) dispose();
      const activeAdapters = [...this.adapters.values()];
      this.adapters.clear();
      await Promise.allSettled(activeAdapters.map(adapter => adapter.close()));
    })());
  }
}
