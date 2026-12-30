import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import fs, { mkdir, realpath, rename, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { BridgeSupervisor, assertAllowedTransferUrl } from '../dist/index.js';
import { liveOriginSupported, openWorkspaceFlags, streamOriginFile, workspaceHandler } from '../dist/workspace.js';
import { json, readJson, server, session, sse, temp, waitFor } from './helpers.mjs';

const posix = ['linux', 'darwin'].includes(process.platform);
const windows = process.platform === 'win32';
const supported = posix || windows;

async function setup(t, { cwdName = 'workspace', create = true, excludedSubdir } = {}) {
  const dir = await realpath(await temp(t));
  const cwd = join(dir, cwdName);
  if (create) await mkdir(cwd);
  const excludedDir = excludedSubdir ? join(cwd, excludedSubdir) : undefined;
  if (excludedDir) await mkdir(excludedDir, { recursive: true });
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, 'bearer', { mode: 0o600 });

  const results = [];
  const streams = [];
  const requests = [];
  let stream;
  let handleHttp;
  const baseUrl = await server(t, async (req, res, url) => {
    requests.push({ method: req.method, path: url.pathname, search: url.search });
    if (url.pathname === '/api/bridge/stream') {
      streams.push(url.searchParams.get('capabilities'));
      stream = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
      return;
    }
    if (url.pathname === '/api/bridge/origin-result') {
      results.push(await readJson(req));
      return json(res, { ok: true });
    }
    if (url.pathname === '/api/bridge/contract') {
      return json(res, { systemPrompt: '', tools: [], eventSeq: 0 });
    }
    if (url.pathname === '/api/bridge/events') {
      const body = await readJson(req);
      return json(res, { ok: true, ackSeq: body.events.at(-1).seq });
    }
    if (handleHttp && await handleHttp(req, res, url)) return;
    res.writeHead(404).end();
  });

  const dispatches = [];
  const originPlugins = excludedDir ? [() => ({
    excludesWorkspaceTarget: target => target === excludedDir || target.startsWith(`${excludedDir}/`),
  })] : undefined;
  const supervisor = new BridgeSupervisor({
    baseUrl, tokenFile, cwd, originPlugins,
    createAdapter: ({ uplink }) => ({
      async dispatch(command) {
        dispatches.push(command.deliveries[0].id);
        await uplink.waitForAck(uplink.emit('ack', { deliveryId: command.deliveries[0].id }));
      },
      cancel() {}, isActive: () => false, close() {},
    }),
  });
  t.after(() => supervisor.close());
  void supervisor.start();
  await waitFor(() => stream, 5000);

  let requestId = 0;
  const send = (type, path, fields = {}) => {
    const id = `workspace-${++requestId}`;
    stream.write(sse('origin_request', { type, protocolVersion: 3, requestId: id, path, ...fields }));
    return id;
  };
  const result = id => results.find(frame => frame.requestId === id);
  const request = async (type, path, fields = {}) => {
    const id = send(type, path, fields);
    await waitFor(() => result(id), 5000);
    return [id, result(id)];
  };
  const expectError = async (type, path, errorCode, fields = {}) => {
    const [id, frame] = await request(type, path, fields);
    assert.deepEqual(frame, { type: `${type}.result`, protocolVersion: 3, requestId: id, ok: false, errorCode });
  };
  return {
    dir, cwd, baseUrl, supervisor, stream, streams, requests, results, dispatches,
    send, request, result, expectError, setHandleHttp: fn => { handleHttp = fn; },
  };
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
});

test('workspace.stat reports metadata, confines POSIX paths/symlinks, and honors plugin exclusions', { skip: !posix }, async t => {
  const { dir, cwd, request, expectError } = await setup(t, { excludedSubdir: 'chat-store' });
  const folder = join(cwd, 'shared');
  const file = join(folder, 'report.txt');
  await mkdir(folder); await writeFile(file, 'target');
  const outside = join(dir, 'workspace-sibling');
  await mkdir(outside); await writeFile(join(outside, 'private.txt'), 'private');
  await symlink(outside, join(cwd, 'external'));
  await symlink(join(outside, 'missing'), join(cwd, 'dangling'));
  await symlink('shared/report.txt', join(cwd, 'inner'));
  await symlink(file, join(cwd, 'absolute-inner'));
  await symlink('missing', join(cwd, 'internal-dangling'));
  await symlink('loop', join(cwd, 'loop'));
  await symlink(join(cwd, 'chat-store'), join(cwd, 'sneaky-chat-link'));
  await writeFile(join(cwd, 'chat-store', 'secret.jsonl'), 'private-chat', { mode: 0o600 });
  execFileSync('mkfifo', [join(cwd, 'pipe')]);

  for (const [path, target, isFile] of [['shared/report.txt', file, true], ['inner', file, true], ['absolute-inner', file, true], ['shared', folder, false]]) {
    const [id, frame] = await request('workspace.stat', path);
    const info = await fs.stat(target);
    assert.deepEqual(frame, {
      type: 'workspace.stat.result', protocolVersion: 3, requestId: id, ok: true, isFile,
      size: isFile ? info.size : 0, modifiedAt: Math.trunc(info.mtimeMs),
    });
  }
  for (const path of ['missing.txt', 'shared/report.txt/child', 'internal-dangling']) await expectError('workspace.stat', path, 'not_found');
  for (const path of ['', '../private.txt', 'shared/../private.txt', 'shared/./report.txt', '/workspace/report.txt', '\\root', 'x:drive', 'shared\\report.txt', 'bad\0name']) {
    await expectError('workspace.stat', path, 'invalid_path');
  }
  for (const path of ['external/private.txt', 'external/missing.txt', 'dangling', 'loop', 'pipe', 'chat-store', 'chat-store/secret.jsonl', 'sneaky-chat-link/secret.jsonl']) {
    await expectError('workspace.stat', path, 'forbidden');
  }
});

test('workspace.stat reports an unavailable working directory', { skip: !supported }, async t => {
  const { expectError } = await setup(t, { create: false });
  await expectError('workspace.stat', 'report.txt', 'unavailable');
});

test('workspace.read streams exact fd bytes with headers and no origin-result on success', { skip: !supported }, async t => {
  const { baseUrl, cwd, send, request, result, setHandleHttp } = await setup(t);
  const file = join(cwd, 'file.bin');
  const content = Buffer.alloc(256 * 1024 + 1, 0xe6);
  await writeFile(file, content); await writeFile(join(cwd, 'empty.bin'), '');
  if (!windows) await symlink('file.bin', join(cwd, 'symlink.bin'));
  const posts = [];
  setHandleHttp(async (req, res, url) => {
    if (url.pathname !== '/upload') return false;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    posts.push({ method: req.method, headers: req.headers, ticket: url.searchParams.get('ticket'), body: Buffer.concat(chunks) });
    res.writeHead(204).end();
    return true;
  });
  const ids = [
    send('workspace.read', windows ? 'FILE.bin' : 'symlink.bin', { uploadUrl: `${baseUrl}/upload?ticket=file`, maxBytes: content.length }),
    send('workspace.read', 'empty.bin', { uploadUrl: '/upload?ticket=empty', maxBytes: 0 }),
  ];
  await waitFor(() => posts.length === 2, 5000);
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

test('workspace.read reports filesystem, origin, redirect, and HTTP failures cleanly', { skip: !supported }, async t => {
  const { dir, cwd, expectError, setHandleHttp } = await setup(t);
  await writeFile(join(cwd, 'present.txt'), 'hello'); await mkdir(join(cwd, 'directory'));
  await writeFile(join(dir, 'private.txt'), 'secret');
  if (windows) await symlink(dir, join(cwd, 'escape'), 'junction');
  else await symlink('../private.txt', join(cwd, 'escape'));
  const seen = [];
  setHandleHttp(async (req, res, url) => {
    if (!['/error', '/redirect', '/unexpected'].includes(url.pathname)) return false;
    seen.push(url.pathname);
    for await (const _chunk of req) { /* drain */ }
    if (url.pathname === '/redirect') res.writeHead(307, { Location: '/unexpected' }).end();
    else res.writeHead(503).end();
    return true;
  });
  const uploadUrl = '/error?ticket=secret';
  const read = (path, errorCode, fields) => expectError('workspace.read', path, errorCode, { uploadUrl, maxBytes: 100, ...fields });
  await read('missing.txt', 'not_found');
  await read('present.txt', 'limit_exceeded', { maxBytes: 4 });
  await read(windows ? 'escape/private.txt' : 'escape', 'forbidden');
  await read('directory', 'forbidden');
  await read('../private.txt', 'invalid_path');
  await read('present.txt', 'forbidden', { uploadUrl: 'http://example.test/upload' });
  await read('present.txt', 'forbidden', { uploadUrl: 'https://example.test/upload' });
  await read('present.txt', 'unavailable', { uploadUrl: '' });
  await read('present.txt', 'unavailable', { uploadUrl: '   ' });
  await read('present.txt', 'unavailable');
  await read('present.txt', 'unavailable', { uploadUrl: '/redirect?ticket=secret' });
  assert.deepEqual(seen, ['/error', '/redirect']);
});

test('assertAllowedTransferUrl and workspaceHandler reject empty or whitespace uploadUrl without uploading', { skip: !supported }, async t => {
  const { dir, cwd, baseUrl, requests, expectError } = await setup(t);
  await writeFile(join(cwd, 'present.txt'), 'hello');
  assert.throws(() => assertAllowedTransferUrl('', baseUrl), /Invalid file transfer URL/);
  assert.throws(() => assertAllowedTransferUrl('   ', baseUrl), /Invalid file transfer URL/);
  assert.throws(() => assertAllowedTransferUrl('', baseUrl, { sameOrigin: true }), /Invalid file transfer URL/);

  // Through BridgeSupervisor: empty/whitespace uploadUrl fails without POSTing to /
  const beforeRootPosts = requests.filter(r => r.method === 'POST' && r.path === '/').length;
  await expectError('workspace.read', 'present.txt', 'unavailable', { uploadUrl: '', maxBytes: 100 });
  await expectError('workspace.read', 'present.txt', 'unavailable', { uploadUrl: '   ', maxBytes: 100 });
  assert.equal(requests.filter(r => r.method === 'POST' && r.path === '/').length, beforeRootPosts);

  // Direct workspaceHandler call: assertAllowedTransferUrl blocks empty/whitespace uploadUrl too
  let fetchCalls = 0;
  const handler = workspaceHandler(cwd, baseUrl, undefined, async () => { fetchCalls++; return new Response(null, { status: 204 }); });
  for (const uploadUrl of ['', '   ']) {
    const res = await handler({
      type: 'workspace.read', protocolVersion: 3, requestId: 'direct-empty',
      path: 'present.txt', uploadUrl, maxBytes: 100,
    }, new AbortController().signal);
    assert.deepEqual(res, {
      type: 'workspace.read.result', protocolVersion: 3, requestId: 'direct-empty', ok: false, errorCode: 'forbidden',
    });
  }
  assert.equal(fetchCalls, 0);
  void dir;
});

test('workspace.read rejects a parent symlink swap between path checks and open', { skip: !supported }, async t => {
  const { dir, cwd, expectError, requests } = await setup(t);
  const folder = join(cwd, 'shared');
  const file = join(folder, 'report.txt');
  const outside = join(dir, 'outside');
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
    assert.equal(requests.some(request => request.path === '/must-not-upload'), false);
  } finally { hook.mock.restore(); syncBuiltinESMExports(); }
});

test('workspace.read runs up to eight concurrent uploads without delaying dispatch or stat', { skip: !supported }, async t => {
  const { cwd, stream, send, request, dispatches, setHandleHttp } = await setup(t);
  await writeFile(join(cwd, 'report.txt'), 'hello');
  let completed = 0;
  const held = [];
  setHandleHttp(async (req, res, url) => {
    if (url.pathname !== '/held') return false;
    for await (const _chunk of req) { /* drain */ }
    await new Promise(resolve => held.push(resolve));
    res.writeHead(204).end();
    completed++;
    return true;
  });
  try {
    for (let i = 0; i < 10; ++i) send('workspace.read', 'report.txt', { uploadUrl: `/held?ticket=${i}`, maxBytes: 5 });
    await waitFor(() => held.length === 8, 5000);

    // SSE dispatch MUST NOT be blocked by 8 active slow workspace.read uploads!
    stream.write(sse('dispatch', { sessionId: session, eventSeq: 0, turnId: 'turn-1', deliveries: [{ id: 'd1', text: 'hi' }] }));
    await waitFor(() => dispatches.includes('d1'), 5000);

    // workspace.stat uses its own limiter and succeeds immediately
    const [, meta] = await request('workspace.stat', 'report.txt');
    assert.equal(meta.ok, true);
    assert.equal(held.length, 8);

    held[0](); held[1]();
    await waitFor(() => held.length === 10, 5000);
  } finally { held.forEach(release => release()); }
  await waitFor(() => completed === 10, 5000);
});

const deferred = () => {
  let resolve;
  const promise = new Promise(ready => { resolve = ready; });
  return { promise, resolve };
};

for (const cause of ['deadline', 'consumer cancellation']) {
  test(`workspace.read stops stream and closes once during stalled read: ${cause}`, { skip: !supported }, async t => {
    const { baseUrl, cwd, send, result } = await setup(t);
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
          await readGate.promise;
          await close();
          closed = true;
        };
      }
      return file;
    });
    syncBuiltinESMExports();
    const origFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      if (new URL(url).pathname !== '/stall') return origFetch(url, init);
      reader = init.body.getReader();
      readOutcome = reader.read().then(value => value, error => error);
      await readOutcome;
      readSettled = true;
      await responseGate.promise;
      return new Response(null, { status: 503 });
    });
    try {
      const id = send('workspace.read', 'stalled.txt', { uploadUrl: `${baseUrl}/stall`, maxBytes: 5 });
      await waitFor(() => readStarted, 5000);
      if (cause === 'deadline') {
        const reason = new DOMException('Timed out', 'TimeoutError');
        deadline.abort(reason);
        await waitFor(() => readSettled, 5000);
        assert.equal(await readOutcome, reason);
        await waitFor(() => result(id), 5000);
      } else {
        let cancelled = false;
        const cancel = reader.cancel().then(() => { cancelled = true; });
        await waitFor(() => cancelled && readSettled, 5000);
        await cancel;
        assert.deepEqual(await readOutcome, { done: true, value: undefined });
      }
      assert.equal(closeCalls, 1);
      assert.equal(closed, false);
      readGate.resolve({ bytesRead: 5 });
      responseGate.resolve();
      await waitFor(() => closed && result(id), 5000);
      assert.deepEqual(result(id), { type: 'workspace.read.result', protocolVersion: 3, requestId: id, ok: false, errorCode: 'unavailable' });
      assert.equal(closeCalls, 1);
    } finally {
      deadline.abort();
      readGate.resolve({ bytesRead: 0 }); responseGate.resolve();
      hook.mock.restore(); syncBuiltinESMExports();
    }
  });
}

test('liveOriginSupported matches platform', () => {
  assert.equal(liveOriginSupported, supported);
});

test('workspace.read advertises live-origin-range and supports ranged reads including files larger than maxBytes', { skip: !supported }, async t => {
  const { baseUrl, cwd, streams, send, request, result, expectError, setHandleHttp } = await setup(t);
  assert.deepEqual(streams, ['file-transfer,live-origin,live-origin-range']);

  const file = join(cwd, 'large.bin');
  // 200 KiB + 17 bytes with distinct byte pattern per position (spans multiple 64 KiB chunks)
  const content = Buffer.alloc(200 * 1024 + 17);
  for (let i = 0; i < content.length; i++) content[i] = (i * 31 + 7) & 0xff;
  await writeFile(file, content);
  const expectedMtime = String(Math.trunc((await fs.stat(file)).mtimeMs));

  const posts = [];
  setHandleHttp(async (req, res, url) => {
    if (url.pathname !== '/upload') return false;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    posts.push({
      method: req.method,
      headers: req.headers,
      ticket: url.searchParams.get('ticket'),
      body: Buffer.concat(chunks),
    });
    res.writeHead(204).end();
    return true;
  });

  // Whole-file read still rejects when file size exceeds maxBytes
  await expectError('workspace.read', 'large.bin', 'limit_exceeded', { uploadUrl: '/upload?ticket=too-big', maxBytes: 100 * 1024 });

  // Ranged reads on a file larger than maxBytes: start, multi-chunk middle, tail, clamped EOF, offset===size, offset>size, length===0
  const cases = [
    { ticket: 'head', offset: 0, length: 2, maxBytes: 1024, expected: content.subarray(0, 2) },
    { ticket: 'middle-multi-chunk', offset: 13_579, length: 100 * 1024, maxBytes: 100 * 1024, expected: content.subarray(13_579, 13_579 + 100 * 1024) },
    { ticket: 'tail-exact', offset: content.length - 17, length: 17, maxBytes: 64, expected: content.subarray(content.length - 17) },
    { ticket: 'clamped-eof', offset: content.length - 10, length: 100, maxBytes: 100, expected: content.subarray(content.length - 10) },
    { ticket: 'offset-at-eof', offset: content.length, length: 64, maxBytes: 64, expected: Buffer.alloc(0) },
    { ticket: 'offset-past-eof', offset: content.length + 500, length: 64, maxBytes: 64, expected: Buffer.alloc(0) },
    { ticket: 'zero-length', offset: 123, length: 0, maxBytes: 0, expected: Buffer.alloc(0) },
  ];

  const ids = cases.map(c =>
    send('workspace.read', 'large.bin', {
      uploadUrl: `${baseUrl}/upload?ticket=${c.ticket}`,
      maxBytes: c.maxBytes,
      offset: c.offset,
      length: c.length,
    }),
  );
  await waitFor(() => posts.length === cases.length, 5000);

  for (const c of cases) {
    const post = posts.find(p => p.ticket === c.ticket);
    assert.ok(post, `missing upload for ${c.ticket}`);
    assert.equal(post.method, 'POST');
    assert.equal(post.headers['content-type'], 'application/octet-stream');
    assert.equal(post.headers['content-length'], String(c.expected.length));
    assert.equal(post.headers['x-nia-file-size'], String(c.expected.length));
    assert.equal(post.headers['x-nia-file-mtime'], expectedMtime);
    assert.equal(post.headers.authorization, undefined);
    assert.deepEqual(post.body, c.expected, `body mismatch for ${c.ticket}`);
  }
  await request('workspace.stat', 'large.bin');
  assert.ok(ids.every(id => !result(id)), 'successful ranged reads must not post origin-result');
});

test('workspace.read rejects invalid offset/length combinations without uploading', { skip: !supported }, async t => {
  const { cwd, expectError, requests, setHandleHttp } = await setup(t);
  await writeFile(join(cwd, 'sample.txt'), '0123456789');
  setHandleHttp(async (_req, res, url) => {
    if (url.pathname === '/upload') {
      res.writeHead(204).end();
      return true;
    }
    return false;
  });

  const invalidCases = [
    { offset: 0 },
    { length: 4 },
    { offset: -1, length: 4 },
    { offset: 0, length: -1 },
    { offset: 1.5, length: 4 },
    { offset: 0, length: 2.5 },
    { offset: Number.MAX_SAFE_INTEGER + 1, length: 4 },
    { offset: 0, length: Number.MAX_SAFE_INTEGER + 1 },
    { offset: '0', length: 4 },
    { offset: 0, length: '4' },
    { offset: null, length: 4 },
    { offset: 0, length: null },
    { offset: 0, length: 5, maxBytes: 4 },
  ];

  for (const fields of invalidCases) {
    await expectError('workspace.read', 'sample.txt', 'unavailable', {
      uploadUrl: '/upload',
      maxBytes: 10,
      ...fields,
    });
  }
  assert.equal(requests.some(r => r.path === '/upload'), false);
});

test('streamOriginFile validates range bounds, rejects mid-read truncation, and skips file.read for zero-length slices', { skip: !supported }, async t => {
  const dir = await realpath(await temp(t));
  const path = join(dir, 'slice.bin');
  await writeFile(path, 'abcdefghij');
  const url = new URL('http://127.0.0.1/upload');

  const handle = await fs.open(path, openWorkspaceFlags());
  try {
    // Invalid ranges throw limit_exceeded
    for (const badRange of [
      { offset: -1, length: 2 },
      { offset: 0, length: -1 },
      { offset: 1.5, length: 2 },
      { offset: 0, length: 2.5 },
      { offset: 0, length: 6 }, // length > maxBytes(5)
    ]) {
      await assert.rejects(
        streamOriginFile(handle, url, 5, new AbortController().signal, () => {}, async () => assert.fail('must not fetch'), badRange),
        err => err?.code === 'limit_exceeded',
      );
    }

    // Zero-length slice (offset >= size and length === 0) must not call file.read
    let readCalls = 0;
    const origRead = handle.read.bind(handle);
    handle.read = async (...args) => { readCalls++; return origRead(...args); };
    const uploadedHeaders = [];
    const okFetch = async (_u, init) => {
      uploadedHeaders.push(init.headers);
      return new Response(null, { status: 204 });
    };
    await streamOriginFile(handle, url, 5, new AbortController().signal, () => {}, okFetch, { offset: 10, length: 5 });
    await streamOriginFile(handle, url, 5, new AbortController().signal, () => {}, okFetch, { offset: 0, length: 0 });
    assert.equal(readCalls, 0);
    assert.equal(uploadedHeaders.length, 2);
    for (const headers of uploadedHeaders) {
      assert.equal(headers['Content-Length'], '0');
      assert.equal(headers['X-Nia-File-Size'], '0');
    }

    // Mid-read truncation (bytesRead === 0 before sliceLength satisfied) rejects
    handle.read = async () => ({ bytesRead: 0, buffer: Buffer.alloc(0) });
    const drainFetch = async (_u, init) => {
      for await (const _chunk of init.body) { /* drain */ }
      return new Response(null, { status: 204 });
    };
    await assert.rejects(
      streamOriginFile(handle, url, 5, new AbortController().signal, () => {}, drainFetch, { offset: 2, length: 4 }),
      /File changed size/,
    );
  } finally {
    await handle.close();
  }
});
