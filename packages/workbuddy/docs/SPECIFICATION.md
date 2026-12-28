# WorkBuddy / CodeBuddy upstream contract

Inspected npm `@tencent-ai/agent-sdk@0.3.300` and `@tencent-ai/codebuddy-code@2.180.0`. SDK declarations and live CLI help are retained in `upstream/`.

- The adapter (`createWorkBuddyAdapter`) uses `unstable_v2_createSession` / `unstable_v2_resumeSession` and plugs into `@nia-teams/agent-bridge-core` v2 (`BridgeSupervisor` / `SessionWorker` / `HttpUplink`). In SDK 0.3.300, `query({ prompt: AsyncIterable<UserMessage> })` drains that iterable before reading any output, and the query stream closes at the first result. `Query.streamInput()` merely writes user frames; `Query.interrupt()` sends a control request and `Query` has no public `close()`.
- V2 `Session.send()` initializes with `hasPrompt: true` (no history replay) and resets its message iterator. The bridge uses it for the first input, then writes to the same transport without resetting the reader. Each `Session.stream()` iteration yields through one result; the bridge continues reading between turns to detect process exit.
- Executable override: `pathToCodebuddyCode`. V2 retains `cwd`, `model`, `canUseTool`, `mcpServers`, `permissionMode`, `settingSources`, and `env`. The pinned V2 transport seam also restores stderr forwarding and guards against late startup after close.
- SDK transport uses `--input-format=stream-json --output-format=stream-json --verbose`, `--model <model-id>`, `--resume`, `--setting-sources`, `--permission-mode`; it chooses Node for JS launchers and direct execution for `.exe`.
- SDK initialize control request carries `capabilities.askUserQuestion: true`; Nia platform tools are served over the core `nia` stdio MCP server (`createMcpSession` + `mcpEntry`).
- CLI → SDK `control_request.request.subtype: "can_use_tool"` includes `tool_name`, `input`, `tool_use_id`. Callback is `(toolName, input, { signal, toolUseID, ... })`. SDK callbacks return `{ behavior: "allow", updatedInput }` or `{ behavior: "deny", message }`; SDK translates these to its own `{ allowed, ... }` wire response. Do not substitute Claude's control response shape.
- `AskUserQuestion` can surface through this callback. Answers are supplied in `updatedInput.answers`, keyed by question text.
- SDK defaults setting sources to `none`; bridge explicitly enables user/project/local to preserve local settings. `CODEBUDDY_CONFIG_DIR`, `WORKBUDDY_CONFIG_DIR`, `CODEBUDDY_AUTH_TOKEN`, `CODEBUDDY_API_KEY` and the selected build's product authentication are inherited, not synthesized. CodeBuddy standard data is `.codebuddy`; WorkBuddy product-specific configuration uses `.workbuddy` (including models.json). Sharing Desktop auth is not presumed for a different CodeBuddy build.

`start` resolves `--model` first, then `CODEBUDDY_MODEL` (or `contract.model` in scoped `--session` mode), trims the selected value, and rejects missing or blank values before spawning. `createWorkBuddyAdapter` applies the same check to embedded callers. It rejects `auto`, `auto-chat`, `fast-model`, `balanced-model`, and `deep-model` as Auto routing IDs, and `default-model` and `primary-model` as generic aliases (case-insensitive). The selected concrete ID is supplied as SDK `options.model` on new and resumed sessions; the SDK sends it to the child as `--model <model-id>`. `connect`, `pair`, `status`, and `stop` do not resolve a model.

SHA256:

```text
a1bd88faf1f7c28d27d5975d2882ccd91d9b9206fdb0c5014d899519619a6aa9  tencent-ai-agent-sdk-0.3.300.tgz
602071561129a332c88b628650a3e15925a84a82f5cccce7b5cc4fbfbb0509a2  tencent-ai-codebuddy-code-2.180.0.tgz
```

Omitted `fullAuto` selects `permissionMode: bypassPermissions`. `--require-approval` sets `fullAuto: false`, selecting `permissionMode: default`. Even when `fullAuto` is true, `AskUserQuestion` still routes through `createWorkBuddyApprovals` to a signed TaskBar card (`verifyToolName: 'workbuddy.approval'`, `verifyConfirmationToken`). UI clicks alone grant nothing. GroupChat tool calls are scoped by active turn ID over the core stdio MCP socket.

The adapter appends `contract.systemPrompt` to SDK instructions and exposes `contract.tools` through the single v2 `nia` stdio MCP server (`createMcpSession` + `mcpEntry`). SDK frames are mapped to v2 uplink events (`turn_start`, `thinking_*`, `text_delta`, `tool_call_*`, `activity`, `usage`, `turn_end`, `idle`) and replies require explicit `send_message`.

## Streaming session and live input boundaries

- One resident V2 session is reused across turns for each Nia session. `SessionWorker` serializes dispatches per session; mid-turn dispatches with the same `turnId` invoke native `steer` control requests when the turn is active, or queue for turn-tail follow-up when starting/draining. An explicit missing-session error, the WorkBuddy gateway’s `400 the request parameters were rejected by the model provider` diagnostic, or a verified prompt token-limit rejection (including `ExecutionError`) can trigger one fresh-session retry of a resumed turn when no output/tool/steer has occurred. Generic EOF, `Invalid OIDC token` authentication failures, and turns with output, tool activity, or admitted live input do not trigger recovery.
- A normal stream-json `user` frame starts a request. For live input the bridge sends the bundled CodeBuddy CLI's native `steer` control request using `content_blocks`, `session_id`, and `expected_request_id`. The bridge supplies a compact UUIDv7 in `_meta['codebuddy.ai/conversationRequestId']`; current CLI results echo it as `_requestId`. Result `uuid` identifies the event, not an input, and the Tencent result schema has no Claude-style `user_message_uuids` or queue length.
- Native `{ steered: true }` acknowledges buffering into the active request. If the CLI already crossed its boundary before the bridge saw the result, an explicit `{ steered: false, reason: 'idle' | 'stale' }` transitions the turn to `draining` and queues the prompt for a combined turn-tail follow-up on the same stream. Timeouts, ambiguous failures, and accepted inputs are never replayed. The adapter waits for outstanding steering acknowledgements before finishing the turn.
- Turn cancellation and adapter close revoke active tool calls and call `Session.close()`, which closes CLI stdin and tears down the subprocess (with an 8-second SIGKILL fallback). While idle, tool calls and permission callbacks have no active turn.

## Desktop entrypoint interoperability

`agent-sdk@0.3.300` passes `pathToCodebuddyCode` to its process transport as `executablePath`. The transport rewrites any Unix `bin/codebuddy` suffix to `dist/codebuddy-headless.js` without checking existence, even with `executable`/`executableArgs` specified. It does not rewrite `.mjs`/`.js` entrypoints or dereference symlinks. WorkBuddy.app distributions may ship only `dist/codebuddy-lite-wb.mjs`, so executable discovery normalizes the installation to that readable ESM entrypoint before the SDK opens a session. Standard CLI distributions without that bundle retain their original entrypoint. Explicit script entrypoints require readability, not an OS executable bit.

The SDK merges `{ ...process.env, ...options.env }`; desktop overrides do not remove PATH/HOME. Desktop credential decryption locates `Contents/MacOS/Electron` from the `WorkBuddy.app` root, which is unchanged by selecting `cli/dist` instead of `cli/bin`. Tests cover the real SDK spawn/initialize/MCP/permission/resume/result/error protocol using a desktop-only mock distribution, plus encrypted desktop auth and standalone preview installation.


Desktop credential decryption invokes `Electron -e <inline-script> <auth-file-path>` with `ELECTRON_RUN_AS_NODE=1` and `NODE_OPTIONS=''`. The WorkBuddy storage linked binding is available in this build's NodeMain mode, avoiding browser/NSApplication startup and desktop focus activation. The child reads the existing credential file; only its path (not the envelope, token, or at-rest key) travels in argv. JSON token output is captured in memory. No temporary scripts, stdin envelopes, or output files are used. Child errors/output are never attached to reported errors. The existing in-memory `(auth path, CLI path, mtimeMs)` promise cache deduplicates concurrent decryptions, refreshes on mtime changes, and evicts rejected promises. Plaintext desktop credentials and explicit `CODEBUDDY_AUTH_TOKEN` bypass Electron decryption.

## GroupChat sender identity and mentions

Incoming messages carry sender metadata, for example `[chat:<chatId>] Alice (<userId>): ...`, or `senderId` in structured channel payloads. Formatted prompts delivered over SSE `dispatch` list `Alice (<userId>)` and member IDs. Use the received sender/member ID, not the display name.

To notify a member with a native Nia Teams highlight, emit `<mention userId="<userId>" />` in the published reply. Plain `@Name` is text, not a real mention. Do not invent IDs; consult the member list/history if needed.

## Native tool loading

The adapter exposes a single `nia` stdio MCP server (`@nia-teams/agent-bridge-core`'s `createMcpSession` + `mcpEntry`). Non-deferred tools (`deferLoading === false`) are listed directly in `tools/list` alongside `nia_search_tools` and `nia_call_tool` for progressive discovery and invocation of deferred platform tools. The `mcp__nia__` prefix bypasses duplicate local approval; Nia Teams owns collaboration ACLs and confirmation cards on the server. All tool invocations route to `/api/bridge/tool-call` scoped to the active turn ID.
