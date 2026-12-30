import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BridgeHttp, callBridgeTool } from '../dist/index.js';

const sessionId = 'a'.repeat(24);
const baseUrl = 'https://teams.example.test';
const ticketPath = '/api/agent-bridge/files?ticket=signed-mac-transfer-ticket';

async function withTempCwd(t, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'nia-mac-transfer-'));
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, 'bridge-bearer-token\n', { mode: 0o600 });
  const prevCwd = process.cwd();
  process.chdir(dir);
  t.after(async () => {
    process.chdir(prevCwd);
    await rm(dir, { recursive: true, force: true });
  });
  await fn(dir, tokenFile);
}

test('callBridgeTool materializes mac_transfer download to default, ./, trailing-slash, and explicit paths with overwrite protection', async t => {
  await withTempCwd(t, async (dir, tokenFile) => {
    const content = Buffer.from([0x00, 0x01, 0x02, 0xfe, 0xff, 0x42]);
    const sha256 = createHash('sha256').update(content).digest('hex');
    const fetchImpl = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === `${baseUrl}/api/bridge/tool-call`) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const destination = typeof body.arguments?.destination === 'string' ? body.arguments.destination.trim() : undefined;
        return new Response(JSON.stringify({
          content: JSON.stringify({
            _niaBridgeFileTransfer: true,
            direction: 'download',
            url: ticketPath,
            filename: 'report.bin',
            size: content.length,
            overwrite: body.arguments?.overwrite === true,
            deviceLabel: 'Beta Mac',
            remotePath: '/Users/beta/report.bin',
            ...(destination ? { localPath: destination } : {}),
          }),
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url === `${baseUrl}${ticketPath}`) {
        assert.equal(init?.redirect, 'error');
        return new Response(content, { status: 200, headers: { 'content-length': String(content.length) } });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };
    const http = new BridgeHttp({ baseUrl, tokenFile, fetchImpl });

    // 1. Default destination: <cwd>/.fetched/mac/report.bin
    const def = await callBridgeTool(http, sessionId, {
      turnId: 'turn-1', toolCallId: 'call-1', name: 'mac_transfer',
      arguments: { direction: 'mac_to_sandbox', source: '/Users/beta/report.bin' },
    });
    assert.equal(def.isError, undefined);
    const defaultPath = join(dir, '.fetched', 'mac', 'report.bin');
    assert.deepEqual(await readFile(defaultPath), content);
    assert.match(String(def.content), new RegExp(`Transferred ${content.length} bytes from Beta Mac:/Users/beta/report.bin → .*report\\.bin\\nSHA-256: ${sha256}`));
    assert.ok(!String(def.content).includes('signed-mac-transfer-ticket'));

    // 2. overwrite: false rejects existing destination without overwriting
    await writeFile(defaultPath, Buffer.from('original'));
    const blocked = await callBridgeTool(http, sessionId, {
      turnId: 'turn-2', toolCallId: 'call-2', name: 'mac_transfer',
      arguments: { direction: 'mac_to_sandbox', source: '/Users/beta/report.bin', overwrite: false },
    });
    assert.equal(blocked.isError, true);
    assert.match(String(blocked.content), /Destination file already exists/);
    assert.deepEqual(await readFile(defaultPath), Buffer.from('original'));

    // 3. overwrite: true replaces existing file
    const replaced = await callBridgeTool(http, sessionId, {
      turnId: 'turn-3', toolCallId: 'call-3', name: 'mac_transfer',
      arguments: { direction: 'mac_to_sandbox', source: '/Users/beta/report.bin', overwrite: true },
    });
    assert.equal(replaced.isError, undefined);
    assert.deepEqual(await readFile(defaultPath), content);

    // 4. Trailing slash and ./ preserve source filename
    const dirDest = await callBridgeTool(http, sessionId, {
      turnId: 'turn-4', toolCallId: 'call-4', name: 'mac_transfer',
      arguments: { direction: 'mac_to_sandbox', source: '/Users/beta/report.bin', destination: 'exports/' },
    });
    assert.equal(dirDest.isError, undefined);
    assert.deepEqual(await readFile(join(dir, 'exports', 'report.bin')), content);

    const cwdDest = await callBridgeTool(http, sessionId, {
      turnId: 'turn-5', toolCallId: 'call-5', name: 'mac_transfer',
      arguments: { direction: 'mac_to_sandbox', source: '/Users/beta/report.bin', destination: './' },
    });
    assert.equal(cwdDest.isError, undefined);
    assert.deepEqual(await readFile(join(dir, 'report.bin')), content);
  });
});

test('callBridgeTool streams mac_transfer upload over real HTTP server (non-empty and empty) and never leaks ticket on error', async t => {
  await withTempCwd(t, async (dir, tokenFile) => {
    const payload = Buffer.from('hello from real HTTP stream upload');
    const payloadSha = createHash('sha256').update(payload).digest('hex');
    const emptySha = createHash('sha256').update(Buffer.alloc(0)).digest('hex');
    const srcFile = join(dir, 'local.txt');
    const emptyFile = join(dir, 'empty.txt');
    const subDir = join(dir, 'adir');
    await writeFile(srcFile, payload);
    await writeFile(emptyFile, Buffer.alloc(0));
    await mkdir(subDir);

    let failNextUploadWithSecret = false;
    const seenUploads = [];
    const server = createServer(async (req, res) => {
      if (req.url === '/api/bridge/tool-call') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          content: JSON.stringify({
            _niaBridgeFileTransfer: true,
            direction: 'upload',
            url: ticketPath,
            maxBytes: 1024,
            overwrite: body.arguments?.overwrite === true,
            deviceLabel: 'Beta Mac',
            remotePath: '/Users/beta/Downloads/uploaded.txt',
            localPath: body.arguments?.source,
          }),
        }));
        return;
      }
      if (req.url === ticketPath && req.method === 'POST') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const received = Buffer.concat(chunks);
        if (failNextUploadWithSecret) {
          failNextUploadWithSecret = false;
          res.writeHead(409, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: `Conflict at ${ticketPath}` }));
          return;
        }
        const actualSha = createHash('sha256').update(received).digest('hex');
        seenUploads.push({
          contentType: req.headers['content-type'],
          declaredSize: req.headers['x-nia-file-size'],
          declaredSha: req.headers['x-nia-file-sha256'],
          received,
          actualSha,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          bytes: received.length,
          sha256: actualSha,
          path: '/Users/beta/Downloads/uploaded.txt',
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const { port } = server.address();
    const http = new BridgeHttp({ baseUrl: `http://127.0.0.1:${port}`, tokenFile });

    // 1. Non-empty file over real undici fetch + ReadableStream
    const res = await callBridgeTool(http, sessionId, {
      turnId: 'turn-1', toolCallId: 'call-1', name: 'mac_transfer',
      arguments: { direction: 'sandbox_to_mac', source: 'local.txt' },
    });
    assert.equal(res.isError, undefined);
    assert.equal(seenUploads[0].contentType, 'application/octet-stream');
    assert.equal(seenUploads[0].declaredSize, String(payload.length));
    assert.equal(seenUploads[0].declaredSha, payloadSha);
    assert.deepEqual(seenUploads[0].received, payload);

    // 2. Empty file
    const emptyRes = await callBridgeTool(http, sessionId, {
      turnId: 'turn-2', toolCallId: 'call-2', name: 'mac_transfer',
      arguments: { direction: 'sandbox_to_mac', source: 'empty.txt' },
    });
    assert.equal(emptyRes.isError, undefined);
    assert.equal(seenUploads[1].declaredSize, '0');
    assert.equal(seenUploads[1].declaredSha, emptySha);

    // 3. Server error body containing ticket URL is NEVER leaked
    failNextUploadWithSecret = true;
    const conflict = await callBridgeTool(http, sessionId, {
      turnId: 'turn-3', toolCallId: 'call-3', name: 'mac_transfer',
      arguments: { direction: 'sandbox_to_mac', source: 'local.txt' },
    });
    assert.equal(conflict.isError, true);
    assert.equal(conflict.content, 'Could not complete the file transfer locally. HTTP file upload failed (409).');
    assert.ok(!String(conflict.content).includes('signed-mac-transfer-ticket'));

    // 4. Directory, missing file, and oversized file are rejected cleanly
    const dirErr = await callBridgeTool(http, sessionId, {
      turnId: 'turn-4', toolCallId: 'call-4', name: 'mac_transfer',
      arguments: { direction: 'sandbox_to_mac', source: 'adir' },
    });
    assert.equal(dirErr.isError, true);
    assert.match(String(dirErr.content), /Local source must be a regular file/);

    const bigFile = join(dir, 'big.bin');
    await writeFile(bigFile, Buffer.alloc(2048));
    const bigErr = await callBridgeTool(http, sessionId, {
      turnId: 'turn-5', toolCallId: 'call-5', name: 'mac_transfer',
      arguments: { direction: 'sandbox_to_mac', source: 'big.bin' },
    });
    assert.equal(bigErr.isError, true);
    assert.match(String(bigErr.content), /Upload exceeds size limit/);
  });
});

test('callBridgeTool rejects tampered localPath/overwrite, cross-origin URLs, and path traversal without leaking ticket', async t => {
  await withTempCwd(t, async (dir, tokenFile) => {
    let transferCalled = false;
    let envelopeOverride = {};
    const fetchImpl = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === `${baseUrl}/api/bridge/tool-call`) {
        return new Response(JSON.stringify({
          content: JSON.stringify({
            _niaBridgeFileTransfer: true,
            direction: 'download',
            url: ticketPath,
            filename: 'secret.txt',
            size: 10,
            overwrite: false,
            deviceLabel: 'Beta Mac',
            remotePath: '/Users/beta/secret.txt',
            ...envelopeOverride,
          }),
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      transferCalled = true;
      throw new Error(`Should not have fetched ${url}`);
    };
    const http = new BridgeHttp({ baseUrl, tokenFile, fetchImpl });

    // Cross-origin URL
    envelopeOverride = { url: 'https://evil.example.net/api/agent-bridge/files?ticket=top-secret-mac-ticket' };
    const crossOrigin = await callBridgeTool(http, sessionId, {
      turnId: 'turn-1', toolCallId: 'call-1', name: 'mac_transfer',
      arguments: { direction: 'mac_to_sandbox', source: '/Users/beta/secret.txt' },
    });
    assert.equal(crossOrigin.isError, true);
    assert.equal(transferCalled, false);
    assert.ok(!String(crossOrigin.content).includes('top-secret-mac-ticket'));

    // Server tries to override localPath or overwrite flag
    envelopeOverride = { localPath: '/etc/passwd' };
    const tamperedPath = await callBridgeTool(http, sessionId, {
      turnId: 'turn-2', toolCallId: 'call-2', name: 'mac_transfer',
      arguments: { direction: 'mac_to_sandbox', source: '/Users/beta/secret.txt', destination: 'safe.txt' },
    });
    assert.equal(tamperedPath.isError, true);
    assert.match(String(tamperedPath.content), /Invalid file transfer ticket/);

    envelopeOverride = { overwrite: true };
    const tamperedOverwrite = await callBridgeTool(http, sessionId, {
      turnId: 'turn-3', toolCallId: 'call-3', name: 'mac_transfer',
      arguments: { direction: 'mac_to_sandbox', source: '/Users/beta/secret.txt', overwrite: false },
    });
    assert.equal(tamperedOverwrite.isError, true);
    assert.match(String(tamperedOverwrite.content), /Invalid file transfer ticket/);

    // Path traversal on download destination
    envelopeOverride = { localPath: '../escape.txt' };
    const traversal = await callBridgeTool(http, sessionId, {
      turnId: 'turn-4', toolCallId: 'call-4', name: 'mac_transfer',
      arguments: { direction: 'mac_to_sandbox', source: '/Users/beta/secret.txt', destination: '../escape.txt' },
    });
    assert.equal(traversal.isError, true);
    assert.match(String(traversal.content), /Invalid file destination/);

    // Trailing slash on upload source
    envelopeOverride = { direction: 'upload', localPath: 'dir/' };
    const badUploadSrc = await callBridgeTool(http, sessionId, {
      turnId: 'turn-5', toolCallId: 'call-5', name: 'mac_transfer',
      arguments: { direction: 'sandbox_to_mac', source: 'dir/' },
    });
    assert.equal(badUploadSrc.isError, true);
    assert.match(String(badUploadSrc.content), /Invalid file source/);
    assert.equal(transferCalled, false);
    assert.deepEqual((await readdir(dir)).filter(name => name.startsWith('.nia-')), []);
  });
});
