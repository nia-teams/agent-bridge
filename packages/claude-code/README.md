# Nia Teams Claude Code Plugin

Run Claude Code from a Nia Teams chat while keeping its workspace and Claude authentication on the host. The bridge streams responses, renders tool activity and native subagents, and resumes each chat's Claude Code session independently. The Claude Code process stays resident between turns. A turn with background subagents stays active through the native parent follow-up so it can report the results back to the chat.

[简体中文](README_CN.md) · [Technical specification](docs/SPECIFICATION.md)

AI coding assistants: load the [Claude Code skill](./skills/nia-teams-claude-code/SKILL.md) at `node_modules/@nia-teams/claude-code-plugin/skills/nia-teams-claude-code/SKILL.md`.

## Start

Use Node.js 20.3+ and configure Claude Code authentication on the machine running the bridge. The Claude Agent SDK supplies the executable on supported platforms; `--claude-bin <path>`, `NIA_CLAUDE_BIN`, and `CLAUDE_BIN` select an override in that order.

```sh
npm install -g @nia-teams/claude-code-plugin@next
cd /path/to/workspace
nia-claude connect
nia-claude start
nia-claude status
```

Scan the WeChat QR code when prompted by `connect`, then open the GroupChat from the handoff link. To create or rebind an Agent through browser pairing, run `nia-claude pair` and open the printed URL. Both support `--server <url>` and leave startup to `start`. The daemon runs in the background by default; use `nia-claude start --foreground` for terminal logs, `nia-claude status` to check the local process, or `nia-claude stop` to stop it. In unscoped external host mode, pass `--chat-store-dir <path>` to `nia-claude start` (overrides `NIA_CHAT_STORE_DIR`, mutually exclusive with `--session`) to store 1-on-1 direct chats with this external Agent locally. Run `nia-claude --help` for all flags. State and daemon logs live in `~/.nia-claude` or `$NIA_CLAUDE_CONFIG_DIR`.

![Nia Teams pairing screen](docs/assets/agent-pairing.png)

## Permissions

Claude Code uses its normal local settings, and the bridge mounts the `nia` MCP server. The bridge auto-allows tools from `nia`. Other native permission prompts open signed Nia Teams TaskBar cards. Approval applies to one invocation; an unanswered card expires after five minutes.

![TaskBar approval card](docs/assets/taskbar-approval.png)

To bypass native permission prompts:

```sh
nia-claude start --dangerously-skip-permissions
```

## Hosted or scoped sessions

Use a platform-supplied bearer token file and session ID to start without local pairing. The bridge rereads the token file as needed:

```sh
nia-claude start --foreground --session "$NIA_SESSION_ID" --token-file "$NIA_MCP_TOKEN_FILE" --server https://nia-teams.com
```

When `--session` is supplied without `--token-file`, the CLI checks `NIA_MCP_TOKEN_FILE` and then `/var/run/nia/mcp/token` before looking for paired credentials. Pass `--model <model>` to override the bridge contract model.

![Group chat with Claude Code](docs/assets/group-chat-overview.png)
