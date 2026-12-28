import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DroidTurnTranscript, isNiaCollaborationTool, normalizeDroidTool } from '../dist/index.js';

test('isNiaCollaborationTool recognizes namespace and prefixes without cross-namespace bypass', () => {
  assert.equal(isNiaCollaborationTool('send_message', 'nia'), true);
  assert.equal(isNiaCollaborationTool('nia___send_message'), true);
  assert.equal(isNiaCollaborationTool('nia__send_message'), true);
  assert.equal(isNiaCollaborationTool('mcp__nia__chat_history'), true);
  assert.equal(isNiaCollaborationTool('Execute'), false);
  assert.equal(isNiaCollaborationTool('send_message', 'other'), false);
  assert.equal(isNiaCollaborationTool('nia___exec', 'other'), false);
  assert.equal(isNiaCollaborationTool('nia__exec', 'other'), false);
  assert.equal(isNiaCollaborationTool('mcp__nia__exec', 'other'), false);
});

test('normalizeDroidTool maps canonical names, file paths, and nia_call_tool', () => {
  assert.deepEqual(normalizeDroidTool('Execute', { command: 'ls' }), { name: 'shell', input: { command: 'ls' } });
  assert.deepEqual(normalizeDroidTool('Read', { filePath: '/a/b.ts' }), { name: 'read', input: { filePath: '/a/b.ts', path: '/a/b.ts' } });
  assert.deepEqual(normalizeDroidTool('mcp__nia__send_message', { content: 'hi' }), { name: 'send_message', input: { content: 'hi' } });
  assert.deepEqual(normalizeDroidTool('nia__send_message', { content: 'hi' }), { name: 'send_message', input: { content: 'hi' } });
  assert.deepEqual(normalizeDroidTool('nia___nia_call_tool', { name: 'future_tool', arguments: { x: 1 } }), { name: 'future_tool', input: { x: 1 } });
  assert.deepEqual(normalizeDroidTool('nia__nia_call_tool', { name: 'future_tool', arguments: { x: 1 } }), { name: 'future_tool', input: { x: 1 } });
});

test('DroidTurnTranscript maps thinking, text deduplication, tools, usage, and turn_end', () => {
  const emitted = [];
  let seq = 0;
  const transcript = new DroidTurnTranscript((type, data = {}) => {
    emitted.push({ type, ...data });
    return ++seq;
  }, 'droid-model', 'a'.repeat(24), 'turn-1');

  transcript.receive({ type: 'thinking_text_delta', messageId: 'm1', blockIndex: 0, text: 'Step 1' });
  transcript.receive({ type: 'thinking_text_delta', messageId: 'm1', blockIndex: 0, text: ' Step 2' });
  transcript.receive({ type: 'thinking_text_complete', messageId: 'm1', blockIndex: 0 });
  transcript.receive({ type: 'assistant_text_delta', messageId: 'm1', blockIndex: 1, text: 'Hello ' });
  transcript.receive({ type: 'assistant', message: { id: 'm1', role: 'assistant', content: [] }, text: 'Hello world' });
  transcript.receive({ type: 'tool_call_delta', toolUse: { id: 't1', name: 'Read', input: {} } });
  transcript.receive({ type: 'tool_call', toolUseId: 't1', name: 'Read', input: { filePath: '/repo/a.ts' } });
  transcript.receive({ type: 'tool_result', toolUseId: 't1', toolName: 'Read', content: 'ok', isError: false });
  transcript.receive({ type: 'tool_call_delta', toolUse: { id: 't2', name: 'nia__send_message', input: {} } });
  transcript.receive({ type: 'tool_call', toolUseId: 't2', name: 'nia__send_message', input: { content: 'done' } });
  transcript.receive({
    type: 'result',
    subtype: 'success',
    success: true,
    interrupted: false,
    sessionId: 's1',
    durationMs: 100,
    tokenUsage: { inputTokens: 10, outputTokens: 12, cacheCreationTokens: 3, cacheReadTokens: 4, thinkingTokens: 5 },
    messages: [],
    text: 'Hello world',
    turnCount: 1,
    error: null,
  });

  transcript.finish('end_turn');

  assert.deepEqual(emitted.map(e => e.type), [
    'thinking_start',
    'thinking_delta',
    'thinking_delta',
    'thinking_end',
    'text_delta',
    'text_delta',
    'tool_call_start',
    'activity',
    'tool_call_end',
    'tool_call_start',
    'usage',
    'tool_call_end',
    'turn_end',
  ]);
  assert.deepEqual(emitted.filter(e => e.type === 'text_delta').map(e => e.delta), ['Hello ', 'world']);
  const toolStart = emitted.find(e => e.type === 'tool_call_start' && e.toolCallId === 't1');
  assert.equal(toolStart.name, 'read');
  assert.equal(toolStart.input.path, '/repo/a.ts');
  const sendStart = emitted.find(e => e.type === 'tool_call_start' && e.toolCallId === 't2');
  assert.equal(sendStart.name, 'send_message');
  assert.deepEqual(sendStart.input, { content: 'done' });
  assert.equal(emitted.filter(e => e.type === 'activity').length, 1);
  const usage = emitted.find(e => e.type === 'usage');
  assert.equal(usage.uncachedInput, 13);
  assert.equal(usage.cachedRead, 4);
  assert.equal(usage.output, 7);
  assert.equal(usage.thought, 5);
  assert.match(usage.requestId, /^droid:[a-f0-9]{64}$/);
  const danglingEnd = emitted.find(e => e.type === 'tool_call_end' && e.toolCallId === 't2');
  assert.match(danglingEnd.error, /stopped before reporting/);
  const turnEnd = emitted.find(e => e.type === 'turn_end');
  assert.equal(turnEnd.stopReason, 'end_turn');
  assert.equal(turnEnd.inputTokens, 17);
});

test('DroidTurnTranscript handles non-empty tool_call_delta dedup and 0-arg tool_call', () => {
  const emitted = [];
  let seq = 0;
  const transcript = new DroidTurnTranscript((type, data = {}) => {
    emitted.push({ type, ...data });
    return ++seq;
  }, 'droid-model', 'b'.repeat(24), 'turn-2');

  // Non-empty tool_call_delta emits once and deduplicates subsequent tool_call
  transcript.receive({ type: 'tool_call_delta', toolUse: { id: 't-nonempty', name: 'Read', input: { filePath: '/a.ts' } } });
  transcript.receive({ type: 'tool_call', toolUseId: 't-nonempty', name: 'Read', input: { filePath: '/a.ts' } });
  // Empty tool_call_delta for a 0-arg tool is deferred until tool_call emits `{}`
  transcript.receive({ type: 'tool_call_delta', toolUse: { id: 't-zero', name: 'nia__list_items', input: {} } });
  transcript.receive({ type: 'tool_call', toolUseId: 't-zero', name: 'nia__list_items', input: {} });

  const starts = emitted.filter(e => e.type === 'tool_call_start');
  assert.equal(starts.length, 2);
  assert.deepEqual(starts[0], { type: 'tool_call_start', toolCallId: 't-nonempty', name: 'read', input: { filePath: '/a.ts', path: '/a.ts' } });
  assert.deepEqual(starts[1], { type: 'tool_call_start', toolCallId: 't-zero', name: 'list_items', input: {} });
});
