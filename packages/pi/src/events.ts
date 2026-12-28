import { createHash } from 'node:crypto';
import { diagnosticText } from '@nia-teams/agent-bridge-core';
import { asObject, type RpcRecord } from './rpc-client.js';

export type Publish = (type: string, data?: Record<string, unknown>) => void;

const OVERFLOW_RECOVERY_FAILED =
  'Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.';

const authTextPattern =
  /\b(?:(?:http(?:\/\d(?:\.\d)?)?|status(?:[ _-]?code)?)\s*[:=]?\s*(?:401|403)|403\s+forbidden|401\s+unauthorized|auth[_ -]?invalid|unauthorized|unauthenticated|authentication required|not logged in|invalid[_ -](?:api[_ -]?key|grant|token)|token[_ -](?:expired|revoked)|expired[_ -]token|account[_ -]deactivated)\b/i;

const quotaTextPattern =
  /\b(?:(?:http(?:\/\d(?:\.\d)?)?|status(?:[ _-]?code)?)\s*[:=]?\s*429|429\s+too many requests|rate[_ -]?limit(?:ed|exceeded)?|usage[_ -]?limit[_ -]?(?:reached|exceeded)|too many requests|quota[_ -]?(?:exceeded|reached|exhausted))\b/i;

const contextOverflowPattern =
  /\b(?:context[_ -]?length[_ -]?exceeded|context[_ -]?window[_ -]?exceeded|maximum context length|prompt is too long|context overflow)\b/i;

function bounded(value: unknown, limit = 32_000): string {
  if (typeof value === 'string') return value.slice(0, limit);
  try {
    return (JSON.stringify(value) ?? '').slice(0, limit);
  } catch {
    return String(value ?? '').slice(0, limit);
  }
}

function validId(value: unknown): value is string {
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

function sanitizeToolName(value: unknown): string {
  if (typeof value !== 'string') return 'tool';
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 512) : 'tool';
}

export function piFailure(error: unknown): {
  message: string;
  errorCode?: 'auth_invalid' | 'quota_exhausted';
  code?: string;
} {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : bounded(error, 4000);
  let errorCode: 'auth_invalid' | 'quota_exhausted' | undefined;
  let code: string | undefined;
  if (authTextPattern.test(raw)) {
    errorCode = 'auth_invalid';
  } else if (quotaTextPattern.test(raw)) {
    errorCode = 'quota_exhausted';
  } else if (contextOverflowPattern.test(raw)) {
    code = 'context_window_exceeded';
  }
  return {
    message: diagnosticText(raw).slice(0, 350) || 'Pi turn failed',
    ...(errorCode ? { errorCode } : {}),
    ...(code ? { code } : {}),
  };
}

function serializeToolResult(result: unknown): string {
  if (result === undefined || result === null) return '';
  if (typeof result === 'string') return result.slice(0, 32_000);
  const record = asObject(result);
  if (record && Array.isArray(record.content)) {
    const texts: string[] = [];
    for (const block of record.content) {
      const item = asObject(block);
      if (item?.type === 'text' && typeof item.text === 'string') {
        texts.push(item.text);
      } else if (item?.type === 'image') {
        texts.push('[image]');
      } else if (item) {
        texts.push(bounded(item, 4000));
      }
    }
    return texts.join('\n').slice(0, 32_000);
  }
  return bounded(result, 32_000);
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

export class PiTranscript {
  private thinking = false;
  private streamedText = false;
  private streamedThinking = false;
  private readonly streamingToolCalls = new Map<number, { id: string; name: string }>();
  private readonly tools = new Map<string, boolean>();
  private readonly unnamedTools: string[] = [];
  private toolSeq = 0;
  private usageSeq = 0;

  inputTokens?: number;
  assistantError?: string;
  usedTool = false;
  overflowExhausted = false;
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

  private emitToolStart(toolCallId: string, name: string, input: Record<string, unknown>): void {
    this.endThinking();
    this.usedTool = true;
    const safeName = sanitizeToolName(name);
    const alreadyStarted = this.tools.has(toolCallId);
    if (!alreadyStarted) {
      this.tools.set(toolCallId, false);
      this.publish('tool_call_start', { toolCallId, name: safeName, input });
      const activity = normalizeToolActivity(safeName, input);
      if (activity) this.publish('activity', activity);
    }
  }

  private handleAssistantMessageEvent(evt: Record<string, unknown>): void {
    const kind = evt.type;
    if (kind === 'thinking_start') {
      this.startThinking();
      return;
    }
    if (kind === 'thinking_delta') {
      const delta = typeof evt.delta === 'string' ? evt.delta : '';
      if (!delta) return;
      this.startThinking();
      this.streamedThinking = true;
      this.publish('thinking_delta', { delta });
      return;
    }
    if (kind === 'thinking_end') {
      this.endThinking();
      return;
    }
    if (kind === 'text_start') {
      this.endThinking();
      return;
    }
    if (kind === 'text_delta') {
      const delta = typeof evt.delta === 'string' ? evt.delta : '';
      if (!delta) return;
      this.endThinking();
      this.streamedText = true;
      this.publish('text_delta', { delta });
      return;
    }
    if (kind === 'toolcall_start') {
      this.endThinking();
      const idx = typeof evt.contentIndex === 'number' ? evt.contentIndex : -1;
      const partial = asObject(evt.partial);
      const blocks = Array.isArray(partial?.content) ? partial.content : undefined;
      const block = idx >= 0 && blocks ? asObject(blocks[idx]) : undefined;
      const toolCallId = validId(block?.id) ? block.id : undefined;
      const name = sanitizeToolName(block?.name);
      if (toolCallId && idx >= 0) {
        this.streamingToolCalls.set(idx, { id: toolCallId, name });
        this.publish('tool_input_start', { toolCallId, name });
      }
      return;
    }
    if (kind === 'toolcall_delta') {
      const idx = typeof evt.contentIndex === 'number' ? evt.contentIndex : -1;
      const delta = typeof evt.delta === 'string' ? evt.delta : '';
      if (!delta) return;
      let entry = idx >= 0 ? this.streamingToolCalls.get(idx) : undefined;
      if (!entry && idx >= 0) {
        const partial = asObject(evt.partial);
        const blocks = Array.isArray(partial?.content) ? partial.content : undefined;
        const block = blocks ? asObject(blocks[idx]) : undefined;
        if (validId(block?.id)) {
          entry = { id: block.id, name: sanitizeToolName(block.name) };
          this.streamingToolCalls.set(idx, entry);
          this.publish('tool_input_start', { toolCallId: entry.id, name: entry.name });
        }
      }
      if (entry) {
        this.publish('tool_input_delta', { toolCallId: entry.id, partial_json: delta });
      }
      return;
    }
    if (kind === 'toolcall_end') {
      const idx = typeof evt.contentIndex === 'number' ? evt.contentIndex : -1;
      const tc = asObject(evt.toolCall);
      const entry = idx >= 0 ? this.streamingToolCalls.get(idx) : undefined;
      const toolCallId = validId(tc?.id) ? tc.id : entry?.id;
      const name = sanitizeToolName(typeof tc?.name === 'string' && tc.name.trim() ? tc.name : entry?.name);
      const input = asObject(tc?.arguments) ?? {};
      if (toolCallId) {
        this.emitToolStart(toolCallId, name, input);
      }
    }
  }

  receive(event: RpcRecord, cancelled = false): void {
    if (event.type === 'compaction_end') {
      if (
        event.reason === 'overflow' &&
        event.willRetry === false &&
        event.aborted === false &&
        event.errorMessage === OVERFLOW_RECOVERY_FAILED
      ) {
        this.overflowExhausted = true;
      }
      if (!cancelled && event.aborted !== true) {
        const result = asObject(event.result);
        const summary =
          typeof result?.summary === 'string'
            ? result.summary
            : typeof event.summary === 'string'
              ? event.summary
              : '';
        if (summary) {
          const tokensBefore = validInt(result?.tokensBefore ?? event.tokensBefore);
          this.endThinking();
          this.publish('compaction', {
            summary,
            ...(tokensBefore !== undefined ? { tokensBefore } : {}),
          });
        }
      }
      return;
    }

    if (cancelled) return;

    if (event.type === 'message_start') {
      const msg = asObject(event.message);
      if (msg?.role === 'assistant') {
        this.streamedText = false;
        this.streamedThinking = false;
        this.streamingToolCalls.clear();
      }
      return;
    }

    if (event.type === 'message_update') {
      const evt = asObject(event.assistantMessageEvent);
      if (evt) this.handleAssistantMessageEvent(evt);
      return;
    }

    if (event.type === 'tool_execution_start') {
      const toolName = sanitizeToolName(event.toolName);
      const args = asObject(event.args) ?? {};
      const toolCallId = validId(event.toolCallId) ? event.toolCallId : `pi-tool-${++this.toolSeq}`;
      if (!validId(event.toolCallId)) this.unnamedTools.push(toolCallId);
      this.emitToolStart(toolCallId, toolName, args);
      return;
    }

    if (event.type === 'tool_execution_end') {
      const toolCallId = validId(event.toolCallId) ? event.toolCallId : this.unnamedTools.pop();
      if (!toolCallId || this.tools.get(toolCallId) === true) return;
      if (!this.tools.has(toolCallId)) {
        const toolName = sanitizeToolName(event.toolName);
        this.emitToolStart(toolCallId, toolName, {});
      }
      this.tools.set(toolCallId, true);
      const output = serializeToolResult(event.result);
      const isError = event.isError === true;
      this.publish('tool_call_end', {
        toolCallId,
        output,
        ...(isError ? { error: output || 'Pi tool did not complete successfully' } : {}),
      });
      return;
    }

    if (event.type === 'message_end') {
      const msg = asObject(event.message);
      if (msg?.role !== 'assistant') return;
      this.endThinking();

      const msgModel = sanitizeModel(msg.model);
      if (msgModel) this.model = msgModel;

      if (Array.isArray(msg.content)) {
        for (const rawBlock of msg.content) {
          const block = asObject(rawBlock);
          if (!block) continue;
          if (block.type === 'thinking' && !this.streamedThinking && typeof block.thinking === 'string' && block.thinking) {
            this.startThinking();
            this.publish('thinking_delta', { delta: block.thinking });
            this.endThinking();
          } else if (block.type === 'text' && !this.streamedText && typeof block.text === 'string' && block.text) {
            this.publish('text_delta', { delta: block.text });
          } else if (block.type === 'toolCall') {
            this.usedTool = true;
          }
        }
      }

      const usageObj = asObject(msg.usage);
      if (usageObj) {
        const rawInput = validInt(usageObj.input);
        const output = validInt(usageObj.output);
        const cachedRead = validInt(usageObj.cacheRead) ?? 0;
        const cachedWrite = validInt(usageObj.cacheWrite) ?? 0;
        if (rawInput !== undefined && output !== undefined) {
          const uncachedInput = rawInput + cachedWrite;
          const totalInput = uncachedInput + cachedRead;
          if (
            Number.isSafeInteger(uncachedInput) &&
            Number.isSafeInteger(totalInput) &&
            (uncachedInput > 0 || cachedRead > 0 || output > 0)
          ) {
            this.inputTokens = totalInput;
            const requestId = `pi:${createHash('sha256')
              .update(JSON.stringify([...this.usageScope, ++this.usageSeq, uncachedInput, cachedRead, output]))
              .digest('hex')}`;
            this.publish('usage', {
              uncachedInput,
              cachedRead,
              output,
              model: sanitizeModel(this.model) ?? 'external',
              requestId,
            });
          }
        }
      }

      this.overflowExhausted = false;
      this.assistantError =
        msg.stopReason === 'error' || msg.stopReason === 'aborted'
          ? typeof msg.errorMessage === 'string' && msg.errorMessage
            ? msg.errorMessage
            : `Pi model ${msg.stopReason}`
          : undefined;

      this.streamedText = false;
      this.streamedThinking = false;
      this.streamingToolCalls.clear();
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
