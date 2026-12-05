import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import fs, { mkdir, realpath, rename, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { BridgeClient, FileChannel } from '../dist/index.js';
import { openWorkspaceFlags } from '../dist/workspace.js';
import { fixture, message, until } from './helpers.mjs';

const posix = ['linux', 'darwin'].includes(process.platform);
const windows = process.platform === 'win32';
const supported = posix || windows;
async function setup(t, { cwdName = 'workspace', attach = true, create = true } = {}) {
  const f = await fixture(t);
  const cwd = join(await realpath(f.dir), cwdName);
  if (create) await mkdir(cwd);
  const bridge = new BridgeClient(f.credentials, { reconnectBaseMs: 10 });
  const files = attach ? new FileChannel(bridge, f.dir, cwd) : undefined;
  t.after(() => { files?.close(); bridge.close(); });
  const hello = () => f.frames.filter(frame => frame.type === 'hello').at(-1);
  const result = id => f.frames.find(frame => frame.requestId === id && frame.type.startsWith('workspace.'));
  let requestId = 0;
  const send = (type, path, fields) => {
    const id = `workspace-${++requestId}`;
    f.send({ type, protocolVersion: 3, requestId: id, path, ...fields });
    return id;
  };
  const request = async (type, path, fields) => {
    const id = send(type, path, fields);
    await until(() => result(id), id);
    return [id, result(id)];
  };
  const expectError = async (type, path, errorCode, fields) => {
    const [id, frame] = await request(type, path, fields);
    assert.deepEqual(frame, { type: `${type}.result`, protocolVersion: 3, requestId: id, ok: false, errorCode });
  };
  await bridge.start();
  return { f, bridge, files, cwd, hello, send, request, result, expectError };
}

test('openWorkspaceFlags avoids combining O_NOFOLLOW with O_NOFOLLOW_ANY on darwin', () => {
  const DARWIN_O_NOFOLLOW_ANY = 0x20000000;
  const darwinFlags = openWorkspaceFlags('darwin');
  assert.equal(darwinFlags, constants.O_RDONLY | constants.O_NONBLOCK | DARWIN_O_NOFOLLOW_ANY);
  assert.equal(darwinFlags & constants.O_NOFOLLOW, 0);

  const linuxFlags = openWorkspaceFlags('linux');
  assert.equal(linuxFlags, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  assert.equal(linuxFlags & DARWIN_O_NOFOLLOW_ANY, 0);
});

test('workspace.stat opens files with platform openWorkspaceFlags', { skip: !supported }, async t => {
  const { cwd, request } = await setup(t);
  const file = join(cwd, 'check.txt');
  await writeFile(file, 'ok');
  const seenFlags = [];
  const open = fs.open;
  const hook = t.mock.method(fs, 'open', async (path, flags, ...rest) => {
    if (path === file) seenFlags.push(flags);
    return open(path, flags, ...rest);
  });
  syncBuiltinESMExports();
  try {
    const [, frame] = await request('workspace.stat', 'check.txt');
    assert.equal(frame.ok, true);
    assert.deepEqual(seenFlags, [openWorkspaceFlags(process.platform)]);
  } finally { hook.mock.restore(); syncBuiltinESMExports(); }
  if (process.platform === 'darwin') {
    const link = join(cwd, 'direct-link.txt');
    await symlink(file, link);
    await assert.rejects(() => fs.open(link, openWorkspaceFlags('darwin')), { code: 'ELOOP' });
  }
});

test('hello omits live-origin for a bare BridgeClient', async t => {
  const startup = t.mock.method(console, 'error', () => {});
  const { hello, expectError } = await setup(t, { attach: false });
  assert.equal('capabilities' in hello(), false);
  assert.equal(startup.mock.callCount(), 0);
  await expectError('workspace.stat', 'report.txt', 'unavailable');
});

test('hello capability follows handler registration across reconnects', async t => {
  const startup = t.mock.method(console, 'error', () => {});
  const { f, bridge, files, cwd, hello } = await setup(t);
  if (supported) assert.deepEqual(hello().capabilities, ['live-origin']);
  else assert.equal('capabilities' in hello(), false);
  const expectedLogs = supported ? [[`Live-origin file serving enabled (read-only) for ${JSON.stringify(cwd)}`]] : [];
  assert.deepEqual(startup.mock.calls.map(call => call.arguments), expectedLogs);
  files.close();
  const socket = f.socket;
  socket.terminate();
  await until(() => f.socket !== socket && bridge.isReady());
  assert.equal('capabilities' in hello(), false);
  assert.deepEqual(startup.mock.calls.map(call => call.arguments), expectedLogs);
});

test('workspace.stat reports metadata and confines POSIX paths and symlinks', { skip: !posix }, async t => {
  const { f, cwd, request, expectError } = await setup(t);
  const folder = join(cwd, 'shared');
  const file = join(folder, 'report.txt');
  await mkdir(folder); await writeFile(file, 'target');
  const outside = join(f.dir, 'workspace-sibling');
  await mkdir(outside); await writeFile(join(outside, 'private.txt'), 'private');
  await symlink(outside, join(cwd, 'external'));
  await symlink(join(outside, 'missing'), join(cwd, 'dangling'));
  await symlink('shared/report.txt', join(cwd, 'inner'));
  await symlink(file, join(cwd, 'absolute-inner'));
  await symlink('missing', join(cwd, 'internal-dangling'));
  await symlink('loop', join(cwd, 'loop'));
  execFileSync('mkfifo', [join(cwd, 'pipe')]);
  for (const [path, target, isFile] of [['shared/report.txt', file, true], ['inner', file, true], ['absolute-inner', file, true], ['shared', folder, false]]) {
    const [id, frame] = await request('workspace.stat', path);
    const info = await fs.stat(target);
    assert.deepEqual(frame, { type: 'workspace.stat.result', protocolVersion: 3, requestId: id, ok: true, isFile,
      size: isFile ? info.size : 0, modifiedAt: Math.trunc(info.mtimeMs) });
  }
  for (const path of ['missing.txt', 'shared/report.txt/child', 'internal-dangling']) await expectError('workspace.stat', path, 'not_found');
  for (const path of ['', '../private.txt', 'shared/../private.txt', 'shared/./report.txt', '/workspace/report.txt', '\\root', 'x:drive', 'shared\\report.txt', 'bad\0name']) {
    await expectError('workspace.stat', path, 'invalid_path');
  }
  for (const path of ['external/private.txt', 'external/missing.txt', 'dangling', 'loop', 'pipe']) await expectError('workspace.stat', path, 'forbidden');
  assert.equal(f.frames.some(frame => frame.type === 'ack'), false);
});

test('workspace.stat follows an internal Windows junction and rejects a sibling junction', { skip: !windows }, async t => {
  const { f, cwd, request, expectError } = await setup(t);
  const inside = join(cwd, 'Shared'), outside = join(f.dir, 'workspace-sibling');
  await mkdir(inside); await mkdir(outside);
  await writeFile(join(inside, 'report.txt'), 'shared');
  await symlink(inside, join(cwd, 'internal'), 'junction');
  await symlink(outside, join(cwd, 'external'), 'junction');
  const [, frame] = await request('workspace.stat', 'internal/REPORT.txt');
  assert.equal(frame.ok, true);
  assert.equal(frame.size, 6);
  await expectError('workspace.stat', 'external/missing.txt', 'forbidden');
});

test('workspace.stat reports an unavailable working directory', { skip: !supported }, async t => {
  const { expectError } = await setup(t, { create: false });
  await expectError('workspace.stat', 'report.txt', 'unavailable');
});

test('workspace.read streams exact fd bytes with headers and no success WS frame', { skip: !supported }, async t => {
  const { f, cwd, send, request, result } = await setup(t);
  const file = join(cwd, 'file.bin');
  const content = Buffer.alloc(256 * 1024 + 1, 0xe6);
  await writeFile(file, content); await writeFile(join(cwd, 'empty.bin'), '');
  if (!windows) await symlink('file.bin', join(cwd, 'symlink.bin'));
  const posts = [];
  f.handleHttp = async (req, res, url) => {
    if (url.pathname !== '/upload') return false;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    posts.push({ method: req.method, headers: req.headers, ticket: url.searchParams.get('ticket'), body: Buffer.concat(chunks) });
    res.writeHead(204).end(); return true;
  };
  const ids = [send('workspace.read', windows ? 'FILE.bin' : 'symlink.bin', { uploadUrl: `${f.url}/upload?ticket=file`, maxBytes: content.length }),
    send('workspace.read', 'empty.bin', { uploadUrl: '/upload?ticket=empty', maxBytes: 0 })];
  await until(() => posts.length === 2, 'uploads');
  for (const [ticket, path, expected] of [['file', file, content], ['empty', join(cwd, 'empty.bin'), Buffer.alloc(0)]]) {
    const post = posts.find(item => item.ticket === ticket);
    assert.equal(post.method, 'POST');
    assert.equal(post.headers['content-type'], 'application/octet-stream');
    assert.equal(post.headers['x-nia-file-size'], String(expected.length));
    assert.equal(post.headers['x-nia-file-mtime'], String(Math.trunc((await fs.stat(path)).mtimeMs)));
    assert.equal(post.headers.authorization, undefined);
    assert.deepEqual(post.body, expected);
  }
  await request('workspace.stat', 'file.bin');
  assert.ok(ids.every(id => !result(id)));
});

test('workspace.read reports filesystem, origin, redirect, and HTTP failures without leaking paths or tickets', { skip: !supported }, async t => {
  const { f, cwd, expectError } = await setup(t);
  await writeFile(join(cwd, 'present.txt'), 'hello'); await mkdir(join(cwd, 'directory'));
  await writeFile(join(f.dir, 'private.txt'), 'secret');
  if (windows) await symlink(f.dir, join(cwd, 'escape'), 'junction');
  else await symlink('../private.txt', join(cwd, 'escape'));
  const seen = [];
  f.handleHttp = async (req, res, url) => {
    if (!['/error', '/redirect', '/unexpected'].includes(url.pathname)) return false;
    seen.push(url.pathname);
    for await (const _chunk of req) { /* Drain the request. */ }
    if (url.pathname === '/redirect') res.writeHead(307, { Location: '/unexpected' }).end();
    else res.writeHead(503).end();
    return true;
  };
  const uploadUrl = '/error?ticket=secret';
  const read = (path, errorCode, fields) => expectError('workspace.read', path, errorCode, { uploadUrl, maxBytes: 100, ...fields });
  await read('missing.txt', 'not_found');
  await read('present.txt', 'limit_exceeded', { maxBytes: 4 });
  await read(windows ? 'escape/private.txt' : 'escape', 'forbidden');
  await read('directory', 'forbidden');
  await read('../private.txt', 'invalid_path');
  await read('present.txt', 'forbidden', { uploadUrl: 'http://example.test/upload' });
  await read('present.txt', 'forbidden', { uploadUrl: 'https://example.test/upload' });
  await read('present.txt', 'unavailable');
  await read('present.txt', 'unavailable', { uploadUrl: '/redirect?ticket=secret' });
  assert.deepEqual(seen, ['/error', '/redirect']);
});

test('workspace.read rejects a parent symlink swap between path checks and open', { skip: !supported }, async t => {
  const { f, cwd, expectError } = await setup(t);
  const folder = join(cwd, 'shared');
  const file = join(folder, 'report.txt');
  const outside = join(f.dir, 'outside');
  await mkdir(folder); await mkdir(outside);
  await writeFile(file, 'inside'); await writeFile(join(outside, 'report.txt'), 'private');
  let opened = false;
  const open = fs.open;
  const hook = t.mock.method(fs, 'open', async (path, ...args) => {
    if (path === file && !opened) {
      opened = true;
      await rename(folder, join(cwd, 'moved'));
      await symlink(outside, folder, windows ? 'junction' : 'dir');
    }
    return open(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    await expectError('workspace.read', 'shared/report.txt', 'forbidden', { uploadUrl: '/must-not-upload', maxBytes: 100 });
    assert.equal(opened, true);
    assert.equal(f.requests.some(request => request.path === '/must-not-upload'), false);
  } finally { hook.mock.restore(); syncBuiltinESMExports(); }
});

test('workspace.read runs up to eight concurrent uploads without delaying chat acknowledgments or stat', { skip: !supported }, async t => {
  const { f, bridge, cwd, send, request } = await setup(t);
  await writeFile(join(cwd, 'report.txt'), 'hello');
  let completed = 0;
  const held = [];
  f.handleHttp = async (req, res, url) => {
    if (url.pathname !== '/held') return false;
    for await (const _chunk of req) { /* Drain the request. */ }
    await new Promise(resolve => held.push(resolve));
    res.writeHead(204).end(); completed++; return true;
  };
  try {
    for (let i = 0; i < 10; ++i) send('workspace.read', 'report.txt', { uploadUrl: `/held?ticket=${i}`, maxBytes: 5 });
    await until(() => held.length === 8, 'first eight uploads');
    bridge.onThreadMessage(() => {});
    const chat = message(); f.send(chat);
    await until(() => f.frames.some(frame => frame.type === 'ack' && frame.deliveryId === chat.deliveryId));
    const [, meta] = await request('workspace.stat', 'report.txt');
    assert.equal(meta.ok, true);
    assert.equal(held.length, 8);
    held[0](); held[1]();
    await until(() => held.length === 10, 'queued uploads');
  } finally { held.forEach(release => release()); }
  await until(() => completed === 10, 'all uploads');
});

const deferred = () => {
  let resolve;
  const promise = new Promise(ready => { resolve = ready; });
  return { promise, resolve };
};

for (const cause of ['deadline', 'consumer cancellation']) {
  test(`workspace.read stops the stream and closes once during a stalled read: ${cause}`, { skip: !supported }, async t => {
    const { f, cwd, send, result } = await setup(t);
    const path = join(cwd, 'stalled.txt');
    await writeFile(path, 'hello');
    const deadline = new AbortController();
    const timeout = AbortSignal.timeout;
    t.mock.method(AbortSignal, 'timeout', delay => delay === 28_000 ? deadline.signal : timeout(delay));
    const readGate = deferred(), responseGate = deferred();
    let reader, readStarted = false, readOutcome, readSettled = false, closeCalls = 0, closed = false;
    const open = fs.open;
    const hook = t.mock.method(fs, 'open', async (opening, ...args) => {
      const file = await open(opening, ...args);
      if (opening === path) {
        file.read = async () => { readStarted = true; return await readGate.promise; };
        const close = file.close.bind(file);
        file.close = async () => {
          closeCalls++;
          // FileHandle.close waits for any in-flight kernel read.
          await readGate.promise;
          await close();
          closed = true;
        };
      }
      return file;
    });
    syncBuiltinESMExports();
    const fetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      if (new URL(url).pathname !== '/stall') return fetch(url, init);
      reader = init.body.getReader();
      readOutcome = reader.read().then(value => value, error => error);
      await readOutcome;
      readSettled = true;
      await responseGate.promise;
      return new Response(null, { status: 503 });
    });
    try {
      const id = send('workspace.read', 'stalled.txt', { uploadUrl: `${f.url}/stall`, maxBytes: 5 });
      await until(() => readStarted, 'first stalled filesystem read');
      if (cause === 'deadline') {
        const reason = new DOMException('Timed out', 'TimeoutError');
        deadline.abort(reason);
        await until(() => readSettled, 'stream fails before the native read returns');
        assert.equal(await readOutcome, reason);
        await until(() => result(id), 'failure frame before filesystem read or HTTP response returns');
      } else {
        let cancelled = false;
        const cancel = reader.cancel().then(() => { cancelled = true; });
        await until(() => cancelled && readSettled, 'consumer cancels before the native read returns');
        await cancel;
        assert.deepEqual(await readOutcome, { done: true, value: undefined });
      }
      assert.equal(closeCalls, 1);
      assert.equal(closed, false);
      readGate.resolve({ bytesRead: 5 });
      responseGate.resolve();
      await until(() => closed && result(id));
      assert.deepEqual(result(id), { type: 'workspace.read.result', protocolVersion: 3, requestId: id, ok: false, errorCode: 'unavailable' });
      assert.equal(closeCalls, 1);
    } finally {
      deadline.abort();
      readGate.resolve({ bytesRead: 0 }); responseGate.resolve();
      hook.mock.restore(); syncBuiltinESMExports();
    }
  });
}

test('workspace.read hands off released slots past cancelled waiters without losing or creating capacity', { skip: !supported }, async t => {
  const { f, cwd, send, result } = await setup(t);
  await writeFile(join(cwd, 'queue.txt'), 'hello');
  const deadlines = [];
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', delay => {
    if (delay !== 28_000) return timeout(delay);
    const controller = new AbortController();
    deadlines.push(controller);
    return controller.signal;
  });
  let abortOnHandoff;
  const any = AbortSignal.any;
  t.mock.method(AbortSignal, 'any', signals => {
    const combined = any(signals);
    const deadline = deadlines.find(controller => signals.includes(controller.signal));
    if (deadline) {
      const remove = combined.removeEventListener.bind(combined);
      combined.removeEventListener = (type, ...args) => {
        // Abort just after dequeue and before the queued abort listener is detached.
        if (type === 'abort' && deadline === abortOnHandoff && !combined.aborted) deadline.abort();
        return remove(type, ...args);
      };
    }
    return combined;
  });
  const held = new Map();
  const cancelled = [];
  f.handleHttp = async (req, res, url) => {
    if (url.pathname !== '/queue') return false;
    for await (const _chunk of req) { /* Drain the request. */ }
    await new Promise(resolve => held.set(url.searchParams.get('ticket'), resolve));
    res.writeHead(204).end(); return true;
  };
  const enqueue = async ticket => {
    const index = deadlines.length;
    const id = send('workspace.read', 'queue.txt', { uploadUrl: `/queue?ticket=${ticket}`, maxBytes: 5 });
    await until(() => deadlines.length > index, 'request received');
    return { id, deadline: deadlines[index] };
  };
  try {
    for (let i = 0; i < 8; i++) await enqueue(String(i));
    await until(() => held.size === 8, 'eight active uploads');
    cancelled.push(await enqueue('cancel-before'), await enqueue('cancel-during'));
    const first = await enqueue('first');
    const second = await enqueue('second');
    const third = await enqueue('third');
    cancelled[0].deadline.abort();
    abortOnHandoff = cancelled[1].deadline;
    held.get('0')();
    await until(() => held.has('first'), 'first live waiter receives released slot');
    assert.equal(held.size, 9);
    held.get('1')();
    await until(() => held.has('second'), 'second live waiter receives released slot');
    assert.equal(held.size, 10);
    held.get('first')();
    await until(() => held.has('third'), 'third live waiter receives released slot');
    assert.equal(held.size, 11);
    assert.ok([first, second, third].every(({ id }) => result(id) === undefined));
    await until(() => cancelled.every(({ id }) => result(id)?.errorCode === 'unavailable'), 'cancelled waiters receive errors');
  } finally { held.forEach(release => release()); }
});
