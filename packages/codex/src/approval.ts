import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { BridgeHttp, cancelBridgeCard, formatError, isBridgeSessionId, stableExternalAgentThreadId, upsertBridgeCard,
  verifyConfirmationToken } from '@nia-teams/agent-bridge-core';
import type { BridgeCardAction, BridgeCardCancelRequest, Credentials, SessionAdapterOptions } from '@nia-teams/agent-bridge-core';
import type { JsonObject } from './app-server.js';

const verifyToolName = 'codex.approval';
const roomId = (value: unknown) => isBridgeSessionId(value) ? value.toLowerCase() : undefined;
const descriptions = {
  'item/commandExecution/requestApproval': { label: 'Run command', kind: 'modern' },
  'item/fileChange/requestApproval': { label: 'Apply file changes', kind: 'modern' },
  execCommandApproval: { label: 'Run command', kind: 'legacy' },
  applyPatchApproval: { label: 'Apply file changes', kind: 'legacy' },
  'item/permissions/requestApproval': { label: 'Grant permissions for this turn', kind: 'permissions' },
} as const;

type ApprovalMethod = keyof typeof descriptions;
export const approvalMethod = (method: string): method is ApprovalMethod => Object.hasOwn(descriptions, method);
export const legacyApproval = (method: ApprovalMethod) => descriptions[method].kind === 'legacy';

export function approvalResponse(method: ApprovalMethod, params: JsonObject, allow: boolean): JsonObject {
  if (method === 'item/permissions/requestApproval') return { permissions: allow ? params.permissions ?? {} : {}, scope: 'turn' };
  if (legacyApproval(method)) return { decision: allow ? 'approved' : { denied: { rejection: 'Codex Bridge did not grant approval' } } };
  return { decision: allow ? 'accept' : 'decline' };
}

export function createCodexApprovals({ sessionId, baseUrl, tokenFile, fetchImpl, contract }: SessionAdapterOptions,
  credentials: Pick<Credentials, 'teamId' | 'issuer'> | undefined, timeoutMs: number, warn: (message: string) => void) {
  const http = new BridgeHttp({ baseUrl, tokenFile, fetchImpl });
  const issuer = contract.issuer ?? credentials?.issuer ?? baseUrl;
  const pending = new Map<string, (action: BridgeCardAction) => void>();
  const tasks = new Set<Promise<void>>();

  async function run(method: ApprovalMethod, params: JsonObject, requestId: string | number, toolCallId: string,
    turnId: string, dispatchGroupChatId: string | undefined, turnSignal: AbortSignal, respond: (allow: boolean) => void) {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), timeoutMs).unref();
    const signal = AbortSignal.any([turnSignal, deadline.signal]);
    let target: BridgeCardCancelRequest | undefined;
    let action: BridgeCardAction | undefined;
    let allowed = false, responded = false;
    const reply = () => {
      if (responded) return;
      responded = true;
      respond(allowed && !signal.aborted);
    };
    // Send the denial before the adapter can retire the native process.
    signal.addEventListener('abort', reply, { once: true });
    try {
      signal.throwIfAborted();
      let teamId = roomId(contract.teamId ?? credentials?.teamId);
      if (contract.teamId === undefined && credentials?.teamId === undefined) {
        // The authenticated card endpoint, not this bearer routing hint, authorizes the team.
        const bearer = (await readFile(tokenFile, { encoding: 'utf8', signal })).trim();
        teamId = roomId(JSON.parse(Buffer.from(bearer.split('.')[1] ?? '', 'base64url').toString('utf8')).teamId);
      }
      const groupChatId = roomId(contract.groupChatId ?? dispatchGroupChatId);
      if (!teamId || !groupChatId) throw new Error('Bridge approval identity is missing');
      signal.throwIfAborted();
      const label = descriptions[method].label;
      const rawDescription = JSON.stringify(params, null, 2);
      const description = rawDescription.length > 20_000 ? `${rawDescription.slice(0, 19_980)}\n…(truncated)` : rawDescription;
      const args = { agentThreadId: stableExternalAgentThreadId(groupChatId, teamId), turnId, tool: `codex:${method}`,
        input: { sessionId, method, requestId, params } };
      const cardId = `agent_bridge:${teamId}:${randomUUID()}`;
      target = { sessionId, cardId };
      let settle!: () => void;
      const decision = new Promise<void>(resolve => { settle = resolve; });
      signal.addEventListener('abort', settle, { once: true });
      pending.set(cardId, candidate => { action ??= candidate; settle(); });
      try {
        await upsertBridgeCard(http, { ...target, toolCallId, title: `Allow Codex: ${label}?`, subtitle: label,
          description, actionLabel: '允许执行', verifyToolName, verifyArguments: args }, AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
        await decision;
        if (action?.decision === 'approved' && !signal.aborted) {
          await verifyConfirmationToken(action._meta, { issuer, cardId, tool: verifyToolName, arguments: args }, { signal, fetchImpl });
          allowed = !signal.aborted;
        }
      } finally { pending.delete(cardId); signal.removeEventListener('abort', settle); }
    } catch (error) {
      if (!signal.aborted) warn(`Codex approval could not be established: ${formatError(error)}`);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', reply);
      reply();
      if (target && !allowed && action?.decision !== 'canceled') {
        await cancelBridgeCard(http, target, AbortSignal.timeout(5_000)).catch(error => warn(`Codex approval card could not be withdrawn: ${formatError(error)}`));
      }
    }
  }

  return {
    request(...args: Parameters<typeof run>) {
      const task = run(...args);
      tasks.add(task);
      void task.then(() => tasks.delete(task), error => { tasks.delete(task); warn(`Codex approval did not settle cleanly: ${formatError(error)}`); });
    },
    cardAction(action: BridgeCardAction) {
      if (action.sessionId === sessionId) pending.get(action.cardId)?.(action);
    },
    isPending: () => tasks.size > 0,
    async close() { await Promise.allSettled(tasks); },
  };
}
