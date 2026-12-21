import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import fs, { appendFile, chmod, link, mkdir, readFile, readdir, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { BridgeSupervisor, normalizeChatStoreArgs, resolveChatStoreDir } from '../dist/index.js';
import { ChatStore } from '../dist/chat-store.js';
import { liveOriginSupported } from '../dist/workspace.js';
import { json, readJson, server, session, sse, temp, waitFor } from './helpers.mjs';

const groupChatId = '1'.repeat(24);
let counter = 0;

async function setup(t, { env = false, enabled = true, onError } = {}) {
  const root = await realpath(await temp(t));
  const tokenFile = join(root, 'token');
  await writeFile(tokenFile, 'bearer-token', { mode: 0o600 });
  const cwd = join(root, 'workspace');
  await mkdir(cwd, { mode: 0o700 });
  const dir = join(cwd, 'private-chat-store');
  const log = join(dir, groupChatId, 'messages.jsonl');
  if (env) {
    const previous = process.env.NIA_CHAT_STORE_DIR;
    process.env.NIA_CHAT_STORE_DIR = dir;
    t.after(() => {
      if (previous === undefined) delete process.env.NIA_CHAT_STORE_DIR;
      else process.env.NIA_CHAT_STORE_DIR = previous;
    });
  }
  const results = [];
  const streamQueries = [];
  let stream;
  let handleHttp;
  const baseUrl = await server(t, async (req, res, url) => {
    if (url.pathname === '/api/bridge/stream') {
      streamQueries.push(url.searchParams.get('capabilities'));
      stream = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
      return;
    }
    if (url.pathname === '/api/bridge/origin-result') {
      const body = await readJson(req);
      results.push(body);
      return json(res, { ok: true });
    }
    if (handleHttp && await handleHttp(req, res, url)) return;
    res.writeHead(404).end();
  });

  const supervisors = [];
  t.after(async () => {
    for (const s of supervisors) await s.close();
  });
  const start = async () => {
    stream = undefined;
    const supervisor = new BridgeSupervisor({
      baseUrl,
      tokenFile,
      cwd,
      ...(enabled && !env ? { chatStoreDir: dir } : {}),
      onError,
      createAdapter: () => assert.fail('unexpected adapter creation'),
    });
    supervisors.push(supervisor);
    void supervisor.start();
    await waitFor(() => stream);
    return supervisor;
  };
  const send = (type, fields = {}) => {
    const requestId = `req-${++counter}`;
    const command = type.startsWith('chat.')
      ? { type, protocolVersion: 3, requestId, groupChatId, ...fields }
      : { type, protocolVersion: 3, requestId, ...fields };
    stream.write(sse('origin_request', command));
    return requestId;
  };
  const result = id => results.find(frame => frame.requestId === id);
  const req = async (name, fields = {}) => {
    const id = send(`chat.${name}`, fields);
    await waitFor(() => result(id), 5000);
    const { type, protocolVersion, requestId, ...payload } = result(id);
    assert.deepEqual({ type, protocolVersion, requestId }, { type: `chat.${name}.result`, protocolVersion: 3, requestId: id });
    return payload;
  };
  const supervisor = await start();
  return {
    root, cwd, dir, log, baseUrl, tokenFile, supervisor, start, send, req, result, results, streamQueries,
    setHandleHttp: fn => { handleHttp = fn; },
  };
}

const failure = errorCode => ({ ok: false, errorCode });
const storedMsg = (id, content, fields = {}) => ({
  id, kind: 'human', authorId: 'u1', authorName: 'Alex', content, createdAt: '2026-04-01T00:00:00.000Z', ...fields,
});

test('chat storage is opt-in; environment and CLI helpers enable and normalize it', async t => {
  const disabled = await setup(t, { enabled: false });
  assert.deepEqual(disabled.streamQueries, [liveOriginSupported ? 'live-origin,live-origin-range' : null]);
  await assert.rejects(stat(disabled.dir), { code: 'ENOENT' });

  const enabled = await setup(t, { env: true });
  assert.deepEqual(enabled.streamQueries, [liveOriginSupported ? 'live-origin,live-origin-range,external-chat-storage,external-doc-store' : 'external-chat-storage,external-doc-store']);
  assert.deepEqual(await enabled.req('list_messages'), { ok: true, messages: [], hasMoreMessages: false, latestSeq: 0 });
  if (process.getuid) {
    assert.equal((await stat(enabled.dir)).mode & 0o777, 0o700);
    assert.equal((await stat(join(enabled.dir, groupChatId))).mode & 0o777, 0o700);
    assert.equal((await stat(enabled.log)).mode & 0o777, 0o600);
  }
  assert.equal(resolveChatStoreDir(undefined, true, '/ignored/by/scoped'), undefined);
  assert.throws(() => resolveChatStoreDir('/some/dir', true), /cannot be used with --session/);
  assert.throws(() => resolveChatStoreDir('   ', false), /nonempty path/);
  assert.equal(resolveChatStoreDir(undefined, false, '   '), undefined);
  assert.equal(resolveChatStoreDir(undefined, false, '  /tmp/trimmed-env-store  '), resolve('/tmp/trimmed-env-store'));
  assert.equal(resolveChatStoreDir('  /tmp/trimmed-explicit-store  ', false), resolve('/tmp/trimmed-explicit-store'));
  assert.deepEqual(normalizeChatStoreArgs(['--chat-store-dir', './rel', '--foreground'], '/abs/store'),
    ['--chat-store-dir', '/abs/store', '--foreground']);
  assert.deepEqual(normalizeChatStoreArgs(['--chat-store-dir=./rel'], '/abs/store'),
    ['--chat-store-dir=/abs/store']);
  assert.deepEqual(normalizeChatStoreArgs(['--foreground'], '/abs/store'),
    ['--foreground', '--chat-store-dir', '/abs/store']);
  assert.deepEqual(normalizeChatStoreArgs(['--chat-store-dir', './a', '--chat-store-dir=./b', '--foreground'], '/abs/store'),
    ['--chat-store-dir', '/abs/store', '--foreground']);
  assert.deepEqual(normalizeChatStoreArgs(['--chat-store-dir=./a', '--chat-store-dir', './b', '--foreground'], '/abs/store'),
    ['--chat-store-dir=/abs/store', '--foreground']);
  assert.deepEqual(normalizeChatStoreArgs(['--foreground', '--', '--chat-store-dir', 'literal'], '/abs/store'),
    ['--foreground', '--chat-store-dir', '/abs/store', '--', '--chat-store-dir', 'literal']);
});

test('NIA_CHAT_STORE_DIR with surrounding whitespace resolves identically in resolveChatStoreDir and BridgeSupervisor', async t => {
  const root = await realpath(await temp(t));
  const tokenFile = join(root, 'token');
  await writeFile(tokenFile, 'bearer-token', { mode: 0o600 });
  const targetDir = join(root, 'trimmed-store');
  const paddedEnv = `  ${targetDir}  `;
  assert.equal(resolveChatStoreDir(undefined, false, paddedEnv), targetDir);

  const prev = process.env.NIA_CHAT_STORE_DIR;
  process.env.NIA_CHAT_STORE_DIR = paddedEnv;
  t.after(() => {
    if (prev === undefined) delete process.env.NIA_CHAT_STORE_DIR;
    else process.env.NIA_CHAT_STORE_DIR = prev;
  });

  let stream;
  const baseUrl = await server(t, (_req, res, url) => {
    if (url.pathname === '/api/bridge/stream') {
      stream = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
      return;
    }
    res.writeHead(404).end();
  });
  const supervisor = new BridgeSupervisor({
    baseUrl, tokenFile,
    createAdapter: () => assert.fail('unexpected adapter'),
  });
  const running = supervisor.start();
  try {
    await waitFor(() => stream, 5000);
    assert.equal((await stat(targetDir)).isDirectory(), true);
  } finally {
    await supervisor.close();
    await running;
  }
});

test('100% compatible with pre-existing 0.3.22 on-disk store (messages.jsonl append+patch + attachments)', async t => {
  const root = await realpath(await temp(t));
  const storeDir = join(root, 'chat-store-0322');
  const chatDir = join(storeDir, groupChatId);
  const attachDir = join(chatDir, 'attachments', 'sha256_deadbeef01');
  await mkdir(attachDir, { recursive: true, mode: 0o700 });
  await chmod(storeDir, 0o700);
  await chmod(chatDir, 0o700);
  await chmod(join(chatDir, 'attachments'), 0o700);
  await chmod(attachDir, 0o700);

  // Write exact 0.3.22 JSONL format (append + patch + hidden outbound + second append)
  const lines = [
    JSON.stringify({
      op: 'append', seq: 1,
      message: {
        id: 'msg-1', seq: 1, publishKey: 'pk-1', kind: 'human', authorId: 'user-1', authorName: 'Alice',
        content: 'Initial voice note', createdAt: '2026-04-01T10:00:00.000Z',
        attachments: [{ attachmentId: 'sha256_deadbeef01', name: 'memo.ogg', mimeType: 'audio/ogg', size: 11 }],
      },
    }),
    JSON.stringify({
      op: 'patch', id: 'msg-1',
      patch: { 'attachments.0.transcript': 'Zero migration transcript' },
      updatedAt: '2026-04-01T10:00:05.000Z',
    }),
    JSON.stringify({
      op: 'append', seq: 2,
      message: {
        id: 'msg-hidden', seq: 2, kind: 'agent', authorName: 'Remote', content: 'hidden',
        createdAt: '2026-04-01T10:01:00.000Z', metadata: { presentation: 'remote-agent-outbound' },
      },
    }),
    JSON.stringify({
      op: 'append', seq: 3,
      message: {
        id: 'msg-3', seq: 3, kind: 'human', authorId: 'user-2', authorName: 'Bob',
        replyToMessageId: 'msg-1', content: 'Follow up', createdAt: '2026-04-01T10:02:00.000Z',
      },
    }),
  ].join('\n') + '\n';
  await writeFile(join(chatDir, 'messages.jsonl'), lines, { mode: 0o600 });
  await writeFile(join(attachDir, 'memo.ogg'), 'audio-bytes', { mode: 0o600 });

  const uploads = [];
  const baseUrl = await server(t, async (req, res, url) => {
    if (url.pathname === '/upload') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      uploads.push({ body: Buffer.concat(chunks).toString('utf8'), headers: req.headers });
      res.writeHead(204).end();
      return;
    }
    res.writeHead(404).end();
  });

  const controller = new AbortController();
  const store = new ChatStore(storeDir, baseUrl, controller.signal, assert.fail);
  await store.initialize();

  const list = await store.handle({ type: 'chat.list_messages', protocolVersion: 3, requestId: 'r1', groupChatId }, controller.signal);
  assert.equal(list.ok, true);
  assert.equal(list.latestSeq, 3);
  assert.equal(list.messages.length, 3);
  assert.equal(list.messages[0].attachments[0].transcript, 'Zero migration transcript');

  // publishKey replay against 0.3.22 record
  const replay = await store.handle({
    type: 'chat.append_message', protocolVersion: 3, requestId: 'r2', groupChatId,
    publishKey: 'pk-1', message: { id: 'new-msg-ignored' },
  }, controller.signal);
  assert.equal(replay.ok, true);
  assert.equal(replay.status, 'replay');
  assert.equal(replay.seq, 1);
  assert.equal(replay.message.id, 'msg-1');

  // New append continues at seq 4
  const appended = await store.handle({
    type: 'chat.append_message', protocolVersion: 3, requestId: 'r3', groupChatId,
    message: storedMsg('msg-4', 'Fourth message'),
  }, controller.signal);
  assert.equal(appended.ok, true);
  assert.equal(appended.status, 'appended');
  assert.equal(appended.seq, 4);

  // wakeupMessages skips remote-agent-outbound
  const wakeup = await store.wakeupMessages(groupChatId, { afterSeq: 0, throughSeq: 4, limit: 21 });
  assert.deepEqual(wakeup.map(m => m.id), ['msg-1', 'msg-3', 'msg-4']);

  // localAttachment & chat.read_attachment read 0.3.22 attachment directly
  const localPath = await store.localAttachment(groupChatId, 'sha256_deadbeef01', 'memo.ogg', controller.signal);
  assert.equal(localPath, join(attachDir, 'memo.ogg'));

  const readRes = await store.handle({
    type: 'chat.read_attachment', protocolVersion: 3, requestId: 'r4', groupChatId,
    attachmentId: 'sha256_deadbeef01', uploadUrl: '/upload?ticket=ok', maxBytes: 100,
  }, controller.signal);
  assert.equal(readRes, undefined);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].body, 'audio-bytes');
  assert.equal(uploads[0].headers['x-nia-file-size'], '11');
});

test('appends serialize by chat, deduplicate atomically and survive host restart', async t => {
  const { req, log, supervisor, start } = await setup(t);
  const sameKey = await Promise.all(Array.from({ length: 12 }, (_, n) => req('append_message', {
    publishKey: 'request', message: { id: `message-${n}`, content: '你好 🎉', seq: 99 },
  })));
  const original = sameKey.find(item => item.status === 'appended');
  assert.ok(original);
  assert.equal(sameKey.filter(item => item.status === 'appended').length, 1);
  assert.ok(sameKey.every(item => item.seq === 1));
  assert.ok(sameKey.every(item => item.message.id === original.message.id));
  assert.deepEqual(await req('get_message', { publishKey: 'request' }), { ok: true, message: original.message });
  assert.deepEqual(await req('get_message', { publishKey: 'request', messageId: 'other' }), { ok: true, message: null });
  assert.deepEqual(await req('get_message', {}), failure('invalid_request'));
  assert.deepEqual(await req('append_message', { message: original.message }), failure('conflict'));
  const parallel = await Promise.all(Array.from({ length: 10 }, (_, n) => req('append_message', { message: { id: `different-${n}` } })));
  assert.deepEqual(parallel.map(item => item.seq).sort((a, b) => a - b), [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  const raw = (await readFile(log, 'utf8')).trimEnd().split('\n').map(JSON.parse);
  assert.deepEqual(raw[0], { op: 'append', seq: 1, message: original.message });
  assert.deepEqual(raw.map(row => row.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);

  await supervisor.close();
  await start();
  const replay = await req('append_message', { publishKey: 'request', message: { id: 'new-id' } });
  assert.deepEqual(replay, { ...original, status: 'replay' });
  assert.equal((await req('append_message', { message: { id: 'new-id' } })).seq, 12);
});

test('compare-and-set merges content, transcript and metadata without mutating identity or replay', async t => {
  const { req, log, supervisor, start } = await setup(t);
  const initial = { id: 'audio', content: 'unmerged', attachments: [{ attachmentId: 'voice', name: 'voice.ogg' }], metadata: { flags: [true, false], keep: 1, erase: 'old' } };
  await req('append_message', { message: initial, publishKey: 'audio-key' });
  const losing = await req('update_message', { messageId: initial.id, if: { 'attachments.0.transcript': 'wrong' }, patch: { content: 'must not be written' } });
  assert.deepEqual(losing, failure('conflict'));
  assert.deepEqual(await req('update_message', { messageId: initial.id, patch: { 'attachments.0.__proto__.leaked': true } }), failure('invalid_request'));
  assert.deepEqual(await req('update_message', { messageId: initial.id, patch: { id: 'changed' } }), failure('invalid_request'));
  const patch = {
    content: 'merged', 'attachments.0.transcript': 'Voice text', 'metadata.erase': null,
    list: [1, 2], 'list.0': null, 'worker.claimId': 'ticket',
  };
  const updated = await req('update_message', {
    messageId: initial.id,
    if: { content: 'unmerged', 'attachments.0.transcript': null, metadata: { erase: 'old', keep: 1, flags: [true, false] } }, patch,
  });
  assert.deepEqual(updated, {
    ok: true,
    message: {
      ...initial, seq: 1, publishKey: 'audio-key', content: 'merged',
      attachments: [{ ...initial.attachments[0], transcript: 'Voice text' }],
      metadata: { flags: [true, false], keep: 1 }, list: [2], worker: { claimId: 'ticket' },
    },
  });
  const [append, patchLine, ...remaining] = (await readFile(log, 'utf8')).trimEnd().split('\n').map(JSON.parse);
  assert.equal(append.op, 'append');
  assert.deepEqual(patchLine, { op: 'patch', id: initial.id, patch, updatedAt: new Date(patchLine.updatedAt).toISOString() });
  assert.deepEqual(remaining, []);
  const contenders = await Promise.all(['first', 'second'].map(claim => req('update_message', {
    messageId: initial.id, if: { 'worker.claimId': 'ticket' }, patch: { 'worker.claimId': claim },
  })));
  assert.equal(contenders.filter(item => item.ok).length, 1);
  assert.equal(contenders.filter(item => item.errorCode === 'conflict').length, 1);
  await supervisor.close();
  await start();
  assert.deepEqual(await req('get_message', { messageId: 'audio', publishKey: 'audio-key' }), contenders.find(item => item.ok));
  assert.deepEqual(await req('update_message', { messageId: 'unknown', patch: {} }), failure('not_found'));
});

test('recovers partial and corrupt final log lines before appending; rejects interior corruption', async t => {
  const { req, log, supervisor, start } = await setup(t);
  const initial = '声'.repeat(30 * 1024);
  await req('append_message', { message: { id: 'first', content: initial } });
  await supervisor.close();
  await appendFile(log, Buffer.concat([Buffer.from('{"op":"append","message":"'), Buffer.from([0xf0, 0x9f])]));
  const reopened = await start();
  assert.equal((await req('get_message', { messageId: 'first' })).message.content, initial);
  assert.equal((await req('append_message', { message: { id: 'second' } })).seq, 2);
  await reopened.close();
  await appendFile(log, 'broken-json\n');
  const finalSup = await start();
  assert.equal((await req('append_message', { message: { id: 'third' } })).seq, 3);
  await finalSup.close();
  const good = await readFile(log, 'utf8');
  assert.equal(good.split('\n').length, 4);
  await writeFile(log, 'broken-json\n' + good);
  await start();
  assert.deepEqual(await req('list_messages'), failure('unavailable'));
  assert.equal(await readFile(log, 'utf8'), 'broken-json\n' + good);
});

test('pagination resolves exclusive before and inclusive through message IDs and honors frame limit', async t => {
  const { req } = await setup(t);
  for (let i = 1; i <= 6; i++) await req('append_message', { message: { id: `m-${i}`, ...(i >= 5 && { content: 'x'.repeat(280_000) }) } });
  const page = async (fields, seqs, hasMoreMessages) => {
    const result = await req('list_messages', fields);
    assert.equal(result.ok, true);
    assert.deepEqual(result.messages.map(item => item.seq), seqs);
    assert.equal(result.hasMoreMessages, hasMoreMessages);
    assert.equal(result.latestSeq, 6);
  };
  await page({}, [6], true);
  await page({ before: 'm-6', through: 'm-4', limit: 2 }, [3, 4], true);
  await page({ before: 'm-3', through: 'm-6' }, [1, 2], false);
  await page({ through: 'm-1' }, [1], false);
  await page({ before: 'm-1' }, [], false);
  assert.deepEqual(await req('list_messages', { before: 'unknown' }), failure('not_found'));
  assert.deepEqual(await req('list_messages', { limit: 0 }), failure('invalid_request'));
});

test('rejects traversal, symlinks, hardlinks and non-private permissions', { skip: process.platform === 'win32' }, async t => {
  const { req, dir, log, root, setHandleHttp } = await setup(t);
  const outside = join(root, 'outside');
  await mkdir(outside, { mode: 0o700 });
  const secret = join(outside, 'secret.txt');
  await writeFile(secret, 'not for transfer', { mode: 0o600 });
  const attempted = [];
  setHandleHttp(request => { attempted.push(request.url); return false; });

  for (const bad of ['..', '../outside', 'x/y', 'x\\y', '/absolute', 'x\0y', '%2e%2e', 'A', 'con']) {
    assert.deepEqual(await req('list_messages', { groupChatId: bad }), failure('invalid_path'));
  }
  await symlink(outside, join(dir, 'symlink'));
  assert.deepEqual(await req('list_messages', { groupChatId: 'symlink' }), failure('forbidden'));

  await mkdir(join(dir, groupChatId), { mode: 0o700 });
  await symlink(secret, log);
  assert.deepEqual(await req('append_message', { message: { id: 'test' } }), failure('forbidden'));

  const otherId = 'other-chat';
  await req('list_messages', { groupChatId: otherId });
  for (const [attachmentId, filename] of [['../outside', 'voice.ogg'], ['file-id', '../outside']]) {
    assert.deepEqual(await req('append_message', {
      groupChatId: otherId, message: { id: 'test' },
      attachmentDownloads: [{ attachmentId, filename, downloadUrl: '/must-not-download' }],
    }), failure('invalid_path'));
  }

  const attachments = join(dir, otherId, 'attachments');
  await mkdir(attachments, { mode: 0o700 });
  await symlink(outside, join(attachments, 'linked'));
  await mkdir(join(attachments, 'hardlink'), { mode: 0o700 });
  await link(secret, join(attachments, 'hardlink', 'secret.txt'));
  await mkdir(join(attachments, 'worldread'), { mode: 0o700 });
  await writeFile(join(attachments, 'worldread', 'open.txt'), 'open', { mode: 0o644 });

  for (const attachmentId of ['linked', 'hardlink', 'worldread']) {
    assert.deepEqual(await req('read_attachment', { groupChatId: otherId, attachmentId, uploadUrl: '/must-not-upload', maxBytes: 100 }), failure('forbidden'));
  }

  // Non-private root directory fails initialize()
  const badRoot = join(root, 'world-readable-store');
  await mkdir(badRoot, { mode: 0o755 });
  await chmod(badRoot, 0o755);
  const badStore = new ChatStore(badRoot, 'http://127.0.0.1:1', new AbortController().signal, () => {});
  await assert.rejects(badStore.initialize(), /accessible, private directory/);

  assert.equal(await readFile(secret, 'utf8'), 'not for transfer');
  assert.deepEqual(attempted, []);
});

test('append commits before a slow download, while reads wait only for the requested attachment', async t => {
  const { req, send, result, dir, log, baseUrl, setHandleHttp } = await setup(t);
  const path = join(dir, groupChatId, 'attachments', 'slow', 'slow.txt');
  const uploads = [];
  let slowResponse;
  let downloadCount = 0;
  setHandleHttp(async (request, response, url) => {
    if (url.pathname === '/slow') {
      downloadCount++;
      slowResponse = response;
      response.write('first ');
      return true;
    }
    if (url.pathname === '/fast') { response.end('fast'); return true; }
    if (url.pathname === '/upload') {
      const body = [];
      for await (const chunk of request) body.push(chunk);
      uploads.push({ body: Buffer.concat(body).toString(), headers: request.headers });
      response.writeHead(204).end();
      return true;
    }
    return false;
  });
  const fields = {
    message: { id: 'test' }, publishKey: 'test-key',
    attachmentDownloads: [
      { attachmentId: 'slow', filename: 'slow.txt', downloadUrl: '/slow' },
      { attachmentId: 'fast', filename: 'fast.txt', downloadUrl: '/fast' },
    ],
  };
  try {
    const appendId = send('chat.append_message', fields);
    await waitFor(() => slowResponse, 5000);
    await waitFor(() => result(appendId), 5000);
    const appended = result(appendId);
    assert.equal(appended.status, 'appended');
    assert.equal(appended.seq, 1);
    assert.deepEqual(JSON.parse(await readFile(log, 'utf8')), { op: 'append', seq: 1, message: appended.message });
    await assert.rejects(stat(path), { code: 'ENOENT' });

    const slowRead = send('chat.read_attachment', { attachmentId: 'slow', uploadUrl: '/upload', maxBytes: 50 });
    const fastRead = send('chat.read_attachment', { attachmentId: 'fast', uploadUrl: '/upload', maxBytes: 50 });
    await waitFor(() => uploads.length === 1, 5000);
    assert.equal(uploads[0].body, 'fast');
    assert.equal(result(slowRead), undefined);

    slowResponse.end('second');
    await waitFor(() => uploads.length === 2, 5000);
    assert.deepEqual(uploads.map(u => u.body), ['fast', 'first second']);
    assert.equal(result(slowRead), undefined);
    assert.equal(result(fastRead), undefined);
    assert.equal(await readFile(path, 'utf8'), 'first second');
    assert.deepEqual(await readdir(dirname(path)), ['slow.txt']);
    assert.equal(downloadCount, 1);

    // Verify limit_exceeded, empty/whitespace uploadUrl, cross-origin forbidden, and workspace exclusion
    assert.deepEqual(await req('read_attachment', { attachmentId: 'slow', uploadUrl: '/upload', maxBytes: 3 }), failure('limit_exceeded'));
    assert.deepEqual(await req('read_attachment', { attachmentId: 'slow', uploadUrl: '', maxBytes: 50 }), failure('invalid_request'));
    assert.deepEqual(await req('read_attachment', { attachmentId: 'slow', uploadUrl: '   ', maxBytes: 50 }), failure('invalid_request'));
    assert.deepEqual(await req('read_attachment', { attachmentId: 'slow', uploadUrl: 'https://example.test/upload', maxBytes: 50 }), failure('forbidden'));
    assert.equal(uploads.length, 2);
    if (liveOriginSupported) {
      const wsId = send('workspace.read', { path: `private-chat-store/${groupChatId}/attachments/slow/slow.txt`, uploadUrl: `${baseUrl}/upload`, maxBytes: 50 });
      await waitFor(() => result(wsId), 5000);
      assert.equal(result(wsId).errorCode, 'forbidden');
    }
  } finally { slowResponse?.end(); }
});

test('retries an interrupted download, reports missing attachment, and cleans up on shutdown', async t => {
  const errors = [];
  const { req, dir, supervisor, setHandleHttp } = await setup(t, { onError: error => errors.push(error.message) });
  const downloads = { retry: 0, missing: 0 };
  let slowRes;
  let slowClosed = false;
  setHandleHttp((_request, response, url) => {
    if (url.pathname === '/retry') {
      if (++downloads.retry === 1) response.writeHead(200, { 'Content-Length': 100, Connection: 'close' }).end('partial');
      else response.end('complete');
      return true;
    }
    if (url.pathname === '/missing') { downloads.missing++; response.writeHead(404).end(); return true; }
    if (url.pathname === '/hang') {
      slowRes = response;
      response.on('close', () => { slowClosed = true; });
      response.write('partial');
      return true;
    }
    return false;
  });
  const appended = await req('append_message', {
    message: { id: 'test' }, publishKey: 'test-key',
    attachmentDownloads: [
      { attachmentId: 'retry', filename: 'asset.txt', downloadUrl: '/retry' },
      { attachmentId: 'missing', filename: 'asset.txt', downloadUrl: '/missing?ticket=secret' },
    ],
  });
  assert.equal(appended.status, 'appended');
  await waitFor(() => errors.length === 1, 8000);
  const root = join(dir, groupChatId, 'attachments');
  assert.equal(await readFile(join(root, 'retry', 'asset.txt'), 'utf8'), 'complete');
  assert.deepEqual(await req('read_attachment', { attachmentId: 'missing', uploadUrl: '/must-not-upload', maxBytes: 50 }), failure('not_found'));
  assert.deepEqual(downloads, { retry: 2, missing: 3 });
  assert.deepEqual(errors, [`Chat attachment download failed (unavailable): ${groupChatId}/missing`]);

  // Shutdown cancels in-flight download and removes partial dir
  await req('append_message', {
    message: { id: 'hang-msg' },
    attachmentDownloads: [{ attachmentId: 'hang', filename: 'hang.txt', downloadUrl: '/hang' }],
  });
  try {
    await waitFor(() => slowRes, 5000);
    await supervisor.close();
    await waitFor(() => slowClosed, 5000);
    await assert.rejects(stat(join(root, 'hang')), { code: 'ENOENT' });
  } finally { slowRes?.end(); }
});

test('JSONL write failure rolls back without scheduling downloads', async t => {
  const { req, log, dir, setHandleHttp } = await setup(t);
  const downloads = [];
  setHandleHttp((request, response) => { downloads.push(request.url); response.end('ok'); return true; });
  assert.equal((await req('append_message', { message: { id: 'first' } })).seq, 1);
  const before = await readFile(log, 'utf8');
  const originalOpen = fs.open;
  let injected = false;
  const openHook = t.mock.method(fs, 'open', async (path, flags, ...rest) => {
    const file = await originalOpen(path, flags, ...rest);
    if (path === log && (flags & constants.O_APPEND) && !injected) {
      const originalSync = file.sync.bind(file);
      file.sync = async () => {
        if (injected) return originalSync();
        injected = true;
        throw Object.assign(new Error('injected sync failure'), { code: 'EIO' });
      };
    }
    return file;
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await req('append_message', {
      message: { id: 'second' }, publishKey: 'second',
      attachmentDownloads: [{ attachmentId: 'fresh', filename: 'a.txt', downloadUrl: '/fresh' }],
    }), failure('unavailable'));
  } finally { openHook.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(injected);
  assert.equal(await readFile(log, 'utf8'), before);
  await assert.rejects(stat(join(dir, groupChatId, 'attachments', 'fresh')), { code: 'ENOENT' });
  assert.deepEqual(downloads, []);
  assert.equal((await req('append_message', { message: { id: 'second' }, publishKey: 'second' })).seq, 2);
});

test('wakeupMessages bounds visible window, preserves order, and supports triggerOnly', async t => {
  const { req, dir, baseUrl, supervisor } = await setup(t);
  for (let i = 1; i <= 28; i++) {
    const metadata = i === 26 ? { presentation: 'remote-agent-outbound' } : undefined;
    assert.equal((await req('append_message', { message: storedMsg(`m-${i}`, `message ${i}`, { metadata }) })).seq, i);
  }
  await supervisor.close();
  const store = new ChatStore(dir, baseUrl, new AbortController().signal, assert.fail);
  const read = fields => store.wakeupMessages(groupChatId, { limit: 21, ...fields });
  assert.deepEqual((await read({ afterSeq: 2, throughSeq: 27 })).map(m => m.seq),
    [...Array.from({ length: 20 }, (_, i) => i + 6), 27]);
  assert.deepEqual((await read({ afterSeq: 24, throughSeq: 27 })).map(m => m.seq), [25, 27]);
  assert.deepEqual(await read({ afterSeq: 27, throughSeq: 27 }), []);
  assert.deepEqual((await read({ afterSeq: 27, throughSeq: 28, triggerMessageId: 'm-4', triggerOnly: true })).map(m => m.seq), [4]);
  assert.deepEqual(await read({ triggerMessageId: 'm-26', triggerOnly: true }), []);
});
