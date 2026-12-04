import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import fs, { appendFile, link, mkdir, readFile, readdir, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { BridgeClient, FileChannel, SessionHost, connectDaemonArgs } from '../dist/index.js';
import { ChatStore } from '../dist/chat-store.js';
import { fixture, groupChatId, message, until, userId } from './helpers.mjs';

let counter = 0;
async function setup(t, { env = false, enabled = true, files = false, runner, onError } = {}) {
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
    const bridge = new BridgeClient(f.credentials, { ...(enabled && !env && { chatStoreDir: dir }), onError });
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

test('maps background downloads to local-only inbound attachments and streams workspace-format uploads', async t => {
  let prompt;
  const { f, req, dir, send, result } = await setup(t, { runner: async context => { prompt = context.prompt; } });
  const bytes = Buffer.alloc(256 * 1024 + 1, 0xb9);
  const posts = [];
  const downloads = [];
  f.handleHttp = async (request, response, url) => {
    if (url.pathname.startsWith('/download')) {
      downloads.push(url.pathname);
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
  const fields = { message: frame.messages[0], publishKey: 'upload-delivery', attachmentDownloads: [descriptor] };
  assert.equal((await req('append_message', fields)).seq, 1);
  f.send(frame);
  await until(() => prompt, 'session prompt');
  assert.ok(prompt.includes(`Local path: ${path}`));
  assert.deepEqual(await readFile(path), bytes);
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
  assert.deepEqual(downloads, ['/download']);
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
  await assert.rejects(stat(join(dir, groupChatId)), { code: 'ENOENT' });
  assert.deepEqual(await req('append_message', { message: { id: 'test', content: 'x'.repeat(522_000) },
    attachmentDownloads: [first] }), failure('limit_exceeded'));
  assert.equal((await req('list_messages')).latestSeq, 0);
  assert.deepEqual(downloads, []);
});

test('a JSONL write failure restores the previous log without scheduling downloads', async t => {
  const { f, req, bridge, dir, log } = await setup(t);
  const downloads = [];
  f.handleHttp = (request, response) => { downloads.push(request.url); response.end(request.url); return true; };
  const existing = { attachmentId: 'existing', filename: 'existing.txt', downloadUrl: '/existing' };
  const fresh = { attachmentId: 'fresh', filename: 'first-name.txt', downloadUrl: '/fresh' };
  const root = join(dir, groupChatId, 'attachments');
  const fields = { message: { id: 'second' }, publishKey: 'second', attachmentDownloads: [existing, fresh] };
  assert.equal((await req('append_message', { message: { id: 'first' }, attachmentDownloads: [existing] })).seq, 1);
  assert.equal(await bridge.resolveStoredAttachment(groupChatId, existing.attachmentId, existing.filename),
    join(root, existing.attachmentId, existing.filename));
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
  assert.deepEqual(downloads, ['/existing']);
  const retry = { ...fields, attachmentDownloads: [existing, { ...fresh, filename: 'retry-name.txt' }] };
  assert.equal((await req('append_message', retry)).seq, 2);
  const freshPath = await bridge.resolveStoredAttachment(groupChatId, fresh.attachmentId, 'retry-name.txt');
  assert.equal(freshPath, join(root, fresh.attachmentId, 'retry-name.txt'));
  assert.equal(await readFile(freshPath, 'utf8'), '/fresh');
  assert.deepEqual(downloads, ['/existing', '/fresh']);
});

test('append commits before a slow download, while reads wait only for the requested attachment', async t => {
  const { f, req, send, result, bridge, dir, log } = await setup(t);
  const path = join(dir, groupChatId, 'attachments', 'slow', 'slow.txt');
  const uploads = [];
  let slowResponse;
  let downloadCount = 0;
  f.handleHttp = async (request, response, url) => {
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
      uploads.push(Buffer.concat(body).toString());
      response.writeHead(204).end(); return true;
    }
    return false;
  };
  const fields = { message: { id: 'test' }, publishKey: 'test-key', attachmentDownloads: [
    { attachmentId: 'slow', filename: 'slow.txt', downloadUrl: '/slow' },
    { attachmentId: 'fast', filename: 'fast.txt', downloadUrl: '/fast' },
  ] };
  const upload = attachmentId => send('chat.read_attachment', { attachmentId, uploadUrl: '/upload', maxBytes: 50 });
  try {
    const appendId = send('chat.append_message', fields);
    await until(() => slowResponse, 'slow attachment transfer starts');
    await until(() => result(appendId), 'append responds before releasing the attachment');
    const appended = result(appendId);
    assert.equal(appended.status, 'appended');
    assert.equal(appended.seq, 1);
    assert.deepEqual(JSON.parse(await readFile(log, 'utf8')), { op: 'append', seq: 1, message: appended.message });
    await assert.rejects(stat(path), { code: 'ENOENT' });

    const slowRead = upload('slow');
    const fastRead = upload('fast');
    const local = bridge.resolveStoredAttachment(groupChatId, 'slow', 'slow.txt');
    const replay = await req('append_message', fields);
    assert.deepEqual(replay, { ok: true, status: 'replay', message: appended.message, seq: 1 });
    assert.equal((await req('append_message', { message: { id: 'same-attachment' }, attachmentDownloads: [fields.attachmentDownloads[0]] })).seq, 2);
    assert.equal((await req('list_messages')).latestSeq, 2);
    await until(() => uploads.length === 1, 'fast read completes while slow download is still pending');
    assert.deepEqual(uploads, ['fast']);
    assert.equal(result(slowRead), undefined);

    slowResponse.end('second');
    assert.equal(await local, path);
    await until(() => uploads.length === 2, 'slow read completes after download');
    assert.deepEqual(uploads, ['fast', 'first second']);
    assert.equal(result(slowRead), undefined); // HTTP success has no origin result
    assert.equal(result(fastRead), undefined);
    assert.equal(await readFile(path, 'utf8'), 'first second');
    assert.deepEqual(await readdir(dirname(path)), ['slow.txt']);
    if (process.getuid) {
      assert.equal((await stat(dirname(path))).mode & 0o777, 0o700);
      assert.equal((await stat(path)).mode & 0o777, 0o600);
    }
    assert.equal(downloadCount, 1);
  } finally { slowResponse?.end(); }
});

test('retries an interrupted download and keeps the committed message when another attachment is missing', async t => {
  const errors = [];
  const { f, req, dir, log, bridge } = await setup(t, { onError: error => errors.push(error.message) });
  const downloads = { retry: 0, missing: 0 };
  f.handleHttp = (request, response, url) => {
    if (url.pathname === '/retry') {
      if (++downloads.retry === 1) {
        // A truncated body makes the streaming attempt fail after receiving bytes.
        response.writeHead(200, { 'Content-Length': 100, Connection: 'close' }).end('partial');
      } else response.end('complete');
      return true;
    }
    if (url.pathname === '/missing') { downloads.missing++; response.writeHead(404).end(); return true; }
    return false;
  };
  const descriptor = (attachmentId, downloadUrl) => ({ attachmentId, filename: 'asset.txt', downloadUrl });
  const fields = { message: { id: 'test' }, publishKey: 'test-key', attachmentDownloads: [
    descriptor('retry', '/retry'), descriptor('missing', '/missing?ticket=secret'),
  ] };
  const appended = await req('append_message', fields);
  assert.equal(appended.status, 'appended');
  const root = join(dir, groupChatId, 'attachments');
  const retryPath = await bridge.resolveStoredAttachment(groupChatId, 'retry', 'asset.txt');
  assert.equal(retryPath, join(root, 'retry', 'asset.txt'));
  assert.equal(await readFile(retryPath, 'utf8'), 'complete');
  assert.deepEqual(await readdir(dirname(retryPath)), ['asset.txt']);
  assert.deepEqual(await req('read_attachment', { attachmentId: 'missing', uploadUrl: '/must-not-upload', maxBytes: 50 }), failure('not_found'));
  assert.equal(await bridge.resolveStoredAttachment(groupChatId, 'missing', 'asset.txt'), undefined);
  assert.deepEqual(await readdir(root), ['retry']);
  assert.deepEqual(downloads, { retry: 2, missing: 3 });
  assert.deepEqual(errors, [`Chat attachment download failed (unavailable): ${groupChatId}/missing`]);
  assert.deepEqual(await req('append_message', fields), { ...appended, status: 'replay' });
  const later = await req('append_message', { message: { id: 'later' } });
  assert.equal(later.seq, 2);
  assert.deepEqual((await readFile(log, 'utf8')).trimEnd().split('\n').map(JSON.parse), [appended, later]
    .map(({ seq, message }) => ({ op: 'append', seq, message })));
});

test('conflicting filenames preserve existing files and leave the group writable', async t => {
  const errors = [];
  const { f, req, bridge, dir, log } = await setup(t, { onError: error => errors.push(error.message) });
  const root = join(dir, groupChatId, 'attachments');
  const existing = join(root, 'existing');
  const populatedAfterMkdir = join(root, 'populated-after-mkdir');
  await mkdir(existing, { recursive: true, mode: 0o700 });
  await writeFile(join(existing, 'original.txt'), 'existing bytes', { mode: 0o600 });

  const originalMkdir = fs.mkdir;
  const mkdirHook = t.mock.method(fs, 'mkdir', async (path, ...args) => {
    const result = await originalMkdir(path, ...args);
    // Simulate a file appearing after this attempt creates its attachment directory.
    if (path === populatedAfterMkdir) await writeFile(join(path, 'original.txt'), 'added bytes', { mode: 0o600 });
    return result;
  });
  syncBuiltinESMExports();
  const downloads = [];
  f.handleHttp = (request, response) => { downloads.push(request.url); response.end('unexpected'); return true; };
  try {
    const ids = ['existing', 'populated-after-mkdir'];
    const appended = await req('append_message', { message: { id: 'conflicts' }, attachmentDownloads: ids.map(attachmentId => ({
      attachmentId, filename: 'different.txt', downloadUrl: '/must-not-download',
    })) });
    assert.equal(appended.status, 'appended');
    for (const id of ids) {
      const path = join(root, id, 'original.txt');
      assert.equal(await bridge.resolveStoredAttachment(groupChatId, id, 'original.txt'), path);
      assert.deepEqual(await readdir(dirname(path)), ['original.txt']);
      assert.equal(await readFile(path, 'utf8'), id === 'existing' ? 'existing bytes' : 'added bytes');
    }
    assert.deepEqual(downloads, []);
    assert.deepEqual(errors.sort(), ids.map(id => `Chat attachment download failed (conflict): ${groupChatId}/${id}`));
    const later = await req('append_message', { message: { id: 'later' } });
    assert.equal(later.seq, 2);
    assert.deepEqual((await readFile(log, 'utf8')).trimEnd().split('\n').map(JSON.parse), [appended, later]
      .map(({ seq, message }) => ({ op: 'append', seq, message })));
  } finally { mkdirHook.mock.restore(); syncBuiltinESMExports(); }
});

test('an error cleaning up after rename does not remove or redownload a published file', async t => {
  const errors = [];
  const { f, req, bridge, dir } = await setup(t, { onError: error => errors.push(error.message) });
  const attachmentDir = join(dir, groupChatId, 'attachments', 'asset');
  const published = join(attachmentDir, 'asset.txt');
  const originalRm = fs.rm;
  let injected = false;
  const rmHook = t.mock.method(fs, 'rm', async (path, ...args) => {
    if (!injected && dirname(path) === attachmentDir && path.endsWith('.tmp')) {
      assert.equal(await readFile(published, 'utf8'), 'complete');
      injected = true;
      throw Object.assign(new Error('injected post-rename cleanup failure'), { code: 'EIO' });
    }
    return originalRm(path, ...args);
  });
  syncBuiltinESMExports();
  let downloads = 0;
  f.handleHttp = (request, response) => { downloads++; response.end('complete'); return true; };
  try {
    assert.equal((await req('append_message', { message: { id: 'test' }, attachmentDownloads: [
      { attachmentId: 'asset', filename: 'asset.txt', downloadUrl: '/download' },
    ] })).status, 'appended');
    assert.equal(await bridge.resolveStoredAttachment(groupChatId, 'asset', 'asset.txt'), published);
    assert.ok(injected);
    assert.deepEqual(await readdir(attachmentDir), ['asset.txt']);
    assert.equal(await readFile(published, 'utf8'), 'complete');
    assert.equal(downloads, 1);
    assert.deepEqual(errors, []);
  } finally { rmHook.mock.restore(); syncBuiltinESMExports(); }
});

test('a synchronous download scheduling failure cannot fail a committed append', async t => {
  const errors = [];
  const { f, req, log } = await setup(t, { onError: error => errors.push(error.message) });
  const originalTimeout = AbortSignal.timeout;
  const timeoutHook = t.mock.method(AbortSignal, 'timeout', ms => {
    if (ms === 90_000) throw new Error('injected failure with private details');
    return originalTimeout(ms);
  });
  const downloads = [];
  f.handleHttp = (request, response) => { downloads.push(request.url); response.end('unexpected'); return true; };
  const fields = { message: { id: 'test' }, publishKey: 'test-key', attachmentDownloads: [
    { attachmentId: 'asset', filename: 'asset.txt', downloadUrl: '/download?ticket=secret' },
  ] };
  let appended;
  try { appended = await req('append_message', fields); }
  finally { timeoutHook.mock.restore(); }
  assert.equal(appended.status, 'appended');
  assert.deepEqual(JSON.parse(await readFile(log, 'utf8')), { op: 'append', seq: 1, message: appended.message });
  assert.deepEqual(await req('append_message', fields), { ...appended, status: 'replay' });
  assert.deepEqual(errors, [`Chat attachment scheduling failed (unavailable): ${groupChatId}`]);
  assert.deepEqual(downloads, []);
});

test('closing the bridge cancels a committed attachment transfer and cleans up the partial file', async t => {
  const errors = [];
  const { f, req, bridge, dir, log } = await setup(t, { onError: error => errors.push(error.message) });
  let response;
  let closed = false;
  f.handleHttp = (request, res, url) => {
    if (url.pathname !== '/slow') return false;
    response = res;
    res.on('close', () => { closed = true; });
    res.write('partial');
    return true;
  };
  const root = join(dir, groupChatId, 'attachments');
  const partial = join(root, 'slow');
  const appended = await req('append_message', { message: { id: 'test' }, attachmentDownloads: [
    { attachmentId: 'slow', filename: 'asset.txt', downloadUrl: '/slow' },
  ] });
  assert.equal(appended.status, 'appended');
  try {
    await until(() => response, 'attachment request');
    const waiting = bridge.resolveStoredAttachment(groupChatId, 'slow', 'asset.txt', new AbortController().signal);
    bridge.close();
    assert.equal(await waiting, undefined);
    await until(() => closed, 'terminal shutdown closes the response');
    await assert.rejects(stat(partial), { code: 'ENOENT' });
    assert.equal(JSON.parse(await readFile(log, 'utf8')).message.id, 'test');
    assert.deepEqual(errors, []);
  } finally { response?.end(); }
});

function watermark(triggerMessageId, fields) {
  const frame = { ...message(), ...fields, messages: [] };
  delete frame.invokedBy;
  if (triggerMessageId === undefined) delete frame.triggerMessageId;
  else frame.triggerMessageId = triggerMessageId;
  return frame;
}
function storedMessage(id, content, fields) {
  return { ...message(content).messages[0], id, ...fields };
}

test('local wakeup reads bound the visible window, preserve order, and support trigger lookup', async t => {
  const { req, dir, f, bridge } = await setup(t);
  for (let i = 1; i <= 28; i++) {
    const metadata = i === 26 ? { presentation: 'remote-agent-outbound' } : undefined;
    assert.equal((await req('append_message', { message: storedMessage(`m-${i}`, `message ${i}`, { metadata }) })).seq, i);
  }
  bridge.close();
  const store = new ChatStore(dir, f.url, new AbortController().signal, assert.fail);
  const read = fields => store.wakeupMessages(groupChatId, { limit: 21, ...fields });
  assert.deepEqual((await read({ afterSeq: 2, throughSeq: 27 })).map(m => m.seq),
    [...Array.from({ length: 20 }, (_, i) => i + 6), 27]);
  assert.deepEqual((await read({ afterSeq: 24, throughSeq: 27 })).map(m => m.seq), [25, 27]);
  assert.deepEqual(await read({ afterSeq: 27, throughSeq: 27 }), []);
  assert.deepEqual((await read({ afterSeq: 27, throughSeq: 28, triggerMessageId: 'm-4', triggerOnly: true })).map(m => m.seq), [4]);
  assert.deepEqual(await read({ triggerMessageId: 'm-26', triggerOnly: true }), []);
});

test('watermark recovery infers missing and empty trigger IDs and injects context without RPCs', async t => {
  const { req, f, bridge, start } = await setup(t);
  const createdAt = '2026-04-01T00:00:00.000Z';
  for (const record of [storedMessage('delivered', 'Excluded lower bound'), storedMessage('prior', 'Prior note'),
    storedMessage('trigger', 'Actual trigger', { createdAt, replyToMessageId: 'prior', questions: ['Which file?', { question: 'How soon?' }] }),
    storedMessage('invisible', 'Should never surface', { metadata: { presentation: 'remote-agent-outbound' } }),
    storedMessage('after', 'Excluded upper bound')]) {
    assert.equal((await req('append_message', { message: record })).ok, true);
  }
  // Reopen so the first sparse frame has to recover from messages.jsonl.
  bridge.close();
  const { bridge: reopened } = await start();
  const seen = [];
  reopened.onThreadMessage(frame => { seen.push(frame); });
  const requests = f.requests.length;
  const marker = f.frames.length;
  for (const [i, id] of [undefined, ''].entries()) {
    const frame = watermark(id, { afterSeq: 1, throughSeq: i === 0 ? 3 : 4, extraContext: 'Cross-chat note', prompt: 'Keep this server reminder.' });
    f.send(frame);
    f.send(frame); // Concurrent replay is acknowledged without hydrating/dispatching again.
    await until(() => f.frames.filter(item => item.type === 'ack' && item.deliveryId === frame.deliveryId).length === 2);
    const hydrated = seen[i];
    assert.equal(hydrated.triggerMessageId, 'trigger');
    assert.deepEqual(hydrated.invokedBy, { userId, userName: 'Alex' });
    assert.deepEqual(hydrated.messages.map(item => item.id), ['prior', 'system:extra-context:trigger', 'trigger']);
    assert.deepEqual(hydrated.messages[1], { id: 'system:extra-context:trigger', kind: 'system', authorName: 'Nia Teams', content: 'Cross-chat note', createdAt });
    assert.match(hydrated.prompt, /^Keep this server reminder\.[\s\S]+Prior note[\s\S]+Cross-chat note[\s\S]+Actual trigger/);
    assert.match(hydrated.prompt, /replyToMessageId: prior/);
    assert.match(hydrated.prompt, /Question: Which file\?[\s\S]+Question: {"question":"How soon\?"}/);
  }
  assert.equal(seen.length, 2);
  assert.equal(f.requests.length, requests);
  assert.deepEqual(f.frames.slice(marker).map(item => item.type), ['ack', 'ack', 'ack', 'ack']);
});

test('trigger-only collects a patched voice transcript and waits for its local files without a second transfer', async t => {
  let prompt;
  const { f, req, dir } = await setup(t, { runner: async context => { prompt = context.prompt; } });
  let voiceResponse;
  const transfers = [];
  f.handleHttp = (request, response, url) => {
    transfers.push(url.pathname);
    if (url.pathname === '/voice') { voiceResponse = response; response.write('voice'); }
    else if (url.pathname === '/file') response.end('file');
    else response.writeHead(404).end();
    return true;
  };
  const attachments = [
    { attachmentId: 'voice', name: 'voice.ogg', mimeType: 'audio/ogg', size: 5 },
    { attachmentId: 'file', name: 'report.txt', mimeType: 'text/plain', size: 4 },
    { attachmentId: 'missing', name: 'missing.txt', mimeType: 'text/plain', size: 9, downloadUrl: '/must-not-download?ticket=private' },
  ];
  const attachmentDownloads = attachments.slice(0, 2).map(a => ({ attachmentId: a.attachmentId, filename: a.name, downloadUrl: `/${a.attachmentId}` }));
  try {
    assert.equal((await req('append_message', { message: storedMessage('voice-message', 'Voice memo', { attachments }), attachmentDownloads })).seq, 1);
    assert.equal((await req('append_message', { message: storedMessage('later-message', 'Unrelated later message') })).seq, 2);
    assert.equal((await req('update_message', { messageId: 'voice-message', patch: { 'attachments.0.transcript': 'This is the transcribed audio.' } })).ok, true);
    await until(() => voiceResponse, 'in-flight local attachment transfer');
    const frame = watermark('voice-message', { afterSeq: 2, triggerOnly: true });
    f.send(frame);
    await until(() => f.frames.some(item => item.type === 'ack' && item.deliveryId === frame.deliveryId), 'push acknowledged');
    assert.equal(prompt, undefined);
    voiceResponse.end();
    await until(() => prompt, 'host prompt with local files');
    assert.match(prompt, /Transcript: This is the transcribed audio\./);
    assert.doesNotMatch(prompt, /Unrelated later message|must-not-download|ticket=private/);
    for (const attachment of attachments.slice(0, 2)) {
      const path = join(dir, groupChatId, 'attachments', attachment.attachmentId, attachment.name);
      assert.ok(prompt.includes(`Local path: ${path}`));
      assert.equal(await readFile(path, 'utf8'), attachment.attachmentId);
    }
    assert.deepEqual(transfers.sort(), ['/file', '/voice']);
    assert.ok(f.rpcs.every(rpc => rpc.method === 'thread.activity'));
  } finally { voiceResponse?.end(); }
});

test('invisible trigger-only deliveries are omitted, while inline legacy frames remain unchanged', async t => {
  const { req, f, bridge } = await setup(t);
  await req('append_message', { message: storedMessage('hidden', 'Local hidden', { metadata: { presentation: 'remote-agent-outbound' } }) });
  const seen = [];
  bridge.onThreadMessage(frame => { seen.push(frame); });
  const sparse = watermark('hidden', { triggerOnly: true, extraContext: 'Supplemental context' });
  const inline = { ...message('Inline server content'), throughSeq: 1, triggerOnly: true, extraContext: 'Do not inject', prompt: 'Original server prompt' };
  f.send(sparse);
  f.send(inline);
  await until(() => seen.length === 2);
  assert.deepEqual(seen[0].messages.map(m => m.id), ['system:extra-context:hidden']);
  assert.equal(seen[0].invokedBy, undefined);
  assert.doesNotMatch(seen[0].prompt, /Local hidden/);
  assert.deepEqual(seen[1], inline);
  assert.deepEqual(f.rpcs, []);
});

test('malformed watermark fields are rejected before dispatch', async t => {
  for (const fields of [{ afterSeq: -1 }, { throughSeq: '2' }, { throughSeq: 0.5 }, { triggerOnly: 'true' }, { extraContext: {} }]) {
    await t.test(JSON.stringify(fields), async t => {
      const { f, bridge } = await setup(t);
      bridge.onThreadMessage(() => assert.fail('malformed frame dispatched'));
      const closed = new Promise(resolve => f.socket.once('close', resolve));
      f.send(watermark('m', { throughSeq: 2, ...fields }));
      assert.equal(await closed, 4400);
    });
  }
});

test('trigger-only watermark without throughSeq requires a nonempty trigger ID', async t => {
  for (const triggerMessageId of [undefined, '']) {
    await t.test(triggerMessageId === undefined ? 'missing trigger ID' : 'empty trigger ID', async t => {
      const { f, bridge } = await setup(t);
      const delivered = [];
      bridge.onThreadMessage(frame => { delivered.push(frame); });
      const closed = new Promise(resolve => f.socket.once('close', resolve));
      const frame = watermark(triggerMessageId, { triggerOnly: true });
      f.send(frame);
      assert.equal(await closed, 4400);
      assert.deepEqual(delivered, []);
      assert.ok(!f.frames.some(item => item.type === 'ack' && item.deliveryId === frame.deliveryId));
    });
  }
});
