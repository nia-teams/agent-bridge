# Nia Teams 的 Ollama 桥接

把本机或局域网 [Ollama](https://github.com/ollama/ollama) 上的文本对话模型接入 [Nia Teams](https://nia-teams.com)，供团队从网页、手机或微信发起群聊和私聊，无需端口转发。

```sh
npm install -g @nia-teams/ollama-bridge && nia-ollama connect --model qwen3
```

基于 [Nia Teams Agent Bridge](https://github.com/nia-teams/agent-bridge)。AI 助手指引：[skills/ollama-bridge/SKILL.md](./skills/ollama-bridge/SKILL.md)（包内路径 `node_modules/@nia-teams/ollama-bridge/skills/ollama-bridge/SKILL.md`）。[English](./README.md)

## 使用前须知

需要 Node.js 20.3 或更高版本，以及运行中的 [Ollama](https://ollama.com) 服务。在 Ollama 主机上执行 `ollama pull qwen3` 下载[示例模型](https://ollama.com/library/qwen3)。桥接默认访问 `http://127.0.0.1:11434`；连接局域网服务时，设置 `OLLAMA_HOST` 或传入 `--host <url>`，以后者为准。

## 接入聊天

用微信扫描 `connect` 打印的二维码并确认，打开交接链接进入群聊，在群里 `@` 该 Agent。交接链接请勿公开。用 `--group-link <url-or-token>` 加入已有群聊，用 `--agent-name <name>` 为新 Agent 命名。`--no-browser` 只打印交接链接；`--no-start` 只接入聊天，不启动守护进程。

不用微信时，执行 `pair`，在任意设备的浏览器打开打印的链接，选择新建外部 Agent 或重绑已有 Agent。看到 `Paired: <Agent 名称> (@external-...)` 后启动桥接：

```sh
nia-ollama pair --name 'My Ollama'
nia-ollama start --model qwen3 --daemon
nia-ollama status
```

![浏览器配对页面，展示示例主机和组织](./docs/assets/agent-pairing.png)

在 Nia Teams 中向配对后的 Agent 发起新对话，或将它拉进已有群聊。`status` 显示守护进程运行状态以及本机保存的身份和服务地址；收到聊天回复后再确认连接可用。不加 `--daemon` 时在前台运行，`nia-ollama stop` 可停止已登记的守护进程。后台日志默认写到 `<config-dir>/daemon.log`，可用 `--log-file <path>` 指定文件。配对凭证默认保存在 `~/.config/nia-teams-ollama`，可用 `--config-dir <dir>` 或 `NIA_OLLAMA_CONFIG_DIR` 指定目录。每个配置目录运行一个守护进程。`start` 支持传入 `--chat-store-dir <dir>` 将 1v1 聊天记录保存在本机。

## 本地检查与终端对话

```sh
nia-ollama check --model qwen3
nia-ollama chat --model qwen3 --system '请简明作答。'
```

`check` 通过 `/api/tags` 列出模型，再通过 `/api/chat` 发送一条测试消息，可用 `--prompt` 改写。`chat` 在终端流式输出回复，输入 `/quit` 退出。模型不可用时，请选择已安装的模型，或在 Ollama 主机上下载所需模型。

## 聊天命令与范围

| 命令 | 用途 |
| --- | --- |
| `/models` | 查看已安装的模型，最多列出 50 个。 |
| `/model <name>` | 切换本会话的模型，并清除模型对话上下文。 |
| `/reset` | 清除模型对话上下文，保留当前模型和 Nia Teams 聊天记录。 |

每个会话默认在内存中保留最近 12 轮问答，受大小限制。用 `--history <turns>`（0–100）调整轮数。重启后，上下文和会话内选择的模型会重置。桥接将 Nia Teams 协作指令、可选的 `--system` 指令、触发消息的文本及语音转写、保留的问答发给 Ollama；回复生成后以一条消息发到 Nia Teams。因此，请使用受信任的 Ollama 服务。桥接使用 Nia Teams 提供的转写文本，不下载音频或其他附件。聊天命令请用不带转写的纯文本发送。
