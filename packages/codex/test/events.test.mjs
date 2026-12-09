import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RpcError } from '../dist/app-server.js';
import { codexFailure, toolItem, Transcript, usage } from '../dist/events.js';

test('Codex structured errors classify before sanitizing the diagnostic', () => {
  assert.deepEqual(codexFailure(new RpcError({ message: 'token=do-not-log\ntry again', code: 401 })), {
    message: 'token=[redacted] try again', errorCode: 'auth_invalid',
  });
  assert.equal(codexFailure({ message: 'provider status', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } } }).errorCode, 'quota_exhausted');
  assert.equal(codexFailure({ codexErrorInfo: 'contextWindowExceeded' }).code, 'context_window_exceeded');
  assert.equal(codexFailure({ code: 'auth_invalid' }).errorCode, 'auth_invalid');
  assert.equal(codexFailure(new Error('unclassified')).errorCode, undefined);
});

test('usage rejects negative, missing and inconsistent counts', () => {
  const counts = { inputTokens: 20, cachedInputTokens: 5, outputTokens: 10, reasoningOutputTokens: 3 };
  assert.deepEqual(usage(counts), { uncachedInput: 15, cachedRead: 5, output: 7, thought: 3 });
  assert.equal(usage({ ...counts, cachedInputTokens: 21 }), undefined);
  assert.equal(usage({ ...counts, reasoningOutputTokens: -1 }), undefined);
  assert.equal(usage({ ...counts, outputTokens: undefined }), undefined);
});

test('usage bills cumulative deltas across turns, including skipped and repeated snapshots', () => {
  const sent = [], cursor = {};
  const receive = (turn, nativeId, total, last) => turn.receive('thread/tokenUsage/updated', { tokenUsage: { total, last } }, nativeId);
  const transcript = name => new Transcript((type, fields) => sent.push({ type, ...fields }), 'model', [name, 'root'], cursor);
  const previous = { inputTokens: 20, cachedInputTokens: 5, outputTokens: 10, reasoningOutputTokens: 3 };
  const latest = { inputTokens: 15, cachedInputTokens: 6, outputTokens: 7, reasoningOutputTokens: 2 };
  const cumulative = { inputTokens: 60, cachedInputTokens: 20, outputTokens: 30, reasoningOutputTokens: 8 };
  const first = transcript('first');
  receive(first, 'native-1', previous, previous);
  const second = transcript('second');
  receive(second, 'native-2', previous, previous);
  receive(second, 'native-2', cumulative, latest);
  receive(second, 'native-2', previous, previous);
  receive(second, 'native-2', cumulative, latest);
  assert.deepEqual(sent.map(({ type, uncachedInput, cachedRead, output, thought }) => [type, uncachedInput, cachedRead, output, thought]), [
    ['usage', 15, 5, 7, 3], ['usage', 25, 15, 15, 5],
  ]);
  assert.notEqual(sent[0].requestId, sent[1].requestId);
  assert.equal(second.inputTokens, 15);
});

test('native and third-party MCP activity produce normalized tool names and bounded output', () => {
  assert.deepEqual(toolItem({ type: 'commandExecution', command: 'pwd', aggregatedOutput: 'demo' }), { name: 'shell', input: { command: 'pwd' }, output: 'demo' });
  assert.equal(toolItem({ type: 'mcpToolCall', server: 'example', tool: 'lookup', result: { content: 'a'.repeat(35_000) } }).output.length, 32_000);
  assert.equal(toolItem({ type: 'mcpToolCall', server: 'example', tool: 'lookup' }).name, 'mcp__example__lookup');
  assert.equal(toolItem({ type: 'reasoning' }), undefined);
});


test('progressive wrapper keeps tool-call receipts but suppresses wrapped send_message activity', () => {
  const events = [];
  const transcript = new Transcript((type, data) => events.push({ type, ...data }), 'model', ['turn', 'initial', 'root', 'thread']);
  const input = { name: 'send_message', arguments: '{"text":"mock"}' };
  transcript.item({ id: 'wrapper', type: 'mcpToolCall', server: 'nia', tool: 'nia_call_tool', arguments: input }, true);
  assert.deepEqual(events.map(event => event.type), ['tool_call_start', 'tool_call_end']);
  assert.equal(events[0].name, 'nia_call_tool');
  assert.deepEqual(events[0].input, input);
});

test('tool completion publishes final output and the failure status once', () => {
  const events = [];
  const transcript = new Transcript((type, fields) => events.push({ type, ...fields }), 'model', ['turn']);
  const tool = { id: 'shell', type: 'commandExecution', command: 'pwd', status: 'inProgress', aggregatedOutput: 'partial' };
  const completed = { ...tool, status: 'failed', aggregatedOutput: 'final output', exitCode: 1 };
  transcript.item(tool, false);
  transcript.item(completed, true);
  transcript.item(completed, true);
  transcript.close();
  assert.deepEqual(events.map(e => e.type), ['tool_call_start', 'activity', 'tool_call_end']);
  assert.deepEqual(events.at(-1), { type: 'tool_call_end', toolCallId: 'shell', output: 'final output', error: 'Codex tool did not complete successfully' });
});

test('distinct adjacent agent messages get paragraph breaks; tools already split text blocks', () => {
  const events = [];
  const transcript = new Transcript((type, fields) => events.push({ type, ...fields }), 'model', ['turn']);
  const delta = (itemId, delta) => transcript.receive('item/agentMessage/delta', { itemId, delta }, 'native');
  const message = (id, text, completed) => transcript.item({ type: 'agentMessage', id, text }, completed);
  message('first', '', false);
  delta('first', '第一');
  delta('first', '段。');
  message('first', '第一段。', true);
  message('second', '第二段。', false);
  message('second', '第二段。', true);
  transcript.item({ id: 'wait', type: 'sleep' }, true);
  delta('third', '第三段。');
  message('third', '第三段。', true);
  const text = events.filter(e => e.type === 'text_delta').map(e => e.delta);
  assert.deepEqual(text, ['第一', '段。', '\n\n第二段。', '第三段。']);
  assert.equal(transcript.output, '第三段。');
  assert.deepEqual(toolItem({ type: 'sleep', durationMs: 0 }).input, { durationMs: 0 });
  assert.deepEqual(toolItem({ type: 'sleep' }).input, {});
  assert.deepEqual(toolItem({ type: 'imageGeneration', revisedPrompt: null }).input, {});
});

test('message and lifecycle items stay out of tool translation', () => {
  for (const type of [
    'userMessage', 'hookPrompt', 'agentMessage', 'reasoning', 'plan', 'contextCompaction',
    'enteredReviewMode', 'exitedReviewMode', 'collabAgentToolCall', 'subAgentActivity', '', undefined, 1,
  ]) assert.equal(toolItem({ type, id: 'item' }), undefined, String(type));
});

test('unknown native tools emit normal transcript receipts without lifecycle or result fields in input', () => {
  const events = [];
  const transcript = new Transcript((type, fields) => events.push({ type, ...fields }), 'model', ['turn']);
  const input = { action: 'screenshot', arguments: { window: 'demo' } };
  const item = { type: 'computerUse', id: 'computer', status: 'inProgress', startedAtMs: 10, ...input,
    completedAtMs: null, output: null, result: null, error: null, aggregatedOutput: null, contentItems: null };
  transcript.item(item, false);
  transcript.item({ ...item, status: 'completed', completedAtMs: 20, result: { screenshot: 'fixture.png' } }, true);
  assert.deepEqual(events, [
    { type: 'tool_call_start', toolCallId: 'computer', name: 'computerUse', input },
    { type: 'activity', toolName: 'computerUse', arguments: input },
    { type: 'tool_call_end', toolCallId: 'computer', output: '{"screenshot":"fixture.png"}' },
  ]);
});

test('generic tool results preserve native output precedence and bound oversized payloads', () => {
  const input = { name: 'lookup', namespace: null };
  assert.deepEqual(toolItem({ type: 'functionCallOutput', id: 'lookup', ...input, output: 'native result' }),
    { name: 'functionCallOutput', input, output: 'native result' });
  const item = { type: 'browserAction', output: '', result: 'result', aggregatedOutput: 'aggregate', contentItems: ['item'], error: { message: 'failed' } };
  assert.equal(toolItem(item).output, '');
  assert.equal(toolItem({ ...item, output: null }).output, 'result');
  assert.equal(toolItem({ ...item, output: null, result: null }).output, 'aggregate');
  assert.equal(toolItem({ ...item, output: null, result: null, aggregatedOutput: null }).output, '["item"]');
  assert.equal(toolItem({ type: item.type, error: item.error }).output, '{"message":"failed"}');
  assert.deepEqual(toolItem({ type: item.type, payload: '图'.repeat(12_000), output: 'x'.repeat(33_000) }),
    { name: item.type, input: { truncated: true }, output: 'x'.repeat(32_000) });
  assert.equal(toolItem({ type: item.type }).output, '');
});
