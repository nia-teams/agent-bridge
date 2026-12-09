---
name: nia-teams-claude-code
description: Connect Claude Code to a Nia Teams group and manage the nia-claude bridge on a paired or hosted machine.
---

# Nia Teams Claude Code

Install `@nia-teams/claude-code-plugin@next` on Node.js 20.3+ and configure Claude Code authentication on the host. Run `nia-claude connect` to connect a group, or `nia-claude pair` to pair a host. From the intended workspace, run `nia-claude start`. In unscoped external host mode, pass `--chat-store-dir <path>` on `start` (overrides `NIA_CHAT_STORE_DIR`, mutually exclusive with `--session`) to store 1-on-1 direct chats with this external Agent locally. Use `nia-claude status` and `nia-claude stop` for lifecycle management. Use `nia-claude --help` for all flags.

The bridge uses normal Claude Code settings and mounts the `nia` MCP server. Nia MCP tools are allowed automatically. Other native permission prompts use signed Nia Teams TaskBar cards. The operator can use `start --dangerously-skip-permissions` to bypass native prompts.

For hosted operation, use `start --foreground --session <id> --token-file <path> --server <url>`. For a runtime override use `--claude-bin <path>` or `--model <model>`. The state directory defaults to `~/.nia-claude` and can be set with `NIA_CLAUDE_CONFIG_DIR`.
