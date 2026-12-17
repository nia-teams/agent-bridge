import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  configDirectory,
  createMcpSession,
  executableCommand,
  findExecutable,
  IdleSleepGuard,
  isBridgeSessionId,
  normalizeServerUrl,
} from '@nia-teams/agent-bridge-core';
import type {
  BridgeDelivery,
  BridgeDispatch,
  SessionAdapter,
  SessionAdapterOptions,
} from '@nia-teams/agent-bridge-core';
import { piFailure, PiTranscript, sanitizeModel } from './events.js';
import { asObject, PiExitError, PiRpcClient, PiRpcError, PiRpcRejection, type RpcRecord } from './rpc-client.js';
import { LegacyTurnCompletion, promptDisposition, steerDisposition } from './turn-completion.js';

export interface PiOptions {
  cwd?: string;
  model?: string;
  provider?: string;
  thinking?: string;
  piBin?: string;
}

export interface PiAdapterOptions extends PiOptions {
  binary: string;
  stateDir: string;
  onError?: (error: Error) => void;
}

const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const extensionPath = fileURLToPath(new URL('./pi-extension.js', import.meta.url));

export function validatePiOptions(options: PiOptions): void {
  for (const [flag, value] of Object.entries({
    cwd: options.cwd,
    model: options.model,
    provider: options.provider,
    'pi-bin': options.piBin,
  })) {
    if (value !== undefined && !value.trim()) throw new Error(`--${flag} must not be empty`);
  }
  if (options.thinking !== undefined && !(THINKING_LEVELS as readonly string[]).includes(options.thinking)) {
    throw new Error(`Invalid --thinking: use ${THINKING_LEVELS.join(', ')}`);
  }
  if (options.provider !== undefined && options.model === undefined) {
    throw new Error('--provider requires --model');
  }
}

export function resolvePiBinary(explicit?: string): Promise<string> {
  return findExecutable('pi', explicit ?? process.env.NIA_PI_BIN ?? process.env.PI_BIN, [
    join(homedir(), '.local/bin/pi'),
    join(homedir(), '.bun/bin/pi'),
    '/opt/homebrew/bin/pi',
    '/usr/local/bin/pi',
    ...(process.env.APPDATA ? [join(process.env.APPDATA, 'npm/pi')] : []),
  ]);
}

async function sessionExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function sessionLoadFailure(error: unknown, path: string): boolean {
  const diagnostic =
    error instanceof PiExitError ? error.diagnostics : error instanceof PiRpcError ? error.message : '';
  return (
    /session file is not a valid .*? session:|(?:failed|unable) to (?:load|read|open) (?:the )?session|no session found matching/i.test(
      diagnostic,
    ) ||
    (diagnostic.includes(path) && /\b(?:ENOENT|EISDIR|EACCES|EPERM)\b/.test(diagnostic))
  );
}

function rejectedWhileIdle(error: unknown): boolean {
  return (
    error instanceof PiRpcRejection &&
    error.command === 'steer' &&
    /^Pi steer: (?:cannot steer: )?(?:(?:the )?agent (?:is )?)?(?:not (?:currently )?streaming|idle|no active (?:agent )?run)\.?$/i.test(
      error.message,
    )
  );
}

async function getState(client: PiRpcClient, signal: AbortSignal): Promise<Record<string, unknown> | undefined> {
  signal.throwIfAborted();
  return asObject(
    await client.whileAlive(client.request('get_state'), AbortSignal.any([signal, AbortSignal.timeout(30_000)])),
  );
}

const deliveryText = (deliveries: BridgeDelivery[]): string => deliveries.map(d => d.text).join('\n\n');

interface Turn {
  bridgeId: string;
  model: string;
  startSeq: number;
  ended: Promise<void>;
  done(): void;
  cancelled: boolean;
  streaming: boolean;
  finishing: boolean;
  admittedSteer: boolean;
  steering: boolean;
  deferredCompletion?: () => void;
  signal: AbortSignal;
  transcript?: PiTranscript;
}

export async function createPiAdapter(
  options: SessionAdapterOptions,
  pi: PiAdapterOptions,
): Promise<SessionAdapter> {
  const { sessionId, contract, uplink } = options;
  if (!isBridgeSessionId(sessionId)) throw new Error('Invalid Bridge session ID');
  validatePiOptions(pi);

  const cwd = resolve(pi.cwd ?? process.cwd());
  const baseUrl = normalizeServerUrl(options.baseUrl);
  const originKey = createHash('sha256').update(baseUrl).digest('hex');
  const sessionMapDir = await configDirectory(join(pi.stateDir, 'sessions', originKey), true);
  const cursorFile = join(sessionMapDir, sessionId);
  const piSessionsDir = await configDirectory(join(pi.stateDir, 'pi-sessions'), true);

  const sleep = new IdleSleepGuard();
  const received = new Map<string, Set<string>>();
  let client: PiRpcClient | undefined;
  let promptDir: string | undefined;
  let retiring = Promise.resolve();
  let resumedSession = false;
  let activeModel =
    sanitizeModel(pi.model) ??
    (contract.model && contract.model !== 'external' ? sanitizeModel(contract.model) : undefined) ??
    'external';
  let active: Turn | undefined;
  let cancelling: Promise<void> | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;

  const publish = (turn: Turn, type: string, data: Record<string, unknown> = {}) =>
    uplink.emit(type, { ...data, turnId: turn.bridgeId });
  const report = (error: unknown) =>
    pi.onError?.(error instanceof Error ? error : new Error('Pi bridge failed'));

  const heartbeat = setInterval(() => {
    if (active?.startSeq && !active.cancelled) publish(active, 'heartbeat');
  }, 12_000);
  heartbeat.unref();

  const mcp = await createMcpSession({
    tools: contract.tools,
    async getTurnId() {
      const turn = active;
      if (closed || cancelling || !turn || !turn.startSeq || turn.cancelled || turn.signal.aborted) {
        throw new Error('No active Pi turn');
      }
      await uplink.waitForAck(turn.startSeq);
      if (closed || turn.cancelled || turn.signal.aborted || active !== turn) {
        throw new Error('No active Pi turn');
      }
      return turn.bridgeId;
    },
  }).catch(error => {
    clearInterval(heartbeat);
    throw error;
  });

  function acknowledge(turn: Turn, deliveries: BridgeDelivery[], steered = false): void {
    let seen = received.get(turn.bridgeId);
    if (!seen) received.set(turn.bridgeId, (seen = new Set()));
    if (received.size > 256) received.delete(received.keys().next().value!);
    const deliveryIds = deliveries.map(({ id }) => id);
    const messageIds = [...new Set(deliveries.flatMap(({ messageId }) => (messageId ? [messageId] : [])))];
    const startModel = sanitizeModel(turn.model);
    turn.startSeq = publish(turn, 'turn_start', {
      deliveryIds,
      ...(startModel ? { model: startModel } : {}),
    });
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

  function finish(turn: Turn, stopReason: string, failure?: ReturnType<typeof piFailure>): void {
    if (active !== turn) return;
    active = undefined;
    turn.streaming = false;
    turn.finishing = true;
    turn.steering = false;
    turn.deferredCompletion = undefined;
    turn.done();
    sleep.setActive(false);
    if (closed) return;
    turn.transcript?.close();
    if (failure) publish(turn, 'error', failure);
    const finalModel = sanitizeModel(turn.transcript?.model) ?? sanitizeModel(turn.model);
    const boundedStopReason = stopReason.slice(0, 64);
    const inputTokens = turn.transcript?.inputTokens;
    publish(turn, 'turn_end', {
      ...(boundedStopReason ? { stopReason: boundedStopReason } : {}),
      ...(finalModel ? { model: finalModel } : {}),
      ...(typeof inputTokens === 'number' && Number.isSafeInteger(inputTokens) && inputTokens >= 0
        ? { inputTokens }
        : {}),
    });
    publish(turn, 'idle');
  }

  function retire(
    target: PiRpcClient | undefined,
    opts?: { abort?: boolean; clearCursor?: boolean },
  ): Promise<void> {
    const clear = opts?.clearCursor ? () => rm(cursorFile, { force: true }) : undefined;
    if (!target || target !== client) {
      if (!clear) return retiring;
      return (retiring = retiring.then(clear, clear));
    }
    client = undefined;
    resumedSession = false;
    const dirToRemove = promptDir;
    promptDir = undefined;
    const cleanup = async () => {
      try {
        await target.close(opts?.abort ?? false);
      } finally {
        if (dirToRemove) await rm(dirToRemove, { recursive: true, force: true });
        if (clear) await clear();
      }
    };
    return (retiring = retiring.then(cleanup, cleanup));
  }

  async function readSavedSession(): Promise<string | undefined> {
    try {
      const handle = await open(
        cursorFile,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      );
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > 4096 || (process.platform !== 'win32' && info.mode & 0o077)) {
          throw new Error('Invalid Pi session mapping');
        }
        const saved = (await handle.readFile('utf8')).trim();
        if (!saved || !isAbsolute(saved)) throw new Error('Invalid Pi session mapping');
        return saved;
      } finally {
        await handle.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return undefined;
    }
  }

  async function writeSavedSession(sessionFile: string): Promise<void> {
    const tmp = `${cursorFile}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, `${sessionFile}\n`, { mode: 0o600, flag: 'wx' });
      await rename(tmp, cursorFile);
    } finally {
      await rm(tmp, { force: true });
    }
  }

  async function ensureClient(signal: AbortSignal): Promise<{ rpc: PiRpcClient; resumed: boolean }> {
    if (client && !client.failed) return { rpc: client, resumed: resumedSession };
    await retiring;
    signal.throwIfAborted();
    if (closed) throw new Error('Pi session closed');

    await mkdir(piSessionsDir, { recursive: true, mode: 0o700 });
    signal.throwIfAborted();

    const args = ['--mode', 'rpc', '-e', extensionPath, '--session-dir', piSessionsDir];
    let localPromptDir: string | undefined;
    if (contract.systemPrompt) {
      localPromptDir = await mkdtemp(join(tmpdir(), 'nia-pi-'));
      const promptPath = join(localPromptDir, 'system.md');
      await writeFile(promptPath, contract.systemPrompt, { mode: 0o600 });
      args.push('--append-system-prompt', promptPath);
    }
    if (pi.provider !== undefined) args.push('--provider', pi.provider);
    if (pi.model !== undefined) args.push('--model', pi.model);
    if (pi.thinking !== undefined) args.push('--thinking', pi.thinking);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NIA_BRIDGE_MCP_SOCKET: mcp.socketPath,
      NIA_BRIDGE_SESSION_ID: sessionId,
      NIA_BRIDGE_SERVER_URL: baseUrl,
      NIA_BRIDGE_TOKEN_FILE: resolve(options.tokenFile),
    };

    const launch = async (resumeFile?: string) => {
      signal.throwIfAborted();
      const command = executableCommand(pi.binary, resumeFile ? [...args, '--session', resumeFile] : args);
      const rpc = new PiRpcClient(
        spawn(command.file, command.args, {
          cwd,
          ...command.options,
          stdio: 'pipe',
          env,
        }),
      );
      try {
        const state = await getState(rpc, signal);
        return { rpc, state };
      } catch (error) {
        await rpc.close(false).catch(() => {});
        throw error;
      }
    };

    let launched: { rpc: PiRpcClient; state: Record<string, unknown> | undefined };
    let usedResume = false;
    try {
      const saved = await readSavedSession().catch(error => {
        report(error);
        return undefined;
      });
      signal.throwIfAborted();
      if (saved && (await sessionExists(saved))) {
        try {
          launched = await launch(saved);
          usedResume = true;
        } catch (error) {
          signal.throwIfAborted();
          if (!sessionLoadFailure(error, saved) && (await sessionExists(saved))) throw error;
          launched = await launch();
          usedResume = false;
        }
      } else {
        launched = await launch();
      }
    } catch (error) {
      if (localPromptDir) await rm(localPromptDir, { recursive: true, force: true });
      throw error;
    }

    const { rpc, state } = launched;
    const sessionFile = state?.sessionFile;
    if (typeof sessionFile !== 'string' || !isAbsolute(sessionFile)) {
      await rpc.close(false).catch(() => {});
      if (localPromptDir) await rm(localPromptDir, { recursive: true, force: true });
      throw new Error('Pi get_state did not return an absolute sessionFile');
    }

    const stateModel = asObject(state?.model);
    const stateModelId = sanitizeModel(stateModel?.id);
    if (!pi.model && stateModelId) {
      activeModel = stateModelId;
    }

    try {
      await writeSavedSession(sessionFile);
    } catch (error) {
      await rpc.close(false).catch(() => {});
      if (localPromptDir) await rm(localPromptDir, { recursive: true, force: true });
      throw error;
    }
    if (closed || signal.aborted) {
      await rpc.close(false).catch(() => {});
      if (localPromptDir) await rm(localPromptDir, { recursive: true, force: true });
      signal.throwIfAborted();
      throw new Error('Pi session closed');
    }

    client = rpc;
    promptDir = localPromptDir;
    resumedSession = usedResume;

    rpc.onFailure(error => {
      if (client !== rpc) return;
      if (!active) {
        void retire(rpc);
      }
      if (!closed && !cancelling) report(error);
    });

    return { rpc, resumed: usedResume };
  }

  async function waitForLegacyIdle(
    rpc: PiRpcClient,
    legacy: LegacyTurnCompletion,
    signal: AbortSignal,
    hasSteer: () => boolean,
  ): Promise<void> {
    const quietMs = 200;
    let pendingSnapshot: { revision: number; since: number } | undefined;
    const startDeadline = performance.now() + 30_000;
    for (;;) {
      await delay(quietMs, undefined, { signal });
      const now = performance.now();
      if (!legacy.hasRunBoundary && now >= startDeadline) {
        throw new Error(
          'Legacy Pi RPC did not report a run; extension-handled prompts require a Pi version with prompt disposition',
        );
      }
      if (!legacy.canCheck(now, quietMs)) continue;
      const revision = legacy.revision;
      const state = await getState(rpc, signal);
      if (legacy.acceptState(state, revision)) return;
      const count = state?.pendingMessageCount;
      if (
        hasSteer() &&
        legacy.revision === revision &&
        state?.isStreaming === false &&
        state.isCompacting === false &&
        typeof count === 'number' &&
        count > 0
      ) {
        if (pendingSnapshot?.revision !== revision) pendingSnapshot = { revision, since: now };
        if (now - pendingSnapshot.since >= 30_000) throw new Error('Pi settled with unconsumed queued input');
      } else {
        pendingSnapshot = undefined;
      }
    }
  }

  function finishIfCancelled(turn: Turn): boolean {
    if (!closed && !cancelling && active === turn && (turn.cancelled || turn.signal.aborted)) {
      finish(turn, 'cancelled');
      return true;
    }
    return closed || turn.cancelled || turn.signal.aborted || active !== turn;
  }

  function monitorTurn(
    turn: Turn,
    rpc: PiRpcClient,
    disposition: 'started' | 'queued' | 'legacy',
    settled: Promise<RpcRecord>,
    legacy: LegacyTurnCompletion,
    unsubscribe: () => void,
    stopChecks: AbortController,
    originalMessage: string,
    wasResumed: boolean,
    isOverflowRetry: boolean,
  ): void {
    const signal = AbortSignal.any([turn.signal, stopChecks.signal]);
    const completion =
      disposition === 'legacy'
        ? Promise.race([settled, waitForLegacyIdle(rpc, legacy, signal, () => turn.admittedSteer)])
        : settled;

    void (async () => {
      let currentRpc = rpc;
      try {
        const event = await currentRpc.whileAlive(completion, signal);
        turn.finishing = true;
        turn.streaming = false;

        if (finishIfCancelled(turn)) return;
        if (event?.aborted === true) {
          finish(turn, 'cancelled');
          return;
        }

        const assistantError = turn.transcript?.assistantError;
        if (assistantError) {
          const canRetryOverflow =
            wasResumed &&
            !isOverflowRetry &&
            !turn.admittedSteer &&
            !turn.transcript?.usedTool &&
            turn.transcript?.overflowExhausted === true;
          if (canRetryOverflow) {
            stopChecks.abort();
            unsubscribe();
            await retire(currentRpc, { abort: false, clearCursor: true });
            if (finishIfCancelled(turn)) return;
            const fresh = await ensureClient(turn.signal);
            currentRpc = fresh.rpc;
            if (finishIfCancelled(turn)) return;
            turn.finishing = false;
            turn.transcript = new PiTranscript(
              (type, data) => publish(turn, type, data),
              activeModel,
              [sessionId, turn.bridgeId, 'retry'],
            );
            await submitPrompt(turn, fresh.rpc, originalMessage, false, true);
            return;
          }
          finish(turn, 'error', piFailure(assistantError));
          return;
        }

        if (turn.admittedSteer) {
          const count = (await getState(currentRpc, turn.signal))?.pendingMessageCount;
          if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
            throw new Error('Invalid Pi RPC state for steer completion');
          }
          if (count !== 0) throw new Error('Pi settled with unconsumed queued input');
        }

        const finalize = () => {
          if (finishIfCancelled(turn)) return;
          finish(turn, 'end_turn');
        };
        if (turn.steering) turn.deferredCompletion = finalize;
        else finalize();
      } catch (error) {
        if (closed || active !== turn) return;
        if (turn.cancelled || turn.signal.aborted) {
          if (!cancelling) {
            finish(turn, 'cancelled');
            void retire(currentRpc, { abort: true });
          }
          return;
        }
        finish(turn, 'error', piFailure(error));
        if (currentRpc.failed || !(error instanceof PiRpcRejection)) {
          void retire(currentRpc, { abort: false });
        }
      } finally {
        stopChecks.abort();
        unsubscribe();
      }
    })();
  }

  async function submitPrompt(
    turn: Turn,
    rpc: PiRpcClient,
    message: string,
    wasResumed: boolean,
    isOverflowRetry: boolean,
  ): Promise<void> {
    let resolveSettled!: (event: RpcRecord) => void;
    const settled = new Promise<RpcRecord>(resolve => {
      resolveSettled = resolve;
    });
    const stopChecks = new AbortController();
    const legacy = new LegacyTurnCompletion();

    const unsubscribe = rpc.subscribe(event => {
      legacy.observe(event);
      if (event.type === 'agent_start') turn.streaming = true;
      else if (event.type === 'agent_end' || event.type === 'auto_retry_start' || event.type === 'compaction_start') {
        turn.streaming = false;
      } else if (event.type === 'agent_settled') {
        turn.finishing = true;
        turn.streaming = false;
        resolveSettled(event);
      }
      turn.transcript?.receive(event, turn.cancelled || turn.signal.aborted);
    });

    let disposition: 'handled' | 'started' | 'queued' | 'legacy';
    try {
      const response = await rpc.whileAlive(rpc.request('prompt', { message }), turn.signal);
      disposition = promptDisposition(response);
    } catch (error) {
      stopChecks.abort();
      unsubscribe();
      throw error;
    }

    if (finishIfCancelled(turn)) {
      stopChecks.abort();
      unsubscribe();
      return;
    }

    if (disposition === 'handled') {
      stopChecks.abort();
      unsubscribe();
      finish(turn, 'end_turn');
      return;
    }

    monitorTurn(turn, rpc, disposition, settled, legacy, unsubscribe, stopChecks, message, wasResumed, isOverflowRetry);
  }

  return {
    async dispatch(command: BridgeDispatch, signal: AbortSignal) {
      if (command.sessionId !== sessionId) throw new Error('Invalid Pi session dispatch');
      const check = () => {
        if (closed) throw new Error('Pi session closed');
        signal.throwIfAborted();
      };
      const prev = active;
      await cancelling;
      if (prev && prev.bridgeId !== command.turnId) await prev.ended;
      check();

      const seen = new Set(received.get(command.turnId));
      const deliveries = command.deliveries.filter(d => !seen.has(d.id) && seen.add(d.id));
      if (!deliveries.length) return;
      const message = deliveryText(deliveries);

      // Same-turn steering when Pi is actively streaming.
      if (active && active.bridgeId === command.turnId) {
        const turn = active;
        const rpc = client;
        if (rpc && !rpc.failed && turn.streaming && !turn.finishing && !turn.cancelled) {
          let steered = false;
          turn.steering = true;
          try {
            const data = await rpc.whileAlive(
              rpc.request('steer', { message }),
              AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
            );
            steerDisposition(data);
            steered = true;
            turn.admittedSteer = true;
            if (!closed && !signal.aborted && !turn.cancelled && active === turn) {
              acknowledge(turn, deliveries, true);
            }
          } catch (error) {
            if (closed || signal.aborted || turn.cancelled || cancelling) return;
            if (rejectedWhileIdle(error)) {
              // Steer missed the streaming window; wait for active turn to settle, then start a fresh turn.
              turn.steering = false;
              const deferred = turn.deferredCompletion;
              turn.deferredCompletion = undefined;
              deferred?.();
              await turn.ended;
              check();
            } else {
              turn.steering = false;
              const deferred = turn.deferredCompletion;
              turn.deferredCompletion = undefined;
              if (active === turn) {
                if (error instanceof PiRpcRejection) {
                  publish(turn, 'error', { ...piFailure(error), deliveryIds: deliveries.map(d => d.id) });
                  deferred?.();
                  return;
                }
                finish(turn, 'error', piFailure(error));
                void retire(rpc, { abort: false });
              }
              return;
            }
          } finally {
            if (turn.steering) {
              turn.steering = false;
              const deferred = turn.deferredCompletion;
              turn.deferredCompletion = undefined;
              deferred?.();
            }
          }
          if (steered) return;
        } else {
          // Active turn is not steerable (starting or finishing); wait for it to finish.
          await turn.ended;
          check();
        }
      }

      let done!: () => void;
      const ended = new Promise<void>(resolve => {
        done = resolve;
      });
      const turn: Turn = (active = {
        bridgeId: command.turnId,
        model: activeModel,
        startSeq: 0,
        ended,
        done,
        cancelled: false,
        streaming: false,
        finishing: false,
        admittedSteer: false,
        steering: false,
        signal,
      });
      sleep.setActive(true);

      try {
        const { rpc, resumed } = await ensureClient(signal);
        if (finishIfCancelled(turn)) return;
        turn.model = activeModel;
        turn.transcript = new PiTranscript(
          (type, data) => publish(turn, type, data),
          activeModel,
          [sessionId, turn.bridgeId],
        );
        acknowledge(turn, deliveries);
        await submitPrompt(turn, rpc, message, resumed, false);
      } catch (error) {
        if (finishIfCancelled(turn)) return;
        if (!turn.startSeq) acknowledge(turn, deliveries);
        finish(turn, 'error', piFailure(error));
        if (!(error instanceof PiRpcRejection)) {
          await retire(client, { abort: false });
        }
      }
    },

    cancel() {
      const turn = active;
      if (cancelling || !turn) return;
      turn.cancelled = true;
      turn.steering = false;
      turn.deferredCompletion = undefined;
      const rpc = client;
      const task = (cancelling = (async () => {
        try {
          await retire(rpc, { abort: true });
        } catch (error) {
          report(error);
        } finally {
          finish(turn, 'cancelled');
        }
      })());
      void task.then(() => {
        if (cancelling === task) cancelling = undefined;
      });
    },

    isActive: () => !!active || !!cancelling,

    close() {
      return (closing ??= (async () => {
        closed = true;
        clearInterval(heartbeat);
        if (active) finish(active, 'cancelled');
        sleep.close();
        await Promise.all([mcp.close(), retire(client, { abort: true }), cancelling]);
      })());
    },
  };
}
