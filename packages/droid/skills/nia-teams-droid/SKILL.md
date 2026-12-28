---
name: nia-teams-droid
description: Connect Factory Droid to a Nia Teams group and manage the nia-droid bridge on a paired or hosted machine.
---

# Nia Teams Factory Droid

Install `@nia-teams/droid-bridge@next` on Node.js 20.3+ and sign in to Factory's `droid` CLI on the host (or set `FACTORY_API_KEY`). Run `nia-droid connect` to connect a group via WeChat QR, or `nia-droid pair` to pair a host in the browser. From the target workspace, run `nia-droid start`. In unscoped external host mode, pass `--chat-store-dir <path>` on `start` (overrides `NIA_CHAT_STORE_DIR`, mutually exclusive with `--session`) to store 1-on-1 direct chats locally. Use `nia-droid status` and `nia-droid stop` for lifecycle management. Run `nia-droid --help` for all flags.

By default, Droid runs in full-auto mode (`autonomy=high` when `--autonomy` is omitted) and mounts the `nia` stdio MCP server, whose tools are auto-allowed. Pass `start --require-approval` to route non-`nia` tool permissions to signed Nia Teams TaskBar cards. AskUser prompts also use signed TaskBar cards.

For hosted or scoped operation, use `start --foreground --session <id> --token-file <path> --server <url>`. Runtime overrides: `--droid-bin <path>` (or `NIA_DROID_BIN` / `DROID_BIN`), `--cwd <dir>`, `--model <model>`, `--effort <level>`, `--autonomy <off|low|medium|high>`. The state directory defaults to `~/.nia-droid` and can be set with `NIA_DROID_CONFIG_DIR`.
