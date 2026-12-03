# Antigravity ACP adapter contract

Protocol evidence: user-supplied macOS captures from `agy 1.4.10` / `Antigravity ACP Server 1.5.4`. Agent Bridge transport, credential signing, and RS256 confirmation claims follow [core Agent Bridge v3](../../core/docs/SPECIFICATION.md). Example identifiers below are synthetic.

Agent Bridge WebSocket uses `protocolVersion: 3`; ACP initialization uses `protocolVersion: 1`. The adapter supplies server instructions on session creation and resume, and server tool definitions to the scoped MCP relay. Core mappings store `v2:<ACP session ID>` (the adapter's explicit-tool ACP session namespace, avoiding unprefixed v1 legacy mappings); ACP requests use the unprefixed ID. Turn completion reports `thread.activity` with `state: 'idle'` and the processed `deliveryId`. Silent-turn reminders arrive as server `thread.message` prompts.

## 1. Process and JSON-RPC framing

Executable precedence: explicit `agyBin` / CLI `--agy-bin`, `AGY_BIN`, `agy` on PATH, `~/.local/bin/agy`, `~/.antigravity/bin/agy`, `/opt/homebrew/bin/agy`, `/usr/local/bin/agy`.

```text
<agy> acp [--dangerously-skip-permissions] [--sandbox]
```

stdin/stdout carry newline-delimited JSON-RPC 2.0. stderr is diagnostic output. The client uses numeric monotonically increasing IDs; server request IDs may be strings or numbers. An inbound `method` denotes a server request/notification even if its ID matches a pending client request. Replies preserve the server ID's type. Unknown server requests receive `-32601`.

Client control requests default to 30 seconds; prompts have no default wall-clock timeout, including while streaming or awaiting approval. Constructor options `requestTimeoutMs` / `promptTimeoutMs` accept positive overrides; JavaScript watchdog delays are capped at 2,147,483,647 ms to avoid Node timer overflow. The optional `promptTimeoutMs` starts when the latest prompt is sent. On expiry, the host sends `session/cancel` for only that session and fails its turn with `ACP request timeout: session/prompt`, even if the child cooperatively returns `cancelled`. The child is terminated only if pending work does not settle within two seconds after cancellation. Control-request timeout, malformed framing, oversized frames, stdin error, or process exit reject all pending requests in that process generation. Raw ACP frames are limited to 4 MiB; assistant text chunks are ignored, not accumulated. A later turn may start a new child; a failed prompt is not replayed.

## 2. Initialization

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{},"clientInfo":{"name":"nia-agy","version":"0.3.3"}}}
```

The response must contain `result.protocolVersion === 1`. `agentCapabilities`, `agentInfo`, and `authMethods` describe upstream capabilities; authentication remains local to agy. No Codex-style `initialized` notification is added.

## 3. New and resumed sessions

```json
{
  "jsonrpc": "2.0", "id": 2, "method": "session/new",
  "params": {
    "cwd": "/path/to/workspace",
    "mcpServers": [{
      "type": "http",
      "name": "nia-teams",
      "url": "http://127.0.0.1:<ephemeral-port>/mcp",
      "headers": [{"name": "Authorization", "value": "Bearer <ephemeral session capability>"}]
    }],
    "systemPromptAppend": "<ready.systemPrompt>"
  }
}
```

Both `session/new` and `session/resume` pass the HTTP MCP descriptor and include `systemPromptAppend` from `ready.systemPrompt`. The appended server instructions include native `<mention userId="member-id" />` syntax and publication/tool rules. A new result must include a nonblank `sessionId`:

```json
{"jsonrpc":"2.0","id":2,"result":{"sessionId":"00000000-0000-4000-8000-000000000001","models":{"availableModels":[],"currentModelId":"<upstream-model-id>"},"modes":{"currentModeId":"default","availableModes":[]}}}
```

A saved GroupChat mapping uses:

```json
{"jsonrpc":"2.0","id":3,"method":"session/resume","params":{"sessionId":"00000000-0000-4000-8000-000000000001","cwd":"/path/to/workspace","mcpServers":[{"type":"http","name":"nia-teams","url":"http://127.0.0.1:<ephemeral-port>/mcp","headers":[{"name":"Authorization","value":"Bearer <fresh session capability>"}]}],"systemPromptAppend":"<ready.systemPrompt>"}}
```

An explicit JSON-RPC error from resume revokes that attempt's capability before `session/new` receives a fresh one. Transport failure, timeout, malformed response, and returned identity mismatch do not trigger fallback. A successful resume may omit `sessionId`; if supplied it must equal the saved ID. Core `ThreadMapStore` persists the ACP ID under `agentThreadId` alongside the Nia session ID, GroupChat ID, cwd, and timestamp. No second durable mapping is maintained in this package.

Optional configuration follows session setup and precedes the prompt:

```json
{"jsonrpc":"2.0","id":4,"method":"session/set_mode","params":{"sessionId":"<sid>","modeId":"plan"}}
{"jsonrpc":"2.0","id":5,"method":"session/set_model","params":{"sessionId":"<sid>","modelId":"<available-model-id>"}}
```

Modes: `default`, `accept-edits`, `auto`, `plan`. Omitted `fullAuto` adds the spawn flag `--dangerously-skip-permissions` and defaults an unspecified mode to `auto`; an explicit mode wins. `--require-approval` sets `fullAuto: false`. Model names are taken from upstream account availability.

## 4. Prompt and stream

```json
{"jsonrpc":"2.0","id":6,"method":"session/prompt","params":{"sessionId":"<sid>","prompt":[{"type":"text","text":"<resolveThreadPrompt(frame) output>"}]}}
{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"<sid>","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Hello"}}}}
{"jsonrpc":"2.0","id":6,"result":{"stopReason":"end_turn","usage":{"inputTokens":10,"outputTokens":1}}}
```

ACP assistant message chunks remain private and are not accumulated for publication. Thought/tool updates report activity. Only explicit `send_message` publishes, while `end_turn` reports idle with `deliveryId`.

A configured ACP session and its scope are reused across turns until the Nia session rotates, the agent is removed, or the ACP generation closes. Before session setup finishes, waiting messages are joined with `\n\n` in one prompt. While a prompt is active, new messages send another `session/prompt` to the same session immediately. Only the latest request can settle the turn; earlier replies or errors are ignored. The final idle uses the latest processed `deliveryId` and follows queued publications.

## 5. Server permission request

```json
{
  "jsonrpc":"2.0", "id":"1", "method":"session/request_permission",
  "params":{
    "sessionId":"<sid>",
    "toolCall":{"sessionUpdate":"tool_call","toolCallId":"call_example","name":"run_command","args":{"CommandLine":"echo HELLO_AGY"},"rawInput":{"CommandLine":"echo HELLO_AGY"},"status":"pending","kind":"execute","title":"echo HELLO_AGY"},
    "options":[{"optionId":"allow","name":"Allow","kind":"allow_once"},{"optionId":"deny","name":"Deny","kind":"reject_once"}]
  }
}
```

In opt-in approval mode, `AgyHost` requests a TaskBar card via `card.upsert` with verifier tool `agy.approval`, server `agent-bridge`. `verifyArguments` binds the `agentThreadId`, turn ID, `agy:<tool-name>`, and ACP permission input `{ sessionId, toolCall, options }`. A verdict, timeout or cancellation closes the card via `card.cancel`.

Approval requires core `verifyCardApproval` to validate RS256 signature via `${issuer}/oauth2/jwks`, issuer, audience `nia-teams-workload`, service principal, human confirmation, lifetime, card ID, context tool, and canonical JSON argument SHA-256 digest. GroupChat membership alone is not Agent approval membership.

```json
{"jsonrpc":"2.0","id":"1","result":{"outcome":{"outcome":"selected","optionId":"allow"}}}
{"jsonrpc":"2.0","id":"1","result":{"outcome":{"outcome":"selected","optionId":"deny"}}}
{"jsonrpc":"2.0","id":"1","result":{"outcome":{"outcome":"cancelled"}}}
```

Use `allow_once` in full-auto or on verified opt-in approval and `reject_once` on denial. For entries without a kind, exact IDs `allow` / `deny` are accepted. Never upgrade a one-shot verdict to `allow_always`. Missing safe options return cancelled. Unknown/inactive sessions cannot be approved, including full-auto. Abort, dismissal, expiry, or invalid signatures deny. A result only applies while its original turn remains active in the same child generation.

## 6. Scoped MCP transport

The host serves Streamable HTTP MCP directly at `http://127.0.0.1:<ephemeral-port>/mcp`. Each ACP session receives a random 256-bit Bearer capability in its MCP descriptor. The relay creates no separate MCP transport session. It keeps the Bearer scope and its in-flight calls in memory for each ACP session, and revokes the scope and cancels its calls when the session is discarded. Missing, unknown, and revoked tokens receive HTTP `403`; the URL and token are not persisted. No MCP subprocess is needed.

On `/mcp`, authenticated `POST` accepts JSON-RPC 2.0 up to 512 KiB. `initialize` advertises tools and echoes a supplied protocol version string (default `2025-03-26`); `ping` returns an empty result. A request ID must be a string or a finite number; request `params`, if present, must be an object. Notifications receive `202` with an empty body. `notifications/cancelled` aborts the in-flight tool call with the matching `params.requestId` in the same Bearer scope. `GET` with `Accept: text/event-stream` subscribes to `notifications/tools/list_changed` for that Bearer scope. `DELETE` acknowledges transport cleanup without revoking the Bearer scope. Other paths return `404`.

`tools/list` returns the turn’s merged connection and session tool definitions with `name`, `description`, and `inputSchema`; `deferLoading` is omitted because Antigravity has no native ToolSearch. `tools/call` accepts only listed tools and routes them to the token's active turn, with no model-selected destination. Without an active turn it returns an MCP tool error (`isError: true`). `send_message` uses `PublicationQueue`; other tools go directly to `tool.call`. The content string is returned once and `isError` is preserved. Nia Teams MCP names (`mcp__nia-teams__`, `nia-teams___`, or server name `nia-teams`) bypass duplicate local permission cards.

## 7. Cancellation and process ownership

```json
{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"<sid>"}}
```

Abort sends a notification without awaiting a separate reply. If the in-flight request does not settle within 2 seconds, terminate that child (SIGTERM, then SIGKILL after 500 ms if needed). Other active turns in that child fail rather than being replayed. Later turns initialize a new generation and resume saved sessions where supported. Adapter close reaps owned children and closes the MCP relay. CLI uses core `runBridgeDaemon` for process registration and `AgyHost` startup and shutdown. Removal also deletes the durable session binding.
