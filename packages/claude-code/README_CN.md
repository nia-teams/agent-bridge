# Nia Teams Claude Code 插件

在 Nia Teams 群聊中使用 Claude Code。工作目录和 Claude 登录凭据保留在运行端；桥接器实时展示输出、工具活动和原生子 Agent，并为各会话分别保留 Claude Code 上下文。Claude Code 进程在轮次之间保持运行。后台子 Agent 完成后，Claude Code 可以在原轮次中向群聊汇报结果。

[English](README.md) · [技术规格](docs/SPECIFICATION.md)

AI 编程助手可加载 [Claude Code 指引](./skills/nia-teams-claude-code/SKILL.md)（`node_modules/@nia-teams/claude-code-plugin/skills/nia-teams-claude-code/SKILL.md`）。

## 安装与启动

需要 Node.js 20.3+，并在运行桥接器的机器上配置 Claude Code 登录凭据。默认使用 Claude Agent SDK 提供的可执行文件；可依次通过 `--claude-bin <path>`、`NIA_CLAUDE_BIN` 或 `CLAUDE_BIN` 指定其他版本。

```sh
npm install -g @nia-teams/claude-code-plugin@next
cd /path/to/workspace
nia-claude connect
nia-claude start
nia-claude status
```

按 `connect` 的提示用微信扫码，再通过接续链接打开群聊。如需在浏览器中新建或重绑 Agent，运行 `nia-claude pair` 并打开终端输出的链接。两者都接受 `--server <url>`，配对后需运行 `start`。桥接器默认在后台运行；用 `nia-claude start --foreground` 查看终端日志、`nia-claude status` 检查本地进程，或用 `nia-claude stop` 停止进程。在未传 `--session` 的外部主机模式下，可通过 `nia-claude start --chat-store-dir <path>`（优先于 `NIA_CHAT_STORE_DIR`，与 `--session` 互斥）将与该外部 Agent 的 1v1 私聊存储在本地。完整选项见 `nia-claude --help`。运行状态和日志保存在 `~/.nia-claude` 或 `$NIA_CLAUDE_CONFIG_DIR`。

![Nia Teams 配对页面](docs/assets/agent-pairing.png)

## 权限

Claude Code 使用常规本地设置，桥接器挂载 `nia` MCP 服务并自动放行该服务的工具。其他原生权限请求通过 Nia Teams TaskBar 签名卡片审批。授权仅对当前调用有效，卡片五分钟内未处理则过期。

![TaskBar 确认卡片](docs/assets/taskbar-approval.png)

如需跳过原生权限提示：

```sh
nia-claude start --dangerously-skip-permissions
```

## 托管或单会话部署

可使用平台提供的会话 ID 和令牌文件，跳过本地配对。桥接器按需重新读取令牌文件：

```sh
nia-claude start --foreground --session "$NIA_SESSION_ID" --token-file "$NIA_MCP_TOKEN_FILE" --server https://nia-teams.com
```

指定 `--session` 但未指定 `--token-file` 时，CLI 依次检查 `NIA_MCP_TOKEN_FILE` 和 `/var/run/nia/mcp/token`，再尝试使用配对凭据。可用 `--model <model>` 覆盖桥接协议提供的模型。

![Claude Code 群聊](docs/assets/group-chat-overview.png)
