import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, readFile, readdir, rename, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { BridgeClient, BridgeRpcError, FileChannel, PublicationQueue, SessionHost, ToolHttpServer } from '../dist/index.js';
import { contract, fixture, message, sessionId, teamId, until } from './helpers.mjs';

const canonicalUrl = '/api/group-chats/example/attachments/report.txt';
const bytes = Buffer.from('initial\0bytes');
const stagedPath = prompt => /^Local path: (.*)$/m.exec(prompt)?.[1];
const staging = f => join(f.dir, 'files', sessionId);
const reply = (ws, frame, result) => ws.send(JSON.stringify({ type: 'rpc.response', protocolVersion: 3, requestId: frame.requestId, ok: true, result }));
const attachment = (name, downloadUrl, url = canonicalUrl) => ({ name, url, ...(downloadUrl ? { downloadUrl } : {}), mimeType: 'text/plain', size: bytes.length });
const withAttachments = (...attachments) => { const frame = message('Please read these.'); frame.messages[0].attachments = attachments; return frame; };
const setupHost = async (t, f, runner) => {
  const errors = [];
  const bridge = new BridgeClient(f.credentials);
  const host = new SessionHost(bridge, runner, { configDir: f.dir, cwd: f.dir, runtime: 'Test', approvalTool: 'test', onError: e => errors.push(e) });
  t.after(async () => { bridge.close(); await host.close(); });
  await host.start(); await bridge.start();
  return { bridge, errors };
};
const idle = f => f.rpcs.filter(r => r.method === 'thread.activity' && r.params.state === 'idle');

test('thread pushes stage signed attachments before the runner, preserve the server prompt, and reuse a private local copy', async t => {
  const f = await fixture(t), prompts = [], gets = [];
  f.handleHttp = (req, res, url) => {
    if (url.pathname !== '/download') return false;
    gets.push(url.searchParams.get('ticket'));
    assert.equal(req.method, 'GET'); assert.equal(req.headers.authorization, undefined);
    res.end(bytes); return true;
  };
  const { errors } = await setupHost(t, f, async ctx => {
    assert.deepEqual(await readFile(stagedPath(ctx.prompt)), bytes);
    prompts.push(ctx.prompt);
  });
  const serverPrompt = 'Server-generated chat context.';
  f.send({ ...withAttachments(attachment('report.txt', `${f.url}/download?ticket=inbound-ticket`)), prompt: serverPrompt });
  await until(() => idle(f).length === 1);
  const next = withAttachments(attachment('report.txt', undefined, '/download?ticket=inbound-ticket'));
  f.send(next); await until(() => idle(f).length === 2);
  assert.deepEqual(errors, []);
  assert.equal(prompts.length, 2);
  assert.ok(prompts[0].startsWith(`${serverPrompt}\n\n`)); assert.doesNotMatch(prompts[0], /inbound-ticket/);
  assert.doesNotMatch(prompts[1], /inbound-ticket/);
  assert.equal(stagedPath(prompts[0]), stagedPath(prompts[1])); assert.deepEqual(gets, ['inbound-ticket']);
  const path = stagedPath(prompts[0]);
  assert.match(path, /attachments.*report\.txt$/);
  if (process.platform !== 'win32') {
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal((await stat(dirname(path))).mode & 0o777, 0o700);
    assert.equal((await stat(staging(f))).mode & 0o777, 0o700);
  }
});

test('unsafe filenames, expired tickets, redirects, and oversized attachments fall back without dropping metadata', async t => {
  const f = await fixture(t), prompts = [], gets = [];
  f.handleHttp = (_req, res, url) => {
    if (url.pathname === '/api/agent-bridge/challenge' || url.pathname === '/api/agent-bridge/lease') return false;
    gets.push(url.pathname);
    if (url.pathname === '/expired') res.writeHead(403);
    else if (url.pathname === '/redirect') res.writeHead(302, { Location: '/forbidden-origin' });
    else if (url.pathname === '/oversize') res.writeHead(200, { 'Content-Length': String(1024 ** 3 + 1) });
    res.end(); return true;
  };
  const { errors } = await setupHost(t, f, async ctx => { prompts.push(ctx.prompt); });
  f.send(withAttachments(
    attachment('../escape.txt', '/escape?ticket=no'), attachment('..\\win.txt', '/escape?ticket=no'),
    { ...attachment('expired.txt', '/expired?ticket=secret'), transcript: 'Published transcript' },
    attachment('redirect.txt', '/redirect?ticket=redirect'), attachment('huge.txt', '/oversize?ticket=huge'),
    attachment('unsigned.txt'),
  ));
  await until(() => idle(f).length === 1);
  assert.deepEqual(errors, []);
  assert.deepEqual(gets, ['/expired', '/redirect', '/oversize']);
  assert.equal((prompts[0].match(/Local download unavailable\./g) ?? []).length, 5);
  assert.match(prompts[0], /Please read these\./); assert.match(prompts[0], /Published transcript/);
  assert.match(prompts[0], /expired\.txt/); assert.match(prompts[0], /unsigned\.txt/);
  assert.doesNotMatch(prompts[0], /Local path:|ticket=secret/);
});

test('fetch_file MCP calls consume the content marker and materialize canonical, relative, absolute and home destinations', async t => {
  const f = await fixture(t), gets = [], responses = [];
  const tool = { name: 'fetch_file', description: 'Fetch', inputSchema: { type: 'object', properties: { to: { type: 'string' } } } };
  f.readyOverrides = { tools: [...contract.tools, tool] };
  f.handleRpc = (frame, ws) => {
    if (frame.params.name !== 'fetch_file') return false;
    reply(ws, frame, { content: JSON.stringify({ _niaBridgeDownload: true, downloadUrl: '/get?ticket=fetch-secret', filename: 'report.txt', size: bytes.length,
      targetTeamId: teamId, sourcePath: '/workspace/shared/report.txt', destinationPath: frame.params.arguments.to?.trim() || `.fetched/${teamId}/report.txt` }) });
    return true;
  };
  f.handleHttp = (req, res, url) => {
    if (url.pathname !== '/get') return false;
    gets.push(url.searchParams.get('ticket'));
    assert.equal(req.method, 'GET'); res.end(bytes); return true;
  };
  const absolute = join(f.dir, 'direct', 'report.txt');
  // A caller-owned absolute path expressed relative to home, still inside the fixture.
  const home = `~/${relative(homedir(), join(f.dir, 'home', 'report.txt'))}`;
  const cases = [[undefined, join(staging(f), '.fetched', teamId, 'report.txt')], ['  ./copy/local.txt  ', join(staging(f), 'copy', 'local.txt')], [absolute, absolute], [home, join(f.dir, 'home', 'report.txt')]];
  const { errors } = await setupHost(t, f, async ctx => {
    const server = new ToolHttpServer(ctx);
    const endpoint = await server.start();
    try {
      for (const [i, [to, path]] of cases.entries()) {
        const result = await fetch(endpoint.url, { method: 'POST', headers: { ...endpoint.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name: 'fetch_file', arguments: { from: 'test:shared/report.txt', ...(to ? { to } : {}) } } }) });
        const envelope = await result.json();
        assert.equal(envelope.result?.isError, undefined);
        const text = envelope.result.content[0].text;
        assert.equal(text, `Fetched /workspace/shared/report.txt from team ${teamId} to ${path} (${bytes.length} bytes). Use your local read tool on this path.`);
        assert.deepEqual(await readFile(path), bytes); responses.push(text);
      }
    } finally { await server.close(); }
  });
  f.send(message()); await until(() => idle(f).length === 1);
  assert.deepEqual(errors, []); assert.equal(responses.length, 4); assert.deepEqual(gets, Array(4).fill('fetch-secret'));
});

test('fetch_file rejects untrusted destinations and short HTTP bodies without exposing a ticket or replacing a file', async t => {
  const f = await fixture(t);
  let payload, gets = 0;
  f.handleHttp = (_req, res, url) => {
    if (url.pathname !== '/short') return false;
    gets++; res.write(bytes.subarray(0, 2)); res.end(); return true;
  };
  const channel = new FileChannel({ credentials: f.credentials, rpc: async () => ({ content: JSON.stringify(payload) }) }, f.dir);
  payload = { _niaBridgeDownload: true, downloadUrl: '/short?ticket=fetch-secret', filename: 'report.txt', size: bytes.length, targetTeamId: teamId, sourcePath: '/workspace/shared/report.txt' };
  const existing = join(f.dir, 'protected.txt'); await writeFile(existing, 'old');
  const triggers = [
    [{}, existing], [{ to: '../protected.txt' }, '../protected.txt'],
    [{ to: existing }, existing],
  ];
  if (process.platform !== 'win32') {
    const link = join(f.dir, 'linked.txt'); await symlink(existing, link); triggers.push([{ to: link }, link]);
  }
  for (const [args, destinationPath] of triggers) {
    payload.destinationPath = destinationPath;
    const result = await channel.callTool(sessionId, 'fetch', 'fetch_file', args);
    assert.equal(result.isError, true); assert.match(result.content, /Could not fetch the file locally/); assert.doesNotMatch(result.content, /fetch-secret|_niaBridgeDownload/);
  }
  assert.equal(await readFile(existing, 'utf8'), 'old'); assert.equal(gets, 1);
  assert.ok((await readdir(f.dir)).every(name => !name.startsWith('.nia-')));
});

function uploadFixture(f, receipt = { url: canonicalUrl, name: 'report.txt', mimeType: 'text/plain', size: bytes.length }) {
  const posts = [];
  f.handleHttp = async (req, res, url) => {
    if (url.pathname !== '/upload') return false;
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    posts.push({ method: req.method, ticket: url.searchParams.get('ticket'), headers: req.headers, body: Buffer.concat(chunks) });
    res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify(receipt)); return true;
  };
  return { posts, receipt };
}

test('SessionHost uploads local paths through the ticket RPC and rewrites only the schema-defined tool inputs', async t => {
  const f = await fixture(t), { receipt, posts } = uploadFixture(f);
  const path = join(f.dir, 'report.txt'); await writeFile(path, bytes);
  const canonical = { type: 'object', properties: { url: { type: 'string' } } };
  f.readyOverrides = { tools: [{ ...contract.tools[0], inputSchema: { type: 'object', properties: { attachments: { type: 'array', items: canonical } } } }, ...['update_agent_avatar', 'image', 'video'].map(name => ({ name, description: name, inputSchema: { type: 'object' } }))] };
  let tickets = 0;
  f.handleRpc = (frame, ws) => {
    if (frame.method !== 'file.upload_ticket') return false;
    assert.deepEqual(frame.params, { sessionId });
    reply(ws, frame, { uploadUrl: `${f.url}/upload?ticket=${++tickets}`, maxBytes: bytes.length }); return true;
  };
  const remote = 'https://cdn.example.test/ref.png';
  const remoteAttachment = { ...receipt, url: '/api/group-chats/example/attachments/existing.txt' };
  const { errors } = await setupHost(t, f, async ctx => {
    const accepted = ctx.tools[0].inputSchema.properties.attachments.items.anyOf;
    assert.equal(accepted[0].type, 'string'); assert.deepEqual(accepted[1].required, ['path']); assert.deepEqual(accepted[2], canonical);
    await ctx.callTool('send_message', { content: 'See files', attachments: [path, { path, name: 'Readable.txt' }, remoteAttachment] }, 'send');
    await ctx.callTool('update_agent_avatar', { path: 'report.txt' }, 'avatar');
    await ctx.callTool('image', { action: 'edit', url: path, urls: [path, remote, canonicalUrl], prompt: path }, 'img');
    await ctx.callTool('video', { materials: [{ id: 'a', role: 'first_frame', file: path }, { id: 'b', role: 'last_frame', file: remote }] }, 'vid');
  });
  f.send(message()); await until(() => idle(f).length === 1);
  assert.deepEqual(errors, []);
  assert.equal(tickets, 4); assert.equal(posts.length, 4);
  for (const [i, post] of posts.entries()) {
    assert.equal(post.method, 'POST'); assert.equal(post.ticket, String(i + 1)); assert.equal(post.headers.authorization, undefined);
    assert.match(post.headers['content-type'], /^multipart\/form-data; boundary=/);
    assert.match(post.body.toString(), /Content-Disposition: form-data; name="file"; filename="report\.txt"/);
    assert.match(post.body.toString(), /Content-Type: text\/plain/);
    assert.notEqual(post.body.indexOf(bytes), -1);
  }
  const tools = f.rpcs.filter(r => r.method === 'tool.call').map(({ params }) => [params.name, params.arguments]);
  assert.deepEqual(tools, [
    ['send_message', { content: 'See files', attachments: [receipt, { ...receipt, name: 'Readable.txt' }, remoteAttachment] }],
    ['update_agent_avatar', { path: canonicalUrl }],
    ['image', { action: 'edit', url: canonicalUrl, urls: [canonicalUrl, remote, canonicalUrl], prompt: path }],
    ['video', { materials: [{ id: 'a', role: 'first_frame', file: canonicalUrl }, { id: 'b', role: 'last_frame', file: remote }] }],
  ]);
});

test('upload rejects non-files and oversized sources and preserves metadata of server-transformed files', async t => {
  const f = await fixture(t), { posts, receipt } = uploadFixture(f, { url: canonicalUrl, name: 'converted.jpg', mimeType: 'image/jpeg', size: 33 });
  const path = join(f.dir, 'image.heic'); await writeFile(path, bytes);
  let tickets = 0, maxBytes = 2;
  const channel = new FileChannel({ credentials: f.credentials, rpc: async (method, args) => {
    assert.equal(method, 'file.upload_ticket'); assert.deepEqual(args, { sessionId }); tickets++;
    return { uploadUrl: '/upload?ticket=upload', maxBytes };
  } }, f.dir);
  await assert.rejects(channel.uploadLocalFile(sessionId, f.dir), /existing regular file/);
  if (process.platform === 'linux' || process.platform === 'darwin') {
    const fifo = join(f.dir, 'pipe');
    execFileSync('mkfifo', [fifo]);
    await assert.rejects(channel.uploadLocalFile(sessionId, fifo), /existing regular file/);
  }
  await assert.rejects(channel.uploadLocalFile(sessionId, path), /size limit/);
  assert.equal(tickets, 1); assert.equal(posts.length, 0);
  maxBytes = bytes.length;
  assert.deepEqual(await channel.uploadLocalFile(sessionId, path), receipt);
  assert.match(posts[0].body.toString(), /Content-Type: image\/heic/);
});

test('upload streams the opened file even if the path is replaced while requesting a ticket', async t => {
  const f = await fixture(t), { posts } = uploadFixture(f);
  const path = join(f.dir, 'report.txt');
  const replacement = Buffer.alloc(bytes.length, 42);
  await writeFile(path, bytes);
  const channel = new FileChannel({ credentials: f.credentials, rpc: async () => {
    await rename(path, join(f.dir, 'original.txt'));
    await writeFile(path, replacement);
    return { uploadUrl: '/upload?ticket=upload', maxBytes: bytes.length };
  } }, f.dir);
  await channel.uploadLocalFile(sessionId, path);
  assert.equal(posts.length, 1);
  assert.equal(Number(posts[0].headers['content-length']), posts[0].body.length);
  assert.notEqual(posts[0].body.indexOf(bytes), -1);
  assert.equal(posts[0].body.indexOf(replacement), -1);
});

test('upload rejects a file that grows past the ticket limit before the POST', async t => {
  const f = await fixture(t), { posts } = uploadFixture(f);
  const path = join(f.dir, 'report.txt');
  await writeFile(path, bytes);
  const channel = new FileChannel({ credentials: f.credentials, rpc: async () => {
    await appendFile(path, 'more');
    return { uploadUrl: '/upload?ticket=upload', maxBytes: bytes.length };
  } }, f.dir);
  await assert.rejects(channel.uploadLocalFile(sessionId, path), /size limit/);
  assert.deepEqual(posts, []);
});

test('publication retries reuse uploaded references and preserve FIFO and publication-before-idle', async () => {
  const calls = [], seen = [];
  const queue = new PublicationQueue({ onReady: () => () => {}, async rpc(method, params) {
    calls.push([method, params]);
    if (calls.length === 1) throw new BridgeRpcError('retry', 'Test retry', true);
    return {};
  } }, { retryMs: 1, files: { async prepareArguments(id, name, args) {
    seen.push([id, name, args]); return { ...args, attachments: [{ url: canonicalUrl }] };
  } } });
  try {
    const common = { niaSessionId: sessionId, shouldSyncActivity: () => true };
    await Promise.all([
      queue.enqueue({ ...common, toolCallId: 'send', content: 'attachment', attachments: ['local.txt'], activityAfter: { state: 'executing' } }),
      queue.enqueue({ ...common, toolCallId: 'finish', activityAfter: { state: 'idle' } }),
    ]);
    assert.equal(seen.length, 1); assert.deepEqual(calls[0], calls[1]);
    assert.deepEqual(calls.map(([method, params]) => [method, params.state]), [['tool.call', undefined], ['tool.call', undefined], ['thread.activity', 'executing'], ['thread.activity', 'idle']]);
  } finally { queue.close(); }
});

test('canceling a turn aborts the attachment stream without invoking the runner or leaving a partial file', async t => {
  const f = await fixture(t);
  let started = false, disconnected = false, ran = false;
  f.handleHttp = (_req, res, url) => {
    if (url.pathname !== '/slow') return false;
    res.on('close', () => { disconnected = true; });
    res.write(bytes.subarray(0, 2)); started = true; return true;
  };
  const { errors } = await setupHost(t, f, async () => { ran = true; });
  const frame = withAttachments(attachment('slow.txt', '/slow?ticket=cancel'));
  f.send(frame); await until(() => started);
  const { protocolVersion, groupChatId, sessionId: id, agentThreadId } = frame;
  f.send({ type: 'thread.cancel', protocolVersion, groupChatId, sessionId: id, agentThreadId, deliveryId: 'cancel-download', reason: 'user_aborted' });
  await until(() => disconnected && idle(f).length === 1);
  assert.equal(ran, false); assert.deepEqual(errors, []);
  const directory = join(staging(f), 'attachments');
  const [key] = await readdir(directory);
  assert.deepEqual(await readdir(join(directory, key)), []);
});
