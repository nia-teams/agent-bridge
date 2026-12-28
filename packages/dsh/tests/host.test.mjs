import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeSupervisor } from '@nia-teams/agent-bridge-core';
import { NiaTeamsHost, UserQuestionError } from '../dist/index.js';
import {
  bridgeFixture,
  createMockHost,
  groupChatId,
  sessionId1,
  sessionId2,
  until,
} from './helpers.mjs';

function startSupervisor(f, host, extra = {}) {
  const supervisor = new BridgeSupervisor({
    baseUrl: f.url,
    tokenFile: f.tokenFile,
    cwd: f.dir,
    idleMs: 60_000,
    createAdapter: options => host.createAdapter(options),
    ...extra,
  });
  const running = supervisor.start();
  return {
    supervisor,
    async close() {
      await supervisor.close();
      await running;
      await host.close();
    },
  };
}

test('maps each Nia 24-hex sessionId 1:1 to a distinct DSH session and injects systemPrompt, preset, and model options', async t => {
  const f = await bridgeFixture(t, {
    contract: {
      systemPrompt: 'Custom Nia System Prompt',
      effort: 'high',
      tools: [
        {
          name: 'send_message',
          description: 'Send message',
          inputSchema: { type: 'object', properties: { content: { type: 'string' } } },
          namespace: 'nia',
          deferLoading: false,
        },
      ],
      eventSeq: 0,
      teamId: 'a'.repeat(24),
      groupChatId,
    },
  });
  const mounted = [];
  const mock = createMockHost({
    agentPresets: {
      resolve: async id => ({ id: id ?? 'default-preset' }),
      mount: async (_ctx, id) => {
        mounted.push(id);
      },
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-reasoner' }),
    },
    onFollowup(agent) {
      mock.emit('session/event', agent.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    },
  });
  const host = new NiaTeamsHost(mock.ctx, { cwd: f.dir, agentPreset: 'ops' }, f.credentials);
  const sup = startSupervisor(f, host);
  t.after(() => sup.close());

  await until(() => f.sseClients.size === 1, 'SSE open');

  f.pushSse('dispatch', {
    sessionId: sessionId1,
    turnId: 'turn-s1',
    eventSeq: 0,
    deliveries: [{ id: 'd1', messageId: 'm1', text: 'First session' }],
  });
  await until(() => f.events.some(e => e.sessionId === sessionId1 && e.type === 'idle'), 'session 1 idle');

  f.pushSse('dispatch', {
    sessionId: sessionId2,
    turnId: 'turn-s2',
    eventSeq: 0,
    deliveries: [{ id: 'd2', messageId: 'm2', text: 'Second session' }],
  });
  await until(() => f.events.some(e => e.sessionId === sessionId2 && e.type === 'idle'), 'session 2 idle');

  assert.deepEqual(
    mock.createdSessions.map(s => s.sessionId),
    [sessionId1, sessionId2],
  );
  assert.deepEqual(mounted, ['ops', 'ops']);

  // Verify system-prompt/assemble injects contract.systemPrompt and agent/request applies model + effort
  const assembled = await mock.runScopedHook(sessionId1, 'system-prompt/assemble', {}, {});
  assert.ok(assembled.sections.some(s => s.name === 'nia-teams:group-chat' && s.text === 'Custom Nia System Prompt'));
  assert.equal(assembled.variables.provider, 'deepseek');
  assert.equal(assembled.variables.model, 'deepseek-reasoner');

  const reqCfg = await mock.runScopedHook(sessionId1, 'agent/request', {});
  assert.equal(reqCfg.provider, 'deepseek');
  assert.equal(reqCfg.model, 'deepseek-reasoner');
  assert.equal(reqCfg.reasoningEffort, 'high');
});

test('in-process tools expose eager tools plus nia_search_tools / nia_call_tool when deferred tools exist, and waitForAck before tool-call', async t => {
  const f = await bridgeFixture(t, {
    contract: {
      systemPrompt: 'Prompt',
      tools: [
        {
          name: 'send_message',
          description: 'Send message',
          inputSchema: { type: 'object', properties: { content: { type: 'string' } } },
          namespace: 'nia',
          deferLoading: false,
        },
        {
          name: 'mac_read',
          description: 'Read a file on the paired Mac\nSecond line details',
          inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
          namespace: 'mac-bridge',
          deferLoading: true,
        },
      ],
      eventSeq: 0,
      teamId: 'a'.repeat(24),
      groupChatId,
    },
    toolHandler: async call => ({ content: [{ type: 'text', text: `called:${call.name}:${JSON.stringify(call.arguments)}` }] }),
  });

  const mock = createMockHost();
  const host = new NiaTeamsHost(mock.ctx, { cwd: f.dir }, f.credentials);
  const sup = startSupervisor(f, host);
  t.after(() => sup.close());

  await until(() => f.sseClients.size === 1, 'SSE open');

  f.pushSse('dispatch', {
    sessionId: sessionId1,
    turnId: 'turn-tools',
    eventSeq: 0,
    deliveries: [{ id: 'd1', messageId: 'm1', text: 'Use deferred tool' }],
  });

  await until(() => mock.agents.has(sessionId1), 'agent created');
  const agent = mock.agents.get(sessionId1);
  const scopedTools = mock.agentTools.get(sessionId1);

  assert.equal(scopedTools.has('send_message'), true);
  assert.equal(scopedTools.has('mac_read'), false);
  assert.equal(scopedTools.has('nia_search_tools'), true);
  assert.equal(scopedTools.has('nia_call_tool'), true);
  assert.equal(mock.globalTools.size, 0);

  // List all deferred tools (summaries)
  const listRaw = await mock
    .resolveTool(agent, 'nia_search_tools')
    .execute({}, { agent, callId: 'search-1', signal: new AbortController().signal });
  const list = JSON.parse(listRaw);
  assert.equal(list.length, 1);
  assert.equal(list[0].name, 'mac_read');
  assert.equal(list[0].description, 'Read a file on the paired Mac');

  // Search with query returns full schema
  const queryRaw = await mock
    .resolveTool(agent, 'nia_search_tools')
    .execute({ query: 'mac' }, { agent, callId: 'search-2', signal: new AbortController().signal });
  const queryRes = JSON.parse(queryRaw);
  assert.equal(queryRes[0].inputSchema.required[0], 'path');

  // Invoke deferred tool via nia_call_tool
  const callRes = await mock
    .resolveTool(agent, 'nia_call_tool')
    .execute(
      { name: 'mac_read', arguments: { path: '/tmp/foo' } },
      { agent, callId: 'call-mac-1', signal: new AbortController().signal },
    );
  assert.equal(callRes, 'called:mac_read:{"path":"/tmp/foo"}');

  // Verify turn_start was already acked before /api/bridge/tool-call was sent
  const eventsIdx = f.requests.findIndex(r => r.path === '/api/bridge/events');
  const toolIdx = f.requests.findIndex(r => r.path === '/api/bridge/tool-call');
  assert.ok(eventsIdx >= 0 && toolIdx > eventsIdx);

  mock.emit('session/event', agent.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await until(() => f.events.some(e => e.type === 'idle'), 'idle');
});

test('approval cards verify RS256 confirmation token, reject tampered/canceled/timed-out cards, and auto-allow preauthorized tools', async t => {
  const f = await bridgeFixture(t);
  const mock = createMockHost();
  const host = new NiaTeamsHost(
    mock.ctx,
    { cwd: f.dir, sessionAllowTools: ['preapproved_tool'], approvalTimeoutMs: 120 },
    f.credentials,
  );
  const sup = startSupervisor(f, host);
  t.after(() => sup.close());

  await until(() => f.sseClients.size === 1, 'SSE open');
  f.pushSse('dispatch', {
    sessionId: sessionId1,
    turnId: 'turn-approve',
    eventSeq: 0,
    deliveries: [{ id: 'd1', messageId: 'm1', text: 'Run tools' }],
  });
  await until(() => mock.agents.has(sessionId1), 'agent ready');
  const agent = mock.agents.get(sessionId1);

  // 1. Pre-authorized & Nia platform tools auto-allow without creating cards
  assert.equal(
    await mock.waterfall('approval/request', { agent, toolName: 'send_message' }, async () => 'unavailable'),
    'allowed-once',
  );
  assert.equal(
    await mock.waterfall('approval/request', { agent, toolName: 'preapproved_tool' }, async () => 'unavailable'),
    'allowed-once',
  );
  assert.equal(f.cardUpserts.length, 0);

  // 2. Valid RS256 confirmation approves the tool
  const approvedPromise = mock.waterfall(
    'approval/request',
    { agent, toolName: 'bash', callId: 'c-approve', reason: 'Run tests' },
    async () => 'unavailable',
  );
  await until(() => f.cardUpserts.length === 1, 'card upsert 1');
  const card1 = f.cardUpserts[0];
  f.pushSse('card_action', {
    sessionId: sessionId1,
    cardId: card1.cardId,
    deliveryId: 'ca-1',
    decision: 'approved',
    _meta: { 'nia/confirmationToken': f.signCardConfirmation(card1) },
  });
  assert.equal(await approvedPromise, 'allowed-once');

  // 3. Tampered confirmation token fails closed and cancels the card
  const tamperedPromise = mock.waterfall(
    'approval/request',
    { agent, toolName: 'bash', callId: 'c-tamper', reason: 'Danger' },
    async () => 'unavailable',
  );
  await until(() => f.cardUpserts.length === 2, 'card upsert 2');
  const card2 = f.cardUpserts[1];
  f.pushSse('card_action', {
    sessionId: sessionId1,
    cardId: card2.cardId,
    deliveryId: 'ca-2',
    decision: 'approved',
    _meta: { 'nia/confirmationToken': f.signCardConfirmation(card2, { context_tool: 'wrong.tool' }) },
  });
  assert.equal(await tamperedPromise, 'rejected');
  await until(() => f.cardCancels.some(c => c.cardId === card2.cardId), 'tampered card withdrawn');

  // 4. User rejection returns rejected and withdraws card
  const rejectedPromise = mock.waterfall(
    'approval/request',
    { agent, toolName: 'bash', callId: 'c-reject' },
    async () => 'unavailable',
  );
  await until(() => f.cardUpserts.length === 3, 'card upsert 3');
  const card3 = f.cardUpserts[2];
  f.pushSse('card_action', {
    sessionId: sessionId1,
    cardId: card3.cardId,
    deliveryId: 'ca-3',
    decision: 'canceled',
  });
  assert.equal(await rejectedPromise, 'rejected');
  await until(() => f.cardCancels.some(c => c.cardId === card3.cardId), 'rejected card withdrawn');

  // 5. Timeout cancels the card and returns cancelled
  const timedOut = await mock.waterfall(
    'approval/request',
    { agent, toolName: 'bash', callId: 'c-timeout' },
    async () => 'unavailable',
  );
  assert.equal(timedOut, 'cancelled');
  await until(() => f.cardCancels.length >= 3, 'timed-out card withdrawn');

  // 6. Approval-intent user-questions/request uses dsh.question_approval card
  const qApprovePromise = mock.waterfall(
    'user-questions/request',
    {
      agent,
      intent: { kind: 'approval', approve: 'Allow', reject: 'Deny' },
      questions: [
        {
          id: 'q1',
          question: 'Allow write?',
          options: [{ label: 'Allow' }, { label: 'Deny' }],
        },
      ],
    },
    async () => ({ answers: [] }),
  );
  await until(() => f.cardUpserts.some(c => c.verifyToolName === 'dsh.question_approval'), 'question approval card');
  const qCard = f.cardUpserts.find(c => c.verifyToolName === 'dsh.question_approval');
  f.pushSse('card_action', {
    sessionId: sessionId1,
    cardId: qCard.cardId,
    deliveryId: 'ca-4',
    decision: 'approved',
    _meta: { 'nia/confirmationToken': f.signCardConfirmation(qCard) },
  });
  const qAns = await qApprovePromise;
  assert.deepEqual(qAns, { answers: [{ id: 'q1', selected: ['Allow'] }] });
});

test('non-approval user-questions/request sends numbered options and parses human reply', async t => {
  const f = await bridgeFixture(t);
  const mock = createMockHost();
  const host = new NiaTeamsHost(mock.ctx, { cwd: f.dir }, f.credentials);
  const sup = startSupervisor(f, host);
  t.after(() => sup.close());

  await until(() => f.sseClients.size === 1, 'SSE open');
  f.pushSse('dispatch', {
    sessionId: sessionId1,
    turnId: 'turn-q',
    eventSeq: 0,
    deliveries: [{ id: 'd1', messageId: 'm1', text: 'Ask me' }],
  });
  await until(() => mock.agents.has(sessionId1), 'agent ready');
  const agent = mock.agents.get(sessionId1);

  const qPromise = mock.waterfall(
    'user-questions/request',
    {
      agent,
      questions: [
        {
          id: 'env',
          question: 'Which environment?',
          options: [{ label: 'staging' }, { label: 'production' }],
        },
      ],
    },
    async () => ({ answers: [] }),
  );

  await until(
    () => f.toolCalls.some(c => c.name === 'send_message' && c.arguments.content.includes('Which environment?')),
    'question posted via send_message',
  );

  const formattedReply = [
    '# GroupChat: Ops',
    'URL: https://nia-teams.com/group-chats/b',
    'Members: Alice',
    '',
    'Alice [m2] 2026-12-18T00:00:00.000Z:\n2',
  ].join('\n');
  f.pushSse('dispatch', {
    sessionId: sessionId1,
    turnId: 'turn-q',
    eventSeq: 1,
    deliveries: [{ id: 'd2', messageId: 'm2', text: formattedReply }],
  });

  const answer = await qPromise;
  assert.deepEqual(answer, { answers: [{ id: 'env', selected: ['production'] }] });
});

test('incoming human message cancels pending approval card and steers agent; EMPTY_RESPONSE after send_message ends cleanly', async t => {
  const f = await bridgeFixture(t);
  const mock = createMockHost();
  const host = new NiaTeamsHost(mock.ctx, { cwd: f.dir }, f.credentials);
  const sup = startSupervisor(f, host);
  t.after(() => sup.close());

  await until(() => f.sseClients.size === 1, 'SSE open');
  f.pushSse('dispatch', {
    sessionId: sessionId1,
    turnId: 'turn-card-steer',
    eventSeq: 0,
    deliveries: [{ id: 'd1', messageId: 'm1', text: 'Do work' }],
  });
  await until(() => mock.agents.has(sessionId1), 'agent ready');
  const agent = mock.agents.get(sessionId1);

  const approvalPromise = mock.waterfall(
    'approval/request',
    { agent, toolName: 'bash', callId: 'c-steer' },
    async () => 'unavailable',
  );
  await until(() => f.cardUpserts.length === 1, 'card upserted');

  // Human steers instead of clicking card
  f.pushSse('dispatch', {
    sessionId: sessionId1,
    turnId: 'turn-card-steer',
    eventSeq: 1,
    deliveries: [{ id: 'd2', messageId: 'm2', text: 'Skip bash, just reply' }],
  });
  assert.equal(await approvalPromise, 'cancelled');
  await until(() => f.cardCancels.length === 1, 'card withdrawn');
  await until(() => agent.steers.length === 1, 'agent steered');

  // Agent sends message via send_message then terminates with EMPTY_RESPONSE -> silentPostToolStop
  await mock
    .resolveTool(agent, 'send_message')
    .execute({ content: 'Done!' }, { agent, callId: 'send-1', signal: new AbortController().signal });
  mock.emit('session/event', agent.session, {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'error', error: { code: 'EMPTY_RESPONSE', message: 'empty' } } },
  });
  await until(() => f.events.some(e => e.type === 'idle'), 'idle');
  assert.equal(f.events.some(e => e.type === 'error'), false);
  assert.ok(f.events.some(e => e.type === 'turn_end' && e.stopReason === 'end_turn'));
});

test('steer, cancel, and child agent ownership work end-to-end', async t => {
  const f = await bridgeFixture(t);
  const mock = createMockHost();
  const host = new NiaTeamsHost(mock.ctx, { cwd: f.dir }, f.credentials);
  const sup = startSupervisor(f, host);
  t.after(() => sup.close());

  await until(() => f.sseClients.size === 1, 'SSE open');
  f.pushSse('dispatch', {
    sessionId: sessionId1,
    turnId: 'turn-steer',
    eventSeq: 0,
    deliveries: [{ id: 'd1', messageId: 'm1', text: 'Initial task' }],
  });
  await until(() => mock.agents.has(sessionId1), 'agent ready');
  const root = mock.agents.get(sessionId1);

  // Child agent owned by root can invoke platform tools, but child turn/end stays private
  const child = mock.addChild('child-agent-1', root);
  assert.equal(host.ownsAgent(child), true);
  await mock
    .resolveTool(child, 'chat_history')
    .execute({ limit: 5 }, { agent: child, callId: 'child-hist', signal: new AbortController().signal });
  assert.ok(f.toolCalls.some(c => c.name === 'chat_history' && c.toolCallId === 'child-hist'));

  mock.emit('session/event', child.session, {
    type: 'assistant/message',
    data: { turn: 1, message: { content: [{ type: 'text', text: 'child private output' }] } },
  });
  mock.emit('session/event', child.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  // Root turn must still be active and child text must not be emitted
  assert.equal(f.events.some(e => e.type === 'idle'), false);
  assert.equal(f.events.some(e => e.type === 'text_delta' && e.delta === 'child private output'), false);

  // Same-turn dispatch steers the active DSH agent
  f.pushSse('dispatch', {
    sessionId: sessionId1,
    turnId: 'turn-steer',
    eventSeq: 1,
    deliveries: [{ id: 'd2', messageId: 'm2', text: 'Change direction' }],
  });
  await until(() => root.steers.length === 1, 'agent steered');
  assert.equal(root.steers[0].content[0].text, 'Change direction');
  await until(() => f.events.some(e => e.type === 'interleave_start'), 'interleave_start emitted');

  // Pending question rejects with ASK_ABORTED when session is canceled
  const abortedQuestion = mock.waterfall(
    'user-questions/request',
    { agent: root, questions: [{ id: 'q', question: 'Confirm?' }] },
    async () => ({ answers: [] }),
  );
  await until(() => f.toolCalls.some(c => c.name === 'send_message'), 'question sent');

  f.pushSse('cancel', { sessionId: sessionId1, deliveryId: 'cancel-1', eventSeq: 2 });
  await assert.rejects(
    abortedQuestion,
    err => err instanceof UserQuestionError && err.code === 'ASK_ABORTED',
  );
  await until(() => root.cancels.length === 1, 'agent canceled');
  await until(() => f.events.some(e => e.type === 'turn_end' && e.stopReason === 'cancelled'), 'turn_end cancelled');
  await until(() => f.events.some(e => e.type === 'idle'), 'idle after cancel');
});

test('DSH 0.2.x without steer() queues same-turn message into a fresh turn after active turn ends', async t => {
  const f = await bridgeFixture(t);
  const mock = createMockHost({ disableSteer: true });
  const host = new NiaTeamsHost(mock.ctx, { cwd: f.dir }, f.credentials);
  const sup = startSupervisor(f, host);
  t.after(() => sup.close());

  await until(() => f.sseClients.size === 1, 'SSE open');
  f.pushSse('dispatch', {
    sessionId: sessionId1,
    turnId: 'turn-nosteer',
    eventSeq: 0,
    deliveries: [{ id: 'd1', messageId: 'm1', text: 'First prompt' }],
  });
  await until(() => mock.agents.has(sessionId1), 'agent ready');
  const agent = mock.agents.get(sessionId1);
  assert.equal(agent.follows.length, 1);

  // Mid-turn same-turn dispatch when steer() is absent
  f.pushSse('dispatch', {
    sessionId: sessionId1,
    turnId: 'turn-nosteer',
    eventSeq: 1,
    deliveries: [{ id: 'd2', messageId: 'm2', text: 'Second prompt' }],
  });

  // Finish first turn; second prompt must fall through and start a fresh turn via followup()
  mock.emit('session/event', agent.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await until(() => agent.follows.length === 2, 'second prompt delivered via followup');
  assert.equal(agent.follows[1].content[0].text, 'Second prompt');

  mock.emit('session/event', agent.session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
  await until(() => f.events.filter(e => e.type === 'idle').length === 2, 'two complete turns');
});

test('question_approval prefers Allow once over Allow for this session, and adapter.close() awaits card withdrawal', async t => {
  const f = await bridgeFixture(t);
  const mock = createMockHost();
  const host = new NiaTeamsHost(mock.ctx, { cwd: f.dir }, f.credentials);
  const sup = startSupervisor(f, host);
  t.after(() => sup.close());

  await until(() => f.sseClients.size === 1, 'SSE open');
  f.pushSse('dispatch', {
    sessionId: sessionId1,
    turnId: 'turn-qscope',
    eventSeq: 0,
    deliveries: [{ id: 'd1', messageId: 'm1', text: 'Ask approval' }],
  });
  await until(() => mock.agents.has(sessionId1), 'agent ready');
  const agent = mock.agents.get(sessionId1);

  // No explicit intent.approve -> must pick "Allow once" instead of "Allow for this session"
  const qPromise = mock.waterfall(
    'user-questions/request',
    {
      agent,
      intent: { kind: 'approval' },
      questions: [
        {
          id: 'q1',
          question: 'Run command?',
          options: [
            { label: 'Allow for this session' },
            { label: 'Allow once' },
            { label: 'Deny' },
          ],
        },
      ],
    },
    async () => ({ answers: [] }),
  );
  await until(() => f.cardUpserts.length === 1, 'card upserted');
  const card1 = f.cardUpserts[0];
  f.pushSse('card_action', {
    sessionId: sessionId1,
    cardId: card1.cardId,
    deliveryId: 'ca-1',
    decision: 'approved',
    _meta: { 'nia/confirmationToken': f.signCardConfirmation(card1) },
  });
  assert.deepEqual(await qPromise, { answers: [{ id: 'q1', selected: ['Allow once'] }] });

  // Open a second card and close host -> close() must await card withdrawal
  const pendingApproval = mock.waterfall(
    'approval/request',
    { agent, toolName: 'bash', callId: 'c-close' },
    async () => 'unavailable',
  );
  await until(() => f.cardUpserts.length === 2, 'second card upserted');
  await sup.close();
  assert.equal(await pendingApproval, 'cancelled');
  assert.ok(f.cardCancels.some(c => c.cardId === f.cardUpserts[1].cardId));
});

test('invalid approvalTimeoutMs throws RangeError and nia_search_tools discovers dynamically attached tools', async t => {
  const f = await bridgeFixture(t); // default contract has 0 deferred tools
  const mock = createMockHost();
  const badHost = new NiaTeamsHost(mock.ctx, { cwd: f.dir, approvalTimeoutMs: 0 }, f.credentials);
  assert.throws(
    () =>
      badHost.createAdapter({
        sessionId: sessionId1,
        baseUrl: f.url,
        tokenFile: f.tokenFile,
        contract: f.contract,
        uplink: { emit: () => 1, waitForAck: async () => {} },
      }),
    RangeError,
  );
  await badHost.close();

  const host = new NiaTeamsHost(mock.ctx, { cwd: f.dir }, f.credentials);
  const sup = startSupervisor(f, host);
  t.after(() => sup.close());

  await until(() => f.sseClients.size === 1, 'SSE open');
  f.pushSse('dispatch', {
    sessionId: sessionId1,
    turnId: 'turn-dyn',
    eventSeq: 0,
    deliveries: [{ id: 'd1', messageId: 'm1', text: 'Check dynamic tools' }],
  });
  await until(() => mock.agents.has(sessionId1), 'agent ready');
  const agent = mock.agents.get(sessionId1);

  // Even with 0 initial deferred tools, nia_search_tools and nia_call_tool are registered
  assert.equal(mock.agentTools.get(sessionId1).has('nia_search_tools'), true);
  assert.equal(mock.agentTools.get(sessionId1).has('nia_call_tool'), true);

  // Server dynamically attaches a deferred tool mid-session
  f.contract = {
    ...f.contract,
    tools: [
      ...f.contract.tools,
      {
        name: 'dynamic_device_ping',
        description: 'Ping newly attached device',
        inputSchema: { type: 'object', properties: {} },
        namespace: 'device',
        deferLoading: true,
      },
    ],
  };

  const foundRaw = await mock
    .resolveTool(agent, 'nia_search_tools')
    .execute({}, { agent, callId: 'dyn-search', signal: new AbortController().signal });
  const found = JSON.parse(foundRaw);
  assert.equal(found.length, 1);
  assert.equal(found[0].name, 'dynamic_device_ping');
});

test('per-agent agent.ctx.tools shadows global send_message, syncs dynamic tools, and releases disposers on close', async t => {
  const f = await bridgeFixture(t, {
    toolHandler: async call => ({ content: `nia:${call.name}:${call.arguments.content ?? ''}` }),
  });

  const globalSendCalls = [];
  const globalSendMessage = {
    name: 'send_message',
    description: 'DSH built-in @deepseek-ai/dsh-tool-subagent-control send_message',
    parameters: {
      type: 'object',
      properties: { agent_id: { type: 'string' }, message: { type: 'string' } },
      required: ['agent_id', 'message'],
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(args) {
      globalSendCalls.push(args);
      return 'global-subagent-send';
    },
  };

  const mock = createMockHost({ globalTools: [globalSendMessage] });
  const host = new NiaTeamsHost(mock.ctx, { cwd: f.dir }, f.credentials);
  const sup = startSupervisor(f, host);
  t.after(() => sup.close());

  await until(() => f.sseClients.size === 1, 'SSE open');
  f.pushSse('dispatch', {
    sessionId: sessionId1,
    turnId: 'turn-shadow',
    eventSeq: 0,
    deliveries: [{ id: 'd1', messageId: 'm1', text: 'Send to GroupChat' }],
  });

  await until(() => mock.agents.has(sessionId1), 'Nia agent created');
  const niaAgent = mock.agents.get(sessionId1);

  // Global send_message remains untouched for non-Nia DSH agents
  assert.equal(mock.globalTools.get('send_message'), globalSendMessage);
  const nonNiaAgent = { id: 'other-dsh-agent', session: { id: 'other-dsh-agent' } };
  const nonNiaRes = await mock
    .resolveTool(nonNiaAgent, 'send_message')
    .execute({ agent_id: 'sub-1', message: 'ping' }, { agent: nonNiaAgent, callId: 'g-1', signal: new AbortController().signal });
  assert.equal(nonNiaRes, 'global-subagent-send');
  assert.equal(globalSendCalls.length, 1);

  // Nia agent resolves its scoped send_message (shadowing global) and invokes /api/bridge/tool-call
  const niaSendTool = mock.resolveTool(niaAgent, 'send_message');
  assert.notEqual(niaSendTool, globalSendMessage);
  const niaRes = await niaSendTool.execute(
    { content: 'Hello Nia GroupChat' },
    { agent: niaAgent, callId: 'nia-send-1', signal: new AbortController().signal },
  );
  assert.equal(niaRes, 'nia:send_message:Hello Nia GroupChat');
  assert.equal(globalSendCalls.length, 1);
  assert.ok(
    f.toolCalls.some(
      c => c.sessionId === sessionId1 && c.name === 'send_message' && c.arguments.content === 'Hello Nia GroupChat',
    ),
  );

  // Dynamic catalog refresh adds new eager tool and removes dropped eager tool in this agent's scope
  f.contract = {
    ...f.contract,
    tools: [
      f.contract.tools[0], // keep send_message, drop chat_history
      {
        name: 'update_group_chat_title',
        description: 'Update GroupChat title',
        inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
        namespace: 'nia',
        deferLoading: false,
      },
    ],
  };
  await mock
    .resolveTool(niaAgent, 'nia_search_tools')
    .execute({}, { agent: niaAgent, callId: 'refresh-1', signal: new AbortController().signal });
  const scopedTools = mock.agentTools.get(sessionId1);
  assert.equal(scopedTools.has('send_message'), true);
  assert.equal(scopedTools.has('update_group_chat_title'), true);
  assert.equal(scopedTools.has('chat_history'), false);

  // Closing supervisor + host releases all per-agent tool & hook disposers while keeping global send_message intact
  await sup.close();
  assert.equal(scopedTools.size, 0);
  assert.equal(mock.agentHooks.get(sessionId1).get('system-prompt/assemble')?.length ?? 0, 0);
  assert.equal(mock.globalTools.get('send_message'), globalSendMessage);
  assert.equal(mock.warnings.length, 0);
});
