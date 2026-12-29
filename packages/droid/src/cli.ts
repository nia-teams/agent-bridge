import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  BridgeSupervisor,
  Ed25519TokenRefresher,
  bridgeDaemonPid,
  configDirectory,
  formatError,
  loadCredentials,
  loadLocalMcpConfig,
  localMcpCliOptions,
  maybeRespawnDaemon,
  normalizeLocalMcpArgs,
  normalizeServerUrl,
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
  nia-droid start [--foreground] [--mcp-config <config.json>] [--server <url>]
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
          foreground: boolean,
          cwd: string,
          model: string,
          effort: string,
          autonomy: string,
          'require-approval': boolean,
          'droid-bin': string,
          ...localMcpCliOptions,
        },
      });
      const localMcpPath = resolveLocalMcpConfigPath(values, false);
      const localMcpConfig = localMcpPath ? await loadLocalMcpConfig(localMcpPath) : undefined;
      if (values['droid-bin'] === '') throw new Error('--droid-bin requires a nonempty value');
      if (values.cwd === '') throw new Error('--cwd requires a nonempty path');
      const fullAuto = !values['require-approval'];
      const cwd = resolve(values.cwd ?? process.cwd());
      validateDroidOptions({ cwd, model: values.model, effort: values.effort, autonomy: values.autonomy, fullAuto });
      const droidBin = await resolveDroidBinary(values['droid-bin']);

      const credentials = await loadCredentials(configDir);
      const baseUrl = normalizeServerUrl(values.server ?? credentials.serverUrl);
      if (baseUrl !== normalizeServerUrl(credentials.serverUrl)) {
        throw new Error('--server must match the saved pairing; pair with the new server first');
      }
      const dir = await configDirectory(configDir, true);
      const tokenFile = join(dir, 'token');
      if (await bridgeDaemonPid(dir)) throw new Error('Nia Factory Droid bridge is already running');
      const daemonArgs = normalizeLocalMcpArgs(args, localMcpPath);
      if (!values.foreground && await maybeRespawnDaemon(['start', ...daemonArgs, '--foreground', '--daemon'], join(dir, 'bridge.log'))) return;

      await runBridgeDaemon(dir, async signal => {
        const refresher = new Ed25519TokenRefresher({ credentials, tokenFile, onError });
        const supervisor = new BridgeSupervisor({
          baseUrl,
          tokenFile,
          localMcpConfig,
          cwd,
          onError,
          refreshToken: () => refresher.refresh(),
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
          void refresher.close().catch(onError);
        };
        signal.addEventListener('abort', stop, { once: true });
        try {
          if (!signal.aborted) await refresher.start();
          if (!signal.aborted) await supervisor.start();
        } catch (error) {
          if (!signal.aborted) throw error;
        } finally {
          signal.removeEventListener('abort', stop);
          await Promise.all([supervisor.close(), refresher.close()]);
        }
      });
      return;
    }
    default:
      throw new Error('Unknown command; run nia-droid --help');
  }
}
