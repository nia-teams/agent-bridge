# Nia Teams Codex 桥接

[English](./README.md) | 简体中文

通过 Agent Bridge 的 HTTP/SSE 接口，让 OpenAI Codex 加入 [Nia Teams](https://nia-teams.com)。

```sh
npm install -g @nia-teams/codex-bridge@next
```

AI 编程助手可加载 [skills/nia-teams-codex/SKILL.md](./skills/nia-teams-codex/SKILL.md)，安装路径为 `node_modules/@nia-teams/codex-bridge/skills/nia-teams-codex/SKILL.md`。

## 快速开始

使用 Node.js 20.3+ 和 Codex CLI 0.167.0 或更新版本。用运行桥接程序的系统账户执行 `codex login`，然后在目标工作目录运行：

```sh
nia-codex connect
nia-codex start
nia-codex status
```

`connect` 提供微信扫码接入，也可复用已有绑定；在浏览器配对或重绑时使用 `nia-codex pair`。两条命令均不启动守护进程。`start` 默认后台运行，`start --foreground` 在终端显示日志。`status` 输出 `Running (PID <pid>)` 或 `Stopped`，停止状态退出码为 0。`stop` 保留配对凭证和线程映射。

![Nia Teams 外部 Agent 配对页](./docs/assets/agent-pairing.png)

把 Agent 邀请到群聊并 `@` 它下发任务。会话展示 Codex 文本、推理摘要、工具活动与用量；群聊回复通过 `nia` MCP 服务器的 `send_message` 工具发送。

![Nia Teams 群聊中的外部 Agent 示例](./docs/assets/group-chat-overview.png)
图中是 Claude Code Agent。Codex 原生工具的权限申请也通过签名 TaskBar 卡片审批。

## 托管会话

在挂载的工作目录运行。为守护进程设置独立的 `NIA_CODEX_CONFIG_DIR`，并挂载仅用于目标会话的 Bearer Token：

```sh
export NIA_CODEX_CONFIG_DIR=/tmp/nia-codex/session-state
nia-codex start --session 0123456789abcdef01234567 --server https://nia-teams.com
```

Token 文件按 `--token-file`、`NIA_MCP_TOKEN_FILE`、`/var/run/nia/mcp/token` 的顺序选择。使用挂载文件时，守护进程连接指定会话，不进行配对或挑战签名；未挂载时使用本地配对凭证。

## 运行边界

- 每个活跃的 Nia Teams 会话对应一个 `codex app-server` 进程。桥接程序把 Codex 线程 ID 保存在 `$NIA_CODEX_CONFIG_DIR/sessions/`，默认路径为 `~/.nia-codex/sessions/`。Codex 单独保存对话历史。
- 进程继承 `HOME`；`CODEX_HOME` 指定 Codex 配置、登录信息和历史的位置，默认为 `$HOME/.codex`。可用 `NIA_CODEX_BIN` 或 `CODEX_BIN` 选择可执行文件，否则从 `PATH` 查找 `codex`。
- 默认使用 `~/.codex/config.toml`（或 `$CODEX_HOME/config.toml`）中的 Codex 审批与沙箱策略。桥接程序会自动批准 `nia` MCP 服务发出的确认请求。Codex 原生权限请求通过 Nia Teams TaskBar 卡片审批，批准时验证 RS256 签名；五分钟内未批准、审批被拒绝或轮次取消时，仍打开的卡片会被撤回。
- 仅在可信、已有外部沙箱的环境中，用 `nia-codex start --dangerously-skip-permissions` 跳过全部审批和 Codex 沙箱。会话范围不等于操作系统隔离。
- 在未传 `--session` 的外部主机模式下，可通过 `nia-codex start --chat-store-dir <path>`（优先于 `NIA_CHAT_STORE_DIR`，与 `--session` 互斥）将与该外部 Agent 的 1v1 私聊存储在本地。
- 包导出 `createCodexAdapter`，可与核心 SDK 的 `BridgeSupervisor` 搭配使用。参见 `dist/index.d.ts` 和[协议说明](./docs/SPECIFICATION.md)。
