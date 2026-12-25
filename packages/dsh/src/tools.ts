import type { BridgeTool, ToolResult } from '@nia-teams/agent-bridge-core';

const MAX_SEARCH_RESULTS = 25;
const MAX_SUMMARY_LENGTH = 200;

export const NIA_SEARCH_TOOLS_NAME = 'nia_search_tools';
export const NIA_CALL_TOOL_NAME = 'nia_call_tool';

export const NIA_SEARCH_TOOLS_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    query: { type: 'string' },
    namespace: { type: 'string' },
  },
  additionalProperties: false,
};

export const NIA_SEARCH_TOOLS_DESCRIPTION =
  'Discover deferred platform tools and their argument schemas. Available tools may change mid-session (e.g. newly connected devices or MCP servers). Omit query and namespace to list all deferred tools (name, namespace, summary); pass query or namespace to get full schemas.';

export const NIA_CALL_TOOL_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    arguments: { type: 'object' },
  },
  required: ['name', 'arguments'],
  additionalProperties: false,
};

export const NIA_CALL_TOOL_DESCRIPTION =
  'Call a platform tool by its exact name with arguments matching its schema.';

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

export function searchDeferredTools(
  allTools: readonly BridgeTool[],
  args: Record<string, unknown>,
): string {
  if (
    (args.query !== undefined && typeof args.query !== 'string') ||
    (args.namespace !== undefined && typeof args.namespace !== 'string')
  ) {
    throw new Error('Unknown platform tool or invalid arguments');
  }
  const deferred = allTools.filter(tool => tool.deferLoading === true);
  const namespace = typeof args.namespace === 'string' ? args.namespace.trim() : '';
  const terms =
    typeof args.query === 'string' ? args.query.toLowerCase().trim().split(/\s+/).filter(Boolean) : [];
  if (!namespace && terms.length === 0) {
    return JSON.stringify(
      deferred.map(({ name, namespace: ns, description }) => ({
        name,
        namespace: ns,
        description: summarizeDescription(description),
      })),
    );
  }
  const normalizedQuery = terms.join(' ');
  const matches = deferred.filter(
    tool =>
      (!namespace || namespace === tool.namespace) &&
      terms.every(term => `${tool.name} ${tool.namespace ?? ''} ${tool.description ?? ''}`.toLowerCase().includes(term)),
  );
  if (terms.length > 0) {
    matches.sort((a, b) => searchRank(a, normalizedQuery, terms) - searchRank(b, normalizedQuery, terms));
  }
  if (matches.length <= MAX_SEARCH_RESULTS) {
    return JSON.stringify(matches);
  }
  const remaining = matches.slice(MAX_SEARCH_RESULTS);
  return JSON.stringify({
    tools: matches.slice(0, MAX_SEARCH_RESULTS),
    total: matches.length,
    remainingCount: remaining.length,
    remaining: remaining.map(({ name, namespace: ns }) => ({ name, namespace: ns })),
  });
}

export function formatToolResult(result: ToolResult): string {
  const content = result?.content;
  let text: string;
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      const rec = asRecord(item);
      if (rec?.type === 'text' && typeof rec.text === 'string') {
        parts.push(rec.text);
      } else if (rec) {
        parts.push(JSON.stringify(rec));
      } else if (item !== undefined && item !== null) {
        parts.push(String(item));
      }
    }
    text = parts.join('\n');
  } else {
    text = content === undefined || content === null ? '' : JSON.stringify(content);
  }
  if (result?.isError) {
    throw new Error(text || 'Nia platform tool failed');
  }
  return text;
}
