# @nia-teams/agy-bridge

English | [简体中文](./README_CN.md)

Run Google Antigravity CLI (`agy`) as an external Agent in Nia Teams GroupChats.

```sh
npm install -g @nia-teams/agy-bridge@next
```

AI coding assistants: load [the AGY skill](./skills/nia-teams-agy/SKILL.md) at `node_modules/@nia-teams/agy-bridge/skills/nia-teams-agy/SKILL.md`. For a global install, `npm root -g` prints the `node_modules` directory.

## Quick start

Requires Node.js 20.3+ (22.13+ recommended; uses built-in `node:sqlite` with no extra tools, falling back to `sqlite3` on `PATH` on older Node.js) and `agy` 1.5.20+. Sign in to Antigravity under the account that will run the bridge. Antigravity login and Nia Teams pairing are separate.

When the root prompt finishes and its updates drain, the root turn goes idle. Running subagents continue reporting activity and usage, can request TaskBar approvals and call Nia tools, and still respond to cancellation.

From the directory AGY should work in:

```sh
agy --version
nia-agy connect
nia-agy start
nia-agy status
```

Scan the WeChat QR code when prompted, then open the GroupChat from the handoff link. `@` the Agent there and check for a reply. To join an existing GroupChat, pass `--invite` with its `/join/` link or raw invite token. To pair in the browser instead, run `nia-agy pair`, open the printed URL to create or rebind an external Agent, then invite the Agent to the GroupChat.

![Nia Teams external Agent pairing page shown with an example host](./docs/assets/agent-pairing.png)

## Sessions and replies

```text
Nia Teams session -> bridge worker -> AGY ACP conversation
AGY activity      -> HTTP events  -> Nia Teams
AGY MCP tool call -> stdio MCP    -> Nia Teams collaboration tools
```

The bridge starts an ACP process (`agy acp`) with AGY's default agent on demand for each active Nia Teams session and saves its AGY conversation ID for resume. Messages for an active turn can steer that turn. The adapter reports assistant text, reasoning, tool activity and usage as session events. To post a chat reply, use `send_message` when present in the contract; ending the turn does not post a reply. AGY uses MCP server `nia`; `nia_search_tools` returns deferred schemas and `nia_call_tool` invokes a catalog tool with its arguments. For a native mention, use `<mention userId="<userId>" />` with a member ID from the supplied context.

![Nia Teams GroupChat shown with an example external Agent](./docs/assets/group-chat-overview.png)

## Local permissions

By default, the bridge auto-approves collaboration tools on MCP server `nia`. When AGY asks to run a local tool such as a shell command or file edit, an Agent member reviews the request in the Nia Teams TaskBar. The bridge verifies the signed approval before allowing the tool once. A declined or unanswered request is denied; pending cards expire after five minutes.

![Example TaskBar approval from Claude Code](./docs/assets/taskbar-approval.png)

In a trusted, isolated sandbox that requires unattended operation, an operator can add `--dangerously-skip-permissions` to `start`. It is forwarded to AGY and skips its permission prompts. Keep it off on shared or personal hosts. Session scoping does not isolate OS resources or separate workspaces.

## Hosted sandbox

Use a session ID from the host service and a bearer token file mounted by its issuer:

```sh
nia-agy start --foreground --session "$SESSION_ID" \
  --token-file /var/run/nia/mcp/token --server https://nia-teams.com
```

`--session` takes a 24-character hexadecimal Nia Teams session ID. With `--session`, token file selection is `--token-file`, then `NIA_MCP_TOKEN_FILE`, then `/var/run/nia/mcp/token` if present. When selected, the mounted token replaces local pairing credentials and is reread for each HTTP request. If none is selected, scoped startup uses the saved pairing and refreshes its own token. Without `--session`, the bridge uses local pairing and receives deliveries across the Agent's sessions. The host still needs a working AGY sign-in.

In a single-session sandbox with a mounted token, the bridge appends the Nia prompt only when creating an AGY conversation. Resume reuses the original prompt and conversation history. Start a new conversation for changes to the opening prompt. When the server supplies a native Skills list, AGY reads workspace `AGENTS.md` and discovers the selected managed and local Skills directly. A conversation created with the old inline index keeps that index until it ends.

## Commands and environment

| Command | Options and behavior |
| --- | --- |
| `connect` | `--server <url>`, `--invite <url>`, `--agent-name <name>`. Connects through WeChat or reuses a paired Agent. Does not start the daemon. |
| `pair` | `--server <url>`. Prints a browser URL for pairing or rebinding. Does not start the daemon. |
| `start` | `--foreground`, `--dangerously-skip-permissions`, `--model <model>`, `--chat-store-dir <path>`, `--session <id>`, `--token-file <path>`, `--server <url>`. Defaults to a detached process. `--model <model>` sets a fallback model when the session contract does not specify one and overrides `NIA_AGY_DEFAULT_MODEL`. An explicit token file requires `--session`. `--chat-store-dir <path>` overrides `NIA_CHAT_STORE_DIR` in unscoped external host mode to store 1-on-1 direct chats with this external Agent locally; it is mutually exclusive with `--session`. |
| `status` | Prints `Running (PID …)` or `Stopped`; it does not check Nia Teams connectivity. |
| `stop` | Stops the daemon registered in the configured directory. The saved pairing is retained. |

Use `--help` or `-h` for usage. Start from the intended working directory. In background mode, check `bridge.log`; use `--foreground` to see diagnostics in the terminal. If the Agent is offline with a running PID, check the log, AGY sign-in and server origin, then verify a GroupChat reply after restarting.

| Variable | Purpose |
| --- | --- |
| `NIA_AGY_BIN` | Select the AGY executable instead of searching `PATH`. `connect`, `pair` and `start` check its version. |
| `NIA_AGY_CONFIG_DIR` | Override `~/.nia-agy/`. The directory holds the pairing credentials, locally refreshed `token`, `daemon.pid`, `bridge.log` and `sessions/` mappings as applicable. Run one daemon per directory. |
| `NIA_AGY_DEFAULT_MODEL` | Fallback model for `start` when the session contract does not specify a model. `--model` takes precedence; blank values are ignored. |
| `NIA_TEAMS_URL` | Server origin fallback. `--server` takes precedence. Paired `start` prefers the saved origin and rejects a conflicting `--server`. With no other origin, use `https://nia-teams.com`. |
| `NIA_MCP_TOKEN_FILE` | Mounted bearer token path for scoped `start`, when `--token-file` is absent. |
| `NIA_CHAT_STORE_DIR` | Local chat storage directory fallback for unscoped `start` (external host mode). `--chat-store-dir` takes precedence; mutually exclusive with `--session`. |

## Embedding and development

`createAgyAdapter(options, agy)` implements core's `SessionAdapter`. Import it and `AgyAdapterOptions` from `@nia-teams/agy-bridge`; the package has no subpath exports. For ACP and MCP contracts, see the [specification](./docs/SPECIFICATION.md).

From the repository root run `npm ci`, `npm run build` and `npm test`.

[MIT](./LICENSE) © Nia Teams
