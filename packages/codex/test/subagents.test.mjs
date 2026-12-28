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

const linkV2 = (tracked, { id = 'spawn-v2', thread = 'child', agentPath = '/root/worker_1', model = 'child-model' } = {}) =>
  tracked.observeItem('root', { id, type: 'subAgentActivity', kind: 'started',
    agentThreadId: thread, agentPath, model }, false);
const userMessage = (...content) => ({ id: 'child-user', type: 'userMessage', content });
const childStart = (native, thread = 'child', turnId = 'native') => native(thread, 'turn/started', { turn: { id: turnId } });
const parentCard = { type: 'tool_call_start', toolCallId: 'spawn-v2', name: 'subagent',
  input: { task: 'worker_1', title: 'worker_1', mode: 'async' } };
const updatedCard = (task, title = 'worker_1', toolCallId = 'spawn-v2') => ({
  type: 'tool_call_start', toolCallId, name: 'subagent', input: { task, title, mode: 'async' },
});
const childTurnStart = (task, { title = 'worker_1', toolCallId = 'spawn-v2', model = 'child-model' } = {}) => ({
  type: 'turn_start', subagentToolCallId: toolCallId, deliveryIds: [], model,
  meta: { task, title, mode: 'async' },
});
const assertTask = (events, task) => {
  const [card, turn] = events;
  assert.deepEqual(card, updatedCard(task));
  assert.deepEqual(turn, childTurnStart(task));
};

test('v2 starts the parent tool immediately and updates parent card and child turn when userMessage arrives', () => {
  const { events, tracked, native } = setup();
  linkV2(tracked);
  assert.deepEqual(events, [parentCard]);
  childStart(native);
  assert.deepEqual(events, [parentCard]);
  assert.deepEqual(tracked.runningTurns(), [{ threadId: 'child', turnId: 'native' }]);
  native('child', 'item/started', { turnId: 'native', item: userMessage({ type: 'localImage', path: 'fixture.png' }) });
  assert.deepEqual(events, [parentCard]);
  const item = userMessage(
    { type: 'text', text: 'Review the fixture.\nPreserve this newline.', text_elements: [] },
    { type: 'localImage', path: 'fixture.png' },
    { type: 'inputText', text: 'Report evidence.' },
    { type: 'input_text', text: 'Include line numbers.' },
  );
  native('child', 'item/started', { turnId: 'native', item });
  const expectedTask = 'Review the fixture.\nPreserve this newline.\n\nReport evidence.\n\nInclude line numbers.';
  assert.deepEqual(events, [parentCard, updatedCard(expectedTask), childTurnStart(expectedTask)]);
  native('child', 'item/completed', { turnId: 'native', item });
  linkV2(tracked);
  assert.equal(events.length, 3);
});

test('v2 searches buffered prompts for the active child turn before emitting tool_call_start and replaying transcript events', () => {
  const { events, tracked, native } = setup();
  const counts = { inputTokens: 20, cachedInputTokens: 5, outputTokens: 8, reasoningOutputTokens: 2 };
  childStart(native);
  native('child', 'thread/tokenUsage/updated', { turnId: 'native', tokenUsage: { last: counts, total: counts } });
  native('child', 'item/agentMessage/delta', { turnId: 'native', itemId: 'answer', delta: 'Working on it' });
  native('child', 'item/started', { turnId: 'stale', item: userMessage({ type: 'text', text: 'A stale child prompt' }) });
  native('child', 'item/completed', { turnId: 'native', item: userMessage({ type: 'text', text: 'Review this child task.' },
    { type: 'text', text: 'x'.repeat(35_000) }) });
  assert.equal(events.length, 0);
  linkV2(tracked);
  const expectedTask = `Review this child task.\n\n${'x'.repeat(35_000)}`.slice(0, 32_000);
  assertTask(events, expectedTask);
  assert.equal(events.filter(e => e.type === 'tool_call_start' && e.name === 'subagent').length, 1);
  assert.equal(events[2].type, 'usage');
  assert.equal(events[2].subagentToolCallId, 'spawn-v2');
  assert.deepEqual(events[3], { type: 'text_delta', subagentToolCallId: 'spawn-v2', delta: 'Working on it' });
  assert.equal(events.length, 4);
});

test('v2 defers turn_start past early thread/tokenUsage/updated until userMessage arrives and flushes usage in order', () => {
  const { events, tracked, native } = setup();
  const counts = { inputTokens: 30, cachedInputTokens: 10, outputTokens: 12, reasoningOutputTokens: 4 };
  linkV2(tracked);
  childStart(native);
  native('child', 'thread/tokenUsage/updated', { turnId: 'native', tokenUsage: { last: counts, total: counts } });
  // Non-content notification must not lock turn_start to title or emit usage before turn_start.
  assert.deepEqual(events, [parentCard]);
  native('child', 'item/started', {
    turnId: 'native',
    item: userMessage(
      { type: 'input_text', text: 'Audit auth flow.' },
      { type: 'inputText', text: 'Check token refresh.' },
      { type: 'text', text: 'Return findings.' },
    ),
  });
  const expectedTask = 'Audit auth flow.\n\nCheck token refresh.\n\nReturn findings.';
  assert.equal(events.length, 4);
  assert.deepEqual(events[0], parentCard);
  assert.deepEqual(events[1], updatedCard(expectedTask));
  assert.deepEqual(events[2], childTurnStart(expectedTask));
  assert.equal(events[3].type, 'usage');
  assert.equal(events[3].subagentToolCallId, 'spawn-v2');
  assert.equal(events[3].uncachedInput, 20);
  assert.equal(events[3].cachedRead, 10);
  native('child', 'item/agentMessage/delta', { turnId: 'native', itemId: 'ans', delta: 'All good.' });
  native('child', 'turn/completed', { turn: { id: 'native', status: 'completed', items: [] } });
  assert.equal(events.filter(e => e.type === 'turn_start').length, 1);
  assert.deepEqual(events.slice(4).map(e => e.type), ['text_delta', 'turn_end', 'tool_call_end']);
  assert.equal(events.at(-2).inputTokens, 30);
  assert.equal(events.at(-1).output, 'All good.');
});

test('v2 updates parent card and starts child turn when collabAgentToolCall prompt arrives after subAgentActivity', () => {
  const { events, tracked, item, native } = setup();
  const counts = { inputTokens: 15, cachedInputTokens: 3, outputTokens: 5, reasoningOutputTokens: 1 };
  linkV2(tracked);
  childStart(native);
  native('child', 'thread/tokenUsage/updated', { turnId: 'native', tokenUsage: { last: counts, total: counts } });
  assert.deepEqual(events, [parentCard]);
  item({ id: 'spawn-v1', receiverThreadIds: ['child'], prompt: 'Inspect login redirect' });
  assert.deepEqual(events.slice(0, 3), [
    parentCard,
    updatedCard('Inspect login redirect'),
    childTurnStart('Inspect login redirect'),
  ]);
  assert.equal(events[3].type, 'usage');
  assert.equal(events[3].subagentToolCallId, 'spawn-v2');
  native('child', 'turn/completed', { turn: { id: 'native', status: 'completed', items: [] } });
  assert.deepEqual(events.slice(4).map(e => e.type), ['turn_end', 'tool_call_end']);
});

test('v1 default title updates parent card when subAgentActivity arrives with real title before completion', () => {
  const { events, tracked, item, native } = setup();
  item({ id: 'spawn-v1', receiverThreadIds: ['child'], prompt: 'Check schema' });
  assert.deepEqual(events, [
    updatedCard('Check schema', 'Codex subagent', 'spawn-v1'),
    childTurnStart('Check schema', { title: 'Codex subagent', toolCallId: 'spawn-v1', model: 'root-model' }),
  ]);
  linkV2(tracked);
  assert.deepEqual(events[2], updatedCard('Check schema', 'worker_1', 'spawn-v1'));
  childStart(native);
  native('child', 'turn/completed', { turn: { id: 'native', status: 'completed', items: [] } });
  const beforeLate = events.length;
  // Terminal child must not emit another tool_call_start.
  linkV2(tracked, { agentPath: '/root/worker_2' });
  assert.equal(events.length, beforeLate);
});

test('concurrent subagents keep cards, delayed turn_start, errors, and cancellation isolated', () => {
  const { events, tracked, native } = setup();
  const counts = { inputTokens: 10, cachedInputTokens: 2, outputTokens: 4, reasoningOutputTokens: 0 };
  linkV2(tracked, { id: 'call-a', thread: 'thread-a', agentPath: '/root/reviewer_a' });
  linkV2(tracked, { id: 'call-b', thread: 'thread-b', agentPath: '/root/reviewer_b' });
  childStart(native, 'thread-a', 'turn-a');
  childStart(native, 'thread-b', 'turn-b');
  native('thread-a', 'thread/tokenUsage/updated', { turnId: 'turn-a', tokenUsage: { last: counts, total: counts } });
  native('thread-b', 'thread/tokenUsage/updated', { turnId: 'turn-b', tokenUsage: { last: counts, total: counts } });
  assert.equal(events.filter(e => e.type === 'turn_start').length, 0);

  native('thread-a', 'item/started', { turnId: 'turn-a', item: userMessage({ type: 'input_text', text: 'Task A' }) });
  native('thread-a', 'turn/completed', { turn: { id: 'turn-a', status: 'failed', items: [], error: { message: 'Boom A' } } });

  // Thread B still has no prompt; closing with cancelled should fallback to title and flush its buffered usage.
  tracked.close('cancelled');

  const aStarts = events.filter(e => e.type === 'tool_call_start' && e.toolCallId === 'call-a');
  assert.deepEqual(aStarts.map(e => e.input.task), ['reviewer_a', 'Task A']);
  const aTurn = events.find(e => e.type === 'turn_start' && e.subagentToolCallId === 'call-a');
  assert.equal(aTurn.meta.task, 'Task A');
  const aEnd = events.find(e => e.type === 'turn_end' && e.subagentToolCallId === 'call-a');
  assert.equal(aEnd.stopReason, 'error');
  assert.equal(events.filter(e => e.type === 'usage' && e.subagentToolCallId === 'call-a').length, 1);

  const bStarts = events.filter(e => e.type === 'tool_call_start' && e.toolCallId === 'call-b');
  assert.deepEqual(bStarts.map(e => e.input.task), ['reviewer_b']);
  const bTurn = events.find(e => e.type === 'turn_start' && e.subagentToolCallId === 'call-b');
  assert.equal(bTurn.meta.task, 'reviewer_b');
  const bEnd = events.find(e => e.type === 'turn_end' && e.subagentToolCallId === 'call-b');
  assert.equal(bEnd.stopReason, 'cancelled');
  assert.equal(events.filter(e => e.type === 'usage' && e.subagentToolCallId === 'call-b').length, 1);
  assert.ok(events.indexOf(bTurn) < events.findIndex(e => e.type === 'usage' && e.subagentToolCallId === 'call-b'));
});

for (const fallback of ['delta', 'terminal', 'close', 'mcp']) {
  test(`v2 with no prompt uses the title on ${fallback}`, () => {
    const { events, tracked, native } = setup();
    const counts = { inputTokens: 12, cachedInputTokens: 2, outputTokens: 3, reasoningOutputTokens: 0 };
    if (fallback === 'terminal') {
      childStart(native);
      native('child', 'thread/tokenUsage/updated', { turnId: 'native', tokenUsage: { last: counts, total: counts } });
      native('child', 'turn/completed', { turn: { id: 'native', status: 'completed', items: [] } });
      native('child', 'item/completed', { turnId: 'native', item: userMessage({ type: 'text', text: 'Too late' }) });
    }
    linkV2(tracked);
    if (fallback !== 'terminal') {
      childStart(native);
      native('child', 'thread/tokenUsage/updated', { turnId: 'native', tokenUsage: { last: counts, total: counts } });
      assert.deepEqual(events, [parentCard]);
    }
    if (fallback === 'delta') {
      native('child', 'item/agentMessage/delta', { turnId: 'native', itemId: 'answer', delta: 'Child report' });
      assert.equal(events[2].type, 'usage');
      assert.equal(events[3].delta, 'Child report');
      native('child', 'turn/completed', { turn: { id: 'native', status: 'completed', items: [] } });
    } else if (fallback === 'mcp') {
      const ctx = tracked.mcpContext();
      assert.ok(ctx?.startSeq);
      assert.equal(events[2].type, 'usage');
      native('child', 'turn/completed', { turn: { id: 'native', status: 'completed', items: [] } });
    } else if (fallback === 'close') tracked.close('cancelled');
    assertTask(events, 'worker_1');
    assert.equal(events.filter(e => e.type === 'usage').length, 1);
    assert.deepEqual(events.slice(-2).map(e => e.type), ['turn_end', 'tool_call_end']);
    assert.equal(events.at(-2).stopReason, fallback === 'close' ? 'cancelled' : 'end_turn');
  });
}
