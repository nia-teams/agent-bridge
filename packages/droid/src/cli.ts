import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  BridgeSupervisor,
  Ed25519TokenRefresher,
  bridgeDaemonPid,
  chatStoreCliOptions,
  configDirectory,
  formatError,
  isBridgeSessionId,
  loadCredentials,
  loadLocalMcpConfig,
  localMcpCliOptions,
  maybeRespawnDaemon,
  normalizeChatStoreArgs,
  normalizeLocalMcpArgs,
  normalizeServerUrl,
  resolveChatStoreDir,
  resolveLocalMcpConfigPath,
  runBridgeDaemon,
  runConnectCli,
  runPairingCli,
  stopBridgeDaemon,
} from '@nia-teams/agent-bridge-core';
import { createDroidAdapter, resolveDroidBinary, validateDroidOptions } from './adapter.js';
import { clientBranding } from './branding.js';

const usage = `Usage:
  nia-droid connect [--server <url>] [--invite <url>] [--agent-name <name>]
  nia-droid pair [--server <url>]
  nia-droid start [--foreground] [--chat-store-dir <path>] [--mcp-config <config.json>] [--session <id>] [--token-file <path>] [--server <url>]
                  [--cwd <dir>] [--model <model>] [--effort <level>] [--autonomy <off|low|medium|high>]
                  [--require-approval] [--droid-bin <path>]
  nia-droid status
  nia-droid stop

By default, Factory Droid runs in full-auto mode (autonomy=high when --autonomy is omitted)
and auto-allows nia MCP tools. Pass --require-approval to route non-nia tool permissions to
signed Nia Teams TaskBar cards (5-minute timeout). AskUser questions also use signed cards.

Droid executable override: --droid-bin, NIA_DROID_BIN, or DROID_BIN.`;

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const [command, ...args] = argv;
  if (!command || command === '--help' || command === '-h' || args.includes('--help') || args.includes('-h')) {
    console.log(usage);
    return;
  }
  const configDir = resolve(process.env.NIA_DROID_CONFIG_DIR || join(homedir(), '.nia-droid'));
  const string = { type: 'string' } as const;
  const boolean = { type: 'boolean' } as const;
  const onError = (error: Error) => console.error(formatError(error));

  switch (command) {
    case 'connect': {
      const { values } = parseArgs({ args, options: { server: string, invite: string, 'agent-name': string } });
      await runConnectCli({
        configDir,
        serverUrl: values.server,
        groupLink: values.invite,
        agentName: values['agent-name'],
        hostPrefix: 'droid',
        ...clientBranding,
      });
      return;
    }
    case 'pair': {
      const { values } = parseArgs({ args, options: { server: string } });
      await runPairingCli({
        configDir,
        serverUrl: values.server,
        hostPrefix: 'droid',
        cliCommandName: 'nia-droid',
        ...clientBranding,
      });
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
      const { values } = parseArgs({
        args,
        options: {
          server: string,
          session: string,
          'token-file': string,
          foreground: boolean,
          cwd: string,
          model: string,
          effort: string,
          autonomy: string,
          'require-approval': boolean,
          'droid-bin': string,
          ...localMcpCliOptions,
          ...chatStoreCliOptions,
        },
      });
      const scoped = values.session !== undefined;
      if (scoped && !isBridgeSessionId(values.session)) {
        throw new Error('--session must be a 24-character hex session ID');
      }
      if (values['token-file'] !== undefined && (!values['token-file'] || !scoped)) {
        throw new Error('--token-file requires a nonempty path and --session');
      }
      const chatStoreDir = resolveChatStoreDir(values['chat-store-dir'], scoped);
      const localMcpPath = resolveLocalMcpConfigPath(values, scoped);
      const localMcpConfig = localMcpPath ? await loadLocalMcpConfig(localMcpPath) : undefined;
      if (values['droid-bin'] === '') throw new Error('--droid-bin requires a nonempty value');
      if (values.cwd === '') throw new Error('--cwd requires a nonempty path');
      const fullAuto = !values['require-approval'];
      const cwd = resolve(values.cwd ?? process.cwd());
      validateDroidOptions({ cwd, model: values.model, effort: values.effort, autonomy: values.autonomy, fullAuto });
      const droidBin = await resolveDroidBinary(values['droid-bin']);

      let scopedTokenFile = values['token-file'] ?? (scoped ? process.env.NIA_MCP_TOKEN_FILE || undefined : undefined);
      if (scoped && !scopedTokenFile) {
        const injected = '/var/run/nia/mcp/token';
        try {
          await access(injected);
          scopedTokenFile = injected;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      const credentials = scopedTokenFile ? undefined : await loadCredentials(configDir);
      const baseUrl = normalizeServerUrl(values.server ?? credentials?.serverUrl ?? process.env.NIA_TEAMS_URL ?? 'https://nia-teams.com');
      if (credentials && baseUrl !== normalizeServerUrl(credentials.serverUrl)) {
        throw new Error('--server must match the saved pairing; pair with the new server first');
      }
      const dir = await configDirectory(configDir, true);
      const tokenFile = scopedTokenFile ? resolve(scopedTokenFile) : join(dir, 'token');
      if (await bridgeDaemonPid(dir)) throw new Error('Nia Factory Droid bridge is already running');
      const daemonArgs = normalizeLocalMcpArgs(normalizeChatStoreArgs(args, chatStoreDir), localMcpPath);
      if (!values.foreground && await maybeRespawnDaemon(['start', ...daemonArgs, '--foreground', '--daemon'], join(dir, 'bridge.log'))) return;

      await runBridgeDaemon(dir, async signal => {
        const refresher = credentials && new Ed25519TokenRefresher({ credentials, tokenFile, onError });
        const supervisor = new BridgeSupervisor({
          baseUrl,
          tokenFile,
          sessionId: values.session?.toLowerCase(),
          chatStoreDir,
          localMcpConfig,
          cwd,
          onError,
          refreshToken: refresher ? () => refresher.refresh() : undefined,
          createAdapter: options => createDroidAdapter(options, {
            stateDir: dir,
            cwd,
            droidBin,
            model: values.model,
            effort: values.effort,
            autonomy: values.autonomy,
            fullAuto,
            credentials,
            onError,
          }),
        });
        const stop = () => {
          void supervisor.close().catch(onError);
          void refresher?.close().catch(onError);
        };
        signal.addEventListener('abort', stop, { once: true });
        try {
          if (!signal.aborted) await refresher?.start();
          if (!signal.aborted) await supervisor.start();
        } catch (error) {
          if (!signal.aborted) throw error;
        } finally {
          signal.removeEventListener('abort', stop);
          await Promise.all([supervisor.close(), refresher?.close()]);
        }
      });
      return;
    }
    default:
      throw new Error('Unknown command; run nia-droid --help');
  }
}
