# Nia Teams Claude Code 插件

在 Nia Teams 群聊中使用 Claude Code。工作目录和 Claude 登录凭据保留在运行端；桥接器实时展示输出、工具活动和原生子 Agent，并为各会话分别保留 Claude Code 上下文。Claude Code 进程在轮次之间保持运行。后台子 Agent 完成后，Claude Code 可以在原轮次中向群聊汇报结果。

[English](README.md)

AI 编程助手可加载 [Claude Code 指引](./skills/nia-teams-claude-code/SKILL.md)（`node_modules/@nia-teams/claude-code-plugin/skills/nia-teams-claude-code/SKILL.md`）。

## 安装与启动

需要 Node.js 20.3+，并在运行桥接器的机器上配置 Claude Code 登录凭据。默认使用 Claude Agent SDK 提供的可执行文件；可依次通过 `--claude-bin <path>`、`NIA_CLAUDE_BIN` 或 `CLAUDE_BIN` 指定其他版本。

```sh
npm install -g @nia-teams/claude-code-plugin
cd /path/to/workspace
nia-claude connect
nia-claude start
nia-claude status
```

![Nia Teams 配对页面](docs/assets/agent-pairing.png)

## 权限

Claude Code 使用常规本地设置，桥接器挂载 `nia` MCP 服务并自动放行该服务的工具。其他原生权限请求通过 Nia Teams TaskBar 签名卡片审批。授权仅对当前调用有效，卡片五分钟内未处理则过期。

![TaskBar 确认卡片](docs/assets/taskbar-approval.png)

如需跳过原生权限提示：

```sh
nia-claude start --dangerously-skip-permissions
```

