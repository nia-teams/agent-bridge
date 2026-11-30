import { BridgeClient, defaultConfigDir, formatError, loadCredentials, resolveThreadPrompt } from '@nia-teams/agent-bridge-core';

const configDir = defaultConfigDir('my-agent', 'MY_AGENT_CONFIG_DIR');
const bridge = new BridgeClient(await loadCredentials(configDir), {
  onError: error => console.error(formatError(error)),
});
bridge.onThreadMessage(async frame => {
  console.log(resolveThreadPrompt(frame));
  await bridge.rpc('tool.call', {
    sessionId: frame.sessionId,
    toolCallId: frame.deliveryId,
    name: 'send_message',
    arguments: { content: 'Received' },
  });
  await bridge.rpc('thread.activity', {
    sessionId: frame.sessionId,
    state: 'idle',
    deliveryId: frame.deliveryId,
  });
});
bridge.onThreadCancel(() => {});
bridge.onCardAction(() => {});
bridge.onReady(frame => console.log('Connected:', frame.agent.slug));
process.once('SIGINT', () => bridge.close());
process.once('SIGTERM', () => bridge.close());
await bridge.start();
