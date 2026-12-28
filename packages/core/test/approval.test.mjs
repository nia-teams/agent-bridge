import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { BridgeHttp, cancelBridgeCard, canonicalJson, parseBridgeSse, reportBridgeCardResult, upsertBridgeCard, verifyConfirmationToken } from '../dist/index.js';
import { confirmationFixture } from './confirmation-fixture.mjs';
import { sse, session, temp } from './helpers.mjs';

const cardId = `agent_bridge:${session}:unique-card`;

test('RS256 confirmation binds the exact operation and rejects forged, expired or malformed proofs', async t => {
  const fixedNowSec = 1_800_000_000;
  t.mock.method(Date, 'now', () => fixedNowSec * 1000);
  const fixture = confirmationFixture();
  const expected = { issuer: 'https://issuer.invalid', cardId, tool: 'agy.approval', arguments: { x: ['foo', { z: 2, a: 1 }], a: true } };
  const options = { fetchImpl: async (url, init) => {
    assert.equal(url.href, `${expected.issuer}/oauth2/jwks`);
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers, undefined);
    return Response.json({ keys: [fixture.key] });
  } };
  const meta = token => ({ 'nia/confirmationToken': token });
  const valid = fixture.token(expected);
  await verifyConfirmationToken(meta(valid), { ...expected, arguments: { a: true, x: ['foo', { a: 1, z: 2 }] } }, options);
  const aheadClock = fixture.token(expected, { iat: fixedNowSec + 5, nbf: fixedNowSec + 5, exp: fixedNowSec + 305 });
  await verifyConfirmationToken(meta(aheadClock), expected, options);
  const edgeClock = fixture.token(expected, { iat: fixedNowSec + 30, nbf: fixedNowSec + 30, exp: fixedNowSec + 330 });
  await verifyConfirmationToken(meta(edgeClock), expected, options);
  await assert.rejects(verifyConfirmationToken(undefined, expected, options));
  await assert.rejects(verifyConfirmationToken(meta(valid), { ...expected, arguments: { x: 'foo', a: true } }, options));
  await assert.rejects(verifyConfirmationToken(meta(valid), { ...expected, cardId: `${cardId}-other` }, options));
  const invalid = [
    fixture.token(expected, { context_server: 'other' }),
    fixture.token(expected, { context_tool: 'other' }),
    fixture.token(expected, { context_destination: 'https://other.invalid/' }),
    fixture.token(expected, { exp: 0 }),
    fixture.token(expected, { iat: fixedNowSec - 10 }),
    fixture.token(expected, { human_confirmed: false }),
    fixture.token(expected, { iss: 'https://other.invalid' }),
    fixture.token(expected, { aud: 'https://nia-teams.com/ws/agent-bridge' }),
    fixture.token(expected, { sub: 'other' }),
    fixture.token(expected, { principal_type: 'user' }),
    fixture.token(expected, { nbf: fixedNowSec + 31 }),
    fixture.token(expected, { confirmed_by: 'bad' }),
    fixture.token(expected, {}, { alg: 'HS256' }),
    fixture.token(expected, {}, { kid: 'wrong' }),
    `${valid.slice(0, valid.lastIndexOf('.') + 1)}${Buffer.alloc(256).toString('base64url')}`,
  ];
  for (const token of invalid) await assert.rejects(verifyConfirmationToken(meta(token), expected, options));
  assert.equal(canonicalJson({ ü: null, a: [{ b: true, a: -0 }], '2': 2, '10': 10 }), '{"10":10,"2":2,"a":[{"a":0,"b":true}],"ü":null}');
  assert.throws(() => canonicalJson([,]));
  assert.throws(() => canonicalJson({ a: undefined }));
});

test('confirmation rejects malformed encodings and bounds the unauthenticated JWKS body', async () => {
  const fixture = confirmationFixture();
  const expected = { issuer: 'https://issuer.invalid', cardId, tool: 'agy.approval', arguments: {} };
  const token = fixture.token(expected);
  const [header, claims, signature] = token.split('.');
  const invalid = { message: 'Invalid Bridge confirmation token' };
  for (const malformed of [`e1.${claims}.${signature}`, `ew.${claims}.${signature}`, `${header}.e30=.${signature}`,
    `${header}.${claims}.!`, `${header}.${claims}.${signature}=`]) {
    await assert.rejects(verifyConfirmationToken({ 'nia/confirmationToken': malformed }, expected, {
      fetchImpl: () => assert.fail('Malformed token should not fetch keys'),
    }), invalid);
  }
  const verifyWith = response => verifyConfirmationToken({ 'nia/confirmationToken': token }, expected, { fetchImpl: async () => response });
  await assert.rejects(verifyWith(new Response('{')), invalid);
  await assert.rejects(verifyWith(Response.json(null)), invalid);
  await assert.rejects(verifyWith(Response.json({ keys: [null, fixture.key] })), invalid);
  await assert.rejects(verifyWith(Response.json({ keys: Array(33).fill(fixture.key) })), invalid);
  await assert.rejects(verifyWith(Response.json({ keys: [{ ...fixture.key, n: 'AA' }] })), invalid);
  let canceled = false;
  const oversized = new ReadableStream({ start(controller) {
    controller.enqueue(Buffer.alloc(64 * 1024));
    controller.enqueue(Buffer.alloc(1));
  }, cancel() { canceled = true; } });
  await assert.rejects(verifyWith(new Response(oversized)), invalid);
  assert.equal(canceled, true);
});

test('parses a standalone card_action SSE frame with no prompt fields', async () => {
  const action = { sessionId: session, eventSeq: 12, deliveryId: 'receipt', cardId, decision: 'approved',
    clickedBy: { userId: session, name: 'Reviewer' }, _meta: { 'nia/confirmationToken': 'proof' } };
  const wire = sse('card_action', action);
  const stream = new ReadableStream({ start(controller) {
    for (const slice of [wire.slice(0, 10), wire.slice(10, 77), wire.slice(77)]) controller.enqueue(Buffer.from(slice));
    controller.close();
  } });
  const frames = [];
  for await (const frame of parseBridgeSse(stream)) frames.push(frame);
  assert.deepEqual(frames, [{ ...action, type: 'card_action' }]);
});

test('card HTTP helpers send the exact wire bodies, reload token on 401 and check acknowledgements', async t => {
  const tokenFile = join(await temp(t), 'token');
  await writeFile(tokenFile, 'old');
  const signal = new AbortController().signal;
  const upsert = { sessionId: session, cardId, toolCallId: 'tool-call', title: 'Allow?', subtitle: 'shell', defaultExpanded: true, asyncResult: true, verifyToolName: 'agy.approval', verifyArguments: {} };
  const cancel = { sessionId: session, cardId };
  const cardResult = { sessionId: session, cardId, status: 'success', statusLabel: 'Sent', result: { messageId: 'm1' } };
  const requests = [];
  const http = new BridgeHttp({ baseUrl: 'https://bridge.invalid', tokenFile, fetchImpl: async (url, init) => {
    const route = new URL(url).pathname;
    requests.push([route, init.headers.get('Authorization'), JSON.parse(init.body)]);
    assert.equal(init.method, 'POST');
    assert.equal(init.signal, signal);
    if (requests.length === 1 || requests.length === 3 || requests.length === 6) {
      await writeFile(tokenFile, requests.length === 1 ? 'new' : requests.length === 3 ? 'newer' : 'newest');
      return new Response('', { status: 401 });
    }
    if (route.endsWith('upsert')) return Response.json({ ok: true, cardId, status: 'pending' });
    if (route.endsWith('result')) return Response.json({ ok: true, cardId, status: 'success' });
    return Response.json({ ok: true, canceled: requests.length === 4 });
  } });
  await upsertBridgeCard(http, upsert, signal);
  await cancelBridgeCard(http, cancel, signal);
  await assert.rejects(cancelBridgeCard(http, cancel, signal), /Invalid Bridge card cancellation/);
  await reportBridgeCardResult(http, cardResult, signal);
  assert.deepEqual(requests, [['/api/bridge/cards/upsert', 'Bearer old', upsert], ['/api/bridge/cards/upsert', 'Bearer new', upsert],
    ['/api/bridge/cards/cancel', 'Bearer new', cancel], ['/api/bridge/cards/cancel', 'Bearer newer', cancel],
    ['/api/bridge/cards/cancel', 'Bearer newer', cancel],
    ['/api/bridge/cards/result', 'Bearer newer', cardResult], ['/api/bridge/cards/result', 'Bearer newest', cardResult]]);
});
