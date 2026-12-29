import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createMcpSession, executableCommand, mcpEntry } from '@nia-teams/agent-bridge-core';
import type { BridgeContract, Credentials, SessionAdapter, SessionAdapterOptions } from '@nia-teams/agent-bridge-core';
import { createAgyApprovals } from './approval.mjs';
import { createResidentRunner } from './resident.mjs';
import { ensureSearchWebHook } from './search-web-hook.js';

export interface AgyLaunchContext {
  stateDir: string;
  sessionId: string;
  contract: BridgeContract;
  cwd: string;
}

export interface AgyLaunchPatch {
  args?: string[];
  configDir?: string;
}

export interface AgyAdapterOptions {
  binary: string;
  stateDir: string;
  cwd?: string;
  agyHome?: string;
  scanMs?: number;
  model?: string;
  dangerouslySkipPermissions?: boolean;
  approvalTimeoutMs?: number;
  omitSystemPromptOnResume?: boolean;
  prepareLaunch?: (context: AgyLaunchContext) => Promise<AgyLaunchPatch | undefined> | AgyLaunchPatch | undefined;
  resolveModelKey?: (rawModel: string) => string | undefined;
  normalizeCliModel?: (model: string) => string;
  credentials?: Pick<Credentials, 'teamId' | 'issuer'>;
}

export async function createAgyAdapter(options: SessionAdapterOptions, agy: AgyAdapterOptions): Promise<SessionAdapter> {
  const { sessionId, baseUrl, tokenFile, fetchImpl, contract, uplink } = options;
  const cwd = agy.cwd ?? process.cwd();
  const agyHome = agy.agyHome ?? join(homedir(), '.gemini', 'antigravity-cli');
  const hooksDir = agy.agyHome
    ? join(basename(dirname(agy.agyHome)) === '.gemini' ? dirname(agy.agyHome) : agy.agyHome, 'config')
    : join(homedir(), '.gemini', 'config');
  const launch = await agy.prepareLaunch?.({ stateDir: agy.stateDir, sessionId, contract, cwd });
  await ensureSearchWebHook(launch?.configDir ?? hooksDir);
  let runner: ReturnType<typeof createResidentRunner> | undefined;
  const mcp = await createMcpSession({ tools: contract.tools, getTurnId: async () => {
    if (!runner) throw new Error('AGY runner unavailable');
    return runner.getTurnId();
  } });
  try {
    const approval = createAgyApprovals({ sessionId, baseUrl, tokenFile, fetchImpl, contract, credentials: agy.credentials,
      toolNames: mcp.toolNames, warn: (message: string) => console.warn(message) });
    const resident = runner = createResidentRunner({ sessionId, agyHome, cwd, stateDir: agy.stateDir, uplink, scanMs: agy.scanMs,
      omitSystemPromptOnResume: agy.omitSystemPromptOnResume,
      resolveModelKey: agy.resolveModelKey,
      normalizeCliModel: agy.normalizeCliModel,
      approval, approvalTimeoutMs: agy.approvalTimeoutMs, dangerouslySkipPermissions: agy.dangerouslySkipPermissions, heartbeatMs: 12_000, logger: console, sqlite: undefined,
      mcpServer: { name: 'nia', command: process.execPath, args: [mcpEntry], env: Object.entries({
        NIA_BRIDGE_MCP_SOCKET: mcp.socketPath, NIA_BRIDGE_SESSION_ID: sessionId,
        NIA_BRIDGE_SERVER_URL: baseUrl, NIA_BRIDGE_TOKEN_FILE: tokenFile,
      }).map(([name, value]) => ({ name, value })) },
      spawnAgy: (args: string[]) => {
        const command = executableCommand(agy.binary, launch?.args?.length ? [...args, ...launch.args] : args);
        return spawn(command.file, command.args, { ...command.options, cwd, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'ignore'] });
      },
    });
    const resolvedModel = contract.model?.trim() || agy.model?.trim() || undefined;
    return {
      async dispatch(command, signal) { await resident.accept({ ...command, model: resolvedModel, systemPrompt: contract.systemPrompt }, signal); },
      cancel() { void resident.accept({ type: 'cancel', sessionId }); },
      cardAction(action) {
        return approval.cardAction(action);
      },
      isActive: () => resident.isActive(),
      async close() { try { await resident.close(); } finally { await mcp.close(); } },
    };
  } catch (error) { await mcp.close(); throw error; }
}
