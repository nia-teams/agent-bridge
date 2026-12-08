import { join } from 'node:path';
import {
  BridgeSupervisor, defaultConfigDir, Ed25519TokenRefresher,
  loadCredentials, runBridgeDaemon, runPairingCli,
} from '@nia-teams/agent-bridge-core';

const configDir = defaultConfigDir('nia-bridge-example');
if (process.argv[2] === 'pair') {
  await runPairingCli({ configDir });
} else {
  const credentials = await loadCredentials(configDir);
  const tokenFile = join(configDir, 'token');
  await runBridgeDaemon(configDir, async signal => {
    const tokens = new Ed25519TokenRefresher({ credentials, tokenFile, onError: console.error });
    const supervisor = new BridgeSupervisor({
      baseUrl: credentials.serverUrl,
      tokenFile,
      onError: console.error,
      createAdapter: ({ sessionId, uplink }) => ({
        async dispatch({ turnId, deliveries }, dispatchSignal) {
          for (const { id } of deliveries) {
            dispatchSignal.throwIfAborted();
            console.log('Delivery:', sessionId, id);
            await uplink.waitForAck(uplink.emit('ack', { turnId, deliveryId: id }));
          }
        },
        cancel() {},
        isActive: () => false,
        close() {},
      }),
    });
    const stop = () => { void supervisor.close(); void tokens.close(); };
    signal.addEventListener('abort', stop, { once: true });
    try {
      await tokens.start();
      if (!signal.aborted) await supervisor.start();
    } finally {
      signal.removeEventListener('abort', stop);
      await Promise.all([supervisor.close(), tokens.close()]);
    }
  });
}
