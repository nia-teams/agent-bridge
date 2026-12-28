import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { BridgeHttp, cancelBridgeCard, formatError, isBridgeSessionId, stableExternalAgentThreadId,
  upsertBridgeCard, verifyConfirmationToken } from '@nia-teams/agent-bridge-core';

const verifyToolName = 'agy.approval';
const roomId = value => isBridgeSessionId(value) ? value.toLowerCase() : undefined;

export const permissionOption = (options, kind) => Array.isArray(options)
  ? options.find(option => option?.kind === kind && typeof option.optionId === 'string' && option.optionId)?.optionId : undefined;

export function createAgyApprovals({ sessionId, baseUrl, tokenFile, fetchImpl, contract, credentials, toolNames, warn }) {
  const http = new BridgeHttp({ baseUrl, tokenFile, fetchImpl });
  const issuer = contract.issuer ?? credentials?.issuer ?? baseUrl;
  const pending = new Map();
  // AGY flattens both nia/tool_part and nia_tool/part to mcp_nia_tool_part.
  // Require structured server provenance, even when a name looks qualified.
  const advertised = new Set(toolNames);
  const direct = new Set(toolNames.flatMap(name => [name, `nia/${name}`, `mcp_nia_${name}`, `mcp__nia__${name}`]));
  const isNiaTool = call => {
    if (call.serverName !== undefined && call.serverName !== 'nia') return false;
    if (call.name === 'call_mcp_tool' && call.kind === 'execute') {
      // The AGY-owned wrapper uses these exact routing fields. A native tool
      // with the same raw arguments cannot qualify for MCP auto-approval.
      const { rawInput, args } = call;
      return rawInput?.ServerName === 'nia' && advertised.has(rawInput.ToolName) && Object.hasOwn(rawInput, 'Arguments') &&
        (args === undefined || (args?.ServerName === 'nia' && args.ToolName === rawInput.ToolName));
    }
    return call.serverName === 'nia' && (call.kind === undefined || call.kind === 'other') && direct.has(call.name);
  };

  async function request(params, turnId, dispatchGroupChatId, signal, respond) {
    let target, action, allowed = false;
    const { toolCall, options } = params;
    try {
      // The bearer payload is only a routing hint for scoped mounts lacking a
      // contract teamId. The authenticated server enforces the card namespace.
      let teamId = roomId(contract.teamId ?? credentials?.teamId);
      if (contract.teamId === undefined && credentials?.teamId === undefined) {
        const bearer = (await readFile(tokenFile, { encoding: 'utf8', signal })).trim();
        const payload = JSON.parse(Buffer.from(bearer.split('.')[1] ?? '', 'base64url').toString('utf8'));
        teamId = roomId(payload.teamId);
      }
      const groupChatId = roomId(contract.groupChatId ?? dispatchGroupChatId);
      if (!teamId || !groupChatId) throw new Error('Bridge approval identity is missing');
      signal.throwIfAborted();
      const input = { sessionId: params.sessionId, toolCall, options };
      const label = String(toolCall.name ?? toolCall.title ?? toolCall.toolCallId).slice(0, 350);
      const tool = `agy:${label}`;
      const args = { agentThreadId: stableExternalAgentThreadId(groupChatId, teamId), turnId, tool, input };
      const rawDescription = JSON.stringify(toolCall.rawInput ?? toolCall.args ?? toolCall, null, 2);
      const description = rawDescription.length > 20_000 ? `${rawDescription.slice(0, 19_980)}\n…(truncated)` : rawDescription;
      const cardId = `agent_bridge:${teamId}:${randomUUID()}`;
      target = { sessionId, cardId };
      let settle;
      const decision = new Promise(resolve => { settle = resolve; });
      const onAbort = () => settle(undefined);
      signal.addEventListener('abort', onAbort, { once: true });
      pending.set(cardId, settle);
      try {
        await upsertBridgeCard(http, { ...target, toolCallId: toolCall.toolCallId,
          title: `Allow Antigravity: ${tool}?`, subtitle: tool, description, actionLabel: '允许执行',
          verifyToolName, verifyArguments: args }, AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
        action = await decision;
        if (action?.decision === 'approved' && !signal.aborted) {
          await verifyConfirmationToken(action._meta, { issuer, cardId, tool: verifyToolName, arguments: args }, { signal, fetchImpl });
          allowed = true;
        }
      } finally { pending.delete(cardId); signal.removeEventListener('abort', onAbort); }
    } catch (err) {
      if (!signal.aborted) warn(`AGY approval could not be established: ${formatError(err)}`);
    } finally {
      respond(allowed && !signal.aborted);
      // A failed or aborted request may still have persisted the card.
      if (target && !allowed && action?.decision !== 'canceled') {
        await cancelBridgeCard(http, target, AbortSignal.timeout(5_000)).catch(() => warn('AGY approval card could not be withdrawn'));
      }
    }
  }

  return { isNiaTool, request, cardAction(action) {
    if (action.sessionId !== sessionId) return false;
    const settle = pending.get(action.cardId);
    if (!settle) return false;
    settle(action);
    return true;
  } };
}
