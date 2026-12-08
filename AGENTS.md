# Maintainer guidance

- `packages/core` owns pairing, credentials, HTTP/SSE, session workers and stdio MCP. `packages/agy` owns Antigravity ACP, its local session mapping and usage reporting. Both target Node.js 20.3+ ESM.
- Paired hosts sign a challenge with Ed25519 and exchange it at `POST /api/bridge/token`. Runtime HTTP reads the token file per request. A scoped mounted token replaces pairing and refresh. Keep signing keys out of MCP configuration and preserve the UTF-8, LF-delimited signature inputs in the core specification.
- `BridgeSupervisor` owns one `GET /api/bridge/stream` connection. Workers sequence events per session; keep assigned sequences on retry and honor partial `ackSeq` responses. A turn's tools use its worker's session and current turn IDs. Do not retry a tool call after an ambiguous failure.
- Stdio MCP lists eager tools and `nia_search_tools` / `nia_call_tool`. Deferred schemas come from the session contract. Keep stdout reserved for JSON-RPC.
- AGY 1.5.20 is the minimum: The root turn goes idle after ACP prompt completion and drain; active subagents continue independently. Retain local permission settings unless the operator passes `--dangerously-skip-permissions`. `connect` and `pair` do not start the daemon.
- Update both READMEs, the relevant skill and specification, and contract tests when public behavior changes. Repository Markdown has no `title:` frontmatter; skills use only `name` and English `description`. Use public URLs and fictional data.
- Run `npm ci`, `npm run build`, `npm test`, and `npm pack --dry-run -w packages/core` / `npm pack --dry-run -w packages/agy`.
