export { OllamaClient, DEFAULT_HOST, normalizeHost } from './ollama.js';
export type { OllamaMessage } from './ollama.js';
export { Conversation, DEFAULT_MODEL, DEFAULT_HISTORY } from './conversation.js';
export type { ConversationOptions, ReplyOptions } from './conversation.js';
export { createOllamaAdapter, extractDeliveryInput } from './adapter.js';
export type { OllamaAdapterOptions, OllamaAgentIdentity, DeliveryInput } from './adapter.js';
