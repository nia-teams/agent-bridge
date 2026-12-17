import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPiAdapter } from '../dist/index.js';
import { json, readJson, secondSession, server, session, temp, waitFor } from '../../core/test/helpers.mjs';

const binary = fileURLToPath(new URL('./mock-pi.mjs', import.meta.url));

const defaultTools = [
  { name: 'send_message', description: 'Send a message', inputSchema: { type: 'object', properties: { content: { type: 'string' } } }, namespace: 'chat', deferLoading: false },
  { name: 'read_history', description: 'Read chat history', inputSchema: { type: 'object', properties: { limit: { type: 'number' } } }, namespace: 'chat', deferLoading: true },
];

async function setup(t, opts = {}) {
  const dir = await temp(t);
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, 'test-token\n', { mode: 0o600 });
  const logPath = join(dir, 'mock-pi.jsonl');
  const prevLog = process.env.MOCK_PI_LOG;
  process.env.MOCK_PI_LOG = logPath;
  t.after(() => {
    if (prevLog === undefined) delete process.env.MOCK_PI_LOG;
    else process.env.MOCK_PI_LOG = prevLog;
  });

  const toolCalls = [];
  let expectedToken = 'Bearer test-token';
  let toolsList = opts.tools ?? defaultTools;
  const baseUrl = await server(t, async (req, res, url) => {
    if (req.headers.authorization !== expectedToken) {
      res.writeHead(401);
      res.end();
      return;
    }
    if (url.pathname === '/api/bridge/contract' && url.searchParams.get('toolsOnly') === '1') {
      return json(res, { tools: toolsList });
    }
    if (url.pathname === '/api/bridge/tool-call') {
      const body = await readJson(req);
      toolCalls.push(body);
      if (body.arguments?.content === 'trigger-error') {
        return json(res, { content: 'tool boom', isError: true });
      }
      if (body.arguments?.content === 'return-image') {
        return json(res, {
          content: [
            { type: 'text', text: 'Attached screenshot' },
            { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
          ],
        });
      }
      return json(res, { content: `ok:${body.name}` });
    }
    res.writeHead(404);
    res.end();
  });

  const events = [];
  const errors = [];
  const sid = opts.sessionId ?? session;
  const create = (customSid = sid, customPi = {}) =>
    createPiAdapter(
      {
        sessionId: customSid,
        baseUrl,
        tokenFile,
        contract: {
          systemPrompt: 'Test Pi system prompt',
          tools: toolsList,
          eventSeq: 0,
          ...opts.contract,
        },
        uplink: {
          emit: (type, fields = {}) => {
            events.push({ type, ...fields });
            return events.length;
          },
          waitForAck: async () => {},
        },
      },
      {
        binary,
        cwd: dir,
        stateDir: dir,
        onError: error => errors.push(error),
        ...opts.pi,
        ...customPi,
      },
    );

  const adapter = await create();
  t.after(() => adapter.close());

  const dispatch = (turnId, text, deliveryId = turnId, target = adapter, targetSid = sid) =>
    target.dispatch(
      {
        type: 'dispatch',
        sessionId: targetSid,
        turnId,
        deliveries: [{ id: deliveryId, text, messageId: `msg-${deliveryId}` }],
      },
      new AbortController().signal,
    );

  const idle = turnId => waitFor(() => events.some(e => e.type === 'idle' && e.turnId === turnId), 8000);
  const readLog = async () =>
    (await readFile(logPath, 'utf8').catch(err => (err.code === 'ENOENT' ? '' : Promise.reject(err))))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line));

  return {
    dir,
    tokenFile,
    baseUrl,
    adapter,
    create,
    dispatch,
    idle,
    events,
    errors,
    toolCalls,
    readLog,
    setToken: tok => {
      expectedToken = `Bearer ${tok}`;
    },
    setTools: next => {
      toolsList = next;
    },
  };
}

test('streams thinking, tool_use, tool_result, text, usage, compaction and forwards provider/model/thinking', { timeout: 10_000 }, async t => {
  const { dispatch, idle, events, readLog } = await setup(t, {
    pi: { provider: 'anthropic', model: 'claude-sonnet-4-5', thinking: 'high' },
  });

  await dispatch('t1', 'stream all');
  await idle('t1');

  const log = await readLog();
  const start = log.find(e => e.type === 'start');
  assert.equal(start.flags['--provider'], 'anthropic');
  assert.equal(start.flags['--model'], 'claude-sonnet-4-5');
  assert.equal(start.flags['--thinking'], 'high');
  assert.equal(start.systemPrompt, 'Test Pi system prompt');

  const types = events.map(e => e.type);
  assert.ok(types.includes('turn_start'));
  assert.ok(types.includes('ack'));
  assert.ok(types.includes('messages_consumed'));
  assert.ok(types.includes('thinking_start'));
  assert.ok(types.includes('thinking_delta'));
  assert.ok(types.includes('thinking_end'));
  assert.ok(types.includes('tool_input_start'));
  assert.ok(types.includes('tool_input_delta'));
  assert.ok(types.includes('tool_call_start'));
  assert.ok(types.includes('activity'));
  assert.ok(types.includes('tool_call_end'));
  assert.ok(types.includes('text_delta'));
  assert.ok(types.includes('usage'));
  assert.ok(types.includes('compaction'));
  assert.ok(types.includes('turn_end'));
  assert.ok(types.includes('idle'));

  const text = events.filter(e => e.type === 'text_delta').map(e => e.delta).join('');
  assert.equal(text, 'Done streaming!');
  const usage = events.find(e => e.type === 'usage');
  assert.equal(usage.uncachedInput, 110);
  assert.equal(usage.cachedRead, 40);
  assert.equal('cachedWrite' in usage, false);
  assert.equal(usage.output, 25);
  assert.equal(usage.model, 'claude-sonnet-4-5');
  const turnEnd = events.find(e => e.type === 'turn_end');
  assert.equal(turnEnd.stopReason, 'end_turn');
  assert.equal(turnEnd.inputTokens, 150);
});

test('invokes eager tools, nia_search_tools, nia_call_tool, handles 401 token rotation, tool errors, and images', { timeout: 10_000 }, async t => {
  const { dispatch, idle, toolCalls, tokenFile, setToken, readLog } = await setup(t);

  // Rotate token on disk before tool calls to verify per-request read + 401 retry
  await writeFile(tokenFile, 'rotated-token\n', { mode: 0o600 });
  setToken('rotated-token');

  await dispatch('t-tools', 'use tools');
  await idle('t-tools');

  assert.deepEqual(
    toolCalls.map(c => [c.name, c.turnId, c.arguments]),
    [
      ['send_message', 't-tools', { content: 'Hello from Pi' }],
      ['read_history', 't-tools', { limit: 3 }],
    ],
  );

  await dispatch('t-err-img', 'tool error and image');
  await idle('t-err-img');

  const log = await readLog();
  const imgEntry = log.find(e => e.type === 'image_result');
  assert.ok(imgEntry);
  assert.equal(imgEntry.blocks[1].type, 'image');
  assert.equal(imgEntry.blocks[1].mimeType, 'image/png');
});

test('reuses Pi session across turns and isolates distinct Nia sessions', { timeout: 10_000 }, async t => {
  const { create, dispatch, idle, readLog, events } = await setup(t);

  await dispatch('t1', 'first');
  await idle('t1');
  await dispatch('t2', 'second');
  await idle('t2');

  const adapter2 = await create(secondSession);
  t.after(() => adapter2.close());
  await dispatch('t3', 'isolated', 't3', adapter2, secondSession);
  await idle('t3');

  const log = await readLog();
  const starts = log.filter(e => e.type === 'start');
  assert.equal(starts.length, 2, 'one process per Nia session');
  assert.notEqual(starts[0].sessionFile, starts[1].sessionFile);

  const prompts = log.filter(e => e.type === 'prompt');
  assert.equal(prompts[0].sessionFile, prompts[1].sessionFile);
  assert.notEqual(prompts[0].sessionFile, prompts[2].sessionFile);

  const echo = events.filter(e => e.type === 'text_delta' && e.turnId === 't2').map(e => e.delta).join('');
  assert.equal(echo, 'echo:second');
});

test('resumes saved session across adapter restarts and falls back when session file is corrupt', { timeout: 10_000 }, async t => {
  const { create, adapter, dispatch, idle, readLog } = await setup(t);

  await dispatch('t1', 'initial');
  await idle('t1');
  const firstStart = (await readLog()).find(e => e.type === 'start');
  await adapter.close();

  // Restart adapter -> should resume saved sessionFile
  const adapter2 = await create();
  t.after(() => adapter2.close());
  await dispatch('t2', 'resumed', 't2', adapter2);
  await idle('t2');
  const starts2 = (await readLog()).filter(e => e.type === 'start');
  assert.equal(starts2.length, 2);
  assert.equal(starts2[1].flags['--session'], firstStart.sessionFile);
  await adapter2.close();

  // Corrupt the saved session file -> adapter should transparently retry with a fresh session
  await writeFile(firstStart.sessionFile, 'unloadable');
  const adapter3 = await create();
  t.after(() => adapter3.close());
  await dispatch('t3', 'recovered', 't3', adapter3);
  await idle('t3');
  const starts3 = (await readLog()).filter(e => e.type === 'start');
  assert.equal(starts3.length, 4); // failed resume + fresh launch
  assert.equal(starts3[3].flags['--session'], undefined);
});

test('supports same-turn steer and falls back cleanly when steer hits idle race', { timeout: 10_000 }, async t => {
  const { dispatch, idle, events } = await setup(t);

  await dispatch('t-steer', 'hold', 'd1');
  await waitFor(() => events.some(e => e.type === 'tool_call_start' && e.toolCallId === 'hold-tool'), 5000);
  await dispatch('t-steer', 'follow up now', 'd2');
  await idle('t-steer');

  assert.ok(events.some(e => e.type === 'interleave_start' && e.turnId === 't-steer'));
  const text = events.filter(e => e.type === 'text_delta' && e.turnId === 't-steer').map(e => e.delta).join('');
  assert.equal(text, 'steered:follow up now');

  // Steer race: Pi rejects steer as idle -> adapter waits for turn end and runs it as a fresh prompt
  await dispatch('t-race', 'steer race', 'd3');
  await waitFor(() => events.some(e => e.type === 'tool_call_start' && e.turnId === 't-race'), 5000);
  await dispatch('t-race', 'after race', 'd4');
  await waitFor(() => events.some(e => e.type === 'text_delta' && e.delta === 'echo:after race'), 5000);
  await waitFor(() => events.filter(e => e.type === 'idle' && e.turnId === 't-race').length === 2, 5000);
});

test('cancels active turn cleanly with abort and recovers on unexpected child crash', { timeout: 10_000 }, async t => {
  const { adapter, dispatch, idle, events, readLog } = await setup(t);

  await dispatch('t-cancel', 'hold');
  await waitFor(() => events.some(e => e.type === 'tool_call_start' && e.turnId === 't-cancel'), 5000);
  adapter.cancel();
  await idle('t-cancel');

  const cancelEnd = events.find(e => e.type === 'turn_end' && e.turnId === 't-cancel');
  assert.equal(cancelEnd.stopReason, 'cancelled');
  const log = await readLog();
  assert.ok(log.some(e => e.type === 'abort'));

  // Unexpected crash during turn -> reports error, next turn recovers cleanly
  await dispatch('t-crash', 'exit');
  await idle('t-crash');
  const crashEnd = events.find(e => e.type === 'turn_end' && e.turnId === 't-crash');
  assert.equal(crashEnd.stopReason, 'error');
  assert.ok(events.some(e => e.type === 'error' && e.turnId === 't-crash'));

  await dispatch('t-after-crash', 'back online');
  await idle('t-after-crash');
  assert.equal(events.find(e => e.type === 'turn_end' && e.turnId === 't-after-crash').stopReason, 'end_turn');
});

test('supports legacy Pi 0.74.2 completion, auth error classification, dialogs, and overflow recovery', { timeout: 10_000 }, async t => {
  const { create, adapter, dispatch, idle, events, readLog } = await setup(t);

  await dispatch('t-legacy', 'legacy turn');
  await idle('t-legacy');
  assert.equal(events.find(e => e.type === 'text_delta' && e.turnId === 't-legacy').delta, 'Legacy reply');
  assert.equal(events.find(e => e.type === 'turn_end' && e.turnId === 't-legacy').stopReason, 'end_turn');

  await dispatch('t-auth', 'auth error');
  await idle('t-auth');
  const errEvent = events.find(e => e.type === 'error' && e.turnId === 't-auth');
  assert.equal(errEvent.errorCode, 'auth_invalid');

  await dispatch('t-dialogs', 'dialogs');
  await idle('t-dialogs');
  const dialogLogs = (await readLog()).filter(e => e.type === 'dialog');
  assert.equal(dialogLogs.length, 4);

  // Overflow recovery on resumed session
  await adapter.close();
  const adapter2 = await create();
  t.after(() => adapter2.close());
  await dispatch('t-overflow', 'overflow recover', 't-overflow', adapter2);
  await idle('t-overflow');
  assert.equal(events.find(e => e.type === 'turn_end' && e.turnId === 't-overflow').stopReason, 'end_turn');
  assert.ok(events.some(e => e.type === 'text_delta' && e.delta === 'echo:overflow recover'));
});

test('signal.abort() without adapter.cancel() settles active turn and does not deadlock next dispatch', { timeout: 10_000 }, async t => {
  const { adapter, dispatch, idle, events } = await setup(t);

  // Case 1: abort while turn is actively running (without calling adapter.cancel())
  const ac1 = new AbortController();
  await adapter.dispatch(
    {
      type: 'dispatch',
      sessionId: session,
      turnId: 't-sig-1',
      deliveries: [{ id: 'd-sig-1', text: 'hold', messageId: 'm-sig-1' }],
    },
    ac1.signal,
  );
  await waitFor(() => events.some(e => e.type === 'tool_call_start' && e.turnId === 't-sig-1'), 5000);
  ac1.abort(new Error('caller aborted'));
  await idle('t-sig-1');
  assert.equal(events.find(e => e.type === 'turn_end' && e.turnId === 't-sig-1')?.stopReason, 'cancelled');
  assert.equal(adapter.isActive(), false);

  // Next dispatch must proceed cleanly without deadlocking on previous turn.ended
  await dispatch('t-sig-next', 'after signal abort');
  await idle('t-sig-next');
  assert.equal(events.find(e => e.type === 'turn_end' && e.turnId === 't-sig-next')?.stopReason, 'end_turn');
  assert.ok(events.some(e => e.type === 'text_delta' && e.turnId === 't-sig-next' && e.delta === 'echo:after signal abort'));

  // Case 2: abort immediately before prompt submission
  const ac2 = new AbortController();
  const pending = adapter.dispatch(
    {
      type: 'dispatch',
      sessionId: session,
      turnId: 't-sig-2',
      deliveries: [{ id: 'd-sig-2', text: 'hold', messageId: 'm-sig-2' }],
    },
    ac2.signal,
  );
  ac2.abort(new Error('early abort'));
  await pending.catch(err => assert.match(err.message, /early abort/));
  assert.equal(adapter.isActive(), false);

  await dispatch('t-sig-after-early', 'still alive');
  await idle('t-sig-after-early');
  assert.equal(events.find(e => e.type === 'turn_end' && e.turnId === 't-sig-after-early')?.stopReason, 'end_turn');
});

