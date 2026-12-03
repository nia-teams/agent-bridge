import { runConnectCli, connectDaemonArgs, findExecutable, formatError } from '@nia-teams/agent-bridge-core';
import { chatStoreCliOptions, maybeRespawnDaemon } from '@nia-teams/agent-bridge-core';
import { clientBranding } from './branding.js';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { BridgeClient, defaultConfigDir, loadCredentials, runPairingCli } from '@nia-teams/agent-bridge-core';
import { CodexHost } from './host.js';
export async function main(args = process.argv.slice(2)): Promise<void> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    ...chatStoreCliOptions,
    'group-link': { type: 'string' }, 'agent-name': { type: 'string' }, 'no-browser': { type: 'boolean' }, 'no-start': { type: 'boolean' },
    daemon: { type: 'boolean' }, 'log-file': { type: 'string' },
    'server-url': { type: 'string' }, 'config-dir': { type: 'string' }, name: { type: 'string' }, label: { type: 'string' }, cwd: { type: 'string' }, model: { type: 'string' }, sandbox: { type: 'string' }, 'require-approval': { type: 'boolean' }, 'full-auto': { type: 'boolean' }, 'bypass-approvals': { type: 'boolean' }, 'codex-bin': { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values['require-approval'] && (values['full-auto'] || values['bypass-approvals'])) throw new Error('--require-approval cannot be combined with --full-auto or --bypass-approvals');
  const fullAuto = !values['require-approval'];
  if (values.help || positionals.length === 0) {
    console.log('nia-codex connect [--group-link <url-or-token>] [--agent-name <name>] [--server-url <origin>] [--config-dir <dir>] [--label <label>] [--no-browser] [--no-start] [--cwd <dir>] [--require-approval] [--daemon] [--log-file <path>]\nnia-codex pair [--server-url <url>] [--config-dir <dir>] [--name <label>]\nnia-codex start [--chat-store-dir <dir>] [--daemon] [--log-file <path>] [--config-dir <dir>] [--cwd <dir>] [--model <model>] [--sandbox <read-only|workspace-write|danger-full-access>] [--require-approval] [--codex-bin <path>]\nnia-codex status [--config-dir <dir>]\nFull-auto is the default; --full-auto and --bypass-approvals are accepted for compatibility.'); return;
  }
  if (positionals.length !== 1) throw new Error('Expected one command');
  const configDir = resolve(values['config-dir'] ?? defaultConfigDir('nia-teams-codex', 'NIA_CODEX_CONFIG_DIR'));
  if (positionals[0] === 'connect') {
    if (!values['no-start']) {
      const binary = values['codex-bin'] ?? process.env.CODEX_BIN ?? 'codex';
      await findExecutable(binary, /[/\\]/.test(binary) ? binary : undefined);
      if (values.sandbox && !['read-only', 'workspace-write', 'danger-full-access'].includes(values.sandbox)) throw new Error('Invalid sandbox mode');
    }
    await runConnectCli({ configDir, hostPrefix: 'codex', ...clientBranding,
      groupLink: values['group-link'], agentName: values['agent-name'] ?? 'Codex',
      serverUrl: values['server-url'], hostLabel: values.name ?? values.label, openBrowser: !values['no-browser'] });
    if (!values['no-start']) await maybeRespawnDaemon(connectDaemonArgs({ ...values, 'config-dir': configDir }), resolve(configDir, 'daemon.log'));
    return;
  }
  if (positionals[0] === 'pair') {
    await runPairingCli({ configDir, hostPrefix: 'codex', ...clientBranding, cliCommandName: 'nia-codex', serverUrl: values['server-url'], hostLabel: values.name }); return;
  }
  if (positionals[0] === 'status') {
    const c = await loadCredentials(configDir);
    console.log(`Agent: ${c.agentName} (@${c.agentSlug})\nServer: ${c.serverUrl}\nTeam: ${c.teamId}\nConfig: ${configDir}`); return;
  }
  if (positionals[0] !== 'start') throw new Error('Unknown command: use connect, pair, start, or status');
  if (await maybeRespawnDaemon(args, resolve(configDir, 'daemon.log'))) return;
  if (values.sandbox && !['read-only', 'workspace-write', 'danger-full-access'].includes(values.sandbox)) throw new Error('Invalid sandbox mode');
  const onError = (error: unknown) => console.error(formatError(error));
  const bridge = new BridgeClient(await loadCredentials(configDir), { ...clientBranding, onError, chatStoreDir: values['chat-store-dir'] });
  const host = new CodexHost(bridge, { configDir, cwd: resolve(values.cwd ?? process.cwd()), model: values.model, sandbox: values.sandbox as 'read-only' | 'workspace-write' | 'danger-full-access' | undefined, fullAuto, codexBin: values['codex-bin'], onError });
  const stop = async () => { bridge.close(); await host.close(); };
  process.once('SIGINT', () => { void stop().catch(onError); }); process.once('SIGTERM', () => { void stop().catch(onError); });
  try { await host.start(); await bridge.start(); }
  catch (error) { await stop(); throw error; }
}
