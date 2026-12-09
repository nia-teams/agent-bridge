import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { BridgeSupervisor } from '@nia-teams/agent-bridge-core';
import { createClaudeAdapter } from '../dist/index.js';
import { confirmationFixture } from '../../core/test/confirmation-fixture.mjs';
import { json, readJson, server, session, sse, temp, waitFor } from '../../core/test/helpers.mjs';
import { assistant, block, dispatch, mockQuery, result, settled, tool } from './fixtures.mjs';

const teamId = 'd'.repeat(24), groupChatId = 'e'.repeat(24);
async function setup(t, adapterOptions = {}) {
  const dir = await temp(t);
  const tokenFile = join(dir, 'token');
  const token = `fixture.${Buffer.from(JSON.stringify({ teamId })).toString('base64url')}.fixture`;
  await writeFile(tokenFile, token);
  const signer = confirmationFixture();
  const approvals = [], withdrawals = [], events = [], warnings = [];
  const mock = mockQuery(t);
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
        return json(res, { issuer: baseUrl, eventSeq: 0, systemPrompt: '', tools: ['read_history', 'deferred'].map(name => ({
          name, description: 'A fixture tool', inputSchema: { type: 'object' }, namespace: 'test', deferLoading: name === 'deferred',
        })) });
      case '/api/bridge/events': {
        const body = await readJson(req);
        events.push(...body.events);
        return json(res, { ok: true, ackSeq: body.events.at(-1).seq });
      }
      case '/api/bridge/cards/upsert': {
        const card = await readJson(req);
        assert.equal(card.sessionId, session);
        assert.equal(card.verifyToolName, 'claude_code.approval');
        assert.match(card.cardId, new RegExp(`^agent_bridge:${teamId}:[a-f0-9-]{36}$`));
        assert.match(card.verifyArguments.agentThreadId, /^nia-gc-[\w-]{24}$/);
        assert.equal(card.verifyArguments.input.toolCallId, card.toolCallId);
        const raw = JSON.stringify(card.verifyArguments.input.arguments, null, 2);
        assert.equal(card.description, raw.length <= 20_000 ? raw : `${raw.slice(0, 19_980)}\n…(truncated)`);
        approvals.push(card);
        if (card.toolCallId === 'stalled') return;
        return json(res, { ok: true, cardId: card.cardId, status: 'pending' });
      }
      case '/api/bridge/cards/cancel':
        withdrawals.push(await readJson(req));
        return json(res, { ok: true, canceled: true });
      default: assert.fail(`Unexpected path ${url.pathname}`);
    }
  });
  const supervisor = new BridgeSupervisor({ baseUrl, tokenFile, sessionId: session, batchMs: 5, async createAdapter(options) {
    return createClaudeAdapter(options, { stateDir: dir, queryFn: mock.queryFn, approvalTimeoutMs: 5000, onError: error => warnings.push(error.message), ...adapterOptions });
  } });
  const running = supervisor.start();
  const close = async () => { const stop = supervisor.close(); stream?.end(); await stop; await running; };
  t.after(close);
  await waitFor(() => stream);
  const send = (type, body) => stream.write(sse(type, { sessionId: session, ...body }));
  return {
    events, approvals, withdrawals, warnings, close, send,
    async begin(turnId, group = groupChatId) {
      const index = mock.attempts.length;
      send('dispatch', { ...dispatch(turnId), groupChatId: group });
      return waitFor(() => mock.attempts[index]?.prompts.length && mock.attempts[index]);
    },
    card: id => waitFor(() => approvals.find(card => card.toolCallId === id)),
    withdrawal: card => waitFor(() => withdrawals.find(w => w.cardId === card.cardId)),
    sign: (card, override = {}) => signer.token({ issuer: baseUrl, cardId: card.cardId, tool: card.verifyToolName, arguments: card.verifyArguments, ...override }),
    click(card, decision, signed, extra = {}) { send('card_action', { cardId: card.cardId, decision, deliveryId: `click-${card.toolCallId}`,
      ...(signed && { _meta: { 'nia/confirmationToken': signed } }), ...extra }); },
    idle: id => waitFor(() => events.some(e => e.type === 'idle' && e.turnId === id)),
  };
}
const args = { command: 'pwd' };
const use = (a, name, id, controller = new AbortController(), mcpServer, agentID, input = args) =>
  a.options.canUseTool(name, input, { signal: controller.signal, toolUseID: id, requestId: id, mcpServer, agentID });

test('signed TaskBar clicks grant exactly one invocation, reject forgery, wrong binding and denial', { timeout: 15000 }, async t => {
  const h = await setup(t);
  const a = await h.begin('cards');
  for (const tag of ['signed', 'deny', 'wrong-binding', 'bad-signature']) {
    const permission = use(a, 'Bash', tag);
    const card = await h.card(tag);
    let signature = h.sign(card, tag === 'wrong-binding' ? { arguments: { ...card.verifyArguments, turnId: 'wrong-turn' } } : {});
    if (tag === 'bad-signature') {
      const pos = signature.lastIndexOf('.') + 1;
      signature = signature.slice(0, pos) + (signature[pos] === 'A' ? 'B' : 'A') + signature.slice(pos + 1);
    }
    h.click(card, tag === 'deny' ? 'canceled' : 'approved', signature);
    const response = await permission;
    if (tag === 'signed') assert.deepEqual(response, { behavior: 'allow', updatedInput: args });
    else { assert.equal(response.behavior, 'deny'); await h.withdrawal(card); }
    await waitFor(() => h.events.some(e => e.type === 'ack' && e.deliveryId === `click-${tag}`));
  }
  assert.equal(h.withdrawals.length, 3);
  assert.ok(h.warnings.some(warning => /approval could not be verified: .+confirmation token/i.test(warning)));
  a.push(...settled(a.prompts[0].uuid));
  await h.idle('cards');
});

test('approval timeout, SDK abort, turn cancel, and close deny and withdraw', { timeout: 12000 }, async t => {
  const h = await setup(t, { approvalTimeoutMs: 450 });
  const a = await h.begin('timeout');
  const timing = use(a, 'Bash', 'timeout'); const timed = await h.card('timeout');
  assert.equal((await timing).behavior, 'deny'); await h.withdrawal(timed);
  const sdk = new AbortController();
  const bySdk = use(a, 'Bash', 'sdk', sdk); const sdkCard = await h.card('sdk');
  sdk.abort(); assert.equal((await bySdk).behavior, 'deny'); await h.withdrawal(sdkCard);
  const stall = use(a, 'Bash', 'stalled'); const stalled = await h.card('stalled');
  h.send('cancel', { deliveryId: 'cancel-receipt' });
  assert.equal((await stall).behavior, 'deny'); await h.withdrawal(stalled); await h.idle('timeout');
  const b = await h.begin('shutdown');
  const closing = use(b, 'Bash', 'shutdown'); const shutdown = await h.card('shutdown');
  await h.close(); assert.equal((await closing).behavior, 'deny'); await h.withdrawal(shutdown);
});

test('auto-allows Nia MCP tools during an active turn without a second allowlist', { timeout: 12000 }, async t => {
  const h = await setup(t);
  const a = await h.begin('nia');
  for (const [name, mcpServer] of [['mcp__nia__read_history', undefined], ['mcp__nia__deferred', { name: 'nia', source: 'dynamic' }],
    ['mcp__nia__unadvertised', { name: 'nia', source: 'project' }]]) {
    const decision = await a.options.canUseTool(name, args, { mcpServer, matchedAskRule: 'fixture', signal: new AbortController().signal });
    assert.equal(decision.behavior, 'allow');
  }
  assert.equal(h.approvals.length, 0);
  for (const [name, server] of [['read_history', undefined], ['mcp__other__read_history', { name: 'other', source: 'dynamic' }]]) {
    const id = `non-nia-${h.approvals.length}`;
    const pending = use(a, name, id, undefined, server);
    h.click(await h.card(id), 'canceled');
    assert.equal((await pending).behavior, 'deny');
  }
  a.push(...settled(a.prompts[0].uuid)); await h.idle('nia');
  assert.equal((await use(a, 'mcp__nia__read_history', 'inactive')).behavior, 'deny');
});

test('explicit dangerous bypass sets native flags and only approves in an active turn', async t => {
  const h = await setup(t, { dangerouslySkipPermissions: true });
  const a = await h.begin('bypass');
  assert.equal(a.options.permissionMode, 'bypassPermissions');
  assert.equal(a.options.allowDangerouslySkipPermissions, true);
  assert.equal((await use(a, 'Bash', 'bypassed')).behavior, 'allow');
  a.push(...settled(a.prompts[0].uuid)); await h.idle('bypass');
  assert.equal((await use(a, 'Bash', 'stale')).behavior, 'deny');
  assert.equal(h.approvals.length, 0);
});

test('oversized card display is truncated but the signature binds the full invocation', { timeout: 12000 }, async t => {
  const h = await setup(t), a = await h.begin('large');
  const input = { content: 'a'.repeat(26_000) + ' tail' };
  const p = use(a, 'Write', 'large', undefined, undefined, undefined, input);
  const card = await h.card('large');
  assert.ok(card.description.length <= 20_000);
  assert.match(card.description, /\n…\(truncated\)$/);
  assert.deepEqual(card.verifyArguments.input.arguments, input);
  h.click(card, 'approved', h.sign(card));
  assert.deepEqual(await p, { behavior: 'allow', updatedInput: input });
  a.push(...settled(a.prompts[0].uuid)); await h.idle('large');
});

const background = (a, parent = 'spawn-child', agent = 'native-agent') => {
  a.push(assistant('spawn-message', [tool(parent, 'Agent', { prompt: 'Check the fixture', run_in_background: true })]),
    { type: 'system', subtype: 'task_started', task_id: agent, tool_use_id: parent, is_backgrounded: true, task_type: 'local_agent' },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: parent, content: 'Work started' }] },
      tool_use_result: { status: 'async_launched', agentId: agent } });
};

test('background child approvals stay scoped through the parent wake-up', { timeout: 15000 }, async t => {
  const h = await setup(t), a = await h.begin('original');
  assert.equal(a.options.forwardSubagentText, true);
  background(a);
  await waitFor(() => h.events.some(e => e.type === 'turn_start' && e.subagentToolCallId === 'spawn-child'));
  const before = use(a, 'Bash', 'before-idle', undefined, undefined, 'native-agent');
  const cardBefore = await h.card('before-idle');
  a.push(result(a.prompts[0].uuid));
  assert.equal(a.closed, false);
  assert.ok(!h.events.some(e => e.type === 'turn_end' && e.subagentToolCallId === 'spawn-child'));
  h.click(cardBefore, 'approved', h.sign(cardBefore));
  assert.equal((await before).behavior, 'allow');

  const whileRunning = use(a, 'Bash', 'running-child', undefined, undefined, 'native-agent');
  const childCard = await h.card('running-child');
  assert.equal(childCard.verifyArguments.turnId, 'original');
  assert.equal(childCard.verifyArguments.input.subagentToolCallId, 'spawn-child');
  h.click(childCard, 'approved', h.sign(childCard));
  assert.equal((await whileRunning).behavior, 'allow');
  a.push(assistant('running-child-text', [block('text', 'Working in the background')], 'spawn-child'));
  await waitFor(() => h.events.some(e => e.type === 'text_delta' && e.turnId === 'original' &&
    e.subagentToolCallId === 'spawn-child' && e.delta === 'Working in the background'));

  h.send('dispatch', { ...dispatch('second-root'), groupChatId: '1'.repeat(24) });
  const unlinked = use(a, 'Write', 'unknown-agent', undefined, undefined, 'unknown-agent');
  const unlinkedCard = await h.card('unknown-agent');
  assert.equal(unlinkedCard.verifyArguments.turnId, 'original');
  assert.equal(unlinkedCard.verifyArguments.input.subagentToolCallId, undefined);
  h.click(unlinkedCard, 'approved', h.sign(unlinkedCard));
  assert.equal((await unlinked).behavior, 'allow');
  assert.equal(a.prompts.length, 1);
  const ending = use(a, 'Bash', 'ending', undefined, undefined, 'native-agent');
  const endingCard = await h.card('ending');
  a.push(assistant('child-live', [block('text', 'Child finished')], 'spawn-child'),
    { type: 'system', subtype: 'task_notification', task_id: 'native-agent', status: 'completed' });
  assert.equal((await ending).behavior, 'deny'); await h.withdrawal(endingCard);
  const childEnd = await waitFor(() => h.events.find(e => e.type === 'turn_end' && e.subagentToolCallId === 'spawn-child'));
  assert.equal(childEnd.turnId, 'original');
  assert.ok(h.events.some(e => e.type === 'text_delta' && e.turnId === 'original' && e.subagentToolCallId === 'spawn-child' && e.delta === 'Child finished'));
  assert.equal(h.events.filter(e => e.type === 'usage' && e.turnId === 'original' && e.subagentToolCallId === 'spawn-child').length, 2);
  const wakeApproval = use(a, 'Bash', 'wake-permission');
  const rootCard = await h.card('wake-permission');
  assert.equal(rootCard.verifyArguments.turnId, 'original');
  assert.equal(rootCard.verifyArguments.input.subagentToolCallId, undefined);
  h.click(rootCard, 'approved', h.sign(rootCard));
  assert.equal((await wakeApproval).behavior, 'allow');
  assert.equal(a.prompts.length, 1);
  a.push(...settled());
  await h.idle('original');
  await waitFor(() => a.prompts[1]);
  const oldReceipt = { type: 'system', subtype: 'task_notification', task_id: 'native-agent', tool_use_id: 'spawn-child', status: 'completed' };
  a.push(oldReceipt,
    { ...oldReceipt, subtype: 'task_started', task_type: 'local_agent', is_backgrounded: true },
    { ...oldReceipt, subtype: 'task_progress' },
    assistant('late-child', [block('text', 'Must stay out of second root')], 'spawn-child'),
    assistant('unlinked-child', [block('text', 'No parent spawn was observed')], 'unlinked'),
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'spawn-child', content: 'late outer receipt' }] } },
    assistant('current-root', [block('text', 'Second root owns this')]));
  await waitFor(() => h.events.some(e => e.turnId === 'second-root' && e.type === 'text_delta'));
  assert.ok(!h.events.some(e => e.turnId === 'second-root' && ['turn_end', 'idle', 'error'].includes(e.type)));
  a.push(...settled(a.prompts[1].uuid));
  await h.idle('second-root');
  const second = h.events.filter(e => e.turnId === 'second-root');
  assert.deepEqual(second.filter(e => e.type === 'text_delta').map(e => e.delta), ['Second root owns this']);
  assert.equal(second.filter(e => e.type === 'usage').length, 1);
  assert.equal(second.find(e => e.type === 'turn_end').stopReason, 'end_turn');
  assert.ok(!second.some(e => e.subagentToolCallId || e.type === 'tool_call_end' || e.type === 'error'));
  assert.equal(h.events.filter(e => e.type === 'turn_end' && e.subagentToolCallId === 'spawn-child').length, 1);
  assert.equal(a.closed, false);
});

test('closing a root denies and withdraws a running child approval', { timeout: 12000 }, async t => {
  const h = await setup(t), a = await h.begin('close-detached');
  background(a);
  a.push(result(a.prompts[0].uuid));
  await waitFor(() => h.events.some(e => e.type === 'turn_start' && e.subagentToolCallId === 'spawn-child'));
  const permission = use(a, 'Bash', 'outstanding', undefined, undefined, 'native-agent');
  const card = await h.card('outstanding');
  await h.close();
  assert.equal((await permission).behavior, 'deny');
  assert.equal(a.closed, true);
  await h.withdrawal(card);
});

for (const outcome of ['failed', 'stopped', 'bridge-cancel']) {
  test(`background child ${outcome} settles its transcript and withdraws a pending card`, { timeout: 12000 }, async t => {
    const h = await setup(t), a = await h.begin('cleanup');
    background(a);
    a.push(result(a.prompts[0].uuid));
    await waitFor(() => h.events.some(e => e.type === 'turn_start' && e.subagentToolCallId === 'spawn-child'));
    const pending = use(a, 'Bash', 'cleanup-card', undefined, undefined, 'native-agent');
    const card = await h.card('cleanup-card');
    if (outcome === 'bridge-cancel') h.send('cancel', { deliveryId: 'cancel-detached' });
    else a.push({ type: 'system', subtype: 'task_notification', task_id: 'native-agent', status: outcome }, ...settled());
    assert.equal((await pending).behavior, 'deny');
    await h.withdrawal(card);
    const childEnd = await waitFor(() => h.events.find(e => e.type === 'turn_end' && e.subagentToolCallId === 'spawn-child'));
    assert.equal(childEnd.turnId, 'cleanup');
    assert.equal(childEnd.stopReason, outcome === 'failed' ? 'error' : 'cancelled');
    assert.equal(h.events.some(e => e.type === 'error' && e.subagentToolCallId === 'spawn-child'), outcome === 'failed');
    await h.idle('cleanup');
    assert.equal(h.events.filter(e => e.type === 'idle' && !e.subagentToolCallId).length, 1);
    assert.equal((await use(a, 'Bash', 'stale', undefined, undefined, 'native-agent')).behavior, 'deny');
  });
}
