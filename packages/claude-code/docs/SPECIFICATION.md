# Claude Code SDK daemon runtime contract

The adapter supplies a Claude Code runner to core `SessionHost`. Pairing, credentials, signing, WebSocket delivery, state, confirmation verification, and publication retries follow [core Agent Bridge v3](../../core/docs/SPECIFICATION.md).

## SDK and executable contract

Inspected npm `@anthropic-ai/claude-agent-sdk@0.3.319`; package metadata is retained in `upstream/`. SDK archive SHA256:

```text
6bfb9ccb6a5d15686f5c7dd12d7a7da6d7b486ca6e1331ac8a7ab98a2d302001
```

`createClaudeRunner({ cwd, model?, fullAuto?, claudeBin? })` calls `query({ prompt, options })` with an open `AsyncIterable<SDKUserMessage>`. The SDK feeds that iterable through `Query.streamInput()` and closes CLI stdin when the iterable ends; `result` completes a Claude turn, not the multi-turn query. Claude Code CLI 2.1.319 was verified to echo `user_message_uuids` / `user_message_uuid` in stream-json results. Executable discovery searches `claude` on PATH and common installation paths; `claudeBin` or `CLAUDE_BIN` selects an explicit path. A locally authenticated Claude Code CLI is required; Nia Teams pairing does not provide model authentication.

- `pathToClaudeCodeExecutable` selects the CLI; `cwd`, `model`, `resume`, and `abortController` configure each query.
- The SDK launches stream-json input/output with `--verbose`, `--permission-prompt-tool=stdio`, and `--resume=<sessionId>` for resumed queries. Initialize negotiates SDK tool servers and manifests.
- The SDK recognizes `.js` / `.mjs` entries. For Windows `.cmd` / `.bat` wrappers and `.cjs` entries, the adapter supplies `spawnClaudeCodeProcess`, using core `executableCommand` and Node `spawn` with piped stdio. Prompts stay on SDK stdin, not shell command lines.
- `settingSources: ['user', 'project', 'local']` retains local settings. `systemPrompt: { type: 'preset', preset: 'claude_code', append: context.systemPrompt }` preserves the Claude Code preset and adds server collaboration instructions.
- `strictMcpConfig: true` loads only the supplied scoped `nia` tool server. A low-level MCP `Server` serves every `ready.tools` entry with its raw JSON Schema. The SDK connects its `instance` through `.connect(transport)`. Tools without `deferLoading: true` carry `_meta: { "anthropic/alwaysLoad": true }`; deferred entries omit that metadata and use Claude Code native ToolSearch, including its model-dependent full-loading behavior. No custom search or meta-tool is registered. Calls delegate to `context.callTool` and the unified `tool.call` RPC; MCP text uses `result.content` verbatim and preserves `isError`.
- Omitted `fullAuto` selects `bypassPermissions` and `allowDangerouslySkipPermissions: true`. `--require-approval` sets `fullAuto: false`, selecting `default` and `allowDangerouslySkipPermissions: false`. Existing allow rules and hooks may resolve requests before the SDK callback.

## Sessions, publications, and cancellation

`SessionHost` owns queues, live-input admission, and a lifetime signal per GroupChat/Nia session. Claude binds one query and one `nia` MCP server to that lifetime. The query remains open while idle; MCP calls and permission callbacks require the current active turn. Chats have separate model contexts but share the workspace and local tools.

The host batches waiting deliveries into a starting input. Live deliveries enter the same iterable with `priority: 'next'`, which lets Claude fold the input in at a tool boundary or process it in an immediately following SDK turn. Each input has a UUID. The host waits for results identifying every admitted UUID (including coalesced inputs) before publishing idle with the most recent accepted delivery ID; `queued_turn_count: 0` alone can race a just-sent prompt. `AskUserQuestion` replies are consumed by the permission handler rather than sent as steering input.

`threads.json` stores the Claude `session_id` and its GroupChat/Nia session binding. A replacement query resumes that session for the same workspace. An explicit missing-conversation startup rejection or the CLI’s `invalid_request` assistant diagnostic followed by a failed `Prompt is too long` result permits one fresh attempt before any tools or steering. Other failures report error activity without replaying the turn. Credentials live separately in `credentials.json`.

SDK system, assistant, and result events update session state and activity. Success has `type: "result"`, `subtype: "success"`, and `result: string`; errors carry `is_error` and `errors`. Subagent assistant messages and result text are not published as GroupChat replies. Every reply uses explicit `send_message({ content })`; `chat_history({ limit?, offset? })` reads the active chat. The host supplies destination and session context.

User cancellation aborts the current query and permissions but retains the resume mapping. Session rotation and `removed_from_group` revoke the old scope, discard queued input, and forget its binding. Shutdown revokes both active and idle scopes. Teardown calls `Query.close()` to end the process, releases the local prompt iterator, and awaits SDK and MCP cleanup. `interrupt()` affects a turn and may leave queued work, so it is not used for revocation. Core owns publication retries, atomic state persistence, connection recovery, and macOS sleep prevention. Server prompts own reminders for turns without a publication.

## Questions and signed TaskBar permissions

`canUseTool(name, input, detail)` returns `{ behavior: 'allow', updatedInput }` or `{ behavior: 'deny', message }`. All `mcp__nia__` collaboration tools bypass local approval because Nia Teams owns their ACLs and human-confirmation cards; human questions and opt-in tool requests call the active `SessionHost` permission handler.

`AskUserQuestion` posts questions to GroupChat and waits for the invoking human. A single question accepts text; multiple questions accept a JSON object keyed by question text. Answers return in `updatedInput.answers`. Timeout or cancellation denies the request.

In opt-in approval mode, tool requests open signed TaskBar cards using tool `claude_code.permission` and server `agent-bridge`. Core verifies RS256 using `${issuer}/oauth2/jwks`, issuer, audience `nia-teams-workload`, lifetime, service identity, and `human_confirmed: true`. It matches `context_server`, `context_tool`, canonical-JSON argument SHA-256 digest, and `confirmation_card_id` to the locally pending card and turn. Missing/invalid tokens, dismissal, expiry, and cancellation deny the request. Chat text is not approval. Nia Teams checks the clicker's active Agent membership (`owner`, `admin`, or `member`) before signing.

## GroupChat sender identity and mentions

Incoming prompts include chat title, URL, members, sender IDs, messages, reply references, and attachment transcripts. Raw `thread.message` frames use `messages[].authorId`; formatted prompts list `Alice (<userId>)` and member IDs. Generic headers may use `[chat:<chatId>] Alice (<userId>): ...`; structured message payloads may expose `senderId`.

Publish `<mention userId="<userId>" />` using a received sender/member ID for a native Nia Teams notification. Plain `@Name` is text, not a native mention.
