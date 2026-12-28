# `@nia-teams/dsh-plugin` Protocol & Binding Specification

`@nia-teams/dsh-plugin` (`0.4.0-next.x`) implements the Nia Teams Agent Bridge HTTP/SSE v2 protocol via `@nia-teams/agent-bridge-core` (`Ed25519TokenRefresher` + `BridgeSupervisor`).

For the full HTTP/SSE wire specification (pairing, Ed25519 challenge/token exchange, `/api/bridge/stream` SSE frames, `/api/bridge/contract`, `/api/bridge/events` protocol v2, `/api/bridge/tool-call`, `/api/bridge/cards/*`, live-origin workspace reads, and external ChatStore/DocStore), see `@nia-teams/agent-bridge-core` (`packages/core/docs/SPECIFICATION.md`).

## 1. Cordis Plugin Export Contract

`src/index.ts` exports named symbols only (`name`, `inject`, `Config`, `apply`) with **no `default` export** so `@deepseek-ai/cordis-plugin-loader` reads `inject = ['agents']`.

`package.json` declares `dsh.bundle.patch: "./cordis.patch.yml"` so `dsh plugin add @nia-teams/dsh-plugin@next` mounts `id: nia-teams` automatically.

## 2. Session Mapping & Event Translation

- **1:1 Session Isolation**: Each 24-hex Nia `sessionId` maps directly to a DSH session with the same ID (`agents.resume({ resumeSessionId: sessionId })`, falling back to `agents.create({ sessionId, meta: { cwd, agentPreset } })`).
- **Live Streaming + Durable Commit Deduplication**:
  - On DSH 0.3.x, `agent/assistant-stream` (`start` / `chunk` / `end`) streams `thinking_delta`, `text_delta`, `tool_input_start`, `tool_input_delta`, `tool_call_start`, and `usage` live. When the committed `session/event` (`assistant/message`) arrives for the same attempt, already-streamed thinking/text/usage are not duplicated; missing usage is backfilled. Abandoned attempts reset streaming flags.
  - On DSH 0.2.x (without `agent/assistant-stream`), `session/event` (`assistant/message`, `tool/call`, `tool/result`, `turn/end`) emits the complete transcript and usage.
- **Usage Accounting**: DSH `TokenUsage.cacheWriteTokens` is folded into `uncachedInput` (`inputTokens + cacheWriteTokens`). `cachedWrite` is never emitted.

## 3. In-Process Tool Registration

Platform tools are registered directly with `ctx.tools.register` (no stdio MCP child process):

- Non-deferred tools (`deferLoading !== true`) are registered by exact name, alongside `nia_search_tools` (refreshes catalog via `/api/bridge/contract?toolsOnly=1`) and `nia_call_tool` for progressive discovery of deferred or dynamically attached tools.
- Every tool execution awaits `uplink.waitForAck(turn.startSeq)` before calling `/api/bridge/tool-call` with the active `turnId`.

## 4. Signed TaskBar Approval Bindings

Both `approval/request` and approval-intent `user-questions/request` upsert a TaskBar card via `POST /api/bridge/cards/upsert` (`cardId = agent_bridge:${teamId}:${uuid}`) and verify `action._meta["nia/confirmationToken"]` via `verifyConfirmationToken` from `@nia-teams/agent-bridge-core` against `${issuer}/oauth2/jwks` (`RS256`, `aud: "nia-teams-workload"`, `sub: "nia-teams-platform"`, `principal_type: "service"`, `human_confirmed: true`, `context_server: "agent-bridge"`).

| DSH Event | `verifyToolName` | `verifyArguments` |
| --- | --- | --- |
| `approval/request` | `dsh.approval` | `{ sessionId, toolName, callId, reason }` |
| `user-questions/request` (`intent.kind === 'approval'`) | `dsh.question_approval` | `{ sessionId, questionIds }` |

Missing, expired, or tampered tokens fail closed and withdraw the card via `POST /api/bridge/cards/cancel`.
