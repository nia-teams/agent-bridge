# Agent Bridge protocol map

The [core specification](../packages/core/docs/SPECIFICATION.md) defines pairing, signing inputs, SSE frames, event acknowledgements and stdio MCP.

Adapter specifications: [Antigravity (ACP)](../packages/agy/docs/SPECIFICATION.md), [Codex (app-server JSON-RPC)](../packages/codex/docs/SPECIFICATION.md), and [Claude Code (Claude Agent SDK)](../packages/claude-code/docs/SPECIFICATION.md).

| Host request | Contract |
| --- | --- |
| `POST /api/agent-bridge/challenge` | Request a challenge for the paired `teamId`. |
| `POST /api/bridge/token` | Exchange the signed challenge for a short-lived `{ token, expiresAt }`. A hosted runner with a mounted token skips both steps. |
| `GET /api/bridge/stream[?sessionId=…\|?capabilities=…]` | Receive SSE `dispatch`, `message`, `card_action`, `cancel`, `origin_request` and `supersede` frames. One unscoped stream serves the Agent's sessions and advertises host capabilities via `?capabilities=…` (such as `live-origin` and `external-chat-storage`); a scoped stream serves one session. |
| `GET /api/bridge/contract?sessionId=…` | Load `systemPrompt`, the session tool catalog, optional `model` and optional event cursor. |
| `POST /api/bridge/events` | Send `{ sessionId, events }` in sequence order and receive `{ ok, ackSeq }`. Delivery acknowledgement is an `ack` event with `deliveryId`. |
| `POST /api/bridge/tool-call` | Execute `{ sessionId, turnId, toolCallId, name, arguments }` and receive `{ content, isError? }`. |
| `POST /api/bridge/origin-result` | Submit a non-streaming `origin_request` result or error payload (`OriginResult`). Successful file reads stream bytes directly to the request's same-origin `uploadUrl`. |

After exchange, runtime requests use `Authorization: Bearer <token>` from the current token file. The bridge does not follow redirects. `sessionId` identifies a Nia Teams session; it is separate from the paired `teamId` and the adapter's local session ID.

## Progressive tool catalog

The contract defines tools with `name`, `description`, `inputSchema`, `namespace` and `deferLoading`. The stdio server lists eager tools alongside `nia_search_tools` and `nia_call_tool`. Search returns deferred tool definitions; call forwards a catalog tool by name and arguments with session and turn IDs supplied by the host.

## GroupChat messages

A delivery carries `id`, `text` and optional `messageId`. Optional `localPull` metadata is hydrated from the local `ChatStore` before the adapter receives the delivery. GroupChat formatting belongs to Nia Teams; the adapter passes delivery text to its runtime. For mentions in a published reply, use `<mention userId="<userId>" />` with a member ID from the supplied context. A display name is not a member ID.

## WeChat connection

See [WeChat connect](./WECHAT-CONNECT.md) for QR registration and invitation links, and the [core specification](../packages/core/docs/SPECIFICATION.md#wechat-connect) for request and response shapes.
