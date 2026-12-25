# WorkBuddy adapter maintenance

- `adapter.ts` gives `BridgeSupervisor` / `SessionWorker` one streaming CodeBuddy V2 session per Nia session over HTTP/SSE v2. Core owns credentials, pairing, token refresh, event batching, and `createMcpSession` stdio MCP.
- Keep `@tencent-ai/agent-sdk` pinned and verify `docs/SPECIFICATION.md` against the installed SDK and bundled CLI when upgrading. Tencent `query()` is one-shot; WorkBuddy live input uses native stream-json `steer`. Treat only explicit `idle`/`stale` boundary declines as safe to queue for turn-tail follow-up. Do not infer input identity from a result's `uuid`.
- Preserve concrete model validation (`environment.ts`), desktop Electron credential decryption and preflight, Windows executable discovery, and safe resume recovery. Dispatch MCP tool calls and signed TaskBar permission checks (`approval.ts`) through the active turn only. Only `send_message` publishes replies.
- Synchronize `README.md`, `README_CN.md`, `skills/nia-teams-workbuddy/SKILL.md`, and `docs/SPECIFICATION.md`. Run `npm run build` and `npm test --workspace=packages/workbuddy` from the repository root.
