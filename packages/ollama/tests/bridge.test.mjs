import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { BridgeSupervisor, loadCredentials } from '@nia-teams/agent-bridge-core';
import { json, readJson, secondSession, server, session, sse, temp, waitFor } from '../../core/test/helpers.mjs';
import { createOllamaAdapter, extractDeliveryInput, OllamaClient } from '../dist/index.js';
import { mockOllama } from './mock-ollama.mjs';

const bin = fileURLToPath(new URL('../bin/nia-ollama.mjs', import.meta.url));
const exec = promisify(execFile);
const cli = async args => (await exec(process.execPath, [bin, ...args], { timeout: 15_000 })).stdout;

const teamId = '0123456789abcdef01234567';
const contractPrompt = 'Collaborate concisely in Nia Teams.';
const localSystem = 'Use short answers.';
const combinedSystem = `${contractPrompt}\n\n${localSystem}`;

async function setupBridge(t, opts = {}) {
  const dir = await temp(t);
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, 'test-token\n', { mode: 0o600 });
  const ollama = await mockOllama(t);

  const streams = [];
  const events = [];
  const toolCalls = [];
  const cursors = new Map();
  let toolError = null;

  const baseUrl = await server(t, async (req, res, url) => {
    if (req.headers.authorization !== 'Bearer test-token') {
      res.writeHead(401).end();
      return;
    }
    if (url.pathname === '/api/bridge/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': connected\n\n');
      streams.push(res);
      return;
    }
    if (url.pathname === '/api/bridge/contract') {
      const sid = url.searchParams.get('sessionId');
      const seq = cursors.get(sid) ?? 0;
      return json(res, {
        systemPrompt: contractPrompt,
        teamId,
        tools: [
          {
            name: 'send_message',
            description: 'Publish a message',
            inputSchema: { type: 'object', properties: { content: { type: 'string' } } },
            namespace: 'chat',
            deferLoading: false,
          },
        ],
        eventSeq: seq,
      });
    }
    if (url.pathname === '/api/bridge/events') {
      const body = await readJson(req);
      assert.equal(body.protocolVersion, 2);
      let cursor = cursors.get(body.sessionId) ?? 0;
      for (const ev of body.events) {
        assert.equal(ev.seq, ++cursor);
        events.push({ sessionId: body.sessionId, ...ev });
      }
      cursors.set(body.sessionId, cursor);
      return json(res, { ok: true, ackSeq: cursor });
    }
    if (url.pathname === '/api/bridge/tool-call') {
      const body = await readJson(req);
      toolCalls.push(body);
      if (toolError) {
        return json(res, { content: toolError, isError: true });
      }
      return json(res, { content: 'Message sent.' });
    }
    res.writeHead(404).end();
  });

  const conversations = opts.conversations ?? new Map();
  const errors = [];
  const supervisor = new BridgeSupervisor({
    baseUrl,
    tokenFile,
    idleMs: opts.idleMs ?? 60_000,
    onError: error => errors.push(error),
    createAdapter: adapterOptions =>
      createOllamaAdapter(adapterOptions, {
        client: new OllamaClient(ollama.url),
        system: opts.system ?? localSystem,
        credentials: { teamId, agentName: 'Helper', agentSlug: 'helper' },
        conversations,
        maxConversations: opts.maxConversations,
        onError: error => errors.push(error),
      }),
  });
  const running = supervisor.start();
  t.after(async () => {
    await supervisor.close();
    await running;
  });

  const stream = await waitFor(() => streams[0], 5000);

  async function dispatch(sid, deliveries, turnId = `turn-${randomUUID().slice(0, 8)}`) {
    const items = Array.isArray(deliveries)
      ? deliveries
      : [{ id: `del-${randomUUID().slice(0, 8)}`, text: deliveries, messageId: `msg-${randomUUID().slice(0, 8)}` }];
    stream.write(sse('dispatch', { sessionId: sid, turnId, deliveries: items }));
    await waitFor(() => events.some(e => e.sessionId === sid && e.turnId === turnId && e.type === 'idle'), 8000);
    return turnId;
  }

  return {
    dir,
    baseUrl,
    stream,
    ollama,
    events,
    toolCalls,
    errors,
    supervisor,
    dispatch,
    setToolError: msg => { toolError = msg; },
  };
}

test('HTTP/SSE v2 streams replies, maintains per-session context, handles slash commands, and isolates sessions', { timeout: 15_000 }, async t => {
  const { ollama, events, toolCalls, dispatch } = await setupBridge(t);

  const t1 = await dispatch(session, 'group secret');
  const t2 = await dispatch(secondSession, 'separate direct chat');
  await dispatch(session, 'follow-up');

  assert.deepEqual(ollama.chats[0].messages, [
    { role: 'system', content: combinedSystem },
    { role: 'user', content: 'group secret' },
  ]);
  assert.deepEqual(ollama.chats[1].messages.map(m => m.content), [combinedSystem, 'separate direct chat']);
  assert.deepEqual(ollama.chats[2].messages.map(m => m.content), [combinedSystem, 'group secret', '你好!', 'follow-up']);

  // Verify streaming text_delta + v2 assembled assistant/tool message events
  const t1Deltas = events.filter(e => e.turnId === t1 && e.type === 'text_delta').map(e => e.delta).join('');
  assert.equal(t1Deltas, '你好!');
  assert.ok(events.some(e => e.turnId === t1 && e.type === 'message' && e.message?.type === 'assistant'));
  assert.ok(events.some(e => e.turnId === t1 && e.type === 'message' && e.message?.type === 'tool'));
  assert.ok(events.some(e => e.turnId === t1 && e.type === 'turn_end' && e.stopReason === 'end_turn'));

  // Slash commands with <mention> and @AgentName prefixes
  await dispatch(session, `<mention userId="${teamId}" /> /models`);
  await dispatch(session, '@Helper /model gemma3:4b');
  await dispatch(session, 'new model');
  assert.equal(ollama.chats[3].model, 'gemma3:4b');
  assert.deepEqual(ollama.chats[3].messages.map(m => m.content), [combinedSystem, 'new model']);

  await dispatch(session, '/reset');
  await dispatch(session, 'after reset');
  assert.deepEqual(ollama.chats[4].messages.map(m => m.content), [combinedSystem, 'after reset']);

  // Direct session remains on qwen3 with its own history
  await dispatch(secondSession, 'direct follow-up');
  assert.equal(ollama.chats[5].model, 'qwen3');
  assert.deepEqual(ollama.chats[5].messages.map(m => m.content), [combinedSystem, 'separate direct chat', '你好!', 'direct follow-up']);

  assert.deepEqual(
    toolCalls.slice(0, 2).map(c => [c.sessionId, c.name, c.arguments.content]),
    [
      [session, 'send_message', '你好!'],
      [secondSession, 'send_message', '你好!'],
    ],
  );
  assert.match(toolCalls[3].arguments.content, /Available models/);
  assert.equal(toolCalls[0].turnId, t1);
  assert.equal(toolCalls[1].turnId, t2);
});

test('extracts trigger text, multiline content, and voice transcripts from formatted GroupChat deliveries', { timeout: 15_000 }, async t => {
  const { ollama, toolCalls, dispatch } = await setupBridge(t);

  const formattedVoice = [
    '# GroupChat: Engineering',
    'URL: https://nia-teams.com/group-chats/eng',
    `Members: Alice (u1), Helper (${teamId})`,
    '',
    'Alice (u1) [m-voice] 2026-12-23T12:00:00.000Z:',
    `<mention userId="${teamId}" />`,
    'Attachment: voice.m4a (audio/mp4, 1234 bytes) https://example.com/voice.m4a',
    'Transcript:   hello from voice  ',
    'Attachment: empty.m4a (audio/mp4, 100 bytes)',
    'Transcript:    ',
    'Attachment: raw.bin (application/octet-stream, 50 bytes)',
  ].join('\n');

  await dispatch(session, [{ id: 'd-voice', messageId: 'm-voice', text: formattedVoice }]);
  assert.equal(ollama.chats.length, 1);
  assert.deepEqual(ollama.chats[0].messages.at(-1), { role: 'user', content: 'hello from voice' });
  assert.equal(toolCalls[0].arguments.content, '你好!');

  const formattedCaptioned = [
    '# GroupChat: Engineering',
    'URL: https://nia-teams.com/group-chats/eng',
    `Members: Alice (u1), Helper (${teamId})`,
    '',
    'Alice (u1) [m-cap] 2026-12-23T12:01:00.000Z:',
    `<mention userId="${teamId}" /> typed caption`,
    'Attachment: a.m4a (audio/mp4, 10 bytes)',
    'Transcript: first',
    'Attachment: b.m4a (audio/mp4, 10 bytes)',
    'Transcript: second',
  ].join('\n');

  await dispatch(session, [{ id: 'd-cap', messageId: 'm-cap', text: formattedCaptioned }]);
  assert.equal(ollama.chats[1].messages.at(-1).content, 'typed caption\nfirst\nsecond');

  // Spoken /reset transcript must NOT execute as a slash command
  const spokenCommand = [
    '# GroupChat: Engineering',
    'URL: https://nia-teams.com/group-chats/eng',
    `Members: Alice (u1), Helper (${teamId})`,
    '',
    'Alice (u1) [m-spoken] 2026-12-23T12:02:00.000Z:',
    `<mention userId="${teamId}" />`,
    'Attachment: cmd.m4a (audio/mp4, 10 bytes)',
    'Transcript: /reset',
  ].join('\n');

  await dispatch(session, [{ id: 'd-spoken', messageId: 'm-spoken', text: spokenCommand }]);
  assert.equal(ollama.chats[2].messages.at(-1).content, '/reset');

  // Multiline user message with embedded blank lines preserved
  const multiline = 'line one\n\nline two';
  const formattedMultiline = [
    '# GroupChat: Engineering',
    'URL: https://nia-teams.com/group-chats/eng',
    `Members: Alice (u1), Helper (${teamId})`,
    '',
    'Alice (u1) [m-multi] 2026-12-23T12:03:00.000Z:',
    multiline,
  ].join('\n');
  assert.deepEqual(
    extractDeliveryInput({ id: 'd-multi', messageId: 'm-multi', text: formattedMultiline }, { teamId }),
    { text: multiline, commands: true },
  );

  // localPull prefix before # GroupChat: + multiline Transcript: lines
  const localPullMultilineTranscript = [
    'Wakeup prefix context',
    '',
    '# GroupChat: Engineering',
    'URL: https://nia-teams.com/group-chats/eng',
    `Members: Alice (u1), Helper (${teamId})`,
    '',
    'Alice (u1) [m-lp] 2026-12-23T12:04:00.000Z:',
    `<mention userId="${teamId}" />`,
    'Attachment: voice.m4a (audio/mp4, 1234 bytes)',
    'Local path: /tmp/voice.m4a',
    'Transcript: first spoken line',
    'second spoken line',
    'Attachment: note.m4a (audio/mp4, 200 bytes)',
    'Transcript: /reset',
    'still voice',
  ].join('\n');
  assert.deepEqual(
    extractDeliveryInput({ id: 'd-lp', messageId: 'm-lp', text: localPullMultilineTranscript }, { teamId }),
    { text: 'first spoken line\nsecond spoken line\n/reset\nstill voice', commands: false },
  );
});

test('deduplicates repeated delivery IDs within a batch and bounds conversation LRU cache', { timeout: 15_000 }, async t => {
  const conversations = new Map();
  const { ollama, dispatch } = await setupBridge(t, { conversations, maxConversations: 2 });

  // Duplicate delivery ID inside the same dispatch must only invoke Ollama once
  await dispatch(session, [
    { id: 'dup-1', text: 'only once', messageId: 'm-dup-1' },
    { id: 'dup-1', text: 'only once', messageId: 'm-dup-1' },
  ]);
  assert.equal(ollama.chats.length, 1);

  // LRU eviction when exceeding maxConversations = 2
  const s3 = 'd'.repeat(24);
  await dispatch(secondSession, 'second');
  await dispatch(s3, 'third');
  assert.equal(conversations.size, 2);
  assert.equal(conversations.has(session), false);
  assert.equal(conversations.has(secondSession), true);
  assert.equal(conversations.has(s3), true);
});

test('CLI rejects empty --config-dir and unknown per-subcommand flags', { timeout: 15_000 }, async () => {
  await assert.rejects(cli(['status', '--config-dir', '']), /--config-dir must not be empty/);
  await assert.rejects(cli(['status', '--model', 'qwen3']), /Unknown option/);
  await assert.rejects(cli(['check', '--daemon']), /Unknown option/);
  await assert.rejects(cli(['pair', '--model', 'qwen3']), /Unknown option/);
});

test('cancels in-flight generation, reports unreachable Ollama, and does not commit failed send_message turns', { timeout: 15_000 }, async t => {
  const { stream, ollama, events, toolCalls, dispatch, setToolError } = await setupBridge(t);

  let started = false;
  let closed = false;
  ollama.handleChat = (_body, res) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    res.write('{"done":false,"message":{"content":"unfinished"}}\n');
    res.once('close', () => { closed = true; });
    started = true;
    return true;
  };

  stream.write(sse('dispatch', {
    sessionId: session,
    turnId: 'turn-cancel',
    deliveries: [{ id: 'del-cancel', text: 'cancel me', messageId: 'msg-cancel' }],
  }));
  await waitFor(() => started, 5000);

  stream.write(sse('cancel', { sessionId: session, deliveryId: 'cancel-del-1' }));
  await waitFor(
    () => closed
      && events.some(e => e.type === 'ack' && e.deliveryId === 'cancel-del-1')
      && events.some(e => e.turnId === 'turn-cancel' && e.type === 'idle'),
    5000,
  );
  assert.ok(events.some(e => e.turnId === 'turn-cancel' && e.type === 'turn_end' && e.stopReason === 'cancelled'));
  assert.equal(toolCalls.length, 0);

  // Restore normal Ollama, simulate send_message tool error -> turn must not be committed to history
  ollama.handleChat = null;
  setToolError('rate limited');
  const errTurn = await dispatch(session, 'fail publish');
  assert.ok(events.some(e => e.turnId === errTurn && e.type === 'error' && /rate limited/.test(e.message)));
  assert.ok(events.some(e => e.turnId === errTurn && e.type === 'turn_end' && e.stopReason === 'error'));

  setToolError(null);
  await dispatch(session, 'fresh turn');
  assert.deepEqual(ollama.chats.at(-1).messages.map(m => m.content), [combinedSystem, 'fresh turn']);

  // Close Ollama -> reports error event without crashing the supervisor
  await ollama.close();
  const unreachableTurn = await dispatch(session, 'test reachability');
  assert.ok(events.some(e => e.turnId === unreachableTurn && e.type === 'error' && /Cannot reach Ollama/.test(e.message)));
});

test('keeps conversation history across idle worker eviction and isolates rotated sessions', { timeout: 15_000 }, async t => {
  const { ollama, supervisor, dispatch } = await setupBridge(t, { idleMs: 40 });
  await dispatch(session, 'remember me');
  await waitFor(() => supervisor.sessionIds.length === 0, 5000);

  await dispatch(session, 'still here');
  assert.deepEqual(ollama.chats[1].messages.map(m => m.content), [combinedSystem, 'remember me', '你好!', 'still here']);

  const rotated = 'c'.repeat(24);
  await dispatch(rotated, 'fresh session');
  assert.deepEqual(ollama.chats[2].messages.map(m => m.content), [combinedSystem, 'fresh session']);
});

test('CLI pair, status, connect, start, and stop work end-to-end over HTTP/SSE v2', { timeout: 20_000 }, async t => {
  const dir = await temp(t);
  const ollama = await mockOllama(t);
  const opts = [`--config-dir=${dir}`];

  let registration = null;
  const streams = [];
  const events = [];
  const toolCalls = [];
  let cursor = 0;

  const baseUrl = await server(t, async (req, res, url) => {
    if (url.pathname === '/api/agent-bridge/pairing/start') {
      registration = await readJson(req);
      return json(res, {
        pairingId: 'pair-1',
        pairingCode: 'ABCD-1234',
        verificationUrl: `${baseUrl}/pair/pair-1`,
      });
    }
    if (url.pathname === '/api/agent-bridge/pairing/status') {
      return json(res, { status: 'approved', teamId, approvedByUserId: 'user-1', pairingId: 'pair-1' });
    }
    if (url.pathname === '/api/agent-bridge/pairing/complete') {
      return json(res, {
        ok: true,
        teamId,
        agentSlug: 'helper',
        agentName: 'Helper',
        issuer: baseUrl,
        keyGeneration: 1,
      });
    }
    if (url.pathname === '/api/agent-bridge/challenge') {
      return json(res, {
        challengeId: 'ch-1',
        teamId,
        keyGeneration: 1,
        nonce: 'nonce-1',
        expiresInSeconds: 300,
      });
    }
    if (url.pathname === '/api/agent-bridge/connect/join-group') {
      const body = await readJson(req);
      assert.equal(body.teamId, teamId);
      assert.equal(typeof body.signature, 'string');
      return json(res, {
        ok: true,
        teamId,
        agentSlug: 'helper',
        agentName: 'Helper',
        userId: 'user-1',
        groupChatId: 'chat-1',
        groupChatTitle: 'Example chat',
        handoffUrl: `${baseUrl}/api/agent-bridge/handoff?code=fixture`,
      });
    }
    if (url.pathname === '/api/bridge/token') {
      return json(res, { token: 'cli-token', expiresAt: Date.now() + 3600_000 });
    }
    if (url.pathname === '/api/bridge/stream') {
      assert.equal(req.headers.authorization, 'Bearer cli-token');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': connected\n\n');
      streams.push(res);
      return;
    }
    if (url.pathname === '/api/bridge/contract') {
      return json(res, {
        systemPrompt: contractPrompt,
        teamId,
        tools: [{ name: 'send_message', description: 'Send', inputSchema: {}, namespace: 'chat', deferLoading: false }],
        eventSeq: cursor,
      });
    }
    if (url.pathname === '/api/bridge/events') {
      const body = await readJson(req);
      assert.equal(body.protocolVersion, 2);
      for (const ev of body.events) {
        assert.equal(ev.seq, ++cursor);
        events.push(ev);
      }
      return json(res, { ok: true, ackSeq: cursor });
    }
    if (url.pathname === '/api/bridge/tool-call') {
      const body = await readJson(req);
      toolCalls.push(body);
      return json(res, { content: 'ok' });
    }
    res.writeHead(404).end();
  });

  // pair
  const pairOut = await cli(['pair', ...opts, '--server', baseUrl, '--name', 'Example Ollama']);
  assert.match(pairOut, /Paired: Helper/);
  assert.equal(registration.clientName, 'Ollama');
  const creds = await loadCredentials(dir);
  assert.equal(creds.agentSlug, 'helper');

  // status (stopped)
  const stoppedStatus = await cli(['status', ...opts]);
  assert.match(stoppedStatus, /Stopped/);
  assert.match(stoppedStatus, /Agent: Helper \(@helper\)/);

  // connect --no-start (does not contact Ollama)
  const connectOut = await cli(['connect', ...opts, '--no-start', '--no-browser']);
  assert.match(connectOut, /GroupChat: Example chat/);
  assert.equal(ollama.tags, 0);

  // start (foreground child)
  const child = spawn(process.execPath, [bin, 'start', ...opts, '--host', ollama.url, '--model', 'gemma3:4b'], {
    stdio: 'ignore',
  });
  const exited = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await exited;
  });

  const down = await waitFor(() => streams[0], 8000);
  const runningStatus = await cli(['status', ...opts]);
  assert.match(runningStatus, new RegExp(`Running \\(PID ${child.pid}\\)`));

  down.write(sse('dispatch', {
    sessionId: session,
    turnId: 'turn-cli-1',
    deliveries: [{ id: 'del-cli-1', text: 'CLI daemon request', messageId: 'msg-cli-1' }],
  }));
  await waitFor(() => events.some(e => e.type === 'idle' && e.turnId === 'turn-cli-1'), 8000);

  assert.equal(ollama.chats[0].model, 'gemma3:4b');
  assert.deepEqual(ollama.chats[0].messages[0], { role: 'system', content: contractPrompt });
  assert.deepEqual(toolCalls.map(c => [c.name, c.arguments.content]), [['send_message', '你好!']]);

  // stop
  const stopOut = await cli(['stop', ...opts]);
  assert.match(stopOut, /Stopped daemon/);
  assert.deepEqual(await exited, [0, null]);

  // connect with daemon respawn + stop
  const connectDaemonOut = await cli(['connect', ...opts, '--host', ollama.url, '--model', 'gemma3:4b', '--no-browser']);
  assert.match(connectDaemonOut, /GroupChat: Example chat/);
  assert.match(connectDaemonOut, /Started daemon/);
  await waitFor(() => streams[1], 8000);
  const stopDaemonOut = await cli(['stop', ...opts]);
  assert.match(stopDaemonOut, /Stopped daemon/);
});
