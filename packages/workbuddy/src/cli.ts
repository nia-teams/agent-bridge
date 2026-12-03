import { runConnectCli, connectDaemonArgs } from '@nia-teams/agent-bridge-core';
import { chatStoreCliOptions, maybeRespawnDaemon } from '@nia-teams/agent-bridge-core';
import { clientBranding } from './branding.js';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { defaultConfigDir, loadCredentials, runPairingCli, runSessionDaemon, stopSessionDaemon } from '@nia-teams/agent-bridge-core';
import { createWorkBuddyRunner, preflightWorkBuddyEnvironment, resolveCodeBuddyBinary, resolveWorkBuddyModel } from './runner.js';
export async function main(args = process.argv.slice(2)): Promise<void> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    ...chatStoreCliOptions,
    'group-link': { type: 'string' }, 'agent-name': { type: 'string' }, 'no-browser': { type: 'boolean' }, 'no-start': { type: 'boolean' },
    daemon: { type: 'boolean' }, 'log-file': { type: 'string' },
    'server-url': { type: 'string' }, 'config-dir': { type: 'string' }, name: { type: 'string' }, label: { type: 'string' }, cwd: { type: 'string' }, model: { type: 'string' }, 'require-approval': { type: 'boolean' }, 'full-auto': { type: 'boolean' }, 'codebuddy-bin': { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values['require-approval'] && values['full-auto']) throw new Error('--require-approval cannot be combined with --full-auto');
  const fullAuto = !values['require-approval'];
  if (values.help || positionals.length === 0) { console.log('nia-workbuddy connect [--group-link <url-or-token>] [--agent-name <name>] [--server-url <origin>] [--config-dir <dir>] [--label <label>] [--no-browser] [--no-start] [--cwd <dir>] [--require-approval] [--model <model>] [--daemon] [--log-file <path>]\nnia-workbuddy pair [--server-url <url>] [--config-dir <dir>] [--name <label>]\nnia-workbuddy status [--config-dir <dir>]\nnia-workbuddy stop [--config-dir <dir>]\nnia-workbuddy start [--chat-store-dir <dir>] [--daemon] [--log-file <path>] [--config-dir <dir>] [--cwd <dir>] [--model <model>] [--require-approval] [--codebuddy-bin <path>]\nStarting WorkBuddy requires a concrete model ID via --model or CODEBUDDY_MODEL.\nFull-auto is the default; --full-auto is accepted for compatibility.'); return; }
  if (positionals.length !== 1) throw new Error('Expected one command');
  const configDir = resolve(values['config-dir'] ?? defaultConfigDir('nia-teams-workbuddy', 'NIA_WORKBUDDY_CONFIG_DIR'));
  if (positionals[0] === 'connect') {
    const model = values['no-start'] ? undefined : resolveWorkBuddyModel(values.model);
    if (model !== undefined) {
      const codebuddyBin = await resolveCodeBuddyBinary(values['codebuddy-bin']);
      await preflightWorkBuddyEnvironment(codebuddyBin);
    }
    await runConnectCli({ configDir, hostPrefix: 'workbuddy', ...clientBranding,
      groupLink: values['group-link'], agentName: values['agent-name'],
      serverUrl: values['server-url'], hostLabel: values.name ?? values.label, openBrowser: !values['no-browser'] });
    if (model !== undefined) await maybeRespawnDaemon(connectDaemonArgs({ ...values, model, 'config-dir': configDir }), resolve(configDir, 'daemon.log'));
    return;
  }
  if (positionals[0] === 'pair') { await runPairingCli({ configDir, hostPrefix: 'workbuddy', ...clientBranding, cliCommandName: 'nia-workbuddy', serverUrl: values['server-url'], hostLabel: values.name }); return; }
  if (positionals[0] === 'status') { const c = await loadCredentials(configDir); console.log(`Agent: ${c.agentName} (@${c.agentSlug})\nServer: ${c.serverUrl}\nConfig: ${configDir}`); return; }
  if (positionals[0] === 'stop') {
    const pid = await stopSessionDaemon(configDir);
    console.log(pid === undefined ? 'No WorkBuddy daemon is running for this config directory.' : `Stopped WorkBuddy daemon (pid ${pid}).`);
    return;
  }
  if (positionals[0] !== 'start') throw new Error('Unknown command: use connect, pair, status, start, or stop');
  const model = resolveWorkBuddyModel(values.model);
  const codebuddyBin = await resolveCodeBuddyBinary(values['codebuddy-bin']);
  // The detached child runs start again without --daemon and checks in its own environment.
  await preflightWorkBuddyEnvironment(codebuddyBin);
  if (await maybeRespawnDaemon(args, resolve(configDir, 'daemon.log'))) return;

  const cwd = resolve(values.cwd ?? process.cwd());
  await runSessionDaemon(createWorkBuddyRunner({ cwd, model, fullAuto, codebuddyBin }), { ...clientBranding, chatStoreDir: values['chat-store-dir'], configDir, cwd, runtime: 'WorkBuddy', approvalTool: 'workbuddy.approval', fullAuto });
}
