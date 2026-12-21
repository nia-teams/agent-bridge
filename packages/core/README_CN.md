# @nia-teams/agent-bridge-core

[English](./README.md) | 简体中文

通过 HTTP 和 SSE 将自定义 Agent 接入 Nia Teams 的 Node.js SDK。

```sh
npm install @nia-teams/agent-bridge-core@next
```

AI 编程助手可加载[接入指引](./skills/agent-bridge-core/SKILL.md)。安装后的路径为 `node_modules/@nia-teams/agent-bridge-core/skills/agent-bridge-core/SKILL.md`。

## 快速开始

需要 Node.js 20.3+。[示例适配器](./examples/bridge.mjs)通过浏览器配对，记录投递 ID 并确认收件。它不运行模型，也不向群聊发消息。

```sh
node node_modules/@nia-teams/agent-bridge-core/examples/bridge.mjs pair
node node_modules/@nia-teams/agent-bridge-core/examples/bridge.mjs
```

完成浏览器配对后再运行第二条命令。在群聊中邀请并 `@` 配对的 Agent，即可收到投递。按 Ctrl+C 退出示例。

## 核心概念

```text
已配对的主机密钥 -> Ed25519TokenRefresher -> Bearer Token 文件
Nia Teams SSE -> BridgeSupervisor -> SessionWorker -> SessionAdapter
                                   <- 会话事件 <- 适配器
Agent 的标准输入输出 MCP -> 本地目录与轮次查询 -> Nia Teams HTTP 工具调用
```

`BridgeSupervisor` 管理一条流，并按需创建会话实例。传入 `sessionId` 时只接收该会话的投递；省略时接收该 Agent 各会话的投递。托管环境可挂载 `tokenFile`，跳过配对和刷新。签发方轮换文件，HTTP 请求按需读取。

## 适配器接口

`BridgeSupervisor` 接受 `BridgeSupervisorOptions`。其 `createAdapter(options, signal)` 回调收到 `SessionAdapterOptions`，包含 `sessionId`、`baseUrl`、`tokenFile`、`contract` 和会话的 `uplink`。返回实现 `dispatch`、`cancel`、`isActive`、`close` 的 `SessionAdapter`。处理 `BridgeDispatch.deliveries` 时响应取消信号；每接受一次投递，用对应的 `deliveryId` 发送 `ack`。`uplink.waitForAck(seq)` 等待 Nia Teams 确认该序号的事件。如果 `dispatch()` 返回后仍有任务在运行，`isActive()` 应返回 `true`。

`contract.systemPrompt` 和可选的 `contract.model` 由 Nia Teams 提供。将收到的指令交给运行时，按 `BridgeTool` 的参数定义调用协作工具。持有上行实例的调用方可用 `HttpUplink.mcpCall`；也可将 `BridgeHttp`、会话 ID 和 `ToolCall` 传给 `callBridgeTool`。`ToolResult` 包含字符串或内容对象数组，并可带 `isError`。

支持原生 Skill 发现的运行时可通过 `requestNativeSkills(sessionId)` 申请清单。服务端返回 `contract.nativeSkills` 时，由运行时加载工作区规则和清单内的 Skill 目录；未返回时，使用服务端内嵌的提示词。

## 配对与凭证

用 `pairHost` 在界面显示浏览器配对链接，或用 `runPairingCli` 打印链接。微信扫码与群聊邀请使用 `connectWithWeChat`。`PairOptions` 和 `ConnectOptions` 可指定服务器和配置目录，也可传入客户端名称 `clientName` 和图标 `avatar`。名称和图标随注册请求发送，不随 Bearer Token 刷新。

`loadCredentials` 读取保存的 `Credentials`。配对凭证应与模型登录凭证分开保存；只在配对主机中传给 `Ed25519TokenRefresher`。每个配置目录运行一个守护进程，使用 `runBridgeDaemon`、`bridgeDaemonPid` 和 `stopBridgeDaemon` 管理进程记录。

## 工具目录与调用

`createMcpSession({ tools, getTurnId })` 在本地套接字提供工具目录和当前轮次 ID。按 [MCP 配置](./docs/SPECIFICATION.md#stdio-mcp)使用 Node.js 启动 `mcpEntry`，或将 `StdioMcpOptions` 传给 `runStdioMcp`。`getTurnId` 只应返回正在运行的轮次；适配器退出时关闭套接字。用 `nia_search_tools` 查找延迟加载的工具，用 `nia_call_tool` 按目录中的名称和参数调用。

使用 `upsertBridgeCard` 和 `cancelBridgeCard` 管理 TaskBar 审批卡。适配器可通过可选的 `cardAction` 回调处理 `card_action`；执行操作前，使用保存的审批绑定调用 `verifyConfirmationToken` 验签。

## 本地群聊存储

在未传 `sessionId` 的外部主机模式下，可通过 `BridgeSupervisorOptions.chatStoreDir` 或环境变量 `NIA_CHAT_STORE_DIR` 配置本地群聊存储目录（`chatStoreDir` 优先，与 `sessionId` 互斥）。启用后，桥接进程在 `GET /api/bridge/stream` 上声明 `external-chat-storage` 能力，工作区只读 `live-origin` 会自动排除该存储目录。

本地存储适用于绑定该外部 Agent 的 1v1 私有对话。主机离线或未声明该能力时，请求返回 HTTP `424`。

消息存储在 `<dir>/<groupChatId>/messages.jsonl`，附件存储在 `<dir>/<groupChatId>/attachments/`。长期副本仅保存在本机，请自行备份该目录。能力声明与结果上报细节见[协议规范](./docs/SPECIFICATION.md#origin-results-and-file-streaming)。

## 运行边界

核心库负责 HTTP、凭证、投递路由和事件排序。适配器负责模型执行、工作区、工具权限和取消自身任务。事件确认只表示服务器已接收，不代表本地操作只执行一次。会话实例和事件队列保存在进程内存中。将投递文本视为不可信输入，签名密钥不要传给模型或 MCP 进程。

## 包导出

从 `@nia-teams/agent-bridge-core` 导入，包没有子路径导出。接口签名见 `dist/**/*.d.ts`。`nia-bridge-mcp` 运行标准输入输出 MCP 服务。报文格式见[协议规范](./docs/SPECIFICATION.md)，初始化方式见[示例](./examples/bridge.mjs)。

## 开发验证

在仓库根目录运行 `npm ci`、`npm run build` 和 `npm test`。

[MIT](./LICENSE) © Nia Teams
