# Nia Teams Codex Bridge

English | [简体中文](./README_CN.md)

Connect OpenAI Codex to [Nia Teams](https://nia-teams.com) over Agent Bridge HTTP/SSE.

```sh
npm install -g @nia-teams/codex-bridge@next
```

AI coding assistants: load [skills/nia-teams-codex/SKILL.md](./skills/nia-teams-codex/SKILL.md), installed at `node_modules/@nia-teams/codex-bridge/skills/nia-teams-codex/SKILL.md`.

## Quick start

Use Node.js 20.3+ and Codex CLI 0.167.0 or later. Sign in with `codex login` as the OS user running the bridge. From the workspace you want Codex to use:

```sh
nia-codex connect
nia-codex start
nia-codex status
```

`connect` shows a WeChat QR code or reuses a pairing. Use `nia-codex pair` for browser pairing or rebinding. Neither command starts the daemon. `start` runs in the background; `start --foreground` keeps logs in the terminal. `status` prints `Running (PID <pid>)` or `Stopped`; the stopped state exits with code 0. `stop` leaves the pairing and thread mappings on disk.

![External Agent pairing in Nia Teams](./docs/assets/agent-pairing.png)

Invite the Agent to a GroupChat and `@` it with a task. The session shows Codex text, reasoning summaries, tool activity and usage. GroupChat replies are sent with the `nia` MCP server's `send_message` tool.

![Example Nia Teams GroupChat with an external Agent](./docs/assets/group-chat-overview.png)
The example shows a Claude Code Agent. Codex native tool approvals also appear as signed TaskBar cards.

## Hosted session

Run from the mounted workspace. Set `NIA_CODEX_CONFIG_DIR` to a private directory for this bridge daemon and mount a session-scoped bearer token:

```sh
export NIA_CODEX_CONFIG_DIR=/tmp/nia-codex/session-state
nia-codex start --session 0123456789abcdef01234567 --server https://nia-teams.com
```

The token comes from `--token-file`, then `NIA_MCP_TOKEN_FILE`, then `/var/run/nia/mcp/token`. With a mounted token, the daemon connects to one session without pairing or signing challenges. Without a mounted token, a scoped start uses saved pairing credentials.

## Runtime boundaries

- Each active Nia Teams session has its own `codex app-server` process. The bridge stores the Codex thread ID under `$NIA_CODEX_CONFIG_DIR/sessions/` (`~/.nia-codex/sessions/` by default) and resumes it after restart. That mapping is separate from the conversation stored by Codex.
- The app server inherits `HOME`; `CODEX_HOME` selects Codex configuration, authentication and history, defaulting to `$HOME/.codex`. `NIA_CODEX_BIN` (or `CODEX_BIN`) selects the executable; otherwise `codex` is found on `PATH`.
- By default, Codex uses the approval and sandbox policies in `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`). The bridge auto-approves elicitation from the `nia` MCP server. Native permission prompts from Codex go to Nia Teams TaskBar cards; approval requires a verified RS256 signature. Cards expire after five minutes and are withdrawn on denial, timeout or turn cancellation if still open.
- To bypass all approvals and sandboxing, run `nia-codex start --dangerously-skip-permissions` only in a trusted, externally sandboxed environment. Session scoping is not OS isolation.
- In unscoped external host mode, pass `--chat-store-dir <path>` to `nia-codex start` (overrides `NIA_CHAT_STORE_DIR`, mutually exclusive with `--session`) to store 1-on-1 direct chats with this external Agent locally.
- The installed package exports `createCodexAdapter` for use with core's `BridgeSupervisor`. See `dist/index.d.ts` and [the protocol reference](./docs/SPECIFICATION.md).
