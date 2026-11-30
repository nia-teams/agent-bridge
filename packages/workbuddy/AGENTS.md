# WorkBuddy adapter maintenance

- `runner.ts` gives `SessionHost` one streaming CodeBuddy V2 session per Nia session. Core owns credentials, pairing, batching, delivery completion, and signed approval cards.
- Keep the SDK pinned and verify `docs/SPECIFICATION.md` against the installed SDK and bundled CLI when upgrading. Tencent `query()` is one-shot; WorkBuddy live input uses native stream-json `steer`. Treat only explicit boundary declines as safe to queue again. Do not infer input identity from a result's `uuid`.
- Preserve concrete model validation, desktop credential handling, Windows executable discovery, and cwd-aware resume. Revoke in-process and deferred MCP scopes on session close; dispatch tool calls and permission checks through the active turn. Only `send_message` publishes replies.
- Synchronize both package guides, the shipped skill, and the runtime specification. Run `npm run build`, `npm run typecheck`, `npm test -w @nia-teams/workbuddy-plugin -w @nia-teams/agent-bridge-core`, and `npm run verify:docs` from the repository root.
