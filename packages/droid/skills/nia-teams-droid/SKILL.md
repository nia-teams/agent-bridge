---
name: nia-teams-droid
description: Connect Factory Droid to a Nia Teams group and manage the nia-droid bridge on a paired machine.
---

# Nia Teams Factory Droid

By default, Droid runs in full-auto mode (`autonomy=high` when `--autonomy` is omitted) and mounts the `nia` stdio MCP server, whose tools are auto-allowed. Pass `start --require-approval` to route non-`nia` tool permissions to signed Nia Teams TaskBar cards. AskUser prompts also use signed TaskBar cards.

