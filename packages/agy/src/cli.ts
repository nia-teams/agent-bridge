import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  BridgeSupervisor, Ed25519TokenRefresher, bridgeDaemonPid, configDirectory, formatError,
  loadCredentials, loadLocalMcpConfig, localMcpCliOptions, maybeRespawnDaemon,
  normalizeLocalMcpArgs, normalizeServerUrl, resolveLocalMcpConfigPath, runBridgeDaemon,
  runConnectCli, runPairingCli, stopBridgeDaemon,
} from '@nia-teams/agent-bridge-core';
import { createAgyAdapter } from './adapter.js';
import { clientBranding } from './branding.js';
import { findSupportedAgy } from './version.js';

const DEFAULT_IDLE_MS = 10 * 60_000;

const usage = `Usage:
  nia-agy connect [--server <url>] [--invite <url>] [--agent-name <name>]
  nia-agy pair [--server <url>]
  nia-agy start [--foreground] [--dangerously-skip-permissions] [--model <model>] [--mcp-config <config.json>] [--server <url>]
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
      const { values } = parseArgs({ args, options: { server, foreground: { type: 'boolean' },
        'dangerously-skip-permissions': { type: 'boolean' }, model: { type: 'string' },
        ...localMcpCliOptions,
      } });
      if (values.model !== undefined && !values.model.trim()) throw new Error('--model requires a nonempty value');
      const model = values.model?.trim() || process.env.NIA_AGY_DEFAULT_MODEL?.trim() || undefined;
      const localMcpPath = resolveLocalMcpConfigPath(values, false);
      const localMcpConfig = localMcpPath ? await loadLocalMcpConfig(localMcpPath) : undefined;
      const binary = await findSupportedAgy(process.env.NIA_AGY_BIN);
      const credentials = await loadCredentials(configDir);
      const baseUrl = normalizeServerUrl(values.server ?? credentials.serverUrl ?? process.env.NIA_TEAMS_URL ?? 'https://nia-teams.com');
      // Do not sign challenges supplied by a different origin than the saved pairing.
      if (baseUrl !== normalizeServerUrl(credentials.serverUrl)) throw new Error('--server must match the saved pairing; pair with the new server first');
      const dir = await configDirectory(configDir, true);
      const tokenFile = join(dir, 'token');
      if (await bridgeDaemonPid(dir)) throw new Error('Nia AGY bridge is already running');
      const daemonArgs = normalizeLocalMcpArgs(args, localMcpPath);
      if (!values.foreground && await maybeRespawnDaemon(['start', ...daemonArgs, '--foreground', '--daemon'], join(dir, 'bridge.log'))) return;
      await runBridgeDaemon(dir, async signal => {
        const refresher = new Ed25519TokenRefresher({ credentials, tokenFile, onError });
        const supervisor = new BridgeSupervisor({ baseUrl, tokenFile, idleMs: DEFAULT_IDLE_MS, localMcpConfig, onError,
          refreshToken: () => refresher.refresh(),
          createAdapter: options => createAgyAdapter(options, { binary, stateDir: dir, credentials, model, dangerouslySkipPermissions: values['dangerously-skip-permissions'] }),
        });
        const stop = () => { void supervisor.close().catch(onError); void refresher.close().catch(onError); };
        signal.addEventListener('abort', stop, { once: true });
        try {
          if (!signal.aborted) await refresher.start();
          if (!signal.aborted) await supervisor.start();
        } catch (error) { if (!signal.aborted) throw error; }
        finally {
          signal.removeEventListener('abort', stop);
          await Promise.all([supervisor.close(), refresher.close()]);
        }
      });
      return;
    }
    default: throw new Error('Unknown command; run nia-agy --help');
  }
}
