# Antigravity ACP adapter contract

AGY 1.5.20 is the minimum supported release. The bridge handles subagents that outlive the root `session/prompt`. Use the [CLI guide](../README.md) for startup modes and permission settings. The core package's `docs/SPECIFICATION.md` defines the HTTP/SSE side of this contract.

## Process and framing

`createAgyAdapter(options, agy)` returns a core `SessionAdapter`. The resident ACP child belongs to one Nia Teams session. It runs `agy acp` with AGY's default agent in the startup working directory or the embedding caller's `cwd`. It adds `--dangerously-skip-permissions` to ACP argv only when enabled by the operator. Before launching ACP, it merges a `nia-resolve-search-web-urls` `PostToolUse` hook for `search_web` into `<gemini-config>/hooks.json` (preserving existing entries) to replace Google grounding redirect URLs with their direct `Location` targets.

The adapter and AGY exchange LF-delimited JSON-RPC 2.0 on stdin/stdout. Replies are matched by request ID, and updates by ACP `sessionId` within the active child generation. Control requests use a 15-second deadline; `session/prompt` does not use that deadline. The adapter handles ACP `session/request_permission`; other unsupported client requests receive JSON-RPC `-32601`.

## Local permissions

The adapter approves only exact Nia MCP identities from structured ACP `toolCall` data. The tool name must match the injected MCP session’s advertised catalog. All direct names, including `nia/<tool>` and flattened names, require ACP `serverName: "nia"`; a tool name alone does not establish its server. The AGY `call_mcp_tool` wrapper must target `ServerName: "nia"` and an advertised `ToolName`. Titles and native tool inputs are not authority.

Other requests create an `agent_bridge:<teamId>:<uuid>` card with verification tool `agy.approval` and arguments `{ agentThreadId, turnId, tool, input: { sessionId, toolCall, options } }`. `agentThreadId` is derived from the GroupChat and Team, `turnId` identifies the Bridge turn, and `input.sessionId` is the ACP conversation ID. Only a valid signed approval selects `allow_once`. Cancellation, absent or invalid proof, or a five-minute timeout selects `reject_once` (or `cancelled` if not offered). The adapter withdraws pending cards on rejection, turn end, child exit and shutdown. `--dangerously-skip-permissions` opts out of local review and is forwarded to ACP.

## Initialization and session setup

The first request is `initialize` with `protocolVersion: 1`, `clientCapabilities: {}`, and `clientInfo` naming `nia-agy`. `session/new` and `session/resume` use the working directory and the same stdio MCP descriptor. A nonempty contract prompt is passed to `session/new` using `_meta.antigravity.systemPrompt.append`. With `--session` and a mounted token, `session/resume` omits that append: AGY persists the opening prompt. Paired hosts keep their existing behavior.

```json
{
  "jsonrpc": "2.0",
  "id": "request-1",
  "method": "session/new",
  "params": {
    "cwd": "/path/to/workspace",
    "mcpServers": [{
      "name": "nia",
      "command": "node",
      "args": ["/path/to/core/dist/mcp-bin.js"],
      "env": [
        {"name": "NIA_BRIDGE_MCP_SOCKET", "value": "/path/to/mcp.sock"},
        {"name": "NIA_BRIDGE_SESSION_ID", "value": "0123456789abcdef01234567"},
        {"name": "NIA_BRIDGE_SERVER_URL", "value": "https://nia-teams.com"},
        {"name": "NIA_BRIDGE_TOKEN_FILE", "value": "/path/to/token"}
      ]
    }],
    "_meta": {"antigravity": {"systemPrompt": {"append": "<contract.systemPrompt>"}}}
  }
}
```

The actual MCP `command` is the running Node executable (`process.execPath`). `session/resume` adds the saved AGY `sessionId`, which is a UUID-shaped conversation ID. The adapter stores it in `<stateDir>/sessions/<Nia session ID>`; a resume response may omit the ID, in which case the saved one is reused. A `Session not found` error permits `session/new`; other resume errors fail setup. When the contract selects a model, or falls back to `AgyAdapterOptions.model` (`--model` / `NIA_AGY_DEFAULT_MODEL`) when the contract omits one, the adapter applies `session/set_model` with `{ sessionId, modelId }` after removing the `agy-sandbox/` prefix if present.

## Hosted skill discovery

For a scoped token-file session the CLI requests `nativeSkills=1` on the full session contract unless a saved conversation already uses an inline index. With a `nativeSkills` response, it atomically writes `~/.gemini/nia-<sessionId>/config/skills.json` before launching ACP. `managed` directory names select `/managed-skills` and `local` names select `<cwd>/skills`. Empty lists omit their roots: an empty `include_only` would expose every entry. AGY reads `AGENTS.md` from the working directory. No files are created in the workspace.

`--gemini-dir .gemini/nia-<sessionId> --app-data-dir ../antigravity-cli` isolates the config for this session and retains the original app data, credentials and conversation IDs. The worker refreshes the manifest when it is recreated. A missing `nativeSkills` field on a new conversation selects the original inline contract. A previously negotiated conversation keeps its last local manifest if an older server omits the field on resume; explicitly empty arrays always clear the selection.

## Prompts and event uplink

The adapter joins accepted delivery texts with `\n\n` and sends:

```json
{"jsonrpc":"2.0","id":"request-2","method":"session/prompt","params":{"sessionId":"00000000-0000-4000-8000-000000000001","prompt":[{"type":"text","text":"Review the project notes."}]}}
```

A message for the current turn can add another `session/prompt`. ACP progress or a successful prompt response can confirm admission. A first-turn tool request can also confirm admission before native output. Admission emits `turn_start` and one `ack` per delivery; `messages_consumed` carries available message IDs. Repeated delivery IDs for the same turn are tracked in memory.

| ACP / adapter activity | Bridge events |
| --- | --- |
| `agent_message_chunk` and `agent_thought_chunk` | `text_delta`, `thinking_start`, `thinking_delta` and `thinking_end` |
| `tool_call` and `tool_call_update` | `tool_call_start`, `activity` and `tool_call_end` |
| Conversation usage, including subagents | `usage`; subagent events carry `subagentToolCallId` when attributed to an invocation |
| Active or completed work | `heartbeat`, `turn_end`, `error` when applicable, and `idle` after pending activity settles |

The adapter emits root `idle` once the root prompt ends and its final updates drain. It continues to subscribe to and poll subagent conversations with `session/load` and SQLite after root `idle`. Child events retain the child’s originating `turnId` and `subagentToolCallId`. Running children can still request TaskBar approvals and invoke MCP tools; when no root turn is busy, MCP uses a running child’s turn ID. Built-in `node:sqlite` (Node.js 22.13+, falling back to `sqlite3` CLI on older Node.js) reads AGY's local conversation databases in read-only mode for subagent state and per-request usage. Usage reports include `requestId`, `model`, `uncachedInput`, `cachedRead`, `output`, `thought` and `durationMs`. ACP text updates appear as session activity; chat publication is an explicit MCP action when the catalog supplies it.

## Scoped MCP calls

The subprocess gets the tool catalog and current Nia Teams turn from the adapter's local socket. It calls Nia Teams over HTTP with the scoped session ID and the token read from the file. The adapter checks that the turn is still active and waits for `turn_start` to be acknowledged before returning the turn ID. AGY calls eager tools on server `nia`; `nia_search_tools` discovers deferred definitions and `nia_call_tool` invokes the catalog name with arguments.

## Cancellation and shutdown

On cancellation the adapter sends `session/cancel` notifications for the active root and running subagents, including when the root is idle, and withdraws pending approvals. The worker acknowledges the Nia Teams cancellation delivery. Adapter shutdown closes its watcher, ACP child and MCP socket. A later worker can resume the saved conversation. AGY model authentication is separate from the HTTP bearer token; when credential rotation restarts ACP and interrupts subagents, the adapter resumes the existing conversation and includes its continuation hint with the incoming prompt. A background subagent credential or quota failure reports `errorCode: "auth_invalid"` or `"quota_exhausted"` on the child’s `error` event so Nia Teams can refresh credentials and resume work.
