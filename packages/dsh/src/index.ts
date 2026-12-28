import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import z from '@deepseek-ai/schemastery';
import {
  BridgeSupervisor,
  Ed25519TokenRefresher,
  configDirectory,
  formatError,
  normalizeServerUrl,
} from '@nia-teams/agent-bridge-core';
import { defaultConfigDir, loadCredentials } from './credentials.js';
import type { HostContext } from './dsh-types.js';
import { NiaTeamsHost } from './plugin.js';
import type { PluginConfig } from './plugin.js';

export const name = 'nia-teams';
export const inject = ['agents'];
export const Config = z.object({
  configDir: z.string().description('Private nia-dsh credentials directory.'),
  serverUrl: z.string().description('Optional server origin; must match the paired credentials.'),
  cwd: z.string().description('Working directory for new sessions and live-origin workspace reads.'),
  chatStoreDir: z.string().description('Optional local directory for external GroupChat and DocStore storage.'),
  agentPreset: z.string().description('Optional Agent preset id (defaults to host default preset when agentPresets is present).'),
  agentOptions: z.object({ provider: z.string(), model: z.string(), reasoningEffort: z.string() }),
  sessionAllowTools: z.array(z.string()).default([]).description('Explicit operator-preauthorized tool names. Empty by default.'),
  approvalTimeoutMs: z.number().description('Optional timeout in milliseconds for TaskBar approval cards.'),
});

/** Named function-plugin exports only: a default export prevents Cordis from seeing injection metadata. */
export async function apply(ctx: HostContext, config: PluginConfig = {}): Promise<void> {
  let disposed = false;
  let host: NiaTeamsHost | undefined;
  let supervisor: BridgeSupervisor | undefined;
  let refresher: Ed25519TokenRefresher | undefined;
  const stopController = new AbortController();

  ctx.effect(() => async () => {
    disposed = true;
    stopController.abort();
    await Promise.allSettled([supervisor?.close(), refresher?.close()]);
    await host?.close();
  });

  const configDir = config.configDir ?? defaultConfigDir();
  const credentials = await loadCredentials(configDir);
  if (disposed) return;

  const configured = config.serverUrl ?? process.env.NIA_TEAMS_URL;
  const baseUrl = normalizeServerUrl(credentials.serverUrl);
  if (configured && normalizeServerUrl(configured) !== baseUrl) {
    throw new Error('Server URL does not match paired credentials; run nia-dsh pair for this server');
  }

  const dir = await configDirectory(configDir, true);
  if (disposed) return;

  const tokenFile = join(dir, 'token');
  const onError = (error: Error) => ctx.logger.warn(`Nia Teams: ${formatError(error)}`);

  refresher = new Ed25519TokenRefresher({ credentials, tokenFile, onError });
  host = new NiaTeamsHost(ctx, config, credentials);
  supervisor = new BridgeSupervisor({
    baseUrl,
    tokenFile,
    cwd: config.cwd,
    chatStoreDir: config.chatStoreDir,
    onError,
    refreshToken: () => refresher!.refresh(),
    createAdapter: options => host!.createAdapter(options),
  });

  // Start token refresh & SSE supervisor in background with exponential backoff on initial auth errors.
  void (async () => {
    let delayMs = 1_000;
    while (!disposed && !stopController.signal.aborted) {
      try {
        await refresher!.start();
        break;
      } catch (error) {
        if (disposed || stopController.signal.aborted) return;
        onError(error instanceof Error ? error : new Error(formatError(error)));
        await sleep(delayMs, undefined, { signal: stopController.signal }).catch(() => {});
        delayMs = Math.min(delayMs * 2, 15_000);
      }
    }
    if (disposed || stopController.signal.aborted) return;
    try {
      await supervisor!.start();
    } catch (error) {
      if (!disposed && !stopController.signal.aborted) {
        onError(error instanceof Error ? error : new Error(formatError(error)));
      }
    }
  })();
}

export { pairWithNiaTeams } from './pairing.js';
export { defaultConfigDir, loadCredentials, saveCredentials } from './credentials.js';
export { DshSessionAdapter, NiaTeamsHost } from './plugin.js';
export { DshTranscript, dshFailure } from './events.js';
export { UserQuestionError, formatQuestions, parseQuestionReply } from './questions.js';
export type { PluginConfig } from './plugin.js';
export type {
  BridgeContract,
  BridgeDelivery,
  BridgeDispatch,
  BridgeTool,
  Credentials,
  SessionAdapter,
  SessionAdapterOptions,
} from '@nia-teams/agent-bridge-core';
