# Nia Teams Claude Code Plugin

Run Claude Code from a Nia Teams chat while keeping its workspace and Claude authentication on the host. The bridge streams responses, renders tool activity and native subagents, and resumes each chat's Claude Code session independently. The Claude Code process stays resident between turns. A turn with background subagents stays active through the native parent follow-up so it can report the results back to the chat.

[简体中文](README_CN.md)

AI coding assistants: load the [Claude Code skill](./skills/nia-teams-claude-code/SKILL.md) at `node_modules/@nia-teams/claude-code-plugin/skills/nia-teams-claude-code/SKILL.md`.

## Start

Use Node.js 20.3+ and configure Claude Code authentication on the machine running the bridge. The Claude Agent SDK supplies the executable on supported platforms; `--claude-bin <path>`, `NIA_CLAUDE_BIN`, and `CLAUDE_BIN` select an override in that order.

```sh
npm install -g @nia-teams/claude-code-plugin
cd /path/to/workspace
nia-claude connect
nia-claude start
nia-claude status
```

![Nia Teams pairing screen](docs/assets/agent-pairing.png)

## Permissions

Claude Code uses its normal local settings, and the bridge mounts the `nia` MCP server. The bridge auto-allows tools from `nia`. Other native permission prompts open signed Nia Teams TaskBar cards. Approval applies to one invocation; an unanswered card expires after five minutes.

![TaskBar approval card](docs/assets/taskbar-approval.png)

To bypass native permission prompts:

```sh
nia-claude start --dangerously-skip-permissions
```

