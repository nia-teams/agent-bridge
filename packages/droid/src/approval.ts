import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { AskUserRequestParams, AskUserResult } from '@factory/droid-sdk/node';
import {
  BridgeHttp, cancelBridgeCard, formatError, isBridgeSessionId, stableExternalAgentThreadId,
  upsertBridgeCard, verifyConfirmationToken,
} from '@nia-teams/agent-bridge-core';
import type { BridgeCardAction, BridgeCardCancelRequest, Credentials, SessionAdapterOptions } from '@nia-teams/agent-bridge-core';

const verifyToolName = 'droid.approval';
const roomId = (value: unknown) => isBridgeSessionId(value) ? value.toLowerCase() : undefined;
const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

const truncateDescription = (raw: string) =>
  raw.length > 20_000 ? `${raw.slice(0, 19_980)}\n…(truncated)` : raw;

export interface PermissionEntry {
  toolUse: { id: string; name: string; namespace?: string; input: Record<string, unknown> };
  confirmationType?: string;
  details?: unknown;
}

export function createDroidApprovals(
  { sessionId, baseUrl, tokenFile, fetchImpl, contract }: SessionAdapterOptions,
  credentials: Pick<Credentials, 'issuer' | 'teamId'> | undefined,
  timeoutMs: number,
  warn: (message: string) => void,
) {
  const http = new BridgeHttp({ baseUrl, tokenFile, fetchImpl });
  const issuer = contract.issuer ?? credentials?.issuer ?? baseUrl;
  const pending = new Map<string, (action: BridgeCardAction) => void>();
  const withdrawals = new Set<Promise<void>>();
  const requests = new Set<Promise<unknown>>();

  async function requestCard(params: {
    toolCallId: string;
    tool: string;
    title: string;
    subtitle: string;
    description: string;
    input: Record<string, unknown>;
    turnId: string;
    group: string | undefined;
    turnSignal: AbortSignal;
    actionLabel?: string;
  }): Promise<{ approved: boolean; action?: BridgeCardAction }> {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), timeoutMs).unref();
    const signal = AbortSignal.any([params.turnSignal, deadline.signal]);
    let target: BridgeCardCancelRequest | undefined;
    let approved = false;
    let action: BridgeCardAction | undefined;
    try {
      signal.throwIfAborted();
      let teamId = roomId(contract.teamId ?? credentials?.teamId);
      if (contract.teamId === undefined && credentials?.teamId === undefined) {
        const bearer = (await readFile(tokenFile, { encoding: 'utf8', signal })).trim();
        teamId = roomId(JSON.parse(Buffer.from(bearer.split('.')[1] ?? '', 'base64url').toString('utf8')).teamId);
      }
      const groupChatId = roomId(contract.groupChatId ?? params.group);
      if (!teamId || !groupChatId) throw new Error('Bridge approval identity is missing');
      const args = {
        agentThreadId: stableExternalAgentThreadId(groupChatId, teamId),
        turnId: params.turnId,
        tool: params.tool,
        input: params.input,
      };
      signal.throwIfAborted();
      const cardId = `agent_bridge:${teamId}:${randomUUID()}`;
      target = { sessionId, cardId };
      let settle!: (received?: BridgeCardAction) => void;
      const decision = new Promise<BridgeCardAction | undefined>(resolve => { settle = resolve; });
      const onAbort = () => settle();
      signal.addEventListener('abort', onAbort, { once: true });
      pending.set(cardId, settle);
      try {
        await upsertBridgeCard(http, {
          ...target,
          toolCallId: params.toolCallId,
          title: params.title.slice(0, 200),
          subtitle: params.subtitle.slice(0, 180),
          description: truncateDescription(params.description),
          actionLabel: params.actionLabel ?? '允许执行',
          verifyToolName,
          verifyArguments: args,
        }, AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
        action = await decision;
        if (action?.decision === 'approved' && !signal.aborted) {
          await verifyConfirmationToken(action._meta, { issuer, cardId, tool: verifyToolName, arguments: args }, { signal, fetchImpl });
          approved = !signal.aborted;
        }
      } finally {
        pending.delete(cardId);
        signal.removeEventListener('abort', onAbort);
      }
    } catch (error) {
      if (!signal.aborted) warn(`Factory Droid approval could not be verified: ${formatError(error)}`);
    } finally {
      clearTimeout(timer);
      if (target && !approved) {
        const task = cancelBridgeCard(http, target, AbortSignal.timeout(5_000))
          .then(() => {}, error => warn(`Factory Droid approval card could not be withdrawn: ${formatError(error)}`));
        withdrawals.add(task);
        void task.finally(() => withdrawals.delete(task));
      }
    }
    return { approved, action };
  }

  function track<T>(task: Promise<T>): Promise<T> {
    requests.add(task);
    void task.then(() => requests.delete(task), () => requests.delete(task));
    return task;
  }

  return {
    requestPermission(entry: PermissionEntry, turnId: string, group: string | undefined, turnSignal: AbortSignal): Promise<boolean> {
      const { id, name, namespace, input } = entry.toolUse;
      const qualified = `${namespace ? `${namespace}:` : ''}${name}`;
      const payload = {
        input,
        ...(entry.confirmationType !== undefined ? { confirmationType: entry.confirmationType } : {}),
        ...(entry.details !== undefined ? { details: entry.details } : {}),
      };
      return track(requestCard({
        toolCallId: id || randomUUID(),
        tool: `droid:${qualified}`,
        title: `Allow Factory Droid: ${qualified.slice(0, 180)}?`,
        subtitle: qualified,
        description: JSON.stringify(payload, null, 2),
        input: { sessionId, toolCallId: id, ...payload },
        turnId,
        group,
        turnSignal,
      }).then(result => result.approved));
    },
    requestAskUser(params: AskUserRequestParams, turnId: string, group: string | undefined, turnSignal: AbortSignal): Promise<AskUserResult> {
      const questions = params.questions.map(q => ({
        index: q.index,
        topic: q.topic,
        question: q.question,
        options: q.options,
        ...(q.multiSelect !== undefined ? { multiSelect: q.multiSelect } : {}),
      }));
      const description = params.questions.map(q => {
        const header = q.topic ? `[${q.topic}] ${q.question}` : q.question;
        return q.options.length ? `${header}\n${q.options.map(option => `- ${option}`).join('\n')}` : header;
      }).join('\n\n');
      const title = params.questions.length === 1
        ? `Factory Droid question: ${params.questions[0]!.question.slice(0, 160)}`
        : `Factory Droid questions (${params.questions.length})`;
      return track(requestCard({
        toolCallId: params.toolCallId || randomUUID(),
        tool: 'AskUserQuestion',
        title,
        subtitle: 'AskUserQuestion',
        description,
        input: { sessionId, toolCallId: params.toolCallId, questions },
        turnId,
        group,
        turnSignal,
        actionLabel: '确认',
      }).then(({ approved, action }) => {
        if (!approved) return { cancelled: true, answers: [] };
        const answers = asRecord(action?._meta?.answers);
        return {
          answers: params.questions.map(q => ({
            index: q.index,
            question: q.question,
            answer: answers && Object.hasOwn(answers, q.question) ? String(answers[q.question] ?? '') : (q.options[0] ?? ''),
          })),
        };
      }));
    },
    cardAction(action: BridgeCardAction) {
      if (action.sessionId === sessionId) pending.get(action.cardId)?.(action);
    },
    async close() {
      await Promise.allSettled(requests);
      await Promise.allSettled(withdrawals);
    },
  };
}
