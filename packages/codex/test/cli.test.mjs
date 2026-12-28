import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { verify } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { challengeMessage, loadCredentials, registrationMessage } from '@nia-teams/agent-bridge-core';
import { json, readJson, server, session, secondSession, sse, temp, waitFor } from '../../core/test/helpers.mjs';

const cli = fileURLToPath(new URL('../bin/nia-codex.mjs', import.meta.url));
const mock = fileURLToPath(new URL('./mock-codex.mjs', import.meta.url));
const exec = promisify(execFile);
const timeout = { timeout: 20_000 };
const stream = (res, cursor = eventSeq) => { res.writeHead(200, { 'content-type': 'text/event-stream', 'x-bridge-event-seq': String(cursor) }); res.write(': connected\n\n'); };
const eventSeq = 10;
const tools = [
  { name: 'send_message', description: 'Send a chat message', inputSchema: { type: 'object' }, namespace: 'chat', deferLoading: false },
  { name: 'read_history', description: 'Read chat history', inputSchema: { type: 'object' }, namespace: 'chat', deferLoading: true },
];
const contract = { systemPrompt: '  Fictional contract instructions.\n\nKeep this whitespace.\n', tools, eventSeq };
async function fixture(t) {
  const dir = await temp(t);
  const home = join(dir, 'mock home');
  const cwd = join(dir, 'workspace');
  const state = join(dir, 'bridge-state');
  const tokenFile = join(dir, 'mock token');
  await Promise.all([mkdir(home), mkdir(cwd), writeFile(tokenFile, 'fixture-mounted\n')]);
  const logPath = join(dir, 'mock.jsonl');
  const env = { ...process.env, HOME: home, NIA_CODEX_CONFIG_DIR: state, NIA_CODEX_BIN: mock, NIA_NO_BROWSER: '1', MOCK_CODEX_LOG: logPath };
  delete env.CODEX_HOME;
  delete env.NIA_MCP_TOKEN_FILE;
  const run = (...args) => exec(process.execPath, [cli, ...args], { env, cwd, timeout: 12_000 });
  const log = async () => (await readFile(logPath, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; return ''; }))
    .trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  function start(...args) {
    const proc = spawn(process.execPath, [cli, 'start', '--foreground', ...args], { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    proc.stdout.on('data', data => { out += data; });
    proc.stderr.on('data', data => { out += data; });
    const exited = once(proc, 'exit');
    t.after(async () => { if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL'); await exited; });
    return { proc, exited, output: () => out };
  }
  return { dir, home, cwd, state, env, run, start, log, tokenFile };
}
const dispatch = (res, turnId, id, text, sessionId = session, type = 'dispatch') => res.write(sse(type,
  { sessionId, turnId, deliveries: [{ id, text, messageId: `msg-${id}` }] }));
const cancel = (res, deliveryId) => res.write(sse('cancel', { sessionId: session, deliveryId }));

async function host(t, authorization = 'Bearer fixture-mounted') {
  const events = [], calls = [], requests = [], streams = [];
  let expectedToken = authorization;
  let cursor = eventSeq;
  const url = await server(t, async (req, res, request) => {
    requests.push(request.pathname);
    assert.equal(req.headers.authorization, expectedToken);
    if (request.pathname === '/api/bridge/stream') {
      assert.equal(request.searchParams.get('sessionId'), session);
      stream(res, cursor); streams.push(res); return;
    }
    if (request.pathname === '/api/bridge/contract') {
      assert.equal(request.searchParams.get('sessionId'), session);
      return json(res, { ...contract, eventSeq: cursor });
    }
    const body = await readJson(req);
    assert.equal(body.sessionId, session);
    if (request.pathname === '/api/bridge/events') {
      for (const event of body.events) {
        assert.equal(event.seq, ++cursor);
        events.push(event);
      }
      return json(res, { ok: true, ackSeq: cursor });
    }
    if (request.pathname === '/api/bridge/tool-call') {
      assert.ok(events.some(e => e.type === 'turn_start' && e.turnId === body.turnId), 'MCP called after turn-start acknowledgement');
      calls.push(body);
      return json(res, { content: `ok:${body.name}` });
    }
    assert.fail(`Unexpected route ${request.pathname}`);
  });
  return { events, calls, requests, url, streams, token: value => { expectedToken = `Bearer ${value}`; },
    nextStream: async index => waitFor(() => streams[index], 5000) };
}

test('CLI shows usage and stopped state; rejects invalid flags and a non-session token file', timeout, async t => {
  const f = await fixture(t);
  const help = (await f.run('--help')).stdout;
  assert.match(help, /--dangerously-skip-permissions/);
  assert.doesNotMatch(help, /--ask-for-approval|--sandbox|--dangerously-bypass-approvals-and-sandbox/);
  assert.equal((await f.run('status')).stdout.trim(), 'Stopped');
  assert.equal((await f.run('stop')).stdout.trim(), 'Stopped');
  await assert.rejects(f.run('start', '--session', '../invalid'), /24-character hex/);
  await assert.rejects(f.run('start', '--token-file', 'fixture'), /requires a nonempty path and --session/);
  await assert.rejects(f.run('status', '--session', session), /Unknown option/);
  await assert.rejects(f.run('bogus'), /Unknown command/);
  for (const flag of ['--ask-for-approval', '-a', '--sandbox', '-s', '--dangerously-bypass-approvals-and-sandbox']) {
    await assert.rejects(f.run('start', flag), /Unknown option/);
  }
});

test('hosted CLI scopes SSE and MCP to the mounted token; streams, steers, cancels and resumes Codex', timeout, async t => {
  const f = await fixture(t);
  const h = await host(t);
  const args = ['--session', session.toUpperCase(), '--server', h.url, '--token-file', f.tokenFile, '--dangerously-skip-permissions'];
  const daemon = f.start(...args);
  const down = await h.nextStream(0);
  assert.equal((await f.run('status')).stdout.trim(), `Running (PID ${daemon.proc.pid})`);
  await assert.rejects(f.run('start', ...args), /already running/);
  // Feed a foreign session even though the stream itself is scoped.
  dispatch(down, 'wrong', 'd0', 'ignored', secondSession);
  // Core rereads the token for each HTTP request; Codex receives only its path.
  await writeFile(f.tokenFile, 'fixture-rotated\n');
  h.token('fixture-rotated');
  dispatch(down, 'turn1', 'd1', 'run tools');
  await waitFor(() => h.events.some(e => e.type === 'text_delta'), 5000);
  assert.deepEqual(h.calls.map(c => [c.name, c.turnId, c.arguments]), [
    ['send_message', 'turn1', { text: 'Hello from Codex' }], ['read_history', 'turn1', { limit: 2 }],
  ]);
  const initial = await f.log();
  const boot = initial[0];
  assert.equal(boot.home, f.home);
  assert.equal(boot.codexHome, join(f.home, '.codex'));
  assert.equal(boot.cwd, f.cwd);
  assert.equal(boot.environment.NIA_BRIDGE_TOKEN_FILE, f.tokenFile);
  assert.ok(!boot.config.includes('fixture-rotated'));
  const thread = initial.find(e => e.method === 'thread/start').params;
  assert.equal(thread.sandbox, 'danger-full-access');
  assert.equal(thread.approvalPolicy, 'never');
  assert.equal(thread.developerInstructions, contract.systemPrompt);
  assert.deepEqual(initial.find(l => l.mcp).mcp.list.tools.map(tool => tool.name), ['send_message', 'nia_search_tools', 'nia_call_tool']);
  assert.deepEqual(JSON.parse(initial.find(l => l.mcp).mcp.search.content[0].text).map(tool => tool.name), ['read_history']);
  assert.equal(initial.find(l => l.mcp).mcp.send.content[0].text, 'ok:send_message');
  assert.deepEqual(h.events.filter(e => e.type === 'text_delta').map(e => e.delta), ['Working']);
  assert.deepEqual(h.events.filter(e => e.type === 'thinking_delta').map(e => e.delta), ['Thinking summary']);
  assert.ok(h.events.some(e => e.type === 'tool_call_start' && e.name === 'send_message'));
  assert.ok(h.events.some(e => e.type === 'tool_call_end' && e.output?.includes('sent')));
  assert.deepEqual(h.events.filter(e => e.type === 'activity').map(e => [e.toolName, e.arguments]), [
    ['edit', { paths: ['src/index.ts', 'src/main.ts'], path: 'src/index.ts' }], ['read_history', { limit: 2 }],
  ]);
  assert.deepEqual(h.events.find(e => e.type === 'tool_call_start' && e.toolCallId === 'wrapper').input, { name: 'read_history', arguments: '{"limit":2}' });
  const billing = h.events.filter(e => e.type === 'usage');
  assert.equal(billing.length, 1);
  assert.deepEqual([billing[0].uncachedInput, billing[0].cachedRead, billing[0].output, billing[0].thought, billing[0].model], [12, 8, 4, 2, 'fixture-model']);
  dispatch(down, 'turn1', 'd1', 'replayed delivery');
  dispatch(down, 'turn1', 'd2', 'steer and finish', session, 'message');
  await waitFor(() => h.events.some(e => e.type === 'idle' && e.turnId === 'turn1'));
  assert.equal(h.events.filter(e => e.deliveryId === 'd1').length, 1);
  assert.equal(h.events.find(e => e.type === 'turn_end' && e.turnId === 'turn1').inputTokens, 20);
  assert.equal(h.events.filter(e => e.type === 'interleave_start').length, 1);
  assert.deepEqual((await f.log()).filter(e => e.method === 'turn/steer').map(e => e.params.input[0].text), ['steer and finish']);
  dispatch(down, 'turn2', 'd3', 'approval');
  await waitFor(async () => (await f.log()).some(e => e.id === 'permissions' && e.result));
  const approvals = (await f.log()).filter(e => e.result?.decision);
  assert.deepEqual(approvals.map(e => [e.id, e.result.decision]), [
    ['cmd', 'accept'], ['patch', 'accept'], ['stale', 'accept'], ['legacy', 'approved'], ['legacy-patch', 'approved'],
  ]);
  assert.deepEqual((await f.log()).find(e => e.id === 'permissions' && e.result).result, { permissions: { network: { enabled: true } }, scope: 'turn' });
  assert.equal(h.requests.includes('/api/bridge/cards/upsert'), false);
  cancel(down, 'cancel2');
  await waitFor(() => h.events.some(e => e.type === 'turn_end' && e.turnId === 'turn2' && e.stopReason === 'cancelled') && h.events.some(e => e.deliveryId === 'cancel2'));
  assert.ok((await f.log()).some(e => e.method === 'turn/interrupt' && e.params.turnId === 'native-2'));
  assert.equal((await f.run('stop')).stdout.trim(), `Stopped (PID ${daemon.proc.pid})`);
  assert.deepEqual(await daemon.exited, [0, null], daemon.output());
  assert.equal((await f.run('status')).stdout.trim(), 'Stopped');
  f.env.CODEX_HOME = join(f.dir, 'selected codex home');
  const resumed = f.start(...args);
  const next = await h.nextStream(1);
  dispatch(next, 'turn3', 'd4', 'finish');
  await waitFor(() => h.events.some(e => e.type === 'idle' && e.turnId === 'turn3'));
  const logs = await f.log();
  assert.equal(logs.filter(e => e.method === 'thread/start').length, 1);
  const resume = logs.find(e => e.method === 'thread/resume').params;
  assert.equal(resume.threadId, `codex-${session}`);
  assert.equal(resume.developerInstructions, contract.systemPrompt);
  assert.equal(resume.sandbox, 'danger-full-access');
  assert.equal(resume.approvalPolicy, 'never');
  assert.equal(logs.filter(e => e.process).at(-1).codexHome, f.env.CODEX_HOME);
  assert.ok(h.requests.every(route => !route.includes('challenge') && !route.endsWith('/token')));
  next.write(sse('supersede', { sessionId: session }));
  assert.deepEqual(await resumed.exited, [0, null], resumed.output());
});

test('default permissions auto-accept nia MCP elicitation by server name', timeout, async t => {
  const f = await fixture(t);
  const h = await host(t);
  const daemon = f.start('--session', session, '--server', h.url, '--token-file', f.tokenFile);
  const down = await h.nextStream(0);
  dispatch(down, 'turn1', 'd1', 'mcp elicitation');
  const initialReplies = await waitFor(async () => {
    const log = await f.log();
    const replies = log.filter(entry => typeof entry.id === 'string' && entry.id.startsWith('elicitation-') && !entry.method);
    return replies.length >= 5 && replies;
  }, 5000);
  const accept = { action: 'accept', content: {}, _meta: null };
  const decline = { action: 'decline', content: null, _meta: null };
  const expected = {
    'elicitation-active': accept,
    'elicitation-null': accept,
    'elicitation-third-party': decline,
    'elicitation-wrong-thread': accept,
    'elicitation-wrong-turn': accept,
  };
  assert.deepEqual(Object.fromEntries(initialReplies.filter(entry => entry.id in expected).map(entry => [entry.id, entry.result])), expected);
  const inactive = await waitFor(async () => (await f.log()).find(entry => entry.id === 'elicitation-inactive' && !entry.method));
  assert.deepEqual(inactive.result, accept);
  const thread = (await f.log()).find(entry => entry.method === 'thread/start').params;
  assert.equal(Object.hasOwn(thread, 'approvalPolicy'), false);
  assert.equal(Object.hasOwn(thread, 'sandbox'), false);
  assert.equal(thread.approvalsReviewer, 'user');
  assert.ok(h.calls.some(call => call.name === 'send_message' && call.turnId === 'turn1' && call.arguments.text === 'Hello from Codex'));
  down.write(sse('supersede', { sessionId: session }));
  assert.deepEqual(await daemon.exited, [0, null], daemon.output());
});

test('local pairing signs registration and refresh, stays stopped until start, and fails closed on approvals', timeout, async t => {
  const f = await fixture(t);
  const teamId = 'c'.repeat(24);
  const pairingId = 'fixture-pairing-id';
  const approvedBy = 'fictional-user';
  const challenge = { teamId, keyGeneration: 1, challengeId: 'fixture-challenge', nonce: 'fixture-nonce', expiresInSeconds: 300 };
  let enrollment;
  let down;
  let cursor = eventSeq;
  const events = [], routes = [];
  const url = await server(t, async (req, res, request) => {
    routes.push(request.pathname);
    switch (request.pathname) {
      case '/api/agent-bridge/pairing/start':
        enrollment = await readJson(req);
        assert.match(enrollment.clientName, /Codex/);
        assert.match(enrollment.avatar, /^data:image\/png;base64,/);
        return json(res, { pairingId, pairingCode: 'AB12CD34', verificationUrl: `${url}/bridge/agent-pair/AB12CD34` });
      case '/api/agent-bridge/pairing/status':
        assert.equal(request.searchParams.get('reference'), pairingId);
        return json(res, { state: 'approved', status: 'approved', teamId, approvedByUserId: approvedBy });
      case '/api/agent-bridge/pairing/complete': {
        const body = await readJson(req);
        assert.equal(body.pairingReference, pairingId);
        assert.ok(verify(null, registrationMessage(pairingId, teamId, enrollment.registrationNonce, approvedBy), enrollment.publicKey, Buffer.from(body.signature, 'base64')));
        return json(res, { ok: true, teamId, agentSlug: 'fixture', agentName: 'Fixture Agent', issuer: url, keyGeneration: 1 });
      }
      case '/api/agent-bridge/challenge':
        assert.equal((await readJson(req)).teamId, teamId);
        return json(res, challenge);
      case '/api/bridge/token': {
        const body = await readJson(req);
        assert.equal(body.challengeId, challenge.challengeId);
        assert.ok(verify(null, challengeMessage(challenge), enrollment.publicKey, Buffer.from(body.signature, 'base64')));
        return json(res, { token: 'fixture-paired-token', expiresAt: Date.now() + 300_000 });
      }
      case '/api/bridge/stream':
        assert.equal(req.headers.authorization, 'Bearer fixture-paired-token');
        assert.equal(request.searchParams.has('sessionId'), false);
        stream(res); down = res; return;
      case '/api/bridge/contract': return json(res, contract);
      case '/api/bridge/events': {
        assert.equal(req.headers.authorization, 'Bearer fixture-paired-token');
        const body = await readJson(req);
        for (const event of body.events) { assert.equal(event.seq, ++cursor); events.push(event); }
        return json(res, { ok: true, ackSeq: cursor });
      }
      default: assert.fail(`Unexpected route ${request.pathname}`);
    }
  });
  await f.run('pair', '--server', url);
  assert.equal((await loadCredentials(f.state)).teamId, teamId);
  assert.equal((await f.run('status')).stdout.trim(), 'Stopped');
  await assert.rejects(f.run('start', '--server', 'https://example.org'), /must match the saved pairing/);
  assert.ok(!routes.includes('/api/agent-bridge/challenge'));
  const daemon = f.start();
  await waitFor(() => down, 5000);
  dispatch(down, 'turn1', 'd1', 'approval');
  await waitFor(async () => (await f.log()).some(e => e.id === 'permissions' && e.result));
  const log = await f.log();
  const thread = log.find(e => e.method === 'thread/start').params;
  assert.equal(Object.hasOwn(thread, 'sandbox'), false);
  assert.equal(Object.hasOwn(thread, 'approvalPolicy'), false);
  down.write(sse('card_action', { sessionId: session, deliveryId: 'd2', cardId: 'unmatched', decision: 'approved' }));
  await waitFor(() => events.some(e => e.deliveryId === 'd2'));
  assert.deepEqual(log.filter(e => typeof e.result?.decision === 'string').map(e => e.result.decision), Array(3).fill('decline'));
  assert.ok(log.find(e => e.id === 'legacy' && e.result).result.decision.denied);
  assert.deepEqual(log.find(e => e.id === 'permissions' && e.result).result, { permissions: {}, scope: 'turn' });
  cancel(down, 'cancel');
  await waitFor(() => events.some(e => e.type === 'idle'));
  dispatch(down, 'local-auth', 'd3', 'auth');
  await waitFor(() => events.some(e => e.type === 'idle' && e.turnId === 'local-auth'));
  assert.equal(events.find(e => e.type === 'error' && e.turnId === 'local-auth').errorCode, 'auth_invalid');
  const localLog = await f.log();
  assert.deepEqual(localLog.filter(e => e.method === 'turn/start').map(e => e.params.input[0].text), ['approval', 'auth']);
  const resume = localLog.find(e => e.method === 'thread/resume').params;
  assert.equal(Object.hasOwn(resume, 'sandbox'), false);
  assert.equal(Object.hasOwn(resume, 'approvalPolicy'), false);
  assert.equal(routes.filter(route => route === '/api/agent-bridge/challenge').length, 1);
  assert.equal(routes.filter(route => route === '/api/bridge/token').length, 1);
  down.write(sse('supersede'));
  assert.deepEqual(await daemon.exited, [0, null], daemon.output());
});

test('hosted environment token, classified auth/rate errors and process failure without prompt replay', timeout, async t => {
  const f = await fixture(t);
  f.env.NIA_MCP_TOKEN_FILE = f.tokenFile;
  f.env.MOCK_EXIT_ON_CONTINUE = '1';
  const h = await host(t);
  const daemon = f.start('--session', session, '--server', h.url);
  const down = await h.nextStream(0);
  for (const [turnId, expected] of [['auth', 'auth_invalid'], ['rate', 'quota_exhausted']]) {
    dispatch(down, turnId, turnId, turnId);
    await waitFor(() => h.events.some(e => e.type === 'idle' && e.turnId === turnId));
    const problem = h.events.find(e => e.type === 'error' && e.turnId === turnId);
    assert.equal(problem.errorCode, expected);
    assert.ok(!problem.message.includes('fixture-sensitive'));
    assert.ok(h.events.some(e => e.type === 'turn_end' && e.stopReason === 'error' && e.turnId === turnId));
  }
  assert.equal((await f.log()).filter(e => e.process).length, 1, 'normal Codex errors do not restart the app-server');
  dispatch(down, 'exit', 'exit', 'exit');
  await waitFor(() => h.events.some(e => e.type === 'idle' && e.turnId === 'exit'));
  const exitProblem = h.events.find(e => e.type === 'error' && e.turnId === 'exit');
  assert.equal(exitProblem.errorCode, undefined);
  assert.ok(h.events.some(e => e.type === 'turn_end' && e.stopReason === 'error' && e.turnId === 'exit'));
  dispatch(down, 'exit', 'exit', 'exit');
  dispatch(down, 'next', 'new-delivery', 'finish');
  await waitFor(() => h.events.some(e => e.type === 'idle' && e.turnId === 'next'));
  const logs = await f.log();
  assert.equal(logs.filter(e => e.process).length, 3);
  const turnStarts = logs.filter(e => e.method === 'turn/start').map(e => e.params.input[0].text);
  assert.equal(turnStarts.length, 5);
  assert.deepEqual([turnStarts[0], turnStarts[1], turnStarts[2], turnStarts[4]], ['auth', 'rate', 'exit', 'finish']);
  assert.match(turnStarts[3], /^\[System\] Codex restarted/);
  assert.equal(h.events.filter(e => e.type === 'ack' && e.deliveryId === 'exit').length, 1);
  down.write(sse('supersede', { sessionId: session }));
  assert.deepEqual(await daemon.exited, [0, null], daemon.output());
});

test('cancelling while thread setup is pending retires the process before a prompt can be submitted', timeout, async t => {
  const f = await fixture(t);
  f.env.MOCK_DELAY_THREAD = '1';
  const h = await host(t);
  const daemon = f.start('--session', session, '--server', h.url, '--token-file', f.tokenFile);
  const down = await h.nextStream(0);
  dispatch(down, 'pending', 'd1', 'no prompt');
  await waitFor(async () => (await f.log()).some(e => e.method === 'thread/start'));
  cancel(down, 'cancel-pending');
  await waitFor(() => h.events.some(e => e.type === 'turn_end' && e.stopReason === 'cancelled'));
  assert.equal((await f.log()).some(e => e.method === 'turn/start'), false);
  assert.equal(h.events.some(e => e.deliveryId === 'd1'), false);
  down.write(sse('supersede', { sessionId: session }));
  assert.deepEqual(await daemon.exited, [0, null], daemon.output());
});


test('setup failures produce a terminal receipt without submitting a Codex prompt', timeout, async t => {
  const f = await fixture(t);
  f.env.MOCK_SETUP_FAILURE = '1';
  const h = await host(t);
  const daemon = f.start('--session', session, '--server', h.url, '--token-file', f.tokenFile);
  const down = await h.nextStream(0);
  dispatch(down, 'setup', 'd1', 'no prompt');
  await waitFor(() => h.events.some(e => e.type === 'idle' && e.turnId === 'setup'));
  assert.ok(h.events.some(e => e.type === 'ack' && e.deliveryId === 'd1'));
  assert.ok(h.events.some(e => e.type === 'error' && e.errorCode === 'auth_invalid'));
  assert.equal((await f.log()).some(e => e.method === 'turn/start'), false);
  down.write(sse('supersede', { sessionId: session }));
  assert.deepEqual(await daemon.exited, [0, null], daemon.output());
});

for (const scenario of ['v1', 'v2', 'failure', 'root-failure', 'cancel', 'close']) {
  test(`native Codex subagent ${scenario}: one card and isolated child transcript`, timeout, async t => {
    const f = await fixture(t);
    const h = await host(t);
    const daemon = f.start('--session', session, '--server', h.url, '--token-file', f.tokenFile);
    const down = await h.nextStream(0);
    dispatch(down, 'bridge-parent', 'd1', `subagent ${scenario}`);
    await waitFor(() => h.events.some(event => event.subagentToolCallId === 'spawn-child' && event.toolCallId === 'child-tool'));
    const starts = h.events.filter(event => event.type === 'tool_call_start' && event.name === 'subagent');
    assert.equal(starts.length, 1);
    const [card] = starts;
    assert.equal(card.toolCallId, 'spawn-child');
    assert.equal(card.subagentToolCallId, undefined);
    assert.deepEqual(card.input, scenario === 'v1'
      ? { task: 'Investigate the fixture', title: 'Codex subagent', mode: 'async' }
      : scenario === 'v2'
        ? { task: 'Investigate the fixture and report the results.', title: 'checker', mode: 'async' }
        : { task: 'checker', title: 'checker', mode: 'async' });
    if (scenario === 'close') {
      // Supersede must still stop promptly while a detached child is live.
      await waitFor(() => h.events.some(event => event.type === 'idle'));
      down.write(sse('supersede', { sessionId: session }));
      assert.deepEqual(await daemon.exited, [0, null], daemon.output());
      assert.equal((await f.run('status')).stdout.trim(), 'Stopped');
      return;
    }
    if (scenario === 'cancel') {
      await waitFor(() => h.events.some(event => event.type === 'idle'));
      cancel(down, 'cancel-child');
    }
    await waitFor(() => h.events.some(event => event.type === 'idle') &&
      h.events.some(event => event.type === 'turn_end' && event.subagentToolCallId === card.toolCallId));
    const childEvents = h.events.filter(event => event.subagentToolCallId === card.toolCallId);
    assert.ok(childEvents.every(event => event.turnId === 'bridge-parent'));
    assert.equal(childEvents[0].type, 'turn_start');
    assert.deepEqual(childEvents[0].deliveryIds, []);
    assert.equal(childEvents[0].model, 'child-model');
    assert.deepEqual(childEvents[0].meta, card.input);
    assert.ok(card.seq < childEvents[0].seq);
    for (const type of ['thinking_start', 'thinking_delta', 'thinking_end', 'tool_call_start', 'tool_call_end', 'turn_end']) {
      assert.equal(childEvents.filter(event => event.type === type).length, 1, type);
    }
    assert.equal(h.events.some(event => event.delta === 'Never forward'), false);
    const childEnd = childEvents.at(-1);
    const cardEnd = h.events.filter(event => event.type === 'tool_call_end' && event.toolCallId === card.toolCallId);
    assert.equal(cardEnd.length, 1);
    assert.equal(cardEnd[0].subagentToolCallId, undefined);
    const idle = h.events.find(event => event.type === 'idle');
    assert.ok(cardEnd[0].seq > childEnd.seq);
    assert.equal(cardEnd[0].seq < idle.seq, scenario === 'root-failure');
    assert.equal(childEnd.seq < idle.seq, scenario === 'root-failure');
    if (scenario === 'v1' || scenario === 'v2') {
      assert.equal(childEnd.stopReason, 'end_turn');
      assert.equal(cardEnd[0].output, 'Child report');
      assert.deepEqual(childEvents.filter(event => event.type === 'text_delta').map(event => event.delta), ['Child report']);
      const billing = childEvents.filter(event => event.type === 'usage');
      assert.equal(billing.length, 1);
      assert.equal(childEnd.inputTokens, 24);
      const rootBilling = h.events.find(e => e.type === 'usage' && !e.subagentToolCallId);
      assert.equal(rootBilling.model, 'fixture-model');
      assert.notEqual(rootBilling.requestId, billing[0].requestId);
      assert.equal(h.events.find(e => e.type === 'turn_end' && !e.subagentToolCallId).inputTokens, 24);
      assert.deepEqual([billing[0].model, billing[0].uncachedInput, billing[0].cachedRead, billing[0].output, billing[0].thought], ['child-model', 17, 7, 6, 2]);
    } else if (scenario === 'failure' || scenario === 'root-failure') {
      assert.equal(childEnd.stopReason, 'error');
      assert.equal(cardEnd[0].error, scenario === 'failure' ? 'Fixture child failed' : 'Codex subagent did not complete');
      assert.equal(childEvents.find(event => event.type === 'error').message, scenario === 'failure' ? 'Fixture child failed' : 'Codex subagent did not complete');
      assert.equal(h.events.find(event => event.type === 'turn_end' && !event.subagentToolCallId).stopReason, scenario === 'failure' ? 'end_turn' : 'error');
    } else {
      assert.equal(childEnd.stopReason, 'cancelled');
      assert.equal(cardEnd[0].error, 'Codex subagent cancelled');
      assert.ok((await f.log()).some(entry => entry.method === 'turn/interrupt' && entry.params.turnId === 'child-native'));
    }
    down.write(sse('supersede', { sessionId: session }));
    assert.deepEqual(await daemon.exited, [0, null], daemon.output());
  });
}

async function stopped(pid) {
  if (process.platform === 'linux') {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    // A sandbox PID 1 may not reap a dead grandchild immediately.
    return !stat || /\) Z /.test(stat);
  }
  try { process.kill(pid, 0); return false; }
  catch (error) { if (error.code === 'ESRCH') return true; throw error; }
}

test('crash reports failure, terminates descendants and resumes only on the next delivery', timeout, async t => {
  const f = await fixture(t);
  f.env.MOCK_RESUME_USAGE = '1';
  f.env.MOCK_EXIT_ON_CONTINUE = '1';
  const h = await host(t);
  const daemon = f.start('--session', session, '--server', h.url, '--token-file', f.tokenFile);
  const down = await h.nextStream(0);
  dispatch(down, 'crashed', 'initial', 'crash with usage');
  await waitFor(() => h.events.some(e => e.type === 'idle' && e.turnId === 'crashed'), 6000);
  const crashed = await f.log();
  assert.equal(crashed.filter(e => e.method === 'turn/start').length, 2);
  if (process.platform !== 'win32') await waitFor(() => stopped(crashed.find(e => e.descendant).descendant));
  assert.equal(h.events.filter(e => e.type === 'ack' && e.deliveryId === 'initial').length, 1);
  assert.equal(h.events.find(e => e.type === 'turn_end' && e.turnId === 'crashed').stopReason, 'error');
  assert.equal(h.events.find(e => e.type === 'turn_end' && e.turnId === 'crashed').inputTokens, 20);
  dispatch(down, 'next', 'new', 'resume usage');
  await waitFor(() => h.events.some(e => e.type === 'idle' && e.turnId === 'next'));
  const logs = await f.log();
  assert.ok(logs.some(e => e.method === 'thread/resume' && e.params.threadId === `codex-${session}`));
  const starts = logs.filter(e => e.method === 'turn/start').map(e => e.params.input[0].text);
  assert.equal(starts.length, 3);
  assert.deepEqual([starts[0], starts[2]], ['crash with usage', 'resume usage']);
  assert.match(starts[1], /^\[System\] Codex restarted/);
  assert.equal(h.events.find(e => e.type === 'turn_end' && e.turnId === 'next').stopReason, 'end_turn');
  assert.equal(h.events.find(e => e.type === 'turn_end' && e.turnId === 'next').inputTokens, 24);
  const bills = h.events.filter(e => e.type === 'usage');
  assert.equal(new Set(bills.map(e => e.requestId)).size, 2);
  assert.deepEqual(bills.map(e => [e.uncachedInput, e.cachedRead, e.output, e.thought, e.model]), [
    [12, 8, 4, 2, 'fixture-model'], [17, 7, 6, 2, 'fixture-model'],
  ]);
  down.write(sse('supersede', { sessionId: session }));
  assert.deepEqual(await daemon.exited, [0, null], daemon.output());
});

for (const action of ['cancel', 'close']) test(`${action} terminates the Codex app-server process group`, timeout, async t => {
  const f = await fixture(t);
  const h = await host(t);
  const daemon = f.start('--session', session, '--server', h.url, '--token-file', f.tokenFile);
  const down = await h.nextStream(0);
  dispatch(down, 'leave', 'leave', 'leave descendant');
  const child = await waitFor(async () => (await f.log()).find(e => e.descendant));
  if (action === 'cancel') {
    cancel(down, 'cancel');
    await waitFor(() => h.events.some(e => e.type === 'turn_end' && e.stopReason === 'cancelled'));
    assert.equal((await f.log()).filter(e => e.method === 'turn/start').length, 1);
    if (process.platform !== 'win32') await waitFor(() => stopped(child.descendant));
  }
  down.write(sse('supersede', { sessionId: session }));
  assert.deepEqual(await daemon.exited, [0, null], daemon.output());
  if (process.platform !== 'win32') await waitFor(() => stopped(child.descendant));
});

test('connect, pair, and start reject an older or unparseable Codex CLI before connecting', timeout, async t => {
  const f = await fixture(t);
  f.env.MOCK_CODEX_VERSION = 'codex-cli 0.166.9';
  await Promise.all(['connect', 'pair', 'start'].map(command =>
    assert.rejects(f.run(command), /Codex CLI >= 0\.167\.0 is required \(detected: 0\.166\.9\)/)));
  f.env.MOCK_CODEX_VERSION = 'codex CLI unavailable';
  await assert.rejects(f.run('connect'), /unparseable codex --version output/);
  f.env.MOCK_CODEX_VERSION = 'codex-cli 0.167.0-rc.1';
  await assert.rejects(f.run('start'), /detected: 0\.167\.0-rc\.1/);

  const { findSupportedCodex } = await import('../dist/version.js');
  const slow = join(f.dir, 'slow-codex.mjs');
  await writeFile(slow, 'setTimeout(() => console.log("codex-cli 0.167.0"), 5000);');
  await assert.rejects(
    findSupportedCodex(slow, 50),
    /Codex CLI >= 0\.167\.0 is required \(detected: codex --version failed \(timed out after 50ms\)\)/,
  );

  const failing = join(f.dir, 'failing-codex.mjs');
  await writeFile(failing, 'process.stderr.write("exec error\\n"); process.exit(3);');
  await assert.rejects(
    findSupportedCodex(failing),
    /Codex CLI >= 0\.167\.0 is required \(detected: codex --version failed \(code=3, stderr="exec error"\)\)/,
  );
});

test('start documents --chat-store-dir, enforces --session exclusion, and advertises external-chat-storage', timeout, async t => {
  const f = await fixture(t);
  const help = (await f.run('--help')).stdout;
  assert.match(help, /--chat-store-dir/);
  await assert.rejects(f.run('start', '--session', session, '--chat-store-dir', join(f.dir, 'store')), /--chat-store-dir cannot be used with --session/);
  await assert.rejects(f.run('start', '--chat-store-dir', ''), /--chat-store-dir requires a nonempty path/);

  // Scoped mode ignores NIA_CHAT_STORE_DIR and omits capabilities
  const scopedQueries = [];
  const scopedUrl = await server(t, (_req, res, request) => {
    if (request.pathname === '/api/bridge/stream') {
      scopedQueries.push(request.search);
      stream(res);
      res.write(sse('supersede', { sessionId: session }));
      return;
    }
    res.writeHead(404).end();
  });
  f.env.NIA_CHAT_STORE_DIR = join(f.dir, 'env-store');
  const scopedDaemon = f.start('--session', session, '--server', scopedUrl, '--token-file', f.tokenFile);
  assert.deepEqual(await scopedDaemon.exited, [0, null], scopedDaemon.output());
  assert.deepEqual(scopedQueries, [`?sessionId=${session}`]);

  // Unscoped paired mode advertises live-origin,external-chat-storage when --chat-store-dir is passed
  const { generateEd25519KeyPair, saveCredentials } = await import('@nia-teams/agent-bridge-core');
  const liveOriginSupported = ['linux', 'darwin', 'win32'].includes(process.platform);
  const keys = generateEd25519KeyPair();
  const unscopedQueries = [];
  const unscopedUrl = await server(t, async (req, res, request) => {
    if (request.pathname === '/api/agent-bridge/challenge') {
      return json(res, { teamId: session, keyGeneration: 1, challengeId: 'c1', nonce: 'n1', expiresInSeconds: 60 });
    }
    if (request.pathname === '/api/bridge/token') {
      return json(res, { token: 'paired-token', expiresAt: Date.now() + 300_000 });
    }
    if (request.pathname === '/api/bridge/stream') {
      unscopedQueries.push(request.searchParams.get('capabilities'));
      stream(res);
      res.write(sse('supersede'));
      return;
    }
    res.writeHead(404).end();
  });
  delete f.env.NIA_CHAT_STORE_DIR;
  await saveCredentials({
    ...keys, serverUrl: unscopedUrl, teamId: session, agentSlug: 'codex', agentName: 'Codex',
    issuer: unscopedUrl, keyGeneration: 1, hostLabel: 'host', pairedAt: new Date().toISOString(),
  }, f.state);
  const storeDir = join(f.dir, 'codex-chat-store');
  const unscopedDaemon = f.start('--chat-store-dir', storeDir);
  assert.deepEqual(await unscopedDaemon.exited, [0, null], unscopedDaemon.output());
  assert.deepEqual(unscopedQueries, [liveOriginSupported ? 'live-origin,live-origin-range,external-chat-storage,external-doc-store' : 'external-chat-storage,external-doc-store']);
});

test('start refreshes token on 401 in paired mode and exits cleanly on persistent 401 in scoped --token-file mode', timeout, async t => {
  const { generateEd25519KeyPair, saveCredentials } = await import('@nia-teams/agent-bridge-core');

  // Paired mode: 401 on stream triggers refresher.refresh() and recovers with the rotated token
  const pairedFixture = await fixture(t);
  let tokenCount = 0;
  const pairedAuths = [];
  const pairedUrl = await server(t, (req, res, request) => {
    if (request.pathname === '/api/agent-bridge/challenge') {
      return json(res, { teamId: session, keyGeneration: 1, challengeId: `c-${tokenCount + 1}`, nonce: `n-${tokenCount + 1}`, expiresInSeconds: 60 });
    }
    if (request.pathname === '/api/bridge/token') {
      return json(res, { token: `paired-${++tokenCount}`, expiresAt: Date.now() + 300_000 });
    }
    if (request.pathname === '/api/bridge/stream') {
      pairedAuths.push(req.headers.authorization);
      if (req.headers.authorization === 'Bearer paired-1') return res.writeHead(401).end();
      stream(res);
      res.write(sse('supersede'));
      return;
    }
    res.writeHead(404).end();
  });
  await saveCredentials({
    ...generateEd25519KeyPair(), serverUrl: pairedUrl, teamId: session, agentSlug: 'codex', agentName: 'Codex',
    issuer: pairedUrl, keyGeneration: 1, hostLabel: 'host', pairedAt: new Date().toISOString(),
  }, pairedFixture.state);
  const pairedDaemon = pairedFixture.start();
  assert.deepEqual(await pairedDaemon.exited, [0, null], pairedDaemon.output());
  assert.equal(tokenCount, 2);
  assert.deepEqual(pairedAuths, ['Bearer paired-1', 'Bearer paired-2']);

  // Scoped --token-file mode: persistent 401 retries once and exits cleanly without refreshing
  const scopedFixture = await fixture(t);
  const scopedAuths = [];
  const scopedUrl = await server(t, (req, res, request) => {
    assert.equal(request.pathname, '/api/bridge/stream');
    scopedAuths.push(req.headers.authorization);
    res.writeHead(401).end();
  });
  const scopedDaemon = scopedFixture.start('--session', session, '--server', scopedUrl, '--token-file', scopedFixture.tokenFile);
  const scopedClosed = once(scopedDaemon.proc, 'close');
  assert.deepEqual(await scopedClosed, [0, null], scopedDaemon.output());
  assert.deepEqual(scopedAuths, ['Bearer fixture-mounted', 'Bearer fixture-mounted']);
  assert.match(scopedDaemon.output(), /HTTP 401/);
});
