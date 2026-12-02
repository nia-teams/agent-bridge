import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { query, type McpSdkServerConfigWithInstance, type Query, type SDKUserMessage, type SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { createToolServer, findExecutable, executableCommand, RuntimeInvalidResumeError, RuntimeMissingResultError, SdkToolActivity, type TurnContext, type TurnRunner } from '@nia-teams/agent-bridge-core';

export interface ClaudeRunnerOptions { cwd: string; model?: string; fullAuto?: boolean; claudeBin?: string }
export async function resolveClaudeBinary(explicit?: string): Promise<string> {
  return findExecutable('claude', explicit ?? process.env.CLAUDE_BIN, [join(homedir(), '.local/bin/claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude']);
}

interface ActiveTurn {
  context: TurnContext;
  toolActivity: SdkToolActivity;
  pending: Set<string>;
  finish(error?: unknown): void;
  error?: Error;
  usedTool?: boolean;
  admitted?: boolean;
  promptTooLong?: boolean;
}

// CLI 2.1.319 emits this text on both the invalid_request assistant frame
// and failed result, optionally with request/tool token attribution.
function promptTooLong(text: string): boolean {
  return text === 'Prompt is too long' || /^Prompt is too long · the request is ~\d+ tokens \(limit \d+\)/.test(text);
}

class ClaudeSession {
  private readonly input = new Readable({ objectMode: true, read() {} });
  private readonly controller = new AbortController();
  private readonly query: Query;
  private readonly server: ReturnType<typeof createToolServer>;
  private turn?: ActiveTurn;
  private sessionId?: string;
  private stderr = '';
  readonly done: Promise<void>;
  get closed(): boolean { return this.controller.signal.aborted; }

  constructor(options: ClaudeRunnerOptions, binary: string, initial: TurnContext, readonly contract: string, scope: AbortSignal) {
    const fullAuto = options.fullAuto ?? true;
    const signal = this.controller.signal;
    this.server = createToolServer({ tools: initial.tools, signal, callTool: async (name, args) => {
      const context = this.turn?.context;
      if (!context || context.signal.aborted) throw new Error('No active Claude Code turn');
      return context.callTool(name, args);
    } }, true);
    try {
      this.query = query({ prompt: this.input as AsyncIterable<SDKUserMessage>, options: {
        // The SDK recognizes .js/.mjs itself; use the host hook for batch wrappers and .cjs.
        ...(/\.(?:cmd|bat|cjs)$/i.test(binary) ? { spawnClaudeCodeProcess: (options: SpawnOptions) => {
          const command = executableCommand(binary, options.args);
          return spawn(command.file, command.args, { ...command.options, cwd: options.cwd, env: options.env, signal: options.signal, stdio: ['pipe', 'pipe', 'pipe'] });
        } } : {}),
        pathToClaudeCodeExecutable: binary, cwd: options.cwd, model: options.model, resume: initial.resume,
        abortController: this.controller, permissionMode: fullAuto ? 'bypassPermissions' : 'default', allowDangerouslySkipPermissions: fullAuto,
        settingSources: ['user', 'project', 'local'], systemPrompt: { type: 'preset', preset: 'claude_code', append: initial.systemPrompt },
        mcpServers: { nia: { type: 'sdk', name: 'nia', instance: this.server } as unknown as McpSdkServerConfigWithInstance }, strictMcpConfig: true,
        canUseTool: async (name, input, detail) => {
          const context = this.turn?.context;
          if (!context || context.signal.aborted) return { behavior: 'deny', message: 'No active Claude Code turn' };
          signal.throwIfAborted();
          if (this.turn) this.turn.usedTool = true;
          detail.signal?.throwIfAborted();
          // Collaboration tools own their server-side authorization and confirmations.
          if (name.startsWith('mcp__nia__') || fullAuto && name !== 'AskUserQuestion') return { behavior: 'allow', updatedInput: input };
          const result = await context.permission(name, input, detail.signal);
          return result.behavior === 'allow' ? { behavior: 'allow', updatedInput: result.updatedInput ?? input } : { behavior: 'deny', message: result.message ?? 'Denied' };
        }, stderr: data => { this.stderr = (this.stderr + data).slice(-4096); process.stderr.write(data); },
      } });
    } catch (error) {
      this.input.destroy(); void this.server.close().catch(() => {}); throw error;
    }
    const stop = () => this.stop();
    scope.addEventListener('abort', stop, { once: true });
    this.done = this.read().finally(() => scope.removeEventListener('abort', stop));
  }

  stop(): void {
    if (this.closed) return;
    this.query.close();
    this.controller.abort();
    // SDK close does not wake an iterator waiting for the next input locally.
    this.input.destroy();
  }

  async run(context: TurnContext): Promise<void> {
    context.signal.throwIfAborted();
    const stop = () => this.stop();
    context.signal.addEventListener('abort', stop, { once: true });
    try {
      await new Promise<void>((resolve, reject) => {
        const turn: ActiveTurn = { context, toolActivity: new SdkToolActivity(), pending: new Set(), finish: error => error ? reject(error) : resolve() };
        this.turn = turn;
        context.onSteer?.(prompt => {
          // Do not admit more input during startup: a rejected resume may retry only the original batch.
          if (!this.sessionId || this.closed || this.turn !== turn || turn.pending.size >= 64) return false;
          turn.admitted = true;
          this.send(turn, prompt, 'next');
          return true;
        });
        this.send(turn, context.prompt);
      });
    } finally {
      context.signal.removeEventListener('abort', stop);
      if (this.closed) await this.done;
    }
  }

  private send(turn: ActiveTurn, prompt: string, priority?: SDKUserMessage['priority']): void {
    const uuid = randomUUID();
    turn.pending.add(uuid);
    this.input.push({ type: 'user', message: { role: 'user', content: prompt }, session_id: '', parent_tool_use_id: null, uuid, priority } satisfies SDKUserMessage);
  }

  private async read(): Promise<void> {
    let failure: unknown;
    try {
      for await (const event of this.query) {
        if (this.closed) break;
        const turn = this.turn;
        if (!turn || turn.context.signal.aborted) continue;
        const { context } = turn;
        if ((event.type === 'system' && event.subtype === 'init' || event.type === 'result' && !event.is_error) && event.session_id && this.sessionId !== event.session_id) {
          await context.session(event.session_id);
          if (this.closed || context.signal.aborted) break;
          this.sessionId = event.session_id;
        }
        if (event.type === 'assistant') {
          if (!event.parent_tool_use_id) turn.promptTooLong = event.error === 'invalid_request' &&
            event.message.content.some(block => block.type === 'text' && promptTooLong(block.text));
          const tools = event.message.content.filter(block => block.type === 'tool_use');
          if (tools.length) {
            turn.usedTool = true;
            if (!event.parent_tool_use_id) {
              const label = turn.toolActivity.startBatch(tools);
              if (label) await context.activity('executing', label);
            }
          }
        } else if (event.type === 'tool_progress') {
          turn.usedTool = true;
          const label = turn.toolActivity.progress(event.tool_name, event.tool_use_id);
          if (label) await context.activity('executing', label);
        }
        if (event.type !== 'result' || this.closed) continue;
        const error = event.subtype !== 'success' ? new Error(event.errors.join('\n') || `Claude Code turn failed: ${event.subtype}`) :
          event.is_error ? new Error(event.result || 'Claude Code turn failed') : undefined;
        // Claude can fold multiple inputs into one turn or run another turn on this same query.
        // An SDK result (and even queued_turn_count=0) may race a newly-written input.
        const ids = event.user_message_uuids ?? (event.user_message_uuid ? [event.user_message_uuid] : []);
        if (!ids.length || !event.user_message_uuids && turn.pending.has(ids[0]!) && ids[0] !== turn.pending.values().next().value) {
          throw error ?? new Error('Claude Code result did not identify all consumed input; update the local Claude Code CLI');
        }
        let matched = false;
        for (const id of ids) if (turn.pending.delete(id)) matched = true;
        if (!matched) continue;
        turn.error ??= error;
        if (turn.pending.size) continue;
        if (context.resume && !turn.usedTool && !turn.admitted && turn.promptTooLong &&
            turn.error && promptTooLong(turn.error.message)) {
          throw new RuntimeInvalidResumeError(turn.error.message);
        }
        this.turn = undefined;
        turn.finish(turn.error);
      }
      failure = new Error('Claude Code stream exited before completing the turn');
    } catch (error) { failure = error; }
    finally {
      this.stop();
      // Query.return waits for the SDK's transport cleanup; await MCP teardown too.
      await Promise.allSettled([this.query.return?.(), this.server.close()]);
      const turn = this.turn;
      this.turn = undefined;
      const resume = turn?.context.resume;
      const missing = resume && !this.sessionId && !turn?.usedTool && !turn?.admitted && `No conversation found with session ID: ${resume}`;
      if (missing && (this.stderr.includes(missing) || (failure instanceof Error && failure.message.includes(missing)))) {
        failure = new RuntimeMissingResultError(false, missing);
      }
      turn?.finish(turn.context.signal.aborted ? turn.context.signal.reason : failure);
    }
  }
}

export function createClaudeRunner(options: ClaudeRunnerOptions): TurnRunner {
  const sessions = new WeakMap<AbortSignal, ClaudeSession>();
  const open = new Set<ClaudeSession>();
  return Object.assign(async (context: TurnContext) => {
    const scope = context.sessionSignal ?? context.signal;
    const contract = JSON.stringify([context.systemPrompt, context.tools]);
    let session = sessions.get(scope);
    if (session && (session.closed || session.contract !== contract)) {
      session.stop(); await session.done; session = undefined;
    }
    if (!session) {
      const binary = await resolveClaudeBinary(options.claudeBin);
      scope.throwIfAborted(); context.signal.throwIfAborted();
      session = new ClaudeSession(options, binary, context, contract, scope);
      sessions.set(scope, session); open.add(session);
      const current = session;
      void current.done.then(() => { open.delete(current); if (sessions.get(scope) === current) sessions.delete(scope); });
    }
    try { await session.run(context); }
    finally {
      if (!context.sessionSignal) { session.stop(); await session.done; }
    }
  }, { close: async () => { for (const session of open) session.stop(); await Promise.all([...open].map(session => session.done)); } });
}
