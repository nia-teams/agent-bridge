import { createHash } from 'node:crypto';
import type { JsonObject, ServerMessage } from './app-server.js';
import { codexFailure, id, Transcript } from './events.js';
import type { Publish, UsageCursor } from './events.js';

type Result = 'end_turn' | 'error' | 'cancelled';
interface Metadata { task?: string; title?: string; model?: string }
interface Child {
  toolCallId: string;
  nativeId?: string;
  transcript: Transcript;
  startTurn?: (task?: string) => void;
  startSeq?: number;
  terminal?: Result;
  summary?: string;
  publish: Publish;
}

const methods = new Set(['turn/started', 'turn/completed', 'item/started', 'item/completed', 'item/agentMessage/delta',
  'item/reasoning/summaryTextDelta', 'thread/tokenUsage/updated', 'error']);
const taskLimit = 32_000;
const text = (value: unknown, max: number) => typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;

/** Hold early notifications until a spawn receipt identifies their child thread. */
export function bufferChildFrame(pending: Map<string, ServerMessage[]>, thread: string, message: ServerMessage) {
  if (!methods.has(message.method)) return;
  const frames = pending.get(thread);
  if (frames) frames.push(message);
  else pending.set(thread, [message]);
}

function promptText(item: JsonObject | undefined): string | undefined {
  if (item?.type !== 'userMessage' || !Array.isArray(item.content)) return;
  let task = '';
  for (const block of item.content) {
    if (block?.type !== 'text' && block?.type !== 'inputText') continue;
    const separator = task ? '\n\n' : '';
    const remaining = taskLimit - task.length - separator.length;
    if (remaining <= 0) break;
    const excerpt = text(block.text, remaining);
    if (excerpt) task += separator + excerpt;
  }
  return task || undefined;
}

const itemNotification = (method: string) => method === 'item/started' || method === 'item/completed';

function promptFrom(message: ServerMessage): string | undefined {
  if (itemNotification(message.method)) return promptText(message.params?.item);
  if (message.method === 'turn/completed' && Array.isArray(message.params?.turn?.items)) {
    for (const item of message.params.turn.items) {
      const prompt = promptText(item);
      if (prompt) return prompt;
    }
  }
}

/** One native subagent tree per Bridge turn. Only correlated child threads can publish. */
export class Subagents {
  private readonly children = new Map<string, Child>();
  private readonly toolCallIds = new Set<string>();
  constructor(private readonly bridgeTurnId: string, private readonly rootModel: string,
    private readonly publish: (type: string, data?: JsonObject) => number, private readonly onSettled: (thread: string) => void,
    private readonly pending = new Map<string, ServerMessage[]>(), private readonly usageCursors = new Map<string, UsageCursor>()) {}

  get running() { return [...this.children.values()].some(child => !child.terminal); }

  runningTurns() {
    return [...this.children].flatMap(([threadId, child]) => !child.terminal && child.nativeId ? [{ threadId, turnId: child.nativeId }] : []);
  }

  ownsThread(thread: string) { return this.children.has(thread); }

  mcpContext() {
    const entry = [...this.children].find(([, child]) => !child.terminal && child.nativeId);
    if (!entry) return;
    const [thread, child] = entry;
    child.startTurn?.();
    return { startSeq: child.startSeq, isRunning: () => !child.terminal && this.children.get(thread) === child };
  }

  /** Parent linkage comes from v1 spawn receipts or v2 structured activity. */
  observeItem(thread: string, item: JsonObject | undefined, completed: boolean, cancelled = false) {
    if (!item || !id(item.id) || cancelled) return;
    if (item.type === 'subAgentActivity' && id(item.agentThreadId) && item.agentThreadId !== thread) {
      const target = item.agentThreadId;
      if (item.kind === 'started') this.link(target, item.id, { title: text(typeof item.agentPath === 'string' ? item.agentPath.split('/').at(-1) : undefined, 200),
        model: text(item.model, 200) });
    } else if (item.type === 'collabAgentToolCall' && item.senderThreadId === thread && Array.isArray(item.receiverThreadIds)) {
      const targets = [...new Set(item.receiverThreadIds.filter((target): target is string => id(target) && target !== thread))];
      for (const target of targets) {
        if (item.tool === 'spawnAgent') this.link(target, targets.length === 1 ? item.id : undefined,
          { task: text(item.prompt, taskLimit), model: text(item.model, 200) });
        if (completed) {
          const child = this.children.get(target);
          const summary = text(item.agentsStates?.[target]?.message, taskLimit);
          if (child && summary) child.summary = summary;
        }
      }
    }
  }

  private link(thread: string, nativeCall: string | undefined, metadata: Metadata) {
    const existing = this.children.get(thread);
    if (existing) {
      if (metadata.task) existing.startTurn?.(metadata.task);
      return;
    }
    const toolCallId = nativeCall && !this.toolCallIds.has(nativeCall) ? nativeCall
      : `codex-subagent:${createHash('sha256').update(JSON.stringify([this.bridgeTurnId, thread])).digest('hex')}`;
    this.toolCallIds.add(toolCallId);
    const title = metadata.title ?? 'Codex subagent';
    const model = metadata.model ?? this.rootModel;
    const mode = 'async';
    const publish = (type: string, data?: JsonObject) => this.publish(type, { ...data, subagentToolCallId: toolCallId });
    const cursor = this.usageCursors.get(thread) ?? {};
    this.usageCursors.set(thread, cursor);
    const child: Child = { toolCallId, transcript: new Transcript(publish, model, [this.bridgeTurnId, 'child', thread], cursor), publish };
    child.startTurn = (task = title) => {
      child.startTurn = undefined;
      child.startSeq = publish('turn_start', { deliveryIds: [], model, meta: { task, title, mode } });
    };
    this.children.set(thread, child);
    this.publish('tool_call_start', { toolCallId, name: 'subagent', input: { task: metadata.task ?? title, title, mode } });
    const buffered = this.pending.get(thread) ?? [];
    this.pending.delete(thread);
    if (metadata.task) child.startTurn(metadata.task);
    else {
      // Prefer a prompt already buffered for this native turn, even if a
      // transcript-producing frame arrived before it. Never look past completion.
      let nativeId: string | undefined;
      for (const message of buffered) {
        const params = message.params;
        const incoming = params?.turnId ?? params?.turn?.id;
        if (!id(incoming)) continue;
        nativeId ??= incoming;
        if (incoming !== nativeId) continue;
        const task = promptFrom(message);
        if (task) { child.startTurn(task); break; }
        if (message.method === 'turn/completed' && params?.turn) break;
      }
    }
    for (const message of buffered) {
      if (child.terminal) break;
      this.receive(thread, message);
    }
  }

  receive(thread: string, message: ServerMessage, cancelled = false) {
    if (!methods.has(message.method)) return;
    const p = message.params ?? {};
    const nativeId = p.turnId ?? p.turn?.id;
    if (!id(nativeId)) return;
    const child = this.children.get(thread);
    if (!child) {
      if (!cancelled) bufferChildFrame(this.pending, thread, message);
      return;
    }
    if (child.terminal) return;
    child.nativeId ??= nativeId;
    if (child.nativeId !== nativeId) return;
    if (message.method === 'turn/started') return;
    const isItem = itemNotification(message.method);
    const task = child.startTurn && !cancelled ? promptFrom(message) : undefined;
    if (isItem && p.item?.type === 'userMessage') {
      if (task) child.startTurn?.(task);
      return;
    }
    // Start before forwarding transcript or terminal events. An empty or
    // missing user message must not prevent the child transcript from starting.
    if (!cancelled || message.method === 'thread/tokenUsage/updated' || message.method === 'turn/completed') {
      child.startTurn?.(task);
    }
    if (message.method === 'turn/completed' && p.turn) {
      if (!cancelled && Array.isArray(p.turn.items)) for (const item of p.turn.items) {
        this.observeItem(thread, item, true);
        child.transcript.item(item, true);
      }
      const error = child.transcript.failure ?? p.turn.error;
      this.finish(child, cancelled || p.turn.status === 'interrupted' ? 'cancelled' : error || p.turn.status === 'failed' ? 'error' : 'end_turn', error);
      this.onSettled(thread);
      return;
    }
    if (isItem) {
      this.observeItem(thread, p.item, message.method === 'item/completed', cancelled);
    }
    child.transcript.receive(message.method, p, nativeId, cancelled);
    return;
  }

  private finish(child: Child, result: Result, error?: unknown) {
    if (child.terminal) return;
    child.terminal = result;
    child.startTurn?.();
    child.transcript.close();
    const failure = result === 'error' ? error ? codexFailure(error) : { message: 'Codex subagent did not complete' } : undefined;
    if (failure) child.publish('error', failure);
    child.publish('turn_end', { stopReason: result, model: child.transcript.model, inputTokens: child.transcript.inputTokens });
    const output = child.transcript.output || child.summary || (result === 'end_turn' ? 'Codex subagent completed' : undefined);
    this.publish('tool_call_end', { toolCallId: child.toolCallId, output,
      error: result === 'cancelled' ? 'Codex subagent cancelled' : failure?.message });
  }

  close(reason: 'cancelled' | 'error' | 'discard') {
    if (reason !== 'discard') for (const child of this.children.values()) this.finish(child, reason);
    this.children.clear();
    this.toolCallIds.clear();
  }
}
