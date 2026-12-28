import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';

// Load the actual Windows branch in this isolated test file without depending on
// a Windows filesystem or symlink-creation privileges on the test runner.
const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
const { workspaceHandler, liveOriginSupported, openWorkspaceFlags, ChatStore } = await (async () => {
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const [workspace, chatStore] = await Promise.all([
      import('../dist/workspace.js'),
      import('../dist/chat-store.js'),
    ]);
    return { ...workspace, ...chatStore };
  } finally { Object.defineProperty(process, 'platform', originalPlatform); }
})();
const w = String.raw;
const root = w`C:\Work`;
const serverUrl = 'https://example.test';
const key = path => path.replaceAll('/', '\\').replace(/^\\\\\?\\UNC\\/iu, '\\\\').replace(/^\\\\\?\\/u, '').toLowerCase();
const stats = (type, ino, dev = 4n) => ({
  ino, dev, size: 7, mtimeMs: 1234.9,
  isFile: () => type === 'file', isDirectory: () => type === 'dir', isSymbolicLink: () => type === 'link',
});
const dir = stats('dir', 3n);
const file = stats('file', 9_007_199_254_740_992n);
const link = stats('link', 5n);

function mockFs(t, cwd = root, canonicalRoot = cwd, { directoryOpenError = 'EISDIR', exclude } = {}) {
  const entries = new Map([[key(canonicalRoot), { info: dir }]]);
  const set = (path, info, destination) => entries.set(key(path), { info, destination });
  const opens = [];
  let closes = 0;
  const missing = () => Object.assign(new Error('missing test entry'), { code: 'ENOENT' });
  const entry = path => {
    const match = entries.get(key(path));
    if (!match) throw missing();
    return match;
  };
  const hooks = [
    t.mock.method(fs, 'lstat', async path => entry(path).info),
    t.mock.method(fs, 'realpath', async path => {
      if (key(path) === key(cwd) || key(path) === key(canonicalRoot)) return canonicalRoot;
      entry(path);
      return path;
    }),
    t.mock.method(fs, 'readlink', async path => entry(path).destination),
    t.mock.method(fs, 'open', async (path, flags) => {
      opens.push({ path, flags });
      const { info } = entry(path);
      if (info.isDirectory()) throw Object.assign(new Error('Windows cannot open directory for reading'), { code: directoryOpenError });
      return { async stat() { return info; }, async close() { closes++; } };
    }),
  ];
  syncBuiltinESMExports();
  t.after(() => { hooks.forEach(hook => hook.mock.restore()); syncBuiltinESMExports(); });
  const handler = workspaceHandler(cwd, serverUrl, exclude);
  const stat = path => handler({ type: 'workspace.stat', protocolVersion: 3, requestId: 'stat', path }, new AbortController().signal);
  const read = path => handler({
    type: 'workspace.read', protocolVersion: 3, requestId: 'read', path,
    uploadUrl: '/must-not-upload', maxBytes: 100,
  }, new AbortController().signal);
  return { set, stat, read, opens, closes: () => closes };
}

test('Windows enables liveOriginSupported and uses O_RDONLY', () => {
  assert.equal(liveOriginSupported, true);
  assert.equal(openWorkspaceFlags('win32'), constants.O_RDONLY);
});

for (const directoryOpenError of ['EISDIR', 'EPERM']) {
  test(`Windows reports directory metadata and forbids reads without open (${directoryOpenError})`, async t => {
    const mock = mockFs(t, root, root, { directoryOpenError });
    mock.set(w`C:\Work\nested`, dir);
    assert.deepEqual(await mock.stat('nested'), {
      type: 'workspace.stat.result', protocolVersion: 3, requestId: 'stat', ok: true, isFile: false, size: 0, modifiedAt: 1234,
    });
    assert.deepEqual(await mock.read('nested'), {
      type: 'workspace.read.result', protocolVersion: 3, requestId: 'read', ok: false, errorCode: 'forbidden',
    });
    assert.deepEqual(mock.opens, []);
  });
}

for (const [name, resolved] of [
  ['became a link', undefined],
  ['escaped the workspace', w`C:\Worker\nested`],
  ['resolved to an excluded path', w`\\?\C:\Work\nested`],
]) {
  test(`Windows rejects a directory that ${name} during revalidation`, async t => {
    const target = w`C:\Work\nested`;
    const mock = mockFs(t, root, root, { exclude: async path => path === w`\\?\C:\Work\nested` });
    mock.set(target, dir);
    const realpath = fs.realpath, lstat = fs.lstat;
    let selected = false, checks = 0;
    const hook = t.mock.method(fs, 'realpath', async path => {
      if (path === target) {
        if (selected && resolved) return resolved;
        selected = true;
      }
      return realpath(path);
    });
    const statHook = t.mock.method(fs, 'lstat', async (...args) => {
      if (!resolved && selected && args[0] === target && ++checks === 2) return link;
      return lstat(...args);
    });
    syncBuiltinESMExports();
    try {
      assert.equal((await mock.stat('nested')).errorCode, 'forbidden');
      assert.deepEqual(mock.opens, []);
    } finally { hook.mock.restore(); statHook.mock.restore(); syncBuiltinESMExports(); }
  });
}

test('Windows traverses internal links with mixed separators, casing and extended paths', async t => {
  const mock = mockFs(t, root, w`\\?\C:\Work`);
  mock.set(w`C:\Work\nested`, dir);
  mock.set(w`C:\Work\nested\leaf`, dir);
  mock.set(w`C:\Work\nested\report.txt`, file);
  mock.set(w`C:\Work\relative`, link, w`nested/leaf\../report.txt`);
  mock.set(w`C:\Work\absolute`, link, w`c:/woRK/nested\REPORT.txt`);
  mock.set(w`C:\Work\extended`, link, w`\\?\c:\WORK\nested\report.txt`);
  mock.set(w`C:\Work\at-root`, link, w`c:\work`);
  for (const path of ['nested/report.txt', 'relative', 'absolute', 'extended', 'at-root/nested/report.txt']) {
    assert.equal((await mock.stat(path)).ok, true, path);
  }
  assert.equal((await mock.stat('at-root')).isFile, false);
});

test('Windows rejects external links before opening, including dangling UNC targets', async t => {
  const mock = mockFs(t);
  mock.set(w`C:\Work\nested`, dir);
  const escapes = [
    w`C:\Worker\report.txt`, w`D:\Work\report.txt`, w`\\?\C:\Work2\report.txt`,
    w`\\server\share\report.txt`, w`\\?\UNC\server\share\report.txt`,
    w`\\.\C:\Work\report.txt`, w`\Work\report.txt`, w`C:report.txt`,
    w`C:\Work\..\elsewhere\report.txt`, w`..\elsewhere/report.txt`, w`nested\AUX.txt`,
  ];
  for (const [i, destination] of escapes.entries()) {
    const name = `escape-${i}`;
    mock.set(`${root}\\${name}`, link, destination);
    assert.equal((await mock.stat(name)).errorCode, 'forbidden', destination);
  }
  for (const path of ['nested/file.txt:stream', 'NUL.txt', 'nested/COM¹', 'nested/file.txt.', 'nested/file.txt ']) {
    assert.equal((await mock.stat(path)).errorCode, 'invalid_path', path);
  }
  assert.deepEqual(mock.opens, []);
});

test('Windows accepts an internal extended UNC link and rejects other hosts, shares and prefix collisions', async t => {
  const unc = w`\\Server\Share\Work`;
  const mock = mockFs(t, unc, w`\\?\UNC\Server\Share\Work`);
  mock.set(`${unc}\\report.txt`, file);
  mock.set(`${unc}\\internal`, link, w`//server/SHARE/work/report.txt`);
  mock.set(`${unc}\\internal-extended`, link, w`\\?\unc\server\share\work\report.txt`);
  const escapes = [w`\\server\share\worker\report.txt`, w`\\server\shares\work\report.txt`, w`\\other\share\work\report.txt`];
  assert.equal((await mock.stat('internal')).ok, true);
  assert.equal((await mock.stat('internal-extended')).ok, true);
  for (const [i, destination] of escapes.entries()) {
    const path = `escape-${i}`;
    mock.set(`${unc}\\${path}`, link, destination);
    assert.equal((await mock.stat(path)).errorCode, 'forbidden', destination);
  }
  assert.equal(mock.opens.length, 2);
});

for (const [name, { opened = file, current = file, resolved } = {}] of [
  ['opened inode differs', { opened: stats('file', file.ino + 1n) }],
  ['current inode differs', { current: stats('file', file.ino + 1n) }],
  ['volume differs', { opened: stats('file', file.ino, 5n) }],
  ['handle type differs', { opened: stats('dir', file.ino) }],
  ['handle inode is unavailable', { opened: stats('file', 0n) }],
  ['final component became a symlink', { current: link }],
  ['resolved path escaped via a parent junction', { resolved: w`\\?\C:\Worker\report.txt` }],
]) {
  test(`Windows rejects post-open change and closes the file: ${name}`, async t => {
    const mock = mockFs(t);
    const target = w`C:\Work\report.txt`;
    mock.set(target, file);
    const open = fs.open, realpath = fs.realpath;
    let afterOpen = false;
    const openHook = t.mock.method(fs, 'open', async (...args) => {
      const handle = await open(...args);
      afterOpen = true;
      mock.set(target, current);
      return { ...handle, async stat() { return opened; } };
    });
    const realpathHook = t.mock.method(fs, 'realpath', async path => afterOpen && path === target && resolved ? resolved : realpath(path));
    const fetchHook = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected upload'); });
    syncBuiltinESMExports();
    try {
      assert.equal((await mock.read('report.txt')).errorCode, 'forbidden');
      assert.equal(mock.opens.length, 1);
      assert.equal(mock.closes(), 1);
      assert.equal(fetchHook.mock.callCount(), 0);
    } finally { openHook.mock.restore(); realpathHook.mock.restore(); syncBuiltinESMExports(); }
  });
}

test('Windows ChatStore.excludesWorkspaceTarget blocks extended paths and does not falsely exclude cross-drive targets', async t => {
  const uid = process.getuid?.() ?? 0;
  const privateDir = {
    isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false,
    uid, mode: 0o700, ino: 10n, dev: 4n, size: 0, mtimeMs: 1234,
  };
  const makeStore = (configuredDir, canonicalRoot = configuredDir) => {
    const hooks = [
      t.mock.method(fs, 'mkdir', async () => undefined),
      t.mock.method(fs, 'lstat', async () => privateDir),
      t.mock.method(fs, 'realpath', async () => canonicalRoot),
    ];
    syncBuiltinESMExports();
    const restore = () => { hooks.forEach(hook => hook.mock.restore()); syncBuiltinESMExports(); };
    const store = new ChatStore(configuredDir, serverUrl, new AbortController().signal, () => {});
    return { store, restore };
  };

  {
    const { store, restore } = makeStore(w`C:\work\chat-store`);
    try {
      assert.equal(await store.excludesWorkspaceTarget(w`\\?\C:\work\chat-store\group1\messages.jsonl`), true);
      assert.equal(await store.excludesWorkspaceTarget(w`\\?\C:\work\chat-store`), true);
      assert.equal(await store.excludesWorkspaceTarget(w`c:/WORK/CHAT-STORE/group1/messages.jsonl`), true);
      assert.equal(await store.excludesWorkspaceTarget(w`C:\work\chat-store-sibling\file.txt`), false);
      assert.equal(await store.excludesWorkspaceTarget(w`C:\work\readme.md`), false);
    } finally { restore(); }
  }

  {
    const { store, restore } = makeStore(w`C:\work\chat-store`, w`\\?\C:\work\chat-store`);
    try {
      assert.equal(await store.excludesWorkspaceTarget(w`C:\work\chat-store\group1\messages.jsonl`), true);
      assert.equal(await store.excludesWorkspaceTarget(w`D:\projects\repo\readme.md`), false);
    } finally { restore(); }
  }

  {
    const { store, restore } = makeStore(w`\\Server\Share\chat-store`);
    try {
      assert.equal(await store.excludesWorkspaceTarget(w`\\?\UNC\server\SHARE\chat-store\group1\messages.jsonl`), true);
      assert.equal(await store.excludesWorkspaceTarget(w`\\Server\OtherShare\chat-store\group1\messages.jsonl`), false);
      assert.equal(await store.excludesWorkspaceTarget(w`\\OtherServer\Share\chat-store\group1\messages.jsonl`), false);
    } finally { restore(); }
  }

  {
    const { store, restore } = makeStore(w`C:\Users\alice\.nia-chat-store`);
    try {
      assert.equal(await store.excludesWorkspaceTarget(w`D:\projects\repo\readme.md`), false);
      assert.equal(await store.excludesWorkspaceTarget(w`\\?\D:\projects\repo\readme.md`), false);
      assert.equal(await store.excludesWorkspaceTarget(w`\\?\C:\Users\alice\.nia-chat-store\group1\messages.jsonl`), true);
    } finally { restore(); }
  }

  // End-to-end with workspaceHandler: cross-drive workspace allowed, extended-path chat-store blocked
  {
    const { store, restore } = makeStore(w`C:\Users\alice\.nia-chat-store`);
    await store.initialize();
    restore();
    const mock = mockFs(t, w`D:\projects\repo`, w`D:\projects\repo`, {
      exclude: target => store.excludesWorkspaceTarget(target),
    });
    mock.set(w`D:\projects\repo\readme.md`, file);
    assert.equal((await mock.stat('readme.md')).ok, true);
  }

  {
    const { store, restore } = makeStore(w`C:\Work\chat-store`);
    await store.initialize();
    restore();
    const mock = mockFs(t, w`C:\Work`, w`\\?\C:\Work`, {
      exclude: target => store.excludesWorkspaceTarget(target),
    });
    mock.set(w`C:\Work\chat-store`, dir);
    mock.set(w`C:\Work\chat-store\group1`, dir);
    mock.set(w`C:\Work\chat-store\group1\messages.jsonl`, file);
    assert.equal((await mock.stat('chat-store/group1/messages.jsonl')).errorCode, 'forbidden');
    assert.deepEqual(mock.opens, []);
  }
});

test('Windows workspaceHandler supports ranged workspace.read on files larger than maxBytes', async t => {
  const payload = Buffer.from('0123456789abcdef');
  const bigFile = {
    ...stats('file', 42n),
    size: payload.length,
  };
  const mock = mockFs(t);
  const target = w`C:\Work\big.bin`;
  mock.set(target, bigFile);
  const open = fs.open;
  const openHook = t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args);
    return {
      ...handle,
      async read(buf, offset, length, position) {
        const slice = payload.subarray(position, position + length);
        slice.copy(buf, offset);
        return { bytesRead: slice.length, buffer: buf };
      },
    };
  });
  const uploads = [];
  const fetchImpl = async (_url, init) => {
    const chunks = [];
    if (init.body instanceof Uint8Array) chunks.push(init.body);
    else for await (const chunk of init.body) chunks.push(chunk);
    uploads.push({ headers: init.headers, body: Buffer.concat(chunks) });
    return new Response(null, { status: 204 });
  };
  syncBuiltinESMExports();
  try {
    const handler = workspaceHandler(root, serverUrl, undefined, fetchImpl);
    const res = await handler({
      type: 'workspace.read', protocolVersion: 3, requestId: 'win-range',
      path: 'big.bin', uploadUrl: '/upload', maxBytes: 4, offset: 10, length: 4,
    }, new AbortController().signal);
    assert.equal(res, undefined);
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].headers['Content-Length'], '4');
    assert.equal(uploads[0].headers['X-Nia-File-Size'], '4');
    assert.deepEqual(uploads[0].body, Buffer.from('abcd'));
  } finally { openHook.mock.restore(); syncBuiltinESMExports(); }
});
