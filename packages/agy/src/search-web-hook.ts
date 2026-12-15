import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP, type Socket } from 'node:net';
import { join, resolve as resolvePath } from 'node:path';
import tls from 'node:tls';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SEARCH_WEB_HOOK_KEY = 'nia-resolve-search-web-urls';
const REDIRECT_HOST = 'vertexaisearch.cloud.google.com';
const REDIRECT_PATH = '/grounding-api-redirect/';
const REDIRECT_PREFIX = `https://${REDIRECT_HOST}${REDIRECT_PATH}`;
const REDIRECT_RE = /https:\/\/vertexaisearch\.cloud\.google\.com\/grounding-api-redirect\/[A-Za-z0-9_~=%/+-]+/g;
const NOTE_RE = /(?:^|\n+)Note: Source URLs are HTTP redirects[^\n]*\s*$/;
const TIMEOUT_MS = 5_000;

const quoteArg = (value: string) => process.platform === 'win32'
  ? `"${value.replaceAll('"', '""')}"`
  : `'${value.replaceAll("'", "'\\''")}'`;

export function sanitizeRedirectTarget(location: unknown): string | undefined {
  const raw = (Array.isArray(location) ? location[0] : location);
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return undefined;
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch { return undefined; }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) return undefined;
  if (parsed.hostname.toLowerCase() === REDIRECT_HOST && parsed.pathname.startsWith(REDIRECT_PATH)) return undefined;
  return trimmed.replace(/[\\ ()<>]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
}

function proxyFor(target: URL): URL | undefined {
  const noProxy = (process.env.NO_PROXY || process.env.no_proxy || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  const host = target.hostname.toLowerCase();
  if (noProxy.some(p => p === '*' || host === p.replace(/^\./, '') || host.endsWith(p.startsWith('.') ? p : `.${p}`))) return undefined;
  const raw = target.protocol === 'https:'
    ? (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy)
    : (process.env.HTTP_PROXY || process.env.http_proxy);
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : undefined;
  } catch { return undefined; }
}

export function resolveRedirectUrl(url: string, timeoutMs = TIMEOUT_MS): Promise<string | undefined> {
  return new Promise(resolve => {
    let target: URL;
    try { target = new URL(url); } catch { resolve(undefined); return; }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') { resolve(undefined); return; }
    let settled = false;
    let activeReq: http.ClientRequest | undefined;
    let activeSocket: Socket | undefined;
    const finish = (value?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeReq?.destroy();
      activeSocket?.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(), timeoutMs);
    const onResponse = (res: http.IncomingMessage) => {
      res.resume();
      const loc = res.statusCode && [301, 302, 303, 307, 308].includes(res.statusCode)
        ? sanitizeRedirectTarget(res.headers.location)
        : undefined;
      finish(loc);
    };
    const proxy = proxyFor(target);
    if (!proxy) {
      activeReq = (target.protocol === 'https:' ? https : http).request(target, { method: 'HEAD' }, onResponse);
      activeReq.on('error', () => finish());
      activeReq.end();
      return;
    }
    const decode = (v: string) => { try { return decodeURIComponent(v); } catch { return v; } };
    const auth = proxy.username || proxy.password
      ? `Basic ${Buffer.from(`${decode(proxy.username)}:${decode(proxy.password)}`).toString('base64')}`
      : undefined;
    const proxyHost = proxy.hostname.replace(/^\[|\]$/g, '');
    const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80);
    const proxyRequest = (opts: http.RequestOptions, cb?: (res: http.IncomingMessage) => void) => proxy.protocol === 'https:'
      ? https.request({ ...opts, servername: isIP(proxyHost) ? '' : proxyHost }, cb)
      : http.request(opts, cb);
    if (target.protocol === 'http:') {
      activeReq = proxyRequest({
        host: proxyHost, port: proxyPort, method: 'HEAD', path: target.href,
        headers: { Host: target.host, ...(auth ? { 'Proxy-Authorization': auth } : {}) },
      }, onResponse);
      activeReq.on('error', () => finish());
      activeReq.end();
      return;
    }
    const authority = `${target.hostname}:${target.port || 443}`;
    const connectReq = proxyRequest({
      host: proxyHost, port: proxyPort, method: 'CONNECT', path: authority,
      headers: { Host: authority, ...(auth ? { 'Proxy-Authorization': auth } : {}) },
    });
    activeReq = connectReq;
    connectReq.on('connect', (res, socket) => {
      if (settled) { socket.destroy(); return; }
      activeSocket = socket;
      socket.on('error', () => finish());
      if (res.statusCode !== 200) { finish(); return; }
      const inner = https.request(target, {
        method: 'HEAD',
        headers: { Host: target.host },
        createConnection: () => tls.connect({ socket, servername: target.hostname }),
      }, onResponse);
      activeReq = inner;
      inner.on('error', () => finish());
      inner.end();
    });
    connectReq.on('error', () => finish());
    connectReq.end();
  });
}

export async function resolveSearchWebResult(
  text: string,
  resolver: (url: string) => Promise<string | undefined> = resolveRedirectUrl,
): Promise<string | undefined> {
  if (!text.includes(REDIRECT_PREFIX)) return undefined;
  const urls = [...new Set(text.match(REDIRECT_RE) ?? [])];
  if (!urls.length) return undefined;
  const resolved = await Promise.all(urls.map(async u => [u, await resolver(u).catch(() => undefined)] as const));
  const map = new Map(resolved.filter((entry): entry is [string, string] => Boolean(entry[1] && entry[1] !== entry[0])));
  if (!map.size) return undefined;
  let updated = text.replace(REDIRECT_RE, match => map.get(match) ?? match);
  if (!updated.includes(REDIRECT_PREFIX)) updated = updated.replace(NOTE_RE, '');
  return updated;
}

export async function ensureSearchWebHook(configDir: string): Promise<void> {
  const scriptPath = fileURLToPath(import.meta.url);
  const entry = {
    PostToolUse: [{
      matcher: '^search_web$',
      hooks: [{ type: 'command', command: `${quoteArg(process.execPath)} ${quoteArg(scriptPath)} --hook`, timeout: 10 }],
    }],
  };
  const hooksPath = join(configDir, 'hooks.json');
  let tmpPath: string | undefined;
  try {
    let hooks: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(await readFile(hooksPath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      hooks = parsed as Record<string, unknown>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return;
    }
    if (JSON.stringify(hooks[SEARCH_WEB_HOOK_KEY]) === JSON.stringify(entry)) return;
    await mkdir(configDir, { recursive: true });
    tmpPath = join(configDir, `.hooks.${randomUUID()}.tmp`);
    await writeFile(tmpPath, `${JSON.stringify({ ...hooks, [SEARCH_WEB_HOOK_KEY]: entry }, null, 2)}\n`, 'utf8');
    await rename(tmpPath, hooksPath);
    tmpPath = undefined;
  } catch {
    if (tmpPath) await rm(tmpPath, { force: true }).catch(() => {});
  }
}

async function runHookCli(): Promise<void> {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const payload: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const result = payload && typeof payload === 'object' ? (payload as { result?: unknown }).result : undefined;
    const updated = typeof result === 'string' ? await resolveSearchWebResult(result) : undefined;
    process.stdout.write(`${JSON.stringify(updated ? { overwriteResult: updated } : {})}\n`);
  } catch {
    process.stdout.write('{}\n');
  }
}

if (process.argv.includes('--hook') && process.argv[1] && pathToFileURL(resolvePath(process.argv[1])).href === import.meta.url) {
  void runHookCli();
}
