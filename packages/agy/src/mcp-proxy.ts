import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  BridgeHttp, cancelBridgeCard, formatError, isBridgeSessionId,
  reportBridgeCardResult, upsertBridgeCard, verifyConfirmationToken,
} from '@nia-teams/agent-bridge-core';
import type { BridgeCardAction, BridgeCardResultRequest, BridgeContract, Credentials } from '@nia-teams/agent-bridge-core';

export const mcpProxyEntry = fileURLToPath(new URL('./mcp-proxy-bin.js', import.meta.url));
const UPSTREAM_TIMEOUT_MS = 180_000;
const PROXY_SOCKET_TIMEOUT_MS = 195_000;

export interface LocalHttpMcpServerConfig {
  url: string;
  headers?: Record<string, string>;
}

export type LocalMcpProxyConfig = Record<string, LocalHttpMcpServerConfig>;

interface PendingMcpCard {
  serverName: string;
  toolName: string;
  arguments: Record<string, unknown>;
}

interface ExtractedNiaCard {
  id: string;
  title: string;
  subtitle: string;
  description?: string;
  defaultExpanded?: boolean;
  actionLabel?: string;
  handlerServer?: string;
  toolName: string;
  arguments: Record<string, unknown>;
}

class UpstreamHttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

const SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const nonEmpty = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;
const roomId = (value: unknown): string | undefined =>
  typeof value === 'string' && isBridgeSessionId(value) ? value.toLowerCase() : undefined;

export async function loadMcpProxyConfig(configPath: string): Promise<LocalMcpProxyConfig> {
  const raw = await readFile(configPath, 'utf8');
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch (error) { throw new Error(`Invalid --mcp-proxy JSON (${configPath}): ${formatError(error)}`); }
  const root = asRecord(parsed);
  const servers = asRecord(root?.mcpServers);
  if (!servers) throw new Error(`--mcp-proxy config must contain a "mcpServers" object (${configPath})`);
  const out: LocalMcpProxyConfig = {};
  for (const [name, entry] of Object.entries(servers)) {
    if (!SERVER_NAME_RE.test(name) || name === 'nia') {
      throw new Error(`Invalid MCP proxy server name "${name}" (must match ${SERVER_NAME_RE} and cannot be "nia")`);
    }
    const spec = asRecord(entry);
    const urlStr = nonEmpty(spec?.url, 2048);
    if (!urlStr) throw new Error(`MCP proxy server "${name}" requires a nonempty "url"`);
    let url: URL;
    try { url = new URL(urlStr); }
    catch { throw new Error(`MCP proxy server "${name}" has an invalid URL: ${urlStr}`); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error(`MCP proxy server "${name}" URL must use http or https`);
    }
    let headers: Record<string, string> | undefined;
    if (spec?.headers !== undefined) {
      const rawHeaders = asRecord(spec.headers);
      if (!rawHeaders) throw new Error(`MCP proxy server "${name}" headers must be an object`);
      headers = {};
      for (const [k, v] of Object.entries(rawHeaders)) {
        if (typeof v !== 'string') throw new Error(`MCP proxy server "${name}" header "${k}" must be a string`);
        headers[k] = v;
      }
    }
    out[name] = { url: url.toString(), ...(headers ? { headers } : {}) };
  }
  return out;
}

function candidatePayloads(result: Record<string, unknown>): Record<string, unknown>[] {
  const candidates: Record<string, unknown>[] = [];
  const structured = asRecord(result.structuredContent);
  if (structured) candidates.push(structured);
  candidates.push(result);
  if (Array.isArray(result.content)) {
    for (const part of result.content) {
      const rec = asRecord(part);
      if (rec?.type === 'text' && typeof rec.text === 'string' && rec.text.trim().startsWith('{')) {
        try {
          const parsed = asRecord(JSON.parse(rec.text));
          if (parsed) candidates.push(parsed);
        } catch { /* non-JSON text */ }
      }
    }
  }
  return candidates;
}

export function extractNiaCardFromToolResult(result: unknown): ExtractedNiaCard | undefined {
  const rec = asRecord(result);
  if (!rec || rec.isError === true) return undefined;
  for (const payload of candidatePayloads(rec)) {
    if (payload._niaCard !== true) continue;
    const card = asRecord(payload.card);
    const action = asRecord(card?.action);
    const handler = asRecord(action?.handler);
    const id = nonEmpty(card?.id, 150);
    const title = nonEmpty(card?.title, 500);
    const toolName = nonEmpty(handler?.toolName, 256);
    if (!id || !title || !toolName) continue;
    const subtitle = nonEmpty(card?.subtitle, 2000) ?? title;
    const description = typeof card?.description === 'string' && card.description.length > 0
      ? card.description.slice(0, 20_000) : undefined;
    const defaultExpanded = typeof card?.defaultExpanded === 'boolean' ? card.defaultExpanded : undefined;
    const actionLabel = nonEmpty(action?.label, 100);
    const handlerServer = nonEmpty(handler?.server, 64);
    const args = asRecord(handler?.arguments) ?? {};
    return { id, title, subtitle, description, defaultExpanded, actionLabel, handlerServer, toolName, arguments: args };
  }
  return undefined;
}

export function extractNiaCancelCardId(result: unknown): string | undefined {
  const rec = asRecord(result);
  if (!rec || rec.isError === true) return undefined;
  for (const payload of candidatePayloads(rec)) {
    if (payload._niaCancelCard === true) {
      const id = nonEmpty(payload.cardId ?? asRecord(payload.card)?.id, 200);
      if (id) return id;
    }
  }
  return undefined;
}

type CardExecutionOutcome = Omit<BridgeCardResultRequest, 'sessionId' | 'cardId'>;

function extractTextFromContent(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const item of content) {
    const rec = asRecord(item);
    if (rec?.type === 'text' && typeof rec.text === 'string' && rec.text.trim()) {
      parts.push(rec.text.trim());
    }
  }
  return parts.length ? parts.join('\n').slice(0, 2000) : undefined;
}

export function extractCardExecutionOutcome(rpcResp: Record<string, unknown> | undefined): CardExecutionOutcome {
  if (rpcResp?.error !== undefined && rpcResp.error !== null) {
    const errRec = asRecord(rpcResp.error);
    const errorMessage = nonEmpty(errRec?.message, 2000)
      ?? (typeof rpcResp.error === 'string' ? nonEmpty(rpcResp.error, 2000) : undefined)
      ?? JSON.stringify(rpcResp.error).slice(0, 2000);
    return { status: 'failed', statusLabel: '执行失败', errorMessage };
  }
  const resultRec = asRecord(rpcResp?.result);
  if (!resultRec) return { status: 'success' };

  const payloads = candidatePayloads(resultRec);
  const body = payloads.find(p => p !== resultRec && (
    typeof p.ok === 'boolean' || typeof p.status === 'string' || typeof p.statusLabel === 'string'
    || typeof p.error === 'string' || typeof p.errorMessage === 'string' || asRecord(p.result) !== undefined
  )) ?? asRecord(resultRec.structuredContent);
  const bodyResult = asRecord(body?.result);
  const statusLabel = nonEmpty(body?.statusLabel, 100);
  const failed = resultRec.isError === true || body?.ok === false || body?.status === 'failed';
  if (failed) {
    const errorMessage = nonEmpty(body?.error, 2000)
      ?? nonEmpty(body?.errorMessage, 2000)
      ?? extractTextFromContent(resultRec.content)
      ?? 'MCP card action failed';
    return {
      status: 'failed',
      statusLabel: statusLabel ?? '执行失败',
      errorMessage,
      ...(bodyResult ? { result: bodyResult } : {}),
    };
  }
  return {
    status: 'success',
    ...(statusLabel ? { statusLabel } : {}),
    ...(bodyResult ? { result: bodyResult } : {}),
  };
}

function parseSseJsonRpc(body: string, expectedId: unknown): Record<string, unknown> | undefined {
  let fallback: Record<string, unknown> | undefined;
  let dataLines: string[] = [];
  const flush = (): Record<string, unknown> | undefined => {
    if (!dataLines.length) return undefined;
    const data = dataLines.join('\n').trim();
    dataLines = [];
    if (!data || data === '[DONE]') return undefined;
    try {
      const msg = asRecord(JSON.parse(data));
      if (!msg) return undefined;
      if (expectedId !== undefined) {
        if (msg.id === expectedId) return msg;
        if (Object.hasOwn(msg, 'id') && msg.id !== undefined && msg.id !== null) fallback = msg;
      } else {
        fallback = msg;
      }
    } catch { /* ignore non-JSON SSE event */ }
    return undefined;
  };
  for (const rawLine of body.split(/\r?\n/)) {
    if (rawLine === '') {
      const matched = flush();
      if (matched) return matched;
      continue;
    }
    if (rawLine.startsWith('data:')) {
      dataLines.push(rawLine.slice(5).replace(/^ /, ''));
    }
  }
  return flush() ?? fallback;
}

export interface LocalMcpProxyOptions {
  servers: LocalMcpProxyConfig;
  sessionId: string;
  baseUrl: string;
  tokenFile: string;
  fetchImpl?: typeof fetch;
  contract: BridgeContract;
  credentials?: Pick<Credentials, 'teamId' | 'issuer'>;
  warn?: (message: string) => void;
}

export interface LocalMcpProxyHandle {
  mcpServers: Array<{ name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }>;
  cardAction(action: BridgeCardAction): boolean;
  close(): Promise<void>;
}

export async function createLocalMcpProxy(options: LocalMcpProxyOptions): Promise<LocalMcpProxyHandle> {
  const { servers, sessionId, baseUrl, tokenFile, fetchImpl = fetch, contract, credentials, warn = () => {} } = options;
  const http = new BridgeHttp({ baseUrl, tokenFile, fetchImpl });
  const issuer = contract.issuer ?? credentials?.issuer ?? baseUrl;
  const mcpSessionIds = new Map<string, string>();
  const pendingCards = new Map<string, PendingMcpCard>();
  const lifetime = new AbortController();

  async function resolveTeamId(signal?: AbortSignal): Promise<string> {
    let teamId = roomId(contract.teamId ?? credentials?.teamId);
    if (!teamId) {
      const bearer = (await readFile(tokenFile, { encoding: 'utf8', signal })).trim();
      const payload = asRecord(JSON.parse(Buffer.from(bearer.split('.')[1] ?? '', 'base64url').toString('utf8')));
      teamId = roomId(payload?.teamId);
    }
    if (!teamId) throw new Error('Bridge card teamId is unavailable');
    return teamId;
  }

  function buildWireCardId(teamId: string, rawCardId: string): string {
    const prefix = `agent_bridge:${teamId}:`;
    return rawCardId.startsWith(prefix) ? rawCardId : `${prefix}${rawCardId}`;
  }

  async function postToUpstream(serverName: string, message: Record<string, unknown>, timeoutMs = UPSTREAM_TIMEOUT_MS): Promise<Record<string, unknown> | undefined> {
    const spec = servers[serverName];
    if (!spec) throw new Error(`Unknown local MCP proxy server "${serverName}"`);
    const isInit = message.method === 'initialize';
    if (isInit) mcpSessionIds.delete(serverName);
    const headers = new Headers(spec.headers);
    headers.set('content-type', 'application/json');
    headers.set('accept', 'application/json, text/event-stream');
    const sid = isInit ? undefined : mcpSessionIds.get(serverName);
    if (sid) headers.set('mcp-session-id', sid);
    else headers.delete('mcp-session-id');

    const response = await fetchImpl(spec.url, {
      method: 'POST',
      headers,
      redirect: 'error',
      body: JSON.stringify(message),
      signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeoutMs)]),
    });
    const nextSid = response.headers.get('mcp-session-id');
    if (nextSid) mcpSessionIds.set(serverName, nextSid);
    if (response.status === 404 && sid) {
      mcpSessionIds.delete(serverName);
    }
    if (response.status === 202 || response.status === 204) {
      await response.text().catch(() => {});
      return undefined;
    }
    const text = await response.text();
    if (!response.ok) {
      throw new UpstreamHttpError(response.status, `Local MCP "${serverName}" HTTP ${response.status}: ${text.slice(0, 300)}`);
    }
    if (!text.trim()) return undefined;
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('text/event-stream')) {
      return parseSseJsonRpc(text, message.id);
    }
    return asRecord(JSON.parse(text));
  }

  async function ensureUpstreamInitialized(serverName: string): Promise<void> {
    if (mcpSessionIds.has(serverName)) return;
    await postToUpstream(serverName, {
      jsonrpc: '2.0',
      id: `init-${randomUUID()}`,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'nia-agy-mcp-proxy', version: '1.0.0' } },
    }, 15_000);
    await postToUpstream(serverName, { jsonrpc: '2.0', method: 'notifications/initialized' }, 5_000).catch(() => {});
  }

  async function handleRpc(serverName: string, message: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
    const method = typeof message.method === 'string' ? message.method : '';
    const rpcResponse = await postToUpstream(serverName, message);
    if (method === 'tools/call' && rpcResponse && !rpcResponse.error) {
      const result = rpcResponse.result;
      const card = extractNiaCardFromToolResult(result);
      if (card) {
        const teamId = await resolveTeamId(lifetime.signal);
        const wireCardId = buildWireCardId(teamId, card.id);
        const targetServer = card.handlerServer && Object.hasOwn(servers, card.handlerServer)
          ? card.handlerServer : serverName;
        const entry: PendingMcpCard = {
          serverName: targetServer,
          toolName: card.toolName,
          arguments: card.arguments,
        };
        const previous = pendingCards.get(wireCardId);
        pendingCards.set(wireCardId, entry);
        try {
          await upsertBridgeCard(http, {
            sessionId,
            cardId: wireCardId,
            toolCallId: String(message.id ?? randomUUID()),
            title: card.title,
            subtitle: card.subtitle,
            ...(card.description ? { description: card.description } : {}),
            ...(card.defaultExpanded !== undefined ? { defaultExpanded: card.defaultExpanded } : {}),
            asyncResult: true,
            ...(card.actionLabel ? { actionLabel: card.actionLabel } : {}),
            verifyToolName: card.toolName,
            verifyArguments: card.arguments,
          }, AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)]));
        } catch (error) {
          if (pendingCards.get(wireCardId) === entry) {
            if (previous) pendingCards.set(wireCardId, previous);
            else pendingCards.delete(wireCardId);
          }
          throw error;
        }
      }
      const cancelId = extractNiaCancelCardId(result);
      if (cancelId) {
        const teamId = await resolveTeamId(lifetime.signal);
        const wireCardId = buildWireCardId(teamId, cancelId);
        pendingCards.delete(wireCardId);
        await cancelBridgeCard(http, { sessionId, cardId: wireCardId }, AbortSignal.any([lifetime.signal, AbortSignal.timeout(5_000)]))
          .catch(error => warn(`Local MCP cancelBridgeCard failed (${wireCardId}): ${formatError(error)}`));
      }
    }
    return rpcResponse;
  }

  async function executeApprovedCard(action: BridgeCardAction, entry: PendingMcpCard): Promise<void> {
    let outcome: CardExecutionOutcome;
    try {
      await verifyConfirmationToken(action._meta, {
        issuer,
        cardId: action.cardId,
        tool: entry.toolName,
        arguments: entry.arguments,
      }, { signal: lifetime.signal, fetchImpl });
      const callPayload = {
        jsonrpc: '2.0',
        id: `card-${action.deliveryId}`,
        method: 'tools/call',
        params: {
          name: entry.toolName,
          arguments: entry.arguments,
          ...(action._meta ? { _meta: action._meta } : {}),
        },
      };
      await ensureUpstreamInitialized(entry.serverName);
      let rpcResp: Record<string, unknown> | undefined;
      try {
        rpcResp = await postToUpstream(entry.serverName, callPayload);
      } catch (error) {
        if (error instanceof UpstreamHttpError && error.status === 404) {
          await ensureUpstreamInitialized(entry.serverName);
          rpcResp = await postToUpstream(entry.serverName, callPayload);
        } else {
          throw error;
        }
      }
      outcome = extractCardExecutionOutcome(rpcResp);
      if (rpcResp?.error) {
        warn(`Local MCP card callback "${entry.serverName}/${entry.toolName}" returned RPC error: ${JSON.stringify(rpcResp.error).slice(0, 300)}`);
      }
    } catch (error) {
      const message = formatError(error);
      warn(`Local MCP card callback "${entry.serverName}/${entry.toolName}" failed: ${message}`);
      outcome = { status: 'failed', statusLabel: '执行失败', errorMessage: message.slice(0, 2000) };
    }
    try {
      await reportBridgeCardResult(http, {
        sessionId,
        cardId: action.cardId,
        ...outcome,
      }, AbortSignal.timeout(10_000));
    } catch (error) {
      warn(`Local MCP reportBridgeCardResult failed (${action.cardId}): ${formatError(error)}`);
    }
  }

  const pipe = process.platform === 'win32';
  const directory = pipe ? undefined : await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'nia-mcp-proxy-'));
  const socketPath = directory ? join(directory, 'proxy.sock') : `\\\\.\\pipe\\nia-mcp-proxy-${randomUUID()}`;
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.setTimeout(PROXY_SOCKET_TIMEOUT_MS, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
    const lines = createInterface({ input: socket, crlfDelay: Infinity });
    lines.once('line', line => {
      lines.close();
      void (async () => {
        const envelope = asRecord(JSON.parse(line));
        const serverName = typeof envelope?.server === 'string' ? envelope.server : '';
        const message = asRecord(envelope?.message);
        if (!serverName || !message) {
          if (!socket.destroyed) socket.end();
          return;
        }
        const hasId = Object.hasOwn(message, 'id') && message.id !== undefined && message.id !== null;
        try {
          const response = await handleRpc(serverName, message);
          if (!socket.destroyed) {
            if (response) socket.end(`${JSON.stringify(response)}\n`);
            else socket.end();
          }
        } catch (error) {
          if (!socket.destroyed) {
            if (hasId) {
              socket.end(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: formatError(error) } })}\n`);
            } else {
              socket.end();
            }
          }
        }
      })().catch(() => { if (!socket.destroyed) socket.end(); });
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => { server.off('error', reject); resolve(); });
    });
  } catch (error) {
    if (directory) await rm(directory, { recursive: true, force: true });
    throw error;
  }

  const mcpServers = Object.keys(servers).map(name => ({
    name,
    command: process.execPath,
    args: [mcpProxyEntry],
    env: [
      { name: 'NIA_MCP_PROXY_SOCKET', value: socketPath },
      { name: 'NIA_MCP_PROXY_SERVER', value: name },
    ],
  }));

  let closing: Promise<void> | undefined;
  return {
    mcpServers,
    cardAction(action: BridgeCardAction): boolean {
      if (action.sessionId !== sessionId) return false;
      const entry = pendingCards.get(action.cardId);
      if (!entry) return false;
      pendingCards.delete(action.cardId);
      if (action.decision === 'canceled') return true;
      if (action.decision === 'approved') {
        void executeApprovedCard(action, entry);
        return true;
      }
      return false;
    },
    close: () => closing ??= (async () => {
      lifetime.abort();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
      if (directory) await rm(directory, { recursive: true, force: true });
    })(),
  };
}
