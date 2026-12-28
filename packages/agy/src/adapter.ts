import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createMcpSession, executableCommand, mcpEntry } from '@nia-teams/agent-bridge-core';
import type { Credentials, SessionAdapter, SessionAdapterOptions } from '@nia-teams/agent-bridge-core';
import { createAgyApprovals } from './approval.mjs';
import { createLocalMcpProxy } from './mcp-proxy.js';
import type { LocalMcpCardManager, LocalMcpProxyConfig, LocalMcpProxyHandle } from './mcp-proxy.js';
import { createResidentRunner } from './resident.mjs';
import { prepareNativeSkills } from './native-skills.js';
import { ensureSearchWebHook } from './search-web-hook.js';

export interface AgyAdapterOptions {
  binary: string;
  stateDir: string;
  cwd?: string;
  agyHome?: string;
  scanMs?: number;
  model?: string;
  dangerouslySkipPermissions?: boolean;
  approvalTimeoutMs?: number;
  hosted?: boolean;
  credentials?: Pick<Credentials, 'teamId' | 'issuer'>;
  mcpProxy?: LocalMcpProxyConfig;
  mcpCardManager?: LocalMcpCardManager;
}
export async function createAgyAdapter(options: SessionAdapterOptions, agy: AgyAdapterOptions): Promise<SessionAdapter> {
  const { sessionId, baseUrl, tokenFile, fetchImpl, contract, uplink } = options;
  const cwd = agy.cwd ?? process.cwd();
  const agyHome = agy.agyHome ?? join(homedir(), '.gemini', 'antigravity-cli');
  const hooksDir = agy.agyHome
    ? join(basename(dirname(agy.agyHome)) === '.gemini' ? dirname(agy.agyHome) : agy.agyHome, 'config')
    : join(homedir(), '.gemini', 'config');
  const native = agy.hosted
    ? await prepareNativeSkills(agy.stateDir, sessionId, contract.nativeSkills, cwd) : undefined;
  await ensureSearchWebHook(native?.configDir ?? hooksDir);
  let runner: ReturnType<typeof createResidentRunner> | undefined;
  const mcp = await createMcpSession({ tools: contract.tools, getTurnId: async () => {
    if (!runner) throw new Error('AGY runner unavailable');
    return runner.getTurnId();
  } });
  let localProxy: LocalMcpProxyHandle | undefined;
  try {
    if (agy.mcpProxy && Object.keys(agy.mcpProxy).length > 0) {
      localProxy = await createLocalMcpProxy({
        servers: agy.mcpProxy, sessionId, baseUrl, tokenFile, stateDir: agy.stateDir, fetchImpl, contract,
        credentials: agy.credentials, manager: agy.mcpCardManager, warn: (message: string) => console.warn(message),
      });
    }
    const approval = createAgyApprovals({ sessionId, baseUrl, tokenFile, fetchImpl, contract, credentials: agy.credentials,
      toolNames: mcp.toolNames, warn: (message: string) => console.warn(message) });
    const resident = runner = createResidentRunner({ sessionId, agyHome, cwd, stateDir: agy.stateDir, uplink, scanMs: agy.scanMs,
      hosted: agy.hosted, hostedModel: Boolean(contract.model?.trim()), approval, approvalTimeoutMs: agy.approvalTimeoutMs, dangerouslySkipPermissions: agy.dangerouslySkipPermissions, heartbeatMs: 12_000, logger: console, sqlite: undefined,
      mcpServer: { name: 'nia', command: process.execPath, args: [mcpEntry], env: Object.entries({
        NIA_BRIDGE_MCP_SOCKET: mcp.socketPath, NIA_BRIDGE_SESSION_ID: sessionId,
        NIA_BRIDGE_SERVER_URL: baseUrl, NIA_BRIDGE_TOKEN_FILE: tokenFile,
      }).map(([name, value]) => ({ name, value })) },
      extraMcpServers: localProxy?.mcpServers ?? [],
      spawnAgy: (args: string[]) => {
        const command = executableCommand(agy.binary, native ? [...args, ...native.args] : args);
        return spawn(command.file, command.args, { ...command.options, cwd, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'ignore'] });
      },
    });
    const resolvedModel = contract.model?.trim() || agy.model?.trim() || undefined;
    return {
      async dispatch(command, signal) { await resident.accept({ ...command, model: resolvedModel, systemPrompt: contract.systemPrompt }, signal); },
      cancel() { void resident.accept({ type: 'cancel', sessionId }); },
      cardAction(action) {
        if (localProxy?.cardAction(action)) return true;
        return approval.cardAction(action);
      },
      isActive: () => resident.isActive() || Boolean(localProxy?.hasPendingCards()),
      async close() { try { await resident.close(); } finally { await Promise.all([mcp.close(), localProxy?.close()]); } },
    };
  } catch (error) { await Promise.all([mcp.close(), localProxy?.close()]); throw error; }
}
