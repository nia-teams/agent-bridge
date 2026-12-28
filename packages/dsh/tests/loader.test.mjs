import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import Loader from '@deepseek-ai/cordis-plugin-loader';
import { bridgeFixture, sessionId1, until } from './helpers.mjs';
import * as plugin from '../dist/index.js';

test('real cordis.yml Loader sees named exports/inject, runs BridgeSupervisor v2 turn, and unloads cleanly', async t => {
  const f = await bridgeFixture(t);
  const configPath = `${f.dir}/cordis.yml`;
  await writeFile(
    configPath,
    [
      '- id: host-services',
      `  name: ${JSON.stringify(new URL('./fixtures/host-services.mjs', import.meta.url).href)}`,
      '- id: nia-teams',
      `  name: ${JSON.stringify(new URL('../dist/index.js', import.meta.url).href)}`,
      '  config:',
      `    configDir: ${JSON.stringify(f.dir)}`,
      `    cwd: ${JSON.stringify(f.dir)}`,
    ].join('\n'),
  );

  // Cordis named-export invariant: never export default.
  assert.equal('default' in plugin, false);
  assert.equal(plugin.name, 'nia-teams');
  assert.deepEqual(plugin.inject, ['agents']);

  const ctx = new Context();
  ctx.baseUrl = pathToFileURL(process.cwd()).href + '/';
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(Loader);
  const includeId = await ctx.loader.create({
    name: '@deepseek-ai/cordis-plugin-include',
    config: { path: configPath },
  });
  await ctx.loader.await();

  await until(() => f.sseClients.size === 1, 'BridgeSupervisor SSE stream connected');

  f.pushSse('dispatch', {
    sessionId: sessionId1,
    turnId: 'turn-loader-1',
    eventSeq: 0,
    deliveries: [{ id: 'del-1', messageId: 'msg-1', text: 'Say hello' }],
  });

  await until(
    () => f.toolCalls.some(c => c.name === 'send_message'),
    'in-process send_message via /api/bridge/tool-call',
  );
  const sendCall = f.toolCalls.find(c => c.name === 'send_message');
  assert.equal(sendCall.sessionId, sessionId1);
  assert.equal(sendCall.turnId, 'turn-loader-1');
  assert.equal(sendCall.arguments.content, 'Loaded Agent says hello');

  await until(() => f.events.some(e => e.type === 'idle'), 'turn_end and idle events');
  assert.ok(f.events.some(e => e.type === 'turn_start' && e.turnId === 'turn-loader-1'));
  assert.ok(f.events.some(e => e.type === 'ack' && e.deliveryId === 'del-1'));
  assert.ok(f.events.some(e => e.type === 'messages_consumed'));
  assert.ok(f.events.some(e => e.type === 'turn_end' && e.stopReason === 'end_turn'));

  const probe = ctx.get('testProbe');
  assert.equal(probe.follows.length, 1);
  assert.equal(probe.tools.size, 4); // send_message, chat_history, nia_search_tools, nia_call_tool

  const include = ctx.loader.resolve(includeId).subtree;
  const entry = include.resolve('nia-teams');
  await entry.fiber.dispose();

  assert.equal(probe.tools.size, 0);
  assert.deepEqual(probe.disposed, [sessionId1]);
  assert.equal(probe.agents.size, 0);
});

test('apply() retries initial refresher.start() after transient network error instead of staying offline', async t => {
  const f = await bridgeFixture(t, { failChallenges: 1 });
  const configPath = `${f.dir}/cordis.yml`;
  await writeFile(
    configPath,
    [
      '- id: host-services',
      `  name: ${JSON.stringify(new URL('./fixtures/host-services.mjs', import.meta.url).href)}`,
      '- id: nia-teams',
      `  name: ${JSON.stringify(new URL('../dist/index.js', import.meta.url).href)}`,
      '  config:',
      `    configDir: ${JSON.stringify(f.dir)}`,
      `    cwd: ${JSON.stringify(f.dir)}`,
    ].join('\n'),
  );

  const ctx = new Context();
  ctx.baseUrl = pathToFileURL(process.cwd()).href + '/';
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(Loader);
  await ctx.loader.create({
    name: '@deepseek-ai/cordis-plugin-include',
    config: { path: configPath },
  });
  await ctx.loader.await();

  // First challenge returns 503; plugin backs off ~1s and retries, then connects SSE
  await until(() => f.sseClients.size === 1, 'SSE stream connected after retry', 5000);
  const challengeCalls = f.requests.filter(r => r.path === '/api/agent-bridge/challenge');
  assert.ok(challengeCalls.length >= 2);
});
