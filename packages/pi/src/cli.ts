import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  BridgeSupervisor,
  Ed25519TokenRefresher,
  bridgeDaemonPid,
  configDirectory,
  defaultConfigDir,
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
import { createPiAdapter, resolvePiBinary, validatePiOptions } from './adapter.js';
import { clientBranding } from './branding.js';

const usage = `Usage:
  nia-pi connect [--server <url>] [--invite <url>] [--agent-name <name>] [--config-dir <dir>] [--no-browser]
  nia-pi pair [--server <url>] [--name <label>] [--config-dir <dir>]
  nia-pi start [--daemon] [--foreground] [--mcp-config <config.json>] [--cwd <dir>] [--config-dir <dir>]
               [--pi-bin <path>] [--provider <provider>] [--model <model>] [--thinking <level>]
               [--server <url>] [--log-file <path>]
  nia-pi status [--config-dir <dir>]
  nia-pi stop [--config-dir <dir>]

By default, nia-pi start runs in the foreground (suitable for launchd/systemd).
Pass --daemon to detach into the background.`;

function resolveConfigDir(explicit?: string): string {
  if (explicit !== undefined && !explicit.trim()) throw new Error('--config-dir must not be empty');
  return resolve(explicit ?? defaultConfigDir('nia-teams-pi', 'NIA_PI_CONFIG_DIR'));
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const [command, ...args] = argv;
  if (!command || command === '--help' || command === '-h' || args.includes('--help') || args.includes('-h')) {
    console.log(usage);
    return;
  }
  const string = { type: 'string' } as const;
  const boolean = { type: 'boolean' } as const;
  const onError = (error: Error) => console.error(formatError(error));

  switch (command) {
    case 'connect': {
      const { values } = parseArgs({
        args,
        options: {
          server: string,
          'server-url': string,
          invite: string,
          'group-link': string,
          'agent-name': string,
          'config-dir': string,
          name: string,
          label: string,
          'no-browser': boolean,
          'pi-bin': string,
        },
      });
      const configDir = resolveConfigDir(values['config-dir']);
      await resolvePiBinary(values['pi-bin']);
      await runConnectCli({
        configDir,
        serverUrl: values.server ?? values['server-url'],
        groupLink: values.invite ?? values['group-link'],
        agentName: values['agent-name'],
        hostLabel: values.name ?? values.label,
        openBrowser: !values['no-browser'],
        hostPrefix: 'pi',
        ...clientBranding,
      });
      return;
    }

    case 'pair': {
      const { values } = parseArgs({
        args,
        options: {
          server: string,
          'server-url': string,
          'config-dir': string,
          name: string,
          'pi-bin': string,
        },
      });
      const configDir = resolveConfigDir(values['config-dir']);
      await resolvePiBinary(values['pi-bin']);
      await runPairingCli({
        configDir,
        serverUrl: values.server ?? values['server-url'],
        hostLabel: values.name,
        hostPrefix: 'pi',
        cliCommandName: 'nia-pi',
        ...clientBranding,
      });
      return;
    }

    case 'status': {
      const { values } = parseArgs({
        args,
        options: { 'config-dir': string },
      });
      const configDir = resolveConfigDir(values['config-dir']);
      const pid = await bridgeDaemonPid(configDir);
      console.log(pid ? `Running (PID ${pid})` : 'Stopped');
      try {
        const credentials = await loadCredentials(configDir);
        console.log(`Agent: ${credentials.agentName} (@${credentials.agentSlug})\nServer: ${credentials.serverUrl}\nConfig: ${configDir}`);
      } catch {
        // Unpaired or unreadable config directory; daemon status above is still accurate.
      }
      return;
    }

    case 'stop': {
      const { values } = parseArgs({
        args,
        options: { 'config-dir': string },
      });
      const configDir = resolveConfigDir(values['config-dir']);
      const pid = await stopBridgeDaemon(configDir);
      console.log(pid ? `Stopped (PID ${pid})` : 'Stopped');
      return;
    }

    case 'start': {
      const { values } = parseArgs({
        args,
        options: {
          server: string,
          'server-url': string,
          foreground: boolean,
          daemon: boolean,
          'log-file': string,
          'config-dir': string,
          cwd: string,
          'pi-bin': string,
          provider: string,
          model: string,
          thinking: string,
          ...localMcpCliOptions,
        },
      });

      const localMcpPath = resolveLocalMcpConfigPath(values, false);
      const localMcpConfig = localMcpPath ? await loadLocalMcpConfig(localMcpPath) : undefined;
      const configDir = resolveConfigDir(values['config-dir']);
      const cwd = resolve(values.cwd ?? process.cwd());
      const piOptions = {
        cwd: values.cwd !== undefined ? values.cwd : cwd,
        model: values.model,
        provider: values.provider,
        thinking: values.thinking,
        piBin: values['pi-bin'],
      };
      validatePiOptions(piOptions);
      const binary = await resolvePiBinary(values['pi-bin']);

      const credentials = await loadCredentials(configDir);
      const serverFlag = values.server ?? values['server-url'];
      const baseUrl = normalizeServerUrl(serverFlag ?? credentials.serverUrl);
      if (baseUrl !== normalizeServerUrl(credentials.serverUrl)) {
        throw new Error('--server must match the saved pairing; pair with the new server first');
      }

      const dir = await configDirectory(configDir, true);
      const tokenFile = join(dir, 'token');
      if (await bridgeDaemonPid(dir)) throw new Error('Nia Pi bridge is already running');

      const daemonArgs = normalizeLocalMcpArgs(
        args.filter(arg => arg !== '--daemon'),
        localMcpPath,
      );
      if (
        values.daemon &&
        !values.foreground &&
        (await maybeRespawnDaemon(['start', ...daemonArgs, '--foreground', '--daemon'], join(dir, 'bridge.log')))
      ) {
        return;
      }

      await runBridgeDaemon(dir, async signal => {
        const refresher = new Ed25519TokenRefresher({ credentials, tokenFile, onError });
        const supervisor = new BridgeSupervisor({
          baseUrl,
          tokenFile,
          localMcpConfig,
          cwd,
          onError,
          refreshToken: () => refresher.refresh(),
          createAdapter: options =>
            createPiAdapter(options, {
              binary,
              stateDir: dir,
              cwd,
              model: values.model,
              provider: values.provider,
              thinking: values.thinking,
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
      throw new Error('Unknown command; run nia-pi --help');
  }
}
