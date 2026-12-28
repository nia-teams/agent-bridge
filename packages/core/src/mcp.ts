import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { BridgeHttp, callBridgeTool, fetchBridgeTools } from './http-uplink.js';
import { isBridgeSessionId } from './session-worker.js';
import type { BridgeTool, ToolResult } from './types.js';

export const mcpEntry = fileURLToPath(new URL('./mcp-bin.js', import.meta.url));
const modes = ['catalog', 'turn'] as const;
type Mode = typeof modes[number];
interface McpSessionContext { tools: BridgeTool[]; getTurnId(): Promise<string> }

/** Sockets pass only local metadata; HTTP tool calls originate in the stdio process. */
export async function createMcpSession(context: McpSessionContext): Promise<{ socketPath: string; toolNames: string[]; close(): Promise<void> }> {
  const pipe = process.platform === 'win32';
  const directory = pipe ? undefined : await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'nia-mcp-'));
  const socketPath = directory ? join(directory, 'mcp.sock') : `\\\\.\\pipe\\nia-mcp-${randomUUID()}`;
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.setTimeout(22_000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
    const lines = createInterface({ input: socket, crlfDelay: Infinity });
    lines.once('line', line => {
      lines.close();
      void (async () => {
        let body: unknown;
        if (line === 'catalog') body = { tools: context.tools };
        else if (line === 'turn') body = { turnId: await context.getTurnId() };
        if (!socket.destroyed) socket.end(JSON.stringify(body ?? {}) + '\n');
      })().catch(() => { if (!socket.destroyed) socket.end('{}\n'); });
    });
  });
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socketPath, () => { server.off('error', reject); resolve(); }); });
  } catch (error) {
    if (directory) await rm(directory, { recursive: true, force: true });
    throw error;
  }
  let closing: Promise<void> | undefined;
  return { socketPath, toolNames: listedTools(context.tools).map(tool => tool.name), close: () => closing ??= (async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (directory) await rm(directory, { recursive: true, force: true });
  })() };
}

function readContext<T>(socketPath: string, mode: Mode): Promise<T> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    socket.setTimeout(23_000, () => socket.destroy(new Error('MCP session context timed out')));
    socket.once('connect', () => socket.write(`${mode}\n`));
    socket.once('error', reject);
    socket.once('close', () => reject(new Error('MCP session context closed')));
    createInterface({ input: socket, crlfDelay: Infinity }).once('line', line => {
      try { resolve(JSON.parse(line) as T); } catch (error) { reject(error); }
      finally { socket.destroy(); }
    });
  });
}
const MAX_SEARCH_RESULTS = 25;
const MAX_SUMMARY_LENGTH = 200;
const summarizeDescription = (description: unknown): string => {
  const first = (typeof description === 'string' ? description : '').split(/\r?\n/).find(line => line.trim())?.trim() ?? '';
  const chars = Array.from(first);
  return chars.length > MAX_SUMMARY_LENGTH ? `${chars.slice(0, MAX_SUMMARY_LENGTH - 3).join('')}...` : first;
};
const searchRank = (tool: BridgeTool, normalizedQuery: string, terms: string[]): number => {
  const name = (typeof tool.name === 'string' ? tool.name : '').toLowerCase();
  const namespace = (typeof tool.namespace === 'string' ? tool.namespace : '').toLowerCase();
  if (name === normalizedQuery) return 0;
  if (namespace === normalizedQuery) return 1;
  if (terms.every(term => name.includes(term))) return 2;
  if (terms.every(term => name.includes(term) || namespace.includes(term))) return 3;
  if (terms.some(term => name.includes(term) || namespace.includes(term))) return 4;
  return 5;
};
const objectSchema = (properties: object) => ({ type: 'object', properties, additionalProperties: false });
const progressive = [
  { name: 'nia_search_tools',
    description: 'Discover deferred platform tools and their argument schemas. Available tools may change mid-session (e.g. newly connected devices or MCP servers). Omit query and namespace to list all deferred tools (name, namespace, summary); pass query or namespace to get full schemas.',
    inputSchema: objectSchema({ query: { type: 'string' }, namespace: { type: 'string' } }) },
  { name: 'nia_call_tool', description: 'Call a platform tool by its exact name with arguments matching its schema.',
    inputSchema: { ...objectSchema({ name: { type: 'string' }, arguments: { type: 'object' } }), required: ['name', 'arguments'] } },
];
const listedTools = (tools: BridgeTool[]) => [...tools.filter(tool => tool.deferLoading === false)
  .map(({ name, inputSchema, description }) => ({ name, inputSchema, description })), ...progressive];
const text = (value: string, isError?: boolean) => ({ content: [{ type: 'text', text: value }], ...(isError ? { isError } : {}) });
const asRecord = (value: unknown): Record<string, unknown> | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const toMcpResult = ({ content, isError }: ToolResult) => typeof content === 'string' ? text(content, isError) : { content, ...(isError ? { isError } : {}) };

export interface StdioMcpOptions {
  sessionId: string; baseUrl: string; tokenFile: string; socketPath: string;
  input?: Readable; output?: Writable;
}
export async function runStdioMcp(options: StdioMcpOptions): Promise<void> {
  const { sessionId, socketPath, input = process.stdin, output = process.stdout } = options;
  if (!isBridgeSessionId(sessionId) || !socketPath || !options.tokenFile) throw new Error('Invalid MCP session configuration');
  const http = new BridgeHttp(options);
  const lifetime = new AbortController();
  const tasks = new Set<Promise<void>>();
  const lines = createInterface({ input, crlfDelay: Infinity });
  let catalog: BridgeTool[] | undefined;
  let initialCatalog: Promise<BridgeTool[]> | undefined;
  let refreshing: Promise<BridgeTool[]> | undefined;
  const loadCatalog = (): Promise<BridgeTool[]> => catalog ? Promise.resolve(catalog) : initialCatalog ??= readContext<{ tools: BridgeTool[] }>(socketPath, 'catalog')
    .then(response => {
      if (!Array.isArray(response.tools)) throw new Error('Invalid catalog');
      return catalog ??= response.tools;
    })
    .finally(() => { initialCatalog = undefined; });
  const refreshCatalog = (): Promise<BridgeTool[]> => refreshing ??= fetchBridgeTools(http, sessionId, lifetime.signal)
    .then(fresh => {
      catalog = fresh;
      return fresh;
    })
    .finally(() => { refreshing = undefined; });
  const write = (frame: object) => output.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  async function receive(line: string): Promise<void> {
    let request: Record<string, unknown> | undefined;
    try { request = asRecord(JSON.parse(line)); }
    catch { write({ id: null, error: { code: -32700, message: 'Invalid JSON' } }); return; }
    if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      write({ id: request?.id ?? null, error: { code: -32600, message: 'Invalid request' } }); return;
    }
    const { id, method } = request;
    if (id === undefined) return;
    const params = asRecord(request.params) ?? {};
    const result = (value: unknown) => write({ id, result: value });
    try {
      if (method === 'initialize') result({ protocolVersion: ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'].includes(String(params.protocolVersion)) ? params.protocolVersion : '2024-11-05',
        capabilities: { tools: {} }, serverInfo: { name: 'nia', version: '0.4.0-next.0' } });
      else if (method === 'ping') result({});
      else if (method === 'tools/list') result({ tools: listedTools(await loadCatalog()) });
      else if (method === 'tools/call') {
        const args = params.arguments === undefined ? {} : asRecord(params.arguments);
        if (!args) { result(text('Unknown platform tool or invalid arguments', true)); return; }
        if (params.name === 'nia_search_tools') {
          if ((args.query !== undefined && typeof args.query !== 'string') ||
              (args.namespace !== undefined && typeof args.namespace !== 'string')) {
            result(text('Unknown platform tool or invalid arguments', true)); return;
          }
          const all = await refreshCatalog();
          const deferred = all.filter(tool => tool.deferLoading === true);
          const namespace = typeof args.namespace === 'string' ? args.namespace.trim() : '';
          const terms = typeof args.query === 'string' ? args.query.toLowerCase().trim().split(/\s+/).filter(Boolean) : [];
          if (!namespace && terms.length === 0) {
            result(text(JSON.stringify(deferred.map(({ name, namespace: ns, description }) => ({
              name, namespace: ns, description: summarizeDescription(description),
            })))));
            return;
          }
          const normalizedQuery = terms.join(' ');
          const matches = deferred.filter(tool => (!namespace || namespace === tool.namespace) &&
            terms.every(term => `${tool.name} ${tool.namespace} ${tool.description}`.toLowerCase().includes(term)));
          if (terms.length > 0) matches.sort((a, b) => searchRank(a, normalizedQuery, terms) - searchRank(b, normalizedQuery, terms));
          if (matches.length <= MAX_SEARCH_RESULTS) {
            result(text(JSON.stringify(matches)));
            return;
          }
          const remaining = matches.slice(MAX_SEARCH_RESULTS);
          result(text(JSON.stringify({
            tools: matches.slice(0, MAX_SEARCH_RESULTS),
            total: matches.length,
            remainingCount: remaining.length,
            remaining: remaining.map(({ name, namespace: ns }) => ({ name, namespace: ns })),
          })));
          return;
        }
        const indirect = params.name === 'nia_call_tool';
        const name = indirect ? args.name : params.name;
        const arguments_ = indirect ? asRecord(args.arguments) : args;
        if (typeof name !== 'string' || !name || !arguments_) {
          result(text('Unknown platform tool or invalid arguments', true)); return;
        }
        const hasTool = (list: BridgeTool[]) => list.some(tool => tool.name === name && (indirect || tool.deferLoading === false));
        let all = await loadCatalog();
        if (!hasTool(all)) {
          if (!indirect) { result(text('Unknown platform tool or invalid arguments', true)); return; }
          all = await refreshCatalog();
          if (!hasTool(all)) { result(text('Unknown platform tool or invalid arguments', true)); return; }
        }
        const { turnId } = await readContext<{ turnId?: string }>(socketPath, 'turn');
        if (!turnId) { result(text('No active Nia turn', true)); return; }
        result(toMcpResult(await callBridgeTool(http, sessionId, { turnId, toolCallId: randomUUID(), name, arguments: arguments_ }, lifetime.signal)));
      } else write({ id, error: { code: -32601, message: 'Unsupported MCP method' } });
    } catch { result(text('Nia tool request failed', true)); }
  }
  for await (const line of lines) {
    const task = receive(line);
    tasks.add(task);
    void task.then(() => tasks.delete(task), () => tasks.delete(task));
  }
  lifetime.abort();
  await Promise.allSettled(tasks);
}
