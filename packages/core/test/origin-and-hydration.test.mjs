import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { BridgeHttp, BridgeSupervisor, SessionWorker, parseBridgeSse } from '../dist/index.js';
import { ChatStore } from '../dist/chat-store.js';
import { liveOriginSupported } from '../dist/workspace.js';
import { json, readJson, server, session, sse, temp, waitFor } from './helpers.mjs';

const groupChatId = '2'.repeat(24);
const groupChatMeta = {
  title: 'Engineering',
  url: 'https://nia-teams.example/c/' + groupChatId,
  members: [
    { id: 'u1', kind: 'human', name: 'Alice', orgName: 'Acme' },
    { id: 'a1', kind: 'agent', name: 'Helper' },
  ],
};
const storedMsg = (id, content, fields = {}) => ({
  id, kind: 'human', authorId: 'u1', authorName: 'Alice', content, createdAt: '2026-04-01T00:00:00.000Z', ...fields,
});

test('parseBridgeSse parses origin_request without clobbering command.type', async () => {
  const bytes = Buffer.from([
    'event: origin_request',
    'data: {"protocolVersion":3,"requestId":"r1",',
    'data: "type":"chat.list_messages","groupChatId":"' + groupChatId + '"}',
    '',
    'event: origin_request',
    'data: {"protocolVersion":3,"requestId":"r2","type":"workspace.stat","path":"README.md"}',
    '',
    'event: dispatch',
    'data: {"sessionId":"' + session + '","turnId":"t1","deliveries":[{"id":"d1","text":"hi"}]}',
    '',
    '',
  ].join('\r\n'));
  const stream = new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } });
  const frames = [];
  for await (const frame of parseBridgeSse(stream)) frames.push(frame);
  assert.deepEqual(frames, [
    { type: 'origin_request', command: { protocolVersion: 3, requestId: 'r1', type: 'chat.list_messages', groupChatId } },
    { type: 'origin_request', command: { protocolVersion: 3, requestId: 'r2', type: 'workspace.stat', path: 'README.md' } },
    { type: 'dispatch', sessionId: session, turnId: 't1', deliveries: [{ id: 'd1', text: 'hi' }] },
  ]);
});

test('BridgeHttp.postOriginResult retries once on 401 after token rotation and supports 200 and 204', async t => {
  const dir = await temp(t);
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, 'old-token', { mode: 0o600 });
  const seen = [];
  const baseUrl = await server(t, async (req, res, url) => {
    assert.equal(url.pathname, '/api/bridge/origin-result');
    const body = await readJson(req);
    seen.push({ auth: req.headers.authorization, body });
    if (seen.length === 1) {
      await writeFile(tokenFile, 'fresh-token', { mode: 0o600 });
      return json(res, { error: 'expired' }, 401);
    }
    if (seen.length === 2) return json(res, { ok: true }, 200);
    res.writeHead(204).end();
  });
  const http = new BridgeHttp({ baseUrl, tokenFile });
  await http.postOriginResult({ type: 'workspace.stat.result', protocolVersion: 3, requestId: 'r1', ok: true, isFile: true, size: 1, modifiedAt: 1 });
  await http.postOriginResult({ type: 'chat.list_messages.result', protocolVersion: 3, requestId: 'r2', ok: true, messages: [], hasMoreMessages: false, latestSeq: 0 });
  assert.deepEqual(seen.map(s => [s.auth, s.body.requestId]), [
    ['Bearer old-token', 'r1'],
    ['Bearer fresh-token', 'r1'],
    ['Bearer fresh-token', 'r2'],
  ]);
});

test('BridgeSupervisor capability negotiation: unscoped, scoped, and invalid chatStoreDir', async t => {
  const dir = await realpath(await temp(t));
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, 'bearer', { mode: 0o600 });
  const storeDir = join(dir, 'store');
  const regularFile = join(dir, 'not-a-dir');
  await writeFile(regularFile, 'nope', { mode: 0o600 });

  // Scoped rejects explicit chatStoreDir; unscoped rejects empty chatStoreDir
  assert.throws(() => new BridgeSupervisor({ baseUrl: 'http://127.0.0.1:1', tokenFile, sessionId: session, chatStoreDir: storeDir, createAdapter: () => assert.fail() }),
    /--chat-store-dir cannot be used with --session/);
  assert.throws(() => new BridgeSupervisor({ baseUrl: 'http://127.0.0.1:1', tokenFile, chatStoreDir: '  ', createAdapter: () => assert.fail() }),
    /--chat-store-dir requires a nonempty path/);

  const queries = [];
  const baseUrl = await server(t, (_req, res, url) => {
    queries.push(url.search);
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end();
  });

  // Invalid chatStoreDir fails start() before opening /api/bridge/stream
  const bad = new BridgeSupervisor({ baseUrl, tokenFile, chatStoreDir: regularFile, createAdapter: () => assert.fail() });
  await assert.rejects(bad.start(), /accessible, private directory/);
  assert.equal(queries.length, 0);

  // Scoped ignores NIA_CHAT_STORE_DIR and sends no capabilities
  const prevEnv = process.env.NIA_CHAT_STORE_DIR;
  process.env.NIA_CHAT_STORE_DIR = storeDir;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.NIA_CHAT_STORE_DIR;
    else process.env.NIA_CHAT_STORE_DIR = prevEnv;
  });

  const runOnce = async options => {
    const startLen = queries.length;
    const sup = new BridgeSupervisor({ baseUrl, tokenFile, reconnectMs: 5000, createAdapter: () => assert.fail(), ...options });
    const running = sup.start();
    try {
      await waitFor(() => queries.length > startLen, 5000);
      return queries[startLen];
    } finally { await sup.close(); await running; }
  };

  assert.equal(await runOnce({ sessionId: session }), `?sessionId=${session}`);
  assert.equal(await runOnce({}), liveOriginSupported ? '?capabilities=live-origin,external-chat-storage' : '?capabilities=external-chat-storage');

  delete process.env.NIA_CHAT_STORE_DIR;
  assert.equal(await runOnce({}), liveOriginSupported ? '?capabilities=live-origin' : '');
});

test('BridgeSupervisor + SessionWorker hydrates localPull with history, extraContext, questions, and local attachment paths', async t => {
  const dir = await realpath(await temp(t));
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, 'bearer', { mode: 0o600 });
  const storeDir = join(dir, 'chat-store');
  const workspaceDir = join(dir, 'workspace');
  await mkdir(workspaceDir);

  let stream;
  let voiceResponse;
  const originResults = [];
  const downloads = [];
  const errors = [];
  const baseUrl = await server(t, async (req, res, url) => {
    if (url.pathname === '/api/bridge/stream') {
      stream = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
      return;
    }
    if (url.pathname === '/api/bridge/origin-result') {
      originResults.push(await readJson(req));
      return json(res, { ok: true });
    }
    if (url.pathname === '/api/bridge/contract') {
      return json(res, { systemPrompt: '', tools: [], eventSeq: 0 });
    }
    if (url.pathname === '/api/bridge/events') {
      const body = await readJson(req);
      return json(res, { ok: true, ackSeq: body.events.at(-1).seq });
    }
    if (url.pathname === '/voice') {
      downloads.push('/voice');
      voiceResponse = res;
      res.write('audio-');
      return;
    }
    if (url.pathname === '/file') {
      downloads.push('/file');
      res.end('file-bytes');
      return;
    }
    if (url.pathname === '/broken') {
      downloads.push('/broken');
      res.writeHead(404).end();
      return;
    }
    res.writeHead(404).end();
  });

  const dispatched = [];
  const supervisor = new BridgeSupervisor({
    baseUrl, tokenFile, chatStoreDir: storeDir, cwd: workspaceDir,
    onError: error => errors.push(error.message),
    createAdapter: ({ uplink }) => ({
      async dispatch(command) {
        dispatched.push(command);
        for (const d of command.deliveries) {
          await uplink.waitForAck(uplink.emit('ack', { deliveryId: d.id }));
        }
      },
      cancel() {}, isActive: () => false, close() {},
    }),
  });
  const running = supervisor.start();
  try {
    await waitFor(() => stream, 5000);
    const sendOrigin = command => stream.write(sse('origin_request', { protocolVersion: 3, groupChatId, ...command }));
    const attachments = [
      { attachmentId: 'voice', name: 'voice.ogg', mimeType: 'audio/ogg', size: 10 },
      { attachmentId: 'doc', name: 'notes.txt', mimeType: 'text/plain', size: 10 },
      { attachmentId: 'missing', name: 'missing.txt', mimeType: 'text/plain', size: 9, downloadUrl: '/should-never-leak?ticket=secret' },
    ];
    sendOrigin({ requestId: 'a1', type: 'chat.append_message', message: storedMsg('m1', 'Excluded lower bound') });
    sendOrigin({ requestId: 'a2', type: 'chat.append_message', message: storedMsg('m2', 'Prior context') });
    sendOrigin({
      requestId: 'a3', type: 'chat.append_message',
      message: storedMsg('m3', 'Trigger with files', {
        replyToMessageId: 'm2',
        questions: ['Which file?', { question: 'When?' }],
        attachments,
      }),
      attachmentDownloads: [
        { attachmentId: 'voice', filename: 'voice.ogg', downloadUrl: '/voice' },
        { attachmentId: 'doc', filename: 'notes.txt', downloadUrl: '/file' },
        { attachmentId: 'missing', filename: 'missing.txt', downloadUrl: '/broken' },
      ],
    });
    sendOrigin({
      requestId: 'a4', type: 'chat.append_message',
      message: storedMsg('m4', 'Hidden outbound', { metadata: { presentation: 'remote-agent-outbound' } }),
    });
    sendOrigin({
      requestId: 'u1', type: 'chat.update_message', messageId: 'm3',
      patch: { 'attachments.0.transcript': 'Transcribed voice text.' },
    });

    await waitFor(() => originResults.some(r => r.requestId === 'u1') && voiceResponse, 5000);

    // Dispatch with localPull while /voice download is STILL in-flight!
    stream.write(sse('dispatch', {
      sessionId: session,
      eventSeq: 0,
      turnId: 'turn-1',
      deliveries: [{
        id: 'del-1',
        text: 'Server reminder prefix.',
        messageId: '',
        localPull: {
          groupChatId,
          afterSeq: 1,
          throughSeq: 4,
          reason: 'joined',
          groupChat: groupChatMeta,
          extraContext: 'Cross-chat note',
        },
      }],
    }));

    // Must wait for the in-flight voice download before calling adapter.dispatch
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(dispatched.length, 0);

    voiceResponse.end('data');
    await waitFor(() => dispatched.length === 1, 8000);

    const delivery = dispatched[0].deliveries[0];
    assert.equal(delivery.localPull, undefined, 'localPull must be stripped before adapter.dispatch');
    assert.equal(delivery.messageId, 'm3', 'empty messageId inferred from last visible message');
    assert.match(delivery.text, /^Server reminder prefix\.\n\n# GroupChat: Engineering/);
    assert.match(delivery.text, /Members: Alice \(u1\) \[Acme\], Helper \(a1\)/);
    assert.match(delivery.text, /You have joined this GroupChat\./);
    assert.match(delivery.text, /Prior context[\s\S]+Cross-chat note[\s\S]+Trigger with files/);
    assert.match(delivery.text, /replyToMessageId: m2/);
    assert.match(delivery.text, /Question: Which file\?[\s\S]+Question: \{"question":"When\?"\}/);
    assert.match(delivery.text, /Transcript: Transcribed voice text\./);
    assert.doesNotMatch(delivery.text, /Excluded lower bound|Hidden outbound|should-never-leak|ticket=secret/);

    const voicePath = join(storeDir, groupChatId, 'attachments', 'voice', 'voice.ogg');
    const docPath = join(storeDir, groupChatId, 'attachments', 'doc', 'notes.txt');
    assert.ok(delivery.text.includes(`Local path: ${voicePath}`));
    assert.ok(delivery.text.includes(`Local path: ${docPath}`));
    assert.equal(await readFile(voicePath, 'utf8'), 'audio-data');
    assert.equal(await readFile(docPath, 'utf8'), 'file-bytes');

    // Missing attachment degraded gracefully: kept name, omitted Local path, reported diagnostic error
    assert.match(delivery.text, /Attachment: missing\.txt \(text\/plain, 9 bytes\)/);
    assert.ok(!delivery.text.includes('missing.txt\nLocal path:'));
    assert.ok(errors.some(msg => msg.includes(`Chat attachment unavailable for wakeup: ${groupChatId}/missing`)));

    // Second dispatch: triggerOnly with explicit messageId and empty prefix
    stream.write(sse('dispatch', {
      sessionId: session,
      turnId: 'turn-2',
      deliveries: [{
        id: 'del-2',
        text: '',
        messageId: 'm2',
        localPull: { groupChatId, triggerOnly: true, reason: 'message', groupChat: groupChatMeta },
      }],
    }));
    await waitFor(() => dispatched.length === 2, 5000);
    const second = dispatched[1].deliveries[0];
    assert.equal(second.localPull, undefined);
    assert.match(second.text, /^# GroupChat: Engineering[\s\S]+Prior context/);
    assert.doesNotMatch(second.text, /Trigger with files/);
  } finally {
    voiceResponse?.end();
    await supervisor.close();
    await running;
  }
});

test('SessionWorker fails explicitly (no empty dispatch) when chatStore is missing or localPull is invalid', async t => {
  const dir = await realpath(await temp(t));
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, 'bearer', { mode: 0o600 });
  const storeDir = join(dir, 'store');
  const baseUrl = await server(t, async (req, res, url) => {
    if (url.pathname === '/api/bridge/contract') return json(res, { systemPrompt: '', tools: [], eventSeq: 0 });
    res.writeHead(404).end();
  });

  // 1. Missing chatStore -> rejects via onReplay, never calls createAdapter/dispatch
  const missingErrors = [];
  const workerNoStore = new SessionWorker({
    baseUrl, tokenFile, sessionId: session,
    createAdapter: () => assert.fail('adapter must not be created when localPull fails'),
  });
  t.after(() => workerNoStore.close());
  workerNoStore.receive({
    type: 'dispatch', sessionId: session, eventSeq: 0, turnId: 't1',
    deliveries: [{
      id: 'd1', text: '', messageId: 'm1',
      localPull: { groupChatId, throughSeq: 1, reason: 'message', groupChat: groupChatMeta },
    }],
  }, 0, error => missingErrors.push(error));
  await waitFor(() => missingErrors.length === 1, 5000);
  assert.match(missingErrors[0].message, /without an external ChatStore/);

  // 2. Malformed localPull variants -> reject via onReplay, never call createAdapter/dispatch
  const store = new ChatStore(storeDir, baseUrl, new AbortController().signal, () => {});
  await store.initialize();
  const invalidCases = [
    { name: 'missing throughSeq and triggerOnly', messageId: 'm1', localPull: { groupChatId, reason: 'message', groupChat: groupChatMeta } },
    { name: 'triggerOnly without messageId', messageId: undefined, localPull: { groupChatId, triggerOnly: true, reason: 'message', groupChat: groupChatMeta } },
    { name: 'triggerOnly with empty messageId', messageId: '', localPull: { groupChatId, triggerOnly: true, reason: 'message', groupChat: groupChatMeta } },
    { name: 'negative afterSeq', messageId: 'm1', localPull: { groupChatId, afterSeq: -1, throughSeq: 1, reason: 'message', groupChat: groupChatMeta } },
    { name: 'non-integer throughSeq', messageId: 'm1', localPull: { groupChatId, throughSeq: 1.5, reason: 'message', groupChat: groupChatMeta } },
    { name: 'null localPull', messageId: 'm1', localPull: null },
  ];
  for (const tc of invalidCases) {
    const errs = [];
    const worker = new SessionWorker({
      baseUrl, tokenFile, sessionId: session, chatStore: store,
      createAdapter: () => assert.fail(`adapter must not be created for ${tc.name}`),
    });
    worker.receive({
      type: 'dispatch', sessionId: session, eventSeq: 0, turnId: 't1',
      deliveries: [{ id: 'd1', text: '', messageId: tc.messageId, localPull: tc.localPull }],
    }, 0, error => errs.push(error));
    await waitFor(() => errs.length === 1, 5000);
    assert.match(errs[0].message, /Invalid Bridge localPull/, tc.name);
    await worker.close();
  }
});

test('SessionWorker cancels in-flight localPull attachment wait cleanly without dispatching', async t => {
  const dir = await realpath(await temp(t));
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, 'bearer', { mode: 0o600 });
  const storeDir = join(dir, 'store');
  let slowRes;
  const acks = [];
  const baseUrl = await server(t, async (req, res, url) => {
    if (url.pathname === '/slow') { slowRes = res; res.write('partial'); return; }
    if (url.pathname === '/api/bridge/contract') return json(res, { systemPrompt: '', tools: [], eventSeq: 0 });
    if (url.pathname === '/api/bridge/events') {
      const body = await readJson(req);
      acks.push(...body.events);
      return json(res, { ok: true, ackSeq: body.events.at(-1).seq });
    }
    res.writeHead(404).end();
  });
  const shutdown = new AbortController();
  t.after(() => { slowRes?.end(); shutdown.abort(); });
  const store = new ChatStore(storeDir, baseUrl, shutdown.signal, () => {});
  await store.initialize();
  await store.handle({
    type: 'chat.append_message', protocolVersion: 3, requestId: 'a1', groupChatId,
    message: storedMsg('m1', 'slow file', { attachments: [{ attachmentId: 'slow', name: 'slow.bin', mimeType: 'application/octet-stream', size: 10 }] }),
    attachmentDownloads: [{ attachmentId: 'slow', filename: 'slow.bin', downloadUrl: '/slow' }],
  }, shutdown.signal);
  await waitFor(() => slowRes, 5000);

  let dispatched = 0;
  const worker = new SessionWorker({
    baseUrl, tokenFile, sessionId: session, chatStore: store,
    createAdapter: () => ({ dispatch: async () => { dispatched++; }, cancel() {}, isActive: () => false, close() {} }),
  });
  t.after(() => worker.close());

  worker.receive({
    type: 'dispatch', sessionId: session, eventSeq: 0, turnId: 't1',
    deliveries: [{ id: 'd1', text: '', messageId: 'm1', localPull: { groupChatId, throughSeq: 1, reason: 'message', groupChat: groupChatMeta } }],
  }, 0, error => assert.fail(`unexpected replay error: ${error}`));

  await new Promise(resolve => setTimeout(resolve, 50));
  worker.receive({ type: 'cancel', sessionId: session, eventSeq: 0, deliveryId: 'cancel-1' }, 0, error => assert.fail(String(error)));
  await waitFor(() => acks.some(e => e.type === 'ack' && e.deliveryId === 'cancel-1'), 5000);
  slowRes.end('rest');
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(dispatched, 0);
});

test('BridgeSupervisor hydrates pre-existing 0.3.22 disk store end-to-end without migration', async t => {
  const dir = await realpath(await temp(t));
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, 'bearer', { mode: 0o600 });
  const storeDir = join(dir, 'legacy-0322-store');
  const chatDir = join(storeDir, groupChatId);
  const attDir = join(chatDir, 'attachments', 'att1');
  await mkdir(attDir, { recursive: true, mode: 0o700 });
  await chmod(storeDir, 0o700);
  await chmod(chatDir, 0o700);
  await chmod(join(chatDir, 'attachments'), 0o700);
  await chmod(attDir, 0o700);
  await writeFile(join(chatDir, 'messages.jsonl'), JSON.stringify({
    op: 'append', seq: 1,
    message: storedMsg('legacy-1', 'From 0.3.22 disk', {
      attachments: [{ attachmentId: 'att1', name: 'spec.md', mimeType: 'text/markdown', size: 12 }],
    }),
  }) + '\n', { mode: 0o600 });
  await writeFile(join(attDir, 'spec.md'), '# legacy doc', { mode: 0o600 });

  let stream;
  const dispatched = [];
  const baseUrl = await server(t, async (req, res, url) => {
    if (url.pathname === '/api/bridge/stream') {
      assert.equal(url.searchParams.get('capabilities'), liveOriginSupported ? 'live-origin,external-chat-storage' : 'external-chat-storage');
      stream = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
      return;
    }
    if (url.pathname === '/api/bridge/contract') return json(res, { systemPrompt: '', tools: [], eventSeq: 0 });
    if (url.pathname === '/api/bridge/events') {
      const body = await readJson(req);
      return json(res, { ok: true, ackSeq: body.events.at(-1).seq });
    }
    res.writeHead(404).end();
  });

  const supervisor = new BridgeSupervisor({
    baseUrl, tokenFile, chatStoreDir: storeDir, cwd: dir,
    createAdapter: ({ uplink }) => ({
      async dispatch(command) {
        dispatched.push(command);
        await uplink.waitForAck(uplink.emit('ack', { deliveryId: command.deliveries[0].id }));
      },
      cancel() {}, isActive: () => false, close() {},
    }),
  });
  const running = supervisor.start();
  try {
    await waitFor(() => stream, 5000);
    stream.write(sse('dispatch', {
      sessionId: session, eventSeq: 0, turnId: 'legacy-turn',
      deliveries: [{
        id: 'd-legacy', text: '', messageId: 'legacy-1',
        localPull: { groupChatId, afterSeq: 0, throughSeq: 1, reason: 'message', groupChat: groupChatMeta },
      }],
    }));
    await waitFor(() => dispatched.length === 1, 5000);
    const text = dispatched[0].deliveries[0].text;
    assert.match(text, /From 0\.3\.22 disk/);
    assert.ok(text.includes(`Local path: ${join(attDir, 'spec.md')}`));
  } finally {
    await supervisor.close();
    await running;
  }
});

test('BridgeSupervisor aborts in-flight origin_request and ChatStore downloads promptly on supersede', async t => {
  const dir = await realpath(await temp(t));
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, 'bearer', { mode: 0o600 });
  const workspaceDir = join(dir, 'workspace');
  await mkdir(workspaceDir);
  await writeFile(join(workspaceDir, 'data.txt'), 'hello');
  const storeDir = join(dir, 'store');

  let stream;
  let uploadRes;
  let uploadClosed = false;
  let hangRes;
  let hangClosed = false;
  const originResults = [];
  const errors = [];

  const baseUrl = await server(t, async (req, res, url) => {
    if (url.pathname === '/api/bridge/stream') {
      stream = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
      return;
    }
    if (url.pathname === '/api/bridge/origin-result') {
      originResults.push(await readJson(req));
      return json(res, { ok: true });
    }
    if (url.pathname === '/slow-upload') {
      uploadRes = res;
      req.on('close', () => { uploadClosed = true; });
      res.on('close', () => { uploadClosed = true; });
      for await (const _chunk of req) { /* drain upload body, then hold response */ }
      return;
    }
    if (url.pathname === '/hang-download') {
      hangRes = res;
      res.on('close', () => { hangClosed = true; });
      res.write('partial');
      return;
    }
    res.writeHead(404).end();
  });

  const supervisor = new BridgeSupervisor({
    baseUrl, tokenFile, cwd: workspaceDir, chatStoreDir: storeDir,
    onError: error => errors.push(error.message),
    createAdapter: () => assert.fail('unexpected adapter'),
  });
  const running = supervisor.start();
  try {
    await waitFor(() => stream, 5000);
    stream.write(sse('origin_request', {
      type: 'chat.append_message', protocolVersion: 3, requestId: 'append-1', groupChatId,
      message: storedMsg('m1', 'with hanging download'),
      attachmentDownloads: [{ attachmentId: 'hang', filename: 'hang.bin', downloadUrl: '/hang-download' }],
    }));
    await waitFor(() => originResults.some(r => r.requestId === 'append-1') && hangRes, 5000);

    if (liveOriginSupported) {
      stream.write(sse('origin_request', {
        type: 'workspace.read', protocolVersion: 3, requestId: 'read-1',
        path: 'data.txt', uploadUrl: '/slow-upload', maxBytes: 100,
      }));
      await waitFor(() => uploadRes, 5000);
    }

    const started = Date.now();
    stream.write(sse('supersede', {}));
    await running;
    const elapsedMs = Date.now() - started;
    assert.ok(elapsedMs < 3_000, `supersede took ${elapsedMs}ms (expected immediate abort)`);
    await waitFor(() => hangClosed && (!liveOriginSupported || uploadClosed), 3000);
    assert.equal(originResults.some(r => r.requestId === 'read-1'), false);
    assert.deepEqual(errors, []);
  } finally {
    uploadRes?.end();
    hangRes?.end();
    await supervisor.close();
  }
});

test('BridgeSupervisor aborts in-flight origin_request on SSE disconnect without spurious onError', { skip: !liveOriginSupported }, async t => {
  const dir = await realpath(await temp(t));
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, 'bearer', { mode: 0o600 });
  const workspaceDir = join(dir, 'workspace');
  await mkdir(workspaceDir);
  await writeFile(join(workspaceDir, 'data.txt'), 'hello');

  const streams = [];
  let uploadRes;
  let uploadClosed = false;
  const originResults = [];
  const errors = [];

  const baseUrl = await server(t, async (req, res, url) => {
    if (url.pathname === '/api/bridge/stream') {
      streams.push(res);
      res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
      return;
    }
    if (url.pathname === '/api/bridge/origin-result') {
      originResults.push(await readJson(req));
      return json(res, { ok: true });
    }
    if (url.pathname === '/slow-upload') {
      uploadRes = res;
      req.on('close', () => { uploadClosed = true; });
      res.on('close', () => { uploadClosed = true; });
      for await (const _chunk of req) { /* drain upload body, then hold response */ }
      return;
    }
    res.writeHead(404).end();
  });

  const supervisor = new BridgeSupervisor({
    baseUrl, tokenFile, cwd: workspaceDir, reconnectMs: 20,
    onError: error => errors.push(error.message),
    createAdapter: () => assert.fail('unexpected adapter'),
  });
  const running = supervisor.start();
  try {
    await waitFor(() => streams.length === 1, 5000);
    streams[0].write(sse('origin_request', {
      type: 'workspace.read', protocolVersion: 3, requestId: 'read-drop',
      path: 'data.txt', uploadUrl: '/slow-upload', maxBytes: 100,
    }));
    await waitFor(() => uploadRes, 5000);

    const droppedAt = Date.now();
    streams[0].end();
    await waitFor(() => uploadClosed && streams.length === 2, 3000);
    assert.ok(Date.now() - droppedAt < 3_000, 'in-flight upload should abort promptly on SSE drop');
    assert.deepEqual(originResults, []);
    assert.deepEqual(errors, []);
  } finally {
    uploadRes?.end();
    await supervisor.close();
    await running;
  }
});

test('BridgeSupervisor.close() resolves cleanly and idempotently after chatStore.initialize() fails', async t => {
  const dir = await realpath(await temp(t));
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, 'bearer', { mode: 0o600 });
  const regularFile = join(dir, 'not-a-dir');
  await writeFile(regularFile, 'nope', { mode: 0o600 });

  const supervisor = new BridgeSupervisor({
    baseUrl: 'http://127.0.0.1:1', tokenFile, chatStoreDir: regularFile,
    createAdapter: () => assert.fail('unexpected adapter'),
  });
  await assert.rejects(supervisor.start(), /accessible, private directory/);
  await supervisor.close();
  await supervisor.close();
});

test('throwing onError in origin_request failure path does not cause UnhandledPromiseRejection', async t => {
  const dir = await realpath(await temp(t));
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, 'bearer', { mode: 0o600 });
  const workspaceDir = join(dir, 'workspace');
  await mkdir(workspaceDir);

  let stream;
  let resultAttempts = 0;
  const baseUrl = await server(t, async (req, res, url) => {
    if (url.pathname === '/api/bridge/stream') {
      stream = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
      return;
    }
    if (url.pathname === '/api/bridge/origin-result') {
      resultAttempts++;
      await readJson(req);
      return json(res, { error: 'bad request' }, 400);
    }
    res.writeHead(404).end();
  });

  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  let onErrorCalls = 0;
  const supervisor = new BridgeSupervisor({
    baseUrl, tokenFile, cwd: workspaceDir,
    onError: () => { onErrorCalls++; throw new Error('onError threw'); },
    createAdapter: () => assert.fail('unexpected adapter'),
  });
  const running = supervisor.start();
  try {
    await waitFor(() => stream, 5000);
    stream.write(sse('origin_request', {
      type: 'workspace.stat', protocolVersion: 3, requestId: 'bad-post', path: 'missing.txt',
    }));
    await waitFor(() => resultAttempts === 1 && onErrorCalls === 1, 5000);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(unhandled, []);
  } finally {
    await supervisor.close();
    await running;
  }
  assert.deepEqual(unhandled, []);
});
