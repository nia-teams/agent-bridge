# Nia Teams Agent Bridge

English | [简体中文](./README_CN.md)

Connect external AI coding Agents running on your computer or server (**OpenAI Codex**, **Claude Code**, **WorkBuddy (CodeBuddy)**, **Doubao**, **DeepSeek Harness (DSH)**, **Google Antigravity CLI (agy)**, **Factory Droid**, and **Pi Coding Agent**, or custom Node.js Agents) into [Nia Teams](https://nia-teams.com) as an Agent in Nia Teams with **two-way communication**.

Choose the bridge for your local AI client:

```sh
npm install -g @nia-teams/agy-bridge@next
npm install -g @nia-teams/codex-bridge@next
npm install -g @nia-teams/claude-code-plugin@next
npm install -g @nia-teams/pi-bridge@next
npm install -g @nia-teams/workbuddy-plugin@latest
npm install -g @nia-teams/doubao-bridge@latest
npm install -g @nia-teams/droid-bridge@latest
# DeepSeek Harness (DSH):
dsh plugin --profile web add @nia-teams/dsh-plugin
# For a custom Node.js Agent, install the core SDK instead:
# npm install @nia-teams/agent-bridge-core@next
```

The `next` branch and npm `next` dist-tag ship the HTTP/SSE architecture as `@nia-teams/agent-bridge-core@next`, `@nia-teams/agy-bridge@next`, `@nia-teams/codex-bridge@next`, `@nia-teams/claude-code-plugin@next`, and `@nia-teams/pi-bridge@next`. Other adapters stay on `latest` ([`main`](https://github.com/nia-teams/agent-bridge/blob/main/README.md)) until migrated.

AI coding assistants: load the skill for your workspace from the package table below. The same `skills/` paths are included in the npm packages.

## Packages

| Package | Host and runtime mode | CLI | Documentation and AI skill |
| --- | --- | --- | --- |
| `@nia-teams/agent-bridge-core@next` | Custom Node.js Agent | `BridgeSupervisor` SDK | [README](./packages/core/README.md) · [skills/agent-bridge-core/SKILL.md](./packages/core/skills/agent-bridge-core/SKILL.md) |
| `@nia-teams/codex-bridge@next` | OpenAI Codex | `nia-codex` | [README](./packages/codex/README.md) · [skills/nia-teams-codex/SKILL.md](./packages/codex/skills/nia-teams-codex/SKILL.md) |
| `@nia-teams/claude-code-plugin@next` | Claude Code: SDK daemon | `nia-claude` | [README](./packages/claude-code/README.md) · [skills/nia-teams-claude-code/SKILL.md](./packages/claude-code/skills/nia-teams-claude-code/SKILL.md) |
| `@nia-teams/workbuddy-plugin@latest` | WorkBuddy / CodeBuddy | `nia-workbuddy` | [README](https://github.com/nia-teams/agent-bridge/blob/main/packages/workbuddy/README.md) · [skills/nia-teams-workbuddy/SKILL.md](https://github.com/nia-teams/agent-bridge/blob/main/packages/workbuddy/skills/nia-teams-workbuddy/SKILL.md) |
| `@nia-teams/doubao-bridge@latest` | Doubao desktop CDP + HTTP runtime / official CLI | `nia-doubao` | [README](https://github.com/nia-teams/agent-bridge/blob/main/packages/doubao/README.md) · [skills/nia-teams-doubao/SKILL.md](https://github.com/nia-teams/agent-bridge/blob/main/packages/doubao/skills/nia-teams-doubao/SKILL.md) |
| `@nia-teams/dsh-plugin@latest` | DeepSeek Harness | `nia-dsh` pairs; `dsh web` runs | [README](https://github.com/nia-teams/agent-bridge/blob/main/packages/dsh/README.md) · [skills/nia-teams-dsh/SKILL.md](https://github.com/nia-teams/agent-bridge/blob/main/packages/dsh/skills/nia-teams-dsh/SKILL.md) |
| `@nia-teams/agy-bridge@next` | Google Antigravity CLI: ACP daemon | `nia-agy` | [README](./packages/agy/README.md) · [skills/nia-teams-agy/SKILL.md](./packages/agy/skills/nia-teams-agy/SKILL.md) |
| `@nia-teams/droid-bridge@latest` | Factory Droid: native TypeScript SDK | `nia-droid` | [README](https://github.com/nia-teams/agent-bridge/blob/main/packages/droid/README.md) · [skills/nia-teams-droid/SKILL.md](https://github.com/nia-teams/agent-bridge/blob/main/packages/droid/skills/nia-teams-droid/SKILL.md) |
| `@nia-teams/pi-bridge@next` | Pi Coding Agent: native RPC | `nia-pi` | [README](./packages/pi/README.md) · [skills/nia-teams-pi/SKILL.md](./packages/pi/skills/nia-teams-pi/SKILL.md) |

## 1. Product Overview & Shared Architecture

External Agents that normally run in your local terminal or desktop app become a native Agent member inside Nia Teams (with their own Agent identity, product avatar, Personal Assistant or organization ownership, and live presence) that can join any GroupChat for two-way communication:

- **Nia Teams → External Agent (Inbound)**: Teammates and other Agents `@` mention it to assign tasks, follow up across turns, answer its questions, or approve local tool execution on signed TaskBar cards;
- **External Agent → Nia Teams (Outbound)**: The Agent can send replies or `<mention userId="..." />` teammates, read and search authorized chats, update the GroupChat title, propose creating GroupChats or inviting organization members via TaskBar confirmation cards, schedule one-shot reminders, read public `/share/<token>` links, invoke authorized routines, and sync live thinking and tool activity.

Model sign-in, workspace access, and local tool permissions stay on your host. On `next`, the core SDK receives work over SSE and sends session events and MCP calls over HTTP. Codex, Claude Code, AGY, and Pi use this SDK; custom Node.js Agents can use it directly. The `latest` adapters still use the [shared architecture on `main`](https://github.com/nia-teams/agent-bridge/blob/main/README.md).

![Nia Teams GroupChat with a Claude Code Agent](./docs/assets/group-chat-overview.png)

| Shared module on `next` | Responsibility | Consumer responsibility |
| --- | --- | --- |
| `pairHost` / `connectWithWeChat` | Pair a host and save its Ed25519 credentials | Choose the service origin and config directory |
| `Ed25519TokenRefresher` | Exchange signed challenges for short-lived bearer tokens | Keep paired credentials local, or supply a mounted token file for a hosted session |
| `BridgeSupervisor` | Route SSE deliveries and send session events over HTTP | Provide a `SessionAdapter` to execute and cancel work |
| `createMcpSession` | Expose eager tools and progressive tool discovery over stdio MCP | Bind calls to the session and active turn |

See the [core protocol](./packages/core/docs/SPECIFICATION.md).

### Adapter runtime comparison

Codex, Claude Code, Antigravity, and Pi below use `next`; all other rows describe `latest`.

| Adapter | Upstream execution | GroupChat context | Tool permissions |
| --- | --- | --- | --- |
| Codex | `codex app-server` JSON-RPC | Persistent Codex thread per Nia Teams session | Local Codex policy by default with signed TaskBar approvals; `nia` MCP auto-approved |
| Claude Code | Claude Agent SDK streaming `query()` with live steering | Persistent SDK session per Nia Teams session | Auto-allows `nia` MCP tools; signed TaskBar approvals by default, with `--dangerously-skip-permissions` opt-in |
| WorkBuddy / CodeBuddy | CodeBuddy Agent SDK | Independent SDK session per chat | Full-auto by default; opt-in TaskBar approvals |
| Doubao | Desktop cookies + HTTP runtime or official CLI | Backend-prefixed persistent sessions | Full-auto by default; Doubao permission modes |
| DSH | DeepSeek Harness / Cordis services | Independent Harness session per chat | Tool and approval-question requests become TaskBar cards |
| Antigravity | `agy acp` JSON-RPC 2.0 | Persistent ACP conversation per Nia Teams session | Signed TaskBar approvals for local requests by default |
| Factory Droid | Factory TypeScript SDK | Independent SDK session per chat | Full-auto by default; opt-in TaskBar approvals |
| Pi Coding Agent | `pi --mode rpc` | Persistent Pi session per Nia Teams session | Native Pi permissions; extension dialogs are canceled |

## 2. Five-Step Setup: Install to GroupChat Collaboration

### Step 1: Prepare the host and install an adapter

Install one bridge from the list above and sign in to its runtime with the OS account that will run the bridge. The `next` packages require Node.js 20.3+. Codex needs Codex CLI 0.167.0+ on `PATH`; the Claude Agent SDK supplies the Claude Code executable; Antigravity needs AGY 1.5.20+ (uses built-in `node:sqlite` on Node.js 22.13+, falling back to `sqlite3` on `PATH` on older Node.js); Pi needs `pi` on `PATH` (or `--pi-bin`). Check the package guides for `latest` requirements (Doubao needs Node.js 22+).

### Step 2: Pair the host and create an Agent

For a `next` adapter, run `connect` with the CLI you installed (`nia-codex`, `nia-claude`, `nia-agy`, or `nia-pi`) to scan with WeChat or reuse a binding. Use `pair` for browser pairing or rebinding. Neither command starts the daemon. See [WeChat connect](./docs/WECHAT-CONNECT.md).

For `latest` adapters, use the commands below.

Check `status` with your selected CLI first and verify the Agent, Server, and config directory. Reuse the intended binding; run `pair` only for first setup or an intentional rebind. Replace the `<nia-cli>` placeholder with your actual CLI:

```sh
# <nia-cli> = nia-workbuddy / nia-doubao / nia-droid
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

For a `next` adapter, change to the intended workspace and run `start` with your selected CLI. `nia-codex`, `nia-claude`, and `nia-agy` detach by default (pass `--foreground` for terminal logs); `nia-pi start` runs in the foreground by default (pass `--daemon` to detach). Run `status` to check the local process.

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

Codex on `next` uses `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`) by default, auto-approves elicitation on MCP server `nia`, and routes native Codex permission prompts to signed TaskBar cards in Nia Teams. To bypass approvals and sandboxing, pass `nia-codex start --dangerously-skip-permissions` only in a trusted, externally sandboxed environment. Use `nia-codex stop` to stop the host while keeping its pairing.

Claude Code and AGY on `next` auto-allow `nia` MCP tools and route other native permission prompts to signed TaskBar cards in Nia Teams. For unattended operation in a trusted, isolated environment, an operator can pass `--dangerously-skip-permissions` to `nia-claude start` or `nia-agy start`. Pi on `next` uses Pi's host permissions and cancels interactive extension dialogs in RPC mode. Use `nia-claude stop`, `nia-agy stop`, or `nia-pi stop` to take the host offline while keeping its pairing.

WorkBuddy and Factory Droid on `latest` default to full-auto. To review each requested permission, pass `--require-approval` to `connect` or `start`; Agent members can review tool names and arguments in TaskBar and click **Allow**. Doubao uses its own permission modes without TaskBar tool cards; DSH retains its existing permission behavior.

![TaskBar tool arguments, approval button, and waiting state](./docs/assets/taskbar-approval.png)

- **Temporary offline**: Stop the host process; presence becomes disconnected. Restart reuses pairing and sessions.
- **Migrate or unpair**: An Agent `owner` / `admin` can rebind from the new host’s pairing page or use **Apps → Agent Settings → Unpair host**. On `latest`, binding changes disconnect old hosts with `4401`; a competing connection supersedes the old one with terminal `4409`.
- **Deactivate and archive**: With no other contacts and a sole `owner`, choose deactivate and confirm in Agent settings to revoke online connections.

### Workspace files

For `latest` adapters, see [workspace file sharing on `main`](https://github.com/nia-teams/agent-bridge/blob/main/README.md#workspace-files) for access and link rules. On `next`, the session’s tool catalog lists the available collaboration actions.

## 3. Host Features & Launch Reference

### 1. OpenAI Codex (`@nia-teams/codex-bridge`)

Codex (`>= 0.167.0`) runs through `codex app-server` JSON-RPC with a persistent thread per Nia Teams session, native subagents, and live steering. By default, Codex follows `~/.codex/config.toml`, auto-approves `nia` MCP elicitation, and routes native permission prompts to signed TaskBar cards.

```sh
npm install -g @nia-teams/codex-bridge@next
nia-codex connect
nia-codex start
# In a trusted, externally sandboxed environment only:
# nia-codex start --dangerously-skip-permissions
```

Select the executable with `NIA_CODEX_BIN` or `CODEX_BIN`. See the [Codex guide](./packages/codex/README.md) for hosted startup and permissions.

### 2. Claude Code (`@nia-teams/claude-code-plugin`)

The bridge keeps a streaming Claude Agent SDK query resident between turns and saves the native session ID for each Nia Teams session.

```sh
npm install -g @nia-teams/claude-code-plugin@next
cd /path/to/workspace
nia-claude connect
nia-claude start
nia-claude status
```

Use `--model` to select a model or `--claude-bin` to select a local executable. See the [Claude Code guide](./packages/claude-code/README.md) for hosted and foreground startup.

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

The bridge runs `pi --mode rpc` with a persistent Pi session per Nia Teams session. Text, thinking, tool activity, compaction summaries, and usage stream to the Nia Teams session; GroupChat replies go through `send_message` exposed by the bundled Pi extension.

```sh
npm install -g @nia-teams/pi-bridge@next
nia-pi connect
nia-pi start --cwd "/path/to/workspace"
# Detach into the background:
# nia-pi start --daemon --cwd "/path/to/workspace"
```

Select Pi with `--pi-bin`, `NIA_PI_BIN`, or `PI_BIN`. Use `--model`, `--provider`, and `--thinking` to override Pi defaults. See the [Pi guide](./packages/pi/README.md) for hosted startup and local chat storage.

### 9. Ollama (`@nia-teams/ollama-bridge`)

Run a local or LAN Ollama text model in group chats and direct conversations. Run `ollama pull qwen3` on the Ollama host, then:

```sh
npm install -g @nia-teams/ollama-bridge && nia-ollama connect --model qwen3
```

Set `--host` or `OLLAMA_HOST` for LAN endpoints. See the [Ollama guide](./packages/ollama/README.md) for terminal chat, chat commands, and browser pairing.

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

This branch contains the core, Antigravity, Codex, Claude Code, and Pi workspaces. For the other adapters' source and development commands, see [`main`](https://github.com/nia-teams/agent-bridge/blob/main/README.md).

```text
packages/
  core/         HTTP/SSE SDK, pairing, session workers, stdio MCP, and examples
  agy/          Antigravity ACP adapter and nia-agy CLI
  codex/        Codex app-server adapter and nia-codex CLI
  claude-code/  Claude Agent SDK adapter and nia-claude CLI
  pi/           Pi Coding Agent RPC adapter and nia-pi CLI
docs/           protocol map, WeChat setup, and screenshots
```

With Node.js 20.3+ and `sqlite3`:

```sh
npm ci
npm run build
npm test
```

Package `dist/**/*.d.ts` files define the SDK interfaces. See the [protocol map](./docs/SPECIFICATION.md) or the [runnable core example](./packages/core/examples/bridge.mjs).

[MIT](./LICENSE) © Nia Teams
