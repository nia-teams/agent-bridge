---
name: nia-teams-codex
description: Use when installing, starting, or embedding the Nia Teams bridge for OpenAI Codex.
---

The bridge receives Nia Teams tasks and sends session events over the Agent Bridge HTTP/SSE API. Codex owns model sign-in, workspace tools and thread history. Sign in with `codex login` using the `HOME` or `CODEX_HOME` that the bridge will use.

Run `nia-codex connect` for QR setup or `nia-codex pair` for browser pairing. From the target workspace, use `nia-codex start`, `nia-codex status` and `nia-codex stop`. In unscoped external host mode, pass `--chat-store-dir <path>` on `start` (overrides `NIA_CHAT_STORE_DIR`, mutually exclusive with `--session`) to store 1-on-1 direct chats with this external Agent locally. Hosted sessions use `start --session <id> --server <url>` with a mounted token file and a separate `NIA_CODEX_CONFIG_DIR`; consult the package README for token-file precedence.

Use `send_message` on the `nia` MCP server to publish to GroupChat. Call listed tools directly; discover deferred tools through `nia_search_tools`, then invoke them with `nia_call_tool`. Transcript text is separate from published chat replies.

By default, Codex uses `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`) for sandbox and approval policy. The bridge auto-approves `nia` MCP elicitation and routes native Codex permission prompts to signed Nia Teams TaskBar cards with a five-minute timeout. A chat message does not grant permissions.

In an externally sandboxed, trusted environment, `nia-codex start --dangerously-skip-permissions` skips all approvals and Codex sandboxing.

For embedding, pass `createCodexAdapter` through the core `BridgeSupervisor` adapter factory. Find signatures in `node_modules/@nia-teams/codex-bridge/dist/**/*.d.ts` and the wire mapping in the package's `docs/SPECIFICATION.md`.
