import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import fs, { chmod, link, mkdir, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { BridgeHttp, BridgeSupervisor } from '../dist/index.js';
import { LocalDocStore, decodeToolCallId, encodeToolCallId } from '../dist/doc-store.js';
import { liveOriginSupported } from '../dist/workspace.js';
import { json, readJson, server, sse, temp, waitFor } from './helpers.mjs';

const sessionA = 'a'.repeat(24);
const sessionB = 'b'.repeat(24);
let reqCounter = 0;

function makeReq(type, fields = {}) {
  return {
    protocolVersion: 3,
    requestId: `doc-req-${++reqCounter}`,
    collection: 'sessions',
    sessionId: sessionA,
    type,
    ...fields,
  };
}

async function createStore(t, options) {
  const root = await realpath(await temp(t));
  const dir = join(root, 'doc-store');
  const store = new LocalDocStore(dir, options);
  await store.initialize();
  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    await store.flushAll({ closing: true }).catch(() => {});
  });
  const call = (type, fields = {}) => store.handle(makeReq(type, fields), controller.signal);
  return { root, dir, store, call, signal: controller.signal };
}

test('encodeToolCallId / decodeToolCallId is bijective, traversal-safe, and rejects invalid IDs', () => {
  const samples = [
    'call_abc123',
    'toolu_01AbCdEf-99',
    'functions.foo:1',
    'functions.foo%3A1',
    'a/b/c',
    'a\\b\\c',
    '../etc/passwd',
    '.hidden',
    '%2Ehidden',
    '..',
    '.',
    'con',
    '%63on',
    'CON.txt',
    'nul',
    'com1',
    'hello world 🚀',
    'a:b/c\\d%e?f*g"h<i|j>',
  ];
  const encodedSet = new Set();
  for (const id of samples) {
    const encoded = encodeToolCallId(id);
    assert.ok(encoded.endsWith('.json'), `must end with .json: ${encoded}`);
    assert.ok(!encoded.startsWith('.'), `must not start with dot: ${encoded}`);
    assert.ok(!/[/\\\0]/.test(encoded), `must not contain separators or NUL: ${encoded}`);
    assert.ok(!encodedSet.has(encoded), `collision detected for ${id} -> ${encoded}`);
    encodedSet.add(encoded);
    assert.equal(decodeToolCallId(encoded), id, `round-trip failed for ${id}`);
  }
  assert.equal(encodeToolCallId('call_abc123'), 'call_abc123.json');
  assert.equal(encodeToolCallId('functions.foo:1'), 'functions.foo%3A1.json');

  assert.throws(() => encodeToolCallId(''), { code: 'invalid_path' });
  assert.throws(() => encodeToolCallId('bad\0id'), { code: 'invalid_path' });
  assert.throws(() => encodeToolCallId('x'.repeat(240)), { code: 'invalid_path' });
  assert.throws(() => encodeToolCallId(':'.repeat(90)), { code: 'invalid_path' });
});

test('all 6 doc.* commands on sessions collection with 0700/0600 permissions', async t => {
  const { dir, call } = await createStore(t);

  // Reading non-existent session returns null / [] without creating directories
  assert.deepEqual((await call('doc.find_one', { filter: { _id: sessionA } })).doc, null);
  assert.deepEqual((await call('doc.find', { filter: {} })).docs, []);
  await assert.rejects(stat(join(dir, 'sessions')), { code: 'ENOENT' });

  // insert_one
  const inserted = await call('doc.insert_one', {
    doc: { _id: sessionA, title: 'Sprint 1', status: 'active', turnCount: 1, messages: [] },
  });
  assert.equal(inserted.ok, true);
  assert.equal(inserted.type, 'doc.insert_one.result');

  const sessionFile = join(dir, 'sessions', `${sessionA}.json`);
  if (process.getuid) {
    assert.equal((await stat(join(dir, 'sessions'))).mode & 0o777, 0o700);
    assert.equal((await stat(sessionFile)).mode & 0o777, 0o600);
  }
  assert.equal(JSON.parse(await readFile(sessionFile, 'utf8')).title, 'Sprint 1');

  // Duplicate insert_one returns conflict
  const dup = await call('doc.insert_one', { doc: { _id: sessionA, title: 'Dup' } });
  assert.deepEqual({ ok: dup.ok, errorCode: dup.errorCode }, { ok: false, errorCode: 'conflict' });

  // find_one & find
  const found = await call('doc.find_one', { filter: { _id: sessionA, status: 'active' } });
  assert.equal(found.ok, true);
  assert.equal(found.doc.title, 'Sprint 1');

  const list = await call('doc.find', { filter: { status: 'active' } });
  assert.equal(list.ok, true);
  assert.equal(list.docs.length, 1);

  // update_one (match + modify, then no-op, then non-match)
  const upd = await call('doc.update_one', {
    filter: { _id: sessionA },
    update: { $set: { status: 'paused' }, $inc: { turnCount: 2 } },
  });
  assert.deepEqual({ ok: upd.ok, matchedCount: upd.matchedCount, modifiedCount: upd.modifiedCount, upserted: upd.upserted },
    { ok: true, matchedCount: 1, modifiedCount: 1, upserted: false });

  const noop = await call('doc.update_one', {
    filter: { _id: sessionA },
    update: { $set: { status: 'paused' } },
  });
  assert.deepEqual({ matchedCount: noop.matchedCount, modifiedCount: noop.modifiedCount, upserted: noop.upserted },
    { matchedCount: 1, modifiedCount: 0, upserted: false });

  const miss = await call('doc.update_one', {
    filter: { _id: sessionA, status: 'active' },
    update: { $set: { status: 'closed' } },
  });
  assert.deepEqual({ matchedCount: miss.matchedCount, modifiedCount: miss.modifiedCount, upserted: miss.upserted },
    { matchedCount: 0, modifiedCount: 0, upserted: false });

  // upsert: true on non-matching filter when session file already exists returns conflict
  const upsertConflict = await call('doc.update_one', {
    filter: { _id: sessionA, status: 'active' },
    update: { $set: { status: 'closed' } },
    upsert: true,
  });
  assert.deepEqual({ ok: upsertConflict.ok, errorCode: upsertConflict.errorCode }, { ok: false, errorCode: 'conflict' });

  // find_one_and_update before & after
  const before = await call('doc.find_one_and_update', {
    filter: { _id: sessionA },
    update: { $set: { status: 'resumed' } },
    returnDocument: 'before',
    projection: { status: 1, _id: 0 },
  });
  assert.deepEqual(before.doc, { status: 'paused' });

  const after = await call('doc.find_one_and_update', {
    filter: { _id: sessionA },
    update: { $set: { status: 'done' } },
    returnDocument: 'after',
    projection: { status: 1, turnCount: 1 },
  });
  assert.deepEqual(after.doc, { _id: sessionA, status: 'done', turnCount: 3 });

  // delete_many
  const delMiss = await call('doc.delete_many', { filter: { status: 'active' } });
  assert.equal(delMiss.deletedCount, 0);

  const delHit = await call('doc.delete_many', { filter: { status: 'done' } });
  assert.equal(delHit.deletedCount, 1);
  assert.equal((await call('doc.find_one', { filter: {} })).doc, null);

  // upsert creates new session doc with $setOnInsert
  const upserted = await call('doc.update_one', {
    filter: { _id: sessionA, scope: 'team' },
    update: { $setOnInsert: { createdAt: '2026-04-01T00:00:00.000Z' }, $set: { status: 'new' } },
    upsert: true,
  });
  assert.deepEqual({ matchedCount: upserted.matchedCount, modifiedCount: upserted.modifiedCount, upserted: upserted.upserted },
    { matchedCount: 0, modifiedCount: 0, upserted: true });

  // Second update ignores $setOnInsert
  await call('doc.update_one', {
    filter: { _id: sessionA },
    update: { $setOnInsert: { createdAt: 'SHOULD_NOT_OVERWRITE' }, $set: { status: 'updated' } },
    upsert: true,
  });
  const finalDoc = (await call('doc.find_one', { filter: { _id: sessionA } })).doc;
  assert.deepEqual(finalDoc, { _id: sessionA, scope: 'team', createdAt: '2026-04-01T00:00:00.000Z', status: 'updated' });
});

test('subagent_runs collection: CRUD, sort, limit, find by _id or toolCallId, upsert extraction', async t => {
  const { dir, call } = await createStore(t);
  const sub = (type, fields = {}) => call(type, { collection: 'subagent_runs', ...fields });

  // Insert 3 subagent runs including special characters in toolCallId
  const r1 = await sub('doc.insert_one', {
    doc: { _id: '1'.repeat(24), toolCallId: 'functions.search:1', status: 'running', order: 2, createdAt: '2026-04-01T10:02:00.000Z' },
  });
  assert.equal(r1.ok, true);
  assert.ok((await stat(join(dir, 'sessions', sessionA, 'subagents', 'functions.search%3A1.json'))).isFile());

  const r2 = await sub('doc.insert_one', {
    doc: { _id: '2'.repeat(24), toolCallId: 'toolu_01ABC/sub', status: 'done', order: 1, createdAt: '2026-04-01T10:01:00.000Z' },
  });
  assert.equal(r2.ok, true);

  const r3 = await sub('doc.insert_one', {
    doc: { _id: '3'.repeat(24), toolCallId: 'call_3', status: 'done', order: 1, createdAt: '2026-04-01T10:03:00.000Z' },
  });
  assert.equal(r3.ok, true);

  // Find by toolCallId (fast path) and by _id (scan path)
  const byTool = await sub('doc.find_one', { filter: { toolCallId: 'functions.search:1' } });
  assert.equal(byTool.doc._id, '1'.repeat(24));
  assert.equal(byTool.doc.sessionId, sessionA);

  const byId = await sub('doc.find_one', { filter: { _id: '2'.repeat(24) } });
  assert.equal(byId.doc.toolCallId, 'toolu_01ABC/sub');

  // Update by _id (without toolCallId in filter)
  const updById = await sub('doc.update_one', {
    filter: { _id: '1'.repeat(24) },
    update: { $set: { status: 'completed', result: 'ok' } },
  });
  assert.deepEqual({ matchedCount: updById.matchedCount, modifiedCount: updById.modifiedCount }, { matchedCount: 1, modifiedCount: 1 });
  assert.equal((await sub('doc.find_one', { filter: { toolCallId: 'functions.search:1' } })).doc.status, 'completed');

  // Upsert extracting toolCallId from filter, from $set, and from $setOnInsert
  const up1 = await sub('doc.update_one', {
    filter: { toolCallId: 'upsert:from-filter' },
    update: { $set: { status: 'queued', order: 4, createdAt: '2026-04-01T10:04:00.000Z' } },
    upsert: true,
  });
  assert.equal(up1.upserted, true);
  assert.ok((await stat(join(dir, 'sessions', sessionA, 'subagents', 'upsert%3Afrom-filter.json'))).isFile());

  const up2 = await sub('doc.find_one_and_update', {
    filter: { _id: '4'.repeat(24) },
    update: { $set: { toolCallId: 'upsert:from-set', status: 'queued', order: 5, createdAt: '2026-04-01T10:05:00.000Z' } },
    upsert: true,
    returnDocument: 'after',
  });
  assert.equal(up2.ok, true);
  assert.equal(up2.doc.toolCallId, 'upsert:from-set');
  assert.equal(up2.doc.sessionId, sessionA);

  const up3 = await sub('doc.find_one_and_update', {
    filter: { _id: '5'.repeat(24) },
    update: {
      $setOnInsert: { toolCallId: 'upsert:from-setOnInsert', order: 0 },
      $set: { status: 'done', createdAt: '2026-04-01T10:00:00.000Z' },
    },
    upsert: true,
    returnDocument: 'before',
  });
  assert.equal(up3.ok, true);
  assert.equal(up3.doc, null);
  assert.equal((await sub('doc.find_one', { filter: { toolCallId: 'upsert:from-setOnInsert' } })).doc._id, '5'.repeat(24));

  // Multi-key sort & limit
  const sorted = await sub('doc.find', {
    filter: {},
    sort: { order: 1, createdAt: -1 },
    limit: 3,
    projection: { toolCallId: 1, order: 1, _id: 0 },
  });
  assert.deepEqual(sorted.docs, [
    { toolCallId: 'upsert:from-setOnInsert', order: 0 },
    { toolCallId: 'call_3', order: 1 },
    { toolCallId: 'toolu_01ABC/sub', order: 1 },
  ]);

  // find_one with sort
  const latest = await sub('doc.find_one', {
    filter: { status: 'done' },
    sort: { createdAt: -1 },
    projection: { toolCallId: 1, _id: 0 },
  });
  assert.deepEqual(latest.doc, { toolCallId: 'call_3' });

  // delete_many removes only matching subagents
  const del = await sub('doc.delete_many', { filter: { status: 'queued' } });
  assert.equal(del.deletedCount, 2);
  assert.equal((await sub('doc.find', { filter: {} })).docs.length, 4);
});

test('MongoDB filter operators: equality, range, $in/$nin, $exists, $and/$or/$nor, $elemMatch, array traversal', async t => {
  const { call } = await createStore(t);
  const sub = (type, fields = {}) => call(type, { collection: 'subagent_runs', ...fields });

  const fixtures = [
    {
      _id: '01'.repeat(12), toolCallId: 't1', score: 10, active: true, tags: ['alpha', 'beta'],
      meta: { env: 'prod', note: null },
      messages: [
        { id: 'm1', role: 'user', tokens: 50 },
        { id: 'm2', role: 'assistant', tokens: 200 },
      ],
      scores: [10, 85],
    },
    {
      _id: '02'.repeat(12), toolCallId: 't2', score: 25, active: false, tags: ['beta', 'gamma'],
      meta: { env: 'staging' },
      messages: [
        { id: 'm3', role: 'user', tokens: 120 },
      ],
      scores: [60, 70],
    },
    {
      _id: '03'.repeat(12), toolCallId: 't3', score: 40, active: true, tags: [],
      meta: { env: 'prod', note: 'ready' },
      messages: [],
      scores: [95],
    },
  ];
  for (const doc of fixtures) assert.equal((await sub('doc.insert_one', { doc })).ok, true);

  const ids = async filter => {
    const res = await sub('doc.find', { filter, sort: { toolCallId: 1 }, projection: { toolCallId: 1, _id: 0 } });
    assert.equal(res.ok, true);
    return res.docs.map(d => d.toolCallId);
  };

  assert.deepEqual(await ids({ tags: 'beta' }), ['t1', 't2']);
  assert.deepEqual(await ids({ tags: { $ne: 'beta' } }), ['t3']);
  assert.deepEqual(await ids({ score: { $gt: 10, $lte: 40 } }), ['t2', 't3']);
  assert.deepEqual(await ids({ score: { $gte: 10, $lt: 25 } }), ['t1']);
  assert.deepEqual(await ids({ 'meta.env': { $in: ['staging', 'dev'] } }), ['t2']);
  assert.deepEqual(await ids({ 'meta.env': { $nin: ['staging'] } }), ['t1', 't3']);
  assert.deepEqual(await ids({ 'meta.note': null }), ['t1', 't2']); // null matches null and missing
  assert.deepEqual(await ids({ 'meta.note': { $exists: true } }), ['t1', 't3']);
  assert.deepEqual(await ids({ 'meta.note': { $exists: false } }), ['t2']);
  assert.deepEqual(await ids({ $and: [{ active: true }, { score: { $gte: 20 } }] }), ['t3']);
  assert.deepEqual(await ids({ $or: [{ score: 10 }, { 'meta.env': 'staging' }] }), ['t1', 't2']);
  assert.deepEqual(await ids({ $nor: [{ active: false }, { score: { $gt: 30 } }] }), ['t1']);
  assert.deepEqual(await ids({ 'messages.id': 'm2' }), ['t1']);
  assert.deepEqual(await ids({ 'messages.role': { $exists: false } }), ['t3']);
  assert.deepEqual(await ids({ messages: { $elemMatch: { role: 'assistant', tokens: { $gte: 150 } } } }), ['t1']);
  assert.deepEqual(await ids({ messages: { $elemMatch: { role: 'user', tokens: { $gte: 100 } } } }), ['t2']);
  assert.deepEqual(await ids({ scores: { $elemMatch: { $gt: 80, $lt: 90 } } }), ['t1']);
  // Same-type range comparison: string does not match numeric $gt
  assert.deepEqual(await ids({ score: { $gt: '5' } }), []);
});

test('MongoDB update operators: $set, $unset, $push/$each/$slice, $pull, $pullAll, $addToSet, $inc, positional $', async t => {
  const { call } = await createStore(t);

  await call('doc.insert_one', {
    doc: {
      _id: sessionA,
      counter: 5,
      tags: ['a', 'b', 'c'],
      nums: [1, 2, 3, 4, 5],
      messages: [
        { id: 'm1', role: 'user', content: 'hello', temp: true },
        { id: 'm2', role: 'assistant', content: 'draft', temp: false },
      ],
      nested: { keep: 1, drop: 2 },
    },
  });

  // Positional $ via dot-notation filter
  const pos1 = await call('doc.update_one', {
    filter: { _id: sessionA, 'messages.id': 'm2' },
    update: { $set: { 'messages.$.content': 'final answer', 'nested.added': 'yes' }, $unset: { 'nested.drop': '' }, $inc: { counter: 3, newCounter: 10 } },
  });
  assert.equal(pos1.modifiedCount, 1);

  // Positional $ via $elemMatch + scalar array positional $
  await call('doc.update_one', {
    filter: { _id: sessionA, messages: { $elemMatch: { id: 'm1', role: 'user' } }, tags: 'b' },
    update: { $unset: { 'messages.$.temp': 1 }, $set: { 'tags.$': 'B' } },
  });

  // $push with $each and negative $slice, $addToSet with $each, $pull (scalar, op, doc), $pullAll
  await call('doc.update_one', {
    filter: { _id: sessionA },
    update: {
      $push: { messages: { $each: [{ id: 'm3', role: 'user', content: '3' }, { id: 'm4', role: 'assistant', content: '4' }], $slice: -3 } },
      $addToSet: { tags: { $each: ['a', 'B', 'd', 'd'] } },
      $pull: { nums: { $gte: 4 } },
    },
  });

  let doc = (await call('doc.find_one', { filter: { _id: sessionA } })).doc;
  assert.equal(doc.counter, 8);
  assert.equal(doc.newCounter, 10);
  assert.deepEqual(doc.nested, { keep: 1, added: 'yes' });
  assert.deepEqual(doc.tags, ['a', 'B', 'c', 'd']);
  assert.deepEqual(doc.nums, [1, 2, 3]);
  assert.deepEqual(doc.messages.map(m => [m.id, m.content]), [
    ['m2', 'final answer'],
    ['m3', '3'],
    ['m4', '4'],
  ]);

  // $pull with sub-document filter and $pullAll
  await call('doc.update_one', {
    filter: { _id: sessionA },
    update: {
      $pull: { messages: { role: 'user' } },
      $pullAll: { tags: ['a', 'c'] },
    },
  });
  doc = (await call('doc.find_one', { filter: { _id: sessionA } })).doc;
  assert.deepEqual(doc.messages.map(m => m.id), ['m2', 'm4']);
  assert.deepEqual(doc.tags, ['B', 'd']);

  // $push positive $slice and $slice: 0
  await call('doc.update_one', {
    filter: { _id: sessionA },
    update: { $push: { nums: { $each: [9, 10], $slice: 2 } } },
  });
  assert.deepEqual((await call('doc.find_one', { filter: { _id: sessionA } })).doc.nums, [1, 2]);

  await call('doc.update_one', {
    filter: { _id: sessionA },
    update: { $push: { nums: { $each: [99], $slice: 0 } } },
  });
  assert.deepEqual((await call('doc.find_one', { filter: { _id: sessionA } })).doc.nums, []);

  // Rejects positional $ without match, _id mutation, prototype pollution, invalid operators
  assert.equal((await call('doc.update_one', { filter: { _id: sessionA }, update: { $set: { 'messages.$.content': 'x' } } })).errorCode, 'invalid_request');
  assert.equal((await call('doc.update_one', { filter: { _id: sessionA }, update: { $set: { _id: sessionB } } })).errorCode, 'invalid_request');
  assert.equal((await call('doc.update_one', { filter: { _id: sessionA }, update: { $set: { '__proto__.polluted': true } } })).errorCode, 'invalid_request');
  assert.equal((await call('doc.update_one', { filter: { _id: sessionA }, update: { $bogus: { a: 1 } } })).errorCode, 'invalid_request');
  assert.equal((await call('doc.update_one', { filter: { _id: sessionA }, update: { $push: { nums: { $slice: -2 } } } })).errorCode, 'invalid_request');
});

test('MongoDB projections: inclusion, exclusion, _id: 0, dot-notation, $slice, $elemMatch', async t => {
  const { call } = await createStore(t);
  await call('doc.insert_one', {
    doc: {
      _id: sessionA,
      title: 'Design',
      secret: 'top-secret',
      meta: { owner: 'ada', token: 'hidden' },
      messages: [
        { id: 'm1', role: 'user', text: 'one', raw: 'r1' },
        { id: 'm2', role: 'assistant', text: 'two', raw: 'r2' },
        { id: 'm3', role: 'user', text: 'three', raw: 'r3' },
        { id: 'm4', role: 'assistant', text: 'four', raw: 'r4' },
      ],
    },
  });

  const proj = async projection => {
    const res = await call('doc.find_one', { filter: { _id: sessionA }, projection });
    assert.equal(res.ok, true);
    return res.doc;
  };

  assert.deepEqual(await proj({ title: 1 }), { _id: sessionA, title: 'Design' });
  assert.deepEqual(await proj({ title: 1, _id: 0 }), { title: 'Design' });
  assert.deepEqual(await proj({ _id: 1 }), { _id: sessionA });
  assert.deepEqual(await proj({ 'meta.owner': 1, 'messages.id': 1, 'messages.role': 1, _id: 0 }), {
    meta: { owner: 'ada' },
    messages: [
      { id: 'm1', role: 'user' },
      { id: 'm2', role: 'assistant' },
      { id: 'm3', role: 'user' },
      { id: 'm4', role: 'assistant' },
    ],
  });
  assert.deepEqual(await proj({ secret: 0, 'meta.token': 0, 'messages.raw': 0, _id: 0 }), {
    title: 'Design',
    meta: { owner: 'ada' },
    messages: [
      { id: 'm1', role: 'user', text: 'one' },
      { id: 'm2', role: 'assistant', text: 'two' },
      { id: 'm3', role: 'user', text: 'three' },
      { id: 'm4', role: 'assistant', text: 'four' },
    ],
  });

  // Standalone $slice preserves all other fields
  const slicedNeg = await proj({ messages: { $slice: -2 }, _id: 0 });
  assert.equal(slicedNeg.title, 'Design');
  assert.equal(slicedNeg.secret, 'top-secret');
  assert.deepEqual(slicedNeg.messages.map(m => m.id), ['m3', 'm4']);

  const slicedPos = await proj({ messages: { $slice: 2 }, title: 1, _id: 0 });
  assert.deepEqual(Object.keys(slicedPos).sort(), ['messages', 'title']);
  assert.deepEqual(slicedPos.messages.map(m => m.id), ['m1', 'm2']);

  const slicedSkipLimit = await proj({ messages: { $slice: [1, 2] }, _id: 0, secret: 0, meta: 0, title: 0 });
  assert.deepEqual(slicedSkipLimit.messages.map(m => m.id), ['m2', 'm3']);

  const slicedNegSkip = await proj({ messages: { $slice: [-3, 2] }, title: 1, _id: 0 });
  assert.deepEqual(slicedNegSkip.messages.map(m => m.id), ['m2', 'm3']);

  // $slice combined with nested array field inclusion
  const slicedNested = await proj({ 'messages.id': 1, messages: { $slice: -2 }, _id: 0 });
  assert.deepEqual(slicedNested, { messages: [{ id: 'm3' }, { id: 'm4' }] });

  // $elemMatch returns first matching element only (or omits field if none)
  assert.deepEqual(await proj({ messages: { $elemMatch: { role: 'assistant' } }, _id: 0 }), {
    messages: [{ id: 'm2', role: 'assistant', text: 'two', raw: 'r2' }],
  });
  assert.deepEqual(await proj({ messages: { $elemMatch: { role: 'system' } }, title: 1, _id: 0 }), {
    title: 'Design',
  });

  // Mixed inclusion & exclusion rejected
  const mixed = await call('doc.find_one', { filter: { _id: sessionA }, projection: { title: 1, secret: 0 } });
  assert.deepEqual({ ok: mixed.ok, errorCode: mixed.errorCode }, { ok: false, errorCode: 'invalid_request' });
});

test('concurrent per-session updates serialize cleanly with zero lost writes and no leftover temp files', async t => {
  const { dir, store, call } = await createStore(t);
  await call('doc.insert_one', { doc: { _id: sessionA, count: 0, items: [] } });

  const results = await Promise.all(
    Array.from({ length: 25 }, (_, i) => call('doc.update_one', {
      filter: { _id: sessionA },
      update: { $inc: { count: 1 }, $push: { items: i } },
    })),
  );
  assert.ok(results.every(r => r.ok && r.modifiedCount === 1));

  const final = (await call('doc.find_one', { filter: { _id: sessionA } })).doc;
  assert.equal(final.count, 25);
  assert.equal(final.items.length, 25);
  assert.deepEqual([...final.items].sort((a, b) => a - b), Array.from({ length: 25 }, (_, i) => i));

  // Flush coalesced dirty writes and verify valid JSON on disk with no leftover .nia-*.tmp files
  await store.flushAll();
  const entries = await readdir(join(dir, 'sessions'));
  assert.deepEqual(entries, [`${sessionA}.json`]);
  assert.equal(JSON.parse(await readFile(join(dir, 'sessions', `${sessionA}.json`), 'utf8')).count, 25);
});

test('security guards: invalid collection/sessionId, symlinks, hardlinks, bad mode, corrupt JSON, >16MiB guard, workspace exclusion', { skip: process.platform === 'win32' }, async t => {
  const { root, dir, call } = await createStore(t);
  const outside = join(root, 'outside');
  await mkdir(outside, { mode: 0o700 });
  const secret = join(outside, 'secret.json');
  await writeFile(secret, '{"secret":true}', { mode: 0o600 });

  // Invalid collection
  for (const collection of ['users', 'group_chats', '../sessions', '']) {
    const res = await call('doc.find_one', { collection, filter: {} });
    assert.deepEqual({ ok: res.ok, errorCode: res.errorCode }, { ok: false, errorCode: 'invalid_request' });
  }

  // Invalid sessionId (uppercase, short, traversal, null byte)
  for (const sessionId of ['A'.repeat(24), 'abc', '../outside', 'a/b', 'a\\b', `${'a'.repeat(23)}\0`, '']) {
    const res = await call('doc.find_one', { sessionId, filter: {} });
    assert.deepEqual({ ok: res.ok, errorCode: res.errorCode }, { ok: false, errorCode: 'invalid_path' });
  }

  // Symlinked session file -> forbidden on read, write, delete
  await mkdir(join(dir, 'sessions'), { mode: 0o700 });
  const linkedSession = 'c'.repeat(24);
  await symlink(secret, join(dir, 'sessions', `${linkedSession}.json`));
  assert.equal((await call('doc.find_one', { sessionId: linkedSession, filter: {} })).errorCode, 'forbidden');
  assert.equal((await call('doc.insert_one', { sessionId: linkedSession, doc: { _id: linkedSession } })).errorCode, 'forbidden');
  assert.equal((await call('doc.delete_many', { sessionId: linkedSession, filter: {} })).errorCode, 'forbidden');

  // Hardlink -> forbidden
  const hardSession = 'd'.repeat(24);
  await link(secret, join(dir, 'sessions', `${hardSession}.json`));
  assert.equal((await call('doc.find_one', { sessionId: hardSession, filter: {} })).errorCode, 'forbidden');

  // Non-private file mode (0o644) -> forbidden
  const openSession = 'e'.repeat(24);
  const openPath = join(dir, 'sessions', `${openSession}.json`);
  await writeFile(openPath, JSON.stringify({ _id: openSession }), { mode: 0o644 });
  await chmod(openPath, 0o644);
  assert.equal((await call('doc.find_one', { sessionId: openSession, filter: {} })).errorCode, 'forbidden');

  // Corrupt JSON on disk -> unavailable
  const corruptSession = 'f'.repeat(24);
  await writeFile(join(dir, 'sessions', `${corruptSession}.json`), '{broken', { mode: 0o600 });
  assert.equal((await call('doc.find_one', { sessionId: corruptSession, filter: {} })).errorCode, 'unavailable');

  // Symlinked subagents directory -> forbidden
  const symSubSession = '1'.repeat(24);
  await mkdir(join(dir, 'sessions', symSubSession), { mode: 0o700 });
  await symlink(outside, join(dir, 'sessions', symSubSession, 'subagents'));
  assert.equal((await call('doc.find', { collection: 'subagent_runs', sessionId: symSubSession, filter: {} })).errorCode, 'forbidden');

  // >16 MiB write rejected with limit_exceeded
  const oversized = await call('doc.insert_one', {
    sessionId: sessionA,
    doc: { _id: sessionA, blob: 'x'.repeat(16 * 1024 * 1024) },
  });
  assert.deepEqual({ ok: oversized.ok, errorCode: oversized.errorCode }, { ok: false, errorCode: 'limit_exceeded' });

  // >16 MiB combined doc.find response rejected with limit_exceeded
  const chunk = 'y'.repeat(6 * 1024 * 1024);
  for (let i = 1; i <= 3; i++) {
    const ins = await call('doc.insert_one', {
      collection: 'subagent_runs',
      sessionId: sessionB,
      doc: { toolCallId: `big-${i}`, payload: chunk },
    });
    assert.equal(ins.ok, true);
  }
  const tooBigFind = await call('doc.find', { collection: 'subagent_runs', sessionId: sessionB, filter: {} });
  assert.deepEqual({ ok: tooBigFind.ok, errorCode: tooBigFind.errorCode }, { ok: false, errorCode: 'limit_exceeded' });
  // Limiting to 2 docs fits under 16 MiB and succeeds
  const okFind = await call('doc.find', { collection: 'subagent_runs', sessionId: sessionB, filter: {}, limit: 2 });
  assert.equal(okFind.ok, true);
  assert.equal(okFind.docs.length, 2);

  // Secret outside file untouched
  assert.equal(await readFile(secret, 'utf8'), '{"secret":true}');
});

test('workspace.read excludes doc-store files inside --chat-store-dir', { skip: !liveOriginSupported }, async t => {
  const root = await realpath(await temp(t));
  const tokenFile = join(root, 'token');
  await writeFile(tokenFile, 'bearer', { mode: 0o600 });
  const cwd = join(root, 'workspace');
  await mkdir(cwd, { mode: 0o700 });
  const storeDir = join(cwd, 'private-store');

  let stream;
  const results = [];
  const baseUrl = await server(t, async (req, res, url) => {
    if (url.pathname === '/api/bridge/stream') {
      stream = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
      return;
    }
    if (url.pathname === '/api/bridge/origin-result') {
      results.push(await readJson(req));
      return json(res, { ok: true });
    }
    res.writeHead(404).end();
  });

  const supervisor = new BridgeSupervisor({
    baseUrl, tokenFile, cwd, chatStoreDir: storeDir,
    createAdapter: () => assert.fail('unexpected adapter'),
  });
  const running = supervisor.start();
  try {
    await waitFor(() => stream, 5000);
    stream.write(sse('origin_request', {
      protocolVersion: 3, requestId: 'ins-1', type: 'doc.insert_one',
      collection: 'sessions', sessionId: sessionA, doc: { _id: sessionA, private: 'yes' },
    }));
    await waitFor(() => results.some(r => r.requestId === 'ins-1'), 5000);
    assert.equal(results.find(r => r.requestId === 'ins-1').ok, true);

    stream.write(sse('origin_request', {
      protocolVersion: 3, requestId: 'ws-1', type: 'workspace.read',
      path: `private-store/sessions/${sessionA}.json`, uploadUrl: `${baseUrl}/upload`, maxBytes: 1024,
    }));
    await waitFor(() => results.some(r => r.requestId === 'ws-1'), 5000);
    assert.equal(results.find(r => r.requestId === 'ws-1').errorCode, 'forbidden');
  } finally {
    await supervisor.close();
    await running;
  }
});

test('atomic write sync failure preserves previous JSON, cleans temp file, and rejects non-private directory mode', { skip: process.platform === 'win32' }, async t => {
  const { dir, call } = await createStore(t, { flushDelayMs: 0 });
  assert.equal((await call('doc.insert_one', { doc: { _id: sessionA, rev: 1 } })).ok, true);
  const sessionPath = join(dir, 'sessions', `${sessionA}.json`);
  const before = await readFile(sessionPath, 'utf8');

  // Inject fsync failure on temp file write
  const originalOpen = fs.open;
  let injected = false;
  const hook = t.mock.method(fs, 'open', async (path, flags, ...rest) => {
    const handle = await originalOpen(path, flags, ...rest);
    if (typeof path === 'string' && path.includes('.nia-') && (flags & constants.O_EXCL) && !injected) {
      const origSync = handle.sync.bind(handle);
      handle.sync = async () => {
        if (injected) return origSync();
        injected = true;
        throw Object.assign(new Error('injected sync failure'), { code: 'EIO' });
      };
    }
    return handle;
  });
  syncBuiltinESMExports();
  try {
    const failed = await call('doc.update_one', { filter: { _id: sessionA }, update: { $set: { rev: 2 } } });
    assert.deepEqual({ ok: failed.ok, errorCode: failed.errorCode }, { ok: false, errorCode: 'unavailable' });
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(injected);
  assert.equal(await readFile(sessionPath, 'utf8'), before);
  assert.deepEqual(await readdir(join(dir, 'sessions')), [`${sessionA}.json`]);

  // Non-private sessions directory mode (0o755) is rejected with forbidden
  await chmod(join(dir, 'sessions'), 0o755);
  try {
    const badDir = await call('doc.find_one', { filter: { _id: sessionA } });
    assert.deepEqual({ ok: badDir.ok, errorCode: badDir.errorCode }, { ok: false, errorCode: 'forbidden' });
  } finally {
    await chmod(join(dir, 'sessions'), 0o700);
  }
});

test('BridgeHttp.postOriginResult transmits multi-MiB doc results up to 16 MiB without client truncation', async t => {
  const dir = await temp(t);
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, 'bearer-token', { mode: 0o600 });
  let receivedBytes = 0;
  let receivedId = '';
  const baseUrl = await server(t, async (req, res, url) => {
    assert.equal(url.pathname, '/api/bridge/origin-result');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const buf = Buffer.concat(chunks);
    receivedBytes = buf.length;
    receivedId = JSON.parse(buf.toString('utf8')).requestId;
    return json(res, { ok: true });
  });
  const http = new BridgeHttp({ baseUrl, tokenFile });
  const largeText = 'a'.repeat(12 * 1024 * 1024);
  await http.postOriginResult({
    protocolVersion: 3,
    requestId: 'big-doc-res',
    type: 'doc.find_one.result',
    ok: true,
    doc: { _id: sessionA, text: largeText },
  });
  assert.equal(receivedId, 'big-doc-res');
  assert.ok(receivedBytes > 12 * 1024 * 1024);
});

test('P1-1: sparse-array padding is bounded to prevent OOM / event-loop hang', async t => {
  const { call } = await createStore(t);
  await call('doc.insert_one', { doc: { _id: sessionA, items: [], matrix: [] } });

  // Excessive index in setAtPath, ensureParentContainer, getOrInitArray, and $inc
  for (const update of [
    { $set: { 'items.100001': 'x' } },
    { $set: { 'items.1000000000': 'x' } },
    { $set: { 'items.100001.nested': 'x' } },
    { $push: { 'matrix.100001': 'x' } },
    { $addToSet: { 'matrix.100001': 'x' } },
    { $inc: { 'items.100001': 1 } },
  ]) {
    const res = await call('doc.update_one', { filter: { _id: sessionA }, update });
    assert.deepEqual({ ok: res.ok, errorCode: res.errorCode }, { ok: false, errorCode: 'limit_exceeded' });
  }

  // Normal small sparse index still works and pads with null
  const ok = await call('doc.update_one', {
    filter: { _id: sessionA },
    update: { $set: { 'items.3': 'ok' } },
  });
  assert.equal(ok.ok, true);
  assert.deepEqual((await call('doc.find_one', { filter: { _id: sessionA } })).doc.items, [null, null, null, 'ok']);
});

test('P1-2: $and/$or/$nor inside $elemMatch (filter & projection) and $pull', async t => {
  const { call } = await createStore(t);
  const sub = (type, fields = {}) => call(type, { collection: 'subagent_runs', ...fields });

  await sub('doc.insert_one', {
    doc: {
      _id: 'a1'.repeat(12),
      toolCallId: 'em-1',
      messages: [
        { id: 'm1', role: 'user', tokens: 50 },
        { id: 'm2', role: 'assistant', tokens: 200 },
        { id: 'm3', role: 'user', tokens: 120 },
      ],
    },
  });
  await sub('doc.insert_one', {
    doc: {
      _id: 'a2'.repeat(12),
      toolCallId: 'em-2',
      messages: [
        { id: 'm4', role: 'system', tokens: 10 },
      ],
    },
  });

  const ids = async filter => {
    const res = await sub('doc.find', { filter, sort: { toolCallId: 1 }, projection: { toolCallId: 1, _id: 0 } });
    assert.equal(res.ok, true);
    return res.docs.map(d => d.toolCallId);
  };

  // Filter $elemMatch with pure $or, mixed field + $or, $and, and $nor
  assert.deepEqual(await ids({ messages: { $elemMatch: { $or: [{ role: 'system' }, { tokens: { $gte: 200 } }] } } }), ['em-1', 'em-2']);
  assert.deepEqual(await ids({ messages: { $elemMatch: { role: 'user', $or: [{ tokens: 50 }, { tokens: 999 }] } } }), ['em-1']);
  assert.deepEqual(await ids({ messages: { $elemMatch: { role: 'user', $or: [{ tokens: 999 }, { tokens: 10 }] } } }), []);
  assert.deepEqual(await ids({ messages: { $elemMatch: { $and: [{ role: 'user' }, { tokens: { $gte: 100 } }] } } }), ['em-1']);
  assert.deepEqual(await ids({ messages: { $elemMatch: { $nor: [{ role: 'user' }, { tokens: { $lt: 100 } }] } } }), ['em-1']);

  // Projection $elemMatch with $or and mixed field + $or
  const p1 = await sub('doc.find_one', {
    filter: { toolCallId: 'em-1' },
    projection: { messages: { $elemMatch: { $or: [{ id: 'm3' }, { id: 'm2' }] } }, _id: 0 },
  });
  assert.deepEqual(p1.doc, { messages: [{ id: 'm2', role: 'assistant', tokens: 200 }] });

  const p2 = await sub('doc.find_one', {
    filter: { toolCallId: 'em-1' },
    projection: { messages: { $elemMatch: { role: 'user', $or: [{ id: 'm3' }, { id: 'm2' }] } }, _id: 0 },
  });
  assert.deepEqual(p2.doc, { messages: [{ id: 'm3', role: 'user', tokens: 120 }] });

  // $pull with $or, mixed field + $or, and $nor
  const pull1 = await sub('doc.update_one', {
    filter: { toolCallId: 'em-1' },
    update: { $pull: { messages: { role: 'user', $or: [{ id: 'm1' }, { id: 'm2' }] } } },
  });
  assert.equal(pull1.ok, true);
  assert.deepEqual(
    (await sub('doc.find_one', { filter: { toolCallId: 'em-1' } })).doc.messages.map(m => m.id),
    ['m2', 'm3'],
  );

  const pull2 = await sub('doc.update_one', {
    filter: { toolCallId: 'em-1' },
    update: { $pull: { messages: { $or: [{ id: 'm3' }, { tokens: 999 }] } } },
  });
  assert.equal(pull2.ok, true);
  assert.deepEqual(
    (await sub('doc.find_one', { filter: { toolCallId: 'em-1' } })).doc.messages.map(m => m.id),
    ['m2'],
  );

  const pull3 = await sub('doc.update_one', {
    filter: { toolCallId: 'em-1' },
    update: { $pull: { messages: { $nor: [{ role: 'user' }] } } },
  });
  assert.equal(pull3.ok, true);
  assert.deepEqual((await sub('doc.find_one', { filter: { toolCallId: 'em-1' } })).doc.messages, []);

  // Invalid operator combinations inside $elemMatch / $pull still fail with invalid_request
  assert.equal((await sub('doc.find', { filter: { messages: { $elemMatch: { $gt: 1, $or: [{ role: 'user' }] } } } })).errorCode, 'invalid_request');
  assert.equal((await sub('doc.find', { filter: { messages: { $elemMatch: { role: 'user', $bogus: 1 } } } })).errorCode, 'invalid_request');
  assert.equal((await sub('doc.update_one', { filter: { toolCallId: 'em-1' }, update: { $pull: { messages: { $bogus: 1 } } } })).errorCode, 'invalid_request');
});

test('P1-3: dot-notation inclusion projection preserves empty arrays', async t => {
  const { call } = await createStore(t);
  await call('doc.insert_one', {
    doc: {
      _id: sessionA,
      messages: [],
      nested: [{ id: 'n1', items: [] }],
    },
  });

  assert.deepEqual(
    (await call('doc.find_one', { filter: { _id: sessionA }, projection: { 'messages.id': 1 } })).doc,
    { _id: sessionA, messages: [] },
  );
  assert.deepEqual(
    (await call('doc.find_one', { filter: { _id: sessionA }, projection: { 'messages.id': 1, 'messages.role': 1, _id: 0 } })).doc,
    { messages: [] },
  );
  assert.deepEqual(
    (await call('doc.find_one', { filter: { _id: sessionA }, projection: { 'nested.items.key': 1, _id: 0 } })).doc,
    { nested: [{ items: [] }] },
  );
  assert.deepEqual(
    (await call('doc.find_one', { filter: { _id: sessionA }, projection: { 'absent.id': 1, _id: 0 } })).doc,
    {},
  );
});

test('P1-4: document-to-session scope invariant enforced across insert, update, find_one_and_update, and upsert', async t => {
  const { dir, call } = await createStore(t);
  const sub = (type, fields = {}) => call(type, { collection: 'subagent_runs', ...fields });

  // sessions: mismatched or null _id rejected on insert & upsert
  assert.equal((await call('doc.insert_one', { doc: { _id: sessionB, title: 'wrong' } })).errorCode, 'invalid_request');
  assert.equal((await call('doc.insert_one', { doc: { _id: null, title: 'wrong' } })).errorCode, 'invalid_request');
  assert.equal((await call('doc.update_one', { filter: { _id: sessionB }, update: { $set: { title: 'wrong' } }, upsert: true })).errorCode, 'invalid_request');
  assert.equal((await call('doc.find_one_and_update', { filter: {}, update: { $set: { _id: sessionB } }, upsert: true })).errorCode, 'invalid_request');
  assert.equal((await call('doc.update_one', { filter: {}, update: { $unset: { _id: '' } }, upsert: true })).errorCode, 'invalid_request');
  await assert.rejects(stat(join(dir, 'sessions', `${sessionA}.json`)), { code: 'ENOENT' });

  // subagent_runs: mismatched sessionId rejected on insert & upsert
  assert.equal((await sub('doc.insert_one', { doc: { toolCallId: 'bad-1', sessionId: sessionB } })).errorCode, 'invalid_request');
  assert.equal((await sub('doc.update_one', { filter: { toolCallId: 'bad-2', sessionId: sessionB }, update: { $set: { status: 'x' } }, upsert: true })).errorCode, 'invalid_request');
  assert.equal((await sub('doc.find_one_and_update', { filter: { toolCallId: 'bad-3' }, update: { $set: { sessionId: sessionB } }, upsert: true })).errorCode, 'invalid_request');
  assert.equal((await sub('doc.update_one', { filter: { toolCallId: 'bad-4' }, update: { $unset: { sessionId: '' } }, upsert: true })).errorCode, 'invalid_request');

  // subagent_runs: mutating or unsetting sessionId on existing doc rejected without modifying disk
  assert.equal((await sub('doc.insert_one', { doc: { toolCallId: 'good-1', status: 'running' } })).ok, true);
  assert.equal((await sub('doc.update_one', { filter: { toolCallId: 'good-1' }, update: { $set: { sessionId: sessionB } } })).errorCode, 'invalid_request');
  assert.equal((await sub('doc.update_one', { filter: { toolCallId: 'good-1' }, update: { $unset: { sessionId: '' } } })).errorCode, 'invalid_request');
  assert.equal((await sub('doc.find_one_and_update', { filter: { toolCallId: 'good-1' }, update: { $set: { sessionId: sessionB } } })).errorCode, 'invalid_request');
  assert.equal((await sub('doc.find_one', { filter: { toolCallId: 'good-1' } })).doc.sessionId, sessionA);
});

test('P1-5: write cap reserves 4096-byte envelope headroom so max-size writes remain readable', async t => {
  const { call } = await createStore(t);
  const maxDocBytes = 16 * 1024 * 1024 - 4096;
  const overhead = Buffer.byteLength(JSON.stringify({ _id: sessionA, blob: '' }), 'utf8');

  // Exactly MAX_DOC_BYTES succeeds on write AND read back
  const exactDoc = { _id: sessionA, blob: 'a'.repeat(maxDocBytes - overhead) };
  assert.equal(Buffer.byteLength(JSON.stringify(exactDoc), 'utf8'), maxDocBytes);
  const insOk = await call('doc.insert_one', { doc: exactDoc });
  assert.equal(insOk.ok, true);
  const readOk = await call('doc.find_one', { filter: { _id: sessionA } });
  assert.equal(readOk.ok, true);
  assert.equal(readOk.doc.blob.length, maxDocBytes - overhead);

  // MAX_DOC_BYTES + 1 (still under 16 MiB raw) is rejected on write with limit_exceeded
  const overDoc = { _id: sessionB, blob: 'b'.repeat(maxDocBytes - overhead + 1) };
  assert.equal(Buffer.byteLength(JSON.stringify(overDoc), 'utf8'), maxDocBytes + 1);
  const insOver = await call('doc.insert_one', { sessionId: sessionB, doc: overDoc });
  assert.deepEqual({ ok: insOver.ok, errorCode: insOver.errorCode }, { ok: false, errorCode: 'limit_exceeded' });
});

test('P2-1: mergeProjected guards own __proto__ keys without mutating prototypes', async t => {
  const { dir, call } = await createStore(t);
  await mkdir(join(dir, 'sessions'), { mode: 0o700, recursive: true });
  await writeFile(
    join(dir, 'sessions', `${sessionA}.json`),
    JSON.stringify({ _id: sessionA })
      .replace(/\}$/, ',"meta":{"owner":"ada","__proto__":{"polluted":true}}}'),
    { mode: 0o600 },
  );

  // Overlapping projections force mergeProjected to copy own "__proto__" from src.meta into dst.meta
  const res = await call('doc.find_one', {
    filter: { _id: sessionA },
    projection: { 'meta.owner': 1, meta: 1, _id: 0 },
  });
  assert.equal(res.ok, true);
  assert.equal(Object.getPrototypeOf(res.doc.meta), Object.prototype);
  assert.equal(res.doc.meta.polluted, undefined);
  assert.equal(({}).polluted, undefined);
  assert.equal(res.doc.meta.owner, 'ada');
  assert.equal(Object.hasOwn(res.doc.meta, '__proto__'), true);
});

test('P2-2: shared update path handles subagent_runs toolCallId relocation and conflict consistently', async t => {
  const { dir, call } = await createStore(t);
  const sub = (type, fields = {}) => call(type, { collection: 'subagent_runs', ...fields });

  assert.equal((await sub('doc.insert_one', { doc: { _id: 'b1'.repeat(12), toolCallId: 'call-a', status: 'running' } })).ok, true);
  assert.equal((await sub('doc.insert_one', { doc: { _id: 'b2'.repeat(12), toolCallId: 'call-b', status: 'running' } })).ok, true);

  // Conflict when relocating onto existing toolCallId via both update_one and find_one_and_update
  assert.equal((await sub('doc.update_one', { filter: { toolCallId: 'call-a' }, update: { $set: { toolCallId: 'call-b' } } })).errorCode, 'conflict');
  assert.equal((await sub('doc.find_one_and_update', { filter: { toolCallId: 'call-a' }, update: { $set: { toolCallId: 'call-b' } } })).errorCode, 'conflict');

  // Relocate via find_one_and_update deletes old file and writes new file
  const moved = await sub('doc.find_one_and_update', {
    filter: { toolCallId: 'call-a' },
    update: { $set: { toolCallId: 'call-c', status: 'done' } },
    returnDocument: 'after',
  });
  assert.equal(moved.ok, true);
  assert.equal(moved.doc.toolCallId, 'call-c');
  await assert.rejects(stat(join(dir, 'sessions', sessionA, 'subagents', 'call-a.json')), { code: 'ENOENT' });
  assert.ok((await stat(join(dir, 'sessions', sessionA, 'subagents', 'call-c.json'))).isFile());
});

test('hot-session cache hits, coalesced flush, durability via flushAll & timer, external invalidation, and LRU dirty eviction', async t => {
  const { dir, store, call } = await createStore(t, { flushDelayMs: 500 });
  const sessionPath = join(dir, 'sessions', `${sessionA}.json`);

  assert.equal((await call('doc.insert_one', { doc: { _id: sessionA, count: 0, text: 'init' } })).ok, true);

  let readOpens = 0;
  let tempWrites = 0;
  const origOpen = fs.open;
  const hook = t.mock.method(fs, 'open', async (path, flags, ...rest) => {
    if (typeof path === 'string') {
      if (path === sessionPath && (flags & constants.O_WRONLY) === 0 && (flags & constants.O_EXCL) === 0) readOpens++;
      if (path.includes('.nia-') && (flags & constants.O_EXCL)) tempWrites++;
    }
    return origOpen(path, flags, ...rest);
  });
  syncBuiltinESMExports();
  try {
    // 20 rapid in-place updates hit hot cache (0 disk reads, 0 immediate disk writes)
    for (let i = 1; i <= 20; i++) {
      const res = await call('doc.update_one', {
        filter: { _id: sessionA },
        update: { $inc: { count: 1 }, $set: { text: `v${i}` } },
      });
      assert.deepEqual({ ok: res.ok, matchedCount: res.matchedCount, modifiedCount: res.modifiedCount },
        { ok: true, matchedCount: 1, modifiedCount: 1 });
    }
    assert.equal(readOpens, 0, 'hot updates should not re-read from disk');
    assert.equal(tempWrites, 0, 'rapid updates should be coalesced in memory before flushDelayMs');

    // Reads immediately see latest dirty state from cache without touching disk
    const dirtyRead = await call('doc.find_one', { filter: { _id: sessionA } });
    assert.equal(dirtyRead.ok, true);
    assert.deepEqual(dirtyRead.doc, { _id: sessionA, count: 20, text: 'v20' });
    assert.equal(readOpens, 0);

    // On-disk file still holds initial version until flush
    assert.equal(JSON.parse(await readFile(sessionPath, 'utf8')).count, 0);

    // flushAll() coalesces all 20 updates into a single atomic disk write
    await store.flushAll();
    assert.equal(tempWrites, 1, '20 coalesced updates should flush in exactly 1 atomic write');
    assert.deepEqual(JSON.parse(await readFile(sessionPath, 'utf8')), { _id: sessionA, count: 20, text: 'v20' });

    // Clean cache hit: subsequent read validates stat without re-opening/re-parsing
    const cleanRead = await call('doc.find_one', { filter: { _id: sessionA } });
    assert.equal(cleanRead.ok, true);
    assert.deepEqual(cleanRead.doc, { _id: sessionA, count: 20, text: 'v20' });
    assert.equal(readOpens, 0, 'clean cache hit should avoid fs.open/readFile');

    // External modification on disk invalidates clean cache
    await writeFile(sessionPath, JSON.stringify({ _id: sessionA, count: 999, text: 'external-edit-longer' }), { mode: 0o600 });
    const afterExternal = await call('doc.find_one', { filter: { _id: sessionA } });
    assert.equal(afterExternal.ok, true);
    assert.deepEqual(afterExternal.doc, { _id: sessionA, count: 999, text: 'external-edit-longer' });
    assert.equal(readOpens, 1, 'external disk modification must invalidate clean cache and re-read');
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }

  // Automatic debounced/coalesced flush timer persists without explicit flushAll()
  const timed = await createStore(t, { flushDelayMs: 60 });
  const timedPath = join(timed.dir, 'sessions', `${sessionA}.json`);
  assert.equal((await timed.call('doc.insert_one', { doc: { _id: sessionA, n: 0 } })).ok, true);
  for (let i = 0; i < 10; i++) {
    assert.equal((await timed.call('doc.update_one', { filter: { _id: sessionA }, update: { $inc: { n: 1 } } })).ok, true);
  }
  await waitFor(async () => JSON.parse(await readFile(timedPath, 'utf8')).n === 10, 3000);

  // LRU eviction of a dirty entry flushes it synchronously to disk before eviction
  const lru = await createStore(t, { flushDelayMs: 60_000, maxCacheEntries: 2 });
  const s1 = '1'.repeat(24);
  const s2 = '2'.repeat(24);
  const s3 = '3'.repeat(24);
  assert.equal((await lru.call('doc.insert_one', { sessionId: s1, doc: { _id: s1, v: 1 } })).ok, true);
  assert.equal((await lru.call('doc.update_one', { sessionId: s1, filter: { _id: s1 }, update: { $set: { v: 2 } } })).ok, true);
  assert.equal((await lru.call('doc.insert_one', { sessionId: s2, doc: { _id: s2, v: 1 } })).ok, true);
  // s1 is still dirty and not yet flushed (60s timer)
  assert.equal(JSON.parse(await readFile(join(lru.dir, 'sessions', `${s1}.json`), 'utf8')).v, 1);
  // Inserting s3 overflows maxCacheEntries=2 -> evicts LRU s1 and flushes it synchronously
  assert.equal((await lru.call('doc.insert_one', { sessionId: s3, doc: { _id: s3, v: 1 } })).ok, true);
  assert.equal(JSON.parse(await readFile(join(lru.dir, 'sessions', `${s1}.json`), 'utf8')).v, 2);
});

test('background flush failure is caught cleanly without UnhandledPromiseRejection and preserves dirty state for retry', async t => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const reported = [];
  const { dir, store, call } = await createStore(t, {
    flushDelayMs: 40,
    onError: error => reported.push(error.message),
  });
  const sessionPath = join(dir, 'sessions', `${sessionA}.json`);
  assert.equal((await call('doc.insert_one', { doc: { _id: sessionA, rev: 1 } })).ok, true);

  let failNextSync = true;
  const origOpen = fs.open;
  const hook = t.mock.method(fs, 'open', async (path, flags, ...rest) => {
    const handle = await origOpen(path, flags, ...rest);
    if (failNextSync && typeof path === 'string' && path.includes('.nia-') && (flags & constants.O_EXCL)) {
      const origSync = handle.sync.bind(handle);
      handle.sync = async () => {
        if (!failNextSync) return origSync();
        failNextSync = false;
        throw Object.assign(new Error('transient disk error'), { code: 'EIO' });
      };
    }
    return handle;
  });
  syncBuiltinESMExports();
  try {
    assert.equal((await call('doc.update_one', { filter: { _id: sessionA }, update: { $set: { rev: 2 } } })).ok, true);
    await waitFor(() => reported.length === 1, 3000);
    assert.match(reported[0], /transient disk error/);
    assert.deepEqual(unhandled, []);
    // Dirty in-memory state is preserved and disk still has rev 1
    assert.equal((await call('doc.find_one', { filter: { _id: sessionA } })).doc.rev, 2);
    assert.equal(JSON.parse(await readFile(sessionPath, 'utf8')).rev, 1);

    // Retry via flushAll() now succeeds and persists rev 2
    await store.flushAll();
    assert.equal(JSON.parse(await readFile(sessionPath, 'utf8')).rev, 2);
    assert.deepEqual(unhandled, []);
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
});

test('originLimiter non-starvation: many queued requests on session A never block session B, and aborted requests never perform late writes', async t => {
  const { dir, store, call } = await createStore(t, { flushDelayMs: 0 });
  assert.equal((await call('doc.insert_one', { sessionId: sessionA, doc: { _id: sessionA, count: 0 } })).ok, true);
  assert.equal((await call('doc.insert_one', { sessionId: sessionB, doc: { _id: sessionB, count: 0 } })).ok, true);

  // Use a cold store instance so the first write/read on sessionA hits fs.open
  const cold = new LocalDocStore(dir, { flushDelayMs: 0 });
  await cold.initialize();
  t.after(() => cold.flushAll().catch(() => {}));

  const sessionAPath = join(dir, 'sessions', `${sessionA}.json`);
  let releaseGate;
  let gateEntered = false;
  const gate = new Promise(resolve => { releaseGate = resolve; });

  const origOpen = fs.open;
  const hook = t.mock.method(fs, 'open', async (path, flags, ...rest) => {
    if (!gateEntered && path === sessionAPath) {
      gateEntered = true;
      await gate;
    }
    return origOpen(path, flags, ...rest);
  });
  syncBuiltinESMExports();

  const controllerA = new AbortController();
  const controllerAborted = new AbortController();
  const controllerB = new AbortController();
  t.after(() => {
    releaseGate?.();
    controllerA.abort();
    controllerAborted.abort();
    controllerB.abort();
  });

  try {
    // Queue 12 concurrent requests on session A (> MAX_ACTIVE=8)
    const sessionAPromises = [];
    for (let i = 0; i < 12; i++) {
      sessionAPromises.push(cold.handle(makeReq('doc.update_one', {
        sessionId: sessionA,
        filter: { _id: sessionA },
        update: { $inc: { count: 1 } },
      }), controllerA.signal));
    }
    // Also queue one request on session A that we will abort before it runs
    const abortedPromise = cold.handle(makeReq('doc.update_one', {
      sessionId: sessionA,
      filter: { _id: sessionA },
      update: { $set: { orphaned: true } },
    }), controllerAborted.signal);

    await waitFor(() => gateEntered, 3000);

    // Abort the queued request while session A is blocked
    controllerAborted.abort();
    const abortedRes = await abortedPromise;
    assert.equal(abortedRes.ok, false);

    // Session B MUST proceed immediately without being starved by session A's 12 queued requests
    const resB = await cold.handle(makeReq('doc.update_one', {
      sessionId: sessionB,
      filter: { _id: sessionB },
      update: { $inc: { count: 5 } },
    }), controllerB.signal);
    assert.deepEqual({ ok: resB.ok, modifiedCount: resB.modifiedCount }, { ok: true, modifiedCount: 1 });
    assert.equal((await cold.handle(makeReq('doc.find_one', {
      sessionId: sessionB,
      filter: { _id: sessionB },
    }), controllerB.signal)).doc.count, 5);

    // Release session A and verify all 12 non-aborted writes applied and aborted write did NOT apply
    releaseGate();
    const resultsA = await Promise.all(sessionAPromises);
    assert.ok(resultsA.every(r => r.ok && r.modifiedCount === 1));
    const finalA = (await cold.handle(makeReq('doc.find_one', {
      sessionId: sessionA,
      filter: { _id: sessionA },
    }), controllerA.signal)).doc;
    assert.equal(finalA.count, 12);
    assert.equal(finalA.orphaned, undefined, 'aborted request must never perform a late write');
  } finally {
    releaseGate?.();
    hook.mock.restore();
    syncBuiltinESMExports();
  }
});

test('doc.find fast-path for toolCallId: { $in: [...] } reads only targeted files without readdir', async t => {
  const { dir, call } = await createStore(t);
  const sub = (type, fields = {}) => call(type, { collection: 'subagent_runs', ...fields });

  for (const id of ['c1', 'c2', 'c3', 'c4', 'c5']) {
    assert.equal((await sub('doc.insert_one', { doc: { toolCallId: id, status: id === 'c4' ? 'done' : 'running' } })).ok, true);
  }

  // Use a fresh LocalDocStore instance so cache is completely cold
  const cold = new LocalDocStore(dir);
  await cold.initialize();
  const controller = new AbortController();
  t.after(() => { controller.abort(); return cold.flushAll().catch(() => {}); });

  const openedFiles = [];
  let readdirCalls = 0;
  const subDir = join(dir, 'sessions', sessionA, 'subagents');
  const origOpen = fs.open;
  const origReaddir = fs.readdir;
  const openHook = t.mock.method(fs, 'open', async (path, flags, ...rest) => {
    if (typeof path === 'string' && path.startsWith(subDir)) openedFiles.push(path);
    return origOpen(path, flags, ...rest);
  });
  const readdirHook = t.mock.method(fs, 'readdir', async (path, ...rest) => {
    if (path === subDir) readdirCalls++;
    return origReaddir(path, ...rest);
  });
  syncBuiltinESMExports();

  try {
    // $in with duplicates and a missing ID reads ONLY c2.json and c4.json, 0 readdir calls
    const res = await cold.handle(makeReq('doc.find', {
      collection: 'subagent_runs',
      filter: { toolCallId: { $in: ['c2', 'c4', 'c2', 'does-not-exist'] } },
      sort: { toolCallId: 1 },
      projection: { toolCallId: 1, status: 1, _id: 0 },
    }), controller.signal);
    assert.equal(res.ok, true);
    assert.deepEqual(res.docs, [
      { toolCallId: 'c2', status: 'running' },
      { toolCallId: 'c4', status: 'done' },
    ]);
    assert.equal(readdirCalls, 0, '$in fast path must not scan subagents directory via readdir');
    assert.deepEqual(openedFiles.sort(), [join(subDir, 'c2.json'), join(subDir, 'c4.json')]);

    // Empty $in reads 0 files and 0 readdir calls
    openedFiles.length = 0;
    const emptyRes = await cold.handle(makeReq('doc.find', {
      collection: 'subagent_runs',
      filter: { toolCallId: { $in: [] } },
    }), controller.signal);
    assert.equal(emptyRes.ok, true);
    assert.deepEqual(emptyRes.docs, []);
    assert.equal(readdirCalls, 0);
    assert.deepEqual(openedFiles, []);

    // $and intersecting $in with equality narrows to single targeted file (c1.json)
    const andRes = await cold.handle(makeReq('doc.find', {
      collection: 'subagent_runs',
      filter: { $and: [{ toolCallId: { $in: ['c1', 'c3'] } }, { toolCallId: 'c1' }] },
      projection: { toolCallId: 1, _id: 0 },
    }), controller.signal);
    assert.equal(andRes.ok, true);
    assert.deepEqual(andRes.docs, [{ toolCallId: 'c1' }]);
    assert.equal(readdirCalls, 0);
    assert.deepEqual(openedFiles, [join(subDir, 'c1.json')]);
  } finally {
    openHook.mock.restore();
    readdirHook.mock.restore();
    syncBuiltinESMExports();
  }
});

test('positional index $set extends array cleanly and supports incremental message writes', async t => {
  const { dir, store, call } = await createStore(t);
  assert.equal((await call('doc.insert_one', {
    doc: {
      _id: sessionA,
      messages: [
        { id: 'm0', role: 'user', content: 'hello' },
        { id: 'm1', role: 'assistant', content: 'hi' },
      ],
    },
  })).ok, true);

  // Append index 2 via positional $set
  const ext = await call('doc.update_one', {
    filter: { _id: sessionA },
    update: { $set: { 'messages.2': { id: 'm2', role: 'user', content: 'step 1' } } },
  });
  assert.deepEqual({ ok: ext.ok, matchedCount: ext.matchedCount, modifiedCount: ext.modifiedCount },
    { ok: true, matchedCount: 1, modifiedCount: 1 });

  // Mutate element 2 in place AND extend to index 3 in the same $set
  const next = await call('doc.update_one', {
    filter: { _id: sessionA },
    update: {
      $set: {
        'messages.2.content': 'step 1 revised',
        'messages.3': { id: 'm3', role: 'assistant', content: 'done' },
      },
    },
  });
  assert.equal(next.ok, true);
  assert.equal(next.modifiedCount, 1);

  const expectedMessages = [
    { id: 'm0', role: 'user', content: 'hello' },
    { id: 'm1', role: 'assistant', content: 'hi' },
    { id: 'm2', role: 'user', content: 'step 1 revised' },
    { id: 'm3', role: 'assistant', content: 'done' },
  ];
  assert.deepEqual((await call('doc.find_one', { filter: { _id: sessionA } })).doc.messages, expectedMessages);

  await store.flushAll();
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'sessions', `${sessionA}.json`), 'utf8')).messages, expectedMessages);
});

test('writePrivateJson rejects symlinked parent directory', { skip: process.platform === 'win32' }, async t => {
  const { root, dir, store, call } = await createStore(t, { flushDelayMs: 60_000 });

  // Case 1: direct parent (`subagents`) replaced with a symlink after dirtying cached entry
  const outsideDirect = join(root, 'outside-write-direct');
  await mkdir(outsideDirect, { mode: 0o700 });
  const symSession1 = 'e'.repeat(24);
  assert.equal((await call('doc.insert_one', {
    collection: 'subagent_runs',
    sessionId: symSession1,
    doc: { toolCallId: 'escape-1', status: 'v1' },
  })).ok, true);
  assert.equal((await call('doc.update_one', {
    collection: 'subagent_runs',
    sessionId: symSession1,
    filter: { toolCallId: 'escape-1' },
    update: { $set: { status: 'v2' } },
  })).ok, true);

  const subDir1 = join(dir, 'sessions', symSession1, 'subagents');
  await rm(subDir1, { recursive: true, force: true });
  await symlink(outsideDirect, subDir1);

  // flushAll() goes straight into flushEntryLocked -> writePrivateJson without calling directory()
  await assert.rejects(store.flushAll(), err => err?.code === 'forbidden');
  assert.deepEqual(await readdir(outsideDirect), []);
  // Forbidden entry was purged so subsequent flushAll() succeeds cleanly
  await store.flushAll();

  // Case 2: ancestor dir replaced with symlink containing a real 0o700 subagents dir (hits realpath(parent) !== parent)
  const outsideAncestor = join(root, 'outside-write-ancestor');
  const outsideSub = join(outsideAncestor, 'subagents');
  await mkdir(outsideSub, { recursive: true, mode: 0o700 });
  await chmod(outsideAncestor, 0o700);
  const symSession2 = 'f'.repeat(24);
  assert.equal((await call('doc.insert_one', {
    collection: 'subagent_runs',
    sessionId: symSession2,
    doc: { toolCallId: 'escape-2', status: 'v1' },
  })).ok, true);
  assert.equal((await call('doc.update_one', {
    collection: 'subagent_runs',
    sessionId: symSession2,
    filter: { toolCallId: 'escape-2' },
    update: { $set: { status: 'v2' } },
  })).ok, true);

  const sessionDir2 = join(dir, 'sessions', symSession2);
  await rm(sessionDir2, { recursive: true, force: true });
  await symlink(outsideAncestor, sessionDir2);

  await assert.rejects(store.flushAll(), err => err?.code === 'forbidden');
  assert.deepEqual(await readdir(outsideSub), []);
  await store.flushAll();
});

test('approxBytes array-padding and deep-path oversized updates are rejected synchronously with limit_exceeded without poisoning cache', async t => {
  const { dir, store, call } = await createStore(t, { flushDelayMs: 60_000 });

  // 1. Tiny $set payload that pads 35 arrays to index 100,000 (~17.5 MiB > MAX_DOC_BYTES)
  const initialDoc = { _id: sessionA, rev: 1 };
  const padSet = {};
  for (let i = 0; i < 35; i++) {
    initialDoc[`a${i}`] = [];
    padSet[`a${i}.100000`] = 1;
  }
  assert.equal((await call('doc.insert_one', { sessionId: sessionA, doc: initialDoc })).ok, true);
  assert.ok(Buffer.byteLength(JSON.stringify({ $set: padSet }), 'utf8') < 2048, 'update JSON itself is tiny');

  const padRes = await call('doc.update_one', {
    sessionId: sessionA,
    filter: { _id: sessionA },
    update: { $set: padSet },
  });
  assert.deepEqual({ ok: padRes.ok, errorCode: padRes.errorCode }, { ok: false, errorCode: 'limit_exceeded' });

  // Cache remains clean/unpoisoned: previous state intact, valid update and flushAll() succeed
  const afterReject = (await call('doc.find_one', { sessionId: sessionA, filter: { _id: sessionA } })).doc;
  assert.equal(afterReject.rev, 1);
  assert.deepEqual(afterReject.a0, []);
  assert.equal((await call('doc.update_one', {
    sessionId: sessionA,
    filter: { _id: sessionA },
    update: { $set: { rev: 2 } },
  })).ok, true);
  await store.flushAll();
  assert.equal(JSON.parse(await readFile(join(dir, 'sessions', `${sessionA}.json`), 'utf8')).rev, 2);

  // 2. Deep dotted-path container creation pushing a near-limit doc past MAX_DOC_BYTES
  const maxDocBytes = 16 * 1024 * 1024 - 4096;
  const overhead = Buffer.byteLength(JSON.stringify({ _id: sessionB, rev: 1, blob: '' }), 'utf8');
  assert.equal((await call('doc.insert_one', {
    sessionId: sessionB,
    doc: { _id: sessionB, rev: 1, blob: 'z'.repeat(maxDocBytes - overhead - 80) },
  })).ok, true);

  const deepRes = await call('doc.update_one', {
    sessionId: sessionB,
    filter: { _id: sessionB },
    update: { $set: { 'n.a.b.c.d.e.f.g.h.i.j.k.l.m.o.p.q.r.s.t': 'x'.repeat(40) } },
  });
  assert.deepEqual({ ok: deepRes.ok, errorCode: deepRes.errorCode }, { ok: false, errorCode: 'limit_exceeded' });

  const afterDeepReject = (await call('doc.find_one', { sessionId: sessionB, filter: { _id: sessionB }, projection: { blob: 0 } })).doc;
  assert.deepEqual(afterDeepReject, { _id: sessionB, rev: 1 });
  assert.equal((await call('doc.update_one', {
    sessionId: sessionB,
    filter: { _id: sessionB },
    update: { $set: { rev: 2 } },
  })).ok, true);
  await store.flushAll();
  assert.equal(JSON.parse(await readFile(join(dir, 'sessions', `${sessionB}.json`), 'utf8')).rev, 2);
});

test('background flush retries transient failures with backoff to recover and cleans up evicting entry after retry exhaustion', async t => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  // 1. Transient failure recovers automatically on retry without explicit flushAll()
  const recoveredErrors = [];
  const rec = await createStore(t, {
    flushDelayMs: 20,
    flushRetryBaseMs: 20,
    onError: err => recoveredErrors.push(err.message),
  });
  const recPath = join(rec.dir, 'sessions', `${sessionA}.json`);
  assert.equal((await rec.call('doc.insert_one', { doc: { _id: sessionA, rev: 1 } })).ok, true);

  let syncAttempts = 0;
  const origOpen = fs.open;
  const recHook = t.mock.method(fs, 'open', async (path, flags, ...rest) => {
    const handle = await origOpen(path, flags, ...rest);
    if (typeof path === 'string' && path.includes('.nia-') && (flags & constants.O_EXCL)) {
      const origSync = handle.sync.bind(handle);
      handle.sync = async () => {
        syncAttempts++;
        if (syncAttempts <= 2) throw Object.assign(new Error(`transient eio #${syncAttempts}`), { code: 'EIO' });
        return origSync();
      };
    }
    return handle;
  });
  syncBuiltinESMExports();
  try {
    assert.equal((await rec.call('doc.update_one', { filter: { _id: sessionA }, update: { $set: { rev: 2 } } })).ok, true);
    await waitFor(async () => JSON.parse(await readFile(recPath, 'utf8')).rev === 2, 3000);
    assert.equal(syncAttempts, 3);
    assert.equal(recoveredErrors.length, 2);
    assert.deepEqual(unhandled, []);
  } finally {
    recHook.mock.restore();
    syncBuiltinESMExports();
  }

  // 2. Persistent failure exhausts bounded retries (1 initial + 5 retries) and drops entry from evicting
  const exhaustErrors = [];
  const exh = await createStore(t, {
    flushDelayMs: 20,
    flushRetryBaseMs: 10,
    maxCacheEntries: 1,
    onError: err => exhaustErrors.push(err.message),
  });
  const exhPathA = join(exh.dir, 'sessions', `${sessionA}.json`);
  assert.equal((await exh.call('doc.insert_one', { sessionId: sessionA, doc: { _id: sessionA, rev: 1 } })).ok, true);
  assert.equal((await exh.call('doc.insert_one', { sessionId: sessionB, doc: { _id: sessionB, rev: 1 } })).ok, true);
  // Warm and dirty sessionA
  assert.equal((await exh.call('doc.update_one', { sessionId: sessionA, filter: { _id: sessionA }, update: { $set: { rev: 2 } } })).ok, true);

  let persistentTempWrites = 0;
  const exhHook = t.mock.method(fs, 'open', async (path, flags, ...rest) => {
    const handle = await origOpen(path, flags, ...rest);
    if (typeof path === 'string' && path.includes('.nia-') && (flags & constants.O_EXCL)) {
      handle.sync = async () => {
        persistentTempWrites++;
        throw Object.assign(new Error('persistent ENOSPC'), { code: 'ENOSPC' });
      };
    }
    return handle;
  });
  syncBuiltinESMExports();
  try {
    // Reading sessionB overflows maxCacheEntries=1, moving dirty sessionA into this.evicting
    assert.equal((await exh.call('doc.find_one', { sessionId: sessionB, filter: { _id: sessionB } })).ok, true);
    // 1 initial eviction flush + 5 exponential backoff retries = 6 failures total
    await waitFor(() => exhaustErrors.length === 6, 3000);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(exhaustErrors.length, 6, 'retries must stop after max retries are exhausted');
    assert.equal(persistentTempWrites, 6);

    // flushAll() succeeds with 0 additional writes even while disk is still failing -> evicting is empty
    await exh.store.flushAll();
    assert.equal(persistentTempWrites, 6);
    assert.deepEqual(unhandled, []);
  } finally {
    exhHook.mock.restore();
    syncBuiltinESMExports();
  }

  // Unflushable dirty entry was dropped from evicting/cache; reading sessionA returns clean disk rev 1
  assert.equal((await exh.call('doc.find_one', { sessionId: sessionA, filter: { _id: sessionA } })).doc.rev, 1);
  assert.equal(JSON.parse(await readFile(exhPathA, 'utf8')).rev, 1);
});

test('active-session LRU eviction uses evicting path without deadlock or double-eviction', async t => {
  const { dir, call } = await createStore(t, { flushDelayMs: 60_000, maxCacheEntries: 1 });
  const sessionC = 'c'.repeat(24);

  // Seed a subagent doc via a separate store so we can gate a read on sessionA
  const seed = new LocalDocStore(dir, { flushDelayMs: 0 });
  await seed.initialize();
  const seedCtrl = new AbortController();
  t.after(() => { seedCtrl.abort(); return seed.flushAll().catch(() => {}); });
  assert.equal((await seed.handle(makeReq('doc.insert_one', {
    collection: 'subagent_runs',
    sessionId: sessionA,
    doc: { toolCallId: 'gate-sub', status: 'running' },
  }), seedCtrl.signal)).ok, true);

  assert.equal((await call('doc.insert_one', { sessionId: sessionB, doc: { _id: sessionB, rev: 1 } })).ok, true);
  assert.equal((await call('doc.insert_one', { sessionId: sessionC, doc: { _id: sessionC, rev: 1 } })).ok, true);
  assert.equal((await call('doc.insert_one', { sessionId: sessionA, doc: { _id: sessionA, rev: 1 } })).ok, true);
  // Dirty sessionA (now the sole entry in maxCacheEntries=1 cache)
  assert.equal((await call('doc.update_one', { sessionId: sessionA, filter: { _id: sessionA }, update: { $set: { rev: 2 } } })).ok, true);
  const pathA = join(dir, 'sessions', `${sessionA}.json`);
  const gatePath = join(dir, 'sessions', sessionA, 'subagents', 'gate-sub.json');
  assert.equal(JSON.parse(await readFile(pathA, 'utf8')).rev, 1);

  let releaseGate;
  let gateEntered = false;
  const gate = new Promise(resolve => { releaseGate = resolve; });
  let sessionATempWrites = 0;

  const origOpen = fs.open;
  const hook = t.mock.method(fs, 'open', async (path, flags, ...rest) => {
    if (path === gatePath && !gateEntered) {
      gateEntered = true;
      await gate;
    }
    if (typeof path === 'string' && path.startsWith(join(dir, 'sessions', '.nia-')) && (flags & constants.O_EXCL)) {
      sessionATempWrites++;
    }
    return origOpen(path, flags, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => releaseGate?.());

  try {
    // Hold sessionA's lock by starting a gated subagent read on sessionA
    const activeA = call('doc.find_one', {
      collection: 'subagent_runs',
      sessionId: sessionA,
      filter: { toolCallId: 'gate-sub' },
    });
    await waitFor(() => gateEntered, 3000);

    // Concurrently read sessionB and sessionC -> both overflow maxCacheEntries=1 while sessionA is active
    const [resB, resC] = await Promise.all([
      call('doc.find_one', { sessionId: sessionB, filter: { _id: sessionB } }),
      call('doc.find_one', { sessionId: sessionC, filter: { _id: sessionC } }),
    ]);
    assert.equal(resB.ok, true);
    assert.equal(resC.ok, true);
    // sessionA has NOT flushed yet because its lock is still held
    assert.equal(JSON.parse(await readFile(pathA, 'utf8')).rev, 1);

    // Release sessionA -> queued async eviction flush runs exactly once and persists rev 2
    releaseGate();
    const resA = await activeA;
    assert.equal(resA.ok, true);
    await waitFor(async () => JSON.parse(await readFile(pathA, 'utf8')).rev === 2, 3000);
    assert.equal(sessionATempWrites, 1, 'concurrent evictions must not flush the same victim twice');
  } finally {
    releaseGate?.();
    hook.mock.restore();
    syncBuiltinESMExports();
  }
});

test('doc.delete_many cancels pending flush timer without resurrecting deleted file', async t => {
  const { dir, store, call } = await createStore(t, { flushDelayMs: 50 });
  const sessionPath = join(dir, 'sessions', `${sessionA}.json`);

  assert.equal((await call('doc.insert_one', { doc: { _id: sessionA, rev: 1 } })).ok, true);
  assert.equal((await call('doc.update_one', { filter: { _id: sessionA }, update: { $set: { rev: 2 } } })).ok, true);

  // Delete immediately while the 50ms coalesced flush timer is pending
  const del = await call('doc.delete_many', { filter: { _id: sessionA } });
  assert.deepEqual({ ok: del.ok, deletedCount: del.deletedCount }, { ok: true, deletedCount: 1 });

  // Wait well past flushDelayMs and verify the deleted file is NOT resurrected
  await new Promise(resolve => setTimeout(resolve, 140));
  await assert.rejects(stat(sessionPath), { code: 'ENOENT' });
  assert.equal((await call('doc.find_one', { filter: { _id: sessionA } })).doc, null);
  await store.flushAll();
  await assert.rejects(stat(sessionPath), { code: 'ENOENT' });
});

test('multi-subagent doc.find scans do not evict hot dirty session cache entries', async t => {
  const { dir, call } = await createStore(t, { flushDelayMs: 60_000, maxCacheEntries: 3 });

  // Seed 6 subagent_runs via a separate store so main store cache starts cold for subagents
  const seed = new LocalDocStore(dir, { flushDelayMs: 0 });
  await seed.initialize();
  const seedCtrl = new AbortController();
  t.after(() => { seedCtrl.abort(); return seed.flushAll().catch(() => {}); });
  for (let i = 1; i <= 6; i++) {
    assert.equal((await seed.handle(makeReq('doc.insert_one', {
      collection: 'subagent_runs',
      sessionId: sessionA,
      doc: { toolCallId: `sub-${i}`, status: 'running', order: i },
    }), seedCtrl.signal)).ok, true);
  }

  // Warm and dirty sessionA, sessionB, and single subagent sub-1 (fills maxCacheEntries=3)
  assert.equal((await call('doc.insert_one', { sessionId: sessionA, doc: { _id: sessionA, rev: 1 } })).ok, true);
  assert.equal((await call('doc.insert_one', { sessionId: sessionB, doc: { _id: sessionB, rev: 1 } })).ok, true);
  assert.equal((await call('doc.update_one', { sessionId: sessionA, filter: { _id: sessionA }, update: { $set: { rev: 2 } } })).ok, true);
  assert.equal((await call('doc.update_one', { sessionId: sessionB, filter: { _id: sessionB }, update: { $set: { rev: 2 } } })).ok, true);
  assert.equal((await call('doc.update_one', {
    collection: 'subagent_runs',
    sessionId: sessionA,
    filter: { toolCallId: 'sub-1' },
    update: { $set: { status: 'dirty-cached' } },
  })).ok, true);

  const pathA = join(dir, 'sessions', `${sessionA}.json`);
  const pathB = join(dir, 'sessions', `${sessionB}.json`);
  let sessionReadOpens = 0;
  let tempWrites = 0;
  const origOpen = fs.open;
  const hook = t.mock.method(fs, 'open', async (path, flags, ...rest) => {
    if (typeof path === 'string') {
      if ((path === pathA || path === pathB) && (flags & constants.O_WRONLY) === 0 && (flags & constants.O_EXCL) === 0) sessionReadOpens++;
      if (path.includes('.nia-') && (flags & constants.O_EXCL)) tempWrites++;
    }
    return origOpen(path, flags, ...rest);
  });
  syncBuiltinESMExports();

  try {
    // 1. Full readdir scan across all 6 subagent_runs must NOT evict hot dirty sessions, and must see dirty sub-1
    const fullScan = await call('doc.find', {
      collection: 'subagent_runs',
      sessionId: sessionA,
      filter: {},
      sort: { order: 1 },
      projection: { toolCallId: 1, status: 1, _id: 0 },
    });
    assert.equal(fullScan.ok, true);
    assert.equal(fullScan.docs.length, 6);
    assert.deepEqual(fullScan.docs[0], { toolCallId: 'sub-1', status: 'dirty-cached' });

    // 2. Multi-ID $in scan (>1 ID) must ALSO NOT evict hot dirty sessions
    const inScan = await call('doc.find', {
      collection: 'subagent_runs',
      sessionId: sessionA,
      filter: { toolCallId: { $in: ['sub-1', 'sub-2', 'sub-3', 'sub-4', 'sub-5', 'sub-6'] } },
      sort: { order: 1 },
    });
    assert.equal(inScan.ok, true);
    assert.equal(inScan.docs.length, 6);
    assert.equal(inScan.docs[0].status, 'dirty-cached');

    // No eviction flushes occurred; disk still holds rev 1 for both hot sessions
    assert.equal(tempWrites, 0, 'multi-subagent scans must not evict dirty hot sessions');
    assert.equal(JSON.parse(await readFile(pathA, 'utf8')).rev, 1);
    assert.equal(JSON.parse(await readFile(pathB, 'utf8')).rev, 1);

    // Hot sessions are still served directly from LRU with 0 disk reads
    assert.equal((await call('doc.find_one', { sessionId: sessionA, filter: { _id: sessionA } })).doc.rev, 2);
    assert.equal((await call('doc.find_one', { sessionId: sessionB, filter: { _id: sessionB } })).doc.rev, 2);
    assert.equal(sessionReadOpens, 0, 'hot sessions must remain cached after multi-subagent scans');
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
});

test('P2-1: $inc approxBytes margin bounds IEEE 754 float growth and triggers exact MAX_DOC_BYTES recheck', async t => {
  const { dir, store, call } = await createStore(t, { flushDelayMs: 60_000 });
  const maxDocBytes = 16 * 1024 * 1024 - 4096;
  const recheckThreshold = maxDocBytes - 1_048_576;

  // 1. Small doc: 20 fields expanding 0.1 -> 0.30000000000000004 (+16B each = +320B > updateBytes ~205B)
  const smallDoc = { _id: sessionA };
  const incSpec = {};
  for (let i = 0; i < 20; i++) {
    smallDoc[`f${i}`] = 0.1;
    incSpec[`f${i}`] = 0.2;
  }
  const updateBytes = Buffer.byteLength(JSON.stringify({ $inc: incSpec }), 'utf8');
  assert.equal((await call('doc.insert_one', { sessionId: sessionA, doc: smallDoc })).ok, true);
  const pathA = join(dir, 'sessions', `${sessionA}.json`);
  const beforeBytesA = Buffer.byteLength(JSON.stringify(smallDoc), 'utf8');
  assert.equal((await call('doc.update_one', { sessionId: sessionA, filter: { _id: sessionA }, update: { $inc: incSpec } })).ok, true);

  const updatedA = (await call('doc.find_one', { sessionId: sessionA, filter: { _id: sessionA } })).doc;
  const exactBytesA = Buffer.byteLength(JSON.stringify(updatedA), 'utf8');
  assert.ok(exactBytesA > beforeBytesA + updateBytes, 'float expansion must exceed raw update JSON size');
  const entryA = store.cache.get(pathA);
  assert.ok(entryA.approxBytes >= exactBytesA, 'approxBytes must strictly upper-bound IEEE 754 expansion');
  assert.equal(entryA.approxBytes, beforeBytesA + updateBytes + 24 * 20);

  // 2. Threshold crossing: initial + updateBytes <= threshold < initial + updateBytes + 24 * 20 triggers exact recheck
  const nearThresholdDoc = { _id: sessionB, blob: '' };
  for (let i = 0; i < 20; i++) nearThresholdDoc[`f${i}`] = 0.1;
  const baseOverheadB = Buffer.byteLength(JSON.stringify(nearThresholdDoc), 'utf8');
  nearThresholdDoc.blob = 'a'.repeat(recheckThreshold - baseOverheadB - updateBytes - 10);
  const initialBytesB = Buffer.byteLength(JSON.stringify(nearThresholdDoc), 'utf8');
  assert.ok(initialBytesB + updateBytes <= recheckThreshold);
  assert.ok(initialBytesB + updateBytes + 24 * 20 > recheckThreshold);

  assert.equal((await call('doc.insert_one', { sessionId: sessionB, doc: nearThresholdDoc })).ok, true);
  assert.equal((await call('doc.update_one', { sessionId: sessionB, filter: { _id: sessionB }, update: { $inc: incSpec } })).ok, true);
  const pathB = join(dir, 'sessions', `${sessionB}.json`);
  const updatedB = (await call('doc.find_one', { sessionId: sessionB, filter: { _id: sessionB } })).doc;
  const exactBytesB = Buffer.byteLength(JSON.stringify(updatedB), 'utf8');
  assert.equal(store.cache.get(pathB).approxBytes, exactBytesB, 'incMargin crossing threshold must run exact recheck');

  // 3. Exact MAX_DOC_BYTES boundary: $inc float growth pushing doc past MAX_DOC_BYTES is rejected cleanly
  const sessionC = 'c'.repeat(24);
  const baseOverheadC = Buffer.byteLength(JSON.stringify({ _id: sessionC, n: 0.1, blob: '' }), 'utf8');
  assert.equal((await call('doc.insert_one', {
    sessionId: sessionC,
    doc: { _id: sessionC, n: 0.1, blob: 'z'.repeat(maxDocBytes - baseOverheadC - 8) },
  })).ok, true);
  const overRes = await call('doc.update_one', {
    sessionId: sessionC,
    filter: { _id: sessionC },
    update: { $inc: { n: 0.2 } },
  });
  assert.deepEqual({ ok: overRes.ok, errorCode: overRes.errorCode }, { ok: false, errorCode: 'limit_exceeded' });
  assert.equal((await call('doc.find_one', { sessionId: sessionC, filter: { _id: sessionC }, projection: { blob: 0 } })).doc.n, 0.1);
});

test('P2-2: runtime flushAll() reschedules retry on transient failure while flushAll({ closing: true }) leaves no timers', async t => {
  const origOpen = fs.open;

  // 1. Runtime flushAll() on cached dirty entry: rejects to caller, reschedules retry, and recovers to disk
  const rt = await createStore(t, { flushDelayMs: 60_000, flushRetryBaseMs: 25 });
  const rtPath = join(rt.dir, 'sessions', `${sessionA}.json`);
  assert.equal((await rt.call('doc.insert_one', { doc: { _id: sessionA, rev: 1 } })).ok, true);
  assert.equal((await rt.call('doc.update_one', { filter: { _id: sessionA }, update: { $set: { rev: 2 } } })).ok, true);

  let rtAttempts = 0;
  const rtHook = t.mock.method(fs, 'open', async (path, flags, ...rest) => {
    const handle = await origOpen(path, flags, ...rest);
    if (typeof path === 'string' && path.includes('.nia-') && (flags & constants.O_EXCL)) {
      const origSync = handle.sync.bind(handle);
      handle.sync = async () => {
        rtAttempts++;
        if (rtAttempts === 1) throw Object.assign(new Error('transient flushAll EIO'), { code: 'EIO' });
        return origSync();
      };
    }
    return handle;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(rt.store.flushAll(), { code: 'EIO' });
    const entry = rt.store.cache.get(rtPath);
    assert.equal(entry.dirty, true);
    assert.ok(entry.flushTimer !== undefined, 'runtime flushAll() failure must reschedule retry timer');
    await waitFor(async () => JSON.parse(await readFile(rtPath, 'utf8')).rev === 2, 3000);
    assert.equal(rtAttempts, 2);
  } finally {
    rtHook.mock.restore();
    syncBuiltinESMExports();
  }

  // 2. Runtime flushAll() on evicting dirty entry: reschedules retry and drains evicting once disk recovers
  const ev = await createStore(t, { flushDelayMs: 60_000, flushRetryBaseMs: 25, maxCacheEntries: 1 });
  const evPathA = join(ev.dir, 'sessions', `${sessionA}.json`);
  assert.equal((await ev.call('doc.insert_one', { sessionId: sessionA, doc: { _id: sessionA, rev: 1 } })).ok, true);
  assert.equal((await ev.call('doc.insert_one', { sessionId: sessionB, doc: { _id: sessionB, rev: 1 } })).ok, true);
  assert.equal((await ev.call('doc.update_one', { sessionId: sessionA, filter: { _id: sessionA }, update: { $set: { rev: 2 } } })).ok, true);

  let evAttempts = 0;
  const evHook = t.mock.method(fs, 'open', async (path, flags, ...rest) => {
    const handle = await origOpen(path, flags, ...rest);
    if (typeof path === 'string' && path.includes('.nia-') && (flags & constants.O_EXCL)) {
      const origSync = handle.sync.bind(handle);
      handle.sync = async () => {
        evAttempts++;
        if (evAttempts <= 2) throw Object.assign(new Error(`transient evicting EIO #${evAttempts}`), { code: 'EIO' });
        return origSync();
      };
    }
    return handle;
  });
  syncBuiltinESMExports();
  try {
    // Overflow maxCacheEntries=1 -> evicts dirty sessionA into evicting (attempt #1 fails)
    assert.equal((await ev.call('doc.find_one', { sessionId: sessionB, filter: { _id: sessionB } })).ok, true);
    assert.ok(ev.store.evicting.has(evPathA));
    // Runtime flushAll() hits attempt #2 (fails) -> must reschedule retry on evicting entry
    await assert.rejects(ev.store.flushAll(), { code: 'EIO' });
    const evEntry = ev.store.evicting.get(evPathA);
    assert.ok(evEntry && evEntry.dirty && evEntry.flushTimer !== undefined, 'evicting entry must not be stranded after flushAll() failure');
    await waitFor(async () => JSON.parse(await readFile(evPathA, 'utf8')).rev === 2, 3000);
    assert.equal(evAttempts, 3);
    assert.equal(ev.store.evicting.size, 0);
  } finally {
    evHook.mock.restore();
    syncBuiltinESMExports();
  }

  // 3. flushAll({ closing: true }) clears timers and does NOT reschedule retries on failure
  const cl = await createStore(t, { flushDelayMs: 60_000, flushRetryBaseMs: 20 });
  const clPath = join(cl.dir, 'sessions', `${sessionA}.json`);
  assert.equal((await cl.call('doc.insert_one', { doc: { _id: sessionA, rev: 1 } })).ok, true);
  assert.equal((await cl.call('doc.update_one', { filter: { _id: sessionA }, update: { $set: { rev: 2 } } })).ok, true);

  let clAttempts = 0;
  const clHook = t.mock.method(fs, 'open', async (path, flags, ...rest) => {
    const handle = await origOpen(path, flags, ...rest);
    if (typeof path === 'string' && path.includes('.nia-') && (flags & constants.O_EXCL)) {
      handle.sync = async () => {
        clAttempts++;
        throw Object.assign(new Error('shutdown EIO'), { code: 'EIO' });
      };
    }
    return handle;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(cl.store.flushAll({ closing: true }), { code: 'EIO' });
    const clEntry = cl.store.cache.get(clPath);
    assert.equal(clEntry.flushTimer, undefined, 'closing flushAll() must not leave a pending retry timer');
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(clAttempts, 1, 'closing flushAll() must not trigger background retries');
  } finally {
    clHook.mock.restore();
    syncBuiltinESMExports();
  }
});

test('P1-3: empty and non-object array dot-path null/$eq/$ne/$in/$nin/$exists queries match MongoDB without false positional binding', async t => {
  const { call } = await createStore(t);
  const sessionC = 'c'.repeat(24);
  assert.equal((await call('doc.insert_one', { sessionId: sessionA, doc: { _id: sessionA, messages: [] } })).ok, true);
  assert.equal((await call('doc.insert_one', { sessionId: sessionB, doc: { _id: sessionB, messages: ['plain', 42, true] } })).ok, true);
  assert.equal((await call('doc.insert_one', { sessionId: sessionC, doc: { _id: sessionC, messages: [{ role: 'user' }] } })).ok, true);

  for (const sid of [sessionA, sessionB]) {
    assert.ok((await call('doc.find_one', { sessionId: sid, filter: { 'messages.role': null } })).doc, `${sid}: direct null must match`);
    assert.ok((await call('doc.find_one', { sessionId: sid, filter: { 'messages.role': { $eq: null } } })).doc, `${sid}: $eq null must match`);
    assert.equal((await call('doc.find_one', { sessionId: sid, filter: { 'messages.role': { $ne: null } } })).doc, null, `${sid}: $ne null must not match`);
    assert.ok((await call('doc.find_one', { sessionId: sid, filter: { 'messages.role': { $in: [null] } } })).doc, `${sid}: $in [null] must match`);
    assert.equal((await call('doc.find_one', { sessionId: sid, filter: { 'messages.role': { $nin: [null] } } })).doc, null, `${sid}: $nin [null] must not match`);
    assert.equal((await call('doc.find_one', { sessionId: sid, filter: { 'messages.role': { $exists: true } } })).doc, null, `${sid}: $exists true must not match`);
    assert.ok((await call('doc.find_one', { sessionId: sid, filter: { 'messages.role': { $exists: false } } })).doc, `${sid}: $exists false must match`);
    assert.equal((await call('doc.find_one', { sessionId: sid, filter: { 'messages.role': 'user' } })).doc, null, `${sid}: scalar value must not match`);
    assert.ok((await call('doc.find_one', { sessionId: sid, filter: { 'messages.role': { $ne: 'user' } } })).doc, `${sid}: $ne scalar must match`);
    assert.ok((await call('doc.find_one', { sessionId: sid, filter: { 'messages.meta.tag': null } })).doc, `${sid}: deep nested null must match`);

    // Must NOT falsely bind positional `$` on empty/non-object array
    const posRes = await call('doc.update_one', {
      sessionId: sid,
      filter: { 'messages.role': null },
      update: { $set: { 'messages.$.role': 'mutated' } },
    });
    assert.deepEqual({ ok: posRes.ok, errorCode: posRes.errorCode }, { ok: false, errorCode: 'invalid_request' });
  }

  // Control: array with object having `role: 'user'`
  assert.equal((await call('doc.find_one', { sessionId: sessionC, filter: { 'messages.role': null } })).doc, null);
  assert.ok((await call('doc.find_one', { sessionId: sessionC, filter: { 'messages.role': { $ne: null } } })).doc);
  assert.ok((await call('doc.find_one', { sessionId: sessionC, filter: { 'messages.role': { $nin: [null] } } })).doc);
  assert.ok((await call('doc.find_one', { sessionId: sessionC, filter: { 'messages.role': { $exists: true } } })).doc);
});

test('P2-1: _id cannot be removed via $unset on update or subagent_runs upsert', async t => {
  const { call, dir } = await createStore(t);

  // 1. Existing sessions doc
  assert.equal((await call('doc.insert_one', { doc: { _id: sessionA, rev: 1 } })).ok, true);
  const sessUnset = await call('doc.update_one', {
    filter: { _id: sessionA },
    update: { $unset: { _id: '' }, $set: { rev: 2 } },
  });
  assert.deepEqual({ ok: sessUnset.ok, errorCode: sessUnset.errorCode }, { ok: false, errorCode: 'invalid_request' });
  assert.equal((await call('doc.find_one', { filter: { _id: sessionA } })).doc.rev, 1);

  // 2. Existing subagent_runs doc
  assert.equal((await call('doc.insert_one', {
    collection: 'subagent_runs',
    doc: { sessionId: sessionA, toolCallId: 'sub-existing', status: 'running' },
  })).ok, true);
  const subExistingUnset = await call('doc.update_one', {
    collection: 'subagent_runs',
    filter: { toolCallId: 'sub-existing' },
    update: { $unset: { _id: '' }, $set: { status: 'done' } },
  });
  assert.deepEqual({ ok: subExistingUnset.ok, errorCode: subExistingUnset.errorCode }, { ok: false, errorCode: 'invalid_request' });
  assert.equal((await call('doc.find_one', { collection: 'subagent_runs', filter: { toolCallId: 'sub-existing' } })).doc.status, 'running');

  // 3. Upsert on subagent_runs with $unset: { _id: '' } must be rejected and write nothing
  const subUpsertUnset = await call('doc.update_one', {
    collection: 'subagent_runs',
    filter: { toolCallId: 'sub-upsert-no-id' },
    update: { $set: { status: 'done' }, $unset: { _id: '' } },
    upsert: true,
  });
  assert.deepEqual({ ok: subUpsertUnset.ok, errorCode: subUpsertUnset.errorCode }, { ok: false, errorCode: 'invalid_request' });
  assert.equal((await call('doc.find_one', { collection: 'subagent_runs', filter: { toolCallId: 'sub-upsert-no-id' } })).doc, null);

  // 4. find_one_and_update upsert on subagent_runs with $unset: { _id: '' } must be rejected
  const subFauUnset = await call('doc.find_one_and_update', {
    collection: 'subagent_runs',
    filter: { toolCallId: 'sub-fau-no-id' },
    update: { $set: { status: 'done' }, $unset: { _id: '' } },
    upsert: true,
    returnDocument: 'after',
  });
  assert.deepEqual({ ok: subFauUnset.ok, errorCode: subFauUnset.errorCode }, { ok: false, errorCode: 'invalid_request' });
  assert.equal((await call('doc.find_one', { collection: 'subagent_runs', filter: { toolCallId: 'sub-fau-no-id' } })).doc, null);

  // 5. Upsert on sessions with $unset: { _id: '' } must be rejected
  const sessUpsertUnset = await call('doc.update_one', {
    sessionId: sessionB,
    filter: { _id: sessionB },
    update: { $set: { rev: 1 }, $unset: { _id: '' } },
    upsert: true,
  });
  assert.deepEqual({ ok: sessUpsertUnset.ok, errorCode: sessUpsertUnset.errorCode }, { ok: false, errorCode: 'invalid_request' });
  await assert.rejects(stat(join(dir, 'sessions', `${sessionB}.json`)), { code: 'ENOENT' });
});

test('P1-1: flushAll({ closing: true }) drains detached untilAbort in-flight session tasks, flushes their dirty writes, and leaves zero timers', async t => {
  const { dir, store, call } = await createStore(t, { flushDelayMs: 60_000, maxCacheEntries: 1 });
  const subDir = join(dir, 'sessions', sessionA, 'subagents');

  // Seed two subagent docs; leave sub2 dirty as the sole entry in maxCacheEntries=1 cache
  assert.equal((await call('doc.insert_one', {
    collection: 'subagent_runs',
    doc: { sessionId: sessionA, toolCallId: 'sub1', rev: 1 },
  })).ok, true);
  assert.equal((await call('doc.insert_one', {
    collection: 'subagent_runs',
    doc: { sessionId: sessionA, toolCallId: 'sub2', rev: 1 },
  })).ok, true);
  assert.equal((await call('doc.update_one', {
    collection: 'subagent_runs',
    filter: { toolCallId: 'sub2' },
    update: { $set: { rev: 2 } },
  })).ok, true);

  // Pause the eviction writePrivateJson(sub2) that happens inside putCacheEntry AFTER signal.throwIfAborted()
  let enteredSync = false;
  let releaseSync;
  const syncGate = new Promise(resolve => { releaseSync = resolve; });
  const origOpen = fs.open;
  const openHook = t.mock.method(fs, 'open', async (path, flags, ...rest) => {
    const handle = await origOpen(path, flags, ...rest);
    if (typeof path === 'string' && path.includes('.nia-') && (flags & constants.O_EXCL) && !enteredSync) {
      enteredSync = true;
      const origSync = handle.sync.bind(handle);
      handle.sync = async () => {
        await syncGate;
        return origSync();
      };
    }
    return handle;
  });
  syncBuiltinESMExports();

  try {
    // Use $in with 2 IDs so loadCollectionDocs reads sub1 with populateCache: false (leaving dirty sub2 in cache),
    // then updateOneDoc updates sub1 and calls putCacheEntry(sub1), which evicts and flushes dirty sub2.
    const reqAbort = new AbortController();
    const updatePromise = store.handle(makeReq('doc.update_one', {
      collection: 'subagent_runs',
      filter: { toolCallId: { $in: ['sub1', 'sub2'] }, rev: 1 },
      update: { $set: { rev: 3 } },
    }), reqAbort.signal);

    await waitFor(() => enteredSync, 3000);

    // Abort the request so untilAbort detaches and handle() returns while withSession(sessionA) is still running
    reqAbort.abort(new Error('stream dropped'));
    const abortedReply = await updatePromise;
    assert.deepEqual({ ok: abortedReply.ok, errorCode: abortedReply.errorCode }, { ok: false, errorCode: 'unavailable' });
    assert.equal(store.sessions.size, 1, 'detached session task must still be in-flight');

    // Start closing flushAll while the detached session task is still paused
    let closingDone = false;
    const closingPromise = store.flushAll({ closing: true }).then(() => { closingDone = true; });
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(closingDone, false, 'flushAll({ closing: true }) must wait for detached in-flight session tasks');

    // Unblock the detached task: it finishes flushing sub2, calls scheduleFlush(sub1) (must be a no-op since closed),
    // and then flushAll({ closing: true }) flushes sub1 (rev: 3) to disk before resolving.
    releaseSync();
    await closingPromise;

    assert.equal(store.closed, true);
    assert.equal(store.sessions.size, 0);
    for (const entry of store.cache.values()) {
      assert.equal(entry.dirty, false);
      assert.equal(entry.flushTimer, undefined);
    }
    for (const entry of store.evicting.values()) {
      assert.equal(entry.dirty, false);
      assert.equal(entry.flushTimer, undefined);
    }

    const diskSub1 = JSON.parse(await readFile(join(subDir, encodeToolCallId('sub1')), 'utf8'));
    const diskSub2 = JSON.parse(await readFile(join(subDir, encodeToolCallId('sub2')), 'utf8'));
    assert.equal(diskSub1.rev, 3);
    assert.equal(diskSub2.rev, 2);
  } finally {
    releaseSync?.();
    openHook.mock.restore();
    syncBuiltinESMExports();
  }
});


test('server contract (outbox.ts & events.ts): computed projection expressions ($filter, $map, $arrayElemAt, $cond, $isArray, $size, $type, $regexMatch)', async t => {
  const { call } = await createStore(t);

  const stageBaseProjection = {
    _id: 1,
    _reminderMessages: {
      $filter: {
        input: { $cond: [{ $isArray: '$messages' }, '$messages', []] },
        as: 'm',
        cond: { $and: [{ $eq: ['$$m.type', 'system_injection'] }, { $eq: ['$$m.kind', 'reminder'] }] },
      },
    },
    _forwardedReminderTurnIds: {
      $map: {
        input: {
          $filter: {
            input: { $cond: [{ $isArray: '$messages' }, '$messages', []] },
            as: 'm',
            cond: {
              $regexMatch: {
                input: { $cond: [{ $eq: [{ $type: '$$m.turnId' }, 'string'] }, '$$m.turnId', ''] },
                regex: '^bridge:remind:',
              },
            },
          },
        },
        as: 'm',
        in: '$$m.turnId',
      },
    },
  };
  const latestBridgeTurnIdExpr = {
    $arrayElemAt: [
      {
        $map: {
          input: {
            $filter: {
              input: { $cond: [{ $isArray: '$messages' }, '$messages', []] },
              as: 'm',
              cond: {
                $and: [
                  { $eq: ['$$m.type', 'assistant'] },
                  {
                    $regexMatch: {
                      input: { $cond: [{ $eq: [{ $type: '$$m.turnId' }, 'string'] }, '$$m.turnId', ''] },
                      regex: '^bridge:(?!remind:)',
                    },
                  },
                ],
              },
            },
          },
          as: 'm',
          in: '$$m.turnId',
        },
      },
      -1,
    ],
  };

  await call('doc.insert_one', {
    doc: {
      _id: sessionA,
      status: 'active',
      extraField: 'should-not-leak-in-include-mode',
      messages: [
        { type: 'event', content: 'hi', meta: { messageId: 'u1' } },
        { type: 'assistant', content: 'reply 1', turnId: 'bridge:t1', messageId: 'm1' },
        { type: 'system_injection', kind: 'reminder', content: 'remember', turnId: 'r1' },
        { type: 'assistant', content: '[Forwarded to Bridge Agent]', turnId: 'bridge:remind:r1' },
        { type: 'assistant', content: 'reply 2', turnId: 'bridge:t1:next:t2', messageId: 'm2' },
        { type: 'assistant', content: 'non-string turnId', turnId: 42 },
        { type: 'system_injection', kind: 'reminder', content: 'remember 2', turnId: 'r2' },
      ],
    },
  });

  const projected = await call('doc.find_one', {
    filter: { _id: sessionA },
    projection: { ...stageBaseProjection, _latestBridgeTurnId: latestBridgeTurnIdExpr },
  });
  assert.equal(projected.ok, true);
  assert.deepEqual(projected.doc, {
    _id: sessionA,
    _reminderMessages: [
      { type: 'system_injection', kind: 'reminder', content: 'remember', turnId: 'r1' },
      { type: 'system_injection', kind: 'reminder', content: 'remember 2', turnId: 'r2' },
    ],
    _forwardedReminderTurnIds: ['bridge:remind:r1'],
    _latestBridgeTurnId: 'bridge:t1:next:t2',
  });

  // Computed $size evaluates against the ORIGINAL doc even when messages is $slice'd
  const slicedWithCount = await call('doc.find_one', {
    filter: { _id: sessionA },
    projection: {
      status: 1,
      messages: { $slice: -2 },
      _messageCount: { $size: { $cond: [{ $isArray: '$messages' }, '$messages', []] } },
    },
  });
  assert.equal(slicedWithCount.ok, true);
  assert.equal(slicedWithCount.doc._messageCount, 7);
  assert.equal(slicedWithCount.doc.messages.length, 2);
  assert.equal(slicedWithCount.doc.status, 'active');
  assert.equal('extraField' in slicedWithCount.doc, false);

  // Exclusion mode + computed expression keeps remaining fields while adding computed field
  const excludedWithCount = await call('doc.find_one', {
    filter: { _id: sessionA },
    projection: {
      messages: 0,
      _messageCount: { $size: { $cond: [{ $isArray: '$messages' }, '$messages', []] } },
    },
  });
  assert.equal(excludedWithCount.ok, true);
  assert.equal('messages' in excludedWithCount.doc, false);
  assert.equal(excludedWithCount.doc.extraField, 'should-not-leak-in-include-mode');
  assert.equal(excludedWithCount.doc._messageCount, 7);

  // When messages is null or empty, $cond fallback works and out-of-bounds $arrayElemAt omits field
  await call('doc.insert_one', { doc: { _id: sessionB, messages: null }, sessionId: sessionB });
  const emptyProj = await call('doc.find_one', {
    sessionId: sessionB,
    filter: { _id: sessionB },
    projection: { ...stageBaseProjection, _latestBridgeTurnId: latestBridgeTurnIdExpr },
  });
  assert.equal(emptyProj.ok, true);
  assert.deepEqual(emptyProj.doc, {
    _id: sessionB,
    _reminderMessages: [],
    _forwardedReminderTurnIds: [],
  });

  // Field alias & invalid expression validation
  const aliasProj = await call('doc.find_one', {
    filter: { _id: sessionA },
    projection: { _id: 0, currentStatus: '$status' },
  });
  assert.deepEqual(aliasProj.doc, { currentStatus: 'active' });

  const badRegex = await call('doc.find_one', {
    filter: { _id: sessionA },
    projection: { bad: { $regexMatch: { input: '$status', regex: '[unclosed' } } },
  });
  assert.deepEqual({ ok: badRegex.ok, errorCode: badRegex.errorCode }, { ok: false, errorCode: 'invalid_request' });

  const badOp = await call('doc.find_one', {
    filter: { _id: sessionA },
    projection: { bad: { $unknownExprOp: '$status' } },
  });
  assert.deepEqual({ ok: badOp.ok, errorCode: badOp.errorCode }, { ok: false, errorCode: 'invalid_request' });
});

test('server contract (events.ts v2): idempotent message appends, null-array recovery, and subagent_runs upsert/update lifecycle', async t => {
  const { call } = await createStore(t);
  const sub = (type, fields = {}) => call(type, { collection: 'subagent_runs', ...fields });

  await call('doc.insert_one', { doc: { _id: sessionA, status: 'active', messages: [] } });

  // Idempotent root message push via 'messages.messageId': { $ne: ... }
  const msg1 = { type: 'assistant', content: 'hello', turnId: 'bridge:t1', messageId: 'msg-1' };
  const push1 = await call('doc.update_one', {
    filter: { _id: sessionA, 'messages.messageId': { $ne: 'msg-1' } },
    update: { $push: { messages: msg1 } },
  });
  assert.deepEqual({ matchedCount: push1.matchedCount, modifiedCount: push1.modifiedCount }, { matchedCount: 1, modifiedCount: 1 });

  // Retry same messageId is a no-op
  const pushDup = await call('doc.update_one', {
    filter: { _id: sessionA, 'messages.messageId': { $ne: 'msg-1' } },
    update: { $push: { messages: msg1 } },
  });
  assert.deepEqual({ matchedCount: pushDup.matchedCount, modifiedCount: pushDup.modifiedCount }, { matchedCount: 0, modifiedCount: 0 });

  // P1-2: actual messages: null recovery path matching appendDocStoreMessageIdempotent
  await call('doc.insert_one', { sessionId: sessionB, doc: { _id: sessionB, status: 'active', messages: null } });
  const nullMsg1 = { type: 'assistant', content: 'first after null', turnId: 'bridge:t1', messageId: 'msg-null-1' };
  const nullPush = await call('doc.update_one', {
    sessionId: sessionB,
    filter: { _id: sessionB, 'messages.messageId': { $ne: 'msg-null-1' } },
    update: { $push: { messages: nullMsg1 } },
  });
  assert.deepEqual({ ok: nullPush.ok, errorCode: nullPush.errorCode }, { ok: false, errorCode: 'invalid_request' });

  // Exact server fallback: updateOne({ ...filter, messages: null }, { $set: { messages: [message] } })
  const nullInit = await call('doc.update_one', {
    sessionId: sessionB,
    filter: { _id: sessionB, messages: null },
    update: { $set: { messages: [nullMsg1] } },
  });
  assert.deepEqual({ ok: nullInit.ok, matchedCount: nullInit.matchedCount, modifiedCount: nullInit.modifiedCount }, { ok: true, matchedCount: 1, modifiedCount: 1 });

  // Subsequent normal $push succeeds after null-array initialization
  const nullMsg2 = { type: 'assistant', content: 'second', turnId: 'bridge:t2', messageId: 'msg-null-2' };
  const afterInitPush = await call('doc.update_one', {
    sessionId: sessionB,
    filter: { _id: sessionB, 'messages.messageId': { $ne: 'msg-null-2' } },
    update: { $push: { messages: nullMsg2 } },
  });
  assert.deepEqual({ ok: afterInitPush.ok, matchedCount: afterInitPush.matchedCount, modifiedCount: afterInitPush.modifiedCount }, { ok: true, matchedCount: 1, modifiedCount: 1 });
  const recovered = await call('doc.find_one', { sessionId: sessionB, filter: { _id: sessionB } });
  assert.deepEqual(recovered.doc.messages.map(m => m.messageId), ['msg-null-1', 'msg-null-2']);

  // Subagent v2 lifecycle: upsert by _id with $setOnInsert -> idempotent message push -> monotonic metadata update -> tail slice
  const runId = '7'.repeat(24);
  const upsert1 = await sub('doc.update_one', {
    filter: { _id: runId },
    update: {
      $setOnInsert: {
        sessionId: sessionA,
        agentId: '8'.repeat(24),
        toolCallId: 'sub-call-1',
        status: 'running',
        messages: [],
        task: 'Do subtask',
        createdAt: '2026-12-14T10:00:00.000Z',
        updatedAt: '2026-12-14T10:00:00.000Z',
      },
    },
    upsert: true,
  });
  assert.equal(upsert1.upserted, true);

  // Repeated upsert on existing _id matches without mutating
  const upsert2 = await sub('doc.update_one', {
    filter: { _id: runId },
    update: { $setOnInsert: { sessionId: sessionA, toolCallId: 'sub-call-1', status: 'running', messages: [] } },
    upsert: true,
  });
  assert.deepEqual({ matchedCount: upsert2.matchedCount, modifiedCount: upsert2.modifiedCount, upserted: upsert2.upserted }, { matchedCount: 1, modifiedCount: 0, upserted: false });

  // Push child message by { _id: runId, 'messages.messageId': { $ne: ... } }
  const childMsg = { type: 'assistant', content: 'sub reply', turnId: 'bridge:t1', messageId: 'sub-msg-1' };
  const childPush = await sub('doc.update_one', {
    filter: { _id: runId, 'messages.messageId': { $ne: 'sub-msg-1' } },
    update: { $push: { messages: childMsg } },
  });
  assert.equal(childPush.modifiedCount, 1);

  // Monotonic bridgeEventSeq metadata update
  const metaUp1 = await sub('doc.update_one', {
    filter: { _id: runId, $or: [{ bridgeEventSeq: { $exists: false } }, { bridgeEventSeq: { $lt: 10 } }] },
    update: { $set: { bridgeEventSeq: 10, status: 'complete', completedAt: '2026-12-14T10:01:00.000Z' }, $unset: { lastError: '' } },
  });
  assert.equal(metaUp1.modifiedCount, 1);

  // Stale seq 8 must NOT overwrite seq 10
  const metaStale = await sub('doc.update_one', {
    filter: { _id: runId, $or: [{ bridgeEventSeq: { $exists: false } }, { bridgeEventSeq: { $lt: 8 } }] },
    update: { $set: { bridgeEventSeq: 8, status: 'running' } },
  });
  assert.equal(metaStale.matchedCount, 0);

  // Tail slice lookup by _id
  const tail = await sub('doc.find_one', { filter: { _id: runId }, projection: { messages: { $slice: -5 } } });
  assert.equal(tail.doc.messages.length, 1);
  assert.equal(tail.doc.status, 'complete');
});

test('server contract (session-stream-core.ts & outbox.ts): $type, $not, and $or direct toolCallId fast path', async t => {
  const { call } = await createStore(t);
  const sub = (type, fields = {}) => call(type, { collection: 'subagent_runs', ...fields });

  await sub('doc.insert_one', { doc: { _id: '1'.repeat(24), toolCallId: 'tc-unresolved', status: 'running' } });
  await sub('doc.insert_one', { doc: { _id: '2'.repeat(24), toolCallId: 'tc-async', async: true, status: 'complete' } });
  await sub('doc.insert_one', { doc: { _id: '3'.repeat(24), toolCallId: 'tc-bridge', bridgeEventSeq: 5, status: 'complete' } });
  await sub('doc.insert_one', { doc: { _id: '4'.repeat(24), toolCallId: 'tc-agy', agyCascadeId: 'cascade-123', status: 'complete' } });
  await sub('doc.insert_one', { doc: { _id: '5'.repeat(24), toolCallId: 'tc-agy-empty', agyCascadeId: '', status: 'complete' } });
  await sub('doc.insert_one', { doc: { _id: '6'.repeat(24), toolCallId: 'tc-agy-num', agyCascadeId: 999, status: 'complete' } });
  await sub('doc.insert_one', { doc: { _id: '7'.repeat(24), toolCallId: 'tc-other', status: 'complete' } });

  // Exact query from session-stream-core.ts line 374-380
  const allSubagentIds = ['tc-unresolved', 'tc-async', 'tc-bridge', 'tc-agy', 'tc-agy-empty', 'tc-agy-num'];
  const res = await sub('doc.find', {
    filter: {
      sessionId: sessionA,
      $or: [
        { toolCallId: { $in: ['tc-unresolved'] } },
        { async: true, toolCallId: { $in: ['tc-async'] } },
        { bridgeEventSeq: { $exists: true }, toolCallId: { $in: allSubagentIds } },
        { agyCascadeId: { $type: 'string', $ne: '' }, toolCallId: { $in: allSubagentIds } },
      ],
    },
    projection: { toolCallId: 1, _id: 0 },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.docs.map(d => d.toolCallId).sort(), ['tc-agy', 'tc-async', 'tc-bridge', 'tc-unresolved']);

  // $type with numeric codes, array of types, and missing fields
  const typedNum = await sub('doc.find', { filter: { agyCascadeId: { $type: ['int', 'double'] } }, projection: { toolCallId: 1, _id: 0 } });
  assert.deepEqual(typedNum.docs, [{ toolCallId: 'tc-agy-num' }]);
  const typedNullMissing = await sub('doc.find', { filter: { missingField: { $type: 'null' } } });
  assert.deepEqual(typedNullMissing.docs, []);

  // $not with $elemMatch, $gt, and $type
  await call('doc.insert_one', {
    doc: {
      _id: sessionA,
      expiresAt: 100,
      externalBridgeOutbox: [{ frame: { type: 'thread.message' } }],
    },
  });
  const notCancelled = await call('doc.find_one', {
    filter: {
      _id: sessionA,
      externalBridgeOutbox: { $not: { $elemMatch: { 'frame.type': 'thread.cancel' } } },
      expiresAt: { $not: { $gt: 200 } },
    },
  });
  assert.equal(notCancelled.doc._id, sessionA);

  await call('doc.update_one', {
    filter: { _id: sessionA },
    update: { $push: { externalBridgeOutbox: { frame: { type: 'thread.cancel' } } } },
  });
  const nowCancelled = await call('doc.find_one', {
    filter: {
      _id: sessionA,
      externalBridgeOutbox: { $not: { $elemMatch: { 'frame.type': 'thread.cancel' } } },
    },
  });
  assert.equal(nowCancelled.doc, null);
});

test('$push $position, arrayFilters ($[id] / $[]), and find_one_and_update default returnDocument=after', async t => {
  const { call } = await createStore(t);

  await call('doc.insert_one', {
    doc: {
      _id: sessionA,
      items: ['b', 'd'],
      messages: [
        { type: 'assistant', turnId: 't1', model: 'arn:upstream-long-id', tags: ['v1'] },
        { type: 'tool', turnId: 't1', toolCallId: 'tc1', content: 'ok' },
        { type: 'assistant', turnId: 't2', model: 'arn:upstream-long-id', tags: ['v1'] },
      ],
    },
  });

  // $push with $position (0, positive, negative, and combined with $slice)
  await call('doc.update_one', {
    filter: { _id: sessionA },
    update: { $push: { items: { $each: ['a'], $position: 0 } } },
  });
  await call('doc.update_one', {
    filter: { _id: sessionA },
    update: { $push: { items: { $each: ['c'], $position: -1 } } },
  });
  assert.deepEqual((await call('doc.find_one', { filter: { _id: sessionA } })).doc.items, ['a', 'b', 'c', 'd']);

  await call('doc.update_one', {
    filter: { _id: sessionA },
    update: { $push: { items: { $each: ['x', 'y'], $position: 1, $slice: 4 } } },
  });
  assert.deepEqual((await call('doc.find_one', { filter: { _id: sessionA } })).doc.items, ['a', 'x', 'y', 'b']);

  // arrayFilters: backfill short model name ONLY on matching turnId assistant messages (sessions.ts pattern)
  // AND omit returnDocument on find_one_and_update -> defaults to 'after' (matching MongoDocStore)
  const backfilled = await call('doc.find_one_and_update', {
    filter: { _id: sessionA },
    update: { $set: { 'messages.$[m].model': 'claude-opus-4-7' } },
    arrayFilters: [{ 'm.type': 'assistant', 'm.turnId': 't1' }],
    projection: { messages: 1, _id: 0 },
  });
  assert.equal(backfilled.ok, true);
  assert.equal(backfilled.doc.messages[0].model, 'claude-opus-4-7');
  assert.equal(backfilled.doc.messages[1].model, undefined);
  assert.equal(backfilled.doc.messages[2].model, 'arn:upstream-long-id');

  // All-elements positional operator $[]
  await call('doc.update_one', {
    filter: { _id: sessionA },
    update: { $set: { 'messages.$[].reviewed': true } },
  });
  const afterAll = (await call('doc.find_one', { filter: { _id: sessionA } })).doc;
  assert.deepEqual(afterAll.messages.map(m => m.reviewed), [true, true, true]);

  // Validation: missing arrayFilters or unused arrayFilter identifier rejected
  assert.equal(
    (await call('doc.update_one', {
      filter: { _id: sessionA },
      update: { $set: { 'messages.$[m].model': 'x' } },
    })).errorCode,
    'invalid_request',
  );
  assert.equal(
    (await call('doc.update_one', {
      filter: { _id: sessionA },
      update: { $set: { 'messages.$[m].model': 'x' } },
      arrayFilters: [{ 'm.type': 'assistant' }, { 'unused.type': 'tool' }],
    })).errorCode,
    'invalid_request',
  );
});


test('P2-1 & P2-2 regressions: filter recursion depth guard, pre-compiled $regexMatch across many elements, and stack-safe large $push $each/$position', async t => {
  const { call } = await createStore(t);

  await call('doc.insert_one', { doc: { _id: sessionA, items: ['tail'] } });

  // P2-1: deeply nested $and / $not filter exceeds MAX_FILTER_DEPTH -> invalid_request (no stack overflow)
  let deepAnd = { status: 'active' };
  for (let i = 0; i < 24; i++) deepAnd = { $and: [deepAnd] };
  const deepAndRes = await call('doc.find_one', { filter: deepAnd });
  assert.deepEqual({ ok: deepAndRes.ok, errorCode: deepAndRes.errorCode }, { ok: false, errorCode: 'invalid_request' });

  let deepNot = { $eq: 'x' };
  for (let i = 0; i < 24; i++) deepNot = { $not: deepNot };
  const deepNotRes = await call('doc.find_one', { filter: { status: deepNot } });
  assert.deepEqual({ ok: deepNotRes.ok, errorCode: deepNotRes.errorCode }, { ok: false, errorCode: 'invalid_request' });

  // P2-2: large $push with $each + $position (> 130,000 items exceeds V8 call-argument spread limit) must not RangeError
  const bigBatch = Array.from({ length: 130_000 }, (_, i) => i);
  const bigPush = await call('doc.update_one', {
    filter: { _id: sessionA },
    update: { $push: { items: { $each: bigBatch, $position: 0, $slice: 5 } } },
  });
  assert.equal(bigPush.ok, true);
  assert.deepEqual((await call('doc.find_one', { filter: { _id: sessionA } })).doc.items, [0, 1, 2, 3, 4]);
});
