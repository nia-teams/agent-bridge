import {
  defaultConfigDir as coreDir,
  loadCredentials as load,
  saveCredentials as save,
} from '@nia-teams/agent-bridge-core';
import type { Credentials } from '@nia-teams/agent-bridge-core';

export const defaultConfigDir = () => coreDir('nia-teams-dsh', 'NIA_DSH_CONFIG_DIR');
export const saveCredentials = (credentials: Credentials, configDir = defaultConfigDir()) =>
  save(credentials, configDir);
export const loadCredentials = (configDir = defaultConfigDir()) => load(configDir);
