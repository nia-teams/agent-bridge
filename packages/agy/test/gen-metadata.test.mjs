import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseGenMetadata, parseRootConversation, parseTrajectoryMetadata, readConversationStates, readConversationSummaries, readRootConversation, readTrajectoryMetadata, readUsagePage, readUsageTail } from '../dist/gen-metadata.mjs';

const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const child = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
function varint(n) {
  const out = [];
  let v = BigInt(n);
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v) byte |= 0x80;
    out.push(byte);
  } while (v);
  return Buffer.from(out);
}
const pbBytes = (field, value) => {
  const buf = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
  return Buffer.concat([varint((field << 3) | 2), varint(buf.length), buf]);
};
const pbVarint = (field, value) => Buffer.concat([varint(field << 3), varint(value)]);

test('AGY 1.5.18 SQLite/protobuf contract preserves exact token semantics', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-schema-'));
  try {
    const db = join(dir, `${root}.db`);
    execFileSync('sqlite3', [db], { input: readFileSync(new URL('./gen-metadata.fixture.sql', import.meta.url)) });
    assert.equal(await readRootConversation(db), root);
    assert.deepEqual(await readTrajectoryMetadata(db), { rootId: root });
    assert.equal(await readUsageTail(db), 1);
    const rows = await readUsagePage(db, -1);
    assert.deepEqual(rows.map(({ idx }) => idx), [0, 1]);
    assert.deepEqual(parseGenMetadata(rows[0].data), {
      executionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', requestId: 'mock-request-0', cascadeId: root,
      rootCascadeId: root, model: 'gemini-4-neon', uncachedInput: 14968, cachedRead: 0, output: 335, thought: 266, durationMs: 7026,
    });
    const second = parseGenMetadata(rows[1].data);
    assert.equal(second.executionId, parseGenMetadata(rows[0].data).executionId);
    assert.equal(second.requestId, 'mock-request-1');
    assert.deepEqual((await readUsagePage(db, 0)).map(({ idx }) => idx), [1]);
    assert.deepEqual(await readConversationStates(db, [root, child]), new Map([[root, true], [child, false]]));
    assert.deepEqual(await readConversationSummaries(db, [root, child]), new Map([
      [root, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '0' }],
      [child, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '1', killed: '0' }],
    ]));
    execFileSync('sqlite3', [db, `UPDATE conversation_summaries SET killed = 1 WHERE conversation_id = '${child}'`]);
    assert.equal((await readConversationStates(db, [child])).get(child), 'cancelled');
    assert.deepEqual((await readConversationSummaries(db, [child])).get(child), {
      status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '1', killed: '1',
    });
    assert.deepEqual(await readConversationSummaries(db, []), new Map());
    assert.throws(() => parseGenMetadata(Buffer.from([0xff])), /protobuf/);
    assert.throws(() => parseGenMetadata(Buffer.alloc(0)), /Unrecognized/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('parses and reads AGY trajectory metadata with optional field 8 subagent spec', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-trajectory-meta-'));
  try {
    const withoutSpec = pbBytes(6, root);
    assert.deepEqual(parseTrajectoryMetadata(withoutSpec), { rootId: root });
    assert.equal(parseRootConversation(withoutSpec), root);

    const spec = Buffer.concat([
      pbBytes(1, 'code_reviewer'),
      pbBytes(2, 'Security Auditor'),
      pbBytes(3, 'Audit auth middleware for bypasses'),
      pbVarint(4, 1),
      pbBytes(9, 'ignored unknown field'),
    ]);
    const withSpec = Buffer.concat([pbBytes(6, root), pbBytes(8, spec)]);
    assert.deepEqual(parseTrajectoryMetadata(withSpec), {
      rootId: root,
      typeName: 'code_reviewer',
      role: 'Security Auditor',
      prompt: 'Audit auth middleware for bypasses',
    });
    assert.equal(parseRootConversation(withSpec), root);

    // Non-string subfields and unexpected field 8 wire types/payloads degrade cleanly.
    const nonStringSubfield = Buffer.concat([pbBytes(6, root), pbBytes(8, Buffer.concat([pbVarint(1, 7), pbBytes(3, 'Only prompt')]))]);
    assert.deepEqual(parseTrajectoryMetadata(nonStringSubfield), { rootId: root, prompt: 'Only prompt' });
    assert.deepEqual(parseTrajectoryMetadata(Buffer.concat([pbBytes(6, root), pbVarint(8, 42)])), { rootId: root });
    assert.deepEqual(parseTrajectoryMetadata(Buffer.concat([pbBytes(6, root), pbBytes(8, Buffer.from([0xff]))])), { rootId: root });
    assert.equal(parseRootConversation(Buffer.alloc(0)), undefined);
    assert.throws(() => parseTrajectoryMetadata(pbBytes(6, 'not-a-uuid')), /Invalid trajectory root conversation ID/);
    assert.throws(() => parseRootConversation(pbBytes(6, 'not-a-uuid')), /Invalid trajectory root conversation ID/);

    const db = join(dir, `${child}.db`);
    execFileSync('sqlite3', [db], {
      input: `CREATE TABLE trajectory_metadata_blob (id text PRIMARY KEY, data blob);\nINSERT INTO trajectory_metadata_blob VALUES ('main', x'${withSpec.toString('hex')}');\n`,
    });
    assert.deepEqual(await readTrajectoryMetadata(db), {
      rootId: root,
      typeName: 'code_reviewer',
      role: 'Security Auditor',
      prompt: 'Audit auth middleware for bypasses',
    });
    assert.equal(await readRootConversation(db), root);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
