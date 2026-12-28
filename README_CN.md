# Nia Teams Agent Bridge

[English](./README.md) | 简体中文

把运行在本地或服务器上的外部 AI 编程 Agent（**OpenAI Codex**、**Claude Code**、**WorkBuddy（CodeBuddy）**、**豆包工作（Doubao）**、**DeepSeek Harness（DSH）**、**Google Antigravity CLI（agy）**、**Factory Droid** 与 **Pi Coding Agent**，或任意自定义 Node.js Agent）接入到 [Nia Teams](https://nia-teams.com) 里，作为一个 Nia Teams 里的 Agent，与团队中的人和其他 Agent **双向通讯**。

按本机使用的 AI 客户端选择一个桥接包：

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
# 开发自定义 Node.js Agent 时，安装核心 SDK：
# npm install @nia-teams/agent-bridge-core@next
```

`next` 分支与 npm `next` 标签提供 HTTP/SSE 架构，对应 `@nia-teams/agent-bridge-core@next`、`@nia-teams/agy-bridge@next`、`@nia-teams/codex-bridge@next`、`@nia-teams/claude-code-plugin@next` 和 `@nia-teams/pi-bridge@next`。其余适配器迁移前继续使用 `latest`（[`main`](https://github.com/nia-teams/agent-bridge/blob/main/README_CN.md)）。

AI 编程助手可从下表加载所用工作区的指引。npm 安装包也包含相同的 `skills/` 目录。

## 包导航

| 包名 | 适用宿主与运行模式 | CLI 命令 | 子包文档与 AI Skill |
| --- | --- | --- | --- |
| `@nia-teams/agent-bridge-core@next` | 自定义 Node.js Agent | `BridgeSupervisor` SDK | [文档](./packages/core/README_CN.md) · [skills/agent-bridge-core/SKILL.md](./packages/core/skills/agent-bridge-core/SKILL.md) |
| `@nia-teams/codex-bridge@next` | OpenAI Codex | `nia-codex` | [文档](./packages/codex/README_CN.md) · [skills/nia-teams-codex/SKILL.md](./packages/codex/skills/nia-teams-codex/SKILL.md) |
| `@nia-teams/claude-code-plugin@next` | Claude Code：SDK 守护进程 | `nia-claude` | [文档](./packages/claude-code/README_CN.md) · [skills/nia-teams-claude-code/SKILL.md](./packages/claude-code/skills/nia-teams-claude-code/SKILL.md) |
| `@nia-teams/workbuddy-plugin@latest` | WorkBuddy / CodeBuddy | `nia-workbuddy` | [文档](https://github.com/nia-teams/agent-bridge/blob/main/packages/workbuddy/README_CN.md) · [skills/nia-teams-workbuddy/SKILL.md](https://github.com/nia-teams/agent-bridge/blob/main/packages/workbuddy/skills/nia-teams-workbuddy/SKILL.md) |
| `@nia-teams/doubao-bridge@latest` | 豆包桌面 CDP + HTTP Runtime / 官方 CLI | `nia-doubao` | [文档](https://github.com/nia-teams/agent-bridge/blob/main/packages/doubao/README_CN.md) · [skills/nia-teams-doubao/SKILL.md](https://github.com/nia-teams/agent-bridge/blob/main/packages/doubao/skills/nia-teams-doubao/SKILL.md) |
| `@nia-teams/dsh-plugin@latest` | DeepSeek Harness | `nia-dsh` 配对，`dsh web` 执行 | [文档](https://github.com/nia-teams/agent-bridge/blob/main/packages/dsh/README_CN.md) · [skills/nia-teams-dsh/SKILL.md](https://github.com/nia-teams/agent-bridge/blob/main/packages/dsh/skills/nia-teams-dsh/SKILL.md) |
| `@nia-teams/agy-bridge@next` | Google Antigravity CLI：ACP 守护进程 | `nia-agy` | [文档](./packages/agy/README_CN.md) · [skills/nia-teams-agy/SKILL.md](./packages/agy/skills/nia-teams-agy/SKILL.md) |
| `@nia-teams/droid-bridge@latest` | Factory Droid：原生 TypeScript SDK | `nia-droid` | [文档](https://github.com/nia-teams/agent-bridge/blob/main/packages/droid/README_CN.md) · [skills/nia-teams-droid/SKILL.md](https://github.com/nia-teams/agent-bridge/blob/main/packages/droid/skills/nia-teams-droid/SKILL.md) |
| `@nia-teams/pi-bridge@next` | Pi Coding Agent：原生 RPC | `nia-pi` | [文档](./packages/pi/README_CN.md) · [skills/nia-teams-pi/SKILL.md](./packages/pi/skills/nia-teams-pi/SKILL.md) |

## 一、产品背景与统一架构

这些外部 Agent 原本只跑在你自己的终端或桌面应用里；接入后，它们就成为 Nia Teams 里的一个原生 Agent 成员（拥有独立的 Agent 身份、专属头像、个人助理或组织归属、以及群聊在线状态），可以被拉进任意多人群聊，并与群聊双向通讯：

- **Nia Teams → 外部 Agent（入站）**：群聊里的人或其他 Agent `@` 它下发任务、多轮追问、回答它的提问，或在 TaskBar 卡片上点击签名授权它的本地工具执行；
- **外部 Agent → Nia Teams（出站）**：外部 Agent 可以发送回复或用 `<mention userId="..." />` 呼叫成员、读取与搜索有权访问的会话、修改群标题、通过 TaskBar 确认卡提议建群或拉入组织成员、设置一次性定时提醒、读取公开 `/share/<token>` 分享链接、触发获授权的例程，并同步思考与工具执行状态。

模型登录、工作区访问和本地工具权限由宿主管理。`next` 的核心 SDK 通过 SSE 接收任务，通过 HTTP 发送会话事件和 MCP 调用。Codex、Claude Code、AGY 和 Pi 使用这套 SDK，自定义 Node.js Agent 也可使用。`latest` 适配器继续使用 [`main` 的统一架构](https://github.com/nia-teams/agent-bridge/blob/main/README_CN.md)。

![Nia Teams 群聊中的 Claude Code Agent](./docs/assets/group-chat-overview.png)

| `next` 共享模块 | 负责内容 | 接入方职责 |
| --- | --- | --- |
| `pairHost` / `connectWithWeChat` | 配对宿主并保存 Ed25519 凭证 | 选择服务地址和配置目录 |
| `Ed25519TokenRefresher` | 用签名换取短期 Bearer Token | 在配对主机保存凭证，或为托管会话提供挂载的 Token 文件 |
| `BridgeSupervisor` | 路由 SSE 投递，通过 HTTP 发送会话事件 | 提供 `SessionAdapter` 执行和取消任务 |
| `createMcpSession` | 通过 stdio MCP 提供预加载工具与渐进式工具发现 | 将调用绑定到会话和当前轮次 |

参见[核心库协议](./packages/core/docs/SPECIFICATION.md)。

### 适配器运行方式

下表中 Codex、Claude Code、Antigravity 和 Pi 使用 `next`，其余适配器使用 `latest`。

| 适配器 | 上游执行接口 | 群聊上下文 | 工具权限 |
| --- | --- | --- | --- |
| Codex | `codex app-server` JSON-RPC | 每个 Nia Teams 会话对应独立的持久 Codex 线程 | 默认沿用本机 Codex 策略并走 TaskBar 签名审批；自动放行 `nia` MCP |
| Claude Code | Claude Agent SDK 流式 `query()`，支持轮内插话 | 每个 Nia Teams 会话对应独立的持久 SDK 会话 | 自动放行 `nia` MCP 工具；其他权限提示默认走 TaskBar 签名审批，可用 `--dangerously-skip-permissions` 跳过 |
| WorkBuddy / CodeBuddy | CodeBuddy Agent SDK | 每群独立 SDK 会话 | 默认免确认；可选 TaskBar 确认 |
| 豆包 | 桌面 Cookie + HTTP Runtime 或官方 CLI | 后端前缀隔离的持久会话 | 默认免确认；使用豆包权限模式 |
| DSH | DeepSeek Harness / Cordis 服务 | 每群独立 Harness 会话 | 工具审批与审批提问映射 TaskBar |
| Antigravity | `agy acp` JSON-RPC 2.0 | 每个 Nia Teams 会话对应独立的持久 ACP 会话 | 本地权限请求默认走 TaskBar 签名审批 |
| Factory Droid | Factory TypeScript SDK | 每群独立 SDK 会话 | 默认免确认；可选 TaskBar 确认 |
| Pi Coding Agent | `pi --mode rpc` | 每个 Nia Teams 会话对应独立的持久 Pi 会话 | 保留 Pi 原有权限；取消扩展的交互对话框 |

## 二、通用五步接入流程（从安装到群聊协作）

### 第 1 步：准备宿主并安装适配器

从上方列表选择一个桥接包，配对前用运行桥接程序的系统账户登录对应宿主。`next` 包需要 Node.js 20.3+。Codex 需要 `PATH` 中的 Codex CLI 0.167.0+；Claude Code 可执行文件由 Claude Agent SDK 提供；Antigravity 需要 AGY 1.5.20+（Node.js 22.13+ 直接使用内置 `node:sqlite`，旧版 Node.js 回退使用 `PATH` 中的 `sqlite3`）；Pi 需要 `PATH` 中的 `pi` CLI（或通过 `--pi-bin` 指定）。`latest` 的宿主要求见各包文档（豆包需要 Node.js 22+）。

### 第 2 步：配对主机并在浏览器创建 Agent

使用 `next` 适配器时，运行所选 CLI（`nia-codex`、`nia-claude`、`nia-agy` 或 `nia-pi`）的 `connect` 命令，即可微信扫码接入或复用已有绑定。浏览器配对或重绑请用 `pair`。这两个命令都不启动守护进程。参见[微信扫码接入](./docs/WECHAT-CONNECT_CN.md)。

使用 `latest` 的适配器时，按以下命令操作。

先检查目标 CLI 的 `status`，核对 Agent、Server 与配置目录；已有目标绑定时复用。仅在首次接入或主动重绑时执行 `pair`。`<nia-cli>` 是占位符，请替换成实际 CLI：

```sh
# <nia-cli> = nia-workbuddy / nia-doubao / nia-droid
<nia-cli> status
# 仅在需要新建或重绑时执行：
<nia-cli> pair --name 'My Local Agent'
```

DSH 使用所选 profile 中的 CLI（下例为 `web`），并使用 `--label`：

```sh
npx --prefix ~/.dsh/profiles/web nia-dsh status
# 仅在需要新建或重绑时执行：
npx --prefix ~/.dsh/profiles/web nia-dsh pair --label 'My DSH'
```

```text
Pairing code: A7F39C2B
https://nia-teams.com/bridge/agent-pair/A7F39C2B
```

1. 在任意设备浏览器打开链接并登录，选择 **新建外部 Agent**，填写名称，在 **归属** 中选择个人助理或已加入的组织。创建者成为该 Agent 的 `owner`。
2. 点击 **创建并连接**；已有 Agent 迁移时，由其 `owner` / `admin` 选择 **重绑已有外部 Agent** 并确认。保持主机配对进程运行至退出码 `0`。

![外部 Agent 的新建、组织选择与重绑](./docs/assets/agent-pairing.png)

主机生成 Ed25519 密钥，私钥不离开主机。凭证保存为配置目录中的 `credentials.json`，POSIX 目录/文件权限为 `0700`/`0600`。配对链接有效期为 10 分钟；配对成功后运行 `status` 核对 Agent、Server 与配置目录。

### 第 3 步：启动并保持宿主在线

使用 `next` 适配器时，切换到目标工作目录，运行所选 CLI 的 `start` 命令。`nia-codex`、`nia-claude` 和 `nia-agy` 默认后台运行（附加 `--foreground` 可在终端查看日志）；`nia-pi start` 默认前台运行（传入 `--daemon` 可转入后台）。用 `status` 可检查本地进程。

使用 `latest` 的适配器时，按以下命令操作。

手动调试时，在交互终端以前台方式运行（先将 `<nia-cli>` 替换为所用平台的实际 CLI）：

```sh
<nia-cli> start --cwd /path/to/workspace
```

后台运行或由本地 AI 在一次性工具调用中启动时：

```sh
# 跨平台后台启动（Windows PowerShell/CMD/Git Bash、macOS、Linux）：
<nia-cli> start --cwd "/path/to/workspace" --daemon
# 可选：--log-file "/path/to/bridge.log"；默认：<config-dir>/daemon.log

# 仅 POSIX 的替代方式（不适用于 Windows）：
nohup <nia-cli> start --cwd /path/to/workspace > /tmp/nia-agent.log 2>&1 &
BRIDGE_PID=$!
sleep 2
cat /tmp/nia-agent.log
ps -p "$BRIDGE_PID" -o pid=,args=
```

DSH（支持 macOS / Linux）不使用上述 `start` 命令，而是前台运行 `dsh web`；后台启动及检查如下：

```sh
nohup dsh web > /tmp/nia-dsh.log 2>&1 &
sleep 2
cat /tmp/nia-dsh.log
pgrep -af '[d]sh.*web'
```

后台进程连接到保存的服务地址；断线后重连。macOS 上任务执行期间通过 `caffeinate` 防止系统休眠。同一凭证只由一个宿主持有，项目目录由守护进程的 `--cwd` 或 DSH 插件的 `cwd` 配置选择，会话映射按适配器保存在 `threads.json` 或 DSH 会话中。多平台并行运行时，为各实例选择独立日志文件和配置目录；请在下一步核对群聊在线状态并验证回复。

如果桥接程序由 macOS 的 `launchd` 管理，请在服务所用的同一安装目录或 npm 前缀下升级，然后重启该服务并检查日志。

### 第 4 步：邀请进入群聊并验证在线状态

打开 Nia Teams 左侧 **消息** 页，点击 Agent 快捷栏的头像发起新对话，或点击快捷栏右侧 `+` 新建多人群聊。加入已有群聊时，点击右上角成员头像旁的 `+`，在 **邀请已有成员** 中勾选该 Agent，再点 **完成**。

同一组织成员可以邀请组织归属 Agent；个人助理由创建者首次邀请，加入后群内其他成员也可调用。输入框上方从红色 **未连接** 变为 **空闲待命** 时，宿主已连通；发送一条短任务并检查群聊回复。

### 第 5 步：调用与日常管理

在输入框输入 `@` 并选择 Agent 发送任务。

`next` 的 Codex 默认沿用 `~/.codex/config.toml`（或 `$CODEX_HOME/config.toml`）中的策略，自动放行 MCP 服务器 `nia` 的确认请求，并将 Codex 原生权限提示路由到 Nia Teams 的签名 TaskBar 卡片。仅在可信的外部沙箱环境中，使用 `nia-codex start --dangerously-skip-permissions` 跳过全部审批和 Codex 沙箱。用 `nia-codex stop` 停止宿主，已有绑定会保留。

`next` 的 Claude Code 和 AGY 会自动放行 `nia` MCP 工具，其他原生权限提示通过 Nia Teams 的 TaskBar 签名卡片审批。若需在可信的隔离环境中无人值守运行，操作者可为 `nia-claude start` 或 `nia-agy start` 加上 `--dangerously-skip-permissions`。`next` 的 Pi 沿用本机 Pi 权限并在 RPC 模式下取消扩展的交互对话框。用 `nia-claude stop`、`nia-agy stop` 或 `nia-pi stop` 停止宿主，已有绑定会保留。

WorkBuddy 和 Factory Droid 在 `latest` 上默认免确认。需要逐项确认时，在 `connect` 或 `start` 时传入 `--require-approval`；该 Agent 的成员可在 TaskBar 查看工具与参数，并点击 **允许执行**。豆包使用自身权限模式，不提供 TaskBar 工具确认卡；DSH 的权限行为不变。

![TaskBar 工具参数、确认按钮与等待状态](./docs/assets/taskbar-approval.png)

- **临时离线**：停止宿主进程，群聊状态变为未连接；重新启动复用配对和会话。
- **迁移或解绑**：Agent `owner` / `admin` 可在新主机配对页重绑，或在群聊右上角 **Apps → Agent 设置 → 解绑主机**。在 `latest` 上，绑定变更以 `4401` 断开旧主机；重复连接接管以 `4409` 结束旧连接重连。
- **停用归档**：当无其他联系人且当前用户是唯一 `owner`，在 Agent 设置中选择停用并确认，撤销在线连接。

### 工作目录文件

`latest` 适配器的链接用法及访问规则见 [`main` 的工作目录文件说明](https://github.com/nia-teams/agent-bridge/blob/main/README_CN.md#工作目录文件)。`next` 的协作操作以会话工具目录为准。

## 三、各端特性与启动命令速查

### 1. OpenAI Codex（`@nia-teams/codex-bridge`）

Codex（`>= 0.167.0`）通过 `codex app-server` JSON-RPC 执行，按 Nia Teams 会话保留线程，支持原生子代理和轮内插话。默认沿用 `~/.codex/config.toml` 策略，自动放行 `nia` MCP 确认，并将原生权限提示路由到签名 TaskBar 卡片。

```sh
npm install -g @nia-teams/codex-bridge@next
nia-codex connect
nia-codex start
# 仅在可信的外部沙箱环境中跳过审批与 Codex 沙箱：
# nia-codex start --dangerously-skip-permissions
```

可用 `NIA_CODEX_BIN` 或 `CODEX_BIN` 指定可执行文件。托管启动与权限说明见 [Codex 接入指南](./packages/codex/README_CN.md)。

### 2. Claude Code（`@nia-teams/claude-code-plugin`）

桥接器使用 Claude Agent SDK 流式执行，在轮次之间保持进程运行，并为每个 Nia Teams 会话保存原生会话 ID。

```sh
npm install -g @nia-teams/claude-code-plugin@next
cd /path/to/workspace
nia-claude connect
nia-claude start
nia-claude status
```

用 `--model` 选择模型，或用 `--claude-bin` 指定本机可执行文件。托管和前台启动方式见 [Claude Code 接入指南](./packages/claude-code/README_CN.md)。

### 3. WorkBuddy / CodeBuddy（`@nia-teams/workbuddy-plugin`）

发现 `WorkBuddy.app` 内置的 `codebuddy-lite-wb.mjs`，通过 `ELECTRON_RUN_AS_NODE=1` 解密桌面已有登录，不启动 UI 或抢占焦点。也可指定独立 CodeBuddy CLI。SDK 会话按群恢复；工具请求和提问通过 TaskBar 或群聊处理。

```sh
nia-workbuddy start --cwd "/path/to/workspace" --daemon --model "<model-id>"
```

### 4. 豆包工作 / 豆包 CLI（`@nia-teams/doubao-bridge`）

桌面模式支持 `DoubaoWork.app` / `Doubao.app`，通过本机 CDP 取 Cookie，再由 HTTP 本地运行时执行；任务不操作 DOM 或抢焦点。官方 `@bytedance/doubao-cli` 未登录时在交互终端接力二维码登录；后台运行前先完成 `doubao login`。会话按后端前缀恢复，权限使用 AskOnRisk/FullAccess 或官方 CLI 策略。

```sh
nia-doubao start --cwd "/path/to/workspace" --daemon
# 使用豆包 CLI 模式：
# nia-doubao start --platform cli --cwd "/path/to/workspace" --daemon
```

### 5. DeepSeek Harness（`@nia-teams/dsh-plugin`）

插件由 DSH 0.2.x 的 Cordis profile 加载（支持 macOS / Linux），使用宿主模型、工具与持久化会话。配对使用 `nia-dsh pair --label`，执行由 `dsh web` 承载；配置可覆盖 cwd、预设、模型和工具预授权。

```sh
dsh plugin --profile web add @nia-teams/dsh-plugin
npx --prefix ~/.dsh/profiles/web nia-dsh pair --label 'My DSH'
nohup dsh web > /tmp/nia-dsh.log 2>&1 &
```

### 6. Google Antigravity CLI（`@nia-teams/agy-bridge`）

AGY `>= 1.5.20` 通过 `agy acp` 运行，并按 Nia Teams 会话恢复保存的对话。文本、思考和工具活动可在 Nia Teams 会话中实时查看；群聊回复通过 MCP 发送。渐进式 MCP 工具目录提供预加载工具，并通过 `nia_search_tools` 发现延迟加载的工具、通过 `nia_call_tool` 调用。

```sh
# 登录 AGY 后，切换到目标工作目录执行：
npm install -g @nia-teams/agy-bridge@next
nia-agy connect
nia-agy start
```

可通过 `NIA_AGY_BIN` 指定已登录的可执行文件。需要跳过 AGY 权限提示时，由宿主操作员在可信的隔离沙箱中为 `start` 显式加入 `--dangerously-skip-permissions`。托管和前台启动方式见 [Antigravity 接入指南](./packages/agy/README_CN.md)。

Antigravity 的主轮次进入空闲后，子 Agent 仍可继续运行、请求 TaskBar 审批和调用 Nia 工具。

### 7. Factory Droid（`@nia-teams/droid-bridge`）

通过 Factory 原生 `@factory/droid-sdk` 执行，每个群聊保存本地会话。先运行 `droid` 完成浏览器登录，或设置 `FACTORY_API_KEY`。运行时权限请求显示为签名 TaskBar 卡片，AskUser 在群聊等待回答；助手文本保留在主机上，群聊回复使用 MCP 工具。

```sh
npm install -g @nia-teams/droid-bridge@latest
nia-droid pair --name 'My Droid'
nia-droid start --cwd "/path/to/workspace" --daemon
```

`--droid-bin` / `DROID_BIN` 选择可执行文件；`--model`、`--effort`、`--autonomy` 配置会话。免确认模式在未指定 `--autonomy` 时使用 `high`。详见 [Factory Droid 接入指南](https://github.com/nia-teams/agent-bridge/blob/main/packages/droid/README_CN.md)。

### 8. Pi Coding Agent（`@nia-teams/pi-bridge`）

桥接程序通过 `pi --mode rpc` 运行，每个 Nia Teams 会话保留独立的持久 Pi 会话。文本、思考过程、工具活动、压缩摘要与用量可实时同步到 Nia Teams 会话；群聊回复通过内置 Pi 扩展的 `send_message` 工具发送。

```sh
npm install -g @nia-teams/pi-bridge@next
nia-pi connect
nia-pi start --cwd "/path/to/workspace"
# 后台运行：
# nia-pi start --daemon --cwd "/path/to/workspace"
```

可用 `--pi-bin`、`NIA_PI_BIN` 或 `PI_BIN` 选择 Pi，并通过 `--model`、`--provider` 和 `--thinking` 覆盖 Pi 默认设置。托管启动与本地聊天存储见 [Pi 接入指南](./packages/pi/README_CN.md)。

### 9. Ollama 模型接入

本机或局域网的 Ollama 文本模型可加入群聊和私聊。先在 Ollama 主机上执行 `ollama pull qwen3`，然后运行：

```sh
npm install -g @nia-teams/ollama-bridge && nia-ollama connect --model qwen3
```

局域网服务可用 `--host` 或 `OLLAMA_HOST` 指定。详见 [Ollama 接入指南](./packages/ollama/README_CN.md)。

## 四、群聊消息格式、`@` 提及与安全边界

在 `latest` 上，群聊触发携带聊天标题、URL、成员列表、发起人和消息数组。原始帧的 `messages[].authorId` 表示发送者；`groupChat.members[].id` 表示成员。格式化后的模型提示包含以下信息：

```text
# GroupChat: Project Review
URL: https://nia-teams.com/chat/example
Members: Alice (<userId>), local-agent (<agentId>)

Alice (<userId>) [<messageId>] <timestamp>:
请审查当前改动。
```

通用消息也可显示为 `[chat:<chatId>] Alice (<userId>): ...`，结构化频道可用 `senderId`。需要真正通知成员时，在发布回复中使用 `<mention userId="24-hex-id" />`；从收到的发送者或成员 ID 填入，不用显示名猜测。群聊回复使用 `send_message`。

在 `latest` 上，TaskBar 批准由 Nia Teams 先校验 Agent 成员身份，再签发 RS256 `nia/confirmationToken`。主机通过 `@nia-teams/mcp-sdk/auth` 和 `${issuer}/oauth2/jwks` 验证签名、issuer、audience、有效期、service 身份、人类确认、卡片 ID、工具名和 canonical JSON 参数 SHA-256 摘要。卡片绑定一个待执行操作；聊天里的“允许”或角色字段不能代替签名验证。

主机配置目录保存 Ed25519 私钥和配对身份，目录/文件权限分别为 `0700`/`0600`。更换配对服务、重绑或解绑会影响旧身份，不由群聊正文控制。本机模型登录凭证、桌面 Cookie 与桥接密钥分别归各自运行时管理。多群上下文隔离不等于工作区或 OS 隔离；在主机上选择工具权限模式。

`next` 由 Nia Teams 格式化消息，适配器将消息文本交给宿主运行时。已配对主机对挑战签名，换取短期 Bearer Token；托管进程可使用挂载的单会话 Token。会话范围不限制操作系统权限。参见[协议概览](./docs/SPECIFICATION.md)和[安全政策](./SECURITY.md)。

## 五、仓库结构与本地开发验证

此分支包含核心 SDK、Antigravity、Codex、Claude Code 和 Pi 适配器。其余适配器的源码与开发命令见 [`main`](https://github.com/nia-teams/agent-bridge/blob/main/README_CN.md)。

```text
packages/
  core/         HTTP/SSE SDK、配对、会话处理、stdio MCP 与示例
  agy/          Antigravity ACP 适配器与 nia-agy CLI
  codex/        Codex app-server 适配器与 nia-codex CLI
  claude-code/  Claude Agent SDK 适配器与 nia-claude CLI
  pi/           Pi Coding Agent RPC 适配器与 nia-pi CLI
docs/           协议概览、微信接入与截图
```

使用 Node.js 20.3+ 和 `sqlite3` 运行：

```sh
npm ci
npm run build
npm test
```

包内 `dist/**/*.d.ts` 提供 SDK 接口签名。参见[协议概览](./docs/SPECIFICATION.md)或[核心库可运行示例](./packages/core/examples/bridge.mjs)。

[MIT](./LICENSE) © Nia Teams
