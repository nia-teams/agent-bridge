import { createHash } from 'node:crypto';
import { diagnosticText } from '@nia-teams/agent-bridge-core';
import type { AssistantStreamFrame, DshTokenUsage, SessionEvent } from './dsh-types.js';

export type Publish = (type: string, data?: Record<string, unknown>) => void;

const authTextPattern =
  /\b(?:(?:http(?:\/\d(?:\.\d)?)?|status(?:[ _-]?code)?)\s*[:=]?\s*(?:401|403)|403\s+forbidden|401\s+unauthorized|auth[_ -]?invalid|unauthorized|unauthenticated|authentication required|not logged in|invalid[_ -](?:api[_ -]?key|grant|token)|token[_ -](?:expired|revoked)|expired[_ -]token|account[_ -]deactivated)\b/i;

const quotaTextPattern =
  /\b(?:(?:http(?:\/\d(?:\.\d)?)?|status(?:[ _-]?code)?)\s*[:=]?\s*429|429\s+too many requests|rate[_ -]?limit(?:ed|exceeded)?|usage[_ -]?limit[_ -]?(?:reached|exceeded)|too many requests|quota[_ -]?(?:exceeded|reached|exhausted))\b/i;

const contextOverflowPattern =
  /\b(?:context[_ -]?length[_ -]?exceeded|context[_ -]?window[_ -]?exceeded|maximum context length|prompt is too long|context overflow)\b/i;

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function bounded(value: unknown, limit = 32_000): string {
  if (typeof value === 'string') return value.slice(0, limit);
  try {
    return (JSON.stringify(value) ?? '').slice(0, limit);
  } catch {
    return String(value ?? '').slice(0, limit);
  }
}

export function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

function validInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function sanitizeModel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 200) : undefined;
}

export function sanitizeToolName(value: unknown): string {
  if (typeof value !== 'string') return 'tool';
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 512) : 'tool';
}

export function parseToolInput(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  const obj = asObject(value);
  if (obj) return obj;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return {};
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return asObject(parsed) ?? { value: parsed };
    } catch {
      return { raw: trimmed.slice(0, 32_000) };
    }
  }
  return { value };
}

export function dshFailure(error: unknown): {
  message: string;
  errorCode?: 'auth_invalid' | 'quota_exhausted';
  code?: string;
} {
  const rec = asObject(error);
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : typeof rec?.message === 'string'
          ? rec.message
          : bounded(error, 4000);
  const status = typeof rec?.status === 'number' ? rec.status : undefined;
  let errorCode: 'auth_invalid' | 'quota_exhausted' | undefined;
  let code: string | undefined;
  if (status === 401 || status === 403 || authTextPattern.test(raw)) {
    errorCode = 'auth_invalid';
  } else if (status === 429 || quotaTextPattern.test(raw)) {
    errorCode = 'quota_exhausted';
  } else if (contextOverflowPattern.test(raw)) {
    code = 'context_window_exceeded';
  } else if (typeof rec?.code === 'string' && rec.code.trim()) {
    code = rec.code.trim().slice(0, 64);
  }
  return {
    message: diagnosticText(raw).slice(0, 350) || 'DSH turn failed',
    ...(errorCode ? { errorCode } : {}),
    ...(code ? { code } : {}),
  };
}

function serializeContent(content: unknown): string {
  if (content === undefined || content === null) return '';
  if (typeof content === 'string') return content.slice(0, 32_000);
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const raw of content) {
      const item = asObject(raw);
      if (item?.type === 'text' && typeof item.text === 'string') {
        texts.push(item.text);
      } else if (item?.type === 'image') {
        texts.push('[image]');
      } else if (item) {
        texts.push(bounded(item, 4000));
      } else if (typeof raw === 'string') {
        texts.push(raw);
      }
    }
    return texts.join('\n').slice(0, 32_000);
  }
  const record = asObject(content);
  if (record && Array.isArray(record.content)) {
    return serializeContent(record.content);
  }
  return bounded(content, 32_000);
}

function normalizeToolActivity(
  toolName: string,
  rawArgs: Record<string, unknown>,
): { toolName: string; arguments: Record<string, unknown> } | undefined {
  let name = sanitizeToolName(toolName);
  let args = rawArgs;
  if (name === 'nia_call_tool' && typeof args.name === 'string' && args.name.trim()) {
    name = args.name.trim().slice(0, 512);
    args = asObject(args.arguments) ?? {};
  }
  if (name === 'send_message' || name === 'mcp__nia-teams__send_message') return undefined;
  return { toolName: name, arguments: args };
}

export class DshTranscript {
  private thinking = false;
  private streamedText = false;
  private streamedThinking = false;
  private streamedUsage = false;
  private readonly streamingToolCalls = new Map<number, { id: string; name: string }>();
  private readonly tools = new Map<string, boolean>();
  private readonly unnamedTools: string[] = [];
  private toolSeq = 0;
  private usageSeq = 0;

  inputTokens?: number;
  lastError?: ReturnType<typeof dshFailure>;
  usedTool = false;
  model: string;

  constructor(
    private readonly publish: Publish,
    model: string,
    private readonly usageScope: readonly string[],
  ) {
    this.model = sanitizeModel(model) ?? '';
  }

  endThinking(): void {
    if (this.thinking) {
      this.thinking = false;
      this.publish('thinking_end');
    }
  }

  endSegment(): void {
    this.endThinking();
  }

  private startThinking(): void {
    if (!this.thinking) {
      this.thinking = true;
      this.publish('thinking_start');
    }
  }

  private resetAttemptStream(): void {
    this.streamedText = false;
    this.streamedThinking = false;
    this.streamedUsage = false;
    this.streamingToolCalls.clear();
  }

  private emitToolStart(toolCallId: string, name: string, input: Record<string, unknown>): void {
    this.endThinking();
    this.usedTool = true;
    const safeName = sanitizeToolName(name);
    if (!this.tools.has(toolCallId)) {
      this.tools.set(toolCallId, false);
      this.publish('tool_call_start', { toolCallId, name: safeName, input });
      const activity = normalizeToolActivity(safeName, input);
      if (activity) this.publish('activity', activity);
    }
  }

  private emitUsage(rawUsage: DshTokenUsage): boolean {
    const rawInput = validInt(rawUsage.inputTokens ?? rawUsage.input);
    const output = validInt(rawUsage.outputTokens ?? rawUsage.output);
    const cachedRead = validInt(rawUsage.cacheReadTokens ?? rawUsage.cacheRead) ?? 0;
    const cachedWrite = validInt(rawUsage.cacheWriteTokens ?? rawUsage.cacheWrite) ?? 0;
    if (rawInput === undefined || output === undefined) return false;
    // Server schema forbids `cachedWrite`; fold cache write tokens into `uncachedInput`.
    const uncachedInput = rawInput + cachedWrite;
    const totalInput = uncachedInput + cachedRead;
    if (
      !Number.isSafeInteger(uncachedInput) ||
      !Number.isSafeInteger(totalInput) ||
      (uncachedInput === 0 && cachedRead === 0 && output === 0)
    ) {
      return false;
    }
    this.inputTokens = totalInput;
    const requestId = `dsh:${createHash('sha256')
      .update(JSON.stringify([...this.usageScope, ++this.usageSeq, uncachedInput, cachedRead, output]))
      .digest('hex')}`;
    this.publish('usage', {
      uncachedInput,
      cachedRead,
      output,
      model: sanitizeModel(this.model) ?? 'external',
      requestId,
    });
    return true;
  }

  handleStreamFrame(frame: AssistantStreamFrame): void {
    if (frame.type === 'start') {
      this.endThinking();
      this.resetAttemptStream();
      return;
    }

    if (frame.type === 'end') {
      this.endThinking();
      if (frame.outcome?.kind === 'abandoned') {
        this.resetAttemptStream();
      }
      return;
    }

    if (frame.type !== 'chunk' || !frame.chunk) return;
    const chunk = frame.chunk;

    if (chunk.type === 'block-start') {
      if (chunk.blockType === 'reasoning') {
        this.startThinking();
      } else if (chunk.blockType === 'text' || chunk.blockType === 'tool-call') {
        this.endThinking();
      }
      return;
    }

    if (chunk.type === 'reasoning-delta') {
      if (typeof chunk.text === 'string' && chunk.text.length > 0) {
        this.startThinking();
        this.streamedThinking = true;
        this.publish('thinking_delta', { delta: chunk.text });
      }
      return;
    }

    if (chunk.type === 'text-delta') {
      if (typeof chunk.text === 'string' && chunk.text.length > 0) {
        this.endThinking();
        this.streamedText = true;
        this.publish('text_delta', { delta: chunk.text });
      }
      return;
    }

    if (chunk.type === 'tool-call-delta') {
      this.endThinking();
      const idx = typeof chunk.index === 'number' ? chunk.index : -1;
      let entry = idx >= 0 ? this.streamingToolCalls.get(idx) : undefined;
      if (!entry && validId(chunk.id)) {
        entry = { id: chunk.id, name: sanitizeToolName(chunk.name) };
        if (idx >= 0) this.streamingToolCalls.set(idx, entry);
        this.publish('tool_input_start', { toolCallId: entry.id, name: entry.name });
      }
      if (entry && typeof chunk.argumentsDelta === 'string' && chunk.argumentsDelta.length > 0) {
        this.publish('tool_input_delta', { toolCallId: entry.id, partial_json: chunk.argumentsDelta });
      }
      return;
    }

    if (chunk.type === 'block-end') {
      const block = asObject(chunk.block);
      if (!block) return;
      if (block.type === 'reasoning') {
        this.endThinking();
      } else if (block.type === 'tool-call') {
        const idx = typeof chunk.index === 'number' ? chunk.index : -1;
        const entry = idx >= 0 ? this.streamingToolCalls.get(idx) : undefined;
        const toolCallId = validId(block.id) ? block.id : entry?.id;
        if (toolCallId) {
          const name = sanitizeToolName(
            typeof block.name === 'string' && block.name.trim() ? block.name : entry?.name,
          );
          const input = parseToolInput(block.arguments);
          this.emitToolStart(toolCallId, name, input);
        }
      }
      return;
    }

    if (chunk.type === 'usage') {
      if (chunk.usage && typeof chunk.usage === 'object' && this.emitUsage(chunk.usage)) {
        this.streamedUsage = true;
      }
      return;
    }

    if (chunk.type === 'finish') {
      this.endThinking();
      if ((chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted') && chunk.reason.failure) {
        this.lastError = dshFailure(chunk.reason.failure);
      }
    }
  }

  handleSessionEvent(event: SessionEvent): void {
    const data = event.data ?? {};

    if (event.type === 'request/header') {
      const headerModel = sanitizeModel(data.header?.config?.model);
      if (headerModel) this.model = headerModel;
      return;
    }

    if (event.type === 'assistant/message') {
      this.endThinking();
      const msg = data.message;
      const msgModel = sanitizeModel(msg?.model);
      if (msgModel) this.model = msgModel;

      const content = msg?.content;
      if (Array.isArray(content)) {
        for (const rawBlock of content) {
          const block = asObject(rawBlock);
          if (!block) continue;
          if (block.type === 'reasoning' || block.type === 'thinking') {
            const text =
              typeof block.text === 'string'
                ? block.text
                : typeof block.thinking === 'string'
                  ? block.thinking
                  : '';
            if (!this.streamedThinking && text.length > 0) {
              this.startThinking();
              this.publish('thinking_delta', { delta: text });
              this.endThinking();
            }
          } else if (block.type === 'text') {
            const text = typeof block.text === 'string' ? block.text : '';
            if (!this.streamedText && text.length > 0) {
              this.publish('text_delta', { delta: text });
            }
          } else if (block.type === 'tool-call' || block.type === 'tool_use') {
            this.usedTool = true;
            if (validId(block.id)) {
              const name = sanitizeToolName(block.name);
              const input = parseToolInput(block.arguments ?? block.input);
              this.emitToolStart(block.id, name, input);
            }
          }
        }
      } else if (typeof content === 'string' && content.length > 0 && !this.streamedText) {
        this.publish('text_delta', { delta: content });
      }

      if (data.usage && !this.streamedUsage) {
        this.emitUsage(data.usage);
      }

      this.resetAttemptStream();
      return;
    }

    if (event.type === 'tool/call') {
      const toolName = sanitizeToolName(data.name ?? data.toolName);
      const input = parseToolInput(data.arguments ?? data.args ?? data.input);
      const toolCallId = validId(data.callId) ? data.callId : `dsh-tool-${++this.toolSeq}`;
      if (!validId(data.callId)) this.unnamedTools.push(toolCallId);
      this.emitToolStart(toolCallId, toolName, input);
      return;
    }

    if (event.type === 'tool/result') {
      const msg = data.message;
      const toolCallId = validId(msg?.toolCallId)
        ? msg.toolCallId
        : validId(data.callId)
          ? data.callId
          : this.unnamedTools.shift();
      if (!toolCallId || this.tools.get(toolCallId) === true) return;
      if (!this.tools.has(toolCallId)) {
        this.emitToolStart(toolCallId, sanitizeToolName(data.name ?? data.toolName), {});
      }
      this.tools.set(toolCallId, true);
      const output = serializeContent(msg?.content ?? data.output ?? data.content);
      const isError = msg?.isError === true || data.isError === true || Boolean(data.error);
      this.publish('tool_call_end', {
        toolCallId,
        output,
        ...(isError
          ? { error: output || data.error?.message || data.error?.code || 'DSH tool did not complete successfully' }
          : {}),
      });
    }
  }

  close(): void {
    this.endThinking();
    for (const [toolCallId, ended] of this.tools) {
      if (!ended) {
        this.tools.set(toolCallId, true);
        this.publish('tool_call_end', { toolCallId, error: 'Tool stopped before reporting a result' });
      }
    }
  }
}
