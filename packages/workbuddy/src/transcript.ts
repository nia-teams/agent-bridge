import { createHash } from 'node:crypto';
import type {
  AssistantMessage, Message, PartialAssistantMessage, RawMessageStreamEvent, TaskNotificationMessage,
  TaskUpdatedMessage, ToolUseContentBlock, UserMessage,
} from '@tencent-ai/agent-sdk';

type RecordValue = Record<string, unknown>;
export type Publish = (type: string, data?: RecordValue) => number;
const record = (x: unknown): RecordValue => x && typeof x === 'object' && !Array.isArray(x) ? x as RecordValue : {};
const bounded = (x: unknown) => (typeof x === 'string' ? x : JSON.stringify(x) ?? '').slice(0, 32_000);
const count = (n: number | undefined | null) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : 0;

export const niaToolPrefix = 'mcp__nia__';
const canonicalTools = new Map(Object.entries({
  Bash: 'shell',
  Read: 'read',
  Write: 'write',
  Edit: 'edit',
  MultiEdit: 'edit',
  Glob: 'grep',
  Grep: 'grep',
  LS: 'ls',
  WebFetch: 'web_fetch',
  WebSearch: 'web_search',
}));

export function normalizedTool(raw: string, original: unknown) {
  const args = record(original);
  if ((raw === `${niaToolPrefix}nia_call_tool` || raw === 'nia_call_tool') && typeof args.name === 'string') {
    return { name: args.name, input: record(args.arguments) };
  }
  const name = raw.startsWith(niaToolPrefix) ? raw.slice(niaToolPrefix.length) : canonicalTools.get(raw) ?? raw;
  return {
    name,
    input: canonicalTools.has(raw) && typeof args.file_path === 'string' ? { ...args, path: args.file_path } : args,
  };
}

type StreamBlock = { type: 'text' | 'thinking'; text: string; matched?: boolean };
type ExtendedUsage = Partial<AssistantMessage['message']['usage']> & { output_tokens_details?: { thinking_tokens?: number } };
type TranscriptMessage = PartialAssistantMessage | AssistantMessage | UserMessage;
type ChildTaskEvent = TaskNotificationMessage | TaskUpdatedMessage;
export type ChildResult = 'end_turn' | 'error' | 'cancelled';
interface UsageSample { model: string; usage?: ExtendedUsage; final?: boolean }
interface ChildMeta { task: string; title: string; mode: 'async' | 'sync' }

class Transcript {
  private streamId?: string;
  private readonly streamed = new Map<string, Map<number, StreamBlock>>();
  private readonly assistantFrames = new Set<string>();
  private readonly streamFrames = new Set<string>();
  private readonly tools = new Map<string, { ended: boolean }>();
  private readonly usage = new Map<string, UsageSample>();
  private thinking = false;
  model: string;
  inputTokens?: number;
  failure?: string;

  constructor(
    readonly publish: Publish,
    model: string,
    private readonly bill: (id: string, data: RecordValue) => void,
    private readonly spawn: (id: string, meta: ChildMeta) => void,
    private readonly childResult: (id: string, reason: ChildResult, result: unknown, output: string) => boolean,
  ) {
    this.model = model;
  }

  endThinking() {
    if (this.thinking) this.publish('thinking_end');
    this.thinking = false;
  }

  private delta(type: StreamBlock['type'], delta: string) {
    if (!delta) return;
    if (type === 'thinking') {
      if (!this.thinking) this.publish('thinking_start');
      this.thinking = true;
      this.publish('thinking_delta', { delta });
    } else {
      this.endThinking();
      this.publish('text_delta', { delta });
    }
  }

  private stream(event: RawMessageStreamEvent) {
    if (event.type === 'message_start') {
      this.endThinking();
      const { id, model, usage } = event.message;
      this.model = model || this.model;
      this.streamId = id;
      if (!this.usage.has(id)) this.usage.set(id, { model: this.model, usage });
    } else if (event.type === 'message_delta' && this.streamId) {
      const sample = this.usage.get(this.streamId);
      if (sample && event.usage) {
        const known = Object.fromEntries(Object.entries(event.usage).filter(([, value]) => value != null));
        sample.usage = { ...sample.usage, ...known };
        sample.final = true;
      }
    } else if (event.type === 'message_stop') {
      this.endThinking();
    } else if (event.type === 'content_block_stop') {
      if (this.streamed.get(this.streamId ?? '')?.get(event.index)?.type === 'thinking') this.endThinking();
    } else if (event.type === 'content_block_start' || event.type === 'content_block_delta') {
      const source = event.type === 'content_block_start' ? event.content_block : event.delta;
      const type = source.type === 'text' || source.type === 'text_delta' ? 'text'
        : source.type === 'thinking' || source.type === 'thinking_delta' ? 'thinking' : undefined;
      if (!type) return;
      const delta = 'text' in source ? source.text : 'thinking' in source ? source.thinking : '';
      const key = this.streamId ?? '';
      let blocks = this.streamed.get(key);
      if (!blocks) this.streamed.set(key, blocks = new Map());
      const block = blocks.get(event.index) ?? { type, text: '' };
      block.text += delta;
      blocks.set(event.index, block);
      this.delta(type, delta);
    }
  }

  private tool(block: ToolUseContentBlock) {
    if (this.tools.has(block.id)) return;
    this.tools.set(block.id, { ended: false });
    this.endThinking();
    const args = record(block.input);
    if (block.name === 'Agent' || block.name === 'Task') {
      const title = typeof args.description === 'string' && args.description ? args.description.slice(0, 200)
        : typeof args.subagent_type === 'string' ? args.subagent_type.slice(0, 200) : 'WorkBuddy subagent';
      const meta: ChildMeta = {
        title,
        task: typeof args.prompt === 'string' ? bounded(args.prompt) : title,
        mode: args.run_in_background === true ? 'async' : 'sync',
      };
      this.publish('tool_call_start', { toolCallId: block.id, name: 'subagent', input: meta });
      this.spawn(block.id, meta);
    } else {
      const { name, input } = normalizedTool(block.name, block.input);
      const safeInput = JSON.stringify(input).length <= 32_000 ? input : { truncated: true };
      this.publish('tool_call_start', { toolCallId: block.id, name, input: safeInput });
      if (name !== 'send_message') this.publish('activity', { toolName: name, arguments: safeInput });
    }
  }

  receive(frame: TranscriptMessage) {
    if (frame.type === 'stream_event') {
      if (frame.uuid && this.streamFrames.has(frame.uuid)) return;
      if (frame.uuid) this.streamFrames.add(frame.uuid);
      this.stream(frame.event);
    } else if (frame.type === 'assistant') {
      if (frame.uuid && this.assistantFrames.has(frame.uuid)) return;
      if (frame.uuid) this.assistantFrames.add(frame.uuid);
      const { id, content, model, usage } = frame.message;
      this.model = model || this.model;
      if (frame.error) {
        this.failure = content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n') || frame.error;
        return;
      }
      if (id && usage && !this.usage.get(id)?.final) this.usage.set(id, { model: this.model, usage });
      let streamed = this.streamed.get(id);
      if (!streamed && this.streamed.has('')) {
        streamed = this.streamed.get('')!;
        this.streamed.set(id, streamed);
        this.streamed.delete('');
      }
      for (const block of content) {
        if (block.type === 'tool_use') {
          this.tool(block);
        } else if (block.type === 'text' || block.type === 'thinking') {
          const text = block.type === 'text' ? block.text : block.thinking;
          const seen = [...(streamed?.values() ?? [])].find(value => !value.matched && value.type === block.type && text.startsWith(value.text));
          if (seen) seen.matched = true;
          this.delta(block.type, text.slice(seen?.text.length ?? 0));
          if (block.type === 'thinking') this.endThinking();
        }
      }
    } else if (Array.isArray(frame.message.content)) {
      for (const block of frame.message.content) {
        if (block.type === 'tool_result') {
          const tool = this.tools.get(block.tool_use_id);
          if (!tool || tool.ended) continue;
          const output = bounded(block.content);
          if (this.childResult(block.tool_use_id, block.is_error ? 'error' : 'end_turn', frame.tool_use_result, output)) continue;
          this.endTool(block.tool_use_id, output, block.is_error ? 'WorkBuddy tool failed' : undefined);
        }
      }
    }
  }

  endTool(id: string, output?: string, error?: string) {
    const tool = this.tools.get(id);
    if (!tool || tool.ended) return;
    tool.ended = true;
    this.publish('tool_call_end', { toolCallId: id, ...(output !== undefined && { output }), ...(error && { error }) });
  }

  finish(reason: string) {
    this.endThinking();
    for (const [id, { usage, model }] of this.usage) {
      if (!usage) continue;
      const cachedRead = count(usage.cache_read_input_tokens);
      const uncachedInput = count(usage.input_tokens) + count(usage.cache_creation_input_tokens);
      const outputTotal = count(usage.output_tokens);
      const thought = Math.min(outputTotal, count(usage.output_tokens_details?.thinking_tokens));
      this.inputTokens = uncachedInput + cachedRead;
      this.bill(id, { model, uncachedInput, cachedRead, output: outputTotal - thought, thought });
    }
    for (const [toolCallId, tool] of this.tools) {
      if (!tool.ended) this.endTool(toolCallId, undefined, 'Tool stopped before reporting a result');
    }
    this.publish('turn_end', { model: this.model, stopReason: reason, inputTokens: this.inputTokens });
  }
}

interface Child {
  transcript: Transcript;
  parent: Transcript;
  abort: AbortController;
}

export class WorkBuddyTranscript {
  private readonly children = new Map<string, Child>();
  private readonly taskIds = new Map<string, string>();
  private readonly toolParents = new Map<string, string>();
  private readonly early = new Map<string, (TranscriptMessage | ChildTaskEvent)[]>();
  private readonly ended = new Set<string>();
  readonly root: Transcript;
  observed = false;

  constructor(
    private readonly publish: Publish,
    private readonly model: string,
    private readonly scope: string,
    private readonly billed: Set<string>,
  ) {
    this.root = this.make(publish);
  }

  private make(send: Publish) {
    const transcript: Transcript = new Transcript(
      send,
      this.root?.model ?? this.model,
      (id, data) => {
        if (this.billed.has(id)) return;
        this.billed.add(id);
        const requestId = `workbuddy:${createHash('sha256').update(JSON.stringify([this.scope, id])).digest('hex')}`;
        send('usage', { ...data, requestId });
      },
      (id, meta) => this.child(id, meta, transcript),
      (id, reason, result, output) => this.childResult(id, reason, result, output),
    );
    return transcript;
  }

  childForPermission(toolUseId: string, agentId?: string) {
    const id = this.toolParents.get(toolUseId) ?? (agentId && (this.taskIds.get(agentId) ?? agentId));
    if (!id) return;
    const child = this.children.get(id);
    return child && { id, signal: child.abort.signal };
  }

  private child(id: string, meta: ChildMeta, parent: Transcript) {
    if (this.children.has(id) || this.ended.has(id)) return;
    const transcript = this.make((type, data) => this.publish(type, { ...data, subagentToolCallId: id }));
    this.children.set(id, { transcript, parent, abort: new AbortController() });
    transcript.publish('turn_start', { deliveryIds: [], model: transcript.model, meta });
    const frames = this.early.get(id);
    this.early.delete(id);
    for (const frame of frames ?? []) this.receive(frame);
  }

  private childResult(id: string, reason: ChildResult, result: unknown, output: string): boolean {
    if (!this.children.has(id)) return this.ended.has(id);
    const { status, agentId, isAsync } = record(result);
    if (reason === 'end_turn' && (status === 'async_launched' || isAsync === true)) {
      if (typeof agentId === 'string') this.taskIds.set(agentId, id);
    } else {
      this.finishChild(id, reason, output);
    }
    return true;
  }

  private finishChild(id: string, reason: ChildResult, output?: string) {
    const child = this.children.get(id);
    if (!child) return;
    this.children.delete(id);
    this.ended.add(id);
    child.abort.abort();
    const { transcript } = child;
    const failure = reason === 'cancelled'
      ? undefined
      : transcript.failure ?? (reason === 'error' ? output || 'WorkBuddy subagent failed' : undefined);
    if (failure) transcript.publish('error', { message: failure });
    transcript.finish(failure ? 'error' : reason);
    child.parent.endTool(id, output, reason === 'cancelled' ? 'WorkBuddy subagent cancelled' : failure);
  }

  receive(frame: Message) {
    if (frame.type === 'system') {
      if (frame.subtype === 'task_started' || frame.subtype === 'task_notification') {
        const id = frame.tool_use_id ?? this.taskIds.get(frame.task_id);
        if (!id) return;
        this.taskIds.set(frame.task_id, id);
        if (frame.subtype === 'task_notification') {
          if (this.children.has(id)) {
            this.finishChild(
              id,
              frame.status === 'completed' ? 'end_turn' : frame.status === 'stopped' ? 'cancelled' : 'error',
              frame.summary ? bounded(frame.summary) : undefined,
            );
          } else {
            this.buffer(id, frame);
          }
        }
      } else if (frame.subtype === 'task_updated') {
        const status = frame.status ?? (typeof frame.patch?.status === 'string' ? frame.patch.status : undefined);
        if (status !== 'completed' && status !== 'failed' && status !== 'killed') return;
        const id = this.taskIds.get(frame.task_id);
        if (!id) return;
        if (this.children.has(id)) {
          this.finishChild(id, status === 'completed' ? 'end_turn' : status === 'killed' ? 'cancelled' : 'error');
        } else {
          this.buffer(id, frame);
        }
      }
    } else if (frame.type === 'tool_progress') {
      if (!frame.parent_tool_use_id) {
        const { name } = normalizedTool(frame.tool_name, {});
        if (name !== 'send_message') this.root.publish('activity', { toolName: name, arguments: {} });
      }
    } else if (frame.type === 'assistant' || frame.type === 'user' || frame.type === 'stream_event') {
      if (frame.type === 'stream_event' || (frame.type === 'assistant' && !frame.error)) this.observed = true;
      const id = frame.parent_tool_use_id;
      if (!id) {
        this.root.receive(frame);
      } else {
        const child = this.children.get(id);
        if (!child) return this.buffer(id, frame);
        if (frame.type === 'assistant') {
          for (const block of frame.message.content) {
            if (block.type === 'tool_use') this.toolParents.set(block.id, id);
          }
        }
        child.transcript.receive(frame);
      }
    }
  }

  private buffer(id: string, frame: TranscriptMessage | ChildTaskEvent) {
    if (this.ended.has(id)) return;
    let frames = this.early.get(id);
    if (!frames) this.early.set(id, frames = []);
    frames.push(frame);
  }

  activeChildIds(): string[] {
    return [...this.children.keys()];
  }

  finishChildren(reason: ChildResult) {
    this.early.clear();
    for (const id of [...this.children.keys()].reverse()) this.finishChild(id, reason);
  }
}
