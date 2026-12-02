import { spawn } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultConfigDir, executableCommand, findExecutable, ToolHttpServer, formatCurrentToolActivity, RuntimeInvalidResumeError, type TurnContext, type TurnRunner } from '@nia-teams/agent-bridge-core';
import { asObject, PiExitError, PiRpcClient, PiRpcError, PiRpcRejection, type RpcRecord } from './rpc-client.js';
import { LegacyTurnCompletion, promptDisposition, steerDisposition } from './turn-completion.js';

export interface PiOptions { cwd: string; configDir?: string; model?: string; provider?: string; thinking?: string; piBin?: string }
const levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const extensionPath = fileURLToPath(new URL('./pi-extension.js', import.meta.url));

export function validatePiOptions(options: PiOptions): void {
  for (const [flag, value] of Object.entries({ cwd: options.cwd, model: options.model, provider: options.provider, 'pi-bin': options.piBin })) {
    if (value !== undefined && !value.trim()) throw new Error(`--${flag} must not be empty`);
  }
  if (options.thinking !== undefined && !levels.includes(options.thinking)) throw new Error(`Invalid --thinking: use ${levels.join(', ')}`);
  if (options.provider !== undefined && options.model === undefined) throw new Error('--provider requires --model');
}

export function resolvePiBinary(explicit?: string): Promise<string> {
  return findExecutable('pi', explicit ?? process.env.PI_BIN, [
    join(homedir(), '.local/bin/pi'), join(homedir(), '.bun/bin/pi'), '/opt/homebrew/bin/pi', '/usr/local/bin/pi',
    ...(process.env.APPDATA ? [join(process.env.APPDATA, 'npm/pi')] : []),
  ]);
}

async function sessionExists(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function sessionLoadFailure(error: unknown, path: string): boolean {
  const diagnostic = error instanceof PiExitError ? error.diagnostics : error instanceof PiRpcError ? error.message : '';
  // Only session-specific startup failures warrant retrying with a fresh file.
  return /session file is not a valid .*? session:|(?:failed|unable) to (?:load|read|open) (?:the )?session|no session found matching/i.test(diagnostic)
    || (diagnostic.includes(path) && /\b(?:ENOENT|EISDIR|EACCES|EPERM)\b/.test(diagnostic));
}

async function getState(client: PiRpcClient, signal: AbortSignal): Promise<Record<string, unknown> | undefined> {
  signal.throwIfAborted();
  return asObject(await client.whileAlive(client.request('get_state'), AbortSignal.any([signal, AbortSignal.timeout(30_000)])));
}

class PiSession {
  private readonly controller = new AbortController();
  private readonly server: ToolHttpServer;
  private readonly lifetime: ReturnType<typeof addAbortListener>;
  private starting?: Promise<void>;
  private client?: PiRpcClient;
  private promptDir?: string;
  private turn?: TurnContext;
  private closing?: Promise<void>;
  get closed(): boolean { return this.controller.signal.aborted; }

  constructor(
    initial: TurnContext, readonly contract: string, scope: AbortSignal, private readonly onClose: () => void,
    private readonly options: PiOptions, private readonly cwd: string, private readonly sessionDir: string,
  ) {
    this.server = new ToolHttpServer({ signal: this.controller.signal, tools: initial.tools, callTool: async (name, args) => {
      const turn = this.turn;
      if (!turn || turn.signal.aborted) throw new Error('No active Pi turn');
      return turn.callTool(name, args);
    } });
    this.lifetime = addAbortListener(scope, () => { void this.close().catch(() => {}); });
  }

  private async start(context: TurnContext): Promise<void> {
    const { signal, resume } = context;
    const { options, cwd, sessionDir } = this;
    if (resume && !isAbsolute(resume)) throw new Error('Stored Pi session path must be absolute');
    const binary = await resolvePiBinary(options.piBin);
    await mkdir(sessionDir, { recursive: true, mode: 0o700 });
    signal.throwIfAborted();
    const args = ['--mode', 'rpc', '-e', extensionPath, '--session-dir', sessionDir];
    if (context.systemPrompt) {
      this.promptDir = await mkdtemp(join(tmpdir(), 'nia-pi-'));
      const path = join(this.promptDir, 'system.md');
      await writeFile(path, context.systemPrompt, { mode: 0o600 });
      args.push('--append-system-prompt', path);
    }
    for (const key of ['provider', 'model', 'thinking'] as const) {
      const option = options[key];
      if (option !== undefined) args.push(`--${key}`, option);
    }
    signal.throwIfAborted();
    const endpoint = await this.server.start();
    const deferredTools = context.tools.filter(tool => tool.deferLoading).map(tool => tool.name);
    const launch = async (resumeFile?: string) => {
      signal.throwIfAborted();
      const command = executableCommand(binary, resumeFile ? [...args, '--session', resumeFile] : args);
      this.client = new PiRpcClient(spawn(command.file, command.args, {
        cwd, ...command.options, stdio: 'pipe', env: {
          ...process.env, NIA_BRIDGE_MCP_URL: endpoint.url, NIA_BRIDGE_MCP_TOKEN: endpoint.headers.Authorization.slice('Bearer '.length),
          NIA_BRIDGE_DEFERRED_TOOLS: deferredTools.length ? JSON.stringify(deferredTools) : undefined,
        },
      }));
      return getState(this.client, signal);
    };
    let state: Record<string, unknown> | undefined;
    if (resume && await sessionExists(resume)) {
      try { state = await launch(resume); }
      catch (error) {
        signal.throwIfAborted();
        if (!sessionLoadFailure(error, resume) && await sessionExists(resume)) throw error;
        await this.client?.close();
        state = await launch();
      }
    } else state = await launch();
    const { client } = this;
    const sessionFile = state?.sessionFile;
    if (!client || typeof sessionFile !== 'string' || !isAbsolute(sessionFile)) throw new Error('Pi get_state did not return an absolute sessionFile');
    client.onFailure(() => { if (!this.turn) void this.close().catch(() => {}); });
    await client.whileAlive(context.session(sessionFile), signal);
  }

  async run(context: TurnContext): Promise<void> {
    const signal = AbortSignal.any([context.signal, this.controller.signal]);
    signal.throwIfAborted();
    if (this.turn) throw new Error('Pi session already has an active turn');
    const turn = this.turn = { ...context, signal };
    try {
      await (this.starting ??= this.start(turn));
      signal.throwIfAborted();
      const client = this.client!;
      const followups = await promptRun(client, turn, turn.prompt, true);
      for (const message of followups) await promptRun(client, turn, message, false);
    } catch (error) {
      await this.close(context.signal.aborted).catch(() => {});
      throw error;
    } finally {
      this.turn = undefined;
      if (this.client?.failed) await this.close();
    }
  }

  close(abort = this.turn !== undefined): Promise<void> {
    return this.closing ??= this.dispose(abort);
  }

  private async dispose(abort: boolean): Promise<void> {
    this.controller.abort(); // Revoke tool access before waiting on the child.
    this.lifetime[Symbol.dispose]();
    try {
      await this.starting?.catch(() => {});
      try { await this.client?.close(abort); }
      finally {
        try { await this.server.close(); }
        finally { if (this.promptDir) await rm(this.promptDir, { recursive: true, force: true }); }
      }
    } finally { this.onClose(); }
  }
}

export function createPiRunner(options: PiOptions): TurnRunner {
  validatePiOptions(options);
  const cwd = resolve(options.cwd);
  const sessionDir = resolve(options.configDir ?? defaultConfigDir('nia-teams-pi', 'NIA_PI_CONFIG_DIR'), 'sessions');
  const sessions = new WeakMap<AbortSignal, PiSession>();
  const open = new Set<PiSession>();
  let closed = false;
  let closing: Promise<void> | undefined;
  return Object.assign(async (context: TurnContext) => {
    const scope = context.sessionSignal ?? context.signal;
    const contract = JSON.stringify([context.systemPrompt, context.tools]);
    let session = sessions.get(scope);
    if (session && (session.closed || session.contract !== contract)) {
      await session.close(); session = undefined;
    }
    if (closed) throw new Error('Pi runner is closed');
    scope.throwIfAborted(); context.signal.throwIfAborted();
    if (!session) {
      const current = new PiSession(context, contract, scope, () => {
        if (sessions.get(scope) === current) sessions.delete(scope);
        open.delete(current);
      }, options, cwd, sessionDir);
      session = current;
      sessions.set(scope, session); open.add(session);
    }
    try { await session.run(context); }
    finally { if (!context.sessionSignal) await session.close(); }
  }, { close: () => {
    closed = true;
    return closing ??= Promise.all([...open].map(session => session.close())).then(() => {});
  } });
}

function rejectedWhileIdle(error: unknown): boolean {
  return error instanceof PiRpcRejection && error.command === 'steer' &&
    /^Pi steer: (?:cannot steer: )?(?:(?:the )?agent (?:is )?)?(?:not (?:currently )?streaming|idle|no active (?:agent )?run)\.?$/i.test(error.message);
}

async function promptRun(client: PiRpcClient, context: TurnContext, message: string, allowSteer: boolean): Promise<string[]> {
  context.signal.throwIfAborted();
  let resolveSettled!: (event: RpcRecord) => void;
  const settled = new Promise<RpcRecord>(resolve => { resolveSettled = resolve; });
  let rejectSteer!: (error: unknown) => void;
  const steerFailure = new Promise<never>((_, reject) => { rejectSteer = reject; });
  // Install the rejection handler before admitting any asynchronous RPCs.
  const stopChecks = new AbortController();
  const signal = AbortSignal.any([context.signal, stopChecks.signal]);
  const legacy = new LegacyTurnCompletion();
  const pending: string[] = [];
  const followups: string[] = [];
  let draining: Promise<void> | undefined;
  let started = false, streaming = false, finishing = false, admitted = false;
  let assistantError: string | undefined;
  let overflowExhausted = false, usedTool = false;
  const unsubscribe = client.subscribe(event => {
    legacy.observe(event);
    if (event.type === 'agent_start') streaming = true;
    else if (event.type === 'agent_end' || event.type === 'auto_retry_start' || event.type === 'compaction_start') streaming = false;
    else if (event.type === 'compaction_end' && event.reason === 'overflow' && event.willRetry === false && event.aborted === false) {
      // Pi 0.74.2 distinguishes repeated overflow from other compaction
      // failures (which can themselves be authentication or network errors).
      overflowExhausted = event.errorMessage === 'Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.';
    } else if (event.type === 'agent_settled') { finishing = true; resolveSettled(event); }
    else if (event.type === 'tool_execution_start') {
      usedTool = true;
      const label = formatCurrentToolActivity(event.toolName, event.args);
      if (label) void context.activity('executing', label).catch(() => {});
    } else if (event.type === 'message_end') {
      const msg = asObject(event.message);
      if (msg?.role === 'assistant') {
        if (Array.isArray(msg.content) && msg.content.some(block => asObject(block)?.type === 'toolCall')) usedTool = true;
        overflowExhausted = false;
        assistantError = msg.stopReason === 'error' || msg.stopReason === 'aborted'
          ? typeof msg.errorMessage === 'string' ? msg.errorMessage : `Pi model ${msg.stopReason}`
          : undefined;
      }
    }
  });
  async function drainSteers(): Promise<void> {
    try {
      while (pending.length) {
        signal.throwIfAborted();
        // Dispatch one at a time: Pi can run async extension input handlers.
        // If a steer missed the run, keep that input and the unsent suffix in order.
        if (finishing || !streaming) { finishing = true; followups.push(...pending.splice(0)); return; }
        const input = pending.shift()!;
        try {
          const data = await client.whileAlive(client.request('steer', { message: input }), AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
          steerDisposition(data);
        } catch (error) {
          finishing = true;
          if (!rejectedWhileIdle(error)) throw error;
          followups.push(input, ...pending.splice(0)); return;
        }
      }
    } catch (error) { rejectSteer(error); }
    finally { draining = undefined; }
  }
  try {
    const work = async () => {
      const response = await client.whileAlive(client.request('prompt', { message }), signal);
      const disposition = promptDisposition(response);
      if (disposition === 'handled') return;
      started = true;
      const completion = disposition === 'legacy'
        ? Promise.race([settled, waitForLegacyIdle(client, legacy, signal, () => admitted)])
        : settled;
      const event = await client.whileAlive(completion, signal);
      finishing = true;
      await draining;
      if (event?.aborted === true) throw new Error('Pi run aborted');
      if (assistantError) {
        if (context.resume && allowSteer && !admitted && !usedTool && overflowExhausted) throw new RuntimeInvalidResumeError(assistantError);
        throw new Error(assistantError);
      }
      if (admitted) {
        // Legacy idle probing can see an empty queue before an outstanding
        // steer finishes. Verify again after all steer responses have arrived.
        const count = (await getState(client, signal))?.pendingMessageCount;
        if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) throw new Error('Invalid Pi RPC state for steer completion');
        if (count !== 0) throw new Error('Pi settled with unconsumed queued input');
      }
    };
    if (allowSteer) context.onSteer?.(input => {
      if (!started || !streaming || finishing || signal.aborted || client.failed || pending.length >= 64) return false;
      admitted = true;
      pending.push(input);
      draining ??= drainSteers();
      return true;
    });
    await Promise.race([work(), steerFailure]);
    return followups;
  } finally {
    stopChecks.abort();
    unsubscribe();
  }
}

async function waitForLegacyIdle(client: PiRpcClient, turn: LegacyTurnCompletion, signal: AbortSignal, hasSteer: () => boolean): Promise<void> {
  // Legacy acknowledgments cannot distinguish a handled prompt from a delayed
  // run. Fail explicitly rather than treating pre-run idle as a completed turn.
  const quietMs = 200;
  let pendingSnapshot: { revision: number; since: number } | undefined;
  const startDeadline = performance.now() + 30_000;
  for (;;) {
    await delay(quietMs, undefined, { signal });
    const now = performance.now();
    if (!turn.hasRunBoundary && now >= startDeadline) {
      throw new Error('Legacy Pi RPC did not report a run; extension-handled prompts require a Pi version with prompt disposition');
    }
    if (!turn.canCheck(now, quietMs)) continue;
    const revision = turn.revision;
    const state = await getState(client, signal);
    if (turn.acceptState(state, revision)) return;
    const count = state?.pendingMessageCount;
    if (hasSteer() && turn.revision === revision && state?.isStreaming === false && state.isCompacting === false && typeof count === 'number' && count > 0) {
      if (pendingSnapshot?.revision !== revision) pendingSnapshot = { revision, since: now };
      if (now - pendingSnapshot.since >= 30_000) throw new Error('Pi settled with unconsumed queued input');
    } else pendingSnapshot = undefined;
  }
}
