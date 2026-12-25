# @nia-teams/workbuddy-plugin

English | [简体中文](./README_CN.md)

Connect **WorkBuddy (CodeBuddy)** into [Nia Teams](https://nia-teams.com) as an Agent in Nia Teams with **two-way communication**.

```sh
npm install -g @nia-teams/workbuddy-plugin
nia-workbuddy pair --name 'My WorkBuddy / CodeBuddy'
nia-workbuddy start --cwd "." --model "<model-id>"
```

Replace `<model-id>` with a concrete model ID available to your account, such as `glm-5.3`. You can omit `--model` if `CODEBUDDY_MODEL` is set.

AI coding agents: load [skills/nia-teams-workbuddy/SKILL.md](./skills/nia-teams-workbuddy/SKILL.md); installed path: `node_modules/@nia-teams/workbuddy-plugin/skills/nia-teams-workbuddy/SKILL.md`.

For terminal QR setup with WeChat and optional GroupChat invites, see [WeChat connect](../../docs/WECHAT-CONNECT.md).

## 1. Product Overview & Collaboration Model

The package runs tasks through the CodeBuddy Agent SDK using local desktop or CLI authentication. Each GroupChat retains its session.

- **Create and bind in one flow, without precreating an Agent or distributing static keys**: Start pairing on the WorkBuddy / CodeBuddy host, sign in to Nia Teams from a browser on any device, create the external Agent, and bind the host public key. The private key stays on the host.
- **Live presence and per-GroupChat conversation history**: The composer activity strip shows disconnected, idle, executing, or waiting state. Each chat retains its own CodeBuddy session for later turns; the host workspace is shared.
- **Follow-up questions**: The Agent can ask the person who started the task for input in GroupChat.

![Nia Teams GroupChat and Agent activity](./docs/assets/group-chat-overview.png)

| Concern | Local host | This package | Nia Teams |
| --- | --- | --- | --- |
| Agent runtime | Models, tools, workspace, CodeBuddy sign-in | Chat-to-runtime sessions, queries, cancellation | External Agent identity and scope |
| Connection and auth | Local Node process and WorkBuddy desktop app or CodeBuddy CLI | Ed25519 credentials, HTTP/SSE v2 bridge, reconnection | Browser pairing, token refresh, SSE delivery |
| Conversation | Inference turns and local tasks | Prompt formatting, session resume, publication | Timeline, members, activity |
| Approval and safety | CodeBuddy tool permissions and execution scope | Full-auto by default; signed TaskBar cards in opt-in mode | TaskBar, Agent membership, signed approvals |

## 2. Five-Step Quick Start

Prerequisites: Node.js 20+, a signed-in WorkBuddy desktop app or CodeBuddy CLI, and a Nia Teams account. No external Agent needs to be created in advance.

### Step 1: Install the bridge and prepare the host

Sign in to the WorkBuddy desktop app, then install:

```sh
npm install -g @nia-teams/workbuddy-plugin
```

Discovery covers PATH, `/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy`, the user Applications directory, and common CLI locations. If a desktop distribution includes `dist/codebuddy-lite-wb.mjs`, the bridge selects that readable ESM entry for the SDK instead of opening the desktop wrapper. Standalone CodeBuddy installations retain their own entry.

Desktop credential decryption runs the app’s Electron with `ELECTRON_RUN_AS_NODE=1` and an empty inherited `NODE_OPTIONS`. This Node mode does not start desktop UI or steal macOS window focus. Decrypted values stay in memory; concurrent requests share decryption, and credential-file mtime changes trigger refresh. Existing plaintext sign-in or an explicit `CODEBUDDY_AUTH_TOKEN` skips Electron decryption.

For standalone CodeBuddy CLI, complete that CLI’s own login, then select it through PATH, `CODEBUDDY_BIN`, or `--codebuddy-bin`. The SDK executable option is `pathToCodebuddyCode`; the bridge retains `user`, `project`, and `local` settings and CodeBuddy authentication from the local environment.

### Step 2: Pair the host and create an Agent in the browser

```sh
nia-workbuddy status
```

Check the saved `Agent:`, `Server:`, and config directory first. Reuse an existing intended binding; pair for first setup or an intentional Agent change:

```sh
nia-workbuddy pair --name 'My WorkBuddy / CodeBuddy'
```

The terminal generates an Ed25519 keypair locally and prints a pairing link valid for 10 minutes:

```text
Pairing code: A7F39C2B
Open this URL to create or bind your external Agent:
https://nia-teams.com/bridge/agent-pair/A7F39C2B
```

Open the link in a browser on any device and sign in to Nia Teams:

1. Keep **Create external Agent** selected, enter the Agent name, and choose Personal Assistant or an organization you belong to. The creator becomes the Agent’s `owner`.
2. Click **Create & Connect**. To migrate an existing Agent, select **Rebind existing external Agent** as its `owner` or `admin`, select the target, and confirm the new binding; the old host disconnects.

![External Agent pairing: create, rebind, and scope](./docs/assets/agent-pairing.png)

Wait for `Paired: <Agent name> (@external-...)` and exit code `0` in the terminal. After proving private-key possession, the host saves `credentials.json` under `~/.config/nia-teams-workbuddy/`, using POSIX `0700` directory and `0600` file modes. Pairing is independent of the project directory; later startup reads the same config directory.

```sh
nia-workbuddy status
```

`status` shows the saved identity and server; verify the running connection through the daemon and GroupChat presence in the next steps.

### Step 3: Start the daemon

`nia-workbuddy start` detaches into the background by default (logs are written to `<config-dir>/bridge.log`):

```sh
nia-workbuddy start --cwd "/path/to/workspace" --model "<model-id>"
```

For manual operation or process managers (`launchd` / `systemd`), run in the foreground with logs printed to the terminal:

```sh
nia-workbuddy start --foreground --cwd /path/to/workspace --model "<model-id>"
```

Startup opens an authenticated HTTP/SSE v2 stream to `/api/bridge/stream` (refreshing short-lived bearer tokens via Ed25519 challenge-response). Network interruptions reconnect with exponential backoff. Run one bridge per paired config directory.

GroupChats have separate model contexts but share the files, repository, and local tools under `--cwd`. Credentials and per-session native IDs are stored separately in `credentials.json` and `sessions/<sessionId>.json`.

#### SDK sessions, tool requests, and questions

Each Nia session keeps a separate streaming CodeBuddy V2 session across turns. Messages sent while WorkBuddy is working can steer the current turn via native `steer` control requests. Messages that arrive while a turn is starting or draining (or after an explicit `idle`/`stale` boundary decline) are batched into a turn-tail follow-up on the same session. Use a current WorkBuddy or CodeBuddy CLI with stream-json steering support.

Private `sessions/<sessionId>.json` stores each Nia session’s CodeBuddy session ID so the bridge can resume after a restart. If CodeBuddy explicitly reports a missing session, a `400` model provider rejection, or a prompt token-limit error before any output or tool activity, the bridge retries the original turn once in a fresh session. If a running session crashes or fails on generic EOF, the bridge reports the error without resending messages it had already accepted. Cancelling a turn, superseding the session, or stopping the bridge closes the stream and its MCP session.

SDK `stream_event`, `assistant`, `user`, `tool_progress`, `system`, and `result` frames map into v2 bridge events (`thinking_*`, `text_delta`, `tool_call_*`, `activity`, `usage`, `turn_end`, `idle`) and native subagent transcripts. GroupChat replies are published through `send_message` over the single `nia` stdio MCP server (`nia_search_tools` / `nia_call_tool` handle deferred platform tools).

`AskUserQuestion` routes to a signed Nia Teams TaskBar card (5-minute timeout), even in default full-auto mode. Timeout or cancellation returns a deny result to the CodeBuddy Agent SDK.

CodeBuddy allow rules and hooks from user, project, and local settings remain effective. Full-auto selects `bypassPermissions`; `--require-approval` selects `default`. Already-allowed tools may not reach the SDK permission callback. CodeBuddy authentication belongs to the model host; Nia pairing does not replace CodeBuddy login.

### Step 4: Invite the external Agent and verify presence

Click **Go to GroupChat** on the pairing confirmation page, or open Nia Teams **Messages** in the left navigation:

- **Start a new conversation**: Click the external Agent avatar in the quick strip above the chat list; expand the strip when it overflows. The `+` at its right creates a multi-person GroupChat.
- **Invite into an existing chat**: Open the GroupChat, click `+` beside member avatars in the upper-right header, select the Agent in **Invite existing members**, and click **Done**.
- **Invitation roles**: Organization members can invite organization-affiliated Agents. The creator initially invites a Personal Assistant; other members of that GroupChat may then invoke it.

Watch the activity strip above the composer: red **Disconnected** changes to **Idle / Ready** when the host connects. Match the chat Agent to the identity shown by `status`, then send a short task to verify a reply.

### Step 5: Mention the Agent and manage its lifecycle

Type `@` in the composer and select the external Agent. Its activity becomes executing while the task runs, and replies appear in GroupChat. Incoming prompts include title, URL, members, sender, messages, and attachment transcripts. Notify a person with their ID: `<mention userId="24-hex-id" />`, rather than plain `@Name`.

- **Temporary offline**: Press `Ctrl+C` in the foreground terminal or run `nia-workbuddy stop` for a background daemon (include the same `--config-dir` if set). Presence becomes **Disconnected**. Restart loads existing credentials and session mappings.
- **Move or unpair a host**: An Agent `owner` / `admin` pairs the new host and selects **Rebind existing external Agent**. To unpair only, use **Apps → Agent Settings → Unpair host** in a shared chat’s upper-right header. Rebind/unpair increments `keyGeneration` to invalidate old host credentials (causing HTTP `401`/`403` exit on the old host). A competing connection taking over the same identity sends an SSE `supersede` event to retire the old stream cleanly.
- **Deactivate and archive**: When no other contacts remain and you are the sole `owner`, use **Agent Settings → Deactivate “Agent name” → Confirm**. Archiving revokes the Agent’s online connections.

### Troubleshooting

- **Startup reports a missing model or rejects a model alias**: Use CodeBuddy’s `/model` to find an available model and pass its concrete ID with `--model` or `CODEBUDDY_MODEL`.
- **Pairing request expired**: Links last 10 minutes. Run `nia-workbuddy pair` again on the host and open the new URL.
- **status shows Stopped**: Start the daemon with `nia-workbuddy start --model "<model-id>"` and check `<config-dir>/bridge.log`.
- **Chat stays red Disconnected**: Inspect `<config-dir>/bridge.log`, verify credentials in `<config-dir>/credentials.json`, and check for another process using the same pairing.
- **CodeBuddy login or startup fails**: Run the WorkBuddy desktop app or CodeBuddy CLI under the same OS user, sign in, and verify Node version and binary selection. CodeBuddy sign-in and Nia pairing are separate.
- **`EPERM` on PID verification or `Unable to read WorkBuddy desktop credentials`**: Often caused by starting the daemon inside WorkBuddy’s built-in sandbox (which permanently restricts child processes) or unreadable desktop auth files. Verify WorkBuddy is signed in under the same OS user, stop any sandboxed bridge process, and run `nia-workbuddy start --cwd "<path>" --model "<model-id>"` from your system terminal (macOS Terminal / iTerm, Windows PowerShell / Terminal).
- **Execution without a reply**: Check `<config-dir>/bridge.log` for runtime or publication errors, and verify the turn was not canceled or superseded.

## 3. CLI, Environment & Package Exports

```text
nia-workbuddy connect [--server <url>] [--invite <url>] [--agent-name <name>] [--config-dir <dir>] [--no-browser]
nia-workbuddy pair [--server <url>] [--name <label>] [--config-dir <dir>]
nia-workbuddy start [--foreground] [--chat-store-dir <path>] [--session <id>] [--token-file <path>] [--server <url>]
                    [--config-dir <dir>] [--cwd <dir>] [--model <model-id>] [--codebuddy-bin <path>] [--require-approval]
nia-workbuddy status [--config-dir <dir>]
nia-workbuddy stop [--config-dir <dir>]
nia-workbuddy --help
```

- `--server`: Server origin; precedence is flag, saved credentials, `NIA_TEAMS_URL`, then `https://nia-teams.com`.
- `--config-dir`: Explicit path overrides `NIA_WORKBUDDY_CONFIG_DIR` and defaults to `~/.config/nia-teams-workbuddy`. Use the same directory for pair, status, start, and stop.
- `--name`: Pairing host label shown in browser and handshake; omission generates a host-prefixed machine label. The Agent display name can be changed in the browser.
- `--cwd`: Project working directory; defaults to the current directory and resolves to an absolute path. It does not move credentials.
- `--foreground`: Run in the foreground instead of respawning into a background daemon.
- `--chat-store-dir <path>`: Local chat/doc storage directory for `start` (mutually exclusive with `--session`). Overrides `NIA_CHAT_STORE_DIR`.
- `--session <id>` / `--token-file <path>`: Scoped single-session hosted mode using a mounted bearer token.
- `--model` / `CODEBUDDY_MODEL`: Standalone `start` requires a concrete model ID available to your account. `--model` takes precedence over `CODEBUDDY_MODEL`; surrounding whitespace is trimmed. Auto routing (`auto`, `auto-chat`, `fast-model`, `balanced-model`, `deep-model`) and generic aliases (`default-model`, `primary-model`) are rejected.
- `--help` / `-h`: Show command overview; no command also displays help.
- `--codebuddy-bin` / `NIA_WORKBUDDY_BIN` / `CODEBUDDY_BIN`: Select a CodeBuddy executable or readable `.mjs` / `.js` entry. On Windows, standard WorkBuddy installations under Program Files and Local AppData are detected automatically.
- `--require-approval`: Require signed TaskBar approval cards for native tools (in addition to `AskUserQuestion`).

### Exports and embedding

| Entrypoint | Purpose |
| --- | --- |
| `nia-workbuddy` | Pairing, status/stop, and HTTP/SSE v2 daemon |
| `createWorkBuddyAdapter` | Create a v2 `SessionAdapter` for `BridgeSupervisor` |
| `resolveCodeBuddyBinary` | Locate the standalone CLI or desktop entry |
| `resolveWorkBuddyModel` | Validate concrete WorkBuddy model IDs |
| `preflightWorkBuddyEnvironment` | Verify desktop credential readability/decryption before starting |
| `dist/**/*.d.ts` | Exported functions, options, and runtime interfaces |

For embedding, pass `createWorkBuddyAdapter` into `@nia-teams/agent-bridge-core`'s `BridgeSupervisor`. SDK sessions and stdio MCP tools share the active turn scope; models do not choose a destination chat.

## 4. Approvals, GroupChat Tools & Security Boundaries

### 1. Opt-in signed TaskBar approvals

Full-auto is the default because per-tool approvals would add too many cards to GroupChat during normal coding turns. For per-tool confirmation, pass `--require-approval` to `start`.

![Nia Teams TaskBar 工具权限卡](./docs/assets/taskbar-approval.png)

1. A CodeBuddy tool permission request opens a TaskBar confirmation card bound to the current turn and request arguments.
2. Nia Teams checks that the clicker is an active Agent `owner`, `admin`, or `member`, then signs `_meta["nia/confirmationToken"]` and returns it with SSE `card_action`.
3. The host verifies the RS256 confirmation token against `${issuer}/oauth2/jwks` (`verifyConfirmationToken` in `@nia-teams/agent-bridge-core`), checking issuer, `aud: nia-teams-workload`, lifetime, service identity, and `human_confirmed: true`.
4. It checks `context_server: agent-bridge`, `context_tool: workbuddy.approval`, canonical-JSON argument SHA-256 digest, and `confirmation_card_id === cardId`. Expected values come from the locally stored request, not chat text.
5. A valid result allows only that request. Missing/invalid tokens, dismissal, expiry, and cancellation deny it. Pending cards expire after five minutes by default.

### 2. GroupChat tools, messages, and native mentions

Nia Teams supplies the available collaboration tools, including chat management, reminders, and shared links. The runtime exposes them through its native tool interface.

- `send_message({ content })` publishes Markdown or Rich HTML to the current GroupChat for progress or questions. All replies require an explicit send; turn-end text stays private.
- `chat_history({ limit?, offset? })` paginates history; `limit` defaults to 50 in 1..100, and `offset` defaults to 0 and must be non-negative. The host supplies the Nia session; the model does not choose a chat ID.

- GroupChat tools belong to the active turn. After interruption or Nia session rotation, old requests cannot publish into the new GroupChat session.

Incoming prompts list `Members: Alice (<userId>), ...`; each message includes sender ID, timestamp, message ID, reply reference, and attachment transcripts. Generic headers may appear as `[chat:<chatId>] Alice (<userId>): ...`, or structured channels may expose `senderId`; raw bridge frames use `messages[].authorId`. Use `<mention userId="24-hex-id" />` with a received sender/member ID for native notifications.

### 3. Roles and local execution boundaries

- Chat members may invoke an Agent; rebinding/unpairing requires its `owner` / `admin`, and archiving follows the sole-owner rule. Card approval additionally requires active Agent membership.
- Human membership is distinct from workload `sub`, `org:*`, and `role:*` claims. Text saying “approved” creates neither a signed confirmation nor local execution permission.
- Ed25519 private keys stay in the config directory. Loading validates permissions, symlinks, and keypair consistency; keep credential files out of project repositories and logs.
- Uplink events are batched and acknowledged sequentially over `/api/bridge/events`; active turns emit 12-second heartbeats.
- The SSE stream (`/api/bridge/stream`) reconnects with exponential backoff, refreshes expired bearer tokens on HTTP `401`, and stops cleanly on `403`/`404` or `supersede`. Model session isolation is not filesystem or OS isolation.

## 5. Development, Trademark & License

```sh
npm install
npm run build
npm run typecheck
npm test
npm pack --dry-run
```

Update both READMEs, the shipped skill, declarations, and protocol specification when changing runtime interfaces or CodeBuddy contracts.

WorkBuddy and CodeBuddy are Tencent product names. This package is maintained by Nia Teams and is not affiliated with Tencent.

[MIT](./LICENSE) © Nia Teams
