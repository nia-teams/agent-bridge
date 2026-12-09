import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { BridgeSupervisor } from '@nia-teams/agent-bridge-core';
import { createCodexAdapter } from '../dist/index.js';
import { confirmationFixture } from '../../core/test/confirmation-fixture.mjs';
import { json, readJson, secondSession, server, session, sse, temp, waitFor } from '../../core/test/helpers.mjs';

const binary = fileURLToPath(new URL('./mock-codex.mjs', import.meta.url));
const teamId = 'd'.repeat(24), groupChatId = 'e'.repeat(24);
const kinds = ['cmd', 'patch', 'exec', 'apply', 'permissions'];
const permissions = { network: { enabled: true } };
function expected(kind, allowed) {
  if (kind === 'permissions') return { permissions: allowed ? permissions : {}, scope: 'turn' };
  if (kind === 'cmd' || kind === 'patch') return { decision: allowed ? 'accept' : 'decline' };
  return { decision: allowed ? 'approved' : { denied: { rejection: 'Codex Bridge did not grant approval' } } };
}

async function setup(t, approvalTimeoutMs = 5000) {
  let close;
  t.after(() => close?.());
  const dir = await temp(t), tokenFile = join(dir, 'token'), log = join(dir, 'codex.jsonl');
  const token = `fixture.${Buffer.from(JSON.stringify({ teamId })).toString('base64url')}.fixture`;
  await writeFile(tokenFile, token);
  const previousLog = process.env.MOCK_CODEX_LOG;
  process.env.MOCK_CODEX_LOG = log;
  t.after(() => {
    if (previousLog === undefined) delete process.env.MOCK_CODEX_LOG;
    else process.env.MOCK_CODEX_LOG = previousLog;
  });
  const signer = confirmationFixture();
  const cards = [], withdrawals = [], events = [], calls = [], abortedUpserts = new Set();
  let stream;
  const baseUrl = await server(t, async (req, res, url) => {
    if (url.pathname === '/oauth2/jwks') {
      assert.equal(req.headers.authorization, undefined);
      return json(res, { keys: [signer.key] });
    }
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    switch (url.pathname) {
      case '/api/bridge/stream':
        stream = res;
        return res.writeHead(200, { 'Content-Type': 'text/event-stream' }).flushHeaders();
      case '/api/bridge/contract':
        return json(res, { issuer: baseUrl, eventSeq: 0, systemPrompt: '', tools: [
          { name: 'send_message', description: 'Send a message', namespace: 'chat', inputSchema: { type: 'object' }, deferLoading: false },
          { name: 'read_history', description: 'Read history', namespace: 'chat', inputSchema: { type: 'object' }, deferLoading: true },
        ] });
      case '/api/bridge/events': {
        const body = await readJson(req);
        events.push(...body.events);
        return json(res, { ok: true, ackSeq: body.events.at(-1).seq });
      }
      case '/api/bridge/tool-call':
        calls.push(await readJson(req));
        return json(res, { content: 'fixture' });
      case '/api/bridge/cards/upsert': {
        const card = await readJson(req);
        assert.equal(card.sessionId, session);
        assert.equal(card.verifyToolName, 'codex.approval');
        assert.match(card.cardId, new RegExp(`^agent_bridge:${teamId}:[a-f0-9-]{36}$`));
        assert.match(card.verifyArguments.agentThreadId, /^nia-gc-[\w-]{24}$/);
        assert.equal(card.verifyArguments.input.requestId, card.toolCallId);
        const raw = JSON.stringify(card.verifyArguments.input.params, null, 2);
        assert.equal(card.description, raw.length > 20_000 ? `${raw.slice(0, 19_980)}\n…(truncated)` : raw);
        cards.push(card);
        if (card.toolCallId.startsWith('stalled-')) {
          res.once('close', () => abortedUpserts.add(card.cardId));
          return;
        }
        return json(res, { ok: true, cardId: card.cardId, status: 'pending' });
      }
      case '/api/bridge/cards/cancel':
        withdrawals.push(await readJson(req));
        return json(res, { ok: true, canceled: true });
      default: assert.fail(`Unexpected path ${url.pathname}`);
    }
  });
  const supervisor = new BridgeSupervisor({ baseUrl, sessionId: session, tokenFile, batchMs: 5,
    createAdapter: options => createCodexAdapter(options, {
      binary, cwd: dir, codexHome: join(dir, '.codex'), stateDir: dir, approvalTimeoutMs,
    }),
  });
  const running = supervisor.start();
  close = async () => { const closing = supervisor.close(); stream?.end(); await closing; await running; };
  await waitFor(() => stream);
  const send = (type, body) => stream.write(sse(type, { sessionId: session, ...body }));
  const dispatch = (tag, child = false) => send('dispatch', { groupChatId, turnId: `turn-${tag}`,
    deliveries: [{ id: `delivery-${tag}`, text: `cards ${tag}${child ? ' child' : ''}` }] });
  const verify = card => signer.token({ issuer: baseUrl, cardId: card.cardId, tool: card.verifyToolName, arguments: card.verifyArguments });
  const click = (card, decision, signed, suffix = '', sessionId = session) => send('card_action', { sessionId, cardId: card.cardId, decision,
    deliveryId: `action-${card.toolCallId}${suffix}`, ...(signed && { _meta: { 'nia/confirmationToken': signed } }) });
  const reply = async id => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).find(msg => msg.id === id && msg.result)?.result;
  return { dispatch, send, verify, click, reply, close, cards, withdrawals, events, calls, abortedUpserts,
    card: id => waitFor(() => cards.find(card => card.toolCallId === id)),
    outcome: id => waitFor(() => reply(id)),
    idle: tag => waitFor(() => events.some(e => e.type === 'idle' && e.turnId === `turn-${tag}`)),
    withdrawal: card => waitFor(() => withdrawals.find(w => w.cardId === card.cardId)),
  };
}

test('all Codex approval methods require a valid signed TaskBar decision', { timeout: 15_000 }, async t => {
  const h = await setup(t);
  for (const tag of ['signed', 'declined', 'forged']) {
    h.dispatch(tag);
    const cards = await Promise.all(kinds.map(kind => h.card(`${tag}-${kind}`)));
    assert.ok(cards.every(card => card.verifyArguments.turnId === `turn-${tag}`));
    assert.equal(await h.reply(cards[0].toolCallId), undefined);
    if (tag === 'signed') {
      h.click(cards[0], 'approved', h.verify(cards[0]), '-wrong-session', secondSession);
      await delay(50);
      assert.equal(await h.reply(cards[0].toolCallId), undefined);
    }
    for (const card of cards) {
      const signed = h.verify(card);
      const sigStart = signed.lastIndexOf('.') + 1;
      const forged = signed.slice(0, sigStart) + (signed[sigStart] === 'A' ? 'B' : 'A') + signed.slice(sigStart + 1);
      h.click(card, tag === 'declined' ? 'canceled' : 'approved', tag === 'forged' ? forged : signed);
    }
    const responses = await Promise.all(cards.map(card => h.outcome(card.toolCallId)));
    assert.deepEqual(responses, kinds.map(kind => expected(kind, tag === 'signed')));
    await h.idle(tag);
    if (tag === 'forged') await Promise.all(cards.map(h.withdrawal));
    else assert.deepEqual(h.withdrawals, []);
    await waitFor(() => cards.every(card => h.events.some(e => e.type === 'ack' && e.deliveryId === `action-${card.toolCallId}`)));
  }
  assert.equal(h.withdrawals.length, kinds.length);
});

test('timeouts and turn cancellation deny every native approval and withdraw stalled cards', { timeout: 15_000 }, async t => {
  const h = await setup(t, 800);
  for (const tag of ['timed-out', 'stalled-cancel']) {
    h.dispatch(tag);
    const cards = await Promise.all(kinds.map(kind => h.card(`${tag}-${kind}`)));
    if (tag === 'stalled-cancel') h.send('cancel', { deliveryId: 'cancel-receipt' });
    assert.deepEqual(await Promise.all(cards.map(card => h.outcome(card.toolCallId))), kinds.map(kind => expected(kind, false)));
    await Promise.all(cards.map(h.withdrawal));
    await h.idle(tag);
    if (tag === 'stalled-cancel') assert.ok(cards.every(card => h.abortedUpserts.has(card.cardId)));
  }
  h.dispatch('shutdown');
  const open = await Promise.all(kinds.map(kind => h.card(`shutdown-${kind}`)));
  await h.close();
  await Promise.all(open.map(h.withdrawal));
});

test('a detached child can await signed approval without matching native turn metadata', { timeout: 12_000 }, async t => {
  const h = await setup(t, 3000);
  h.dispatch('child', true);
  await h.idle('child');
  const card = await h.card('child-permissions');
  assert.equal(card.verifyArguments.turnId, 'turn-child');
  for (const id of ['child-root-ended', 'child-wrong-thread']) assert.deepEqual(await h.outcome(id), expected('cmd', false));
  const early = await h.card('child-wrong-turn');
  assert.equal(early.verifyArguments.turnId, 'turn-child');
  h.click(early, 'approved', h.verify(early));
  assert.deepEqual(await h.outcome(early.toolCallId), expected('cmd', true));
  assert.equal(h.cards.length, 2);
  assert.equal(h.events.some(e => e.type === 'turn_end' && e.subagentToolCallId), false);
  assert.equal((await h.outcome('child-child-nia')).action, 'accept');
  assert.equal((await h.outcome('child-child-foreign')).action, 'decline');
  await waitFor(() => h.calls.length === 2);
  assert.ok(h.calls.every(call => call.turnId === 'turn-child'));
  h.send('dispatch', { turnId: 'new-root', groupChatId, deliveries: [{ id: 'next-root', text: 'hold' }] });
  await waitFor(() => h.events.some(e => e.type === 'turn_start' && e.turnId === 'new-root'));
  assert.equal(h.events.some(e => e.type === 'turn_end' && e.subagentToolCallId), false);
  h.click(card, 'approved', h.verify(card));
  assert.deepEqual(await h.outcome(card.toolCallId), expected('permissions', true));
  const terminal = await waitFor(() => h.events.find(e => e.type === 'turn_end' && e.subagentToolCallId === 'spawn-child'));
  assert.equal(terminal.stopReason, 'end_turn');
  const rootIdle = h.events.find(e => e.type === 'idle' && e.turnId === 'turn-child');
  const childEvents = h.events.filter(e => e.subagentToolCallId === 'spawn-child');
  assert.ok(childEvents.every(e => e.turnId === 'turn-child' && e.seq > rootIdle.seq));
  assert.ok(childEvents.some(e => e.type === 'text_delta' && e.delta === 'Detached transcript'));
  assert.ok(childEvents.some(e => e.type === 'tool_call_end' && e.toolCallId === 'child-sleep'));
  assert.ok(childEvents.some(e => e.type === 'usage'));
  assert.equal(h.events.some(e => e.type === 'idle' && e.turnId === 'new-root'), false);
  h.send('message', { turnId: 'new-root', groupChatId, deliveries: [{ id: 'steer-root', text: 'steer and finish' }] });
  await waitFor(() => h.events.some(e => e.type === 'idle' && e.turnId === 'new-root'));
});


test('oversized Codex approval descriptions are truncated while signatures bind the full input', { timeout: 8000 }, async t => {
  const h = await setup(t);
  h.dispatch('oversized');
  const cards = await Promise.all(kinds.map(kind => h.card(`oversized-${kind}`)));
  assert.ok(cards[0].verifyArguments.input.params.command.length > 20_000);
  assert.ok(cards[0].description.length <= 20_000);
  assert.match(cards[0].description, /…\(truncated\)$/);
  for (const card of cards) h.click(card, 'approved', h.verify(card));
  assert.deepEqual(await h.outcome('oversized-cmd'), expected('cmd', true));
  await h.idle('oversized');
  assert.deepEqual(h.withdrawals, []);
});
