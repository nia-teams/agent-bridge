import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { CanUseToolOptions, PermissionResult } from '@tencent-ai/agent-sdk';
import {
  BridgeHttp, cancelBridgeCard, formatError, isBridgeSessionId, stableExternalAgentThreadId, upsertBridgeCard,
  verifyConfirmationToken,
} from '@nia-teams/agent-bridge-core';
import type { BridgeCardAction, BridgeCardCancelRequest, Credentials, SessionAdapterOptions } from '@nia-teams/agent-bridge-core';

const verifyToolName = 'workbuddy.approval';
const roomId = (value: unknown) => isBridgeSessionId(value) ? value.toLowerCase() : undefined;

export const deny = (message: string): PermissionResult => ({ behavior: 'deny', message });
export const allow = (input: Record<string, unknown>): PermissionResult => ({ behavior: 'allow', updatedInput: input });

export function createWorkBuddyApprovals(
  { sessionId, baseUrl, tokenFile, fetchImpl, contract }: SessionAdapterOptions,
  credentials: Pick<Credentials, 'issuer' | 'teamId'> | undefined,
  timeoutMs: number,
  warn: (message: string) => void,
) {
  const http = new BridgeHttp({ baseUrl, tokenFile, fetchImpl });
  const issuer = contract.issuer ?? credentials?.issuer ?? baseUrl;
  const pending = new Map<string, (action: BridgeCardAction) => void>();
  const withdrawals = new Set<Promise<void>>();

  async function request(
    name: string,
    input: Record<string, unknown>,
    detail: CanUseToolOptions,
    turnId: string,
    group: string | undefined,
    turnSignal: AbortSignal,
    subagentToolCallId?: string,
  ): Promise<PermissionResult> {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    const signal = AbortSignal.any([turnSignal, detail.signal, deadline.signal]);
    let target: BridgeCardCancelRequest | undefined;
    let approved = false;
    try {
      signal.throwIfAborted();
      let teamId = roomId(contract.teamId ?? credentials?.teamId);
      if (contract.teamId === undefined && credentials?.teamId === undefined) {
        // The bearer supplies a routing hint; the authenticated server enforces the team.
        const bearer = (await readFile(tokenFile, { encoding: 'utf8', signal })).trim();
        teamId = roomId(JSON.parse(Buffer.from(bearer.split('.')[1] ?? '', 'base64url').toString('utf8')).teamId);
      }
      const groupChatId = roomId(contract.groupChatId ?? group);
      if (!teamId || !groupChatId) throw new Error('Bridge approval identity is missing');
      const rawDescription = JSON.stringify(input, null, 2);
      const description = rawDescription.length > 20_000 ? `${rawDescription.slice(0, 19_980)}\n…(truncated)` : rawDescription;
      const toolCallId = detail.toolUseID || randomUUID();
      const args = {
        agentThreadId: stableExternalAgentThreadId(groupChatId, teamId),
        turnId,
        tool: `workbuddy:${name}`,
        input: { sessionId, toolCallId, arguments: input, ...(subagentToolCallId && { subagentToolCallId }) },
      };
      signal.throwIfAborted();
      const cardId = `agent_bridge:${teamId}:${randomUUID()}`;
      target = { sessionId, cardId };
      let settle!: (action?: BridgeCardAction) => void;
      const decision = new Promise<BridgeCardAction | undefined>(resolve => { settle = resolve; });
      const onAbort = () => settle();
      signal.addEventListener('abort', onAbort, { once: true });
      pending.set(cardId, settle);
      try {
        await upsertBridgeCard(
          http,
          {
            ...target,
            toolCallId,
            title: `Allow WorkBuddy: ${name.slice(0, 180)}?`,
            subtitle: name.slice(0, 180),
            description,
            actionLabel: '允许执行',
            verifyToolName,
            verifyArguments: args,
          },
          AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        );
        const action = await decision;
        if (action?.decision === 'approved' && !signal.aborted) {
          await verifyConfirmationToken(action._meta, { issuer, cardId, tool: verifyToolName, arguments: args }, { signal, fetchImpl });
          approved = !signal.aborted;
        }
      } finally {
        pending.delete(cardId);
        signal.removeEventListener('abort', onAbort);
      }
    } catch (error) {
      if (!signal.aborted) warn(`WorkBuddy approval could not be verified: ${formatError(error)}`);
    } finally {
      clearTimeout(timer);
      if (target && !approved) {
        const task = cancelBridgeCard(http, target, AbortSignal.timeout(5000)).then(
          () => {},
          error => warn(`WorkBuddy approval card could not be withdrawn: ${formatError(error)}`),
        );
        withdrawals.add(task);
        void task.finally(() => withdrawals.delete(task));
      }
    }
    return approved ? allow(input) : deny('WorkBuddy tool approval was not granted');
  }

  const requests = new Set<Promise<PermissionResult>>();
  return {
    request(...args: Parameters<typeof request>) {
      const task = request(...args);
      requests.add(task);
      void task.then(() => requests.delete(task), () => requests.delete(task));
      return task;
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
