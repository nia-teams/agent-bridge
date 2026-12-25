import { randomUUID } from 'node:crypto';
import { BridgeHttp, callBridgeTool, formatError, isBridgeSessionId } from '@nia-teams/agent-bridge-core';
import type { BridgeDelivery, SessionAdapter, SessionAdapterOptions } from '@nia-teams/agent-bridge-core';
import type { DoubaoRuntime } from './runner.js';
import { sessionState } from './session-state.js';

export interface DoubaoAdapterOptions {
  stateDir: string;
  runtime: DoubaoRuntime;
  model?: string;
  onError?: (error: Error) => void;
}

interface ActiveTurn {
  id: string;
  abort: AbortController;
  firstSeq: number;
  done: Promise<void>;
}

export async function createDoubaoAdapter(
  options: SessionAdapterOptions,
  doubao: DoubaoAdapterOptions,
): Promise<SessionAdapter> {
  const { sessionId, baseUrl, tokenFile, contract, uplink, fetchImpl } = options;
  if (!isBridgeSessionId(sessionId)) throw new Error('Invalid Bridge session ID');

  const state = await sessionState(doubao.stateDir, sessionId);
  let savedId = await state.load();
  const http = new BridgeHttp({ baseUrl, tokenFile, fetchImpl });
  const model = doubao.model ?? contract.model ?? 'doubao';
  const receipts = new Map<string, Set<string>>();
  const publish = (turnId: string, type: string, data: Record<string, unknown> = {}) => uplink.emit(type, { ...data, turnId });

  let active: ActiveTurn | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;

  const heartbeat = setInterval(() => {
    if (closed || !active || active.abort.signal.aborted) return;
    publish(active.id, 'heartbeat');
  }, 12_000).unref();

  function cancel(): void {
    active?.abort.abort(new Error('Doubao turn cancelled'));
  }

  async function executeTurn(turn: ActiveTurn, deliveries: BridgeDelivery[], dispatchSignal: AbortSignal): Promise<void> {
    const onDispatchAbort = () => turn.abort.abort(dispatchSignal.reason ?? new Error('Doubao turn cancelled'));
    dispatchSignal.addEventListener('abort', onDispatchAbort, { once: true });
    if (dispatchSignal.aborted) onDispatchAbort();

    const prompt = deliveries.map(delivery => delivery.text).join('\n\n');
    try {
      const result = await doubao.runtime.runTurn({
        systemPrompt: contract.systemPrompt,
        prompt,
        resume: savedId,
        signal: turn.abort.signal,
        onSession: async nextSessionId => {
          if (nextSessionId !== savedId) {
            await state.save(nextSessionId);
            savedId = nextSessionId;
          }
        },
      });
      if (closed || turn.abort.signal.aborted) {
        if (!closed) {
          publish(turn.id, 'turn_end', { stopReason: 'cancelled', model });
          publish(turn.id, 'idle');
        }
        return;
      }
      const replyText = result.text.trim();
      if (replyText) {
        await uplink.waitForAck(turn.firstSeq);
        turn.abort.signal.throwIfAborted();
        const toolResult = await callBridgeTool(
          http,
          sessionId,
          {
            turnId: turn.id,
            toolCallId: randomUUID(),
            name: 'send_message',
            arguments: { content: replyText },
          },
          turn.abort.signal,
        );
        if (toolResult.isError) {
          const detail = typeof toolResult.content === 'string' && toolResult.content.trim()
            ? toolResult.content.trim()
            : 'Failed to publish Doubao reply';
          throw new Error(detail);
        }
      }
      if (!closed) {
        publish(turn.id, 'turn_end', { stopReason: 'end_turn', model });
        publish(turn.id, 'idle');
      }
    } catch (error) {
      const cancelled = turn.abort.signal.aborted || closed;
      if (!closed) {
        if (cancelled) {
          publish(turn.id, 'turn_end', { stopReason: 'cancelled', model });
          publish(turn.id, 'idle');
        } else {
          const err = error instanceof Error ? error : new Error(formatError(error));
          publish(turn.id, 'error', { message: formatError(err) });
          publish(turn.id, 'turn_end', { stopReason: 'error', model });
          publish(turn.id, 'idle');
          doubao.onError?.(err);
        }
      }
    } finally {
      dispatchSignal.removeEventListener('abort', onDispatchAbort);
      if (active === turn) active = undefined;
    }
  }

  return {
    async dispatch(command, signal) {
      if (command.sessionId !== sessionId) throw new Error('Invalid Doubao session dispatch');
      while (active) await active.done;
      signal.throwIfAborted();
      if (closed) throw new Error('Doubao adapter is closed');

      let seen = receipts.get(command.turnId);
      if (!seen) receipts.set(command.turnId, seen = new Set());
      if (receipts.size > 256) receipts.delete(receipts.keys().next().value!);
      const unique = new Set(seen);
      const deliveries = command.deliveries.filter(({ id }) => !unique.has(id) && unique.add(id));
      if (!deliveries.length) return;

      const deliveryIds = deliveries.map(delivery => delivery.id);
      const messageIds = [...new Set(deliveries.flatMap(delivery => delivery.messageId ? [delivery.messageId] : []))];
      const firstSeq = publish(command.turnId, 'turn_start', { deliveryIds, model });
      for (const deliveryId of deliveryIds) {
        seen.add(deliveryId);
        publish(command.turnId, 'ack', { deliveryId });
      }
      if (messageIds.length) publish(command.turnId, 'messages_consumed', { messageIds });

      let finishDone!: () => void;
      const done = new Promise<void>(resolve => { finishDone = resolve; });
      const turn: ActiveTurn = {
        id: command.turnId,
        abort: new AbortController(),
        firstSeq,
        done,
      };
      active = turn;
      void executeTurn(turn, deliveries, signal).finally(finishDone);
    },
    cancel,
    isActive: () => Boolean(active),
    close() {
      return closing ??= (async () => {
        closed = true;
        clearInterval(heartbeat);
        const current = active;
        current?.abort.abort(new Error('Doubao adapter closed'));
        await current?.done;
      })();
    },
  };
}
