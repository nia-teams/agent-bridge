import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  BridgeSupervisor, Ed25519TokenRefresher, bridgeDaemonPid, configDirectory, formatError,
  loadCredentials, loadLocalMcpConfig, localMcpCliOptions, maybeRespawnDaemon,
  normalizeLocalMcpArgs, normalizeServerUrl, resolveLocalMcpConfigPath, runBridgeDaemon, runConnectCli,
  runPairingCli, stopBridgeDaemon,
} from '@nia-teams/agent-bridge-core';
import { createCodexAdapter } from './adapter.js';
import { clientBranding } from './branding.js';
import { findSupportedCodex } from './version.js';

const findCodex = () => findSupportedCodex(process.env.NIA_CODEX_BIN || process.env.CODEX_BIN);

const usage = `Usage:
  nia-codex connect [--server <url>] [--invite <url>] [--agent-name <name>]
  nia-codex pair [--server <url>]
  nia-codex start [--foreground] [--dangerously-skip-permissions] [--mcp-config <config.json>] [--server <url>]
  nia-codex status
  nia-codex stop

By default, Codex uses ~/.codex/config.toml. The bridge auto-approves nia MCP elicitation
and routes native approval prompts to signed Nia Teams TaskBar cards (5-minute timeout).
To skip all approvals and sandboxing in a trusted, externally sandboxed environment:
  nia-codex start --dangerously-skip-permissions`;

export async function main(argv: string[]): Promise<void> {
  const [command, ...args] = argv;
  if (!command || command === '--help' || command === '-h' || args.includes('--help') || args.includes('-h')) { console.log(usage); return; }
  const configDir = resolve(process.env.NIA_CODEX_CONFIG_DIR || join(homedir(), '.nia-codex'));
  const server = { type: 'string' } as const;
  const onError = (error: Error) => console.error(formatError(error));
  switch (command) {
    case 'connect': {
      const { values } = parseArgs({ args, options: { server, invite: { type: 'string' }, 'agent-name': { type: 'string' } } });
      await findCodex();
      await runConnectCli({ configDir, serverUrl: values.server, groupLink: values.invite, agentName: values['agent-name'], hostPrefix: 'codex', ...clientBranding });
      return;
    }
    case 'pair': {
      const { values } = parseArgs({ args, options: { server } });
      await findCodex();
      await runPairingCli({ configDir, serverUrl: values.server, hostPrefix: 'codex', cliCommandName: 'nia-codex', ...clientBranding });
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
        'dangerously-skip-permissions': { type: 'boolean' }, ...localMcpCliOptions,
      } });
      const localMcpPath = resolveLocalMcpConfigPath(values, false);
      const localMcpConfig = localMcpPath ? await loadLocalMcpConfig(localMcpPath) : undefined;
      const binary = await findCodex();
      const credentials = await loadCredentials(configDir);
      const baseUrl = normalizeServerUrl(values.server ?? credentials.serverUrl);
      // Do not sign challenges supplied by a different origin than the saved pairing.
      if (baseUrl !== normalizeServerUrl(credentials.serverUrl)) throw new Error('--server must match the saved pairing; pair with the new server first');
      const dir = await configDirectory(configDir, true);
      const tokenFile = join(dir, 'token');
      if (await bridgeDaemonPid(dir)) throw new Error('Nia Codex bridge is already running');
      const daemonArgs = normalizeLocalMcpArgs(args, localMcpPath);
      if (!values.foreground && await maybeRespawnDaemon(['start', ...daemonArgs, '--foreground', '--daemon'], join(dir, 'bridge.log'))) return;
      await runBridgeDaemon(dir, async signal => {
        const refresher = new Ed25519TokenRefresher({ credentials, tokenFile, onError });
        const supervisor = new BridgeSupervisor({ baseUrl, tokenFile, localMcpConfig, onError,
          refreshToken: () => refresher.refresh(),
          createAdapter: options => createCodexAdapter(options, { binary, stateDir: dir, credentials, onError,
            dangerouslySkipPermissions: values['dangerously-skip-permissions'] }),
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
    default: throw new Error('Unknown command; run nia-codex --help');
  }
}
