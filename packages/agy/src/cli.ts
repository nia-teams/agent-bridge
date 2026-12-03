import { runConnectCli, connectDaemonArgs } from '@nia-teams/agent-bridge-core';
import { chatStoreCliOptions, maybeRespawnDaemon } from '@nia-teams/agent-bridge-core';
import { clientBranding } from './branding.js';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { defaultConfigDir, loadCredentials, runPairingCli, runBridgeDaemon } from '@nia-teams/agent-bridge-core';
import { AgyHost, resolveAgyBinary, type AgyMode } from './host.js';
export async function main(args = process.argv.slice(2)): Promise<void> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    ...chatStoreCliOptions,
    'group-link': { type: 'string' }, 'agent-name': { type: 'string' }, 'no-browser': { type: 'boolean' }, 'no-start': { type: 'boolean' },
    daemon: { type: 'boolean' }, 'log-file': { type: 'string' },
    'server-url': { type: 'string' }, 'config-dir': { type: 'string' }, name: { type: 'string' }, label: { type: 'string' }, 'timeout-ms': { type: 'string' },
    cwd: { type: 'string' }, model: { type: 'string' }, mode: { type: 'string' }, sandbox: { type: 'boolean' }, 'require-approval': { type: 'boolean' }, 'full-auto': { type: 'boolean' },
    'bypass-approvals': { type: 'boolean' }, 'agy-bin': { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values['require-approval'] && (values['full-auto'] || values['bypass-approvals'])) throw new Error('--require-approval cannot be combined with --full-auto or --bypass-approvals');
  const fullAuto = !values['require-approval'];
  if (values.help || !positionals.length) { console.log('nia-agy connect [--group-link <url-or-token>] [--agent-name <name>] [--server-url <origin>] [--config-dir <dir>] [--label <label>] [--no-browser] [--no-start] [--cwd <dir>] [--require-approval] [--daemon] [--log-file <path>]\nnia-agy pair [--server-url <origin>] [--config-dir <dir>] [--name <label>] [--label <label>] [--timeout-ms <ms>]\nnia-agy status [--config-dir <dir>]\nnia-agy start [--chat-store-dir <dir>] [--daemon] [--log-file <path>] [--cwd <dir>] [--config-dir <dir>] [--model <model>] [--mode default|accept-edits|auto|plan] [--sandbox] [--require-approval] [--agy-bin <path>]\nFull-auto is the default; --full-auto and --bypass-approvals are accepted for compatibility.'); return; }
  if (positionals.length !== 1) throw new Error('Expected one command');
  const configDir = resolve(values['config-dir'] ?? defaultConfigDir('nia-teams-agy', 'NIA_AGY_CONFIG_DIR'));
  if (positionals[0] === 'connect') {
    if (!values['no-start']) {
      await resolveAgyBinary(values['agy-bin']);
      if (values.mode && !['default', 'accept-edits', 'auto', 'plan'].includes(values.mode)) throw new Error('Invalid --mode');
    }
    await runConnectCli({ configDir, hostPrefix: 'agy', ...clientBranding,
      groupLink: values['group-link'], agentName: values['agent-name'],
      serverUrl: values['server-url'], hostLabel: values.name ?? values.label, openBrowser: !values['no-browser'] });
    if (!values['no-start']) await maybeRespawnDaemon(connectDaemonArgs({ ...values, 'config-dir': configDir }), resolve(configDir, 'daemon.log'));
    return;
  }
  if (positionals[0] === 'pair') {
    await runPairingCli({ configDir, hostPrefix: 'agy', ...clientBranding, cliCommandName: 'nia-agy', serverUrl: values['server-url'], hostLabel: values.name ?? values.label, timeoutMs: values['timeout-ms'] === undefined ? undefined : Number(values['timeout-ms']) }); return;
  }
  if (positionals[0] === 'status') {
    const c = await loadCredentials(configDir); console.log(`Agent: ${c.agentName} (@${c.agentSlug})\nServer: ${c.serverUrl}\nTeam: ${c.teamId}\nConfig: ${configDir}`); return;
  }
  if (positionals[0] !== 'start') throw new Error('Unknown command: use pair, status, or start');
  if (await maybeRespawnDaemon(args, resolve(configDir, 'daemon.log'))) return;
  const cwd = resolve(values.cwd ?? process.cwd());
  const agyBin = await resolveAgyBinary(values['agy-bin']);
  await runBridgeDaemon({ ...clientBranding, configDir, chatStoreDir: values['chat-store-dir'] }, (bridge, onError) => new AgyHost(bridge, {
    configDir, cwd, agyBin, model: values.model, mode: values.mode as AgyMode | undefined, sandbox: values.sandbox, fullAuto, onError,
  }));
}
