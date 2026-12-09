import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Subagents } from '../dist/subagents.js';

const setup = () => {
  const events = [];
  const tracked = new Subagents('bridge-turn', 'root-model', (type, fields) => events.push({ type, ...fields }), () => {});
  const item = fields => tracked.observeItem('root', { id: 'spawn', type: 'collabAgentToolCall', tool: 'spawnAgent', senderThreadId: 'root', ...fields }, true);
  const native = (thread, method, params) => tracked.receive(thread, { method, params });
  return { events, tracked, item, native };
};

test('only a correlated thread can replay buffered transcript, and each receiver has its own card', () => {
  const { events, tracked, item, native } = setup();
  native('one', 'turn/started', { turn: { id: 'native-one' } });
  native('one', 'item/agentMessage/delta', { turnId: 'wrong-native', itemId: 'a', delta: 'stale' });
  native('foreign', 'item/agentMessage/delta', { turnId: 'foreign-native', itemId: 'b', delta: 'foreign' });
  native('one', 'item/agentMessage/delta', { turnId: 'native-one', itemId: 'a', delta: 'correct' });
  assert.equal(events.length, 0);
  item({ senderThreadId: 'foreign', receiverThreadIds: ['foreign'] });
  assert.equal(events.length, 0);
  item({ receiverThreadIds: ['one', 'two', 'one'], prompt: 'Shared task' });
  item({ receiverThreadIds: ['one', 'two'], prompt: 'Duplicate receipt' });
  const cards = events.filter(event => event.name === 'subagent');
  assert.equal(cards.length, 2);
  assert.notEqual(cards[0].toolCallId, cards[1].toolCallId);
  assert.deepEqual(events.filter(event => event.type === 'text_delta').map(({ delta, subagentToolCallId }) => [delta, subagentToolCallId]),
    [['correct', cards[0].toolCallId]]);
  assert.deepEqual(tracked.runningTurns(), [{ threadId: 'one', turnId: 'native-one' }]);
  tracked.close('cancelled');
  assert.equal(tracked.running, false);
  assert.ok(events.filter(event => event.type === 'turn_end').every(event => event.stopReason === 'cancelled'));
});

test('buffered replay stops at child completion and does not start a child after cancellation', t => {
  const { events, tracked, item, native } = setup();
  native('child', 'turn/started', { turn: { id: 'native' } });
  native('child', 'turn/completed', { turn: { id: 'native', status: 'completed', items: [] } });
  native('child', 'item/agentMessage/delta', { turnId: 'native', itemId: 'stale', delta: 'Do not replay' });
  tracked.observeItem('root', { id: 'spawn', type: 'subAgentActivity', agentThreadId: 'child', kind: 'started' }, true, true);
  assert.deepEqual(events, []);
  const replay = t.mock.method(tracked, 'receive');
  item({ receiverThreadIds: ['child'] });
  assert.equal(tracked.running, false);
  assert.deepEqual(replay.mock.calls.map(call => call.arguments[1].method), ['turn/started', 'turn/completed']);
  assert.deepEqual(events.map(event => event.type), ['tool_call_start', 'turn_start', 'turn_end', 'tool_call_end']);
});

const linkV2 = tracked => tracked.observeItem('root', { id: 'spawn-v2', type: 'subAgentActivity', kind: 'started',
  agentThreadId: 'child', agentPath: '/root/worker_1', model: 'child-model' }, false);
const userMessage = (...content) => ({ id: 'child-user', type: 'userMessage', content });
const childStart = native => native('child', 'turn/started', { turn: { id: 'native' } });
const parentCard = { type: 'tool_call_start', toolCallId: 'spawn-v2', name: 'subagent',
  input: { task: 'worker_1', title: 'worker_1', mode: 'async' } };
const assertTask = (events, task) => {
  const [card, turn] = events;
  assert.deepEqual(card, parentCard);
  assert.deepEqual(turn, { type: 'turn_start', subagentToolCallId: 'spawn-v2', deliveryIds: [], model: 'child-model',
    meta: { task, title: 'worker_1', mode: 'async' } });
};

test('v2 starts the parent tool immediately and puts the child prompt only in child turn metadata', () => {
  const { events, tracked, native } = setup();
  linkV2(tracked);
  assert.deepEqual(events, [parentCard]);
  childStart(native);
  assert.deepEqual(events, [parentCard]);
  assert.deepEqual(tracked.runningTurns(), [{ threadId: 'child', turnId: 'native' }]);
  native('child', 'item/started', { turnId: 'native', item: userMessage({ type: 'localImage', path: 'fixture.png' }) });
  assert.deepEqual(events, [parentCard]);
  const item = userMessage({ type: 'text', text: 'Review the fixture.\nPreserve this newline.', text_elements: [] },
    { type: 'localImage', path: 'fixture.png' }, { type: 'inputText', text: 'Report evidence.' });
  native('child', 'item/started', { turnId: 'native', item });
  assertTask(events, 'Review the fixture.\nPreserve this newline.\n\nReport evidence.');
  native('child', 'item/completed', { turnId: 'native', item });
  linkV2(tracked);
  assert.equal(events.length, 2);
});

test('v2 searches buffered prompts for the active child turn before replaying transcript events', () => {
  const { events, tracked, native } = setup();
  childStart(native);
  native('child', 'item/agentMessage/delta', { turnId: 'native', itemId: 'answer', delta: 'Working on it' });
  native('child', 'item/started', { turnId: 'stale', item: userMessage({ type: 'text', text: 'A stale child prompt' }) });
  native('child', 'item/completed', { turnId: 'native', item: userMessage({ type: 'text', text: 'Review this child task.' },
    { type: 'text', text: 'x'.repeat(35_000) }) });
  assert.equal(events.length, 0);
  linkV2(tracked);
  assertTask(events, `Review this child task.\n\n${'x'.repeat(35_000)}`.slice(0, 32_000));
  assert.deepEqual(events[2], { type: 'text_delta', subagentToolCallId: 'spawn-v2', delta: 'Working on it' });
  assert.equal(events.length, 3);
});

for (const fallback of ['delta', 'terminal', 'close']) {
  test(`v2 with no prompt uses the title on ${fallback}`, () => {
    const { events, tracked, native } = setup();
    if (fallback === 'terminal') {
      childStart(native);
      native('child', 'turn/completed', { turn: { id: 'native', status: 'completed', items: [] } });
      native('child', 'item/completed', { turnId: 'native', item: userMessage({ type: 'text', text: 'Too late' }) });
    }
    linkV2(tracked);
    if (fallback !== 'terminal') {
      childStart(native);
      assert.deepEqual(events, [parentCard]);
    }
    if (fallback === 'delta') {
      native('child', 'item/agentMessage/delta', { turnId: 'native', itemId: 'answer', delta: 'Child report' });
      assert.equal(events[2].delta, 'Child report');
      native('child', 'turn/completed', { turn: { id: 'native', status: 'completed', items: [] } });
    } else if (fallback === 'close') tracked.close('cancelled');
    assertTask(events, 'worker_1');
    assert.deepEqual(events.slice(-2).map(e => e.type), ['turn_end', 'tool_call_end']);
    assert.equal(events.at(-2).stopReason, fallback === 'close' ? 'cancelled' : 'end_turn');
  });
}
