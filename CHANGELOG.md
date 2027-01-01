# Changelog

All notable changes to `nia-teams/agent-bridge` are documented in this file.

## [0.5.2] - 2027-01-01

### Fixed
- **WorkBuddy CLI spawn & desktop auth recovery (`@nia-teams/workbuddy-plugin`)**:
  - Pass `executable: process.execPath` to `@tencent-ai/agent-sdk` and prepend `dirname(process.execPath)` to `PATH` (preserving Windows `Path` casing) when missing, fixing `spawn node ENOENT` in daemon and non-interactive shells.
  - Skip timestamped backup `.info` files and expired `auth.expiresAt` tokens when reading WorkBuddy desktop credentials so stale/logged-out tokens are not injected into `CODEBUDDY_AUTH_TOKEN`.
  - Detect `401 Authentication required` on turns without side effects, clear the desktop token cache, and retry once on a rebuilt CLI process preserving `savedId`; if the retry still fails, surface a clear re-login error without being overwritten by pre-result error frames.

## [0.5.1] - 2026-12-30

### Added
- **External Agent `mac_transfer` support (`@nia-teams/agent-bridge-core`)**:
  - Unified tool file transfer materialization in `callBridgeTool` covering both `fetch_file` (`_niaBridgeDownload`, backward-compatible) and `mac_transfer` (`_niaBridgeFileTransfer`, bidirectional download and streaming upload).
  - Added single-handle streaming `uploadFile` (`O_NONBLOCK` on POSIX, local SHA-256 computation, atomic verification) and extended `downloadFile` with configurable size/timeout limits, atomic `overwrite: false` protection, and SHA-256 calculation.
  - Advertise the `file-transfer` capability from `BridgeSupervisor` so servers gate `mac_transfer` to upgraded external hosts.
- Aligned all 9 adapter packages to `@nia-teams/agent-bridge-core@0.5.1`.

## [0.5.0] - 2026-12-29

Focused the public repository exclusively on external local Agent integration.

### Breaking Changes
- Removed hosted-sandbox-only CLI flags (`--session`, `--token-file`) and local chat/doc store (`--chat-store-dir`, `NIA_CHAT_STORE_DIR`, `ChatStore`, `LocalDocStore`) from all public packages.
- Removed hosted-sandbox-only native Skills and internal model mappings from `@nia-teams/agy-bridge` (kept full external paired AGY integration).
- Removed internal wire-level protocol specifications (`docs/SPECIFICATION.md`) in favor of user-facing setup guides and TypeScript `.d.ts` definitions.

## [0.4.3] - 2026-12-28

### Fixed
- **Expose emitted card ID in `--mcp-proxy` tool results (`@nia-teams/agy-bridge`)**: Append `[Card emitted: <wireCardId>]` to the `content` array returned to AGY after `upsertBridgeCard` succeeds, so models that only read MCP `content` text receive the exact card ID needed for `cancel_card`.

## [0.4.2] - 2026-12-28

### Fixed
- **Confirmation token `nbf` clock-skew tolerance (`@nia-teams/agent-bridge-core`)**: Allow up to 30 seconds of clock skew on `nbf` in `verifyConfirmationToken` (while preserving the 300-second `exp - iat` maximum lifetime) so hosts whose local clock lags slightly behind the server do not reject valid signed TaskBar approval cards.
- Aligned all 9 adapter packages to `@nia-teams/agent-bridge-core@0.4.2`.

## [0.4.1] - 2026-12-28

### Fixed
- **`fetch_file` local download materialization (`@nia-teams/agent-bridge-core`)**: Restored transparent handling of `_niaBridgeDownload` responses in `callBridgeTool` so external Agents automatically download cross-agent files to `<cwd>/.fetched/<agentId>/<filename>` (or an explicit `to` path) with same-origin transfer URL enforcement, path validation, size verification, and sanitized errors without exposing signed ticket URLs.
- Aligned all 9 adapter packages to `@nia-teams/agent-bridge-core@0.4.1`.

## [0.4.0] - 2026-12-28

Unified all 10 workspace packages (`@nia-teams/agent-bridge-core` and all 9 adapters) onto the HTTP/SSE v2 architecture and promoted `0.4.0` to the npm `latest` dist-tag.

### Added
- **HTTP/SSE v2 transport (`@nia-teams/agent-bridge-core`)**: Replaced the legacy WebSocket client with `BridgeSupervisor`, `Ed25519TokenRefresher`, `HttpUplink`, `SessionWorker`, and `nia-bridge-mcp` stdio MCP server (`GET /api/bridge/stream`, `GET /api/bridge/contract`, `POST /api/bridge/events`, `POST /api/bridge/tool-call`).
- **Local private chat storage (`LocalDocStore`)**: All 9 adapters now support `--chat-store-dir <path>` (or `NIA_CHAT_STORE_DIR`, mutually exclusive with `--session`) to keep 1-on-1 direct chats stored locally on the host.
- **Ranged live-origin reads (`live-origin-range`)**: Added ranged file reads for large workspace files over HTTP.
- **Local HTTP MCP confirmation proxy (`@nia-teams/agy-bridge`)**: Added `--mcp-proxy` to forward local HTTP MCP `_niaCard` confirmation requests to Nia Teams TaskBar cards with pending card persistence across idle restarts.
- **Ollama v2 migration (`@nia-teams/ollama-bridge`)**: Migrated `0.1.0` -> `0.4.0` onto HTTP/SSE v2 and advertised `no-session-transcript` (alongside `@nia-teams/doubao-bridge`).
- **Windows compatibility**: Improved `sqlite3` / `node:sqlite` fallback and `codex.cmd` spawning on Windows.

### Breaking Changes
- **Node.js minimum version**: Raised from `>=20` to `>=20.3` across 9 packages (`@nia-teams/doubao-bridge` remains `>=22`).
- **Legacy `file-channel` / `file.upload_ticket` removed from `core`**: `packages/core/src/file-channel.ts` was not carried over to HTTP/SSE v2. Read-only workspace serving (`live-origin` / `live-origin-range`) and incoming attachment reads (`chat.read_attachment`) remain supported; local-file auto-upload for `update_agent_avatar` and local materialization for `fetch_file` are tracked for follow-up.
- **Default config directory changed for 4 adapters**:
  - `nia-agy`: `~/.config/nia-teams-agy` -> `~/.nia-agy` (override via `NIA_AGY_CONFIG_DIR`)
  - `nia-codex`: `~/.config/nia-teams-codex` -> `~/.nia-codex` (override via `NIA_CODEX_CONFIG_DIR`)
  - `nia-claude`: `~/.config/nia-teams-claude-code` -> `~/.nia-claude` (override via `NIA_CLAUDE_CONFIG_DIR`)
  - `nia-droid`: `~/.config/nia-teams-droid` -> `~/.nia-droid` (override via `NIA_DROID_CONFIG_DIR`)
  - (`pi`, `dsh`, `workbuddy`, `doubao`, `ollama` keep `~/.config/nia-teams-*`.)
- **CLI flags removed or renamed**:
  - `--server-url` -> `--server` across all standalone CLIs (except `nia-dsh`, which keeps `--server-url`).
  - `nia-agy`, `nia-codex`, `nia-claude`: removed `--cwd` (use current working directory), `--config-dir` (use `NIA_*_CONFIG_DIR`), `--log-file`, `--label`, `--name`, `--full-auto`, `--require-approval`, `--bypass-approvals`, `--sandbox`, `--no-browser`, `--no-start`, `--group-link` (use `--invite` on `connect`).
  - `nia-agy`: removed `--agy-bin` (use `NIA_AGY_BIN`), `--mode`, `--timeout-ms`.
  - `nia-codex`: removed `--codex-bin` (use `NIA_CODEX_BIN` or `CODEX_BIN`), `--model` (configure via `~/.codex/config.toml`).
  - `nia-claude`: removed `--timeout-ms` (`--claude-bin` and `--model` are retained; `NIA_CLAUDE_BIN` / `CLAUDE_BIN` also supported).
  - `nia-droid`: removed `--config-dir` (use `NIA_DROID_CONFIG_DIR`), `--name`, `--label`, `--full-auto`, `--no-browser`, `--no-start`, `--log-file`.
  - `nia-workbuddy`: removed `--full-auto`, `--label`, `--log-file`, `--no-start` (`--cwd`, `--config-dir`, `--codebuddy-bin`, `--model`, `--name`, `--require-approval` retained).
- **Default daemon vs foreground behavior**:
  - **Detach by default** (pass `--foreground` under `launchd` `KeepAlive`, `systemd`, or Windows services): `nia-agy`, `nia-codex`, `nia-claude`, `nia-workbuddy`, `nia-droid`.
  - **Foreground by default** (pass `--daemon` to detach): `nia-pi`, `nia-doubao`, `nia-ollama`.
  - `dsh-plugin`: runs inside `dsh web`.
- **Session state storage**: `threads.json` is retired; per-session mappings are stored under `<configDir>/sessions/` (existing paired credentials remain compatible when pointing `NIA_*_CONFIG_DIR` to the previous directory; active conversation threads start fresh on first v2 turn).
- **Runtime minimum versions**:
  - Codex CLI `>= 0.167.0`
  - Antigravity CLI (`agy`) `>= 1.5.20` (uses built-in `node:sqlite` on Node.js `>= 22.13`, falls back to `sqlite3` on `PATH` on older Node.js)
  - Bundled `@anthropic-ai/claude-agent-sdk` `0.3.319` (`@nia-teams/claude-code-plugin`)
  - Bundled `@tencent-ai/agent-sdk` `0.3.300` (`@nia-teams/workbuddy-plugin`)

### Rollback
Legacy `0.3.x` packages remain published on npm and compatible with the server:
- `@nia-teams/agent-bridge-core@0.3.22`
- `@nia-teams/agy-bridge@0.3.15`
- `@nia-teams/codex-bridge@0.3.15`
- `@nia-teams/claude-code-plugin@0.3.14`
- `@nia-teams/pi-bridge@0.3.14`
- `@nia-teams/dsh-plugin@0.3.11`
- `@nia-teams/workbuddy-plugin@0.3.16`
- `@nia-teams/doubao-bridge@0.3.11`
- `@nia-teams/droid-bridge@0.3.11`
- `@nia-teams/ollama-bridge@0.1.0`

## [0.3.x] - 2026-11 / 2026-12 (Legacy WebSocket)
- WebSocket-based `@nia-teams/agent-bridge-core` up to `0.3.22` with `file-channel` (`v0.3.11`), read-only `live-origin` (`v0.3.12`), and initial `external-chat-storage`.
