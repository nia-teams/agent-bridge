# Codex adapter protocol

## Bridge transport

The adapter uses [Agent Bridge HTTP/SSE](https://github.com/nia-teams/agent-bridge/blob/next/packages/core/docs/SPECIFICATION.md) for local Ed25519 pairing, token refresh, SSE delivery, event sequencing and tool calls. A mounted bearer token replaces pairing and refresh for a hosted session. The adapter does not define separate signing inputs or token claims.

## Codex app-server

One resident process per Bridge session exchanges JSON-RPC over stdin/stdout, one JSON object per line. The adapter sends `initialize` with `clientInfo` and `capabilities.experimentalApi: true`, then sends `initialized`. It opens with `thread/start` or `thread/resume`, supplying the working directory, contract model (if present), the contract’s `systemPrompt` verbatim as `developerInstructions`, and the permission opt-out if selected. The returned `thread.id` is saved per session. It starts work with `turn/start` and text input items; subsequent deliveries for the same active Bridge turn use `turn/steer` with `expectedTurnId`. Cancellation uses `turn/interrupt` with both native IDs. Explicit cancellation or bridge shutdown closes the local process group. If the transport fails, the adapter reports the error; the next delivery opens the saved thread without replaying any prompt.

- Delivery receipts use `turn_start` and `ack`; batched text is joined with `\n\n`. Message IDs supplied with deliveries are reported through `messages_consumed`. Live steering emits `interleave_start`. A submitted prompt is not replayed after an ambiguous Codex RPC failure.
- `item/agentMessage/delta` and `item/reasoning/summaryTextDelta` become `text_delta` and `thinking_delta`. Command, file, MCP, search, sleep and image items contribute tool and activity events. `thread/tokenUsage/updated` contributes the increment since the previous cumulative snapshot for that native thread. Cached input is split from input and reasoning is split from output. A historical resume snapshot is a baseline, not a charge. `turn/completed` produces `turn_end` and `idle`; authentication or rate-limit failures use `errorCode` values `auth_invalid` or `quota_exhausted`.

## Permissions

The adapter sets `approvalsReviewer: "user"` and otherwise uses Codex’s configured approval and sandbox policies. `nia-codex start --dangerously-skip-permissions` sets `sandbox: "danger-full-access"` and `approvalPolicy: "never"` and accepts native approval requests without cards. Use it only in a trusted, externally sandboxed environment.

The adapter auto-accepts `mcpServer/elicitation/request` from the `nia` MCP server. Native command, file-change and permission prompts (including legacy command and patch requests) route to the linked child’s Bridge turn when available, or to the active root. A TaskBar `card_action` approval must carry an RS256 confirmation bound to the card and exact request arguments. Display descriptions are truncated to 20,000 characters; the signature still binds the full request. Approvals are denied on invalid confirmation, cancellation or a five-minute timeout. The adapter withdraws unapproved cards unless the user already canceled them.

## Native subagents

Codex app-server 0.167.0 streams notifications for child thread IDs on the same connection. A parent `collabAgentToolCall` spawn receipt or `subAgentActivity` start links the child to a parent `tool_call_start` named `subagent`. Child events carry the parent Bridge `turnId` and `subagentToolCallId` equal to that tool's ID. The child `turn_start` has an empty `deliveryIds` array and task, title and mode in `meta`. The parent tool starts immediately with the spawn prompt or the child activity title. The child session uses the spawn prompt when present, otherwise it waits for the child’s first text user message. If child transcript output or completion arrives first and there is no buffered prompt, the child session falls back to its title.

Root completion emits `turn_end` and `idle` immediately. Linked children keep streaming under the originating Bridge turn and tool-call IDs while new root turns can run. A child’s parent tool receipt closes when that child finishes.

## MCP

An app-server `-c mcp_servers.nia=…` override supplies the Node executable, core MCP entry point and session environment. The catalog contains eager tools (such as `send_message` when included in the contract), `nia_search_tools` and `nia_call_tool`. Each invocation receives a Bridge turn ID through core's local context socket after the turn-start event is acknowledged. The shared MCP connection does not identify the native caller thread, so the adapter prefers the active root, falling back to a running detached child when there is no root. The MCP process reads the bearer token from disk when calling the Bridge tool endpoint. The argv configuration carries a token-file path, not the token or the pairing private key.
