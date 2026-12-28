import { MAX_REPLY } from './ollama.js';
import type { OllamaClient, OllamaMessage } from './ollama.js';

export const DEFAULT_MODEL = 'qwen3';
export const DEFAULT_HISTORY = 12;
const MODEL_LIST_LIMIT = 50;
const HISTORY_SIZE = 128 * 1024;

export interface ConversationOptions {
  model?: string;
  system?: string;
  history?: number;
}

export interface ReplyOptions {
  signal?: AbortSignal;
  onDelta?: (delta: string) => void;
  /** Publish completes before adding the exchange to history. */
  publish?: (text: string) => Promise<void>;
  commands?: boolean;
  /** Collaboration instructions from the current Nia Teams turn. */
  systemPrompt?: string;
}

export class Conversation {
  private model: string;
  private readonly history: number;
  private readonly system?: string;
  private readonly turns: { user: OllamaMessage; assistant: OllamaMessage; size: number }[] = [];
  private size = 0;
  private busy = false;

  constructor(private readonly client: OllamaClient, options: ConversationOptions = {}) {
    this.model = options.model?.trim() ?? DEFAULT_MODEL;
    this.history = options.history ?? DEFAULT_HISTORY;
    if (!this.model || /\s/u.test(this.model)) throw new Error('Model name must be nonempty and contain no whitespace');
    if (!Number.isInteger(this.history) || this.history < 0 || this.history > 100) {
      throw new Error('History must be an integer from 0 to 100');
    }
    if (options.system && options.system.length > MAX_REPLY) throw new Error('System prompt is too large');
    this.system = options.system;
  }

  async reply(input: string, options: ReplyOptions = {}): Promise<string> {
    if (this.busy) throw new Error('This conversation already has a turn in progress');
    this.busy = true;
    const { signal, onDelta, publish } = options;
    const respond = async (text: string) => {
      signal?.throwIfAborted();
      await publish?.(text);
      signal?.throwIfAborted();
      return text;
    };
    try {
      signal?.throwIfAborted();
      const prompt = input.trim();
      if (!prompt) throw new Error('Enter a text message');
      if (prompt.length > MAX_REPLY) throw new Error('Message exceeded the 32 Ki-character limit');
      const [command, ...args] = prompt.split(/\s+/u);
      if (options.commands !== false) {
        if (command === '/reset') {
          if (args.length) return await respond('Usage: /reset');
          const reply = await respond('Conversation history cleared.');
          this.clear();
          return reply;
        }
        if (command === '/models') {
          if (args.length) return await respond('Usage: /models');
          const models = await this.client.models(signal);
          return await respond(models.length ? modelList(models, this.model) : 'No models installed on this Ollama host.');
        }
        if (command === '/model') {
          const name = args[0];
          if (!name || args.length !== 1) return await respond(`Current model: ${this.model}. Usage: /model <name>`);
          const models = await this.client.models(signal);
          const selected = [name, `${name}:latest`].find(candidate => models.includes(candidate));
          if (!selected) return await respond(`Model ${name} is not installed. Use /models to list available models.`);
          if (selected === this.model || selected === `${this.model}:latest`) return await respond(`Current model: ${this.model}.`);
          const reply = await respond(`Switched to ${selected}. Conversation history cleared.`);
          this.model = selected;
          this.clear();
          return reply;
        }
      }
      const user: OllamaMessage = { role: 'user', content: prompt };
      const system = [options.systemPrompt, this.system].filter(Boolean).join('\n\n');
      const messages: OllamaMessage[] = system ? [{ role: 'system', content: system }] : [];
      messages.push(...this.turns.flatMap(turn => [turn.user, turn.assistant]), user);
      let text = '';
      for await (const delta of this.client.chat(this.model, messages, signal)) {
        text += delta;
        onDelta?.(delta);
      }
      if (!text.trim()) throw new Error('Ollama returned no text; use a text chat model');
      await respond(text);
      this.turns.push({ user, assistant: { role: 'assistant', content: text }, size: prompt.length + text.length });
      this.size += prompt.length + text.length;
      while (this.turns.length > this.history || this.size > HISTORY_SIZE) this.size -= this.turns.shift()!.size;
      return text;
    } finally { this.busy = false; }
  }

  get currentModel(): string { return this.model; }

  private clear(): void { this.turns.length = 0; this.size = 0; }
}

function modelList(models: string[], current: string): string {
  const heading = `Available models (current: ${current}):`;
  const suffix = (remaining: number) => `... and ${remaining} more`;
  const header = heading.length + 1 + suffix(models.length).length <= MAX_REPLY ? heading : 'Available models:';
  const lines = [header];
  let length = header.length;
  let count = 0;
  for (const name of models.slice(0, MODEL_LIST_LIMIT)) {
    const remaining = models.length - count - 1;
    if (length + 1 + name.length + (remaining ? 1 + suffix(remaining).length : 0) > MAX_REPLY) break;
    lines.push(name);
    length += 1 + name.length;
    count++;
  }
  if (count < models.length) lines.push(suffix(models.length - count));
  return lines.join('\n');
}
