import { access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  BridgeSupervisor,
  Ed25519TokenRefresher,
  bridgeDaemonPid,
  chatStoreCliOptions,
  configDirectory,
  defaultConfigDir,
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
import { createDoubaoAdapter } from './adapter.js';
import { clientBranding } from './branding.js';
import { createDoubaoRuntime, type DoubaoPlatform } from './runner.js';

const PLATFORMS = new Set<DoubaoPlatform>(['auto', 'work', 'doubao', 'cli', 'headless']);
const RUNTIMES = new Set(['local', 'cloud']);

const usage = `Usage:
  nia-doubao connect [--server <url>] [--invite <url>] [--agent-name <name>] [--config-dir <dir>]
                     [--label <label>] [--no-browser] [--no-start] [--cwd <dir>] [--model <model>]
                     [--platform auto|work|doubao|cli|headless] [--runtime local|cloud]
                     [--require-approval] [--restart-app] [--doubao-bin <path>]
                     [--chat-store-dir <dir>] [--mcp-config <config.json>] [--daemon] [--log-file <path>]
  nia-doubao pair [--server <url>] [--config-dir <dir>] [--name <label>]
  nia-doubao start [--daemon] [--foreground] [--chat-store-dir <dir>] [--mcp-config <config.json>] [--cwd <dir>] [--config-dir <dir>]
                   [--model <model>] [--platform auto|work|doubao|cli|headless] [--runtime local|cloud]
                   [--require-approval] [--restart-app] [--doubao-bin <path>]
                   [--server <url>] [--session <id>] [--token-file <path>] [--log-file <path>]
  nia-doubao status [--config-dir <dir>]
  nia-doubao stop [--config-dir <dir>]

By default, nia-doubao start runs in the foreground (pass --daemon to detach), and nia-doubao connect
starts the background daemon after pairing (pass --no-start to skip starting).
Full-auto is the default; --full-auto is accepted for compatibility.
--require-approval uses Doubao runtime permissions (no TaskBar cards).`;

function requireNonEmpty(flag: string, value: string | undefined): string | undefined {
  if (value !== undefined && !value.trim()) throw new Error(`${flag} must not be empty`);
  return value;
}

function resolveDoubaoBinOption(explicit: string | undefined): string | undefined {
  return requireNonEmpty('--doubao-bin', explicit) ?? (process.env.DOUBAO_BIN?.trim() || undefined);
}

function resolveConfigDir(explicit?: string): string {
  return resolve(requireNonEmpty('--config-dir', explicit) ?? defaultConfigDir('nia-teams-doubao', 'NIA_DOUBAO_CONFIG_DIR'));
}

function validatePlatform(value?: string): DoubaoPlatform | undefined {
  if (value === undefined) return undefined;
  if (!PLATFORMS.has(value as DoubaoPlatform)) throw new Error('--platform must be auto, work, doubao, cli, or headless');
  return value as DoubaoPlatform;
}

function validateRuntime(value?: string): 'local' | 'cloud' | undefined {
  if (value === undefined) return undefined;
  if (!RUNTIMES.has(value)) throw new Error('--runtime must be local or cloud');
  return value as 'local' | 'cloud';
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
          'no-start': boolean,
          daemon: boolean,
          'log-file': string,
          cwd: string,
          model: string,
          platform: string,
          runtime: string,
          'require-approval': boolean,
          'full-auto': boolean,
          'restart-app': boolean,
          'doubao-bin': string,
          ...localMcpCliOptions,
          ...chatStoreCliOptions,
        },
      });
      if (values['require-approval'] && values['full-auto']) {
        throw new Error('--require-approval cannot be combined with --full-auto');
      }
      if (values['no-start'] && (values.daemon || values['log-file'] !== undefined)) {
        throw new Error('--no-start cannot be combined with --daemon or --log-file');
      }
      const fullAuto = !values['require-approval'];
      const configDir = resolveConfigDir(values['config-dir']);
      const selectedPlatform = validatePlatform(values.platform);
      const selectedRuntime = validateRuntime(values.runtime);
      const cwdOption = requireNonEmpty('--cwd', values.cwd);
      const model = requireNonEmpty('--model', values.model);
      const logFile = requireNonEmpty('--log-file', values['log-file']);
      const doubaoBin = resolveDoubaoBinOption(values['doubao-bin']);
      const cwd = resolve(cwdOption ?? process.cwd());
      const chatStoreDir = resolveChatStoreDir(values['chat-store-dir'], false);
      const localMcpPath = resolveLocalMcpConfigPath(values, false);
      if (localMcpPath && !values['no-start']) await loadLocalMcpConfig(localMcpPath);

      if (!values['no-start']) {
        await createDoubaoRuntime({
          cwd,
          model,
          fullAuto,
          doubaoBin,
          platform: selectedPlatform,
          runtime: selectedRuntime,
          restartApp: values['restart-app'],
        }).ready();
      }

      await runConnectCli({
        configDir,
        serverUrl: values.server ?? values['server-url'],
        groupLink: values.invite ?? values['group-link'],
        agentName: values['agent-name'],
        hostLabel: values.name ?? values.label,
        openBrowser: !values['no-browser'],
        hostPrefix: 'doubao',
        ...clientBranding,
      });

      if (!values['no-start']) {
        const startArgs = ['start', '--config-dir', configDir, '--cwd', cwd];
        if (model) startArgs.push('--model', model);
        if (selectedPlatform) startArgs.push('--platform', selectedPlatform);
        if (selectedRuntime) startArgs.push('--runtime', selectedRuntime);
        if (values['require-approval']) startArgs.push('--require-approval');
        if (values['restart-app']) startArgs.push('--restart-app');
        if (doubaoBin) startArgs.push('--doubao-bin', doubaoBin);
        if (chatStoreDir) startArgs.push('--chat-store-dir', chatStoreDir);
        if (localMcpPath) startArgs.push('--mcp-config', localMcpPath);
        if (logFile) startArgs.push('--log-file', logFile);
        startArgs.push('--foreground', '--daemon');
        await maybeRespawnDaemon(startArgs, resolve(configDir, 'bridge.log'));
      }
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
        },
      });
      const configDir = resolveConfigDir(values['config-dir']);
      await runPairingCli({
        configDir,
        serverUrl: values.server ?? values['server-url'],
        hostLabel: values.name,
        hostPrefix: 'doubao',
        cliCommandName: 'nia-doubao',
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
          session: string,
          'token-file': string,
          'config-dir': string,
          cwd: string,
          model: string,
          platform: string,
          runtime: string,
          'require-approval': boolean,
          'full-auto': boolean,
          'restart-app': boolean,
          'doubao-bin': string,
          ...localMcpCliOptions,
          ...chatStoreCliOptions,
        },
      });
      if (values['require-approval'] && values['full-auto']) {
        throw new Error('--require-approval cannot be combined with --full-auto');
      }
      const fullAuto = !values['require-approval'];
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
      const configDir = resolveConfigDir(values['config-dir']);
      const selectedPlatform = validatePlatform(values.platform);
      const selectedRuntime = validateRuntime(values.runtime);
      const cwdOption = requireNonEmpty('--cwd', values.cwd);
      const model = requireNonEmpty('--model', values.model);
      requireNonEmpty('--log-file', values['log-file']);
      const doubaoBin = resolveDoubaoBinOption(values['doubao-bin']);
      const cwd = resolve(cwdOption ?? process.cwd());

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
      const serverFlag = values.server ?? values['server-url'];
      const baseUrl = normalizeServerUrl(
        serverFlag ?? credentials?.serverUrl ?? process.env.NIA_TEAMS_URL ?? 'https://nia-teams.com',
      );
      if (credentials && baseUrl !== normalizeServerUrl(credentials.serverUrl)) {
        throw new Error('--server must match the saved pairing; pair with the new server first');
      }

      const dir = await configDirectory(configDir, true);
      const tokenFile = scopedTokenFile ? resolve(scopedTokenFile) : join(dir, 'token');
      if (await bridgeDaemonPid(dir)) throw new Error('Nia Doubao bridge is already running');

      const runtime = createDoubaoRuntime({
        cwd,
        model,
        fullAuto,
        doubaoBin,
        platform: selectedPlatform,
        runtime: selectedRuntime,
        restartApp: values['restart-app'],
      });
      await runtime.ready();

      const daemonArgs = normalizeLocalMcpArgs(
        normalizeChatStoreArgs(
          args.filter(arg => arg !== '--daemon'),
          chatStoreDir,
        ),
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
        const refresher = credentials && new Ed25519TokenRefresher({ credentials, tokenFile, onError });
        const supervisor = new BridgeSupervisor({
          baseUrl,
          tokenFile,
          sessionId: values.session?.toLowerCase(),
          chatStoreDir,
          localMcpConfig,
          cwd,
          capabilities: ['no-session-transcript'],
          onError,
          refreshToken: refresher ? () => refresher.refresh() : undefined,
          createAdapter: options =>
            createDoubaoAdapter(options, {
              stateDir: dir,
              runtime,
              model,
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
      throw new Error('Unknown command; run nia-doubao --help');
  }
}
