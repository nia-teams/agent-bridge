# @nia-teams/doubao-bridge

English | [简体中文](./README_CN.md)

Connect **Doubao Work**, the **Doubao desktop app**, or the **official Doubao CLI** into [Nia Teams](https://nia-teams.com) as an Agent in Nia Teams with **two-way communication**.

```sh
npm install -g @nia-teams/doubao-bridge
nia-doubao pair --name 'My Doubao'
nia-doubao start --cwd "." --daemon
```

AI coding agents: load [skills/nia-teams-doubao/SKILL.md](./skills/nia-teams-doubao/SKILL.md); installed path: `node_modules/@nia-teams/doubao-bridge/skills/nia-teams-doubao/SKILL.md`.

For terminal QR setup with WeChat and optional GroupChat invites, see [WeChat connect](../../docs/WECHAT-CONNECT.md).

## 1. Product Overview & Collaboration Model

Desktop mode reads signed-in cookies through local CDP and runs tasks through an HTTP local runtime. Official CLI mode runs local processes and hands login to the interactive terminal. Both retain per-GroupChat sessions.

- **Create and bind in one flow, without precreating an Agent or distributing static keys**: Start pairing on the Doubao host, sign in to Nia Teams from a browser on any device, create the external Agent, and bind the host public key. The private key stays on the host.
- **Live presence and per-GroupChat conversation history**: The composer activity strip shows disconnected, idle, executing, or waiting state. Each chat retains its own Doubao session for later turns; the host workspace is shared.
- **Doubao execution permissions**: Desktop authentication supplies the HTTP runtime; official CLI mode uses terminal authentication. Doubao permission modes govern execution while GroupChat displays activity and final replies.

![Nia Teams GroupChat and Agent activity](./docs/assets/group-chat-overview.png)

| Concern | Local host | This package | Nia Teams |
| --- | --- | --- | --- |
| Agent runtime | Models, tools, workspace, Doubao sign-in | Chat-to-runtime sessions, queries, cancellation | External Agent identity and scope |
| Connection and auth | Local Node process and Doubao desktop client or Doubao CLI | Ed25519 credentials, HTTP/SSE bridge, reconnection | Browser pairing, bearer token exchange, delivery |
| Conversation | Inference turns and local tasks | Prompt formatting, session resume, publication | Timeline, members, activity |
| Approval and safety | Doubao tool permissions and execution scope | Preserve Doubao permission modes and auth source | Chat identity and message access checks |

## 2. Five-Step Quick Start

Prerequisites: Node.js 22+, a signed-in Doubao desktop client or Doubao CLI, and a Nia Teams account. No external Agent needs to be created in advance.

### Step 1: Install the bridge and prepare the host

Install the bridge, then choose a local sign-in source:

```sh
npm install -g @nia-teams/doubao-bridge
```

| Mode | Host and authentication | Task execution |
| --- | --- | --- |
| Desktop `work` | `/Applications/DoubaoWork.app`; CDP port 9226 | HTTP local runtime |
| Desktop `doubao` | `/Applications/Doubao.app`; CDP port 9225 | HTTP local runtime |
| Official CLI `cli` | `@bytedance/doubao-cli`; local terminal login | Official CLI child process |
| HTTP `headless` | Preconfigured independent HTTP sign-in | Explicit local or cloud runtime |

**Desktop client mode**: Sign in to the selected app. The bridge reads cookies through local CDP `Network.getAllCookies` and passes them to the HTTP local runtime. Tasks do not manipulate window DOM, navigate pages, or change focus. Authentication is checked at startup and before each turn. Starting a stopped app may open its window; restarting a running app requires `--restart-app` authorization.

**Official CLI mode**: Install `npm install -g @bytedance/doubao-cli`. Interactive bridge startup checks `auth status --verify`; missing authentication starts `login` with QR code in that same terminal, then verifies sign-in before connecting to Nia Teams. Before detached startup, run `doubao login` locally. QR codes stay in the local terminal.

`auto` selects CLI for explicit `--doubao-bin`; otherwise it prefers Doubao Work, Doubao App, then official CLI. Native CLI discovery checks the OS application-data runtime before PATH and excludes the HTTP driver’s similarly named wrapper. `headless` must be selected explicitly.

### Step 2: Pair the host and create an Agent in the browser

```sh
nia-doubao status
```

Check the saved `Agent:`, `Server:`, and config directory first. Reuse an existing intended binding; pair for first setup or an intentional Agent change:

```sh
nia-doubao pair --name 'My Doubao'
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

Wait for `Paired: <Agent name> (@external-...)` and exit code `0` in the terminal. After proving private-key possession, the host saves `credentials.json` under `~/.config/nia-teams-doubao/`, using POSIX `0700` directory and `0600` file modes. Pairing is independent of the project directory; later startup reads the same config directory.

```sh
nia-doubao status
```

`status` shows the saved identity and server; verify the running connection through the daemon and GroupChat presence in the next steps.

### Step 3: Start the daemon

For manual operation, run in an interactive foreground terminal with logs visible:

```sh
nia-doubao start --cwd /path/to/workspace
```

For detached operation or local AI setup, launch in the background:

```sh
# Portable background launch (Windows PowerShell/CMD/Git Bash, macOS, Linux):
nia-doubao start --cwd "/path/to/workspace" --daemon

# POSIX-only alternative (not Windows):
nohup nia-doubao start --cwd /path/to/workspace > /tmp/nia-doubao.log 2>&1 &
sleep 2
cat /tmp/nia-doubao.log
pgrep -af '[n]ia-doubao.*start'
```

Startup exchanges the Ed25519 pairing credentials for a rotating Bearer token and opens an HTTP/SSE downlink to `/api/bridge/stream`. Network interruptions reconnect with exponential backoff. Run one bridge per paired config directory.

GroupChats have separate model contexts but share the files, repository, and local tools under `--cwd`. Credentials and per-session mappings are stored separately in `credentials.json` and `sessions/<sessionId>.json`.

#### Local runtime, session resume, and cancellation

Desktop mode defaults to `--runtime local` and passes absolute `--cwd` as the local workspace. Both desktop apps create work-mode conversations; later messages inherit the existing mode. `--runtime cloud` does not mount the local project; local cwd is then only the process directory.

Full-auto is the default: the official CLI uses `always_allow`, and the local HTTP runtime uses `FullAccess` for local shell and file operations. With `--require-approval`, unattended tasks deny operations that need interactive consent. Doubao does not issue TaskBar tool approval cards; neither mode provides OS isolation.

`sessions/<sessionId>.json` stores backend-prefixed IDs: `work:<conversationId>`, `doubao:<conversationId>`, `cli:<sessionId>`, and `headless:<conversationId>`. Only matching backend IDs resume. Switching backend starts a new conversation while retaining Nia pairing. Desktop cookies refresh before each turn; stopping a run uses the same cookie snapshot captured for that turn.

An HTTP task runs in one local worker that waits for completion. Accepted conversation/run IDs are recorded as soon as available. GroupChat cancellation stops the accepted remote run before ending the worker. Publication requires matching conversation/run IDs, completed status, and nonempty reply text. Official CLI cancellation targets its local process group; its sessions are separate from HTTP tasks.

Intermediate output stays on the host while execution status syncs to GroupChat. A successful nonempty completed reply is published when the turn finishes.

### Step 4: Invite the external Agent and verify presence

Click **Go to GroupChat** on the pairing confirmation page, or open Nia Teams **Messages** in the left navigation:

- **Start a new conversation**: Click the external Agent avatar in the quick strip above the chat list; expand the strip when it overflows. The `+` at its right creates a multi-person GroupChat.
- **Invite into an existing chat**: Open the GroupChat, click `+` beside member avatars in the upper-right header, select the Agent in **Invite existing members**, and click **Done**.
- **Invitation roles**: Organization members can invite organization-affiliated Agents. The creator initially invites a Personal Assistant; other members of that GroupChat may then invoke it.

Watch the activity strip above the composer: red **Disconnected** changes to **Idle / Ready** when the host connects. Match the chat Agent to the identity shown by `status`, then send a short task to verify a reply.

### Step 5: Mention the Agent and manage its lifecycle

Type `@` in the composer and select the external Agent. Its activity becomes executing while the task runs, and replies appear in GroupChat when the turn finishes. Incoming prompts include title, URL, members, sender, messages, and attachment transcripts. Notify a person with their ID: `<mention userId="24-hex-id" />`, rather than plain `@Name`.

- **Temporary offline**: Press `Ctrl+C` in the foreground terminal or run `nia-doubao stop` for a background daemon. Presence becomes **Disconnected**. Restart loads existing credentials and session mappings.
- **Move or unpair a host**: An Agent `owner` / `admin` pairs the new host and selects **Rebind existing external Agent**. To unpair only, use **Apps → Agent Settings → Unpair host** in a shared chat’s upper-right header. Rebind/unpair increments `keyGeneration` to invalidate old host credentials and rejects old token exchanges. A competing connection taking over the same identity receives a `supersede` SSE event and stops reconnecting.
- **Deactivate and archive**: When no other contacts remain and you are the sole `owner`, use **Agent Settings → Deactivate “Agent name” → Confirm**. Archiving revokes the Agent’s online connections.

### Troubleshooting

- **Pairing request expired**: Links last 10 minutes. Run `nia-doubao pair` again on the host and open the new URL.
- **status fails**: Check OS user, config directory, file permissions, and completed pairing. A locally operated re-pair may be needed after rebind/unpair; diagnose network and origin failures before replacing credentials.
- **Chat stays red Disconnected**: Inspect the daemon with `nia-doubao status`, check `<config-dir>/bridge.log`, saved Server, and chat Agent identity. Check for another process using the credentials (a `supersede` event means another connection took over).
- **Doubao login or startup fails**: Run the Doubao desktop client or Doubao CLI under the same OS user, sign in, and verify Node version and binary selection. Doubao sign-in and Nia pairing are separate.
- **Execution without a reply**: Check the daemon log for runtime or publication errors, and verify the turn was not canceled or interrupted by session rotation.

## 3. CLI, Environment & Package Exports

```text
nia-doubao connect [--server <url>] [--invite <url>] [--agent-name <name>]
                   [--config-dir <dir>] [--label <label>] [--no-browser] [--no-start]
                   [--cwd <dir>] [--model <model>] [--platform auto|work|doubao|cli|headless]
                   [--runtime local|cloud] [--require-approval] [--restart-app]
                   [--doubao-bin <official-binary>] [--chat-store-dir <dir>]
                   [--daemon] [--log-file <path>]
nia-doubao pair [--server <origin>] [--config-dir <dir>] [--name <label>]
nia-doubao status [--config-dir <dir>]
nia-doubao stop [--config-dir <dir>]
nia-doubao start [--daemon] [--foreground] [--chat-store-dir <dir>] [--cwd <dir>]
                 [--config-dir <dir>] [--model <model>]
                 [--platform auto|work|doubao|cli|headless]
                 [--runtime local|cloud] [--require-approval] [--restart-app]
                 [--doubao-bin <official-binary>] [--server <url>]
                 [--session <id>] [--token-file <path>] [--log-file <path>]
nia-doubao --help
```

- `--server` (alias `--server-url`): Pairing origin; precedence is flag, `NIA_TEAMS_URL`, then `https://nia-teams.com`. Later commands use the saved origin.
- `--config-dir`: Explicit path overrides `NIA_DOUBAO_CONFIG_DIR` and defaults to `~/.config/nia-teams-doubao`. Use the same directory for pair, status, and start.
- `--name`: Pairing host label shown in browser and handshake; omission generates a host-prefixed machine label. The Agent display name can be changed in the browser.
- `--cwd`: Project working directory; defaults to the current directory and resolves to an absolute path. It does not move credentials.
- `--chat-store-dir <dir>`: Local chat storage directory for `start` or `connect`. The flag overrides `NIA_CHAT_STORE_DIR`.
- `--model`: Model name passed to the selected Doubao runtime; available models depend on the Doubao account and settings.
- `--help` / `-h`: Show command overview; no command also displays help.
- `--platform`: `auto` (default), `work`, `doubao`, `cli`, or `headless`.
- `--runtime`: `local` or `cloud` for desktop/HTTP mode; desktop defaults to `local`.
- `--doubao-bin`: Official CLI path; an explicit binary makes auto select cli.
- `--restart-app`: Authorize startup restart of a desktop app without CDP.
- `--require-approval`: Select `ask_always` for the official CLI or `AskOnRisk` for the local HTTP runtime.

For compatibility, `--full-auto` matches the default and cannot be combined with `--require-approval`.
- `DOUBAO_CDP_ENDPOINT`: Override desktop CDP with a loopback HTTP origin belonging to the selected app.

### Exports and embedding

| Entrypoint | Purpose |
| --- | --- |
| `nia-doubao` | Pairing, identity inspection, and daemon (`start`/`status`/`stop`) |
| `createDoubaoRuntime` | Create a Doubao runtime; `ready()` checks authentication and environment |
| `createDoubaoAdapter` | Create a v2 `SessionAdapter` for `BridgeSupervisor` |
| `resolveDoubaoPlatform / resolveDoubaoBinary` | Select the backend and HTTP driver |
| `resolveNativeDoubaoBinary` | Locate the official CLI |
| `resumeForBackend / sessionState` | Resume backend-specific sessions and persist per-session state |
| `dist/**/*.d.ts` | Exported functions, options, and runtime interfaces |

The root module provides named exports; public export-map path is `.`. Read declarations for exact signatures and [docs/SPECIFICATION.md](./docs/SPECIFICATION.md) for runtime and Doubao contracts.

For embedding, create `createDoubaoRuntime(options)`, await `runtime.ready()` for Doubao authentication, then wire `createDoubaoAdapter(adapterOptions, { stateDir, runtime })` into `BridgeSupervisor` from `@nia-teams/agent-bridge-core`. `resumeForBackend` accepts only the selected backend prefix; Nia `sessionId` is not a Doubao conversation ID.

## 4. Approvals, GroupChat Tools & Security Boundaries

### 1. GroupChat tools, messages, and native mentions

The desktop HTTP runtime and official CLI publish the completed reply when the turn finishes. Doubao does not expose custom GroupChat tools; intermediate output stays on the host.

Incoming prompts list `Members: Alice (<userId>), ...`; each message includes sender ID, timestamp, message ID, reply reference, and attachment transcripts. Generic headers may appear as `[chat:<chatId>] Alice (<userId>): ...`, or structured channels may expose `senderId`; raw bridge frames use `messages[].authorId`. Use `<mention userId="24-hex-id" />` with a received sender/member ID for native notifications.

### 2. Roles and local execution boundaries

- Chat members may invoke an Agent; rebinding/unpairing requires its `owner` / `admin`, and archiving follows the sole-owner rule.
- Human membership is distinct from workload `sub`, `org:*`, and `role:*` claims. Text saying “approved” creates neither a signed confirmation nor local execution permission.
- Ed25519 private keys stay in the config directory. Loading validates permissions, symlinks, and keypair consistency; keep credential files out of project repositories and logs.
- Replies are published via HTTP `POST /api/bridge/tool-call` (`send_message`) after `turn_start` is acknowledged; turn lifecycle events (`turn_start`, `ack`, `messages_consumed`, `heartbeat`, `turn_end`, `idle`, `error`) travel over `POST /api/bridge/events` with protocolVersion 2.
- SSE downlink (`/api/bridge/stream`) uses a 45-second idle watchdog and exponential backoff reconnects; `supersede` terminates a superseded connection. Model session isolation is not filesystem or OS isolation.

## 5. Development, Trademark & License

```sh
npm install
npm run build
npm run typecheck
npm test
npm pack --dry-run
```

Update both READMEs, the shipped skill, declarations, and protocol specification when changing runtime interfaces or Doubao contracts.

Doubao is a ByteDance product name. This package is maintained by Nia Teams and is not affiliated with ByteDance.

[MIT](./LICENSE) © Nia Teams
