import { isDeepStrictEqual } from 'node:util';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { BridgeToolDefinition, ToolCallResult } from '@nia-teams/agent-bridge-core';
import { isObject } from './acp-client.js';

interface ToolContext {
  signal: AbortSignal;
  callTool(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolCallResult>;
}
interface Scope {
  tools: BridgeToolDefinition[];
  current(): ToolContext | undefined;
}

type RequestId = string | number;
interface RegisteredScope {
  scope: Scope;
  inFlight: Map<RequestId, AbortController>;
  listeners: Set<ServerResponse>;
}
const isRequestId = (id: unknown): id is RequestId =>
  typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));

const MAX_BODY_BYTES = 512 * 1024;
const serverInfo = { name: 'nia-teams', version: '0.3.9' };
const reply = (res: ServerResponse, status: number, value: unknown) => {
  if (!res.destroyed) res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
};
const rpcError = (res: ServerResponse, id: RequestId | null, code: number, message: string) =>
  reply(res, 200, { jsonrpc: '2.0', id, error: { code, message } });
const toolError = (text: string) => ({ isError: true, content: [{ type: 'text', text }] });

/** Session-scoped capabilities grant tool access only while a GroupChat turn is active. */
export class McpRelay {
  private readonly scopes = new Map<string, RegisteredScope>();
  private server?: Server;
  private url?: string;
  async start(): Promise<void> {
    if (this.server) return;
    const server = createServer((req, res) => {
      void this.handle(req, res).catch(() => reply(res, 500, { error: 'MCP request failed' }));
    });
    this.server = server;
    try { await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); }); }); }
    catch (error) { this.server = undefined; throw error; }
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Invalid local MCP endpoint');
    this.url = `http://127.0.0.1:${address.port}/mcp`;
  }
  register(scope: Scope) {
    const url = this.url;
    if (!url) throw new Error('MCP relay is not started');
    const token = randomBytes(32).toString('base64url');
    const listeners = new Set<ServerResponse>();
    this.scopes.set(token, { scope, inFlight: new Map(), listeners });
    return {
      url, token,
      mcpServer: { type: 'http' as const, name: serverInfo.name, url, headers: [{ name: 'Authorization', value: `Bearer ${token}` }] },
      updateTools: (tools: BridgeToolDefinition[]) => {
        if (isDeepStrictEqual(scope.tools, tools)) return;
        scope.tools = tools;
        for (const listener of listeners) {
          if (!listener.write('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n')) listener.destroy();
        }
      },
      revoke: () => this.revoke(token),
    };
  }
  private revoke(token: string): void {
    const registered = this.scopes.get(token);
    if (!registered) return;
    this.scopes.delete(token);
    for (const call of registered.inFlight.values()) call.abort(new Error('MCP scope revoked'));
    registered.inFlight.clear();
    for (const listener of registered.listeners) listener.end();
    registered.listeners.clear();
  }
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.url !== '/mcp') { reply(res, 404, { error: 'Not found' }); return; }
    const token = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? '')?.[1];
    const registered = token && this.scopes.get(token);
    if (!registered) { reply(res, 403, { error: 'Invalid MCP scope' }); return; }
    if (req.method === 'GET') {
      if (!req.headers.accept?.includes('text/event-stream')) { reply(res, 406, { error: 'Expected text/event-stream' }); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.flushHeaders();
      registered.listeners.add(res);
      res.once('close', () => registered.listeners.delete(res));
      return;
    }
    if (req.method === 'DELETE') { reply(res, 200, {}); return; }
    if (req.method !== 'POST') {
      res.setHeader('allow', 'GET, POST, DELETE');
      reply(res, 405, { error: 'Method not allowed' });
      return;
    }

    const chunks: Buffer[] = [];
    let size = 0;
    // Keep the socket writable long enough to return 413 when iteration stops early.
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        res.setHeader('connection', 'close');
        res.once('finish', () => req.destroy());
        reply(res, 413, { error: 'MCP request too large' });
        return;
      }
      chunks.push(chunk);
    }
    if (this.scopes.get(token) !== registered) { reply(res, 403, { error: 'Invalid MCP scope' }); return; }

    let body: unknown;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { rpcError(res, null, -32700, 'Parse error'); return; }
    if (!isObject(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
      rpcError(res, null, -32600, 'Invalid request');
      return;
    }
    const { id, method, params } = body;
    const { scope, inFlight } = registered;
    if (!Object.hasOwn(body, 'id')) {
      if (method === 'notifications/cancelled' && isObject(params) && isRequestId(params.requestId)) {
        inFlight.get(params.requestId)?.abort(new Error('MCP tool call canceled'));
      }
      res.writeHead(202).end();
      return;
    }
    if (!isRequestId(id)) { rpcError(res, null, -32600, 'Invalid request ID'); return; }
    if (params !== undefined && !isObject(params)) { rpcError(res, id, -32602, 'Invalid params'); return; }
    const respond = (result: unknown) => reply(res, 200, { jsonrpc: '2.0', id, result });
    switch (method) {
      case 'initialize':
        respond({ protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26', capabilities: { tools: { listChanged: true } }, serverInfo });
        return;
      case 'ping': respond({}); return;
      case 'tools/list':
        respond({ tools: scope.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
        return;
      case 'tools/call': {
        const name = params?.name;
        const args = params?.arguments;
        if (typeof name !== 'string' || !scope.tools.some(tool => tool.name === name) || (args !== undefined && !isObject(args))) {
          rpcError(res, id, -32602, 'Invalid tool name or arguments');
          return;
        }
        if (inFlight.has(id)) { rpcError(res, id, -32600, 'Request ID is already in use'); return; }
        const context = scope.current();
        if (!context || context.signal.aborted) { respond(toolError('Inactive tool scope')); return; }
        const controller = new AbortController();
        const signal = AbortSignal.any([context.signal, controller.signal]);
        inFlight.set(id, controller);
        try {
          const result = await context.callTool(name, args ?? {}, signal);
          signal.throwIfAborted();
          respond({ ...(result.isError ? { isError: true } : {}), content: [{ type: 'text', text: result.content }] });
        } catch (error) {
          const message = error instanceof Error || isObject(error) ? error.message : undefined;
          respond(toolError(typeof message === 'string' && message ? message : 'GroupChat tool failed'));
        } finally {
          inFlight.delete(id);
        }
        return;
      }
      default: rpcError(res, id, -32601, 'Method not found');
    }
  }
  async close(): Promise<void> {
    for (const token of this.scopes.keys()) this.revoke(token);
    const server = this.server; this.server = undefined; this.url = undefined;
    if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  }
}
