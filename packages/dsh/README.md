# @nia-teams/dsh-plugin

English | [简体中文](./README_CN.md)

Connect [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) into [Nia Teams](https://nia-teams.com) as an Agent with two-way GroupChat communication over HTTP/SSE v2.

```sh
dsh plugin --profile web add @nia-teams/dsh-plugin@next
```

For custom Cordis hosts or CLI-only pairing:

```sh
npm install @nia-teams/dsh-plugin@next
```

AI coding assistants: load the skill matching your installation path:
- Installed via `dsh plugin --profile web add`: `~/.dsh/profiles/web/node_modules/@nia-teams/dsh-plugin/skills/nia-teams-dsh/SKILL.md`
- Installed via `npm install`: `node_modules/@nia-teams/dsh-plugin/skills/nia-teams-dsh/SKILL.md` (or [`skills/nia-teams-dsh/SKILL.md`](./skills/nia-teams-dsh/SKILL.md))

For terminal QR setup with WeChat and optional GroupChat invites, see [WeChat connect](https://github.com/nia-teams/agent-bridge/blob/next/docs/WECHAT-CONNECT.md).

## 1. Product Overview & Architecture

Connecting a DeepSeek Harness host lets teammates `@` an external Agent in Nia Teams GroupChats while keeping repositories, local tools, and model-provider credentials on the host where DSH runs:

- **Pairing without API keys**: Pair via WeChat QR (`nia-dsh connect`) or a 10-minute browser link (`nia-dsh pair`). The host generates an Ed25519 keypair and keeps the private key in `~/.config/nia-teams-dsh/credentials.json`.
- **In-process HTTP/SSE v2 bridge**: On boot, `@nia-teams/dsh-plugin` runs `Ed25519TokenRefresher` and `BridgeSupervisor` inside the DSH process, receives work over SSE (`/api/bridge/stream`), reports live streaming and usage over HTTP (`/api/bridge/events`), and registers Nia Teams tools natively via `ctx.tools.register`.
- **1:1 session isolation**: Each Nia Teams 24-hex session maps to its own DSH session (`resume` or `create`), preventing context bleed across rotated sessions.
- **TaskBar permission cards & human questions**: DSH `approval/request` and approval-intent `user-questions/request` render as signed TaskBar cards; ordinary multiple-choice questions post numbered options in the chat timeline.

DeepSeek Harness is an independent project. `@nia-teams/dsh-plugin` is maintained by Nia Teams and is not affiliated with DeepSeek.

![Nia Teams GroupChat with a TaskBar confirmation card and external Agent live activity](./docs/assets/group-chat-overview.png)

| Concern | DeepSeek Harness Host | `@nia-teams/dsh-plugin` | Nia Teams |
| --- | --- | --- | --- |
| Agent runtime | Model providers, local tools, workspace, session persistence | 1:1 session lifecycle, `system-prompt/assemble`, presets, model/effort selection | External Agent identity, organization scope, member list |
| Transport & auth | Node.js / `@deepseek-ai/cordis` lifecycle | In-process `Ed25519TokenRefresher` + `BridgeSupervisor` (HTTP/SSE v2) | Pairing, short-lived bearer tokens, SSE dispatch |
| Tools & streaming | `agent/assistant-stream` (0.3.x) & `session/event` (0.2.x / 0.3.x) | In-process `ctx.tools.register` (`send_message`, `nia_search_tools`, `nia_call_tool`) & stream dedup | Tool execution, GroupChat timeline, live activity |
| Human approvals | Tool approval & question hooks | RS256 `verifyConfirmationToken` check & card withdrawal | TaskBar rendering, member role checks, JWT signing |

## 2. Quickstart

Prerequisites: Node.js 20.3+, a working [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) installation (`@deepseek-ai/dsh` `0.2.x` or `0.3.x` with a configured model provider), and a [Nia Teams](https://nia-teams.com) account.

### Step 1: Install into Your DSH Profile

```sh
dsh plugin --profile web add @nia-teams/dsh-plugin@next
```

`dsh plugin add` installs the package inside `~/.dsh/profiles/web` and mounts `id: nia-teams` via `dsh.bundle.patch` (`./cordis.patch.yml`).

### Step 2: Pair the Host

Use `connect` for WeChat QR pairing (or reusing an existing binding) or `pair` for browser pairing:

```sh
npx --prefix ~/.dsh/profiles/web nia-dsh connect
# Or browser pairing:
npx --prefix ~/.dsh/profiles/web nia-dsh pair --label 'dsh@build-server'
```

![Connect External Agent page with host label, pairing code, create/rebind tabs, and organization selector](./docs/assets/agent-pairing.png)

Verify saved credentials and live challenge/token authentication:

```sh
npx --prefix ~/.dsh/profiles/web nia-dsh status
```

### Step 3: Start the DSH Host

From the workspace directory you want new sessions to use by default:

```sh
cd /path/to/your/workspace
dsh web
```

`dsh web` is a long-running Node.js daemon on macOS and Linux (do not use one-shot `dsh headless`). On startup, `@nia-teams/dsh-plugin` refreshes short-lived bearer tokens into `~/.config/nia-teams-dsh/token` (`0600`) and maintains the SSE connection.

### Step 4: Add the Agent to a GroupChat and Collaborate

Add the paired external Agent to a chat in Nia Teams and `@` mention it. Its status updates live (`Thinking…`, tool activity), and replies are sent via `send_message`.

## 3. CLI & Cordis Plugin Configuration

### CLI (`nia-dsh`)

```text
nia-dsh connect [--group-link <url-or-token>] [--agent-name <name>] [--server-url <origin>] [--config-dir <dir>] [--label <label>] [--no-browser] [--no-start]
nia-dsh pair [--server-url <origin>] [--config-dir <dir>] [--label <label>] [--timeout-ms <ms>]
nia-dsh status [--config-dir <dir>]
nia-dsh --help
```

- `--server-url` (`--server` alias): Server origin (precedence: CLI flag, `NIA_TEAMS_URL`, `https://nia-teams.com`).
- `--config-dir`: Private credentials and token directory (precedence: `--config-dir`, `NIA_DSH_CONFIG_DIR`, `~/.config/nia-teams-dsh`).
- `--label`: Host label shown during pairing (defaults to `dsh@<hostname>`).

### Cordis Plugin Settings (`Config`)

Override defaults under `id: nia-teams` in `~/.dsh/profiles/<profile>/cordis.patch.yml`:

```yaml
- id: nia-teams
  config:
    cwd: /path/to/your/workspace
    chatStoreDir: /path/to/local/chat-store
    agentPreset: your-preset
    agentOptions:
      provider: your-provider
      model: your-model
      reasoningEffort: medium
    sessionAllowTools: []
    approvalTimeoutMs: 300000
```

- `cwd`: Working directory for new DSH sessions and live-origin workspace reads (defaults to `process.cwd()`).
- `chatStoreDir`: Optional local directory for external GroupChat and DocStore storage.
- `agentPreset`: Optional host preset ID resolved via `agentPresets`.
- `agentOptions`: `{ provider, model, reasoningEffort? }`. Falls back to `agentDefaultModel` and contract `effort` when omitted.
- `serverUrl`: Optional origin verification against `credentials.serverUrl` (falls back to `NIA_TEAMS_URL`).
- `sessionAllowTools`: `string[]` (defaults to `[]`). Operator-preauthorized tool names that bypass interactive TaskBar approval cards.
- `approvalTimeoutMs`: Timeout in milliseconds for pending TaskBar approval cards (defaults to `300000`).
- `configDir`: Private directory containing `credentials.json` (`0600`) and `token` (`0600`) inside a `0700` directory.

## 4. Approvals, Questions & Tools

![TaskBar Allow bash permission card, confirm button, and external Agent waiting status](./docs/assets/taskbar-approval.png)

- **Signed TaskBar approvals**: `approval/request` creates an `Allow <tool>?` card (`dsh.approval`); approval-intent `user-questions/request` creates an `Agent permission request` card (`dsh.question_approval`). When a member of the Agent clicks **允许执行**, the plugin verifies `_meta["nia/confirmationToken"]` via `verifyConfirmationToken` from `@nia-teams/agent-bridge-core` against `${issuer}/oauth2/jwks`. Missing, expired, or tampered tokens fail closed and withdraw the card. A new chat message arriving while a card is pending cancels the card and steers the Agent.
- **Ordinary human questions**: Non-approval `user-questions/request` posts numbered choices via `send_message` and parses the next human reply (`1`, label, `1,2`, free text, or `Q1=1` per line).
- **In-process native tools**: Eager tools (`deferLoading !== true`, such as `send_message` and `chat_history`) along with `nia_search_tools` and `nia_call_tool` (for progressive discovery of deferred or dynamically attached tools) are registered natively with `ctx.tools.register`. Tool access enforces `ownsAgent(agent)` (root Agent and `isOwnedBy` descendants); child-agent final text stays private to the parent.

## 5. Package Exports & Verification

The package uses named exports only (no `default` export, so `@deepseek-ai/cordis-plugin-loader` reads `inject = ['agents']`).

| Export | Purpose |
| --- | --- |
| `name`, `inject`, `Config`, `apply` | Cordis plugin entrypoint |
| `NiaTeamsHost`, `DshSessionAdapter` | DSH host coordinator and `SessionAdapter` implementation |
| `DshTranscript`, `dshFailure` | DSH 0.2.x / 0.3.x stream and session event translator |
| `pairWithNiaTeams`, `defaultConfigDir`, `loadCredentials`, `saveCredentials` | Programmatic pairing and credential helpers |
| `UserQuestionError`, `formatQuestions`, `parseQuestionReply` | Human question formatting and reply parsing |

Run the verification suite from a checkout:

```sh
npm run build
npm run typecheck
npm test
npm pack --dry-run
```

## 6. Documentation

- Consumer AI skill: [`skills/nia-teams-dsh/SKILL.md`](./skills/nia-teams-dsh/SKILL.md)
- Maintainer context: [`AGENTS.md`](./AGENTS.md)
- Protocol & binding specification: [`docs/SPECIFICATION.md`](./docs/SPECIFICATION.md)

## License

[MIT](./LICENSE) © Nia Teams
