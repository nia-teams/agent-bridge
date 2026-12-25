import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { BridgeSupervisor } from '@nia-teams/agent-bridge-core';
import { createWorkBuddyAdapter } from '../dist/index.js';
import { confirmationFixture } from '../../core/test/confirmation-fixture.mjs';
import { json, readJson, server, session, sse, temp, waitFor } from '../../core/test/helpers.mjs';
import { dispatch, init, mockSessions, result } from './fixtures.mjs';

const teamId = 'd'.repeat(24);
const groupChatId = 'e'.repeat(24);
const idKey = 'codebuddy.ai/conversationRequestId';

async function setup(t, adapterOptions = {}) {
  const dir = await temp(t);
  const tokenFile = join(dir, 'token');
  const token = `fixture.${Buffer.from(JSON.stringify({ teamId })).toString('base64url')}.fixture`;
  await writeFile(tokenFile, token);
  const signer = confirmationFixture();
  const approvals = [];
  const withdrawals = [];
  const events = [];
  const warnings = [];
  const mock = mockSessions();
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
        return json(res, {
          issuer: baseUrl,
          eventSeq: 0,
          systemPrompt: '',
          tools: ['read_history', 'deferred'].map(name => ({
            name,
            description: 'A fixture tool',
            inputSchema: { type: 'object' },
            namespace: 'test',
            deferLoading: name === 'deferred',
          })),
        });
      case '/api/bridge/events': {
        const body = await readJson(req);
        events.push(...body.events);
        return json(res, { ok: true, ackSeq: body.events.at(-1).seq });
      }
      case '/api/bridge/cards/upsert': {
        const card = await readJson(req);
        assert.equal(card.sessionId, session);
        assert.equal(card.verifyToolName, 'workbuddy.approval');
        assert.match(card.cardId, new RegExp(`^agent_bridge:${teamId}:[a-f0-9-]{36}$`));
        assert.match(card.verifyArguments.agentThreadId, /^nia-gc-[\w-]{24}$/);
        assert.equal(card.verifyArguments.input.toolCallId, card.toolCallId);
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
    async createAdapter(options) {
      return createWorkBuddyAdapter(options, {
        stateDir: dir,
        model: 'glm-5.3',
        resolveBinaryFn: async () => '/mock/codebuddy-lite-wb.mjs',
        resolveEnvFn: async () => undefined,
        createSessionFn: mock.createSessionFn,
        resumeSessionFn: mock.resumeSessionFn,
        approvalTimeoutMs: 5000,
        onError: error => warnings.push(error.message),
        ...adapterOptions,
      });
    },
  });

  const running = supervisor.start();
  const close = async () => { const stop = supervisor.close(); stream?.end(); await stop; await running; };
  t.after(close);
  await waitFor(() => stream);
  const send = (type, body) => stream.write(sse(type, { sessionId: session, ...body }));

  return {
    events,
    approvals,
    withdrawals,
    warnings,
    close,
    send,
    async begin(turnId, group = groupChatId) {
      const index = mock.attempts.length;
      send('dispatch', { ...dispatch(turnId), groupChatId: group });
      return waitFor(() => mock.attempts[index]?.prompts.length && mock.attempts[index]);
    },
    card: id => waitFor(() => approvals.find(card => card.toolCallId === id)),
    withdrawal: card => waitFor(() => withdrawals.find(w => w.cardId === card.cardId)),
    sign: (card, override = {}) => signer.token({
      issuer: baseUrl,
      cardId: card.cardId,
      tool: card.verifyToolName,
      arguments: card.verifyArguments,
      ...override,
    }),
    click(card, decision, signed) {
      send('card_action', {
        cardId: card.cardId,
        decision,
        deliveryId: `click-${card.toolCallId}`,
        ...(signed && { _meta: { 'nia/confirmationToken': signed } }),
      });
    },
    idle: id => waitFor(() => events.some(e => e.type === 'idle' && e.turnId === id)),
  };
}

const use = (a, name, id, input = { command: 'pwd' }, controller = new AbortController()) =>
  a.options.canUseTool(name, input, { signal: controller.signal, toolUseID: id });

test('fullAuto auto-allows native and Nia MCP tools, but still routes AskUserQuestion to signed TaskBar cards', { timeout: 15000 }, async t => {
  const h = await setup(t, { fullAuto: true });
  const a = await h.begin('full-auto');
  assert.equal(a.options.permissionMode, 'bypassPermissions');

  assert.equal((await use(a, 'Bash', 'bash-1')).behavior, 'allow');
  assert.equal((await use(a, 'mcp__nia__read_history', 'mcp-1')).behavior, 'allow');
  assert.equal((await use(a, 'mcp__nia__nia_call_tool', 'mcp-2')).behavior, 'allow');
  assert.equal(h.approvals.length, 0);

  const askInput = { questions: [{ header: 'Choice', question: 'Proceed?', options: [{ label: 'Yes', description: 'Do it' }], multiSelect: false }] };
  const askPromise = use(a, 'AskUserQuestion', 'ask-1', askInput);
  const card = await h.card('ask-1');
  assert.equal(card.verifyArguments.tool, 'workbuddy:AskUserQuestion');
  h.click(card, 'approved', h.sign(card));
  assert.deepEqual(await askPromise, { behavior: 'allow', updatedInput: askInput });

  a.push(init(), result(a.prompts[0]._meta[idKey]));
  await h.idle('full-auto');
  // Inactive turn always denies even in fullAuto.
  assert.equal((await use(a, 'Bash', 'inactive-1')).behavior, 'deny');
});

test('require-approval (fullAuto: false) enforces signed TaskBar cards, rejects forgery/denial, and withdraws on timeout/cancel', { timeout: 15000 }, async t => {
  const h = await setup(t, { fullAuto: false, approvalTimeoutMs: 450 });
  const a = await h.begin('require-approval');
  assert.equal(a.options.permissionMode, 'default');

  // Nia MCP tools still auto-allow.
  assert.equal((await use(a, 'mcp__nia__read_history', 'nia-auto')).behavior, 'allow');
  assert.equal(h.approvals.length, 0);

  for (const tag of ['signed', 'deny', 'bad-signature']) {
    const permission = use(a, 'Bash', tag);
    const card = await h.card(tag);
    let signature = h.sign(card);
    if (tag === 'bad-signature') {
      const pos = signature.lastIndexOf('.') + 1;
      signature = signature.slice(0, pos) + (signature[pos] === 'A' ? 'B' : 'A') + signature.slice(pos + 1);
    }
    h.click(card, tag === 'deny' ? 'canceled' : 'approved', signature);
    const decision = await permission;
    if (tag === 'signed') assert.equal(decision.behavior, 'allow');
    else {
      assert.equal(decision.behavior, 'deny');
      await h.withdrawal(card);
    }
  }

  // Timeout withdraws the card.
  const timed = use(a, 'Write', 'timed-out');
  const timedCard = await h.card('timed-out');
  assert.equal((await timed).behavior, 'deny');
  await h.withdrawal(timedCard);

  a.push(init(), result(a.prompts[0]._meta[idKey]));
  await h.idle('require-approval');
});
