import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createSqliteReader, isSqliteUnavailableError, parseGenMetadata, parseRootConversation, parseTrajectoryMetadata, readConversationStates, readConversationSummaries, readRootConversation, readTrajectoryMetadata, readUsagePage, readUsageTail, SqliteUnavailableError } from '../dist/gen-metadata.mjs';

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

test('createSqliteReader uses built-in node:sqlite when available and closes connections on success and error', async () => {
  const opens = [];
  const closed = [];
  const pragmas = [];
  const metaBlob = Uint8Array.from(pbBytes(6, root));
  const usageBlob = Uint8Array.from([0x01, 0x02]);
  let failNext = false;

  class MockDatabaseSync {
    constructor(db, options) {
      opens.push({ db, options });
      this.db = db;
    }
    exec(sql) {
      pragmas.push(sql);
    }
    prepare(sql) {
      return {
        get: () => {
          if (failNext) throw new Error('database is locked');
          if (sql.includes('trajectory_metadata_blob')) return { data: metaBlob };
          if (sql.includes('max(idx)')) return { tail: 4 };
          return undefined;
        },
        all: (...params) => {
          if (failNext) throw new Error('database is locked');
          if (sql.includes('gen_metadata')) {
            assert.deepEqual(params, [1]);
            return [{ idx: 2, data: usageBlob }];
          }
          if (sql.includes('conversation_summaries')) {
            assert.deepEqual(params, [root, child]);
            return [
              { conversation_id: root, status: 'CASCADE_RUN_STATUS_IDLE', not_fully_idle: 0, killed: 0 },
              { conversation_id: child, status: 'CASCADE_RUN_STATUS_IDLE', not_fully_idle: 1, killed: 1 },
            ];
          }
          return [];
        },
      };
    }
    close() {
      closed.push(this.db);
    }
  }

  let cliCalled = false;
  const reader = createSqliteReader({
    loadNodeSqlite: async () => MockDatabaseSync,
    execCli: async () => { cliCalled = true; return ''; },
  });

  assert.deepEqual(await reader.readTrajectoryMetadata('/tmp/root.db'), { rootId: root });
  assert.equal(await reader.readRootConversation('/tmp/root.db'), root);
  assert.equal(await reader.readUsageTail('/tmp/root.db'), 4);
  assert.deepEqual(await reader.readUsagePage('/tmp/root.db', 1), [{ idx: 2, data: Buffer.from([0x01, 0x02]) }]);
  assert.deepEqual(await reader.readConversationSummaries('/tmp/summaries.db', [root, child]), new Map([
    [root, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '0', killed: '0' }],
    [child, { status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: '1', killed: '1' }],
  ]));
  assert.deepEqual(await reader.readConversationStates('/tmp/summaries.db', [root, child]), new Map([
    [root, true],
    [child, 'cancelled'],
  ]));
  assert.equal(cliCalled, false);
  assert.equal(opens.length, 6);
  assert.equal(closed.length, 6);
  assert.ok(opens.every(entry => entry.options?.readOnly === true));
  assert.ok(pragmas.every(sql => sql === 'PRAGMA busy_timeout = 750'));

  failNext = true;
  await assert.rejects(() => reader.readUsageTail('/tmp/locked.db'), /database is locked/);
  assert.equal(closed.length, 7);
});

test('createSqliteReader CLI fallback handles Windows CRLF output and classifies missing sqlite3 as SqliteUnavailableError', async () => {
  const crlfReader = createSqliteReader({
    loadNodeSqlite: async () => null,
    execCli: async (_db, sql) => {
      if (sql.includes('gen_metadata')) return '0|0A0B\r\n1|0C0D';
      if (sql.includes('conversation_summaries')) {
        return `${root}|CASCADE_RUN_STATUS_IDLE|0|0\r\n${child}|CASCADE_RUN_STATUS_IDLE|1|1`;
      }
      return '';
    },
  });
  assert.deepEqual(await crlfReader.readUsagePage('/tmp/root.db', -1), [
    { idx: 0, data: Buffer.from([0x0a, 0x0b]) },
    { idx: 1, data: Buffer.from([0x0c, 0x0d]) },
  ]);
  assert.deepEqual(await crlfReader.readConversationStates('/tmp/summaries.db', [root, child]), new Map([
    [root, true],
    [child, 'cancelled'],
  ]));

  const unavailableReader = createSqliteReader({
    loadNodeSqlite: async () => null,
    execCli: async () => { throw new SqliteUnavailableError(Object.assign(new Error('spawn sqlite3 ENOENT'), { code: 'ENOENT' })); },
  });
  await assert.rejects(() => unavailableReader.readUsageTail('/tmp/root.db'), error => {
    assert.equal(isSqliteUnavailableError(error), true);
    assert.match(error.message, /node:sqlite/);
    assert.match(error.message, /sqlite3/);
    return true;
  });
});

test('resident warns once and avoids schema error spam when SQLite reader is unavailable', async t => {
  const { EventEmitter } = await import('node:events');
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { createInterface } = await import('node:readline');
  const { PassThrough } = await import('node:stream');
  const { createResidentRunner } = await import('../dist/resident.mjs');
  const { session, temp, waitFor } = await import('../../core/test/helpers.mjs');

  const dir = await temp(t);
  mkdirSync(join(dir, 'sessions'), { recursive: true });
  mkdirSync(join(dir, 'conversations'), { recursive: true });
  writeFileSync(join(dir, 'sessions', session), root);

  const warnings = [];
  const events = [];
  let sqliteCalls = 0;
  const failUnavailable = async () => {
    sqliteCalls++;
    throw new SqliteUnavailableError(Object.assign(new Error('spawn sqlite3 ENOENT'), { code: 'ENOENT' }));
  };

  let finishPrompt;
  const runner = createResidentRunner({
    sessionId: session,
    agyHome: dir,
    stateDir: dir,
    cwd: dir,
    mcpServer: {},
    scanMs: 15,
    logger: { warn: msg => warnings.push(msg), error: () => {}, log: () => {} },
    uplink: { emit: (type, data) => events.push({ type, ...data }) },
    sqlite: {
      readUsageTail: failUnavailable,
      readUsagePage: failUnavailable,
      readConversationSummaries: failUnavailable,
      readConversationStates: failUnavailable,
      readTrajectoryMetadata: failUnavailable,
      readRootConversation: failUnavailable,
    },
    spawnAgy() {
      const proc = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        kill() {
          this.stdin.end();
          this.stdout.end();
          queueMicrotask(() => this.emit('exit'));
        },
      });
      const send = frame => proc.stdout.write(`${JSON.stringify(frame)}\n`);
      createInterface({ input: proc.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        if (rpc.method === 'session/prompt') {
          finishPrompt = () => send({ id: rpc.id, result: { stopReason: 'end_turn' } });
          return;
        }
        send({ id: rpc.id, result: { sessionId: root } });
      });
      return proc;
    },
  });

  try {
    const turn = runner.accept({
      type: 'dispatch',
      sessionId: session,
      systemPrompt: 'opening',
      turnId: 'turn-win-sqlite',
      deliveries: [{ id: 'd-1', text: 'hello' }],
    });
    await waitFor(() => Boolean(finishPrompt));
    // Wait several scan intervals to prove no repeated warning or polling spam.
    await new Promise(resolve => setTimeout(resolve, 90));
    finishPrompt();
    await turn;
    await waitFor(() => events.some(e => e.type === 'idle'));

    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /AGY SQLite reader unavailable/);
    assert.ok(!warnings.some(w => /schema error/i.test(w)));
    assert.equal(sqliteCalls, 1);
    assert.ok(events.some(e => e.type === 'turn_end' && e.stopReason === 'end_turn'));
  } finally {
    await runner.close();
  }
});
