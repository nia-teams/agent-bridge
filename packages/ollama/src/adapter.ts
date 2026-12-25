import { randomUUID } from 'node:crypto';
import {
  BridgeHttp,
  callBridgeTool,
  formatError,
  isBridgeSessionId,
} from '@nia-teams/agent-bridge-core';
import type {
  BridgeDelivery,
  BridgeDispatch,
  Credentials,
  SessionAdapter,
  SessionAdapterOptions,
  ToolResult,
} from '@nia-teams/agent-bridge-core';
import { Conversation } from './conversation.js';
import type { ConversationOptions } from './conversation.js';
import type { OllamaClient } from './ollama.js';

export interface DeliveryInput {
  text: string;
  commands: boolean;
}

export interface OllamaAgentIdentity {
  teamId?: string;
  agentName?: string;
  agentSlug?: string;
}

export interface OllamaAdapterOptions extends ConversationOptions {
  client: OllamaClient;
  credentials?: Pick<Credentials, 'teamId' | 'agentName' | 'agentSlug'>;
  /** Optional shared per-session conversation map so idle worker eviction keeps in-memory history. */
  conversations?: Map<string, Conversation>;
  /** Maximum cached conversations in the shared map (default 256). */
  maxConversations?: number;
  onError?: (error: Error) => void;
}

const DEFAULT_MAX_CONVERSATIONS = 256;
const MAX_SEEN_DELIVERIES = 512;
const MESSAGE_HEADER_RE = /^.+ \[([^\]\r\n]+)\] \d{4}-\d{2}-\d{2}T[^\r\n]*:$/gm;
const ATTACHMENT_HEADER_RE = /^Attachment: .+ \([^,\r\n]+, \d+ bytes\)(?: .+)?$/;

function stripLeadingMention(raw: string, agent?: OllamaAgentIdentity): string {
  let text = raw.trim();
  const mention = /^<mention\s+userId="([^"<>]+)"\s*\/\s*>\s*/u.exec(text);
  if (mention && (!agent?.teamId || mention[1] === agent.teamId)) {
    text = text.slice(mention[0].length).trimStart();
  }
  for (const label of [agent?.agentName, agent?.agentSlug]) {
    if (!label) continue;
    const prefix = `@${label}`;
    if (text.startsWith(prefix) && (text.length === prefix.length || /^\s/u.test(text.slice(prefix.length)))) {
      text = text.slice(prefix.length).trimStart();
      break;
    }
  }
  return text;
}

function splitContentAndTranscripts(body: string): { content: string; transcripts: string[] } {
  const lines = body.split('\n');
  const firstAttachment = lines.findIndex(line => ATTACHMENT_HEADER_RE.test(line));
  if (firstAttachment === -1) return { content: body, transcripts: [] };

  const content = lines.slice(0, firstAttachment).join('\n');
  const transcripts: string[] = [];
  let activeTranscript: string[] | null = null;

  const flushTranscript = () => {
    if (!activeTranscript) return;
    const joined = activeTranscript.join('\n').trim();
    if (joined) transcripts.push(joined);
    activeTranscript = null;
  };

  for (let i = firstAttachment; i < lines.length; i++) {
    const line = lines[i]!;
    if (ATTACHMENT_HEADER_RE.test(line)) {
      flushTranscript();
      continue;
    }
    if (activeTranscript !== null) {
      activeTranscript.push(line);
      continue;
    }
    if (line.startsWith('Transcript: ')) {
      activeTranscript = [line.slice('Transcript: '.length)];
    } else if (line.startsWith('Local path: ')) {
      // Metadata line belonging to the current Attachment block.
    }
  }
  flushTranscript();

  return { content, transcripts };
}

function findGroupChatSection(raw: string): string | null {
  if (raw.startsWith('# GroupChat: ')) return raw;
  const idx = raw.indexOf('\n\n# GroupChat: ');
  return idx === -1 ? null : raw.slice(idx + 2);
}

export function extractDeliveryInput(delivery: BridgeDelivery, agent?: OllamaAgentIdentity): DeliveryInput | null {
  const raw = delivery.text;
  if (!raw.trim()) return null;

  const groupSection = findGroupChatSection(raw);
  if (groupSection !== null) {
    const matches: Array<{ id: string; start: number; contentStart: number }> = [];
    MESSAGE_HEADER_RE.lastIndex = 0;
    for (let m = MESSAGE_HEADER_RE.exec(groupSection); m; m = MESSAGE_HEADER_RE.exec(groupSection)) {
      const lineEnd = groupSection.indexOf('\n', m.index);
      matches.push({
        id: m[1]!,
        start: m.index,
        contentStart: lineEnd === -1 ? groupSection.length : lineEnd + 1,
      });
    }
    if (matches.length > 0) {
      const idx = delivery.messageId
        ? matches.findIndex(entry => entry.id === delivery.messageId)
        : matches.length - 1;
      const chosen = idx >= 0 ? matches[idx]! : matches[matches.length - 1]!;
      if (chosen.id.startsWith('system:')) return null;
      const end = idx >= 0 && idx + 1 < matches.length ? matches[idx + 1]!.start : groupSection.length;
      const body = groupSection.slice(chosen.contentStart, end).replace(/\n+$/u, '');
      const { content, transcripts } = splitContentAndTranscripts(body);
      const text = stripLeadingMention(content, agent);
      const prompt = [text, ...transcripts].filter(Boolean).join('\n');
      return prompt ? { text: prompt, commands: transcripts.length === 0 } : null;
    }
  }

  const text = stripLeadingMention(raw, agent);
  return text ? { text, commands: true } : null;
}

function toolResultText(result: ToolResult): string {
  if (typeof result.content === 'string') return result.content;
  if (Array.isArray(result.content)) {
    return result.content
      .map(block => (typeof block.text === 'string' ? block.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function acquireConversation(sessionId: string, ollama: OllamaAdapterOptions): Conversation {
  const map = ollama.conversations;
  if (map) {
    const existing = map.get(sessionId);
    if (existing) {
      map.delete(sessionId);
      map.set(sessionId, existing);
      return existing;
    }
  }
  const conversation = new Conversation(ollama.client, {
    model: ollama.model,
    system: ollama.system,
    history: ollama.history,
  });
  if (map) {
    const limit = ollama.maxConversations ?? DEFAULT_MAX_CONVERSATIONS;
    map.set(sessionId, conversation);
    while (map.size > limit) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  return conversation;
}

export function createOllamaAdapter(
  options: SessionAdapterOptions,
  ollama: OllamaAdapterOptions,
): SessionAdapter {
  const { sessionId, baseUrl, tokenFile, fetchImpl, contract, uplink } = options;
  if (!isBridgeSessionId(sessionId)) throw new Error('Invalid Bridge session ID');

  const http = new BridgeHttp({ baseUrl, tokenFile, fetchImpl });
  const identity: OllamaAgentIdentity = {
    teamId: ollama.credentials?.teamId ?? contract.teamId,
    agentName: ollama.credentials?.agentName,
    agentSlug: ollama.credentials?.agentSlug,
  };
  const conversation = acquireConversation(sessionId, ollama);

  const seen = new Set<string>();
  const markSeen = (id: string) => {
    seen.delete(id);
    seen.add(id);
    while (seen.size > MAX_SEEN_DELIVERIES) {
      const oldest = seen.keys().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
  };
  const publish = (turnId: string, type: string, data: Record<string, unknown> = {}) =>
    uplink.emit(type, { ...data, turnId });

  let activeTurn: { id: string; abort: AbortController; signal: AbortSignal; done: Promise<void> } | undefined;
  let closed = false;

  const heartbeat = setInterval(() => {
    if (closed || !activeTurn || activeTurn.signal.aborted) return;
    publish(activeTurn.id, 'heartbeat');
  }, 12_000).unref();

  return {
    async dispatch(command: BridgeDispatch, signal: AbortSignal): Promise<void> {
      if (command.sessionId !== sessionId) throw new Error('Bridge dispatch session mismatch');
      while (activeTurn) {
        await activeTurn.done.catch(() => {});
        if (closed || signal.aborted) return;
      }
      if (closed || signal.aborted) return;

      const batchSeen = new Set<string>();
      const fresh: BridgeDelivery[] = [];
      for (const delivery of command.deliveries) {
        if (seen.has(delivery.id) || batchSeen.has(delivery.id)) continue;
        batchSeen.add(delivery.id);
        fresh.push(delivery);
      }
      const { turnId } = command;

      if (!fresh.length) {
        let lastAck = 0;
        const ackedIds = new Set<string>();
        for (const delivery of command.deliveries) {
          if (ackedIds.has(delivery.id)) continue;
          ackedIds.add(delivery.id);
          lastAck = publish(turnId, 'ack', { deliveryId: delivery.id });
        }
        if (lastAck) await uplink.waitForAck(lastAck);
        return;
      }

      const turnAbort = new AbortController();
      const turnSignal = AbortSignal.any([signal, turnAbort.signal]);
      let resolveDone!: () => void;
      const done = new Promise<void>(resolve => { resolveDone = resolve; });
      const turn = { id: turnId, abort: turnAbort, signal: turnSignal, done };
      activeTurn = turn;

      let acked = false;
      let failure: unknown;
      try {
        const deliveryIds = fresh.map(delivery => delivery.id);
        const messageIds = [...new Set(fresh.flatMap(delivery => delivery.messageId ? [delivery.messageId] : []))];
        const startSeq = publish(turnId, 'turn_start', { deliveryIds, model: conversation.currentModel });
        let ackSeq = startSeq;
        for (const deliveryId of deliveryIds) {
          markSeen(deliveryId);
          ackSeq = publish(turnId, 'ack', { deliveryId });
        }
        if (messageIds.length) {
          publish(turnId, 'messages_consumed', { messageIds });
        }
        await uplink.waitForAck(ackSeq);
        acked = true;
        turnSignal.throwIfAborted();

        for (const delivery of fresh) {
          turnSignal.throwIfAborted();
          const input = extractDeliveryInput(delivery, identity);
          if (!input) continue;

          await conversation.reply(input.text, {
            signal: turnSignal,
            systemPrompt: contract.systemPrompt,
            commands: input.commands,
            onDelta: delta => {
              if (!closed && !turnSignal.aborted) {
                publish(turnId, 'text_delta', { delta });
              }
            },
            publish: async text => {
              turnSignal.throwIfAborted();
              const toolCallId = randomUUID();
              let ended = false;
              publish(turnId, 'tool_call_start', {
                toolCallId,
                name: 'send_message',
                input: { content: text },
              });
              try {
                const result = await callBridgeTool(
                  http,
                  sessionId,
                  { turnId, toolCallId, name: 'send_message', arguments: { content: text } },
                  turnSignal,
                );
                const output = toolResultText(result);
                if (result.isError) {
                  const message = output || 'send_message failed';
                  ended = true;
                  publish(turnId, 'tool_call_end', { toolCallId, name: 'send_message', error: message });
                  throw new Error(message);
                }
                ended = true;
                publish(turnId, 'tool_call_end', { toolCallId, name: 'send_message', output });
              } catch (error) {
                if (!ended && !closed) {
                  publish(turnId, 'tool_call_end', {
                    toolCallId,
                    name: 'send_message',
                    error: formatError(error),
                  });
                }
                throw error;
              }
            },
          });
        }
      } catch (error) {
        if (!acked) {
          for (const delivery of fresh) seen.delete(delivery.id);
          throw error;
        }
        failure = error;
      } finally {
        const cancelled = turnSignal.aborted || closed;
        if (acked && !closed) {
          if (failure && !cancelled) {
            const message = formatError(failure);
            ollama.onError?.(failure instanceof Error ? failure : new Error(message));
            publish(turnId, 'error', { message });
          }
          publish(turnId, 'turn_end', {
            stopReason: cancelled ? 'cancelled' : failure ? 'error' : 'end_turn',
            model: conversation.currentModel,
          });
          publish(turnId, 'idle');
        }
        if (activeTurn === turn) activeTurn = undefined;
        resolveDone();
      }
    },

    cancel(): void {
      activeTurn?.abort.abort();
    },

    isActive(): boolean {
      return Boolean(activeTurn);
    },

    async close(): Promise<void> {
      closed = true;
      clearInterval(heartbeat);
      activeTurn?.abort.abort();
      await activeTurn?.done.catch(() => {});
    },
  };
}
