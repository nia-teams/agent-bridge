import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import {
  defaultConfigDir, formatError, loadCredentials, maybeRespawnDaemon, runBridgeDaemon,
  runConnectCli, runPairingCli, stopSessionDaemon,
} from '@nia-teams/agent-bridge-core';
import { Conversation, DEFAULT_MODEL } from './conversation.js';
import { OllamaClient } from './ollama.js';
import { createOllamaHost } from './runner.js';

const usage = `nia-ollama connect [model options] [--group-link <url-or-token>] [--agent-name <name>] [--no-browser] [--no-start]
nia-ollama pair [--name <label>] [--server-url <origin>]
nia-ollama start [model options] [--daemon] [--log-file <path>]
nia-ollama status
nia-ollama stop
nia-ollama check [model options] [--prompt <text>]
nia-ollama chat [model options]

Model options: --host <url> --model <name> --system <text> --history <turns>
Pairing/daemon options: --config-dir <dir>
Local chat commands: /models, /model <name>, /reset, /quit`;

const safeTerminal = (text: string) => text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/gu, '');
const modelOptions = {
  host: { type: 'string' }, model: { type: 'string' }, system: { type: 'string' }, history: { type: 'string' },
} as const;
const commandNames = new Set(['status', 'stop', 'pair', 'connect', 'start', 'check', 'chat']);
const forwardOptions = ['host', 'model', 'system', 'history', 'log-file'] as const;

export async function main(args = process.argv.slice(2)): Promise<void> {
  const [command, ...argv] = args;
  if (!command || command === 'help' || command === '--help' || command === '-h') { console.log(usage); return; }
  if (!commandNames.has(command)) throw new Error(`Unknown command: ${safeTerminal(command)}. See nia-ollama --help.`);
  const { values } = parseArgs({ args: argv, options: {
    ...modelOptions, help: { type: 'boolean', short: 'h' }, 'config-dir': { type: 'string' },
    'server-url': { type: 'string' }, name: { type: 'string' }, 'log-file': { type: 'string' },
    'group-link': { type: 'string' }, 'agent-name': { type: 'string' },
    'no-browser': { type: 'boolean' }, 'no-start': { type: 'boolean' },
    daemon: { type: 'boolean' }, prompt: { type: 'string' },
  } });
  if (values.help) { console.log(usage); return; }
  const configDir = resolve(values['config-dir'] ?? defaultConfigDir('nia-teams-ollama', 'NIA_OLLAMA_CONFIG_DIR'));
  const identity = { configDir, clientName: 'Ollama', hostPrefix: 'ollama', serverUrl: values['server-url'], hostLabel: values.name };
  switch (command) {
    case 'status': {
      const credentials = await loadCredentials(configDir);
      console.log(safeTerminal(`Agent: ${credentials.agentName} (@${credentials.agentSlug})\nServer: ${credentials.serverUrl}\nConfig: ${configDir}`));
      return;
    }
    case 'stop': {
      const pid = await stopSessionDaemon(configDir);
      console.log(pid ? `Stopped daemon (pid ${pid}).` : 'No registered daemon is running.');
      return;
    }
    case 'pair':
      await runPairingCli({ ...identity, cliCommandName: 'nia-ollama' });
      return;
  }
  if (command === 'connect' && values['no-start']) {
    await runConnectCli({ ...identity, groupLink: values['group-link'], agentName: values['agent-name'], openBrowser: !values['no-browser'] });
    return;
  }
  const client = new OllamaClient(values.host ?? process.env.OLLAMA_HOST);
  const model = values.model?.trim() ?? DEFAULT_MODEL;
  const history = values.history === undefined ? undefined : /^\d+$/u.test(values.history) ? Number(values.history) : NaN;
  const runtime = { model, system: values.system, history };
  const conversation = new Conversation(client, runtime); // Validate before pairing or spawning.
  const log = resolve(configDir, 'daemon.log');
  switch (command) {
    case 'check': {
      const models = await client.models();
      console.log(`Ollama: ${client.host}\nModels: ${models.join(', ') || '(none)'}`);
      requireModel(models, model);
      await conversation.reply(values.prompt ?? 'Reply with OK.', { commands: false, onDelta: delta => process.stdout.write(safeTerminal(delta)) });
      console.log();
      return;
    }
    case 'chat':
      await interactive(conversation);
      return;
    case 'connect': {
      requireModel(await client.models(), model);
      await runConnectCli({ ...identity, groupLink: values['group-link'], agentName: values['agent-name'], openBrowser: !values['no-browser'] });
      const forwarded = ['start', '--daemon', `--config-dir=${configDir}`];
      for (const key of forwardOptions) {
        const value = values[key];
        if (typeof value === 'string') forwarded.push(`--${key}=${value}`);
      }
      await maybeRespawnDaemon(forwarded, log);
      return;
    }
    case 'start':
      await loadCredentials(configDir);
      if (await maybeRespawnDaemon(values.daemon ? argv : [], log)) return;
      await runBridgeDaemon(identity, (bridge, onError) => createOllamaHost(bridge, client, { ...runtime, configDir, onError }));
      return;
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
          const reply = await chat.reply(line, { signal: lifetime.signal, onDelta: delta => { streamed = true; process.stdout.write(safeTerminal(delta)); } });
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
