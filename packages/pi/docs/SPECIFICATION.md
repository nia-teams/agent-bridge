# Pi Coding Agent bridge (HTTP/SSE v2)

This adapter drives `pi --mode rpc` over JSONL stdio and connects to Nia Teams via `@nia-teams/agent-bridge-core` HTTP/SSE protocol v2.

## Architecture

- **Supervisor & storage**: `BridgeSupervisor` owns the SSE stream, Ed25519 token refresh (`Ed25519TokenRefresher`), `live-origin` workspace serving, and optional local `ChatStore` + `LocalDocStore` (`--chat-store-dir`).
- **Session lifecycle**: Each Nia `sessionId` owns one `SessionAdapter` and one `pi --mode rpc` child process. The absolute `sessionFile` from `get_state` is atomically stored at `<stateDir>/sessions/<sha256(origin)>/<sessionId>` (`0600`) and passed to `--session` on restart. Corrupt or missing session files trigger a single clean retry without `--session`.
- **Model & provider flags**: `--provider`, `--model`, and `--thinking` are validated and forwarded verbatim to the `pi` child process (`--provider` requires `--model`).
- **Platform tools**: `createMcpSession` provides a local socket for `catalog` and `turn` (gated on `turn_start` ACK). Bundled `dist/pi-extension.js` uses only Node built-ins, registers all eager tools (`deferLoading === false`) plus `nia_search_tools` and `nia_call_tool`, refreshes deferred catalogs via `GET /api/bridge/contract?sessionId=<id>&toolsOnly=1`, and invokes `POST /api/bridge/tool-call` directly using per-request bearer token reads with a single HTTP 401 retry.
- **Event mapping**: `PiTranscript` maps Pi RPC `message_update` (`thinking_*`, `text_delta`, `toolcall_*`), `tool_execution_start`/`end`, `message_end` (fallback content, token usage, assistant errors), and `compaction_end` to Bridge v2 uplink events.
- **Steer, cancel & completion**: Active streaming turns accept same-turn `steer` requests (falling back to a subsequent turn on idle rejection). Cancellation sends `abort` and retires the child cleanly. Both modern Pi (`prompt` `disposition` + `agent_settled`) and legacy Pi 0.74.2 (`agent_end` + quiet `get_state` probe) are supported.
