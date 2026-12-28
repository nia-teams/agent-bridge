import { pairHost, runPairingCli as run } from '@nia-teams/agent-bridge-core';
import type { PairOptions } from '@nia-teams/agent-bridge-core';
import { clientBranding } from './branding.js';
import { defaultConfigDir } from './credentials.js';

export type { PairOptions };

const defaults = () => ({
  hostPrefix: 'dsh',
  ...clientBranding,
  cliCommandName: 'nia-dsh',
  configDir: defaultConfigDir(),
});

export const pairWithNiaTeams = (options: PairOptions = {}) =>
  pairHost({ ...defaults(), ...options, configDir: options.configDir ?? defaultConfigDir() });

export const runPairingCli = (options: PairOptions = {}) =>
  run({ ...defaults(), ...options, configDir: options.configDir ?? defaultConfigDir() });
