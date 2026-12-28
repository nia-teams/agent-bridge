# Agent Bridge HTTP/SSE specification

## HTTP transport

The public default origin is `https://nia-teams.com`. Clients accept an HTTP(S) origin without credentials, path, query or fragment, and reject redirects. JSON POSTs use `Content-Type: application/json`. Runtime routes under `/api/bridge/`, except the token exchange, send `Authorization: Bearer <token>`. The client reads the UTF-8 token file before each request, trims surrounding whitespace and rejects empty values or embedded whitespace.

## Browser pairing

1. Generate an Ed25519 keypair (public SPKI PEM, private PKCS#8 PEM) and a 32-byte random nonce encoded as base64url. `POST /api/agent-bridge/pairing/start` takes `{ publicKey, hostLabel, registrationNonce, clientName?, avatar? }` and returns `{ pairingId, pairingCode, verificationUrl }`.
2. Display the URL for operator approval. Poll `GET /api/agent-bridge/pairing/status?reference=<pairingId>` every two seconds by default. `pending` continues; `expired` and `paired` stop with an error. An `approved` response supplies `teamId` and `approvedByUserId`.
3. Sign the UTF-8 bytes of the following lines joined by LF, with no trailing LF. Encode the Ed25519 signature as base64.

   ```text
   nia-agent-bridge-register-v1
   <pairingId>
   <teamId>
   <registrationNonce>
   <approvedByUserId>
   ```

4. `POST /api/agent-bridge/pairing/complete` takes `{ pairingReference: pairingId, signature }` and returns `{ ok, teamId, agentSlug, agentName, issuer, keyGeneration }`. The client checks `ok` and the approved `teamId` before saving credentials. The default client pairing deadline is ten minutes.

`credentials.json` holds `serverUrl`, `teamId`, `agentSlug`, `agentName`, `issuer`, `keyGeneration`, `hostLabel`, `publicKeyPem`, `privateKeyPem` and `pairedAt`. The writer uses a private file (`0600` on POSIX) and directory (`0700`); loading verifies the identity fields and keypair. `teamId` identifies the paired Agent, not the session. Optional `clientName` and `avatar` travel in registration requests only.

## Bearer token exchange

1. `POST /api/agent-bridge/challenge` takes `{ teamId }` and returns `{ challengeId, teamId, keyGeneration, nonce, expiresAt?, expiresInSeconds? }`. Check that the identity and key generation match the pairing, and that the challenge ID, nonce and expiry are valid. `expiresAt`, when supplied, is a date string or milliseconds since the Unix epoch. Otherwise a positive `expiresInSeconds` is required.
2. Sign the UTF-8 bytes of the following lines joined by LF, with no trailing LF. `keyGeneration` is formatted as a decimal string. Encode the Ed25519 signature as base64.

   ```text
   nia-agent-bridge-auth-v1
   <challengeId>
   <teamId>
   <keyGeneration>
   <nonce>
   ```

3. `POST /api/bridge/token` takes `{ teamId, challengeId, signature }` and returns `{ token, expiresAt }`. The client checks token format and requires a future expiry (date string or milliseconds since the Unix epoch). It replaces the local token file by rename and refreshes before expiry. The bearer token is opaque to the client.

In hosted mode a token issuer supplies and rotates the file. Runtime requests use the same HTTP contract without the challenge or private key.

## SSE downlink

`GET /api/bridge/stream` uses `Accept: text/event-stream`. Set `?sessionId=<id>` to receive only one session. Session IDs are 24 hexadecimal characters. In scoped mode an optional response header, `X-Bridge-Event-Seq`, carries the event cursor for that session, and no `capabilities` query parameter is sent. In unscoped mode the client ignores `X-Bridge-Event-Seq` and advertises supported capabilities via `?capabilities=<comma-separated>` (`live-origin` and `live-origin-range` when read-only workspace serving is active; `external-chat-storage` and `external-doc-store` when `--chat-store-dir` or `NIA_CHAT_STORE_DIR` is configured).

SSE uses UTF-8, LF or CRLF line endings, and a blank line terminates each event. The `event:` field selects the frame type; `data:` lines join with LF into a JSON object. Unrecognized event types are ignored. The client reconnects after a 45-second interval without stream data or on stream interruption.

| SSE event | JSON data |
| --- | --- |
| `dispatch`, `message` | `{ sessionId, turnId, deliveries: [{ id, text, messageId?, localPull? }, …], eventSeq? }`. The worker hydrates any `localPull` delivery from the local `ChatStore` (appending local attachment paths) before presenting both to the adapter as `dispatch`. |
| `card_action` | `{ sessionId, cardId, deliveryId, decision, clickedBy?, _meta?, eventSeq? }`. The worker calls the existing adapter’s optional `cardAction` callback and ACKs the frame, including stale card actions. |
| `cancel` | `{ sessionId, deliveryId, eventSeq? }`. The worker aborts pending dispatch work, calls adapter cancellation if available and acknowledges `deliveryId`. |
| `origin_request` | `OriginCommand` JSON payload (`protocolVersion: 3, requestId, type` for `workspace.stat`, `workspace.read`, `chat.list_messages`, `chat.get_message`, `chat.append_message`, `chat.update_message`, `chat.read_attachment`). Handled asynchronously on unscoped streams without blocking SSE consumption. |
| `supersede` | `{ sessionId? }`. Without an ID, or with the current scoped ID, the supervisor stops. On an unscoped stream with an ID, it retires that session's worker. |

Example:

```text
event: dispatch
data: {"sessionId":"0123456789abcdef01234567","turnId":"turn-1","eventSeq":4,"deliveries":[{"id":"delivery-1","text":"Review the project notes."}]}

```

## Session contract

`GET /api/bridge/contract?sessionId=<id>` returns `{ systemPrompt, tools, model?, effort?, eventSeq?, issuer?, teamId?, groupChatId?, nativeSkills? }`. Each tool is `{ name, description, inputSchema, namespace, deferLoading }`, with `inputSchema` a JSON object and `deferLoading` a boolean. The worker caches the contract for its lifetime. If neither a delivery nor the scoped stream supplies an event cursor, the worker requires `eventSeq` from the contract before emitting events. `GET /api/bridge/contract?sessionId=<id>&toolsOnly=1` fetches the current `tools` array for live MCP catalog refresh using a 30-second deadline and a single retry after HTTP `401` rereading the token file.

When `requestNativeSkills(sessionId)` returns true, the full request includes `&nativeSkills=1`. Only a supporting runtime should opt in. A response with `nativeSkills: { managed: string[], local: string[] }` delegates workspace `AGENTS.md` and Skill discovery to the adapter rather than including them in `systemPrompt`. Both arrays consist of directory names, not paths. Empty arrays mean no entries. A server that does not negotiate this option sends the ordinary inline contract. The tools-only request is unchanged.

## TaskBar approval cards

`upsertBridgeCard(http, req, signal)` posts to `/api/bridge/cards/upsert` with `{ sessionId, cardId, toolCallId, title, subtitle, description?, defaultExpanded?, asyncResult?, actionLabel?, verifyToolName, verifyArguments }` and requires `{ ok: true, cardId, status: "pending" }`. Use `agent_bridge:<teamId>:<uniqueId>` for `cardId`. `cancelBridgeCard(http, req, signal)` posts `{ sessionId, cardId }` to `/api/bridge/cards/cancel` and requires `{ ok: true, canceled: true }`. When `asyncResult: true` is set, clicking the card moves it to `running` until `reportBridgeCardResult(http, req, signal)` posts `{ sessionId, cardId, status: "success" | "failed", statusLabel?, errorMessage?, result? }` to `/api/bridge/cards/result` and receives `{ ok: true, cardId, status }`.

A `card_action` decision is `approved` or `canceled`. Only `verifyConfirmationToken(_meta, expected)` can authorize a local operation: it checks the RS256 `nia/confirmationToken` against the contract issuer’s `/oauth2/jwks`, audience `nia-teams-workload`, service identity, human confirmation, five-minute maximum lifetime and exact card, tool and canonical argument digest. The signed context is `agent-bridge` with destination `https://nia-teams.com/ws/agent-bridge`. The adapter retains the expected binding locally and treats unmatched actions as stale.

## Events uplink

`POST /api/bridge/events` accepts `{ sessionId, events }`. Each event carries a numeric `seq`, a `timestamp` in Unix milliseconds, a string `type` and fields for that type. Sequence numbers start at the cursor plus one. A delivery receipt uses `{ type: "ack", deliveryId, ... }`; the adapter can attach `turnId` when present. The cursor and acknowledgement must be safe integers; the starting cursor is nonnegative.

```json
{"sessionId":"0123456789abcdef01234567","events":[{"seq":5,"timestamp":1760000000000,"type":"ack","turnId":"turn-1","deliveryId":"delivery-1"}]}
```

Subagent events carry `subagentToolCallId` and the originating `turnId`; they may continue after root `idle`. An `error` event can include `errorCode: "auth_invalid"` or `"quota_exhausted"`.

A successful response is `{ "ok": true, "ackSeq": 5 }`. `ackSeq` is within the submitted batch. A queued suffix survives a partial acknowledgement; retries preserve event sequence numbers and payloads. Delivery receipt (`ack`) and batch acknowledgement (`ackSeq`) serve different directions. The uplink batches activity and expedites `ack`, `turn_start`, `turn_end`, `usage`, `idle` and `error`. It retries network failures and HTTP `401`, `408`, `429`, `500`, `502`, `503` and `504`; other HTTP rejections stop the uplink. Queued events are held in memory.

## HTTP tool calls

`POST /api/bridge/tool-call` accepts `{ sessionId, turnId, toolCallId, name, arguments }`, where `arguments` is a JSON object. A tool call requires active work in the session: a root run or a running subagent. The response is `{ content, isError? }`, where `content` is a string or an array of content objects. The client uses a 120-second deadline and retries once after HTTP `401`, rereading the token from disk. It does not replay a call after an ambiguous failure.

## Origin results and file streaming

Non-streaming `origin_request` results and all `origin_request` failures are posted to `POST /api/bridge/origin-result` with the v3 `OriginResult` JSON body and Bearer authentication (retrying once on HTTP `401` after rereading the token file). Successful `workspace.read` and `chat.read_attachment` requests stream file bytes directly to the same-origin `uploadUrl` via `POST` with `Content-Type: application/octet-stream`, `Content-Length`, `X-Nia-File-Size`, and `X-Nia-File-Mtime` headers and do not post to `/api/bridge/origin-result`. When `live-origin-range` is advertised, `workspace.read` accepts optional `offset` and `length` fields (both must be provided together as nonnegative safe integers with `length <= maxBytes`; invalid combinations fail with `errorCode: "unavailable"`). A ranged `workspace.read` does not require total file size `<= maxBytes`; it streams `min(length, max(0, fileSize - offset))` bytes starting at `offset` (or a zero-byte body when `offset >= fileSize` or `length === 0`) and sets `Content-Length` and `X-Nia-File-Size` to the uploaded slice byte length. The local chat store directory is always excluded from `live-origin` workspace reads and stats, and `--chat-store-dir` is forbidden in scoped `--session` mode.

## Stdio MCP

The `nia-bridge-mcp` command takes its configuration from `NIA_BRIDGE_SESSION_ID`, `NIA_BRIDGE_SERVER_URL`, `NIA_BRIDGE_TOKEN_FILE` and `NIA_BRIDGE_MCP_SOCKET`. The client and server exchange one JSON-RPC 2.0 message per line. `initialize`, `ping`, `tools/list` and `tools/call` are implemented. `initialize` echoes protocol versions `2024-11-05`, `2025-03-26`, `2025-06-18` and `2025-11-25`; otherwise it selects `2024-11-05`. A local socket (named pipe on Windows) supplies the catalog and current turn ID to the stdio process; it does not proxy HTTP calls.

- `tools/list` loads the initial catalog from the local socket and returns entries with `deferLoading: false` plus the two tools below.
- `nia_search_tools({ query?, namespace? })` refreshes the local catalog from `GET /api/bridge/contract?sessionId=<id>&toolsOnly=1` (coalescing concurrent refreshes and returning `isError: true` on refresh failure instead of stale entries), then searches only entries with `deferLoading: true`. When neither `query` nor `namespace` is supplied (or both are blank), it returns the full untruncated deferred catalog as compact `{ name, namespace, description }` summaries (first non-empty line, capped at 200 characters). When `query` or `namespace` is supplied, it filters by exact namespace if given, requires every whitespace-separated case-insensitive query term to occur in the name, namespace or description, ranks exact/name/namespace hits ahead of description-only hits, and returns full definitions as JSON (up to 25 items; if more than 25 match, returns `{ tools, total, remainingCount, remaining }` listing the remaining tool names and namespaces). Search does not need an active turn.
- `nia_call_tool({ name, arguments })` checks the local catalog first and refreshes it once from `GET /api/bridge/contract?sessionId=<id>&toolsOnly=1` on a cache miss before rejecting unknown names. Eager entries can also be called by name through `tools/call`. Both paths require a turn ID for an active root or subagent run; the stdio process supplies the session ID and turn ID and creates a fresh tool call ID. String results become MCP text items; content arrays pass through and a true `isError` is preserved.

## WeChat connect

### Register and poll

`POST /api/agent-bridge/connect/start` takes `{ agentName, registrationNonce, groupInviteToken?, publicKey, signature, hostLabel, clientName?, avatar? }`. The client normalizes whitespace in `agentName`, limits it to 1–60 characters and generates a 32-byte base64url nonce. Sign the UTF-8 bytes of the following four lines joined by LF using Ed25519; encode this signature as base64url. If no invite is supplied, the last field is empty and the bytes end with LF.

```text
nia-agent-bridge-connect-v1
<agentName>
<registrationNonce>
<groupInviteToken or empty string>
```

The response supplies `{ flowId, pollSecret, qrUrl, expiresInSeconds }`. Poll `GET /api/agent-bridge/connect/status?flowId=<flowId>` with the `X-Poll-Secret` header. `pending` continues, `expired` stops and `complete` supplies `{ userId, teamId, agentSlug, agentName, groupChatId, groupChatTitle, handoffUrl, issuer, keyGeneration }`. New registrations require `keyGeneration: 1`. The client saves credentials before browser handoff.

### Reuse a paired host

For credentials matching the selected origin, fetch a challenge and sign the same bytes as in [Bearer token exchange](#bearer-token-exchange). `POST /api/agent-bridge/connect/join-group` takes `{ teamId, challengeId, signature, groupInviteToken? }` and returns `{ ok, userId, teamId, agentSlug, agentName, groupChatId, groupChatTitle, handoffUrl }`. This path does not request an SSE bearer token; it fails without registering a replacement if the paired identity is rejected.

The invite may be supplied as an HTTP(S) `/join/<token>` URL, a relative `/join/<token>` path or a raw token. The extracted token is 32–2048 characters in two base64url segments separated by a dot. `/share/` is read-only. Browser handoff requires a URL on the chosen origin at `/api/agent-bridge/handoff`; an embedded caller can set `openBrowser: false`.
