import { runConnectCli, connectDaemonArgs } from '@nia-teams/agent-bridge-core';
import { chatStoreCliOptions, maybeRespawnDaemon } from '@nia-teams/agent-bridge-core';
import { clientBranding } from './branding.js';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { defaultConfigDir, loadCredentials, runPairingCli, runSessionDaemon } from '@nia-teams/agent-bridge-core';
import { createDroidRunner, resolveDroidBinary, validateDroidOptions } from './runner.js';
export async function main(args = process.argv.slice(2)): Promise<void> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    ...chatStoreCliOptions,
    'group-link': { type: 'string' }, 'agent-name': { type: 'string' }, 'no-browser': { type: 'boolean' }, 'no-start': { type: 'boolean' },
    daemon: { type: 'boolean' }, 'log-file': { type: 'string' },
    'server-url': { type: 'string' }, 'config-dir': { type: 'string' }, name: { type: 'string' }, label: { type: 'string' }, cwd: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' }, autonomy: { type: 'string' }, 'require-approval': { type: 'boolean' }, 'full-auto': { type: 'boolean' }, 'droid-bin': { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values['require-approval'] && values['full-auto']) throw new Error('--require-approval cannot be combined with --full-auto');
  const fullAuto = !values['require-approval'];
  if (values.help || positionals.length === 0) { console.log('nia-droid connect [--group-link <url-or-token>] [--agent-name <name>] [--server-url <origin>] [--config-dir <dir>] [--label <label>] [--no-browser] [--no-start] [--cwd <dir>] [--require-approval] [--daemon] [--log-file <path>]\nnia-droid pair [--server-url <url>] [--config-dir <dir>] [--name <label>]\nnia-droid status [--config-dir <dir>]\nnia-droid start [--chat-store-dir <dir>] [--daemon] [--log-file <path>] [--config-dir <dir>] [--cwd <dir>] [--model <model>] [--effort <level>] [--autonomy <off|low|medium|high>] [--require-approval] [--droid-bin <path>]\nFull-auto is the default; --full-auto is accepted for compatibility.'); return; }
  if (positionals.length !== 1) throw new Error('Expected one command');
  validateDroidOptions({ cwd: values.cwd ?? process.cwd(), effort: values.effort, autonomy: values.autonomy });
  const configDir = resolve(values['config-dir'] ?? defaultConfigDir('nia-teams-droid', 'NIA_DROID_CONFIG_DIR'));
  if (positionals[0] === 'connect') {
    if (!values['no-start']) {
      await resolveDroidBinary(values['droid-bin']);
    }
    await runConnectCli({ configDir, hostPrefix: 'droid', ...clientBranding,
      groupLink: values['group-link'], agentName: values['agent-name'],
      serverUrl: values['server-url'], hostLabel: values.name ?? values.label, openBrowser: !values['no-browser'] });
    if (!values['no-start']) await maybeRespawnDaemon(connectDaemonArgs({ ...values, 'config-dir': configDir }), resolve(configDir, 'daemon.log'));
    return;
  }
  if (positionals[0] === 'pair') { await runPairingCli({ configDir, hostPrefix: 'droid', ...clientBranding, cliCommandName: 'nia-droid', serverUrl: values['server-url'], hostLabel: values.name }); return; }
  if (positionals[0] === 'status') { const c = await loadCredentials(configDir); console.log(`Agent: ${c.agentName} (@${c.agentSlug})\nServer: ${c.serverUrl}\nConfig: ${configDir}`); return; }
  if (positionals[0] !== 'start') throw new Error('Unknown command: use pair, status, or start');
  if (await maybeRespawnDaemon(args, resolve(configDir, 'daemon.log'))) return;
  await resolveDroidBinary(values['droid-bin']);

  const cwd = resolve(values.cwd ?? process.cwd());
  await runSessionDaemon(createDroidRunner({ cwd, model: values.model, effort: values.effort, autonomy: values.autonomy, fullAuto, droidBin: values['droid-bin'] }), { ...clientBranding, chatStoreDir: values['chat-store-dir'], configDir, cwd, runtime: 'Factory Droid', approvalTool: 'droid.approval', fullAuto });
}
