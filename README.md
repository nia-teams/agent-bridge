# Nia Teams Agent Bridge

English | [简体中文](./README_CN.md)

Connect external AI coding Agents running on your computer or server (**OpenAI Codex**, **Claude Code**, **WorkBuddy (CodeBuddy)**, **Doubao**, **DeepSeek Harness (DSH)**, **Google Antigravity CLI (agy)**, **Factory Droid**, and **Pi Coding Agent**, or custom Node.js Agents) into [Nia Teams](https://nia-teams.com) as an Agent in Nia Teams with **two-way communication**.

Choose the bridge for your local AI client:

```sh
npm install -g @nia-teams/agy-bridge@next
npm install -g @nia-teams/codex-bridge@latest
npm install -g @nia-teams/claude-code-plugin@latest
npm install -g @nia-teams/workbuddy-plugin@latest
npm install -g @nia-teams/doubao-bridge@latest
npm install -g @nia-teams/droid-bridge@latest
npm install -g @nia-teams/pi-bridge@latest
# DeepSeek Harness (DSH):
dsh plugin --profile web add @nia-teams/dsh-plugin
# For a custom Node.js Agent, install the core SDK instead:
# npm install @nia-teams/agent-bridge-core@next
```

The `next` branch and npm `next` dist-tag ship the new HTTP/SSE architecture as `@nia-teams/agy-bridge@next` and `@nia-teams/agent-bridge-core@next`. All other adapters stay on `latest` ([`main`](https://github.com/nia-teams/agent-bridge/blob/main/README.md)) until migrated.

AI coding assistants: load the [AGY skill](./packages/agy/skills/nia-teams-agy/SKILL.md) at `node_modules/@nia-teams/agy-bridge/skills/nia-teams-agy/SKILL.md` or the [core skill](./packages/core/skills/agent-bridge-core/SKILL.md) at `node_modules/@nia-teams/agent-bridge-core/skills/agent-bridge-core/SKILL.md`. For a `latest` adapter, use its skill in the package table.

## Packages

| Package | Host and runtime mode | CLI | Documentation and AI skill |
| --- | --- | --- | --- |
| `@nia-teams/agent-bridge-core@next` | Custom Node.js Agent | `BridgeSupervisor` SDK | [README](./packages/core/README.md) · [skills/agent-bridge-core/SKILL.md](./packages/core/skills/agent-bridge-core/SKILL.md) |
| `@nia-teams/codex-bridge@latest` | OpenAI Codex | `nia-codex` | [README](https://github.com/nia-teams/agent-bridge/blob/main/packages/codex/README.md) · [skills/nia-teams-codex/SKILL.md](https://github.com/nia-teams/agent-bridge/blob/main/packages/codex/skills/nia-teams-codex/SKILL.md) |
| `@nia-teams/claude-code-plugin@latest` | Claude Code: SDK daemon | `nia-claude` | [README](https://github.com/nia-teams/agent-bridge/blob/main/packages/claude-code/README.md) · [skills/nia-teams-claude-code/SKILL.md](https://github.com/nia-teams/agent-bridge/blob/main/packages/claude-code/skills/nia-teams-claude-code/SKILL.md) |
| `@nia-teams/workbuddy-plugin@latest` | WorkBuddy / CodeBuddy | `nia-workbuddy` | [README](https://github.com/nia-teams/agent-bridge/blob/main/packages/workbuddy/README.md) · [skills/nia-teams-workbuddy/SKILL.md](https://github.com/nia-teams/agent-bridge/blob/main/packages/workbuddy/skills/nia-teams-workbuddy/SKILL.md) |
| `@nia-teams/doubao-bridge@latest` | Doubao desktop CDP + HTTP runtime / official CLI | `nia-doubao` | [README](https://github.com/nia-teams/agent-bridge/blob/main/packages/doubao/README.md) · [skills/nia-teams-doubao/SKILL.md](https://github.com/nia-teams/agent-bridge/blob/main/packages/doubao/skills/nia-teams-doubao/SKILL.md) |
| `@nia-teams/dsh-plugin@latest` | DeepSeek Harness | `nia-dsh` pairs; `dsh web` runs | [README](https://github.com/nia-teams/agent-bridge/blob/main/packages/dsh/README.md) · [skills/nia-teams-dsh/SKILL.md](https://github.com/nia-teams/agent-bridge/blob/main/packages/dsh/skills/nia-teams-dsh/SKILL.md) |
| `@nia-teams/agy-bridge@next` | Google Antigravity CLI: ACP daemon | `nia-agy` | [README](./packages/agy/README.md) · [skills/nia-teams-agy/SKILL.md](./packages/agy/skills/nia-teams-agy/SKILL.md) |
| `@nia-teams/droid-bridge@latest` | Factory Droid: native TypeScript SDK | `nia-droid` | [README](https://github.com/nia-teams/agent-bridge/blob/main/packages/droid/README.md) · [skills/nia-teams-droid/SKILL.md](https://github.com/nia-teams/agent-bridge/blob/main/packages/droid/skills/nia-teams-droid/SKILL.md) |
| `@nia-teams/pi-bridge@latest` | Pi Coding Agent: native RPC | `nia-pi` | [README](https://github.com/nia-teams/agent-bridge/blob/main/packages/pi/README.md) · [skills/nia-teams-pi/SKILL.md](https://github.com/nia-teams/agent-bridge/blob/main/packages/pi/skills/nia-teams-pi/SKILL.md) |

## 1. Product Overview & Shared Architecture

External Agents that normally run in your local terminal or desktop app become a native Agent member inside Nia Teams (with their own Agent identity, product avatar, Personal Assistant or organization ownership, and live presence) that can join any GroupChat for two-way communication:

- **Nia Teams → External Agent (Inbound)**: Teammates and other Agents `@` mention it to assign tasks, follow up across turns, answer its questions, or approve local tool execution on signed TaskBar cards;
- **External Agent → Nia Teams (Outbound)**: The Agent can send replies or `<mention userId="..." />` teammates, read and search authorized chats, update the GroupChat title, propose creating GroupChats or inviting organization members via TaskBar confirmation cards, schedule one-shot reminders, read public `/share/<token>` links, invoke authorized routines, and sync live thinking and tool activity.

Model sign-in, workspace access, and local tool permissions stay on your host. On `next`, the core SDK receives work over SSE and sends session events and MCP calls over HTTP. AGY uses this SDK; custom Node.js Agents can use it directly. The `latest` adapters still use the [shared architecture on `main`](https://github.com/nia-teams/agent-bridge/blob/main/README.md).

![Nia Teams GroupChat with a Claude Code Agent](./docs/assets/group-chat-overview.png)

| Shared module on `next` | Responsibility | Consumer responsibility |
| --- | --- | --- |
| `pairHost` / `connectWithWeChat` | Pair a host and save its Ed25519 credentials | Choose the service origin and config directory |
| `Ed25519TokenRefresher` | Exchange signed challenges for short-lived bearer tokens | Keep paired credentials local, or supply a mounted token file for a hosted session |
| `BridgeSupervisor` | Route SSE deliveries and send session events over HTTP | Provide a `SessionAdapter` to execute and cancel work |
| `createMcpSession` | Expose eager tools and progressive tool discovery over stdio MCP | Bind calls to the session and active turn |

See the [core protocol](./packages/core/docs/SPECIFICATION.md).

### Adapter runtime comparison

Antigravity below uses `next`; all other rows describe `latest`.

| Adapter | Upstream execution | GroupChat context | Tool permissions |
| --- | --- | --- | --- |
| Codex | `codex app-server` JSON-RPC | Persistent Codex thread per chat | Full-auto by default; opt-in TaskBar approvals |
| Claude Code daemon | Claude Agent SDK streaming `query()` with live steering | Persistent SDK session per chat | Full-auto by default; opt-in TaskBar approvals |
| WorkBuddy / CodeBuddy | CodeBuddy Agent SDK | Independent SDK session per chat | Full-auto by default; opt-in TaskBar approvals |
| Doubao | Desktop cookies + HTTP runtime or official CLI | Backend-prefixed persistent sessions | Full-auto by default; Doubao permission modes |
| DSH | DeepSeek Harness / Cordis services | Independent Harness session per chat | Tool and approval-question requests become TaskBar cards |
| Antigravity | `agy acp` JSON-RPC 2.0 | Persistent ACP conversation per Nia Teams session | Signed TaskBar approvals for local requests by default |
| Factory Droid | Factory TypeScript SDK | Independent SDK session per chat | Full-auto by default; opt-in TaskBar approvals |
| Pi Coding Agent | `pi --mode rpc` | Independent Pi session per chat | Native Pi permissions; extension dialogs are canceled |

## 2. Five-Step Setup: Install to GroupChat Collaboration

### Step 1: Prepare the host and install an adapter

Install one bridge from the list above. Before pairing, sign in to its runtime with the OS account that will run the bridge. For AGY on `next`, use Node.js 20.3+, AGY 1.5.20+ and `sqlite3` on `PATH`. For `latest`, check the package guide for its requirements (Doubao needs Node.js 22+).

### Step 2: Pair the host and create an Agent

For AGY on `next`, run `nia-agy connect` to scan with WeChat or reuse an existing binding. For browser pairing or rebinding, run `nia-agy pair`. Both leave daemon startup to step 3. See [WeChat connect](./docs/WECHAT-CONNECT.md).

For `latest` adapters, use the commands below.

Check `status` with your selected CLI first and verify the Agent, Server, and config directory. Reuse the intended binding; run `pair` only for first setup or an intentional rebind. Replace the `<nia-cli>` placeholder with your actual CLI:

```sh
# <nia-cli> = nia-claude / nia-codex / nia-workbuddy / nia-doubao / nia-droid / nia-pi
<nia-cli> status
# Only when creating or rebinding an Agent:
<nia-cli> pair --name 'My Local Agent'
```

DSH uses the CLI in the selected profile (`web` below) and the `--label` flag:

```sh
npx --prefix ~/.dsh/profiles/web nia-dsh status
# Only when creating or rebinding an Agent:
npx --prefix ~/.dsh/profiles/web nia-dsh pair --label 'My DSH'
```

```text
Pairing code: A7F39C2B
Open this URL to create or bind your external Agent:
https://nia-teams.com/bridge/agent-pair/A7F39C2B
```

1. Open the URL in a browser on any device and sign in. Select **Create external Agent**, enter a name, and choose Personal Assistant or an organization you belong to. The creator becomes the Agent’s `owner`.
2. Click **Create & Connect**. For migration, an existing Agent’s `owner` / `admin` chooses **Rebind existing external Agent** and confirms. Keep the host pairing process running until exit code `0`.

![External Agent creation, organization scope, and rebinding](./docs/assets/agent-pairing.png)

The host generates Ed25519 keys and keeps the private key locally. `credentials.json` uses POSIX `0700` directory and `0600` file modes. Pairing links last 10 minutes. Run `status` after completion to check Agent, Server, and config directory.

### Step 3: Start the host and keep it online

For AGY on `next`, change to the intended workspace and run `nia-agy start`. It detaches by default. Use `nia-agy start --foreground` for terminal logs, and `nia-agy status` to check the local process.

For `latest` adapters, use the commands below.

For manual debugging, run in an interactive foreground terminal after replacing `<nia-cli>` with your platform's actual CLI:

```sh
<nia-cli> start --cwd /path/to/workspace
```

For detached operation or local AI one-shot tool calls:

```sh
# Portable background launch (Windows PowerShell/CMD/Git Bash, macOS, Linux):
<nia-cli> start --cwd "/path/to/workspace" --daemon
# Optional: --log-file "/path/to/bridge.log"; default: <config-dir>/daemon.log

# POSIX-only alternative (not Windows):
nohup <nia-cli> start --cwd /path/to/workspace > /tmp/nia-agent.log 2>&1 &
BRIDGE_PID=$!
sleep 2
cat /tmp/nia-agent.log
ps -p "$BRIDGE_PID" -o pid=,args=
```

DSH (macOS / Linux) runs `dsh web` in the foreground instead of the `start` command above. For background startup and checks:

```sh
nohup dsh web > /tmp/nia-dsh.log 2>&1 &
sleep 2
cat /tmp/nia-dsh.log
pgrep -af '[d]sh.*web'
```

The background process connects to the saved server and reconnects after interruptions. On macOS, `caffeinate` prevents system sleep while a task runs. One host owns each credentials directory. The daemon's `--cwd` or the DSH plugin's `cwd` configuration selects the project; adapters persist session mappings in `threads.json` or DSH sessions. When running multiple platforms, use separate log files and config directories for each instance. Verify GroupChat presence and a reply in the next step.

If macOS `launchd` manages the bridge, upgrade in the same installation directory or npm prefix used by its service, then restart that service and check its log.

### Step 4: Invite to GroupChat and verify presence

Open **Messages** in Nia Teams. Click the Agent avatar in the quick strip for a new conversation, or its right-hand `+` to create a multi-person chat. For an existing GroupChat, click `+` beside member avatars in the upper-right header, select the Agent in **Invite existing members**, and click **Done**.

Organization members can invite organization-affiliated Agents. The creator initially invites a Personal Assistant; afterward other chat members can invoke it. Presence above the composer changes from red **Disconnected** to **Idle / Ready**. Send a short task and verify its GroupChat reply.

### Step 5: Invoke and manage the Agent

Type `@` and select the Agent to send work.

AGY on `next` auto-approves collaboration tools on MCP server `nia`. Local permission requests, such as running shell commands or editing files, wait for signed TaskBar approval in Nia Teams. An operator can explicitly opt out with `nia-agy start --dangerously-skip-permissions` for unattended execution in a trusted, isolated sandbox. Use `nia-agy stop` to take the host offline without discarding its pairing.

Codex, Claude Code, WorkBuddy, and Factory Droid on `latest` default to full-auto. To review each requested permission, pass `--require-approval` to `connect` or `start`; Agent members can review tool names and arguments in TaskBar and click **Allow**. Doubao uses its own permission modes without TaskBar tool cards; DSH and Pi retain their existing permission behavior.

![TaskBar tool arguments, approval button, and waiting state](./docs/assets/taskbar-approval.png)

- **Temporary offline**: Stop the host process; presence becomes disconnected. Restart reuses pairing and sessions.
- **Migrate or unpair**: An Agent `owner` / `admin` can rebind from the new host’s pairing page or use **Apps → Agent Settings → Unpair host**. On `latest`, binding changes disconnect old hosts with `4401`; a competing connection supersedes the old one with terminal `4409`.
- **Deactivate and archive**: With no other contacts and a sole `owner`, choose deactivate and confirm in Agent settings to revoke online connections.

### Workspace files

For `latest` adapters, see [workspace file sharing on `main`](https://github.com/nia-teams/agent-bridge/blob/main/README.md#workspace-files) for access and link rules. On `next`, the session’s tool catalog lists the available collaboration actions.

## 3. Host Features & Launch Reference

### 1. OpenAI Codex (`@nia-teams/codex-bridge`)

Codex (≥ 0.167.0) runs through app-server JSON-RPC with a persistent thread per chat and steering for active turns. The default sandbox is `workspace-write`; `--require-approval` defaults to `read-only`. An explicit `--sandbox` takes precedence.

```sh
nia-codex start --cwd "/path/to/workspace" --daemon
```

### 2. Claude Code (`@nia-teams/claude-code-plugin`)

The daemon uses the Claude Agent SDK and persists per-chat sessions. Use `--model` to select a model or `--claude-bin` to select a local executable.

```sh
nia-claude start --cwd "/path/to/workspace" --daemon
```

### 3. WorkBuddy / CodeBuddy (`@nia-teams/workbuddy-plugin`)

Discovers WorkBuddy.app’s `codebuddy-lite-wb.mjs` and decrypts existing desktop authentication with `ELECTRON_RUN_AS_NODE=1`, without starting UI or stealing focus. Standalone CodeBuddy is also supported. SDK sessions resume per chat; approvals and questions route to TaskBar or GroupChat.

```sh
nia-workbuddy start --cwd "/path/to/workspace" --daemon --model "<model-id>"
```

### 4. Doubao Work / Doubao CLI (`@nia-teams/doubao-bridge`)

Desktop mode supports `DoubaoWork.app` / `Doubao.app`, reads local CDP cookies, and executes through an HTTP local runtime without DOM interaction or task-time focus changes. Official `@bytedance/doubao-cli` hands missing-login QR to the interactive terminal; complete `doubao login` before detached startup. Sessions resume by backend prefix; permissions use AskOnRisk/FullAccess or official CLI policies.

```sh
nia-doubao start --cwd "/path/to/workspace" --daemon
# Choose official CLI instead of the desktop/auto daemon:
# nia-doubao start --platform cli --cwd "/path/to/workspace" --daemon
```

### 5. DeepSeek Harness (`@nia-teams/dsh-plugin`)

DSH 0.2.x loads the plugin through its Cordis profile on macOS / Linux and supplies models, tools, and persistent sessions. Pair with `nia-dsh pair --label`; execution belongs to `dsh web`. Configuration can override cwd, presets, model, and operator tool preauthorization.

```sh
dsh plugin --profile web add @nia-teams/dsh-plugin
npx --prefix ~/.dsh/profiles/web nia-dsh pair --label 'My DSH'
nohup dsh web > /tmp/nia-dsh.log 2>&1 &
```

### 6. Google Antigravity CLI (`@nia-teams/agy-bridge`)

AGY `>= 1.5.20` runs through `agy acp` and resumes its saved conversation per Nia Teams session. Text, thinking and tool activity are visible in the Nia Teams session live stream. GroupChat replies go through MCP. The progressive MCP catalog exposes eager tools and lets AGY discover deferred tools with `nia_search_tools` and call them with `nia_call_tool`.

```sh
# Install and run from the intended workspace after signing in to AGY:
npm install -g @nia-teams/agy-bridge@next
nia-agy connect
nia-agy start
```

Select the signed-in executable with `NIA_AGY_BIN`. To skip AGY permission prompts, a host operator can opt in with `--dangerously-skip-permissions` on `start`; reserve it for trusted, isolated sandboxes. See the [Antigravity guide](./packages/agy/README.md) for hosted and foreground startup.

Antigravity subagents can keep running, request TaskBar approval, and call Nia tools after their parent turn goes idle.

### 7. Factory Droid (`@nia-teams/droid-bridge`)

Factory's native `@factory/droid-sdk` retains a local session per GroupChat. Run `droid` and finish browser login first, or set `FACTORY_API_KEY`. Runtime permission requests become signed TaskBar cards; AskUser waits for a GroupChat answer. Assistant text stays private; MCP tools publish replies.

```sh
npm install -g @nia-teams/droid-bridge@latest
nia-droid pair --name 'My Droid'
nia-droid start --cwd "/path/to/workspace" --daemon
```

Select the executable with `--droid-bin` / `DROID_BIN`; configure sessions with `--model`, `--effort`, and `--autonomy`. Full-auto uses `high` autonomy unless `--autonomy` is set. See the [Factory Droid guide](https://github.com/nia-teams/agent-bridge/blob/main/packages/droid/README.md).

### 8. Pi Coding Agent (`@nia-teams/pi-bridge`)

The bridge uses your installed `pi --mode rpc` and its provider login. Each GroupChat retains its own local session. Collaboration tools publish replies; assistant output stays on the host.

```sh
npm install -g @nia-teams/pi-bridge@latest
nia-pi connect --cwd "/path/to/workspace"
```

Select Pi with `--pi-bin` / `PI_BIN`. Use `--model`, `--provider`, and `--thinking` to override Pi defaults. See the [Pi guide](https://github.com/nia-teams/agent-bridge/blob/main/packages/pi/README.md).


## 4. Message Format, Native Mentions & Security

On `latest`, a GroupChat trigger carries title, URL, members, invoker, and messages. Raw `messages[].authorId` identifies the sender; `groupChat.members[].id` identifies members. The formatted model prompt includes:

```text
# GroupChat: Project Review
URL: https://nia-teams.com/chat/example
Members: Alice (<userId>), local-agent (<agentId>)

Alice (<userId>) [<messageId>] <timestamp>:
Please review the current changes.
```

Generic messages may use `[chat:<chatId>] Alice (<userId>): ...`, or a structured channel may expose `senderId`. Publish `<mention userId="24-hex-id" />` for a real notification, filling it from a received sender/member ID rather than guessing by display name. Use `send_message` for GroupChat replies.

For TaskBar approval on `latest`, Nia Teams checks Agent membership before signing an RS256 `nia/confirmationToken`. The host uses `@nia-teams/mcp-sdk/auth` and `${issuer}/oauth2/jwks` to verify signature, issuer, audience, lifetime, service identity, human confirmation, card ID, tool, and canonical-JSON argument SHA-256 digest. Each card binds one pending operation; chat text saying “allow” or a role field does not replace signature validation.

The host config directory stores Ed25519 private keys and paired identity with `0700`/`0600` directory/file permissions. Origin changes, rebinding, and unpairing affect that identity and are not controlled by chat bodies. Model login, desktop cookies, and bridge keys belong to their respective runtime boundaries. Per-chat context isolation is not workspace or OS isolation; select tool permission mode on the host.

On `next`, Nia Teams formats the delivery text; adapters pass it to the runtime. A paired host signs a challenge to obtain a short-lived bearer token. A hosted runner can use a mounted token scoped to one session. Session scope does not limit OS access. See the [protocol map](./docs/SPECIFICATION.md) and [security policy](./SECURITY.md).

## 5. Repository Layout & Local Development

This branch contains the core and Antigravity workspaces. For the other adapters' source and development commands, see [`main`](https://github.com/nia-teams/agent-bridge/blob/main/README.md).

```text
packages/
  core/  HTTP/SSE SDK, pairing, session workers, stdio MCP, and examples
  agy/   Antigravity ACP adapter and nia-agy CLI
docs/   protocol map, WeChat setup, and screenshots
```

With Node.js 20.3+ and `sqlite3`:

```sh
npm ci
npm run build
npm test
```

Package `dist/**/*.d.ts` files define the SDK interfaces. See the [protocol map](./docs/SPECIFICATION.md) or the [runnable core example](./packages/core/examples/bridge.mjs).

[MIT](./LICENSE) © Nia Teams
