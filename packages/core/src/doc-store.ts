import { randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readdir, realpath, rename, rm, unlink } from 'node:fs/promises';
import { posix, win32 } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { jsonObject, unsigned } from './chat-patch.js';
import { inspect } from './file-transfer.js';
import type { DocCollection, DocErrorCode, DocRequest, DocResult } from './types.js';
import { ORIGIN_DEADLINE_MS, originFailure, originLimiter, untilAbort } from './workspace.js';

const { dirname, join, resolve } = process.platform === 'win32' ? win32 : posix;

const SESSION_ID = /^[a-f0-9]{24}$/u;
const TEMP_NAME = /^\.nia-[a-f\d-]{36}\.tmp$/iu;
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const MAX_PATH_DEPTH = 32;
const MAX_ARRAY_INDEX = 100_000;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_DOC_BYTES = MAX_RESPONSE_BYTES - 4096;
const MAX_FILENAME_BYTES = 240;
const DEFAULT_FLUSH_DELAY_MS = 500;
const DEFAULT_FLUSH_RETRY_BASE_MS = 1000;
const MAX_FLUSH_RETRIES = 5;
const MAX_FLUSH_RETRY_DELAY_MS = 16_000;
const DEFAULT_MAX_CACHE_ENTRIES = 16;
const APPROX_SIZE_RECHECK_THRESHOLD = MAX_DOC_BYTES - 1_048_576;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const NONBLOCK = constants.O_NONBLOCK ?? 0;

export function isDocRequestType(type: unknown): type is DocRequest['type'] {
  return type === 'doc.insert_one' || type === 'doc.update_one' || type === 'doc.find_one'
    || type === 'doc.find' || type === 'doc.find_one_and_update' || type === 'doc.delete_many';
}

class DocStoreError extends Error {
  constructor(readonly code: DocErrorCode, message?: string) { super(message ?? code); }
}

function requireValue(valid: unknown, code: DocErrorCode = 'invalid_request'): asserts valid {
  if (!valid) throw new DocStoreError(code);
}

function isDocCollection(value: unknown): value is DocCollection {
  return value === 'sessions' || value === 'subagent_runs';
}

function validateSessionId(value: unknown): asserts value is string {
  requireValue(typeof value === 'string' && SESSION_ID.test(value), 'invalid_path');
}

function isSafeToolCallByte(byte: number, index: number): boolean {
  if ((byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a)) return true;
  if (byte === 0x5f || byte === 0x2d) return true; // _ -
  if (byte === 0x2e && index > 0) return true; // . allowed except leading dot
  return false;
}

/**
 * Bijective, path-traversal-proof encoding for `toolCallId` filenames.
 * Percent-encodes bytes outside `[A-Za-z0-9._-]` (plus leading `.` and Windows reserved prefixes),
 * always appending `.json`.
 */
export function encodeToolCallId(toolCallId: string): string {
  requireValue(typeof toolCallId === 'string' && toolCallId.length > 0 && !toolCallId.includes('\0'), 'invalid_path');
  const bytes = Buffer.from(toolCallId, 'utf8');
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (isSafeToolCallByte(b, i)) out += String.fromCharCode(b);
    else out += '%' + b.toString(16).toUpperCase().padStart(2, '0');
  }
  if (WINDOWS_RESERVED.test(out)) {
    out = '%' + bytes[0]!.toString(16).toUpperCase().padStart(2, '0') + out.slice(1);
  }
  const filename = `${out}.json`;
  requireValue(Buffer.byteLength(filename, 'utf8') <= MAX_FILENAME_BYTES && !TEMP_NAME.test(filename), 'invalid_path');
  return filename;
}

export function decodeToolCallId(filename: string): string {
  requireValue(filename.endsWith('.json') && filename.length > 5, 'invalid_path');
  const stem = filename.slice(0, -5);
  const bytes: number[] = [];
  for (let i = 0; i < stem.length; i++) {
    const ch = stem[i]!;
    if (ch === '%') {
      const hex = stem.slice(i + 1, i + 3);
      requireValue(/^[0-9A-Fa-f]{2}$/u.test(hex), 'invalid_path');
      bytes.push(parseInt(hex, 16));
      i += 2;
    } else {
      bytes.push(ch.charCodeAt(0));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

// ---------------------------------------------------------------------------
// Filesystem security helpers (mirroring ChatStore invariants)
// ---------------------------------------------------------------------------

function privateMode(info: { uid: number; mode: number }): boolean {
  return !process.getuid || (info.uid === process.getuid() && (info.mode & 0o077) === 0);
}

function allowedFile(info: { isFile(): boolean; nlink: number; uid: number; mode: number }): boolean {
  return info.isFile() && info.nlink === 1 && privateMode(info);
}

async function directory(path: string, create: boolean): Promise<string | undefined> {
  if (create) {
    try { await mkdir(path, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  const info = await inspect(path);
  if (!info) return undefined;
  requireValue(info.isDirectory() && privateMode(info), 'forbidden');
  return path;
}

interface FileStatMeta {
  mtimeMs: number;
  size: number;
  ino: number;
  dev: number;
}

async function readPrivateJson(path: string): Promise<{ doc: Record<string, unknown>; stat: FileStatMeta } | undefined> {
  const candidate = await inspect(path);
  if (!candidate) return undefined;
  requireValue(allowedFile(candidate), 'forbidden');
  const file = await open(path, constants.O_RDONLY | NOFOLLOW | NONBLOCK, 0o600);
  try {
    const info = await file.stat();
    requireValue(allowedFile(info) && candidate.dev === info.dev && candidate.ino === info.ino, 'forbidden');
    requireValue(await realpath(path) === path, 'forbidden');
    requireValue(info.size <= MAX_DOC_BYTES, 'limit_exceeded');
    const text = await file.readFile('utf8');
    let parsed: unknown;
    try { parsed = JSON.parse(text); }
    catch { throw new DocStoreError('unavailable'); }
    requireValue(jsonObject(parsed), 'unavailable');
    return { doc: parsed, stat: { mtimeMs: info.mtimeMs, size: info.size, ino: info.ino, dev: info.dev } };
  } finally {
    await file.close().catch(() => {});
  }
}

async function writePrivateJson(path: string, doc: Record<string, unknown>): Promise<FileStatMeta | undefined> {
  const payload = JSON.stringify(doc);
  requireValue(Buffer.byteLength(payload, 'utf8') <= MAX_DOC_BYTES, 'limit_exceeded');
  const parent = dirname(path);
  const parentInfo = await inspect(parent);
  requireValue(parentInfo !== undefined && parentInfo.isDirectory() && privateMode(parentInfo), 'forbidden');
  requireValue(await realpath(parent) === parent, 'forbidden');
  const candidate = await inspect(path);
  requireValue(!candidate || allowedFile(candidate), 'forbidden');
  const tmp = join(parent, `.nia-${randomUUID()}.tmp`);
  const file = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW | NONBLOCK, 0o600);
  let closed = false;
  try {
    const info = await file.stat();
    requireValue(allowedFile(info), 'forbidden');
    await file.writeFile(payload, 'utf8');
    await file.sync();
    await file.close();
    closed = true;
    await rename(tmp, path);
    const after = await inspect(path);
    return after ? { mtimeMs: after.mtimeMs, size: after.size, ino: after.ino, dev: after.dev } : undefined;
  } catch (error) {
    if (!closed) await file.close().catch(() => {});
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

async function deletePrivateFile(path: string): Promise<boolean> {
  const candidate = await inspect(path);
  if (!candidate) return false;
  requireValue(allowedFile(candidate), 'forbidden');
  requireValue(await realpath(path) === path, 'forbidden');
  try {
    await unlink(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Path, equality, comparison helpers
// ---------------------------------------------------------------------------

const FILTERED_POSITIONAL_RE = /^\$\[([a-z][a-zA-Z0-9]*)\]$/u;

function splitPath(path: string, allowPositional = false): string[] {
  requireValue(typeof path === 'string' && path.length > 0 && !path.startsWith('$'), 'invalid_request');
  const parts = path.split('.');
  requireValue(parts.length <= MAX_PATH_DEPTH, 'invalid_request');
  let positionalCount = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    requireValue(part.length > 0 && !DANGEROUS_KEYS.has(part), 'invalid_request');
    if (part === '$') {
      requireValue(allowPositional && i > 0 && ++positionalCount === 1, 'invalid_request');
    } else if (part === '$[]' || FILTERED_POSITIONAL_RE.test(part)) {
      requireValue(allowPositional && i > 0, 'invalid_request');
    } else {
      requireValue(!part.startsWith('$'), 'invalid_request');
    }
  }
  return parts;
}

function arrayIndex(part: string): number | undefined {
  const idx = Number(part);
  if (unsigned(idx) && String(idx) === part) return idx;
  return undefined;
}

function mongoEquals(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  return isDeepStrictEqual(a, b);
}

function sameTypeCompare(a: unknown, b: unknown): number | undefined {
  if (typeof a === 'number' && typeof b === 'number') return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === 'boolean' && typeof b === 'boolean') return a === b ? 0 : a ? 1 : -1;
  return undefined;
}

function typeRank(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === 'number') return 1;
  if (typeof value === 'string') return 2;
  if (Array.isArray(value)) return 4;
  if (typeof value === 'object') return 3;
  if (typeof value === 'boolean') return 5;
  return 6;
}

function sortCompareValues(a: unknown, b: unknown): number {
  const ra = typeRank(a);
  const rb = typeRank(b);
  if (ra !== rb) return ra - rb;
  if (ra === 0) return 0;
  const direct = sameTypeCompare(a, b);
  if (direct !== undefined) return direct;
  if (Array.isArray(a) && Array.isArray(b)) {
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i++) {
      const cmp = sortCompareValues(a[i], b[i]);
      if (cmp !== 0) return cmp;
    }
    return a.length - b.length;
  }
  const sa = JSON.stringify(a) ?? '';
  const sb = JSON.stringify(b) ?? '';
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function getDirectPathValue(doc: Record<string, unknown>, parts: string[]): { exists: boolean; value: unknown } {
  let cur: unknown = doc;
  for (const part of parts) {
    if (Array.isArray(cur)) {
      const idx = arrayIndex(part);
      if (idx === undefined || idx >= cur.length) return { exists: false, value: undefined };
      cur = cur[idx];
    } else if (jsonObject(cur) && Object.hasOwn(cur, part)) {
      cur = cur[part];
    } else {
      return { exists: false, value: undefined };
    }
  }
  return { exists: true, value: cur };
}

// ---------------------------------------------------------------------------
// MongoDB Filter Matching
// ---------------------------------------------------------------------------

const FIELD_OPERATORS = new Set([
  '$eq', '$ne', '$in', '$nin', '$gt', '$gte', '$lt', '$lte', '$exists', '$elemMatch', '$type', '$not',
]);
const LOGICAL_OPERATORS = new Set(['$and', '$or', '$nor']);
const VALID_BSON_TYPE_SPECS = new Set<string | number>([
  'double', 1, 'string', 2, 'object', 3, 'array', 4, 'bool', 8, 'null', 10, 'int', 16, 'long', 18, 'number',
]);

function matchesBsonType(value: unknown, spec: string | number): boolean {
  switch (spec) {
    case 'string':
    case 2:
      return typeof value === 'string';
    case 'double':
    case 1:
    case 'number':
      return typeof value === 'number' && !Number.isNaN(value);
    case 'int':
    case 16:
      return typeof value === 'number' && Number.isInteger(value) && value >= -2147483648 && value <= 2147483647;
    case 'long':
    case 18:
      return typeof value === 'number' && Number.isSafeInteger(value);
    case 'bool':
    case 8:
      return typeof value === 'boolean';
    case 'null':
    case 10:
      return value === null;
    case 'array':
    case 4:
      return Array.isArray(value);
    case 'object':
    case 3:
      return jsonObject(value);
    default:
      return false;
  }
}

function mongoBsonTypeName(value: unknown): string {
  if (value === undefined) return 'missing';
  if (value === null) return 'null';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= -2147483648 && value <= 2147483647 ? 'int' : 'double';
  }
  if (Array.isArray(value)) return 'array';
  return 'object';
}

function isOperatorObject(value: unknown): value is Record<string, unknown> {
  if (!jsonObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length === 0) return false;
  const hasDollar = keys.some(k => k.startsWith('$'));
  if (!hasDollar) return false;
  requireValue(keys.every(k => k.startsWith('$')), 'invalid_request');
  return true;
}

function isFieldOperatorObject(value: unknown): value is Record<string, unknown> {
  if (!jsonObject(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every(k => k.startsWith('$') && !LOGICAL_OPERATORS.has(k));
}

const MAX_FILTER_DEPTH = 16;

function validateFilter(filter: unknown, depth = 0): asserts filter is Record<string, unknown> {
  requireValue(depth <= MAX_FILTER_DEPTH, 'invalid_request');
  requireValue(jsonObject(filter), 'invalid_request');
  for (const [key, value] of Object.entries(filter)) {
    if (key.startsWith('$')) {
      requireValue(LOGICAL_OPERATORS.has(key) && Array.isArray(value) && value.length > 0, 'invalid_request');
      for (const sub of value) validateFilter(sub, depth + 1);
    } else {
      splitPath(key);
      if (isOperatorObject(value)) validateFieldOperators(value, depth + 1);
    }
  }
}

function validateFieldOperators(ops: Record<string, unknown>, depth = 0): void {
  requireValue(depth <= MAX_FILTER_DEPTH, 'invalid_request');
  for (const [op, arg] of Object.entries(ops)) {
    requireValue(FIELD_OPERATORS.has(op), 'invalid_request');
    if (op === '$in' || op === '$nin') requireValue(Array.isArray(arg), 'invalid_request');
    else if (op === '$exists') requireValue(typeof arg === 'boolean', 'invalid_request');
    else if (op === '$type') {
      if (Array.isArray(arg)) {
        requireValue(arg.length > 0 && arg.every(item => (typeof item === 'string' || typeof item === 'number') && VALID_BSON_TYPE_SPECS.has(item)), 'invalid_request');
      } else {
        requireValue((typeof arg === 'string' || typeof arg === 'number') && VALID_BSON_TYPE_SPECS.has(arg), 'invalid_request');
      }
    } else if (op === '$not') {
      requireValue(isFieldOperatorObject(arg), 'invalid_request');
      validateFieldOperators(arg, depth + 1);
    } else if (op === '$elemMatch') {
      requireValue(jsonObject(arg), 'invalid_request');
      if (isFieldOperatorObject(arg)) validateFieldOperators(arg, depth + 1);
      else validateFilter(arg, depth + 1);
    }
  }
}

interface PathCandidate {
  value: unknown;
  exists: boolean;
  arrayPath?: string;
  arrayIndex?: number;
}

function resolvePathCandidates(doc: Record<string, unknown>, parts: string[]): PathCandidate[] {
  let current: Array<{ value: unknown; exists: boolean; arrayPath?: string; arrayIndex?: number }> = [
    { value: doc, exists: true },
  ];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    const next: typeof current = [];
    for (const item of current) {
      if (!item.exists) {
        next.push(item);
        continue;
      }
      if (Array.isArray(item.value)) {
        const idx = arrayIndex(part);
        if (idx !== undefined) {
          if (idx < item.value.length) {
            next.push({ value: item.value[idx], exists: true, arrayPath: item.arrayPath, arrayIndex: item.arrayIndex });
          } else {
            next.push({ value: undefined, exists: false, arrayPath: item.arrayPath, arrayIndex: item.arrayIndex });
          }
        } else {
          const arrPath = parts.slice(0, i).join('.');
          let pushed = false;
          for (let elemIdx = 0; elemIdx < item.value.length; elemIdx++) {
            const el = item.value[elemIdx];
            if (jsonObject(el) && Object.hasOwn(el, part)) {
              next.push({
                value: el[part],
                exists: true,
                arrayPath: item.arrayPath ?? arrPath,
                arrayIndex: item.arrayIndex ?? elemIdx,
              });
              pushed = true;
            } else if (jsonObject(el)) {
              next.push({
                value: undefined,
                exists: false,
                arrayPath: item.arrayPath ?? arrPath,
                arrayIndex: item.arrayIndex ?? elemIdx,
              });
              pushed = true;
            }
          }
          if (!pushed) {
            next.push({ value: undefined, exists: false, arrayPath: item.arrayPath, arrayIndex: item.arrayIndex });
          }
        }
      } else if (jsonObject(item.value)) {
        if (Object.hasOwn(item.value, part)) {
          next.push({ value: item.value[part], exists: true, arrayPath: item.arrayPath, arrayIndex: item.arrayIndex });
        } else {
          next.push({ value: undefined, exists: false, arrayPath: item.arrayPath, arrayIndex: item.arrayIndex });
        }
      } else {
        next.push({ value: undefined, exists: false, arrayPath: item.arrayPath, arrayIndex: item.arrayIndex });
      }
    }
    current = next;
  }
  return current;
}

function recordPositional(positional: Map<string, number>, arrayPath?: string, arrayIndex?: number): void {
  if (arrayPath !== undefined && arrayIndex !== undefined && !positional.has(arrayPath)) {
    positional.set(arrayPath, arrayIndex);
  }
}

function matchSingleValuePredicate(
  candidates: PathCandidate[],
  fieldPath: string,
  predicate: (v: unknown, exists: boolean) => boolean,
  positional: Map<string, number>,
): boolean {
  for (const c of candidates) {
    if (predicate(c.value, c.exists)) {
      recordPositional(positional, c.arrayPath, c.arrayIndex);
      return true;
    }
    if (c.exists && Array.isArray(c.value)) {
      for (let i = 0; i < c.value.length; i++) {
        if (predicate(c.value[i], true)) {
          recordPositional(positional, c.arrayPath ?? fieldPath, c.arrayIndex ?? i);
          return true;
        }
      }
    }
  }
  return false;
}

function matchElemMatch(
  candidates: PathCandidate[],
  fieldPath: string,
  sub: Record<string, unknown>,
  positional: Map<string, number>,
): boolean {
  const opOnly = isFieldOperatorObject(sub);
  for (const c of candidates) {
    if (!c.exists || !Array.isArray(c.value)) continue;
    for (let i = 0; i < c.value.length; i++) {
      const el = c.value[i];
      let matched = false;
      if (opOnly) {
        matched = matchFieldOperators([{ value: el, exists: true }], fieldPath, sub, new Map());
      } else if (jsonObject(el)) {
        matched = matchFilter(el, sub).matched;
      }
      if (matched) {
        recordPositional(positional, c.arrayPath ?? fieldPath, c.arrayIndex ?? i);
        return true;
      }
    }
  }
  return false;
}

function matchFieldOperators(
  candidates: PathCandidate[],
  fieldPath: string,
  ops: Record<string, unknown>,
  positional: Map<string, number>,
): boolean {
  for (const [op, arg] of Object.entries(ops)) {
    switch (op) {
      case '$eq':
        if (!matchSingleValuePredicate(candidates, fieldPath, v => mongoEquals(v, arg), positional)) return false;
        break;
      case '$ne':
        if (matchSingleValuePredicate(candidates, fieldPath, v => mongoEquals(v, arg), new Map())) return false;
        break;
      case '$in': {
        const list = arg as unknown[];
        if (!matchSingleValuePredicate(candidates, fieldPath, v => list.some(item => mongoEquals(v, item)), positional)) return false;
        break;
      }
      case '$nin': {
        const list = arg as unknown[];
        if (matchSingleValuePredicate(candidates, fieldPath, v => list.some(item => mongoEquals(v, item)), new Map())) return false;
        break;
      }
      case '$gt':
        if (!matchSingleValuePredicate(candidates, fieldPath, (v, ex) => {
          if (!ex) return false;
          const cmp = sameTypeCompare(v, arg);
          return cmp !== undefined && cmp > 0;
        }, positional)) return false;
        break;
      case '$gte':
        if (!matchSingleValuePredicate(candidates, fieldPath, (v, ex) => {
          if (!ex) return false;
          const cmp = sameTypeCompare(v, arg);
          return cmp !== undefined && cmp >= 0;
        }, positional)) return false;
        break;
      case '$lt':
        if (!matchSingleValuePredicate(candidates, fieldPath, (v, ex) => {
          if (!ex) return false;
          const cmp = sameTypeCompare(v, arg);
          return cmp !== undefined && cmp < 0;
        }, positional)) return false;
        break;
      case '$lte':
        if (!matchSingleValuePredicate(candidates, fieldPath, (v, ex) => {
          if (!ex) return false;
          const cmp = sameTypeCompare(v, arg);
          return cmp !== undefined && cmp <= 0;
        }, positional)) return false;
        break;
      case '$exists': {
        const anyExists = candidates.some(c => c.exists);
        if (arg ? !anyExists : anyExists) return false;
        break;
      }
      case '$type': {
        const specs = Array.isArray(arg) ? (arg as Array<string | number>) : [arg as string | number];
        if (!matchSingleValuePredicate(candidates, fieldPath, (v, ex) => ex && specs.some(s => matchesBsonType(v, s)), positional)) {
          return false;
        }
        break;
      }
      case '$not':
        if (matchFieldOperators(candidates, fieldPath, arg as Record<string, unknown>, new Map())) return false;
        break;
      case '$elemMatch':
        if (!matchElemMatch(candidates, fieldPath, arg as Record<string, unknown>, positional)) return false;
        break;
      default:
        throw new DocStoreError('invalid_request');
    }
  }
  return true;
}

function matchFilter(doc: Record<string, unknown>, filter: Record<string, unknown>): { matched: boolean; positional: Map<string, number> } {
  const positional = new Map<string, number>();
  for (const [key, expected] of Object.entries(filter)) {
    if (key === '$and') {
      for (const sub of expected as Record<string, unknown>[]) {
        const res = matchFilter(doc, sub);
        if (!res.matched) return { matched: false, positional };
        for (const [k, v] of res.positional) if (!positional.has(k)) positional.set(k, v);
      }
    } else if (key === '$or') {
      let any = false;
      for (const sub of expected as Record<string, unknown>[]) {
        const res = matchFilter(doc, sub);
        if (res.matched) {
          for (const [k, v] of res.positional) if (!positional.has(k)) positional.set(k, v);
          any = true;
          break;
        }
      }
      if (!any) return { matched: false, positional };
    } else if (key === '$nor') {
      for (const sub of expected as Record<string, unknown>[]) {
        if (matchFilter(doc, sub).matched) return { matched: false, positional };
      }
    } else {
      const parts = splitPath(key);
      const candidates = resolvePathCandidates(doc, parts);
      if (isOperatorObject(expected)) {
        if (!matchFieldOperators(candidates, key, expected, positional)) return { matched: false, positional };
      } else {
        if (!matchSingleValuePredicate(candidates, key, v => mongoEquals(v, expected), positional)) {
          return { matched: false, positional };
        }
      }
    }
  }
  return { matched: true, positional };
}

/** Extract direct top-level (or `$and` / `$or`) equality / `$in` predicates on `toolCallId` for targeted file reads. */
function extractDirectToolCallIds(filter: Record<string, unknown>): string[] | undefined {
  let allowed: Set<string> | undefined;
  const intersect = (candidates: Iterable<string>): void => {
    if (allowed === undefined) {
      allowed = new Set(candidates);
    } else {
      const next = new Set<string>();
      for (const id of candidates) {
        if (allowed.has(id)) next.add(id);
      }
      allowed = next;
    }
  };
  const visit = (node: Record<string, unknown>): void => {
    for (const [key, value] of Object.entries(node)) {
      if (key === '$and' && Array.isArray(value)) {
        for (const sub of value) if (jsonObject(sub)) visit(sub);
      } else if (key === '$or' && Array.isArray(value) && value.length > 0) {
        const union = new Set<string>();
        let allConstrained = true;
        for (const sub of value) {
          if (!jsonObject(sub)) { allConstrained = false; break; }
          const subIds = extractDirectToolCallIds(sub);
          if (subIds === undefined) { allConstrained = false; break; }
          for (const id of subIds) union.add(id);
        }
        if (allConstrained) intersect(union);
      } else if (key === 'toolCallId') {
        if (typeof value === 'string') {
          intersect([value]);
        } else if (jsonObject(value)) {
          if (typeof value.$eq === 'string') {
            intersect([value.$eq]);
          }
          if (Array.isArray(value.$in) && value.$in.every((v): v is string => typeof v === 'string')) {
            intersect(value.$in);
          }
        }
      }
    }
  };
  visit(filter);
  return allowed === undefined ? undefined : [...allowed];
}

// ---------------------------------------------------------------------------
// MongoDB Update Execution & Upsert Synthesis
// ---------------------------------------------------------------------------

const UPDATE_OPERATORS = new Set(['$set', '$unset', '$setOnInsert', '$push', '$pull', '$pullAll', '$addToSet', '$inc']);

function validateUpdate(update: unknown): asserts update is Record<string, unknown> {
  requireValue(jsonObject(update), 'invalid_request');
  const keys = Object.keys(update);
  requireValue(keys.length > 0, 'invalid_request');
  for (const op of keys) {
    requireValue(UPDATE_OPERATORS.has(op), 'invalid_request');
    const body = update[op];
    requireValue(jsonObject(body), 'invalid_request');
    for (const [path, val] of Object.entries(body)) {
      splitPath(path, true);
      if (op === '$inc') {
        requireValue(typeof val === 'number' && Number.isFinite(val), 'invalid_request');
      } else if (op === '$pullAll') {
        requireValue(Array.isArray(val), 'invalid_request');
      } else if (op === '$push' && isOperatorObject(val)) {
        for (const mod of Object.keys(val)) requireValue(mod === '$each' || mod === '$slice' || mod === '$position', 'invalid_request');
        requireValue(Array.isArray(val.$each), 'invalid_request');
        if (val.$slice !== undefined) requireValue(typeof val.$slice === 'number' && Number.isSafeInteger(val.$slice), 'invalid_request');
        if (val.$position !== undefined) requireValue(typeof val.$position === 'number' && Number.isSafeInteger(val.$position), 'invalid_request');
      } else if (op === '$addToSet' && isOperatorObject(val)) {
        for (const mod of Object.keys(val)) requireValue(mod === '$each', 'invalid_request');
        requireValue(Array.isArray(val.$each), 'invalid_request');
      } else if (op === '$pull' && jsonObject(val)) {
        if (isFieldOperatorObject(val)) validateFieldOperators(val);
        else validateFilter(val);
      }
    }
  }
}

type ArrayFilterMap = ReadonlyMap<string, Record<string, unknown>>;

const ARRAY_FILTER_ID_RE = /^[a-z][a-zA-Z0-9]*$/u;

function collectFilterTopIdentifiers(filter: Record<string, unknown>, ids: Set<string>): void {
  for (const [key, value] of Object.entries(filter)) {
    if (LOGICAL_OPERATORS.has(key) && Array.isArray(value)) {
      for (const sub of value) if (jsonObject(sub)) collectFilterTopIdentifiers(sub, ids);
    } else if (!key.startsWith('$')) {
      const root = key.split('.')[0]!;
      requireValue(ARRAY_FILTER_ID_RE.test(root) && !DANGEROUS_KEYS.has(root), 'invalid_request');
      ids.add(root);
    }
  }
}

function collectUpdateFilterIds(update: Record<string, unknown>): Set<string> {
  const used = new Set<string>();
  for (const body of Object.values(update)) {
    if (!jsonObject(body)) continue;
    for (const path of Object.keys(body)) {
      for (const part of path.split('.')) {
        const match = FILTERED_POSITIONAL_RE.exec(part);
        if (match) used.add(match[1]!);
      }
    }
  }
  return used;
}

function parseArrayFilters(raw: unknown, update: Record<string, unknown>): ArrayFilterMap | undefined {
  const usedIds = collectUpdateFilterIds(update);
  if (raw === undefined) {
    requireValue(usedIds.size === 0, 'invalid_request');
    return undefined;
  }
  requireValue(Array.isArray(raw), 'invalid_request');
  const map = new Map<string, Record<string, unknown>>();
  for (const entry of raw) {
    validateFilter(entry);
    const ids = new Set<string>();
    collectFilterTopIdentifiers(entry, ids);
    requireValue(ids.size === 1, 'invalid_request');
    const id = [...ids][0]!;
    requireValue(!map.has(id), 'invalid_request');
    map.set(id, entry);
  }
  for (const id of usedIds) requireValue(map.has(id), 'invalid_request');
  for (const id of map.keys()) requireValue(usedIds.has(id), 'invalid_request');
  return map.size ? map : undefined;
}

function resolvePositionalParts(path: string, positional: Map<string, number>): string[] {
  const parts = splitPath(path, true);
  const idx = parts.indexOf('$');
  if (idx === -1) return parts;
  const arrayPath = parts.slice(0, idx).join('.');
  const matchedIndex = positional.get(arrayPath);
  requireValue(matchedIndex !== undefined, 'invalid_request');
  parts[idx] = String(matchedIndex);
  return parts;
}

function expandUpdatePaths(
  doc: Record<string, unknown>,
  path: string,
  positional: Map<string, number>,
  arrayFilters?: ArrayFilterMap,
  alloc?: UpdateAllocState,
): string[][] {
  const resolved = resolvePositionalParts(path, positional);
  const hasDynamic = resolved.some(part => part === '$[]' || FILTERED_POSITIONAL_RE.test(part));
  if (!hasDynamic) return [resolved];

  const results: string[][] = [];
  const walk = (cur: unknown, idx: number, prefix: string[]): void => {
    for (let i = idx; i < resolved.length; i++) {
      const part = resolved[i]!;
      if (part === '$[]' || FILTERED_POSITIONAL_RE.test(part)) {
        if (cur === undefined) return;
        requireValue(Array.isArray(cur), 'invalid_request');
        const filterId = part === '$[]' ? undefined : FILTERED_POSITIONAL_RE.exec(part)![1]!;
        const elemFilter = filterId !== undefined ? arrayFilters?.get(filterId) : undefined;
        if (filterId !== undefined) requireValue(elemFilter !== undefined, 'invalid_request');
        for (let elemIdx = 0; elemIdx < cur.length; elemIdx++) {
          const el = cur[elemIdx];
          if (filterId !== undefined && !matchFilter({ [filterId]: el }, elemFilter!).matched) continue;
          const nextPrefix = [...prefix, String(elemIdx)];
          if (i === resolved.length - 1) results.push(nextPrefix);
          else walk(el, i + 1, nextPrefix);
        }
        return;
      }
      prefix = [...prefix, part];
      if (i === resolved.length - 1) {
        results.push(prefix);
        return;
      }
      if (Array.isArray(cur)) {
        const arrIdx = arrayIndex(part);
        cur = arrIdx !== undefined && arrIdx < cur.length ? cur[arrIdx] : undefined;
      } else if (jsonObject(cur) && Object.hasOwn(cur, part)) {
        cur = cur[part];
      } else {
        cur = undefined;
      }
    }
  };
  walk(doc, 0, []);
  if (alloc && results.length > 1) alloc.allocated = true;
  return results;
}

interface UpdateAllocState {
  allocated: boolean;
}

function padArrayToIndex(arr: unknown[], idx: number, inclusive: boolean, alloc?: UpdateAllocState): void {
  const targetLength = inclusive ? idx + 1 : idx;
  if (targetLength <= arr.length) return;
  requireValue(idx <= MAX_ARRAY_INDEX, 'limit_exceeded');
  if (alloc) alloc.allocated = true;
  while (arr.length < targetLength) arr.push(null);
}

function ensureParentContainer(
  doc: Record<string, unknown>,
  parts: string[],
  alloc?: UpdateAllocState,
): { parent: Record<string, unknown> | unknown[]; last: string } {
  let cur: unknown = doc;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]!;
    if (Array.isArray(cur)) {
      const idx = arrayIndex(part);
      requireValue(idx !== undefined, 'invalid_request');
      padArrayToIndex(cur, idx, true, alloc);
      if (cur[idx] === undefined || cur[idx] === null) {
        cur[idx] = {};
        if (alloc) alloc.allocated = true;
      }
      cur = cur[idx];
    } else if (jsonObject(cur)) {
      if (!Object.hasOwn(cur, part) || cur[part] === undefined) {
        cur[part] = {};
        if (alloc) alloc.allocated = true;
      }
      cur = cur[part];
    } else {
      throw new DocStoreError('invalid_request');
    }
  }
  requireValue(jsonObject(cur) || Array.isArray(cur), 'invalid_request');
  return { parent: cur, last: parts[parts.length - 1]! };
}

function findParentContainer(doc: Record<string, unknown>, parts: string[]): { parent: Record<string, unknown> | unknown[]; last: string } | undefined {
  let cur: unknown = doc;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]!;
    if (Array.isArray(cur)) {
      const idx = arrayIndex(part);
      if (idx === undefined || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else if (jsonObject(cur) && Object.hasOwn(cur, part)) {
      cur = cur[part];
    } else {
      return undefined;
    }
  }
  if (!jsonObject(cur) && !Array.isArray(cur)) return undefined;
  return { parent: cur, last: parts[parts.length - 1]! };
}

function setAtPath(doc: Record<string, unknown>, parts: string[], value: unknown, alloc?: UpdateAllocState): void {
  const { parent, last } = ensureParentContainer(doc, parts, alloc);
  if (Array.isArray(parent)) {
    const idx = arrayIndex(last);
    requireValue(idx !== undefined, 'invalid_request');
    padArrayToIndex(parent, idx, false, alloc);
    parent[idx] = structuredClone(value);
  } else {
    parent[last] = structuredClone(value);
  }
}

function unsetAtPath(doc: Record<string, unknown>, parts: string[]): void {
  const found = findParentContainer(doc, parts);
  if (!found) return;
  const { parent, last } = found;
  if (Array.isArray(parent)) {
    const idx = arrayIndex(last);
    if (idx !== undefined && idx < parent.length) parent[idx] = null;
  } else if (Object.hasOwn(parent, last)) {
    delete parent[last];
  }
}

function getOrInitArray(doc: Record<string, unknown>, parts: string[], alloc?: UpdateAllocState): unknown[] {
  const { parent, last } = ensureParentContainer(doc, parts, alloc);
  if (Array.isArray(parent)) {
    const idx = arrayIndex(last);
    requireValue(idx !== undefined, 'invalid_request');
    padArrayToIndex(parent, idx, true, alloc);
    if (parent[idx] === null || parent[idx] === undefined) {
      parent[idx] = [];
      if (alloc) alloc.allocated = true;
    }
    requireValue(Array.isArray(parent[idx]), 'invalid_request');
    return parent[idx] as unknown[];
  }
  if (!Object.hasOwn(parent, last) || parent[last] === undefined) {
    parent[last] = [];
    if (alloc) alloc.allocated = true;
  }
  if (!Array.isArray(parent[last])) {
    const actualType = mongoBsonTypeName(parent[last]);
    throw new DocStoreError('invalid_request', `The field '${last}' must be an array but is of type ${actualType} in document`);
  }
  return parent[last] as unknown[];
}

function synthesizeBaseFromFilter(filter: Record<string, unknown>): Record<string, unknown> {
  const base: Record<string, unknown> = {};
  const visit = (node: Record<string, unknown>): void => {
    for (const [key, value] of Object.entries(node)) {
      if (key === '$and' && Array.isArray(value)) {
        for (const sub of value) if (jsonObject(sub)) visit(sub);
      } else if (key.startsWith('$')) {
        continue;
      } else if (isOperatorObject(value)) {
        if (Object.keys(value).length === 1 && Object.hasOwn(value, '$eq')) {
          setAtPath(base, splitPath(key), value.$eq);
        }
      } else {
        setAtPath(base, splitPath(key), value);
      }
    }
  };
  visit(filter);
  return base;
}

function applyUpdate(
  doc: Record<string, unknown>,
  update: Record<string, unknown>,
  positional: Map<string, number>,
  isInsert: boolean,
  alloc?: UpdateAllocState,
  arrayFilters?: ArrayFilterMap,
): Record<string, unknown> {
  const next = structuredClone(doc);
  const originalId = Object.hasOwn(doc, '_id') ? doc._id : undefined;

  if (isInsert && jsonObject(update.$setOnInsert)) {
    for (const [path, value] of Object.entries(update.$setOnInsert)) {
      for (const parts of expandUpdatePaths(next, path, positional, arrayFilters, alloc)) {
        setAtPath(next, parts, value, alloc);
      }
    }
  }
  if (jsonObject(update.$set)) {
    for (const [path, value] of Object.entries(update.$set)) {
      for (const parts of expandUpdatePaths(next, path, positional, arrayFilters, alloc)) {
        setAtPath(next, parts, value, alloc);
      }
    }
  }
  if (jsonObject(update.$unset)) {
    for (const path of Object.keys(update.$unset)) {
      for (const parts of expandUpdatePaths(next, path, positional, arrayFilters)) {
        unsetAtPath(next, parts);
      }
    }
  }
  if (jsonObject(update.$inc)) {
    for (const [path, delta] of Object.entries(update.$inc)) {
      for (const parts of expandUpdatePaths(next, path, positional, arrayFilters, alloc)) {
        const { parent, last } = ensureParentContainer(next, parts, alloc);
        const current = Array.isArray(parent)
          ? (() => { const idx = arrayIndex(last); requireValue(idx !== undefined, 'invalid_request'); return parent[idx]; })()
          : (Object.hasOwn(parent, last) ? parent[last] : undefined);
        if (current !== undefined) requireValue(typeof current === 'number' && Number.isFinite(current), 'invalid_request');
        const updated = (current ?? 0) + (delta as number);
        requireValue(Number.isFinite(updated), 'invalid_request');
        setAtPath(next, parts, updated, alloc);
      }
    }
  }
  if (jsonObject(update.$push)) {
    for (const [path, spec] of Object.entries(update.$push)) {
      for (const parts of expandUpdatePaths(next, path, positional, arrayFilters, alloc)) {
        const arr = getOrInitArray(next, parts, alloc);
        if (isOperatorObject(spec)) {
          const items = (spec.$each as unknown[]).map(item => structuredClone(item));
          if (spec.$position !== undefined) {
            const pos = spec.$position as number;
            const insertAt = pos >= 0 ? Math.min(pos, arr.length) : Math.max(0, arr.length + pos);
            const tail = arr.slice(insertAt);
            arr.length = insertAt;
            for (const item of items) arr.push(item);
            for (const item of tail) arr.push(item);
          } else {
            for (const item of items) arr.push(item);
          }
          if (spec.$slice !== undefined) {
            const slice = spec.$slice as number;
            if (slice === 0) arr.length = 0;
            else if (slice > 0) arr.splice(slice);
            else if (arr.length > -slice) arr.splice(0, arr.length + slice);
          }
        } else {
          arr.push(structuredClone(spec));
        }
      }
    }
  }
  if (jsonObject(update.$addToSet)) {
    for (const [path, spec] of Object.entries(update.$addToSet)) {
      for (const parts of expandUpdatePaths(next, path, positional, arrayFilters, alloc)) {
        const arr = getOrInitArray(next, parts, alloc);
        const items = isOperatorObject(spec) ? (spec.$each as unknown[]) : [spec];
        for (const item of items) {
          if (!arr.some(existing => mongoEquals(existing, item))) arr.push(structuredClone(item));
        }
      }
    }
  }
  if (jsonObject(update.$pull)) {
    for (const [path, condition] of Object.entries(update.$pull)) {
      for (const parts of expandUpdatePaths(next, path, positional, arrayFilters)) {
        const found = findParentContainer(next, parts);
        if (!found) continue;
        const { parent, last } = found;
        const existing = Array.isArray(parent)
          ? (() => { const idx = arrayIndex(last); return idx !== undefined ? parent[idx] : undefined; })()
          : (Object.hasOwn(parent, last) ? parent[last] : undefined);
        if (existing === undefined) continue;
        requireValue(Array.isArray(existing), 'invalid_request');
        const isOpCond = isFieldOperatorObject(condition);
        const isDocCond = !isOpCond && jsonObject(condition);
        const filtered = existing.filter(el => {
          if (isOpCond) return !matchFieldOperators([{ value: el, exists: true }], path, condition, new Map());
          if (isDocCond) return !(jsonObject(el) && matchFilter(el, condition).matched);
          return !mongoEquals(el, condition);
        });
        if (Array.isArray(parent)) parent[arrayIndex(last)!] = filtered;
        else parent[last] = filtered;
      }
    }
  }
  if (jsonObject(update.$pullAll)) {
    for (const [path, values] of Object.entries(update.$pullAll)) {
      for (const parts of expandUpdatePaths(next, path, positional, arrayFilters)) {
        const found = findParentContainer(next, parts);
        if (!found) continue;
        const { parent, last } = found;
        const existing = Array.isArray(parent)
          ? (() => { const idx = arrayIndex(last); return idx !== undefined ? parent[idx] : undefined; })()
          : (Object.hasOwn(parent, last) ? parent[last] : undefined);
        if (existing === undefined) continue;
        requireValue(Array.isArray(existing), 'invalid_request');
        const list = values as unknown[];
        const filtered = existing.filter(el => !list.some(v => mongoEquals(el, v)));
        if (Array.isArray(parent)) parent[arrayIndex(last)!] = filtered;
        else parent[last] = filtered;
      }
    }
  }

  if (!isInsert && originalId !== undefined) {
    requireValue(Object.hasOwn(next, '_id') && mongoEquals(next._id, originalId), 'invalid_request');
  }
  return next;
}

// ---------------------------------------------------------------------------
// MongoDB Projection & Sort
// ---------------------------------------------------------------------------

type SliceSpec = number | [number, number];

const MAX_PROJ_EXPR_DEPTH = 16;
const MAX_REGEX_LENGTH = 1024;
const PROJ_VAR_NAME_RE = /^[a-z][a-zA-Z0-9_]*$/u;
const PROJ_EXPR_OPS = new Set([
  '$cond', '$isArray', '$size', '$filter', '$map', '$arrayElemAt',
  '$and', '$or', '$not', '$eq', '$ne', '$gt', '$gte', '$lt', '$lte',
  '$type', '$regexMatch', '$literal',
]);

function mongoTruthy(value: unknown): boolean {
  return !(value === false || value === null || value === undefined || value === 0 || (typeof value === 'number' && Number.isNaN(value)));
}

function mongoExprEquals(a: unknown, b: unknown): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (a === b) return true;
  if (a === null || b === null) return false;
  return isDeepStrictEqual(a, b);
}

function exprCompareValues(a: unknown, b: unknown): number {
  if (a === undefined && b === undefined) return 0;
  if (a === undefined) return -1;
  if (b === undefined) return 1;
  return sortCompareValues(a, b);
}

function resolveExprPath(root: unknown, parts: string[]): unknown {
  let cur: unknown = root;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur)) {
      const rest = parts.slice(i);
      const mapped: unknown[] = [];
      for (const el of cur) {
        const sub = resolveExprPath(el, rest);
        if (sub !== undefined) mapped.push(sub);
      }
      return mapped;
    }
    if (jsonObject(cur) && Object.hasOwn(cur, part)) {
      cur = cur[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

const compiledRegexCache = new WeakMap<object, RegExp>();

function compileRegexMatch(regex: unknown, options: unknown): RegExp {
  requireValue(typeof regex === 'string' && regex.length <= MAX_REGEX_LENGTH, 'invalid_request');
  let flags = '';
  if (options !== undefined) {
    requireValue(typeof options === 'string' && /^[ims]*$/u.test(options), 'invalid_request');
    flags = options;
  }
  try {
    return new RegExp(regex, flags);
  } catch {
    throw new DocStoreError('invalid_request');
  }
}

function validateProjExpr(expr: unknown, depth = 0): void {
  requireValue(depth <= MAX_PROJ_EXPR_DEPTH, 'invalid_request');
  if (typeof expr === 'string') {
    if (expr.startsWith('$$')) {
      const rest = expr.slice(2);
      requireValue(rest.length > 0, 'invalid_request');
      const parts = rest.split('.');
      requireValue(parts.length <= MAX_PATH_DEPTH, 'invalid_request');
      const varName = parts[0]!;
      requireValue(
        varName === 'ROOT' || varName === 'CURRENT' || (PROJ_VAR_NAME_RE.test(varName) && !DANGEROUS_KEYS.has(varName)),
        'invalid_request',
      );
      for (let i = 1; i < parts.length; i++) {
        const part = parts[i]!;
        requireValue(part.length > 0 && !part.startsWith('$') && !DANGEROUS_KEYS.has(part), 'invalid_request');
      }
    } else if (expr.startsWith('$')) {
      splitPath(expr.slice(1));
    }
    return;
  }
  if (Array.isArray(expr)) {
    for (const item of expr) validateProjExpr(item, depth + 1);
    return;
  }
  if (!jsonObject(expr)) return;
  if (!isOperatorObject(expr)) {
    for (const [k, v] of Object.entries(expr)) {
      requireValue(!DANGEROUS_KEYS.has(k), 'invalid_request');
      validateProjExpr(v, depth + 1);
    }
    return;
  }
  const opKeys = Object.keys(expr);
  requireValue(opKeys.length === 1, 'invalid_request');
  const op = opKeys[0]!;
  requireValue(PROJ_EXPR_OPS.has(op), 'invalid_request');
  const arg = expr[op];
  switch (op) {
    case '$literal':
      return;
    case '$isArray':
    case '$size':
    case '$type':
    case '$not':
      if (Array.isArray(arg)) {
        requireValue(arg.length === 1, 'invalid_request');
        validateProjExpr(arg[0], depth + 1);
      } else {
        validateProjExpr(arg, depth + 1);
      }
      return;
    case '$cond':
      if (Array.isArray(arg)) {
        requireValue(arg.length === 3, 'invalid_request');
        for (const item of arg) validateProjExpr(item, depth + 1);
      } else {
        requireValue(jsonObject(arg) && Object.hasOwn(arg, 'if') && Object.hasOwn(arg, 'then') && Object.hasOwn(arg, 'else'), 'invalid_request');
        requireValue(Object.keys(arg).every(k => k === 'if' || k === 'then' || k === 'else'), 'invalid_request');
        validateProjExpr(arg.if, depth + 1);
        validateProjExpr(arg.then, depth + 1);
        validateProjExpr(arg.else, depth + 1);
      }
      return;
    case '$and':
    case '$or':
      requireValue(Array.isArray(arg), 'invalid_request');
      for (const item of arg) validateProjExpr(item, depth + 1);
      return;
    case '$eq':
    case '$ne':
    case '$gt':
    case '$gte':
    case '$lt':
    case '$lte':
    case '$arrayElemAt':
      requireValue(Array.isArray(arg) && arg.length === 2, 'invalid_request');
      validateProjExpr(arg[0], depth + 1);
      validateProjExpr(arg[1], depth + 1);
      return;
    case '$filter':
      requireValue(jsonObject(arg) && Object.hasOwn(arg, 'input') && Object.hasOwn(arg, 'cond'), 'invalid_request');
      requireValue(Object.keys(arg).every(k => k === 'input' || k === 'cond' || k === 'as' || k === 'limit'), 'invalid_request');
      if (arg.as !== undefined) {
        requireValue(typeof arg.as === 'string' && PROJ_VAR_NAME_RE.test(arg.as) && !DANGEROUS_KEYS.has(arg.as), 'invalid_request');
      }
      validateProjExpr(arg.input, depth + 1);
      validateProjExpr(arg.cond, depth + 1);
      if (arg.limit !== undefined) validateProjExpr(arg.limit, depth + 1);
      return;
    case '$map':
      requireValue(jsonObject(arg) && Object.hasOwn(arg, 'input') && Object.hasOwn(arg, 'in'), 'invalid_request');
      requireValue(Object.keys(arg).every(k => k === 'input' || k === 'in' || k === 'as'), 'invalid_request');
      if (arg.as !== undefined) {
        requireValue(typeof arg.as === 'string' && PROJ_VAR_NAME_RE.test(arg.as) && !DANGEROUS_KEYS.has(arg.as), 'invalid_request');
      }
      validateProjExpr(arg.input, depth + 1);
      validateProjExpr(arg.in, depth + 1);
      return;
    case '$regexMatch':
      requireValue(jsonObject(arg) && Object.hasOwn(arg, 'input') && Object.hasOwn(arg, 'regex'), 'invalid_request');
      requireValue(Object.keys(arg).every(k => k === 'input' || k === 'regex' || k === 'options'), 'invalid_request');
      validateProjExpr(arg.input, depth + 1);
      compiledRegexCache.set(arg, compileRegexMatch(arg.regex, arg.options));
      return;
  }
}

function evalProjExpr(expr: unknown, rootDoc: Record<string, unknown>, vars: ReadonlyMap<string, unknown>): unknown {
  if (typeof expr === 'string') {
    if (expr.startsWith('$$')) {
      const parts = expr.slice(2).split('.');
      const varName = parts[0]!;
      const base = varName === 'ROOT' || varName === 'CURRENT' ? rootDoc : vars.get(varName);
      return parts.length === 1 ? base : resolveExprPath(base, parts.slice(1));
    }
    if (expr.startsWith('$')) {
      return resolveExprPath(rootDoc, expr.slice(1).split('.'));
    }
    return expr;
  }
  if (Array.isArray(expr)) {
    return expr.map(item => evalProjExpr(item, rootDoc, vars));
  }
  if (!jsonObject(expr)) return expr;
  if (!isOperatorObject(expr)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(expr)) {
      const val = evalProjExpr(v, rootDoc, vars);
      if (val !== undefined) out[k] = val;
    }
    return out;
  }
  const op = Object.keys(expr)[0]!;
  const arg = expr[op];
  switch (op) {
    case '$literal':
      return structuredClone(arg);
    case '$isArray': {
      const target = Array.isArray(arg) ? arg[0] : arg;
      return Array.isArray(evalProjExpr(target, rootDoc, vars));
    }
    case '$size': {
      const target = Array.isArray(arg) ? arg[0] : arg;
      const val = evalProjExpr(target, rootDoc, vars);
      requireValue(Array.isArray(val), 'invalid_request');
      return val.length;
    }
    case '$type': {
      const target = Array.isArray(arg) ? arg[0] : arg;
      return mongoBsonTypeName(evalProjExpr(target, rootDoc, vars));
    }
    case '$not': {
      const target = Array.isArray(arg) ? arg[0] : arg;
      return !mongoTruthy(evalProjExpr(target, rootDoc, vars));
    }
    case '$cond': {
      const [ifExpr, thenExpr, elseExpr] = Array.isArray(arg)
        ? (arg as [unknown, unknown, unknown])
        : [(arg as Record<string, unknown>).if, (arg as Record<string, unknown>).then, (arg as Record<string, unknown>).else];
      return mongoTruthy(evalProjExpr(ifExpr, rootDoc, vars))
        ? evalProjExpr(thenExpr, rootDoc, vars)
        : evalProjExpr(elseExpr, rootDoc, vars);
    }
    case '$and': {
      for (const item of arg as unknown[]) {
        if (!mongoTruthy(evalProjExpr(item, rootDoc, vars))) return false;
      }
      return true;
    }
    case '$or': {
      for (const item of arg as unknown[]) {
        if (mongoTruthy(evalProjExpr(item, rootDoc, vars))) return true;
      }
      return false;
    }
    case '$eq': {
      const [a, b] = arg as [unknown, unknown];
      return mongoExprEquals(evalProjExpr(a, rootDoc, vars), evalProjExpr(b, rootDoc, vars));
    }
    case '$ne': {
      const [a, b] = arg as [unknown, unknown];
      return !mongoExprEquals(evalProjExpr(a, rootDoc, vars), evalProjExpr(b, rootDoc, vars));
    }
    case '$gt': {
      const [a, b] = arg as [unknown, unknown];
      return exprCompareValues(evalProjExpr(a, rootDoc, vars), evalProjExpr(b, rootDoc, vars)) > 0;
    }
    case '$gte': {
      const [a, b] = arg as [unknown, unknown];
      return exprCompareValues(evalProjExpr(a, rootDoc, vars), evalProjExpr(b, rootDoc, vars)) >= 0;
    }
    case '$lt': {
      const [a, b] = arg as [unknown, unknown];
      return exprCompareValues(evalProjExpr(a, rootDoc, vars), evalProjExpr(b, rootDoc, vars)) < 0;
    }
    case '$lte': {
      const [a, b] = arg as [unknown, unknown];
      return exprCompareValues(evalProjExpr(a, rootDoc, vars), evalProjExpr(b, rootDoc, vars)) <= 0;
    }
    case '$filter': {
      const spec = arg as { input: unknown; as?: string; cond: unknown; limit?: unknown };
      const input = evalProjExpr(spec.input, rootDoc, vars);
      if (input === null || input === undefined) return null;
      requireValue(Array.isArray(input), 'invalid_request');
      let limit: number | undefined;
      if (spec.limit !== undefined) {
        const rawLimit = evalProjExpr(spec.limit, rootDoc, vars);
        requireValue(typeof rawLimit === 'number' && Number.isSafeInteger(rawLimit) && rawLimit > 0, 'invalid_request');
        limit = rawLimit;
      }
      const varName = spec.as ?? 'this';
      const childVars = new Map(vars);
      const out: unknown[] = [];
      for (const el of input) {
        childVars.set(varName, el);
        if (mongoTruthy(evalProjExpr(spec.cond, rootDoc, childVars))) {
          out.push(el);
          if (limit !== undefined && out.length >= limit) break;
        }
      }
      return out;
    }
    case '$map': {
      const spec = arg as { input: unknown; as?: string; in: unknown };
      const input = evalProjExpr(spec.input, rootDoc, vars);
      if (input === null || input === undefined) return null;
      requireValue(Array.isArray(input), 'invalid_request');
      const varName = spec.as ?? 'this';
      const childVars = new Map(vars);
      const out: unknown[] = [];
      for (const el of input) {
        childVars.set(varName, el);
        const mapped = evalProjExpr(spec.in, rootDoc, childVars);
        out.push(mapped === undefined ? null : mapped);
      }
      return out;
    }
    case '$arrayElemAt': {
      const [arrExpr, idxExpr] = arg as [unknown, unknown];
      const arr = evalProjExpr(arrExpr, rootDoc, vars);
      const idx = evalProjExpr(idxExpr, rootDoc, vars);
      if (arr === null || arr === undefined || idx === null || idx === undefined) return null;
      requireValue(Array.isArray(arr) && typeof idx === 'number' && Number.isSafeInteger(idx), 'invalid_request');
      const pos = idx < 0 ? arr.length + idx : idx;
      if (pos < 0 || pos >= arr.length) return undefined;
      return arr[pos];
    }
    case '$regexMatch': {
      const spec = arg as { input: unknown; regex: string; options?: string };
      const input = evalProjExpr(spec.input, rootDoc, vars);
      if (input === null || input === undefined) return false;
      requireValue(typeof input === 'string', 'invalid_request');
      const re = compiledRegexCache.get(spec) ?? compileRegexMatch(spec.regex, spec.options);
      return re.test(input);
    }
    default:
      throw new DocStoreError('invalid_request');
  }
}

interface ParsedProjection {
  mode: 'include' | 'exclude';
  includeId: boolean;
  includes: string[][];
  excludes: string[][];
  slices: Array<{ parts: string[]; spec: SliceSpec }>;
  elemMatches: Array<{ parts: string[]; filter: Record<string, unknown> }>;
  computed: Array<{ parts: string[]; expr: unknown }>;
}

function parseSliceSpec(value: unknown): SliceSpec {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (Array.isArray(value) && value.length === 2
    && typeof value[0] === 'number' && Number.isSafeInteger(value[0])
    && typeof value[1] === 'number' && Number.isSafeInteger(value[1]) && value[1] >= 0) {
    return [value[0], value[1]];
  }
  throw new DocStoreError('invalid_request');
}

function parseProjection(projection: unknown): ParsedProjection | undefined {
  if (projection === undefined) return undefined;
  requireValue(jsonObject(projection), 'invalid_request');
  const entries = Object.entries(projection);
  if (entries.length === 0) return undefined;

  let idSetting: boolean | undefined;
  const includes: string[][] = [];
  const excludes: string[][] = [];
  const slices: Array<{ parts: string[]; spec: SliceSpec }> = [];
  const elemMatches: Array<{ parts: string[]; filter: Record<string, unknown> }> = [];
  const computed: Array<{ parts: string[]; expr: unknown }> = [];

  for (const [key, value] of entries) {
    const parts = splitPath(key);
    if (key === '_id') {
      if (value === 1 || value === true) idSetting = true;
      else if (value === 0 || value === false) idSetting = false;
      else throw new DocStoreError('invalid_request');
      continue;
    }
    if (value === 1 || value === true) {
      includes.push(parts);
    } else if (value === 0 || value === false) {
      excludes.push(parts);
    } else if (typeof value === 'string' && value.startsWith('$')) {
      validateProjExpr(value);
      computed.push({ parts, expr: value });
    } else if (isOperatorObject(value)) {
      const opKeys = Object.keys(value);
      requireValue(opKeys.length === 1, 'invalid_request');
      const op = opKeys[0]!;
      if (op === '$slice') {
        slices.push({ parts, spec: parseSliceSpec(value.$slice) });
      } else if (op === '$elemMatch') {
        const sub = value.$elemMatch;
        requireValue(jsonObject(sub), 'invalid_request');
        if (isFieldOperatorObject(sub)) validateFieldOperators(sub);
        else validateFilter(sub);
        elemMatches.push({ parts, filter: sub });
      } else {
        validateProjExpr(value);
        computed.push({ parts, expr: value });
      }
    } else {
      throw new DocStoreError('invalid_request');
    }
  }

  const hasInclude = includes.length > 0 || elemMatches.length > 0;
  const hasExclude = excludes.length > 0;
  requireValue(!(hasInclude && hasExclude), 'invalid_request');

  // `{ _id: 1 }` alone is an inclusion projection; `{ _id: 0 }` alone is an exclusion projection.
  // Computed projection expressions without explicit exclusions also operate in inclusion mode.
  const onlyIdInclude = !hasInclude && !hasExclude && slices.length === 0 && computed.length === 0 && idSetting === true;
  const computedInclude = !hasInclude && !hasExclude && computed.length > 0;
  const mode: 'include' | 'exclude' = (hasInclude || onlyIdInclude || computedInclude) ? 'include' : 'exclude';
  const includeId = idSetting !== false;

  return { mode, includeId, includes, excludes, slices, elemMatches, computed };
}

function applySliceToArray(arr: unknown[], spec: SliceSpec): unknown[] {
  if (typeof spec === 'number') {
    if (spec === 0) return [];
    return spec > 0 ? arr.slice(0, spec) : arr.slice(spec);
  }
  const [skip, limit] = spec;
  const start = skip >= 0 ? skip : Math.max(0, arr.length + skip);
  return arr.slice(start, start + limit);
}

function extractIncluded(src: unknown, parts: string[], idx: number): { found: boolean; value: unknown } {
  if (idx === parts.length) return { found: true, value: structuredClone(src) };
  if (Array.isArray(src)) {
    const items: unknown[] = [];
    for (const el of src) {
      if (jsonObject(el)) {
        const sub = extractIncluded(el, parts, idx);
        items.push(sub.found ? sub.value : {});
      }
    }
    return { found: true, value: items };
  }
  if (jsonObject(src)) {
    const key = parts[idx]!;
    if (!Object.hasOwn(src, key)) return { found: false, value: undefined };
    const child = extractIncluded(src[key], parts, idx + 1);
    if (!child.found) return { found: false, value: undefined };
    return { found: true, value: { [key]: child.value } };
  }
  return { found: false, value: undefined };
}

function mergeProjected(dst: Record<string, unknown>, src: Record<string, unknown>): void {
  for (const [key, val] of Object.entries(src)) {
    if (!Object.hasOwn(dst, key)) {
      Object.defineProperty(dst, key, { value: val, enumerable: true, writable: true, configurable: true });
    } else if (jsonObject(dst[key]) && jsonObject(val)) {
      mergeProjected(dst[key], val);
    } else if (Array.isArray(dst[key]) && Array.isArray(val) && dst[key].length === val.length) {
      for (let i = 0; i < val.length; i++) {
        if (jsonObject(dst[key][i]) && jsonObject(val[i])) mergeProjected(dst[key][i] as Record<string, unknown>, val[i] as Record<string, unknown>);
      }
    }
  }
}

function excludeAtPath(target: unknown, parts: string[], idx: number): void {
  if (Array.isArray(target)) {
    for (const el of target) if (jsonObject(el)) excludeAtPath(el, parts, idx);
    return;
  }
  if (!jsonObject(target)) return;
  const key = parts[idx]!;
  if (!Object.hasOwn(target, key)) return;
  if (idx === parts.length - 1) delete target[key];
  else excludeAtPath(target[key], parts, idx + 1);
}

function applySliceAtPath(target: unknown, parts: string[], idx: number, spec: SliceSpec): void {
  if (Array.isArray(target)) {
    for (const el of target) if (jsonObject(el)) applySliceAtPath(el, parts, idx, spec);
    return;
  }
  if (!jsonObject(target)) return;
  const key = parts[idx]!;
  if (!Object.hasOwn(target, key)) return;
  if (idx === parts.length - 1) {
    if (Array.isArray(target[key])) target[key] = applySliceToArray(target[key] as unknown[], spec);
  } else {
    applySliceAtPath(target[key], parts, idx + 1, spec);
  }
}

function applyProjection(doc: Record<string, unknown>, parsed?: ParsedProjection): Record<string, unknown> {
  if (!parsed) return structuredClone(doc);

  const rootVars = new Map<string, unknown>();

  if (parsed.mode === 'exclude') {
    const out = structuredClone(doc);
    if (!parsed.includeId) delete out._id;
    for (const parts of parsed.excludes) excludeAtPath(out, parts, 0);
    for (const { parts, spec } of parsed.slices) applySliceAtPath(out, parts, 0, spec);
    for (const { parts, expr } of parsed.computed) {
      const val = evalProjExpr(expr, doc, rootVars);
      if (val !== undefined) setAtPath(out, parts, val);
    }
    return out;
  }

  const out: Record<string, unknown> = {};
  if (parsed.includeId && Object.hasOwn(doc, '_id')) out._id = structuredClone(doc._id);
  for (const parts of parsed.includes) {
    const res = extractIncluded(doc, parts, 0);
    if (res.found && jsonObject(res.value)) mergeProjected(out, res.value);
  }
  for (const { parts, spec } of parsed.slices) {
    if (!getDirectPathValue(out, parts).exists) {
      const res = extractIncluded(doc, parts, 0);
      if (res.found && jsonObject(res.value)) mergeProjected(out, res.value);
    }
    applySliceAtPath(out, parts, 0, spec);
  }
  for (const { parts, filter } of parsed.elemMatches) {
    const { exists, value } = getDirectPathValue(doc, parts);
    if (!exists || !Array.isArray(value)) continue;
    const opOnly = isFieldOperatorObject(filter);
    const matched = value.find(el => opOnly
      ? matchFieldOperators([{ value: el, exists: true }], parts.join('.'), filter, new Map())
      : (jsonObject(el) && matchFilter(el, filter).matched));
    if (matched !== undefined) setAtPath(out, parts, [matched]);
  }
  for (const { parts, expr } of parsed.computed) {
    const val = evalProjExpr(expr, doc, rootVars);
    if (val !== undefined) setAtPath(out, parts, val);
  }
  return out;
}

type SortSpec = Array<{ parts: string[]; dir: 1 | -1 }>;

function parseSort(sort: unknown): SortSpec | undefined {
  if (sort === undefined) return undefined;
  requireValue(jsonObject(sort), 'invalid_request');
  const spec: SortSpec = [];
  for (const [key, dir] of Object.entries(sort)) {
    requireValue(dir === 1 || dir === -1, 'invalid_request');
    spec.push({ parts: splitPath(key), dir });
  }
  return spec.length ? spec : undefined;
}

function sortDocs(docs: Record<string, unknown>[], spec?: SortSpec): Record<string, unknown>[] {
  if (!spec) return docs;
  return [...docs].sort((a, b) => {
    for (const { parts, dir } of spec) {
      const va = getDirectPathValue(a, parts).value;
      const vb = getDirectPathValue(b, parts).value;
      const cmp = sortCompareValues(va, vb);
      if (cmp !== 0) return cmp * dir;
    }
    return 0;
  });
}

// ---------------------------------------------------------------------------
// Request validation
// ---------------------------------------------------------------------------

interface ValidatedBase {
  requestId: string;
  collection: DocCollection;
  sessionId: string;
}

type ValidatedRequest = ValidatedBase & (
  | { type: 'doc.insert_one'; doc: Record<string, unknown> }
  | { type: 'doc.update_one'; filter: Record<string, unknown>; update: Record<string, unknown>; upsert: boolean; arrayFilters?: ArrayFilterMap }
  | { type: 'doc.find_one'; filter: Record<string, unknown>; projection?: ParsedProjection; sort?: SortSpec }
  | { type: 'doc.find'; filter: Record<string, unknown>; projection?: ParsedProjection; sort?: SortSpec; limit?: number }
  | {
      type: 'doc.find_one_and_update';
      filter: Record<string, unknown>;
      update: Record<string, unknown>;
      upsert: boolean;
      returnDocument: 'before' | 'after';
      projection?: ParsedProjection;
      arrayFilters?: ArrayFilterMap;
    }
  | { type: 'doc.delete_many'; filter: Record<string, unknown> }
);

function parseRequest(value: Record<string, unknown>): ValidatedRequest {
  requireValue(isDocCollection(value.collection), 'invalid_request');
  validateSessionId(value.sessionId);
  const base: ValidatedBase = {
    requestId: value.requestId as string,
    collection: value.collection,
    sessionId: value.sessionId,
  };
  switch (value.type) {
    case 'doc.insert_one':
      requireValue(jsonObject(value.doc), 'invalid_request');
      return { ...base, type: 'doc.insert_one', doc: value.doc };
    case 'doc.update_one': {
      validateFilter(value.filter);
      validateUpdate(value.update);
      const arrayFilters = parseArrayFilters(value.arrayFilters, value.update);
      requireValue(value.upsert === undefined || typeof value.upsert === 'boolean', 'invalid_request');
      return { ...base, type: 'doc.update_one', filter: value.filter, update: value.update, upsert: value.upsert ?? false, arrayFilters };
    }
    case 'doc.find_one':
      validateFilter(value.filter);
      return {
        ...base, type: 'doc.find_one', filter: value.filter,
        projection: parseProjection(value.projection), sort: parseSort(value.sort),
      };
    case 'doc.find':
      validateFilter(value.filter);
      requireValue(value.limit === undefined || unsigned(value.limit), 'invalid_request');
      return {
        ...base, type: 'doc.find', filter: value.filter,
        projection: parseProjection(value.projection), sort: parseSort(value.sort),
        limit: value.limit as number | undefined,
      };
    case 'doc.find_one_and_update': {
      validateFilter(value.filter);
      validateUpdate(value.update);
      const arrayFilters = parseArrayFilters(value.arrayFilters, value.update);
      requireValue(value.upsert === undefined || typeof value.upsert === 'boolean', 'invalid_request');
      requireValue(value.returnDocument === undefined || value.returnDocument === 'before' || value.returnDocument === 'after', 'invalid_request');
      return {
        ...base, type: 'doc.find_one_and_update', filter: value.filter, update: value.update,
        upsert: value.upsert ?? false, returnDocument: value.returnDocument ?? 'after',
        projection: parseProjection(value.projection), arrayFilters,
      };
    }
    case 'doc.delete_many':
      validateFilter(value.filter);
      return { ...base, type: 'doc.delete_many', filter: value.filter };
    default:
      throw new DocStoreError('invalid_request');
  }
}

// ---------------------------------------------------------------------------
// LocalDocStore
// ---------------------------------------------------------------------------

function applyDocDefaults(collection: DocCollection, sessionId: string, doc: Record<string, unknown>): void {
  if (collection === 'sessions') {
    if (doc._id === undefined) doc._id = sessionId;
  } else {
    if (doc.sessionId === undefined) doc.sessionId = sessionId;
    if (doc._id === undefined) doc._id = randomBytes(12).toString('hex');
  }
}

function assertDocScope(collection: DocCollection, sessionId: string, doc: Record<string, unknown>): void {
  requireValue(Object.hasOwn(doc, '_id') && doc._id !== undefined, 'invalid_request');
  if (collection === 'sessions') {
    requireValue(doc._id === sessionId, 'invalid_request');
  } else {
    requireValue(doc.sessionId === sessionId, 'invalid_request');
  }
}

interface LoadedDoc {
  path: string;
  doc: Record<string, unknown>;
}

export interface LocalDocStoreOptions {
  flushDelayMs?: number;
  flushRetryBaseMs?: number;
  maxCacheEntries?: number;
  onError?: (error: Error) => void;
}

interface CacheEntry {
  sessionId: string;
  path: string;
  doc: Record<string, unknown>;
  mtimeMs: number;
  size: number;
  ino: number;
  dev: number;
  approxBytes: number;
  dirty: boolean;
  flushRetries: number;
  flushTimer?: NodeJS.Timeout;
}

/** Local file-based document store sharing `--chat-store-dir` with ChatStore. */
export class LocalDocStore {
  private rootPath?: Promise<string>;
  private readonly configuredDir: string;
  private readonly sessions = new Map<string, Promise<unknown>>();
  private readonly cache = new Map<string, CacheEntry>();
  private readonly evicting = new Map<string, CacheEntry>();
  private readonly flushDelayMs: number;
  private readonly flushRetryBaseMs: number;
  private readonly maxCacheEntries: number;
  private readonly onError?: (error: Error) => void;
  private readonly run = originLimiter();
  private closed = false;

  constructor(configuredDir: string, options?: LocalDocStoreOptions) {
    this.configuredDir = resolve(configuredDir);
    const delay = options?.flushDelayMs;
    this.flushDelayMs = delay !== undefined && Number.isFinite(delay) && delay >= 0 ? delay : DEFAULT_FLUSH_DELAY_MS;
    const retryBase = options?.flushRetryBaseMs;
    this.flushRetryBaseMs = retryBase !== undefined && Number.isFinite(retryBase) && retryBase >= 0
      ? retryBase
      : DEFAULT_FLUSH_RETRY_BASE_MS;
    const maxEntries = options?.maxCacheEntries;
    this.maxCacheEntries = maxEntries !== undefined && Number.isSafeInteger(maxEntries) && maxEntries >= 1 ? maxEntries : DEFAULT_MAX_CACHE_ENTRIES;
    this.onError = options?.onError;
  }

  initialize(): Promise<string> {
    return this.rootPath ??= (async () => {
      await mkdir(dirname(this.configuredDir), { recursive: true, mode: 0o700 });
      await directory(this.configuredDir, true);
      return realpath(this.configuredDir);
    })().catch(() => {
      this.rootPath = undefined;
      throw new Error('Chat store must be an accessible, private directory');
    });
  }

  private async verifiedRoot(): Promise<string> {
    const root = await this.initialize();
    const ok = await directory(root, false);
    requireValue(ok !== undefined && await realpath(root) === root, 'forbidden');
    return root;
  }

  private async sessionsDir(create: boolean): Promise<string | undefined> {
    const root = await this.verifiedRoot();
    return directory(join(root, 'sessions'), create);
  }

  private async sessionFilePath(sessionId: string, create: boolean): Promise<string | undefined> {
    const dir = await this.sessionsDir(create);
    if (!dir) return undefined;
    return join(dir, `${sessionId}.json`);
  }

  private async subagentsDir(sessionId: string, create: boolean): Promise<string | undefined> {
    const sessions = await this.sessionsDir(create);
    if (!sessions) return undefined;
    const sessionDir = await directory(join(sessions, sessionId), create);
    if (!sessionDir) return undefined;
    return directory(join(sessionDir, 'subagents'), create);
  }

  private async withSession<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessions.get(sessionId);
    const task = (prev ?? Promise.resolve()).catch(() => {}).then(fn);
    this.sessions.set(sessionId, task);
    try { return await task; }
    finally { if (this.sessions.get(sessionId) === task) this.sessions.delete(sessionId); }
  }

  private getCacheEntry(path: string): CacheEntry | undefined {
    return this.cache.get(path) ?? this.evicting.get(path);
  }

  private clearEntryTimer(entry: CacheEntry): void {
    if (entry.flushTimer) {
      clearTimeout(entry.flushTimer);
      entry.flushTimer = undefined;
    }
  }

  private touchCache(entry: CacheEntry): void {
    if (this.cache.get(entry.path) === entry) {
      this.cache.delete(entry.path);
      this.cache.set(entry.path, entry);
    }
  }

  private deleteCacheEntry(path: string): void {
    const cached = this.cache.get(path);
    if (cached) {
      this.clearEntryTimer(cached);
      this.cache.delete(path);
    }
    const evicting = this.evicting.get(path);
    if (evicting) {
      this.clearEntryTimer(evicting);
      this.evicting.delete(path);
    }
  }

  private reportBackgroundError(error: unknown): void {
    const err = error instanceof Error ? error : new Error('LocalDocStore background flush failed');
    try { this.onError?.(err); }
    catch { /* Diagnostics must not reject background flush tasks. */ }
  }

  private async flushEntryLocked(entry: CacheEntry): Promise<void> {
    if (this.getCacheEntry(entry.path) !== entry || !entry.dirty) return;
    this.clearEntryTimer(entry);
    try {
      await this.verifiedRoot();
      const stat = await writePrivateJson(entry.path, entry.doc);
      if (this.getCacheEntry(entry.path) === entry) {
        entry.dirty = false;
        entry.flushRetries = 0;
        if (stat) {
          entry.mtimeMs = stat.mtimeMs;
          entry.size = stat.size;
          entry.ino = stat.ino;
          entry.dev = stat.dev;
          entry.approxBytes = stat.size;
        } else {
          this.deleteCacheEntry(entry.path);
        }
      }
    } catch (error) {
      if (error instanceof DocStoreError && (error.code === 'forbidden' || error.code === 'limit_exceeded')) {
        entry.dirty = false;
        entry.flushRetries = 0;
        this.deleteCacheEntry(entry.path);
      }
      throw error;
    } finally {
      if (this.evicting.get(entry.path) === entry && !entry.dirty) {
        this.evicting.delete(entry.path);
      }
    }
  }

  private async flushBackgroundEntryLocked(entry: CacheEntry): Promise<void> {
    try {
      await this.flushEntryLocked(entry);
    } catch (error) {
      this.handleBackgroundFlushFailure(entry, error);
    }
  }

  private handleBackgroundFlushFailure(entry: CacheEntry, error: unknown, reportError = true): void {
    if (this.closed) return;
    if (reportError) this.reportBackgroundError(error);
    if (this.getCacheEntry(entry.path) !== entry || !entry.dirty) return;
    const permanent = error instanceof DocStoreError
      && (error.code === 'forbidden' || error.code === 'limit_exceeded');
    if (permanent || entry.flushRetries >= MAX_FLUSH_RETRIES) {
      entry.dirty = false;
      entry.flushRetries = 0;
      this.deleteCacheEntry(entry.path);
      return;
    }
    const maxDelay = Math.max(this.flushRetryBaseMs, MAX_FLUSH_RETRY_DELAY_MS);
    const delay = Math.min(this.flushRetryBaseMs * (2 ** entry.flushRetries), maxDelay);
    entry.flushRetries++;
    this.scheduleFlush(entry, delay);
  }

  private scheduleFlush(entry: CacheEntry, delayMs = this.flushDelayMs): void {
    if (this.closed || entry.flushTimer) return;
    entry.flushTimer = setTimeout(() => {
      entry.flushTimer = undefined;
      if (this.closed) return;
      void this.withSession(entry.sessionId, () => this.flushBackgroundEntryLocked(entry));
    }, delayMs);
  }

  private async putCacheEntry(entry: CacheEntry, currentSessionId: string): Promise<void> {
    const oldEvicting = this.evicting.get(entry.path);
    if (oldEvicting) {
      if (oldEvicting !== entry) this.clearEntryTimer(oldEvicting);
      this.evicting.delete(entry.path);
    }
    const existing = this.cache.get(entry.path);
    if (existing && existing !== entry) {
      this.clearEntryTimer(existing);
    }
    this.cache.delete(entry.path);
    this.cache.set(entry.path, entry);

    while (this.cache.size > this.maxCacheEntries) {
      const victim = this.cache.values().next().value;
      if (!victim || victim === entry) break;
      this.clearEntryTimer(victim);
      this.cache.delete(victim.path);
      if (!victim.dirty) continue;
      this.evicting.set(victim.path, victim);
      if (victim.sessionId === currentSessionId) {
        await this.flushBackgroundEntryLocked(victim);
      } else if (!this.sessions.has(victim.sessionId)) {
        await this.withSession(victim.sessionId, () => this.flushBackgroundEntryLocked(victim));
      } else {
        void this.withSession(victim.sessionId, () => this.flushBackgroundEntryLocked(victim));
      }
    }
  }

  /** Persist all pending dirty cached documents to disk immediately. */
  async flushAll(options?: { closing?: boolean }): Promise<void> {
    const closing = options?.closing === true;
    if (closing) {
      this.closed = true;
      for (const entry of this.cache.values()) this.clearEntryTimer(entry);
      for (const entry of this.evicting.values()) this.clearEntryTimer(entry);
    }
    const failed = new Set<string>();
    let firstError: unknown;
    for (;;) {
      if (closing) {
        for (const entry of this.cache.values()) this.clearEntryTimer(entry);
        for (const entry of this.evicting.values()) this.clearEntryTimer(entry);
        const pendingSessions = [...this.sessions.values()];
        if (pendingSessions.length > 0) {
          await Promise.allSettled(pendingSessions);
          continue;
        }
      }
      const dirtyEntries: CacheEntry[] = [];
      for (const entry of this.cache.values()) {
        if (entry.dirty && !failed.has(entry.path)) dirtyEntries.push(entry);
      }
      for (const entry of this.evicting.values()) {
        if (entry.dirty && !failed.has(entry.path)) dirtyEntries.push(entry);
      }
      if (dirtyEntries.length === 0) {
        if (closing && this.sessions.size > 0) continue;
        break;
      }
      const results = await Promise.allSettled(
        dirtyEntries.map(entry => {
          this.clearEntryTimer(entry);
          return this.withSession(entry.sessionId, async () => {
            try {
              await this.flushEntryLocked(entry);
            } catch (error) {
              if (!closing && this.getCacheEntry(entry.path) === entry && entry.dirty) {
                this.handleBackgroundFlushFailure(entry, error, false);
              }
              throw error;
            }
          });
        }),
      );
      for (let i = 0; i < results.length; i++) {
        const res = results[i]!;
        if (res.status === 'rejected') {
          failed.add(dirtyEntries[i]!.path);
          if (firstError === undefined) firstError = res.reason;
        }
      }
    }
    if (firstError !== undefined) throw firstError;
  }

  private async readCachedDoc(
    sessionId: string,
    path: string,
    options?: { populateCache?: boolean },
  ): Promise<Record<string, unknown> | undefined> {
    const populateCache = options?.populateCache ?? true;
    const existing = this.getCacheEntry(path);
    if (existing) {
      if (existing.dirty) {
        this.touchCache(existing);
        return structuredClone(existing.doc);
      }
      const candidate = await inspect(path);
      if (!candidate) {
        this.deleteCacheEntry(path);
        return undefined;
      }
      requireValue(allowedFile(candidate), 'forbidden');
      if (candidate.mtimeMs === existing.mtimeMs && candidate.size === existing.size
        && candidate.ino === existing.ino && candidate.dev === existing.dev) {
        this.touchCache(existing);
        return structuredClone(existing.doc);
      }
      this.deleteCacheEntry(path);
    }
    const loaded = await readPrivateJson(path);
    if (!loaded) return undefined;
    if (populateCache) {
      await this.putCacheEntry({
        sessionId,
        path,
        doc: structuredClone(loaded.doc),
        mtimeMs: loaded.stat.mtimeMs,
        size: loaded.stat.size,
        ino: loaded.stat.ino,
        dev: loaded.stat.dev,
        approxBytes: loaded.stat.size,
        dirty: false,
        flushRetries: 0,
      }, sessionId);
    }
    return loaded.doc;
  }

  private async loadCollectionDocs(
    collection: DocCollection,
    sessionId: string,
    filter: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<LoadedDoc[]> {
    if (collection === 'sessions') {
      const path = await this.sessionFilePath(sessionId, false);
      if (!path) return [];
      const doc = await this.readCachedDoc(sessionId, path);
      return doc ? [{ path, doc }] : [];
    }
    const dir = await this.subagentsDir(sessionId, false);
    if (!dir) return [];
    const directToolCallIds = extractDirectToolCallIds(filter);
    if (directToolCallIds !== undefined) {
      const populateCache = directToolCallIds.length <= 1;
      const loaded: LoadedDoc[] = [];
      for (const id of directToolCallIds) {
        signal?.throwIfAborted();
        let encoded: string;
        try { encoded = encodeToolCallId(id); }
        catch { continue; }
        const path = join(dir, encoded);
        const doc = await this.readCachedDoc(sessionId, path, { populateCache });
        if (doc) loaded.push({ path, doc });
      }
      return loaded;
    }
    const entries = (await readdir(dir))
      .filter(name => name.endsWith('.json') && !TEMP_NAME.test(name))
      .sort();
    const loaded: LoadedDoc[] = [];
    for (const name of entries) {
      signal?.throwIfAborted();
      const path = join(dir, name);
      const doc = await this.readCachedDoc(sessionId, path, { populateCache: false });
      if (doc) loaded.push({ path, doc });
    }
    return loaded;
  }

  private async targetPathForDoc(collection: DocCollection, sessionId: string, doc: Record<string, unknown>, create: boolean): Promise<string> {
    assertDocScope(collection, sessionId, doc);
    if (collection === 'sessions') {
      const path = await this.sessionFilePath(sessionId, create);
      requireValue(path !== undefined, 'unavailable');
      return path;
    }
    requireValue(typeof doc.toolCallId === 'string', 'invalid_request');
    const encoded = encodeToolCallId(doc.toolCallId);
    const dir = await this.subagentsDir(sessionId, create);
    requireValue(dir !== undefined, 'unavailable');
    return join(dir, encoded);
  }

  private async writeNewPrivateJson(path: string, doc: Record<string, unknown>): Promise<FileStatMeta | undefined> {
    const occupied = await inspect(path);
    if (occupied) {
      requireValue(allowedFile(occupied), 'forbidden');
      throw new DocStoreError('conflict');
    }
    return writePrivateJson(path, doc);
  }

  private async updateOneDoc(
    collection: DocCollection,
    sessionId: string,
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    upsert: boolean,
    signal: AbortSignal,
    arrayFilters?: ArrayFilterMap,
  ): Promise<
    | { outcome: 'matched'; before: Record<string, unknown>; after: Record<string, unknown>; modified: boolean }
    | { outcome: 'upserted'; doc: Record<string, unknown> }
    | { outcome: 'miss' }
  > {
    const loaded = await this.loadCollectionDocs(collection, sessionId, filter, signal);
    for (const item of loaded) {
      const match = matchFilter(item.doc, filter);
      if (!match.matched) continue;
      const alloc: UpdateAllocState = { allocated: false };
      const updated = applyUpdate(item.doc, update, match.positional, false, alloc, arrayFilters);
      assertDocScope(collection, sessionId, updated);
      const modified = !isDeepStrictEqual(item.doc, updated);
      if (modified) {
        const nextPath = await this.targetPathForDoc(collection, sessionId, updated, true);
        signal.throwIfAborted();
        if (nextPath !== item.path) {
          const stat = await this.writeNewPrivateJson(nextPath, updated);
          await deletePrivateFile(item.path);
          this.deleteCacheEntry(item.path);
          if (stat) {
            await this.putCacheEntry({
              sessionId,
              path: nextPath,
              doc: structuredClone(updated),
              mtimeMs: stat.mtimeMs,
              size: stat.size,
              ino: stat.ino,
              dev: stat.dev,
              approxBytes: stat.size,
              dirty: false,
              flushRetries: 0,
            }, sessionId);
          }
        } else if (this.flushDelayMs === 0) {
          const stat = await writePrivateJson(item.path, updated);
          if (stat) {
            await this.putCacheEntry({
              sessionId,
              path: item.path,
              doc: structuredClone(updated),
              mtimeMs: stat.mtimeMs,
              size: stat.size,
              ino: stat.ino,
              dev: stat.dev,
              approxBytes: stat.size,
              dirty: false,
              flushRetries: 0,
            }, sessionId);
          } else {
            this.deleteCacheEntry(item.path);
          }
        } else {
          const existing = this.getCacheEntry(item.path);
          const updateBytes = Buffer.byteLength(JSON.stringify(update), 'utf8');
          const incMargin = jsonObject(update.$inc) ? 24 * Object.keys(update.$inc).length : 0;
          let approxBytes = existing ? existing.approxBytes + updateBytes + incMargin : Number.POSITIVE_INFINITY;
          if (alloc.allocated || approxBytes > APPROX_SIZE_RECHECK_THRESHOLD) {
            const exactBytes = Buffer.byteLength(JSON.stringify(updated), 'utf8');
            requireValue(exactBytes <= MAX_DOC_BYTES, 'limit_exceeded');
            approxBytes = exactBytes;
          }
          if (existing) {
            existing.doc = structuredClone(updated);
            existing.approxBytes = approxBytes;
            existing.dirty = true;
            existing.flushRetries = 0;
            await this.putCacheEntry(existing, sessionId);
            this.scheduleFlush(existing);
          } else {
            const entry: CacheEntry = {
              sessionId,
              path: item.path,
              doc: structuredClone(updated),
              mtimeMs: 0,
              size: 0,
              ino: 0,
              dev: 0,
              approxBytes,
              dirty: true,
              flushRetries: 0,
            };
            await this.putCacheEntry(entry, sessionId);
            this.scheduleFlush(entry);
          }
        }
      }
      return { outcome: 'matched', before: item.doc, after: updated, modified };
    }
    if (!upsert) return { outcome: 'miss' };
    const baseDoc = synthesizeBaseFromFilter(filter);
    applyDocDefaults(collection, sessionId, baseDoc);
    const synthesized = applyUpdate(baseDoc, update, new Map(), true, undefined, arrayFilters);
    const path = await this.targetPathForDoc(collection, sessionId, synthesized, true);
    signal.throwIfAborted();
    const stat = await this.writeNewPrivateJson(path, synthesized);
    if (stat) {
      await this.putCacheEntry({
        sessionId,
        path,
        doc: structuredClone(synthesized),
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        ino: stat.ino,
        dev: stat.dev,
        approxBytes: stat.size,
        dirty: false,
        flushRetries: 0,
      }, sessionId);
    }
    return { outcome: 'upserted', doc: synthesized };
  }

  private async execute(request: ValidatedRequest, signal: AbortSignal): Promise<DocResult> {
    signal.throwIfAborted();
    const base = { protocolVersion: 3 as const, requestId: request.requestId, ok: true as const };

    switch (request.type) {
      case 'doc.insert_one': {
        const doc = structuredClone(request.doc);
        applyDocDefaults(request.collection, request.sessionId, doc);
        const path = await this.targetPathForDoc(request.collection, request.sessionId, doc, true);
        signal.throwIfAborted();
        const stat = await this.writeNewPrivateJson(path, doc);
        if (stat) {
          await this.putCacheEntry({
            sessionId: request.sessionId,
            path,
            doc: structuredClone(doc),
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            ino: stat.ino,
            dev: stat.dev,
            approxBytes: stat.size,
            dirty: false,
            flushRetries: 0,
          }, request.sessionId);
        }
        return { ...base, type: 'doc.insert_one.result' };
      }

      case 'doc.find_one': {
        const loaded = await this.loadCollectionDocs(request.collection, request.sessionId, request.filter, signal);
        const matched = loaded.map(item => item.doc).filter(doc => matchFilter(doc, request.filter).matched);
        const ordered = sortDocs(matched, request.sort);
        const doc = ordered.length ? applyProjection(ordered[0]!, request.projection) : null;
        return { ...base, type: 'doc.find_one.result', doc };
      }

      case 'doc.find': {
        const loaded = await this.loadCollectionDocs(request.collection, request.sessionId, request.filter, signal);
        const matched = loaded.map(item => item.doc).filter(doc => matchFilter(doc, request.filter).matched);
        let ordered = sortDocs(matched, request.sort);
        if (request.limit !== undefined && request.limit > 0) ordered = ordered.slice(0, request.limit);
        const docs = ordered.map(doc => applyProjection(doc, request.projection));
        return { ...base, type: 'doc.find.result', docs };
      }

      case 'doc.update_one': {
        const res = await this.updateOneDoc(request.collection, request.sessionId, request.filter, request.update, request.upsert, signal, request.arrayFilters);
        if (res.outcome === 'matched') {
          return { ...base, type: 'doc.update_one.result', matchedCount: 1, modifiedCount: res.modified ? 1 : 0, upserted: false };
        }
        if (res.outcome === 'upserted') {
          return { ...base, type: 'doc.update_one.result', matchedCount: 0, modifiedCount: 0, upserted: true };
        }
        return { ...base, type: 'doc.update_one.result', matchedCount: 0, modifiedCount: 0, upserted: false };
      }

      case 'doc.find_one_and_update': {
        const res = await this.updateOneDoc(request.collection, request.sessionId, request.filter, request.update, request.upsert, signal, request.arrayFilters);
        if (res.outcome === 'matched') {
          const chosen = request.returnDocument === 'after' ? res.after : res.before;
          return { ...base, type: 'doc.find_one_and_update.result', doc: applyProjection(chosen, request.projection) };
        }
        if (res.outcome === 'upserted') {
          const doc = request.returnDocument === 'after' ? applyProjection(res.doc, request.projection) : null;
          return { ...base, type: 'doc.find_one_and_update.result', doc };
        }
        return { ...base, type: 'doc.find_one_and_update.result', doc: null };
      }

      case 'doc.delete_many': {
        const loaded = await this.loadCollectionDocs(request.collection, request.sessionId, request.filter, signal);
        let deletedCount = 0;
        for (const item of loaded) {
          if (!matchFilter(item.doc, request.filter).matched) continue;
          signal.throwIfAborted();
          const cached = this.getCacheEntry(item.path);
          if (cached) this.clearEntryTimer(cached);
          let deleted: boolean;
          try { deleted = await deletePrivateFile(item.path); }
          finally { this.deleteCacheEntry(item.path); }
          if (deleted) deletedCount++;
        }
        return { ...base, type: 'doc.delete_many.result', deletedCount };
      }
    }
  }

  async handle(value: Record<string, unknown>, connection: AbortSignal): Promise<DocResult> {
    const requestId = value.requestId as string;
    const failureType = `${value.type as DocRequest['type']}.result` as const;
    try {
      const request = parseRequest(value);
      const signal = AbortSignal.any([connection, AbortSignal.timeout(ORIGIN_DEADLINE_MS)]);
      const task = this.withSession(request.sessionId, () => {
        if (signal.aborted) return Promise.reject(signal.reason);
        return this.run(() => this.execute(request, signal), signal);
      });
      const result = await untilAbort(task, signal);
      requireValue(Buffer.byteLength(JSON.stringify(result), 'utf8') <= MAX_RESPONSE_BYTES, 'limit_exceeded');
      return result;
    } catch (error) {
      return {
        type: failureType,
        protocolVersion: 3,
        requestId,
        ok: false,
        errorCode: error instanceof DocStoreError ? error.code : originFailure(error),
      };
    }
  }
}
