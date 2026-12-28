import { randomUUID } from 'node:crypto';
import type {
  BridgeAssistantMessagePayload,
  BridgeAssistantStopReason,
  BridgeCompactionMessagePayload,
  BridgeToolMessagePayload,
} from './types.js';

const MAX_ID_LENGTH = 256;
const MAX_MODEL_LENGTH = 200;
const MAX_TOOL_NAME_LENGTH = 512;
const MAX_TOOL_CALLS_PER_MESSAGE = 256;
const MAX_COMPLETED_CHILD_STREAMS = 256;

/**
 * Strict UTF-8 serialized byte budget per emitted `type: 'message'` event.
 * Kept comfortably below `HttpUplink`'s `MAX_BATCH_BYTES` (768 KiB) and the
 * server's 1 MiB `/api/bridge/events` `bodyLimit` so no single message can
 * ever trigger a permanent HTTP 413 rejection.
 */
export const MAX_MESSAGE_BYTES = 512 * 1024;
const MESSAGE_ENVELOPE_HEADROOM = 4096;
const MAX_PAYLOAD_BYTES = MAX_MESSAGE_BYTES - MESSAGE_ENVELOPE_HEADROOM;
const TRUNCATION_SUFFIX = '… [truncated]';

const VALID_STOP_REASONS = new Set<BridgeAssistantStopReason>([
  'end_turn',
  'tool_use',
  'max_tokens',
  'error',
  'refusal',
]);

export interface AssembledBridgeEvent {
  type: string;
  data: Record<string, unknown>;
}

interface ToolCallDraft {
  id: string;
  name: string;
  arguments: string;
  bytes: number;
  truncated?: boolean;
}

interface AssistantDraft {
  turnId: string;
  content: string;
  contentBytes: number;
  reasoning: string;
  reasoningBytes: number;
  toolCalls: ToolCallDraft[];
  toolCallsById: Map<string, ToolCallDraft>;
  toolCallsBytes: number;
  model?: string;
  inputTokens?: number;
}

interface StreamState {
  subagentToolCallId?: string;
  turnId?: string;
  model?: string;
  draft?: AssistantDraft;
  knownToolCallIds: Set<string>;
  emittedToolCallIds: Set<string>;
  completedToolCallIds: Set<string>;
  completed: boolean;
}

function nonEmptyString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  return value.length <= maxLength ? value : value.slice(0, maxLength);
}

function validCounter(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function normalizeStopReason(value: unknown): BridgeAssistantStopReason {
  if (typeof value === 'string' && VALID_STOP_REASONS.has(value as BridgeAssistantStopReason)) {
    return value as BridgeAssistantStopReason;
  }
  return 'end_turn';
}

function serializeToolInput(input: unknown): string {
  if (typeof input === 'string') return input;
  try {
    return JSON.stringify(input ?? {}) ?? '{}';
  } catch {
    return '{}';
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isDraftNonEmpty(draft: AssistantDraft | undefined): draft is AssistantDraft {
  return Boolean(draft && (draft.content.length > 0 || draft.reasoning.length > 0 || draft.toolCalls.length > 0));
}

function jsonStringInnerBytes(str: string): number {
  return Buffer.byteLength(JSON.stringify(str), 'utf8') - 2;
}

function toolCallRecordBytes(id: string, name: string, args: string): number {
  return Buffer.byteLength(JSON.stringify({ id, name: name || 'tool', arguments: args }), 'utf8') + 1;
}

function draftPayloadBytes(draft: AssistantDraft): number {
  return draft.contentBytes + draft.reasoningBytes + draft.toolCallsBytes;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Adjust a UTF-16 slice end index down by 1 if it splits a surrogate pair. */
function safeSliceEnd(str: string, end: number): number {
  if (end > 0 && end < str.length && isHighSurrogate(str.charCodeAt(end - 1)) && isLowSurrogate(str.charCodeAt(end))) {
    return end - 1;
  }
  return end;
}

/** Find the largest prefix of `str` starting at `start` whose JSON-encoded UTF-8 inner bytes fit in `maxBytes`. */
function maxPrefixLengthForJsonBytes(str: string, start: number, maxBytes: number): number {
  const remaining = str.length - start;
  if (remaining <= 0 || maxBytes <= 0) return 0;
  if (jsonStringInnerBytes(str.slice(start)) <= maxBytes) return remaining;
  let lo = 0;
  let hi = remaining;
  while (lo < hi) {
    let mid = Math.ceil((lo + hi) / 2);
    const adjusted = safeSliceEnd(str, start + mid) - start;
    if (adjusted > lo) {
      mid = adjusted;
    } else if (mid + 1 <= hi) {
      mid = mid + 1;
    } else {
      break;
    }
    if (jsonStringInnerBytes(str.slice(start, start + mid)) <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return safeSliceEnd(str, start + lo) - start;
}

function truncateToJsonBytes(str: string, maxBytes: number, suffix = TRUNCATION_SUFFIX): string {
  if (jsonStringInnerBytes(str) <= maxBytes) return str;
  const suffixBytes = jsonStringInnerBytes(suffix);
  const budget = Math.max(0, maxBytes - suffixBytes);
  const len = maxPrefixLengthForJsonBytes(str, 0, budget);
  return str.slice(0, len) + suffix;
}

/** Split an oversized text/reasoning delta into JSON-byte-bounded pieces so no content is lost. */
function splitToJsonBytes(str: string, maxBytes: number): string[] {
  if (jsonStringInnerBytes(str) <= maxBytes) return [str];
  const parts: string[] = [];
  let offset = 0;
  while (offset < str.length) {
    let len = maxPrefixLengthForJsonBytes(str, offset, maxBytes);
    if (len <= 0) {
      // Single code point fallback (cannot exceed ~12 JSON bytes, well under maxBytes).
      len = offset + 1 < str.length && isHighSurrogate(str.charCodeAt(offset)) && isLowSurrogate(str.charCodeAt(offset + 1)) ? 2 : 1;
    }
    parts.push(str.slice(offset, offset + len));
    offset += len;
  }
  return parts;
}

/**
 * Single-path Bridge protocol v2 message assembler.
 *
 * Accumulates streaming delta events (`thinking_delta`, `text_delta`,
 * `tool_input_*`, `tool_call_start`, `tool_call_end`, `usage`, `compaction`)
 * per isolated stream (root vs each `subagentToolCallId`) and emits complete
 * `type: 'message'` events with client-generated unique `messageId`s in exact
 * causal order alongside live streaming events.
 */
export class BridgeMessageAssembler {
  private readonly streams = new Map<string, StreamState>();

  private getStream(subagentToolCallId?: string): StreamState {
    const key = subagentToolCallId ?? '';
    let state = this.streams.get(key);
    if (!state) {
      state = {
        ...(subagentToolCallId ? { subagentToolCallId } : {}),
        knownToolCallIds: new Set(),
        emittedToolCallIds: new Set(),
        completedToolCallIds: new Set(),
        completed: false,
      };
      this.streams.set(key, state);
    }
    return state;
  }

  private resetTurnTracking(state: StreamState): void {
    state.knownToolCallIds.clear();
    state.emittedToolCallIds.clear();
    state.completedToolCallIds.clear();
  }

  private pruneCompletedChildStreams(): void {
    let completedCount = 0;
    for (const [key, state] of this.streams) {
      if (key && state.completed) completedCount++;
    }
    if (completedCount <= MAX_COMPLETED_CHILD_STREAMS) return;
    for (const [key, state] of this.streams) {
      if (!key || !state.completed) continue;
      this.streams.delete(key);
      if (--completedCount <= MAX_COMPLETED_CHILD_STREAMS) break;
    }
  }

  private ensureDraft(state: StreamState, turnId: string): AssistantDraft {
    if (!state.draft) {
      state.draft = {
        turnId,
        content: '',
        contentBytes: 0,
        reasoning: '',
        reasoningBytes: 0,
        toolCalls: [],
        toolCallsById: new Map(),
        toolCallsBytes: 0,
        ...(state.model !== undefined ? { model: state.model } : {}),
      };
    }
    return state.draft;
  }

  private flushDraft(
    state: StreamState,
    timestamp: number,
    opts?: {
      stopReason?: BridgeAssistantStopReason;
      model?: string;
      inputTokens?: number;
    },
  ): AssembledBridgeEvent | undefined {
    const draft = state.draft;
    state.draft = undefined;
    if (!isDraftNonEmpty(draft) || !draft.turnId) return undefined;

    for (const tc of draft.toolCalls) {
      state.emittedToolCallIds.add(tc.id);
      state.knownToolCallIds.add(tc.id);
    }

    const model = nonEmptyString(opts?.model, MAX_MODEL_LENGTH) ?? draft.model ?? state.model;
    const stopReason = opts?.stopReason ?? (draft.toolCalls.length > 0 ? 'tool_use' : undefined);
    const inputTokens = validCounter(opts?.inputTokens) ?? draft.inputTokens;

    const message: BridgeAssistantMessagePayload = {
      type: 'assistant',
      content: draft.content.length > 0 ? draft.content : null,
      ...(draft.reasoning.length > 0 ? { reasoning: draft.reasoning } : {}),
      ...(draft.toolCalls.length > 0
        ? {
            toolCalls: draft.toolCalls.map(tc => ({
              id: tc.id,
              name: tc.name || 'tool',
              arguments: tc.arguments,
            })),
          }
        : {}),
      ...(model !== undefined ? { model } : {}),
      ...(stopReason !== undefined ? { stopReason } : {}),
      ...(inputTokens !== undefined ? { inputTokens } : {}),
    };

    return {
      type: 'message',
      data: {
        timestamp,
        turnId: draft.turnId,
        ...(state.subagentToolCallId ? { subagentToolCallId: state.subagentToolCallId } : {}),
        messageId: randomUUID(),
        message,
      },
    };
  }

  private appendTextField(
    state: StreamState,
    turnId: string,
    field: 'content' | 'reasoning',
    delta: string,
    out: AssembledBridgeEvent[],
    timestamp: number,
  ): void {
    for (const piece of splitToJsonBytes(delta, MAX_PAYLOAD_BYTES)) {
      const pieceBytes = jsonStringInnerBytes(piece);
      if (isDraftNonEmpty(state.draft) && draftPayloadBytes(state.draft) + pieceBytes > MAX_PAYLOAD_BYTES) {
        const flushed = this.flushDraft(state, timestamp);
        if (flushed) out.push(flushed);
      }
      const draft = this.ensureDraft(state, turnId);
      if (field === 'content') {
        draft.content += piece;
        draft.contentBytes += pieceBytes;
      } else {
        draft.reasoning += piece;
        draft.reasoningBytes += pieceBytes;
      }
    }
  }

  private upsertToolCall(
    state: StreamState,
    turnId: string,
    toolCallId: string,
    updater: (existing?: ToolCallDraft) => { name: string; arguments: string; truncated?: boolean },
    out: AssembledBridgeEvent[],
    timestamp: number,
  ): void {
    const currentDraft = state.draft;
    const existing = currentDraft?.toolCallsById.get(toolCallId);
    const next = updater(existing);
    const argsBudget = Math.max(0, MAX_PAYLOAD_BYTES - toolCallRecordBytes(toolCallId, next.name, ''));
    const cappedArgs = truncateToJsonBytes(next.arguments, argsBudget);
    const truncated = next.truncated || cappedArgs !== next.arguments;
    const nextBytes = toolCallRecordBytes(toolCallId, next.name, cappedArgs);

    if (existing && currentDraft) {
      const deltaBytes = nextBytes - existing.bytes;
      if (deltaBytes > 0 && draftPayloadBytes(currentDraft) + deltaBytes > MAX_PAYLOAD_BYTES) {
        // Detach this tool call from the current draft, flush prior content/calls,
        // and place the grown tool call into a fresh continuation draft.
        const idx = currentDraft.toolCalls.indexOf(existing);
        if (idx >= 0) currentDraft.toolCalls.splice(idx, 1);
        currentDraft.toolCallsById.delete(toolCallId);
        currentDraft.toolCallsBytes -= existing.bytes;
        const flushed = this.flushDraft(state, timestamp);
        if (flushed) out.push(flushed);
        const fresh = this.ensureDraft(state, turnId);
        const entry: ToolCallDraft = { id: toolCallId, name: next.name, arguments: cappedArgs, bytes: nextBytes, truncated };
        fresh.toolCalls.push(entry);
        fresh.toolCallsById.set(toolCallId, entry);
        fresh.toolCallsBytes += nextBytes;
      } else {
        existing.name = next.name;
        existing.arguments = cappedArgs;
        existing.truncated = truncated;
        currentDraft.toolCallsBytes += deltaBytes;
        existing.bytes = nextBytes;
      }
      state.knownToolCallIds.add(toolCallId);
      return;
    }

    if (
      currentDraft &&
      (currentDraft.toolCalls.length >= MAX_TOOL_CALLS_PER_MESSAGE ||
        (isDraftNonEmpty(currentDraft) && draftPayloadBytes(currentDraft) + nextBytes > MAX_PAYLOAD_BYTES))
    ) {
      const flushed = this.flushDraft(state, timestamp);
      if (flushed) out.push(flushed);
    }

    const draft = this.ensureDraft(state, turnId);
    const entry: ToolCallDraft = { id: toolCallId, name: next.name, arguments: cappedArgs, bytes: nextBytes, truncated };
    draft.toolCalls.push(entry);
    draft.toolCallsById.set(toolCallId, entry);
    draft.toolCallsBytes += nextBytes;
    state.knownToolCallIds.add(toolCallId);
  }

  process(type: string, data: Record<string, unknown>, timestamp: number): AssembledBridgeEvent[] {
    const out: AssembledBridgeEvent[] = [];
    const subagentToolCallId = nonEmptyString(data.subagentToolCallId, MAX_ID_LENGTH);
    const state = this.getStream(subagentToolCallId);
    const incomingTurnId = nonEmptyString(data.turnId, MAX_ID_LENGTH);

    // Only `turn_start` (or an idle stream with no active turnId) may transition `state.turnId`.
    // Late non-`turn_start` events from an earlier/detached turn (e.g. an async subagent's
    // `tool_call_end` on root after a new root turn started) must pass through untouched so they
    // never hijack `state.turnId`, prematurely flush the active draft, or wipe `knownToolCallIds`.
    if (type === 'turn_start') {
      if (incomingTurnId && state.turnId && state.turnId !== incomingTurnId) {
        const flushed = this.flushDraft(state, timestamp);
        if (flushed) out.push(flushed);
        this.resetTurnTracking(state);
      }
      if (incomingTurnId) {
        state.turnId = incomingTurnId;
        state.completed = false;
      }
      const model = nonEmptyString(data.model, MAX_MODEL_LENGTH);
      if (model) state.model = model;
      state.completed = false;
      out.push({ type, data });
      return out;
    }

    if (incomingTurnId && state.turnId && incomingTurnId !== state.turnId) {
      out.push({ type, data });
      return out;
    }

    // Adopt turnId on a fresh/idle stream only for events that initiate or carry turn content
    // (avoid letting a stale post-idle `tool_call_end` / `ack` / `heartbeat` or standalone
    // compaction message re-bind `state.turnId`).
    const isCompactionPassthrough = type === 'message' && isPlainRecord(data.message) && data.message.type === 'compaction';
    if (incomingTurnId && !state.turnId && (
      type === 'thinking_start' || type === 'thinking_delta' || type === 'text_delta'
      || type === 'tool_input_start' || type === 'tool_input_delta' || type === 'tool_call_start'
      || (type === 'message' && !isCompactionPassthrough)
    )) {
      state.turnId = incomingTurnId;
      state.completed = false;
    }
    const turnId = incomingTurnId ?? state.turnId;

    switch (type) {
      case 'thinking_start': {
        if (isDraftNonEmpty(state.draft)) {
          const flushed = this.flushDraft(state, timestamp);
          if (flushed) out.push(flushed);
        }
        out.push({ type, data });
        return out;
      }

      case 'thinking_delta': {
        if (typeof data.delta === 'string' && data.delta.length > 0 && turnId) {
          this.appendTextField(state, turnId, 'reasoning', data.delta, out, timestamp);
        }
        out.push({ type, data });
        return out;
      }

      case 'text_delta': {
        if (typeof data.delta === 'string' && data.delta.length > 0 && turnId) {
          if (state.draft && state.draft.toolCalls.length > 0) {
            const flushed = this.flushDraft(state, timestamp, { stopReason: 'tool_use' });
            if (flushed) out.push(flushed);
          }
          this.appendTextField(state, turnId, 'content', data.delta, out, timestamp);
        }
        out.push({ type, data });
        return out;
      }

      case 'tool_input_start': {
        const toolCallId = nonEmptyString(data.toolCallId, MAX_ID_LENGTH);
        const name = nonEmptyString(data.name, MAX_TOOL_NAME_LENGTH) ?? '';
        if (toolCallId && turnId && !state.emittedToolCallIds.has(toolCallId)) {
          this.upsertToolCall(
            state,
            turnId,
            toolCallId,
            existing => ({
              name: name || existing?.name || '',
              arguments: existing?.arguments ?? '',
              truncated: existing?.truncated,
            }),
            out,
            timestamp,
          );
        }
        out.push({ type, data });
        return out;
      }

      case 'tool_input_delta': {
        const toolCallId = nonEmptyString(data.toolCallId, MAX_ID_LENGTH);
        const partial = typeof data.partial_json === 'string' ? data.partial_json : '';
        if (toolCallId && turnId && !state.emittedToolCallIds.has(toolCallId)) {
          this.upsertToolCall(
            state,
            turnId,
            toolCallId,
            existing => ({
              name: existing?.name ?? '',
              arguments: existing?.truncated ? existing.arguments : (existing?.arguments ?? '') + partial,
              truncated: existing?.truncated,
            }),
            out,
            timestamp,
          );
        }
        out.push({ type, data });
        return out;
      }

      case 'tool_call_start': {
        const toolCallId = nonEmptyString(data.toolCallId, MAX_ID_LENGTH);
        const name = nonEmptyString(data.name, MAX_TOOL_NAME_LENGTH) ?? 'tool';
        const argsJson = serializeToolInput(data.input);
        if (toolCallId && turnId && !state.emittedToolCallIds.has(toolCallId)) {
          this.upsertToolCall(
            state,
            turnId,
            toolCallId,
            () => ({ name, arguments: argsJson }),
            out,
            timestamp,
          );
        }
        out.push({ type, data });
        return out;
      }

      case 'tool_call_end': {
        const flushed = this.flushDraft(state, timestamp);
        if (flushed) out.push(flushed);

        const toolCallId = nonEmptyString(data.toolCallId, MAX_ID_LENGTH);
        if (toolCallId && turnId && state.knownToolCallIds.has(toolCallId) && !state.completedToolCallIds.has(toolCallId)) {
          state.completedToolCallIds.add(toolCallId);
          const error = typeof data.error === 'string' ? data.error : undefined;
          const output = typeof data.output === 'string' ? data.output : undefined;
          const rawContent = output !== undefined && output !== '' ? output : (error ?? output ?? '');
          const content = truncateToJsonBytes(rawContent, MAX_PAYLOAD_BYTES);
          const message: BridgeToolMessagePayload = {
            type: 'tool',
            toolCallId,
            content,
            ...(error !== undefined ? { isError: true } : {}),
          };
          out.push({
            type: 'message',
            data: {
              timestamp,
              turnId,
              ...(subagentToolCallId ? { subagentToolCallId } : {}),
              messageId: randomUUID(),
              message,
            },
          });
        }
        out.push({ type, data });
        return out;
      }

      case 'interleave_start': {
        const flushed = this.flushDraft(state, timestamp);
        if (flushed) out.push(flushed);
        out.push({ type, data });
        return out;
      }

      case 'usage': {
        // Use usage.model only as a fallback when no configured model is set yet;
        // upstream billing IDs must not overwrite displayable turn_start models.
        const model = nonEmptyString(data.model, MAX_MODEL_LENGTH);
        if (model) {
          if (!state.model) state.model = model;
          if (state.draft && !state.draft.model) state.draft.model = model;
        }
        const uncached = validCounter(data.uncachedInput);
        const cached = validCounter(data.cachedRead) ?? 0;
        if (uncached !== undefined && Number.isSafeInteger(uncached + cached) && state.draft) {
          state.draft.inputTokens = uncached + cached;
        }
        out.push({ type, data });
        return out;
      }

      case 'compaction': {
        const flushed = this.flushDraft(state, timestamp);
        if (flushed) out.push(flushed);

        const droppedCount = validCounter(data.droppedCount);
        const tokensBefore = validCounter(data.tokensBefore);
        const tokensAfter = validCounter(data.tokensAfter);
        const rawSummary = typeof data.summary === 'string' ? data.summary : '';
        const rawMeta = isPlainRecord(data.meta) ? data.meta : undefined;
        const metaBytes = rawMeta ? Buffer.byteLength(JSON.stringify(rawMeta), 'utf8') + 16 : 0;
        const includeMeta = rawMeta !== undefined && metaBytes <= MAX_PAYLOAD_BYTES;
        const summaryBudget = includeMeta ? MAX_PAYLOAD_BYTES - metaBytes : MAX_PAYLOAD_BYTES;
        const message: BridgeCompactionMessagePayload = {
          type: 'compaction',
          summary: truncateToJsonBytes(rawSummary, summaryBudget),
          ...(droppedCount !== undefined ? { droppedCount } : {}),
          ...(tokensBefore !== undefined ? { tokensBefore } : {}),
          ...(tokensAfter !== undefined ? { tokensAfter } : {}),
        };
        out.push({
          type: 'message',
          data: {
            timestamp,
            ...(turnId ? { turnId } : {}),
            ...(subagentToolCallId ? { subagentToolCallId } : {}),
            ...(includeMeta ? { meta: rawMeta } : {}),
            messageId: randomUUID(),
            message,
          },
        });
        return out;
      }

      case 'message': {
        const flushed = this.flushDraft(state, timestamp);
        if (flushed) out.push(flushed);
        const messageId = nonEmptyString(data.messageId, MAX_ID_LENGTH) ?? randomUUID();
        const payload = isPlainRecord(data.message) ? data.message : undefined;
        const isCompaction = payload?.type === 'compaction';
        if (payload?.type === 'assistant' && Array.isArray(payload.toolCalls)) {
          for (const call of payload.toolCalls) {
            const callId = isPlainRecord(call) ? nonEmptyString(call.id, MAX_ID_LENGTH) : undefined;
            if (callId) {
              state.knownToolCallIds.add(callId);
              state.emittedToolCallIds.add(callId);
            }
          }
        } else if (payload?.type === 'tool') {
          const callId = nonEmptyString(payload.toolCallId, MAX_ID_LENGTH);
          if (callId) state.completedToolCallIds.add(callId);
        }
        const resolvedTurnId = incomingTurnId ?? (!isCompaction ? state.turnId : undefined);
        out.push({
          type: 'message',
          data: {
            ...data,
            ...(resolvedTurnId ? { turnId: resolvedTurnId } : {}),
            messageId,
          },
        });
        return out;
      }

      case 'error': {
        const flushed = this.flushDraft(state, timestamp, { stopReason: 'error' });
        if (flushed) out.push(flushed);
        out.push({ type, data });
        return out;
      }

      case 'turn_end': {
        const model = nonEmptyString(data.model, MAX_MODEL_LENGTH);
        if (model) state.model = model;
        const stopReason = normalizeStopReason(data.stopReason);
        const inputTokens = validCounter(data.inputTokens);
        const flushed = this.flushDraft(state, timestamp, { stopReason, model, inputTokens });
        if (flushed) out.push(flushed);
        if (subagentToolCallId) {
          state.completed = true;
          this.pruneCompletedChildStreams();
        }
        out.push({ type, data });
        return out;
      }

      case 'idle': {
        const flushed = this.flushDraft(state, timestamp, { stopReason: 'end_turn' });
        if (flushed) out.push(flushed);
        this.resetTurnTracking(state);
        state.turnId = undefined;
        out.push({ type, data });
        return out;
      }

      default: {
        out.push({ type, data });
        return out;
      }
    }
  }

  /** Flush any unsealed non-empty draft(s), e.g. prior to graceful teardown. */
  flushAll(timestamp = Date.now()): AssembledBridgeEvent[] {
    const out: AssembledBridgeEvent[] = [];
    for (const state of this.streams.values()) {
      const flushed = this.flushDraft(state, timestamp);
      if (flushed) out.push(flushed);
    }
    return out;
  }

  clear(): void {
    this.streams.clear();
  }
}
