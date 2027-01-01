import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { delimiter, dirname } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import {
  ExecutionError, unstable_v2_createSession, unstable_v2_resumeSession,
  type ResultMessage, type Session, type SessionOptions, type UserMessage,
} from '@tencent-ai/agent-sdk';
import { createMcpSession, isBridgeSessionId, mcpEntry } from '@nia-teams/agent-bridge-core';
import type { BridgeDelivery, Credentials, SessionAdapter, SessionAdapterOptions } from '@nia-teams/agent-bridge-core';
import { allow, createWorkBuddyApprovals, deny } from './approval.js';
import { clearDesktopTokenCache, resolveCodeBuddyBinary, resolveWorkBuddyModel, workBuddyEnvironment } from './environment.js';
import { nativeSessionId, sessionState } from './session-state.js';
import { WorkBuddyTranscript, niaToolPrefix } from './transcript.js';

// agent-sdk 0.3.300's V2 Session owns initialization, MCP, output and close.
// Its send() resets the read iterator, and it has no public steer(). Keep these
// two writes on the same transport without discarding any pending events.
export interface WorkBuddyTransport {
  readonly closed: boolean;
  readonly process: ChildProcess | null;
  readonly options: { stderr?: (data: string) => void };
  start(): void;
  sendUserMessage(message: UserMessage): void;
  sendControlRequest(
    request: {
      subtype: 'steer';
      session_id: string;
      expected_request_id: string;
      content_blocks: Array<{ type: 'text'; text: string }>;
    },
    timeoutMs: number,
  ): Promise<{ steered?: boolean; reason?: string }>;
}

export type WorkBuddySessionFactory = (options: SessionOptions) => Session;
export type WorkBuddyResumeSessionFactory = (sessionId: string, options: SessionOptions) => Session;

export interface WorkBuddyAdapterOptions {
  stateDir: string;
  cwd?: string;
  codebuddyBin?: string;
  model?: string;
  fullAuto?: boolean;
  credentials?: Pick<Credentials, 'issuer' | 'teamId'>;
  approvalTimeoutMs?: number;
  onError?: (error: Error) => void;
  createSessionFn?: WorkBuddySessionFactory;
  resumeSessionFn?: WorkBuddyResumeSessionFactory;
  resolveBinaryFn?: (explicit?: string) => Promise<string>;
  resolveEnvFn?: (binary: string, signal: AbortSignal) => Promise<SessionOptions['env']>;
}

interface ActiveTransport {
  abort: AbortController;
  done: Promise<void>;
  readonly closed: boolean;
  readonly canSteer: boolean;
  write(turn: Turn, prompt: string): void;
  steer(sessionId: string, requestId: string, prompt: string): Promise<{ steered?: boolean; reason?: string }>;
  settle(): void;
  stop(): void;
}

interface Turn {
  id: string;
  group?: string;
  prompt: string;
  abort: AbortController;
  firstSeq: number;
  phase: 'starting' | 'active' | 'draining' | 'complete';
  requestId?: string;
  admitted: number;
  usedTool: boolean;
  asked: boolean;
  authRetried: boolean;
  modelError?: string;
  steerFailure?: Error;
  steers: Array<Promise<string | undefined>>;
  queuedPrompts: string[];
  result?: ResultMessage;
  error?: string;
  transcript: WorkBuddyTranscript;
  finish(): void;
  done: Promise<void>;
}

function pathWithCurrentNode(
  baseEnv: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
): Record<string, string> {
  const nodeDir = dirname(execPath);
  const pathKey = process.platform === 'win32'
    ? (Object.keys(baseEnv).find(key => key.toLowerCase() === 'path') ?? 'Path')
    : 'PATH';
  const current = baseEnv[pathKey] ?? '';
  const entries = current ? current.split(delimiter).filter(Boolean) : [];
  const hasNodeDir = process.platform === 'win32'
    ? entries.some(entry => entry.toLowerCase() === nodeDir.toLowerCase())
    : entries.includes(nodeDir);
  if (hasNodeDir) return {};
  return { [pathKey]: current ? `${nodeDir}${delimiter}${current}` : nodeDir };
}

const requestIdKey = 'codebuddy.ai/conversationRequestId';

function userInput(prompt: string): UserMessage & { _meta: Record<typeof requestIdKey, string> } {
  // CodeBuddy requires a UUIDv7 without hyphens. Keep the UUID variant and
  // random tail, substituting the v7 timestamp and version into a random UUID.
  const id = `${Date.now().toString(16).padStart(12, '0')}7${randomUUID().replaceAll('-', '').slice(13)}`;
  return {
    type: 'user',
    session_id: '',
    parent_tool_use_id: null,
    message: { role: 'user', content: prompt },
    _meta: { [requestIdKey]: id },
  };
}

function streamingTransport(
  session: Session,
  stderr: (data: string) => void,
  spawn: (child: ChildProcess) => void,
): WorkBuddyTransport {
  const { _transport: transport } = session as Session & { _transport?: WorkBuddyTransport };
  if (
    !transport?.options
    || typeof transport.start !== 'function'
    || typeof transport.sendUserMessage !== 'function'
    || typeof transport.sendControlRequest !== 'function'
  ) {
    throw new Error('WorkBuddy SDK does not expose the expected streaming transport');
  }
  // V2 does not expose Query's stderr option.
  transport.options.stderr = stderr;
  const start = transport.start.bind(transport);
  transport.start = () => {
    // SDK startup awaits a version lookup before spawning. Do not let a late
    // continuation (or a write after CLI exit) resurrect a closed transport.
    if (transport.closed) throw new Error('WorkBuddy transport is closed');
    const alreadyStarted = !!transport.process;
    start();
    if (!alreadyStarted && transport.process) spawn(transport.process);
  };
  return transport;
}

const resultFailure = (frame: ResultMessage) =>
  frame.subtype !== 'success'
    ? frame.errors?.join('\n') || `WorkBuddy turn failed: ${frame.subtype}`
    : frame.is_error
      ? frame.result || 'WorkBuddy turn failed'
      : undefined;

const totalInput = (usage: ResultMessage['usage'] | undefined) => usage && (
  (usage.input_tokens ?? 0)
  + (usage.cache_creation_input_tokens ?? 0)
  + (usage.cache_read_input_tokens ?? 0)
);

interface ClassifiedFailure {
  message: string;
  retryableResume: boolean;
  retryableAuth: boolean;
}

export function classifyWorkBuddyFailure(params: {
  cause: unknown;
  resume?: string;
  runtimeSessionId?: string;
  usedTool: boolean;
  asked: boolean;
  observed: boolean;
  admitted: number;
  modelError?: string;
  stderr: string;
  token?: string;
}): ClassifiedFailure {
  const { cause, resume, runtimeSessionId, usedTool, asked, observed, admitted, modelError: turnModelError, stderr: rawStderr, token } = params;
  const text = cause instanceof Error ? cause.message : String(cause);
  const redact = (value: string) => stripVTControlCharacters(token ? value.replaceAll(token, '[redacted]') : value);
  const stderr = redact(rawStderr);
  const retryableTurn = !usedTool && !asked && !observed && !admitted;
  const retryableResume = Boolean(resume && retryableTurn);

  if (/Invalid OIDC token/i.test(`${stderr}\n${text}`)) {
    return {
      message: 'WorkBuddy desktop authentication expired or invalid (Invalid OIDC token). Open WorkBuddy desktop, sign in again, and retry.',
      retryableResume: false,
      retryableAuth: false,
    };
  }

  if (/\b401\s+Authentication\s+required\b/i.test(`${stderr}\n${text}`)) {
    return {
      message: 'WorkBuddy authentication expired or missing (401 Authentication required). Open WorkBuddy desktop and sign in again, or run `codebuddy /login`, then retry.',
      retryableResume: false,
      retryableAuth: retryableTurn,
    };
  }

  const missing = retryableResume && !runtimeSessionId && `No conversation found with session ID: ${resume}`;
  if (missing && (stderr.includes(missing) || text.includes(missing))) {
    return { message: missing, retryableResume: true, retryableAuth: false };
  }

  const excerpt = stderr
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !/Git Bash (?:was )?not found|fall(?:s|ing) back to PowerShell/i.test(line))
    .slice(-3)
    .join(' | ')
    .slice(-400);
  const safe = redact(text);
  const message = safe + (excerpt && !safe.includes(excerpt) ? `: ${excerpt}` : '');

  // Match gateway 400 rejection and the CLI's documented token-limit form.
  // The Tencent V2 SDK throws ExecutionError before yielding a result with errors[].
  const modelError = cause instanceof ExecutionError
    ? redact(cause.errors.join('\n')).trim()
    : turnModelError === text
      ? safe.trim()
      : '';
  if (retryableResume && (
    /^400 the request parameters were rejected by the model provider(?: \([\da-f-]+\/[\da-f-]+\))?$/i.test(modelError)
    || /^(?:400 )?prompt is too long: \d+ tokens > \d+ maximum$/i.test(modelError)
  )) {
    return { message, retryableResume: true, retryableAuth: false };
  }

  return {
    message: message === 'Runtime stream ended without a result' ? `${message}: WorkBuddy stream closed` : message,
    retryableResume: false,
    retryableAuth: false,
  };
}

export async function createWorkBuddyAdapter(
  options: SessionAdapterOptions,
  workbuddy: WorkBuddyAdapterOptions,
): Promise<SessionAdapter> {
  const { sessionId, baseUrl, tokenFile, contract, uplink } = options;
  if (!isBridgeSessionId(sessionId)) throw new Error('Invalid Bridge session ID');
  const timeout = workbuddy.approvalTimeoutMs ?? 300_000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) {
    throw new Error('Invalid approval timeout');
  }

  const model = resolveWorkBuddyModel(workbuddy.model ?? contract.model);
  const fullAuto = workbuddy.fullAuto ?? true;
  const state = await sessionState(workbuddy.stateDir, sessionId);
  let savedId = await state.load();
  const createSessionFn = workbuddy.createSessionFn ?? unstable_v2_createSession;
  const resumeSessionFn = workbuddy.resumeSessionFn ?? unstable_v2_resumeSession;
  const resolveBinaryFn = workbuddy.resolveBinaryFn ?? resolveCodeBuddyBinary;
  const resolveEnvFn = workbuddy.resolveEnvFn ?? workBuddyEnvironment;
  const approvals = createWorkBuddyApprovals(
    options,
    workbuddy.credentials,
    timeout,
    message => workbuddy.onError?.(new Error(message)),
  );
  const receipts = new Map<string, Set<string>>();
  const billed = new Set<string>();
  const publish = (turnId: string, type: string, data: Record<string, unknown> = {}) =>
    uplink.emit(type, { ...data, turnId });

  let active: Turn | undefined;
  let transport: ActiveTransport | undefined;
  let runtimeSessionId: string | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;

  const mcp = await createMcpSession({
    tools: contract.tools,
    async getTurnId() {
      const turn = active;
      if (!turn || closed || turn.abort.signal.aborted) throw new Error('No active WorkBuddy turn');
      await uplink.waitForAck(turn.firstSeq);
      if (active !== turn || turn.abort.signal.aborted || closed) throw new Error('No active WorkBuddy turn');
      return turn.id;
    },
  });

  const heartbeat = setInterval(() => {
    if (closed || !active || active.abort.signal.aborted) return;
    publish(active.id, 'heartbeat');
    for (const subagentToolCallId of active.transcript.activeChildIds()) {
      publish(active.id, 'heartbeat', { subagentToolCallId });
    }
  }, 12_000).unref();

  function finish(turn: Turn, error?: string) {
    if (active !== turn) return;
    active = undefined;
    const cancelled = turn.abort.signal.aborted || closed;
    const { root } = turn.transcript;
    const failure = turn.error ?? error ?? root.failure;
    try {
      turn.transcript.finishChildren(cancelled ? 'cancelled' : failure ? 'error' : 'end_turn');
      if (!closed) {
        if (failure && !cancelled) publish(turn.id, 'error', { message: failure });
        root.inputTokens = totalInput(turn.result?.usage);
        root.finish(cancelled ? 'cancelled' : failure ? 'error' : 'end_turn');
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

  function publishAccepted(turn: Turn, seen: Set<string>, deliveries: BridgeDelivery[], steer: boolean): string {
    const deliveryIds = deliveries.map(delivery => delivery.id);
    const messageIds = [...new Set(deliveries.flatMap(delivery => delivery.messageId ? [delivery.messageId] : []))];
    const seq = publish(turn.id, 'turn_start', { deliveryIds, model: turn.transcript.root.model });
    if (!steer) {
      turn.firstSeq = seq;
    } else {
      turn.transcript.root.endThinking();
      publish(turn.id, 'interleave_start', { messageIds });
    }
    for (const deliveryId of deliveryIds) {
      seen.add(deliveryId);
      publish(turn.id, 'ack', { deliveryId });
    }
    if (messageIds.length) publish(turn.id, 'messages_consumed', { messageIds });
    return deliveries.map(delivery => delivery.text).join('\n\n');
  }

  function enqueueSteer(turn: Turn, prompt: string) {
    const currentTransport = transport;
    if (
      active === turn
      && turn.phase === 'active'
      && !closed
      && turn.admitted < 64
      && runtimeSessionId
      && turn.requestId
      && currentTransport?.canSteer
    ) {
      turn.admitted++;
      // Native steer on the active request; the CLI may already be idle while result is in transit.
      turn.steers.push(
        currentTransport.steer(runtimeSessionId, turn.requestId, prompt).then(reply => {
          if (reply.steered === true) return;
          if (reply.steered === false && (reply.reason === 'idle' || reply.reason === 'stale')) {
            if (turn.phase === 'active') turn.phase = 'draining';
            return prompt;
          }
          throw new Error('WorkBuddy CLI did not accept live steering; update the local WorkBuddy CLI');
        }).catch(error => {
          if (!closed && !currentTransport.abort.signal.aborted) {
            turn.steerFailure = new Error('WorkBuddy live steering failed', { cause: error });
            currentTransport.stop();
          }
          // Ambiguous admission must never be retried, even if the SDK lost its acknowledgement.
          return undefined;
        }),
      );
      return;
    }
    // Starting or draining phase: queue for turn-tail follow-up on the same session.
    turn.queuedPrompts.push(prompt);
  }

  function startTransport(startup: Turn, initialPrompt: string, resume?: string) {
    const abort = new AbortController();
    let session: Session | undefined;
    let rawTransport: WorkBuddyTransport | undefined;
    let child: { process: ChildProcess; exited: Promise<void> } | undefined;
    let settle!: () => void;
    const done = new Promise<void>(resolve => { settle = resolve; });

    const current: ActiveTransport = {
      abort,
      done,
      settle,
      get closed() { return abort.signal.aborted || rawTransport?.closed === true; },
      get canSteer() { return !abort.signal.aborted && rawTransport !== undefined && !rawTransport.closed; },
      write(turn: Turn, prompt: string) {
        if (!rawTransport || rawTransport.closed || abort.signal.aborted) {
          throw new Error('WorkBuddy transport is closed');
        }
        const input = userInput(prompt);
        turn.prompt = prompt;
        turn.requestId = input._meta[requestIdKey];
        turn.phase = 'starting';
        rawTransport.sendUserMessage(input);
      },
      steer(nativeId: string, expectedRequestId: string, prompt: string) {
        if (!rawTransport || rawTransport.closed || abort.signal.aborted) {
          return Promise.reject(new Error('WorkBuddy transport is closed'));
        }
        return rawTransport.sendControlRequest({
          subtype: 'steer',
          session_id: nativeId,
          expected_request_id: expectedRequestId,
          content_blocks: [{ type: 'text', text: prompt }],
        }, 10_000);
      },
      stop() {
        if (abort.signal.aborted) return;
        abort.abort();
        try { session?.close(); } catch { /* Aborting also retires the SDK transport. */ }
      },
    };
    transport = current;
    runtimeSessionId = undefined;

    let stderr = '';
    let token: string | undefined;

    async function waitForExit(): Promise<void> {
      const proc = child;
      if (!proc) return;
      // SDK closes stdin then sends SIGTERM (POSIX) or waits for EOF (Windows).
      // Do not leave a child holding the old session open if it ignores shutdown.
      const timer = setTimeout(() => {
        try { proc.process.kill('SIGKILL'); } catch { /* Already exited. */ }
      }, 8_000);
      timer.unref();
      try { await proc.exited; } finally { clearTimeout(timer); }
    }

    async function read(): Promise<void> {
      let failure: unknown = new Error('Runtime stream ended without a result');
      let savingState = false;
      try {
        abort.signal.throwIfAborted();
        const binary = await resolveBinaryFn(workbuddy.codebuddyBin);
        abort.signal.throwIfAborted();
        const env = await resolveEnvFn(binary, abort.signal);
        abort.signal.throwIfAborted();
        token = env?.CODEBUDDY_AUTH_TOKEN ?? process.env.CODEBUDDY_AUTH_TOKEN;

        const sessionOptions: SessionOptions = {
          pathToCodebuddyCode: binary,
          executable: process.execPath,
          cwd: workbuddy.cwd,
          model,
          // Preserve Query's default: background tasks cannot publish without an active turn.
          env: {
            ...pathWithCurrentNode(),
            CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS: process.env.CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS ?? '1',
            ...env,
          },
          permissionMode: fullAuto ? 'bypassPermissions' : 'default',
          settingSources: ['user', 'project', 'local'],
          includePartialMessages: true,
          persistSession: true,
          systemPrompt: { append: contract.systemPrompt },
          mcpServers: {
            nia: {
              type: 'stdio',
              command: process.execPath,
              args: [mcpEntry],
              env: {
                NIA_BRIDGE_SESSION_ID: sessionId,
                NIA_BRIDGE_SERVER_URL: baseUrl,
                NIA_BRIDGE_TOKEN_FILE: tokenFile,
                NIA_BRIDGE_MCP_SOCKET: mcp.socketPath,
              },
            },
          },
          canUseTool: async (name, args, detail) => {
            const turn = active;
            if (!turn || closed || abort.signal.aborted || turn.abort.signal.aborted || detail.signal.aborted) {
              return deny('No active WorkBuddy turn');
            }
            turn.asked = true;
            turn.usedTool = true;
            const isNiaDeferredTool =
              (name === 'DeferExecuteTool' && typeof args.toolName === 'string' && args.toolName.startsWith(niaToolPrefix)) ||
              (name === 'ToolSearch' && Array.isArray(args.tool_names) && args.tool_names.length > 0 &&
                args.tool_names.every(item => typeof item === 'string' && item.startsWith(niaToolPrefix)));
            if (name.startsWith(niaToolPrefix) || isNiaDeferredTool || (fullAuto && name !== 'AskUserQuestion')) {
              return allow(args);
            }
            const childScope = turn.transcript.childForPermission(detail.toolUseID, detail.agentID);
            return approvals.request(
              name,
              args,
              detail,
              turn.id,
              turn.group,
              AbortSignal.any([turn.abort.signal, abort.signal, ...(childScope ? [childScope.signal] : [])]),
              childScope?.id,
            );
          },
        };

        session = resume ? resumeSessionFn(resume, sessionOptions) : createSessionFn(sessionOptions);
        rawTransport = streamingTransport(
          session,
          data => {
            stderr = (stderr + data).slice(-4096);
          },
          proc => {
            const exited = new Promise<void>(resolve => {
              proc.once('exit', () => resolve());
              proc.once('error', () => resolve());
            });
            child = { process: proc, exited };
            // The SDK does not handle stdin errors after writing to an exiting CLI.
            proc.stdin?.on('error', () => current.stop());
          },
        );

        const firstInput = userInput(initialPrompt);
        startup.requestId = firstInput._meta[requestIdKey];
        await session.send(firstInput);

        while (!abort.signal.aborted && !closed && !rawTransport.closed) {
          let sawResult = false;
          for await (const frame of session.stream()) {
            if (abort.signal.aborted || closed) break;

            if (frame.type === 'result') sawResult = true;

            if (
              ((frame.type === 'system' && frame.subtype === 'init') || (frame.type === 'result' && !resultFailure(frame)))
              && nativeSessionId(frame.session_id)
            ) {
              runtimeSessionId = frame.session_id;
              if (frame.session_id !== savedId) {
                savingState = true;
                await state.save(frame.session_id);
                savedId = frame.session_id;
                savingState = false;
                if (abort.signal.aborted || closed) break;
              }
            }

            const turn = active;
            if (!turn || turn.phase === 'complete') continue;

            if (frame.type === 'error') {
              turn.modelError = frame.error;
              throw new Error(frame.error);
            }

            if (frame.type === 'result') {
              if (frame._requestId && frame._requestId !== turn.requestId) continue;
              turn.phase = 'complete';
              const error = resultFailure(frame);
              if (error) {
                turn.modelError = error;
                throw new Error(error);
              }
              turn.result = frame;
              const declined = (await Promise.all(turn.steers)).filter((item): item is string => item !== undefined);
              if (turn.steerFailure) throw turn.steerFailure;
              const followUps = [...declined, ...turn.queuedPrompts];
              if (abort.signal.aborted || closed || (rawTransport.closed && followUps.length)) break;
              turn.steers.length = 0;
              turn.queuedPrompts.length = 0;
              if (followUps.length) {
                current.write(turn, followUps.join('\n\n'));
              } else {
                finish(turn);
              }
              continue;
            }

            if (
              turn.phase === 'starting'
              && runtimeSessionId
              && (
                (frame.type === 'system' && frame.subtype === 'init')
                || (frame.type === 'stream_event' && !frame.parent_tool_use_id)
                || (frame.type === 'assistant' && !frame.parent_tool_use_id)
                || frame.type === 'tool_progress'
              )
            ) {
              turn.phase = 'active';
            }

            if (
              frame.type === 'tool_progress'
              || (frame.type === 'assistant' && frame.message.content.some(block => block.type === 'tool_use'))
            ) {
              turn.usedTool = true;
            }

            turn.transcript.receive(frame);
          }
          if (!sawResult) break; // EOF without a terminal; do not replay any admitted input.
        }
      } catch (error) {
        failure = error;
      } finally {
        const wasAborted = abort.signal.aborted;
        current.stop();
        await waitForExit();
        const turn = active;
        if (!closed && transport === current) {
          const seenSessionId = runtimeSessionId;
          transport = undefined;
          runtimeSessionId = undefined;
          if (turn) {
            const cause = turn.steerFailure ?? failure;
            const classified = classifyWorkBuddyFailure({
              cause,
              resume: turn === startup ? resume : undefined,
              runtimeSessionId: seenSessionId,
              usedTool: turn.usedTool,
              asked: turn.asked,
              observed: turn.transcript.observed,
              admitted: turn.admitted,
              modelError: turn.modelError,
              stderr,
              token,
            });
            if (classified.retryableAuth && !turn.authRetried && !wasAborted && !savingState) {
              turn.authRetried = true;
              clearDesktopTokenCache();
              if (closed || active !== turn || turn.abort.signal.aborted || transport) return;
              turn.phase = 'starting';
              turn.modelError = undefined;
              turn.transcript.root.failure = undefined;
              startTransport(turn, turn.prompt, savedId);
            } else if (classified.retryableResume && turn === startup && !wasAborted && !savingState) {
              savedId = undefined;
              await state.clear().catch(() => {});
              if (closed || active !== startup || startup.abort.signal.aborted || transport) return;
              startup.phase = 'starting';
              startup.modelError = undefined;
              startup.transcript.root.failure = undefined;
              startTransport(startup, initialPrompt, undefined);
            } else {
              finish(turn, classified.message);
            }
          }
        }
      }
    }

    void read().then(settle, error => {
      const failure = error instanceof Error ? error : new Error('WorkBuddy adapter failed');
      try {
        if (transport === current) {
          transport = undefined;
          runtimeSessionId = undefined;
          if (active) finish(active, failure.message);
        }
      } catch (finishError) {
        workbuddy.onError?.(finishError instanceof Error ? finishError : new Error('WorkBuddy turn cleanup failed'));
      } finally {
        settle();
        workbuddy.onError?.(failure);
      }
    });
  }

  return {
    async dispatch(command, signal) {
      if (command.sessionId !== sessionId) throw new Error('Invalid WorkBuddy session dispatch');
      while (active && (active.id !== command.turnId || active.abort.signal.aborted)) await active.done;
      if (!closed && transport?.abort.signal.aborted) await transport.done;
      signal.throwIfAborted();
      if (closed) throw new Error('WorkBuddy adapter is closed');

      let seen = receipts.get(command.turnId);
      if (!seen) receipts.set(command.turnId, seen = new Set());
      if (receipts.size > 256) receipts.delete(receipts.keys().next().value!);
      const unique = new Set(seen);
      const deliveries = command.deliveries.filter(({ id }) => !unique.has(id) && unique.add(id));
      if (!deliveries.length) return;

      if (active) {
        const prompt = publishAccepted(active, seen, deliveries, true);
        enqueueSteer(active, prompt);
        return;
      }

      let done!: () => void;
      const ended = new Promise<void>(resolve => { done = resolve; });
      const turn: Turn = {
        id: command.turnId,
        group: command.groupChatId,
        prompt: '',
        abort: new AbortController(),
        firstSeq: 0,
        phase: 'starting',
        admitted: 0,
        usedTool: false,
        asked: false,
        authRetried: false,
        steers: [],
        queuedPrompts: [],
        transcript: new WorkBuddyTranscript((type, data) => publish(command.turnId, type, data), model, sessionId, billed),
        done: ended,
        finish: () => { signal.removeEventListener('abort', cancel); done(); },
      };
      active = turn;
      signal.addEventListener('abort', cancel, { once: true });
      const prompt = publishAccepted(turn, seen, deliveries, false);
      turn.prompt = prompt;

      if (transport && !transport.closed) {
        try {
          transport.write(turn, prompt);
          return;
        } catch {
          const broken = transport;
          transport = undefined;
          runtimeSessionId = undefined;
          broken.stop();
          await broken.done;
          if (closed || turn.abort.signal.aborted) return;
        }
      }
      startTransport(turn, prompt, savedId);
    },
    cancel,
    cardAction: approvals.cardAction,
    isActive: () => !!active,
    close() {
      return closing ??= (async () => {
        closed = true;
        clearInterval(heartbeat);
        const current = transport;
        transport = undefined;
        runtimeSessionId = undefined;
        current?.stop();
        current?.settle();
        try {
          if (active) finish(active);
        } finally {
          await Promise.allSettled([approvals.close(), mcp.close()]);
        }
      })();
    },
  };
}
