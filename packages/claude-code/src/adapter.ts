import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { Options, SDKMessage, SDKResultMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { createMcpSession, isBridgeSessionId, mcpEntry } from '@nia-teams/agent-bridge-core';
import type { BridgeDelivery, Credentials, SessionAdapter, SessionAdapterOptions } from '@nia-teams/agent-bridge-core';
import { allow, createClaudeApprovals, deny } from './approval.js';
import { nativeSessionId, sessionState } from './session-state.js';
import { ClaudeTranscript, niaToolPrefix } from './transcript.js';

type ClaudeQuery = AsyncIterable<SDKMessage> & { close(): void };
export interface ClaudeAdapterOptions {
  stateDir: string;
  cwd?: string;
  claudeBin?: string;
  model?: string;
  dangerouslySkipPermissions?: boolean;
  credentials?: Pick<Credentials, 'issuer' | 'teamId'>;
  approvalTimeoutMs?: number;
  onError?: (error: Error) => void;
  queryFn?: (request: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => ClaudeQuery;
}

type Transport = { abort: AbortController; input: Readable; done: Promise<void>; settle(): void; stop(): void };
interface Turn {
  id: string;
  group?: string;
  abort: AbortController;
  firstSeq: number;
  pending: Map<string, SDKUserMessage>;
  result?: SDKResultMessage;
  error?: string;
  asked?: boolean;
  transcript: ClaudeTranscript;
  finish(): void;
  done: Promise<void>;
}

const resultFailure = (frame: SDKResultMessage) => frame.subtype !== 'success' ? frame.errors.join('\n') || frame.subtype
  : frame.is_error ? frame.result || 'Claude Code turn failed' : undefined;
const totalInput = (usage: SDKResultMessage['usage'] | undefined) => usage &&
  (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);

export async function createClaudeAdapter(options: SessionAdapterOptions, claude: ClaudeAdapterOptions): Promise<SessionAdapter> {
  const { sessionId, baseUrl, tokenFile, contract, uplink } = options;
  if (!isBridgeSessionId(sessionId)) throw new Error('Invalid Bridge session ID');
  const timeout = claude.approvalTimeoutMs ?? 300_000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) throw new Error('Invalid approval timeout');
  const state = await sessionState(claude.stateDir, sessionId);
  let savedId = await state.load();
  const queryFn = claude.queryFn ?? query;
  const model = claude.model ?? contract.model ?? 'external';
  const approvals = createClaudeApprovals(options, claude.credentials, timeout, message => claude.onError?.(new Error(message)));
  const receipts = new Map<string, Set<string>>();
  const billed = new Set<string>();
  const publish = (turnId: string, type: string, data: Record<string, unknown> = {}) => uplink.emit(type, { ...data, turnId });
  let active: Turn | undefined;
  let transport: Transport | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;
  const mcp = await createMcpSession({ tools: contract.tools, async getTurnId() {
    const turn = active;
    if (!turn || closed || turn.abort.signal.aborted) throw new Error('No active Claude Code turn');
    await uplink.waitForAck(turn.firstSeq);
    if (active !== turn || turn.abort.signal.aborted || closed) throw new Error('No active Claude Code turn');
    return turn.id;
  } });
  const heartbeat = setInterval(() => {
    if (closed || !active || active.abort.signal.aborted) return;
    publish(active.id, 'heartbeat');
    for (const subagentToolCallId of active.transcript.activeChildIds()) {
      publish(active.id, 'heartbeat', { subagentToolCallId });
    }
  }, 12_000).unref();

  function accept(turn: Turn, seen: Set<string>, deliveries: BridgeDelivery[], steer: boolean) {
    const deliveryIds = deliveries.map(delivery => delivery.id);
    const messageIds = [...new Set(deliveries.flatMap(delivery => delivery.messageId ? [delivery.messageId] : []))];
    const seq = publish(turn.id, 'turn_start', { deliveryIds, model: turn.transcript.root.model });
    if (!steer) turn.firstSeq = seq;
    else {
      turn.transcript.root.endThinking();
      publish(turn.id, 'interleave_start', { messageIds });
    }
    for (const deliveryId of deliveryIds) {
      seen.add(deliveryId);
      publish(turn.id, 'ack', { deliveryId });
    }
    if (messageIds.length) publish(turn.id, 'messages_consumed', { messageIds });
    const uuid = randomUUID();
    const message: SDKUserMessage = { type: 'user', uuid, session_id: '', parent_tool_use_id: null,
      message: { role: 'user', content: deliveries.map(delivery => delivery.text).join('\n\n') }, ...(steer && { priority: 'next' }) };
    turn.pending.set(uuid, message);
    transport?.input.push(message);
  }

  function finish(turn: Turn, error?: string) {
    if (active !== turn) return;
    active = undefined;
    const cancelled = turn.abort.signal.aborted || closed;
    const { root } = turn.transcript;
    const failure = turn.error ?? root.failure ?? error;
    try {
      turn.transcript.finishChildren(cancelled ? 'cancelled' : failure ? 'error' : 'end_turn');
      if (!closed) {
        if (failure && !cancelled) publish(turn.id, 'error', { message: failure });
        root.inputTokens = totalInput(turn.result?.usage);
        root.finish(cancelled ? 'cancelled' : failure ? 'error' : turn.result?.stop_reason ?? 'end_turn');
        publish(turn.id, 'idle');
      }
    } finally {
      turn.abort.abort();
      turn.finish();
    }
  }

  function cancel() {
    const turn = active;
    turn?.abort.abort();
    transport?.stop();
    if (turn) finish(turn);
  }

  function startTransport(startup: Turn, resume?: string) {
    const abort = new AbortController();
    const input = new Readable({ objectMode: true, read() {} });
    let stream: ClaudeQuery | undefined;
    let settle!: () => void;
    const done = new Promise<void>(resolve => { settle = resolve; });
    const current: Transport = { abort, input, done, settle, stop() {
      if (abort.signal.aborted) return;
      abort.abort();
      try { input.destroy(); }
      finally {
        try { stream?.close(); } catch { /* Aborting also retires the SDK transport. */ }
      }
    } };
    transport = current;
    let stderr = '';

    async function read(): Promise<void> {
      let failure: string | undefined;
      let sawResult = false;
      let savingState = false;
      try {
        for (const prompt of startup.pending.values()) input.push(prompt);
        stream = queryFn({ prompt: input as AsyncIterable<SDKUserMessage>, options: {
          abortController: abort, cwd: claude.cwd, model: claude.model ?? contract.model, resume, persistSession: true,
          pathToClaudeCodeExecutable: claude.claudeBin,
          // Claude's idle event comes after its native background work and follow-up results.
          env: { ...process.env, CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' },
          includePartialMessages: true, forwardSubagentText: true,
          ...(claude.dangerouslySkipPermissions && { permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true }),
          systemPrompt: contract.systemPrompt,
          mcpServers: { nia: { type: 'stdio', command: process.execPath, args: [mcpEntry], env: {
            NIA_BRIDGE_SESSION_ID: sessionId, NIA_BRIDGE_SERVER_URL: baseUrl, NIA_BRIDGE_TOKEN_FILE: tokenFile,
            NIA_BRIDGE_MCP_SOCKET: mcp.socketPath,
          } } },
          stderr: data => { stderr = (stderr + data).slice(-4096); },
          canUseTool: async (name, args, detail) => {
            const turn = active;
            if (!turn || closed || abort.signal.aborted || turn.abort.signal.aborted || detail.signal.aborted) return deny('No active Claude Code turn');
            turn.asked = true;
            if (claude.dangerouslySkipPermissions || (detail.mcpServer ? detail.mcpServer.name === 'nia' : name.startsWith(niaToolPrefix))) return allow(args);
            const child = turn.transcript.childForPermission(detail.toolUseID, detail.agentID);
            return approvals.request(name, args, detail, turn.id, turn.group,
              AbortSignal.any([turn.abort.signal, abort.signal, ...(child ? [child.signal] : [])]), child?.id);
          },
        } });
        for await (const frame of stream) {
          if (abort.signal.aborted || closed) break;
          const turn = active;
          if ((frame.type === 'system' && frame.subtype === 'init' || frame.type === 'result' && !resultFailure(frame)) &&
              nativeSessionId(frame.session_id) && frame.session_id !== savedId) {
            savingState = true;
            await state.save(frame.session_id);
            savedId = frame.session_id;
            savingState = false;
            if (abort.signal.aborted || closed) break;
          }
          if (!turn || turn !== active) continue;
          if (frame.type === 'system' && frame.subtype === 'session_state_changed' && frame.state === 'idle') {
            // Keep the original turn routable to MCP until the native runner settles.
            if (turn.result && (!turn.pending.size || turn.error && !turn.result.queued_turn_count)) finish(turn);
          } else if (frame.type === 'result') {
            const error = resultFailure(frame);
            if (!sawResult && error && !turn.transcript.observed && !turn.asked) {
              failure = error;
              break;
            }
            sawResult = true;
            turn.result = frame;
            turn.error ??= error;
            // Receipts prevent an idle already in flight from settling a newly submitted steer.
            for (const uuid of frame.user_message_uuids ?? []) turn.pending.delete(uuid);
          } else {
            turn.transcript.receive(frame);
          }
        }
        failure ??= stderr.trim() || 'Claude Code exited before completing the turn';
      } catch (error) {
        failure = stderr.trim() || (error instanceof Error ? error.message : String(error));
      } finally {
        const retry = resume && active === startup && !abort.signal.aborted && !savingState && !sawResult &&
          !startup.transcript.observed && !startup.asked;
        current.stop();
        if (!closed && transport === current) {
          transport = undefined;
          if (retry) {
            savedId = undefined;
            startTransport(startup);
          } else if (active) finish(active, failure);
        }
      }
    }
    void read().then(settle, error => {
      const failure = error instanceof Error ? error : new Error('Claude Code adapter failed');
      try {
        if (transport === current) {
          transport = undefined;
          // The reader's finally block already attempted to stop this query.
          if (active) finish(active, failure.message);
        }
      } catch (finishError) {
        // finish() releases the turn even if publishing its final events fails.
        claude.onError?.(finishError instanceof Error ? finishError : new Error('Claude Code turn cleanup failed'));
      } finally {
        settle();
        claude.onError?.(failure);
      }
    });
  }

  return {
    async dispatch(command, signal) {
      if (command.sessionId !== sessionId) throw new Error('Invalid Claude Code session dispatch');
      while (active && (active.id !== command.turnId || active.abort.signal.aborted)) await active.done;
      if (!closed && transport?.abort.signal.aborted) await transport.done;
      signal.throwIfAborted();
      if (closed) throw new Error('Claude Code adapter is closed');
      let seen = receipts.get(command.turnId);
      if (!seen) receipts.set(command.turnId, seen = new Set());
      if (receipts.size > 256) receipts.delete(receipts.keys().next().value!);
      const unique = new Set(seen);
      const deliveries = command.deliveries.filter(({ id }) => !unique.has(id) && unique.add(id));
      if (!deliveries.length) return;
      if (active) { accept(active, seen, deliveries, true); return; }
      let done!: () => void;
      const ended = new Promise<void>(resolve => { done = resolve; });
      const turn: Turn = { id: command.turnId, group: command.groupChatId, abort: new AbortController(), firstSeq: 0,
        pending: new Map(), transcript: new ClaudeTranscript((type, data) => publish(command.turnId, type, data), model, sessionId, billed),
        done: ended, finish: () => { signal.removeEventListener('abort', cancel); done(); } };
      active = turn;
      signal.addEventListener('abort', cancel, { once: true });
      accept(turn, seen, deliveries, false);
      if (!transport) startTransport(turn, savedId);
    },
    cancel,
    cardAction: approvals.cardAction,
    isActive: () => !!active,
    close() { return closing ??= (async () => {
      closed = true;
      clearInterval(heartbeat);
      const current = transport;
      transport = undefined;
      current?.stop();
      current?.settle();
      try { if (active) finish(active); }
      finally { await Promise.allSettled([approvals.close(), mcp.close()]); }
    })(); },
  };
}
