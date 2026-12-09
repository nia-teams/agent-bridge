# Claude Code HTTP/SSE adapter specification

`@nia-teams/claude-code-plugin` uses `@nia-teams/agent-bridge-core` 0.4.0-next.3 for Ed25519 pairing, scoped bearer authentication, SSE delivery, HTTP event sequencing and acknowledgements, signed TaskBar cards, and stdio MCP. The adapter uses `@anthropic-ai/claude-agent-sdk` 0.3.319 (bundled Claude Code 2.1.319). Executable overrides must support this SDK's stream-JSON input receipts and `session_state_changed` events.

## Sessions and turns

The bridge opens one streaming SDK query per Bridge session. The query stays resident across idle turns until it exits, is explicitly cancelled, or the adapter closes. Dispatches for the same active turn use SDK priority `next`; different turn IDs run in order. Input receipts keep an idle event already in flight from settling an outstanding steer. The native idle event ends the root turn after the SDK finishes background work and any task-notification follow-ups. Until then, native MCP calls can use the original Bridge turn, including to send the follow-up to chat. The bridge does not send its own wake-up prompts.

The bridge ignores duplicate delivery IDs within its recent turn history. It stores the native session ID in `$stateDir/sessions/<bridge-session-id>.json`, while Claude Code owns its conversation storage. If a resumed query fails before any transcript or permission request, the adapter retries once without a saved ID. Cancellation closes the query and aborts outstanding permissions; closing the adapter also shuts down its MCP endpoint.

## Tools and permissions

The SDK receives `contract.systemPrompt` verbatim, loads its normal local settings, and mounts the `nia` stdio MCP server. The child gets a socket path and bearer-file path. The stdio MCP protocol uses the acknowledged Bridge turn ID for tool calls.

The adapter allows `nia` MCP tools directly. Other native permission prompts open a signed TaskBar card bound to the turn, tool and invocation arguments. A valid approval grants only that invocation. Card descriptions over 20,000 characters are truncated for display; the signature binds the full arguments. Denial, invalid signature, timeout or cancellation ends the request and withdraws the card. The default timeout is five minutes. `--dangerously-skip-permissions` is the sole CLI permission override and enables native bypass.

## Transcript and usage

Partial thinking and text are streamed live. Completed assistant envelopes fill in unstreamed content without repeating deltas. Native tool-use and tool-result frames bracket tool activity. Errors surface with their original text.

Native `Agent` and `Task` calls appear as subagent cards. Child frames use the native `parent_tool_use_id`; frames that precede the parent tool envelope are held only for that turn and forwarded when the parent tool appears. A final tool result or task notification ends the child. Linked child approvals are scoped to that child; unlinked requests follow ordinary turn approval handling.

Usage is reported once per API message ID with a stable request ID scoped to the Bridge session. Counts distinguish cache reads, uncached input (including cache writes), output, and thinking when supplied by the SDK.
