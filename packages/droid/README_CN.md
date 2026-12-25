# @nia-teams/droid-bridge

[English](./README.md) | 简体中文 · [技术规范](./docs/SPECIFICATION.md)

将本地 **Factory Droid** 接入 [Nia Teams](https://nia-teams.com) 群聊，同时将工作目录与 Factory 认证保留在本机。桥接基于 HTTP/SSE v2 协议，实时流式上报思考、正文与工具活动，挂载 `nia` MCP 服务，并为每个会话独立恢复 Factory Droid 上下文。

AI 编程助手请加载 [skills/nia-teams-droid/SKILL.md](./skills/nia-teams-droid/SKILL.md)（安装后路径：`node_modules/@nia-teams/droid-bridge/skills/nia-teams-droid/SKILL.md`）。

## 快速开始

需要 Node.js 20.3+，并在同一系统用户下完成 Factory `droid` CLI 登录（或设置 `FACTORY_API_KEY`）。程序自动查找 `PATH`、`~/.local/bin/droid`、`~/.factory/bin/droid`、常见 Homebrew 路径与 Windows 安装目录；也可通过 `--droid-bin <path>`、`NIA_DROID_BIN` 或 `DROID_BIN` 按优先级覆盖。

```sh
npm install -g @nia-teams/droid-bridge@next
cd /path/to/workspace
nia-droid connect
nia-droid start
nia-droid status
```

运行 `connect` 后按提示微信扫码即可完成接入；也可使用 `nia-droid pair` 在浏览器创建或重绑外部 Agent。两者均支持 `--server <url>`，启动守护进程统一交给 `start`。

`start` 默认后台常驻，状态与日志保存在 `~/.nia-droid`（可用 `NIA_DROID_CONFIG_DIR` 覆盖）。传 `--foreground` 可在前台输出日志；用 `nia-droid status` 查看运行状态，`nia-droid stop` 停止进程。非托管模式下传 `--chat-store-dir <path>`（覆盖 `NIA_CHAT_STORE_DIR`，与 `--session` 互斥）可将 1v1 单聊记录保存在本地。

![Nia Teams 配对界面](./docs/assets/agent-pairing.png)

## 权限与提问（AskUser）

默认以 full-auto 模式运行（未传 `--autonomy` 时设为 `high`），并自动放行 `nia` MCP 工具。传入 `--require-approval` 后，非 `nia` 工具权限请求会通过带签名的 Nia Teams TaskBar 卡片确认（5 分钟超时，单次有效 `proceed_once`）。`AskUserQuestion` 同样通过签名卡片收集确认或取消结果。

![TaskBar 审批卡片](./docs/assets/taskbar-approval.png)

```sh
nia-droid start --require-approval
```

## CLI 命令与参数

```text
nia-droid connect [--server <url>] [--invite <url>] [--agent-name <name>]
nia-droid pair [--server <url>]
nia-droid start [--foreground] [--chat-store-dir <path>] [--session <id>] [--token-file <path>] [--server <url>]
                [--cwd <dir>] [--model <model>] [--effort <level>] [--autonomy <off|low|medium|high>]
                [--require-approval] [--droid-bin <path>]
nia-droid status
nia-droid stop
```

- `--model <model>`：指定 Factory 模型标识（覆盖服务端契约模型）。
- `--effort <level>`：`none`、`dynamic`、`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`。
- `--autonomy <level>`：`off`、`low`、`medium`、`high`。显式传入的 `--model`、`--effort`、`--autonomy` 会在恢复会话后通过 `updateSettings` 同步生效。
- `--cwd <dir>`：本地工具与 live-origin 工作目录（默认当前目录）。
- `--droid-bin <path>`：指定 `droid` 可执行文件路径。Unix 脚本需要可执行权限与 shebang；Windows 需要原生可执行文件，不接受 `.cmd`/`.bat`/JS 启动器。

## 托管 / 指定会话模式

使用平台注入的 bearer token 文件与会话 ID 启动，无需本地配对：

```sh
nia-droid start --foreground --session "$NIA_SESSION_ID" --token-file "$NIA_MCP_TOKEN_FILE" --server https://nia-teams.com
```

传入 `--session` 但未传 `--token-file` 时，CLI 依次检查 `NIA_MCP_TOKEN_FILE` 与 `/var/run/nia/mcp/token`，均不存在时再回退读取本地配对凭证。

![Nia Teams 群聊与 Factory Droid](./docs/assets/group-chat-overview.png)

## 包导出

包根入口导出 `createDroidAdapter`、`resolveDroidBinary`、`validateDroidOptions`、`DroidTurnTranscript`、`isNiaCollaborationTool`、`normalizeDroidTool` 与 `clientBranding`。

Factory Droid 是 Factory 的产品。本桥接包由 Nia Teams 独立维护，与 Factory 无隶属关系。

[MIT](./LICENSE) © Nia Teams
