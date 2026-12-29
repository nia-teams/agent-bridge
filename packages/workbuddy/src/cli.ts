import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  BridgeSupervisor, Ed25519TokenRefresher, bridgeDaemonPid, configDirectory, defaultConfigDir,
  formatError, loadCredentials, loadLocalMcpConfig, localMcpCliOptions, maybeRespawnDaemon,
  normalizeLocalMcpArgs, normalizeServerUrl, resolveLocalMcpConfigPath,
  runBridgeDaemon, runConnectCli, runPairingCli, stopBridgeDaemon,
} from '@nia-teams/agent-bridge-core';
import { createWorkBuddyAdapter } from './adapter.js';
import { clientBranding } from './branding.js';
import { preflightWorkBuddyEnvironment, resolveCodeBuddyBinary, resolveWorkBuddyModel } from './environment.js';

const usage = `Usage:
  nia-workbuddy connect [--server <url>] [--invite <url>] [--agent-name <name>] [--config-dir <dir>] [--no-browser]
  nia-workbuddy pair [--server <url>] [--name <label>] [--config-dir <dir>]
  nia-workbuddy start [--foreground] [--mcp-config <config.json>] [--server <url>]
                      [--config-dir <dir>] [--cwd <dir>] [--model <model>] [--codebuddy-bin <path>] [--require-approval]
  nia-workbuddy status [--config-dir <dir>]
  nia-workbuddy stop [--config-dir <dir>]

Starting WorkBuddy requires a concrete model ID via --model or CODEBUDDY_MODEL
(auto routing aliases are rejected to avoid MCP tool loops under large context).

By default, nia-workbuddy runs in full-auto mode (AskUserQuestion and Nia platform
confirmations still route to signed Nia Teams TaskBar cards with a 5-minute timeout).
Pass --require-approval to require TaskBar approval cards for native tools as well.

CodeBuddy executable override: --codebuddy-bin, NIA_WORKBUDDY_BIN, or CODEBUDDY_BIN.
Without an override, the bridge discovers the desktop WorkBuddy bundle automatically.`;

function resolveConfigDir(explicit?: string): string {
  if (explicit !== undefined && !explicit.trim()) throw new Error('--config-dir must not be empty');
  return resolve(explicit ?? defaultConfigDir('nia-teams-workbuddy', 'NIA_WORKBUDDY_CONFIG_DIR'));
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
          invite: string,
          'agent-name': string,
          'config-dir': string,
          name: string,
          'no-browser': boolean,
        },
      });
      const configDir = resolveConfigDir(values['config-dir']);
      await runConnectCli({
        configDir,
        serverUrl: values.server,
        groupLink: values.invite,
        agentName: values['agent-name'],
        hostLabel: values.name,
        openBrowser: !values['no-browser'],
        hostPrefix: 'workbuddy',
        ...clientBranding,
      });
      return;
    }

    case 'pair': {
      const { values } = parseArgs({
        args,
        options: {
          server: string,
          'config-dir': string,
          name: string,
        },
      });
      const configDir = resolveConfigDir(values['config-dir']);
      await runPairingCli({
        configDir,
        serverUrl: values.server,
        hostLabel: values.name,
        hostPrefix: 'workbuddy',
        cliCommandName: 'nia-workbuddy',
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
          foreground: boolean,
          'config-dir': string,
          cwd: string,
          model: string,
          'codebuddy-bin': string,
          'require-approval': boolean,
          ...localMcpCliOptions,
        },
      });
      if (values.model === '' || values['codebuddy-bin'] === '') {
        throw new Error('--model and --codebuddy-bin require a nonempty value');
      }
      if (values.cwd !== undefined && !values.cwd.trim()) {
        throw new Error('--cwd must not be empty');
      }
      const localMcpPath = resolveLocalMcpConfigPath(values, false);
      const localMcpConfig = localMcpPath ? await loadLocalMcpConfig(localMcpPath) : undefined;
      const configDir = resolveConfigDir(values['config-dir']);
      const cwd = resolve(values.cwd ?? process.cwd());
      const fullAuto = !values['require-approval'];

      const model = resolveWorkBuddyModel(values.model);
      const codebuddyBin = await resolveCodeBuddyBinary(values['codebuddy-bin']);
      await preflightWorkBuddyEnvironment(codebuddyBin);

      const credentials = await loadCredentials(configDir);
      const baseUrl = normalizeServerUrl(values.server ?? credentials.serverUrl);
      if (baseUrl !== normalizeServerUrl(credentials.serverUrl)) {
        throw new Error('--server must match the saved pairing; pair with the new server first');
      }

      const dir = await configDirectory(configDir, true);
      const tokenFile = join(dir, 'token');
      if (await bridgeDaemonPid(dir)) throw new Error('Nia WorkBuddy bridge is already running');

      const daemonArgs = normalizeLocalMcpArgs(args, localMcpPath);
      if (!values.foreground && await maybeRespawnDaemon(['start', ...daemonArgs, '--foreground', '--daemon'], join(dir, 'bridge.log'))) {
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
          createAdapter: options => createWorkBuddyAdapter(options, {
            stateDir: dir,
            cwd,
            codebuddyBin,
            model,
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
      throw new Error('Unknown command; run nia-workbuddy --help');
  }
}
