import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createCodexAdapter } from '../dist/index.js';
import { session, temp, waitFor } from '../../core/test/helpers.mjs';

const binary = fileURLToPath(new URL('./mock-codex.mjs', import.meta.url));
async function setup(t) {
  const cwd = await temp(t);
  const log = join(cwd, 'mock.jsonl');
  const previousLog = process.env.MOCK_CODEX_LOG;
  process.env.MOCK_CODEX_LOG = log;
  t.after(() => {
    if (previousLog === undefined) delete process.env.MOCK_CODEX_LOG;
    else process.env.MOCK_CODEX_LOG = previousLog;
  });
  const events = [];
  const adapter = await createCodexAdapter({ sessionId: session, baseUrl: 'http://localhost:8080', tokenFile: join(cwd, 'token'),
    contract: { tools: [], eventSeq: 0 }, uplink: {
      emit: (type, fields) => events.push({ type, ...fields }), waitForAck: async () => {},
    } }, { binary, cwd, stateDir: cwd, codexHome: join(cwd, 'codex') });
  t.after(() => adapter.close());
  const dispatch = (turnId, text) => adapter.dispatch({ sessionId: session, turnId, deliveries: [{ id: turnId, text }] }, new AbortController().signal);
  const idle = turnId => waitFor(() => events.some(event => event.type === 'idle' && event.turnId === turnId));
  const launches = async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(line => line.process).length;
  return { dispatch, idle, events, launches, adapter };
}

test('root goes idle and a later root can run before the child actually closes its receipt', { timeout: 8000 }, async t => {
  const { dispatch, idle, events, launches, adapter } = await setup(t);
  await dispatch('parent', 'subagent display');
  await idle('parent');
  await dispatch('next', 'finish');
  await idle('next');
  assert.equal(adapter.isActive(), true);
  assert.equal(events.some(e => e.type === 'turn_end' && e.subagentToolCallId), false);
  assert.equal(events.some(e => e.type === 'tool_call_end' && e.toolCallId === 'spawn-child'), false);
  await dispatch('finish-child', 'finish child');
  await idle('finish-child');
  assert.equal(adapter.isActive(), false);
  assert.equal(await launches(), 1);
  const root = events.filter(e => e.turnId === 'parent' && !e.subagentToolCallId);
  const child = events.filter(e => e.turnId === 'parent' && e.subagentToolCallId === 'spawn-child');
  assert.equal(root.find(e => e.type === 'turn_end').stopReason, 'end_turn');
  assert.equal(child.find(e => e.type === 'turn_end').stopReason, 'end_turn');
  assert.equal(child.find(e => e.type === 'tool_call_end' && e.toolCallId === 'child-tool').output, '/fixture');
  assert.ok(events.indexOf(child.at(-1)) < events.indexOf(root.at(-1)));
  for (const scope of [root, child]) {
    for (const [toolCallId, name, input, output, label] of [
      ['sleep', 'sleep', { durationMs: 15_000 }, '', 'Waiting 15s…'],
      ['view', 'read', { path: '/fixture.png' }, ''],
      ['generate', 'image', { prompt: 'A tree' }, 'generated image result'],
    ]) {
      const matching = scope.filter(e => e.toolCallId === toolCallId || e.type === 'activity' && e.toolName === name);
      assert.deepEqual(matching.map(e => e.type), ['tool_call_start', 'activity', 'tool_call_end']);
      const [start, activity, end] = matching;
      assert.deepEqual([start.name, start.input, activity.arguments, activity.label, end.output, end.error],
        [name, input, input, label, output, undefined]);
    }
  }
});
