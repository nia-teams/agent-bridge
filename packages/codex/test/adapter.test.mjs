import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { HttpUplink } from '@nia-teams/agent-bridge-core';
import { createCodexAdapter } from '../dist/index.js';
import { json, readJson, server, session, temp, waitFor } from '../../core/test/helpers.mjs';

const binary = fileURLToPath(new URL('./mock-codex.mjs', import.meta.url));
async function setup(t, opts = {}) {
  const cwd = await temp(t);
  const codexHome = join(cwd, 'codex');
  await mkdir(codexHome, { recursive: true });
  const log = join(cwd, 'mock.jsonl');
  const previousLog = process.env.MOCK_CODEX_LOG;
  process.env.MOCK_CODEX_LOG = log;
  t.after(() => {
    if (previousLog === undefined) delete process.env.MOCK_CODEX_LOG;
    else process.env.MOCK_CODEX_LOG = previousLog;
  });
  const events = [];
  const errors = [];
  const adapter = await createCodexAdapter({ sessionId: session, baseUrl: 'http://localhost:8080', tokenFile: join(cwd, 'token'),
    contract: { systemPrompt: '', tools: [], eventSeq: 0, ...opts.contract }, uplink: {
      emit: (type, fields) => { events.push({ type, ...fields }); return events.length; }, waitForAck: async () => {},
    } }, { binary, cwd, stateDir: cwd, codexHome, onError: error => errors.push(error), ...opts.codex });
  t.after(() => adapter.close());
  const dispatch = (turnId, text, deliveryId = turnId, messageId = undefined, extra = undefined) => adapter.dispatch(
    { type: 'dispatch', sessionId: session, turnId, deliveries: [{ id: deliveryId, text, ...(messageId ? { messageId } : {}) }], ...extra },
    new AbortController().signal,
  );
  const idle = turnId => waitFor(() => events.some(event => event.type === 'idle' && event.turnId === turnId));
  const readLog = async () => (await readFile(log, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  })).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const launches = async () => (await readLog()).filter(line => line.process).length;
  return { cwd, codexHome, dispatch, idle, events, errors, readLog, launches, adapter };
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

test('local mode without managed auth file does not invoke account/login/start and omits unset effort', { timeout: 8000 }, async t => {
  const { dispatch, idle, readLog } = await setup(t);
  await dispatch('t1', 'finish');
  await idle('t1');
  const entries = await readLog();
  assert.equal(entries.some(e => e.method === 'account/login/start'), false);
  const turnStart = entries.find(e => e.method === 'turn/start');
  assert.equal(Object.hasOwn(turnStart.params, 'effort'), false);
});

test('managed ChatGPT auth logs in on start, hot-rotates on disk update without restart, and forwards trimmed effort', { timeout: 8000 }, async t => {
  const { codexHome, dispatch, idle, readLog, launches } = await setup(t, { contract: { effort: '  high  ' } });
  const authFile = join(codexHome, 'nia-chatgpt-auth-tokens.json');
  await writeFile(authFile, JSON.stringify({ access_token: 'tok-1', account_id: 'acct-1', plan_type: 'plus', expiry: '2026-12-31T00:00:00Z' }));

  await dispatch('t1', 'finish');
  await idle('t1');
  // Same token on disk -> should not re-login.
  await dispatch('t2', 'finish');
  await idle('t2');
  // Update token on disk (plan_type omitted -> null) -> should hot-rotate in memory without restarting AppServer.
  await writeFile(authFile, JSON.stringify({ access_token: 'tok-2', account_id: 'acct-2' }));
  await dispatch('t3', 'finish');
  await idle('t3');

  assert.equal(await launches(), 1);
  const entries = await readLog();
  const logins = entries.filter(e => e.method === 'account/login/start').map(e => e.params);
  assert.deepEqual(logins, [
    { type: 'chatgptAuthTokens', accessToken: 'tok-1', chatgptAccountId: 'acct-1', chatgptPlanType: 'plus' },
    { type: 'chatgptAuthTokens', accessToken: 'tok-2', chatgptAccountId: 'acct-2', chatgptPlanType: null },
  ]);
  const turnStarts = entries.filter(e => e.method === 'turn/start');
  assert.equal(turnStarts.length, 3);
  assert.ok(turnStarts.every(e => e.params.effort === 'high'));
});

test('account/chatgptAuthTokens/refresh returns -32000 when unchanged, and removing auth file between turns fails closed', { timeout: 8000 }, async t => {
  const { codexHome, dispatch, idle, events, errors, readLog, launches } = await setup(t);
  const authFile = join(codexHome, 'nia-chatgpt-auth-tokens.json');
  await writeFile(authFile, JSON.stringify({ access_token: 'tok-1', account_id: 'acct-1', plan_type: 'plus' }));

  // First turn starts app-server with tok-1.
  await dispatch('t1', 'finish');
  await idle('t1');

  // Refresh with same tok-1 on disk -> replies JSON-RPC error -32000 -> unauthorized (auth_invalid).
  await dispatch('t2', 'refresh-auth');
  await idle('t2');
  assert.equal(events.find(e => e.type === 'error' && e.turnId === 't2')?.errorCode, 'auth_invalid');
  const entriesAfterT2 = await readLog();
  assert.deepEqual(entriesAfterT2.find(e => e.id === 'refresh-2' && !e.method)?.error, {
    code: -32000, message: 'No fresher managed ChatGPT auth token available',
  });
  const turnStartsBeforeRemoval = entriesAfterT2.filter(e => e.method === 'turn/start').length;

  // Remove auth file after managed token was applied -> syncManagedAuth fails closed, retires app-server, emits auth_invalid.
  await rm(authFile, { force: true });
  await dispatch('t3', 'finish');
  await idle('t3');
  assert.equal(events.find(e => e.type === 'error' && e.turnId === 't3')?.errorCode, 'auth_invalid');
  assert.equal(events.find(e => e.type === 'turn_end' && e.turnId === 't3')?.stopReason, 'error');
  const entriesAfterT3 = await readLog();
  assert.equal(entriesAfterT3.filter(e => e.method === 'turn/start').length, turnStartsBeforeRemoval, 'fail-closed must not run turn/start with stale in-memory token');
  assert.equal(await launches(), 1);

  // Restoring a fresh auth file launches a new app-server and succeeds.
  await writeFile(authFile, JSON.stringify({ access_token: 'tok-2', account_id: 'acct-2', plan_type: 'pro' }));
  await dispatch('t4', 'finish');
  await idle('t4');
  assert.equal(await launches(), 2);
  assert.equal(events.find(e => e.type === 'turn_end' && e.turnId === 't4')?.stopReason, 'end_turn');
  assert.equal(errors.length, 0);
});

test('account/chatgptAuthTokens/refresh with corrupt file during refresh replies -32000 and reports without leaking JSON fragment', { timeout: 8000 }, async t => {
  const cwd = await temp(t);
  const codexHome = join(cwd, 'codex');
  await mkdir(codexHome, { recursive: true });
  const authFile = join(codexHome, 'nia-chatgpt-auth-tokens.json');
  await writeFile(authFile, JSON.stringify({ access_token: 'tok-1', account_id: 'acct-1', plan_type: 'plus' }));

  const customMock = join(cwd, 'corrupt-refresh-mock.mjs');
  const log = join(cwd, 'corrupt-refresh-mock.jsonl');
  await writeFile(customMock, `
    import { appendFileSync, writeFileSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    const write = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      appendFileSync(${JSON.stringify(log)}, JSON.stringify(msg) + '\\n');
      if (msg.method === 'initialize') write({ id: msg.id, result: {} });
      else if (msg.method === 'account/login/start') write({ id: msg.id, result: { type: msg.params.type } });
      else if (msg.method === 'thread/start') write({ id: msg.id, result: { thread: { id: 'thr-1' }, model: 'fixture' } });
      else if (msg.method === 'turn/start') {
        write({ method: 'turn/started', params: { threadId: 'thr-1', turn: { id: 'native-1', status: 'inProgress', items: [] } } });
        write({ id: msg.id, result: { turn: { id: 'native-1', status: 'inProgress', items: [] } } });
        writeFileSync(${JSON.stringify(authFile)}, '{"access_token":"secret-leak-marker"');
        write({ id: 'srv-corrupt-1', method: 'account/chatgptAuthTokens/refresh', params: { reason: 'unauthorized', previousAccountId: 'acct-1' } });
      } else if (msg.id === 'srv-corrupt-1') {
        write({ method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: 'native-1', status: 'failed', items: [], error: { message: 'Unauthorized', codexErrorInfo: 'unauthorized' } } } });
      }
    }
  `, { mode: 0o755 });

  const events = [];
  const errors = [];
  const adapter = await createCodexAdapter({
    sessionId: session, baseUrl: 'http://localhost:8080', tokenFile: join(cwd, 'token'),
    contract: { systemPrompt: '', tools: [], eventSeq: 0 },
    uplink: { emit: (type, fields) => { events.push({ type, ...fields }); return events.length; }, waitForAck: async () => {} },
  }, { binary: customMock, cwd, stateDir: cwd, codexHome, onError: error => errors.push(error) });
  t.after(() => adapter.close());

  await adapter.dispatch({ type: 'dispatch', sessionId: session, turnId: 't1', deliveries: [{ id: 'd1', text: 'go' }] }, new AbortController().signal);
  await waitFor(() => events.some(e => e.type === 'idle' && e.turnId === 't1'));

  const entries = (await readFile(log, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(entries.find(e => e.id === 'srv-corrupt-1' && !e.method)?.error, {
    code: -32000, message: 'No fresher managed ChatGPT auth token available',
  });
  assert.equal(events.find(e => e.type === 'error' && e.turnId === 't1')?.errorCode, 'auth_invalid');
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /malformed JSON/);
  assert.equal(errors[0].cause, undefined);
  assert.equal(String(errors[0]).includes('secret-leak-marker'), false);
});

test('in-flight account/login/start does not overwrite a newer token applied concurrently via refresh', { timeout: 8000 }, async t => {
  const cwd = await temp(t);
  const codexHome = join(cwd, 'codex');
  await mkdir(codexHome, { recursive: true });
  const authFile = join(codexHome, 'nia-chatgpt-auth-tokens.json');
  await writeFile(authFile, JSON.stringify({ access_token: 'tok-1', account_id: 'acct-1', plan_type: 'plus' }));

  const customMock = join(cwd, 'race-auth-mock.mjs');
  const log = join(cwd, 'race-auth-mock.jsonl');
  await writeFile(customMock, `
    import { appendFileSync, writeFileSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    const write = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
    let pendingLoginId;
    let nativeCount = 0;
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      appendFileSync(${JSON.stringify(log)}, JSON.stringify(msg) + '\\n');
      if (msg.method === 'initialize') write({ id: msg.id, result: {} });
      else if (msg.method === 'account/login/start') {
        pendingLoginId = msg.id;
        // While login(tok-1) is still in flight, disk rotates to tok-2 and Codex triggers refresh.
        writeFileSync(${JSON.stringify(authFile)}, JSON.stringify({ access_token: 'tok-2', account_id: 'acct-2', plan_type: 'pro' }));
        write({ id: 'srv-race-refresh', method: 'account/chatgptAuthTokens/refresh', params: { reason: 'unauthorized', previousAccountId: 'acct-1' } });
      } else if (msg.id === 'srv-race-refresh') {
        // Now complete the older in-flight login(tok-1) AFTER refresh already moved state to tok-2.
        write({ id: pendingLoginId, result: { type: 'chatgptAuthTokens' } });
      } else if (msg.method === 'thread/start') {
        write({ id: msg.id, result: { thread: { id: 'thr-1' }, model: 'fixture' } });
      } else if (msg.method === 'turn/start') {
        const tid = 'native-' + (++nativeCount);
        write({ method: 'turn/started', params: { threadId: 'thr-1', turn: { id: tid, status: 'inProgress', items: [] } } });
        write({ id: msg.id, result: { turn: { id: tid, status: 'inProgress', items: [] } } });
        if (nativeCount === 2) {
          // On turn 2, ask refresh again while tok-2 is still on disk -> must reply -32000 (proves tok-2 was not overwritten by tok-1).
          write({ id: 'srv-verify-refresh', method: 'account/chatgptAuthTokens/refresh', params: { reason: 'unauthorized', previousAccountId: 'acct-2' } });
        } else {
          write({ method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: tid, status: 'completed', items: [] } } });
        }
      } else if (msg.id === 'srv-verify-refresh') {
        write({ method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: 'native-2', status: 'completed', items: [] } } });
      }
    }
  `, { mode: 0o755 });

  const events = [];
  const adapter = await createCodexAdapter({
    sessionId: session, baseUrl: 'http://localhost:8080', tokenFile: join(cwd, 'token'),
    contract: { systemPrompt: '', tools: [], eventSeq: 0 },
    uplink: { emit: (type, fields) => { events.push({ type, ...fields }); return events.length; }, waitForAck: async () => {} },
  }, { binary: customMock, cwd, stateDir: cwd, codexHome });
  t.after(() => adapter.close());

  await adapter.dispatch({ type: 'dispatch', sessionId: session, turnId: 't1', deliveries: [{ id: 'd1', text: 'first' }] }, new AbortController().signal);
  await waitFor(() => events.some(e => e.type === 'idle' && e.turnId === 't1'));
  await adapter.dispatch({ type: 'dispatch', sessionId: session, turnId: 't2', deliveries: [{ id: 'd2', text: 'second' }] }, new AbortController().signal);
  await waitFor(() => events.some(e => e.type === 'idle' && e.turnId === 't2'));

  const entries = (await readFile(log, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(entries.find(e => e.id === 'srv-race-refresh' && !e.method)?.result, {
    accessToken: 'tok-2', chatgptAccountId: 'acct-2', chatgptPlanType: 'pro',
  });
  // Turn 2 saw tok-2 already applied: no second account/login/start, and verify refresh replied -32000.
  assert.equal(entries.filter(e => e.method === 'account/login/start').length, 1);
  assert.deepEqual(entries.find(e => e.id === 'srv-verify-refresh' && !e.method)?.error, {
    code: -32000, message: 'No fresher managed ChatGPT auth token available',
  });
});

test('account/chatgptAuthTokens/refresh responds with fresher disk token and updates applied fingerprint', { timeout: 8000 }, async t => {
  const cwd = await temp(t);
  const codexHome = join(cwd, 'codex');
  await mkdir(codexHome, { recursive: true });
  const authFile = join(codexHome, 'nia-chatgpt-auth-tokens.json');
  await writeFile(authFile, JSON.stringify({ access_token: 'tok-1', account_id: 'acct-1', plan_type: 'plus' }));

  const customMock = join(cwd, 'refresh-mock.mjs');
  const log = join(cwd, 'refresh-mock.jsonl');
  await writeFile(customMock, `
    import { appendFileSync, writeFileSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    const write = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
    let nativeCount = 0;
    let turnId;
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      appendFileSync(${JSON.stringify(log)}, JSON.stringify(msg) + '\\n');
      if (msg.method === 'initialize') write({ id: msg.id, result: {} });
      else if (msg.method === 'account/login/start') write({ id: msg.id, result: { type: msg.params.type } });
      else if (msg.method === 'thread/start') write({ id: msg.id, result: { thread: { id: 'thr-1' }, model: 'fixture' } });
      else if (msg.method === 'turn/start') {
        turnId = 'native-' + (++nativeCount);
        write({ method: 'turn/started', params: { threadId: 'thr-1', turn: { id: turnId, status: 'inProgress', items: [] } } });
        write({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });
        if (nativeCount === 1) {
          writeFileSync(${JSON.stringify(authFile)}, JSON.stringify({ access_token: 'tok-2', account_id: 'acct-2', plan_type: 'pro' }));
          write({ id: 'srv-refresh-1', method: 'account/chatgptAuthTokens/refresh', params: { reason: 'unauthorized', previousAccountId: 'acct-1' } });
        } else {
          write({ method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: turnId, status: 'completed', items: [] } } });
        }
      } else if (msg.id === 'srv-refresh-1') {
        write({ method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: turnId, status: 'completed', items: [] } } });
      }
    }
  `, { mode: 0o755 });

  const events = [];
  const adapter = await createCodexAdapter({
    sessionId: session, baseUrl: 'http://localhost:8080', tokenFile: join(cwd, 'token'),
    contract: { systemPrompt: '', tools: [], eventSeq: 0 },
    uplink: { emit: (type, fields) => { events.push({ type, ...fields }); return events.length; }, waitForAck: async () => {} },
  }, { binary: customMock, cwd, stateDir: cwd, codexHome });
  t.after(() => adapter.close());

  await adapter.dispatch({ type: 'dispatch', sessionId: session, turnId: 't1', deliveries: [{ id: 'd1', text: 'go' }] }, new AbortController().signal);
  await waitFor(() => events.some(e => e.type === 'idle' && e.turnId === 't1'));
  // Second turn should see tok-2 already applied and NOT call account/login/start again.
  await adapter.dispatch({ type: 'dispatch', sessionId: session, turnId: 't2', deliveries: [{ id: 'd2', text: 'next' }] }, new AbortController().signal);
  await waitFor(() => events.some(e => e.type === 'idle' && e.turnId === 't2'));

  const entries = (await readFile(log, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(entries.find(e => e.id === 'srv-refresh-1' && !e.method)?.result, {
    accessToken: 'tok-2', chatgptAccountId: 'acct-2', chatgptPlanType: 'pro',
  });
  assert.equal(entries.filter(e => e.method === 'account/login/start').length, 1);
  assert.equal(events.find(e => e.type === 'turn_end' && e.turnId === 't1')?.stopReason, 'end_turn');
});

for (const [label, body] of [
  ['malformed JSON', '{not-json'],
  ['missing access_token', JSON.stringify({ account_id: 'acct-1' })],
  ['missing account_id', JSON.stringify({ access_token: 'tok-1' })],
  ['invalid plan_type', JSON.stringify({ access_token: 'tok-1', account_id: 'acct-1', plan_type: 123 })],
]) {
  test(`corrupt managed auth file (${label}) fails with auth_invalid without falling back`, { timeout: 8000 }, async t => {
    const { codexHome, dispatch, idle, events, readLog } = await setup(t);
    await writeFile(join(codexHome, 'nia-chatgpt-auth-tokens.json'), body);
    await dispatch('t1', 'finish');
    await idle('t1');
    assert.equal(events.find(e => e.type === 'error' && e.turnId === 't1')?.errorCode, 'auth_invalid');
    const entries = await readLog();
    assert.equal(entries.some(e => e.method === 'thread/start'), false);
    assert.equal(entries.some(e => e.method === 'turn/start'), false);
  });
}

for (const scenario of ['steer-same-chunk-reply-first', 'steer-same-chunk-complete-first']) {
  test(`turn/steer synchronous ordering (${scenario}) emits interleave_start/ack/messages_consumed strictly before turn_end/idle`, { timeout: 8000 }, async t => {
    const { dispatch, idle, events, readLog } = await setup(t);
    await dispatch('t1', 'hold', 'd1', 'msg-1');
    await waitFor(async () => (await readLog()).some(e => e.method === 'turn/start'));

    await dispatch('t1', scenario, 'd2', 'msg-2');
    await idle('t1');

    const interleaveIdx = events.findIndex(e => e.type === 'interleave_start');
    const ackIdx = events.findIndex(e => e.type === 'ack' && e.deliveryId === 'd2');
    const consumedIdx = events.findIndex(e => e.type === 'messages_consumed' && e.messageIds?.includes('msg-2'));
    const turnEndIdx = events.findIndex(e => e.type === 'turn_end' && e.turnId === 't1');
    const idleIdx = events.findIndex(e => e.type === 'idle' && e.turnId === 't1');
    assert.ok(interleaveIdx >= 0 && ackIdx > interleaveIdx && consumedIdx > ackIdx);
    assert.ok(consumedIdx < turnEndIdx && turnEndIdx < idleIdx, JSON.stringify(events.map(e => e.type)));
    assert.equal(events.filter(e => e.type === 'idle').length, 1);
    assert.equal((await readLog()).filter(e => e.method === 'turn/start').length, 1);
  });
}

for (const scenario of ['steer-race-completed-first', 'steer-race-error-first', 'steer-non-steerable']) {
  test(`turn/steer fallback (${scenario}) does not swallow deliveries and runs them as a fresh turn`, { timeout: 8000 }, async t => {
    const { dispatch, events, readLog } = await setup(t);
    await dispatch('t1', 'hold', 'd1', 'msg-1');
    await waitFor(async () => (await readLog()).some(e => e.method === 'turn/start'));

    await dispatch('t1', scenario, 'd2', 'msg-2');
    await waitFor(() => events.filter(e => e.type === 'idle' && e.turnId === 't1').length === 2);

    assert.equal(events.some(e => e.type === 'interleave_start'), false);
    assert.equal(events.some(e => e.type === 'error'), false);
    const consumed = events.filter(e => e.type === 'messages_consumed').flatMap(e => e.messageIds);
    assert.deepEqual(consumed, ['msg-1', 'msg-2']);
    const acks = events.filter(e => e.type === 'ack').map(e => e.deliveryId);
    assert.deepEqual(acks, ['d1', 'd2']);
    const turnStarts = (await readLog()).filter(e => e.method === 'turn/start').map(e => e.params.input[0].text);
    assert.deepEqual(turnStarts, ['hold', scenario]);
  });
}

test('turn/steer unrelated RpcError while turn stays active reports error without false consumed or hanging', { timeout: 8000 }, async t => {
  const { dispatch, idle, events, readLog, adapter } = await setup(t);
  await dispatch('t1', 'hold', 'd1', 'msg-1');
  await waitFor(async () => (await readLog()).some(e => e.method === 'turn/start'));

  await dispatch('t1', 'steer-invalid-active', 'd2', 'msg-2');
  const err = events.find(e => e.type === 'error' && e.turnId === 't1');
  assert.ok(err);
  assert.deepEqual(err.deliveryIds, ['d2']);
  assert.equal(events.some(e => e.type === 'interleave_start'), false);
  assert.deepEqual(events.filter(e => e.type === 'messages_consumed').flatMap(e => e.messageIds), ['msg-1']);
  assert.equal(events.some(e => e.type === 'ack' && e.deliveryId === 'd2'), false);
  assert.equal(adapter.isActive(), true);

  adapter.cancel();
  await idle('t1');
  assert.equal((await readLog()).filter(e => e.method === 'turn/start').length, 1);
});

for (const scenario of ['thread-start', 'thread-resume', 'turn-start-rpc', 'turn-completed']) {
  test(`modelNotFound (${scenario}) retires app-server, clears session cursor, and opens fresh thread/start next turn`, { timeout: 8000 }, async t => {
    const prev = process.env.MOCK_THREAD_MODEL_NOT_FOUND;
    const prevExitOnContinue = process.env.MOCK_EXIT_ON_CONTINUE;
    t.after(() => {
      if (prev === undefined) delete process.env.MOCK_THREAD_MODEL_NOT_FOUND;
      else process.env.MOCK_THREAD_MODEL_NOT_FOUND = prev;
      if (prevExitOnContinue === undefined) delete process.env.MOCK_EXIT_ON_CONTINUE;
      else process.env.MOCK_EXIT_ON_CONTINUE = prevExitOnContinue;
    });
    const { dispatch, idle, events, launches, readLog } = await setup(t);
    if (scenario === 'thread-resume') {
      // Seed a saved thread first, then crash twice (exhausting single auto-recovery) to force thread/resume on t1.
      await dispatch('seed', 'finish');
      await idle('seed');
      process.env.MOCK_EXIT_ON_CONTINUE = '1';
      await dispatch('crash', 'exit');
      await idle('crash');
      delete process.env.MOCK_EXIT_ON_CONTINUE;
      process.env.MOCK_THREAD_MODEL_NOT_FOUND = '1';
    } else if (scenario === 'thread-start') {
      process.env.MOCK_THREAD_MODEL_NOT_FOUND = '1';
    }
    const prompt = scenario === 'turn-start-rpc' ? 'model-not-found-rpc'
      : scenario === 'turn-completed' ? 'model-not-found-completed' : 'finish';
    await dispatch('t1', prompt);
    await idle('t1');
    const err = events.find(e => e.type === 'error' && e.turnId === 't1');
    assert.ok(err);
    assert.equal(err.errorCode, undefined);
    const beforeRecovery = await launches();
    assert.equal(beforeRecovery, scenario === 'thread-resume' ? 3 : 1);
    const logBeforeRecovery = await readLog();
    const resumeCountBefore = logBeforeRecovery.filter(e => e.method === 'thread/resume').length;
    const startCountBefore = logBeforeRecovery.filter(e => e.method === 'thread/start').length;
    if (scenario === 'thread-resume') {
      assert.equal(resumeCountBefore, 2);
    }

    delete process.env.MOCK_THREAD_MODEL_NOT_FOUND;
    await dispatch('t2', 'finish');
    await idle('t2');
    assert.equal(await launches(), beforeRecovery + 1);
    assert.equal(events.find(e => e.type === 'turn_end' && e.turnId === 't2')?.stopReason, 'end_turn');
    const logAfterRecovery = await readLog();
    assert.equal(logAfterRecovery.filter(e => e.method === 'thread/resume').length, resumeCountBefore, 'recovery must not resume stale thread');
    assert.equal(logAfterRecovery.filter(e => e.method === 'thread/start').length, startCountBefore + 1, 'recovery must call thread/start');
  });
}

test('Codex adapter events assemble end-to-end through HttpUplink protocol v2 (thinking, tools, text, steer, error)', { timeout: 10_000 }, async t => {
  const cwd = await temp(t);
  const codexHome = join(cwd, 'codex');
  await mkdir(codexHome, { recursive: true });
  const tokenFile = join(cwd, 'token');
  await writeFile(tokenFile, 'bearer-v2');
  const log = join(cwd, 'mock.jsonl');
  const previousLog = process.env.MOCK_CODEX_LOG;
  process.env.MOCK_CODEX_LOG = log;
  t.after(() => {
    if (previousLog === undefined) delete process.env.MOCK_CODEX_LOG;
    else process.env.MOCK_CODEX_LOG = previousLog;
  });

  const batches = [];
  const allEvents = [];
  const baseUrl = await server(t, async (req, res, url) => {
    if (url.pathname === '/api/bridge/events') {
      const body = await readJson(req);
      batches.push(body);
      allEvents.push(...body.events);
      return json(res, { ok: true, ackSeq: body.events.at(-1).seq });
    }
    res.writeHead(404).end();
  });

  const uplink = new HttpUplink({ baseUrl, tokenFile, sessionId: session, batchMs: 10 });
  uplink.seedCursor(0);
  t.after(() => uplink.close());

  const adapter = await createCodexAdapter(
    { sessionId: session, baseUrl, tokenFile, contract: { systemPrompt: '', tools: [], effort: 'high', eventSeq: 0 }, uplink },
    { binary, cwd, stateDir: cwd, codexHome },
  );
  t.after(() => adapter.close());

  // 1. Turn with thinking -> tool call -> text -> usage -> live steer -> steered text -> turn_end -> idle.
  await adapter.dispatch(
    { type: 'dispatch', sessionId: session, turnId: 't-v2', deliveries: [{ id: 'd1', text: 'v2-full', messageId: 'm1' }] },
    new AbortController().signal,
  );
  await waitFor(() => allEvents.some(e => e.type === 'text_delta' && e.delta === 'First part'));
  await adapter.dispatch(
    { type: 'dispatch', sessionId: session, turnId: 't-v2', deliveries: [{ id: 'd2', text: 'steer-v2-finish', messageId: 'm2' }] },
    new AbortController().signal,
  );
  await waitFor(() => allEvents.some(e => e.type === 'idle' && e.turnId === 't-v2'));

  // 2. Subsequent error turn ensures clean stream reset and error classification under v2.
  await adapter.dispatch(
    { type: 'dispatch', sessionId: session, turnId: 't-err', deliveries: [{ id: 'd3', text: 'rate', messageId: 'm3' }] },
    new AbortController().signal,
  );
  await waitFor(() => allEvents.some(e => e.type === 'idle' && e.turnId === 't-err'));

  assert.ok(batches.length > 0 && batches.every(b => b.protocolVersion === 2));

  const v2Messages = allEvents.filter(e => e.type === 'message' && e.turnId === 't-v2').map(e => e.message);
  assert.equal(v2Messages.length, 4, JSON.stringify(v2Messages));
  assert.equal(v2Messages[0].type, 'assistant');
  assert.equal(v2Messages[0].reasoning, 'Plan step');
  assert.deepEqual(v2Messages[0].toolCalls, [{ id: 'cmd-1', name: 'shell', arguments: '{"command":"echo hi"}' }]);
  assert.equal(v2Messages[0].stopReason, 'tool_use');
  assert.deepEqual(v2Messages[1], { type: 'tool', toolCallId: 'cmd-1', content: 'hi\n' });
  assert.equal(v2Messages[2].type, 'assistant');
  assert.equal(v2Messages[2].content, 'First part');
  assert.equal(v2Messages[2].inputTokens, 24);
  assert.equal(v2Messages[3].type, 'assistant');
  assert.equal(v2Messages[3].content, 'Steered follow-up');
  assert.equal(v2Messages[3].stopReason, 'end_turn');

  // Causal order: pre-steer assistant message is flushed right before interleave_start.
  const preSteerMsgIdx = allEvents.findIndex(e => e.type === 'message' && e.message?.content === 'First part');
  const interleaveIdx = allEvents.findIndex(e => e.type === 'interleave_start' && e.turnId === 't-v2');
  const postSteerMsgIdx = allEvents.findIndex(e => e.type === 'message' && e.message?.content === 'Steered follow-up');
  const turnEndIdx = allEvents.findIndex(e => e.type === 'turn_end' && e.turnId === 't-v2');
  assert.ok(preSteerMsgIdx >= 0 && preSteerMsgIdx < interleaveIdx && interleaveIdx < postSteerMsgIdx && postSteerMsgIdx < turnEndIdx);

  const errEvent = allEvents.find(e => e.type === 'error' && e.turnId === 't-err');
  assert.equal(errEvent?.errorCode, 'quota_exhausted');
});

test('in-place reload retries once on quota_exhausted when disk holds a fresher token, and stops after 1 retry', { timeout: 8000 }, async t => {
  const cwd = await temp(t);
  const codexHome = join(cwd, 'codex');
  await mkdir(codexHome, { recursive: true });
  const authFile = join(codexHome, 'nia-chatgpt-auth-tokens.json');
  await writeFile(authFile, JSON.stringify({ access_token: 'tok-1', account_id: 'acct-1', plan_type: 'plus' }));

  const customMock = join(cwd, 'quota-reload-mock.mjs');
  const log = join(cwd, 'quota-reload-mock.jsonl');
  await writeFile(customMock, `
    import { appendFileSync, writeFileSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    const write = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
    let nativeCount = 0;
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      appendFileSync(${JSON.stringify(log)}, JSON.stringify(msg) + '\\n');
      if (msg.method === 'initialize') write({ id: msg.id, result: {} });
      else if (msg.method === 'account/login/start') write({ id: msg.id, result: { type: msg.params.type } });
      else if (msg.method === 'thread/start') write({ id: msg.id, result: { thread: { id: 'thr-1' }, model: 'fixture' } });
      else if (msg.method === 'turn/start') {
        const tid = 'native-' + (++nativeCount);
        const text = msg.params.input[0].text;
        write({ method: 'turn/started', params: { threadId: 'thr-1', turn: { id: tid, status: 'inProgress', items: [] } } });
        write({ id: msg.id, result: { turn: { id: tid, status: 'inProgress', items: [] } } });
        if (text === 'recover-once' && nativeCount === 1) {
          writeFileSync(${JSON.stringify(authFile)}, JSON.stringify({ access_token: 'tok-2', account_id: 'acct-2', plan_type: 'pro' }));
          write({ method: 'error', params: { threadId: 'thr-1', turnId: tid, willRetry: false, error: { message: 'Individual quota reached' } } });
          write({ method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: tid, status: 'failed', items: [], error: { message: 'Individual quota reached' } } } });
        } else if (text === 'recover-once') {
          write({ method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: tid, status: 'completed', items: [] } } });
        } else if (text === 'fail-twice') {
          const nextTok = nativeCount === 3 ? 'tok-3' : 'tok-4';
          writeFileSync(${JSON.stringify(authFile)}, JSON.stringify({ access_token: nextTok, account_id: 'acct-' + nativeCount, plan_type: 'pro' }));
          write({ method: 'error', params: { threadId: 'thr-1', turnId: tid, willRetry: false, error: { message: 'quota_exhausted' } } });
          write({ method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: tid, status: 'failed', items: [], error: { message: 'quota_exhausted' } } } });
        } else if (text === 'no-fresh-token') {
          write({ method: 'error', params: { threadId: 'thr-1', turnId: tid, willRetry: false, error: { message: 'quota reached' } } });
          write({ method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: tid, status: 'failed', items: [], error: { message: 'quota reached' } } } });
        }
      }
    }
  `, { mode: 0o755 });

  const events = [];
  const adapter = await createCodexAdapter({
    sessionId: session, baseUrl: 'http://localhost:8080', tokenFile: join(cwd, 'token'),
    contract: { systemPrompt: '', tools: [], eventSeq: 0 },
    uplink: { emit: (type, fields) => { events.push({ type, ...fields }); return events.length; }, waitForAck: async () => {} },
  }, { binary: customMock, cwd, stateDir: cwd, codexHome });
  t.after(() => adapter.close());

  // 1. Fresh token on disk -> reloads in place and succeeds without error event.
  await adapter.dispatch({ type: 'dispatch', sessionId: session, turnId: 't1', deliveries: [{ id: 'd1', text: 'recover-once' }] }, new AbortController().signal);
  await waitFor(() => events.some(e => e.type === 'idle' && e.turnId === 't1'));
  assert.equal(events.some(e => e.type === 'error' && e.turnId === 't1'), false);
  assert.equal(events.find(e => e.type === 'turn_end' && e.turnId === 't1')?.stopReason, 'end_turn');

  // 2. Retry also fails even though disk keeps rotating -> stops after 1 retry and reports quota_exhausted.
  await adapter.dispatch({ type: 'dispatch', sessionId: session, turnId: 't2', deliveries: [{ id: 'd2', text: 'fail-twice' }] }, new AbortController().signal);
  await waitFor(() => events.some(e => e.type === 'idle' && e.turnId === 't2'));
  assert.equal(events.filter(e => e.type === 'error' && e.turnId === 't2').length, 1);
  assert.equal(events.find(e => e.type === 'error' && e.turnId === 't2')?.errorCode, 'quota_exhausted');
  assert.equal(events.filter(e => e.type === 'turn_end' && e.turnId === 't2').length, 1);
  assert.equal(events.find(e => e.type === 'turn_end' && e.turnId === 't2')?.stopReason, 'error');

  // 3. No fresher token on disk -> fails immediately without retrying.
  await adapter.dispatch({ type: 'dispatch', sessionId: session, turnId: 't3', deliveries: [{ id: 'd3', text: 'no-fresh-token' }] }, new AbortController().signal);
  await waitFor(() => events.some(e => e.type === 'idle' && e.turnId === 't3'));
  assert.equal(events.find(e => e.type === 'error' && e.turnId === 't3')?.errorCode, 'quota_exhausted');

  const entries = (await readFile(log, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(entries.filter(e => e.method === 'initialize').length, 1, 'in-place reload must not restart app-server');
  // t1: 2 starts (1 + 1 retry), t2: 2 starts (1 + 1 retry cap), t3: 1 start (no fresh token on disk after t2's tok-4 is synced? Wait: t2 wrote tok-4 on retry, so t3 syncs tok-4 in ensureThread then fails with no newer token)
  assert.equal(entries.filter(e => e.method === 'turn/start').length, 5);
});

test('in-place reload retries once on turn/start RPC auth_invalid when disk holds a fresher token', { timeout: 8000 }, async t => {
  const cwd = await temp(t);
  const codexHome = join(cwd, 'codex');
  await mkdir(codexHome, { recursive: true });
  const authFile = join(codexHome, 'nia-chatgpt-auth-tokens.json');
  await writeFile(authFile, JSON.stringify({ access_token: 'tok-1', account_id: 'acct-1', plan_type: 'plus' }));

  const customMock = join(cwd, 'rpc-auth-reload-mock.mjs');
  const log = join(cwd, 'rpc-auth-reload-mock.jsonl');
  await writeFile(customMock, `
    import { appendFileSync, writeFileSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    const write = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
    let startAttempts = 0;
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      appendFileSync(${JSON.stringify(log)}, JSON.stringify(msg) + '\\n');
      if (msg.method === 'initialize') write({ id: msg.id, result: {} });
      else if (msg.method === 'account/login/start') write({ id: msg.id, result: { type: msg.params.type } });
      else if (msg.method === 'thread/start') write({ id: msg.id, result: { thread: { id: 'thr-1' }, model: 'fixture' } });
      else if (msg.method === 'turn/start') {
        startAttempts++;
        if (startAttempts === 1) {
          writeFileSync(${JSON.stringify(authFile)}, JSON.stringify({ access_token: 'tok-2', account_id: 'acct-2', plan_type: 'pro' }));
          write({ id: msg.id, error: { code: 401, message: 'Unauthorized' } });
        } else {
          write({ method: 'turn/started', params: { threadId: 'thr-1', turn: { id: 'native-2', status: 'inProgress', items: [] } } });
          write({ id: msg.id, result: { turn: { id: 'native-2', status: 'inProgress', items: [] } } });
          write({ method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: 'native-2', status: 'completed', items: [] } } });
        }
      }
    }
  `, { mode: 0o755 });

  const events = [];
  const adapter = await createCodexAdapter({
    sessionId: session, baseUrl: 'http://localhost:8080', tokenFile: join(cwd, 'token'),
    contract: { systemPrompt: '', tools: [], eventSeq: 0 },
    uplink: { emit: (type, fields) => { events.push({ type, ...fields }); return events.length; }, waitForAck: async () => {} },
  }, { binary: customMock, cwd, stateDir: cwd, codexHome });
  t.after(() => adapter.close());

  await adapter.dispatch({ type: 'dispatch', sessionId: session, turnId: 't1', deliveries: [{ id: 'd1', text: 'go' }] }, new AbortController().signal);
  await waitFor(() => events.some(e => e.type === 'idle' && e.turnId === 't1'));

  assert.equal(events.some(e => e.type === 'error'), false);
  assert.equal(events.find(e => e.type === 'turn_end' && e.turnId === 't1')?.stopReason, 'end_turn');
  const entries = (await readFile(log, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(entries.filter(e => e.method === 'account/login/start').length, 2);
  assert.equal(entries.filter(e => e.method === 'turn/start').length, 2);
});

test('dispatch.model switches model and effort live without restarting app-server and persists into thread/resume', { timeout: 8000 }, async t => {
  const { dispatch, idle, events, readLog, launches } = await setup(t, {
    contract: { model: 'gpt-5.4', effort: 'high' },
  });

  // Turn 1: inherits contract model + effort.
  await dispatch('t1', 'finish');
  await idle('t1');

  // Turn 2: switch via dispatch.model with codex-sandbox/ prefix + effort suffix.
  await dispatch('t2', 'finish', 't2', undefined, { model: 'codex-sandbox/gpt-5.4-xhigh' });
  await idle('t2');

  // Turn 2b: bare prefix 'codex-sandbox/' must not clear current model or effort ('xhigh').
  await dispatch('t2-noop', 'finish', 't2-noop', undefined, { model: 'codex-sandbox/' });
  await idle('t2-noop');

  // Turn 3: switch to a different model with no effort suffix -> effort omitted.
  await dispatch('t3', 'finish', 't3', undefined, { model: 'gpt-5.3-codex' });
  await idle('t3');

  // Turn 4: switch with colon effort suffix, then trigger exit to verify thread/resume uses updated model.
  await dispatch('t4', 'exit', 't4', undefined, { model: 'gpt-5.4:low' });
  await idle('t4');

  assert.equal(await launches(), 2, 'live model switches must not restart; only crash recovery restarts');
  const entries = await readLog();
  const threadStart = entries.find(e => e.method === 'thread/start');
  assert.equal(threadStart.params.model, 'gpt-5.4');
  const threadResume = entries.find(e => e.method === 'thread/resume');
  assert.equal(threadResume.params.model, 'gpt-5.4');

  const turnStarts = entries.filter(e => e.method === 'turn/start').map(e => e.params);
  assert.equal(turnStarts.length, 6);
  assert.deepEqual({ model: turnStarts[0].model, effort: turnStarts[0].effort }, { model: 'gpt-5.4', effort: 'high' });
  assert.deepEqual({ model: turnStarts[1].model, effort: turnStarts[1].effort }, { model: 'gpt-5.4', effort: 'xhigh' });
  assert.deepEqual({ model: turnStarts[2].model, effort: turnStarts[2].effort }, { model: 'gpt-5.4', effort: 'xhigh' });
  assert.equal(turnStarts[3].model, 'gpt-5.3-codex');
  assert.equal(Object.hasOwn(turnStarts[3], 'effort'), false);
  assert.deepEqual({ model: turnStarts[4].model, effort: turnStarts[4].effort }, { model: 'gpt-5.4', effort: 'low' });
  assert.deepEqual({ model: turnStarts[5].model, effort: turnStarts[5].effort }, { model: 'gpt-5.4', effort: 'low' });
  assert.equal(events.find(e => e.type === 'turn_end' && e.turnId === 't3')?.model, 'gpt-5.3-codex');
  assert.equal(events.find(e => e.type === 'turn_end' && e.turnId === 't4')?.stopReason, 'end_turn');
});

test('app-server unexpected exit recovers once automatically via thread/resume with continuation prompt', { timeout: 8000 }, async t => {
  const { dispatch, idle, events, readLog, launches } = await setup(t);

  await dispatch('t1', 'exit');
  await idle('t1');

  assert.equal(await launches(), 2);
  const entries = await readLog();
  assert.equal(entries.filter(e => e.method === 'thread/resume').length, 1);
  const turnStarts = entries.filter(e => e.method === 'turn/start').map(e => e.params.input[0].text);
  assert.equal(turnStarts.length, 2);
  assert.equal(turnStarts[0], 'exit');
  assert.match(turnStarts[1], /^\[System\] Codex restarted/);
  assert.equal(events.some(e => e.type === 'error' && e.turnId === 't1'), false);
  assert.equal(events.filter(e => e.type === 'turn_end' && e.turnId === 't1').length, 1);
  assert.equal(events.find(e => e.type === 'turn_end' && e.turnId === 't1')?.stopReason, 'end_turn');
  assert.equal(events.filter(e => e.type === 'idle' && e.turnId === 't1').length, 1);
});

test('app-server second crash during recovery terminates with a single error and turn_end', { timeout: 8000 }, async t => {
  const prev = process.env.MOCK_EXIT_ON_CONTINUE;
  process.env.MOCK_EXIT_ON_CONTINUE = '1';
  t.after(() => {
    if (prev === undefined) delete process.env.MOCK_EXIT_ON_CONTINUE;
    else process.env.MOCK_EXIT_ON_CONTINUE = prev;
  });

  const { dispatch, idle, events, readLog, launches } = await setup(t);

  await dispatch('t1', 'exit');
  await idle('t1');

  assert.equal(await launches(), 2, 'must attempt recovery at most once');
  const entries = await readLog();
  assert.equal(entries.filter(e => e.method === 'thread/resume').length, 1);
  assert.equal(entries.filter(e => e.method === 'turn/start').length, 2);
  assert.equal(events.filter(e => e.type === 'error' && e.turnId === 't1').length, 1);
  assert.equal(events.filter(e => e.type === 'turn_end' && e.turnId === 't1').length, 1);
  assert.equal(events.find(e => e.type === 'turn_end' && e.turnId === 't1')?.stopReason, 'error');
  assert.equal(events.filter(e => e.type === 'idle' && e.turnId === 't1').length, 1);
});

test('complete() re-entrancy from failed turn/start reply plus turn/completed does not abort in-place auth retry', { timeout: 8000 }, async t => {
  const cwd = await temp(t);
  const codexHome = join(cwd, 'codex');
  await mkdir(codexHome, { recursive: true });
  const authFile = join(codexHome, 'nia-chatgpt-auth-tokens.json');
  await writeFile(authFile, JSON.stringify({ access_token: 'tok-1', account_id: 'acct-1', plan_type: 'plus' }));

  const customMock = join(cwd, 'reentrant-complete-mock.mjs');
  const log = join(cwd, 'reentrant-complete-mock.jsonl');
  await writeFile(customMock, `
    import { appendFileSync, writeFileSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    const write = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
    let nativeCount = 0;
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      appendFileSync(${JSON.stringify(log)}, JSON.stringify(msg) + '\\n');
      if (msg.method === 'initialize') write({ id: msg.id, result: {} });
      else if (msg.method === 'account/login/start') write({ id: msg.id, result: { type: msg.params.type } });
      else if (msg.method === 'thread/start') write({ id: msg.id, result: { thread: { id: 'thr-1' }, model: 'fixture' } });
      else if (msg.method === 'turn/start') {
        const tid = 'native-' + (++nativeCount);
        if (nativeCount === 1) {
          writeFileSync(${JSON.stringify(authFile)}, JSON.stringify({ access_token: 'tok-2', account_id: 'acct-2', plan_type: 'pro' }));
          const failedTurn = { id: tid, status: 'failed', items: [], error: { message: 'Individual quota reached' } };
          // Emit both failed turn/start reply AND turn/completed notification back-to-back in the same chunk.
          process.stdout.write(
            JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: failedTurn } }) + '\\n' +
            JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-1', turn: failedTurn } }) + '\\n',
          );
        } else {
          write({ method: 'turn/started', params: { threadId: 'thr-1', turn: { id: tid, status: 'inProgress', items: [] } } });
          write({ id: msg.id, result: { turn: { id: tid, status: 'inProgress', items: [] } } });
          write({ method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: tid, status: 'completed', items: [] } } });
        }
      }
    }
  `, { mode: 0o755 });

  const events = [];
  const adapter = await createCodexAdapter({
    sessionId: session, baseUrl: 'http://localhost:8080', tokenFile: join(cwd, 'token'),
    contract: { systemPrompt: '', tools: [], eventSeq: 0 },
    uplink: { emit: (type, fields) => { events.push({ type, ...fields }); return events.length; }, waitForAck: async () => {} },
  }, { binary: customMock, cwd, stateDir: cwd, codexHome });
  t.after(() => adapter.close());

  await adapter.dispatch({ type: 'dispatch', sessionId: session, turnId: 't1', deliveries: [{ id: 'd1', text: 'go' }] }, new AbortController().signal);
  await waitFor(() => events.some(e => e.type === 'idle' && e.turnId === 't1'));

  assert.equal(events.some(e => e.type === 'error'), false);
  assert.equal(events.filter(e => e.type === 'turn_end' && e.turnId === 't1').length, 1);
  assert.equal(events.find(e => e.type === 'turn_end' && e.turnId === 't1')?.stopReason, 'end_turn');
  assert.equal(events.filter(e => e.type === 'idle' && e.turnId === 't1').length, 1);
  const entries = (await readFile(log, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(entries.filter(e => e.method === 'account/login/start').length, 2);
  assert.equal(entries.filter(e => e.method === 'turn/start').length, 2);
});

test('onExit recovery falling back to fresh thread/start replays original input instead of continuation prompt', { timeout: 8000 }, async t => {
  const cwd = await temp(t);
  const codexHome = join(cwd, 'codex');
  await mkdir(codexHome, { recursive: true });

  const customMock = join(cwd, 'exit-fallback-thread-mock.mjs');
  const log = join(cwd, 'exit-fallback-thread-mock.jsonl');
  await writeFile(customMock, `
    import { appendFileSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    const write = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      appendFileSync(${JSON.stringify(log)}, JSON.stringify(msg) + '\\n');
      if (msg.method === 'initialize') write({ id: msg.id, result: {} });
      else if (msg.method === 'thread/start') write({ id: msg.id, result: { thread: { id: 'thr-' + process.pid }, model: 'fixture' } });
      else if (msg.method === 'thread/resume') write({ id: msg.id, error: { code: -32600, message: 'no rollout found for thread' } });
      else if (msg.method === 'turn/start') {
        const entries = (await import('node:fs')).readFileSync(${JSON.stringify(log)}, 'utf8').trim().split('\\n').map(l => JSON.parse(l));
        const starts = entries.filter(e => e.method === 'turn/start').length;
        if (starts === 1) process.exit(3);
        write({ method: 'turn/started', params: { threadId: msg.params.threadId, turn: { id: 'native-2', status: 'inProgress', items: [] } } });
        write({ id: msg.id, result: { turn: { id: 'native-2', status: 'inProgress', items: [] } } });
        write({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: 'native-2', status: 'completed', items: [] } } });
      }
    }
  `, { mode: 0o755 });

  const events = [];
  const adapter = await createCodexAdapter({
    sessionId: session, baseUrl: 'http://localhost:8080', tokenFile: join(cwd, 'token'),
    contract: { systemPrompt: '', tools: [], eventSeq: 0 },
    uplink: { emit: (type, fields) => { events.push({ type, ...fields }); return events.length; }, waitForAck: async () => {} },
  }, { binary: customMock, cwd, stateDir: cwd, codexHome });
  t.after(() => adapter.close());

  await adapter.dispatch({ type: 'dispatch', sessionId: session, turnId: 't1', deliveries: [{ id: 'd1', text: 'original prompt' }] }, new AbortController().signal);
  await waitFor(() => events.some(e => e.type === 'idle' && e.turnId === 't1'));

  assert.equal(events.some(e => e.type === 'error'), false);
  assert.equal(events.find(e => e.type === 'turn_end' && e.turnId === 't1')?.stopReason, 'end_turn');
  const entries = (await readFile(log, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(entries.filter(e => e.method === 'thread/resume').length, 1);
  assert.equal(entries.filter(e => e.method === 'thread/start').length, 2);
  assert.deepEqual(entries.filter(e => e.method === 'turn/start').map(e => e.params.input[0].text), ['original prompt', 'original prompt']);
});

test('adapter.cancel() during onExit automatic recovery emits one cancelled turn_end and leaves no child process behind', { timeout: 8000 }, async t => {
  const cwd = await temp(t);
  const codexHome = join(cwd, 'codex');
  await mkdir(codexHome, { recursive: true });

  const customMock = join(cwd, 'cancel-during-recovery-mock.mjs');
  const log = join(cwd, 'cancel-during-recovery-mock.jsonl');
  await writeFile(customMock, `
    import { appendFileSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    const write = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
    appendFileSync(${JSON.stringify(log)}, JSON.stringify({ process: process.pid }) + '\\n');
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      appendFileSync(${JSON.stringify(log)}, JSON.stringify(msg) + '\\n');
      if (msg.method === 'initialize') write({ id: msg.id, result: {} });
      else if (msg.method === 'thread/start') write({ id: msg.id, result: { thread: { id: 'thr-1' }, model: 'fixture' } });
      else if (msg.method === 'turn/start') process.exit(3);
      else if (msg.method === 'thread/resume') {
        // Hold thread/resume open so adapter.cancel() lands mid-recovery.
      }
    }
  `, { mode: 0o755 });

  const events = [];
  const adapter = await createCodexAdapter({
    sessionId: session, baseUrl: 'http://localhost:8080', tokenFile: join(cwd, 'token'),
    contract: { systemPrompt: '', tools: [], eventSeq: 0 },
    uplink: { emit: (type, fields) => { events.push({ type, ...fields }); return events.length; }, waitForAck: async () => {} },
  }, { binary: customMock, cwd, stateDir: cwd, codexHome });
  t.after(() => adapter.close());

  const readEntries = async () => (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  await adapter.dispatch({ type: 'dispatch', sessionId: session, turnId: 't1', deliveries: [{ id: 'd1', text: 'go' }] }, new AbortController().signal);
  await waitFor(async () => (await readEntries()).some(e => e.method === 'thread/resume'));

  adapter.cancel();
  await waitFor(() => events.some(e => e.type === 'idle' && e.turnId === 't1'));
  await waitFor(() => !adapter.isActive());

  const entries = await readEntries();
  const pids = entries.filter(e => e.process).map(e => e.process);
  assert.equal(pids.length, 2);
  if (process.platform !== 'win32') {
    await waitFor(() => pids.every(pid => {
      try { process.kill(pid, 0); return false; } catch (err) { return err.code === 'ESRCH'; }
    }));
  }
  assert.equal(entries.filter(e => e.method === 'turn/start').length, 1, 'cancelled recovery must not submit a second turn/start');
  assert.equal(events.some(e => e.type === 'error'), false);
  assert.equal(events.filter(e => e.type === 'turn_end' && e.turnId === 't1').length, 1);
  assert.equal(events.find(e => e.type === 'turn_end' && e.turnId === 't1')?.stopReason, 'cancelled');
  assert.equal(events.filter(e => e.type === 'idle' && e.turnId === 't1').length, 1);
});

test('emits 12s heartbeat for active and detached subagents, skipping unstarted or settled children', { timeout: 8000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const cwd = await temp(t);
  const codexHome = join(cwd, 'codex');
  await mkdir(codexHome, { recursive: true });

  const customMock = join(cwd, 'subagent-hb-mock.mjs');
  const triggerRootDone = join(cwd, 'trigger-root-done');
  const triggerChildDone = join(cwd, 'trigger-child-done');
  await writeFile(customMock, `
    import { existsSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    const write = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
    let rootDone = false, childDone = false;
    const poll = setInterval(() => {
      if (!rootDone && existsSync(${JSON.stringify(triggerRootDone)})) {
        rootDone = true;
        write({ method: 'turn/completed', params: { threadId: 'thr-root', turn: { id: 'native-root', status: 'completed', items: [] } } });
      }
      if (!childDone && existsSync(${JSON.stringify(triggerChildDone)})) {
        childDone = true;
        write({ method: 'turn/completed', params: { threadId: 'thr-child', turn: { id: 'native-child', status: 'completed', items: [] } } });
        clearInterval(poll);
      }
    }, 10);
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') write({ id: msg.id, result: {} });
      else if (msg.method === 'thread/start') write({ id: msg.id, result: { thread: { id: 'thr-root' }, model: 'fixture' } });
      else if (msg.method === 'turn/start') {
        write({ method: 'turn/started', params: { threadId: 'thr-root', turn: { id: 'native-root', status: 'inProgress', items: [] } } });
        write({ id: msg.id, result: { turn: { id: 'native-root', status: 'inProgress', items: [] } } });
        write({
          method: 'item/started',
          params: {
            threadId: 'thr-root', turnId: 'native-root',
            item: { type: 'collabAgentToolCall', id: 'sub-call-1', tool: 'spawnAgent', senderThreadId: 'thr-root', receiverThreadIds: ['thr-child'], prompt: 'Long task' },
          },
        });
        write({
          method: 'item/started',
          params: {
            threadId: 'thr-root', turnId: 'native-root',
            item: { type: 'subAgentActivity', id: 'sub-unstarted', kind: 'started', agentThreadId: 'thr-unstarted' },
          },
        });
        write({ method: 'turn/started', params: { threadId: 'thr-child', turn: { id: 'native-child', status: 'inProgress', items: [] } } });
      }
    }
  `, { mode: 0o755 });

  const events = [];
  const adapter = await createCodexAdapter({
    sessionId: session, baseUrl: 'http://localhost:8080', tokenFile: join(cwd, 'token'),
    contract: { systemPrompt: '', tools: [], eventSeq: 0 },
    uplink: { emit: (type, fields) => { events.push({ type, ...fields }); return events.length; }, waitForAck: async () => {} },
  }, { binary: customMock, cwd, stateDir: cwd, codexHome });
  t.after(() => adapter.close());

  await adapter.dispatch({ type: 'dispatch', sessionId: session, turnId: 't-hb', deliveries: [{ id: 'd1', text: 'go' }] }, new AbortController().signal);
  await waitFor(() => events.some(e => e.type === 'turn_start' && e.subagentToolCallId === 'sub-call-1'));
  await waitFor(() => events.some(e => e.type === 'tool_call_start' && e.toolCallId === 'sub-unstarted'));

  // 1) Root active + started child + unstarted child: root and started child get heartbeat; unstarted child does NOT.
  let since = events.length;
  t.mock.timers.tick(12_000);
  assert.deepEqual(
    events.slice(since).filter(e => e.type === 'heartbeat').map(e => ({ turnId: e.turnId, subagentToolCallId: e.subagentToolCallId })),
    [
      { turnId: 't-hb', subagentToolCallId: undefined },
      { turnId: 't-hb', subagentToolCallId: 'sub-call-1' },
    ],
  );

  // 2) Root finishes while child continues (detached turn): ONLY detached started child gets heartbeat.
  await writeFile(triggerRootDone, '1');
  await waitFor(() => events.some(e => e.type === 'idle' && e.turnId === 't-hb'));
  since = events.length;
  t.mock.timers.tick(12_000);
  assert.deepEqual(
    events.slice(since).filter(e => e.type === 'heartbeat').map(e => ({ turnId: e.turnId, subagentToolCallId: e.subagentToolCallId })),
    [{ turnId: 't-hb', subagentToolCallId: 'sub-call-1' }],
  );

  // 3) Child finishes: no heartbeats emitted for settled child.
  await writeFile(triggerChildDone, '1');
  await waitFor(() => events.some(e => e.type === 'turn_end' && e.subagentToolCallId === 'sub-call-1'));
  since = events.length;
  t.mock.timers.tick(12_000);
  assert.deepEqual(events.slice(since).filter(e => e.type === 'heartbeat'), []);
});
