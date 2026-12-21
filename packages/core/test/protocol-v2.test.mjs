import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { BridgeMessageAssembler, HttpUplink, MAX_MESSAGE_BYTES } from '../dist/index.js';
import { json, readJson, server, session, temp } from './helpers.mjs';

const VALID_ASSISTANT_STOP_REASONS = new Set(['end_turn', 'tool_use', 'max_tokens', 'error', 'refusal']);

/** Mirrors server `packages/server/src/bridge/protocol.ts` v2 strict validation rules. */
function assertValidV2Batch(batch) {
  assert.equal(batch.protocolVersion, 2);
  assert.match(batch.sessionId, /^[a-f0-9]{24}$/i);
  assert.ok(Array.isArray(batch.events) && batch.events.length >= 1 && batch.events.length <= 128);
  for (let i = 0; i < batch.events.length; i++) {
    const ev = batch.events[i];
    if (i > 0) assert.ok(ev.seq > batch.events[i - 1].seq, 'seq must be strictly increasing');
    assert.ok(Number.isSafeInteger(ev.timestamp) && ev.timestamp >= 0);
    if (ev.type === 'message') {
      const allowedTop = new Set(['seq', 'timestamp', 'turnId', 'subagentToolCallId', 'meta', 'type', 'messageId', 'message']);
      for (const k of Object.keys(ev)) assert.ok(allowedTop.has(k), `unexpected top-level field on message event: ${k}`);
      assert.ok(typeof ev.messageId === 'string' && ev.messageId.length >= 1 && ev.messageId.length <= 256);
      const msg = ev.message;
      assert.ok(msg && typeof msg === 'object');
      if (msg.type === 'assistant') {
        assert.ok(typeof ev.turnId === 'string' && ev.turnId.length > 0, 'assistant message requires turnId');
        const allowed = new Set(['type', 'content', 'reasoning', 'toolCalls', 'model', 'stopReason', 'inputTokens']);
        for (const k of Object.keys(msg)) assert.ok(allowed.has(k), `unexpected assistant field: ${k}`);
        assert.ok(msg.content === null || typeof msg.content === 'string');
        if (msg.reasoning !== undefined) assert.equal(typeof msg.reasoning, 'string');
        if (msg.toolCalls !== undefined) {
          assert.ok(Array.isArray(msg.toolCalls) && msg.toolCalls.length <= 256);
          for (const tc of msg.toolCalls) {
            assert.deepEqual(Object.keys(tc).sort(), ['arguments', 'id', 'name']);
            assert.ok(typeof tc.id === 'string' && tc.id.length >= 1 && tc.id.length <= 256);
            assert.ok(typeof tc.name === 'string' && tc.name.length >= 1 && tc.name.length <= 512);
            assert.equal(typeof tc.arguments, 'string');
          }
        }
        if (msg.model !== undefined) assert.ok(typeof msg.model === 'string' && msg.model.length >= 1 && msg.model.length <= 200);
        if (msg.stopReason !== undefined) assert.ok(VALID_ASSISTANT_STOP_REASONS.has(msg.stopReason), `invalid stopReason: ${msg.stopReason}`);
        if (msg.inputTokens !== undefined) assert.ok(Number.isSafeInteger(msg.inputTokens) && msg.inputTokens >= 0);
      } else if (msg.type === 'tool') {
        assert.ok(typeof ev.turnId === 'string' && ev.turnId.length > 0, 'tool message requires turnId');
        const allowed = new Set(['type', 'toolCallId', 'content', 'isError']);
        for (const k of Object.keys(msg)) assert.ok(allowed.has(k), `unexpected tool field: ${k}`);
        assert.ok(typeof msg.toolCallId === 'string' && msg.toolCallId.length >= 1 && msg.toolCallId.length <= 256);
        assert.equal(typeof msg.content, 'string');
        if (msg.isError !== undefined) assert.equal(typeof msg.isError, 'boolean');
      } else if (msg.type === 'compaction') {
        const allowed = new Set(['type', 'summary', 'droppedCount', 'tokensBefore', 'tokensAfter']);
        for (const k of Object.keys(msg)) assert.ok(allowed.has(k), `unexpected compaction field: ${k}`);
        assert.equal(typeof msg.summary, 'string');
      } else {
        assert.fail(`unexpected message payload type: ${msg.type}`);
      }
    }
  }
}

async function createUplinkHarness(t, opts = {}) {
  const tokenFile = join(await temp(t), 'token');
  await writeFile(tokenFile, 'test-token');
  const batches = [];
  const allEvents = [];
  let cursor = opts.initialCursor ?? 0;
  const baseUrl = await server(t, async (req, res, url) => {
    assert.equal(url.pathname, '/api/bridge/events');
    const body = await readJson(req);
    assertValidV2Batch(body);
    batches.push(body);
    if (opts.onPost) {
      const handled = await opts.onPost(body, batches.length, res);
      if (handled) return;
    }
    const fresh = body.events.filter(e => e.seq > cursor);
    if (fresh.length) {
      assert.equal(fresh[0].seq, cursor + 1, 'server expects contiguous seq');
      allEvents.push(...fresh);
      cursor = fresh.at(-1).seq;
    }
    return json(res, { ok: true, ackSeq: body.events.at(-1).seq });
  });
  const uplink = new HttpUplink({
    baseUrl,
    tokenFile,
    sessionId: session,
    batchMs: opts.batchMs ?? 10,
    retryMs: opts.retryMs ?? 5,
  });
  uplink.seedCursor(cursor);
  t.after(() => uplink.close());
  return { uplink, batches, allEvents };
}

test('v2 uplink: text + thinking turn emits coalesced streaming deltas and complete assistant message before turn_end/idle', async t => {
  const { uplink, batches, allEvents } = await createUplinkHarness(t);

  uplink.emit('turn_start', { turnId: 'turn-1', deliveryIds: ['d1'], model: 'claude-opus-4-7' });
  uplink.emit('thinking_start', { turnId: 'turn-1' });
  uplink.emit('thinking_delta', { turnId: 'turn-1', delta: 'Step 1. ' });
  uplink.emit('thinking_delta', { turnId: 'turn-1', delta: 'Step 2.' });
  uplink.emit('thinking_end', { turnId: 'turn-1' });
  uplink.emit('text_delta', { turnId: 'turn-1', delta: 'Hello ' });
  uplink.emit('text_delta', { turnId: 'turn-1', delta: 'world!' });
  uplink.emit('turn_end', { turnId: 'turn-1', stopReason: 'end_turn', model: 'claude-opus-4-7', inputTokens: 1234 });
  const idleSeq = uplink.emit('idle', { turnId: 'turn-1' });
  await uplink.waitForAck(idleSeq);

  assert.ok(batches.every(b => b.protocolVersion === 2));
  // Streaming deltas preserved
  assert.equal(allEvents.filter(e => e.type === 'thinking_delta').map(e => e.delta).join(''), 'Step 1. Step 2.');
  assert.equal(allEvents.filter(e => e.type === 'text_delta').map(e => e.delta).join(''), 'Hello world!');

  // Exactly one complete assistant message, strictly before turn_end and idle
  const msgIdx = allEvents.findIndex(e => e.type === 'message');
  const turnEndIdx = allEvents.findIndex(e => e.type === 'turn_end');
  const idleIdx = allEvents.findIndex(e => e.type === 'idle');
  assert.ok(msgIdx >= 0 && msgIdx < turnEndIdx && turnEndIdx < idleIdx);
  assert.equal(allEvents.filter(e => e.type === 'message').length, 1);

  const msgEvent = allEvents[msgIdx];
  assert.equal(msgEvent.turnId, 'turn-1');
  assert.equal(msgEvent.subagentToolCallId, undefined);
  assert.deepEqual(msgEvent.message, {
    type: 'assistant',
    content: 'Hello world!',
    reasoning: 'Step 1. Step 2.',
    model: 'claude-opus-4-7',
    stopReason: 'end_turn',
    inputTokens: 1234,
  });
});

test('v2 uplink: parallel tool calls, tool_input streaming, repeated AGY tool_call_start updates, and multi-step tool loop', async t => {
  const { uplink, allEvents } = await createUplinkHarness(t);

  uplink.emit('turn_start', { turnId: 'turn-2', deliveryIds: ['d1'], model: 'gpt-5' });
  // Step 1: text + 2 parallel tools (tc1 streamed via tool_input + refined twice; tc2 direct)
  uplink.emit('text_delta', { turnId: 'turn-2', delta: 'Running tools...' });
  uplink.emit('tool_input_start', { turnId: 'turn-2', toolCallId: 'tc1', name: 'shell' });
  uplink.emit('tool_input_delta', { turnId: 'turn-2', toolCallId: 'tc1', partial_json: '{"com' });
  uplink.emit('tool_input_delta', { turnId: 'turn-2', toolCallId: 'tc1', partial_json: 'mand":"ls"}' });
  // Repeated AGY-style tool_call_start refines input in place without duplicating tc1
  uplink.emit('tool_call_start', { turnId: 'turn-2', toolCallId: 'tc1', name: 'shell', input: { command: 'ls -la' } });
  uplink.emit('tool_call_start', { turnId: 'turn-2', toolCallId: 'tc2', name: 'read', input: { path: 'README.md' } });

  // End both tools
  uplink.emit('tool_call_end', { turnId: 'turn-2', toolCallId: 'tc1', output: 'file1.txt' });
  // Duplicate tool_call_end for tc1 must be ignored for message persistence
  uplink.emit('tool_call_end', { turnId: 'turn-2', toolCallId: 'tc1', output: 'duplicate' });
  // Orphan tool_call_end for unknown tc-unknown must not emit a tool message
  uplink.emit('tool_call_end', { turnId: 'turn-2', toolCallId: 'tc-unknown', output: 'orphan' });
  // Late repeated tool_call_start for already-emitted tc2 must not duplicate assistant message
  uplink.emit('tool_call_start', { turnId: 'turn-2', toolCallId: 'tc2', name: 'read', input: { path: 'README.md', refined: true } });
  // tc2 fails with empty output + error message
  uplink.emit('tool_call_end', { turnId: 'turn-2', toolCallId: 'tc2', output: '', error: 'ENOENT' });

  // Step 2: thinking + final text
  uplink.emit('thinking_start', { turnId: 'turn-2' });
  uplink.emit('thinking_delta', { turnId: 'turn-2', delta: 'Saw ENOENT' });
  uplink.emit('thinking_end', { turnId: 'turn-2' });
  uplink.emit('text_delta', { turnId: 'turn-2', delta: 'Done!' });
  uplink.emit('usage', { turnId: 'turn-2', requestId: 'req-1', model: 'gpt-5', uncachedInput: 800, cachedRead: 200, output: 50 });
  uplink.emit('turn_end', { turnId: 'turn-2', stopReason: 'end_turn' });
  const idleSeq = uplink.emit('idle', { turnId: 'turn-2' });
  await uplink.waitForAck(idleSeq);

  const messages = allEvents.filter(e => e.type === 'message');
  assert.equal(messages.length, 4);
  assert.equal(new Set(messages.map(m => m.messageId)).size, 4, 'all messageIds must be unique');

  assert.deepEqual(messages[0].message, {
    type: 'assistant',
    content: 'Running tools...',
    toolCalls: [
      { id: 'tc1', name: 'shell', arguments: '{"command":"ls -la"}' },
      { id: 'tc2', name: 'read', arguments: '{"path":"README.md"}' },
    ],
    model: 'gpt-5',
    stopReason: 'tool_use',
  });
  assert.deepEqual(messages[1].message, {
    type: 'tool',
    toolCallId: 'tc1',
    content: 'file1.txt',
  });
  assert.deepEqual(messages[2].message, {
    type: 'tool',
    toolCallId: 'tc2',
    content: 'ENOENT',
    isError: true,
  });
  assert.deepEqual(messages[3].message, {
    type: 'assistant',
    content: 'Done!',
    reasoning: 'Saw ENOENT',
    model: 'gpt-5',
    stopReason: 'end_turn',
    inputTokens: 1000,
  });

  // Verify ordering: assistant1 < tool1 < tool_call_end(tc1) < tool2 < tool_call_end(tc2) < assistant2 < turn_end < idle
  const idx = pred => allEvents.findIndex(pred);
  assert.ok(idx(e => e === messages[0]) < idx(e => e === messages[1]));
  assert.ok(idx(e => e === messages[1]) < idx(e => e.type === 'tool_call_end' && e.toolCallId === 'tc1'));
  assert.ok(idx(e => e === messages[2]) < idx(e => e.type === 'tool_call_end' && e.toolCallId === 'tc2'));
  assert.ok(idx(e => e === messages[3]) < idx(e => e.type === 'turn_end'));
});

test('v2 uplink: interleaved thinking blocks and text after unended tool_call split cleanly into separate assistant messages', async t => {
  const { uplink, allEvents } = await createUplinkHarness(t);

  uplink.emit('turn_start', { turnId: 't-split', deliveryIds: ['d1'], model: 'm1' });
  uplink.emit('thinking_start', { turnId: 't-split' });
  uplink.emit('thinking_delta', { turnId: 't-split', delta: 'First thought' });
  uplink.emit('thinking_end', { turnId: 't-split' });
  uplink.emit('text_delta', { turnId: 't-split', delta: 'First text' });
  // Second thinking block splits out first assistant message
  uplink.emit('thinking_start', { turnId: 't-split' });
  uplink.emit('thinking_delta', { turnId: 't-split', delta: 'Second thought' });
  uplink.emit('thinking_end', { turnId: 't-split' });
  uplink.emit('tool_call_start', { turnId: 't-split', toolCallId: 'async-sub', name: 'subagent', input: { task: 'bg' } });
  // Text after tool_call_start (before tool_call_end, e.g. async subagent) splits out tool_use message
  uplink.emit('text_delta', { turnId: 't-split', delta: 'Launched background task.' });
  // Steer splits out current draft
  uplink.emit('interleave_start', { turnId: 't-split', messageIds: ['u2'] });
  uplink.emit('text_delta', { turnId: 't-split', delta: 'After steer.' });
  uplink.emit('turn_end', { turnId: 't-split', stopReason: 'end_turn' });
  const seq = uplink.emit('idle', { turnId: 't-split' });
  await uplink.waitForAck(seq);

  const msgs = allEvents.filter(e => e.type === 'message').map(e => e.message);
  assert.deepEqual(msgs, [
    { type: 'assistant', content: 'First text', reasoning: 'First thought', model: 'm1' },
    { type: 'assistant', content: null, reasoning: 'Second thought', toolCalls: [{ id: 'async-sub', name: 'subagent', arguments: '{"task":"bg"}' }], model: 'm1', stopReason: 'tool_use' },
    { type: 'assistant', content: 'Launched background task.', model: 'm1' },
    { type: 'assistant', content: 'After steer.', model: 'm1', stopReason: 'end_turn' },
  ]);
});

test('v2 uplink: subagent isolation across root and multiple concurrent subagents (including post-root-idle child)', async t => {
  const { uplink, allEvents } = await createUplinkHarness(t);

  uplink.emit('turn_start', { turnId: 'root-turn', deliveryIds: ['d1'], model: 'root-model' });
  uplink.emit('text_delta', { turnId: 'root-turn', delta: 'Delegating...' });
  uplink.emit('tool_call_start', { turnId: 'root-turn', toolCallId: 'sub-a', name: 'subagent', input: { task: 'A' } });
  uplink.emit('tool_call_start', { turnId: 'root-turn', toolCallId: 'sub-b', name: 'subagent', input: { task: 'B' } });

  // Subagent A starts & streams interleaved with Subagent B and root
  uplink.emit('turn_start', { turnId: 'root-turn', subagentToolCallId: 'sub-a', deliveryIds: [], model: 'child-model-a' });
  uplink.emit('turn_start', { turnId: 'root-turn', subagentToolCallId: 'sub-b', deliveryIds: [], model: 'child-model-b' });
  uplink.emit('thinking_start', { turnId: 'root-turn', subagentToolCallId: 'sub-a' });
  uplink.emit('thinking_delta', { turnId: 'root-turn', subagentToolCallId: 'sub-a', delta: 'A thinking' });
  uplink.emit('text_delta', { turnId: 'root-turn', subagentToolCallId: 'sub-b', delta: 'B part 1 ' });
  uplink.emit('text_delta', { turnId: 'root-turn', subagentToolCallId: 'sub-a', delta: 'A result' });
  uplink.emit('tool_call_start', { turnId: 'root-turn', subagentToolCallId: 'sub-b', toolCallId: 'b-tool', name: 'grep', input: { pattern: 'foo' } });
  uplink.emit('tool_call_end', { turnId: 'root-turn', subagentToolCallId: 'sub-b', toolCallId: 'b-tool', output: 'match.ts:1' });

  // Subagent A finishes while root and Subagent B are still open
  uplink.emit('turn_end', { turnId: 'root-turn', subagentToolCallId: 'sub-a', stopReason: 'end_turn', model: 'child-model-a' });
  uplink.emit('tool_call_end', { turnId: 'root-turn', toolCallId: 'sub-a', output: 'A result' });

  // Root finishes and goes idle while async Subagent B is still running!
  uplink.emit('text_delta', { turnId: 'root-turn', delta: 'Waiting on B.' });
  uplink.emit('turn_end', { turnId: 'root-turn', stopReason: 'end_turn', model: 'root-model' });
  uplink.emit('idle', { turnId: 'root-turn' });

  // Subagent B continues and finishes AFTER root idle
  uplink.emit('text_delta', { turnId: 'root-turn', subagentToolCallId: 'sub-b', delta: 'B final' });
  const endB = uplink.emit('turn_end', { turnId: 'root-turn', subagentToolCallId: 'sub-b', stopReason: 'end_turn', model: 'child-model-b', inputTokens: 500 });
  await uplink.waitForAck(endB);

  const rootMsgs = allEvents.filter(e => e.type === 'message' && !e.subagentToolCallId).map(e => e.message);
  const subAMsgs = allEvents.filter(e => e.type === 'message' && e.subagentToolCallId === 'sub-a').map(e => e.message);
  const subBMsgs = allEvents.filter(e => e.type === 'message' && e.subagentToolCallId === 'sub-b').map(e => e.message);

  assert.deepEqual(rootMsgs, [
    {
      type: 'assistant',
      content: 'Delegating...',
      toolCalls: [
        { id: 'sub-a', name: 'subagent', arguments: '{"task":"A"}' },
        { id: 'sub-b', name: 'subagent', arguments: '{"task":"B"}' },
      ],
      model: 'root-model',
      stopReason: 'tool_use',
    },
    { type: 'tool', toolCallId: 'sub-a', content: 'A result' },
    { type: 'assistant', content: 'Waiting on B.', model: 'root-model', stopReason: 'end_turn' },
  ]);
  assert.deepEqual(subAMsgs, [
    { type: 'assistant', content: 'A result', reasoning: 'A thinking', model: 'child-model-a', stopReason: 'end_turn' },
  ]);
  assert.deepEqual(subBMsgs, [
    {
      type: 'assistant',
      content: 'B part 1 ',
      toolCalls: [{ id: 'b-tool', name: 'grep', arguments: '{"pattern":"foo"}' }],
      model: 'child-model-b',
      stopReason: 'tool_use',
    },
    { type: 'tool', toolCallId: 'b-tool', content: 'match.ts:1' },
    { type: 'assistant', content: 'B final', model: 'child-model-b', stopReason: 'end_turn', inputTokens: 500 },
  ]);
});

test('v2 uplink: compaction, error flush ordering, cancellation stopReason mapping, AGY post-turn_end tool_call_end, and empty no-op', async t => {
  const { uplink, allEvents } = await createUplinkHarness(t);

  // 1. Empty turn (no content/reasoning/tools) emits ZERO message events
  uplink.emit('turn_start', { turnId: 't-empty', deliveryIds: ['d0'], model: 'm1' });
  uplink.emit('ack', { turnId: 't-empty', deliveryId: 'd0' });
  uplink.emit('text_delta', { turnId: 't-empty', delta: '' });
  uplink.emit('thinking_delta', { turnId: 't-empty', delta: '' });
  uplink.emit('turn_end', { turnId: 't-empty', stopReason: 'end_turn' });
  uplink.emit('idle', { turnId: 't-empty' });

  // 2. Error mid-stream flushes partial assistant strictly BEFORE error event
  uplink.emit('turn_start', { turnId: 't-err', deliveryIds: ['d1'], model: 'm1' });
  uplink.emit('text_delta', { turnId: 't-err', delta: 'Partial answer before error' });
  uplink.emit('error', { turnId: 't-err', message: 'Upstream 429', errorCode: 'quota_exhausted' });
  uplink.emit('turn_end', { turnId: 't-err', stopReason: 'error' });
  uplink.emit('idle', { turnId: 't-err' });

  // 3. Cancellation with open tool call + post-turn_end tool_call_end (AGY pattern)
  uplink.emit('turn_start', { turnId: 't-cancel', deliveryIds: ['d2'], model: 'm1' });
  uplink.emit('tool_call_start', { turnId: 't-cancel', toolCallId: 'tc-open', name: 'shell', input: { command: 'sleep 99' } });
  uplink.emit('turn_end', { turnId: 't-cancel', stopReason: 'cancelled' });
  uplink.emit('tool_call_end', { turnId: 't-cancel', toolCallId: 'tc-open', output: 'partial stdout', error: 'Tool stopped before reporting a result' });
  uplink.emit('idle', { turnId: 't-cancel' });

  // 4. Unsealed partial flushed directly by idle (no turn_end) + compaction with and without turnId
  uplink.emit('turn_start', { turnId: 't-compact', deliveryIds: ['d3'], model: 'm1' });
  uplink.emit('text_delta', { turnId: 't-compact', delta: 'Before compaction' });
  uplink.emit('compaction', { turnId: 't-compact', summary: 'Compacted summary', droppedCount: 12, tokensBefore: 50000, tokensAfter: 8000 });
  uplink.emit('text_delta', { turnId: 't-compact', delta: 'Flushed by idle only' });
  uplink.emit('idle', { turnId: 't-compact' });
  const compactNoTurn = uplink.emit('compaction', { summary: 'Standalone compaction' });
  await uplink.waitForAck(compactNoTurn);

  // No raw compaction events on wire; only type:'message' compaction
  assert.equal(allEvents.filter(e => e.type === 'compaction').length, 0);

  // Empty turn produced zero messages
  assert.equal(allEvents.filter(e => e.type === 'message' && e.turnId === 't-empty').length, 0);

  // Error turn: message strictly before error, no duplicate on turn_end
  const errTurnEvents = allEvents.filter(e => e.turnId === 't-err');
  const errMsgIdx = errTurnEvents.findIndex(e => e.type === 'message');
  const errEvtIdx = errTurnEvents.findIndex(e => e.type === 'error');
  assert.equal(errTurnEvents.filter(e => e.type === 'message').length, 1);
  assert.ok(errMsgIdx >= 0 && errMsgIdx < errEvtIdx);
  assert.deepEqual(errTurnEvents[errMsgIdx].message, {
    type: 'assistant',
    content: 'Partial answer before error',
    model: 'm1',
    stopReason: 'error',
  });

  // Cancel turn: turn_end keeps stopReason:'cancelled', assistant message maps to valid enum 'end_turn',
  // and post-turn_end tool_call_end still emits tool message before idle
  const cancelEvents = allEvents.filter(e => e.turnId === 't-cancel');
  assert.equal(cancelEvents.find(e => e.type === 'turn_end').stopReason, 'cancelled');
  const cancelMsgs = cancelEvents.filter(e => e.type === 'message').map(e => e.message);
  assert.deepEqual(cancelMsgs, [
    {
      type: 'assistant',
      content: null,
      toolCalls: [{ id: 'tc-open', name: 'shell', arguments: '{"command":"sleep 99"}' }],
      model: 'm1',
      stopReason: 'end_turn',
    },
    {
      type: 'tool',
      toolCallId: 'tc-open',
      content: 'partial stdout',
      isError: true,
    },
  ]);

  // Compaction & idle flush
  const compactMsgs = allEvents.filter(e => e.type === 'message' && e.turnId === 't-compact');
  assert.deepEqual(compactMsgs.map(e => e.message), [
    { type: 'assistant', content: 'Before compaction', model: 'm1' },
    { type: 'compaction', summary: 'Compacted summary', droppedCount: 12, tokensBefore: 50000, tokensAfter: 8000 },
    { type: 'assistant', content: 'Flushed by idle only', model: 'm1', stopReason: 'end_turn' },
  ]);
  const idleCompactIdx = allEvents.findIndex(e => e.type === 'idle' && e.turnId === 't-compact');
  assert.ok(allEvents.indexOf(compactMsgs[2]) < idleCompactIdx, 'message must precede idle');

  const standaloneCompact = allEvents.find(e => e.type === 'message' && e.message.summary === 'Standalone compaction');
  assert.ok(standaloneCompact);
  assert.equal(standaloneCompact.turnId, undefined);
});

test('v2 uplink: HTTP retries preserve exact messageId, seq, protocolVersion: 2, and ordering before turn_end/idle', async t => {
  let attempts = 0;
  const { uplink, batches, allEvents } = await createUplinkHarness(t, {
    batchMs: 50,
    retryMs: 5,
    onPost(body, attempt, res) {
      attempts = attempt;
      if (attempt === 1) {
        json(res, { error: 'transient' }, 503);
        return true;
      }
      if (attempt === 2) {
        // Partial ACK: acknowledge up through the message event, leaving turn_end + idle unacked
        const msgEv = body.events.find(e => e.type === 'message');
        assert.ok(msgEv);
        allEvents.push(...body.events.filter(e => e.seq <= msgEv.seq));
        json(res, { ok: true, ackSeq: msgEv.seq });
        return true;
      }
      // On attempt 3, let default handler accept remaining events (turn_end, idle)
      const tail = body.events;
      allEvents.push(...tail);
      json(res, { ok: true, ackSeq: tail.at(-1).seq });
      return true;
    },
  });

  uplink.emit('turn_start', { turnId: 'retry-turn', deliveryIds: ['d1'], model: 'm1' });
  uplink.emit('text_delta', { turnId: 'retry-turn', delta: 'Idempotent payload' });
  uplink.emit('turn_end', { turnId: 'retry-turn', stopReason: 'end_turn' });
  const idleSeq = uplink.emit('idle', { turnId: 'retry-turn' });
  await uplink.waitForAck(idleSeq);

  assert.equal(attempts, 3);
  assert.equal(batches.length, 3);
  // Attempt 1 and Attempt 2 must carry identical events including exact same messageId and seq
  assert.deepEqual(batches[0], batches[1]);
  const msg1 = batches[0].events.find(e => e.type === 'message');
  const msg2 = batches[1].events.find(e => e.type === 'message');
  assert.ok(msg1 && msg2);
  assert.equal(msg1.messageId, msg2.messageId);
  assert.equal(msg1.seq, msg2.seq);
  // Attempt 3 must contain only the remaining tail strictly after messageId
  assert.deepEqual(batches[2].events.map(e => e.type), ['turn_end', 'idle']);
  assert.ok(msg1.seq < batches[2].events[0].seq);
});

test('BridgeMessageAssembler: flushAll seals unsealed drafts across streams and turn rollover flushes prior turn', () => {
  const assembler = new BridgeMessageAssembler();
  assembler.process('turn_start', { turnId: 't1', model: 'm1' }, 100);
  assembler.process('text_delta', { turnId: 't1', delta: 'Turn 1 partial' }, 101);
  // Transition directly to t2 without turn_end/idle
  const rollover = assembler.process('turn_start', { turnId: 't2', model: 'm2' }, 200);
  assert.equal(rollover.length, 2);
  assert.equal(rollover[0].type, 'message');
  assert.equal(rollover[0].data.turnId, 't1');
  assert.deepEqual(rollover[0].data.message, { type: 'assistant', content: 'Turn 1 partial', model: 'm1' });
  assert.equal(rollover[1].type, 'turn_start');

  // Unsealed drafts on root and child flushed via flushAll
  assembler.process('text_delta', { turnId: 't2', delta: 'Root unsealed' }, 201);
  assembler.process('text_delta', { turnId: 't2', subagentToolCallId: 'c1', delta: 'Child unsealed' }, 202);
  const flushed = assembler.flushAll(300);
  assert.equal(flushed.length, 2);
  assert.equal(flushed[0].data.subagentToolCallId, undefined);
  assert.equal(flushed[0].data.message.content, 'Root unsealed');
  assert.equal(flushed[1].data.subagentToolCallId, 'c1');
  assert.equal(flushed[1].data.message.content, 'Child unsealed');
  assert.deepEqual(assembler.flushAll(301), []);
});


test('P0-1 regression: late tool_call_end from a detached prior turn does not hijack active root turnId or drop active tool results', async t => {
  const { uplink, allEvents } = await createUplinkHarness(t);

  // Turn 1 ('parent') spawns an async subagent and goes idle while child is still detached
  uplink.emit('turn_start', { turnId: 'parent', deliveryIds: ['d1'], model: 'gpt-5' });
  uplink.emit('tool_call_start', { turnId: 'parent', toolCallId: 'spawn-child', name: 'subagent', input: { task: 'bg' } });
  uplink.emit('turn_end', { turnId: 'parent', stopReason: 'end_turn', model: 'gpt-5' });
  uplink.emit('idle', { turnId: 'parent' });

  // Turn 2 ('active-turn') starts and has an active draft + in-flight tool call 'tc-active'
  uplink.emit('turn_start', { turnId: 'active-turn', deliveryIds: ['d2'], model: 'gpt-5' });
  uplink.emit('text_delta', { turnId: 'active-turn', delta: 'Working on active turn...' });
  uplink.emit('tool_call_start', { turnId: 'active-turn', toolCallId: 'tc-active', name: 'shell', input: { command: 'echo ok' } });

  // Detached subagent finishes and emits a late tool_call_end carrying turnId: 'parent' on root stream
  uplink.emit('tool_call_end', { turnId: 'parent', toolCallId: 'spawn-child', output: 'child done' });

  // Active turn's tool call completes and turn finishes normally
  uplink.emit('tool_call_end', { turnId: 'active-turn', toolCallId: 'tc-active', output: 'ok' });
  uplink.emit('text_delta', { turnId: 'active-turn', delta: 'All done.' });
  uplink.emit('turn_end', { turnId: 'active-turn', stopReason: 'end_turn', model: 'gpt-5' });
  const endSeq = uplink.emit('idle', { turnId: 'active-turn' });
  await uplink.waitForAck(endSeq);

  const activeMsgs = allEvents.filter(e => e.type === 'message' && e.turnId === 'active-turn').map(e => e.message);
  assert.deepEqual(activeMsgs, [
    {
      type: 'assistant',
      content: 'Working on active turn...',
      toolCalls: [{ id: 'tc-active', name: 'shell', arguments: '{"command":"echo ok"}' }],
      model: 'gpt-5',
      stopReason: 'tool_use',
    },
    { type: 'tool', toolCallId: 'tc-active', content: 'ok' },
    { type: 'assistant', content: 'All done.', model: 'gpt-5', stopReason: 'end_turn' },
  ]);

  // Late event from 'parent' must NOT have emitted a spurious message during 'active-turn'
  const parentToolMsgs = allEvents.filter(e => e.type === 'message' && e.turnId === 'parent' && e.message.type === 'tool');
  assert.equal(parentToolMsgs.length, 0);

  // Also verify a late tool_call_end arriving while stream is idle (state.turnId === undefined) does not hijack a subsequent turn
  uplink.emit('tool_call_end', { turnId: 'parent', toolCallId: 'spawn-child-2', output: 'late after idle' });
  uplink.emit('text_delta', { turnId: 'turn-3', delta: 'Fresh turn without turn_start' });
  const end3 = uplink.emit('turn_end', { turnId: 'turn-3', stopReason: 'end_turn' });
  await uplink.waitForAck(end3);
  const turn3Msgs = allEvents.filter(e => e.type === 'message' && e.turnId === 'turn-3').map(e => e.message);
  assert.deepEqual(turn3Msgs, [
    { type: 'assistant', content: 'Fresh turn without turn_start', model: 'gpt-5', stopReason: 'end_turn' },
  ]);
});

test('P0-2 regression: every emitted type:message event stays strictly under MAX_MESSAGE_BYTES (<= 512 KiB) across huge text/reasoning, many large tool calls, in-place tool growth, oversized tool output, and oversized compaction', async t => {
  const { uplink, allEvents } = await createUplinkHarness(t);

  uplink.emit('turn_start', { turnId: 'big-turn', deliveryIds: ['d1'], model: 'claude-opus-4-7' });

  // 1. Multi-chunk huge reasoning + huge single text_delta (> 1.1 MiB) with multi-byte UTF-8 emojis (surrogate pairs)
  const chunk300k = 'A'.repeat(300 * 1024);
  uplink.emit('thinking_start', { turnId: 'big-turn' });
  uplink.emit('thinking_delta', { turnId: 'big-turn', delta: chunk300k });
  uplink.emit('thinking_delta', { turnId: 'big-turn', delta: chunk300k });
  uplink.emit('thinking_end', { turnId: 'big-turn' });

  const hugeText = '🚀'.repeat(160 * 1024) + 'END'; // 640 KiB UTF-8 in a single delta
  uplink.emit('text_delta', { turnId: 'big-turn', delta: hugeText });

  // 2. Many large parallel tool calls + in-place growth of one tool call + oversized single tool argument
  for (let i = 0; i < 4; i++) {
    uplink.emit('tool_call_start', {
      turnId: 'big-turn',
      toolCallId: `big-tc-${i}`,
      name: 'write',
      input: { path: `f${i}.txt`, content: 'X'.repeat(200 * 1024) },
    });
  }
  // In-place AGY-style growth on the last tool call pushing it over budget alongside any sibling
  uplink.emit('tool_call_start', {
    turnId: 'big-turn',
    toolCallId: 'big-tc-3',
    name: 'write',
    input: { path: 'f3.txt', content: 'Y'.repeat(700 * 1024) },
  });

  // 3. Oversized tool_call_end output (> 1 MiB)
  for (let i = 0; i < 4; i++) {
    uplink.emit('tool_call_end', {
      turnId: 'big-turn',
      toolCallId: `big-tc-${i}`,
      output: i === 3 ? 'Z'.repeat(1100 * 1024) : `ok-${i}`,
    });
  }

  // 4. Oversized compaction summary (> 1 MiB)
  uplink.emit('compaction', {
    turnId: 'big-turn',
    summary: 'S'.repeat(1100 * 1024),
    droppedCount: 50,
  });

  uplink.emit('turn_end', { turnId: 'big-turn', stopReason: 'end_turn' });
  const idleSeq = uplink.emit('idle', { turnId: 'big-turn' });
  await uplink.waitForAck(idleSeq);

  const msgEvents = allEvents.filter(e => e.type === 'message');
  assert.ok(msgEvents.length >= 6, 'oversized stream must split into multiple bounded messages');
  for (const ev of msgEvents) {
    const bytes = Buffer.byteLength(JSON.stringify(ev), 'utf8');
    assert.ok(bytes <= MAX_MESSAGE_BYTES, `message event ${ev.message.type} exceeded MAX_MESSAGE_BYTES: ${bytes} > ${MAX_MESSAGE_BYTES}`);
  }

  // Verify full hugeText was preserved across split assistant messages without losing characters or splitting surrogates
  const reconstructedText = msgEvents
    .filter(e => e.message.type === 'assistant' && e.message.content)
    .map(e => e.message.content)
    .join('');
  assert.equal(reconstructedText, hugeText);

  // Verify all 4 tool calls produced tool results (none lost during split/in-place growth)
  const toolMsgs = msgEvents.filter(e => e.message.type === 'tool');
  assert.deepEqual(toolMsgs.map(e => e.message.toolCallId), ['big-tc-0', 'big-tc-1', 'big-tc-2', 'big-tc-3']);
  assert.ok(toolMsgs[3].message.content.endsWith('… [truncated]'));

  // Verify oversized tool argument and compaction summary were safely truncated
  const tc3 = msgEvents
    .filter(e => e.message.type === 'assistant' && Array.isArray(e.message.toolCalls))
    .flatMap(e => e.message.toolCalls)
    .find(tc => tc.id === 'big-tc-3');
  assert.ok(tc3 && tc3.arguments.endsWith('… [truncated]'));

  const compactMsg = msgEvents.find(e => e.message.type === 'compaction');
  assert.ok(compactMsg && compactMsg.message.summary.endsWith('… [truncated]'));
});

test('P1-1 regression: usage.model does not overwrite turn_start.model, but serves as fallback when model is unset', async t => {
  const { uplink, allEvents } = await createUplinkHarness(t);

  // Case 1: turn_start sets configured displayable model; usage carries raw upstream billing ID
  uplink.emit('turn_start', { turnId: 't-model-keep', deliveryIds: ['d1'], model: 'gemini-2.5-pro' });
  uplink.emit('text_delta', { turnId: 't-model-keep', delta: 'Hello' });
  uplink.emit('usage', {
    turnId: 't-model-keep',
    requestId: 'req-1',
    model: 'upstream-raw-billing-id-19',
    uncachedInput: 400,
    cachedRead: 100,
    output: 20,
  });
  uplink.emit('turn_end', { turnId: 't-model-keep', stopReason: 'end_turn' });
  uplink.emit('idle', { turnId: 't-model-keep' });

  // Case 2: fresh subagent stream omits model on turn_start; usage.model populates fallback
  uplink.emit('turn_start', { turnId: 't-model-fallback', subagentToolCallId: 'sub-no-model', deliveryIds: [] });
  uplink.emit('text_delta', { turnId: 't-model-fallback', subagentToolCallId: 'sub-no-model', delta: 'Hi from child' });
  uplink.emit('usage', {
    turnId: 't-model-fallback',
    subagentToolCallId: 'sub-no-model',
    requestId: 'req-2',
    model: 'fallback-model',
    uncachedInput: 100,
    output: 10,
  });
  const endSeq = uplink.emit('turn_end', { turnId: 't-model-fallback', subagentToolCallId: 'sub-no-model', stopReason: 'end_turn' });
  await uplink.waitForAck(endSeq);

  const rootMsg = allEvents.find(e => e.type === 'message' && e.turnId === 't-model-keep');
  assert.equal(rootMsg.message.model, 'gemini-2.5-pro');
  assert.equal(rootMsg.message.inputTokens, 500);

  const childMsg = allEvents.find(e => e.type === 'message' && e.subagentToolCallId === 'sub-no-model');
  assert.equal(childMsg.message.model, 'fallback-model');
  assert.equal(childMsg.message.inputTokens, 100);
});

test('P2-3 regression: passthrough type:message records assistant toolCalls and backfills turnId', async t => {
  const { uplink, allEvents } = await createUplinkHarness(t);

  uplink.emit('turn_start', { turnId: 't-pass', deliveryIds: ['d1'], model: 'm1' });
  // Direct passthrough assistant message omitting turnId
  uplink.emit('message', {
    message: {
      type: 'assistant',
      content: null,
      toolCalls: [{ id: 'raw-tc-1', name: 'shell', arguments: '{"command":"pwd"}' }],
      stopReason: 'tool_use',
    },
  });
  // Subsequent tool_call_end must recognize raw-tc-1 and emit a tool message
  uplink.emit('tool_call_end', { turnId: 't-pass', toolCallId: 'raw-tc-1', output: '/tmp' });
  const endSeq = uplink.emit('idle', { turnId: 't-pass' });
  await uplink.waitForAck(endSeq);

  const msgs = allEvents.filter(e => e.type === 'message');
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].turnId, 't-pass');
  assert.equal(msgs[0].message.toolCalls[0].id, 'raw-tc-1');
  assert.deepEqual(msgs[1].message, { type: 'tool', toolCallId: 'raw-tc-1', content: '/tmp' });
});


test('Round 2 regressions (P1-1, P2-1, P2-2): exact surrogate-pair binary search, exact tool/compaction byte budgets, and idle compaction passthrough', async t => {
  const { uplink, allEvents } = await createUplinkHarness(t);

  // P1-1a: '🚀'.repeat(130_049) truncation in tool output retains >500 KiB (~520 KiB, NOT ~260 KiB) with zero broken surrogates
  const rocketsTrunc = '🚀'.repeat(130_049); // 520,196 UTF-8 bytes (just over 508 KiB = 520,192 bytes)
  uplink.emit('turn_start', { turnId: 't-surrogate', deliveryIds: ['d1'], model: 'm1' });
  uplink.emit('tool_call_start', { turnId: 't-surrogate', toolCallId: 'tc-rockets', name: 'read', input: { path: 'r.txt' } });
  uplink.emit('tool_call_end', { turnId: 't-surrogate', toolCallId: 'tc-rockets', output: rocketsTrunc });

  // P1-1b: '🚀'.repeat(131_073) in text_delta splits into EXACTLY 2 assistant messages (NOT 18) and concatenates losslessly
  const rocketsSplit = '🚀'.repeat(131_073); // 524,292 UTF-8 bytes
  uplink.emit('text_delta', { turnId: 't-surrogate', delta: rocketsSplit });

  // P2-1: compaction with large meta accounts for meta bytes so total event stays <= MAX_MESSAGE_BYTES
  uplink.emit('compaction', {
    turnId: 't-surrogate',
    summary: 'M'.repeat(500 * 1024),
    meta: { detail: 'D'.repeat(100 * 1024) },
  });

  // P2-1: tool call with max-length 512-char multi-byte name + oversized arguments stays <= MAX_MESSAGE_BYTES
  uplink.emit('tool_call_start', {
    turnId: 't-surrogate',
    toolCallId: 'tc-longname',
    name: '🔧'.repeat(256),
    input: { data: 'Q'.repeat(600 * 1024) },
  });
  uplink.emit('turn_end', { turnId: 't-surrogate', stopReason: 'end_turn' });
  uplink.emit('idle', { turnId: 't-surrogate' });

  // P2-2: idle passthrough compaction message with old turnId must NOT re-bind state.turnId for a subsequent turn
  uplink.emit('message', { turnId: 'old-turn', message: { type: 'compaction', summary: 'Idle compaction' } });
  uplink.emit('text_delta', { turnId: 't-after-compact', delta: 'Works cleanly' });
  const endSeq = uplink.emit('turn_end', { turnId: 't-after-compact', stopReason: 'end_turn' });
  await uplink.waitForAck(endSeq);

  const msgEvents = allEvents.filter(e => e.type === 'message');
  for (const ev of msgEvents) {
    const bytes = Buffer.byteLength(JSON.stringify(ev), 'utf8');
    assert.ok(bytes <= MAX_MESSAGE_BYTES, `message exceeded MAX_MESSAGE_BYTES: ${bytes} > ${MAX_MESSAGE_BYTES}`);
  }

  // Assert P1-1a: tool output retained > 500 KiB and has no lone surrogates
  const rocketTool = msgEvents.find(e => e.message.type === 'tool' && e.message.toolCallId === 'tc-rockets');
  assert.ok(rocketTool);
  assert.ok(rocketTool.message.content.endsWith('… [truncated]'));
  const retainedBytes = Buffer.byteLength(rocketTool.message.content, 'utf8');
  assert.ok(retainedBytes > 500 * 1024, `expected >500 KiB retained, got ${retainedBytes}`);
  assert.equal(rocketTool.message.content.isWellFormed(), true, 'truncated string must contain zero broken surrogates');

  // Assert P1-1b: rocketsSplit produced EXACTLY 2 assistant text messages concatenating losslessly
  const rocketTextMsgs = msgEvents.filter(e => e.turnId === 't-surrogate' && e.message.type === 'assistant' && e.message.content);
  assert.equal(rocketTextMsgs.length, 2, `expected exactly 2 split assistant messages, got ${rocketTextMsgs.length}`);
  assert.equal(rocketTextMsgs.map(e => e.message.content).join(''), rocketsSplit);
  for (const m of rocketTextMsgs) assert.equal(m.message.content.isWellFormed(), true);

  // Assert P2-1: compaction with large meta preserved meta and truncated summary to stay within MAX_MESSAGE_BYTES
  const compactWithMeta = msgEvents.find(e => e.turnId === 't-surrogate' && e.message.type === 'compaction');
  assert.ok(compactWithMeta && compactWithMeta.meta?.detail?.length === 100 * 1024);
  assert.ok(compactWithMeta.message.summary.endsWith('… [truncated]'));

  // Assert P2-2: turn after idle compaction passthrough assembled cleanly
  const afterCompact = msgEvents.find(e => e.turnId === 't-after-compact' && e.message.type === 'assistant');
  assert.ok(afterCompact);
  assert.equal(afterCompact.message.content, 'Works cleanly');
});

test('BridgeMessageAssembler and HttpUplink pass through subagent heartbeat without polluting message streams', async t => {
  const assembler = new BridgeMessageAssembler();
  assembler.process('turn_start', { turnId: 't-hb', subagentToolCallId: 'sub-hb', deliveryIds: [], model: 'child-m' }, 100);
  assembler.process('text_delta', { turnId: 't-hb', subagentToolCallId: 'sub-hb', delta: 'Part 1 ' }, 101);
  const hbOut = assembler.process('heartbeat', { turnId: 't-hb', subagentToolCallId: 'sub-hb' }, 102);
  assert.deepEqual(hbOut, [{ type: 'heartbeat', data: { turnId: 't-hb', subagentToolCallId: 'sub-hb' } }]);
  assembler.process('text_delta', { turnId: 't-hb', subagentToolCallId: 'sub-hb', delta: 'Part 2' }, 103);
  const endOut = assembler.process('turn_end', { turnId: 't-hb', subagentToolCallId: 'sub-hb', stopReason: 'end_turn' }, 104);
  const assembledMsg = endOut.find(e => e.type === 'message');
  assert.ok(assembledMsg);
  assert.equal(assembledMsg.data.subagentToolCallId, 'sub-hb');
  assert.equal(assembledMsg.data.message.content, 'Part 1 Part 2');
  assert.equal(assembler.flushAll(105).length, 0);

  // Also verify standalone subagent heartbeat without prior turn_start creates no draft or message.
  const standaloneOut = assembler.process('heartbeat', { turnId: 't-hb-2', subagentToolCallId: 'sub-unknown' }, 106);
  assert.deepEqual(standaloneOut, [{ type: 'heartbeat', data: { turnId: 't-hb-2', subagentToolCallId: 'sub-unknown' } }]);
  assert.equal(assembler.flushAll(107).length, 0);

  // End-to-end through HttpUplink to /api/bridge/events.
  const { uplink, allEvents } = await createUplinkHarness(t);
  uplink.emit('turn_start', { turnId: 't-up', deliveryIds: ['d1'], model: 'root-m' });
  uplink.emit('turn_start', { turnId: 't-up', subagentToolCallId: 'sub-up', deliveryIds: [], model: 'child-m' });
  uplink.emit('turn_end', { turnId: 't-up', stopReason: 'end_turn' });
  uplink.emit('idle', { turnId: 't-up' });
  uplink.emit('text_delta', { turnId: 't-up', subagentToolCallId: 'sub-up', delta: 'Hello ' });
  uplink.emit('heartbeat', { turnId: 't-up', subagentToolCallId: 'sub-up' });
  uplink.emit('text_delta', { turnId: 't-up', subagentToolCallId: 'sub-up', delta: 'world' });
  const endSeq = uplink.emit('turn_end', { turnId: 't-up', subagentToolCallId: 'sub-up', stopReason: 'end_turn' });
  await uplink.waitForAck(endSeq);

  const hbEvents = allEvents.filter(e => e.type === 'heartbeat');
  assert.equal(hbEvents.length, 1);
  assert.equal(hbEvents[0].turnId, 't-up');
  assert.equal(hbEvents[0].subagentToolCallId, 'sub-up');

  const childMsgs = allEvents.filter(e => e.type === 'message' && e.subagentToolCallId === 'sub-up');
  assert.equal(childMsgs.length, 1);
  assert.equal(childMsgs[0].message.content, 'Hello world');
});
