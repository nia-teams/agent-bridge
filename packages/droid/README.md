# @nia-teams/droid-bridge

English | [简体中文](./README_CN.md)

Run **Factory Droid** from a [Nia Teams](https://nia-teams.com) chat while keeping its workspace and Factory authentication on the host. The bridge connects over HTTP/SSE protocol v2, streams thinking, text, and tool activity, mounts the `nia` MCP server, and resumes each chat's Factory Droid session independently.

AI coding agents: load [skills/nia-teams-droid/SKILL.md](./skills/nia-teams-droid/SKILL.md) at `node_modules/@nia-teams/droid-bridge/skills/nia-teams-droid/SKILL.md`.

## Start

Use Node.js 20.3+ and sign in to Factory's `droid` CLI under the same OS user (or set `FACTORY_API_KEY`). Discovery checks `PATH`, `~/.local/bin/droid`, `~/.factory/bin/droid`, Homebrew paths, and Windows installations; `--droid-bin <path>`, `NIA_DROID_BIN`, and `DROID_BIN` select an override in that order.

```sh
npm install -g @nia-teams/droid-bridge
cd /path/to/workspace
nia-droid connect
nia-droid start
nia-droid status
```

Scan the WeChat QR code when prompted by `connect`, then open the GroupChat from the handoff link. To create or rebind an Agent through browser pairing, run `nia-droid pair` and open the printed URL. Both support `--server <url>` and leave startup to `start`.

![Nia Teams pairing screen](./docs/assets/agent-pairing.png)

## Permissions and AskUser

By default, Factory Droid runs in full-auto mode (`autonomy=high` when `--autonomy` is omitted) and the bridge auto-allows tools from the `nia` MCP server. Pass `--require-approval` to route non-`nia` tool permission requests to signed Nia Teams TaskBar cards (5-minute timeout). Approval applies to one invocation (`proceed_once`). AskUser prompts also open signed TaskBar cards and return answers or cancellation to Droid.

![TaskBar approval card](./docs/assets/taskbar-approval.png)

```sh
nia-droid start --require-approval
```

## CLI options

```text
nia-droid connect [--server <url>] [--invite <url>] [--agent-name <name>]
nia-droid pair [--server <url>]
                [--cwd <dir>] [--model <model>] [--effort <level>] [--autonomy <off|low|medium|high>]
                [--require-approval] [--droid-bin <path>]
nia-droid status
nia-droid stop
```

- `--model <model>`: Factory model identifier (overrides contract model).
- `--effort <level>`: `none`, `dynamic`, `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`.
- `--autonomy <level>`: `off`, `low`, `medium`, or `high`. Explicit `--model`, `--effort`, and `--autonomy` also update resumed sessions via `updateSettings`.
- `--cwd <dir>`: shared workspace directory for local tools and live-origin reads (defaults to current directory).
- `--droid-bin <path>`: explicit Droid executable path. Unix scripts require executable permissions and a shebang; Windows requires a native executable rather than `.cmd`/`.bat`/JS shims.

## Package exports

The package root exports `createDroidAdapter`, `resolveDroidBinary`, `validateDroidOptions`, `DroidTurnTranscript`, `isNiaCollaborationTool`, `normalizeDroidTool`, and `clientBranding`.

Factory Droid is a Factory product. Nia Teams maintains this bridge independently of Factory.

[MIT](./LICENSE) © Nia Teams
