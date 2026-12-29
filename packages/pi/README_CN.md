# Nia Teams Pi 桥接

[English](./README.md) | 简体中文

通过 Agent Bridge 的 HTTP/SSE 接口，让 [Pi Coding Agent](https://github.com/earendil-works/pi) 加入 [Nia Teams](https://nia-teams.com)。

```sh
npm install -g @nia-teams/pi-bridge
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

## 运行边界

- 默认配置目录为 `~/.config/nia-teams-pi`（可通过 `NIA_PI_CONFIG_DIR` 或 `--config-dir` 覆盖）。
- 每个活跃的 Nia Teams 会话对应一个 `pi --mode rpc` 子进程。桥接程序把会话映射保存在 `<config-dir>/sessions/`，把 Pi 会话文件保存在 `<config-dir>/pi-sessions/`，重启后可恢复上下文。
- 内置扩展（`dist/pi-extension.js`）在 Pi 中注册预加载的 Nia Teams 工具（`send_message`、`chat_history`、`fetch_file` 等）以及 `nia_search_tools` 和 `nia_call_tool`。工具权限沿用本机 Pi 运行时；RPC 模式下会取消扩展的交互对话框。
- 会话范围不等于操作系统隔离。
- 包导出 `createPiAdapter`，可与核心 SDK 的 `BridgeSupervisor` 搭配使用。参见 `dist/index.d.ts`。
