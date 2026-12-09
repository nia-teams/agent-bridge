import { diagnosticText } from './errors.js';

export function normalizeServerUrl(value: string): string {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Server URL must be an HTTP(S) origin without credentials, query or fragment');
  }
  if (url.pathname !== '/') throw new Error('Server URL must not contain a path');
  return url.origin;
}
/** Validate a server-issued transfer URL. Callers must disable redirects. */
export function assertAllowedTransferUrl(input: string, serverUrl: string, { sameOrigin = false } = {}): URL {
  if (!input.trim()) throw new Error('Invalid file transfer URL');
  const origin = new URL(serverUrl).origin;
  let url: URL;
  try { url = new URL(input, origin); } catch { throw new Error('Invalid file transfer URL'); }
  if (url.username || url.password || url.hash || (sameOrigin && url.origin !== origin)
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.origin === origin))) {
    throw new Error('Invalid file transfer URL');
  }
  return url;
}
export class BridgeHttpError extends Error {
  constructor(readonly status: number, path: string) { super(`Agent Bridge ${path} returned HTTP ${status}`); }
}
export async function requestJson<T>(base: string, path: string, body?: unknown, signal?: AbortSignal, headers?: Record<string, string>): Promise<T> {
  const url = new URL(path, normalizeServerUrl(base));
  const method = body === undefined ? 'GET' : 'POST';
  const init: RequestInit = {
    method,
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
  };
  let response: Response;
  try { response = await fetch(url, init); }
  catch (error) {
    const message = diagnosticText(error instanceof Error ? error.message : String(error));
    throw new Error(`Agent Bridge ${method} ${diagnosticText(url.pathname)} (${url.origin}) failed: ${message}`, { cause: error });
  }
  if (!response.ok) throw new BridgeHttpError(response.status, path.split('?')[0]!);
  return await response.json() as T;
}
