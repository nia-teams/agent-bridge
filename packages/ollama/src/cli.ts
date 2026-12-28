import { access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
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
import { createOllamaAdapter } from './adapter.js';
import { Conversation, DEFAULT_MODEL } from './conversation.js';
import { OllamaClient } from './ollama.js';

const usage = `nia-ollama connect [model options] [--group-link <url-or-token>] [--agent-name <name>] [--server <url>] [--mcp-config <config.json>] [--no-browser] [--no-start]
nia-ollama pair [--name <label>] [--server <url>]
nia-ollama start [model options] [--daemon] [--foreground] [--log-file <path>] [--chat-store-dir <dir>] [--mcp-config <config.json>]
                 [--server <url>] [--session <id>] [--token-file <path>]
nia-ollama status
nia-ollama stop
nia-ollama check [model options] [--prompt <text>]
nia-ollama chat [model options]

Model options: --host <url> --model <name> --system <text> --history <turns>
Pairing/daemon options: --config-dir <dir>
Local chat commands: /models, /model <name>, /reset, /quit`;

const safeTerminal = (text: string) => text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/gu, '');
const string = { type: 'string' } as const;
const boolean = { type: 'boolean' } as const;
const helpOption = { help: { type: 'boolean', short: 'h' } } as const;
const modelOptions = {
  host: string,
  model: string,
  system: string,
  history: string,
} as const;
const forwardOptions = ['host', 'model', 'system', 'history', 'log-file'] as const;

function resolveConfigDir(explicit?: string): string {
  if (explicit !== undefined && !explicit.trim()) {
    throw new Error('--config-dir must not be empty');
  }
  return resolve(explicit ?? defaultConfigDir('nia-teams-ollama', 'NIA_OLLAMA_CONFIG_DIR'));
}

function buildRuntime(values: { host?: string; model?: string; system?: string; history?: string }) {
  const client = new OllamaClient(values.host ?? process.env.OLLAMA_HOST);
  const model = values.model?.trim() ?? DEFAULT_MODEL;
  const history = values.history === undefined ? undefined : /^\d+$/u.test(values.history) ? Number(values.history) : NaN;
  const runtime = { model, system: values.system, history };
  const conversation = new Conversation(client, runtime); // Validate before pairing or spawning.
  return { client, model, runtime, conversation };
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  const [command, ...argv] = args;
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(usage);
    return;
  }
  const onError = (error: Error) => console.error(safeTerminal(formatError(error)));

  switch (command) {
    case 'status': {
      const { values } = parseArgs({ args: argv, options: { ...helpOption, 'config-dir': string } });
      if (values.help) { console.log(usage); return; }
      const configDir = resolveConfigDir(values['config-dir']);
      const pid = await bridgeDaemonPid(configDir);
      console.log(pid ? `Running (PID ${pid})` : 'Stopped');
      try {
        const credentials = await loadCredentials(configDir);
        console.log(safeTerminal(`Agent: ${credentials.agentName} (@${credentials.agentSlug})\nServer: ${credentials.serverUrl}\nConfig: ${configDir}`));
      } catch {
        // Unpaired or unreadable config directory; daemon status above is still accurate.
      }
      return;
    }

    case 'stop': {
      const { values } = parseArgs({ args: argv, options: { ...helpOption, 'config-dir': string } });
      if (values.help) { console.log(usage); return; }
      const configDir = resolveConfigDir(values['config-dir']);
      const pid = await stopBridgeDaemon(configDir);
      console.log(pid ? `Stopped daemon (pid ${pid}).` : 'No registered daemon is running.');
      return;
    }

    case 'pair': {
      const { values } = parseArgs({
        args: argv,
        options: { ...helpOption, 'config-dir': string, server: string, 'server-url': string, name: string },
      });
      if (values.help) { console.log(usage); return; }
      const configDir = resolveConfigDir(values['config-dir']);
      await runPairingCli({
        configDir,
        clientName: 'Ollama',
        hostPrefix: 'ollama',
        serverUrl: values.server ?? values['server-url'],
        hostLabel: values.name,
        cliCommandName: 'nia-ollama',
      });
      return;
    }

    case 'check': {
      const { values } = parseArgs({ args: argv, options: { ...helpOption, ...modelOptions, prompt: string } });
      if (values.help) { console.log(usage); return; }
      const { client, model, conversation } = buildRuntime(values);
      const models = await client.models();
      console.log(`Ollama: ${client.host}\nModels: ${models.join(', ') || '(none)'}`);
      requireModel(models, model);
      await conversation.reply(values.prompt ?? 'Reply with OK.', {
        commands: false,
        onDelta: delta => process.stdout.write(safeTerminal(delta)),
      });
      console.log();
      return;
    }

    case 'chat': {
      const { values } = parseArgs({ args: argv, options: { ...helpOption, ...modelOptions } });
      if (values.help) { console.log(usage); return; }
      const { conversation } = buildRuntime(values);
      await interactive(conversation);
      return;
    }

    case 'connect': {
      const { values } = parseArgs({
        args: argv,
        options: {
          ...helpOption,
          ...modelOptions,
          ...localMcpCliOptions,
          ...chatStoreCliOptions,
          'config-dir': string,
          server: string,
          'server-url': string,
          name: string,
          'log-file': string,
          invite: string,
          'group-link': string,
          'agent-name': string,
          'no-browser': boolean,
          'no-start': boolean,
        },
      });
      if (values.help) { console.log(usage); return; }
      const configDir = resolveConfigDir(values['config-dir']);
      const identity = {
        configDir,
        clientName: 'Ollama',
        hostPrefix: 'ollama',
        serverUrl: values.server ?? values['server-url'],
        hostLabel: values.name,
      };
      const groupLink = values['group-link'] ?? values.invite;
      if (values['no-start']) {
        await runConnectCli({
          ...identity,
          groupLink,
          agentName: values['agent-name'],
          openBrowser: !values['no-browser'],
        });
        return;
      }
      const { client, model } = buildRuntime(values);
      const chatStoreDir = resolveChatStoreDir(values['chat-store-dir'], false);
      const localMcpPath = resolveLocalMcpConfigPath(values, false);
      if (localMcpPath) await loadLocalMcpConfig(localMcpPath);
      requireModel(await client.models(), model);
      await runConnectCli({
        ...identity,
        groupLink,
        agentName: values['agent-name'],
        openBrowser: !values['no-browser'],
      });
      const forwarded = ['start', '--daemon', `--config-dir=${configDir}`];
      for (const key of forwardOptions) {
        const value = values[key];
        if (typeof value === 'string') forwarded.push(`--${key}=${value}`);
      }
      if (chatStoreDir) forwarded.push(`--chat-store-dir=${chatStoreDir}`);
      if (localMcpPath) forwarded.push(`--mcp-config=${localMcpPath}`);
      await maybeRespawnDaemon(forwarded, resolve(configDir, 'daemon.log'));
      return;
    }

    case 'start': {
      const { values } = parseArgs({
        args: argv,
        options: {
          ...helpOption,
          ...modelOptions,
          ...localMcpCliOptions,
          ...chatStoreCliOptions,
          'config-dir': string,
          server: string,
          'server-url': string,
          'log-file': string,
          daemon: boolean,
          foreground: boolean,
          session: string,
          'token-file': string,
        },
      });
      if (values.help) { console.log(usage); return; }
      const configDir = resolveConfigDir(values['config-dir']);
      const { client, runtime } = buildRuntime(values);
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
      const serverUrl = values.server ?? values['server-url'];
      const baseUrl = normalizeServerUrl(
        serverUrl ?? credentials?.serverUrl ?? process.env.NIA_TEAMS_URL ?? 'https://nia-teams.com',
      );
      if (credentials && baseUrl !== normalizeServerUrl(credentials.serverUrl)) {
        throw new Error('--server must match the saved pairing; pair with the new server first');
      }

      const dir = await configDirectory(configDir, true);
      const tokenFile = scopedTokenFile ? resolve(scopedTokenFile) : join(dir, 'token');
      if (await bridgeDaemonPid(dir)) {
        throw new Error('Bridge daemon is already running');
      }

      const daemonArgs = normalizeLocalMcpArgs(
        normalizeChatStoreArgs(
          argv.filter(arg => arg !== '--daemon'),
          chatStoreDir,
        ),
        localMcpPath,
      );
      const log = resolve(configDir, 'daemon.log');
      if (
        values.daemon &&
        !values.foreground &&
        (await maybeRespawnDaemon(['start', ...daemonArgs, '--foreground', '--daemon'], log))
      ) {
        return;
      }

      const conversations = new Map<string, Conversation>();
      await runBridgeDaemon(dir, async signal => {
        const refresher = credentials && new Ed25519TokenRefresher({ credentials, tokenFile, onError });
        const supervisor = new BridgeSupervisor({
          baseUrl,
          tokenFile,
          sessionId: values.session?.toLowerCase(),
          chatStoreDir,
          localMcpConfig,
          capabilities: ['no-session-transcript'],
          onError,
          refreshToken: refresher ? () => refresher.refresh() : undefined,
          createAdapter: adapterOptions =>
            createOllamaAdapter(adapterOptions, {
              client,
              ...runtime,
              credentials,
              conversations,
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
      throw new Error(`Unknown command: ${safeTerminal(command)}. See nia-ollama --help.`);
  }
}

function requireModel(models: string[], model: string): void {
  if (!models.includes(model) && !models.includes(`${model}:latest`)) {
    throw new Error(`Model ${safeTerminal(model)} is not installed; pull it on the Ollama host or select a listed model`);
  }
}

async function interactive(chat: Conversation): Promise<void> {
  const terminal = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const reader = createInterface({ input: process.stdin, output: process.stdout, terminal, prompt: 'ollama> ', crlfDelay: Infinity });
  const lifetime = new AbortController();
  const interrupt = () => { lifetime.abort(); reader.close(); process.exitCode = 130; };
  process.once('SIGINT', interrupt);
  reader.once('SIGINT', interrupt);
  if (terminal) reader.prompt();
  try {
    for await (const line of reader) {
      if (lifetime.signal.aborted || line.trim() === '/quit') break;
      if (line.trim()) {
        let streamed = false;
        try {
          const reply = await chat.reply(line, {
            signal: lifetime.signal,
            onDelta: delta => { streamed = true; process.stdout.write(safeTerminal(delta)); },
          });
          console.log(streamed ? '' : safeTerminal(reply));
        } catch (error) {
          if (streamed) console.log();
          if (!lifetime.signal.aborted) console.error(safeTerminal(formatError(error)));
        }
      }
      if (terminal && !lifetime.signal.aborted) reader.prompt();
    }
  } finally {
    reader.close();
    process.removeListener('SIGINT', interrupt);
  }
}
