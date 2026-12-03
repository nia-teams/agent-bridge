# Nia Teams Agent Bridge v3 Specification

Wire-level contract between Nia Teams (`https://nia-teams.com`) and external Agent hosts implemented by `@nia-teams/dsh-plugin` (`src/pairing.ts`, `src/bridge-client.ts`, `src/types.ts`, and `src/plugin.ts`). `teamId`, `groupChatId`, and Nia `sessionId` are 24-character hex identifiers (`teamId` identifies the paired Agent).

## 1. Host Pairing & Ed25519 Challenge-Lease Authentication

### 1.1 HTTP Transport

The server URL is an HTTP(S) origin without credentials, path, query, or fragment. JSON POST requests use `Content-Type: application/json`; GET requests carry no body. HTTP redirects are rejected. Requests use a 15-second timeout combined with any caller `AbortSignal`; non-2xx responses raise `BridgeHttpError`.

### 1.2 Start & Browser Approval

The host generates an Ed25519 keypair (SPKI public PEM, PKCS#8 private PEM) and a 32-byte random `registrationNonce` encoded as unpadded `base64url`.

`POST /api/agent-bridge/pairing/start`:

```json
{
  "publicKey": "-----BEGIN PUBLIC KEY-----\n<SPKI base64>\n-----END PUBLIC KEY-----",
  "hostLabel": "dsh@build-server",
  "registrationNonce": "<32 random bytes, base64url>"
}
```

Response:

```json
{
  "pairingId": "<opaque pairing reference>",
  "pairingCode": "A7F39C2B",
  "verificationUrl": "https://nia-teams.com/bridge/agent-pair/A7F39C2B"
}
```

The browser route `${origin}/bridge/agent-pair/${pairingCode}` creates and binds a new external Agent in one step (the signed-in creator becomes `owner`, and assigning an organization requires membership in that organization) or rebinds an existing external Agent administered by an `owner` or `admin`. Completing a rebind or unpairing on Nia Teams increments `keyGeneration`, and completing a rebind, unpairing, or archiving closes active connections with WebSocket close code `4401`; cloud native Agents are isolated and cannot be bound.

`GET /api/agent-bridge/pairing/status?reference=<URL-encoded pairingId>` returns `status` in `"pending" | "approved" | "paired" | "expired"`:

```json
{
  "status": "approved",
  "pairingId": "<opaque pairing reference>",
  "teamId": "65f000000000000000000002",
  "approvedByUserId": "65f000000000000000000001"
}
```

While `"pending"`, the client polls every 2s by default (`timeoutMs` defaults to `600000`). `"approved"` supplies the `teamId` and `approvedByUserId` bound in the registration signature; `"paired"` and `"expired"` reject.

### 1.3 Registration Proof & Completion

The host signs the UTF-8 bytes of the following LF-separated payload (no trailing newline) using raw Ed25519 (`crypto.sign(null, Buffer.from(payload, 'utf8'), privateKeyPem)`) and encodes the signature as standard `base64`:

```text
nia-agent-bridge-register-v1\n${pairingId}\n${teamId}\n${registrationNonce}\n${approvedByUserId}
```

`POST /api/agent-bridge/pairing/complete`:

```json
{
  "pairingReference": "<original pairingId>",
  "signature": "<Ed25519 signature, base64>"
}
```

Response:

```json
{
  "ok": true,
  "teamId": "65f000000000000000000002",
  "agentSlug": "dsh-host",
  "agentName": "dsh-host",
  "issuer": "https://nia-teams.com",
  "keyGeneration": 1
}
```

The client verifies `ok === true` and `completed.teamId === status.teamId` before persisting `credentials.json`.

### 1.4 Challenge & Single-Use Lease

On each WebSocket connection attempt, the host requests a challenge:

`POST /api/agent-bridge/challenge`:

```json
{ "teamId": "65f000000000000000000002" }
```

Response (`Challenge`):

```json
{
  "challengeId": "<opaque challenge ID>",
  "teamId": "65f000000000000000000002",
  "keyGeneration": 1,
  "nonce": "<server nonce>",
  "expiresInSeconds": 120
}
```

The client checks `teamId` and `keyGeneration` against `credentials.json`, then signs the UTF-8 bytes of the following LF-separated payload (no trailing newline, decimal `keyGeneration`, standard `base64` output):

```text
nia-agent-bridge-auth-v1\n${challengeId}\n${teamId}\n${keyGeneration}\n${nonce}
```

`POST /api/agent-bridge/lease`:

```json
{
  "teamId": "65f000000000000000000002",
  "challengeId": "<opaque challenge ID>",
  "signature": "<Ed25519 signature, base64>"
}
```

Response (`Lease`):

```json
{
  "lease": "<single-use opaque WebSocket lease>",
  "expiresInSeconds": 60,
  "gatewayUrl": "wss://nia-teams.com/ws/agent-bridge",
  "issuer": "https://nia-teams.com"
}
```

The client verifies `lease.issuer === credentials.issuer` and checks that `gatewayUrl` uses the paired origin's host, pathname `/ws/agent-bridge`, and matching scheme (`wss:` for `https:`, `ws:` for `http:`) without credentials, query, or fragment.

### 1.5 Host Credentials File (`credentials.json`)

Default directory precedence: explicit `configDir`, `NIA_DSH_CONFIG_DIR`, `~/.config/nia-teams-dsh`.

```json
{
  "serverUrl": "https://nia-teams.com",
  "teamId": "65f000000000000000000002",
  "agentSlug": "dsh-host",
  "agentName": "dsh-host",
  "issuer": "https://nia-teams.com",
  "keyGeneration": 1,
  "hostLabel": "dsh@build-server",
  "publicKeyPem": "<Ed25519 SPKI PEM>",
  "privateKeyPem": "<Ed25519 PKCS#8 PEM>",
  "pairedAt": "2026-11-03T00:00:00.000Z"
}
```

`saveCredentials` creates/chmods the directory to `0700` (checking `lstat(configDir).isDirectory()` to reject symlinks on the target directory), writes a temporary file with mode `0600`, and atomically renames it to `credentials.json`. `loadCredentials` checks `lstat(path).isFile()` (which rejects symlinks and non-regular files) and requires no POSIX group/other permission bits (`(mode & 0o077) === 0`), validates all fields, and verifies that `publicKeyPem` matches the public key derived from `privateKeyPem`.

## 2. WebSocket Transport (`/ws/agent-bridge`, `protocolVersion: 3`)

### 2.1 Handshake & Heartbeat

Immediately after opening `gatewayUrl`, the client sends:

```json
{
  "type": "hello",
  "protocolVersion": 3,
  "teamId": "65f000000000000000000002",
  "lease": "<single-use lease>",
  "hostLabel": "dsh@build-server"
}
```

First server frame (`ReadyFrame`):

```json
{
  "type": "ready",
  "protocolVersion": 3,
  "systemPrompt": "Server collaboration policy",
  "tools": [
    { "name": "send_message", "description": "Publish a reply", "inputSchema": { "type": "object", "properties": { "content": { "type": "string" } }, "required": ["content"] } },
    { "name": "chat_history", "description": "Read earlier messages", "inputSchema": { "type": "object" } }
  ],
  "connectionGeneration": "<opaque connection generation>",
  "agent": {
    "teamId": "65f000000000000000000002",
    "slug": "dsh-host",
    "name": "dsh-host",
    "orgName": "Acme"
  },
  "issuer": "https://nia-teams.com"
}
```

Each tool is `{ name: string, description: string, inputSchema: Record<string, unknown>, deferLoading?: boolean }`. JSON Schemas are preserved verbatim. `deferLoading` must be absent or boolean; it is a host loading hint, not an extra model tool. Hosts without native ToolSearch register every tool normally. A reconnect replaces the contract from the new handshake.

`tool.call` passes `{ sessionId, toolCallId, name, arguments }`; the server returns `{ content: string, isError?: boolean }`. Content is already formatted text (including JSON strings), not an object to encode again. `send_message` retains the FIFO publication queue and its publication-before-idle ordering. A successful RPC containing `isError: true` rejects publication; retryable RPC errors retain queue entries. The legacy `group_chat.*` RPC names remain transport types but are not used by model-facing tools.

`BridgeClient.getContract()` exposes the latest `systemPrompt` and `tools`. The server owns collaboration policy, Rich HTML instructions, tool descriptions/schemas, and prompt formatting.

The client validates `protocolVersion === 3`, `agent.teamId === credentials.teamId`, `issuer === credentials.issuer`, and initializes the RS256 confirmation verifier with `${credentials.serverUrl}/oauth2/jwks`.

Frames are UTF-8 JSON text objects up to 512 KiB (`512 * 1024` bytes). Handshake and `ready` each enforce a 15s timeout. Once ready, the client sends a heartbeat every 20s and closes the socket if no valid version-3 frame arrives within 60s:

```json
{ "type": "heartbeat", "protocolVersion": 3, "at": 1793664000000 }
```

| Close code | Meaning | Client behavior |
| --- | --- | --- |
| `4400` | Invalid frame or protocol violation | Disconnect and reconnect with backoff |
| `4401` | Unauthorized, key rotated, or unpaired | Disconnect and reconnect with backoff |
| `4408` | Hello handshake timeout | Disconnect and reconnect with backoff |
| `4409` | Superseded by a newer host connection | Terminal `close()`; stop reconnecting |

Reconnect backoff starts at 1s and doubles up to a 30s base cap with jitter in `[0.75, 1.25)`, resetting upon `ready`.

### 2.2 Deterministic Thread Identity

```text
stableExternalAgentThreadId(groupChatId, teamId)
= "nia-gc-" + base64url(SHA256(UTF8(groupChatId + ":" + teamId))).slice(0, 24)
```

`agentThreadId` identifies the persistent DSH conversation thread for `(groupChatId, teamId)`. Nia `sessionId` identifies the current execution segment on Nia Teams; outbound RPCs and publication retries pass `sessionId`. Every inbound push frame must carry `agentThreadId === stableExternalAgentThreadId(groupChatId, teamId)`.

## 3. Server-to-Host Push Frames & Delivery Acknowledgment

All push frames share `PushBase`:

```ts
interface PushBase {
  protocolVersion: 3;
  deliveryId: string;
  groupChatId: string;   // 24-hex
  sessionId: string;     // 24-hex Nia session ID
  agentThreadId: string; // stableExternalAgentThreadId(groupChatId, teamId)
}
```

### 3.1 `thread.message`

```ts
interface ThreadMessage extends PushBase {
  type: 'thread.message';
  prompt?: string; // server-formatted collaboration input
  reason: 'message' | 'joined';
  groupChat: {
    title: string;
    url: string;
    members: Array<{
      kind: 'human' | 'agent'; id: string; name: string; orgName?: string;
    }>;
  };
  invokedBy?: { userId?: string; userName: string };
  triggerMessageId: string;
  messages: Array<{
    id: string;
    kind: 'human' | 'agent' | 'system';
    authorId?: string;
    authorName: string;
    replyToMessageId?: string;
    content: string;
    createdAt: string;
    attachments?: Array<{
      name: string; mimeType: string; size: number; url: string; transcript?: string;
    }>;
  }>;
}
```

Forward nonempty `prompt` verbatim through `resolveThreadPrompt(frame)`, including resumed sessions; absent or empty prompts use `formatThreadMessage(frame)`. A silent turn may receive another `thread.message` whose prompt contains `<system-reminder>`. Reminder policy belongs to the server.

### 3.2 `card.action`

```ts
interface CardAction extends PushBase {
  type: 'card.action';
  cardId: string; // starts with `agent_bridge:${teamId}:`
  decision: 'approved' | 'canceled';
  clickedBy: {
    userId: string; name: string; teamRole?: 'owner' | 'admin' | 'member';
  };
  _meta?: Record<string, unknown>; // carries nia/confirmationToken when decision === 'approved'
}
```

### 3.3 `thread.cancel`

```ts
interface ThreadCancel extends PushBase {
  type: 'thread.cancel';
  reason: 'user_aborted' | 'removed_from_group';
}
```

### 3.4 Delivery Acknowledgment & Deduplication

When all registered push handlers for an inbound frame resolve, the client sends:

```json
{
  "type": "ack",
  "protocolVersion": 3,
  "sessionId": "65f000000000000000000003",
  "deliveryId": "<deliveryId>"
}
```

If no handler is registered for that push type or a handler throws, no `ack` is sent. Accepted deliveries are deduplicated in an insertion-ordered cache of `(sessionId, deliveryId)` (default 2,000 entries); duplicate deliveries already accepted on the process re-send `ack` without re-running handlers.

## 4. Host-to-Server RPC

### 4.1 Request & Response Envelopes

Request (`rpc.request`, default 30s timeout):

```json
{
  "type": "rpc.request",
  "protocolVersion": 3,
  "requestId": "<UUID>",
  "method": "tool.call",
  "params": { "sessionId": "65f000000000000000000003", "toolCallId": "<UUID>", "name": "chat_history", "arguments": { "limit": 50, "offset": 0 } }
}
```

Success response (`rpc.response`):

```json
{
  "type": "rpc.response",
  "protocolVersion": 3,
  "requestId": "<same UUID>",
  "ok": true,
  "result": { "content": "Earlier messages", "isError": false }
}
```

Error response (`rpc.response`, raises `BridgeRpcError(code, message, retryable)`):

```json
{
  "type": "rpc.response",
  "protocolVersion": 3,
  "requestId": "<same UUID>",
  "ok": false,
  "error": { "code": "invalid_request", "message": "Invalid parameters", "retryable": false }
}
```

Turn completion sends `thread.activity` with `state: 'idle'` and the processed `deliveryId`, without reply content. All model-facing tools invoke `tool.call` with host-bound session context. Terminal output and SDK results are not publications.

### 4.2 RPC Methods

| Method | Parameters (`params`) | Description |
| --- | --- | --- |
| `tool.call` | `sessionId`, `toolCallId: string`, `name: string`, `arguments: object` | Execute any connection or session tool advertised for the calling thread (primary v3 method, including `send_message` and `chat_history`); returns `{ content: string, isError?: boolean, published?: boolean, message?: string }` |
| `group_chat.send_message` | `sessionId`, `content: string`, `toolCallId: string` | Legacy v1/v2 alias for `send_message` retained on the server for backward compatibility |
| `group_chat.history` | `sessionId`, `limit: number` (`1..100`), `offset: number` (`>= 0`) | Legacy v1/v2 alias for `chat_history` retained on the server for backward compatibility |
| `card.upsert` | `sessionId`, `toolCallId`, `cardId`, `title`, `subtitle`, `description?`, `actionLabel: "允许执行"`, `verifyToolName`, `verifyArguments` | Create or update a pending TaskBar confirmation card |
| `card.cancel` | `sessionId`, `cardId: string` | Cancel a pending TaskBar card |
| `thread.activity` | `sessionId`, `state: "executing" \| "waiting" \| "idle"`, `label?: string`, `errorMessage?: string`, `deliveryId?: string` | Update live Agent activity status in the GroupChat |

`cardId` uses namespace `agent_bridge:${teamId}:${agentThreadId}:${callId || randomUUID()}`.

- For tool approvals (`verifyToolName: "dsh.approval"`), `verifyArguments` is `{ agentThreadId, toolName, callId, reason }` (missing `callId` / `reason` normalized to `""`).
- For approval-intent questions (`verifyToolName: "dsh.question_approval"`), `verifyArguments` is `{ agentThreadId, questionIds: string[] }`.

### 4.3 Publication Queue (`PublicationQueue`)

`PublicationQueue` buffers turn-end idle telemetry (without `arguments`) and ordinary question prompts across transient disconnects (FIFO, up to 256 entries / 16 MiB). The queue flushes on `ready` and retries transient RPC failures every 2s until acknowledged or rejected with `retryable: false`.

## 5. TaskBar Confirmation Token (`_meta["nia/confirmationToken"]`)

### 5.1 Verification Rules

When a member clicks **允许执行** on a TaskBar card, Nia Teams verifies that the clicker is an active member (`owner`, `admin`, or `member`) of the external Agent, signs an RS256 confirmation JWT, and delivers `card.action` with `decision: "approved"`, `clickedBy: { userId, name, teamRole }`, and `_meta["nia/confirmationToken"]`.

The host verifies `_meta` via `verifyHumanActionContext(action._meta, { server: 'agent-bridge', tool: verifyToolName, arguments: verifyArguments, expectedCardId: cardId })` from `@nia-teams/mcp-sdk/auth`:

| Claim | Verification rule |
| --- | --- |
| `iss` | Matches paired `credentials.issuer` |
| `aud` | `"nia-teams-workload"` |
| `sub` | `"nia-teams-platform"` |
| `principal_type` | `"service"` |
| `human_confirmed` | `true` |
| `confirmed_by` | Non-blank 24-hex user ID of the confirming member |
| `confirmed_by_name` | Non-blank display name of the confirming member |
| `confirmation_card_id` | Matches pending `cardId` |
| `context_server` | `"agent-bridge"` |
| `context_tool` | `"dsh.approval"` or `"dsh.question_approval"` |
| `context_arguments_sha256` | `canonicalJsonSha256(verifyArguments)` |
| `iat`, `exp`, `jti` | `iat <= now < exp`, token lifetime and age `<= 300s`, non-blank `jti` |

### 5.2 Canonical JSON Digest (`canonicalJsonSha256`)

1. Primitives (`string`, `boolean`, `null`, finite `number`) serialize via `JSON.stringify` (`-0` serializes as `"0"`).
2. Dense arrays serialize in index order.
3. Plain objects serialize with own enumerable string keys sorted in UTF-16 code-unit order (`Array.prototype.sort()`) with no whitespace.
4. `undefined`, non-finite numbers, `bigint`, symbols, functions, class instances, sparse arrays, and circular references throw `TypeError`.

### 5.3 Approval Outcomes

- **Tool approval (`dsh.approval`)**: Returns `'allowed-once'` after token verification succeeds, or immediately when `toolName` is listed in host `sessionAllowTools`. Card dismissal (`decision: "canceled"`) denies execution; missing or invalid tokens fail closed.
- **Question approval (`dsh.question_approval`)**: Maps verified card approval or dismissal to the DSH question's approve/reject option (`ASK_ABORTED` on abort, `ASK_CANCELLED` if no reject option exists). Question batches mixing approval-intent and ordinary items without request-level `request.intent` approval are rejected with `BAD_ANSWER`.

## GroupChat sender identity and mentions

Incoming messages carry sender metadata, for example `[chat:<chatId>] Alice (<userId>): ...`, or `senderId` in structured channel payloads. This bridge's raw `thread.message` uses `messages[].authorId`; its formatted prompt lists `Alice (<userId>)` and member IDs. Use the received sender/member ID, not the display name.

To notify a member with a native Nia Teams highlight, emit `<mention userId="<userId>" />` in the published reply. Plain `@Name` is text, not a real mention. Do not invent IDs; consult the member list/history if needed.

## Dynamic harness registration

On tool-service injection and each `onReady`, the host synchronizes registrations with `getContract().tools`, adding new tools and disposing removed ones. Optional `thread.message.tools` are registered in the owning Agent scope, excluding names from `ready.tools`. Omission retains them, and an empty list or `thread.cancel` clears them. Until first ready, send/history placeholders supply the initial names. Native DSH has no ToolSearch, so loading hints are ignored. Connection-wide collaboration tools bypass the local approval hook; session tools keep DSH’s normal local approval policy. Nia Teams performs ACL checks and confirmation. `send_message` queues the full arguments object, including `questions` without requiring `content`, and marks `toolSent`; other tools use `tool.call` with the owning session, call ID and combined cancellation signal. String output is rendered once.
