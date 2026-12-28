import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  BridgeSupervisor, Ed25519TokenRefresher, bridgeDaemonPid, chatStoreCliOptions, configDirectory, formatError,
  isBridgeSessionId, loadCredentials, loadLocalMcpConfig, localMcpCliOptions, maybeRespawnDaemon, normalizeChatStoreArgs,
  normalizeLocalMcpArgs, normalizeServerUrl, resolveChatStoreDir, resolveLocalMcpConfigPath, runBridgeDaemon, runConnectCli,
  runPairingCli, stopBridgeDaemon,
} from '@nia-teams/agent-bridge-core';
import { createCodexAdapter } from './adapter.js';
import { clientBranding } from './branding.js';
import { findSupportedCodex } from './version.js';

const findCodex = () => findSupportedCodex(process.env.NIA_CODEX_BIN || process.env.CODEX_BIN);

const usage = `Usage:
  nia-codex connect [--server <url>] [--invite <url>] [--agent-name <name>]
  nia-codex pair [--server <url>]
  nia-codex start [--foreground] [--dangerously-skip-permissions] [--chat-store-dir <path>] [--mcp-config <config.json>] [--session <id>] [--token-file <path>] [--server <url>]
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
      const { values } = parseArgs({ args, options: { server, foreground: { type: 'boolean' }, session: { type: 'string' },
        'token-file': { type: 'string' }, 'dangerously-skip-permissions': { type: 'boolean' }, ...localMcpCliOptions, ...chatStoreCliOptions,
      } });
      const scoped = values.session !== undefined;
      if (scoped && !isBridgeSessionId(values.session)) throw new Error('--session must be a 24-character hex session ID');
      if (values['token-file'] !== undefined && (!values['token-file'] || !scoped)) throw new Error('--token-file requires a nonempty path and --session');
      const chatStoreDir = resolveChatStoreDir(values['chat-store-dir'], scoped);
      const localMcpPath = resolveLocalMcpConfigPath(values, scoped);
      const localMcpConfig = localMcpPath ? await loadLocalMcpConfig(localMcpPath) : undefined;
      const binary = await findCodex();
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
      if (await bridgeDaemonPid(dir)) throw new Error('Nia Codex bridge is already running');
      const daemonArgs = normalizeLocalMcpArgs(normalizeChatStoreArgs(args, chatStoreDir), localMcpPath);
      if (!values.foreground && await maybeRespawnDaemon(['start', ...daemonArgs, '--foreground', '--daemon'], join(dir, 'bridge.log'))) return;
      await runBridgeDaemon(dir, async signal => {
        const refresher = credentials && new Ed25519TokenRefresher({ credentials, tokenFile, onError });
        const supervisor = new BridgeSupervisor({ baseUrl, tokenFile, sessionId: values.session?.toLowerCase(), chatStoreDir, localMcpConfig, onError,
          refreshToken: refresher ? () => refresher.refresh() : undefined,
          createAdapter: options => createCodexAdapter(options, { binary, stateDir: dir, credentials, onError,
            dangerouslySkipPermissions: values['dangerously-skip-permissions'] }),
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
    default: throw new Error('Unknown command; run nia-codex --help');
  }
}
