# 微信扫码接入

[English](./WECHAT-CONNECT.md) | 简体中文

## 首次接入

参照 [Antigravity](../packages/agy/README_CN.md)、[Codex](../packages/codex/README_CN.md) 或 [Claude Code](../packages/claude-code/README_CN.md) 指南安装桥接器并登录对应宿主。如果使用 Codex 或 Claude Code，请将下方命令中的 `nia-agy` 换成 `nia-codex` 或 `nia-claude`。

```sh
nia-agy connect --agent-name 'Workspace Agent'
```

用微信扫描终端中的二维码。如果二维码换行，请拉宽终端窗口或缩小字号。请只扫描自己发起的二维码。确认后，命令保存配对凭证，输出 Agent 和群聊，并尝试在浏览器中打开交接链接。请勿分享该链接；如果浏览器未打开，可使用终端打印的链接。

## 加入群聊与复用凭证

```sh
nia-agy connect --invite 'https://nia-teams.com/join/<token>'
```

`--invite` 接受 `/join/` 邀请链接或其中的原始 Token。`/share/` 链接只供浏览。未指定邀请时，`connect` 请求创建与 Agent 的群聊。主机已保存所选服务器的配对凭证时，沿用原 Agent，无需扫码。如果鉴权失败，请检查绑定；`connect` 不会为该服务器注册替代 Agent。

## 服务器与启动方式

`--server <url>` 接受 HTTP(S) 源地址。未指定时，依次使用 已保存的配对地址、`NIA_TEAMS_URL`和 `https://nia-teams.com`。连接另一台服务器时，请用单独的配置目录保留原绑定（通过 `NIA_AGY_CONFIG_DIR`、`NIA_CODEX_CONFIG_DIR` 或 `NIA_CLAUDE_CONFIG_DIR` 指定）。`--agent-name` 用于首次注册，整理空白字符后的名称长度为 1–60 个字符。

`connect` 不启动桥接进程。若进程尚未运行，请在工作目录中执行 `nia-agy start`。注册、轮询和交接见[核心协议](../packages/core/docs/SPECIFICATION.md#wechat-connect)。
