// Loaded by Pi from the installed dist directory. Keep the API structural and
// self-contained (Node built-ins only) to avoid binding this extension to a
// particular Pi package scope, loader, or release.
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';

interface BridgeTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  namespace?: string;
  deferLoading?: boolean;
}

interface ToolResult {
  content: string | Array<Record<string, unknown>>;
  isError?: boolean;
}

type PiContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

interface ToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(
    toolCallId: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ content: PiContentBlock[]; details: Record<string, never> }>;
}

interface ExtensionApi {
  registerTool(tool: ToolDefinition): void;
}

const MAX_SEARCH_RESULTS = 25;
const MAX_SUMMARY_LENGTH = 200;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function summarizeDescription(description: unknown): string {
  const first =
    (typeof description === 'string' ? description : '')
      .split(/\r?\n/)
      .find(line => line.trim())
      ?.trim() ?? '';
  const chars = Array.from(first);
  return chars.length > MAX_SUMMARY_LENGTH
    ? `${chars.slice(0, MAX_SUMMARY_LENGTH - 3).join('')}...`
    : first;
}

function searchRank(tool: BridgeTool, normalizedQuery: string, terms: string[]): number {
  const name = (typeof tool.name === 'string' ? tool.name : '').toLowerCase();
  const namespace = (typeof tool.namespace === 'string' ? tool.namespace : '').toLowerCase();
  if (name === normalizedQuery) return 0;
  if (namespace === normalizedQuery) return 1;
  if (terms.every(term => name.includes(term))) return 2;
  if (terms.every(term => name.includes(term) || namespace.includes(term))) return 3;
  if (terms.some(term => name.includes(term) || namespace.includes(term))) return 4;
  return 5;
}

function readContext<T>(socketPath: string, mode: 'catalog' | 'turn', signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
      return;
    }
    const socket = createConnection(socketPath);
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => {
      const reason = signal?.reason instanceof Error ? signal.reason : new Error('MCP session context aborted');
      socket.destroy(reason);
      finish(() => reject(reason));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.setTimeout(23_000, () => {
      const err = new Error('MCP session context timed out');
      socket.destroy(err);
      finish(() => reject(err));
    });
    socket.once('connect', () => socket.write(`${mode}\n`));
    socket.once('error', error => finish(() => reject(error)));
    socket.once('close', () => finish(() => reject(new Error('MCP session context closed'))));
    createInterface({ input: socket, crlfDelay: Infinity }).once('line', line => {
      try {
        const parsed = JSON.parse(line) as T;
        finish(() => resolve(parsed));
      } catch (error) {
        finish(() => reject(error));
      } finally {
        socket.destroy();
      }
    });
  });
}

function normalizeBaseUrl(raw: string): string {
  const parsed = new URL(raw);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('Invalid Nia Bridge server URL');
  }
  return parsed.origin;
}

function signalWithTimeout(ms: number, signal?: AbortSignal): AbortSignal {
  return signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
}

async function readBearerToken(tokenFile: string, signal: AbortSignal): Promise<string> {
  const token = (await readFile(tokenFile, { encoding: 'utf8', signal })).trim();
  if (!token || /\s/.test(token)) throw new Error('Invalid Bridge bearer token file');
  return token;
}

async function bridgeJson<T>(
  baseUrl: string,
  tokenFile: string,
  route: string,
  signal: AbortSignal,
  body?: object,
): Promise<T> {
  const send = async (): Promise<Response> => {
    const token = await readBearerToken(tokenFile, signal);
    const headers = new Headers({ Authorization: `Bearer ${token}` });
    if (body) headers.set('Content-Type', 'application/json');
    return fetch(`${baseUrl}/api/bridge/${route}`, {
      method: body ? 'POST' : 'GET',
      headers,
      redirect: 'error',
      signal,
      body: body ? JSON.stringify(body) : undefined,
    });
  };
  let response = await send();
  // Only retry a definite authentication rejection. An ambiguous failure can have side effects.
  if (response.status === 401) {
    await response.body?.cancel();
    response = await send();
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Nia Bridge ${route.split('?')[0]} failed (HTTP ${response.status})`);
  }
  return (await response.json()) as T;
}

function toContentBlocks(content: ToolResult['content']): PiContentBlock[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (!Array.isArray(content)) return [{ type: 'text', text: '' }];
  const blocks: PiContentBlock[] = [];
  for (const item of content) {
    const record = asRecord(item);
    if (!record) {
      blocks.push({ type: 'text', text: String(item ?? '') });
      continue;
    }
    if (record.type === 'text' && typeof record.text === 'string') {
      blocks.push({ type: 'text', text: record.text });
    } else if (
      record.type === 'image' &&
      typeof record.data === 'string' &&
      typeof record.mimeType === 'string'
    ) {
      blocks.push({ type: 'image', data: record.data, mimeType: record.mimeType });
    } else {
      blocks.push({ type: 'text', text: JSON.stringify(record) });
    }
  }
  return blocks.length ? blocks : [{ type: 'text', text: '' }];
}

function extractErrorText(blocks: PiContentBlock[]): string {
  return blocks
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map(block => block.text)
    .join('\n')
    .trim();
}

export default async function niaBridgeExtension(pi: ExtensionApi): Promise<void> {
  const socketPath = process.env.NIA_BRIDGE_MCP_SOCKET ?? '';
  const sessionId = process.env.NIA_BRIDGE_SESSION_ID ?? '';
  const serverUrl = process.env.NIA_BRIDGE_SERVER_URL ?? '';
  const tokenFile = process.env.NIA_BRIDGE_TOKEN_FILE ?? '';
  if (!socketPath || !/^[a-f\d]{24}$/i.test(sessionId) || !serverUrl || !tokenFile) {
    throw new Error('Missing Nia Bridge MCP session environment');
  }
  const baseUrl = normalizeBaseUrl(serverUrl);

  const initial = await readContext<{ tools?: unknown }>(socketPath, 'catalog', AbortSignal.timeout(15_000));
  if (!Array.isArray(initial?.tools)) throw new Error('Invalid Nia Bridge tool catalog');
  let catalog = initial.tools as BridgeTool[];
  let refreshing: Promise<BridgeTool[]> | undefined;

  const refreshCatalog = (signal?: AbortSignal): Promise<BridgeTool[]> =>
    (refreshing ??= bridgeJson<{ tools?: unknown }>(
      baseUrl,
      tokenFile,
      `contract?sessionId=${encodeURIComponent(sessionId)}&toolsOnly=1`,
      signalWithTimeout(30_000, signal),
    )
      .then(response => {
        if (!Array.isArray(response?.tools)) throw new Error('Invalid Bridge tool catalog');
        catalog = response.tools as BridgeTool[];
        return catalog;
      })
      .finally(() => {
        refreshing = undefined;
      }));

  const invokeTool = async (
    name: string,
    args: Record<string, unknown>,
    toolCallId: string,
    signal?: AbortSignal,
  ): Promise<{ content: PiContentBlock[]; details: Record<string, never> }> => {
    const turnCtx = await readContext<{ turnId?: string }>(socketPath, 'turn', signal);
    const turnId = turnCtx?.turnId;
    if (!turnId) throw new Error('No active Nia turn');
    const result = await bridgeJson<ToolResult>(
      baseUrl,
      tokenFile,
      'tool-call',
      signalWithTimeout(120_000, signal),
      {
        sessionId,
        turnId,
        toolCallId: typeof toolCallId === 'string' && toolCallId.length > 0 && toolCallId.length <= 256 ? toolCallId : randomUUID(),
        name,
        arguments: args,
      },
    );
    const blocks = toContentBlocks(result?.content ?? '');
    if (result?.isError) {
      throw new Error(extractErrorText(blocks) || 'Nia platform tool failed');
    }
    return { content: blocks, details: {} };
  };

  for (const tool of catalog) {
    if (tool.deferLoading !== false) continue;
    pi.registerTool({
      name: tool.name,
      label: tool.name,
      description: tool.description ?? '',
      parameters: tool.inputSchema ?? { type: 'object', properties: {} },
      async execute(toolCallId, args, signal) {
        return invokeTool(tool.name, asRecord(args) ?? {}, toolCallId, signal);
      },
    });
  }

  pi.registerTool({
    name: 'nia_search_tools',
    label: 'nia_search_tools',
    description:
      'Discover deferred platform tools and their argument schemas. Available tools may change mid-session (e.g. newly connected devices or MCP servers). Omit query and namespace to list all deferred tools (name, namespace, summary); pass query or namespace to get full schemas.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        namespace: { type: 'string' },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId, rawArgs, signal) {
      const args = asRecord(rawArgs) ?? {};
      if (
        (args.query !== undefined && typeof args.query !== 'string') ||
        (args.namespace !== undefined && typeof args.namespace !== 'string')
      ) {
        throw new Error('Unknown platform tool or invalid arguments');
      }
      const all = await refreshCatalog(signal);
      const deferred = all.filter(tool => tool.deferLoading === true);
      const namespace = typeof args.namespace === 'string' ? args.namespace.trim() : '';
      const terms =
        typeof args.query === 'string' ? args.query.toLowerCase().trim().split(/\s+/).filter(Boolean) : [];
      if (!namespace && terms.length === 0) {
        const summaries = deferred.map(({ name, namespace: ns, description }) => ({
          name,
          namespace: ns,
          description: summarizeDescription(description),
        }));
        return { content: [{ type: 'text', text: JSON.stringify(summaries) }], details: {} };
      }
      const normalizedQuery = terms.join(' ');
      const matches = deferred.filter(
        tool =>
          (!namespace || namespace === tool.namespace) &&
          terms.every(term =>
            `${tool.name} ${tool.namespace ?? ''} ${tool.description ?? ''}`.toLowerCase().includes(term),
          ),
      );
      if (terms.length > 0) {
        matches.sort((a, b) => searchRank(a, normalizedQuery, terms) - searchRank(b, normalizedQuery, terms));
      }
      if (matches.length <= MAX_SEARCH_RESULTS) {
        return { content: [{ type: 'text', text: JSON.stringify(matches) }], details: {} };
      }
      const remaining = matches.slice(MAX_SEARCH_RESULTS);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              tools: matches.slice(0, MAX_SEARCH_RESULTS),
              total: matches.length,
              remainingCount: remaining.length,
              remaining: remaining.map(({ name, namespace: ns }) => ({ name, namespace: ns })),
            }),
          },
        ],
        details: {},
      };
    },
  });

  pi.registerTool({
    name: 'nia_call_tool',
    label: 'nia_call_tool',
    description: 'Call a platform tool by its exact name with arguments matching its schema.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        arguments: { type: 'object' },
      },
      required: ['name', 'arguments'],
      additionalProperties: false,
    },
    async execute(toolCallId, rawArgs, signal) {
      const args = asRecord(rawArgs);
      const name = args?.name;
      const toolArgs = asRecord(args?.arguments);
      if (typeof name !== 'string' || !name || !toolArgs) {
        throw new Error('Unknown platform tool or invalid arguments');
      }
      const hasTool = (list: BridgeTool[]) => list.some(tool => tool.name === name);
      if (!hasTool(catalog)) {
        const refreshed = await refreshCatalog(signal);
        if (!hasTool(refreshed)) {
          throw new Error('Unknown platform tool or invalid arguments');
        }
      }
      return invokeTool(name, toolArgs, toolCallId, signal);
    },
  });
}
