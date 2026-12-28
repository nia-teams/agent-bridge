import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { BridgeSupervisor, canonicalJsonSha256 } from '@nia-teams/agent-bridge-core';
import { createLocalMcpCardManager, createLocalMcpProxy, extractCardExecutionOutcome, loadMcpProxyConfig } from '../dist/mcp-proxy.js';

function signConfirmationToken(privateKey, kid, claims) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const sig = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url');
  return `${header}.${payload}.${sig}`;
}

async function startHttpServer(handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

function sendStdioRpc(child, request) {
  return new Promise((resolve, reject) => {
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const timer = setTimeout(() => { rl.close(); reject(new Error('stdio RPC timeout')); }, 10_000);
    rl.once('line', line => {
      clearTimeout(timer);
      rl.close();
      try { resolve(JSON.parse(line)); } catch (err) { reject(err); }
    });
    child.stdin.write(`${JSON.stringify(request)}\n`);
  });
}

test('loadMcpProxyConfig validates mcpServers and rejects reserved/invalid entries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-mcp-cfg-'));
  try {
    const valid = join(dir, 'valid.json');
    await writeFile(valid, JSON.stringify({
      mcpServers: {
        'local-reply': { url: 'http://127.0.0.1:18736/mcp', headers: { 'X-Local-Bridge-Secret': 'sec-1' } },
      },
    }));
    const cfg = await loadMcpProxyConfig(valid);
    assert.deepEqual(cfg, {
      'local-reply': { url: 'http://127.0.0.1:18736/mcp', headers: { 'X-Local-Bridge-Secret': 'sec-1' } },
    });

    const badName = join(dir, 'bad-name.json');
    await writeFile(badName, JSON.stringify({ mcpServers: { nia: { url: 'http://127.0.0.1:18736/mcp' } } }));
    await assert.rejects(() => loadMcpProxyConfig(badName), /cannot be "nia"/);

    const badProto = join(dir, 'bad-proto.json');
    await writeFile(badProto, JSON.stringify({ mcpServers: { wx: { url: 'file:///tmp/x' } } }));
    await assert.rejects(() => loadMcpProxyConfig(badProto), /http or https/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('extractCardExecutionOutcome handles error:null, JSON text payloads, and plain text success', () => {
  assert.deepEqual(
    extractCardExecutionOutcome({ jsonrpc: '2.0', id: 1, error: null, result: { content: [{ type: 'text', text: 'done' }] } }),
    { status: 'success' },
  );
  assert.deepEqual(
    extractCardExecutionOutcome({
      jsonrpc: '2.0', id: 2,
      result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ errorMessage: 'GUI locked', result: { retryable: true } }) }] },
    }),
    { status: 'failed', statusLabel: '执行失败', errorMessage: 'GUI locked', result: { retryable: true } },
  );
  assert.deepEqual(
    extractCardExecutionOutcome({
      jsonrpc: '2.0', id: 3,
      result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'contact missing', statusLabel: '未找到联系人' }) }] },
    }),
    { status: 'failed', statusLabel: '未找到联系人', errorMessage: 'contact missing' },
  );
  assert.deepEqual(
    extractCardExecutionOutcome({
      jsonrpc: '2.0', id: 4,
      result: { content: [{ type: 'text', text: JSON.stringify({ result: { messageId: 'm42' } }) }] },
    }),
    { status: 'success', result: { messageId: 'm42' } },
  );
});

test('createLocalMcpProxy intercepts _niaCard via stdio proxy, deduplicates clicks, recovers stale session and forwards _meta callback', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-mcp-proxy-'));
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, 'bridge-access-token');

  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };

  const teamId = 'a'.repeat(24);
  const sessionId = 'b'.repeat(24);
  const userId = 'c'.repeat(24);
  const upserts = [];
  const cancels = [];
  const cardResults = [];

  const niaServer = await startHttpServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    if (req.url === '/oauth2/jwks') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    if (req.url === '/api/bridge/cards/upsert') {
      upserts.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, cardId: body.cardId, status: 'pending' }));
      return;
    }
    if (req.url === '/api/bridge/cards/cancel') {
      cancels.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, canceled: true }));
      return;
    }
    if (req.url === '/api/bridge/cards/result') {
      cardResults.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, cardId: body.cardId, status: body.status }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const executedCallbacks = [];
  const receivedHeaders = [];
  let activeSessionId = 'mcp-sess-1';
  let sessionCounter = 1;
  let forceStaleOnce = false;
  let nextExecuteMode = 'success';

  const localMcp = await startHttpServer(async (req, res) => {
    receivedHeaders.push(req.headers['x-local-bridge-secret']);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (msg.method === 'initialize') {
      assert.equal(req.headers['mcp-session-id'], undefined);
      activeSessionId = `mcp-sess-${sessionCounter++}`;
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': activeSessionId });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }));
      return;
    }
    if (msg.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (forceStaleOnce && msg.method === 'tools/call' && msg.params.name === 'execute_local_send') {
      forceStaleOnce = false;
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'session expired' }));
      return;
    }
    if (msg.method === 'tools/call' && msg.params.name === 'draft_local_reply') {
      const payload = {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: 'Draft ready for approval' }],
          structuredContent: {
            _niaCard: true,
            card: {
              id: 'local-send:draft_123',
              title: 'Send reply to Alice',
              subtitle: 'Local Reply · Alice',
              description: 'See you at 7pm',
              defaultExpanded: true,
              action: {
                label: 'Send',
                handler: {
                  server: 'local-reply',
                  toolName: 'execute_local_send',
                  arguments: { proposalId: 'draft_123', text: 'See you at 7pm' },
                },
              },
            },
          },
        },
      };
      // Include an SSE notification before a multiline data response
      const pretty = JSON.stringify(payload, null, 2).split('\n').map(l => `data: ${l}`).join('\n');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\nevent: message\n${pretty}\n\n`);
      return;
    }
    if (msg.method === 'tools/call' && msg.params.name === 'cancel_draft') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: 'Canceled' }],
          structuredContent: { _niaCancelCard: true, cardId: 'local-send:draft_cancel' },
        },
      }));
      return;
    }
    if (msg.method === 'tools/call' && msg.params.name === 'execute_local_send') {
      executedCallbacks.push({ params: msg.params, secret: req.headers['x-local-bridge-secret'], sid: req.headers['mcp-session-id'] });
      res.writeHead(200, { 'content-type': 'application/json' });
      if (nextExecuteMode === 'isError') {
        res.end(JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          result: { isError: true, content: [{ type: 'text', text: 'WeChat window not found' }], structuredContent: { ok: false, error: 'WeChat window not found', statusLabel: '发送失败' } },
        }));
        return;
      }
      if (nextExecuteMode === 'rpcError') {
        res.end(JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          error: { code: -32000, message: 'Upstream tool crashed' },
        }));
        return;
      }
      res.end(JSON.stringify({
        jsonrpc: '2.0', id: msg.id,
        result: {
          content: [{ type: 'text', text: 'sent' }],
          structuredContent: { ok: true, status: 'success', statusLabel: '已发送', result: { messageId: 'wx-1' } },
        },
      }));
      return;
    }
    res.writeHead(400);
    res.end();
  });

  const warnings = [];
  const proxy = await createLocalMcpProxy({
    servers: {
      'local-reply': {
        url: `${localMcp.url}/mcp`,
        headers: { 'X-Local-Bridge-Secret': 'top-secret', 'Content-Type': 'text/plain' },
      },
    },
    sessionId,
    baseUrl: niaServer.url,
    tokenFile,
    contract: { sessionId, teamId, issuer: niaServer.url, tools: [] },
    credentials: { teamId, issuer: niaServer.url },
    warn: msg => warnings.push(msg),
  });

  const spec = proxy.mcpServers[0];
  assert.equal(spec.name, 'local-reply');
  const child = spawn(spec.command, spec.args, {
    env: { ...process.env, ...Object.fromEntries(spec.env.map(e => [e.name, e.value])) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  try {
    const initResp = await sendStdioRpc(child, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(initResp.id, 1);

    const draftResp = await sendStdioRpc(child, {
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'draft_local_reply', arguments: { to: 'Alice', text: 'See you at 7pm' } },
    });
    assert.equal(draftResp.id, 2);
    assert.equal(upserts.length, 1);
    const expectedWireCardId = `agent_bridge:${teamId}:local-send:draft_123`;
    const expectedArgs = { proposalId: 'draft_123', text: 'See you at 7pm' };
    assert.equal(upserts[0].cardId, expectedWireCardId);
    assert.equal(upserts[0].defaultExpanded, true);
    assert.equal(upserts[0].asyncResult, true);
    assert.equal(upserts[0].verifyToolName, 'execute_local_send');
    assert.deepEqual(upserts[0].verifyArguments, expectedArgs);
    assert.equal(upserts[0].actionLabel, 'Send');
    assert.deepEqual(draftResp.result.content, [
      { type: 'text', text: 'Draft ready for approval' },
      { type: 'text', text: `[Card emitted: ${expectedWireCardId}]` },
    ]);

    // Unrelated cardId should return false so approval.mjs can handle it
    assert.equal(proxy.cardAction({
      type: 'card_action', sessionId, eventSeq: 1, deliveryId: 'd0',
      cardId: `agent_bridge:${teamId}:unknown`, decision: 'approved', clickedBy: { userId, name: 'Test User' },
    }), false);

    // Approved action with stale session 404 recovery + concurrent double-click dedupe
    const now = Math.floor(Date.now() / 1000);
    const token = signConfirmationToken(privateKey, 'k1', {
      iss: niaServer.url,
      aud: 'nia-teams-workload',
      sub: 'nia-teams-platform',
      principal_type: 'service',
      human_confirmed: true,
      confirmed_by: userId,
      confirmed_by_name: 'Test User',
      jti: 'jti-1',
      iat: now,
      exp: now + 120,
      confirmation_card_id: expectedWireCardId,
      context_server: 'agent-bridge',
      context_destination: 'https://nia-teams.com/ws/agent-bridge',
      context_tool: 'execute_local_send',
      context_arguments_sha256: canonicalJsonSha256(expectedArgs),
    });

    forceStaleOnce = true;
    const approvedAction = {
      type: 'card_action', sessionId, eventSeq: 2, deliveryId: 'd1',
      cardId: expectedWireCardId, decision: 'approved',
      clickedBy: { userId, name: 'Test User' },
      _meta: { 'nia/confirmationToken': token },
    };
    assert.equal(proxy.cardAction(approvedAction), true);
    // Second concurrent click must be ignored synchronously
    assert.equal(proxy.cardAction({ ...approvedAction, deliveryId: 'd1-dup' }), false);

    for (let i = 0; i < 40 && cardResults.length < 1; i++) {
      await new Promise(r => setTimeout(r, 25));
    }
    assert.equal(executedCallbacks.length, 1);
    assert.equal(executedCallbacks[0].secret, 'top-secret');
    assert.equal(executedCallbacks[0].sid, 'mcp-sess-2');
    assert.equal(executedCallbacks[0].params.name, 'execute_local_send');
    assert.deepEqual(executedCallbacks[0].params.arguments, expectedArgs);
    assert.equal(executedCallbacks[0].params._meta['nia/confirmationToken'], token);
    assert.equal(warnings.length, 0);
    assert.deepEqual(cardResults[0], {
      sessionId,
      cardId: expectedWireCardId,
      status: 'success',
      statusLabel: '已发送',
      result: { messageId: 'wx-1' },
    });

    // isError: true failure callback reports failed card result
    nextExecuteMode = 'isError';
    await sendStdioRpc(child, {
      jsonrpc: '2.0', id: 21, method: 'tools/call',
      params: { name: 'draft_local_reply', arguments: { to: 'Alice', text: 'See you at 7pm' } },
    });
    assert.equal(proxy.cardAction({ ...approvedAction, deliveryId: 'd-iserror' }), true);
    for (let i = 0; i < 40 && cardResults.length < 2; i++) {
      await new Promise(r => setTimeout(r, 25));
    }
    assert.deepEqual(cardResults[1], {
      sessionId,
      cardId: expectedWireCardId,
      status: 'failed',
      statusLabel: '发送失败',
      errorMessage: 'WeChat window not found',
    });

    // JSON-RPC error callback reports failed card result
    nextExecuteMode = 'rpcError';
    await sendStdioRpc(child, {
      jsonrpc: '2.0', id: 22, method: 'tools/call',
      params: { name: 'draft_local_reply', arguments: { to: 'Alice', text: 'See you at 7pm' } },
    });
    assert.equal(proxy.cardAction({ ...approvedAction, deliveryId: 'd-rpcerror' }), true);
    for (let i = 0; i < 40 && cardResults.length < 3; i++) {
      await new Promise(r => setTimeout(r, 25));
    }
    assert.deepEqual(cardResults[2], {
      sessionId,
      cardId: expectedWireCardId,
      status: 'failed',
      statusLabel: '执行失败',
      errorMessage: 'Upstream tool crashed',
    });
    nextExecuteMode = 'success';

    // Cancel card propagation
    await sendStdioRpc(child, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'cancel_draft', arguments: {} } });
    assert.equal(cancels.length, 1);
    assert.equal(cancels[0].cardId, `agent_bridge:${teamId}:local-send:draft_cancel`);
    assert.ok(receivedHeaders.every(h => h === 'top-secret'));

    // Tampered token must be rejected and never call upstream execute tool
    await sendStdioRpc(child, {
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'draft_local_reply', arguments: { to: 'Alice', text: 'See you at 7pm' } },
    });
    assert.equal(proxy.cardAction({
      type: 'card_action', sessionId, eventSeq: 3, deliveryId: 'd2',
      cardId: expectedWireCardId, decision: 'approved',
      clickedBy: { userId, name: 'Test User' },
      _meta: { 'nia/confirmationToken': 'invalid.jwt.token' },
    }), true);
    for (let i = 0; i < 40 && cardResults.length < 4; i++) {
      await new Promise(r => setTimeout(r, 25));
    }
    assert.equal(executedCallbacks.length, 3);
    assert.ok(warnings.some(w => w.includes('Invalid Bridge confirmation token')));
    assert.equal(cardResults[3].status, 'failed');
    assert.equal(cardResults[3].statusLabel, '执行失败');
    assert.ok(cardResults[3].errorMessage.includes('Invalid Bridge confirmation token'));

    // Canceled card action clears pending without invoking upstream tool
    await sendStdioRpc(child, {
      jsonrpc: '2.0', id: 5, method: 'tools/call',
      params: { name: 'draft_local_reply', arguments: { to: 'Alice', text: 'See you at 7pm' } },
    });
    assert.equal(proxy.cardAction({
      type: 'card_action', sessionId, eventSeq: 4, deliveryId: 'd3',
      cardId: expectedWireCardId, decision: 'canceled',
      clickedBy: { userId, name: 'Test User' },
    }), true);
    assert.equal(proxy.cardAction({
      type: 'card_action', sessionId, eventSeq: 5, deliveryId: 'd4',
      cardId: expectedWireCardId, decision: 'approved',
      clickedBy: { userId, name: 'Test User' },
      _meta: { 'nia/confirmationToken': token },
    }), false);
    assert.equal(executedCallbacks.length, 3);
  } finally {
    child.kill();
    await proxy.close();
    await Promise.all([niaServer.close(), localMcp.close()]);
    await rm(dir, { recursive: true, force: true });
  }
});

async function waitUntil(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error('Timed out waiting for condition');
}

function sseFrame(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

async function startCardTestHarness(options = {}) {
  const { executeDelayMs = 0 } = options;
  const dir = await mkdtemp(join(tmpdir(), 'agy-mcp-persist-'));
  const tokenFile = join(dir, 'token');
  const stateDir = join(dir, 'state');
  await writeFile(tokenFile, 'bridge-access-token');

  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };

  const teamId = 'a'.repeat(24);
  const sessionId = 'b'.repeat(24);
  const userId = 'c'.repeat(24);
  const upserts = [];
  const cardResults = [];
  const ackedDeliveries = [];
  let streamRes;

  const niaServer = await startHttpServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/bridge/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      streamRes = res;
      req.on('close', () => { if (streamRes === res) streamRes = undefined; });
      return;
    }
    if (url.pathname === '/api/bridge/contract') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ systemPrompt: '', tools: [], teamId, issuer: niaServer.url, eventSeq: 10 }));
      return;
    }
    if (url.pathname === '/oauth2/jwks') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    if (url.pathname === '/api/bridge/events') {
      for (const ev of body.events ?? []) {
        if (ev.type === 'ack') ackedDeliveries.push(ev.deliveryId);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ackSeq: body.events.at(-1).seq }));
      return;
    }
    if (url.pathname === '/api/bridge/cards/upsert') {
      upserts.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, cardId: body.cardId, status: 'pending' }));
      return;
    }
    if (url.pathname === '/api/bridge/cards/result') {
      cardResults.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, cardId: body.cardId, status: body.status }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const executedCallbacks = [];
  const localMcp = await startHttpServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (msg.method === 'initialize') {
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'mcp-sess-1' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }));
      return;
    }
    if (msg.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (msg.method === 'tools/call' && msg.params.name === 'draft_local_reply') {
      const draftId = msg.params.arguments?.draftId ?? 'draft_1';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: 'Draft created' }],
          structuredContent: {
            _niaCard: true,
            card: {
              id: `local-send:${draftId}`,
              title: `Send ${draftId}`,
              subtitle: 'Local Reply',
              action: {
                label: 'Send',
                handler: {
                  server: 'local-reply',
                  toolName: 'execute_local_send',
                  arguments: { proposalId: draftId },
                },
              },
            },
          },
        },
      }));
      return;
    }
    if (msg.method === 'tools/call' && msg.params.name === 'execute_local_send') {
      if (executeDelayMs > 0) await new Promise(r => setTimeout(r, executeDelayMs));
      executedCallbacks.push(msg.params);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: 'sent' }],
          structuredContent: { ok: true, status: 'success', statusLabel: '已发送', result: { proposalId: msg.params.arguments.proposalId } },
        },
      }));
      return;
    }
    res.writeHead(400);
    res.end();
  });

  const makeToken = (cardId, args) => {
    const now = Math.floor(Date.now() / 1000);
    return signConfirmationToken(privateKey, 'k1', {
      iss: niaServer.url,
      aud: 'nia-teams-workload',
      sub: 'nia-teams-platform',
      principal_type: 'service',
      human_confirmed: true,
      confirmed_by: userId,
      confirmed_by_name: 'Test User',
      jti: `jti-${Math.random()}`,
      iat: now,
      exp: now + 120,
      confirmation_card_id: cardId,
      context_server: 'agent-bridge',
      context_destination: 'https://nia-teams.com/ws/agent-bridge',
      context_tool: 'execute_local_send',
      context_arguments_sha256: canonicalJsonSha256(args),
    });
  };

  return {
    dir,
    stateDir,
    tokenFile,
    teamId,
    sessionId,
    userId,
    niaServer,
    localMcp,
    servers: { 'local-reply': { url: `${localMcp.url}/mcp` } },
    upserts,
    cardResults,
    ackedDeliveries,
    executedCallbacks,
    makeToken,
    getStream: () => streamRes,
    sendSse: (event, data) => streamRes.write(sseFrame(event, data)),
    close: async () => {
      if (streamRes && !streamRes.destroyed) streamRes.end();
      await Promise.all([niaServer.close(), localMcp.close()]);
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test('pending MCP confirmation cards keep SessionWorker active past idleMs and allow retirement after completion', async () => {
  const h = await startCardTestHarness();
  const warnings = [];
  const manager = createLocalMcpCardManager({
    servers: h.servers,
    baseUrl: h.niaServer.url,
    tokenFile: h.tokenFile,
    stateDir: h.stateDir,
    credentials: { teamId: h.teamId, issuer: h.niaServer.url },
    warn: msg => warnings.push(msg),
  });
  let proxy;
  let child;
  let adapterClosed = false;
  const supervisor = new BridgeSupervisor({
    baseUrl: h.niaServer.url,
    tokenFile: h.tokenFile,
    idleMs: 60,
    handleCardAction: (action, signal) => manager.handleUnmatchedCardAction(action, signal),
    createAdapter: async ({ sessionId, baseUrl, tokenFile, contract, uplink }) => {
      proxy = await createLocalMcpProxy({
        servers: h.servers,
        sessionId,
        baseUrl,
        tokenFile,
        stateDir: h.stateDir,
        contract,
        credentials: { teamId: h.teamId, issuer: h.niaServer.url },
        manager,
        warn: msg => warnings.push(msg),
      });
      return {
        async dispatch(command) {
          const spec = proxy.mcpServers[0];
          child = spawn(spec.command, spec.args, {
            env: { ...process.env, ...Object.fromEntries(spec.env.map(e => [e.name, e.value])) },
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          await sendStdioRpc(child, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
          await sendStdioRpc(child, {
            jsonrpc: '2.0', id: 2, method: 'tools/call',
            params: { name: 'draft_local_reply', arguments: { draftId: 'idle_1' } },
          });
          await uplink.waitForAck(uplink.emit('ack', { deliveryId: command.deliveries[0].id }));
        },
        cancel() {},
        cardAction(action) { return proxy.cardAction(action); },
        isActive() { return proxy.hasPendingCards(); },
        async close() {
          adapterClosed = true;
          child?.kill();
          await proxy.close();
        },
      };
    },
  });
  const running = supervisor.start();
  try {
    await waitUntil(() => Boolean(h.getStream()));
    h.sendSse('dispatch', {
      sessionId: h.sessionId,
      eventSeq: 10,
      turnId: 'turn-1',
      deliveries: [{ id: 'del-1', text: 'draft' }],
    });
    await waitUntil(() => h.upserts.length === 1 && h.ackedDeliveries.includes('del-1'));
    assert.equal(proxy.hasPendingCards(), true);

    // Wait well past idleMs (60ms) - worker must remain alive while card is pending.
    await new Promise(r => setTimeout(r, 200));
    assert.equal(adapterClosed, false);
    assert.deepEqual(supervisor.sessionIds, [h.sessionId]);

    const wireCardId = `agent_bridge:${h.teamId}:local-send:idle_1`;
    h.sendSse('card_action', {
      sessionId: h.sessionId,
      eventSeq: 11,
      deliveryId: 'card-del-1',
      cardId: wireCardId,
      decision: 'approved',
      clickedBy: { userId: h.userId, name: 'Test User' },
      _meta: { 'nia/confirmationToken': h.makeToken(wireCardId, { proposalId: 'idle_1' }) },
    });

    await waitUntil(() => h.cardResults.length === 1 && h.ackedDeliveries.includes('card-del-1'));
    assert.equal(h.executedCallbacks.length, 1);
    assert.deepEqual(h.executedCallbacks[0].arguments, { proposalId: 'idle_1' });
    assert.equal(h.cardResults[0].status, 'success');
    assert.equal(warnings.length, 0);

    // Once card execution completes, worker should retire normally after idleMs.
    await waitUntil(() => adapterClosed && supervisor.sessionIds.length === 0);
  } finally {
    child?.kill();
    await supervisor.close();
    await running;
    await manager.close();
    await h.close();
  }
});

test('persisted MCP confirmation cards survive daemon restart and support both approval and cancel cleanup', async () => {
  const h = await startCardTestHarness();
  const warnings = [];
  const cardFile = join(h.stateDir, 'mcp-cards', `${h.sessionId}.json`);

  // Phase 1: old process creates two pending cards and exits.
  const manager1 = createLocalMcpCardManager({
    servers: h.servers,
    baseUrl: h.niaServer.url,
    tokenFile: h.tokenFile,
    stateDir: h.stateDir,
    credentials: { teamId: h.teamId, issuer: h.niaServer.url },
    warn: msg => warnings.push(msg),
  });
  const proxy1 = await createLocalMcpProxy({
    servers: h.servers,
    sessionId: h.sessionId,
    baseUrl: h.niaServer.url,
    tokenFile: h.tokenFile,
    stateDir: h.stateDir,
    contract: { systemPrompt: '', tools: [], teamId: h.teamId, issuer: h.niaServer.url },
    credentials: { teamId: h.teamId, issuer: h.niaServer.url },
    manager: manager1,
    warn: msg => warnings.push(msg),
  });
  const spec = proxy1.mcpServers[0];
  const child = spawn(spec.command, spec.args, {
    env: { ...process.env, ...Object.fromEntries(spec.env.map(e => [e.name, e.value])) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  try {
    await sendStdioRpc(child, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    await sendStdioRpc(child, {
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'draft_local_reply', arguments: { draftId: 'restart_approve' } },
    });
    await sendStdioRpc(child, {
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'draft_local_reply', arguments: { draftId: 'restart_cancel' } },
    });
  } finally {
    child.kill();
    await proxy1.close();
    await manager1.close();
  }

  // Verify persisted file exists with both cards.
  const persisted = JSON.parse(await readFile(cardFile, 'utf8'));
  const cardApprove = `agent_bridge:${h.teamId}:local-send:restart_approve`;
  const cardCancel = `agent_bridge:${h.teamId}:local-send:restart_cancel`;
  assert.ok(persisted.cards[cardApprove]);
  assert.ok(persisted.cards[cardCancel]);

  // Phase 2: fresh manager + supervisor (simulating daemon restart with no live adapter).
  const manager2 = createLocalMcpCardManager({
    servers: h.servers,
    baseUrl: h.niaServer.url,
    tokenFile: h.tokenFile,
    stateDir: h.stateDir,
    credentials: { teamId: h.teamId, issuer: h.niaServer.url },
    warn: msg => warnings.push(msg),
  });
  const supervisor = new BridgeSupervisor({
    baseUrl: h.niaServer.url,
    tokenFile: h.tokenFile,
    idleMs: 60,
    handleCardAction: (action, signal) => manager2.handleUnmatchedCardAction(action, signal),
    createAdapter: () => assert.fail('card_action recovery must not spawn an AGY adapter'),
  });
  const running = supervisor.start();
  try {
    await waitUntil(() => Boolean(h.getStream()));
    h.sendSse('card_action', {
      sessionId: h.sessionId,
      eventSeq: 11,
      deliveryId: 'restart-del-1',
      cardId: cardApprove,
      decision: 'approved',
      clickedBy: { userId: h.userId, name: 'Test User' },
      _meta: { 'nia/confirmationToken': h.makeToken(cardApprove, { proposalId: 'restart_approve' }) },
    });
    await waitUntil(() => h.cardResults.length === 1 && h.ackedDeliveries.includes('restart-del-1'));
    assert.equal(h.executedCallbacks.length, 1);
    assert.deepEqual(h.executedCallbacks[0].arguments, { proposalId: 'restart_approve' });
    assert.equal(h.cardResults[0].status, 'success');

    // Cancel the second card and verify persisted file is cleaned up.
    h.sendSse('card_action', {
      sessionId: h.sessionId,
      eventSeq: 12,
      deliveryId: 'restart-del-2',
      cardId: cardCancel,
      decision: 'canceled',
      clickedBy: { userId: h.userId, name: 'Test User' },
    });
    await waitUntil(() => h.ackedDeliveries.includes('restart-del-2'));
    assert.equal(h.executedCallbacks.length, 1);
    assert.equal(h.cardResults.length, 1);
    await assert.rejects(() => access(cardFile), { code: 'ENOENT' });
    assert.equal(warnings.length, 0);
  } finally {
    await supervisor.close();
    await running;
    await manager2.close();
    await h.close();
  }
});

test('unknown or corrupted MCP cardId reports failed card result instead of silently acking', async () => {
  const h = await startCardTestHarness();
  const warnings = [];
  const cardsDir = join(h.stateDir, 'mcp-cards');
  await mkdir(cardsDir, { recursive: true });
  await writeFile(join(cardsDir, `${h.sessionId}.json`), '{not-valid-json');

  const manager = createLocalMcpCardManager({
    servers: h.servers,
    baseUrl: h.niaServer.url,
    tokenFile: h.tokenFile,
    stateDir: h.stateDir,
    credentials: { teamId: h.teamId, issuer: h.niaServer.url },
    warn: msg => warnings.push(msg),
  });
  const supervisor = new BridgeSupervisor({
    baseUrl: h.niaServer.url,
    tokenFile: h.tokenFile,
    idleMs: 60,
    handleCardAction: (action, signal) => manager.handleUnmatchedCardAction(action, signal),
    createAdapter: () => assert.fail('unmatched card_action must not spawn an AGY adapter'),
  });
  const running = supervisor.start();
  try {
    await waitUntil(() => Boolean(h.getStream()));
    const unknownCardId = `agent_bridge:${h.teamId}:local-send:missing_card`;
    h.sendSse('card_action', {
      sessionId: h.sessionId,
      eventSeq: 11,
      deliveryId: 'missing-del-1',
      cardId: unknownCardId,
      decision: 'approved',
      clickedBy: { userId: h.userId, name: 'Test User' },
    });
    await waitUntil(() => h.cardResults.length === 1 && h.ackedDeliveries.includes('missing-del-1'));
    assert.equal(h.cardResults[0].sessionId, h.sessionId);
    assert.equal(h.cardResults[0].cardId, unknownCardId);
    assert.equal(h.cardResults[0].status, 'failed');
    assert.equal(h.cardResults[0].statusLabel, '执行失败');
    assert.ok(h.cardResults[0].errorMessage.includes('no longer pending'));
    assert.ok(warnings.some(w => w.includes('Failed to load persisted MCP cards')));

    // Unknown canceled card should ack cleanly without reporting failed.
    h.sendSse('card_action', {
      sessionId: h.sessionId,
      eventSeq: 12,
      deliveryId: 'missing-del-2',
      cardId: `agent_bridge:${h.teamId}:local-send:missing_cancel`,
      decision: 'canceled',
      clickedBy: { userId: h.userId, name: 'Test User' },
    });
    await waitUntil(() => h.ackedDeliveries.includes('missing-del-2'));
    assert.equal(h.cardResults.length, 1);
  } finally {
    await supervisor.close();
    await running;
    await manager.close();
    await h.close();
  }
});

test('duplicate approved card_action while cold-start execution is in-flight does not report failed', async () => {
  const h = await startCardTestHarness({ executeDelayMs: 120 });
  const warnings = [];
  const wireCardId = `agent_bridge:${h.teamId}:local-send:dup_inflight`;

  const manager1 = createLocalMcpCardManager({
    servers: h.servers,
    baseUrl: h.niaServer.url,
    tokenFile: h.tokenFile,
    stateDir: h.stateDir,
    credentials: { teamId: h.teamId, issuer: h.niaServer.url },
    warn: msg => warnings.push(msg),
  });
  const proxy1 = await createLocalMcpProxy({
    servers: h.servers,
    sessionId: h.sessionId,
    baseUrl: h.niaServer.url,
    tokenFile: h.tokenFile,
    stateDir: h.stateDir,
    contract: { systemPrompt: '', tools: [], teamId: h.teamId, issuer: h.niaServer.url },
    credentials: { teamId: h.teamId, issuer: h.niaServer.url },
    manager: manager1,
    warn: msg => warnings.push(msg),
  });
  const spec = proxy1.mcpServers[0];
  const child = spawn(spec.command, spec.args, {
    env: { ...process.env, ...Object.fromEntries(spec.env.map(e => [e.name, e.value])) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  try {
    await sendStdioRpc(child, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    await sendStdioRpc(child, {
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'draft_local_reply', arguments: { draftId: 'dup_inflight' } },
    });
  } finally {
    child.kill();
    await proxy1.close();
    await manager1.close();
  }

  const manager2 = createLocalMcpCardManager({
    servers: h.servers,
    baseUrl: h.niaServer.url,
    tokenFile: h.tokenFile,
    stateDir: h.stateDir,
    credentials: { teamId: h.teamId, issuer: h.niaServer.url },
    warn: msg => warnings.push(msg),
  });
  const supervisor = new BridgeSupervisor({
    baseUrl: h.niaServer.url,
    tokenFile: h.tokenFile,
    idleMs: 60,
    handleCardAction: (action, signal) => manager2.handleUnmatchedCardAction(action, signal),
    createAdapter: () => assert.fail('card_action recovery must not spawn an AGY adapter'),
  });
  const running = supervisor.start();
  try {
    await waitUntil(() => Boolean(h.getStream()));
    const token = h.makeToken(wireCardId, { proposalId: 'dup_inflight' });
    // Fire two back-to-back approved frames before cold ensureLoaded completes.
    h.sendSse('card_action', {
      sessionId: h.sessionId,
      eventSeq: 11,
      deliveryId: 'dup-del-1',
      cardId: wireCardId,
      decision: 'approved',
      clickedBy: { userId: h.userId, name: 'Test User' },
      _meta: { 'nia/confirmationToken': token },
    });
    h.sendSse('card_action', {
      sessionId: h.sessionId,
      eventSeq: 12,
      deliveryId: 'dup-del-2',
      cardId: wireCardId,
      decision: 'approved',
      clickedBy: { userId: h.userId, name: 'Test User' },
      _meta: { 'nia/confirmationToken': token },
    });

    await waitUntil(() => h.cardResults.length === 1 && h.ackedDeliveries.includes('dup-del-1') && h.ackedDeliveries.includes('dup-del-2'));
    await new Promise(r => setTimeout(r, 150));
    assert.equal(h.executedCallbacks.length, 1);
    assert.equal(h.cardResults.length, 1);
    assert.equal(h.cardResults[0].status, 'success');
    assert.equal(warnings.length, 0);
  } finally {
    await supervisor.close();
    await running;
    await manager2.close();
    await h.close();
  }
});

test('createLocalMcpProxy appends [Card emitted: <wireCardId>] even when upstream omits content, and surfaces error without ack when upsert fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-mcp-ack-'));
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, 'bridge-access-token');
  const teamId = 'a'.repeat(24);
  const sessionId = 'b'.repeat(24);
  let failUpsert = false;

  const niaServer = await startHttpServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    if (req.url === '/api/bridge/cards/upsert') {
      if (failUpsert) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'upsert failed' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, cardId: body.cardId, status: 'pending' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const localMcp = await startHttpServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (msg.method === 'initialize') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }));
      return;
    }
    if (msg.method === 'tools/call') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          structuredContent: {
            _niaCard: true,
            card: {
              id: `local-send:${msg.params.arguments.draftId}`,
              title: 'Send reply',
              subtitle: 'Local Reply',
              action: { label: 'Send', handler: { toolName: 'execute_local_send', arguments: { id: msg.params.arguments.draftId } } },
            },
          },
        },
      }));
      return;
    }
    res.writeHead(202);
    res.end();
  });

  const proxy = await createLocalMcpProxy({
    servers: { 'local-reply': { url: `${localMcp.url}/mcp` } },
    sessionId,
    baseUrl: niaServer.url,
    tokenFile,
    contract: { sessionId, teamId, issuer: niaServer.url, tools: [] },
    credentials: { teamId, issuer: niaServer.url },
  });
  const spec = proxy.mcpServers[0];
  const child = spawn(spec.command, spec.args, {
    env: { ...process.env, ...Object.fromEntries(spec.env.map(e => [e.name, e.value])) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  try {
    await sendStdioRpc(child, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });

    const okResp = await sendStdioRpc(child, {
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'draft_no_content', arguments: { draftId: 'no_content_1' } },
    });
    assert.deepEqual(okResp.result.content, [
      { type: 'text', text: `[Card emitted: agent_bridge:${teamId}:local-send:no_content_1]` },
    ]);

    failUpsert = true;
    const errResp = await sendStdioRpc(child, {
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'draft_fail_upsert', arguments: { draftId: 'fail_1' } },
    });
    assert.ok(errResp.error);
    assert.equal(errResp.result, undefined);
  } finally {
    child.kill();
    await proxy.close();
    await localMcp.close();
    await niaServer.close();
    await rm(dir, { recursive: true, force: true });
  }
});
