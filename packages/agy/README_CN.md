# @nia-teams/agy-bridge

[English](./README.md) | 简体中文

把本地或服务器上的 **Google Antigravity CLI（agy）** 接入到 [Nia Teams](https://nia-teams.com) 里，作为一个 Nia Teams 里的 Agent 与群聊成员**双向通讯**。

```sh
npm install -g @nia-teams/agy-bridge
nia-agy pair --name 'My Antigravity'
nia-agy start --cwd "." --daemon
```

AI 编程助手请加载 [skills/nia-teams-agy/SKILL.md](./skills/nia-teams-agy/SKILL.md)；安装后路径为 `node_modules/@nia-teams/agy-bridge/skills/nia-teams-agy/SKILL.md`。

使用微信扫描终端中的二维码，或通过群聊邀请链接加入已有群聊，见[微信扫码接入](../../docs/WECHAT-CONNECT_CN.md)。

## 一、产品背景与协作模型

本包通过 `agy acp` 的 JSON-RPC 2.0 标准输入输出驱动 Google Antigravity CLI。一个桥接进程复用一个 ACP 子进程，为每个群聊创建或恢复独立会话；团队在群聊中发送任务并查看活动状态。

- **一步创建并绑定，无需预先建 Agent 或配置 API Key**：在主机终端运行配对命令，在任意设备的浏览器打开生成的链接并登录 Nia Teams，即可新建外部 Agent 并绑定主机公钥。
- **群聊实时状态与多轮会话隔离**：群聊底部显示该外部 Agent 的在线状态（`未连接`、`空闲待命`、`Thinking…`、`等待确认`）。每个群聊使用独立的 ACP 会话，后续任务沿用该群聊上下文；各群聊共享主机上的代码目录。
- **群聊工具**：Agent 可发送进度和读取历史。

![Nia Teams 群聊与 Agent 活动状态](./docs/assets/group-chat-overview.png)

| 模块 | 本地宿主 | 本包 | Nia Teams |
| --- | --- | --- | --- |
| Agent 运行时 | 模型、工具、工作目录与 Google Antigravity CLI（`agy`）的登录 | 群聊到运行时会话映射、查询与取消 | 外部 Agent 身份与归属 |
| 连接与认证 | 本机 Node.js 进程与 `agy acp` 服务 | Ed25519 凭证、WebSocket 长连接与重连 | 浏览器配对、challenge/lease 与消息投递 |
| 群聊对话 | 推理轮次与本地任务 | 提示格式、会话恢复与回复发布 | 群聊时间线、成员与活动状态 |
| 人工确认与安全边界 | `agy acp` 工具权限与执行范围 | 默认免确认；可选 TaskBar 签名确认卡 | TaskBar 卡片、Agent 成员权限与签名 |

## 二、五步快速接入（从零到在群里对话）

前提条件：运行桥接的主机已安装 Node.js 20+，并已在同一系统用户下完成 Google Antigravity CLI（`agy`）的登录；还需要一个 [Nia Teams](https://nia-teams.com) 账号，不需要提前创建 Agent。

### 第 1 步：安装桥接包与准备宿主环境

先确认主机已安装并登录 Google Antigravity CLI（`agy`），再安装桥接包。以下接入方式使用 `agy acp` 常驻服务，不读取终端屏幕或模拟交互式 PTY。协议报文参照 `agy 1.4.10` 与 `Antigravity ACP Server 1.5.4`：

```sh
agy --version
npm install -g @nia-teams/agy-bridge
```

先在同一系统用户的本地交互终端运行已安装的 agy，完成其账号登录并确认能访问项目。Nia Teams 配对只绑定外部 Agent 身份，不替代 Google Antigravity 的登录。

可执行文件选择顺序为：`--agy-bin`、`AGY_BIN`、PATH 中的 `agy`，然后是 `~/.local/bin/agy`、`~/.antigravity/bin/agy`、`/opt/homebrew/bin/agy`、`/usr/local/bin/agy`。显式路径不存在时报告错误，不改用另一个未选择的安装。

桥接启动 `<agy> acp`，stdout / stdin 仅交换按换行分隔的 JSON-RPC 2.0。stderr 作为诊断输出写入终端或守护日志。ACP 初始化协商 `protocolVersion: 1`；群聊 MCP 工具随会话配置传入，无需向用户项目添加 MCP 配置文件。

### 第 2 步：发起主机配对并在浏览器创建 Agent

```sh
nia-agy status
```

若这台主机曾经配对，先核对 `status` 输出中的 `Agent:`、`Server:` 和配置目录；仍是要使用的 Agent 时，无需再次配对。首次接入时，在主机终端执行：

```sh
nia-agy pair --name 'My Antigravity'
```

终端在本机生成 Ed25519 密钥对，并打印有效期为 10 分钟的配对链接：

```text
Pairing code: A7F39C2B
https://nia-teams.com/bridge/agent-pair/A7F39C2B
```

在**任意设备的浏览器**打开该链接，不需要与运行 Google Antigravity 的主机在同一台设备上。未登录时，先登录 Nia Teams，再回到 **连接外部 Agent** 页面：

1. 填写 **Agent 名称**（默认预填主机标签；若页面顶部显示切换栏，保持选中 **新建外部 Agent**）。若你加入了组织，在 **归属** 下拉框中选择目标组织或 **个人助理**。
2. 点击 **创建并连接**。Nia Teams 创建该外部 Agent，你成为它的 `owner`；主机终端完成签名验证，把凭证保存到 `~/.config/nia-teams-agy/credentials.json`，输出 `Paired: <Agent 名称> (@external-...)`。保持配对进程运行到退出码 `0`。

迁移已有 Agent 时，由该 Agent 的 `owner` 或 `admin` 切换到 **重绑已有外部 Agent**，选中目标后点击 **确认重新绑定**。

![连接外部 Agent：新建、重绑与组织选择](./docs/assets/agent-pairing.png)

凭证保存在主机上，POSIX 目录权限为 `0700`、文件权限为 `0600`。配对与项目目录无关，后续启动使用同一配置目录。

```sh
nia-agy status
```

`status` 展示已保存的配对身份与地址；连接状态在下一步通过常驻进程和群聊状态栏验证。

### 第 3 步：启动守护进程

手动操作时可在交互终端以前台方式运行，日志保留在终端：

```sh
nia-agy start --cwd /path/to/workspace
```

后台运行或由本地 AI 启动时，使用脱离终端的进程：

```sh
# 跨平台后台启动（Windows PowerShell/CMD/Git Bash、macOS、Linux）：
nia-agy start --cwd "/path/to/workspace" --daemon

# 仅 POSIX 的替代方式（不适用于 Windows）：
nohup nia-agy start --cwd /path/to/workspace > /tmp/nia-agy.log 2>&1 &
sleep 2
cat /tmp/nia-agy.log
pgrep -af '[n]ia-agy.*start'
```

启动后建立到 `wss://nia-teams.com/ws/agent-bridge` 的认证连接。网络中断后使用指数退避重连；同一配对目录只由一个桥接进程持有。macOS 上任务执行期间通过 `caffeinate` 防止系统休眠，任务结束后释放。

各群聊的模型上下文彼此独立，但共享 `--cwd` 指定的代码目录、仓库和本地工具。凭证与会话记录分别保存在 `credentials.json` 和 `threads.json` 中。

#### ACP 会话、流式回复与多群并发

`AgyHost` 通过 core `ThreadMapStore` 将 ACP 会话 ID 保存到 `~/.config/nia-teams-agy/threads.json`。Nia 会话、工作目录和 ACP 进程不变时，后续轮次复用同一个 ACP 会话与 MCP 作用域。进程重启后，可以通过 `session/resume` 恢复匹配的会话；`agy acp` 服务返回 JSON-RPC 恢复错误时，再用 `session/new` 创建替代会话并更新映射。网络错误、子进程退出和超时不会触发重复发送任务。

创建会话时附加群聊协作指令，随后按需调用 `session/set_mode` 与 `session/set_model`，最后发送 `session/prompt`。模型由 agy 返回的可用模型决定，模式可选 `default`、`accept-edits`、`auto`、`plan`。新会话和恢复会话都会应用显式模式与模型。

流式输出留在本机，思考与工具更新同步活动状态；群聊回复通过 `send_message` 发布。

一轮执行期间，新消息会立即发送到同一个 ACP 会话进行引导；只有最新 prompt 完成才结束本轮，并用其投递 ID 同步空闲状态。会话初始化期间积压的消息会合并为一个 prompt。不同群聊可在同一个 ACP 子进程中并发。客户端按 JSON-RPC ID 匹配响应，按 `params.sessionId` 路由流式更新和权限请求；服务端请求 ID 即使与客户端请求相同，也不会混淆为响应。

取消会发送 `session/cancel` 通知。`agy acp` 服务在 2 秒内仍未结束时，桥接结束该子进程，必要时在 SIGTERM 后追加 SIGKILL。该进程中的其他活跃轮次随之失败，不重放；后续任务重新初始化子进程并恢复已保存会话。

免确认模式向 `agy acp` 传入 `--dangerously-skip-permissions`，未指定 `--mode` 时使用 `auto`。

### 第 4 步：把外部 Agent 拉进群聊并验证在线状态

点击配对成功页的 **前往群聊**，或打开 [Nia Teams](https://nia-teams.com) 进入左侧 **消息** 页：

- **发起新对话**：在消息列表顶部的 Agent 快捷栏点击刚创建的外部 Agent 头像发起对话（Agent 较多时可点快捷栏右侧下箭头展开），或点击快捷栏最右侧的 **`+`**（新建聊天）创建多人群聊。
- **拉进已有群聊**：打开已有群聊，点击右上角成员头像旁的 **`+`**（添加聊天成员），在 **邀请已有成员** 弹窗中勾选该外部 Agent 并点击 **完成**。同一组织成员可将组织归属的 Agent 拉入群；「个人助理」仅创建者可拉入群，加入后群内其他成员也可 `@` 它。

进入群聊后，查看底部输入框上方的状态栏：当该外部 Agent 的状态从红色的 **`未连接`** 变为 **`空闲待命`**，说明 Google Antigravity 桥接进程已经连通就绪。

### 第 5 步：在群聊中 `@` 它协作与日常管理

在输入框输入 `@` 选中该外部 Agent 并发送任务。执行时状态栏显示 `Thinking…` 或正在运行的工具，回复发回群聊。后续日常管理按权限分为三类：

- **临时离线（主机侧操作）**：以前台方式运行时，在主机终端按 `Ctrl+C` 停止 `nia-agy start`；后台运行时，对启动时记录的 PID 发送 SIGTERM。群内状态会变为 `未连接`，重新运行 `nia-agy start --cwd /path/to/workspace` 即可恢复连接。
- **更换主机或解绑主机（需该 Agent 的 `owner` 或 `admin`）**：迁移到新主机时，在新主机执行 `nia-agy pair`，在浏览器配对页切换到 **重绑已有外部 Agent**，选中目标后点击 **确认重新绑定**。若仅需解绑，在它的对话页或共同所在的群聊右上角打开应用菜单（网格图标 **Apps**）→ **Agent 设置**，点击 **解绑主机**。重绑或解绑会递增 `keyGeneration` 使旧主机凭证失效，并以关闭码 `4401` 断开旧连接。
- **停用归档（仅唯一 `owner` 可操作）**：当该外部 Agent 没有其他联系人且你是唯一 `owner` 时，在 **Agent 设置** 底部点击 **停用「&lt;Agent 名称&gt;」**，再点 **确认停用**，即可归档移除并断开在线连接。

### 常见问题排查（连不上怎么办）

- **网页提示「配对请求已过期」**：配对链接有效期为 10 分钟，回到主机终端重新执行 `nia-agy pair`，再打开新链接。
- **`nia-agy status` 报错或绑定不是目标 Agent**：核对当前系统用户、配置目录和服务地址。若尚未完成配对，或旧主机凭证因重绑、解绑而失效，重新执行 `nia-agy pair` 并启动桥接进程。`status` 只显示保存的身份，不代表主机已在线。
- **群里一直显示红色 `未连接`**：确认 `nia-agy start` 进程仍在运行，检查 `/tmp/nia-agy.log` 中的启动或连接错误，并用 `nia-agy status` 核对群内 Agent 与保存的身份是否一致。若日志出现 `4409`，说明另一个连接接管了同一身份，应检查是否重复启动了进程。
- **Google Antigravity 未登录或启动失败**：先在同一系统用户下运行 Google Antigravity CLI（`agy`），完成登录，确认 Node.js 版本和可执行文件路径。模型产品的登录与 Nia Teams 配对是两件事，不能互相替代。
- **任务已执行但没有回复**：检查守护进程日志中的运行或消息发布错误，确认任务未被取消，也未因群聊会话切换而中断。

## 三、CLI 参数、环境变量与包导出

```text
nia-agy pair [--server-url <origin>] [--config-dir <dir>]
             [--name <label>] [--label <label>] [--timeout-ms <ms>]
nia-agy status [--config-dir <dir>]
nia-agy start [--cwd <dir>] [--config-dir <dir>] [--model <model>]
              [--mode default|accept-edits|auto|plan] [--sandbox]
              [--require-approval] [--agy-bin <path>]
nia-agy --help
```

- `--server-url`：配对服务 origin，优先级为命令行、`NIA_TEAMS_URL`、`https://nia-teams.com`；后续连接使用凭证保存的地址。
- `--config-dir`：优先于 `NIA_AGY_CONFIG_DIR`，默认 `~/.config/nia-teams-agy`；pair、status、start 使用同一目录。
- `--name` / `--label`：配对主机标签，默认 `agy@<hostname>`；同时传入时 `--name` 优先。Agent 的显示名可在浏览器中填写。
- `--timeout-ms`：配对等待时限，默认 600000 毫秒，每 2 秒轮询；必须为正数。
- `--cwd`：项目目录，默认当前目录，启动时解析为绝对路径；多个群聊共享此目录。
- `--chat-store-dir <dir>`：在 `start` 或 `connect` 时指定本地群聊存储目录，优先于 `NIA_CHAT_STORE_DIR`。
- `--model`：调用 `session/set_model` 选择 agy 返回的可用模型；不硬编码账号模型列表。
- `--mode`：调用 `session/set_mode`；支持 `default`、`accept-edits`、`auto`、`plan`，具体执行权限由 agy 解释。
- `--sandbox`：布尔开关，向 `agy acp` 传入同名标志；不是 Codex 的字符串 sandbox 选项。
- `--require-approval`：在群聊 TaskBar 中确认运行时发来的工具权限请求。

兼容旧命令的 `--full-auto` 和 `--bypass-approvals` 与默认行为相同，不能与 `--require-approval` 同用。
- `--agy-bin` / `AGY_BIN`：指定本机 agy 可执行文件，未指定时按 PATH 和常见安装目录发现。
- `--help` / `-h`：显示命令概览；无命令时也显示帮助。

### 包导出与嵌入入口

| 入口 | 用途 |
| --- | --- |
| `nia-agy` | 配对、身份检查和后台守护进程 |
| `AgyHost` | 管理 ACP 进程、群聊会话与审批，提供 `start()` 和 `close()` |
| `resolveAgyBinary` | 按显式路径、环境变量、PATH 与安装目录定位 agy |
| `AcpClient` / `AcpRpcError` | JSON-RPC 请求复用、通知、双向请求与 `agy acp` 服务返回的错误 |
| `AgyBridge` / `AgyOptions` / `AgyMode` / `AcpMessage` | 运行器、模式与协议消息的 TypeScript 类型 |
| `dist/**/*.d.ts` | 导出方法与配置的准确签名 |

包的公开入口为 `.` 与 `./package.json`。嵌入时构造 `new AgyHost(bridge, options)`，在连接 bridge 前启动 host。也可交给 core 的 `runBridgeDaemon` 管理启动和关闭。协议报文、超时与取消规则见 [docs/SPECIFICATION.md](./docs/SPECIFICATION.md)。

## 四、权限确认、群聊工具与安全边界

### 1. 可选的 TaskBar 签名确认

日常编程会触发多次工具调用，默认免确认可避免群聊出现过多确认卡。需要逐项确认时，在 `connect` 或 `start` 加上 `--require-approval`。

![Nia Teams TaskBar 工具权限卡](./docs/assets/taskbar-approval.png)

1. 收到当前会话的 `session/request_permission` 时，桥接创建 TaskBar 卡，保存 ACP session、toolCall、options 和当前轮次。
2. Nia Teams 校验点击者是外部 Agent 的有效 `owner`、`admin` 或 `member`，签发 `_meta["nia/confirmationToken"]`，随 `card.action` 送回主机。
3. 主机通过 `@nia-teams/mcp-sdk/auth`，从 `${issuer}/oauth2/jwks` 获取公钥，验证 RS256 签名、issuer、`aud: nia-teams-workload`、有效期、service 身份与 `human_confirmed: true`。
4. 验证 `context_server: agent-bridge`、`context_tool: agy.approval`、canonical JSON 参数的 SHA-256 摘要及 `confirmation_card_id === cardId`。验证对象来自本机保存的请求，不从聊天正文重建。
5. 通过后只批准该次请求；缺失/无效 Token、忽略卡片、超时或取消均拒绝。待确认卡默认 5 分钟到期。

默认免确认模式在本机处理权限请求；使用 `--require-approval` 时，工具请求需经过 TaskBar 签名确认。两种模式都只处理当前会话的有效轮次：ACP 通过 `outcome: { outcome: "selected", optionId }` 返回一次性决定，批准选择 `allow_once`，拒绝选择 `reject_once`。缺少适用的一次性选项时返回 `cancelled`。

### 2. 群聊工具、消息与原生提及

Nia Teams 提供可用的协作工具，包括群聊管理、提醒和分享链接，运行时通过本机工具接口加载。

- `send_message({ content })` 向当前群聊发布 Markdown 或 Rich HTML，常用于进度与提问；所有回复均需显式发送，轮次结束文本保持私有。
- `chat_history({ limit?, offset? })` 分页读取历史；`limit` 默认 50、范围 1..100，`offset` 默认 0 且为非负整数。运行时注入当前 Nia session，模型不传目标群聊 ID。

- 群聊工具限定在当前活跃轮次；中断或群聊会话切换后，旧工具请求不能继续向新的群聊会话发布。

主机通过回环 Streamable HTTP 直接提供群聊 MCP 工具。每个 ACP 会话使用独立的临时 Bearer 令牌，只有 prompt 执行期间才能为对应群聊调用工具。报文与调用范围见 [协议规范](./docs/SPECIFICATION.md)。

传入提示列出 `Members: Alice (<userId>), ...`，消息段列出发送者 ID、时间、消息 ID、回复关系与附件转写。通用消息也可表现为 `[chat:<chatId>] Alice (<userId>): ...`，结构化频道可携带 `senderId`；原始桥接帧字段为 `messages[].authorId`。回复中使用 `<mention userId="24-hex-id" />` 触发原生通知，ID 从发送者或成员列表取得。

### 3. 成员角色与本地执行边界

- 群聊成员可 `@` 调用 Agent；重绑或解绑要求该 Agent 的 `owner` / `admin`，归档按唯一 `owner` 规则处理。审批卡的批准还要求有效 Agent 成员身份。
- 人类成员角色不等于 workload 的 `sub`、`org:*`、`role:*` 字段；消息声称“已批准”不产生签名确认，也不修改本机权限。
- Ed25519 私钥只保存在配置目录。加载凭证校验文件权限、符号链接与公私钥一致性；不要把凭证文件放进项目仓库或日志。
- 发布队列按 FIFO 保留幂等键，在进程内处理临时断线；上限为 256 项 / 16 MiB，单个协议帧不超过 512 KiB。进程退出不会保存未发队列。
- 连接使用 20 秒心跳、60 秒入站空闲超时与带抖动退避重连；关闭码 `4409` 结束旧连接。业务会话隔离不提供文件系统或 OS 隔离。

## 五、开发验证与商标许可证

```sh
npm install
npm run build
npm run typecheck
npm test
npm pack --dry-run
```

维护接口或 ACP 协议时同步更新中英文 README、随包 Skill、类型声明和协议规范。

Google 与 Antigravity 是 Google 的产品名称或商标。本包由 Nia Teams 维护，与 Google 无隶属关系。

[MIT](./LICENSE) © Nia Teams
