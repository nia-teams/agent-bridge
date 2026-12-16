import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const isCascadeId = id => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);

// agy 1.5.18 stores raw protobuf, not JSON. Unknown fields are skipped;
// opaque prompts, response headers and experiment identifiers never leave SQLite.
function fields(bytes) {
  let offset = 0;
  const varint = () => {
    let value = 0n;
    for (let i = 0n; i <= 63n && offset < bytes.length; i += 7n) {
      const byte = bytes[offset++];
      value |= BigInt(byte & 127) << i;
      if (!(byte & 128)) return value;
    }
    throw new Error('Invalid protobuf varint');
  };
  const result = new Map();
  while (offset < bytes.length) {
    const tag = Number(varint());
    const field = tag >>> 3;
    const wire = tag & 7;
    if (!field || tag > 0xffffffff) throw new Error('Invalid protobuf tag');
    let value;
    if (wire === 0) value = varint();
    else {
      const size = wire === 2 ? Number(varint()) : wire === 1 ? 8 : wire === 5 ? 4 : -1;
      if (size < 0 || size > bytes.length - offset) throw new Error('Invalid protobuf field length');
      value = bytes.subarray(offset, offset += size);
    }
    const values = result.get(field) ?? [];
    values.push(value);
    result.set(field, values);
  }
  return result;
}
const bytes = (m, k) => {
  const v = m.get(k)?.at(-1);
  if (v !== undefined && !Buffer.isBuffer(v)) throw new Error(`Invalid protobuf wire type at ${k}`);
  return v;
};
const text = (m, k) => bytes(m, k)?.toString('utf8');
const int = (m, k) => {
  const v = m.get(k)?.at(-1) ?? 0n;
  if (typeof v !== 'bigint' || v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`Invalid protobuf counter at ${k}`);
  return Number(v);
};
const nested = (m, k) => fields(bytes(m, k) ?? Buffer.alloc(0));
function durationMs(m, k) {
  const d = nested(m, k);
  return int(d, 1) * 1000 + int(d, 2) / 1e6;
}

export function parseGenMetadata(data, idx) {
  const envelope = fields(data); // CortexStepGeneratorMetadata
  // A documented non-LLM injected response or failed generation has no usage.
  if ((!envelope.has(1) && envelope.has(7)) || (envelope.has(5) && !nested(envelope, 1).has(4))) return null;
  const chat = nested(envelope, 1); // ChatModelMetadata
  const usage = nested(chat, 4); // ModelUsageStats
  const custom = new Map((chat.get(20) ?? []).map(entry => {
    const kv = fields(entry);
    return [text(kv, 1), text(kv, 2)];
  }));
  // `execution_id` groups multiple LLM calls and is NOT the request ID.
  const executionId = text(envelope, 4);
  const cascadeId = custom.get('cascade_id');
  const requestId = custom.get('request_id') || (Number.isSafeInteger(idx) && idx >= 0 ? `${cascadeId}:${idx}` : undefined);
  const rootCascadeId = custom.get('root_cascade_id');
  const model = text(chat, 19);
  if (!isCascadeId(executionId) || !requestId || !isCascadeId(cascadeId) || !isCascadeId(rootCascadeId) || !model || !chat.has(4)) {
    throw new Error('Unrecognized gen_metadata LLM record');
  }
  return {
    executionId, requestId, cascadeId, rootCascadeId, model,
    uncachedInput: int(usage, 2), cachedRead: int(usage, 5), output: int(usage, 3), thought: int(usage, 9),
    durationMs: Math.round(durationMs(chat, 11) + durationMs(chat, 12)),
  };
}

export function parseTrajectoryMetadata(data) {
  const meta = fields(data);
  const rootId = text(meta, 6); // CortexTrajectoryMetadata.root_conversation_id
  if (rootId !== undefined && !isCascadeId(rootId)) throw new Error('Invalid trajectory root conversation ID');
  const spec = meta.get(8)?.at(-1);
  if (!Buffer.isBuffer(spec)) return { rootId };
  try {
    const sub = fields(spec);
    const str = k => {
      const v = sub.get(k)?.at(-1);
      return Buffer.isBuffer(v) ? v.toString('utf8') : undefined;
    };
    const typeName = str(1), role = str(2), prompt = str(3);
    return {
      rootId,
      ...(typeName !== undefined && { typeName }),
      ...(role !== undefined && { role }),
      ...(prompt !== undefined && { prompt }),
    };
  } catch {
    return { rootId };
  }
}

export function parseRootConversation(data) {
  return parseTrajectoryMetadata(data).rootId;
}

async function query(db, sql) {
  const { stdout } = await exec('sqlite3', ['-readonly', '-batch', '-noheader', '-cmd', '.timeout 750', db, sql], {
    maxBuffer: 32 * 1024 * 1024, timeout: 5_000,
  });
  return stdout.trim();
}
export async function readTrajectoryMetadata(db) {
  const value = await query(db, "SELECT hex(data) FROM trajectory_metadata_blob WHERE id = 'main'");
  return value ? parseTrajectoryMetadata(Buffer.from(value, 'hex')) : undefined;
}
export async function readRootConversation(db) {
  return (await readTrajectoryMetadata(db))?.rootId;
}
export async function readUsagePage(db, after) {
  if (!Number.isSafeInteger(after) || after < -1) throw new Error('Invalid gen_metadata idx cursor');
  const rows = await query(db, `SELECT idx, hex(data) FROM gen_metadata WHERE idx > ${after} ORDER BY idx LIMIT 8`);
  return rows ? rows.split('\n').map(line => {
    const [idx, data] = line.split('|');
    return { idx: Number(idx), data: Buffer.from(data, 'hex') };
  }) : [];
}
export async function readUsageTail(db) {
  return Number(await query(db, 'SELECT coalesce(max(idx), -1) FROM gen_metadata'));
}

export async function readConversationSummaries(db, ids) {
  if (!ids.length) return new Map();
  if (!ids.every(isCascadeId)) throw new Error('Invalid conversation ID');
  const rows = await query(db, `SELECT conversation_id,status,not_fully_idle,killed FROM conversation_summaries WHERE conversation_id IN (${ids.map(id => `'${id}'`).join(',')})`);
  return new Map(rows ? rows.split('\n').map(row => {
    const [id, status, notFullyIdle, killed] = row.split('|');
    return [id, { status, notFullyIdle, killed }];
  }) : []);
}

export async function readConversationStates(db, ids) {
  const summaries = await readConversationSummaries(db, ids);
  return new Map([...summaries].map(([id, { status, notFullyIdle, killed }]) => [
    id,
    killed === '1' ? 'cancelled' : (status === 'CASCADE_RUN_STATUS_IDLE' && notFullyIdle === '0'),
  ]));
}
