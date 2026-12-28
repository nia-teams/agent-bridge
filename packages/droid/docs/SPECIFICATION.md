# Factory Droid HTTP/SSE v2 adapter specification

`@nia-teams/droid-bridge` uses `@nia-teams/agent-bridge-core@0.4.0-next.16` for Ed25519 pairing, scoped bearer authentication, SSE delivery, HTTP/SSE protocol v2 event sequencing and message assembly, signed TaskBar cards, and stdio MCP. The adapter uses `@factory/droid-sdk` (`@factory/droid-sdk/node`).

## Process and authentication

`ProcessTransport({ droidExecPath, cwd, env })` spawns `droid exec --input-format stream-jsonrpc --output-format stream-jsonrpc`. The bridge inherits the host environment and sets `DROID_DISABLE_AUTO_UPDATE=true`. Connecting `ProcessTransport` before passing it to `createSession` / `resumeSession` uses Factory's existing CLI login or inherited `FACTORY_API_KEY`.

Binary discovery uses core `findExecutable` with `--droid-bin`, `NIA_DROID_BIN`, `DROID_BIN`, and standard platform locations. Unix scripts require `X_OK` and a shebang; Windows `.cmd`, `.bat`, and JS shims are rejected.

## Sessions and turns

- Each Bridge session stores its native Factory Droid session ID in `$stateDir/sessions/<bridge-session-id>.json` (`0700` dir, `0600` atomic write).
- On a new session, `createSession` passes `cwd`, optional `modelId`, `reasoningEffort`, `autonomyLevel`, `mcpServers: [nia]`, `permissionHandler`, `askUserHandler`, and (when non-empty) `systemPrompt: { type: 'preset', preset: 'droid', append: contract.systemPrompt }`.
- On subsequent turns, `resumeSession(savedId, config)` loads the persisted session. Only `SessionNotFoundError` (JSON-RPC `-32004`) closes the transport, clears `savedId`, reconnects, and creates a fresh session before prompting. Other load errors fail the turn without creating a replacement session.
- Explicit `--model`, `--effort`, and `--autonomy` (plus default full-auto `autonomyLevel: 'high'`) are applied to resumed sessions via `session.updateSettings`.
- Duplicate delivery IDs within recent turns are ignored. Cancellation aborts the turn `AbortSignal` (triggering `droid.interrupt_session`) and closes the session and transport in `finally`.

## Tools, permissions, and AskUser

- The adapter creates a core `createMcpSession({ tools: contract.tools, getTurnId })` and mounts the `nia` stdio MCP server (`{ name: 'nia', command: process.execPath, args: [mcpEntry], env }`). `getTurnId` waits for `turn_start` ACK before executing `POST /api/bridge/tool-call`. Deferred tools are discovered via `nia_search_tools` and invoked via `nia_call_tool`.
- `permissionHandler` auto-allows tools in namespace `nia` or prefixed with `nia__` / `nia___` / `mcp__nia__`. In full-auto mode (default), other tool requests are also allowed; with `--require-approval` (`fullAuto: false`), each non-`nia` tool opens a signed TaskBar approval card (`verifyToolName: 'droid.approval'`, tool `droid:<namespace:><name>`). Denial, invalid signature, timeout (default 5 minutes), or abort returns `ToolConfirmationOutcome.Cancel` and withdraws the card.
- `askUserHandler` opens a signed TaskBar approval card (`verifyToolName: 'droid.approval'`, tool `AskUserQuestion`). Verified approval returns `{ answers: [{ index, question, answer }] }` (reading `_meta.answers` when present, falling back to the first option label). Denial, invalid signature, timeout, or abort returns `{ cancelled: true, answers: [] }` and withdraws the card.

## Transcript and usage

- `thinking_text_delta` / `thinking_text_complete` map to `thinking_start` / `thinking_delta` / `thinking_end`.
- `assistant_text_delta` maps to `text_delta`; finalized `assistant` messages only emit unstreamed remainder text.
- `tool_call_delta` (when input is non-empty) and `tool_call` deduplicate per `toolUseId`, normalize canonical tool names (`Execute`/`Bash` -> `shell`, `Read` -> `read`, `Edit`/`ApplyPatch` -> `edit`, `Create`/`Write` -> `write`, etc.) and `filePath` -> `path`, emit `tool_call_start` and (except `send_message`) `activity`. `tool_result` emits `tool_call_end`.
- `token_usage_update` and `result.tokenUsage` emit one `usage` event per turn with a deterministic `requestId` (`droid:<sha256(sessionId, turnId)>`).
- `HttpUplink` assembles protocol v2 `type: 'message'` events automatically alongside live streaming events.
