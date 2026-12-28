import test from 'node:test';
import assert from 'node:assert/strict';
import { DshTranscript, dshFailure } from '../dist/index.js';

function createRecorder(model = 'deepseek-reasoner') {
  const emitted = [];
  const transcript = new DshTranscript(
    (type, data = {}) => emitted.push({ type, ...data }),
    model,
    ['1'.repeat(24), 'turn-1'],
  );
  return { emitted, transcript };
}

test('DSH 0.3.x streaming deduplicates committed assistant/message text, thinking, and usage', () => {
  const { emitted, transcript } = createRecorder('deepseek-reasoner');

  transcript.handleStreamFrame({ type: 'start', attemptId: 'att-1', revision: 1, turn: 1, step: 1 });
  transcript.handleStreamFrame({
    type: 'chunk',
    attemptId: 'att-1',
    revision: 1,
    index: 0,
    time: 1000,
    chunk: { type: 'block-start', index: 0, blockType: 'reasoning' },
  });
  transcript.handleStreamFrame({
    type: 'chunk',
    attemptId: 'att-1',
    revision: 1,
    index: 1,
    time: 1001,
    chunk: { type: 'reasoning-delta', index: 0, text: 'step 1 ' },
  });
  transcript.handleStreamFrame({
    type: 'chunk',
    attemptId: 'att-1',
    revision: 1,
    index: 2,
    time: 1002,
    chunk: { type: 'block-start', index: 1, blockType: 'text' },
  });
  transcript.handleStreamFrame({
    type: 'chunk',
    attemptId: 'att-1',
    revision: 1,
    index: 3,
    time: 1003,
    chunk: { type: 'text-delta', index: 1, text: 'hello world' },
  });
  transcript.handleStreamFrame({
    type: 'chunk',
    attemptId: 'att-1',
    revision: 1,
    index: 4,
    time: 1004,
    chunk: {
      type: 'usage',
      usage: { inputTokens: 100, outputTokens: 25, cacheReadTokens: 40, cacheWriteTokens: 15 },
    },
  });

  // Committed durable assistant/message arrives before committed end frame
  transcript.handleSessionEvent({
    type: 'assistant/message',
    data: {
      turn: 1,
      step: 1,
      message: {
        content: [
          { type: 'reasoning', text: 'step 1 ' },
          { type: 'text', text: 'hello world' },
        ],
      },
      usage: { inputTokens: 100, outputTokens: 25, cacheReadTokens: 40, cacheWriteTokens: 15 },
    },
  });
  transcript.handleStreamFrame({
    type: 'end',
    attemptId: 'att-1',
    revision: 1,
    index: 5,
    outcome: { kind: 'committed', eventType: 'assistant/message', seq: 10 },
  });

  assert.equal(emitted.filter(e => e.type === 'thinking_delta').length, 1);
  assert.equal(emitted.filter(e => e.type === 'text_delta').length, 1);
  const usages = emitted.filter(e => e.type === 'usage');
  assert.equal(usages.length, 1);
  // cacheWriteTokens (15) must be folded into uncachedInput (100 + 15 = 115) and cachedWrite must NOT be present!
  assert.equal(usages[0].uncachedInput, 115);
  assert.equal(usages[0].cachedRead, 40);
  assert.equal(usages[0].output, 25);
  assert.equal('cachedWrite' in usages[0], false);
  assert.equal(transcript.inputTokens, 155);
});

test('DSH 0.3.x streaming without usage chunk backfills usage from committed assistant/message', () => {
  const { emitted, transcript } = createRecorder('deepseek-chat');

  transcript.handleStreamFrame({ type: 'start', attemptId: 'att-1', revision: 1, turn: 1, step: 1 });
  transcript.handleStreamFrame({
    type: 'chunk',
    attemptId: 'att-1',
    revision: 1,
    index: 0,
    time: 1000,
    chunk: { type: 'text-delta', index: 0, text: 'streamed' },
  });
  transcript.handleSessionEvent({
    type: 'assistant/message',
    data: {
      turn: 1,
      step: 1,
      message: { content: [{ type: 'text', text: 'streamed' }] },
      usage: { inputTokens: 200, outputTokens: 50, cacheWriteTokens: 30 },
    },
  });

  assert.equal(emitted.filter(e => e.type === 'text_delta').length, 1);
  const usages = emitted.filter(e => e.type === 'usage');
  assert.equal(usages.length, 1);
  assert.equal(usages[0].uncachedInput, 230);
  assert.equal(usages[0].cachedRead, 0);
  assert.equal(usages[0].output, 50);
  assert.equal('cachedWrite' in usages[0], false);
});

test('DSH 0.2.x fallback emits full reasoning, text, tool calls, results, and usage without streaming', () => {
  const { emitted, transcript } = createRecorder('deepseek-chat');

  transcript.handleSessionEvent({
    type: 'assistant/message',
    data: {
      turn: 1,
      message: {
        content: [
          { type: 'thinking', thinking: 'old-format thought' },
          { type: 'text', text: 'full reply' },
        ],
      },
      usage: { input: 50, output: 10, cacheRead: 20, cacheWrite: 5 },
    },
  });
  transcript.handleSessionEvent({
    type: 'tool/call',
    data: { turn: 1, callId: 'call-1', name: 'bash', arguments: '{"cmd":"ls"}' },
  });
  transcript.handleSessionEvent({
    type: 'tool/result',
    data: {
      turn: 1,
      message: { toolCallId: 'call-1', content: [{ type: 'text', text: 'file.txt' }], isError: false },
    },
  });

  assert.deepEqual(
    emitted.filter(e => e.type === 'thinking_delta').map(e => e.delta),
    ['old-format thought'],
  );
  assert.deepEqual(
    emitted.filter(e => e.type === 'text_delta').map(e => e.delta),
    ['full reply'],
  );
  const usage = emitted.find(e => e.type === 'usage');
  assert.equal(usage.uncachedInput, 55);
  assert.equal(usage.cachedRead, 20);
  assert.equal(usage.output, 10);
  assert.equal('cachedWrite' in usage, false);

  const toolStart = emitted.find(e => e.type === 'tool_call_start');
  assert.equal(toolStart.toolCallId, 'call-1');
  assert.equal(toolStart.name, 'bash');
  assert.deepEqual(toolStart.input, { cmd: 'ls' });

  const activity = emitted.find(e => e.type === 'activity');
  assert.equal(activity.toolName, 'bash');

  const toolEnd = emitted.find(e => e.type === 'tool_call_end');
  assert.equal(toolEnd.toolCallId, 'call-1');
  assert.equal(toolEnd.output, 'file.txt');
  assert.equal(toolEnd.error, undefined);
});

test('DSH 0.3.x tool-call-delta streaming + block-end + tool/call deduplicates tool_call_start', () => {
  const { emitted, transcript } = createRecorder('deepseek-chat');

  transcript.handleStreamFrame({ type: 'start', attemptId: 'att-1', revision: 1, turn: 1, step: 1 });
  transcript.handleStreamFrame({
    type: 'chunk',
    attemptId: 'att-1',
    revision: 1,
    index: 0,
    time: 1000,
    chunk: { type: 'tool-call-delta', index: 0, id: 'tc-1', name: 'read_file', argumentsDelta: '{"path":' },
  });
  transcript.handleStreamFrame({
    type: 'chunk',
    attemptId: 'att-1',
    revision: 1,
    index: 1,
    time: 1001,
    chunk: { type: 'tool-call-delta', index: 0, id: 'tc-1', argumentsDelta: '"/tmp/a"}' },
  });
  transcript.handleStreamFrame({
    type: 'chunk',
    attemptId: 'att-1',
    revision: 1,
    index: 2,
    time: 1002,
    chunk: {
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: 'tc-1', name: 'read_file', arguments: '{"path":"/tmp/a"}' },
    },
  });
  // Durable tool/call arrives afterwards; must not duplicate tool_call_start.
  transcript.handleSessionEvent({
    type: 'tool/call',
    data: { turn: 1, callId: 'tc-1', name: 'read_file', arguments: '{"path":"/tmp/a"}' },
  });

  assert.equal(emitted.filter(e => e.type === 'tool_input_start').length, 1);
  assert.equal(emitted.filter(e => e.type === 'tool_input_delta').length, 2);
  assert.equal(emitted.filter(e => e.type === 'tool_call_start').length, 1);
});

test('field boundary validation clamps oversized model/toolName, ignores invalid toolCallId and zero usage, and closes open tools', () => {
  const longModel = 'm'.repeat(300);
  const longToolName = 't'.repeat(700);
  const { emitted, transcript } = createRecorder(longModel);

  assert.equal(transcript.model.length, 200);

  // Empty or >256 char toolCallId in tool-call-delta is ignored (never sent to server)
  transcript.handleStreamFrame({
    type: 'chunk',
    attemptId: 'att-1',
    revision: 1,
    index: 0,
    time: 1000,
    chunk: { type: 'tool-call-delta', index: 0, id: '', name: longToolName, argumentsDelta: '{}' },
  });
  transcript.handleStreamFrame({
    type: 'chunk',
    attemptId: 'att-1',
    revision: 1,
    index: 1,
    time: 1001,
    chunk: { type: 'tool-call-delta', index: 1, id: 'x'.repeat(257), name: longToolName, argumentsDelta: '{}' },
  });
  assert.equal(emitted.filter(e => e.type === 'tool_input_start').length, 0);

  // Zero or invalid usage is omitted
  transcript.handleStreamFrame({
    type: 'chunk',
    attemptId: 'att-1',
    revision: 1,
    index: 2,
    time: 1002,
    chunk: { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } },
  });
  transcript.handleStreamFrame({
    type: 'chunk',
    attemptId: 'att-1',
    revision: 1,
    index: 3,
    time: 1003,
    chunk: { type: 'usage', usage: { inputTokens: -1, outputTokens: 5 } },
  });
  assert.equal(emitted.filter(e => e.type === 'usage').length, 0);

  // Oversized tool name in tool/call is clamped to 512 chars, and unclosed tool is closed on transcript.close()
  transcript.handleSessionEvent({
    type: 'tool/call',
    data: { turn: 1, callId: 'open-1', name: longToolName, arguments: '{}' },
  });
  const started = emitted.find(e => e.type === 'tool_call_start');
  assert.equal(started.name.length, 512);

  transcript.close();
  const ended = emitted.find(e => e.type === 'tool_call_end' && e.toolCallId === 'open-1');
  assert.ok(ended);
  assert.match(ended.error, /stopped before reporting/i);
});

test('abandoned stream attempt resets dedup flags so retry attempt streams cleanly', () => {
  const { emitted, transcript } = createRecorder('deepseek-chat');

  transcript.handleStreamFrame({ type: 'start', attemptId: 'att-1', revision: 1, turn: 1, step: 1 });
  transcript.handleStreamFrame({
    type: 'chunk',
    attemptId: 'att-1',
    revision: 1,
    index: 0,
    time: 1000,
    chunk: { type: 'text-delta', index: 0, text: 'partial' },
  });
  transcript.handleStreamFrame({
    type: 'end',
    attemptId: 'att-1',
    revision: 1,
    index: 1,
    outcome: { kind: 'abandoned' },
  });

  // Fallback committed message after abandonment must not be suppressed
  transcript.handleSessionEvent({
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'retried answer' }] } },
  });

  assert.deepEqual(
    emitted.filter(e => e.type === 'text_delta').map(e => e.delta),
    ['partial', 'retried answer'],
  );
});

test('zero streaming usage chunk does not suppress committed assistant/message usage backfill', () => {
  const { emitted, transcript } = createRecorder('deepseek-chat');

  transcript.handleStreamFrame({ type: 'start', attemptId: 'att-1', revision: 1, turn: 1, step: 1 });
  transcript.handleStreamFrame({
    type: 'chunk',
    attemptId: 'att-1',
    revision: 1,
    index: 0,
    time: 1000,
    chunk: { type: 'text-delta', index: 0, text: 'hi' },
  });
  // Zero usage chunk must be ignored and NOT set streamedUsage = true
  transcript.handleStreamFrame({
    type: 'chunk',
    attemptId: 'att-1',
    revision: 1,
    index: 1,
    time: 1001,
    chunk: { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } },
  });
  transcript.handleSessionEvent({
    type: 'assistant/message',
    data: {
      turn: 1,
      step: 1,
      message: { content: [{ type: 'text', text: 'hi' }] },
      usage: { inputTokens: 80, outputTokens: 20 },
    },
  });

  const usages = emitted.filter(e => e.type === 'usage');
  assert.equal(usages.length, 1);
  assert.equal(usages[0].uncachedInput, 80);
  assert.equal(usages[0].output, 20);
});

test('unnamed tool calls match tool/result in FIFO order', () => {
  const { emitted, transcript } = createRecorder('deepseek-chat');

  transcript.handleSessionEvent({ type: 'tool/call', data: { turn: 1, name: 'first_tool', arguments: '{}' } });
  transcript.handleSessionEvent({ type: 'tool/call', data: { turn: 1, name: 'second_tool', arguments: '{}' } });
  transcript.handleSessionEvent({ type: 'tool/result', data: { turn: 1, output: 'res-1' } });
  transcript.handleSessionEvent({ type: 'tool/result', data: { turn: 1, output: 'res-2' } });

  const starts = emitted.filter(e => e.type === 'tool_call_start');
  const ends = emitted.filter(e => e.type === 'tool_call_end');
  assert.equal(starts.length, 2);
  assert.equal(ends.length, 2);
  assert.equal(ends[0].toolCallId, starts[0].toolCallId);
  assert.equal(ends[0].output, 'res-1');
  assert.equal(ends[1].toolCallId, starts[1].toolCallId);
  assert.equal(ends[1].output, 'res-2');
});

test('dshFailure classifies auth, quota, and context overflow errors', () => {
  assert.equal(dshFailure({ status: 401, message: 'Unauthorized' }).errorCode, 'auth_invalid');
  assert.equal(dshFailure({ status: 429, message: 'Too many requests' }).errorCode, 'quota_exhausted');
  assert.equal(dshFailure(new Error('maximum context length exceeded')).code, 'context_window_exceeded');
});
