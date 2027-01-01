import assert from 'node:assert/strict';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { test } from 'node:test';
import { ExecutionError } from '@tencent-ai/agent-sdk';
import { runStdioMcp } from '@nia-teams/agent-bridge-core';
import { createWorkBuddyAdapter } from '../dist/index.js';
import { json, readJson, server, session, temp, waitFor } from '../../core/test/helpers.mjs';
import { assistant, block, dispatch, init, mockSessions, nativeId, partial, result, tool, usage } from './fixtures.mjs';

const idKey = 'codebuddy.ai/conversationRequestId';

async function setup(t, extra = {}, stateDir = undefined) {
  stateDir ??= await temp(t);
  const mock = mockSessions();
  const events = [];
  const tokenFile = join(stateDir, 'token');
  await writeFile(tokenFile, 'test-token');
  const options = {
    sessionId: session,
    tokenFile,
    baseUrl: 'https://example.invalid',
    contract: {
      systemPrompt: 'Bridge instructions.',
      tools: [{
        name: 'send_message',
        namespace: 'chat',
        description: 'Send a message',
        inputSchema: { type: 'object' },
        deferLoading: false,
      }],
    },
    uplink: {
      emit(type, fields) { events.push({ type, ...fields }); return events.length; },
      async waitForAck() {},
    },
  };
  let adapter;
  t.after(() => adapter?.close());
  adapter = await createWorkBuddyAdapter(options, {
    stateDir,
    model: 'glm-5.3',
    resolveBinaryFn: async () => '/mock/codebuddy-lite-wb.mjs',
    resolveEnvFn: async () => ({ CODEBUDDY_AUTH_TOKEN: 'secret-workbuddy-token' }),
    createSessionFn: mock.createSessionFn,
    resumeSessionFn: mock.resumeSessionFn,
    ...extra,
  });
  const begin = async turnId => {
    const count = mock.attempts.reduce((sum, attempt) => sum + attempt.prompts.length, 0);
    await adapter.dispatch(dispatch(turnId), new AbortController().signal);
    return waitFor(() => mock.attempts.reduce((sum, attempt) => sum + attempt.prompts.length, 0) > count && mock.attempts.at(-1));
  };
  return {
    ...mock,
    options,
    stateDir,
    adapter,
    events,
    begin,
    idle: turnId => waitFor(() => events.some(e => e.turnId === turnId && e.type === 'idle')),
  };
}

test('streams thinking and text once, normalizes tools, handles tool_progress, and tracks usage', async t => {
  const h = await setup(t);
  const a = await h.begin('stream');
  assert.equal(a.options.mcpServers.nia.type, 'stdio');
  assert.equal(a.options.mcpServers.nia.command, process.execPath);
  assert.deepEqual(a.options.systemPrompt, { append: 'Bridge instructions.' });
  assert.equal(a.options.includePartialMessages, true);
  assert.equal(a.options.permissionMode, 'bypassPermissions');
  assert.equal(a.options.model, 'glm-5.3');

  const streamed = partial({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'explore' } });
  const reqId = a.prompts[0]._meta[idKey];
  assert.match(reqId, /^[0-9a-f]{32}$/);

  a.push(
    init(),
    partial({ type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', model: 'glm-5.3', content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 0 } } }),
    streamed,
    streamed,
    assistant('m1', [block('thinking', 'explore')]),
    partial({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'hel' } }),
    assistant('m1', [block('text', 'hello')]),
    assistant('m1', [
      tool('bash', 'Bash', { command: 'pwd' }),
      tool('new', 'FutureNativeTool', { option: true }),
      tool('mcp', 'mcp__other__report'),
      tool('read', 'Read', { file_path: '/tmp/note' }),
      tool('post', 'mcp__nia__nia_call_tool', { name: 'send_message', arguments: { text: 'hi' } }),
    ]),
    { type: 'tool_progress', tool_use_id: 'bash', tool_name: 'Bash', parent_tool_use_id: null, elapsed_time_seconds: 1, uuid: 'tp1', session_id: nativeId },
    partial({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { input_tokens: 8, output_tokens: 11, output_tokens_details: { thinking_tokens: 3 } } }),
    { type: 'user', session_id: nativeId, parent_tool_use_id: null, message: { role: 'user', content: ['bash', 'new', 'mcp', 'read', 'post'].map(tool_use_id => ({ type: 'tool_result', tool_use_id, content: 'ok' })) } },
    result(reqId),
  );
  await h.idle('stream');

  const byType = name => h.events.filter(e => e.type === name);
  assert.equal(byType('thinking_start').length, 1);
  assert.equal(byType('thinking_end').length, 1);
  assert.deepEqual(byType('thinking_delta').map(e => e.delta), ['explore']);
  assert.equal(byType('text_delta').map(e => e.delta).join(''), 'hello');
  assert.deepEqual(byType('tool_call_start').map(e => e.name), ['shell', 'FutureNativeTool', 'mcp__other__report', 'read', 'send_message']);
  assert.equal(byType('tool_call_start')[3].input.path, '/tmp/note');
  assert.deepEqual(byType('tool_call_start').at(-1).input, { text: 'hi' });
  assert.ok(!byType('activity').some(e => e.toolName === 'send_message'));
  assert.equal(byType('tool_call_end').length, 5);
  assert.equal(byType('usage').length, 1);
  const { model, uncachedInput, cachedRead, output, thought } = byType('usage')[0];
  assert.deepEqual({ model, uncachedInput, cachedRead, output, thought }, { model: 'glm-5.3', uncachedInput: 10, cachedRead: 5, output: 8, thought: 3 });
  assert.equal(byType('turn_end')[0].inputTokens, 15);
  assert.equal(byType('turn_end')[0].stopReason, 'end_turn');
});

test('reuses resident session across turns and supports native live-steer', async t => {
  const h = await setup(t);
  const a = await h.begin('turn-1');
  a.push(init());
  await waitFor(() => readFile(join(h.stateDir, 'sessions', `${session}.json`), 'utf8').catch(() => undefined));

  // Mid-turn steer while active -> sent as native control_request(subtype: 'steer').
  const signal = new AbortController().signal;
  await h.adapter.dispatch(dispatch('turn-1', 'live-1'), signal);
  await h.adapter.dispatch(dispatch('turn-1', 'live-1'), signal); // duplicate deliveryId deduplicated
  await waitFor(() => a.steers.length === 1);
  assert.equal(a.steers[0].subtype, 'steer');
  assert.equal(a.steers[0].session_id, nativeId);
  assert.equal(a.steers[0].expected_request_id, a.prompts[0]._meta[idKey]);
  assert.deepEqual(a.steers[0].content_blocks, [{ type: 'text', text: 'live-1' }]);
  assert.equal(h.events.filter(e => e.type === 'interleave_start').length, 1);

  a.push(result(a.prompts[0]._meta[idKey]));
  await h.idle('turn-1');
  assert.equal(a.closed, false);
  assert.equal(h.attempts.length, 1);

  // Second turn reuses the same resident session without spawning a new one,
  // and transitions from 'starting' to 'active' on stream_event (no system/init on reused turns).
  const b = await h.begin('turn-2');
  assert.equal(b, a);
  assert.equal(a.prompts.length, 2);
  a.push(partial({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'working' } }));
  await waitFor(() => h.events.some(e => e.turnId === 'turn-2' && e.type === 'text_delta'));
  await h.adapter.dispatch(dispatch('turn-2', 'live-2'), signal);
  await waitFor(() => a.steers.length === 2);
  assert.equal(a.steers[1].expected_request_id, a.prompts[1]._meta[idKey]);
  assert.deepEqual(a.steers[1].content_blocks, [{ type: 'text', text: 'live-2' }]);
  a.push(result(a.prompts[1]._meta[idKey]));
  await h.idle('turn-2');
  assert.equal(h.attempts.length, 1);
  assert.equal(h.events.filter(e => e.type === 'idle').length, 2);
});

test('batches declined steers (idle/stale) and draining follow-ups at turn tail on the same session', async t => {
  const h = await setup(t);
  const a = await h.begin('turn-decline');
  a.onSteer(async () => ({ steered: false, reason: 'idle' }));
  a.push(init());
  await waitFor(() => readFile(join(h.stateDir, 'sessions', `${session}.json`), 'utf8').catch(() => undefined));

  const signal = new AbortController().signal;
  await h.adapter.dispatch(dispatch('turn-decline', 'race-1'), signal);
  await waitFor(() => a.steers.length === 1);
  // After first decline sets phase='draining', second follow-up queues directly without another steer RPC.
  await h.adapter.dispatch(dispatch('turn-decline', 'race-2'), signal);

  // First result finishes -> adapter writes combined follow-up on the same session and stays active.
  a.push(result(a.prompts[0]._meta[idKey]));
  await waitFor(() => a.prompts.length === 2);
  assert.equal(a.prompts[1].message.content, 'race-1\n\nrace-2');
  assert.equal(h.adapter.isActive(), true);
  assert.equal(h.events.filter(e => e.type === 'idle').length, 0);

  a.push(result(a.prompts[1]._meta[idKey]));
  await h.idle('turn-decline');
  assert.equal(h.attempts.length, 1);
  assert.equal(a.steers.length, 1);
});

test('fails the turn without replay when live steering errors', async t => {
  const h = await setup(t);
  const a = await h.begin('turn-steer-fail');
  a.onSteer(async () => ({ steered: false, reason: 'unsupported' }));
  a.push(init());
  await waitFor(() => readFile(join(h.stateDir, 'sessions', `${session}.json`), 'utf8').catch(() => undefined));

  await h.adapter.dispatch(dispatch('turn-steer-fail', 'bad-steer'), new AbortController().signal);
  await h.idle('turn-steer-fail');
  assert.equal(a.closed, true);
  assert.match(h.events.find(e => e.type === 'error').message, /live steering failed/i);
});

test('classifies Invalid OIDC token, retries missing/400/token-limit resume once, and never replays generic EOF', async t => {
  const stateDir = await temp(t);
  const first = await setup(t, {}, stateDir);
  const a = await first.begin('seed');
  a.push(init(), result(a.prompts[0]._meta[idKey]));
  await first.idle('seed');
  await first.adapter.close();

  // 1. Missing conversation on resume -> retries once without resume, then fails if retry also fails.
  const second = await setup(t, {}, stateDir);
  const b = await second.begin('missing-resume');
  assert.equal(b.resume, nativeId);
  b.emitStderr(`No conversation found with session ID: ${nativeId}\n`);
  b.eof();
  const fresh = await waitFor(() => second.attempts[1]?.prompts.length && second.attempts[1]);
  assert.equal(fresh.resume, undefined);
  fresh.push(init('00000000-0000-4000-8000-000000000002'), result(fresh.prompts[0]._meta[idKey], { session_id: '00000000-0000-4000-8000-000000000002' }));
  await second.idle('missing-resume');
  assert.equal(second.attempts.length, 2);
  await second.adapter.close();

  // 2. 400 / prompt is too long via ExecutionError (even after an error assistant frame) on resume -> retries once without resume.
  const third = await setup(t, {}, stateDir);
  const c = await third.begin('too-long');
  assert.equal(c.resume, '00000000-0000-4000-8000-000000000002');
  c.push(
    { ...assistant('err-msg', [block('text', 'prompt is too long: 250000 tokens > 200000 maximum')]), error: 'invalid_request_error' },
    new ExecutionError(['prompt is too long: 250000 tokens > 200000 maximum'], 'error_during_execution'),
  );
  const cRetry = await waitFor(() => third.attempts[1]?.prompts.length && third.attempts[1]);
  assert.equal(cRetry.resume, undefined);
  cRetry.push(init(nativeId), result(cRetry.prompts[0]._meta[idKey]));
  await third.idle('too-long');
  assert.equal(third.events.some(ev => ev.turnId === 'too-long' && ev.type === 'error'), false);
  assert.equal(third.events.find(ev => ev.turnId === 'too-long' && ev.type === 'turn_end').stopReason, 'end_turn');
  await third.adapter.close();

  // 2b. 400 provider rejection delivered as an error result frame -> resets phase to 'starting' and retries once cleanly.
  const thirdB = await setup(t, {}, stateDir);
  const cb = await thirdB.begin('result-400');
  assert.equal(cb.resume, nativeId);
  cb.push(result(cb.prompts[0]._meta[idKey], {
    subtype: 'error_during_execution',
    is_error: true,
    errors: ['400 the request parameters were rejected by the model provider (abc-1/def-2)'],
  }));
  const cbRetry = await waitFor(() => thirdB.attempts[1]?.prompts.length && thirdB.attempts[1]);
  assert.equal(cbRetry.resume, undefined);
  cbRetry.push(init(nativeId), assistant('fresh-ok', [block('text', 'recovered')]), result(cbRetry.prompts[0]._meta[idKey]));
  await thirdB.idle('result-400');
  assert.equal(thirdB.events.some(ev => ev.turnId === 'result-400' && ev.type === 'error'), false);
  assert.equal(thirdB.events.find(ev => ev.turnId === 'result-400' && ev.type === 'text_delta')?.delta, 'recovered');
  assert.equal(thirdB.events.find(ev => ev.turnId === 'result-400' && ev.type === 'turn_end').stopReason, 'end_turn');
  await thirdB.adapter.close();

  // 3. Invalid OIDC token -> surfaces clear re-login error without retry, and redacts token.
  const fourth = await setup(t, {}, stateDir);
  const d = await fourth.begin('oidc');
  d.emitStderr('auth error: Invalid OIDC token for secret-workbuddy-token\n');
  d.eof();
  await fourth.idle('oidc');
  assert.equal(fourth.attempts.length, 1);
  const oidcError = fourth.events.find(e => e.type === 'error').message;
  assert.match(oidcError, /Invalid OIDC token.*Open WorkBuddy desktop/i);
  assert.doesNotMatch(oidcError, /secret-workbuddy-token/);

  // 4. Generic EOF without result -> fails without retry and redacts token.
  const e = await fourth.begin('eof');
  e.emitStderr('crash with secret-workbuddy-token\n');
  e.eof();
  await fourth.idle('eof');
  assert.equal(fourth.attempts.length, 2);
  const eofError = fourth.events.filter(ev => ev.type === 'error').at(-1).message;
  assert.match(eofError, /\[redacted\]/);
  assert.doesNotMatch(eofError, /secret-workbuddy-token/);
});

test('handles subagent lifecycle (task_notification and task_updated) and 12s heartbeats', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const h = await setup(t);
  const a = await h.begin('sub-hb');
  a.push(
    init(),
    assistant('spawn', [tool('child-1', 'Agent', { prompt: 'Check files', description: 'Inspector', run_in_background: true })]),
    { type: 'system', subtype: 'task_started', task_id: 'task-1', tool_use_id: 'child-1', description: 'Inspector', uuid: 'ts1', session_id: nativeId },
    { type: 'user', session_id: nativeId, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'child-1', content: 'launched' }] }, tool_use_result: { status: 'async_launched', agentId: 'task-1' } },
  );
  await waitFor(() => h.events.some(e => e.type === 'turn_start' && e.subagentToolCallId === 'child-1'));

  const since = h.events.length;
  t.mock.timers.tick(12_000);
  assert.deepEqual(
    h.events.slice(since).filter(e => e.type === 'heartbeat').map(e => ({ turnId: e.turnId, subagentToolCallId: e.subagentToolCallId })),
    [
      { turnId: 'sub-hb', subagentToolCallId: undefined },
      { turnId: 'sub-hb', subagentToolCallId: 'child-1' },
    ],
  );

  a.push(
    assistant('child-msg', [block('text', 'Done inspecting')], 'child-1'),
    { type: 'system', subtype: 'task_updated', task_id: 'task-1', status: 'completed', patch: { status: 'completed' } },
    result(a.prompts[0]._meta[idKey]),
  );
  await h.idle('sub-hb');
  const childEvents = h.events.filter(e => e.subagentToolCallId === 'child-1');
  assert.equal(childEvents.find(e => e.type === 'text_delta').delta, 'Done inspecting');
  assert.equal(childEvents.find(e => e.type === 'turn_end').stopReason, 'end_turn');
});

test('stdio MCP socket routes tool calls to the active turn', async t => {
  const h = await setup(t);
  const a = await h.begin('mcp-turn');
  const calls = [];
  const url = await server(t, async (req, res, target) => {
    assert.equal(target.pathname, '/api/bridge/tool-call');
    calls.push(await readJson(req));
    return json(res, { content: 'sent' });
  });
  const input = new PassThrough();
  const output = new PassThrough();
  const socketPath = a.options.mcpServers.nia.env.NIA_BRIDGE_MCP_SOCKET;
  const mcp = runStdioMcp({ sessionId: session, baseUrl: url, tokenFile: h.options.tokenFile, socketPath, input, output });
  try {
    const reply = new Promise(resolve => output.once('data', data => resolve(JSON.parse(data))));
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'send_message', arguments: { text: 'hello' } } }) + '\n');
    assert.deepEqual((await reply).result.content, [{ type: 'text', text: 'sent' }]);
  } finally {
    input.end();
    await mcp;
  }
  assert.deepEqual(calls.map(c => [c.turnId, c.name, c.arguments]), [['mcp-turn', 'send_message', { text: 'hello' }]]);
  a.push(init(), result(a.prompts[0]._meta[idKey]));
  await h.idle('mcp-turn');
});

test('rebuilds transport cleanly when writing to an idle resident transport fails', async t => {
  const h = await setup(t);
  const a = await h.begin('idle-write-1');
  a.push(init(), result(a.prompts[0]._meta[idKey]));
  await h.idle('idle-write-1');

  // Simulate broken stdin on the idle resident transport before the next dispatch.
  a.transport.sendUserMessage = () => { throw new Error('EPIPE'); };
  const b = await h.begin('idle-write-2');
  assert.notEqual(b, a);
  assert.equal(b.resume, nativeId);
  b.push(init(), assistant('rebuilt', [block('text', 'after rebuild')]), result(b.prompts[0]._meta[idKey]));
  await h.idle('idle-write-2');
  assert.equal(h.events.some(ev => ev.turnId === 'idle-write-2' && ev.type === 'error'), false);
  assert.equal(h.events.find(ev => ev.turnId === 'idle-write-2' && ev.type === 'text_delta')?.delta, 'after rebuild');
  assert.equal(h.events.find(ev => ev.turnId === 'idle-write-2' && ev.type === 'turn_end').stopReason, 'end_turn');
});

test('rejects symbolic-link session state file', { skip: process.platform === 'win32' }, async t => {
  const dir = await temp(t);
  const outside = join(dir, 'outside');
  await mkdir(join(dir, 'sessions'), { mode: 0o700 });
  await writeFile(outside, JSON.stringify({ session_id: nativeId }));
  await symlink(outside, join(dir, 'sessions', `${session}.json`));
  await assert.rejects(setup(t, {}, dir), /regular file/);
});

test('passes process.execPath and prepends current node directory to PATH when missing', async t => {
  const pathKey = process.platform === 'win32'
    ? (Object.keys(process.env).find(key => key.toLowerCase() === 'path') ?? 'Path')
    : 'PATH';
  const prevPath = process.env[pathKey];
  t.after(() => {
    if (prevPath === undefined) delete process.env[pathKey];
    else process.env[pathKey] = prevPath;
  });
  process.env[pathKey] = '/nonexistent-workbuddy-test-bin';
  const h = await setup(t);
  const a = await h.begin('path-check');
  assert.equal(a.options.executable, process.execPath);
  const { delimiter, dirname } = await import('node:path');
  assert.equal(a.options.env[pathKey].split(delimiter)[0], dirname(process.execPath));
  a.push(init(), result(a.prompts[0]._meta[idKey]));
  await h.idle('path-check');
});

test('retries once with refreshed environment on 401 Authentication required (including on resident transport) and surfaces re-login error if retry fails', async t => {
  let envCalls = 0;
  const h = await setup(t, {
    resolveEnvFn: async () => {
      envCalls++;
      return { CODEBUDDY_AUTH_TOKEN: `tok-${envCalls}` };
    },
  });

  // Seed resident session on turn 1.
  const a = await h.begin('auth-turn-1');
  assert.equal(a.options.env.CODEBUDDY_AUTH_TOKEN, 'tok-1');
  a.push(init(), result(a.prompts[0]._meta[idKey]));
  await h.idle('auth-turn-1');

  // Turn 2 reuses resident transport and hits 401 Authentication required -> rebuilds transport with fresh env and resumes savedId.
  await h.adapter.dispatch(dispatch('auth-turn-2', 'after-expiry'), new AbortController().signal);
  await waitFor(() => a.prompts.length >= 2);
  a.push(
    { ...assistant('err-401', [block('text', '401 Unauthorized')]), error: 'authentication_failed' },
    result(a.prompts[1]._meta[idKey], {
      subtype: 'error_during_execution',
      is_error: true,
      errors: ['401 Authentication required. Please use /login command to sign in to your account (auth-type:custom-token)'],
    }),
  );
  const rebuilt = await waitFor(() => h.attempts[1]?.prompts.length && h.attempts[1]);
  assert.equal(rebuilt.resume, nativeId);
  assert.equal(rebuilt.options.env.CODEBUDDY_AUTH_TOKEN, 'tok-2');
  rebuilt.push(init(), assistant('ok-after-refresh', [block('text', 'recovered auth')]), result(rebuilt.prompts[0]._meta[idKey]));
  await h.idle('auth-turn-2');
  assert.equal(h.events.some(ev => ev.turnId === 'auth-turn-2' && ev.type === 'error'), false);
  assert.equal(h.events.find(ev => ev.turnId === 'auth-turn-2' && ev.type === 'text_delta')?.delta, 'recovered auth');

  // Turn 3 fails with 401 twice -> stops after 1 retry and surfaces clear re-login error.
  await h.adapter.dispatch(dispatch('auth-turn-3', 'still-expired'), new AbortController().signal);
  await waitFor(() => rebuilt.prompts.length >= 2);
  rebuilt.push(result(rebuilt.prompts[1]._meta[idKey], {
    subtype: 'error_during_execution',
    is_error: true,
    errors: ['401 Authentication required. Please use /login command to sign in to your account'],
  }));
  const retryFail = await waitFor(() => h.attempts[2]?.prompts.length && h.attempts[2]);
  retryFail.push(
    { ...assistant('err-401-retry', [block('text', '401 Unauthorized')]), error: 'authentication_failed' },
    result(retryFail.prompts[0]._meta[idKey], {
      subtype: 'error_during_execution',
      is_error: true,
      errors: ['401 Authentication required. Please use /login command to sign in to your account'],
    }),
  );
  await h.idle('auth-turn-3');
  assert.equal(h.attempts.length, 3);
  const errEvent = h.events.find(ev => ev.turnId === 'auth-turn-3' && ev.type === 'error');
  assert.match(errEvent.message, /401 Authentication required.*Open WorkBuddy desktop/i);
});
