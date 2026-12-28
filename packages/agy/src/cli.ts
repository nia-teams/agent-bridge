import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  BridgeSupervisor, Ed25519TokenRefresher, bridgeDaemonPid, chatStoreCliOptions, configDirectory, formatError,
  isBridgeSessionId, loadCredentials, loadLocalMcpConfig, localMcpCliOptions, maybeRespawnDaemon,
  normalizeChatStoreArgs, normalizeLocalMcpArgs, normalizeServerUrl, resolveChatStoreDir,
  resolveLocalMcpConfigPath, runBridgeDaemon, runConnectCli, runPairingCli, stopBridgeDaemon,
} from '@nia-teams/agent-bridge-core';
import { createAgyAdapter } from './adapter.js';
import { acceptsNativeSkills } from './native-skills.js';
import { clientBranding } from './branding.js';
import { findSupportedAgy } from './version.js';

const DEFAULT_IDLE_MS = 10 * 60_000;

const usage = `Usage:
  nia-agy connect [--server <url>] [--invite <url>] [--agent-name <name>]
  nia-agy pair [--server <url>]
  nia-agy start [--foreground] [--dangerously-skip-permissions] [--model <model>] [--chat-store-dir <path>] [--mcp-config <config.json>] [--session <id>] [--token-file <path>] [--server <url>]
  nia-agy status
  nia-agy stop

By default, Nia MCP tools are auto-approved and local permission requests require signed TaskBar approval in Nia Teams.
--dangerously-skip-permissions bypasses local approvals for unattended execution; use only in a trusted environment.
Fallback model override: --model or NIA_AGY_DEFAULT_MODEL (used when the session contract does not specify a model).`;

export async function main(argv: string[]): Promise<void> {
  const [command, ...args] = argv;
  if (!command || command === '--help' || command === '-h' || args.includes('--help') || args.includes('-h')) { console.log(usage); return; }
  const configDir = resolve(process.env.NIA_AGY_CONFIG_DIR || join(homedir(), '.nia-agy'));
  const server = { type: 'string' } as const;
  const onError = (error: Error) => console.error(formatError(error));
  switch (command) {
    case 'connect': {
      const { values } = parseArgs({ args, options: { server, invite: { type: 'string' }, 'agent-name': { type: 'string' } } });
      await findSupportedAgy(process.env.NIA_AGY_BIN);
      await runConnectCli({ configDir, serverUrl: values.server, groupLink: values.invite, agentName: values['agent-name'], hostPrefix: 'agy', ...clientBranding });
      return;
    }
    case 'pair': {
      const { values } = parseArgs({ args, options: { server } });
      await findSupportedAgy(process.env.NIA_AGY_BIN);
      await runPairingCli({ configDir, serverUrl: values.server, hostPrefix: 'agy', cliCommandName: 'nia-agy', ...clientBranding });
      return;
    }
    case 'status': {
      parseArgs({ args });
      const pid = await bridgeDaemonPid(configDir);
      console.log(pid ? `Running (PID ${pid})` : 'Stopped');
      return;
    }
    case 'stop': {
      parseArgs({ args });
      const pid = await stopBridgeDaemon(configDir);
      console.log(pid ? `Stopped (PID ${pid})` : 'Stopped');
      return;
    }
    case 'start': {
      const { values } = parseArgs({ args, options: { server, foreground: { type: 'boolean' }, session: { type: 'string' },
        'token-file': { type: 'string' }, 'dangerously-skip-permissions': { type: 'boolean' }, model: { type: 'string' },
        ...localMcpCliOptions, ...chatStoreCliOptions,
      } });
      const scoped = values.session !== undefined;
      if (scoped && !isBridgeSessionId(values.session)) throw new Error('--session must be a 24-character hex session ID');
      if (values['token-file'] !== undefined && (!values['token-file'] || !scoped)) throw new Error('--token-file requires a nonempty path and --session');
      if (values.model !== undefined && !values.model.trim()) throw new Error('--model requires a nonempty value');
      const model = values.model?.trim() || process.env.NIA_AGY_DEFAULT_MODEL?.trim() || undefined;
      const chatStoreDir = resolveChatStoreDir(values['chat-store-dir'], scoped);
      const localMcpPath = resolveLocalMcpConfigPath(values, scoped);
      const localMcpConfig = localMcpPath ? await loadLocalMcpConfig(localMcpPath) : undefined;
      const binary = await findSupportedAgy(process.env.NIA_AGY_BIN);
      let scopedTokenFile = values['token-file'] ?? (scoped ? process.env.NIA_MCP_TOKEN_FILE || undefined : undefined);
      if (scoped && !scopedTokenFile) {
        const injected = '/var/run/nia/mcp/token';
        // Keep explicitly scoped paired hosts working when no platform file is mounted.
        try { await access(injected); scopedTokenFile = injected; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
      const credentials = scopedTokenFile ? undefined : await loadCredentials(configDir);
      const baseUrl = normalizeServerUrl(values.server ?? credentials?.serverUrl ?? process.env.NIA_TEAMS_URL ?? 'https://nia-teams.com');
      // Do not sign challenges supplied by a different origin than the saved pairing.
      if (credentials && baseUrl !== normalizeServerUrl(credentials.serverUrl)) throw new Error('--server must match the saved pairing; pair with the new server first');
      const dir = await configDirectory(configDir, true);
      const tokenFile = scopedTokenFile ? resolve(scopedTokenFile) : join(dir, 'token');
      if (await bridgeDaemonPid(dir)) throw new Error('Nia AGY bridge is already running');
      const daemonArgs = normalizeLocalMcpArgs(normalizeChatStoreArgs(args, chatStoreDir), localMcpPath);
      if (!values.foreground && await maybeRespawnDaemon(['start', ...daemonArgs, '--foreground', '--daemon'], join(dir, 'bridge.log'))) return;
      await runBridgeDaemon(dir, async signal => {
        const refresher = credentials && new Ed25519TokenRefresher({ credentials, tokenFile, onError });
        const supervisor = new BridgeSupervisor({ baseUrl, tokenFile, sessionId: values.session?.toLowerCase(), idleMs: DEFAULT_IDLE_MS, chatStoreDir, localMcpConfig, onError,
          requestNativeSkills: scopedTokenFile ? id => acceptsNativeSkills(dir, id) : undefined,
          refreshToken: refresher ? () => refresher.refresh() : undefined,
          createAdapter: options => createAgyAdapter(options, { binary, stateDir: dir, credentials, model, hosted: Boolean(scopedTokenFile), dangerouslySkipPermissions: values['dangerously-skip-permissions'] }),
        });
        const stop = () => { void supervisor.close().catch(onError); void refresher?.close().catch(onError); };
        signal.addEventListener('abort', stop, { once: true });
        try {
          if (!signal.aborted) await refresher?.start();
          if (!signal.aborted) await supervisor.start();
        } catch (error) { if (!signal.aborted) throw error; }
        finally {
          signal.removeEventListener('abort', stop);
          await Promise.all([supervisor.close(), refresher?.close()]);
        }
      });
      return;
    }
    default: throw new Error('Unknown command; run nia-agy --help');
  }
}
