# AGENTS.md

Repository context for AI coding agents maintaining `@nia-teams/dsh-plugin`.

- Configuring or embedding this package in a DeepSeek Harness host: read `skills/nia-teams-dsh/SKILL.md`.
- Wire-level Agent Bridge HTTP/SSE v2 contract: read `../core/docs/SPECIFICATION.md` and `docs/SPECIFICATION.md`.

## Scope & Layering

`@nia-teams/dsh-plugin` bridges a DeepSeek Harness 0.2.x / 0.3.x host to Nia Teams in-process via `@nia-teams/agent-bridge-core` (`Ed25519TokenRefresher` + `BridgeSupervisor`).
`@deepseek-ai/cordis` supplies the plugin lifecycle; the host supplies `agents` and optional `tools`, `agentPresets`, and `agentDefaultModel` services. Model providers, workspace execution, and session persistence remain host responsibilities.

- `src/index.ts`: Cordis named plugin exports (`name`, `inject`, `Config`, `apply`) instantiating `Ed25519TokenRefresher`, `NiaTeamsHost`, and `BridgeSupervisor`.
- `src/plugin.ts`: `NiaTeamsHost` and `DshSessionAdapter` (1:1 Nia 24-hex `sessionId` → DSH session mapping, `system-prompt/assemble` injection, `agent/request` model/effort override, in-process tool registration, TaskBar approval cards, human questions, steering, cancellation, child-agent ownership).
- `src/events.ts`: `DshTranscript` translating DSH 0.3.x `agent/assistant-stream` and DSH 0.2.x / 0.3.x `session/event` into Bridge v2 uplink events with stream/commit deduplication and server schema validation.
- `src/tools.ts`: Progressive tool discovery (`nia_search_tools`, `nia_call_tool`) and `ToolResult` formatting for in-process `ctx.tools.register`.
- `src/questions.ts`: Numbered human question formatting and complete-batch reply parsing.
- `src/cli.ts`, `src/pairing.ts`, `src/credentials.ts`: `nia-dsh connect | pair | status` backed by `@nia-teams/agent-bridge-core`.

## Invariants

- **Cordis named exports**: `src/index.ts` exports `name`, `inject`, `Config`, and `apply` with **no `default` export**. A default export hides `inject` metadata from `@deepseek-ai/cordis-plugin-loader`.
- **1:1 Nia session mapping**: Map each 24-hex Nia `sessionId` directly to its own DSH session. Do not share one DSH session across different `sessionId` values.
- **Usage & event validation**: Never emit `cachedWrite` on `usage` events; fold `cacheWriteTokens` into `uncachedInput`. Bound `model` (`<=200`), `toolName` (`<=512`), and validate `toolCallId` (`1..256`). Wait for `uplink.waitForAck(turn.startSeq)` before calling `callBridgeTool`.
- **Confirmation token verification**: `dsh.approval` and `dsh.question_approval` verify `action._meta["nia/confirmationToken"]` via `verifyConfirmationToken` from `@nia-teams/agent-bridge-core` against the trusted `issuer`, `cardId`, `tool`, and `arguments` digest. Missing or tampered tokens fail closed and withdraw the card. Ordinary approvals return `'allowed-once'` without mutating `sessionAllowTools`.
- **Ownership isolation**: Platform tools and approvals enforce `ownsAgent(agent)` (root + `isOwnedBy` descendants). Child-agent `assistant/message` and `turn/end` stay private to the parent.
- **Verification**: Run `npm run typecheck`, `npm run build`, `npm test`, and `npm pack --dry-run` before publishing.
