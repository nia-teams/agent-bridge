import assert from 'node:assert/strict';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BridgeSupervisor } from '@nia-teams/agent-bridge-core';
import { createDroidAdapter } from '../dist/index.js';
import { confirmationFixture } from '../../core/test/confirmation-fixture.mjs';
import { json, readJson, server, session, sse, temp, waitFor } from '../../core/test/helpers.mjs';

const binary = fileURLToPath(new URL('./mock-droid.mjs', import.meta.url));
await chmod(binary, 0o755);

const teamId = 'd'.repeat(24);
const groupChatId = 'e'.repeat(24);

async function setup(t, adapterOptions = {}) {
  const dir = await temp(t);
  const tokenFile = join(dir, 'token');
  const token = `fixture.${Buffer.from(JSON.stringify({ teamId })).toString('base64url')}.fixture`;
  await writeFile(tokenFile, token);
  const signer = confirmationFixture();
  const approvals = [], withdrawals = [], events = [], warnings = [];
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
        return res.writeHead(200, { 'content-type': 'text/event-stream', 'x-bridge-event-seq': '0' }).flushHeaders();
      case '/api/bridge/contract':
        return json(res, { issuer: baseUrl, eventSeq: 0, systemPrompt: '', tools: [] });
      case '/api/bridge/events': {
        const body = await readJson(req);
        events.push(...body.events);
        return json(res, { ok: true, ackSeq: body.events.at(-1).seq });
      }
      case '/api/bridge/cards/upsert': {
        const card = await readJson(req);
        assert.equal(card.sessionId, session);
        assert.equal(card.verifyToolName, 'droid.approval');
        assert.match(card.cardId, new RegExp(`^agent_bridge:${teamId}:[a-f0-9-]{36}$`));
        assert.match(card.verifyArguments.agentThreadId, /^nia-gc-[\w-]{24}$/);
        approvals.push(card);
        return json(res, { ok: true, cardId: card.cardId, status: 'pending' });
      }
      case '/api/bridge/cards/cancel':
        withdrawals.push(await readJson(req));
        return json(res, { ok: true, canceled: true });
      default:
        assert.fail(`Unexpected path ${url.pathname}`);
    }
  });

  const supervisor = new BridgeSupervisor({
    baseUrl,
    tokenFile,
    sessionId: session,
    batchMs: 5,
    createAdapter: options => createDroidAdapter(options, {
      stateDir: dir,
      cwd: dir,
      droidBin: binary,
      approvalTimeoutMs: 5000,
      onError: error => warnings.push(error.message),
      ...adapterOptions,
    }),
  });
  const running = supervisor.start();
  const close = async () => {
    const stop = supervisor.close();
    stream?.end();
    await stop;
    await running;
  };
  t.after(close);
  await waitFor(() => stream);

  const send = (type, body) => stream.write(sse(type, { sessionId: session, ...body }));
  const dispatch = (turnId, text) =>
    send('dispatch', { turnId, groupChatId, deliveries: [{ id: turnId, text, messageId: `m-${turnId}` }] });
  const sign = (card, override = {}) => signer.token({
    issuer: baseUrl,
    cardId: card.cardId,
    tool: card.verifyToolName,
    arguments: card.verifyArguments,
    ...override,
  });
  const click = (card, decision, signed, metaExtra = {}) => send('card_action', {
    cardId: card.cardId,
    decision,
    deliveryId: `click-${card.cardId}`,
    ...((signed || Object.keys(metaExtra).length)
      ? { _meta: { ...(signed ? { 'nia/confirmationToken': signed } : {}), ...metaExtra } }
      : {}),
  });
  const idle = turnId => waitFor(() => events.some(e => e.type === 'idle' && e.turnId === turnId), 10_000);
  const logs = async () => (await readFile(join(dir, 'mock-log.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));

  return { dir, events, approvals, withdrawals, warnings, send, dispatch, sign, click, idle, logs, close };
}

for (const outcome of ['approved', 'canceled', 'wrong-binding', 'bad-signature', 'timeout']) {
  test(`signed TaskBar permission card (${outcome}) grants or cancels cleanly`, { timeout: 15_000 }, async t => {
    const h = await setup(t, { fullAuto: false, approvalTimeoutMs: outcome === 'timeout' ? 400 : 5000 });
    h.dispatch(`perm-${outcome}`, 'permission spoof');
    const card = await waitFor(() => h.approvals[0], 5000);
    assert.equal(card.verifyArguments.tool, 'droid:AskUserQuestion');
    assert.deepEqual(card.verifyArguments.input.input, { command: 'echo test' });

    if (outcome !== 'timeout') {
      let signature = h.sign(card, outcome === 'wrong-binding' ? { arguments: { ...card.verifyArguments, turnId: 'wrong-turn' } } : {});
      if (outcome === 'bad-signature') {
        const pos = signature.lastIndexOf('.') + 1;
        signature = signature.slice(0, pos) + (signature[pos] === 'A' ? 'B' : 'A') + signature.slice(pos + 1);
      }
      h.click(card, outcome === 'canceled' ? 'canceled' : 'approved', signature);
    }

    await h.idle(`perm-${outcome}`);
    const result = (await h.logs()).find(e => e.permissionResult)?.permissionResult;
    assert.equal(result?.selectedOption, outcome === 'approved' ? 'proceed_once' : 'cancel');
    if (outcome === 'approved') {
      assert.equal(h.withdrawals.length, 0);
    } else {
      await waitFor(() => h.withdrawals.some(w => w.cardId === card.cardId), 5000);
    }
    if (outcome === 'wrong-binding' || outcome === 'bad-signature') {
      assert.ok(h.warnings.some(w => /approval could not be verified/i.test(w)));
    }
  });
}

for (const [prompt, options] of [
  ['collaboration', { fullAuto: false }],
  ['collaboration scoped', { fullAuto: false }],
  ['collaboration mcp', { fullAuto: false }],
  ['permission', { fullAuto: true }],
]) {
  test(`${prompt}: auto-allows at intended boundary without TaskBar card`, { timeout: 15_000 }, async t => {
    const h = await setup(t, options);
    h.dispatch('auto-1', prompt);
    await h.idle('auto-1');
    assert.equal(h.approvals.length, 0);
    const result = (await h.logs()).find(e => e.permissionResult)?.permissionResult;
    assert.equal(result?.selectedOption, 'proceed_once');
    assert.deepEqual(h.warnings, []);
  });
}

test('oversized permission payload truncates card description while signing full arguments', { timeout: 15_000 }, async t => {
  const h = await setup(t, { fullAuto: false });
  h.dispatch('large-1', 'permission large-input');
  const card = await waitFor(() => h.approvals[0], 5000);
  assert.ok(card.description.length <= 20_000);
  assert.match(card.description, /\n…\(truncated\)$/);
  assert.equal(card.verifyArguments.input.input.payload.length, 26_000);
  h.click(card, 'approved', h.sign(card));
  await h.idle('large-1');
  const result = (await h.logs()).find(e => e.permissionResult)?.permissionResult;
  assert.equal(result?.selectedOption, 'proceed_once');
});

test('AskUserQuestion approval card supports signed answers, default option fallback, and cancellation', { timeout: 20_000 }, async t => {
  const h = await setup(t, { fullAuto: true, approvalTimeoutMs: 5000 });

  // Multi-question with explicit answers in _meta
  h.dispatch('ask-multi', 'multi-question');
  const card1 = await waitFor(() => h.approvals[0], 5000);
  assert.equal(card1.verifyArguments.tool, 'AskUserQuestion');
  assert.ok(card1.description.includes('Choose a color'));
  assert.ok(card1.description.includes('Describe the task'));
  h.click(card1, 'approved', h.sign(card1), {
    answers: { 'Choose a color': 'Red', 'Describe the task': 'Review the patch.' },
  });
  await h.idle('ask-multi');
  let log = await h.logs();
  assert.deepEqual(log.find(e => e.askResult)?.askResult, {
    answers: [
      { index: 2, question: 'Choose a color', answer: 'Red' },
      { index: 5, question: 'Describe the task', answer: 'Review the patch.' },
    ],
  });

  // Single question canceled
  h.dispatch('ask-cancel', 'question');
  const card2 = await waitFor(() => h.approvals[1], 5000);
  h.click(card2, 'canceled');
  await h.idle('ask-cancel');
  await waitFor(() => h.withdrawals.some(w => w.cardId === card2.cardId), 5000);
  log = await h.logs();
  const askResults = log.filter(e => e.askResult).map(e => e.askResult);
  assert.deepEqual(askResults[1], { cancelled: true, answers: [] });
});
