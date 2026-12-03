import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import fs, { appendFile, link, mkdir, readFile, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { BridgeClient, FileChannel, SessionHost, connectDaemonArgs } from '../dist/index.js';
import { fixture, groupChatId, message, until } from './helpers.mjs';

let counter = 0;
async function setup(t, { env = false, enabled = true, files = false, runner } = {}) {
  const f = await fixture(t);
  const cwd = await realpath(f.dir);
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
  const bridges = [];
  t.after(async () => {
    for (const { bridge, host, channel } of bridges) { bridge.close(); channel?.close(); await host?.close(); }
  });
  const start = async () => {
    const bridge = new BridgeClient(f.credentials, enabled && !env ? { chatStoreDir: dir } : {});
    const channel = files ? new FileChannel(bridge, f.dir, cwd) : undefined;
    const host = runner ? new SessionHost(bridge, runner, { configDir: f.dir, cwd, runtime: 'test', approvalTool: 'test.permission' }) : undefined;
    bridges.push({ bridge, host, channel });
    await host?.start();
    await bridge.start();
    return { bridge, channel };
  };
  const send = (type, fields) => {
    const requestId = `req-${++counter}`;
    f.send({ type, protocolVersion: 3, requestId, groupChatId, ...fields });
    return requestId;
  };
  const result = id => f.frames.find(frame => frame.requestId === id);
  const req = async (name, fields) => {
    const id = send(`chat.${name}`, fields);
    await until(() => result(id), `${name} ${id}`);
    const { type, protocolVersion, requestId, ...payload } = result(id);
    assert.deepEqual({ type, protocolVersion, requestId }, { type: `chat.${name}.result`, protocolVersion: 3, requestId: id });
    return payload;
  };
  return { f, dir, cwd, log, start, ...(await start()), send, req, result };
}
const failure = errorCode => ({ ok: false, errorCode });

const liveOrigin = ['linux', 'darwin'].includes(process.platform);
test('chat storage is opt-in; environment and shared CLI arguments enable it', async t => {
  const disabled = await setup(t, { enabled: false });
  assert.equal(disabled.f.frames.find(frame => frame.type === 'hello').capabilities, undefined);
  await assert.rejects(stat(disabled.dir), { code: 'ENOENT' });
  const enabled = await setup(t, { env: true, files: true });
  assert.deepEqual(enabled.f.frames.find(frame => frame.type === 'hello').capabilities,
    [...(liveOrigin ? ['live-origin'] : []), 'external-chat-storage']);
  assert.deepEqual(await enabled.req('list_messages'), { ok: true, messages: [], hasMoreMessages: false, latestSeq: 0 });
  if (process.getuid) {
    assert.equal((await stat(enabled.dir)).mode & 0o777, 0o700);
    assert.equal((await stat(join(enabled.dir, groupChatId))).mode & 0o777, 0o700);
    assert.equal((await stat(enabled.log)).mode & 0o777, 0o600);
  }
  assert.deepEqual(connectDaemonArgs({ 'chat-store-dir': 'some path', 'server-url': 'ignored' }), ['start', '--daemon', '--chat-store-dir', 'some path']);
});

test('appends serialize by chat, deduplicate atomically and survive host restart', async t => {
  const { req, log, bridge, start } = await setup(t);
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
  bridge.close(); await start();
  const replay = await req('append_message', { publishKey: 'request', message: { id: 'new-id' } });
  assert.deepEqual(replay, { ...original, status: 'replay' });
  assert.equal((await req('append_message', { message: { id: 'new-id' } })).seq, 12);
});

test('compare-and-set merges content, transcript and metadata without mutating identity or replay', async t => {
  const { req, log, bridge, start } = await setup(t);
  const initial = { id: 'audio', content: 'unmerged', attachments: [{ attachmentId: 'voice', name: 'voice.ogg' }], metadata: { flags: [true, false], keep: 1, erase: 'old' } };
  await req('append_message', { message: initial, publishKey: 'audio-key' });
  const losing = await req('update_message', { messageId: initial.id, if: { 'attachments.0.transcript': 'wrong' }, patch: { content: 'must not be written' } });
  assert.deepEqual(losing, failure('conflict'));
  assert.deepEqual(await req('update_message', { messageId: initial.id, patch: { 'attachments.0.__proto__.leaked': true } }), failure('invalid_request'));
  assert.deepEqual(await req('update_message', { messageId: initial.id, patch: { id: 'changed' } }), failure('invalid_request'));
  const patch = { content: 'merged', 'attachments.0.transcript': 'Voice text', 'metadata.erase': null,
    list: [1, 2], 'list.0': null, 'worker.claimId': 'ticket' };
  const updated = await req('update_message', { messageId: initial.id,
    if: { content: 'unmerged', 'attachments.0.transcript': null, metadata: { erase: 'old', keep: 1, flags: [true, false] } }, patch });
  assert.deepEqual(updated, { ok: true, message: { ...initial, seq: 1, publishKey: 'audio-key', content: 'merged',
    attachments: [{ ...initial.attachments[0], transcript: 'Voice text' }], metadata: { flags: [true, false], keep: 1 }, list: [2], worker: { claimId: 'ticket' } } });
  const [append, patchLine, ...remaining] = (await readFile(log, 'utf8')).trimEnd().split('\n').map(JSON.parse);
  assert.equal(append.op, 'append');
  assert.deepEqual(patchLine, { op: 'patch', id: initial.id, patch, updatedAt: new Date(patchLine.updatedAt).toISOString() });
  assert.deepEqual(remaining, []);
  const contenders = await Promise.all(['first', 'second'].map(claim => req('update_message', { messageId: initial.id,
    if: { 'worker.claimId': 'ticket' }, patch: { 'worker.claimId': claim } })));
  assert.equal(contenders.filter(item => item.ok).length, 1);
  assert.equal(contenders.filter(item => item.errorCode === 'conflict').length, 1);
  bridge.close(); await start();
  assert.deepEqual(await req('get_message', { messageId: 'audio', publishKey: 'audio-key' }), contenders.find(item => item.ok));
  assert.deepEqual(await req('update_message', { messageId: 'unknown', patch: {} }), failure('not_found'));
});

test('recovers partial and corrupt final log lines before appending; rejects interior corruption', async t => {
  const { req, log, bridge, start } = await setup(t);
  const initial = '声'.repeat(30 * 1024); // crosses read-chunk boundaries and splits UTF-8 code points
  await req('append_message', { message: { id: 'first', content: initial } });
  bridge.close();
  await appendFile(log, Buffer.concat([Buffer.from('{"op":"append","message":"'), Buffer.from([0xf0, 0x9f])]));
  const reopened = await start();
  assert.equal((await req('get_message', { messageId: 'first' })).message.content, initial);
  assert.equal((await req('append_message', { message: { id: 'second' } })).seq, 2);
  reopened.bridge.close();
  await appendFile(log, 'broken-json\n');
  const final = await start();
  assert.equal((await req('append_message', { message: { id: 'third' } })).seq, 3);
  final.bridge.close();
  const good = await readFile(log, 'utf8');
  assert.equal(good.split('\n').length, 4);
  await writeFile(log, 'broken-json\n' + good);
  await start();
  assert.deepEqual(await req('list_messages'), failure('unavailable'));
  assert.equal(await readFile(log, 'utf8'), 'broken-json\n' + good);
});

test('pagination resolves exclusive before and inclusive through message IDs and honors the frame limit', async t => {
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

test('stores downloads before append, maps local-only inbound attachments, and streams workspace-format uploads', async t => {
  let prompt;
  const { f, req, dir, send, result } = await setup(t, { runner: async context => { prompt = context.prompt; } });
  const bytes = Buffer.alloc(256 * 1024 + 1, 0xb9);
  const posts = [];
  const downloads = [];
  f.handleHttp = async (request, response, url) => {
    if (url.pathname.startsWith('/download')) {
      downloads.push(url.pathname);
      if (url.pathname === '/download-missing') { response.writeHead(404).end(); return true; }
      response.end(bytes); return true;
    }
    if (url.pathname === '/upload') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      posts.push({ request, body: Buffer.concat(chunks) });
      response.writeHead(204).end(); return true;
    }
    if (url.pathname === '/redirect') { response.writeHead(307, { location: '/upload' }).end(); return true; }
    return false;
  };
  const frame = message();
  const attachment = { attachmentId: 'audio-1', name: 'audio.ogg', mimeType: 'audio/ogg', size: bytes.length };
  frame.messages[0].attachments = [attachment];
  const descriptor = { attachmentId: attachment.attachmentId, filename: attachment.name, downloadUrl: '/download?ticket=private' };
  const path = join(dir, groupChatId, 'attachments', attachment.attachmentId, attachment.name);
  const fields = { message: frame.messages[0], publishKey: 'upload-delivery', attachmentDownloads: [descriptor,
    { attachmentId: 'second', filename: 'audio.ogg', downloadUrl: '/download-missing' }] };
  assert.deepEqual(await req('append_message', fields), failure('unavailable'));
  assert.equal((await req('list_messages')).latestSeq, 0);
  await assert.rejects(stat(dirname(path)), { code: 'ENOENT' });
  assert.equal((await req('append_message', { ...fields, attachmentDownloads: [descriptor] })).seq, 1);
  assert.equal((await req('append_message', { ...fields, attachmentDownloads: [] })).status, 'replay');
  assert.deepEqual(await readFile(path), bytes);
  f.send(frame);
  await until(() => prompt, 'session prompt');
  assert.ok(prompt.includes(`Local path: ${path}`));
  const ticketed = message();
  ticketed.messages[0].attachments = [{ ...attachment, downloadUrl: '/download?ticket=inbound-secret' }];
  ticketed.prompt = 'Read /download?ticket=inbound-secret';
  prompt = undefined;
  f.send(ticketed);
  await until(() => prompt, 'session prompt with a download ticket');
  assert.ok(prompt.includes(`Local path: ${path}`));
  assert.ok(!prompt.includes('inbound-secret'));
  const read = { attachmentId: attachment.attachmentId, uploadUrl: '/upload?ticket=return', maxBytes: bytes.length };
  const id = send('chat.read_attachment', read);
  await until(() => posts.length === 1);
  assert.equal(posts[0].request.method, 'POST');
  assert.deepEqual(posts[0].body, bytes);
  assert.equal(posts[0].request.headers['content-type'], 'application/octet-stream');
  assert.equal(posts[0].request.headers['x-nia-file-size'], String(bytes.length));
  assert.equal(posts[0].request.headers['x-nia-file-mtime'], String(Math.trunc((await stat(path)).mtimeMs)));
  assert.deepEqual(await req('read_attachment', { ...read, maxBytes: bytes.length - 1 }), failure('limit_exceeded'));
  assert.deepEqual(await req('read_attachment', { ...read, uploadUrl: 'https://example.test/upload' }), failure('forbidden'));
  assert.deepEqual(await req('read_attachment', { ...read, uploadUrl: '/redirect' }), failure('unavailable'));
  if (liveOrigin) {
    const workspaceId = send('workspace.read', { path: `private-chat-store/${groupChatId}/attachments/${attachment.attachmentId}/${attachment.name}`, uploadUrl: '/upload', maxBytes: bytes.length });
    await until(() => result(workspaceId));
    assert.equal(result(workspaceId).errorCode, 'forbidden');
  }
  assert.equal(result(id), undefined);
  assert.equal(posts.length, 1);
  assert.deepEqual(downloads, ['/download', '/download-missing', '/download']);
});

test('rejects traversal and refuses chat, log, and attachment links outside the store', { skip: process.platform === 'win32' }, async t => {
  const { f, req, dir, log, channel } = await setup(t, { files: true });
  const outside = join(f.dir, 'outside');
  await mkdir(outside, { mode: 0o700 });
  const secret = join(outside, 'secret.txt');
  await writeFile(secret, 'not for transfer', { mode: 0o600 });
  const attempted = [];
  f.handleHttp = request => { attempted.push(request.url); return false; };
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
    assert.deepEqual(await req('append_message', { groupChatId: otherId, message: { id: 'test' },
      attachmentDownloads: [{ attachmentId, filename, downloadUrl: '/must-not-download' }] }), failure('invalid_path'));
  }
  const attachments = join(dir, otherId, 'attachments');
  await mkdir(attachments, { mode: 0o700 });
  await symlink(outside, join(attachments, 'linked'));
  await mkdir(join(attachments, 'hardlink'), { mode: 0o700 });
  await link(secret, join(attachments, 'hardlink', 'secret.txt'));
  for (const attachmentId of ['linked', 'hardlink']) {
    const input = message();
    input.groupChatId = otherId;
    input.messages[0].attachments = [{ attachmentId, name: 'secret.txt' }];
    assert.ok(!(await channel.batchPrompt([input])).includes('Local path:'));
    assert.deepEqual(await req('read_attachment', { groupChatId: otherId, attachmentId, uploadUrl: '/must-not-upload', maxBytes: 100 }), failure('forbidden'));
  }
  assert.equal(await readFile(secret, 'utf8'), 'not for transfer');
  assert.deepEqual(attempted, []);
});

test('validates every attachment descriptor before starting any append I/O', async t => {
  const { f, req, dir } = await setup(t);
  const downloads = [];
  f.handleHttp = (request, response) => { downloads.push(request.url); response.end('bytes'); return true; };
  const first = { attachmentId: 'first', filename: 'first.txt', downloadUrl: '/download' };
  for (const [changes, code] of [
    [{ attachmentId: '../outside' }, 'invalid_path'],
    [{ filename: '../outside' }, 'invalid_path'],
    [{ downloadUrl: 42 }, 'invalid_request'],
    [{ downloadUrl: 'file:///local' }, 'forbidden'],
    [{ attachmentId: first.attachmentId, filename: 'conflicting.txt' }, 'invalid_request'],
  ]) {
    const second = { ...first, attachmentId: 'later', ...changes };
    assert.deepEqual(await req('append_message', { message: { id: 'test' }, attachmentDownloads: [first, second] }), failure(code));
  }
  assert.deepEqual(downloads, []);
  await assert.rejects(stat(join(dir, groupChatId)), { code: 'ENOENT' });
});

test('a JSONL write failure restores the previous log and cleans up only newly downloaded files', async t => {
  const { f, req, dir, log } = await setup(t);
  const downloads = [];
  f.handleHttp = (request, response) => { downloads.push(request.url); response.end(request.url); return true; };
  const existing = { attachmentId: 'existing', filename: 'existing.txt', downloadUrl: '/existing' };
  const fresh = { attachmentId: 'fresh', filename: 'first-name.txt', downloadUrl: '/fresh' };
  const root = join(dir, groupChatId, 'attachments');
  const fields = { message: { id: 'second' }, publishKey: 'second', attachmentDownloads: [existing, fresh] };
  assert.equal((await req('append_message', { message: { id: 'first' }, attachmentDownloads: [existing] })).seq, 1);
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
        throw Object.assign(new Error('injected log sync failure'), { code: 'EIO' });
      };
    }
    return file;
  });
  syncBuiltinESMExports();
  try { assert.deepEqual(await req('append_message', fields), failure('unavailable')); }
  finally { openHook.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(injected);
  assert.equal(await readFile(log, 'utf8'), before);
  assert.equal(await readFile(join(root, existing.attachmentId, existing.filename), 'utf8'), '/existing');
  await assert.rejects(stat(join(root, fresh.attachmentId)), { code: 'ENOENT' });
  assert.deepEqual(await req('get_message', { publishKey: 'second' }), { ok: true, message: null });
  const retry = { ...fields, attachmentDownloads: [existing, { ...fresh, filename: 'retry-name.txt' }] };
  assert.equal((await req('append_message', retry)).seq, 2);
  assert.equal(await readFile(join(root, fresh.attachmentId, 'retry-name.txt'), 'utf8'), '/fresh');
  assert.deepEqual(downloads, ['/existing', '/fresh', '/fresh']);
});

test('attachment reads wait for a pending append and cannot stream files from a rolled-back append', async t => {
  const { f, req, send, result, dir } = await setup(t);
  const opened = [];
  const file = join(dir, groupChatId, 'attachments', 'first', 'first.txt');
  const originalOpen = fs.open;
  const openHook = t.mock.method(fs, 'open', async (path, ...args) => {
    if (path === file) opened.push(path);
    return originalOpen(path, ...args);
  });
  syncBuiltinESMExports();
  const barriers = new Map();
  const uploads = [];
  const readFields = { attachmentId: 'first', uploadUrl: '/upload', maxBytes: 50 };
  f.handleHttp = async (request, response, url) => {
    if (url.pathname === '/first') { response.end('first'); return true; }
    if (url.pathname === '/later') {
      barriers.set(url.searchParams.get('step'), success => {
        if (!response.writableEnded) response.writeHead(success ? 200 : 404).end('later');
      });
      return true;
    }
    if (url.pathname === '/upload') {
      const body = [];
      for await (const chunk of request) body.push(chunk);
      uploads.push(Buffer.concat(body).toString());
      response.writeHead(204).end(); return true;
    }
    return false;
  };
  const append = step => send('chat.append_message', { message: { id: 'test' }, attachmentDownloads: [
    { attachmentId: 'first', filename: 'first.txt', downloadUrl: '/first' },
    { attachmentId: 'later', filename: 'later.txt', downloadUrl: `/later?step=${step}` },
  ] });
  try {
    for (const [step, success] of [['failure', false], ['success', true]]) {
      const appendId = append(step);
      await until(() => barriers.has(step), 'second download pending');
      assert.equal(await readFile(file, 'utf8'), 'first');
      const readId = send('chat.read_attachment', readFields);
      // A metadata read uses the committed index while both requests are outstanding.
      assert.equal((await req('list_messages')).latestSeq, 0);
      assert.equal(result(readId), undefined);
      assert.deepEqual(opened, []);
      assert.deepEqual(uploads, []);
      barriers.get(step)(success);
      await until(() => result(appendId));
      if (success) {
        assert.equal(result(appendId).ok, true);
        await until(() => uploads.length === 1, 'post after append commit');
        assert.deepEqual(uploads, ['first']);
        assert.equal(result(readId), undefined); // HTTP success has no origin result
      } else {
        assert.equal(result(appendId).errorCode, 'unavailable');
        await until(() => result(readId));
        assert.equal(result(readId).errorCode, 'not_found');
        await assert.rejects(stat(dirname(file)), { code: 'ENOENT' });
        assert.deepEqual(opened, []);
        assert.deepEqual(uploads, []);
      }
    }
  } finally {
    openHook.mock.restore(); syncBuiltinESMExports();
    // Unblock fixture HTTP cleanup if an assertion failed before releasing a download.
    for (const release of barriers.values()) release(false);
  }
});
