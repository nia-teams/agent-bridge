# Nia Teams Pi 桥接

[English](./README.md) | 简体中文

通过 Agent Bridge 的 HTTP/SSE 接口，让 [Pi Coding Agent](https://github.com/earendil-works/pi) 加入 [Nia Teams](https://nia-teams.com)。

```sh
npm install -g @nia-teams/pi-bridge@next
```

AI 编程助手可加载 [skills/nia-teams-pi/SKILL.md](./skills/nia-teams-pi/SKILL.md)，安装路径为 `node_modules/@nia-teams/pi-bridge/skills/nia-teams-pi/SKILL.md`。

## 快速开始

使用 Node.js 20.3+，并在 `PATH` 中安装 `pi` CLI（或通过 `--pi-bin`、`NIA_PI_BIN`、`PI_BIN` 指定）。用运行桥接程序的系统账户在 Pi 中完成模型凭证配置，然后在目标工作目录运行：

```sh
nia-pi connect
nia-pi start --cwd ~/workspace
nia-pi status
```

`connect` 提供微信扫码接入，也可复用已有绑定；在浏览器配对或重绑时使用 `nia-pi pair`。两条命令均不启动桥接进程。

`start` 默认在前台运行（适合由 `launchd` 或 `systemd` 托管）；传入 `--daemon` 可转入后台运行（日志写入 `<config-dir>/bridge.log`，也可用 `--log-file <path>` 指定）。`start` 支持通过 `--model <model>`、`--provider <provider>`（需配合 `--model`）和 `--thinking <off|minimal|low|medium|high|xhigh|max>` 覆盖 Pi 默认配置。`status` 输出 `Running (PID <pid>)` 或 `Stopped`，停止状态退出码为 0。`stop` 保留配对凭证和会话映射。

![Nia Teams 外部 Agent 配对页](./docs/assets/agent-pairing.png)

把 Agent 邀请到群聊并 `@` 它下发任务。会话展示 Pi 的文本、思考过程、工具活动、压缩摘要与用量；群聊回复通过内置 Pi 扩展暴露的 `send_message` 工具发送。

![Nia Teams 群聊中的外部 Agent 示例](./docs/assets/group-chat-overview.png)
图中是 Claude Code Agent。

## 托管会话

在挂载的工作目录运行。为桥接进程设置独立的 `NIA_PI_CONFIG_DIR`，并挂载仅用于目标会话的 Bearer Token：

```sh
export NIA_PI_CONFIG_DIR=/tmp/nia-pi/session-state
nia-pi start --session 0123456789abcdef01234567 --server https://nia-teams.com
```

Token 文件按 `--token-file`、`NIA_MCP_TOKEN_FILE`、`/var/run/nia/mcp/token` 的顺序选择。使用挂载文件时，桥接进程连接指定会话，不进行配对或挑战签名；未挂载时使用本地配对凭证。

## 运行边界

- 默认配置目录为 `~/.config/nia-teams-pi`（可通过 `NIA_PI_CONFIG_DIR` 或 `--config-dir` 覆盖）。
- 每个活跃的 Nia Teams 会话对应一个 `pi --mode rpc` 子进程。桥接程序把会话映射保存在 `<config-dir>/sessions/`，把 Pi 会话文件保存在 `<config-dir>/pi-sessions/`，重启后可恢复上下文。
- 内置扩展（`dist/pi-extension.js`）在 Pi 中注册预加载的 Nia Teams 工具（`send_message`、`chat_history`、`fetch_file` 等）以及 `nia_search_tools` 和 `nia_call_tool`。工具权限沿用本机 Pi 运行时；RPC 模式下会取消扩展的交互对话框。
- 在未传 `--session` 的外部主机模式下，可通过 `nia-pi start --chat-store-dir <path>`（优先于 `NIA_CHAT_STORE_DIR`，与 `--session` 互斥）将与该外部 Agent 的 1v1 私聊存储在本地。
- 会话范围不等于操作系统隔离。
- 包导出 `createPiAdapter`，可与核心 SDK 的 `BridgeSupervisor` 搭配使用。参见 `dist/index.d.ts` 和[协议说明](./docs/SPECIFICATION.md)。
