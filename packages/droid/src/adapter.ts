import { access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  AutonomyLevel,
  ProcessTransport,
  ReasoningEffort,
  SessionNotFoundError,
  ToolConfirmationOutcome,
  createSession,
  resumeSession,
  type CreateSessionOptions,
  type DroidSession,
  type ResumeSessionOptions,
} from '@factory/droid-sdk/node';
import {
  createMcpSession,
  findExecutable,
  isBridgeSessionId,
  mcpEntry,
} from '@nia-teams/agent-bridge-core';
import type {
  BridgeDelivery,
  Credentials,
  SessionAdapter,
  SessionAdapterOptions,
} from '@nia-teams/agent-bridge-core';
import { createDroidApprovals } from './approval.js';
import { DroidTurnTranscript, isNiaCollaborationTool } from './events.js';
import { nativeSessionId, sessionState } from './session-state.js';

export interface DroidOptions {
  cwd?: string;
  model?: string;
  effort?: string;
  autonomy?: string;
  fullAuto?: boolean;
  droidBin?: string;
}

export interface DroidSdkHooks {
  createSession?: (options: CreateSessionOptions) => Promise<DroidSession>;
  resumeSession?: (sessionId: string, options: ResumeSessionOptions) => Promise<DroidSession>;
  createTransport?: (options: { droidExecPath: string; cwd: string; env: Record<string, string> }) => ProcessTransport;
}

export interface DroidAdapterOptions extends DroidOptions {
  stateDir: string;
  credentials?: Pick<Credentials, 'issuer' | 'teamId'>;
  approvalTimeoutMs?: number;
  onError?: (error: Error) => void;
  sdk?: DroidSdkHooks;
}

interface Turn {
  id: string;
  group?: string;
  abort: AbortController;
  firstSeq: number;
  done: Promise<void>;
  finish(): void;
}

const VALID_EFFORTS = new Set<string>(Object.values(ReasoningEffort));
const VALID_AUTONOMIES = new Set<string>(Object.values(AutonomyLevel));

export function validateDroidOptions(options: DroidOptions): void {
  if (options.model !== undefined && !options.model.trim()) {
    throw new Error('Invalid --model: value must not be empty');
  }
  if (options.effort !== undefined && !VALID_EFFORTS.has(options.effort)) {
    throw new Error('Invalid --effort: use none, dynamic, off, minimal, low, medium, high, xhigh, or max');
  }
  if (options.autonomy !== undefined && !VALID_AUTONOMIES.has(options.autonomy)) {
    throw new Error('Invalid --autonomy: use off, low, medium, or high');
  }
}

export async function resolveDroidBinary(explicit?: string): Promise<string> {
  const binary = await findExecutable('droid', explicit ?? (process.env.NIA_DROID_BIN || process.env.DROID_BIN), [
    join(homedir(), '.local/bin/droid'),
    join(homedir(), '.factory/bin/droid'),
    '/opt/homebrew/bin/droid',
    '/usr/local/bin/droid',
    ...(process.env.LOCALAPPDATA
      ? [join(process.env.LOCALAPPDATA, 'Programs/droid/droid.exe'), join(homedir(), '.local/bin/droid.exe')]
      : []),
  ]);
  // ProcessTransport spawns the entrypoint itself, without a shell or Node prefix.
  if (/\.(?:cmd|bat)$/i.test(binary) || (process.platform === 'win32' && /\.(?:mjs|cjs|js)$/i.test(binary))) {
    throw new Error('Droid SDK requires a native executable on Windows; pass --droid-bin with droid.exe, not an npm shim');
  }
  if (process.platform !== 'win32') {
    try {
      await access(binary, constants.X_OK);
    } catch {
      throw new Error(`Droid SDK executes scripts as programs; make ${binary} executable with a Node shebang, or select the native droid binary`);
    }
  }
  return binary;
}

export async function createDroidAdapter(options: SessionAdapterOptions, droid: DroidAdapterOptions): Promise<SessionAdapter> {
  const { sessionId, baseUrl, tokenFile, contract, uplink } = options;
  if (!isBridgeSessionId(sessionId)) throw new Error('Invalid Bridge session ID');
  validateDroidOptions(droid);
  const timeout = droid.approvalTimeoutMs ?? 300_000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) {
    throw new Error('Invalid approval timeout');
  }

  const cwd = resolve(droid.cwd ?? process.cwd());
  const fullAuto = droid.fullAuto ?? true;
  const createSessionFn = droid.sdk?.createSession ?? createSession;
  const resumeSessionFn = droid.sdk?.resumeSession ?? resumeSession;
  const createTransportFn = droid.sdk?.createTransport ?? (opts => new ProcessTransport(opts));

  const state = await sessionState(droid.stateDir, sessionId);
  let savedId = await state.load();

  const effectiveModel = droid.model ?? contract.model;
  const effectiveEffort = droid.effort ?? (contract.effort && VALID_EFFORTS.has(contract.effort) ? contract.effort : undefined);
  const displayModel = effectiveModel ?? 'external';

  const settings = {
    ...(effectiveModel !== undefined ? { modelId: effectiveModel } : {}),
    ...(effectiveEffort !== undefined ? { reasoningEffort: effectiveEffort as ReasoningEffort } : {}),
    autonomyLevel: droid.autonomy !== undefined
      ? (droid.autonomy as AutonomyLevel)
      : fullAuto ? AutonomyLevel.High : AutonomyLevel.Off,
  };

  const approvals = createDroidApprovals(
    options,
    droid.credentials,
    timeout,
    message => droid.onError?.(new Error(message)),
  );
  const receipts = new Map<string, Set<string>>();
  const publish = (turnId: string, type: string, data: Record<string, unknown> = {}) =>
    uplink.emit(type, { ...data, turnId });

  let active: Turn | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;
  let resolvedBinary: string | undefined;

  const mcp = await createMcpSession({
    tools: contract.tools,
    async getTurnId() {
      const turn = active;
      if (!turn || closed || turn.abort.signal.aborted) throw new Error('No active Factory Droid turn');
      await uplink.waitForAck(turn.firstSeq);
      if (active !== turn || turn.abort.signal.aborted || closed) throw new Error('No active Factory Droid turn');
      return turn.id;
    },
  });

  const mcpConfig = {
    name: 'nia',
    command: process.execPath,
    args: [mcpEntry],
    env: {
      NIA_BRIDGE_SESSION_ID: sessionId,
      NIA_BRIDGE_SERVER_URL: baseUrl,
      NIA_BRIDGE_TOKEN_FILE: tokenFile,
      NIA_BRIDGE_MCP_SOCKET: mcp.socketPath,
    },
  };

  const heartbeat = setInterval(() => {
    if (closed || !active || active.abort.signal.aborted) return;
    publish(active.id, 'heartbeat');
  }, 12_000).unref();

  function cancel() {
    active?.abort.abort();
  }

  async function runTurn(turn: Turn, deliveries: BridgeDelivery[]): Promise<void> {
    const turnSignal = turn.abort.signal;
    const transcript = new DroidTurnTranscript(
      (type, data) => publish(turn.id, type, data),
      displayModel,
      sessionId,
      turn.id,
    );

    const handlers: Pick<CreateSessionOptions, 'permissionHandler' | 'askUserHandler'> = {
      permissionHandler: async params => {
        for (const entry of params.toolUses) {
          if (closed || turnSignal.aborted || active !== turn) {
            return { selectedOption: ToolConfirmationOutcome.Cancel };
          }
          const { name, namespace } = entry.toolUse;
          if (isNiaCollaborationTool(name, namespace)) continue;
          if (fullAuto) continue;
          const allowed = await approvals.requestPermission(entry, turn.id, turn.group, turnSignal);
          if (!allowed) return { selectedOption: ToolConfirmationOutcome.Cancel };
        }
        return { selectedOption: ToolConfirmationOutcome.ProceedOnce };
      },
      askUserHandler: async params => {
        if (closed || turnSignal.aborted || active !== turn) return { cancelled: true, answers: [] };
        return approvals.requestAskUser(params, turn.id, turn.group, turnSignal);
      },
    };

    const env = Object.fromEntries(
      Object.entries({ ...process.env, DROID_DISABLE_AUTO_UPDATE: 'true' })
        .filter((entry): entry is [string, string] => entry[1] !== undefined),
    );

    let transport: ProcessTransport | undefined;
    let session: DroidSession | undefined;
    let failure: string | undefined;

    const connect = async () => {
      turnSignal.throwIfAborted();
      const binary = resolvedBinary ??= droid.sdk?.createTransport
        ? (droid.droidBin ?? 'droid')
        : await resolveDroidBinary(droid.droidBin);
      turnSignal.throwIfAborted();
      transport = createTransportFn({ droidExecPath: binary, cwd, env });
      await transport.connect();
      return {
        transport,
        ...handlers,
        mcpServers: [mcpConfig],
        abortSignal: turnSignal,
      };
    };

    try {
      const config = await connect();
      let resumed = false;
      const systemPrompt = contract.systemPrompt
        ? { systemPrompt: { type: 'preset' as const, preset: 'droid' as const, append: contract.systemPrompt } }
        : {};
      if (savedId) {
        try {
          session = await resumeSessionFn(savedId, config);
          resumed = true;
        } catch (error) {
          if (!(error instanceof SessionNotFoundError)) throw error;
          await transport!.close();
          transport = undefined;
          savedId = undefined;
          session = await createSessionFn({
            ...await connect(),
            cwd,
            ...settings,
            ...systemPrompt,
          });
        }
      } else {
        session = await createSessionFn({
          ...config,
          cwd,
          ...settings,
          ...systemPrompt,
        });
      }

      if (nativeSessionId(session.id) && session.id !== savedId) {
        await state.save(session.id);
        savedId = session.id;
      }

      if (resumed && Object.keys(settings).length > 0) {
        await session.updateSettings(settings);
      }

      const prompt = deliveries.map(delivery => delivery.text).join('\n\n');
      for await (const event of session.stream(prompt, { abortSignal: turnSignal, includePartialMessages: true })) {
        if (closed || turnSignal.aborted) break;
        transcript.receive(event);
      }

      if (!turnSignal.aborted && !closed) {
        if (transcript.failure) {
          failure = transcript.failure;
        } else if (!transcript.sawResult) {
          failure = 'Droid stream ended without a result';
        }
      }
    } catch (error) {
      if (!turnSignal.aborted && !closed) {
        failure = error instanceof Error ? error.message : String(error);
      }
    } finally {
      try {
        await session?.close();
      } catch (closeError) {
        if (!turnSignal.aborted && !closed) {
          droid.onError?.(closeError instanceof Error ? closeError : new Error(String(closeError)));
        }
      }
      try {
        await transport?.close();
      } catch (closeError) {
        if (!turnSignal.aborted && !closed) {
          droid.onError?.(closeError instanceof Error ? closeError : new Error(String(closeError)));
        }
      }
      if (active === turn) active = undefined;
      const cancelled = turnSignal.aborted || closed || transcript.interrupted;
      try {
        if (!closed) {
          if (failure && !cancelled) publish(turn.id, 'error', { message: failure });
          transcript.finish(cancelled ? 'cancelled' : failure ? 'error' : 'end_turn');
          publish(turn.id, 'idle');
        }
      } finally {
        turn.abort.abort();
        turn.finish();
      }
    }
  }

  return {
    async dispatch(command, signal) {
      if (command.sessionId !== sessionId) throw new Error('Invalid Factory Droid session dispatch');
      while (active) await active.done;
      signal.throwIfAborted();
      if (closed) throw new Error('Factory Droid adapter is closed');

      let seen = receipts.get(command.turnId);
      if (!seen) receipts.set(command.turnId, seen = new Set());
      if (receipts.size > 256) receipts.delete(receipts.keys().next().value!);
      const unique = new Set(seen);
      const deliveries = command.deliveries.filter(({ id }) => !unique.has(id) && unique.add(id));
      if (!deliveries.length) return;

      let finish!: () => void;
      const done = new Promise<void>(resolve => { finish = resolve; });
      const onSignalAbort = () => cancel();
      const turn: Turn = {
        id: command.turnId,
        group: command.groupChatId,
        abort: new AbortController(),
        firstSeq: 0,
        done,
        finish: () => {
          signal.removeEventListener('abort', onSignalAbort);
          finish();
        },
      };
      active = turn;
      signal.addEventListener('abort', onSignalAbort, { once: true });

      const deliveryIds = deliveries.map(delivery => delivery.id);
      const messageIds = [...new Set(deliveries.flatMap(delivery => delivery.messageId ? [delivery.messageId] : []))];
      turn.firstSeq = publish(turn.id, 'turn_start', { deliveryIds, model: displayModel });
      for (const deliveryId of deliveryIds) {
        seen.add(deliveryId);
        publish(turn.id, 'ack', { deliveryId });
      }
      if (messageIds.length) publish(turn.id, 'messages_consumed', { messageIds });

      await runTurn(turn, deliveries);
    },
    cancel,
    cardAction: approvals.cardAction,
    isActive: () => Boolean(active),
    close() {
      return closing ??= (async () => {
        closed = true;
        clearInterval(heartbeat);
        cancel();
        try {
          await active?.done;
        } finally {
          await Promise.allSettled([approvals.close(), mcp.close()]);
        }
      })();
    },
  };
}
