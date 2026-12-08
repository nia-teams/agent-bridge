import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseGenMetadata, readConversationStates, readRootConversation, readUsagePage, readUsageTail } from '../dist/gen-metadata.mjs';

const root = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const child = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
test('AGY 1.5.18 SQLite/protobuf contract preserves exact token semantics', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-schema-'));
  try {
    const db = join(dir, `${root}.db`);
    execFileSync('sqlite3', [db], { input: readFileSync(new URL('./gen-metadata.fixture.sql', import.meta.url)) });
    assert.equal(await readRootConversation(db), root);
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
    execFileSync('sqlite3', [db, `UPDATE conversation_summaries SET killed = 1 WHERE conversation_id = '${child}'`]);
    assert.equal((await readConversationStates(db, [child])).get(child), 'cancelled');
    assert.throws(() => parseGenMetadata(Buffer.from([0xff])), /protobuf/);
    assert.throws(() => parseGenMetadata(Buffer.alloc(0)), /Unrecognized/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
