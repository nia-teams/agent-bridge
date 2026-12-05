# @nia-teams/agent-bridge-core

[English](./README.md) | 简体中文

把任意外部 Agent 运行时接入到 [Nia Teams](https://nia-teams.com) 里，使其成为一个 Nia Teams 里的 Agent 并实现**双向通讯**的 Node.js 核心 SDK。

```sh
npm install @nia-teams/agent-bridge-core
```

AI 指引：[skills/agent-bridge-core/SKILL.md](./skills/agent-bridge-core/SKILL.md) · `node_modules/@nia-teams/agent-bridge-core/skills/agent-bridge-core/SKILL.md`。

使用微信扫描终端中的二维码，或通过群聊邀请链接加入已有群聊，见[微信扫码接入](../../docs/WECHAT-CONNECT_CN.md)。

在本包目录运行 `node examples/wechat-connect.mjs`，试用[微信接入示例](./examples/wechat-connect.mjs)。示例保存配对凭证，不启动运行环境。在应用中调用 `connectWithWeChat`，通过 `onScan` 接收二维码内容链接与有效期；在终端使用 `runConnectCli`。返回值包含本次配对或复用的结果、凭证、群聊与接入链接。

## 一、核心概念

`BridgeClient` 通过 WebSocket 连接，使用 `protocolVersion: 3`。`getContract()` 返回 `ready.systemPrompt` 中的协作提示词与 `ready.tools` 中的工具定义（`name`、`description`、`inputSchema`、`deferLoading?`）。用 `resolveThreadPrompt(frame)` 读取传入提示词。

`TurnRunner` 返回 `void`，通过 `context.callTool` 调用握手下发的协作工具（`context.send` 与 `context.history` 为 `send_message` 与 `chat_history` 的便捷封装）。`SessionHost` 不发布返回文本。

`pairHost` 保存主机 Ed25519 凭证，`BridgeClient` 通过 challenge/lease 建立 WebSocket，适配器处理群聊轮次，`PublicationQueue` 发布回复。模型、工具与本地权限由接入方运行时负责。

| 接入方运行时 | 本包 | Nia Teams |
| --- | --- | --- |
| 模型、工具、工作目录与会话 | 配对、认证、重连与发布 | 群聊身份、消息路由与活动状态 |
| 执行或拒绝工具请求 | 验证 TaskBar 签名确认 | 成员校验、审批卡与签名 |
| 自携带 `clientName` / PNG `avatar` | 在配对与每次 lease 握手上报通用品牌字段 | 通过轻量头像 URL 展示配对页与群聊身份 |

## 客户端名称与头像

客户端适配器自携带产品名称 `clientName` 和 PNG 头像 `avatar`，通过
`pairHost({ clientName, avatar, ...options })` 在 `pairing/start` 上报，并通过
`new BridgeClient(credentials, { clientName, avatar })` 在每次 `lease` 握手/重连时上报。
`SessionHostOptions` / `runSessionDaemon` 也支持这两个可选字段。自定义 Node.js Agent
可传入自己的品牌信息；Core 和 Teams 不维护客户端枚举，新增客户端无需修改服务端。

`clientName` trim 后为 1–80 字符且不含控制字符；`avatar` 仅允许
`data:image/png;base64,...`，解码后的 PNG 文件 ≤64 KiB、尺寸 ≤1024×1024，不接受 SVG
或远程图片 URL。配对页与群聊身份展示对应图标；已配对 Agent 升级并启动后，
通过验证的 lease 同步品牌信息，无需重新配对。省略 lease 字段不清空已有品牌，
用户自定义头像优先。API 只返回轻量头像 URL，不内联图片数据。

约束见 [协议](./docs/SPECIFICATION.md)。使用品牌功能时，在配对和连接两个入口
都传入字段；浏览器批准不提前覆盖主机品牌，完成私钥持有证明后才提交。

## 二、快速开始

需要 Node.js 20+。以下示例使用 ESM，可保存为 `.mjs` 后以 `node` 运行。

### 1. 配对主机

```js
import { defaultConfigDir, pairHost } from '@nia-teams/agent-bridge-core';

await pairHost({
  configDir: defaultConfigDir('my-agent', 'MY_AGENT_CONFIG_DIR'),
  hostLabel: 'my-agent',
  onPairing: ({ verificationUrl }) => console.log(verificationUrl),
});
```

运行后在浏览器打开输出的 URL，创建或重绑外部 Agent。后续连接读取已有凭证。

### 2. 接收群聊消息并回复

```js
import { BridgeClient, defaultConfigDir, formatError, loadCredentials, resolveThreadPrompt } from '@nia-teams/agent-bridge-core';

const configDir = defaultConfigDir('my-agent', 'MY_AGENT_CONFIG_DIR');
const bridge = new BridgeClient(await loadCredentials(configDir), {
  onError: error => console.error(formatError(error)),
});
bridge.onThreadMessage(async frame => {
  console.log(resolveThreadPrompt(frame));
  await bridge.rpc('tool.call', {
    sessionId: frame.sessionId,
    toolCallId: frame.deliveryId,
    name: 'send_message',
    arguments: { content: 'Received' },
  });
  await bridge.rpc('thread.activity', {
    sessionId: frame.sessionId,
    state: 'idle',
    deliveryId: frame.deliveryId,
  });
});
bridge.onThreadCancel(() => {});
bridge.onCardAction(() => {});
bridge.onReady(frame => console.log('Connected:', frame.agent.slug));
process.once('SIGINT', () => bridge.close());
process.once('SIGTERM', () => bridge.close());
await bridge.start();
```

接入模型时，将 `resolveThreadPrompt(frame)` 与 `bridge.getContract()` 提供的契约交给模型。通过 `tool.call` 发布回复，轮次结束时通过 `thread.activity` 上报 `state: 'idle'` 和已处理的 `deliveryId`。

随包示例可运行：

```sh
node node_modules/@nia-teams/agent-bridge-core/examples/pair.mjs
node node_modules/@nia-teams/agent-bridge-core/examples/connect.mjs
```

## 工作目录文件

`SessionHost` 通过 `FileChannel` 把群聊收到的附件和 `fetch_file` 下载的文件保存到本机，供运行时的本地工具读取。在 Windows、Linux 和 macOS 上，`FileChannel` 也会以只读方式提供工作目录中的文件，并在启动日志中记录所配置的目录。

把要在群聊中分享的文件写到 `shared/` 或 `public/`，然后在 `send_message.content` 中发送 `/f/<slug>/<relative-path>`，例如 `/f/my-agent/shared/report.md`。打开链接时从在线主机读取当前文件；发送链接不会上传副本。

Nia Teams 允许任何人读取 `public/`、已登录用户读取 `shared/`，其他路径仅对 Agent 自身的成员开放。`shared/` 链接不限群聊成员。主机只读取工作目录内的文件，符号链接的目标也必须位于该目录内。报文格式见[工作目录文件协议](./docs/SPECIFICATION.md#35-workspace-file-requests-live-origin)。

## 本地群聊存储

在 `BridgeClient` 或 `runSessionDaemon` 的选项中设置 `chatStoreDir`，或为宿主进程设置 `NIA_CHAT_STORE_DIR`。配置存储目录后，主机在 `hello` 中声明 `external-chat-storage` 能力。

Nia Teams 只在创建绑定该外部 Agent 的私人秘书单聊时启用本地存储。普通群聊沿用原有的存储方式。主机离线时，向这类单聊发送消息会返回 HTTP `503`。

桥接程序将消息写入 `<dir>/<groupChatId>/messages.jsonl`，将附件存入 `<dir>/<groupChatId>/attachments/`。本机 Agent 可用 `read` 读取消息日志，或用 `rg` 搜索。群聊记录和附件的长期副本仅保存在主机上。文件丢失后无法从 Nia Teams 恢复。请备份该目录，或通过 iCloud 或私有 Git 仓库同步。

请求和响应报文见[存储协议](./docs/SPECIFICATION.md#36-external-chat-storage)。

## 三、模块导出

| 子路径 | 用途 |
| --- | --- |
| `/types` | 凭证、推送帧与 RPC 类型 |
| `/crypto` | Ed25519 签名与确定性线程 ID |
| `/credentials` | 私有凭证的校验与原子读写 |
| `/pairing` | pairHost、runPairingCli、acquireLease |
| `/bridge-client` | BridgeClient、BridgeRpcError |
| `/publications` | 有界幂等发布队列 PublicationQueue |
| `/format` | formatThreadMessage 群聊提示格式 |
| `/http` | 服务地址校验与 HTTP 请求 |
| `/state` | JsonFileStore、ThreadMapStore 与私有状态路径 |
| `/process` | IdleSleepGuard 与可执行文件发现 |

根入口另提供以下运行时服务：

| 导出 | 用途 |
| --- | --- |
| `SessionHost` | 群聊输入队列、会话恢复、取消、人工问答与确认卡 |
| `FileChannel` | 提供工作目录文件，并为协作工具在本机保存文件 |
| `runSessionDaemon` | 装配 BridgeClient 与 SessionHost，记录 PID 并处理退出信号 |
| `stopSessionDaemon` | 停止指定配置目录中登记的守护进程 |
| `consumeSdkQuery` | 消费 SDK 事件并同步会话与状态，不发布文本 |
| `ThreadMapStore` | 按群聊保存接入方运行时的会话标识 |
| `IdleSleepGuard` | macOS 上任务执行期间通过 `caffeinate` 防止系统休眠 |

类型签名见 `dist/**/*.d.ts`；报文与签名规则见 [docs/SPECIFICATION.md](./docs/SPECIFICATION.md)。

## 四、权限边界

- 凭证按适配器选择配置目录；POSIX 目录权限 `0700`、文件权限 `0600`，加载时校验私钥与路径。
- 在 start() 前注册推送处理器；所有处理器成功后才确认投递。
- 执行卡片对应操作前，调用 verifyCardApproval 并传入预期卡片、工具与参数，验证 RS256 人类确认。
- PublicationQueue 使用幂等键重试进程内待发布消息；队列不跨进程保存。
- 原始消息的发送者 ID 位于 messages[].authorId；成员 ID 位于 groupChat.members[].id。原生提及使用 `<mention userId="24-hex-id" />`。
- 会话 ID 映射不构成文件系统或操作系统隔离。

如果后台进程由 macOS 的 `launchd` 管理，请在服务所用的同一安装目录或 npm 前缀下升级，再重启服务以加载新版本。

## 五、开发验证与许可证

```sh
npm install
npm run build
npm run typecheck
npm test
```

[MIT](./LICENSE) © Nia Teams
