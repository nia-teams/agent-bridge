import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BridgeHttp, callBridgeTool } from '../dist/index.js';

const SESSION_ID = 'a'.repeat(24);
const TARGET_TEAM_ID = 'b'.repeat(24);

async function makeHttp(t, handler) {
  const dir = await mkdtemp(join(tmpdir(), 'nia-fetch-file-'));
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, 'test-bearer-token\n', 'utf8');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const http = new BridgeHttp({
    baseUrl: 'https://teams.example.test',
    tokenFile,
    fetchImpl: handler,
  });
  return { dir, http };
}

test('callBridgeTool materializes _niaBridgeDownload for fetch_file to default, relative, and absolute paths', async t => {
  const payloadBytes = Buffer.from('hello-cross-agent-file');
  const prevCwd = process.cwd();
  const { dir, http } = await makeHttp(t, async (input, init) => {
    const url = String(input);
    if (url.endsWith('/api/bridge/tool-call')) {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const explicitTo = body?.arguments?.to;
      return new Response(JSON.stringify({
        content: JSON.stringify({
          _niaBridgeDownload: true,
          downloadUrl: 'https://teams.example.test/api/agent-bridge/files?ticket=signed-secret-ticket',
          filename: 'guide.md',
          size: payloadBytes.length,
          targetTeamId: TARGET_TEAM_ID,
          sourcePath: '/workspace/shared/guide.md',
          destinationPath: explicitTo || `.fetched/${TARGET_TEAM_ID}/guide.md`,
        }),
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url === 'https://teams.example.test/api/agent-bridge/files?ticket=signed-secret-ticket') {
      return new Response(payloadBytes, { status: 200, headers: { 'Content-Length': String(payloadBytes.length) } });
    }
    return new Response('not found', { status: 404 });
  });
  process.chdir(dir);
  t.after(() => process.chdir(prevCwd));

  // Default destination
  const defRes = await callBridgeTool(http, SESSION_ID, {
    turnId: 'turn-1',
    toolCallId: 'tc-1',
    name: 'fetch_file',
    arguments: { from: `${TARGET_TEAM_ID}:shared/guide.md` },
  });
  assert.equal(defRes.isError, undefined);
  assert.equal(await readFile(join(dir, '.fetched', TARGET_TEAM_ID, 'guide.md'), 'utf8'), 'hello-cross-agent-file');
  assert.match(String(defRes.content), /Fetched \/workspace\/shared\/guide\.md/);
  assert.ok(!String(defRes.content).includes('signed-secret-ticket'));

  // Explicit relative destination
  const relRes = await callBridgeTool(http, SESSION_ID, {
    turnId: 'turn-1',
    toolCallId: 'tc-2',
    name: 'fetch_file',
    arguments: { from: `${TARGET_TEAM_ID}:shared/guide.md`, to: 'docs/copied.md' },
  });
  assert.equal(relRes.isError, undefined);
  assert.equal(await readFile(join(dir, 'docs', 'copied.md'), 'utf8'), 'hello-cross-agent-file');

  // Explicit absolute destination
  const absTarget = join(dir, 'abs-out', 'exact.md');
  const absRes = await callBridgeTool(http, SESSION_ID, {
    turnId: 'turn-1',
    toolCallId: 'tc-3',
    name: 'fetch_file',
    arguments: { from: `${TARGET_TEAM_ID}:shared/guide.md`, to: absTarget },
  });
  assert.equal(absRes.isError, undefined);
  assert.equal(await readFile(absTarget, 'utf8'), 'hello-cross-agent-file');
});

test('callBridgeTool rejects foreign downloadUrl before fetching and never leaks the signed ticket', async t => {
  const requestedUrls = [];
  const { http } = await makeHttp(t, async (input) => {
    const url = String(input);
    requestedUrls.push(url);
    return new Response(JSON.stringify({
      content: JSON.stringify({
        _niaBridgeDownload: true,
        downloadUrl: 'https://evil.example.net/api/agent-bridge/files?ticket=top-secret-ticket',
        filename: 'guide.md',
        size: 5,
        targetTeamId: TARGET_TEAM_ID,
        sourcePath: '/workspace/shared/guide.md',
        destinationPath: `.fetched/${TARGET_TEAM_ID}/guide.md`,
      }),
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });

  const res = await callBridgeTool(http, SESSION_ID, {
    turnId: 'turn-2',
    toolCallId: 'tc-2',
    name: 'fetch_file',
    arguments: { from: `${TARGET_TEAM_ID}:shared/guide.md` },
  });
  assert.equal(res.isError, true);
  assert.deepEqual(requestedUrls, ['https://teams.example.test/api/bridge/tool-call']);
  assert.match(String(res.content), /^Could not fetch the file locally\./);
  assert.ok(!String(res.content).includes('top-secret-ticket'));
  assert.ok(!String(res.content).includes('evil.example.net'));
});

test('callBridgeTool rejects invalid destinations (trailing slash, ~, traversal)', async t => {
  const requestedUrls = [];
  const { http } = await makeHttp(t, async (input, init) => {
    const url = String(input);
    requestedUrls.push(url);
    const body = JSON.parse(String(init?.body ?? '{}'));
    return new Response(JSON.stringify({
      content: JSON.stringify({
        _niaBridgeDownload: true,
        downloadUrl: 'https://teams.example.test/api/agent-bridge/files?ticket=signed-secret-ticket',
        filename: 'guide.md',
        size: 5,
        targetTeamId: TARGET_TEAM_ID,
        sourcePath: '/workspace/shared/guide.md',
        destinationPath: body?.arguments?.to,
      }),
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });

  for (const badTo of ['/tmp/out/', '~', '~/out/', '../escape.md', '~/../escape.md', 'bad\0path']) {
    const res = await callBridgeTool(http, SESSION_ID, {
      turnId: 'turn-bad',
      toolCallId: `tc-${badTo}`,
      name: 'fetch_file',
      arguments: { from: `${TARGET_TEAM_ID}:shared/guide.md`, to: badTo },
    });
    assert.equal(res.isError, true, `expected error for to=${badTo}`);
    assert.match(String(res.content), /Invalid file destination/, `expected Invalid file destination for to=${badTo}`);
    assert.ok(!String(res.content).includes('signed-secret-ticket'));
  }
  assert.ok(requestedUrls.every(u => u.endsWith('/api/bridge/tool-call')));
});

test('callBridgeTool passes through normal fetch_file errors unchanged', async t => {
  const { http } = await makeHttp(t, async () => new Response(JSON.stringify({
    content: 'Error: source file not found or not readable',
    isError: true,
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

  const res = await callBridgeTool(http, SESSION_ID, {
    turnId: 'turn-3',
    toolCallId: 'tc-3',
    name: 'fetch_file',
    arguments: { from: `${TARGET_TEAM_ID}:shared/missing.md` },
  });
  assert.equal(res.isError, true);
  assert.equal(res.content, 'Error: source file not found or not readable');
});
