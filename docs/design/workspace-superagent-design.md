# dsh-workspace-superagent 设计方案

**版本 0.1 · 2026-12-19 · 基于需求说明 V2.1**

本文是需求 V2.1 的技术方案（调研文档方案）：把「每个启用的 Workspace 一名常驻研发助手」落成 DSH 的 Host 插件。IM 首版以**钉钉**为目标平台，但消息收发按**多 IM 适配层**设计，飞书、企业微信作为后续适配器接入。

依据文档：

- `docs/research/dsh-host-capabilities.md`（DSH 0.3.0-rc.1 宿主能力，下称**宿主调研**）
- `docs/research/dingtalk-im-capabilities.md`（钉钉 / 飞书 / 企业微信能力对比，下称**钉钉调研**）
- 需求 `dsh-workspace-superagent-requirements-v2.1.md`（下称**需求**）

---

## 0. 结论摘要

1. **形态**：一个本地 DSH plugin bundle（`@yakumioto/dsh-workspace-superagent`，源码在 `~/.local/share/dsh-bundles/dsh-workspace-superagent/`），以 Host 插件形式 `apply(ctx)`（配置读自插件自己的 `settings.json`）；不新增常驻进程（IM 长连接在插件内建立，长连接组件跑在 Host 进程里）。
2. **状态按 Workspace 分片**：`WorkspaceSupervisor` 以 `workspaceId` 为键保存绑定、Ticket、Run、目录登记、事件游标。一 Workspace 一 Project，互不共享。
3. **所有插件自建的 Session 共用一条生命周期**：插件只保留 Session 一个概念；每个 IM 对话长期复用一个 Session（恢复其已持久化的 Session），每个 Run 经 `ctx.agents.create` 或恢复创建自己的 Session（持有 `AgentHandle`），注册到唯一的 Session 注册表，投递 prompt，等待 `turn/end`（超时可取消）后 `dispose`（ADR 0016、ADR 0023）。任务触发来源（IM 消息、Issue/PR 事件、review、release、task）只说明这次 Session 做什么：选择提示词（`prompts.im` / `prompts.worker` / `prompts.review` / `prompts.triage` / `prompts.task` / `prompts.release`）与是否绑定 Run，不是会话类型；所有 Session 共用工作区的 `sessionTimeoutMs`（默认 24 小时）。所有临时 Session 在首个 `turn/start` 后加入所属 Workspace 的成员列表（创建时保持非成员）；Run 的 Session 标题统一为 `类型 · 对象 · 摘要 · 短 id`（类型段说明这次 Session 做什么：`问题 · #<N> · <Issue 标题> · <短 id>`、`合并 · #<N> · <PR 标题> · <短 id>`、`评审 · #<N> · <PR 标题> · <短 id>`、`版本 · v<X.Y.Z> · 发布版本 PR · <短 id>`；短 id 为 Run id 的哈希前 4 位；按 80 字节只截断摘要且始终保留短 id）；IM 对话 Session 标题为 `问答 · <最新话题摘要>`，直接更新原 Session 且不含短 id。每个 IM 对话（工作区 × 机器人 × 会话）的绑定持久化在 `im_conversations`（对话 ↔ Session id 与当前话题标题），同一会话内新消息打断当前 turn 并在之后立即处理，历史由 Session 自身保留（ADR 0023、issue #142）；`/new` 解除绑定并开启全新 Session。所有临时 Session 使用完整工具集（2026-12-20 起不再限制工具），IM 不修改代码、只建 Issue 的职责由 `prompts.im` 约束。插件工具（`superagent_*`）按 Agent 注入：不再用 `ctx.tools.register` 注入全局工具列表，而是把 12 个工具放进一个只对「被授予的 Agent」可见的 registry，用 `ctx.tools.include()` 纳入宿主 tools 服务；只有插件驱动的 Session（创建的、恢复的、以及本轮借用的宿主 idle Agent）在运行时被授予这些工具，GUI 用户自建会话永远看不到它们（issue #185）。
4. **Worker 用 `ctx.agents.create` 自建并持有 `AgentHandle`**：这是唯一能拿到 `dispose()` 的路径（宿主调研 §1.4、§9-1）。Runner 用新的 `sessionId` 创建会话，再 `ctx.workingDirectory.set(agent, worktreePath)` 迁移到 worktree——沿用 `sessionController.create({ workspaceId })` 会复用空白会话，不能保证「每 Run 全新 Session」（宿主调研 §1.4）。
5. **「完成」不由空闲推断**：以 `turn/end.reason` + Worker 主动调用的 `superagent_report` 工具返回的结构化摘要为准；未收到报告即进入「待核对」（需求 §3.2、AT-12）。`agent/status idle` 与 `whenIdle()` 不作为业务成功依据（宿主调研 §3.1-3.2）。
6. **IM 抽象**：`ImAdapter` 接口只暴露「入站归一化消息 → 出队回调」「按 replyTarget 发送」「停止」。平台差异（Stream/Webhook、ACK 语义、幂等键、回复上下文、身份字段）全部封装在适配器里；上层只认 `InboundMessage` 的稳定字段（钉钉调研 §8）。
7. **先 ACK 再异步处理**：钉钉 60 s 重试、飞书 3 s 超时、企微 5 s 断连重发 3 次——适配器收到回调立即 ACK，消息进入插件自己的持久队列；队列有积压上限保护。
8. **Bot 绑定是一等实体**：`BotBinding { botId, platform, workspaceId, clientId, clientSecret, enabled }`；一个工作区最多一个 Bot，一 Bot 只能绑一个 Workspace，跨工作区重复绑定被拒绝（需求 §2.3、AT-01）。凭据直接存该应用的 AppKey/AppSecret（钉钉侧一个企业内部应用 ≈ 一个机器人）。IM 访问控制改为授权码（见 §2.3、§4.1 的 Grant）。
9. **Worktree 自管**：不改用 `dsh-experimental-worktree`（默认 `.agents/worktrees`、归档自动回收，与需求 `.worktrees/` 及「保留现场」冲突，宿主调研 §2.3）；插件自己用 `git worktree add` 建目录，用 `workingDirectory.set` 把 Worker 放进去，回收与否由插件依据需求 §6.1 判断。
10. **外部动作带意图账本**：工具执行前经 `tools/pre-execute` 记录意图，执行后经 `tool/result` 与平台查询核对；PR 创建等写操作改由插件专属工具完成，意图—回执—事件三路合并（需求 §4.2、AT-06）。
11. **Git 平台**：GitHub、GitLab 先查能否复用 DSH 的 `ctx.forge`（宿主调研 §6.3：有 GitHub/GitLab，无 Gitea）；Gitea 没有 forge 扩展点，三平台统一由插件自己的 `ForgePort` 适配器（GitHub 走 `gh`/API、GitLab 走 `glab`/API、Gitea 直连 REST API）实现，接口统一。
12. **首版验证顺序**：先做宿主调研 §10 的 E1–E4 四个最小实验（独立目录、可靠信号、权限拦截、IM 入站），通过后再写业务代码；实验通过之前不要假设 `dispose()` 后的会话日志可读或 `tools.restrict` 对已发出请求生效。

---

## 1. 总体架构

### 1.1 组件图

```mermaid
flowchart LR
    IM["IM 平台（钉钉 / 飞书 / 企业微信）"] <-->|长连接或 Webhook| IMAD["ImAdapter 层<br/>（按平台实现）"]
    IMAD -->|InboundMessage 先 ACK 再入队| BUS["WorkspaceSupervisor（按 workspaceId 分片）"]

    GH["GitHub / GitLab / Gitea"] -->|Webhook 或轮询| GW["GitEventGateway"]
    GH <-->|API / gh / glab| FP["ForgePort 适配器"]
    GW --> BUS
    FP --> BUS

    subgraph DSH["DSH Host 进程"]
        BUS --> MA["IM 对话 Session<br/>（每对话一个，按消息恢复，结束 dispose Agent）"]
        BUS --> SCH["RunScheduler<br/>（准入 / 并发 / 去重）"]
        SCH --> RUN["RunRunner"]
        RUN -->|ctx.agents.create + workingDirectory.set| WK["Session<br/>（每 Run 新建，结束 dispose）"]
        BUS --> WT["WorktreeRegistry"]
        BUS --> DB["记录库 superagent.db（SQLite）<br/>（bindings/tickets/runs/events/outbox）"]
        BUS --> TL["插件工具<br/>（issue_create / run_report / pr_create …）"]
    end
    WK --> WT
    WK --> FP
```

### 1.2 职责切分（沿用需求 §2.4）

| 组件 | 负责 | 不负责 |
|---|---|---|
| `ImAdapter`（按平台） | 建连/验签、ACK、归一化入站消息、按 replyTarget 发送、去重键 | 权限判断、路由到 Workspace、业务答复 |
| `WorkspaceSupervisor` | Bot/Workspace 绑定、IM 会话校验、临时 Session 生命周期、状态恢复 | 具体 Model 调用 |
| `GitEventGateway` | Webhook 验签、事件归一化、事件幂等、补查游标 | 决定是否开发 |
| `RunScheduler` | 准入判定、Ticket 状态机、并发与分支锁、Run 创建 | 写代码 |
| `RunRunner` | 创建/释放 Run 的 Session、设置目录、投递初始 prompt、收集信号与结果 | 决定做什么 |
| `WorktreeRegistry` | 建删 worktree、分支登记、回收条件判定 | 合并 PR |
| `ForgePort` | Issue/PR/评论/Review/CI/合并状态读写，意图—回执核对 | 决定是否开 PR |
| Run 的 Session | 本轮按事件与 `AGENTS.md` 自主决定怎么干 | 常驻轮询平台 |
| IM 消息的 Session | 答疑、澄清、查询、建 Issue | 启动开发、追加代码指令、批准操作、合并 |

### 1.3 插件入口与注入

```ts
// src/index.ts（Host 插件）
export const inject = ['webServer', 'sessionController', 'agents', 'workingDirectory', 'tools', 'agentPresets', 'workspaceRegistry']
export const Config = Schema.object({ /* settings.json 的 schema，见 §9 */ })
export function apply(ctx) { ... }   // 不接收 config：安装行不带配置
```

- `webServer` 注册 Git Webhook 路由（`exact` POST）与（可选）IM HTTP 回调兜底路由；钉钉首版走 Stream 长连接，**不需要公网回调地址**（钉钉调研 §0-2、§1.1）。
- 所有插件创建的 Session 都由 `agents` 的 `create` + `dispose` 管理，并共用 `lib/core/session-lifecycle.js` 的创建、投递、等待与销毁流程。
- 全部业务状态落在插件自己的**记录库**（record store）：`<Harness home>/storages/workspace_superagent/superagent.db`，SQLite，18 张表、一条记录一行，不再 inject 宿主的存储服务（宿主调研 §4.3 建议：Ticket/Run/Event/去重游标不塞 Session 日志；ADR 0043）。
- 配置也归插件自己：`<Harness home>/storages/workspace_superagent/settings.json`，由插件原子写（临时文件 + `fsync` + `rename`），保存一律就地生效——不经宿主 configEditor、不重载插件、不打断 Run 与 IM turn，`.volatile()` 与 ADR 0039 一并退场（ADR 0043）。
- `tools` 通过 `ctx.tools.include()` 纳入插件工具 registry（按 Agent 授权，见 §7）；`agentPresets` 用于挂载 Agent 预设，`workspaceRegistry` 用于解析工作区目录与归档会话；git 操作走 `ctx.subprocess`（按需读取，不在 `inject` 里）。
- 资源统一用 `ctx.effect` / `ctx.on` 注册并返回清理。

---

## 2. 多 IM 适配层设计（钉钉优先）

### 2.1 为什么自建而非复用

- DSH 0.3.0-rc.1 安装内没有任何 `dsh-im*` 包；`ctx.im` / `ctx.imConnector` 只出现在文档与 `packages/experimental/im*`，本机未安装（宿主调研 §6.1）。
- 官方 `@deepseek-ai/dsh-dingtalk` / `dsh-feishu` / `dsh-wecom` 是 **CLI 连接器**（`dws` / `lark-cli`），面向 Agent 调命令行，不是按 Workspace 绑定机器人收消息的通道（钉钉调研 §7、宿主调研 §6.1）。
- 结论：自建适配层，但接口形状对齐实验包 `ctx.imConnector` 的概念（bot 记录、平台适配器、启停状态），以后要迁移会容易。

### 2.2 适配器接口

```ts
// src/im/types.ts
export type ImPlatform = 'dingtalk' | 'ilink' | 'feishu' | 'wecom'

export interface ImBotConfig {
  botId: string                  // 插件内 ID（一 Bot 服务一 Workspace）
  platform: ImPlatform
  clientId: string               // AppKey，直接存实际值
  clientSecret: string           // AppSecret，直接存实际值，不进日志/模型上下文
  options?: Record<string, unknown> // 平台私有配置
}

export interface InboundMessage {
  key: string                    // 平台保证重投不变的幂等键（适配器给出）
  platform: ImPlatform
  botId: string
  conversation: { id: string; type: 'dm' | 'group'; title?: string }
  sender: { platformUserId: string; displayName?: string }
  text: string                   // 归一化后的文本（首版仅文本）
  replyTarget: ImReplyTarget     // 不透明 token，由适配器解释（钉钉 sessionWebhook / 平台 API 目标）
  receivedAt: string
}

export type ImReplyTarget = { kind: string; [k: string]: unknown } // 不透明，上层不解析

export interface ImAdapter {
  readonly platform: ImPlatform
  start(bot: ImBotConfig, onInbound: (msg: InboundMessage) => Promise<void> | void): Promise<void>
  stop(botId: string): Promise<void>
  send(bot: ImBotConfig, target: ImReplyTarget, text: string): Promise<{ messageId?: string }>
  status(botId: string): 'stopped' | 'starting' | 'running' | 'failed'
}
```

约束（来自钉钉调研 §8）：

1. **ACK 与处理分离**：`onInbound` 只做「入队 + 立即返回」；适配器在回调返回后立刻回平台 ACK。业务处理由 Supervisor 的异步队列完成。
2. **幂等键由适配器定义**：钉钉用 Stream 帧 `headers.messageId`（不是业务 payload 的 `msgId`）；飞书用 `event_id`；企微字段未找到官方口径，适配器负责在实验里确认并保证重投不变。
3. **replyTarget 不透明**：钉钉 `sessionWebhook` 会过期（`sessionWebhookExpiredTime`），适配器在 `send` 时要检测过期并回退到主动发送 API（群 `robot/groupMessages/send`、单聊 `robot/oToMessages/batchSend`，用 `openConversationId` 或 userId）。上层不关心是 URL 还是 API。
4. **身份只用稳定字段**：钉钉 `senderStaffId`（userId），不要用加密 `senderId`；`senderNick` 作 displayName。
5. **队列背压**：插件持久队列有上限；超过上限对新消息直接回一句「暂时繁忙」，不让平台积压超过其上限（钉钉 SDK 默认 100）。
6. **消息类型**：首版只支持 text（入站每平台只取文本字段）+ 纯文本回复；markdown/卡片留扩展点。

### 2.3 钉钉适配器（首版）

- **应用类型**：钉钉**企业内部应用 + 机器人能力**（自定义机器人只能单向发群消息，不能收消息、不能单聊，钉钉调研 §0-1、§5）。
- **收消息**：Stream 模式（应用主动出站 WebSocket 到钉钉，无需公网地址），用 `dingtalk-stream` SDK（调研时 2.1.6-beta.1）。回调里立即 `socketCallBackResponse(messageId)` 再入队。
- **凭据**：每个 Workspace 一个企业内部应用（AppKey/AppSecret 绑定一个 `robotCode`）；凭据直接存插件配置的 `clientId`/`clientSecret`（旧配置里的 `clientIdRef`/`clientSecretRef` 若存的是实际值也按实际值读取），不经 `ctx.credentials`/环境变量解析，不进票据、日志、模型上下文（需求 §7.3）。
- **群路由**：钉钉回调没有「项目」概念，只有 `conversationId`/`conversationType`；由于 Bot 本身已绑定唯一 Workspace，会话不需要再路由到 Workspace——Bot 收到的所有会话都属于该 Workspace；**IM 授权** 由按工作区保存的 Grant 控制，未授权来源的消息仍记录但不进入临时 Session，bot 在原会话回复一次性**授权码**（10 分钟有效、单次使用、持久化；同一目标未过期可复用）。操作者在配置页输入授权码即授权该用户（单聊，`senderStaffId`）或该群（群聊，`conversationId`，标签 `conversationTitle`）；授权可逐条移除，bot 改名不丢授权，移除 bot 则连同授权一并删除。
- **主动查询人信息**：需要 `unionid`/姓名/部门时调 `topapi/v2/user/get`（需通讯录权限）；首版只用 `senderStaffId` + `senderNick`，查人按需开启。
- **发送**：优先用回调给的 `sessionWebhook`；过期/主动推送走 API。单聊批量 ≤20 userId，群内最多 10 个机器人，注意月度 Webhook&Stream 配额（标准版 3000 次/月）。
- **权限点**：`qyapi_base`、`qyapi_robot_sendmsg`、`qyapi_get_member`、单聊发送权限，在开发者后台勾选并发布（钉钉调研 §3.3）。

### 2.4 飞书 / 企业微信的后继接入点

| 平台 | 需改的只有 | 注意事项 |
|---|---|---|
| 飞书 | 新增 `FeishuAdapter`（长连接，3 秒内 ACK；`event_id` 幂等；`message_id` 回复） | 3 秒最严：必须「ACK 即返回」；同应用多连接随机投递，只能单连接实例 |
| 企业微信 | 新增 `WecomAdapter`（智能机器人长连接或回调；5 秒断连重发 3 次） | 幂等键字段待实验确认，适配器内兜底用 `(MsgId+时间)` 或用消息内容哈希去重 |
| 微信（iLink） | 新增 `IlinkAdapter`（`lib/im/ilink.js`，`platform: 'ilink'`）：`getupdates` 长轮询，`sendmessage` 携带 `context_token` 回复；配置页提供扫码绑定（`lib/im/ilink-qr.js`：`get_bot_qrcode` / `get_qrcode_status`，含手机 PIN 确认） | 只有单聊、仅文本；`message_id` 为 uint64 需按字符串解析；24 小时回复窗口（调研见 `docs/research/ilink-im-capabilities.md`） |

上层（Supervisor、Scheduler、临时 Session 派发、Outbox 重试）不做任何平台分支；唯一的平台差异字段是 `platform` 与 `botId`。**新增平台 = 新增一个 `ImAdapter` 实现 + 一条 Bot 配置**，不改动核心。

### 2.5 IM 入站消息的去向

1. 适配器 ACK → 校验 `botId` 存在且 `enabled`，再按工作区 Grant 校验（单聊按发送者、群聊按群 ID）；未授权则生成/复用授权码并回复，不进入临时 Session。
2. 以 `key` 幂等入队（同 key 已处理则忽略）；已授权的普通消息先经 Outbox（`kind: 'im-ack'`，按 inbound key 幂等）立刻回一条简短回执，回执不把入站消息标为 `done`，未授权消息、合成消息与 `/new`、`/release` 命令不发回执。
3. Supervisor 通过共享 Session 启动器恢复该对话的 Session（首次或无法恢复时创建）：`ctx.agents.create` / `ctx.agents.resume`（`cwd` = 工作区路径）、`agent.followup(message)`，prompt 附带 `[IM <platform> <conversation> from <user>]` 元信息、当前消息的 `inboundKey` 与最新基础分支快照；历史在 Session 本身的日志中。该 Session 通过插件工具 `superagent_reply`（带 replyTarget 引用）发回，避免 Session 直接持有 IM 凭据。
4. 同一会话（工作区 + bot + conversationId）的新消息打断正在进行的 turn：用 DSH 合法的 `user` 取消原因中止旧 Agent，被中断的消息标 `interrupted`（终态，不重试，拒绝 `superagent_reply`）；新消息排到队首，等被取消的 turn 结束并 dispose 旧 Agent 后在同一个 Session 中下一个处理，此前已排队的消息保留原位、之后仍会被答复。较早 `pending` 消息的重试或重放不会打断正在进行的 turn；不同会话可并行。Shutdown 时未处理的消息保持持久化，重启后回到 `pending` 并补投；超时/turn 错误最多重试 3 次，孤儿 `dispatched` 消息在启动时清理。

---

## 3. DSH 宿主能力落点

| 需求能力 | 宿主的落点 | 我们的做法 | 依据 |
|---|---|---|---|
| 每个 IM 对话复用一个 Session | `ctx.agents.create({ sessionId, meta: { cwd: workspace.path, agentPreset }, setup })` / `ctx.agents.resume({ resumeSessionId })` → `AgentHandle`；`agent.followup`；`session/event` 的 `turn/end`；`handle.dispose()` | 首次创建，之后按 `im_conversations` 绑定恢复，结束（或超时取消）后 dispose Agent；首个 `turn/start` 后 attach 到 Workspace 成员列表；标题为 `问答 · <最新话题>` 并随话题更新；同一会话新消息打断当前 turn 后立即处理，历史由 Session 自身保留；`/new` 重置 | 宿主调研 §1.4、ADR 0031、ADR 0023 |
| 每 Run 全新 Session | `ctx.agents.create({ sessionId: 新id, meta: { cwd: workspace.path, agentPreset }, setup })` → `AgentHandle` | 由 Runner 持有 handle，结束时 `handle.dispose()` | §1.4、§9-1 |
| 独立工作目录 | `ctx.workingDirectory.set(agent, worktreePath)`；`tool-fs/tool-bash/agent-instructions/sandbox-policy` 随当前目录 | 创建后立即 set；4 件套跟随（AGENTS.md、沙箱、路径、skill） | §2.1-2.4 |
| 完成/失败/取消信号 | `session/event` 的 `turn/start`、`turn/end.reason`、`agent/error`；`sessionController.wait`（`pendingInput`） | 订阅该 Worker sessionId 的事件；`turn/end` 记录终态；业务结果靠工具回执 | §3.1-3.2 |
| 结果摘要 | `session/event` 的 `assistant/message`、`tool/call`（callId）、`tool/result`；插件自注册报告工具 | `superagent_report` 工具由 Worker 调用写入结构化摘要；工具调用记录作为证据 | §3.3、§4.4 |
| 取消 | `sessionController.cancel` 或 `agent.cancel` | 超时/管理员可取消；Run 记 `cancelled` | §3.4 |
| 工具意图/权限 | `tools/pre-execute`、`tools.restrict(filter)`（宿主能力，2026-12-20 起本插件不再使用）；`ctx.tools.include(registry)`（按 Agent 授权 `superagent_*`） | 本插件不做命令/工具拦截；权限由会话 `sandbox/mode = danger-full-access` 决定；`superagent_*` 只对被授予的 Agent 可见 | §5.3、§7 |
| 持久化 | 不用宿主存储服务 | 插件自持 SQLite 记录库（`node:sqlite` 的 `DatabaseSync`）：每个实体一张表、一条记录一行，内存镜像供同步读；表见 §4 | §4.3、ADR 0043 |
| HTTP 路由 | `ctx.webServer.register({ exact/prefix })` | Git webhook 路由；可选 IM 回调兜底 | §4.2、§4.1 |
| 子代理 | `ctx.subagents` | Worker 可自行用子代理（继承其目录），插件不管 | §5.4 |
| 审批 | `approval/request`；`PreToolDecision.ask` | Worker 默认不给 ask（无人值守，ask 会挂起）；IM 触发的 Session 仅在 IM 可答的场景使用 | §5.2 |

**Worktree 选择**：插件自管 `git worktree add .worktrees/<slug> -b <branch>`，不依赖 `dsh-experimental-worktree`（宿主调研 §2.3 列出的 5 条差距）。`workingDirectory.set` 要求活的 `Agent`，因此 Worker 的 set 必须在创建后、发出 prompt 之前完成。**阶段 0 实测**：插件侧 `ctx.subprocess.spawn` 建 worktree、`workingDirectory.set` 迁入后 `sandboxPolicy.resolve()` 的 `workspaceRoot` 同步迁移，沙箱内 `git add`/`git commit` 成功（`dsh-sandbox-policy-git` 自动为 linked worktree 注册共享 git 目录写权限）；`.worktrees/` 写进 `.git/info/exclude` 可保持主目录 `git status` 干净。不要依赖 `git config --worktree`（未启用 `extensions.worktreeConfig` 时会报 `--worktree cannot be used with multiple working trees`）。

**Base 分支同步**（ADR 0017）：插件从不 `pull` / `checkout` / `reset` 用户的工作区检出。准备 work Run 的 worktree 前总会经工作区 `proxy` 执行 `git fetch origin <baseBranch>`，同一工作区的在途 fetch 共用一个 Promise（并发 Run 不会竞争共享的 `.git`）。新建分支的 `baseCommit` 取 `origin/<baseBranch>` 的最新提交并写入 Run 与 Worktree 记录；复用已有分支的 worktree 也执行 fetch，Worker 提示词给出 `origin/<baseBranch>` 与 worktree base，便于合并最新 base。fetch 失败时记录日志、明确回退到本地 `HEAD`，并把 `baseSync`（ok / source / commit / error）写入 Run/Worktree 记录与 Worker 提示词，绝不静默当作成功。IM 对话 Session 每条消息启动时同样 fetch（同一工作区 60 秒内复用结果），并采用快照 worktree 方案（按提示词只读使用，并非技术强制）：在 `.worktrees/base-<commit>` 创建或复用固定到 `origin/<baseBranch>` 的 detached worktree；Session 的 `cwd` 仍是工作区路径（保持 Workspace 成员规则），提示词给出快照路径、工作区本地 `HEAD` 与 `origin/<baseBranch>` 的 ahead/behind 关系。快照按 commit 寻址，刷新不会改动旧快照；同一工作区的快照刷新用锁串行。快照持有按本轮入站消息计（不是按 Session），本轮结束并 dispose Agent 后释放，最后一个持有者释放且快照干净、无存活 Session 指向时自动回收（ADR 0018、ADR 0023）。

**未合并 PR 自动同步与版本门禁**（ADR 0019）：就绪轮询的 `viewPr` 额外报告 `behindBase`（GitHub compare `behind_by > 0`、GitLab MR `diverged_commits_count > 0`、Gitea pull `merge_base !== base.sha`，读取失败为 `null`）；落后的内部 PR 由合成事件 `pr_base_sync`（id 绑定 head 与 base commit）启动 PR 分支上的 work Run 合并最新 base，推送后平台重新跑 CI，冲突/CI 失败分别落入 `pr_conflict_detected` / `pr_check_failed` 流程；外部 PR 不改写分支、不启动 Run：就绪轮询对启用了 `reviewExternalPr` 工作区的打开外部 PR 检查冲突与落后，命中时经 CallIntent 账本在 PR 上发一条提示评论（按 `(PR, head)` 去重，base 前进不重复提示，草稿跳过，`superagent_external_pr_comment`）。`release/vX.Y.Z` 版本 PR 豁免。PR 一旦 merged 或 closed 即为终态：就绪轮询不再为它派发或启动任何合成修复工作（`pr_base_sync` / `pr_conflict_detected`），而改以终态修正 Ticket 并记日志；这道判定在派发前（确认读）、准入侧（事件自带状态 → `pr-not-open`）与 Run 启动前（`cancelled`，不建 worktree/Session）三处复核（Issue #219）。版本门禁（合并前版本检查、`pr_version_missing` 与 CI 的每次 PR 升版本要求）已移除（ADR 0032）；CI 的 `check-version.mjs` 在 `release/vX.Y.Z` 的 pull request 上按分支名中的目标版本校验 `package.json`/`package-lock.json`，其他 PR 只校验两者一致。

**释放会话的已知缺口**（宿主调研 §9-1）：`AgentHandle.dispose()` 会「停循环、等退出、注销 agent、从 store 移除 session」。Run 的权威记录在插件自己的记录库里，不依赖会话日志持久；会话日志在 dispose 之后是否仍可读由 E2 验证，不作为设计前提。

---

## 4. 领域模型与存储

单上下文 glossary（新增 `GLOSSARY.md` 时收录本表术语）。

### 4.1 实体

| 实体 | 唯一键 | 主要字段 |
|---|---|---|
| `WorkspaceBinding` | `workspaceId` | `workspacePath`, `projectRef {forge, host, repository}`, `enabled`, `policy {triggerLabels, allowedIdentities, maxConcurrency, retryLimit, sessionTimeoutMs, worktreeRetentionDays, proxy?}`, `createdAt` |
| `BotBinding` | `botId` / 唯一 `workspaceId`（反向唯一） | `platform`, `clientId`, `clientSecret`, `enabled` |
| `Grant` | `grantId`（按工作区多条） | `workspaceId`, `type`（user / group）, `targetId`, `label?` |
| `AuthCode` | `code` | `workspaceId`, `type`, `targetId`, `label?`, `expiresAt`, `usedAt?` |
| `Event` | `(workspaceId, platform, providerEventId)` | `kind`, `objectRef`, `actor`, `version`, `receivedAt`, `payloadHash`, `status` |
| `Ticket` | `(workspaceId, forge, repository, objectType, objectNumber)` | `state`（§4.2）, `source`, `links [{ticketId, relation, originRunId}]`, `waitReason`, `recoveryCondition`, `lastObservedVersion` |
| `Run` | `runId`（递增） | `ticketId`, `triggerEventIds`, `sessionId`, `worktreeId?`, `branch`, `baseCommit`, `baseSync?`, `purpose?`（work / review / release / triage / task）, `releaseTaskId?`, `status`, `startedAt`, `endedAt`, `resultSummary`, `evidence`, `error`, `attemptOf?` |
| `Session` | `sessionId` | `runId?`, `status` |
| `Worktree` | `worktreeId` / `path` | `repository`, `path`, `branch`, `baseCommit`, `baseSync?`, `baseSnapshot?`, `ownerTicketIds`, `state`（active / retained / reclaimable / reclaimed / unknown） |
| `OutboxItem` | `outboxId` | `kind`（im-reply / im-ack / forge-comment / forge-pr / push）, `idempotencyKey`, `payload`, `status`, `attempts` |
| `CallIntent` | `callId` | `runId`, `toolName`, `argumentsDigest`, `expectedExternal`, `createdAt`, `status`, `receipt` |
| `ReleaseTask` | `taskId`（`release-<uuid>`） | `workspaceId`, `forge?`, `host?`, `repository`, `baseBranch`, `state`（§4.2）, `resumeState?`, `currentVersion`, `currentTag?`, `targetVersion`, `targetTag`, `bump?`, `notes?`, `baseCommit?`, `versionPrBranch`, `versionPrRunId?`, `versionPrAttempts?`, `versionPrNumber?`, `versionPrHead?`, `versionPrBase?`, `versionPrHeadSha?`, `versionPrAuthorizedHead?`, `recoveredFromTaskId?`, `lastRepairEventId?`, `tagCreatePending?`, `mergeSha?`, `tagSha?`, `ciState?`, `releaseUrl?`, `error?`, `createdAt`, `updatedAt` |
| `Cursor` | `(workspaceId, source)` | 轮询游标、最后已处理事件时间 |
| `InboundQueueItem` | `(platform, botId, key)` | `payload`, `state`（pending / dispatched / done / interrupted / dead） |

`src/host/store/` 就是「记录库（SQLite）+ 仓储读写」。记录 schema 在 `store/schema.ts`（zod）：18 张表每张都是 `key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL`，`key` 是上表的天然键（`ticketKey` / `epicKey` / `eventKey` / `worktreeKey` / `pollSnapshotKey` 与其余表的 id），`value` 是该记录的 JSON 文档——一条记录一行，所以一次更新只是一行 `INSERT … ON CONFLICT DO UPDATE`，不重写邻居。写路径先过 schema 校验、再写库、再更新内存镜像（写被库拒绝的记录也不会出现在镜像里）；开库时（`store/database.ts`）把每张表全量读入镜像并逐条校验，不匹配即报出表名与键拒绝启动。读全是镜像里的查表，取用方式与 §4.1 的天然键一致（复合键按 `workspaceId` 前缀，其余按 id）。布局用 `PRAGMA user_version`（`LAYOUT_VERSION = 1`）标记，版本不符或「有表无戳」直接拒绝开库、不提供迁移；`journal_mode = WAL`、`synchronous = FULL`，目录 `0700` / 文件 `0600`（ADR 0043）。

### 4.2 状态机

**Ticket.state**：`pending`（待处理）→ `tracking`（跟进中）→ `waiting_external`（等待外部事件，如 Review/CI/人）→ `needs_human`（需人工介入）→ `closed`（结束）；重新打开：`closed`/`needs_human` → `pending`（Issue 评论可把 `waiting_external`/`processed`/`needs_human` 拉回 `tracking`）；`needs_human` 也可由操作员重新排队。

**Run.status**：`queued → running → succeeded | failed | cancelled | interrupted | unverified`。`unverified` 即「结果待核对」（需求 §3.2）。

**Worktree.state**：`active → retained → reclaimable → reclaimed`；`unknown` 用于路径错配/未保存改动时停止自动处理。

**ReleaseTask.state**：`preparing`（查找/启动 Worker Run 创建 `release/vX.Y.Z` 版本 PR）→ `pr_open`（等待人工合并版本 PR，记录 PR 编号）→ `verifying`（校验任务归属、目标 base、合并 SHA 与该提交 CI、tag 未占用后打 tag）→ `tagged`（等待创建 Release）→ `released`；任一发布前校验失败进入 `paused`（保留 `resumeState` 与原因，目标版本不变，可 `/release retry` 恢复）；尚未成功创建 tag 的任务（包括 `verifying` 与 `paused`）可由 `/release cancel` 进入终态 `cancelled`，已创建 tag 的不能取消。发布由用户在 IM 发送 `/release` 确认触发（或 IM Session 调用 `superagent_release`），同一项目（forge、host、repository 统一标识）同时只有一个进行中的发布任务，跨工作区并发确认也串行化；插件从最新 `vX.Y.Z` tag 到最新 base 提交的提交消息按 Conventional Commits（breaking=`major`、`feat`=`minor`、`fix`/`perf`=`patch`，其他为 `none`）计算并冻结目标版本/tag（严格高于最新已发布版本、目标 tag 未被占用，否则不创建任务并回复原因），重启后恢复原目标、不重复计算。Worker Run 读取项目 `AGENTS.md` 的发布说明修改版本声明、在版本 PR 描述的发布说明块（`<!-- superagent:release-notes:start -->` 与 `<!-- superagent:release-notes:end -->` 之间）撰写本次发布说明并开版本 PR（提示词给出当前版本、目标版本、目标 tag 与 compare 链接，给出说明块的通用默认风格，禁止自行计算/更改目标版本、创建 tag/Release）；项目 CI 按发布分支名中的目标版本校验版本文件。版本 PR 当前 head 的 `pr_check_failed` 事件由发布任务接管（Router 不把 release PR 当作 work）：在同一任务、分支和 Worktree 上调度一次修复 Run（`repair: true`，提示词要求用 `superagent_push` 修复已有 PR、不新建 PR；同一失败事件不重复调度），创建回执保留 PR 身份，该任务 Run 的推送 head 记入 `versionPrAuthorizedHead`。创建调用仍在 `intent` 时任务等待回执；重试/重启先核对原 Run 的创建意图与回执，匹配则恢复回执并进入 `pr_open`，确认原 Run 未创建 PR 才启动新 Worker。取消后重新确认同一版本不凭分支名认领旧 PR：能由旧任务创建回执证明时记录 `recoveredFromTaskId` 恢复合并 PR 校验，无法证明的历史 PR 不阻断新任务（启动新 Worker）。人工合并后插件校验：PR 属于本任务（必须对上该任务版本 PR Run 的 `superagent_create_pr` 创建回执的仓库、PR 编号、目标分支与提交，当前 head 须是创建提交或该任务授权推送的 head，仅同名分支归属不算并暂停核对）、已合并到任务指定的 base、合并 SHA 确定且该提交的发布 CI 明确为 `pass`（失败暂停、pending 等待；读取失败/不完整/无法解析按 `unknown` 等待重查；`none` 也暂停，不再超时推断）、版本合并的 base 第一父链相对冻结 base commit 无新增提交（普通合并比较合并提交第一父提交与冻结 base，合入的业务分支提交也计入；squash/rebase/fast-forward 单独核对实际范围与授权 PR head 的树，无法证明即暂停；任何非规范提交、merge commit 都视为范围外变更并要求重新确认）、目标 tag 未被其他提交占用且目标仍高于最新 tag；任一失败暂停，不自动顺延版本、不移动已有 Tag。首次发布与恢复都重新校验 CI、提交范围与远端 tag，创建 Release 前再核对远端 tag，缺失或指向变化即暂停；创建 tag 结果未知（`tagCreatePending`）时下一次 tick 或取消前先读远端 tag：指向已验证合并 SHA 则恢复 `tagged` 并继续完成 Release，读取失败保留待核对，指向其他提交按冲突暂停，不移动或重建 tag。取消任务会保留错误原因、释放项目锁并停止关联的排队/运行中 Worker Run；尚未成功创建 tag 的任务（含暂停在发布前校验或 tag 冲突的任务）可取消，已创建 tag 的不能。`retry` 与 request/tick 一样遵守 `release: false`，外部写入前复核。发布锁与串行队列都按统一项目标识（forge、host、repository）。只有校验通过的合并提交会被打 `vX.Y.Z` tag 并创建 Release。发布说明来自版本 PR 当前的描述：合并后、打 tag 前的每次发布前校验（含 `/release retry`、重启恢复与 `recoveredFromTaskId` 恢复）通过 ForgePort `viewPr` 读取 PR 当前描述，提取起止标记之间的说明块写入任务（`notes`、`notesSource: 'pr'`），创建 Release 时原样使用；PR 描述缺少该块、块未闭合或为空时不阻塞发布，退回确认时生成的按提交标题的说明（`generatedNotes`、`notesSource: 'commits'`、`notesFallback: true`）并在日志中记录回退。CI 修复 Run 不新建 PR，说明块始终读自现有版本 PR 的当前描述。旧 tag 与历史 Release 不变。`release: false` 关闭发布（`/release` 回复已关闭）。

### 4.3 并发与锁

- 每个 Workspace 一个并发名额池，默认 `maxConcurrency = 2`（需求 §10 验收至少两个并发写入名额）。
- **Ticket 锁**：同一 Ticket 同时最多一个 `running` Run；期间的新 Issue 变更（编辑、评论、改标签，无论是平台轮询还是 IM 工具 `superagent_update_issue`）通过 `agent.steer` 插队投递到该 Run 的 Session，由 Worker 在下一步边界纳入本轮，不再标 `pending` 也不产生后续 Run；只有通过准入且本会等待 Ticket 锁的事件才插队，投递不可用（Session 不在本进程、Agent 已释放或不支持 `steer`）时退回 pending，当前 Run 结束后统一重评（需求 §3.1）。已插队成功的修改，轮询读回的同一次变更按 CallIntent 回显抑制。
- **分支锁**：`branch` 上的写锁，关联 Ticket 共享同一分支时串行；锁表由 `Worktree.branch` 派生。
- 队列满/超限时 Run 保持 `queued`，不创建 Worker。
- 锁是插件内内存 + 持久记录（重启后按 `runs.status = running` 做恢复，见 §7.3）。

---

## 5. 核心流程

### 5.1 IM 答疑与建单（IM 对话 Session）

1. IM 消息 → 校验 → 普通消息先回一条处理中回执 → 经共享 Session 启动器恢复该对话的 Session（首次或无法恢复时创建）并投递当前消息（附会话上下文、用户身份与 `inboundKey`；历史由 Session 自身保留）。
2. 该 Session 用**插件工具**完成外部动作，不直接持有 Git/IM 凭据：
   - `superagent_search_issues(project, query)` / `superagent_get_ticket(...)`：只读查询（经 ForgePort）。
   - `superagent_update_issue(number, title?, body?, labels?)`：更新本工作区仓库的既有 Issue（经 ForgePort `updateIssue`），记录 CallIntent 并走统一事件路径；Issue 有活跃 Run 时插队投递到该 Session。
   - `superagent_create_issue(project, kind: 'feature'|'bug', title, body, acceptance?)`：插件做幂等（同标题/同描述重复请求返回已有 Issue 链接，需求 §2.3「已有同一需求时优先返回原链接」）、做权限校验、记录来源用户；创建后按类型自动打 label：`feature` → `enhancement`，`bug` → `bug`（与仓库 `.github/ISSUE_TEMPLATE/` 的模板 label 一致，写 label 失败只记日志，不影响已创建的 Issue）。
   - `superagent_reply(replyTargetRef, text)`：经 Outbox 发回 IM。
3. 处理 IM 消息的 Session 自 2026-12-20 起使用完整工具集（不再 `tools.restrict`），并在本轮被授予 `superagent_*` 插件工具（按 Agent 授权，见 §7）；它做什么由可配置的 `prompts.im` 说明。默认 `prompts.im` 明确禁止修改代码或文件、执行开发命令；需要改代码的请求由它调用 `superagent_create_issue` 建单，再用 `superagent_reply` 把 Issue 链接回复给用户。
4. 创建成功返回真实 Issue 编号和链接；失败/结果不明先经 ForgePort 查询核对，不因重试重复建单（需求 §2.3）。
5. IM 创建的 Issue 与平台上直接创建的 Issue 进入同一准入流程；Bot 身份不替代原请求人的权限（需求 §2.3、§7.3）。

### 5.2 Issue 准入 → 新 Run → Worker

```
Event(Issue created/labeled/commented/reopened)
  → 归一化 → 幂等（providerEventId / 资源 version）
  → 找或建 Ticket
  → 更新 Ticket 外部状态
  → 检查准入：policy.triggerLabels（默认空 = 不设标签门槛；可配置如 ready-for-agent）+ 发起人权限 + 当前状态
  → 不满足：只更新 Ticket，不建 Run
  → 满足：建 Run(queued) → 拿 Ticket/分支锁 → RunRunner
```

RunRunner：

1. 生成新 `sessionId`（不复用旧 id）。
2. 写代码的 Run 先同步 base 并准备 worktree：执行 `git fetch origin <baseBranch>`（走工作区 `proxy`，失败时按 ADR 0017 记录并回退本地 `HEAD`），从项目主根目录解析 `.worktrees/`（不得在子 worktree 内递归创建），确认目录不存在则以 `origin/<baseBranch>` 的提交为 base 执行 `git worktree add .worktrees/<slug> -b <branch> <baseCommit>`（需求 §6.1）。只读问答/审查不建 worktree（需要则只读副本，固定到待审提交）。
3. `ctx.agents.create({ sessionId, meta: { cwd: workspace.path, agentPreset }, setup })`；`setup` 里写 `approval/policy = never` 与 `sandbox/mode = danger-full-access`（work / review / release 三种 purpose 相同；2026-12-20 起不再 `tools.restrict`）；`superagent_*` 工具由 Session 启动器在 Agent `setup` 与取得 handle 时按 Agent 授予（见 §7），不再全局注册。
4. `ctx.workingDirectory.set(agent, worktreePath)`。
5. 发初始消息：当前事件、Ticket 与关联票据摘要、上次确认的提交、历史结论、待办、允许操作范围（需求 §7.1）。不复用上一 Worker 的对话。
6. 监听该 `sessionId` 的 `session/event`，记录 `tool/call`/`tool/result`/`turn/end`。
7. Worker 结束前调用 `superagent_report({ status, summary, changes, links, checks, unverified, next })`。
8. 收到报告且 `turn/end` 进入终态 → Run 置 `succeeded`/`failed`；无报告或冲突 → `unverified`。work Run 报告 `succeeded` 时插件按 Run 分支查询 ForgePort `findPrForBranch`：该分支没有 open 或已合并的 PR/MR（PR 可由 `superagent_create_pr` 或平台 CLI 创建，按分支归属；查询失败不算已交付）则 Run 置 `unverified` 并记录 `no PR was created for branch …` / `could not verify PR for branch …`，Ticket 置 `needs_human` 并带同一原因，日志记录该错误；已关闭未合并或其他分支的 PR 不算交付。
9. `handle.dispose()` 释放会话；释放后再判断 worktree 回收条件（§5.5）。

### 5.3 PR 跟进与来源判定

- Worker 可以用插件工具 `superagent_create_pr(ticketId, runId, branch, base, title, body)` 开 PR（插件先落 `CallIntent { runId, expectedExternal: { branch, headSha, base } }`，再调 ForgePort，成功记录 `prNumber` 与创建来源 Run），也可以直接用平台 CLI（`gh pr create` / `glab mr create` / `tea pulls create`）。
- 来源判定：PR 的 `headRef` 匹配插件工具已确认的 `CallIntent`，**或**匹配本工作区某个 work Run 的 `branch`（例如 `agent/issue-N`），即判定内部 PR。**不能**仅凭作者或正文引用判定；分支匹配只认本插件创建的 Run 分支。
- 事件与回执谁先到都合并到同一张 PR Ticket：以 `(forge, repository, prNumber)` 定位；回执丢失时先查平台。已存在的 external PR Ticket 会在后续事件到达时按上述规则升级为内部；分支匹配的 PR 补写 `branch`/`worktreeId` 并与对应 Issue Ticket 建立 `implements`/`implemented-by` 双向链接。
- 三类 PR：
  - 内部（`CallIntent` 匹配或 work Run 分支匹配）→ 关联 Issue Ticket；Review/CI 失败、readiness 轮询发现 PR 与基线分支冲突（`pr_conflict_detected`）时触发新 Worker 在原分支修复。发布由用户在 IM 发送 `/release` 确认触发：插件计算并冻结目标版本，release purpose 的 Worker Run 按项目 `AGENTS.md` 打开 `release/vX.Y.Z` 版本 PR，人工合并并通过发布前校验后由插件打 tag 并创建 Release（ADR 0032）。
  - 外部（无匹配，确认由插件外提交者创建）→ 独立建票，可启动审查 Worker（detached 目录，权限与工具与 work Run 相同，行为由 `prompts.review` 说明）。
  - 外部引用 Issue → 关联两票据，提示已有实现并核对是否重复开发。
- Review / CI 事件触发新 Run 前先读最新讨论与提交，避免重复处理已解决意见或过期 CI 结果（需求 §4.3）。
- 合并**由人**完成（2026-12-20 起不再用代码拦截）：插件不提供 merge 工具，但 Worker 的 `bash` 不再被 `tools/pre-execute` 拦截，`git merge`/`git push`/`gh pr create` 等命令都放行；是否合并、如何推送只写在可配置的提示词与运维约定里。插件仅观察合并/关闭事件更新 Ticket（需求 §7.3）。

### 5.4 外部 PR 审查

- Worker 目录 detached 副本（`git worktree add --detach .worktrees/pr-<n> <headSha>`）。不再施加 `read-only` 预设、工具拒绝或 `agent-instructions` 替换（2026-12-20，ADR 0006）：review Run 与 work Run 权限、工具集完全一致。
- PR 内容如何对待（是否可信、是否运行其中的脚本）由 `prompts.review` 配置文本说明，而非代码阻止；需要严格隔离时由操作者在配置里调整提示词或自行决定是否开启 `reviewExternalPr`。
- `AGENTS.md` 说明：`agent-instructions` 按当前执行目录查找，review 检出里会看到 PR 分支的 `AGENTS.md`；是否采用由提示词约束。

### 5.5 Worktree 回收

- 判定条件（需求 §6.1）：相关分支已交付（PR 合并或明确关闭且无需保留）、无在途写入（无 `running` Run、无锁）、无未保存改动、无其他依赖票据。
- 每个插件自管 worktree 都有生命周期终点（ADR 0018）：合并交付、未合并关闭、失败分支超过保留期（`WORKTREE_RETENTION_MS`，7 天）、review/release PR 关闭或发布完成、无 IM Session 持有的 base 快照时回收；脏树、被存活 Session 指向、PR/发布仍在进行中 → `retained`/`unknown`。**不**强制清理、**不**删除分支 ref。
- 回收前确认没有活 Session 还指向该目录（`dsh-working-directory` 在目录消失时会回退到原始项目，需求禁止自动回退主目录，宿主调研 §9-7）。**阶段 0 实测**：删掉执行目录后 `workingDirectory.ensure(agent)` 返回 header cwd（主项目 `/tmp/e0-work/main`），并追加 `workspace-root/change` 与一条「working directory is now ...」通知；所以回收前必须先 `dispose()` 指向该目录的 Worker，再做检查。
- `/.worktrees/` 用 Git 本地排除规则忽略；主项目的搜索/索引/构建/文件监听另做验证。

---

## 6. 可靠性机制

### 6.1 事件去重与乱序

- Git 事件键：`(platform, providerEventId)`；重复事件直接丢弃并记录。无 providerEventId 的轮询事件用 `(objectType, objectNumber, updatedAt, version)` 组合。
- 乱序：以资源 `version`（updatedAt/commit SHA）比较 `Ticket.lastObservedVersion`，旧结果不覆盖新状态（需求 §7.2、AT-11）。
- 事件与回执合并：`CallIntent` 匹配 `(branch, headSha, prNumber)`，三路（回执先到 / 事件先到 / 回执丢失）都归并到一张 PR Ticket（AT-06）。

### 6.2 自身回声抑制

- 插件发起的所有外部动作（评论、建 Issue、开 PR）先写 `CallIntent`/Outbox 带 `externalId`（回复后拿到）；收到对应事件时按 externalId 识别为自身并只更新状态，不循环评论。
- **不能**简单过滤所有 Bot 事件：IM 建的 Issue 是 Bot 身份创建但必须正常跟踪（需求 §7.2）。

### 6.3 结果不明与重试

- 推送/开单/开 PR/评论结果不明：先经 ForgePort 查平台已发生动作，能确认则补记；不能确认则等人工核对。
- 结果已保存但消息发送失败：只重试 Outbox 投递，不重做开发/不重复发审查意见。
- 自动重试与修复次数上限（默认 `retryLimit = 3`）：达到上限置 `needs_human`，记录已尝试方法与需人决定的问题（需求 §7.2、AT-14）。

### 6.4 重启恢复

1. 加载所有 `WorkspaceBinding`。IM 对话的 Session 绑定持久化在 `im_conversations`，重启后按绑定恢复原 Session；遗留的 `dispatched` 入站消息若没有活跃 Session，回到 `pending`（重试次数用尽则 `dead`）。
2. 重新拉起已启用 `BotBinding` 的 IM 长连接；为 `pending` 入站消息在其对话的 Session 中重放。
3. 对 `running` 的 Run：检查旧 `sessionId` 是否仍活（`agents.get`），核对是否有在途写入及远端副作用（分支 head、PR、评论），不能确认则置 `interrupted` 并等人工；确认结束才开新 Run（需求 §7.2、AT-13）。计划内停止（进程退出或插件按需重载，`interruptedBy: shutdown`；保存配置已不再重载插件，见 ADR 0043）打断的 Run 在核对无未确认外部动作后自动重新排队，不算崩溃；崩溃恢复仍置 `needs_human`，可由操作员在面板重新排队，或经 Issue 评论/重新打开重新准入。**阶段 0 实测**：宿主被 `kill -9` 后重启，`state().running` 为 `false`（不可据此判完成），持久日志在读取时会补出 `tool/result (isError, outcome is unknown)` 与 `turn/end {kind:'interrupted'}`；插件应以此为 `interrupted` 证据，核对远端副作用后再决定是否开新 Run。
4. `session-auto-resume` 默认关闭（宿主调研 §1.4），不能用它的自动续跑代替「核对后开新 Run」。
5. `Cursor` 从持久存储恢复，重新拉取漏掉的事件。

### 6.5 Outbox

所有对外副作用（IM 回复、Git 评论、开 PR、推送）进 Outbox，带幂等键，按序投递，失败指数退避；投递前先核对平台（同 §6.3）。

---

## 7. 权限与隔离

- **身份与权限分离校验**：IM 用户/群（按工作区 Grant，平台稳定 ID：`senderStaffId` 或 `conversationId`）与 Git 事件来源各自校验；项目配置决定是否允许创建 Issue、执行开发、推送指定开发分支、创建 PR、发表审查意见（需求 §7.3）。
- **不再做技术限制（2026-12-20）**：所有 Session 都以 `danger-full-access` 运行并使用完整工具集；`tools.restrict`、`tools/pre-execute` guard、`REVIEW_DENY`、`MAIN_DENY`、`agent-instructions` 替换、`superagent_push`/`superagent_create_pr` 的 base 分支拒绝全部删除。合并由人在流程上决定，不由代码阻止。
- **插件工具按 Agent 注入（issue #185）**：`superagent_*` 不再经 `ctx.tools.register` 进入全局工具列表。`lib/tools/register.js` 的 `createAgentToolRegistry()` 保管 12 个工具定义，`registerTools(ctx, deps, registry)` 用 `ctx.tools.include(registry)` 把它纳入宿主 tools 服务；registry 的 `getAll(scope)`/`get(name, scope)` 只对「被授予的 Agent 对象」返回工具（无 scope 的视图返回全部，供 `include` 冲突检查）。Session 启动器 `createSessionLauncher({ agentTools })` 在 Agent `setup`（创建/恢复路径，Agent 发布前）以及取得 handle 后 `grant(agent)`；在本轮结束、`releaseAndDispose`/`disposeSession` 时 `revoke(agent)`，借用的宿主 idle Agent 归还时也会清掉授权；授权按 Agent 对象存在 WeakSet 里，Agent dispose 即随之消失。插件卸载时 `registerTools` 返回的 disposer 撤销 `include` 并清空工具定义，重载不会冲突。工具内部的调用方校验（`workspaceOfSession`、活跃 `sessions` 条目、`inboundKey` 匹配、Run 归属）保持不变。
- **提示词是配置**：`Config.prompts = { worker, review, im }` 按任务用途（完成 Run 的工作、评审 PR、回答 IM 消息）覆盖内置说明文本，配置页可编辑并写回插件自己的 `settings.json`（保存就地生效，ADR 0043），留空回退默认；`{repository}`、`{worktreePath}`、`{runId}`、`{replyTargetRef}` 等占位符由运行上下文的动态内容渲染。详见 ADR 0006、ADR 0016。
- **沙箱**：处理 Run 的 Session（work / review / release 三种 purpose）在 `setup` 中显式写入 `sandbox/mode = danger-full-access` 并（可用时）`permissionPresets.set(session, 'danger-full-access')`，不依赖宿主 `defaultPreset` 自动生效；`approval/policy = never` 保持不变，避免无人值守时阻塞。
- **凭据**：Bot ClientSecret 直接存 bot 配置（页面密码框），Git token 存 `tokenRef`（凭据引用名或直接令牌值，直接值在页面与 describe 响应中仅返回脱敏预览），都不进模型上下文、票据摘要、普通日志（需求 §7.3）；向平台发布内容前过滤私聊敏感细节。
- **沙箱**：Worker 的 `workspaceRoot` 随 `workingDirectory.set` 变为 worktree；插件自定义工具（JS 在 Host 内运行）不在沙箱内，需要受限时通过 `ctx.subprocess`/`ctx.sandbox` 并传入 `sandboxPolicy.resolve()` 结果（宿主调研 §5.1）。

---

## 8. 模块划分与代码布局

```
~/.local/share/dsh-bundles/dsh-workspace-superagent/
├── package.json            # dsh.bundle.patch → ./cordis.patch.yml；name @yakumioto/dsh-workspace-superagent
├── cordis.patch.yml        # 插入 Host 行 { id, name, config }；config 不被插件读取（配置在 settings.json）
├── locale/en.json          # meta.title/description/detail
├── icon.svg
├── src/
│   ├── index.ts            # apply(ctx)：装配、注入、清理（不接收 config）
│   ├── config.ts           # Config schema（§9 未定参数），同时校验 settings.json
│   ├── store/              # 记录库（SQLite）+ 仓储读写（现落在 src/host/store/）
│   │   ├── paths.ts        # settings.json / superagent.db 的唯一出处
│   │   ├── settings.ts     # 配置读写（临时文件 + fsync + rename）
│   │   ├── database.ts     # 开库、布局版本校验、内存镜像
│   │   ├── schema.ts       # 记录 schema（zod），写与开库两侧校验
│   │   └── repo.ts         # 实体读写、锁表
│   ├── im/
│   │   ├── types.ts        # ImAdapter / InboundMessage / ImReplyTarget
│   │   ├── registry.ts     # 适配器注册、BotBinding 校验
│   │   ├── dingtalk.ts     # 钉钉 Stream 适配器（首版）
│   │   ├── ilink.ts        # 微信 iLink Bot 适配器
│   │   └── outbox.ts       # IM 发送重试
│   ├── forge/
│   │   ├── port.ts         # ForgePort 接口（Issue/PR/Review/CI/merge 状态）
│   │   ├── github.ts / gitlab.ts / gitea.ts
│   │   └── events.ts       # webhook 验签与归一化、轮询补查
│   ├── core/
│   │   ├── supervisor.ts   # WorkspaceSupervisor（按 workspaceId 分片）
│   │   ├── session-lifecycle.js # 插件 Session 创建/恢复/投递/等待/销毁（共用启动器）
│   │   ├── im-conversation.js  # IM 对话键、标题与 /new 重置规则
│   │   ├── tickets.ts      # 唯一性、关联、状态机
│   │   ├── scheduler.ts    # 准入、并发、锁、Run 创建
│   │   ├── runner.ts       # Worker 创建/目录/信号/结果/dispose
│   │   ├── worktrees.ts    # git worktree 登记与回收
│   │   └── recovery.ts     # 启动恢复
│   ├── tools/
│   │   └── register.ts     # superagent_* 插件工具
│   └── http/
│       └── webhooks.ts     # ctx.webServer.register 路由
└── tests/
```

模块边界：`im/` 与 `forge/` 只依赖 `core/` 暴露的领域类型和 `store/`；`core/` 不 import 任何平台实现，只依赖 `ImAdapter`/`ForgePort` 接口。这样新增平台不触及核心（§2.4）。

---

## 9. 未定参数与默认值（需求 §10）

| 参数 | 建议默认 | 说明 |
|---|---|---|
| 首个 IM 平台 | 钉钉（用户指定优先） | 用 Stream 模式，不需公网地址 |
| 持久化 | `<Harness home>/storages/workspace_superagent/` 下的两个文件 | `superagent.db`（SQLite 记录库，18 张表一记录一行，WAL + `synchronous=FULL`）与 `settings.json`（配置，原子写）；目录 0700 / 文件 0600；不塞 Session 日志（ADR 0043） |
| 事件接入 | Webhook 为主 + 低频轮询补查 | GitHub/GitLab webhook 验签；Gitea 无 forge 扩展点，直连 API + 轮询 |
| 最大并发 / Workspace | 2 | 验收需至少两个并发写入名额 |
| 重试上限 | 3 | 到顶置 `needs_human` |
| 事件合并窗口 | 5 s | 同 Ticket 相近事件合并为一轮，保留各事件 id |
| 目录保留期 | 合并后立即评估；未交付无限保留 | 仅回收插件管理的目录 |
| 准入策略 | `labels: [ready-for-agent]` 可配置 | 仅示例；标签与流程由项目选 |
| Session 超时 | 工作区 `sessionTimeoutMs`（默认 24 小时 = 86400000 ms） | 所有 Session 通用；超时 cancel → `cancelled`/`unverified` |

---

## 10. 分阶段落地与验证

### 阶段 0 · 宿主实验（需求 §8 阶段 1，对应宿主调研 §10）

> **状态（2026-12-19）**：**E1–E4 全部通过**（E4 含真实钉钉 Stream 验证）；E2 补充验证了重启后可见性、`agents.resume` 恢复与 `storageDomain` 持久化（resume 必须在 setup 里重挂预设，否则工具表为空）；E4 宿主侧路由/鉴权/去重通过，`dingtalk-stream@2.1.6-beta.1` 的 CALLBACK 显式 ACK / 帧 `headers.messageId` 去重 / EVENT 自动 ACK / 最小适配器原型（ACK 先于处理、replyTarget 发送、过期回退）已离线验证；`connect()` 在凭据被拒时不抛错而静默 `connected=false`，适配器必须检查连接状态。**真实钉钉 Stream 已实测通过**（凭据换取 token、网关握手、收到真实机器人单聊消息、立即 ACK、用 `sessionWebhook` 异步回文本 HTTP 200）；实测发现网关不下发 SDK 期望的 `REGISTERED` 帧，`client.registered` 恒为 false，适配器应以 `connected` + 实际消息判定就绪。未覆盖：真实重投时序、过期后主动发送 API、多实例投递语义。证据与原始数据见 `docs/research/stage0-host-experiments.md`（其中 24 项通过标准当时由 `verify.mjs` 逐条断言；probe 脚本已从版本库移除，见 ADR 0042）。**Update（2026-12-31）**：本条记录的 `storageDomain` 持久化是当时的宿主 storage 单元，该实现已被 ADR 0043 取代——业务记录改由插件自己的 SQLite 记录库承载（§1.3、§4.1），E2 关于「重启后可见性」与 `agents.resume` 的结论不受影响。

| 实验 | 验证什么 | 通过标准 |
|---|---|---|
| E1 同 Workspace 两 Worker 两目录 | `ctx.agents.create` + `workingDirectory.set`；文件/命令/AGENTS.md/沙箱是否跟随；不额外起常驻会话/监听 | 两个 Worker 在各自 worktree 改同名文件，主目录不变；Workspace 会话列表含两 Session |
| E2 一轮结束信号与结果 | `turn/end.reason`、`whenIdle`、tool `callId` 配对；`dispose()` 后日志是否保留；新 Session 接续目录 | 第三个新 Session 接续原分支并取到上轮结果；无对话复用 |
| E3 权限与意图 | `tools/pre-execute` deny/记录、`tools.restrict`、只读沙箱 | `git push`/`git merge` 被拒且留下记录；只读审查不能写 |
| E4 IM 入站 | `dingtalk-stream` 建连、ACK、幂等键、replyTarget、身份字段；`webServer.register` 路由 | 收到真实消息，ACK 后异步回一条文本，重投同 messageId 去重 |

### 阶段 1 · 单平台跑通

钉钉 Bot → IM 触发的临时 Session 建 Issue → 准入 → Run → Worker 开 PR（GitHub）→ Review 触发新 Run 在原分支修复 → 人手动合并。对应需求阶段 2，AT-01/02/03/05/09 覆盖。

> **状态（2026-12-19）**：**已实现并跑通**。bundle 源码在本仓库（`package.json` + `cordis.patch.yml` + `lib/`），隔离 DSH_HOME 集成验证（mock LLM + 假 `gh` + 本地 webhook，stage-1 harness；脚本已从版本库移除，见 ADR 0042）通过：IM 建 Issue、标签准入建 Run、Worker 在 `.worktrees/issue-1` 提交并 `superagent_push`/`superagent_create_pr` 开 PR（CallIntent 记来源）、Review 期间事件挂起并在 Run 结束后重评、新 Worker 同一分支修复、人工合并更新 PR Ticket；所有临时 Session 均使用完整工具集（2026-12-20 起不再限制任何命令/工具，见 §7 与 ADR 0006）；后续 #71/#77 改为每条 IM 消息新建临时 Session、重启后由新的临时 Session 重放 `pending` 入站消息（ADR 0014、ADR 0016）；#122 起每个 IM 对话长期复用一个 Session、按消息恢复（ADR 0023）。未覆盖：真实钉钉网关（阶段 0 已验）、真实 GitHub API、外部 PR 审查、目录回收与崩溃恢复（阶段 2）。

### 阶段 2 · 独立审查与异常

外部 PR 只读审查；事件去重/乱序、并发锁、重启恢复、回执丢失、失败上限、目录回收。对应 AT-04/06/07/08/10/11/12/13/14/16。

> **状态（2026-12-19）**：**已实现并通过隔离集成验证**。决策见 `docs/adr/0002-stage2-review-and-recovery.md`；证据见 `tests/host/stage2.test.mjs`（当时的 stage-2 harness 用 mock LLM + 假 `gh` + 本地签名 webhook 在隔离 `DSH_HOME` 下跑通；harness 脚本已从版本库移除，见 ADR 0042）：
> - 外部 PR 审查：detached `.worktrees/pr-<n>` 固定待审提交；2026-12-20 起与 work Run 一样以 `danger-full-access` 运行、工具集完整，审查行为由 `prompts.review` 配置文本说明（ADR 0006）。评审 Run 结束时插件依据 Run 报告自动在 PR 上发布一条评审结论评论（被评审 commit、结论、摘要与发现；`superagent_review_comment` CallIntent 去重并抑制回显），不依赖 Worker 自行调用 `superagent_comment`。
> - 来源判定：已确认的 `superagent_create_pr` CallIntent 回执，**或** PR `headRef` 等于本工作区某个 work Run 的 `branch`（Worker 直接用 `gh pr create` 开 PR 的情形），使 PR Ticket `source.kind='run'`；事件先到、回执未落时标 `provenance-unknown` 挂起而不误开审查；回执到达后归并同一 Ticket；正文 Issue 引用只建上下文链接。
> - 事件：delivery 重放为 duplicate；ISO 时间戳按同类比较，旧提交的 CI 失败与同 head 的 synchronize 被识别为过时；自身评论按 CallIntent `commentId` 抑制。
> - 锁与并发：Ticket/分支锁覆盖 `queued`+`running`，`maxConcurrency` 改为排队而非拒绝（观测到 2 并发）；Run 结束时该 Ticket 的挂起事件合并为下一轮 Run。
> - 重启：`running` Run 置 `interrupted`（Ticket `needs_human`），未确认的 PR 创建 intent 先查平台（确认则关联，否则 `unknown`）；未投递 IM 消息重启后重放；`queued` Run 继续排队。计划内插件停止（配置保存重载）打断了 Run 时记为 `interruptedBy: shutdown`，下次启动核对无未确认外部动作后自动重新排队；`needs_human` Ticket 可在面板重新排队（操作员核对副作用后），Issue 的评论或重新打开也会重新准入。**Update（2026-12-31）**：当时「保存配置导致插件重载」的路径已不存在——配置改由插件自己写 `settings.json` 并就地生效，不再重载插件、不再打断 Run（ADR 0043）；`interruptedBy: shutdown` 仍保留给进程退出等计划内停止。
> - 失败上限：`failed` 与非 `waiting` 的 `unverified` 计入 `retryLimit`，到限置 `needs_human`；`waiting` 报告不耗重试。
> - 目录回收（ADR 0018）：生命周期结束后，在无在途 Run、无活 Session 指向该目录、`git status` 干净、无其他开放票据依赖时用 `git worktree remove`（不用 `--force`，先 `git worktree prune`）回收；未合并关闭、失败超过保留期、释放后的 base 快照、目录缺失的记录都会被回收；脏目录和活 Session 保留现场并记原因。
> 未覆盖：真实 GitHub API；真实钉钉网关（阶段 0 已验）；多实例并发。

### 阶段 3 · 三平台兼容性验收

GitHub、GitLab、Gitea 分别跑核心场景，记录版本、通过项、限制与缺口（AT 全部；AT-15 合并与关闭）。

> **状态（2026-12-19）**：**已实现**。新增 GitLab / Gitea 的 ForgePort（REST API）与 webhook 验签/归一化，按平台路由（`/superagent/github`、`/superagent/gitea`、`/superagent/gitlab`）；`WorkspaceBinding.project` 支持 `forge/host/apiUrl/tokenRef`。证据与限制见 `docs/research/stage3-git-platforms.md` 与 `tests/host/platforms.test.mjs`（当时的 stage-3 harness 脚本已从版本库移除，见 ADR 0042）：
> - Gitea：本地真实 Gitea 1.22.6 跑通 Issue 标签准入 → Run → Worker 开 PR → 外部 PR 只读审查 → Review 修复 → 人工合并 → 票据更新/目录回收；审查提交拉取 `refs/pull/<n>/head`。**限制**：Gitea 1.22 无 CI 状态 webhook，CI 失败不自动触发修复。
> - GitLab：本地真实 GitLab CE 17.10.0 跑通同一核心流程（真实 REST 与 Issue/MR/Note Hook，`X-Gitlab-Token` 校验）：标签准入 → Run → MR !1（来源 `run`）→ reviewer note 触发修复 → 外部 MR !2 只读审查 → 未合并关闭保留现场 → 人工合并 → 回收；审查提交拉取 `refs/merge-requests/<n>/head`。另有 REST v4 stub 版 harness 用于离线回归。
> - GitHub：沿用阶段 1/2（假 `gh` + 本地签名 webhook），本次未回归到真实 API。
> - AT-15：合并与未合并关闭分别记录（`pr_merged` → `externalState=merged`、`pr_closed` → `closed`），相关 Issue 以真实 Issue 事件状态为准。

### 阶段 4 · 主动轮询（取代 webhook）

> **状态（2026-12-19）**：**已实现**。移除入站 webhook 路由与 webhook 密钥字段；插件按 `pollIntervalMs` 主动调用各平台 API（GitHub `gh api`、GitLab REST v4、Gitea REST v1），以快照 diff 产出与原 webhook 相同的事件，事件 id 稳定可去重。首次轮询只记录开放 Issue/PR 基线、不补发旧事件；失败保留游标并退避。决策与端点清单见 `docs/adr/0005-poll-git-platforms.md` 与 `docs/research/polling-git-platforms.md`；测试见 `tests/host/polling.test.mjs` 与 `tests/host/platforms.test.mjs`（各平台 poll 拉取）。Gitea 的 CI 状态改为每次轮询读取 commit status，失败 CI 可触发修复 Run。

### 首版范围之外

跨工作区分派、跨仓库研发、独立模型客户端、重复 Issue 管理系统、预设多角色编队、常驻 Worker、IM 直接调度开发、独立审批中心、自动合并、发布部署（需求 §8）。

---

## 11. 与需求的差异与开放问题

1. **`dispose()` 后会话日志**（E2 已验）：`dispose()` 后 Agent 与 Session 都从 `agents`/`sessions` 移除，但持久日志仍可经 `sessionController.events/state` 读到（E2 观测到 39 条记录）；重启后同样可读（`source:'prepared'`），且重启不会自动恢复任何 Agent（`agents.list()=0`）。可读不等于应当依赖：Run 的权威证据仍由插件自己的记录库自存（`CallIntent`、`tool/call`/`tool/result` 摘要、报告）。另：自行 `agents.resume({resumeSessionId})` 时**必须在 setup 里重新 mount 预设**，否则模型请求工具表为空；或改用 `sessionController.resolveAgent(id)`。
2. **无公开「释放 Session」**：只能自建 handle（§3）；若未来 Remote 暴露释放接口再切换。
3. **工具限制边界**（E3 已验）：`tools.restrict({deny:['bash']})` 在该 Agent 的下一次模型请求生效（32 个工具、不含 `bash`），不影响其它 Session；不追溯已发出的请求。另：`turn/end.reason=completed` 不代表业务成功（deny 或只读拒绝后仍是 `completed`），`ask` 在无本地应答者时使 `state().pendingInput=['approval']`、`wait()` 返回 `input-required`；只读沙箱会提示可 `sandbox_permissions` 提权，所以「只读审查不能写」必须同时去掉写工具。详见阶段 0 报告。
4. **Gitea 事件能力**：webhook 支持范围（Issue/PR/评论/CI）与幂等键需在实现时逐项核对；CI 能力缺失时明确标为未验证，不能当通过（需求 §8）。
5. **钉钉开放问题**（钉钉调研 §9）：`msgParam` 逐模板字段、单聊发送权限点名称、同应用是否只能一个机器人、Stream 同应用多客户端投递语义（随机还是广播，影响能否多实例）、企微回调幂等键。实现前在开发者后台确认；首版不依赖多实例。
6. **钉钉月度配额**（标准版 3000 次/月）：设计上单连接、去重、限速、抑制回声；是否需要提醒升级配额待定。
7. **需求 §4.2 的 PR 来源判定** 依赖 `CallIntent` 匹配；回执与事件的合并窗口、头 SHA 更新后的匹配（force-push）需补规则。
