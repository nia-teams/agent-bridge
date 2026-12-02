# Pi Coding Agent bridge

This adapter uses [Pi RPC](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md) to drive the separately installed CLI. The Nia Teams connection is the shared [Agent Bridge WebSocket protocolVersion: 3](https://github.com/nia-teams/agent-bridge/blob/6f265d7/packages/core/docs/SPECIFICATION.md).

## Turn lifecycle

`SessionHost` resolves the GroupChat prompt, supplies `ready.systemPrompt` and `ready.tools`, and owns the `ThreadMapStore`. One `pi --mode rpc` child serves each live GroupChat/Nia session in the selected workspace, including across idle periods. `--append-system-prompt` points to a private temporary file, and `--session-dir` points to the adapter's local sessions directory. The bridge persists the absolute `get_state.data.sessionFile` and passes it to `--session` when it needs to start a replacement child. A missing file or a session-specific load failure permits one fresh start before any prompt is sent. Other startup failures surface to the host.

A Nia session rotation, removal from the GroupChat, or host shutdown revokes the endpoint and closes the child and temporary prompt directory. User cancellation also closes the child; active cancellation sends `abort` first. Idle shutdown closes stdin; the bridge escalates to termination if Pi has not closed within two seconds. An unexpected exit closes the same resources. If a turn was active, the error is reported against its latest admitted delivery, and a subsequent turn starts a fresh process without replaying those inputs.

The process transport frames UTF-8 records on LF, accepting a preceding CR. Responses match request IDs; event observation starts before `prompt`. A `tool_execution_start` event updates executing activity. Pi retains native tool permissions; headless extension `select`, `confirm`, `input`, and `editor` requests receive `extension_ui_response` with `cancelled: true`. Notifications and status updates need no reply.

## Live steering

Each host turn starts with RPC `prompt`. Once the prompt is acknowledged and Pi reports `agent_start`, the bridge can accept additional input through `SessionHost.onSteer` and send ordered `steer` requests. Modern Pi replies with `queued` or `handled`; legacy Pi acknowledges without `data`. The host batches input received during startup or after `agent_end` for the next turn. When a steer crosses the end boundary and Pi explicitly rejects it as idle, the bridge waits for settlement and prompts the rejected input and any unsent suffix on the same child, in order, before reporting idle. An acknowledged queue that remains unconsumed at settlement is reported as a turn error; the bridge does not replay inputs whose outcome is uncertain.

## Turn completion

- **Pi 1.6.0 and later builds with the same RPC contract**: `prompt` acknowledges with `data.disposition` (`started`, `queued`, or `handled`). The bridge returns for `handled` and otherwise requires `agent_settled`. An `agent_end` alone is never sufficient on this path.
- **Pi 0.74.2 (the Node.js 20 release)**: a successful `prompt` acknowledgment contains no `data`; an extension-handled prompt has the same acknowledgment and no run events. The release emits `agent_end`, `auto_retry_start` / `auto_retry_end`, and `compaction_start` / `compaction_end`, but not `agent_settled`. Its SDK helpers resolve on the first `agent_end`, which can precede retry or compaction. The bridge instead waits for a quiet interval and confirms `get_state` has no streaming, compaction, or queued prompts. It requires `agent_end` before probing for idle; a retry or `compaction_end.willRetry` invalidates that boundary until the next run ends. An acknowledgment with no run event is ambiguous: after 30 seconds without a run boundary the bridge reports an error instead of claiming success. Use Pi 1.6.0 or later for extension-handled prompts.

The branch is selected from the acknowledgment shape, not the CLI version string. Remove the idle-probe path when support for pre-disposition Pi is dropped.

After Pi reports that its own compact-and-retry attempt still overflowed, the bridge can replace a resumed session and replay the batch once. It does not reset the session for other compaction failures or after tool execution or live input admission.

## Collaboration tools

The bundled `dist/pi-extension.js` imports no Pi package. It reads a per-session loopback endpoint and bearer token from the Pi child's environment, initializes MCP Streamable HTTP, registers `tools/list` entries with their supplied JSON Schemas, and forwards `tools/call` to core `ToolHttpServer`. Tool calls are dispatched to the current turn, including during steering, and refused while the process is idle. Core handles `tool.call` on the authenticated bridge. The child does not receive the Nia signing key from the adapter. Only explicit calls such as `send_message` publish replies; Pi's assistant text stays local.

Tools marked `deferLoading` in the bridge contract register with Pi's native deferred exposure when tool activation APIs are available. On `session_start` the extension enables Pi's `tool_search` to load matching schemas on demand. If search is unavailable, the extension activates the deferred tools directly. Older Pi versions without the activation APIs register all tools normally.
