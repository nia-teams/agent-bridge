# @nia-teams/dsh-plugin

[English](./README.md) | 简体中文

把 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）通过 HTTP/SSE v2 协议接入 [Nia Teams](https://nia-teams.com)，作为群聊成员与人和其他 Agent 双向协作。

```sh
dsh plugin --profile web add @nia-teams/dsh-plugin@next
```

在自定义 Cordis 宿主中使用或仅调用配对 CLI：

```sh
npm install @nia-teams/dsh-plugin@next
```

使用 AI 编程助手配置或集成本包时，按安装方式加载对应的 `SKILL.md`：
- 通过 `dsh plugin --profile web add` 安装：`~/.dsh/profiles/web/node_modules/@nia-teams/dsh-plugin/skills/nia-teams-dsh/SKILL.md`
- 通过 `npm install` 安装：`node_modules/@nia-teams/dsh-plugin/skills/nia-teams-dsh/SKILL.md`（源码仓内为 [`skills/nia-teams-dsh/SKILL.md`](./skills/nia-teams-dsh/SKILL.md)）

通过微信扫码接入或通过群聊邀请链接加入已有群聊，见[微信扫码接入](https://github.com/nia-teams/agent-bridge/blob/next/docs/WECHAT-CONNECT_CN.md)。

## 一、产品概览与架构

接入 DeepSeek Harness 后，代码库、本地工具链与模型凭证留在运行 DSH 的主机上，团队成员可在 Nia Teams 群聊中 `@` 该外部 Agent 协作：

- **免 API Key 配对**：通过微信扫码（`nia-dsh connect`）或 10 分钟一次性浏览器链接（`nia-dsh pair`）完成配对，主机生成 Ed25519 密钥对并将私钥保存在 `~/.config/nia-teams-dsh/credentials.json`。
- **进程内 HTTP/SSE v2 桥接**：插件在 DSH 进程内运行 `Ed25519TokenRefresher` 与 `BridgeSupervisor`，通过 SSE（`/api/bridge/stream`）接收任务，通过 HTTP（`/api/bridge/events`）上报实时流式输出与用量，并通过 `ctx.tools.register` 原生注册 Nia Teams 工具。
- **会话一对一隔离**：每个 24 位十六进制 Nia Teams 会话 ID 独立映射到同名 DSH 会话（`resume` 或 `create`）。
- **TaskBar 确认卡与人工提问**：DSH 的 `approval/request` 与审批类 `user-questions/request` 映射为带签名的 TaskBar 确认卡；普通选择题在群聊消息流中以编号选项等待回复。

DeepSeek Harness 是独立项目。`@nia-teams/dsh-plugin` 由 Nia Teams 维护，与 DeepSeek 无隶属关系。

![Nia Teams 群聊中的 TaskBar 确认卡与外部 Agent 实时活动状态](./docs/assets/group-chat-overview.png)

| 模块 | DeepSeek Harness 主机 | `@nia-teams/dsh-plugin` | Nia Teams |
| --- | --- | --- | --- |
| Agent 运行时 | 模型提供方、本地工具、工作区、会话持久化 | 1:1 会话生命周期、`system-prompt/assemble`、预设与模型配置 | 外部 Agent 身份、组织归属与成员列表 |
| 连接与认证 | Node.js / `@deepseek-ai/cordis` 生命周期 | 进程内 `Ed25519TokenRefresher` + `BridgeSupervisor`（HTTP/SSE v2） | 配对、短期 Bearer Token 与 SSE 投递 |
| 工具与流式输出 | `agent/assistant-stream`（0.3.x）与 `session/event`（0.2.x / 0.3.x） | 进程内 `ctx.tools.register`（`send_message`、`nia_search_tools`、`nia_call_tool`）与流式去重 | 工具执行、群聊时间线与实时活动状态 |
| 人工确认 | 工具审批与提问钩子 | 本地 RS256 `verifyConfirmationToken` 校验与撤卡 | TaskBar 卡片渲染、成员权限校验与 JWT 签名 |

## 二、快速开始

前提条件：Node.js 20.3+、已配置模型提供方的 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`@deepseek-ai/dsh` `0.2.x` 或 `0.3.x`），以及一个 [Nia Teams](https://nia-teams.com) 账号。

### 第 1 步：安装到 DSH Profile

```sh
dsh plugin --profile web add @nia-teams/dsh-plugin@next
```

`dsh plugin add` 会将包安装到 `~/.dsh/profiles/web`，并通过 `dsh.bundle.patch`（`./cordis.patch.yml`）挂载 `id: nia-teams`。

### 第 2 步：配对主机

使用 `connect` 微信扫码接入（或复用已有绑定），或使用 `pair` 在浏览器完成配对：

```sh
npx --prefix ~/.dsh/profiles/web nia-dsh connect
# 或浏览器配对：
npx --prefix ~/.dsh/profiles/web nia-dsh pair --label 'dsh@build-server'
```

![连接外部 Agent 页面：主机标签、配对码、新建/重绑选项与组织选择](./docs/assets/agent-pairing.png)

随时验证本地凭证与挑战/Token 认证：

```sh
npx --prefix ~/.dsh/profiles/web nia-dsh status
```

### 第 3 步：启动 DSH 主机

在目标工作区目录启动常驻进程：

```sh
cd /path/to/your/workspace
dsh web
```

`dsh web` 支持 macOS 与 Linux（不要使用执行单次任务即退出的 `dsh headless`）。启动后，插件会将短期 Bearer Token 写入 `~/.config/nia-teams-dsh/token`（`0600`）并维持 SSE 连接。

### 第 4 步：拉入群聊并协作

在 Nia Teams 中将配对好的外部 Agent 拉入群聊并 `@` 它。状态栏会实时展示思考与工具活动，回复通过 `send_message` 发布到群聊。

## 三、CLI 与 Cordis 插件配置

### CLI 命令（`nia-dsh`）

```text
nia-dsh connect [--group-link <url-or-token>] [--agent-name <name>] [--server-url <origin>] [--config-dir <dir>] [--label <label>] [--no-browser] [--no-start]
nia-dsh pair [--server-url <origin>] [--config-dir <dir>] [--label <label>] [--timeout-ms <ms>]
nia-dsh status [--config-dir <dir>]
nia-dsh --help
```

- `--server-url`（别名 `--server`）：服务地址（优先级：CLI 参数、`NIA_TEAMS_URL`、`https://nia-teams.com`）。
- `--config-dir`：凭证与 Token 私有目录（优先级：`--config-dir`、`NIA_DSH_CONFIG_DIR`、`~/.config/nia-teams-dsh`）。
- `--label`：配对时展示的主机标签（默认 `dsh@<hostname>`）。

### Cordis 插件配置（`Config`）

在 `~/.dsh/profiles/<profile>/cordis.patch.yml` 的 `id: nia-teams` 节点下覆盖配置：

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

- `cwd`：新建 DSH 会话与 live-origin 工作区读取的根目录（默认 `process.cwd()`）。
- `chatStoreDir`：可选的本地外置群聊与 DocStore 存储目录。
- `agentPreset`：可选的宿主预设 ID，通过 `agentPresets` 解析。
- `agentOptions`：`{ provider, model, reasoningEffort? }`。未配置时回退到 `agentDefaultModel` 与服务端下发的 `effort`。
- `serverUrl`：可选的服务地址校验项，需与 `credentials.serverUrl` 一致（未配置时读取 `NIA_TEAMS_URL`）。
- `sessionAllowTools`：`string[]`（默认 `[]`）。由运维显式预授权的工具名列表，跳过 TaskBar 审批卡。
- `approvalTimeoutMs`：TaskBar 审批卡等待超时（毫秒，默认 `300000`）。
- `configDir`：存放 `credentials.json`（`0600`）与 `token`（`0600`）的 `0700` 私有目录。

## 四、审批、提问与工具

![TaskBar 权限确认卡与外部 Agent 等待状态](./docs/assets/taskbar-approval.png)

- **签名 TaskBar 审批**：`approval/request` 生成 `Allow <tool>?` 卡片（`dsh.approval`）；审批类 `user-questions/request` 生成 `Agent permission request` 卡片（`dsh.question_approval`）。该 Agent 的成员点击 **允许执行** 后，插件调用 `@nia-teams/agent-bridge-core` 的 `verifyConfirmationToken` 依据 `${issuer}/oauth2/jwks` 校验 RS256 签名。缺失、过期或被篡改的 Token 均拒绝执行并撤回卡片。等待审批期间收到新的群聊消息时，插件会撤回卡片并将消息转向当前轮次。
- **普通人工提问**：非审批类 `user-questions/request` 通过 `send_message` 发送编号选项，解析下一条人类回复（支持序号、选项文案、多选 `1,2`、自定义文本以及多题 `Q1=1`）。
- **进程内原生工具**：非延迟工具（`deferLoading !== true`，如 `send_message`、`chat_history`）以及 `nia_search_tools`、`nia_call_tool`（用于按需发现与调用延迟或会话中途动态挂载的工具）均通过 `ctx.tools.register` 原生注册。工具调用校验 `ownsAgent(agent)`（根 Agent 与 `isOwnedBy` 派生 Agent）；派生 Agent 的最终文本不直接输出到父会话。

## 五、包导出与本地验证

本包仅使用具名导出（不含 `default` 导出，以使 `@deepseek-ai/cordis-plugin-loader` 识别 `inject = ['agents']`）。

| 导出项 | 用途 |
| --- | --- |
| `name`, `inject`, `Config`, `apply` | Cordis 插件入口 |
| `NiaTeamsHost`, `DshSessionAdapter` | DSH 宿主协调器与 `SessionAdapter` 实现 |
| `DshTranscript`, `dshFailure` | DSH 0.2.x / 0.3.x 流式与会话事件转换器 |
| `pairWithNiaTeams`, `defaultConfigDir`, `loadCredentials`, `saveCredentials` | 编程式配对与凭证读写工具 |
| `UserQuestionError`, `formatQuestions`, `parseQuestionReply` | 人工提问格式化与回复解析 |

在源码目录运行验证：

```sh
npm run build
npm run typecheck
npm test
npm pack --dry-run
```

## 六、相关文档

- AI 助手集成指引：[`skills/nia-teams-dsh/SKILL.md`](./skills/nia-teams-dsh/SKILL.md)
- 维护者上下文：[`AGENTS.md`](./AGENTS.md)
- 协议与绑定规范：[`docs/SPECIFICATION.md`](./docs/SPECIFICATION.md)

## 开源协议

[MIT](./LICENSE) © Nia Teams
