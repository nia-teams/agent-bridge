export interface OllamaMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export const DEFAULT_HOST = 'http://127.0.0.1:11434';
const MAX_RECORD = 1024 * 1024;
export const MAX_REPLY = 32 * 1024;

export function normalizeHost(input = DEFAULT_HOST): string {
  const value = input.trim();
  let url: URL;
  try { url = new URL(value.includes('://') ? value : `http://${value}`); }
  catch { throw new Error('Ollama host must be an HTTP or HTTPS URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Ollama host must be an HTTP or HTTPS URL without credentials, a query, or a fragment');
  }
  if (!value.includes('://') && !/^([^/]+:\d+)(?:\/|$)/u.test(value)) url.port = '11434';
  return url.href.replace(/\/+$/, '');
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function decode(line: string): unknown {
  try { return JSON.parse(line); }
  catch { throw new Error('Ollama returned malformed JSON'); }
}

async function* lines(body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffered = '';
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      buffered += decoder.decode(value, { stream: !done });
      let start = 0;
      let newline = -1;
      while ((newline = buffered.indexOf('\n', start)) !== -1) {
        if (newline - start > MAX_RECORD) throw new Error('Ollama response record is too large');
        const line = buffered.slice(start, newline).trim();
        start = newline + 1;
        if (line) { yield line; signal.throwIfAborted(); }
      }
      buffered = buffered.slice(start);
      if (buffered.length > MAX_RECORD) throw new Error('Ollama response record is too large');
      if (done) break;
    }
    signal.throwIfAborted();
    const finalLine = buffered.trim();
    if (finalLine) {
      yield finalLine;
      signal.throwIfAborted();
    }
  } finally {
    // Some fetch implementations leave cancel pending after the request is aborted.
    if (!signal.aborted) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export class OllamaClient {
  readonly host: string;

  constructor(host = DEFAULT_HOST) { this.host = normalizeHost(host); }

  private async request(path: string, signal: AbortSignal, init?: RequestInit): Promise<ReadableStream<Uint8Array>> {
    let response: Response;
    try { response = await fetch(this.host + path, { ...init, signal, redirect: 'error' }); }
    catch (cause) {
      signal.throwIfAborted();
      throw new Error(`Cannot reach Ollama at ${this.host}; check that it is running and reachable`, { cause });
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const hint = path === '/api/chat' && response.status === 404 ? '; check the model with /models or pull it on the Ollama host' : '';
      throw new Error(`Ollama ${path} returned HTTP ${response.status}${hint}`);
    }
    if (!response.body) throw new Error(`Ollama ${path} returned an empty response`);
    return response.body;
  }

  async models(signal?: AbortSignal): Promise<string[]> {
    const active = deadline(10_000, signal);
    const body = await this.request('/api/tags', active);
    let json = '';
    for await (const line of lines(body, active)) {
      json += line;
      if (json.length > MAX_RECORD) throw new Error('Ollama model list is too large');
    }
    if (!json) throw new Error('Ollama /api/tags returned an empty response');
    const data = decode(json);
    if (!record(data) || !Array.isArray(data.models)) throw new Error('Ollama returned an invalid model list');
    return [...new Set(data.models.map((model: unknown) => {
      const name = record(model) ? model.name ?? model.model : undefined;
      if (typeof name !== 'string' || !name.trim() || /[\x00-\x1f\x7f]/u.test(name)) throw new Error('Ollama returned an invalid model name');
      return name;
    }))].sort();
  }

  async *chat(model: string, messages: readonly OllamaMessage[], signal?: AbortSignal): AsyncGenerator<string> {
    const active = deadline(300_000, signal);
    const body = await this.request('/api/chat', active, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages, stream: true }),
    });
    let length = 0;
    for await (const line of lines(body, active)) {
      const chunk = decode(line);
      if (!record(chunk)) throw new Error('Ollama returned an invalid chat stream record');
      if (typeof chunk.error === 'string') throw new Error('Ollama reported an error during generation; check the Ollama server logs');
      if (typeof chunk.done !== 'boolean' || (chunk.message !== undefined && (!record(chunk.message) || typeof chunk.message.content !== 'string'))) {
        throw new Error('Ollama returned an invalid chat stream record');
      }
      const content = record(chunk.message) ? chunk.message.content as string : '';
      length += content.length;
      if (length > MAX_REPLY) throw new Error('Ollama reply exceeded the 32 Ki-character limit');
      if (content) yield content;
      active.throwIfAborted();
      if (chunk.done) return;
    }
    throw new Error('Ollama chat stream ended before its done record');
  }
}

function deadline(ms: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
