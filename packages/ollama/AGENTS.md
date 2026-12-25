# Ollama adapter maintenance

- Node.js 20.3+ ESM. Core owns pairing, Ed25519 token refresh, HTTP/SSE v2 transport (`BridgeSupervisor`, `SessionWorker`, `HttpUplink`), turn ordering, and daemon lifecycle.
- This text-only adapter (`createOllamaAdapter`) sends trigger text, supplied transcripts, and bounded in-memory exchanges to Ollama, streams `text_delta` events to `HttpUplink`, and publishes final replies through `send_message` via `/api/bridge/tool-call`.
- Decode `/api/chat` as UTF-8 NDJSON across arbitrary chunks. Treat `done: true` as completion; canceled, truncated or unpublished replies stay out of context.
- Keep CLI help, both READMEs and the packaged skill aligned. Pairing and transport use the shared Agent Bridge HTTP/SSE v2 protocol; the adapter adds no wire extensions.
- From the repository root: `npm run build`, `npm test`, `npm test --workspace=packages/ollama`. From `packages/ollama`: `npm pack --dry-run`.
