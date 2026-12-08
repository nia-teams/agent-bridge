# Ollama adapter maintenance

- Node.js 20+ ESM. Core owns pairing, signed transport, push validation, turn ordering and reply publication.
- This text-only adapter sends trigger text, supplied transcripts, and bounded in-memory exchanges to Ollama. Preserve trigger boundaries across core batches and use the core session lifetime for state isolation. Register no workspace handler or runtime tools.
- Decode `/api/chat` as UTF-8 NDJSON across arbitrary chunks. Treat `done: true` as completion; canceled, truncated or unpublished replies stay out of context.
- Keep CLI help, both READMEs and the packaged skill aligned. Pairing uses the shared Agent Bridge protocol; the adapter adds no wire extensions.
- From the repository root: `npm run build`, `npm run typecheck`, `npm test`. From `packages/ollama`: `npm pack --dry-run`.
