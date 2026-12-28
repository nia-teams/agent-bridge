import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  BridgeSupervisor, Ed25519TokenRefresher, bridgeDaemonPid, chatStoreCliOptions, configDirectory, findExecutable, formatError,
  isBridgeSessionId, loadCredentials, loadLocalMcpConfig, localMcpCliOptions, maybeRespawnDaemon, normalizeChatStoreArgs,
  normalizeLocalMcpArgs, normalizeServerUrl, resolveChatStoreDir, resolveLocalMcpConfigPath, runBridgeDaemon, runConnectCli,
  runPairingCli, stopBridgeDaemon,
} from '@nia-teams/agent-bridge-core';
import { createClaudeAdapter } from './adapter.js';
import { clientBranding } from './branding.js';

const usage = `Usage:
  nia-claude connect [--server <url>] [--invite <url>] [--agent-name <name>]
  nia-claude pair [--server <url>]
  nia-claude start [--foreground] [--chat-store-dir <path>] [--mcp-config <config.json>] [--session <id>] [--token-file <path>] [--server <url>]
                   [--model <model>] [--claude-bin <path>] [--dangerously-skip-permissions]
  nia-claude status
  nia-claude stop

By default, the bridge uses Claude Code's local settings, auto-allows nia MCP tools
and sends other native permission prompts to signed Nia Teams TaskBar cards
(5-minute timeout).

To bypass native permission prompts in a trusted environment:
  nia-claude start --dangerously-skip-permissions

Claude executable override: --claude-bin, NIA_CLAUDE_BIN, or CLAUDE_BIN.
Without an override, the Claude Agent SDK selects its bundled executable.`;

export async function main(argv: string[]): Promise<void> {
  const [command, ...args] = argv;
  if (!command || command === '--help' || command === '-h' || args.includes('--help') || args.includes('-h')) { console.log(usage); return; }
  const configDir = resolve(process.env.NIA_CLAUDE_CONFIG_DIR || join(homedir(), '.nia-claude'));
  const string = { type: 'string' } as const;
  const boolean = { type: 'boolean' } as const;
  const onError = (error: Error) => console.error(formatError(error));
  switch (command) {
    case 'connect': {
      const { values } = parseArgs({ args, options: { server: string, invite: string, 'agent-name': string } });
      await runConnectCli({ configDir, serverUrl: values.server, groupLink: values.invite, agentName: values['agent-name'], hostPrefix: 'claude', ...clientBranding });
      return;
    }
    case 'pair': {
      const { values } = parseArgs({ args, options: { server: string } });
      await runPairingCli({ configDir, serverUrl: values.server, hostPrefix: 'claude', cliCommandName: 'nia-claude', ...clientBranding });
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
      const { values } = parseArgs({ args, options: { server: string, session: string, 'token-file': string, foreground: boolean,
        'dangerously-skip-permissions': boolean, model: string, 'claude-bin': string, ...localMcpCliOptions, ...chatStoreCliOptions } });
      const dangerouslySkipPermissions = values['dangerously-skip-permissions'];
      const scoped = values.session !== undefined;
      if (scoped && !isBridgeSessionId(values.session)) throw new Error('--session must be a 24-character hex session ID');
      if (values['token-file'] !== undefined && (!values['token-file'] || !scoped)) throw new Error('--token-file requires a nonempty path and --session');
      const chatStoreDir = resolveChatStoreDir(values['chat-store-dir'], scoped);
      const localMcpPath = resolveLocalMcpConfigPath(values, scoped);
      const localMcpConfig = localMcpPath ? await loadLocalMcpConfig(localMcpPath) : undefined;
      if (values.model === '' || values['claude-bin'] === '') throw new Error('--model and --claude-bin require a nonempty value');
      const explicit = values['claude-bin'] ?? (process.env.NIA_CLAUDE_BIN || process.env.CLAUDE_BIN);
      const claudeBin = explicit ? await findExecutable('claude', explicit) : undefined;
      let scopedTokenFile = values['token-file'] ?? (scoped ? process.env.NIA_MCP_TOKEN_FILE || undefined : undefined);
      if (scoped && !scopedTokenFile) {
        const injected = '/var/run/nia/mcp/token';
        try { await access(injected); scopedTokenFile = injected; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
      const credentials = scopedTokenFile ? undefined : await loadCredentials(configDir);
      const baseUrl = normalizeServerUrl(values.server ?? credentials?.serverUrl ?? process.env.NIA_TEAMS_URL ?? 'https://nia-teams.com');
      if (credentials && baseUrl !== normalizeServerUrl(credentials.serverUrl)) throw new Error('--server must match the saved pairing; pair with the new server first');
      const dir = await configDirectory(configDir, true);
      const tokenFile = scopedTokenFile ? resolve(scopedTokenFile) : join(dir, 'token');
      if (await bridgeDaemonPid(dir)) throw new Error('Nia Claude Code bridge is already running');
      const daemonArgs = normalizeLocalMcpArgs(normalizeChatStoreArgs(args, chatStoreDir), localMcpPath);
      if (!values.foreground && await maybeRespawnDaemon(['start', ...daemonArgs, '--foreground', '--daemon'], join(dir, 'bridge.log'))) return;
      await runBridgeDaemon(dir, async signal => {
        const refresher = credentials && new Ed25519TokenRefresher({ credentials, tokenFile, onError });
        const supervisor = new BridgeSupervisor({ baseUrl, tokenFile, sessionId: values.session?.toLowerCase(), chatStoreDir, localMcpConfig, onError,
          refreshToken: refresher ? () => refresher.refresh() : undefined,
          createAdapter: options => createClaudeAdapter(options, { stateDir: dir, credentials, onError, claudeBin,
            model: values.model, dangerouslySkipPermissions }),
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
    default: throw new Error('Unknown command; run nia-claude --help');
  }
}
