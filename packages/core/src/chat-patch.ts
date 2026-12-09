import { isDeepStrictEqual } from 'node:util';

export function jsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function nonempty(value: unknown): value is string { return typeof value === 'string' && value.length > 0; }
export function unsigned(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function arrayIndex(part: string): number | undefined {
  const index = Number(part);
  if (unsigned(index) && String(index) === part) return index;
}
function own(value: unknown, part: string): unknown {
  if (Array.isArray(value)) {
    const index = arrayIndex(part);
    return index === undefined ? undefined : value[index];
  }
  if (jsonObject(value) && Object.hasOwn(value, part)) return value[part];
}
function validPath(path: string, editable: boolean): boolean {
  const parts = path.split('.');
  return parts.length <= 32 && (!editable || !['id', 'seq', 'publishKey'].includes(parts[0]!))
    && parts.every(part => part && !['__proto__', 'prototype', 'constructor'].includes(part));
}
export function validPaths(value: unknown, editable: boolean): value is Record<string, unknown> {
  return jsonObject(value) && Object.keys(value).every(path => validPath(path, editable));
}
export function matches(message: object, conditions: Record<string, unknown>): boolean {
  return Object.entries(conditions).every(([path, expected]) => {
    const actual = path.split('.').reduce<unknown>(own, message);
    return expected === null ? actual == null : isDeepStrictEqual(actual, expected);
  });
}

/** Build the complete candidate before committing; no mutation escapes a rejected patch. */
export function applyPatch<T extends Record<string, unknown>>(message: T, patch: Record<string, unknown>): T | undefined {
  const next = structuredClone(message);
  for (const [path, value] of Object.entries(structuredClone(patch))) {
    const parts = path.split('.');
    const last = parts.pop()!;
    let parent: unknown = next;
    for (const part of parts) {
      const child = own(parent, part);
      if (child === undefined || child === null) {
        if (value === null) { parent = undefined; break; }
        // New containers are objects; use an entire array value to create an array.
        if (!jsonObject(parent)) return;
        parent = parent[part] = {};
      } else parent = child;
    }
    if (Array.isArray(parent)) {
      const index = arrayIndex(last);
      if (index === undefined || index > parent.length) return;
      if (value === null) parent.splice(index, 1);
      else parent[index] = value;
    } else if (jsonObject(parent)) {
      if (value === null) delete parent[last];
      else parent[last] = value;
    } else if (parent !== undefined || value !== null) return;
  }
  return next;
}
