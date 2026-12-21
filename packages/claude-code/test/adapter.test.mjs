import assert from 'node:assert/strict';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { runStdioMcp } from '@nia-teams/agent-bridge-core';
import { createClaudeAdapter } from '../dist/index.js';
import { json, readJson, server, session, temp, waitFor } from '../../core/test/helpers.mjs';

import { nativeId, usage, block, tool, assistant, partial, init, result, nativeIdle, settled, dispatch, mockQuery } from './fixtures.mjs';

async function setup(t, extra = {}, stateDir = undefined) {
  stateDir ??= await temp(t);
  const mock = mockQuery(t), events = [];
  const tokenFile = join(stateDir, 'token');
  await writeFile(tokenFile, 'test-token');
  const options = { sessionId: session, tokenFile, baseUrl: 'https://example.invalid', contract: { systemPrompt: 'Bridge instructions.', tools: [{ name: 'send_message',
      namespace: 'chat', description: 'Send a message', inputSchema: { type: 'object' }, deferLoading: false }] },
    uplink: { emit(type, fields) { events.push({ type, ...fields }); return events.length; }, async waitForAck() {} } };
  let adapter;
  t.after(() => adapter?.close());
  adapter = await createClaudeAdapter(options, { stateDir, queryFn: mock.queryFn, ...extra });
  const begin = async turnId => {
    const count = mock.attempts.reduce((sum, attempt) => sum + attempt.prompts.length, 0);
    await adapter.dispatch(dispatch(turnId), new AbortController().signal);
    return waitFor(() => mock.attempts.reduce((sum, attempt) => sum + attempt.prompts.length, 0) > count && mock.attempts.at(-1));
  };
  return { ...mock, options, stateDir, adapter, events, begin,
    idle: turnId => waitFor(() => events.some(e => e.turnId === turnId && e.type === 'idle')) };
}

test('streams thinking and text once, normalizes native tools, and passes unknown tools through', async t => {
  const h = await setup(t);
  const a = await h.begin('stream');
  assert.equal(a.options.mcpServers.nia.type, 'stdio');
  assert.equal(a.options.mcpServers.nia.command, process.execPath);
  assert.equal(a.options.settingSources, undefined);
  assert.equal(a.options.strictMcpConfig, undefined);
  assert.equal(a.options.systemPrompt, 'Bridge instructions.');
  assert.equal(a.options.includePartialMessages, true);
  assert.equal(a.options.permissionMode, undefined);
  const streamed = partial({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'explore' } });
  a.push(init(), partial({ type: 'message_start', message: { id: 'm1', model: 'claude-test', usage: { ...usage, output_tokens: 0 } } }),
    streamed, streamed, assistant('m1', [block('thinking', 'explore')]),
    partial({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'hel' } }),
    assistant('m1', [block('text', 'hello')]), assistant('m1', [tool('bash', 'Bash', { command: 'pwd' }),
      tool('new', 'FutureNativeTool', { option: true }), tool('mcp', 'mcp__other__report'), tool('read', 'Read', { file_path: '/tmp/note' }),
      tool('post', 'mcp__nia__nia_call_tool', { name: 'send_message', arguments: { text: 'hi' } })]),
    partial({ type: 'message_delta', usage: { output_tokens: 11, output_tokens_details: { thinking_tokens: 3 } } }),
    { type: 'user', message: { content: ['bash', 'new', 'mcp', 'read', 'post'].map(tool_use_id => ({ type: 'tool_result', tool_use_id, content: 'ok' })) } },
    ...settled(a.prompts[0].uuid));
  await h.idle('stream');
  const type = name => h.events.filter(e => e.type === name);
  assert.equal(type('thinking_start').length, 1);
  assert.equal(type('thinking_end').length, 1);
  assert.deepEqual(type('thinking_delta').map(e => e.delta), ['explore']);
  assert.equal(type('text_delta').map(e => e.delta).join(''), 'hello');
  assert.deepEqual(type('tool_call_start').map(e => e.name), ['shell', 'FutureNativeTool', 'mcp__other__report', 'read', 'send_message']);
  assert.equal(type('tool_call_start')[3].input.path, '/tmp/note');
  assert.deepEqual(type('tool_call_start').at(-1).input, { text: 'hi' });
  assert.ok(!type('activity').some(e => e.toolName === 'send_message'));
  assert.equal(type('tool_call_end').length, 5);
  assert.equal(type('usage').length, 1);
  const { model, uncachedInput, cachedRead, output, thought } = type('usage')[0];
  assert.deepEqual({ model, uncachedInput, cachedRead, output, thought }, { model: 'claude-test', uncachedInput: 10, cachedRead: 5, output: 8, thought: 3 });
  assert.equal(type('turn_end')[0].inputTokens, 15);
  assert.equal(type('turn_end')[0].stopReason, 'end_turn');
});

test('steers the same native query, preserves queued messages, and deduplicates reconnect receipts', async t => {
  const h = await setup(t);
  const a = await h.begin('steer');
  const signal = new AbortController().signal;
  await h.adapter.dispatch(dispatch('steer', 'follow-up'), signal);
  await h.adapter.dispatch(dispatch('steer', 'follow-up'), signal);
  await waitFor(() => a.prompts.length === 2);
  assert.equal(a.prompts[1].priority, 'next');
  assert.equal(a.prompts[1].message.content, 'follow-up');
  assert.equal(h.attempts.length, 1);
  a.push(result(a.prompts[0].uuid), nativeIdle());
  await waitFor(() => a.frames.length === 0);
  assert.equal(h.adapter.isActive(), true);
  a.push(...settled(a.prompts[1].uuid));
  await h.idle('steer');
  assert.equal(a.closed, false);
  assert.equal(h.events.filter(e => e.type === 'ack').length, 2);
  assert.deepEqual(h.events.find(e => e.type === 'interleave_start').messageIds, ['m-follow-up']);
});

test('cancellation aborts and closes Claude, then resumes the saved session', async t => {
  const h = await setup(t);
  const a = await h.begin('cancel');
  a.push(init());
  const file = join(h.stateDir, 'sessions', `${session}.json`);
  await waitFor(() => readFile(file, 'utf8').catch(() => undefined));
  h.adapter.cancel();
  await h.idle('cancel');
  assert.equal(a.closed, true);
  assert.equal(a.options.abortController.signal.aborted, true);
  assert.equal(h.events.find(e => e.type === 'turn_end').stopReason, 'cancelled');
  const b = await h.begin('resume');
  assert.equal(b.options.resume, nativeId);
  assert.equal(b.closed, false);
  await h.adapter.close();
  assert.equal(b.closed, true);
});

test('reopens persisted sessions after restart and retries a failed resume only once', async t => {
  const stateDir = await temp(t);
  const first = await setup(t, {}, stateDir), a = await first.begin('first');
  a.push(init(), ...settled(a.prompts[0].uuid));
  await first.idle('first');
  await first.adapter.close();
  const second = await setup(t, {}, stateDir), b = await second.begin('resume');
  assert.equal(b.options.resume, nativeId);
  b.push(new Error(`No conversation found with session ID: ${nativeId}`));
  const fresh = await waitFor(() => second.attempts[1]?.prompts.length && second.attempts[1]);
  assert.equal(fresh.options.resume, undefined);
  assert.equal(fresh.prompts[0].uuid, b.prompts[0].uuid);
  fresh.push(new Error('No conversation found with session ID: fixture'));
  await second.idle('resume');
  assert.equal(second.attempts.length, 2);
  assert.equal(second.events.filter(e => e.type === 'ack').length, 1);
  assert.match(second.events.find(e => e.type === 'error').message, /No conversation/);
});

test('does not replay a resumed turn after Claude emits output', async t => {
  const h = await setup(t), initial = await h.begin('initial');
  initial.push(init());
  await waitFor(() => readFile(join(h.stateDir, 'sessions', `${session}.json`), 'utf8').catch(() => undefined));
  h.adapter.cancel();
  const a = await h.begin('resume-output');
  assert.equal(a.options.resume, nativeId);
  a.push(assistant('resumed-message', [block('text', 'Resumed output')]), new Error('Connection closed'));
  await h.idle('resume-output');
  assert.equal(h.attempts.length, 2);
  assert.equal(h.events.find(e => e.type === 'text_delta').delta, 'Resumed output');
  assert.equal(h.events.find(e => e.type === 'error').message, 'Connection closed');
});

test('rejects symbolic-link session state and leaves its referent untouched', { skip: process.platform === 'win32' }, async t => {
  const dir = await temp(t);
  const outside = join(dir, 'outside');
  await mkdir(join(dir, 'sessions'), { mode: 0o700 });
  await writeFile(outside, JSON.stringify({ session_id: nativeId }));
  await symlink(outside, join(dir, 'sessions', `${session}.json`));
  await assert.rejects(setup(t, {}, dir), /regular file/);
  assert.equal(JSON.parse(await readFile(outside)).session_id, nativeId);
});

test('tags native subagent transcripts, ends them on parent result, and deduplicates usage across turns', async t => {
  const h = await setup(t), a = await h.begin('child');
  a.push(init(), partial({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'child idea' } }, 'ag'),
    assistant('parent', [tool('ag', 'Agent', { prompt: 'Inspect', description: 'Checker', run_in_background: false })]),
    assistant('child-msg', [block('thinking', 'child idea'), block('text', 'child answer'), tool('x', 'TaskFuture')], 'ag'),
    { type: 'user', parent_tool_use_id: 'ag', message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: 'child ok' }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'ag', content: 'done' }] } }, ...settled(a.prompts[0].uuid));
  await h.idle('child');
  const child = h.events.filter(e => e.subagentToolCallId === 'ag');
  assert.deepEqual(child[0].meta, { task: 'Inspect', title: 'Checker', mode: 'sync' });
  assert.equal(child.filter(e => e.type === 'thinking_delta').length, 1);
  assert.equal(child.find(e => e.type === 'text_delta').delta, 'child answer');
  assert.equal(child.find(e => e.type === 'tool_call_start').name, 'TaskFuture');
  assert.equal(child.find(e => e.type === 'tool_call_end').output, 'child ok');
  assert.equal(child.at(-1).stopReason, 'end_turn');
  const billed = h.events.filter(e => e.type === 'usage');
  assert.equal(new Set(billed.map(e => e.requestId)).size, 2);
  const b = await h.begin('replayed');
  b.push(assistant('parent', [block('text', 'replayed')]), assistant('child-msg', [], 'ag'), ...settled(b.prompts[1].uuid));
  await h.idle('replayed');
  assert.equal(h.events.filter(e => e.type === 'usage').length, 2);
  const h2 = await setup(t), c = await h2.begin('same-id');
  c.push(assistant('parent', []), ...settled(c.prompts[0].uuid));
  await h2.idle('same-id');
  assert.equal(h2.events.find(e => e.type === 'usage').requestId, billed.find(e => !e.subagentToolCallId).requestId);
});

test('surfaces raw Claude failure text without guessing error codes', async t => {
  const h = await setup(t), a = await h.begin('error');
  const message = 'HTTP 429: quota\nPrompt is too long';
  a.push(...settled(a.prompts[0].uuid, { subtype: 'error_during_execution', is_error: true, errors: [message] }));
  await h.idle('error');
  assert.deepEqual(h.events.find(e => e.type === 'error'), { type: 'error', turnId: 'error', message });
});

const nativeTask = {
  type: 'system', task_id: 'child-native', tool_use_id: 'child-tool', run_id: 'child-run',
};
const launch = (a, toolId = 'child-tool', taskId = 'child-native') => a.push(
  assistant(toolId, [tool(toolId, 'Agent', { prompt: 'Check the fixture' })]),
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: toolId, content: 'Async agent launched successfully' }] },
    tool_use_result: { status: 'async_launched', isAsync: true, agentId: taskId } });
const done = (a, fields = {}) => a.push({ ...nativeTask, subtype: 'task_notification', status: 'completed', ...fields });
const rootEvent = (h, type) => h.events.find(e => e.type === type && !e.subagentToolCallId);

test('native idle ends ordinary turns on the same resident query', async t => {
  const h = await setup(t), a = await h.begin('first-normal');
  a.push(init());
  await waitFor(() => readFile(join(h.stateDir, 'sessions', `${session}.json`), 'utf8').catch(() => undefined));
  a.push(...settled(a.prompts[0].uuid));
  await h.idle('first-normal');
  assert.equal(h.adapter.isActive(), false);
  assert.equal(rootEvent(h, 'idle').turnId, 'first-normal');
  assert.equal(a.closed, false);
  const next = await h.begin('second-normal');
  assert.equal(next, a);
  assert.equal(a.prompts[1].priority, undefined);
  a.push(...settled(a.prompts[1].uuid));
  await h.idle('second-normal');
  assert.equal(h.events.filter(e => e.type === 'idle').length, 2);
  assert.equal(a.closed, false);
  await h.adapter.close();
  assert.equal(a.closed, true);
});

test('native follow-up can call send_message on the original turn after its child ends', async t => {
  const h = await setup(t), a = await h.begin('original');
  assert.equal(a.options.env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS, '1');
  launch(a);
  a.push(assistant('child-answer', [block('text', 'Native child text')], 'child-tool'), result(a.prompts[0].uuid));
  done(a, { summary: 'Child report' });
  await waitFor(() => rootEvent(h, 'tool_call_end'));
  // No bridge grace timer or synthetic prompt may decide when Claude is done.
  await delay(1100);
  assert.equal(h.adapter.isActive(), true);
  assert.equal(a.closed, false);
  assert.equal(a.prompts.length, 1);
  const child = h.events.filter(e => e.subagentToolCallId === 'child-tool');
  assert.deepEqual(child.map(e => e.type), ['turn_start', 'text_delta', 'usage', 'turn_end']);
  assert.ok(h.events.indexOf(child.at(-1)) < h.events.indexOf(rootEvent(h, 'tool_call_end')));
  assert.equal(rootEvent(h, 'tool_call_end').output, 'Child report');

  a.push(assistant('wake', [block('text', 'Native summary'), tool('sent', 'mcp__nia__send_message', { text: 'Child report' })]));
  await waitFor(() => h.events.some(e => e.type === 'tool_call_start' && e.name === 'send_message'));
  const calls = [];
  const url = await server(t, async (req, res, url) => {
    assert.equal(url.pathname, '/api/bridge/tool-call');
    calls.push(await readJson(req));
    return json(res, { content: 'sent' });
  });
  const input = new PassThrough(), output = new PassThrough();
  const socketPath = a.options.mcpServers.nia.env.NIA_BRIDGE_MCP_SOCKET;
  const mcp = runStdioMcp({ sessionId: session, baseUrl: url, tokenFile: h.options.tokenFile, socketPath, input, output });
  try {
    const reply = new Promise(resolve => output.once('data', data => resolve(JSON.parse(data))));
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'send_message', arguments: { text: 'Child report' } } }) + '\n');
    assert.deepEqual((await reply).result.content, [{ type: 'text', text: 'sent' }]);
  } finally { input.end(); await mcp; }
  assert.deepEqual(calls.map(call => [call.turnId, call.name, call.arguments]), [['original', 'send_message', { text: 'Child report' }]]);
  assert.equal(rootEvent(h, 'idle'), undefined);
  a.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'sent', content: 'sent' }] } }, ...settled());
  await h.idle('original');
  assert.equal(h.adapter.isActive(), false);
  assert.equal(a.closed, false);
  assert.equal(rootEvent(h, 'turn_end').stopReason, 'end_turn');
});

test('native idle releases a completed background turn if no wake-up was triggered', async t => {
  const h = await setup(t), a = await h.begin('native-idle');
  a.push({ type: 'system', subtype: 'session_state_changed', state: 'running' });
  launch(a);
  a.push(result(a.prompts[0].uuid));
  done(a);
  await waitFor(() => rootEvent(h, 'tool_call_end'));
  assert.equal(h.adapter.isActive(), true);
  a.push(nativeIdle());
  await h.idle('native-idle');
  assert.equal(a.closed, false);
});

for (const phase of ['child', 'wake']) for (const action of ['cancel', 'close']) {
  test(`${action} during ${phase} shuts down and settles once`, async t => {
    const h = await setup(t), a = await h.begin(`${phase}-${action}`);
    launch(a);
    a.push(result(a.prompts[0].uuid));
    if (phase === 'wake') {
      done(a);
      a.push(assistant('wake-start', [block('text', 'Summarizing')]), { type: 'system', subtype: 'session_state_changed', state: 'running' });
      await waitFor(() => rootEvent(h, 'text_delta'));
    } else await waitFor(() => h.events.some(e => e.subagentToolCallId === 'child-tool' && e.type === 'turn_start'));
    const next = action === 'close' ? assert.rejects(h.begin('queued'), /closed/) : undefined;
    await h.adapter[action]();
    await next;
    assert.equal(h.adapter.isActive(), false);
    assert.equal(a.closed, true);
    assert.equal(h.events.find(e => e.type === 'turn_end' && e.subagentToolCallId === 'child-tool').stopReason,
      phase === 'child' ? 'cancelled' : 'end_turn');
    assert.equal(rootEvent(h, 'turn_end')?.stopReason, action === 'cancel' ? 'cancelled' : undefined);
    const count = h.events.length;
    done(a);
    a.push(result());
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.events.length, count);
  });
}

test('close settles queued dispatches and drops late frames even if next() is stuck', { timeout: 3000 }, async t => {
  let wake, stopped = false;
  const pending = new Promise(resolve => { wake = resolve; });
  const h = await setup(t, { queryFn() {
    return { close() { stopped = true; }, async *[Symbol.asyncIterator]() { yield await pending; } };
  } });
  const signal = new AbortController().signal;
  await h.adapter.dispatch(dispatch('stuck'), signal);
  const queued = assert.rejects(h.adapter.dispatch(dispatch('next'), signal), /adapter is closed/);
  await h.adapter.close();
  await queued;
  assert.equal(stopped, true);
  assert.equal(h.adapter.isActive(), false);
  const count = h.events.length;
  wake(assistant('stale-after-close', [block('text', 'Still not published')]));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.events.length, count);
});

test('unexpected read cleanup rejection fails the turn and releases the queued dispatch', { timeout: 5000 }, async t => {
  const mock = mockQuery(t), errors = [];
  const failure = new Error('Fixture input cleanup failed');
  const h = await setup(t, { onError: error => errors.push(error), queryFn(request) {
    const stream = mock.queryFn(request);
    if (mock.attempts.length === 1) {
      const { prompt } = request;
      const destroy = prompt.destroy.bind(prompt);
      prompt.destroy = () => { destroy(); throw failure; };
    }
    return stream;
  } });
  const signal = new AbortController().signal;
  await h.adapter.dispatch(dispatch('broken'), signal);
  const first = await waitFor(() => mock.attempts[0]?.prompts.length && mock.attempts[0]);
  const queued = h.adapter.dispatch(dispatch('queued'), signal).catch(error => error);
  first.push(new Error('Fixture SDK stopped'));
  await waitFor(() => errors.length);
  assert.deepEqual(errors, [failure]);
  assert.deepEqual(h.events.filter(e => e.turnId === 'broken').slice(-3).map(e => e.type), ['error', 'turn_end', 'idle']);
  assert.equal(h.events.find(e => e.type === 'error').message, failure.message);
  assert.equal(h.events.find(e => e.type === 'turn_end').stopReason, 'error');
  assert.equal(first.closed, true);
  assert.equal(await queued, undefined);
  const next = await waitFor(() => mock.attempts[1]?.prompts.length && mock.attempts[1]);
  assert.equal(next.prompts[0].message.content, 'queued');
  next.push(...settled(next.prompts[0].uuid));
  await h.idle('queued');
});

test('emits 12s heartbeat for active subagents and stops after child finishes', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const h = await setup(t), a = await h.begin('sub-hb');

  // Before launching any child: only root heartbeat.
  let since = h.events.length;
  t.mock.timers.tick(12_000);
  assert.deepEqual(
    h.events.slice(since).filter(e => e.type === 'heartbeat').map(e => ({ turnId: e.turnId, subagentToolCallId: e.subagentToolCallId })),
    [{ turnId: 'sub-hb', subagentToolCallId: undefined }],
  );

  // While child is active: both root and child receive heartbeat.
  launch(a);
  await waitFor(() => h.events.some(e => e.type === 'turn_start' && e.subagentToolCallId === 'child-tool'));
  since = h.events.length;
  t.mock.timers.tick(12_000);
  assert.deepEqual(
    h.events.slice(since).filter(e => e.type === 'heartbeat').map(e => ({ turnId: e.turnId, subagentToolCallId: e.subagentToolCallId })),
    [
      { turnId: 'sub-hb', subagentToolCallId: undefined },
      { turnId: 'sub-hb', subagentToolCallId: 'child-tool' },
    ],
  );

  // After child finishes (before root idle): only root heartbeat.
  done(a);
  await waitFor(() => h.events.some(e => e.type === 'turn_end' && e.subagentToolCallId === 'child-tool'));
  since = h.events.length;
  t.mock.timers.tick(12_000);
  assert.deepEqual(
    h.events.slice(since).filter(e => e.type === 'heartbeat').map(e => ({ turnId: e.turnId, subagentToolCallId: e.subagentToolCallId })),
    [{ turnId: 'sub-hb', subagentToolCallId: undefined }],
  );

  // After root finishes: no heartbeats at all.
  a.push(result(a.prompts[0].uuid), nativeIdle());
  await h.idle('sub-hb');
  since = h.events.length;
  t.mock.timers.tick(12_000);
  assert.deepEqual(h.events.slice(since).filter(e => e.type === 'heartbeat'), []);
});
