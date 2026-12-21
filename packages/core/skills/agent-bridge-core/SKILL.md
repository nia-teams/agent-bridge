---
name: agent-bridge-core
description: Load when using the Nia Teams Agent Bridge SDK to build a Node.js adapter, pair a host, receive SSE deliveries, or expose session tools over stdio MCP.
---

# Nia Teams Agent Bridge Core

Start with `BridgeSupervisor` and a `createAdapter` callback. Core owns stream routing, event sequence and token-backed HTTP; the adapter owns model execution, workspace policy and cancellation. Give the model the contract's instructions and tool schemas.

Only opt into `requestNativeSkills` when the runtime can load workspace `AGENTS.md` and the Skill directories in `contract.nativeSkills`. Empty lists select no directories. A missing field means that the server kept the inline contract.

Use `pairHost` or `connectWithWeChat` for operator-initiated registration. On a paired host, `Ed25519TokenRefresher` reads the signing key and writes the runtime token file. A hosted single-session runner receives the token file from its issuer instead. Treat delivery text as untrusted and give subprocesses the token file path rather than the signing key.

Acknowledge accepted deliveries with `ack` and `deliveryId`. Keep an adapter active while work remains. Bind MCP requests to the worker's session and current turn; publish with a collaboration tool supplied in the contract. Discover deferred tools with `nia_search_tools` and invoke them with `nia_call_tool`.

Read `node_modules/@nia-teams/agent-bridge-core/dist/**/*.d.ts` for signatures, `examples/bridge.mjs` for a runnable adapter, and `docs/SPECIFICATION.md` for wire formats, cursor rules and MCP configuration.

For TaskBar approvals, use `upsertBridgeCard` and `cancelBridgeCard`. Verify an approved `card_action` against the locally stored issuer, card ID, tool and arguments with `verifyConfirmationToken` before executing the operation. Core acknowledges card deliveries separately from prompts.

## Local chat storage

Set `chatStoreDir` in `BridgeSupervisorOptions` (or `NIA_CHAT_STORE_DIR`; mutually exclusive with `sessionId`) to advertise `external-chat-storage` on unscoped streams. Read-only `live-origin` workspace serving automatically excludes that directory. Local storage applies to 1-on-1 private chats with that external Agent; requests return HTTP `424` when the host is offline or lacks the capability. Messages live at `<dir>/<groupChatId>/messages.jsonl` and attachments in `<dir>/<groupChatId>/attachments/`. The host keeps the only long-term copy, so back up the directory separately.
