import { createHash } from 'node:crypto';
import { diagnosticText } from '@nia-teams/agent-bridge-core';
import { RpcError } from './app-server.js';
import type { JsonObject } from './app-server.js';

export const id = (value: unknown): value is string => typeof value === 'string' && !!value && value.length <= 256;
const object = (value: unknown): JsonObject => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
function args(value: unknown): JsonObject {
  if (typeof value !== 'string') return object(value);
  try { return object(JSON.parse(value)); } catch { return {}; }
}
export const bounded = (value: unknown, limit = 32_000) => (typeof value === 'string' ? value : JSON.stringify(value) ?? '').slice(0, limit);

const quotaErrorInfos = new Set([
  'rateLimitExceeded', 'usageLimitExceeded', 'sessionBudgetExceeded',
  'apiKeySpendLimitExceeded', 'projectSpendLimitExceeded', 'organizationSpendLimitExceeded',
]);

function extractErrorInfo(wire: JsonObject): unknown {
  return wire.codexErrorInfo ?? object(wire.data).codexErrorInfo;
}

function numericHttpStatus(value: unknown): number | undefined {
  const status = typeof value === 'number' ? value : typeof value === 'string' && /^\d{3}$/.test(value) ? Number(value) : undefined;
  return status !== undefined && status >= 100 && status <= 599 ? status : undefined;
}

function extractHttpStatus(wire: JsonObject, info: unknown): number | undefined {
  const direct = numericHttpStatus(wire.code) ?? numericHttpStatus(object(wire.data).httpStatusCode);
  if (direct !== undefined) return direct;
  if (info && typeof info === 'object' && !Array.isArray(info)) {
    for (const value of Object.values(info as JsonObject)) {
      const nested = numericHttpStatus(object(value).httpStatusCode);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

export function isModelNotFoundError(error: unknown): boolean {
  const wire: JsonObject = error instanceof RpcError ? error.rpc : object(error);
  const info = extractErrorInfo(wire);
  if (info === 'modelNotFound' || wire.code === 'modelNotFound' || wire.code === 'model_not_found') return true;
  const details = bounded([wire.code, wire.codexErrorInfo, wire.data], 4000);
  const message = bounded(wire.message ?? (error instanceof Error ? error.message : error), 4000);
  const combined = `${details} ${message}`;
  return /\b(?:modelNotFound|model[_ -]?not[_ -]?found|unknown model(?: key)?|model\b[^\n]{0,80}\b(?:does not exist|not found|not supported))\b/i.test(combined);
}

const authTextPattern = /\b(?:(?:http(?:\/\d(?:\.\d)?)?|status(?:[ _-]?code)?)\s*[:=]?\s*(?:401|403)|403\s+forbidden|401\s+unauthorized|auth[_ -]?invalid|unauthorized|unauthenticated|authentication required|not logged in|invalid[_ -](?:api[_ -]?key|grant|token)|token[_ -](?:expired|revoked)|expired[_ -]token|refresh[_ -]token[_ -](?:reused|invalidated)|account[_ -]deactivated)\b/i;
const quotaTextPattern = /\b(?:(?:http(?:\/\d(?:\.\d)?)?|status(?:[ _-]?code)?)\s*[:=]?\s*429|429\s+too many requests|rateLimitExceeded|usageLimitExceeded|sessionBudgetExceeded|apiKeySpendLimitExceeded|projectSpendLimitExceeded|organizationSpendLimitExceeded|usage[_ -]?limit[_ -]?(?:reached|exceeded)|rate[_ -]?limit(?:ed)?|too many requests|quota[_ -]?(?:exceeded|reached|exhausted))\b/i;

export function codexFailure(error: unknown): { message: string; errorCode?: 'auth_invalid' | 'quota_exhausted'; code?: string } {
  const wire: JsonObject = error instanceof RpcError ? error.rpc : object(error);
  const info = extractErrorInfo(wire);
  const httpStatus = extractHttpStatus(wire, info);
  const details = bounded([wire.code, wire.codexErrorInfo, wire.data], 4000);
  const message = bounded(wire.message ?? (error instanceof Error ? error.message : error), 4000);
  const combined = `${details} ${message}`;

  let classification: 'auth_invalid' | 'rate_limit' | 'context_window_exceeded' | undefined;
  if (info === 'modelNotFound' || isModelNotFoundError(error)) {
    classification = undefined;
  } else if (typeof info === 'string' && quotaErrorInfos.has(info)) {
    classification = 'rate_limit';
  } else if (info === 'contextWindowExceeded') {
    classification = 'context_window_exceeded';
  } else if (info === 'unauthorized') {
    classification = 'auth_invalid';
  } else if (httpStatus === 429) {
    classification = 'rate_limit';
  } else if (httpStatus === 401 || httpStatus === 403) {
    classification = 'auth_invalid';
  } else if (authTextPattern.test(combined)) {
    classification = 'auth_invalid';
  } else if (quotaTextPattern.test(combined)) {
    classification = 'rate_limit';
  } else if (/\bcontextWindowExceeded\b/.test(combined)) {
    classification = 'context_window_exceeded';
  }

  return { message: diagnosticText(message).slice(0, 350) || 'Codex turn failed', ...(classification === 'auth_invalid' ? { errorCode: classification }
    : classification === 'rate_limit' ? { errorCode: 'quota_exhausted' as const }
    : classification && { code: classification }) };
}

// Subagent lifecycle items are correlated separately in Subagents. Native
// functionCallOutput items are tool results and use the generic mapping.
const nonToolItems = new Set([
  'userMessage', 'hookPrompt', 'agentMessage', 'reasoning', 'plan', 'contextCompaction',
  'enteredReviewMode', 'exitedReviewMode', 'collabAgentToolCall', 'subAgentActivity',
]);

export function toolItem(item: JsonObject) {
  switch (item.type) {
    case 'commandExecution': return { name: 'shell', input: { command: item.command }, output: bounded(item.aggregatedOutput) };
    case 'fileChange': {
      const paths = Array.isArray(item.changes) ? item.changes.slice(0, 64).flatMap(change => typeof change?.path === 'string' ? [change.path] : []) : [];
      return { name: 'edit', input: { paths }, output: '' };
    }
    case 'mcpToolCall': return { name: item.server === 'nia' ? item.tool : `mcp__${item.server}__${item.tool}`,
      input: args(item.arguments), output: bounded(item.result?.content ?? item.error?.message) };
    case 'dynamicToolCall': return { name: item.tool, input: args(item.arguments), output: bounded(item.contentItems) };
    case 'webSearch': return { name: 'web_search', input: { query: item.query }, output: '' };
    case 'sleep': return { name: 'sleep', input: item.durationMs !== undefined ? { durationMs: item.durationMs } : {}, output: '' };
    case 'imageView': return { name: 'read', input: { path: item.path }, output: '' };
    case 'imageGeneration': return { name: 'image', input: item.revisedPrompt ? { prompt: item.revisedPrompt } : {}, output: bounded(item.result) };
    default: {
      const { type, id: _id, status: _status, startedAtMs: _started, completedAtMs: _completed,
        output, result, error, aggregatedOutput, contentItems, ...input } = item;
      if (typeof type !== 'string' || !type || nonToolItems.has(type)) return undefined;
      return { name: type, input: Buffer.byteLength(JSON.stringify(input)) <= 32_000 ? input : { truncated: true },
        output: bounded(output ?? result ?? aggregatedOutput ?? contentItems ?? error ?? '') };
    }
  }
}

export function usage(last: JsonObject | undefined) {
  if (!last) return;
  const { inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens } = last;
  if (![inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens].every(n => Number.isSafeInteger(n) && n >= 0) ||
    cachedInputTokens > inputTokens || reasoningOutputTokens > outputTokens) return;
  // Codex's input includes cached tokens; output includes reasoning tokens.
  return { uncachedInput: inputTokens - cachedInputTokens, cachedRead: cachedInputTokens,
    output: outputTokens - reasoningOutputTokens, thought: reasoningOutputTokens };
}

function toolActivity(item: JsonObject, tool: NonNullable<ReturnType<typeof toolItem>>) {
  let toolName = tool.name;
  let input = tool.input;
  if (toolName === 'nia_call_tool' && typeof input.name === 'string' && id(input.name.trim())) {
    toolName = input.name.trim();
    input = args(input.arguments);
  }
  if (toolName === 'send_message') return;
  if (item.type === 'fileChange') input = { ...input, path: input.paths[0] };
  const label = item.type === 'sleep' ? Number.isFinite(item.durationMs) ? `Waiting ${item.durationMs / 1000}s…` : 'Waiting…' : undefined;
  return { toolName, arguments: input, ...(label && { label }) };
}

export interface UsageCursor { total?: ReturnType<typeof usage>; resumed?: boolean }

export type Publish = (type: string, data?: JsonObject) => void;

/** The same transcript mapping is used for the root and for each linked native turn. */
export class Transcript {
  private thinking = false;
  private readonly textItems = new Set<string>();
  private readonly reasoningItems = new Set<string>();
  private readonly tools = new Map<string, boolean>();
  private lastTextId?: string;
  private textBlockOpen = false;
  output = '';
  inputTokens?: number;
  failure?: JsonObject;
  constructor(private readonly publish: Publish, readonly model: string, private readonly usageScope: readonly string[],
    private readonly cursor: UsageCursor = {}) {}

  endThinking() {
    if (this.thinking) {
      this.thinking = false;
      this.publish('thinking_end');
    }
  }

  endSegment() {
    this.endThinking();
    this.textBlockOpen = false;
  }

  private text(itemId: string, delta: string) {
    this.endThinking();
    this.textItems.add(itemId);
    const sameItem = this.lastTextId === itemId;
    // The Bridge joins adjacent text deltas into one block. Tools and thinking already split blocks.
    const separator = this.textBlockOpen && !sameItem ? '\n\n' : '';
    this.output = ((sameItem ? this.output : '') + delta).slice(0, 32_000);
    this.lastTextId = itemId;
    this.textBlockOpen = true;
    this.publish('text_delta', { delta: separator + delta });
  }

  private reason(itemId: string, delta: string) {
    this.reasoningItems.add(itemId);
    this.textBlockOpen = false;
    if (!this.thinking) this.publish('thinking_start');
    this.thinking = true;
    this.publish('thinking_delta', { delta });
  }

  item(item: JsonObject, completed: boolean) {
    if (!item || !id(item.id)) return;
    if (item.type === 'agentMessage' && completed && !this.textItems.has(item.id) && typeof item.text === 'string' && item.text) {
      this.text(item.id, item.text);
    }
    if (item.type === 'reasoning' && completed) {
      if (!this.reasoningItems.has(item.id) && Array.isArray(item.summary)) {
        const delta = item.summary.filter(text => typeof text === 'string').join('\n');
        if (delta) this.reason(item.id, delta);
      }
      this.endThinking();
    }
    const tool = toolItem(item);
    if (!tool || !id(tool.name)) return;
    const toolCallId = item.id;
    if (!this.tools.has(toolCallId)) {
      this.endThinking();
      this.tools.set(toolCallId, false);
      this.textBlockOpen = false;
      this.publish('tool_call_start', { toolCallId, name: tool.name, input: tool.input });
      const activity = toolActivity(item, tool);
      if (activity) this.publish('activity', activity);
    }
    if (completed && !this.tools.get(toolCallId)) {
      this.tools.set(toolCallId, true);
      // The completed item, not the started snapshot, carries the authoritative result.
      const failed = item.status === 'failed' || item.status === 'declined' || item.status === 'cancelled' || item.success === false ||
        item.result?.isError || (item.type === 'imageGeneration' && !!item.failure);
      this.publish('tool_call_end', { toolCallId, output: tool.output, ...(failed && { error: 'Codex tool did not complete successfully' }) });
    }
  }

  receive(method: string, p: JsonObject, nativeId: string, cancelled?: boolean) {
    if (method === 'thread/tokenUsage/updated') {
      const total = usage(p.tokenUsage?.total);
      if (!total) return;
      const last = usage(p.tokenUsage?.last);
      const previous = this.cursor.total;
      // A resumed thread can carry imported history. If the server did not
      // provide a starting snapshot, only its latest inference is known new.
      const counts = previous ? {
        uncachedInput: total.uncachedInput - previous.uncachedInput,
        cachedRead: total.cachedRead - previous.cachedRead,
        output: total.output - previous.output,
        thought: total.thought - previous.thought,
      } : this.cursor.resumed ? last : total;
      if (!counts || Object.values(counts).some(value => value < 0)) return;
      this.cursor.total = total;
      if (Object.values(counts).every(value => value === 0)) return;
      this.inputTokens = last && last.uncachedInput + last.cachedRead;
      const requestId = `codex:${createHash('sha256').update(JSON.stringify([...this.usageScope, nativeId, total])).digest('hex')}`;
      this.publish('usage', { ...counts, model: this.model, requestId });
    } else if (cancelled) return;
    else if (method === 'error' && p.willRetry === false && p.error) this.failure = p.error;
    else if (method === 'item/agentMessage/delta' && id(p.itemId) && typeof p.delta === 'string' && p.delta) this.text(p.itemId, p.delta);
    else if (method === 'item/reasoning/summaryTextDelta' && id(p.itemId) && typeof p.delta === 'string' && p.delta) this.reason(p.itemId, p.delta);
    else if (method === 'item/started' || method === 'item/completed') this.item(p.item, method === 'item/completed');
  }

  close() {
    this.endThinking();
    for (const [toolCallId, ended] of this.tools) if (!ended) {
      this.tools.set(toolCallId, true);
      this.publish('tool_call_end', { toolCallId, error: 'Tool stopped before reporting a result' });
    }
  }
}
