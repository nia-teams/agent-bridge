import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { verify } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { promisify } from 'node:util';
import { challengeMessage, connectRegistrationMessage } from '@nia-teams/agent-bridge-core';
const liveOriginSupported = ['linux', 'darwin', 'win32'].includes(process.platform);
import { json, readJson, secondSession, server, session, sse, temp, waitFor } from '../../core/test/helpers.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/nia-agy.mjs', import.meta.url));
const mock = fileURLToPath(new URL('./mock-acp.mjs', import.meta.url));
for (const mode of ['explicit file token', 'injected file token', 'paired multi-session with ACP restart']) test(`nia-agy CLI: ${mode}`, { timeout: 12_000 }, async t => {
  const scoped = mode !== 'paired multi-session with ACP restart';
  const skipPermissions = mode === 'explicit file token';
  const dir = await temp(t);
  const tokenFile = join(dir, 'external-token');
  const configDir = join(dir, 'config');
  const expected = scoped ? [session] : [session, secondSession];
  const events = new Map(), opened = [], toolCalls = [], routes = [];
  const cursorBySession = new Map([[session, 10], [secondSession, 50]]);
  const pendingTools = new Map();
  const challenge = { teamId: session, keyGeneration: 1, challengeId: 'id', nonce: 'nonce', expiresInSeconds: 120 };
  let publicKey;
  const baseUrl = await server(t, async (req, res, url) => {
    routes.push(url.pathname);
    if (url.pathname === '/api/agent-bridge/connect/start') {
      const body = await readJson(req);
      assert.equal(req.method, 'POST');
      assert.equal(body.agentName, 'Test AGY');
      publicKey = body.publicKey;
      assert.ok(verify(null, connectRegistrationMessage(body), publicKey, Buffer.from(body.signature, 'base64url')));
      return json(res, { flowId: 'flow', pollSecret: 'poll-secret', qrUrl: `${baseUrl}/qr`, expiresInSeconds: 120 });
    }
    if (url.pathname === '/api/agent-bridge/connect/status') {
      assert.equal(url.searchParams.get('flowId'), 'flow');
      assert.equal(req.headers['x-poll-secret'], 'poll-secret');
      return json(res, { status: 'complete', teamId: session, keyGeneration: 1, agentSlug: 'test-agy', agentName: 'Test AGY',
        issuer: 'issuer', userId: session, groupChatId: session, groupChatTitle: 'Test Group', handoffUrl: `${baseUrl}/api/agent-bridge/handoff` });
    }
    if (url.pathname === '/api/agent-bridge/challenge') {
      assert.equal(req.method, 'POST');
      assert.deepEqual(await readJson(req), { teamId: session });
      return json(res, challenge);
    }
    if (url.pathname === '/api/bridge/token') {
      assert.equal(req.method, 'POST');
      const body = await readJson(req);
      assert.equal(body.teamId, session);
      assert.equal(body.challengeId, challenge.challengeId);
      assert.ok(verify(null, Buffer.from(challengeMessage(challenge)), publicKey, Buffer.from(body.signature, 'base64')));
      return json(res, { token: 'bridge-token', expiresAt: Date.now() + 3_600_000 });
    }
    assert.equal(req.headers.authorization, 'Bearer bridge-token');
    const id = url.searchParams.get('sessionId');
    switch (url.pathname) {
      case '/api/bridge/stream':
        assert.equal(url.search, scoped ? `?sessionId=${session}` : (liveOriginSupported ? '?capabilities=live-origin,live-origin-range' : ''));
        opened.push(url.search);
        res.writeHead(200, { 'Content-Type': 'text/event-stream', ...(scoped ? { 'X-Bridge-Event-Seq': 10 } : {}) });
        for (const sid of expected) res.write(sse('message', { sessionId: sid, turnId: `turn-${sid}`,
          ...(scoped ? {} : { eventSeq: cursorBySession.get(sid) }),
          deliveries: [{ id: `delivery-${sid}`, text: `prompt-${sid}` }] }));
        return;
      case '/api/bridge/contract':
        assert.ok(expected.includes(id));
        assert.equal(url.searchParams.get('nativeSkills'), scoped && !url.searchParams.has('toolsOnly') ? '1' : null);
        return json(res, { ...(skipPermissions && { nativeSkills: { managed: ['a-skill'], local: [] } }), systemPrompt: 'Test contract', tools: [{ name: 'send_message', namespace: 'nia-core', description: 'Send a message', inputSchema: { type: 'object' }, deferLoading: false }] });
      case '/api/bridge/tool-call': {
        const body = await readJson(req);
        assert.equal(body.turnId, `turn-${body.sessionId}`);
        assert.equal(body.name, 'send_message');
        assert.equal(body.arguments.text, `prompt-${body.sessionId}`);
        assert.ok(events.get(body.sessionId).some(e => e.type === 'turn_start'));
        toolCalls.push(body);
        // Both ACP+MCP pipelines must reach the server before either receives a reply.
        pendingTools.set(body.sessionId, res);
        if (pendingTools.size === expected.length) for (const [sid, reply] of pendingTools) json(reply, { content: `reply-${sid}` });
        return;
      }
      case '/api/bridge/events': {
        const body = await readJson(req);
        assert.ok(expected.includes(body.sessionId));
        const list = events.get(body.sessionId) ?? [];
        assert.equal(body.events[0].seq, (list.at(-1)?.seq ?? cursorBySession.get(body.sessionId)) + 1);
        list.push(...body.events);
        events.set(body.sessionId, list);
        return json(res, { ok: true, ackSeq: list.at(-1).seq });
      }
      default: assert.fail(`Unexpected route: ${url.pathname}`);
    }
  });
  const args = ['start', '--foreground', ...(skipPermissions ? ['--dangerously-skip-permissions'] : []),
    ...(scoped ? ['--session', session, '--server', baseUrl] : []),
    ...(mode === 'explicit file token' ? ['--token-file', tokenFile] : [])];
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, NIA_AGY_BIN: mock, NIA_AGY_CONFIG_DIR: configDir, NIA_NO_BROWSER: '1',
    MOCK_ACP_SKIP_PERMISSIONS: skipPermissions ? '1' : '0',
    NIA_MCP_TOKEN_FILE: mode === 'injected file token' ? tokenFile : '', MOCK_ACP_RESTART_SESSION: scoped && !skipPermissions ? '' : session, MOCK_ACP_NATIVE: skipPermissions ? session : '' };
  if (scoped) await writeFile(tokenFile, 'bridge-token');
  else assert.match((await exec(process.execPath, [cli, 'connect', '--server', baseUrl, '--agent-name', 'Test AGY'], { env, timeout: 5_000 })).stdout,
    /Agent: Test AGY .*\nGroupChat: Test Group/);
  const child = spawn(process.execPath, [cli, ...args], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
  const exit = once(child, 'exit');
  try {
    await waitFor(() => expected.every(id => events.get(id)?.some(event => event.type === 'idle')), 8_000);
    assert.deepEqual(opened, [scoped ? `?sessionId=${session}` : (liveOriginSupported ? '?capabilities=live-origin,live-origin-range' : '')]);
    assert.equal(toolCalls.length, expected.length);
    for (const id of expected) {
      const list = events.get(id);
      assert.equal(list.filter(event => event.type === 'ack' && event.deliveryId === `delivery-${id}`).length, 1);
      const text = list.filter(event => event.type === 'text_delta').map(event => event.delta).join('');
      assert.equal(text, `reply-${id}${env.MOCK_ACP_RESTART_SESSION === id ? ' | resumed' : ''}`);
      assert.deepEqual(list.filter(event => event.type === 'turn_end').map(event => event.stopReason), ['end_turn']);
      assert.ok(!list.some(event => event.type === 'error'));
    }
    if (skipPermissions) {
      const path = join(dir, '.gemini', `nia-${session}`, 'config', 'skills.json');
      assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { entries: [{ path: '/managed-skills', include_only: ['a-skill'] }] });
    } else assert.equal(existsSync(join(dir, '.gemini', `nia-${session}`)), false);
    assert.equal(routes.filter(route => route === '/api/bridge/token').length, scoped ? 0 : 1);
    assert.equal(routes.includes('/api/agent-bridge/challenge'), !scoped);
    assert.equal(existsSync(join(dir, '.gemini', 'antigravity-cli', 'agents')), false);
    assert.match((await exec(process.execPath, [cli, 'status'], { env })).stdout, new RegExp(`Running.+${child.pid}`));
    assert.match((await exec(process.execPath, [cli, 'stop'], { env })).stdout, new RegExp(`Stopped.+${child.pid}`));
    assert.equal((await exec(process.execPath, [cli, 'status'], { env })).stdout.trim(), 'Stopped');
  } catch (error) { error.message += `\nCLI stderr: ${stderr}`; throw error; }
  finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); assert.deepEqual(await exit, [0, null], stderr); }
});
