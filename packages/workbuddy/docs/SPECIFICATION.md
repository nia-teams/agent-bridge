# WorkBuddy / CodeBuddy upstream contract

Inspected npm `@tencent-ai/agent-sdk@0.3.300` and `@tencent-ai/codebuddy-code@2.180.0`. SDK declarations and live CLI help are retained in `upstream/`.

- The runner uses `unstable_v2_createSession` / `unstable_v2_resumeSession`. In SDK 0.3.300, `query({ prompt: AsyncIterable<UserMessage> })` drains that iterable before reading any output, and the query stream closes at the first result. `Query.streamInput()` merely writes user frames; `Query.interrupt()` sends a control request and `Query` has no public `close()`.
- V2 `Session.send()` initializes with `hasPrompt: true` (no history replay) and resets its message iterator. The bridge uses it for the first input, then writes to the same transport without resetting the reader. Each `Session.stream()` iteration yields through one result; the bridge continues reading between turns to detect process exit.
- Executable override: `pathToCodebuddyCode`. V2 retains `cwd`, `model`, `canUseTool`, `mcpServers`, `permissionMode`, `settingSources`, and `env`. The pinned V2 transport seam also restores stderr forwarding and guards against late startup after close.
- SDK transport uses `--input-format=stream-json --output-format=stream-json --verbose`, `--model <model-id>`, `--resume`, `--setting-sources`, `--permission-mode`; it chooses Node for JS launchers and direct execution for `.exe`.
- SDK initialize control request carries `sdkMcpServers` and `capabilities.askUserQuestion: true`. A low-level MCP `Server` preserves handshake JSON Schemas and returns string content without re-encoding.
- CLI → SDK `control_request.request.subtype: "can_use_tool"` includes `tool_name`, `input`, `tool_use_id`. Callback is `(toolName, input, { signal, toolUseID, ... })`. SDK callbacks return `{ behavior: "allow", updatedInput }` or `{ behavior: "deny", message }`; SDK translates these to its own `{ allowed, ... }` wire response. Do not substitute Claude's control response shape.
- `AskUserQuestion` can surface through this callback. Answers are supplied in `updatedInput.answers`, keyed by question text.
- SDK defaults setting sources to `none`; bridge explicitly enables user/project/local to preserve local settings. `CODEBUDDY_CONFIG_DIR`, `WORKBUDDY_CONFIG_DIR`, `CODEBUDDY_AUTH_TOKEN`, `CODEBUDDY_API_KEY` and the selected build's product authentication are inherited, not synthesized. CodeBuddy standard data is `.codebuddy`; WorkBuddy product-specific configuration uses `.workbuddy` (including models.json). Sharing Desktop auth is not presumed for a different CodeBuddy build.

`start` and autostarting `connect` resolve `--model` first, then `CODEBUDDY_MODEL`, trim the selected value, and reject missing or blank values before pairing or spawning. The runner applies the same check to embedded callers. It rejects `auto`, `auto-chat`, `fast-model`, `balanced-model`, and `deep-model` as Auto routing IDs, and `default-model` and `primary-model` as generic aliases (case-insensitive). The selected concrete ID is supplied as SDK `options.model` on new and resumed sessions; the SDK sends it to the child as `--model <model-id>`. `connect --no-start`, `pair`, and `status` do not resolve a model.

SHA256:

```text
a1bd88faf1f7c28d27d5975d2882ccd91d9b9206fdb0c5014d899519619a6aa9  tencent-ai-agent-sdk-0.3.300.tgz
602071561129a332c88b628650a3e15925a84a82f5cccce7b5cc4fbfbb0509a2  tencent-ai-codebuddy-code-2.180.0.tgz
```

Omitted `fullAuto` selects `permissionMode: bypassPermissions`. `--require-approval` sets `fullAuto: false`, selecting `permissionMode: default`. In opt-in mode, TaskBar cards bind the full tool/input, active turn identity, and card ID through core `verifyCardApproval`, tool `workbuddy.approval`, server `agent-bridge`. UI clicks alone grant nothing. GroupChat tool calls are scoped by host context, not a model-supplied chat/session identifier.

The runner appends `ready.systemPrompt` to SDK instructions and registers all definitions from `ready.tools`. SDK result text stays local; replies require explicit `send_message`. Turn completion reports `thread.activity` with `state: 'idle'` and the processed `deliveryId`. Silent-turn reminders arrive as server `thread.message` prompts.

## Streaming session and live input boundaries

- One process and tool scope are reused across turns for each Nia session. `SessionHost` serializes turns, batches deliveries declined during startup/completion, and reports idle or errors against the latest admitted delivery. New Nia sessions, workspace changes or membership removal do not reuse old scopes. An explicit missing-session error, the WorkBuddy gateway’s `400 the request parameters were rejected by the model provider` diagnostic, or a verified prompt token-limit rejection can trigger one fresh-session retry of a resumed batch. The Tencent SDK can throw `ExecutionError` before yielding a failed result. Generic EOF, authentication failures, and turns with tool activity or admitted live input do not trigger recovery.
- A normal stream-json `user` frame starts a request. For live input the bridge sends the bundled CodeBuddy CLI's native `steer` control request using `content_blocks`, `session_id`, and `expected_request_id`. The bridge supplies a compact UUIDv7 in `_meta['codebuddy.ai/conversationRequestId']`; current CLI results echo it as `_requestId`. Result `uuid` identifies the event, not an input, and the Tencent result schema has no Claude-style `user_message_uuids` or queue length.
- Native `{ steered: true }` acknowledges buffering into the active request. If the CLI already crossed its boundary before the bridge saw the result, an explicit `{ steered: false, reason: 'idle' | 'stale' }` identifies an input that can be safely batched as the next runtime request on the same stream. Timeouts, ambiguous failures and accepted inputs are never replayed. The bridge waits for outstanding steering acknowledgements before marking the delivery idle.
- Session cancellation and host shutdown revoke collaboration tools and call `Session.close()`, which closes CLI stdin and tears down the subprocess. The bridge waits for the child to exit and closes both MCP servers. While idle, tool calls and permission callbacks have no active turn.

## Desktop entrypoint interoperability

`agent-sdk@0.3.300` passes `pathToCodebuddyCode` to its process transport as `executablePath`. The transport rewrites any Unix `bin/codebuddy` suffix to `dist/codebuddy-headless.js` without checking existence, even with `executable`/`executableArgs` specified. It does not rewrite `.mjs`/`.js` entrypoints or dereference symlinks. WorkBuddy.app distributions may ship only `dist/codebuddy-lite-wb.mjs`, so executable discovery normalizes the installation to that readable ESM entrypoint before the SDK opens a session. Standard CLI distributions without that bundle retain their original entrypoint. Explicit script entrypoints require readability, not an OS executable bit.

The SDK merges `{ ...process.env, ...options.env }`; desktop overrides do not remove PATH/HOME. Desktop credential decryption locates `Contents/MacOS/Electron` from the `WorkBuddy.app` root, which is unchanged by selecting `cli/dist` instead of `cli/bin`. Tests cover the real SDK spawn/initialize/MCP/permission/resume/result/error protocol using a desktop-only mock distribution, plus encrypted desktop auth and standalone preview installation.


Desktop credential decryption invokes `Electron -e <inline-script> <auth-file-path>` with `ELECTRON_RUN_AS_NODE=1` and `NODE_OPTIONS=''`. The WorkBuddy storage linked binding is available in this build's NodeMain mode, avoiding browser/NSApplication startup and desktop focus activation. The child reads the existing credential file; only its path (not the envelope, token, or at-rest key) travels in argv. JSON token output is captured in memory. No temporary scripts, stdin envelopes, or output files are used. Child errors/output are never attached to reported errors. The existing in-memory `(auth path, CLI path, mtimeMs)` promise cache deduplicates concurrent decryptions, refreshes on mtime changes, and evicts rejected promises. Plaintext desktop credentials and explicit `CODEBUDDY_AUTH_TOKEN` bypass Electron decryption.

## GroupChat sender identity and mentions

Incoming messages carry sender metadata, for example `[chat:<chatId>] Alice (<userId>): ...`, or `senderId` in structured channel payloads. This bridge's raw `thread.message` uses `messages[].authorId`; its formatted prompt lists `Alice (<userId>)` and member IDs. Use the received sender/member ID, not the display name.

To notify a member with a native Nia Teams highlight, emit `<mention userId="<userId>" />` in the published reply. Plain `@Name` is text, not a real mention. Do not invent IDs; consult the member list/history if needed.

## Native tool loading

Core tools (`deferLoading` absent or false) use the `nia` SDK MCP server, which WorkBuddy always loads inline. Deferred tools use `nia_deferred`, an authenticated stateless HTTP MCP endpoint on an ephemeral `127.0.0.1` port. WorkBuddy indexes external MCP tools in its native ToolSearch when enabled and otherwise loads them normally. The SDK accepts `{ type: 'http', url, headers }` and connects using Streamable HTTP; the bridge hosts the endpoint for the streaming session and revokes it on close. Both `mcp__nia__` and `mcp__nia_deferred__` prefixes bypass duplicate local approval. Nia Teams owns collaboration ACLs and confirmation cards. All calls use `context.callTool` and `tool.call`; only `send_message` enters the publication queue.
