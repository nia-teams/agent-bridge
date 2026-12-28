import { createHash } from 'node:crypto';
import type { DroidStreamEvent, TokenUsage } from '@factory/droid-sdk/node';

type RecordValue = Record<string, unknown>;
export type Publish = (type: string, data?: RecordValue) => number;

const record = (value: unknown): RecordValue =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
const bounded = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value) ?? '').slice(0, 32_000);
const count = (value: number | undefined | null) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;

const canonicalTools = new Map(Object.entries({
  Execute: 'shell',
  Bash: 'shell',
  Read: 'read',
  Write: 'write',
  Create: 'write',
  Edit: 'edit',
  MultiEdit: 'edit',
  ApplyPatch: 'edit',
  Glob: 'grep',
  Grep: 'grep',
  LS: 'ls',
  FetchUrl: 'web_fetch',
  WebFetch: 'web_fetch',
  WebSearch: 'web_search',
}));

export function isNiaCollaborationTool(name: string, namespace?: string): boolean {
  if (namespace) return namespace === 'nia';
  return name.startsWith('nia___') || name.startsWith('nia__') || name.startsWith('mcp__nia__');
}

export function normalizeDroidTool(raw: string, original: unknown): { name: string; input: RecordValue } {
  const args = record(original);
  const stripped = raw.startsWith('mcp__nia__') ? raw.slice('mcp__nia__'.length)
    : raw.startsWith('nia___') ? raw.slice('nia___'.length)
    : raw.startsWith('nia__') ? raw.slice('nia__'.length)
    : raw;
  if (stripped === 'nia_call_tool' && typeof args.name === 'string') {
    return { name: args.name, input: record(args.arguments) };
  }
  const canonical = canonicalTools.get(stripped);
  const name = canonical ?? stripped;
  if (canonical) {
    const filePath = typeof args.file_path === 'string' ? args.file_path
      : typeof args.filePath === 'string' ? args.filePath : undefined;
    if (filePath && typeof args.path !== 'string') {
      return { name, input: { ...args, path: filePath } };
    }
  }
  return { name, input: args };
}

export class DroidTurnTranscript {
  private readonly tools = new Map<string, { ended: boolean }>();
  private readonly streamedText = new Map<string, string>();
  private thinking = false;
  private usage?: TokenUsage;
  private billed = false;
  model: string;
  failure?: string;
  sawResult = false;
  interrupted = false;

  constructor(
    private readonly publish: Publish,
    model: string,
    private readonly sessionId: string,
    private readonly turnId: string,
  ) {
    this.model = model;
  }

  private endThinking() {
    if (this.thinking) this.publish('thinking_end');
    this.thinking = false;
  }

  private emitToolStart(toolUseId: string, rawName: string, rawInput: unknown) {
    if (!toolUseId || this.tools.has(toolUseId)) return;
    this.tools.set(toolUseId, { ended: false });
    this.endThinking();
    const { name, input } = normalizeDroidTool(rawName, rawInput);
    const safeInput = JSON.stringify(input).length <= 32_000 ? input : { truncated: true };
    this.publish('tool_call_start', { toolCallId: toolUseId, name, input: safeInput });
    if (name !== 'send_message') this.publish('activity', { toolName: name, arguments: safeInput });
  }

  private emitToolEnd(toolUseId: string, output?: string, error?: string) {
    const tool = this.tools.get(toolUseId);
    if (!tool || tool.ended) return;
    tool.ended = true;
    this.publish('tool_call_end', {
      toolCallId: toolUseId,
      ...(output !== undefined ? { output } : {}),
      ...(error ? { error } : {}),
    });
  }

  receive(event: DroidStreamEvent): void {
    switch (event.type) {
      case 'thinking_text_delta': {
        if (!event.text) return;
        if (!this.thinking) {
          this.thinking = true;
          this.publish('thinking_start');
        }
        this.publish('thinking_delta', { delta: event.text });
        return;
      }
      case 'thinking_text_complete': {
        this.endThinking();
        return;
      }
      case 'assistant_text_delta': {
        if (!event.text) return;
        this.endThinking();
        const key = `${event.messageId}:${event.blockIndex}`;
        this.streamedText.set(key, (this.streamedText.get(key) ?? '') + event.text);
        this.publish('text_delta', { delta: event.text });
        return;
      }
      case 'assistant': {
        const messageId = event.message?.id ?? '';
        const streamed = [...this.streamedText.entries()]
          .filter(([key]) => messageId ? key.startsWith(`${messageId}:`) : false)
          .map(([, value]) => value)
          .join('');
        if (event.text && (!streamed || (event.text.startsWith(streamed) && event.text.length > streamed.length))) {
          const remainder = streamed ? event.text.slice(streamed.length) : event.text;
          if (remainder) {
            this.endThinking();
            this.publish('text_delta', { delta: remainder });
          }
        }
        return;
      }
      case 'tool_call_delta': {
        if (Object.keys(record(event.toolUse.input)).length > 0) {
          this.emitToolStart(event.toolUse.id, event.toolUse.name, event.toolUse.input);
        }
        return;
      }
      case 'tool_call': {
        this.emitToolStart(event.toolUseId, event.name, event.input);
        return;
      }
      case 'tool_result': {
        this.emitToolEnd(
          event.toolUseId,
          bounded(event.content),
          event.isError ? 'Factory Droid tool failed' : undefined,
        );
        return;
      }
      case 'token_usage_update': {
        this.usage = {
          inputTokens: event.inputTokens,
          outputTokens: event.outputTokens,
          cacheCreationTokens: event.cacheCreationTokens,
          cacheReadTokens: event.cacheReadTokens,
          thinkingTokens: event.thinkingTokens,
        };
        return;
      }
      case 'error': {
        this.failure ??= event.message || 'Factory Droid error';
        return;
      }
      case 'result': {
        this.sawResult = true;
        if (event.tokenUsage) this.usage = event.tokenUsage;
        if (event.subtype === 'interrupted') {
          this.interrupted = true;
        } else if (!event.success || event.subtype !== 'success') {
          this.failure ??= event.error?.message || `Droid turn failed: ${event.subtype}`;
        }
        return;
      }
      default:
        return;
    }
  }

  finish(reason: string): void {
    this.endThinking();
    let inputTokens: number | undefined;
    if (this.usage && !this.billed) {
      this.billed = true;
      const cachedRead = count(this.usage.cacheReadTokens);
      const uncachedInput = count(this.usage.inputTokens) + count(this.usage.cacheCreationTokens);
      const outputTotal = count(this.usage.outputTokens);
      const thought = Math.min(outputTotal, count(this.usage.thinkingTokens));
      inputTokens = uncachedInput + cachedRead;
      const requestId = `droid:${createHash('sha256').update(JSON.stringify([this.sessionId, this.turnId])).digest('hex')}`;
      this.publish('usage', {
        model: this.model,
        uncachedInput,
        cachedRead,
        output: outputTotal - thought,
        thought,
        requestId,
      });
    }
    for (const [toolCallId, tool] of this.tools) {
      if (!tool.ended) this.emitToolEnd(toolCallId, undefined, 'Tool stopped before reporting a result');
    }
    this.publish('turn_end', {
      model: this.model,
      stopReason: reason,
      ...(inputTokens !== undefined ? { inputTokens } : {}),
    });
  }
}
