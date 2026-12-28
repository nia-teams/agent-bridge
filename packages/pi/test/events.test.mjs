import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  JsonlDecoder,
  LegacyTurnCompletion,
  PiTranscript,
  piFailure,
  promptDisposition,
  steerDisposition,
  validatePiOptions,
} from '../dist/index.js';

test('JsonlDecoder handles chunk boundaries, CRLF, and rejects invalid records', () => {
  const decoder = new JsonlDecoder();
  const records = [];
  const raw = `${JSON.stringify({ type: 'agent_start' })}\r\n${JSON.stringify({ type: 'text', v: '你好' })}\n`;
  const bytes = Buffer.from(raw, 'utf8');
  for (let i = 0; i < bytes.length; i += 3) {
    decoder.push(bytes.subarray(i, i + 3), rec => records.push(rec));
  }
  assert.deepEqual(records, [{ type: 'agent_start' }, { type: 'text', v: '你好' }]);
  assert.throws(() => decoder.push(Buffer.from('{"noType":1}\n'), () => {}), /Invalid Pi RPC record/);
});

test('promptDisposition and steerDisposition handle modern and legacy shapes', () => {
  assert.equal(promptDisposition(undefined), 'legacy');
  assert.equal(promptDisposition({}), 'legacy');
  assert.equal(promptDisposition({ disposition: 'started' }), 'started');
  assert.equal(promptDisposition({ disposition: 'queued' }), 'queued');
  assert.equal(promptDisposition({ disposition: 'handled' }), 'handled');
  assert.throws(() => promptDisposition({ disposition: 'other' }), /Invalid Pi RPC prompt disposition/);

  assert.equal(steerDisposition(undefined), 'queued');
  assert.equal(steerDisposition({ disposition: 'handled' }), 'handled');
  assert.equal(steerDisposition({ disposition: 'queued' }), 'queued');
  assert.throws(() => steerDisposition({ disposition: 'bad' }), /Invalid Pi RPC steer disposition/);
});

test('LegacyTurnCompletion tracks retries, compaction willRetry, and revision races', () => {
  const legacy = new LegacyTurnCompletion();
  assert.equal(legacy.hasRunBoundary, false);
  legacy.observe({ type: 'agent_start' }, 10);
  assert.equal(legacy.hasRunBoundary, true);
  assert.equal(legacy.canCheck(500, 200), false);
  legacy.observe({ type: 'agent_end' }, 100);
  assert.equal(legacy.canCheck(250, 200), false);
  assert.equal(legacy.canCheck(300, 200), true);

  // Retry invalidates ended state until next agent_end
  legacy.observe({ type: 'auto_retry_start' }, 310);
  legacy.observe({ type: 'auto_retry_end' }, 320);
  assert.equal(legacy.canCheck(1000, 200), false);

  legacy.observe({ type: 'agent_end' }, 400);
  const rev = legacy.revision;
  assert.equal(legacy.acceptState({ isStreaming: false, isCompacting: false, pendingMessageCount: 0 }, rev), true);
  assert.equal(legacy.acceptState({ isStreaming: true, isCompacting: false, pendingMessageCount: 0 }, rev), false);
  assert.equal(legacy.acceptState({ isStreaming: false, isCompacting: false, pendingMessageCount: 0 }, rev - 1), false);
});

test('validatePiOptions enforces non-empty flags, valid thinking levels, and --provider requires --model', () => {
  assert.doesNotThrow(() => validatePiOptions({ cwd: '/tmp', provider: 'anthropic', model: 'claude-sonnet-4-5', thinking: 'high' }));
  assert.throws(() => validatePiOptions({ provider: 'anthropic' }), /--provider requires --model/);
  assert.throws(() => validatePiOptions({ thinking: 'ultra' }), /Invalid --thinking/);
  assert.throws(() => validatePiOptions({ model: '  ' }), /--model must not be empty/);
  assert.throws(() => validatePiOptions({ piBin: '' }), /--pi-bin must not be empty/);
});

test('piFailure classifies auth, quota, and context overflow errors', () => {
  assert.equal(piFailure(new Error('HTTP 401 Unauthorized')).errorCode, 'auth_invalid');
  assert.equal(piFailure(new Error('429 Too Many Requests: rate_limit_exceeded')).errorCode, 'quota_exhausted');
  assert.equal(piFailure(new Error('context_length_exceeded: maximum context length')).code, 'context_window_exceeded');
  const plain = piFailure(new Error('Something went wrong'));
  assert.equal(plain.errorCode, undefined);
  assert.equal(plain.code, undefined);
  assert.equal(plain.message, 'Something went wrong');
});

test('PiTranscript maps streaming thinking, text, tools, usage, compaction, and close cleanup', () => {
  const events = [];
  const transcript = new PiTranscript((type, data) => events.push({ type, ...data }), 'claude-sonnet-4-5', ['s1', 't1']);

  transcript.receive({ type: 'message_start', message: { role: 'assistant' } });
  transcript.receive({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'plan' } });
  transcript.receive({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hello' } });
  transcript.receive({
    type: 'tool_execution_start',
    toolCallId: 'tc1',
    toolName: 'nia_call_tool',
    args: { name: 'mac_read', arguments: { path: '/tmp/a' } },
  });
  transcript.receive({
    type: 'tool_execution_end',
    toolCallId: 'tc1',
    toolName: 'nia_call_tool',
    result: { content: [{ type: 'text', text: 'file contents' }] },
    isError: false,
  });
  // send_message should NOT emit an activity event
  transcript.receive({
    type: 'tool_execution_start',
    toolCallId: 'tc2',
    toolName: 'send_message',
    args: { content: 'hi' },
  });
  transcript.receive({
    type: 'message_end',
    message: {
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      stopReason: 'stop',
      usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 10 },
      content: [{ type: 'text', text: 'hello' }],
    },
  });
  transcript.receive({
    type: 'compaction_end',
    reason: 'threshold',
    aborted: false,
    result: { summary: 'summary text', tokensBefore: 50000 },
  });
  // Close should seal unclosed tc2 with an error
  transcript.close();

  assert.deepEqual(
    events.map(e => e.type),
    [
      'thinking_start',
      'thinking_delta',
      'thinking_end',
      'text_delta',
      'tool_call_start',
      'activity',
      'tool_call_end',
      'tool_call_start',
      'usage',
      'compaction',
      'tool_call_end',
    ],
  );
  const activity = events.find(e => e.type === 'activity');
  assert.equal(activity.toolName, 'mac_read');
  assert.deepEqual(activity.arguments, { path: '/tmp/a' });

  const usage = events.find(e => e.type === 'usage');
  assert.equal(usage.uncachedInput, 110);
  assert.equal(usage.cachedRead, 30);
  assert.equal('cachedWrite' in usage, false);
  assert.equal(usage.output, 20);
  assert.equal(transcript.inputTokens, 140);

  const unclosedEnd = events.at(-1);
  assert.equal(unclosedEnd.toolCallId, 'tc2');
  assert.match(unclosedEnd.error, /stopped before reporting/);
});

function assertStrictBridgeEvent(event) {
  const allowedByType = {
    thinking_start: new Set(['type']),
    thinking_delta: new Set(['type', 'delta']),
    thinking_end: new Set(['type']),
    text_delta: new Set(['type', 'delta']),
    tool_input_start: new Set(['type', 'toolCallId', 'name']),
    tool_input_delta: new Set(['type', 'toolCallId', 'partial_json']),
    tool_call_start: new Set(['type', 'toolCallId', 'name', 'input']),
    tool_call_end: new Set(['type', 'toolCallId', 'output', 'error', 'durationMs']),
    activity: new Set(['type', 'label', 'toolName', 'arguments', 'displayState', 'backgroundTaskCount']),
    compaction: new Set(['type', 'summary', 'droppedCount', 'tokensBefore', 'tokensAfter']),
    usage: new Set(['type', 'requestId', 'model', 'uncachedInput', 'cachedRead', 'output', 'thought', 'durationMs']),
  };
  const allowed = allowedByType[event.type];
  assert.ok(allowed, `unexpected event type: ${event.type}`);
  for (const key of Object.keys(event)) {
    assert.ok(allowed.has(key), `unexpected key "${key}" on event "${event.type}"`);
  }
  if (event.type === 'tool_input_start' || event.type === 'tool_call_start') {
    assert.equal(typeof event.toolCallId, 'string');
    assert.ok(event.toolCallId.length >= 1 && event.toolCallId.length <= 256);
    assert.equal(typeof event.name, 'string');
    assert.ok(event.name.length >= 1 && event.name.length <= 512);
  }
  if (event.type === 'activity' && event.toolName !== undefined) {
    assert.equal(typeof event.toolName, 'string');
    assert.ok(event.toolName.length >= 1 && event.toolName.length <= 512);
  }
  if (event.type === 'usage') {
    assert.equal(typeof event.requestId, 'string');
    assert.ok(event.requestId.length >= 1 && event.requestId.length <= 256);
    assert.equal(typeof event.model, 'string');
    assert.ok(event.model.length >= 1 && event.model.length <= 200);
    assert.ok(Number.isSafeInteger(event.uncachedInput) && event.uncachedInput >= 0);
    assert.ok(event.cachedRead === undefined || (Number.isSafeInteger(event.cachedRead) && event.cachedRead >= 0));
    assert.ok(Number.isSafeInteger(event.uncachedInput + (event.cachedRead ?? 0)));
    assert.ok(Number.isSafeInteger(event.output) && event.output >= 0);
  }
}

test('PiTranscript enforces strict server protocol bounds on usage, tool names, and models', () => {
  const events = [];
  const transcript = new PiTranscript((type, data) => events.push({ type, ...data }), '', ['s1', 't2']);

  // 1. toolcall_start with missing/empty name falls back to 'tool'
  transcript.receive({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'toolcall_start',
      contentIndex: 0,
      partial: { content: [{ id: 'tc-empty', name: '' }] },
    },
  });
  // 2. toolcall_delta without prior toolcall_start and missing name falls back to 'tool'
  transcript.receive({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'toolcall_delta',
      contentIndex: 1,
      delta: '{"a":1}',
      partial: { content: [{}, { id: 'tc-delta-empty' }] },
    },
  });
  // 3. Oversized toolName (> 512 chars) is capped at 512 in tool_call_start and activity
  const longToolName = 'x'.repeat(700);
  transcript.receive({
    type: 'tool_execution_start',
    toolCallId: 'tc-long',
    toolName: longToolName,
    args: { k: 'v' },
  });
  transcript.receive({
    type: 'tool_execution_end',
    toolCallId: 'tc-long',
    toolName: longToolName,
    result: 'ok',
    isError: false,
  });
  // 4. Usage with empty model falls back to 'external', folds cacheWrite into uncachedInput, omits cachedWrite
  transcript.receive({
    type: 'message_end',
    message: {
      role: 'assistant',
      model: '   ',
      stopReason: 'stop',
      usage: { input: 25, output: 15, cacheRead: 50, cacheWrite: 75 },
      content: [],
    },
  });
  // 5. Usage with oversized model (> 200 chars) is capped at 200 chars
  const longModel = 'm'.repeat(300);
  transcript.receive({
    type: 'message_end',
    message: {
      role: 'assistant',
      model: longModel,
      stopReason: 'stop',
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 20 },
      content: [],
    },
  });
  // 6. Usage with unsafe integer overflow is ignored rather than emitting invalid payload
  transcript.receive({
    type: 'message_end',
    message: {
      role: 'assistant',
      model: 'valid-model',
      stopReason: 'stop',
      usage: { input: Number.MAX_SAFE_INTEGER, output: 5, cacheRead: 1, cacheWrite: 10 },
      content: [],
    },
  });

  for (const ev of events) {
    assertStrictBridgeEvent(ev);
  }

  const starts = events.filter(e => e.type === 'tool_input_start');
  assert.equal(starts.length, 2);
  assert.equal(starts[0].name, 'tool');
  assert.equal(starts[1].name, 'tool');

  const longStart = events.find(e => e.type === 'tool_call_start' && e.toolCallId === 'tc-long');
  assert.equal(longStart.name.length, 512);
  const longActivity = events.find(e => e.type === 'activity' && e.toolName?.startsWith('xxx'));
  assert.equal(longActivity.toolName.length, 512);

  const usages = events.filter(e => e.type === 'usage');
  assert.equal(usages.length, 2);
  assert.equal(usages[0].model, 'external');
  assert.equal(usages[0].uncachedInput, 100);
  assert.equal(usages[0].cachedRead, 50);
  assert.equal('cachedWrite' in usages[0], false);
  assert.equal(usages[1].model.length, 200);
  assert.equal(usages[1].uncachedInput, 30);
  assert.equal(transcript.inputTokens, 30);
});
