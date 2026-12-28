import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  Ed25519TokenRefresher,
  configDirectory,
  runConnectCli,
} from '@nia-teams/agent-bridge-core';
import { clientBranding } from './branding.js';
import { defaultConfigDir, loadCredentials } from './credentials.js';
import { runPairingCli } from './pairing.js';

const usage = [
  'nia-dsh connect [--group-link <url-or-token>] [--agent-name <name>] [--server-url <origin>] [--config-dir <dir>] [--label <label>] [--no-browser] [--no-start]',
  'nia-dsh pair [--server-url <url>] [--config-dir <dir>] [--label <label>] [--timeout-ms <ms>]',
  'nia-dsh status [--config-dir <dir>]',
].join('\n');

export async function main(args = process.argv.slice(2)): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      'group-link': { type: 'string' },
      'agent-name': { type: 'string' },
      'no-browser': { type: 'boolean' },
      'no-start': { type: 'boolean' },
      server: { type: 'string' },
      'server-url': { type: 'string' },
      'config-dir': { type: 'string' },
      label: { type: 'string' },
      'timeout-ms': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help || positionals.length === 0) {
    console.log(usage);
    return;
  }
  if (positionals.length !== 1) throw new Error('Expected one command: connect, pair, or status');

  const configDir = values['config-dir'] ?? defaultConfigDir();

  if (positionals[0] === 'connect') {
    await runConnectCli({
      configDir,
      hostPrefix: 'dsh',
      ...clientBranding,
      groupLink: values['group-link'],
      agentName: values['agent-name'],
      serverUrl: values['server-url'] ?? values.server,
      hostLabel: values.label,
      openBrowser: !values['no-browser'],
    });
    if (!values['no-start']) console.log('Start the host with: dsh web');
    return;
  }

  if (positionals[0] === 'pair') {
    await runPairingCli({
      serverUrl: values['server-url'] ?? values.server,
      configDir,
      hostLabel: values.label,
      timeoutMs: values['timeout-ms'] === undefined ? undefined : Number(values['timeout-ms']),
    });
    return;
  }

  if (positionals[0] === 'status') {
    const credentials = await loadCredentials(configDir);
    console.log(
      `Agent: ${credentials.agentName} (@${credentials.agentSlug})\nServer: ${credentials.serverUrl}\nTeam: ${credentials.teamId}\nKey generation: ${credentials.keyGeneration}`,
    );
    const dir = await configDirectory(configDir, false);
    const refresher = new Ed25519TokenRefresher({
      credentials,
      tokenFile: join(dir, 'token'),
    });
    try {
      await refresher.refresh();
    } finally {
      await refresher.close();
    }
    console.log('Challenge/token authentication: OK');
    return;
  }

  throw new Error('Unknown command; use nia-dsh connect, pair, or status');
}
