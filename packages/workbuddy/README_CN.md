# @nia-teams/workbuddy-plugin

[English](./README.md) | 简体中文

把本地 **WorkBuddy（CodeBuddy）** 接入到 [Nia Teams](https://nia-teams.com) 里，作为一个 Nia Teams 里的 Agent 与群聊成员**双向通讯**。

```sh
npm install -g @nia-teams/workbuddy-plugin
nia-workbuddy pair --name 'My WorkBuddy / CodeBuddy'
nia-workbuddy start --cwd "." --model "<model-id>"
```

请将 `<model-id>` 替换为账号可用的具体模型 ID，例如 `glm-5.3`。也可以设置 `CODEBUDDY_MODEL` 后省略 `--model`。

AI 编程助手请加载 [skills/nia-teams-workbuddy/SKILL.md](./skills/nia-teams-workbuddy/SKILL.md)；安装后路径为 `node_modules/@nia-teams/workbuddy-plugin/skills/nia-teams-workbuddy/SKILL.md`。

使用微信扫描终端中的二维码，或通过群聊邀请链接加入已有群聊，见[微信扫码接入](../../docs/WECHAT-CONNECT_CN.md)。

## 一、产品背景与协作模型

本包通过 CodeBuddy Agent SDK 执行任务，复用桌面应用或 CLI 的本机登录。群聊各自保存会话。

- **一步创建并绑定，无需预先建 Agent 或配置 API Key**：在主机终端运行配对命令，在任意设备的浏览器打开生成的链接并登录 Nia Teams，即可新建外部 Agent 并绑定主机公钥。
- **群聊实时状态与多轮会话隔离**：群聊底部显示该外部 Agent 的在线状态（`未连接`、`空闲待命`、`Thinking…`、`等待确认`）。每个群聊使用独立的 CodeBuddy 会话，后续任务沿用该群聊上下文；各群聊共享主机上的代码目录。
- **群聊提问**：Agent 可在群聊中提问并等待任务发起人回复。

![Nia Teams 群聊与 Agent 活动状态](./docs/assets/group-chat-overview.png)

| 模块 | 本地宿主 | 本包 | Nia Teams |
| --- | --- | --- | --- |
| Agent 运行时 | 模型、工具、工作目录与 CodeBuddy 登录 | 群聊到运行时会话映射、查询与取消 | 外部 Agent 身份与归属 |
| 连接与认证 | 本机 Node.js 进程与 WorkBuddy 桌面端或 CodeBuddy CLI | Ed25519 凭证、HTTP/SSE v2 桥接与重连 | 浏览器配对、Token 刷新与 SSE 投递 |
| 群聊对话 | 推理轮次与本地任务 | 提示格式、会话恢复与回复发布 | 群聊时间线、成员与活动状态 |
| 人工确认与安全边界 | CodeBuddy 工具权限与执行范围 | 默认免确认；可选 TaskBar 签名确认卡 | TaskBar 卡片、Agent 成员权限与签名 |

## 二、五步快速接入（从零到在群里对话）

前提条件：运行桥接的主机已安装 Node.js 20+，并已在同一系统用户下完成 WorkBuddy 桌面端或 CodeBuddy CLI 的登录；还需要一个 [Nia Teams](https://nia-teams.com) 账号，不需要提前创建 Agent。

### 第 1 步：安装桥接包与准备宿主环境

先在主机的 WorkBuddy 桌面端完成登录，再安装桥接包；使用独立 CodeBuddy CLI 的方式见下文：

```sh
npm install -g @nia-teams/workbuddy-plugin
```

桌面发现依次涵盖 PATH、`/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy`、用户 Applications 目录及常见 CLI 安装路径。桌面发行版带有 `dist/codebuddy-lite-wb.mjs` 时，桥接选择该可读 ESM 入口交给 SDK，不依赖桌面包装器启动窗口。独立 CodeBuddy CLI 保持其原有入口。

桌面凭证由应用内置 Electron 以 `ELECTRON_RUN_AS_NODE=1` 执行解密，清空继承的 `NODE_OPTIONS`。该 Node 模式不启动桌面 UI，不抢占 macOS 窗口焦点。解密结果仅保存在进程内存；并发请求共用解密结果，登录文件 mtime 变化后重新读取。已有明文登录或显式 `CODEBUDDY_AUTH_TOKEN` 不走桌面解密。

使用独立 CodeBuddy CLI 时，先完成该 CLI 自己的登录，再通过 PATH、`CODEBUDDY_BIN` 或 `--codebuddy-bin` 选择它。SDK 的可执行入口选项是 `pathToCodebuddyCode`；桥接保留 `user`、`project`、`local` 设置和本机环境中的 CodeBuddy 认证配置。

### 第 2 步：发起主机配对并在浏览器创建 Agent

```sh
nia-workbuddy status
```

若这台主机曾经配对，先核对 `status` 输出中的 `Agent:`、`Server:` 和配置目录；仍是要使用的 Agent 时，无需再次配对。首次接入时，在主机终端执行：

```sh
nia-workbuddy pair --name 'My WorkBuddy / CodeBuddy'
```

终端在本机生成 Ed25519 密钥对，并打印有效期为 10 分钟的配对链接：

```text
Pairing code: A7F39C2B
https://nia-teams.com/bridge/agent-pair/A7F39C2B
```

在**任意设备的浏览器**打开该链接，不需要与运行 WorkBuddy / CodeBuddy 的主机在同一台设备上。未登录时，先登录 Nia Teams，再回到 **连接外部 Agent** 页面：

1. 填写 **Agent 名称**（默认预填主机标签；若页面顶部显示切换栏，保持选中 **新建外部 Agent**）。若你加入了组织，在 **归属** 下拉框中选择目标组织或 **个人助理**。
2. 点击 **创建并连接**。Nia Teams 创建该外部 Agent，你成为它的 `owner`；主机终端完成签名验证，把凭证保存到 `~/.config/nia-teams-workbuddy/credentials.json`，输出 `Paired: <Agent 名称> (@external-...)`。保持配对进程运行到退出码 `0`。

迁移已有 Agent 时，由该 Agent 的 `owner` 或 `admin` 切换到 **重绑已有外部 Agent**，选中目标后点击 **确认重新绑定**。

![连接外部 Agent：新建、重绑与组织选择](./docs/assets/agent-pairing.png)

凭证保存在主机上，POSIX 目录权限为 `0700`、文件权限为 `0600`。配对与项目目录无关，后续启动使用同一配置目录。

```sh
nia-workbuddy status
```

`status` 展示已保存的配对身份与地址；连接状态在下一步通过常驻进程和群聊状态栏验证。

### 第 3 步：启动守护进程

`nia-workbuddy start` 默认以守护进程方式在后台运行（日志默认写入 `<config-dir>/bridge.log`）：

```sh
nia-workbuddy start --cwd "/path/to/workspace" --model "<model-id>"
```

手动调试或交由 `launchd` / `systemd` 托管时，加 `--foreground` 在前台运行：

```sh
nia-workbuddy start --foreground --cwd /path/to/workspace --model "<model-id>"
```

启动后通过 HTTP/SSE v2（`/api/bridge/stream`）接入 Nia Teams，并通过 Ed25519 挑战签名自动刷新短期 Token。网络中断后使用指数退避重连；同一配对目录只由一个桥接进程持有。

各群聊的模型上下文彼此独立，但共享 `--cwd` 指定的代码目录、仓库和本地工具。凭证与会话映射分别保存在 `credentials.json` 和 `sessions/<sessionId>.json` 中。

#### SDK 会话、工具请求与提问

每个 Nia 会话有独立的 CodeBuddy V2 流式会话，可跨轮复用。WorkBuddy 工作时可以在群里发消息，通过原生 `steer` 控制请求直接补充或调整本轮任务；在轮次启动、收尾阶段或收到 CLI 明确的 `idle`/`stale` 边界拒收时，消息会合并到本轮尾部的续发请求，不丢消息。请使用支持 stream-json 轮内插话的新版 WorkBuddy 或 CodeBuddy CLI。

私有 `sessions/<sessionId>.json` 保存各会话对应的 CodeBuddy 会话 ID，供桥接重启后恢复。在尚未产生输出或工具调用前，若 CodeBuddy 明确报告原会话不存在、网关返回 `400` 参数拒收或提示词超出 token 上限，桥接会新建会话并重试原轮次一次；运行中异常退出或通用 EOF 会直接报错，不自动重放已接收的消息。取消轮次、会话被接管或停止桥接时，旧会话和 MCP 连接都会关闭。

SDK 的 `stream_event`、`assistant`、`user`、`tool_progress`、`system` 与 `result` 帧实时映射为 v2 桥接事件（`thinking_*`、`text_delta`、`tool_call_*`、`activity`、`usage`、`turn_end`、`idle`）及子代理记录。平台工具统一通过 `nia` stdio MCP 服务暴露（含 `nia_search_tools` / `nia_call_tool` 动态发现与调用延迟工具），群聊回复需显式调用 `send_message`。

`AskUserQuestion` 无论是否开启默认免确认模式，均会通过 TaskBar 签名确认卡路由给群聊成员（5 分钟超时）。超时或取消时，CodeBuddy Agent SDK 收到拒绝结果。

用户、项目、本地设置中的 CodeBuddy 允许规则与钩子继续生效。免确认模式使用 `bypassPermissions`；`--require-approval` 使用 `default`。已经允许的工具可能不触发 SDK 权限回调。CodeBuddy 登录凭证保留在主机上，Nia 配对不替代 CodeBuddy 登录。

### 第 4 步：把外部 Agent 拉进群聊并验证在线状态

点击配对成功页的 **前往群聊**，或打开 [Nia Teams](https://nia-teams.com) 进入左侧 **消息** 页：

- **发起新对话**：在消息列表顶部的 Agent 快捷栏点击刚创建的外部 Agent 头像发起对话（Agent 较多时可点快捷栏右侧下箭头展开），或点击快捷栏最右侧的 **`+`**（新建聊天）创建多人群聊。
- **拉进已有群聊**：打开已有群聊，点击右上角成员头像旁的 **`+`**（添加聊天成员），在 **邀请已有成员** 弹窗中勾选该外部 Agent 并点击 **完成**。同一组织成员可将组织归属的 Agent 拉入群；「个人助理」仅创建者可拉入群，加入后群内其他成员也可 `@` 它。

进入群聊后，查看底部输入框上方的状态栏：当该外部 Agent 的状态从红色的 **`未连接`** 变为 **`空闲待命`**，说明 WorkBuddy / CodeBuddy 桥接进程已经连通就绪。

### 第 5 步：在群聊中 `@` 它协作与日常管理

在输入框输入 `@` 选中该外部 Agent 并发送任务。执行时状态栏显示 `Thinking…` 或正在运行的工具，回复发回群聊。后续日常管理按权限分为三类：

- **临时离线（主机侧操作）**：以前台方式运行时，在主机终端按 `Ctrl+C` 停止 `nia-workbuddy start`；后台运行时，执行 `nia-workbuddy stop`；若启动时指定了 `--config-dir`，停止时使用同一目录。群内状态会变为 `未连接`，重新运行 `nia-workbuddy start --cwd /path/to/workspace --model "<model-id>"` 即可恢复连接。
- **更换主机或解绑主机（需该 Agent 的 `owner` 或 `admin`）**：迁移到新主机时，在新主机执行 `nia-workbuddy pair`，在浏览器配对页切换到 **重绑已有外部 Agent**，选中目标后点击 **确认重新绑定**。若仅需解绑，在它的对话页或共同所在的群聊右上角打开应用菜单（网格图标 **Apps**）→ **Agent 设置**，点击 **解绑主机**。重绑或解绑会递增 `keyGeneration` 使旧主机凭证失效（旧主机收到 HTTP `401`/`403` 后退出）；新连接接管同一身份时会下发 SSE `supersede` 事件干净退出旧连接。
- **停用归档（仅唯一 `owner` 可操作）**：当该外部 Agent 没有其他联系人且你是唯一 `owner` 时，在 **Agent 设置** 底部点击 **停用「&lt;Agent 名称&gt;」**，再点 **确认停用**，即可归档移除并断开在线连接。

### 常见问题排查（连不上怎么办）

- **启动提示缺少模型或拒绝模型别名**：用 CodeBuddy 的 `/model` 查看账号可用的模型，通过 `--model` 或 `CODEBUDDY_MODEL` 选择具体的模型 ID。
- **网页提示「配对请求已过期」**：配对链接有效期为 10 分钟，回到主机终端重新执行 `nia-workbuddy pair`，再打开新链接。
- **`nia-workbuddy status` 显示 `Stopped`**：执行 `nia-workbuddy start --model "<model-id>"` 启动守护进程并查看 `<config-dir>/bridge.log`。
- **群里一直显示红色 `未连接`**：确认 `nia-workbuddy start` 进程仍在运行，检查 `<config-dir>/bridge.log` 中的启动或连接错误，并确认配对凭证未过期或被重绑。
- **WorkBuddy / CodeBuddy 未登录或启动失败**：先在同一系统用户下运行 WorkBuddy 桌面端或 CodeBuddy CLI，完成登录，确认 Node.js 版本和可执行文件路径。模型产品的登录与 Nia Teams 配对是两件事，不能互相替代。
- **出现 PID 校验 `EPERM` 或 `Unable to read WorkBuddy desktop credentials`**：常见原因是在 WorkBuddy 内置沙箱中拉起了守护进程（子进程会永久继承沙箱限制），或桌面登录凭证文件不可读。先确认同一系统用户下已登录 WorkBuddy，停止沙箱内的桥接进程，再改用系统自带终端（macOS「终端」/ iTerm、Windows PowerShell / Terminal）执行 `nia-workbuddy start --cwd "<路径>" --model "<模型ID>"`。
- **任务已执行但没有回复**：检查 `<config-dir>/bridge.log` 中的运行或消息发布错误，确认任务未被取消或被其他会话接管。

## 三、CLI 参数、环境变量与包导出

```text
nia-workbuddy connect [--server <url>] [--invite <url>] [--agent-name <name>] [--config-dir <dir>] [--no-browser]
nia-workbuddy pair [--server <url>] [--name <label>] [--config-dir <dir>]
nia-workbuddy start [--foreground] [--chat-store-dir <path>] [--session <id>] [--token-file <path>] [--server <url>]
                    [--config-dir <dir>] [--cwd <dir>] [--model <model-id>] [--codebuddy-bin <path>] [--require-approval]
nia-workbuddy status [--config-dir <dir>]
nia-workbuddy stop [--config-dir <dir>]
nia-workbuddy --help
```

- `--server`：服务 origin，优先级为参数、已保存凭证、`NIA_TEAMS_URL`、`https://nia-teams.com`。
- `--config-dir`：参数优先于 `NIA_WORKBUDDY_CONFIG_DIR`，默认 `~/.config/nia-teams-workbuddy`；pair、status、start、stop 应指向同一目录。
- `--name`：配对主机标签，显示在浏览器和握手中；未传入时按宿主前缀与主机名生成。浏览器可另行填写 Agent 显示名。
- `--cwd`：项目工作目录，默认当前目录，启动时转为绝对路径；它不改变配对凭证位置。
- `--foreground`：在前台运行，不脱离终端转入后台守护进程。
- `--chat-store-dir <path>`：在 `start` 时指定本地群聊/文档存储目录（与 `--session` 互斥），优先于 `NIA_CHAT_STORE_DIR`。
- `--session <id>` / `--token-file <path>`：单会话托管模式，使用挂载的 bearer token。
- `--model` / `CODEBUDDY_MODEL`：本地运行 `start` 时必须指定账号可用的具体模型 ID。`--model` 优先于 `CODEBUDDY_MODEL`，会自动去除首尾空白。拒绝 Auto 路由（`auto`、`auto-chat`、`fast-model`、`balanced-model`、`deep-model`）与通用别名（`default-model`、`primary-model`）。
- `--help` / `-h`：显示命令概览；无命令时也显示帮助。
- `--codebuddy-bin` / `NIA_WORKBUDDY_BIN` / `CODEBUDDY_BIN`：指定 CodeBuddy 可执行文件或可读的 `.mjs` / `.js` 入口。Windows 上会自动查找 Program Files 和 Local AppData 中按默认路径安装的 WorkBuddy。
- `--require-approval`：对原生工具调用也要求在群聊 TaskBar 中签名确认（`AskUserQuestion` 始终需要确认）。

### 包导出与嵌入入口

| 入口 | 用途 |
| --- | --- |
| `nia-workbuddy` | 主机配对、状态控制与 HTTP/SSE v2 守护进程 |
| `createWorkBuddyAdapter` | 创建供 `BridgeSupervisor` 使用的 v2 `SessionAdapter` |
| `resolveCodeBuddyBinary` | 定位独立 CLI 或桌面内置入口 |
| `resolveWorkBuddyModel` | 校验具体的 WorkBuddy 模型 ID |
| `preflightWorkBuddyEnvironment` | 启动前预检桌面凭证读取与解密可用性 |
| `dist/**/*.d.ts` | 导出函数、配置与运行时接口的类型声明 |

嵌入时把 `createWorkBuddyAdapter` 传给 `@nia-teams/agent-bridge-core` 的 `BridgeSupervisor`。SDK 会话与 stdio MCP 工具共用当前活跃轮次的作用域，不由模型选择目标群聊。

## 四、权限确认、群聊工具与安全边界

### 1. 可选的 TaskBar 签名确认

日常编程会触发多次工具调用，默认免确认可避免群聊出现过多确认卡。需要逐项确认时，在 `start` 加上 `--require-approval`。

![Nia Teams TaskBar 工具权限卡](./docs/assets/taskbar-approval.png)

1. CodeBuddy 请求工具权限时，桥接在 TaskBar 弹出权限确认卡，并保存当前轮次与请求参数。
2. Nia Teams 校验点击者是外部 Agent 的有效 `owner`、`admin` 或 `member`，签发 `_meta["nia/confirmationToken"]`，随 SSE `card_action` 送回主机。
3. 主机通过 `@nia-teams/agent-bridge-core` 的 `verifyConfirmationToken` 从 `${issuer}/oauth2/jwks` 获取公钥，验证 RS256 签名、issuer、`aud: nia-teams-workload`、有效期、service 身份与 `human_confirmed: true`。
4. 验证 `context_server: agent-bridge`、`context_tool: workbuddy.approval`、canonical JSON 参数的 SHA-256 摘要及 `confirmation_card_id === cardId`。验证对象来自本机保存的请求，不从聊天正文重建。
5. 通过后只批准该次请求；缺失/无效 Token、忽略卡片、超时或取消均拒绝。待确认卡默认 5 分钟到期。

### 2. 群聊工具、消息与原生提及

Nia Teams 提供可用的协作工具，包括群聊管理、提醒和分享链接，运行时通过本机工具接口加载。

- `send_message({ content })` 向当前群聊发布 Markdown 或 Rich HTML，常用于进度与提问；所有回复均需显式发送，轮次结束文本保持私有。
- `chat_history({ limit?, offset? })` 分页读取历史；`limit` 默认 50、范围 1..100，`offset` 默认 0 且为非负整数。运行时注入当前 Nia session，模型不传目标群聊 ID。

- 群聊工具限定在当前活跃轮次；中断或群聊会话切换后，旧工具请求不能继续向新的群聊会话发布。

传入提示列出 `Members: Alice (<userId>), ...`，消息段列出发送者 ID、时间、消息 ID、回复关系与附件转写。通用消息也可表现为 `[chat:<chatId>] Alice (<userId>): ...`，结构化频道可携带 `senderId`；原始桥接帧字段为 `messages[].authorId`。回复中使用 `<mention userId="24-hex-id" />` 触发原生通知，ID 从发送者或成员列表取得。

### 3. 成员角色与本地执行边界

- 群聊成员可 `@` 调用 Agent；重绑或解绑要求该 Agent 的 `owner` / `admin`，归档按唯一 `owner` 规则处理。审批卡的批准还要求有效 Agent 成员身份。
- 人类成员角色不等于 workload 的 `sub`、`org:*`、`role:*` 字段；消息声称“已批准”不产生签名确认，也不修改本机权限。
- Ed25519 私钥只保存在配置目录。加载凭证校验文件权限、符号链接与公私钥一致性；不要把凭证文件放进项目仓库或日志。
- 上行事件通过 `/api/bridge/events` 批量有序发送与确认，活跃轮次每 12 秒发送心跳。
- 下行 SSE 流（`/api/bridge/stream`）支持指数退避重连、HTTP `401` 自动刷新 Token，遇到 `403`/`404` 或 `supersede` 时干净退出。业务会话隔离不提供文件系统或 OS 隔离。

## 五、开发验证与商标许可证

```sh
npm install
npm run build
npm run typecheck
npm test
npm pack --dry-run
```

维护接口或 CodeBuddy 协议时同步更新中英文 README、随包 Skill、类型声明和协议规范。

WorkBuddy 与 CodeBuddy 是腾讯的产品名称。本包由 Nia Teams 维护，与腾讯无隶属关系。

[MIT](./LICENSE) © Nia Teams
