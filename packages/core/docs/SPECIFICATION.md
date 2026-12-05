# Nia Teams Agent Bridge v3 Specification

Wire-level contract between Nia Teams (`https://nia-teams.com`) and external Agent hosts implemented by `@nia-teams/agent-bridge-core` (`src/pairing.ts`, `src/bridge-client.ts`, and `src/types.ts`). `teamId`, `groupChatId`, and Nia `sessionId` are 24-character hex identifiers (`teamId` identifies the paired Agent).

## 1. Host Pairing & Ed25519 Challenge-Lease Authentication

### 1.1 HTTP Transport

The server URL is an HTTP(S) origin without credentials, path, query, or fragment. JSON POST requests use `Content-Type: application/json`; GET requests carry no body. HTTP redirects are rejected. Requests use a 15-second timeout combined with any caller `AbortSignal`; non-2xx responses raise `BridgeHttpError`.

### 1.2 Start & Browser Approval

The host generates an Ed25519 keypair (SPKI public PEM, PKCS#8 private PEM) and a 32-byte random `registrationNonce` encoded as unpadded `base64url`.

`POST /api/agent-bridge/pairing/start`:

```json
{
  "publicKey": "-----BEGIN PUBLIC KEY-----\n<SPKI base64>\n-----END PUBLIC KEY-----",
  "hostLabel": "custom-agent@build-server",
  "registrationNonce": "<32 random bytes, base64url>",
  "clientName": "My Agent Runtime",
  "avatar": "data:image/png;base64,<PNG bytes encoded as standard base64>"
}
```

`clientName` and `avatar` are optional, client-owned branding metadata, not provider
identifiers. `clientName` is trimmed to 1–80 characters and must not contain control
characters. `avatar` must be a canonical `data:image/png;base64,...` URL: decoded
PNG file size **≤64 KiB (65,536 bytes)** and dimensions **≤1024×1024 pixels**.
The size limit applies to decoded PNG bytes, not the longer base64 string. The
server validates PNG headers and pixel decoding; SVG, other image formats, remote
URLs, malformed base64, and oversized images are rejected with HTTP 400. Omission
is supported for older clients. `avatarDataUrl` and `avatarUrl` are server input
aliases for the same PNG-only value; SDK clients send the canonical `avatar` field.

Adapters own their product name and image; core transports the values without a
client enum or server-side brand registry. Custom Node.js Agents can supply their
own values through `pairHost({ clientName, avatar, ...options })`.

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
  "agentSlug": "custom-agent",
  "agentName": "custom-agent",
  "issuer": "https://nia-teams.com",
  "keyGeneration": 1
}
```

Browser approval records human consent only: it does **not** replace an existing
host's branding. Only successful registration signature verification in
`pairing/complete` commits `clientName`, `avatar`, and the derived `avatarHash` with
the host key rotation. Failed proof leaves the previous host's branding intact.
A completed rebind replaces the previous host metadata, including removing branding
when the replacement client did not supply it. User-customized Agent avatars win.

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
  "signature": "<Ed25519 signature, base64>",
  "clientName": "My Agent Runtime",
  "avatar": "data:image/png;base64,<PNG bytes encoded as standard base64>"
}
```

The optional `clientName` and `avatar` follow the same validation contract as
`pairing/start`. `BridgeClient(credentials, { clientName, avatar })` reports the
installed client's branding on **every connection attempt and reconnect** via
this lease request; `runSessionDaemon` forwards the same `SessionHostOptions`
fields. Direct callers can use `acquireLease(credentials, signal, { clientName, avatar })`.
The `/challenge` body remains `{ teamId }`; the v1 signing payload above is unchanged
and does not include branding metadata.

Only after verifying the challenge signature and atomically consuming the challenge
does the server synchronize changed metadata to the paired host. Identical values
avoid redundant writes; omitted lease fields leave stored branding unchanged.
Thus an already-paired host updates its icon after upgrading and starting its
client, **without re-pairing**. Invalid supplied metadata fails with HTTP 400;
an invalid signature cannot update metadata.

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

#### Branding display and avatar delivery

The authenticated `GET /api/agent-bridge/pairing/context?reference=<code>` response
includes `clientName` (or `null`) and a lightweight `avatarUrl`. Pairing pages use
these for image source and alt text; Agent identity projections use the host avatar
URL for GroupChat members and other identity surfaces. Image data is stored once,
not repeated inline in context/member/message JSON.

- `GET /api/agent-bridge/pairing/:code/avatar.png`: supplied PNG or neutral fallback;
  `Cache-Control: private, no-store`, including expired-code responses (404).
- `GET /api/agent-bridge/host-avatar/:teamId.png?v=<avatarHash>`: a validated stored
  PNG with `Content-Type: image/png` and `X-Content-Type-Options: nosniff`. The current
  12-character SHA-256 hash enables `public, max-age=31536000, immutable`; stale hashes
  return 404/no-store. Unversioned requests and fallback images are not immutable.
- `GET /api/agent-bridge/default-avatar.png`: neutral fallback for clients that omit
  branding. User-customized Agent avatars take precedence over host branding.

### 1.5 Host Credentials File (`credentials.json`)

Core defaults to `~/.config/nia-teams-agent-bridge`; an explicit `configDir` overrides it. Adapters select their own directory and optional environment variable with `defaultConfigDir(dirName, envVar)`. Core does not implicitly read any adapter-specific environment variable.

```json
{
  "serverUrl": "https://nia-teams.com",
  "teamId": "65f000000000000000000002",
  "agentSlug": "custom-agent",
  "agentName": "custom-agent",
  "issuer": "https://nia-teams.com",
  "keyGeneration": 1,
  "hostLabel": "custom-agent@build-server",
  "publicKeyPem": "<Ed25519 SPKI PEM>",
  "privateKeyPem": "<Ed25519 PKCS#8 PEM>",
  "pairedAt": "2026-11-03T00:00:00.000Z"
}
```

`saveCredentials` and `loadCredentials` reject the filesystem root itself as `configDir`; for a path with more than one component, only an existing first component in the case-sensitive set `var`, `tmp`, `etc`, `home`, `Users`, `workspace` can be resolved as the base, and only when it is a non-symlink directory or a symlink with verifiable POSIX `lstat.uid === 0` whose `realpath` target is also a root-owned directory; otherwise traversal starts at the filesystem root, with every subsequent component checked using `lstat` and every symlink rejected. `HOME`/`TMPDIR` never define an exemption. `saveCredentials` creates missing segments individually, requires the requested directory itself to be a regular directory, sets its POSIX mode to `0700`, rejects an existing symlink or non-regular `credentials.json` before writing and immediately before atomic rename, and writes the temporary file exclusively with mode `0600`; `loadCredentials` applies the same path checks without creating or chmodding anything. These portable path checks do not replace OS-level isolation against concurrent directory replacement by an attacker with write access to an ancestor. `loadCredentials` checks `lstat(path).isFile()` (which rejects symlinks and non-regular files) and requires no POSIX group/other permission bits (`(mode & 0o077) === 0`), validates all fields, and verifies that `publicKeyPem` matches the public key derived from `privateKeyPem`.

## 2. WebSocket Transport (`/ws/agent-bridge`, `protocolVersion: 3`)

### 2.1 Handshake & Heartbeat

Immediately after opening `gatewayUrl`, the client sends:

```json
{
  "type": "hello",
  "protocolVersion": 3,
  "teamId": "65f000000000000000000002",
  "lease": "<single-use lease>",
  "hostLabel": "custom-agent@build-server",
  "capabilities": ["live-origin", "external-chat-storage"]
}
```

`capabilities` is optional. Advertise `live-origin` only with a workspace handler registered before the handshake. The bundled `FileChannel` registers one on Windows, Linux, and macOS. Advertise `external-chat-storage` only when a chat store is configured (see [§3.6](#36-external-chat-storage)).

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
    "slug": "custom-agent",
    "name": "custom-agent",
    "orgName": "Acme"
  },
  "issuer": "https://nia-teams.com"
}
```

Each tool is `{ name: string, description: string, inputSchema: Record<string, unknown>, deferLoading?: boolean }`. JSON Schemas are preserved verbatim. `deferLoading` must be absent or boolean; it is a host loading hint, not an extra model tool. Hosts without native ToolSearch register every tool normally. A reconnect replaces the contract from the new handshake.

`tool.call` passes `{ sessionId, toolCallId, name, arguments }`; the server returns `{ content: string, isError?: boolean }`. Content is already formatted text (including JSON strings), not an object to encode again. `send_message` retains the FIFO publication queue and its publication-before-idle ordering. The queue forwards all arguments, including `questions` when `content` is absent or empty; Nia Teams supplies the schema and validates the request. A successful RPC containing `isError: true` rejects publication; retryable RPC errors retain queue entries. The legacy `group_chat.*` RPC names remain transport types but are not used by model-facing tools.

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

`agentThreadId` identifies the stable bridge thread for `(groupChatId, teamId)`. Nia `sessionId` identifies the current execution segment on Nia Teams; outbound RPCs and publication retries pass `sessionId`. Every inbound push frame must carry `agentThreadId === stableExternalAgentThreadId(groupChatId, teamId)`.

## 3. Server-to-Host Push Frames & Delivery Acknowledgment

Thread and card push frames share `PushBase`:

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
  triggerMessageId?: string; // Required except on an empty watermark delivery with throughSeq.
  afterSeq?: number;        // Exclusive; omit or use 0 to start from the beginning.
  throughSeq?: number;      // Inclusive.
  triggerOnly?: boolean;    // Deliver just the triggering message.
  extraContext?: string;    // Supplemental context immediately before the trigger.
  messages: Array<{
    id: string;
    kind: 'human' | 'agent' | 'system';
    authorId?: string;
    authorName: string;
    replyToMessageId?: string;
    content: string;
    createdAt: string;
    questions?: unknown[];
    attachments?: Array<{
      name: string; mimeType: string; size: number; url?: string; downloadUrl?: string; transcript?: string; attachmentId?: string;
    }>;
  }>;
}
```

Use the nonempty server `prompt` as the base, including for resumed sessions; absent or empty prompts use `formatThreadMessage(frame)`. Before model delivery, the host stages each transferable attachment using `downloadUrl` or an eligible `url`. It adds the attachment’s `Local path:` or a download-failure note, without exposing its ticket. Staging is session-scoped under `<configDir>/files/<sessionId>/attachments/`; the host reuses private copies of the same URL and filename. A file-bearing push can wait for the next turn if the runtime only accepts synchronous steering. A silent turn may receive another `thread.message` whose prompt contains `<system-reminder>`. Reminder policy belongs to the server.


With `external-chat-storage`, supply `attachmentId` and the original `name` to reuse a matching stored file from the same `groupChatId`. A local hit takes precedence over `downloadUrl` and `url`; the host adds its absolute path without downloading again. A local-only attachment may omit both URLs. Without the capability, an attachment must include `url` or `downloadUrl`.

For a local-storage chat on a host advertising `external-chat-storage`, the server can send `messages: []` with `throughSeq` or `triggerOnly: true` after persisting the messages to that host. Watermarks are nonnegative safe integers. The host reads `(afterSeq, throughSeq]` from the local store, keeping the newest 21 visible messages in ascending sequence order. When `triggerOnly` is true, it looks up the trigger by ID regardless of sequence. Records whose `metadata.presentation` is `remote-agent-outbound` are excluded in both cases. If `throughSeq` is supplied and the trigger ID is missing or empty, the last visible record in the range is the trigger; a trigger-only delivery presents just that record. Without `throughSeq`, a trigger-only delivery must supply a nonempty `triggerMessageId`.

The host derives `invokedBy` from the trigger when absent and inserts nonempty `extraContext` immediately before the trigger (at the start if it is unavailable). It formats the local messages, including questions, reply IDs and audio transcripts; any nonempty server prompt is kept as a prefix. Attachments on these deliveries come only from the local store. The host can wait for an in-flight download started by a prior append, but the delivery starts no downloads or history RPCs. Nonempty `messages` use the inline delivery path, even if watermark fields are also present.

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

### 3.5 Workspace file requests (`live-origin`)

Nia Teams uses these requests for file links and `fetch_file` sources. The bundled host serves its working directory read-only on Windows, Linux, and macOS and logs the working directory at startup. Workspace requests carry a `requestId` instead of `PushBase` and do not receive `ack` frames.

Nia Teams authorizes reads by the requested root-relative path:

- `public/`: anyone, including people who are not signed in.
- `shared/`: any signed-in Nia Teams user, regardless of chat or organization membership.
- Other paths: formal members of the Agent itself. GroupChat membership alone does not grant access.

For `send_message`, put files under `shared/` or `public/` so other GroupChat members can open them. Include `/f/<agentSlug>/<relative-path>` in `content`, for example `/f/my-agent/shared/report.md` or `![Chart](/f/my-agent/shared/chart.png)`. Links serve the current local file and require the host to be online; sending a link does not upload a copy.

```ts
type WorkspaceRequest =
  | { type: 'workspace.stat'; protocolVersion: 3; requestId: string; path: string }
  | { type: 'workspace.read'; protocolVersion: 3; requestId: string; path: string; uploadUrl: string; maxBytes: number };

type WorkspaceError = 'not_found' | 'invalid_path' | 'forbidden' | 'unavailable';
type WorkspaceResult =
  | { type: 'workspace.stat.result'; protocolVersion: 3; requestId: string; ok: true; isFile: boolean; size: number; modifiedAt: number }
  | { type: 'workspace.stat.result'; protocolVersion: 3; requestId: string; ok: false; errorCode: WorkspaceError; message?: string }
  | { type: 'workspace.read.result'; protocolVersion: 3; requestId: string; ok: false; errorCode: WorkspaceError | 'limit_exceeded'; message?: string };
```

`path` is relative to the working directory, e.g. `shared/report.md`. Use POSIX separators without a leading slash, `/workspace/` prefix, or `.` and `..` components. The host confines reads to its canonical working directory. A symlink or Windows junction target outside that directory returns `forbidden`. On Windows, device names and alternate data streams are not valid request paths, and files without a verifiable identity are rejected. For a regular file, `size` is in bytes and `modifiedAt` is Unix time truncated to whole milliseconds. A directory reports `isFile: false` and `size: 0`.

For a read, the host checks the opened file against `maxBytes` and streams it via `POST uploadUrl` with `Content-Type: application/octet-stream`, `X-Nia-File-Size`, and `X-Nia-File-Mtime`. The size and modification time headers use decimal strings with the same units as the stat result. The upload URL must share the paired server origin; redirects are rejected. HTTP 2xx completes the read without a WebSocket result. An unsuccessful read sends `workspace.read.result` with the original `requestId`.


### 3.6 External chat storage

Enable the optional `external-chat-storage` capability with `--chat-store-dir <dir>` on an adapter's `start` or `connect` command, `NIA_CHAT_STORE_DIR` in the host process, or `BridgeClientOptions.chatStoreDir` for a custom host. The explicit directory takes precedence over the environment. For a host started by a plugin runtime, set the environment on that runtime. There is no default directory. Use a private directory owned by the bridge process user (mode `0700` on POSIX) and assign it to one running bridge process. The bundled workspace handler excludes the store even if it lives under the working directory.

The paired server uses the same authenticated v3 origin channel as `workspace.*`. Send requests after `ready` only if the capability was advertised. Request fields are at the top level, with `type` set to the command, `protocolVersion: 3`, a nonempty `requestId` (up to 128 characters), and `groupChatId`. The host sends no delivery acknowledgments for these requests.

| Command | Additional request fields | Success fields |
| --- | --- | --- |
| `chat.list_messages` | `before?: string`, `through?: string`, `limit?: number` | `{ messages, hasMoreMessages, latestSeq }` |
| `chat.get_message` | `messageId?: string`, `publishKey?: string` (at least one) | `{ message }` (`null` when absent; when both are given, both must match) |
| `chat.append_message` | `message`, `publishKey?: string`, `attachmentDownloads?: Array<{ attachmentId: string; filename: string; downloadUrl: string }>` | `{ status: 'appended' \| 'replay', message, seq }` |
| `chat.update_message` | `messageId`, `if?: Record<string, unknown>`, `patch: Record<string, unknown>` | `{ message }` |
| `chat.read_attachment` | `attachmentId`, `uploadUrl`, `maxBytes` | HTTP POST as for `workspace.read`; no successful WebSocket response |

WebSocket results use `{ type: '<command>.result', protocolVersion: 3, requestId, ok: true, ...successFields }`. Errors use `{ type: '<command>.result', protocolVersion: 3, requestId, ok: false, errorCode }`, including for `chat.read_attachment`. Error codes are `invalid_request`, `invalid_path`, `not_found`, `conflict`, `forbidden`, `limit_exceeded`, and `unavailable`. Error frames omit URLs, local paths, and message bodies.

- **Pagination:** `before` and `through` are message IDs marking exclusive and inclusive upper bounds, respectively; use both to take the stricter bound. An unknown cursor returns `not_found`. The host returns the newest eligible page in ascending sequence order. `limit` is 1–100 (default 50); the frame limit can shorten a page. Use its first returned message ID as the next `before` cursor if `hasMoreMessages` is true. `latestSeq` is the chat-wide high-water mark (`0` for an empty chat).
- **Append:** A message is a JSON object with a nonempty string `id`; other fields are opaque. The host assigns `seq`, starting at 1, and sets `publishKey` from the request if provided. Reusing a `publishKey` returns the current stored message and original sequence without appending or downloading again. Reusing a message ID without a matching key returns `conflict`.
- **Update:** `if` and `patch` keys are top-level fields or dot paths. Numeric segments address existing arrays by zero-based index. All predicates are checked against the current message before applying the patch; comparison uses deep JSON equality, with `null` matching a missing or null value. A failed predicate returns `conflict` without writing. A patch assigns whole values at the given paths; `null` removes a field or array element. Paths apply in object entry order, so removing an array element shifts the following indexes. Use a whole array value to create a new array. The host rejects prototype property paths and patches to `id`, `seq`, or `publishKey`.
- **Attachments:** IDs used as directory names accept lowercase letters, digits, underscores, and hyphens (1–128 characters; reserved filenames are rejected). Filenames must be single safe path components. An attachment ID has one immutable filename within a chat. The host accepts up to 32 download descriptors per append, streams each to a temporary file, and publishes only complete files. Downloads use HTTPS or the paired HTTP origin, without redirects, and are limited to 1 GiB each. The host validates all descriptors, commits the message, and starts background downloads without waiting for them to finish. Downloads use bounded retries and coalesce while an attachment ID is already downloading in that chat. A failed download leaves the committed message and other attachments intact. Attachment lookups wait for the requested attachment’s in-flight download within their request deadline; an attachment still missing after the download finishes returns `not_found`. Reads enforce `maxBytes`, a same-origin `uploadUrl`, and the same no-redirect streaming POST and headers as `workspace.read`.

The host stores `<chatStoreDir>/<groupChatId>/messages.jsonl` and `attachments/<attachmentId>/<safeFilename>`. The UTF-8 JSONL file is authoritative: it holds `{ "op": "append", "seq": number, "message": object }` and `{ "op": "patch", "id": string, "patch": object, "updatedAt": string }` records. The host rebuilds its indices on first access, discarding a malformed or incomplete final line from an interrupted write. Do not edit or replace the store while the bridge is running.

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
| `tool.call` | `sessionId`, `toolCallId: string`, `name: string`, `arguments: object` | Execute any tool advertised by the latest handshake (primary v3 method, including `send_message` and `chat_history`); returns `{ content: string, isError?: boolean, published?: boolean, message?: string }` |
| `file.upload_ticket` | `sessionId` | Return `{ uploadUrl, maxBytes }` for a host-side GroupChat file upload |
| `group_chat.send_message` | `sessionId`, `content: string`, `toolCallId: string` | Legacy v1/v2 alias for `send_message` retained on the server for backward compatibility |
| `group_chat.history` | `sessionId`, `limit: number` (`1..100`), `offset: number` (`>= 0`) | Legacy v1/v2 alias for `chat_history` retained on the server for backward compatibility |
| `card.upsert` | `sessionId`, `toolCallId`, `cardId`, `title`, `subtitle`, `description?`, `actionLabel: "允许执行"`, `verifyToolName`, `verifyArguments` | Create or update a pending TaskBar confirmation card |
| `card.cancel` | `sessionId`, `cardId: string` | Cancel a pending TaskBar card |
| `thread.activity` | `sessionId`, `state: "executing" \| "waiting" \| "idle"`, `label?: string`, `errorMessage?: string`, `deliveryId?: string` | Update live Agent activity status in the GroupChat |

For `update_agent_avatar.path`, `image.url`/`image.urls`, and `video.materials[].file`, the host replaces local paths with uploaded URLs and passes existing HTTP(S) or `/api/` URLs through. Local upload paths resolve from the runtime’s working directory, with `~/` expanded. The host requests `file.upload_ticket`, POSTs one multipart `file`, and uses the HTTP 201 metadata `{ url, name, mimeType, size }`.

For `fetch_file`, the host consumes a JSON `tool.call.content` marked with `_niaBridgeDownload: true`. The payload includes `downloadUrl`, `filename`, `size`, `targetTeamId`, `sourcePath`, and `destinationPath`. The host downloads to the explicit local `to` path if supplied; relative destinations are inside the session staging directory, `~/` expands to the home directory, and the default is `.fetched/<targetTeamId>/<filename>` inside the session directory. The tool result reports the local path without the ticket. The host streams downloads into private temporary files and only replaces the destination after a successful transfer. GroupChat attachments are limited to 1 GiB and cross-team fetches to 128 MiB.

Permission card identifiers use the namespace and request binding defined below.

- Permission relay uses `verifyToolName: "claude_code.permission"` and exact `verifyArguments` as defined in section 6.
- `cardId` uses namespace `agent_bridge:${teamId}:${agentThreadId}:perm:${request_id}:${randomUUID().slice(0, 8)}` (maximum 200 characters).

### Activity lease renewal

`ActivityLease` is the shared live-status keeper used by SessionHost, Codex and
DSH. It renews active `executing` and `waiting` status every 30 seconds (RPC timeout
5 seconds), including long-running model steps, commands and human questions. A
ready event immediately restores the current active status after reconnect. When the bridge is not ready, renewals skip RPC submission rather than waiting for reconnect. Timeout signals report `Agent Bridge RPC timeout`; other caller aborts report `Agent Bridge RPC aborted`.
`record` tracks publication activity without another immediate RPC. Hosts record
the intended state before enqueueing a publication, keeping renewals active during
a slow send. Its revision gates queued activity synchronization (`isCurrent`), so
a newer command, question, idle or cancellation supersedes it. Publication
completion never re-records an older state. One interval exists only while active
entries remain.

Before final idle publication, hosts clear the active entry synchronously. Each
replacement or clear advances its revision and aborts its outstanding RPC signal;
turn abort also clears the entry. Late local callbacks cannot restart a completing
turn's lease. Closing the keeper removes its ready listener and interval. Activity
telemetry errors are best effort and never fail a runtime turn. Cancellation cannot
retract a frame already accepted by the server; transport ordering and the final
idle publication determine server state, not a delayed RPC response.

### 4.3 Publication Queue

The queue buffers explicitly published replies (random UUID `toolCallId`) across transient disconnects: FIFO, at most 256 entries / 16 MiB, rejected before admission if full. Individual frames including envelope overhead must fit 512 KiB. Ready events and 2-second transient-error retries flush the queue. Accepted entries are not evicted. Retries use the same serialized payload; reusing a pending key with different serialized arguments is rejected. Activity-only entries omit `arguments` and `content`. Core 0.3.x accepts the deprecated top-level `content` from older adapters and normalizes it to `arguments: { content }`; callers must supply at most one field. Send acknowledgments prevent resending when only activity synchronization fails. A non-retryable RPC error rejects the entry. Successful and failed turns enqueue final idle status after pending replies, including the processed `deliveryId` and, on failure, `errorMessage`. Cancellation cleanup uses an independent five-second signal for its best-effort idle RPC. This is process-local, not durable storage.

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
| `context_tool` | `"claude_code.permission"` |
| `context_arguments_sha256` | `canonicalJsonSha256(verifyArguments)` |
| `iat`, `exp`, `jti` | `iat <= now < exp`, token lifetime and age `<= 300s`, non-blank `jti` |

### 5.2 Canonical JSON Digest (`canonicalJsonSha256`)

1. Primitives (`string`, `boolean`, `null`, finite `number`) serialize via `JSON.stringify` (`-0` serializes as `"0"`).
2. Dense arrays serialize in index order.
3. Plain objects serialize with own enumerable string keys sorted in UTF-16 code-unit order (`Array.prototype.sort()`) with no whitespace.
4. `undefined`, non-finite numbers, `bigint`, symbols, functions, class instances, sparse arrays, and circular references throw `TypeError`.

### 5.3 Approval Outcomes

Only a verified approved action allows the pending host request. Canceled or invalid confirmations deny it. Ordinary chat text never authorizes tools. The plugin does not infer approval from `clickedBy` role fields. Nia Teams enforces external Agent membership (`owner` / `admin` / `member`) before issuing confirmation tokens; these human roles are distinct from workload identity `sub`, organization scope, or `role:*` claims.

## GroupChat sender identity and mentions

Incoming messages carry sender metadata, for example `[chat:<chatId>] Alice (<userId>): ...`, or `senderId` in structured channel payloads. This bridge's raw `thread.message` uses `messages[].authorId`; its formatted prompt lists `Alice (<userId>)` and member IDs. Use the received sender/member ID, not the display name.

To notify a member with a native Nia Teams highlight, emit `<mention userId="<userId>" />` in the published reply. Plain `@Name` is text, not a real mention. Do not invent IDs; consult the member list/history if needed.

## WeChat connect

`POST /api/agent-bridge/connect/start` requires no browser login. JSON body:

```ts
{
  publicKey: string;         // Ed25519 SPKI PEM
  registrationNonce: string; // 16–512 characters; not blank; no CR or LF
  signature: string;         // Ed25519 signature, unpadded base64url
  agentName: string;         // collapse whitespace to spaces, trim, then 1–60 characters
  hostLabel?: string;        // at most 256 characters; defaults to "External Agent"
  clientName?: string;       // trimmed, 1–80 characters, no ASCII control characters
  avatar?: string;           // PNG data URL; at most 64 KiB decoded, at most 1024 × 1024
  groupInviteToken?: string;  // raw token from /join/<token>; omit for a new chat
}
```

`connectRegistrationMessage` signs these exact UTF-8 bytes:

```ts
Buffer.from(['nia-agent-bridge-connect-v1', normalizedAgentName, registrationNonce, groupInviteToken ?? ''].join('\n'), 'utf8')
```

Do not trim the nonce or token. Without a group token the signed message ends in
one LF; with a token there is no trailing LF. The CLI must extract the token from
an invite URL before calling the API. Full invite URLs and read-only `/share/`
links are not accepted. Invalid, expired or blocked invites return `404` before
there is anything to scan. Invalid signatures return `403`, an already used
registration nonce returns `409`, and starts are limited to 30 per IP per minute (`429`).

Success: `{ flowId, pollSecret, qrUrl, expiresInSeconds: 600 }`. Render `qrUrl`
as a QR code in the terminal. Keep `pollSecret` private.

### Poll for host credentials

`GET /api/agent-bridge/connect/status?flowId=…`, with `X-Poll-Secret: <pollSecret>`
(or `Authorization: Bearer <pollSecret>`). A wrong secret on a live record
returns `403`. A waiting request returns `{ status: 'pending' }`. A missing,
expired or already-consumed result returns `{ status: 'expired' }` (HTTP 200).
The completed result is available for up to five minutes and is returned once:

```ts
{
  status: 'complete';
  userId: string;
  teamId: string;
  agentSlug: string;
  agentName: string;
  issuer: string;
  keyGeneration: 1;
  groupChatId: string;
  groupChatTitle: string;
  handoffUrl: string;
}
```

### An already-paired host

`POST /api/agent-bridge/connect/join-group` takes
`{ teamId, challengeId, signature, groupInviteToken? }`. Obtain a fresh
challenge via `POST /api/agent-bridge/challenge` with `{ teamId }` and sign it
using the normal bridge `challengeMessage` and paired key. Each challenge is
single-use; this endpoint does not need or issue a WebSocket lease. An invite
adds both the canonical active owner and Agent to the existing chat, without
duplicate membership or join events. Without one, it creates a new two-member
chat. Success:

```ts
{ ok: true, userId, teamId, agentSlug, agentName, groupChatId, groupChatTitle, handoffUrl }
```

### Browser handoff

Open `handoffUrl` (`GET /api/agent-bridge/handoff?code=…`) in the user's browser.
The HTML page does not consume the link; `POST /api/agent-bridge/handoff/redeem`
with `{ code }` does and returns `{ ok: true, token, groupChatId, redirectTo }`.
The code expires after five minutes and rechecks the account's active status.
Treat the paired private key and the one-time handoff URL as credentials. The
CLI accepts only absolute HTTP(S) URLs without user credentials. `handoffUrl`
must match the selected server origin and use the exact path
`/api/agent-bridge/handoff`. Configure `--server-url` with the public origin if
a reverse proxy serves the handoff route. The QR payload `qrUrl` may point to a different WeChat provider
origin and must use HTTPS when the selected server uses HTTPS.
