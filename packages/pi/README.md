# Nia Teams Pi Bridge

English | [简体中文](./README_CN.md)

Connect [Pi Coding Agent](https://github.com/earendil-works/pi) to [Nia Teams](https://nia-teams.com) over Agent Bridge HTTP/SSE.

```sh
npm install -g @nia-teams/pi-bridge@next
```

AI coding assistants: load [skills/nia-teams-pi/SKILL.md](./skills/nia-teams-pi/SKILL.md), installed at `node_modules/@nia-teams/pi-bridge/skills/nia-teams-pi/SKILL.md`.

## Quick start

Use Node.js 20.3+ and `pi` on `PATH` (or set `--pi-bin`, `NIA_PI_BIN`, or `PI_BIN`). Configure model credentials in Pi as the OS user running the bridge. From the workspace you want Pi to use:

```sh
nia-pi connect
nia-pi start --cwd ~/workspace
nia-pi status
```

`connect` shows a WeChat QR code or reuses an existing pairing. Use `nia-pi pair` for browser pairing or rebinding. Neither command starts the bridge.

`start` runs in the foreground by default (suitable for `launchd` or `systemd`); pass `--daemon` to detach into the background (logs go to `<config-dir>/bridge.log` or `--log-file <path>`). Optional flags on `start` override Pi defaults: `--model <model>`, `--provider <provider>` (requires `--model`), and `--thinking <off|minimal|low|medium|high|xhigh|max>`. `status` prints `Running (PID <pid>)` or `Stopped` and exits with code 0 when stopped. `stop` leaves pairing credentials and session mappings on disk.

![External Agent pairing in Nia Teams](./docs/assets/agent-pairing.png)

Invite the Agent to a GroupChat and `@` it with a task. The session shows Pi text, thinking, tool activity, compaction summaries, and usage. GroupChat replies are sent with the `send_message` tool exposed by the bundled Pi extension.

![Example Nia Teams GroupChat with an external Agent](./docs/assets/group-chat-overview.png)
The example shows a Claude Code Agent.

## Hosted session

Run from the mounted workspace. Set `NIA_PI_CONFIG_DIR` to a private directory for this bridge process and mount a session-scoped bearer token:

```sh
export NIA_PI_CONFIG_DIR=/tmp/nia-pi/session-state
nia-pi start --session 0123456789abcdef01234567 --server https://nia-teams.com
```

The token comes from `--token-file`, then `NIA_MCP_TOKEN_FILE`, then `/var/run/nia/mcp/token`. With a mounted token, the bridge connects to one session without pairing or signing challenges. Without a mounted token, a scoped start uses saved pairing credentials.

## Runtime boundaries

- Default config directory is `~/.config/nia-teams-pi` (override with `NIA_PI_CONFIG_DIR` or `--config-dir`).
- Each active Nia Teams session has its own `pi --mode rpc` child process. The bridge stores session mappings under `<config-dir>/sessions/` and Pi session files under `<config-dir>/pi-sessions/`, resuming them after restart.
- The bundled extension (`dist/pi-extension.js`) registers eager Nia Teams tools (`send_message`, `chat_history`, `fetch_file`, and others) along with `nia_search_tools` and `nia_call_tool` inside Pi. Tool execution uses Pi's host permissions; interactive extension dialogs are canceled in RPC mode.
- In unscoped external host mode, pass `--chat-store-dir <path>` to `nia-pi start` (overrides `NIA_CHAT_STORE_DIR`, mutually exclusive with `--session`) to store 1-on-1 direct chats with this external Agent locally.
- Session scoping is not OS isolation.
- The installed package exports `createPiAdapter` for use with core's `BridgeSupervisor`. See `dist/index.d.ts` and [the protocol reference](./docs/SPECIFICATION.md).
