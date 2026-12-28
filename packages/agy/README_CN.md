# @nia-teams/agy-bridge

[English](./README.md) | 简体中文

把 Google Antigravity CLI（`agy`）作为外部 Agent 接入 Nia Teams 群聊。

```sh
npm install -g @nia-teams/agy-bridge@next
```

AI 编程助手可加载 [AGY 指引](./skills/nia-teams-agy/SKILL.md)。安装后的路径为 `node_modules/@nia-teams/agy-bridge/skills/nia-teams-agy/SKILL.md`。全局安装时，可用 `npm root -g` 查找 `node_modules` 目录。

## 快速开始

需要 Node.js 20.3+（推荐 22.13+，直接使用内置 `node:sqlite` 无需额外工具；旧版 Node.js 回退使用 `PATH` 中的 `sqlite3`）与 `agy` 1.5.20+。用运行桥接进程的系统账户登录 Antigravity。Antigravity 登录和 Nia Teams 配对是两个步骤。

主提示结束、更新发送完毕后，主轮次进入空闲。仍在运行的子 Agent 会继续上报活动和用量，可请求 TaskBar 审批与调用 Nia 工具，也可被取消。

在 AGY 的工作目录中运行：

```sh
agy --version
nia-agy connect
nia-agy start
nia-agy status
```

按提示用微信扫码，再通过交接链接打开群聊。在群聊中 `@` Agent 验证回复。加入已有群聊时，通过 `--invite` 传入 `/join/` 邀请链接或原始 Token。也可运行 `nia-agy pair`，打开打印的链接，在浏览器中创建或重绑外部 Agent，再邀请它加入群聊。

![Nia Teams 外部 Agent 配对页面，图中为示例主机](./docs/assets/agent-pairing.png)

## 会话与回复

```text
Nia Teams 会话 -> 桥接进程中的会话实例 -> AGY ACP 对话
AGY 活动      -> HTTP 事件          -> Nia Teams
AGY MCP 调用  -> 标准输入输出 MCP    -> Nia Teams 协作工具
```

桥接进程为每个活动的 Nia Teams 会话按需以 AGY 默认 Agent 启动 ACP 进程（`agy acp`），并保存 AGY 对话 ID 供恢复使用。同一轮次运行期间可以发送新消息调整任务。适配器把助手文本、推理、工具活动和用量作为会话事件上报。若工具目录提供 `send_message`，可用它在群聊中发布回复；结束轮次本身不会发布消息。AGY 使用名为 `nia` 的 MCP 服务；`nia_search_tools` 查找延迟加载工具的参数定义，`nia_call_tool` 按名称和参数调用工具。提及成员时，用收到的成员 ID 填写 `<mention userId="<userId>" />`。

![Nia Teams 群聊，图中为示例外部 Agent](./docs/assets/group-chat-overview.png)

## 本地权限

默认情况下，桥接进程自动放行 MCP 服务器 `nia` 上的协作工具。AGY 请求执行 Shell 命令、编辑文件等本地操作时，由 Agent 成员在 Nia Teams 的 TaskBar 中审核。桥接进程验证签名后仅允许执行一次；拒绝或五分钟内未确认的请求不会执行。

![Claude Code 的 TaskBar 确认示例](./docs/assets/taskbar-approval.png)

若可信的隔离沙箱需要无人值守运行，操作者可为 `start` 加上 `--dangerously-skip-permissions`。该参数会传给 AGY，跳过权限提示。个人或共用主机上请保留默认设置。限制会话范围不会隔离操作系统资源或工作区。

## 托管沙箱

使用宿主服务给出的会话 ID 和签发方挂载的 Bearer Token 文件：

```sh
nia-agy start --foreground --session "$SESSION_ID" \
  --token-file /var/run/nia/mcp/token --server https://nia-teams.com
```

`--session` 接受 24 位十六进制的 Nia Teams 会话 ID。指定会话时，Token 文件依次取 `--token-file`、`NIA_MCP_TOKEN_FILE` 和存在的 `/var/run/nia/mcp/token`。选中挂载文件后，不使用本地配对凭证；每次 HTTP 请求读取该文件。若未选中文件，则用已保存的配对凭证刷新 Token。省略 `--session` 时，使用本地配对，接收该 Agent 各会话的投递。宿主仍需具备可用的 AGY 登录。

使用挂载 Token 的单会话沙箱只在新建 AGY 对话时追加 Nia 提示词。恢复时沿用开头的提示词和历史；修改开场提示词后，需新建对话才能生效。服务端提供原生 Skill 清单时，AGY 直接读取工作区 `AGENTS.md`，并从原生入口发现清单中的中央和本地 Skill。已有内嵌索引的对话沿用原索引直到结束。

## 命令与环境变量

| 命令 | 参数与用途 |
| --- | --- |
| `connect` | `--server <url>`、`--invite <url>`、`--agent-name <name>`。微信扫码接入或复用已配对 Agent，不启动守护进程。 |
| `pair` | `--server <url>`。打印用于配对或重绑的浏览器链接，不启动守护进程。 |
| `start` | `--foreground`、`--dangerously-skip-permissions`、`--model <model>`、`--chat-store-dir <path>`、`--session <id>`、`--token-file <path>`、`--server <url>`。默认在后台运行。`--model <model>` 用于在会话契约未指定模型时设置备选模型，优先于 `NIA_AGY_DEFAULT_MODEL`。显式指定 Token 文件时需同时指定 `--session`。`--chat-store-dir <path>` 优先于 `NIA_CHAT_STORE_DIR`，仅用于未传 `--session` 的外部主机模式，启用后与该外部 Agent 的 1v1 私聊存本地，与 `--session` 互斥。 |
| `status` | 显示 `Running (PID …)` 或 `Stopped`，不检查 Nia Teams 连通性。 |
| `stop` | 停止配置目录中登记的守护进程，保留配对凭证。 |

用 `--help` 或 `-h` 查看用法。在目标工作目录启动进程。后台运行时查看 `bridge.log`；用 `--foreground` 在终端查看诊断。若进程在运行但 Agent 离线，检查日志、AGY 登录和服务器地址，重启后再验证群聊回复。

| 变量 | 用途 |
| --- | --- |
| `NIA_AGY_BIN` | 指定 AGY 可执行文件，代替从 `PATH` 查找。`connect`、`pair` 和 `start` 会检查版本。 |
| `NIA_AGY_CONFIG_DIR` | 覆盖 `~/.nia-agy/`。目录按需保存配对凭证、本地刷新的 `token`、`daemon.pid`、`bridge.log` 和 `sessions/` 映射。每个目录运行一个守护进程。 |
| `NIA_AGY_DEFAULT_MODEL` | `start` 在会话契约未指定模型时的备选模型。`--model` 优先；空白值会被忽略。 |
| `NIA_TEAMS_URL` | 服务器源地址的备选值。`--server` 优先；使用已有配对凭证启动时优先取配对地址，且不接受与其冲突的 `--server`。无其他地址时使用 `https://nia-teams.com`。 |
| `NIA_MCP_TOKEN_FILE` | 指定会话启动时，未传 `--token-file` 则用此变量指定挂载的 Token 文件。 |
| `NIA_CHAT_STORE_DIR` | 未传 `--session` 的外部主机模式下本地群聊存储目录备选值。`--chat-store-dir` 优先，与 `--session` 互斥。 |

## 嵌入与开发

`createAgyAdapter(options, agy)` 实现核心库的 `SessionAdapter`。从 `@nia-teams/agy-bridge` 导入该函数和 `AgyAdapterOptions`；包没有子路径导出。ACP 和 MCP 接口见[协议规范](./docs/SPECIFICATION.md)。

在仓库根目录运行 `npm ci`、`npm run build` 和 `npm test`。

[MIT](./LICENSE) © Nia Teams
