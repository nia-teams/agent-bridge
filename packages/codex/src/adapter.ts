import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { configDirectory, createMcpSession, IdleSleepGuard, isBridgeSessionId, mcpEntry, normalizeServerUrl } from '@nia-teams/agent-bridge-core';
import type { BridgeDelivery, BridgeDispatch, Credentials, SessionAdapter, SessionAdapterOptions } from '@nia-teams/agent-bridge-core';
import { approvalMethod, approvalResponse, createCodexApprovals, legacyApproval } from './approval.js';
import { AppServer, RpcError } from './app-server.js';
import type { JsonObject, ServerMessage } from './app-server.js';
import { bounded, codexFailure, id, isModelNotFoundError, Transcript, usage } from './events.js';
import type { UsageCursor } from './events.js';
import { bufferChildFrame, Subagents } from './subagents.js';

export interface CodexAdapterOptions {
  binary: string;
  stateDir: string;
  cwd?: string;
  codexHome?: string;
  dangerouslySkipPermissions?: boolean;
  approvalTimeoutMs?: number;
  credentials?: Pick<Credentials, 'teamId' | 'issuer'>;
  onError?: (error: Error) => void;
}

const MANAGED_AUTH_FILE = 'nia-chatgpt-auth-tokens.json';
const CONTINUATION_PROMPT = '[System] Codex restarted before this turn finished. Review the resumed history and continue unfinished work without repeating completed steps.';
const EFFORT_SUFFIX = /^(.*?)[:-](none|minimal|low|medium|high|xhigh)$/i;
const textInput = (text: string) => [{ type: 'text', text, text_elements: [] }];
const deliveryInput = (deliveries: BridgeDelivery[]) => textInput(deliveries.map(d => d.text).join('\n\n'));
interface PendingApproval { thread: string; controller: AbortController }
interface ManagedChatgptAuth { accessToken: string; chatgptAccountId: string; chatgptPlanType: string | null; fingerprint: string }
interface ManagedAuthState { applied?: string; inFlight?: string; epoch: number }
type CodexDispatch = BridgeDispatch & { model?: string; effort?: string };

function parseModelSpec(rawModel?: string, rawEffort?: string): { model?: string; effort?: string } {
  const explicitEffort = typeof rawEffort === 'string' && rawEffort.trim() ? rawEffort.trim() : undefined;
  if (typeof rawModel !== 'string') return { effort: explicitEffort };
  const trimmed = rawModel.trim().replace(/^codex-sandbox\//, '');
  if (!trimmed) return { effort: explicitEffort };
  const match = EFFORT_SUFFIX.exec(trimmed);
  if (match && match[1]) {
    return { model: match[1], effort: explicitEffort ?? match[2].toLowerCase() };
  }
  return { model: trimmed, effort: explicitEffort };
}

function isSteerFallbackError(error: RpcError): boolean {
  const details = bounded([error.rpc.code, error.rpc.codexErrorInfo, error.rpc.data, error.rpc.message], 4000);
  return /\b(?:activeTurnNotSteerable|not[- ]?steerable|non[- ]?steerable|cannot steer|no active turn|no turn in progress|expectedTurnId|expected(?: active)? turn|turn(?: id)? mismatch|turn (?:has )?(?:already )?(?:ended|completed|finished)|turn not found|turn is not active)\b/i.test(details);
}

interface Turn {
  bridgeId: string;
  nativeId?: string;
  model: string;
  submitted?: boolean;
  input?: ReturnType<typeof textInput>;
  authRetried?: boolean;
  authRetrying?: boolean;
  exitRecovered?: boolean;
  startSeq: number;
  ended: Promise<void>;
  done(): void;
  cancelled?: boolean;
  signal: AbortSignal;
  transcript?: Transcript;
  subagents?: Subagents;
  groupChatId?: string;
  approvals?: Set<PendingApproval>;
  steering?: boolean;
  deferredCompletion?: () => void;
}

export async function createCodexAdapter(options: SessionAdapterOptions, codex: CodexAdapterOptions): Promise<SessionAdapter> {
  const { sessionId, contract, uplink } = options;
  const approvalTimeoutMs = codex.approvalTimeoutMs ?? 300_000;
  if (!Number.isSafeInteger(approvalTimeoutMs) || approvalTimeoutMs < 1 || approvalTimeoutMs > 2_147_483_647) throw new Error('Invalid Codex approval timeout');
  if (!isBridgeSessionId(sessionId)) throw new Error('Invalid Bridge session ID');
  const cwd = resolve(codex.cwd ?? process.cwd());
  const home = resolve(process.env.HOME || homedir());
  const codexHome = resolve(codex.codexHome || process.env.CODEX_HOME || join(home, '.codex'));
  const managedAuthPath = join(codexHome, MANAGED_AUTH_FILE);
  const authStates = new WeakMap<AppServer, ManagedAuthState>();
  const authState = (server: AppServer): ManagedAuthState => {
    let state = authStates.get(server);
    if (!state) authStates.set(server, state = { epoch: 0 });
    return state;
  };
  const initialSpec = parseModelSpec(contract.model, contract.effort);
  let requestedModel = initialSpec.model;
  let effectiveEffort = initialSpec.effort;
  const baseUrl = normalizeServerUrl(options.baseUrl);
  const originKey = createHash('sha256').update(baseUrl).digest('hex');
  const sessionDir = await configDirectory(join(codex.stateDir, 'sessions', originKey), true);
  const cursor = join(sessionDir, sessionId);
  const sleep = new IdleSleepGuard();
  const received = new Map<string, Set<string>>();
  let app: AppServer | undefined;
  let retiring = Promise.resolve();
  let threadId: string | undefined;
  let model = requestedModel || 'external';
  let rootUsage: UsageCursor = {};
  let resumingThread: string | undefined;
  const childFrames = new Map<string, ServerMessage[]>();
  const childUsage = new Map<string, UsageCursor>();
  let active: Turn | undefined;
  const detached = new Set<Turn>();
  let cancelling: Promise<void> | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;
  const publish = (turn: Turn, type: string, data: JsonObject = {}) => uplink.emit(type, { ...data, turnId: turn.bridgeId });
  const report = (error: unknown) => codex.onError?.(error instanceof Error ? error : new Error('Codex bridge failed'));
  const approvals = createCodexApprovals(options, codex.credentials, approvalTimeoutMs, message => report(new Error(message)));
  const heartbeat = setInterval(() => {
    if (closed) return;
    if (active?.startSeq && !active.cancelled && !active.signal.aborted) {
      publish(active, 'heartbeat');
      for (const subagentToolCallId of active.subagents?.activeToolCallIds() ?? []) {
        publish(active, 'heartbeat', { subagentToolCallId });
      }
    }
    for (const turn of detached) {
      if (turn.cancelled) continue;
      for (const subagentToolCallId of turn.subagents?.activeToolCallIds() ?? []) {
        publish(turn, 'heartbeat', { subagentToolCallId });
      }
    }
  }, 12_000);
  heartbeat.unref();

  function acknowledge(turn: Turn, deliveries: BridgeDelivery[], steered = false) {
    let seen = received.get(turn.bridgeId);
    if (!seen) received.set(turn.bridgeId, seen = new Set());
    // Keep recent turn receipts across reconnects for the lifetime of this worker.
    if (received.size > 256) received.delete(received.keys().next().value!);
    const deliveryIds = deliveries.map(({ id }) => id);
    const messageIds = [...new Set(deliveries.flatMap(({ messageId }) => messageId ? [messageId] : []))];
    turn.startSeq = publish(turn, 'turn_start', { deliveryIds, model: turn.model });
    if (steered) {
      turn.transcript?.endSegment();
      publish(turn, 'interleave_start', { messageIds });
    }
    for (const deliveryId of deliveryIds) {
      seen.add(deliveryId);
      publish(turn, 'ack', { deliveryId });
    }
    if (messageIds.length) publish(turn, 'messages_consumed', { messageIds });
  }

  function revokeApprovals(turn: Turn, thread?: string) {
    for (const request of turn.approvals ?? []) if (!thread || request.thread === thread) request.controller.abort();
  }

  function dropDetached(turn: Turn, reason: 'error' | 'cancelled' | 'discard') {
    if (!detached.delete(turn)) return;
    revokeApprovals(turn);
    turn.subagents?.close(reason);
    if (!active && !detached.size) childFrames.clear();
    sleep.setActive(!!active || detached.size > 0);
  }

  function finish(turn: Turn, stopReason: string, failure?: ReturnType<typeof codexFailure>) {
    if (active !== turn) return;
    active = undefined;
    turn.steering = false;
    turn.deferredCompletion = undefined;
    if (!closed && stopReason === 'end_turn' && turn.subagents?.running) {
      revokeApprovals(turn, threadId);
      detached.add(turn);
    } else {
      revokeApprovals(turn);
      turn.subagents?.close(closed ? 'discard' : stopReason === 'cancelled' ? 'cancelled' : 'error');
    }
    if (!detached.size) childFrames.clear();
    turn.done();
    sleep.setActive(detached.size > 0);
    if (closed) return;
    turn.transcript?.close();
    if (failure) publish(turn, 'error', failure);
    publish(turn, 'turn_end', { stopReason, model: turn.model, inputTokens: turn.transcript?.inputTokens });
    publish(turn, 'idle');
  }

  function retire(server: AppServer | undefined, options?: { clearCursor?: boolean }) {
    const clear = options?.clearCursor ? async () => {
      rootUsage = {};
      childUsage.clear();
      await rm(cursor, { force: true });
    } : undefined;
    if (!server || server !== app) {
      if (!clear) return retiring;
      return retiring = retiring.then(clear, clear);
    }
    for (const turn of detached) dropDetached(turn, closed ? 'discard' : turn.cancelled ? 'cancelled' : 'error');
    childFrames.clear();
    app = undefined;
    threadId = resumingThread = undefined;
    const closedServer = server.close();
    return retiring = clear ? closedServer.then(clear, clear) : closedServer;
  }

  function childOwner(thread: string) {
    if (active?.submitted && active.subagents?.ownsThread(thread)) return active;
    for (const turn of detached) if (turn.subagents?.ownsThread(thread)) return turn;
  }

  const interrupt = (server: AppServer, targets: { threadId: string; turnId: string }[]) =>
    Promise.allSettled(targets.map(target => server.request('turn/interrupt', target, 2000)));

  function checkTurn(turn: Turn) {
    turn.signal.throwIfAborted();
    if (closed || turn.cancelled || active !== turn) throw new Error('Codex turn no longer active');
  }

  async function readManagedAuth(): Promise<ManagedChatgptAuth | undefined> {
    let rawText: string;
    try {
      rawText = await readFile(managedAuthPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new Error('Failed to read managed ChatGPT auth file (auth_invalid)', { cause: error });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new Error('Invalid managed ChatGPT auth file: malformed JSON (auth_invalid)');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid managed ChatGPT auth file: expected JSON object (auth_invalid)');
    }
    const record = parsed as Record<string, unknown>;
    const accessToken = typeof record.access_token === 'string' ? record.access_token.trim() : '';
    const chatgptAccountId = typeof record.account_id === 'string' ? record.account_id.trim() : '';
    if (!accessToken || !chatgptAccountId) {
      throw new Error('Invalid managed ChatGPT auth file: missing access_token or account_id (auth_invalid)');
    }
    if (record.plan_type !== undefined && record.plan_type !== null && typeof record.plan_type !== 'string') {
      throw new Error('Invalid managed ChatGPT auth file: invalid plan_type (auth_invalid)');
    }
    const chatgptPlanType = typeof record.plan_type === 'string' && record.plan_type.trim() ? record.plan_type.trim() : null;
    const fingerprint = createHash('sha256').update(JSON.stringify([accessToken, chatgptAccountId, chatgptPlanType])).digest('hex');
    return { accessToken, chatgptAccountId, chatgptPlanType, fingerprint };
  }

  async function syncManagedAuth(server: AppServer, check: () => void): Promise<void> {
    const auth = await readManagedAuth();
    check();
    const state = authState(server);
    if (!auth) {
      if (state.applied) {
        await retire(server);
        throw new Error('Managed ChatGPT auth file is missing (auth_invalid)');
      }
      return;
    }
    if (state.applied === auth.fingerprint) return;
    const myEpoch = ++state.epoch;
    state.inFlight = auth.fingerprint;
    try {
      await server.request('account/login/start', {
        type: 'chatgptAuthTokens',
        accessToken: auth.accessToken,
        chatgptAccountId: auth.chatgptAccountId,
        chatgptPlanType: auth.chatgptPlanType,
      });
      if (app === server && state.epoch === myEpoch) state.applied = auth.fingerprint;
    } finally {
      if (state.epoch === myEpoch && state.inFlight === auth.fingerprint) state.inFlight = undefined;
    }
    check();
  }

  async function handleAuthRefresh(server: AppServer, requestId: string | number): Promise<void> {
    let auth: ManagedChatgptAuth | undefined;
    try {
      auth = await readManagedAuth();
    } catch (error) {
      report(error);
    }
    if (closed || app !== server) return;
    const state = authState(server);
    try {
      if (auth && auth.fingerprint !== state.applied && auth.fingerprint !== state.inFlight) {
        server.respond(requestId, {
          accessToken: auth.accessToken,
          chatgptAccountId: auth.chatgptAccountId,
          chatgptPlanType: auth.chatgptPlanType,
        });
        state.epoch++;
        state.applied = auth.fingerprint;
        state.inFlight = undefined;
      } else {
        server.respondError(requestId, -32000, 'No fresher managed ChatGPT auth token available');
      }
    } catch (error) {
      report(error);
    }
  }

  async function waitForTurnEnd(turn: Turn, signal: AbortSignal): Promise<void> {
    if (active !== turn || signal.aborted) return;
    await new Promise<void>(resolve => {
      const done = () => { signal.removeEventListener('abort', done); resolve(); };
      signal.addEventListener('abort', done, { once: true });
      void turn.ended.then(done);
    });
  }

  async function retryWithFreshAuth(
    turn: Turn,
    server: AppServer,
    thread: string,
    failure: ReturnType<typeof codexFailure>,
  ): Promise<boolean> {
    if (turn.authRetried) return false;
    if (failure.errorCode !== 'auth_invalid' && failure.errorCode !== 'quota_exhausted') return false;
    if (closed || turn.cancelled || turn.signal.aborted || active !== turn || app !== server) return false;
    let diskAuth: ManagedChatgptAuth | undefined;
    try {
      diskAuth = await readManagedAuth();
    } catch {
      return false;
    }
    if (closed || turn.cancelled || turn.signal.aborted || active !== turn || app !== server) return false;
    const state = authState(server);
    if (!diskAuth || diskAuth.fingerprint === state.applied) return false;
    const input = turn.input;
    if (!input) return false;
    turn.authRetried = true;
    turn.nativeId = undefined;
    turn.submitted = false;
    if (turn.transcript) turn.transcript.failure = undefined;
    const check = () => { checkTurn(turn); if (app !== server) throw new Error('Codex app-server unavailable'); };
    try {
      await syncManagedAuth(server, check);
    } catch (syncError) {
      if (closed || turn.cancelled || turn.signal.aborted || active !== turn) return true;
      finish(turn, 'error', codexFailure(syncError));
      if (app === server) void retire(server);
      return true;
    }
    if (closed || turn.cancelled || turn.signal.aborted || active !== turn || app !== server) return true;
    turn.authRetrying = false;
    await submitTurn(turn, server, thread, input);
    return true;
  }

  async function submitTurn(turn: Turn, server: AppServer, thread: string, input: ReturnType<typeof textInput>) {
    resumingThread = undefined;
    turn.submitted = true;
    turn.input = input;
    try {
      const result = await server.request('turn/start', {
        threadId: thread,
        input,
        ...(requestedModel && { model: requestedModel }),
        ...(effectiveEffort && { effort: effectiveEffort }),
      });
      if (app !== server || active !== turn || turn.cancelled || turn.signal.aborted) return;
      const returned = result.turn?.id ?? result.turnId;
      if (!id(returned) || (turn.nativeId && turn.nativeId !== returned)) throw new Error('Codex did not return the expected turn ID');
      turn.nativeId = returned;
      if (result.turn?.status === 'failed') complete(turn, server, result.turn);
    } catch (error) {
      // onExit owns a lost connection, including a lost turn/start reply.
      if (app !== server || active !== turn || turn.cancelled || turn.signal.aborted) return;
      const failure = codexFailure(error);
      if (error instanceof RpcError && !turn.authRetried && !turn.authRetrying) {
        turn.authRetrying = true;
        let retried = false;
        try {
          retried = await retryWithFreshAuth(turn, server, thread, failure);
        } finally {
          turn.authRetrying = false;
        }
        if (retried) return;
      }
      if (app !== server || active !== turn || turn.cancelled || turn.signal.aborted) return;
      finish(turn, 'error', failure);
      // An RPC rejection leaves the connection usable except for stale-model errors.
      // A missing or invalid reply leaves the outcome ambiguous; never submit that input again.
      const staleModel = isModelNotFoundError(error);
      if (!(error instanceof RpcError) || staleModel) void retire(server, staleModel ? { clearCursor: true } : undefined);
    }
  }

  function beginTranscript(turn: Turn, thread: string) {
    turn.model = model;
    const emit = (type: string, data?: JsonObject) => publish(turn, type, data);
    turn.transcript = new Transcript(emit, model, [turn.bridgeId, 'root', thread], rootUsage);
    turn.subagents = new Subagents(turn.bridgeId, model, emit, childThread => {
      revokeApprovals(turn, childThread);
      if (detached.has(turn) && !turn.subagents?.running) dropDetached(turn, 'discard');
    }, childFrames, childUsage);
  }

  function complete(turn: Turn, server: AppServer, result: JsonObject) {
    if (turn.authRetrying) return;
    const cancelled = turn.cancelled || turn.signal.aborted || result.status === 'interrupted';
    const error = turn.transcript?.failure ?? result.error;
    if (cancelled || result.status === 'failed' || error) {
      // A failed/interrupted root does not make a healthy transport unusable.
      if (!turn.cancelled) void interrupt(server, turn.subagents?.runningTurns() ?? []);
      if (cancelled) finish(turn, 'cancelled');
      else {
        const failure = codexFailure(error ?? new Error('Codex turn failed'));
        if (!turn.authRetried && !turn.authRetrying && (failure.errorCode === 'auth_invalid' || failure.errorCode === 'quota_exhausted') && threadId) {
          const thread = threadId;
          turn.authRetrying = true;
          void (async () => {
            try {
              if (await retryWithFreshAuth(turn, server, thread, failure)) return;
            } finally {
              turn.authRetrying = false;
            }
            if (app !== server || active !== turn || turn.cancelled || turn.signal.aborted || closed) return;
            finish(turn, 'error', failure);
          })();
          return;
        }
        finish(turn, 'error', failure);
        if (isModelNotFoundError(error)) void retire(server, { clearCursor: true });
      }
    } else finish(turn, 'end_turn');
  }

  function receive(server: AppServer, message: ServerMessage): void {
    if (closed || app !== server) return;
    const p = message.params ?? {};
    const turn = active;
    const nativeId = p.turnId ?? p.turn?.id;
    const sourceThread = p.threadId ?? p.conversationId;
    const sameThread = !!threadId && sourceThread === threadId;
    if (message.id !== undefined) {
      const { id: requestId, method } = message;
      if (method === 'mcpServer/elicitation/request') {
        // Nia authorizes its own tool calls, including any TaskBar confirmations.
        server.respond(requestId, p.serverName === 'nia'
          ? { action: 'accept', content: {}, _meta: null } : { action: 'decline', content: null, _meta: null });
      } else if (method === 'account/chatgptAuthTokens/refresh') {
        void handleAuthRefresh(server, requestId);
      } else if (approvalMethod(method)) {
        const legacy = legacyApproval(method);
        const source = legacy ? p.conversationId : p.threadId;
        // Native frames may arrive before turn/start replies or child linkage.
        // Use the thread to find a detached child; otherwise use the live root.
        const owner = (id(source) ? childOwner(source) : undefined) ?? turn;
        if (codex.dangerouslySkipPermissions) server.respond(requestId, approvalResponse(method, p, true));
        else if (!owner || owner.cancelled) server.respond(requestId, approvalResponse(method, p, false));
        else {
          const pending = { thread: source, controller: new AbortController() };
          const waiting = owner.approvals ??= new Set();
          waiting.add(pending);
          const signal = owner === turn ? AbortSignal.any([owner.signal, pending.controller.signal]) : pending.controller.signal;
          const nativeItem = legacy ? p.callId : p.itemId;
          approvals.request(method, p, requestId, id(nativeItem) ? nativeItem : String(requestId), owner.bridgeId, owner.groupChatId, signal, allow => {
            waiting.delete(pending);
            if (app === server) {
              try { server.respond(requestId, approvalResponse(method, p, allow)); }
              catch (error) { report(error); }
            }
          });
        }
      } else server.respond(requestId);
      return;
    }
    if (!id(sourceThread) || !id(nativeId)) return;
    if (message.method === 'thread/tokenUsage/updated' && sourceThread === resumingThread && !turn?.submitted) {
      // A resume can report its rollout's old cumulative snapshot. Record it
      // as a baseline, never as an inference for the new Bridge turn.
      rootUsage.total = usage(p.tokenUsage?.total) ?? rootUsage.total;
    }
    if (!sameThread) {
      const owner = childOwner(sourceThread);
      if (owner) owner.subagents?.receive(sourceThread, message, owner.cancelled || (owner === turn && owner.signal.aborted));
      else if (turn?.submitted || detached.size) bufferChildFrame(childFrames, sourceThread, message);
      return;
    }
    if (!turn?.submitted || turn.nativeId !== nativeId && message.method !== 'turn/started') {
      const origin = [...detached].find(item => item.nativeId === nativeId && !item.cancelled);
      if (origin && (message.method === 'item/started' || message.method === 'item/completed')) {
        origin.subagents?.observeItem(sourceThread, p.item, message.method === 'item/completed');
      }
      return;
    }
    const cancelled = turn.cancelled || turn.signal.aborted;
    // A turn/started frame can arrive before the turn/start RPC returns.
    if (!turn.nativeId && message.method === 'turn/started') turn.nativeId = nativeId;
    if (nativeId !== turn.nativeId) return;
    if (message.method === 'turn/completed' && p.turn) {
      const finalize = () => {
        if (active !== turn || app !== server) return;
        const isCancelled = turn.cancelled || turn.signal.aborted;
        if (!isCancelled && Array.isArray(p.turn.items)) for (const item of p.turn.items) {
          turn.subagents?.observeItem(sourceThread, item, true);
          turn.transcript?.item(item, true);
        }
        complete(turn, server, p.turn);
      };
      if (turn.steering) turn.deferredCompletion = finalize;
      else finalize();
      return;
    }
    if (message.method === 'item/started' || message.method === 'item/completed') {
      turn.subagents?.observeItem(sourceThread, p.item, message.method === 'item/completed', cancelled);
    }
    turn.transcript?.receive(message.method, p, nativeId, cancelled);
  }

  const mcp = await createMcpSession({ tools: contract.tools, async getTurnId() {
    const root = active;
    if (closed || cancelling || !app) throw new Error('No active Codex turn');
    if (root?.startSeq && !root.cancelled && !root.signal.aborted) {
      await uplink.waitForAck(root.startSeq);
      if (closed || root.cancelled || root.signal.aborted || active !== root) throw new Error('No active Codex turn');
      return root.bridgeId;
    }
    // Codex's shared stdio MCP connection supplies no native thread ID.
    // Like AGY, prefer a live root and otherwise use a running child context.
    for (const turn of detached) {
      if (turn.cancelled) continue;
      const context = turn.subagents?.mcpContext();
      if (!context?.startSeq) continue;
      await uplink.waitForAck(context.startSeq);
      if (closed || turn.cancelled || !detached.has(turn) || !context.isRunning()) throw new Error('No active Codex turn');
      return turn.bridgeId;
    }
    throw new Error('No active Codex turn');
  } }).catch(error => { clearInterval(heartbeat); throw error; });

  async function savedThread() {
    try {
      const handle = await open(cursor, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > 256 || (process.platform !== 'win32' && (stat.mode & 0o077))) throw new Error('Invalid Codex thread mapping');
        const saved = (await handle.readFile('utf8')).trim();
        if (!id(saved)) throw new Error('Invalid Codex thread mapping');
        return saved;
      } finally { await handle.close(); }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }

  async function ensureThread(assertTurn: () => void) {
    if (app && threadId) {
      const server = app;
      const check = () => { assertTurn(); if (app !== server) throw new Error('Codex app-server unavailable'); };
      await syncManagedAuth(server, check);
      if (!threadId) throw new Error('Codex app-server unavailable');
      return { server, thread: threadId };
    }
    await retiring;
    assertTurn();
    // Codex rejects an explicitly set CODEX_HOME until the directory exists.
    await mkdir(codexHome, { recursive: true, mode: 0o700 });
    assertTurn();
    const env = { HOME: home, CODEX_HOME: codexHome };
    const mcpEnv = { NIA_BRIDGE_MCP_SOCKET: mcp.socketPath, NIA_BRIDGE_SESSION_ID: sessionId,
      NIA_BRIDGE_SERVER_URL: baseUrl, NIA_BRIDGE_TOKEN_FILE: resolve(options.tokenFile) };
    // Codex parses each -c value as TOML. Quote all values and pass argv without a shell.
    const toml = (value: string) => JSON.stringify(value).replace(/\x7f/g, '\\u007f');
    const args = ['-c', `mcp_servers.nia={command=${toml(process.execPath)},args=[${toml(mcpEntry)}],env={${Object.entries(mcpEnv).map(([k, v]) => `${k}=${toml(v)}`).join(',')}}}`];
    const server: AppServer = app = new AppServer({ binary: codex.binary, args, cwd, env: { ...process.env, ...env },
      onMessage: message => receive(server, message), onError: report,
      onExit(error) {
        if (app !== server) return;
        const turn = active;
        const canRecover = Boolean(
          turn?.submitted &&
          threadId &&
          !turn.exitRecovered &&
          !closed &&
          !cancelling &&
          !turn.cancelled &&
          !turn.signal.aborted,
        );
        if (canRecover && turn) {
          const prevThread = threadId;
          const prevInputTokens = turn.transcript?.inputTokens;
          turn.exitRecovered = true;
          turn.submitted = false;
          turn.nativeId = undefined;
          turn.steering = false;
          turn.deferredCompletion = undefined;
          revokeApprovals(turn);
          turn.subagents?.close('error');
          turn.transcript?.close();
          const retired = retire(server);
          report(error);
          void (async () => {
            try {
              await retired;
              checkTurn(turn);
              const { server: nextServer, thread } = await ensureThread(() => checkTurn(turn));
              checkTurn(turn);
              beginTranscript(turn, thread);
              if (prevInputTokens !== undefined && turn.transcript) turn.transcript.inputTokens = prevInputTokens;
              const retryInput = thread !== prevThread && turn.input ? turn.input : textInput(CONTINUATION_PROMPT);
              await submitTurn(turn, nextServer, thread, retryInput);
            } catch (recoveryError) {
              if (active !== turn || turn.cancelled || turn.signal.aborted || closed) return;
              finish(turn, 'error', codexFailure(recoveryError));
              await retire(app, isModelNotFoundError(recoveryError) ? { clearCursor: true } : undefined);
            }
          })();
          return;
        }
        // During setup, the pending RPC owns the terminal error.
        if (turn?.submitted) {
          const cancelled = turn.cancelled || turn.signal.aborted;
          finish(turn, cancelled ? 'cancelled' : 'error', cancelled ? undefined : codexFailure(error));
        }
        void retire(server);
        report(error);
      },
    });
    const check = () => { assertTurn(); if (app !== server) throw new Error('Codex app-server unavailable'); };
    await server.start();
    check();
    await syncManagedAuth(server, check);
    const common = { cwd, model: requestedModel, approvalsReviewer: 'user',
      ...(codex.dangerouslySkipPermissions && { sandbox: 'danger-full-access', approvalPolicy: 'never' }),
      developerInstructions: contract.systemPrompt };
    const saved = await savedThread();
    check();
    let result: JsonObject | undefined;
    if (saved) {
      resumingThread = saved;
      rootUsage.resumed = true;
      try { result = await server.request('thread/resume', { ...common, threadId: saved, excludeTurns: true }); }
      catch (error) {
        // A missing local rollout can follow a CODEX_HOME move/reset. Other
        // resume failures should remain visible instead of losing history silently.
        if (!(error instanceof RpcError) || !/\b(?:no rollout found|thread not found|no such thread)\b/i.test(error.message)) throw error;
        report(new Error('Saved Codex thread is missing; starting a new thread'));
      }
    }
    check();
    result ??= await server.request('thread/start', common);
    check();
    const returned = result.thread?.id ?? result.threadId;
    if (!id(returned)) throw new Error('Codex did not return a thread ID');
    if (returned !== saved) {
      rootUsage = {};
      childUsage.clear();
      const tmp = `${cursor}.${randomUUID()}.tmp`;
      try { await writeFile(tmp, `${returned}\n`, { mode: 0o600, flag: 'wx' }); check(); await rename(tmp, cursor); }
      finally { await rm(tmp, { force: true }); }
    }
    check();
    threadId = returned;
    model = typeof result.model === 'string' && result.model.length > 0 && result.model.length <= 200 ? result.model : requestedModel || 'external';
    return { server, thread: returned };
  }

  return {
    async dispatch(command: BridgeDispatch, signal: AbortSignal) {
      if (command.sessionId !== sessionId) throw new Error('Invalid Codex session dispatch');
      const check = () => { if (closed) throw new Error('Codex session closed'); signal.throwIfAborted(); };
      const prev = active;
      await cancelling;
      if (prev && prev.bridgeId !== command.turnId) await prev.ended;
      check();
      const seen = new Set(received.get(command.turnId));
      const deliveries = command.deliveries.filter(d => !seen.has(d.id) && seen.add(d.id));
      if (!deliveries.length) return;
      const dispatchCommand = command as CodexDispatch;
      const hasModel = typeof dispatchCommand.model === 'string' && dispatchCommand.model.trim().length > 0;
      const hasEffort = typeof dispatchCommand.effort === 'string' && dispatchCommand.effort.trim().length > 0;
      if (hasModel || hasEffort) {
        const nextSpec = parseModelSpec(hasModel ? dispatchCommand.model : undefined, hasEffort ? dispatchCommand.effort : undefined);
        const nextModel = nextSpec.model ?? requestedModel;
        const nextEffort = nextSpec.effort !== undefined
          ? nextSpec.effort
          : (nextSpec.model !== undefined ? (nextModel === initialSpec.model ? initialSpec.effort : undefined) : effectiveEffort);
        if (nextModel !== requestedModel || nextEffort !== effectiveEffort) {
          requestedModel = nextModel;
          effectiveEffort = nextEffort;
          if (requestedModel) model = requestedModel;
        }
      }
      if (active && !(app && threadId && active.nativeId)) {
        await active.ended;
        check();
      }
      if (active && app && threadId && active.nativeId) {
        const turn = active;
        const server = app;
        let steered = false;
        turn.steering = true;
        try {
          await server.request(
            'turn/steer',
            { threadId, expectedTurnId: turn.nativeId, input: deliveryInput(deliveries) },
            30_000,
            error => {
              turn.steering = false;
              const deferred = turn.deferredCompletion;
              turn.deferredCompletion = undefined;
              if (!error) {
                steered = true;
                if (!closed && !signal.aborted && !turn.cancelled && app === server && active === turn) {
                  acknowledge(turn, deliveries, true);
                }
              }
              if (deferred && !closed && !turn.cancelled && active === turn && app === server) {
                deferred();
              }
            },
          );
        } catch (error) {
          turn.steering = false;
          turn.deferredCompletion = undefined;
          if (closed || signal.aborted || turn.cancelled || cancelling) return;
          if (error instanceof RpcError) {
            if (active === turn) {
              if (!isSteerFallbackError(error)) {
                if (app === server) publish(turn, 'error', { ...codexFailure(error), deliveryIds: deliveries.map(d => d.id) });
                return;
              }
              await waitForTurnEnd(turn, signal);
              if (closed || signal.aborted || turn.cancelled || cancelling) return;
            }
          } else {
            if (active === turn && app === server) {
              finish(turn, 'error', codexFailure(error));
              void retire(server);
            }
            return;
          }
        }
        if (steered) return;
        if (closed || signal.aborted || turn.cancelled || cancelling) return;
      }
      let done!: () => void;
      const ended = new Promise<void>(resolve => { done = resolve; });
      const turn: Turn = active = { bridgeId: command.turnId, model, startSeq: 0, done, ended, signal, groupChatId: command.groupChatId };
      sleep.setActive(true);
      try {
        const { server, thread } = await ensureThread(() => checkTurn(turn));
        checkTurn(turn);
        beginTranscript(turn, thread);
        // Record the receipt before submitting work that may invoke tools.
        acknowledge(turn, deliveries);
        await submitTurn(turn, server, thread, deliveryInput(deliveries));
      } catch (error) {
        if (active !== turn || turn.cancelled || signal.aborted || closed) return;
        if (!turn.startSeq) acknowledge(turn, deliveries);
        finish(turn, 'error', codexFailure(error));
        await retire(app, isModelNotFoundError(error) ? { clearCursor: true } : undefined);
      }
    },
    cancel() {
      const turn = active;
      if (cancelling || (!turn && !detached.size)) return;
      const turns = turn ? [turn, ...detached] : [...detached];
      const server = app;
      const thread = threadId;
      for (const owner of turns) {
        owner.cancelled = true;
        owner.steering = false;
        owner.deferredCompletion = undefined;
        revokeApprovals(owner);
      }
      const task = cancelling = (async () => {
        try {
          const targets = turns.flatMap(owner => owner.subagents?.runningTurns() ?? []);
          if (thread && turn?.nativeId) targets.unshift({ threadId: thread, turnId: turn.nativeId });
          if (server && targets.length) {
            await interrupt(server, targets);
            if (turn) await Promise.race([turn.ended, delay(2000, undefined, { ref: false })]);
          }
          // Reopening from the saved thread also drops any old MCP subprocess.
          await retire(server);
        } catch (error) { report(error); await retire(server); }
        finally {
          if (turn) finish(turn, 'cancelled');
          for (const owner of detached) dropDetached(owner, 'cancelled');
        }
      })();
      void task.then(() => { if (cancelling === task) cancelling = undefined; });
    },
    cardAction: approvals.cardAction,
    isActive: () => !!active || detached.size > 0 || !!cancelling || approvals.isPending(),
    close() {
      return closing ??= (async () => {
        closed = true;
        clearInterval(heartbeat);
        if (active) finish(active, 'cancelled');
        for (const turn of detached) dropDetached(turn, 'discard');
        sleep.close();
        await Promise.all([mcp.close(), retire(app), cancelling, approvals.close()]);
      })();
    },
  };
}
