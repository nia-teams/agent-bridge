import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { BridgeSupervisor } from '@nia-teams/agent-bridge-core';
import { createAgyAdapter } from '../dist/adapter.js';
import { confirmationFixture } from '../../core/test/confirmation-fixture.mjs';
import { json, readJson, secondSession, server, session, sse, temp, waitFor } from '../../core/test/helpers.mjs';

const expectedTool = 'agy.approval', teamId = 'd'.repeat(24), groupChatId = 'e'.repeat(24);
const binary = fileURLToPath(new URL('./mock-approval-acp.mjs', import.meta.url));

async function setup(t, approvalTimeoutMs, background = false) {
  let close;
  t.after(() => close?.());
  const dir = await temp(t), tokenFile = join(dir, 'token');
  await writeFile(tokenFile, 'bridge-token');
  const events = new Map(), adapters = [], upserts = [], withdrawals = [], errors = [];
  const signer = confirmationFixture(), abortedUpserts = new Set(), toolCalls = [];
  let stream, jwksRequests = 0;
  const baseUrl = await server(t, async (req, res, url) => {
    if (url.pathname !== '/api/bridge/stream') res.setHeader('Connection', 'close');
    if (url.pathname === '/oauth2/jwks') {
      assert.equal(req.headers.authorization, undefined);
      jwksRequests++;
      return json(res, { keys: [signer.key] });
    }
    assert.equal(req.headers.authorization, 'Bearer bridge-token');
    switch (url.pathname) {
      case '/api/bridge/stream':
        stream = res;
        return res.writeHead(200, { 'Content-Type': 'text/event-stream' }).flushHeaders();
      case '/api/bridge/contract':
        // Stale actions for a session without an adapter can be ACKed from their cursor alone.
        if (url.searchParams.get('sessionId') === secondSession) return json(res, {}, 403);
        return json(res, { issuer: baseUrl, teamId, ...(!background && { groupChatId }), eventSeq: 0, systemPrompt: '',
          tools: [{ name: 'send_message', description: 'Send a message', namespace: 'nia-core', inputSchema: { type: 'object' }, deferLoading: false }] });
      case '/api/bridge/events': {
        const body = await readJson(req);
        const list = events.get(body.sessionId) ?? [];
        list.push(...body.events);
        events.set(body.sessionId, list);
        return json(res, { ok: true, ackSeq: list.at(-1).seq });
      }
      case '/api/bridge/tool-call': {
        const call = await readJson(req);
        const list = events.get(call.sessionId);
        assert.ok(list.some(event => event.type === 'idle'));
        assert.ok(list.some(event => event.type === 'turn_start' && event.turnId === call.turnId && event.subagentToolCallId === 'background-call'));
        toolCalls.push(call);
        return json(res, { content: 'Background tool reply' });
      }
      case '/api/bridge/cards/upsert': {
        const card = await readJson(req);
        assert.equal(card.sessionId, session);
        assert.equal(card.verifyToolName, expectedTool);
        assert.match(card.cardId, new RegExp(`^agent_bridge:${teamId}:[a-f0-9-]{36}$`));
        assert.equal(card.verifyArguments.input.toolCall.toolCallId, card.toolCallId);
        assert.match(card.verifyArguments.agentThreadId, /^nia-gc-[\w-]{24}$/);
        assert.equal(card.actionLabel, '允许执行');
        if (card.toolCallId.startsWith('tool-stalled-')) {
          // Model a server that persisted the card but never returns the upsert response.
          res.once('close', () => abortedUpserts.add(card.cardId));
          upserts.push(card);
          return;
        }
        upserts.push(card);
        return json(res, { ok: true, cardId: card.cardId, status: 'pending' });
      }
      case '/api/bridge/cards/cancel':
        withdrawals.push(await readJson(req));
        return json(res, { ok: true, canceled: true });
      default: assert.fail(`Unexpected path ${url.pathname}`);
    }
  });
  const supervisor = new BridgeSupervisor({ baseUrl, tokenFile, batchMs: 5, reconnectMs: 20,
    onError: error => errors.push(error.message),
    createAdapter(options) {
      adapters.push(options.sessionId);
      return createAgyAdapter(options, { binary, cwd: dir, stateDir: dir, agyHome: dir, scanMs: 100, approvalTimeoutMs });
    },
  });
  const running = supervisor.start();
  close = async () => {
    const closing = supervisor.close();
    stream?.end();
    await closing;
    await running;
  };
  await waitFor(() => stream);
  const send = (type, body) => stream.write(sse(type, { sessionId: session, ...body }));
  const dispatch = mode => send('dispatch', { turnId: `turn-${mode}`, ...(background && { groupChatId }), deliveries: [{ id: `msg-${mode}`, text: mode }] });
  const outcome = mode => events.get(session)?.find(event => event.type === 'text_delta' && event.turnId === `turn-${mode}`)?.delta;
  const card = mode => waitFor(() => upserts.find(item => item.toolCallId === `tool-${mode}`));
  const ack = (id, sid = session) => waitFor(() => events.get(sid)?.some(event => event.type === 'ack' && event.deliveryId === id));
  const withdrawal = id => waitFor(() => withdrawals.find(item => item.cardId === id));
  const token = (card, changes) => signer.token({ issuer: baseUrl, cardId: card.cardId, tool: card.verifyToolName, arguments: card.verifyArguments }, changes);
  return { close, send, dispatch, outcome, card, ack, withdrawal, token, adapters, upserts, abortedUpserts, withdrawals, errors, dir, events, toolCalls, jwksRequests: () => jwksRequests };
}

test('AGY auto-approves only injected Nia MCP tools and handles signed, canceled, invalid and stale card actions', { timeout: 15_000 }, async t => {
  const h = await setup(t, 5000);
  h.send('card_action', { sessionId: secondSession, eventSeq: 7, cardId: 'stale', deliveryId: 'stale-other', decision: 'approved' });
  await h.ack('stale-other', secondSession);
  assert.deepEqual(h.adapters, []);
  for (const mode of ['nia-wrapper', 'nia-qualified', 'nia-flat']) {
    h.dispatch(mode);
    assert.equal(await waitFor(() => h.outcome(mode)), `approval-${mode}:allow`);
  }
  assert.deepEqual(h.upserts, []);
  for (const mode of ['approve', 'spoof', 'foreign-mcp', 'foreign-wrapper', 'ambiguous-flat', 'spoof-qualified', 'no-deny']) {
    h.dispatch(mode);
    const card = await h.card(mode);
    assert.equal(card.verifyArguments.turnId, `turn-${mode}`);
    assert.equal(h.outcome(mode), undefined);
    if (mode === 'approve') {
      // Even a correctly signed token cannot settle the matching card from another session.
      h.send('card_action', { sessionId: secondSession, eventSeq: 7, cardId: card.cardId, deliveryId: 'wrong-session', decision: 'approved',
        _meta: { 'nia/confirmationToken': h.token(card) } });
      await h.ack('wrong-session', secondSession);
      assert.equal(h.outcome(mode), undefined);
    }
    const deliveryId = `action-${mode}`;
    const token = mode === 'approve' ? h.token(card) : mode === 'spoof' ? h.token(card, { context_arguments_sha256: 'tampered' }) : undefined;
    h.send('card_action', { cardId: card.cardId, deliveryId, decision: ['foreign-wrapper', 'ambiguous-flat', 'spoof-qualified', 'no-deny'].includes(mode) ? 'canceled' : 'approved',
      ...(token ? { _meta: { 'nia/confirmationToken': token } } : {}) });
    const response = mode === 'approve' ? 'allow' : mode === 'no-deny' ? 'cancelled' : 'deny';
    assert.equal(await waitFor(() => h.outcome(mode)), `approval-${mode}:${response}`);
    await h.ack(deliveryId);
    if (['spoof', 'foreign-mcp'].includes(mode)) assert.deepEqual(await h.withdrawal(card.cardId), { sessionId: session, cardId: card.cardId });
  }
  const initial = h.upserts[0];
  h.send('card_action', { cardId: initial.cardId, deliveryId: 'replayed', decision: 'approved', _meta: { 'nia/confirmationToken': h.token(initial) } });
  await h.ack('replayed');
  assert.equal(h.jwksRequests(), 1);
  assert.deepEqual(h.adapters, [session]);
  assert.equal(h.withdrawals.length, 2);
  assert.deepEqual(h.errors, []);
});

test('AGY denies on timeout and turn cancellation and withdraws requests when the worker closes', { timeout: 20_000 }, async t => {
  const h = await setup(t, 800);
  h.dispatch('timeout');
  const timeout = await h.card('timeout');
  assert.equal(await waitFor(() => h.outcome('timeout')), 'approval-timeout:deny');
  await h.withdrawal(timeout.cardId);

  h.dispatch('turn-cancel');
  const cancel = await h.card('turn-cancel');
  h.send('cancel', { deliveryId: 'cancel-receipt' });
  await h.ack('cancel-receipt');
  assert.equal(await waitFor(() => h.outcome('turn-cancel')), 'approval-turn-cancel:deny');
  await h.withdrawal(cancel.cardId);

  h.dispatch('worker-close');
  const close = await h.card('worker-close');
  await h.close();
  await h.withdrawal(close.cardId);
});

test('AGY withdraws the pending card when the ACP child exits', { timeout: 8_000 }, async t => {
  const h = await setup(t, 5000);
  h.dispatch('child-exit');
  const card = await h.card('child-exit');
  await h.withdrawal(card.cardId);
  assert.equal(h.outcome('child-exit'), undefined);
});

for (const reason of ['cancel', 'timeout']) {
  test(`AGY aborts a stalled upsert on ${reason} and withdraws the possibly persisted card`, { timeout: 9000 }, async t => {
    const h = await setup(t, reason === 'cancel' ? 7000 : 1200);
    const mode = `stalled-${reason}`;
    h.dispatch(mode);
    const card = await h.card(mode);
    assert.equal(h.outcome(mode), undefined);
    if (reason === 'cancel') h.send('cancel', { deliveryId: 'stalled-cancel-receipt' });
    assert.equal(await waitFor(() => h.outcome(mode)), `approval-${mode}:deny`);
    await waitFor(() => h.abortedUpserts.has(card.cardId));
    assert.deepEqual(await h.withdrawal(card.cardId), { sessionId: session, cardId: card.cardId });
    if (reason === 'cancel') await h.ack('stalled-cancel-receipt');
  });
}

for (const cancel of [false, true]) {
  test(`routes ${cancel ? 'cancel' : 'signed approval and MCP'} to a background child after root idle`, { timeout: 10_000 }, async t => {
    const h = await setup(t, 5000, true);
    h.dispatch('background');
    const childEvents = () => h.events.get(session)?.filter(event => event.subagentToolCallId === 'background-call') ?? [];
    await waitFor(() => h.events.get(session)?.some(event => event.type === 'idle'));
    assert.deepEqual(childEvents().map(event => event.type), ['turn_start']);
    await writeFile(join(h.dir, 'request-background-permission'), '');
    const card = await h.card('background');
    assert.equal(card.verifyArguments.turnId, 'turn-background');
    if (cancel) {
      h.send('cancel', { deliveryId: 'cancel-background' });
      await h.ack('cancel-background');
      await h.withdrawal(card.cardId);
      await waitFor(() => existsSync(join(h.dir, 'background-cancelled')));
    } else {
      // A new root turn must not abort a pending approval from the old one.
      h.dispatch('nia-qualified');
      await waitFor(() => h.events.get(session)?.some(event => event.type === 'idle' && event.turnId === 'turn-nia-qualified'));
      h.send('card_action', { cardId: card.cardId, deliveryId: 'approve-background', decision: 'approved',
        _meta: { 'nia/confirmationToken': h.token(card) } });
      await h.ack('approve-background');
      const output = await waitFor(() => childEvents().find(event => event.type === 'text_delta'));
      assert.equal(output.delta, 'Background tool reply');
      assert.equal(h.toolCalls.length, 1);
      assert.equal(h.toolCalls[0].turnId, 'turn-background');
      assert.equal(h.toolCalls[0].name, 'send_message');
      assert.equal(h.withdrawals.length, 0);
    }
    const end = await waitFor(() => childEvents().find(event => event.type === 'turn_end'));
    assert.equal(end.turnId, 'turn-background');
    assert.equal(end.stopReason, cancel ? 'cancelled' : 'end_turn');
    if (cancel) assert.equal(h.toolCalls.length, 0);
    assert.deepEqual(h.errors, []);
  });
}
