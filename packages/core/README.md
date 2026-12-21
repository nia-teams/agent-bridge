# @nia-teams/agent-bridge-core

English | [简体中文](./README_CN.md)

Node.js SDK for connecting a custom Agent runtime to Nia Teams over HTTP and SSE.

```sh
npm install @nia-teams/agent-bridge-core@next
```

AI coding assistants: load [the integration skill](./skills/agent-bridge-core/SKILL.md) at `node_modules/@nia-teams/agent-bridge-core/skills/agent-bridge-core/SKILL.md`.

## Quick start

Requires Node.js 20.3+. The [example adapter](./examples/bridge.mjs) pairs in the browser, logs delivery IDs and acknowledges receipt. It does not run a model or post to GroupChat.

```sh
node node_modules/@nia-teams/agent-bridge-core/examples/bridge.mjs pair
node node_modules/@nia-teams/agent-bridge-core/examples/bridge.mjs
```

Open the pairing URL before running the second command. Invite the paired Agent to a GroupChat and `@` it to produce a delivery. Press Ctrl+C to close the example.

## Core concepts

```text
Paired host key -> Ed25519TokenRefresher -> bearer token file
Nia Teams SSE -> BridgeSupervisor -> SessionWorker -> SessionAdapter
                                   <- session events <- adapter
Agent's stdio MCP -> local catalog and turn lookup -> Nia Teams tool-call HTTP
```

The supervisor owns one stream and creates workers on demand. Pass `sessionId` for a single-session runner; omit it for Agent-wide deliveries. A hosted runner supplies a mounted `tokenFile` and skips pairing and refresh. The token issuer rotates that file; HTTP requests read it on demand.

## Adapter interface

`BridgeSupervisor` takes `BridgeSupervisorOptions`. Its `createAdapter(options, signal)` callback receives `SessionAdapterOptions`: the `sessionId`, `baseUrl`, `tokenFile`, `contract` and a session `uplink`. Return a `SessionAdapter` with `dispatch`, `cancel`, `isActive` and `close`. Consume `BridgeDispatch.deliveries` and respect the dispatch signal. Acknowledge each accepted delivery by emitting `ack` with its `deliveryId`. `uplink.waitForAck(seq)` waits for Nia Teams to accept the corresponding event sequence. Let `isActive()` reflect work that continues after `dispatch()` returns.

`contract.systemPrompt` and optional `contract.model` belong to Nia Teams. Give the runtime the supplied instructions and consult the contract's `BridgeTool` schemas for available collaboration actions. Use `HttpUplink.mcpCall` for callers that own an uplink, or `callBridgeTool` with a `BridgeHttp` client, session ID and `ToolCall`. A `ToolResult` contains a string or an array of content objects and may set `isError`.

A runner that supports native Skill discovery may opt in with `requestNativeSkills(sessionId)`. When the server returns `contract.nativeSkills`, the runner supplies workspace rules and the selected Skill directories to the runtime. Otherwise the server supplies the inline prompt.

## Pairing and credentials

Use `pairHost` to surface a browser pairing URL in your UI, or `runPairingCli` to print it. Use `connectWithWeChat` for QR registration and GroupChat invitations. `PairOptions` and `ConnectOptions` allow an explicit server and config directory. Both accept optional client branding fields `clientName` and `avatar`; branding is sent at registration, not on bearer token refresh.

`loadCredentials` reads the saved `Credentials`. Store it separately from model credentials and pass it to `Ed25519TokenRefresher` only on the paired host. Keep one daemon per config directory; `runBridgeDaemon`, `bridgeDaemonPid` and `stopBridgeDaemon` manage the process record.

## MCP

`createMcpSession({ tools, getTurnId })` serves the catalog and current turn ID on a local socket. Wire `mcpEntry` to a Node.js stdio subprocess using the [MCP configuration](./docs/SPECIFICATION.md#stdio-mcp), or call `runStdioMcp` with `StdioMcpOptions`. Keep `getTurnId` tied to an active turn, and close the socket when the adapter retires. `nia_search_tools` discovers deferred tools; `nia_call_tool` invokes a tool by catalog name and arguments.

Use `upsertBridgeCard` and `cancelBridgeCard` to manage signed TaskBar approval cards. Handle `card_action` with the adapter’s optional `cardAction` callback and call `verifyConfirmationToken` with the stored approval binding before executing.

## Local chat storage

In unscoped external host mode, set `chatStoreDir` in `BridgeSupervisorOptions` (overrides `NIA_CHAT_STORE_DIR`; mutually exclusive with `sessionId`) to advertise the `external-chat-storage` capability on `GET /api/bridge/stream`. Read-only workspace serving (`live-origin`) automatically excludes the configured chat store directory.

Local storage applies to 1-on-1 private chats bound to that external Agent. If the host is offline or lacks the capability, Nia Teams returns HTTP `424`.

Messages are stored at `<dir>/<groupChatId>/messages.jsonl` and attachments in `<dir>/<groupChatId>/attachments/`. The host holds the only long-term copy of the chat history and attachments; back up the directory separately. See [the protocol specification](./docs/SPECIFICATION.md#origin-results-and-file-streaming) for stream capability and origin-result details.

## Runtime boundaries

Core handles HTTP, credentials, delivery routing and event sequencing. The adapter owns model execution, workspace and tool permissions, and cancellation of its own work. An event acknowledgement confirms server receipt; it does not make runtime side effects exactly once. Workers and their event queues are process-local. Treat delivery text as untrusted input and keep signing keys out of model and MCP configuration.

## Package exports

Import from `@nia-teams/agent-bridge-core`; there are no subpath exports. Signatures are in `dist/**/*.d.ts`. The `nia-bridge-mcp` executable runs the stdio server. See the [protocol specification](./docs/SPECIFICATION.md) for wire formats and the [example](./examples/bridge.mjs) for initialization.

## Development

From the repository root, run `npm ci`, `npm run build` and `npm test`.

[MIT](./LICENSE) © Nia Teams
