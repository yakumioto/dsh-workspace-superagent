# DSH 宿主能力调研（面向 dsh-workspace-superagent）

调研日期：2026-12-19（Asia/Shanghai）。对象：本机已安装的 DeepSeek Harness **0.3.0-rc.1**。

路径缩写：
- `$DSH` = `/home/mioto/.npm-global/lib/node_modules/@deepseek-ai/dsh`（含 `docs/` 中文文档与 `node_modules/@deepseek-ai/*` 全部包，每个包同时带 `src/`（TS 源码）与 `lib/`（编译产物））。
- `$PKG` = `$DSH/node_modules/@deepseek-ai`。
- 文档行号指 `$DSH/docs/...` 中文版；源码行号指 `$PKG/<包>/src/...`（未特别说明时）。

标注约定：
- **【文档明确】** = `docs/` 或包 `README.zh.md` 原文如此写。
- **【源码可见】** = 源码直接可读、给出路径与行号。
- **【未找到】** = 在本机安装的文档与源码中未找到相应能力/字段；不代表上游后续版本没有。
- **【推断】** = 基于上述事实的推理，未经运行验证。

对应需求文档：`/home/mioto/.dsh/attachments/v1/files/87/87ef80d83165b182b1b0e0cff4552672aaf01700fec9fdb1edeccbb043ae20a4/dsh-workspace-superagent-requirements-v2.1.md`（重点 §2.1/§2.2、§3、§7、§10）。下文「需求 §N」指该文档章节。

---

## 0. 结论摘要

1. **Workspace 是纯注册表记录，不拥有任何进程。** 它只有 id、规范路径、标题和会话账本（`docs/subsystems/workspace.zh.md:130`）；新建 Workspace 记录不会启动会话、Bot 或监听器。插件可通过 `ctx.workspaceRegistry` 枚举/创建/删除。
2. **会话的「成员资格」由 Workspace 的 `sessionIds` 账本决定，header `cwd` 只是接入时的校验。** `attachSession` 校验 header cwd 与 workspace 路径一致后把 id 记入账本（`$PKG/dsh-workspace/src/entity.ts:123`），`detachSession` 只是从账本移除，不改 Session 日志。`sessionController.create` 的 `workspaceId` 与 `cwd` 互斥（`$PKG/dsh-api-session-controller/src/types.ts:211-220`，`lib/index.js:655`）；传 `cwd` 创建的 Session 不进入任何 Workspace 账本。GUI「新会话」只从账本里的空白成员中复用，见 ADR 0008。因此「同一 Workspace 内多个 Session 各自用 worktree 目录」的做法是：先用 `workspaceId` 创建并加入 Workspace，再用 `ctx.workingDirectory.set(agent, path)` 迁移当前执行目录——成员资格不变，执行目录变。
3. **每 Session 独立工作目录是受支持的一等能力。** `dsh-working-directory` 用 Session 投影维护「当前执行目录」，只有 Host 操作能移动它；文件工具、bash、项目规则（AGENTS.md）发现、沙箱边界、文件视图都随它更新（`docs/capability-seams.zh.md:839`）。`cwd` 与 workspace 根可以不同。
4. **Worktree 运行时存在但默认目录不是 `.worktrees/`。** `dsh-experimental-worktree` 提供 `ctx.worktrees`，`directory` 配置默认 `.agents/worktrees`、`retainOnArchive` 默认 `false`，创建/进入/离开由 Host 调用并切换调用方 Session 的工作目录（`$PKG/dsh-experimental-worktree/src/index.ts:103,109-123,181,245,269`）。它要求**活的 `Agent` 引用**，且会话归档时可能自动回收干净的工作树。需求 §6.1 的 `.worktrees/` 布局需通过配置 `directory: '.worktrees'` 或由插件自管目录实现。
5. **「轮次完成」有可靠的持久信号，但「业务完成」没有。** `turn/end` 携带 `TurnEndReason`（`completed` / `aborted{reason}` / `blocked` / `error{error}`）（`$PKG/dsh-session/src/types.ts:201-233,298`）。`agent/status` 的 `running` 是「整个驱动器排空区间」，可能跨多轮，**不能证明某一轮仍打开**；`whenIdle()` 观察整个 agent（`docs/subsystems/core.zh.md:199`）。这与需求「收到消息、Session 空闲均不足以证明业务完成」一致。
6. **结果收集靠 Session 日志事件。** `assistant/message`、`tool/call`（含 `callId/name/arguments`）、`tool/result` 都记入 Session 日志（`$PKG/dsh-session/src/types.ts:341-375`）；插件用 `ctx.on('session/event')` 或 `sessionController.follow/events/wait` 订阅。注意 `turn/end` 不等待写盘检查点，读持久存储前需自行 `flush`（`types.ts:291-296`）。
7. **会话的「释放」没有公开 Remote。** `sessionController` 没有 delete/close 方法；只有创建者持有的 `AgentHandle.dispose()` 能停循环、注销 Agent、移除会话（`$PKG/dsh-agent/src/index.ts:184-195`）。`workspaceController.archiveSession` 是归档（可 `stopActivity`），不释放 Agent。插件若要「每 Run 新建 Worker、结束释放」，需在插件内自己持有 `ctx.agents.create` 返回的 handle。
8. **插件工程形态完整。** bundle 通过 `package.json` 的 `dsh.bundle.patch` + `cordis.patch.yml` 插入 Host 插件；导出 `apply(ctx, config)`（可带 `inject`、`Config`）。HTTP 用 `ctx.webServer.register`（可设认证策略）；持久化用 `ctx.storageDomain.open(defineDomain(...))`；工具用 `ctx.tools.register`，拦截用 `tools/pre-execute`（`allow/deny/cancel/ask`）、`tools/execute`、`tools/post-execute`（`accept/block`）；单会话工具集用 `ctx.tools.restrict`（`allow/deny`）。
9. **IM 侧没有随 0.3.0-rc.1 发布的内置 Bot 通道。** 官方 catalog 里的 `dsh-feishu/dsh-wecom/dsh-dingtalk/...` 是「Connectors」（让 Agent 调用外部服务 CLI/工具），不是常驻机器人消息桥，且本机未安装。设计文档中另有实验性 `ctx.im` / `ctx.imConnector`（lark/qq bot 宿主，`docs/capability-seams.zh.md:817-819`），但对应包不在本机安装中。本机 `dsh-push-notify` 只是**出站**推送（Bark + ntfy）。本项目需自建 Webhook/长连接接收（用 `ctx.webServer.register`）。
10. **Git 平台 seam 有 GitHub、GitLab，没有 Gitea。** `dsh-forge` 服务 + `dsh-experimental-forge-github`、`dsh-forge-gitlab`、`dsh-experimental-forge-session`；需求 §1 的 Gitea 需插件自行处理（或直连 Gitea API）。

---

## 1. Workspace 模型与会话寿命

### 1.1 Workspace 是什么

**【文档明确】** `docs/subsystems/workspace.zh.md:130`：`WorkspaceRegistry` 拥有注册与解析；`create(path, title?)` 要求完全限定路径并规范化，拒绝不存在的路径或非目录；规范路径已存在时原样返回既有实体；否则创建一条记录并前插到持久顺序中；`get(id)` / `list()` 是同步缓存读取；`resolveByPath(path)` 只解析不创建；`delete(id)` 只移除注册记录、顺序条目和会话账本——**目录、文件、实时会话和已持久化日志一概不动**，这些会话变为 Ungrouped。

**【文档明确】** `docs/subsystems/workspace.zh.md:132`：会话的 cwd 在创建时由创建者赋予，而不是由本注册表赋予——API 网关从所选工作区的 `path` 解析新会话的 cwd，先创建会话使 cwd 落入其不可变的 `SessionHeader`，再调用 `attachSession`，后者会把已存储的 header cwd 与工作区路径重新校验一遍。首次成功启动时，注册表仅凭已持久化的 header（`id`、`cwd`、`createdAt`）把规范 cwd 有效的会话按目录分组为工作区；此后创建的会话只能通过 `attachSession` 加入工作区。

**【源码可见】** `$PKG/dsh-workspace/src/index.ts`：
- `create(path, title?)` :341（内部 realpath 规范化后 `createCanonical` :480）
- `initializeDefault(resolveDirectory)` :361（仅当注册表空且无任何会话历史才创建，返回 workspace 或 undefined）
- `get(id)` :385、`list()` :395
- `$PKG/dsh-workspace/src/entity.ts:110-112`：`sessionIds` 过滤器 `this.record.sessionIds.filter(id => this.host.candidateMatches(id, this.record.path))`
- `$PKG/dsh-workspace/src/entity.ts:123` `attachSession(sessionId)`：校验 `cwd !== this.record.path` 抛 `cannot attach session '...' to workspace '...': its cwd resolves to '...'`
- `$PKG/dsh-workspace/lib/index.js:427` `candidateMatches: (id, path) => this.sessionPaths.get(id) === path || this.missingSessionPaths.has(id)`；:1011-1018 `indexHeader` 用 header cwd 建 `sessionPaths`；:1038 过滤告警 `canonical cwd '${path}' differs from workspace path '${record.path}'`

**结论**：Workspace 就是「规范目录 + 标题 + 会话账本」的持久记录。它本身不产生模型上下文、工具、提示词或会话事件（`docs/subsystems/workspace.zh.md` 的描述），所以为 worktree 目录额外登记 Workspace **不会**额外启动主会话、Bot 或监听。

### 1.2 插件如何枚举 / 操作 Workspace

**【源码可见】** Host 端：
- 服务：`ctx.workspaceRegistry`（`$PKG/dsh-workspace/src/index.ts`，:341 起的 `create`、:385 `get`、:395 `list`）。
- Remote 层（客户端/外部用）：`$PKG/dsh-api-workspace-controller/src/index.ts:57` `class WorkspaceController extends TypertRemoteService`，:74 `super(ctx, 'workspaceController', { namespace: 'workspace' })`；`@Remote` 方法：`create` :92、`initializeDefault` :105、`rename` :121、`delete` :131、`insertBefore` :141、`insertSessionBefore` :151、`archiveSession` :161、`unarchiveSession` :171、`archiveAllSessions` :183、`pinSession` :195、`unpinSession` :205、以及一个 stream :221。
- 归档会写「注册表全局的持久化集合」；`archiveSession(sessionId)` 先经 `workspace/session-activity` waterfall 询问是否还有活跃工作，非空则拒绝；`archiveSession(sessionId, { stopActivity: true })` 跳过检查、写入归档、再派发 `workspace/session-stop`（`docs/subsystems/workspace.zh.md:144,173`）。已归档会话会被 `agent/pre-step` 门禁阻止跑模型步。

### 1.3 Session 与 Workspace 绑定

- 成员资格由 **`SessionHeader.cwd`** 决定（不可变）：`payload.cwd` 与 workspace 路径比对（见上）；`workingDirectory` 迁移当前执行目录**不改变**成员资格。
- 会话头结构：`$PKG/dsh-session/src/types.ts:97` `SessionHeader`，:112 `readonly cwd?: string`。
- 持久化文档：`docs/subsystems/persistence.zh.md` 描述 header 携带 cwd、不进事件日志。

### 1.4 用代码创建 / 恢复 / 关闭 Session，并给初始 prompt

**创建**（**【源码可见】**）：
- Host 服务直接：`ctx.agents.create(options)`（`$PKG/dsh-agent/src/index.ts:454`），返回 `AgentHandle`；选项 `CreateAgentOptions`（:67-88）：`{ sessionId, meta?: { cwd?, parentSession?, isSeeded?, origin?, delegationDepth?, agentPreset? }, inheritedEventCount?, seed?, ... }`。另有 `resume` :473、`createFromData` :489、`register` :523、`get(id)` :648、`list()` :656。
- 经 Remote：`ctx.sessionController.create(request)`（`$PKG/dsh-api-session-controller/src/index.ts:238` → `commands.ts:119`）。
- `SessionCreateRequest`（`$PKG/dsh-api-session-controller/src/types.ts:211-220`）：
  - `workspaceId?`：Session 加入的 Workspace，与 `cwd` 互斥；
  - `cwd?`：未指定 Workspace 时 Session 自己的目录；
  - `sessionId?`：可复用的空白 Session 身份，或无存储时新会话的身份；
  - `agentPreset?`：Session 使用的预设。
- 两者同传会抛 `gateway/bad-request`「session.create accepts workspaceId or cwd, not both」（`$PKG/dsh-api-session-controller/lib/index.js:655`）。
- 带 `workspaceId` 创建路径：取 `workspace.path` 作 cwd → `ctx.agents.create` → `workspace.attachSession(sessionId)`；失败抛 `session/workspace-attach-failed`（`lib/index.js`）。
- 内部 `createAgent`（`$PKG/dsh-api-session-controller/src/agent.ts:439-453`）：`this.ctx.agents.create({ sessionId, agentOptions, meta: { cwd: await this.canonical(cwd), agentPreset? }, setup })`；目录不存在时会 `mkdir -p`（:441）。
- 拒绝：`hasApiSessionSubagentOwner`（`agent.ts:104`）——`session.header.origin === 'subagent'` 的会话归子代理路由，普通 controller 拒绝。

**远程方法总表**（`$PKG/dsh-api-session-controller/src/index.ts`）：`list` :213、`search` :227、`create` :238、`selectModel` :248、`rename` :258、`fork` :270、`prompt` :281、`attachment` :313、`updateQueue` :323、`cancel` :333、`page` :345、`events` :356、`observeEvent`(stream) :367、`observeProjections`(stream) :378、`state` :389、`observeState`(stream) :400、`wait` :411、`follow`(stream) :423、`projections` :434、`control`(stream) :444。另有非 `@Remote` 的 `resolveAgent(sessionId): Promise<ApiSessionAgentResult>` :203（`agent.ts:90-93` `{ agent } | { error: RemoteError<'session/not-found'|'session/agent-busy'|'session/writer-held'|'gateway/internal'> }`）。

**初始 prompt**：
- 服务端：`ctx.sessionController.prompt(request, signal)`（`index.ts:281` → `commands.ts:346`）；Session 级 `agent.followup(message)` / `agent.steer(message)` / `agent.inject(message)`（`$PKG/dsh-agent/src/runtime-types.ts:191-203`：`cancel(cause, options?)`、`whenIdle()`、`runMaintenance(task)`、`send(message, target, wakeup)`、`followup`、`steer`、`inject`）。
- `followup()` 不返回句柄；其 `MessageId` 标识的是 inbox 插入/认领/丢弃，而非之后轮次结束（`docs/subsystems/core.zh.md:199`）。
- 用 `agent.inject(message)` 可以把消息直接放入当前请求上下文而不开启新轮（参考实现用于通知）。

**恢复**：
- Host：`ctx.agents.resume(options)`（`index.ts:473`）。
- SDK/JSON-RPC：`session/resume { sessionId }` 用 `agents.resume()` 加载历史并修复被中断轮次，保留起始和当前有效目录，不发新输入；子代理会话被拒（`$PKG/dsh-sdk-jsonrpc-server/README.zh.md:32`）。
- 注意：`sessionController.create` 的 `sessionId` 若指向「空白 + 未归档 + 已是成员」的会话会**复用**它；要保证「全新 Worker Session」需生成新 id（`types.ts:216-217` 注释）。

**关闭 / 释放**（**【未找到】** 公开入口）：
- `sessionController` 无 delete/close/release 方法；`dsh-session-store` 无 deleteSession/archive（源码检索无）。
- `Context.agents.get(id)` 只返回裸 `Agent`；`AgentHandle` 仅创建者持有（`$PKG/dsh-agent/src/index.ts:184-195` 注释：`dispose()` 停循环、等退出、注销 agent、从 store 移除 session，最后解开 scoped world）。
- 可选相关：`workspaceController.archiveSession(id, {stopActivity:true})` 归档（阻止后续模型步，不 dispose）；`session/disposed` 事件（`docs/subsystems/session.zh.md:1717`）、`session/created`（:1691）、`session/event`（:1739）；`sessionController` 有 `cancel`（:333）→ `agent.cancel(cause, options?)`。
- 实验性 bundle `@deepseek-ai/dsh-session-auto-resume`（`$PKG/dsh-session-auto-resume/README.zh.md`，默认关闭）：Host 重启后对运行中被中断的普通会话续跑/询问。与本项目「重启后核对旧执行再开新 Run」相关，但不是所需机制本身。
- **实现含义**：插件若要「Run 结束释放 Worker」，应自己在插件内调用 `ctx.agents.create` 并保存返回的 `AgentHandle`，结束时 `dispose()`；或用 `archiveSession` 阻止后续运行（不彻底）。若坚持走 Remote `create`，则无法从插件拿 handle 释放。

**Agent 状态**（**【源码可见】** `$PKG/dsh-agent/src/runtime-types.ts:191-203`）：
```ts
interface Agent {
  readonly options: AgentOptions
  readonly session: Session
  readonly model: Model
  readonly inbox: Inbox
  readonly status: AgentStatus
  readonly ctx: Context
  cancel(cause: AgentCancelCause, options?: CancelOptions): void
  whenIdle(): Promise<void>
  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>
  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void
  followup(message: UserMessage): void
  steer(message: UserMessage): void
  inject(message: UserMessage): void
}
```
`AgentStatus`：`docs/subsystems/core.zh.md:152` 起；`docs/subsystems/core.zh.md:199` 明确「`running` 描述整个驱动器的排空区间……`whenIdle()` 观察的是整个 agent，因此只有当调用方明确拥有从回执到空闲的这段区间时，才能把它称为一次 run」。

---

## 2. 每个 Session 独立工作目录

### 2.1 SessionHeader.cwd 与「当前执行目录」是两层

**【文档明确】** `docs/capability-seams.zh.md:839`：`ctx.workingDirectory` — 「一个 Session 投影维护当前执行目录，只有 Host 操作能移动它。文件系统验证变更，用户上下文报告变更。模型工具基于当前目录解析路径，沙箱边界、文件视图和文件发现也随目录更新。原始元数据保持不变。」依赖方包括 `tool-fs`、`tool-bash`、`tool-pwsh`、`subagent`、`sdk-jsonrpc-server`、`sandbox-policy`、`api-workspace-files`、`api-terminal-controller`、`workspace-changes`、`file-reference-local`、`tool-skill`、`agent-instructions`、`tool-lsp`、`working-directory-context`、`harness-dev-context`、`cli-account`。

**【文档明确】** `$PKG/dsh-working-directory/README.zh.md`：与 `fs`、`sessionProjections` 一起挂载；`defaultDirectory` 为无原始目录的 Session 指定绝对回退目录；每次提交的变更会给模型排一条用户上下文通知（`The working directory changed from <previous> to <directory>.`）；当前目录消失、原始项目仍存在时恢复回原始项目；`get(session)` 读记录目录；`host(session)` 读最后一次 `workspace-root/change` 选定的执行主机（本地运行时为 undefined）。`dsh-working-directory-context` 在每次模型请求中提供 `Current working directory` 运行时上下文行。

**【源码可见】** `$PKG/dsh-working-directory/src/index.ts`：
- `static inject = ['fs', 'sessionProjections']` :102；`super(ctx, 'workingDirectory')` :118
- `get(session)` :163、`host(session)` :174、`ensure(agent, signal?)` :187、`set(agent, path, signal?)` :224
- `set` 提交 `agent.session.append('workspace-root/change', { cwd: directory })` 后 `agent.inject(notice)`；`ensure` 在目录消失时回退到 `agent.session.header.cwd ?? defaultDirectory`
- `lib/index.js:38` 注释：「Only Host operations move it … the `working-directory/change` events of a log written while the model could move the directory do not move it」
- 沙箱边界随之迁移：`$PKG/dsh-sandbox-policy/src/index.ts:244` `const cwd = this.ctx.get('workingDirectory')?.get(session) ?? session.header.cwd` 作为 `workspace-write` 的 `workspaceRoot`；`sandboxPolicy.resolve()` 优先级：批准模式 > `sandbox/mode` 事件 > defaultMode（:221-236）。

### 2.2 能否同一 Workspace 下不同 Session 用不同 cwd（worktree）？

**能，但要分两步**（【源码可见】）：
1. 用 `sessionController.create({ workspaceId, agentPreset })` 创建（cwd 先落成 workspace.path，通过 `attachSession` 校验，成为 Workspace 成员）。
2. 拿到活 Agent 后，用 `ctx.workingDirectory.set(agent, worktreePath)` 迁移当前执行目录。因为成员资格看 header cwd，成员关系保持；执行目录、工具解析、AGENTS.md 发现、沙箱边界都跟着走。

或者：`sessionController.create({ cwd: worktreePath })` 直接创建——此时 Session **不属于**任何 Workspace（不会 `attachSession`），在 Workspace 会话列表中不显示（`candidateMatches` 比对 header cwd）。之后只能通过 `workspaceRegistry` 的 `attachSession`（会校验 header cwd 相等而失败）。所以不建议走这条路，除非不要求 Workspace 归属。

**注意**：
- `ctx.workingDirectory.set` / `worktrees.*` 需要**活的 `Agent` 引用**，所以插件要通过 `ctx.sessionController.resolveAgent(sessionId)` 或自己持有 handle 获取 agent。冷态 Session 无 `set` 入口。
- 需求 §10 第 1 问的「若需要按目录登记 workspace，需验证执行目录不会额外启动主会话、Bot 或事件监听」——Workspace 记录本身无进程/无模型可见内容（§1.1），但**把工作树目录登记成 Workspace 并非必要**；用 `workingDirectory.set` 即可，不动注册表。

### 2.3 Worktree 运行时（`dsh-experimental-worktree` / `dsh-experimental-tool-worktree`）

**【源码可见】** `$PKG/dsh-experimental-worktree/src/index.ts`：
- `static inject = ['workingDirectory', 'fs', 'subprocess', 'sandbox', 'sandboxPolicy', 'sessionProjections']` :103
- `super(ctx, 'worktrees')` :124；Config :108-114：`retainOnArchive` 默认 `false`、`directory` 默认 `.agents/worktrees`、`namePrefix` 默认 `dsh-`、`gitCommand` 默认 `git`、`nodeCommand` 默认 `node` 等
- 方法：`create(agent, request = {}, signal?, onPhase?)` :181、`restore(...)` :214、`enter(agent, request, signal?)` :245、`exit(agent, signal?)` :269、`cleanupOf(sessionId, revision)` :293
- 类注释：创建受保留的 Git worktree、把 Session 移入/移出、在 Session 日志中记录每次创建与进入，并在**创建它的 Session 归档时**回收干净且未被引用的检出。
- 写权限：`$PKG/dsh-sandbox-policy-git/src/index.ts:2-3,89` 通过 `ctx.sandboxPolicy.registerWritableRoot(session, directory)` 给 linked worktree 的共享 Git 目录授予写权限。
- 工具：`enter_worktree({ name?, from? })` / `exit_worktree()`（`$PKG/dsh-experimental-tool-worktree/README.zh.md`；工具说明 `docs/tool-catalog.zh.md:57`「在 Web 和 Desktop 上通过变更请求与工作树组合包启用；其他 profile 可以选择独立组合包」）。
- 限制（`README.zh.md`）：工具只转字段、不执行 fetch；工作树池中已有同名的已登记工作树时调用把它移入（`created: false`），否则从 `from`（默认 HEAD）新建并进入；离开只把 Session 送回来源检出，目录与分支保留；关闭工具只有当 `enter_worktree`/`exit_worktree` 移除，已有目录与分支保留，已在工作树中的 Session 留在原处。
- **与需求 §6.1 的差距**：
  1. 默认目录 `.agents/worktrees`，不是 `.worktrees/` → 需配置 `directory: '.worktrees'`，或由插件自行 `git worktree add` 并只用 `workingDirectory.set`。
  2. 命名与分支由运行时生成（`namePrefix`/分支规则），没有「Issue #42 → `.worktrees/issue-42` + `agent/issue-42`」这种外部指定的语义；`create` 可能从 `from` 新建分支，但具体分支名字段需再核对。
  3. 归档时自动回收（`retainOnArchive=false`）：与需求「未合并关闭或状态不明时保留现场、不得自动删除未合并分支」冲突 → 需 `retainOnArchive: true` 或干脆不用运行时、插件自管。
  4. 运行时把创建记录写入**创建者的 Session 日志**；新 Worker (全新 Session) 要「接续同一目录」，直接 `workingDirectory.set(agent, existingPath)` 即可（不依赖运行时）；`restore` / `enter` 对已有已登记工作树的复用语义需再核对。
  5. `create/enter/exit` 都要求活的 `Agent`。

**结论**：需求 §2/§6 的「每 Worker 独立目录（`.worktrees/<slug>`）、新 Worker 接续同一目录」**宿主能力支持**；推荐插件自管目录 + `ctx.workingDirectory.set`（可控命名、不自动回收），或配置 worktree 运行时 `directory: '.worktrees'` + `retainOnArchive: true`。两者都要使用「活 Agent + Host 操作」模式。

### 2.4 沙箱 / 规则 / 文件是否真的跟着走

- `tool-fs`、`tool-bash`、`tool-pwsh`：路径基于当前目录解析（`capability-seams.zh.md:839` 依赖方列表）。
- `agent-instructions`（AGENTS.md）与 `tool-skill`：`host(session)` 决定检出目录（`dsh-working-directory/README.zh.md`）。
- `sandbox-policy`：`workspaceRoot` 取当前工作目录（`sandbox-policy/src/index.ts:244`）。
- `subagent`：子代理从调用方的工作区目录启动（子代理不再接受 `cwd`，见升级说明）；`workingDirectory` 是 `subagent` 的依赖方。
- `api-workspace-files`、`api-terminal-controller`、`workspace-changes`、`file-reference-local`、`tool-lsp` 都依赖当前目录。

---

## 3. 执行信号与结果收集

### 3.1 轮次生命周期与事件

**【源码可见】** `$PKG/dsh-session/src/types.ts`：
- `turn/start` :289 `{ turn: number }`
- `turn/end` :298 `{ turn: number; reason: TurnEndReason }`；注释 :291-296：「该轮没有进入 step 就没有 step/start 或 step/end。循环在轮边界不等待 flush：`dsh-session-checkpoint-policy` 拥有逐请求的持久检查点，读取存储的消费方在 `whenIdle()` 之后自行 flush。」
- `step/start` :300、`step/end` :302
- `user/message` :310、`assistant/message` :341、`tool/call` :361 `{ turn, step, callId: ToolCallId, name, arguments }`、`tool/result` :375
- `TurnEndReasonMap` :201-213：`completed`、`aborted { kind:'aborted'; reason: TurnEndCancelCause }`、`blocked`、`error { kind:'error'; error: LlmFailure }`（插件可经 declaration merging 扩展）

**【文档明确】** `docs/subsystems/core.zh.md`：
- `agent/status` — emit :1084（签名 :1098）：`(this: Scoped<Agent>, payload: { agent: Agent; status: AgentStatus }) => void`
- `agent/error` :939、`agent/pre-step` :1029、`agent/turn-stopping` :1107
- `core.zh.md:372`：取消原因随 `turn/end` 的 `{kind:'aborted', reason: TurnEndCancelCause}` 持久化
- `docs/agent-lifecycle.md` 流程图：`agent/status` running → `turn/start` → `step/end` → `turn/end` → `agent/status` idle

**【文档明确】** `docs/subsystems/tools.zh.md`：`tools/change` :991、`tools/execute` :1017、`tools/post-execute` :1041、`tools/pre-execute` :1066；`docs/subsystems/approval.zh.md:152` `approval/request`；`docs/subsystems/session.zh.md:1691` `session/created`、:1717 `session/disposed`、:1739 `session/event`。

**【文档明确】** `docs/subsystems/persistence.zh.md:106`：`session/event` 是同步通知，后端 write-behind 批处理；header 携带 cwd 不进事件日志。

### 3.2 判断完成 / 失败 / 取消

| 需求 | 信号 | 说明 |
|---|---|---|
| 正常完成 | `turn/end.reason.kind === 'completed'` | 持久记录；插件 `ctx.on('session/event')` 或订阅 `state`/`wait` 可见 |
| 失败 | `turn/end.reason.kind === 'error'`（`LlmFailure`）；另有 `agent/error` 事件 | `error` 是结构化失败：`LlmError` 事实或 `{message, code}`（`types.ts:207-213`） |
| 阻塞 | `turn/end.reason.kind === 'blocked'` | — |
| 取消 | `turn/end.reason = { kind:'aborted', reason }`；`sessionController.cancel`（:333）→ `agent.cancel(cause, options?)` | 取消原因随终态持久化（`core.zh.md:372`） |
| 需要输入 | `sessionController.state()` 的 `pendingInput: 'approval'\|'question'\|'other'[]`（`$PKG/dsh-api-session-controller/src/types.ts:544-556`）；`wait` 返回 `reason: 'input-required'`（:578-582） | 审批/提问挂起 |
| 空闲 | `agent/status` idle、`sessionController.wait` 返回 `reason: 'idle'` | **不能证明某轮成功**（`core.zh.md:199`） |

**`sessionController.wait`**（`\$PKG/dsh-api-session-controller/src/types.ts:562-582`）：`SessionWaitRequest { sessionId, timeoutMs?, afterSeq?, maxMessages? }`（timeout 默认 30 秒）；返回 `SessionWaitValue { reason: 'idle'|'input-required'|'timeout', state: SessionState, output: SessionWaitOutput{ records, truncated } }`。
**`follow`**（:489-498）：`SessionFollowFrame = { type:'snapshot', header, cursor, records, hasMore, projections, assistantStream? } | SessionEventEntry | { type:'assistant-stream', frame }`——先给基线快照再流式事件。
**`state`**：`SessionState { cursor, active, running, queue: SessionQueuedItem[] | null, pendingInput }`（:544-556）。

**「轮次完成」的可靠性限制**（`core.zh.md:199`）：`running` 跨连续排队轮次；`whenIdle()` 观察整个 agent。插件要把它当作「一次 run」的边界，必须**自己拥有**「发送 → 空闲/终态」这段区间（例如自己创建 Worker 且只投一条 followup、同时监听 `turn/end` 事件配对 turn 编号），不能仅凭空闲判定。

### 3.3 收集本轮结果摘要

- 用 `ctx.on('session/event')`（或在 agent 自己的 scoped `ctx` 上）订阅；从事件流读 `assistant/message`、`tool/call`、`tool/result`（含 `callId`，用于与 `tools/execute`/`tools/pre-execute` 关联）、`turn/end`。
- 或 `sessionController.events(sessionId, ...)` / `follow` / `wait` 取记录。
- 或 `ctx.sessionQuery`（`docs/subsystems/session-query.zh.md`）冷读。
- 持久化：`ctx.sessions.get(id)`（`$PKG/dsh-session-store/src/index.ts:785`）、`list()` :789；读持久存储前在 `whenIdle()` 后 flush（见上）。
- **【未找到】** `Session` 对象上直接暴露 `events` 字段（源码检索无）；不要假设 `session.events` 存在。

### 3.4 取消与中断

- `sessionController.cancel(request, signal)`（`index.ts:333`）→ `SessionCancelValue`；最终落到 `agent.cancel(cause, options?)`。
- `agent.cancel(cause: AgentCancelCause, options?: CancelOptions)`（`runtime-types.ts:213`），`TurnEndReasonMap.aborted.reason: TurnEndCancelCause`。
- 进程重启：`session-auto-resume`（默认关闭，见 §1.4）可续跑被中断会话；本项目的「重启后先核对旧执行再开新 Run」需插件自己在持久存储记录在途 Run，并在启动时核对。

### 3.5 SDK / JSON-RPC 外部驱动

**【文档明确】** `$PKG/dsh-sdk-jsonrpc-server/README.zh.md`：
- `initialize` 握手：`approvalRequests=true` 时服务端向客户端发 `approval/request`，只接受 `allowed-once/rejected/cancelled`，否则 `unavailable`（:30）；`permissionMode` 可选（:34）。
- `session/prompt` 被接受后立即返回 `{ messageId }`，随后以 `session.event`、`session.status` 流式发出（:83）。
- `session/wait` 等受管理后代及根后续轮次完成；未知/已释放根拒绝（:85）。
- `session/resume { sessionId }`（:32）、`session/query`（:44）、`subagent.started/finished` 通知（:121）。
- 全程见 :83 起的协议描述。
- 用途：本项目插件运行在 Host 内，**优先用 Host 内服务 API**（`sessionController` / `agents` / 事件）；SDK/JSON-RPC 适合外部进程驱动或作为验证手段，而非插件内部首选。

---

## 4. 插件形式

### 4.1 bundle 与注册

**【文档明确】** `$PKG/dsh-agent-preset/skills/dsh-doc/references/host-plugin.md`：
- bundle 是 `package.json` 声明 `dsh.bundle.patch`（如 `{ "dsh": { "bundle": { "patch": "./cordis.patch.yml" } } }`）；patch 用 `- insert: [ { id, name, config } ]` 插入 Host 行。
- Host 插件导出两种形式之一：`export function apply(ctx, config) {}`（可带 `export const inject = [...]`、`export const Config`）或 default 导出 service class；资源用 `ctx.effect` / `ctx.on` 注册并返回清理；显示元数据在 `locale/en.json` 的 `meta.title/description/detail`、`icon`、`files`。
- 安装用 `plugin_manager install_bundle`（绝对路径）；`plex`/`$DSH_PROFILE`、`$DSH_PROFILE_DIR`；`dsh --profile "$DSH_PROFILE" --dump-config` 检查组合。
- `references/plugin-development.md`：design/review 只读不改。

**本机参考**：`~/.dsh/profiles/web/package.json` 的 bundles 含 `dsh-base`、`dsh-web-app`、`dsh-context`、`billion-context`、`dsh-push-notify`、`dshmarket`、`@yakumioto/dsh-workspace-settings`、`dsh-session-superagent`（`link:/home/mioto/.local/share/dsh-bundles/dsh-session-superagent`）等。

### 4.2 HTTP 服务/路由

**【源码可见】** `$PKG/dsh-host-webserver/src/index.ts`：`super(ctx, 'webServer')` :473、`register(route)` :520、`registerUpgrade(route)` :535、`registerFallback(fallback)` :552。
**【文档明确】** `$PKG/dsh-host-webserver/README.zh.md:63-75`：`register(route)` 支持 `exact`/`prefix`，route 含 `handler` 或 `resource`，认证策略含 `require...`（可用匿名或鉴权，具体取值见 README）。
**用途**：插件可以注册自己的 Webhook 接收路由（GitHub/GitLab/Gitea 回调、IM 回调/推送），或 `registerUpgrade` 处理 WebSocket。

### 4.3 持久化

**【文档明确】** `docs/subsystems/storage.zh.md`：标题结构 `ctx.storage`（:9）、声明领域（:49）、打开的领域（:114）、`ctx.storageDomain`（:145）、`domain/changed`（:149）、`Storage`（:182）、`DomainFacility`（:208）、`domain/*` 事件（:255）。
**【源码可见】** `$PKG/dsh-storage-domain/src/spec.ts:107` `export function defineDomain<S extends DomainSpec>(spec: S): S`；`src/index.ts:103` `async open<S extends DomainSpec>(spec: S): Promise<Domain<S>>`；`$PKG/dsh-storage-domain/src/spec.ts:91` `domainTable<K,V>(schema)`。
核心用法（参考 `session-auto-resume/README.zh.md`）：Host 半包 inject `storageDomain`，打开一个领域（如 `session_auto_resume`）存自有状态；`domain/changed` 是进程内通知。数据由 `dsh-storage` / `dsh-storage-json` 落盘（本机 `~/.dsh` 内）。
**建议**：Ticket / Run / Event / 去重游标用 `defineDomain` + Zod schema 存，别塞进 Session 日志。

### 4.4 工具注册与拦截

**【源码可见】** `$PKG/dsh-tools/src/index.ts:168` `register(tool: ToolDefinition): () => void`；:387 `getAll(scope?: ScopeKey)`；`$PKG/dsh-tool-session-control/src/index.ts:69-84` 示范 `ctx.tools.register(defineTool({ name:'session_send_message', host:'independent', ... }))`（该插件在 web-app 中 `disabled: true`，`$PKG/dsh-web-app/cordis.patch.yml:135-137`）。
**【文档明确】** `docs/subsystems/tools.zh.md:628`：`tools/pre-execute` 监听器 `(exec, next)` 返回 `PreToolDecision`；`tools/execute` 包装层返回 `ToolExecutionResult`；`tools/post-execute` 监听器 `(exec, result, next)` 返回 `PostToolDecision`。
**【源码可见】** `$PKG/dsh-tools/src/contracts.ts`：
- `PreToolDecision` :487-491：`{ kind:'allow' } | { kind:'deny'; reason; info? } | { kind:'cancel' } | { kind:'ask'; reason?; displayReason? }`
- `PostToolDecision` :492-495：`{ kind:'accept'; content?/value?; additionalContexts? } | { kind:'block'; feedback: ContentBlock[]; info?; additionalContexts? }`
- `ToolRestriction` :502-507：`{ readonly allow?: readonly string[]; readonly deny?: readonly string[] }`（对继承工具的交集过滤，不影响本 scope 自己的贡献）
- 单调执行 guard（:509 起）：所有 `tools/pre-execute` 后评估，返回原因即拒绝。

**对本项目的意味**（需求 §10 第 3 问）：`tools/pre-execute` 能在工具**执行前**看到 `exec`（含工具名与参数），可用来记录「意图」（例如 `git push`、PR 创建、评论）并 `deny`/`ask` 特定工具或参数；`session/event` 里的 `tool/call`（含 `callId`）与 `tool/result` 可用来关联「回执」。但 **没有**宿主内置的「外部动作意图—回执账本」，需要插件在 `pre-execute` 时落库（Run id、callId、目标分支/仓库），回来后核对平台。

---

## 5. 权限与隔离

### 5.1 沙箱

**【文档明确】** `docs/subsystems/sandbox.zh.md`：
- `SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'`（:20 起）；前两种为 `ConfinedSandboxMode`。
- 逐调用策略 `SandboxExecutionPolicy`（:51 起）：`mode`、`workspaceRoot`（`workspace-write` 可写根）、`additionalWritableRoots?`、`sessionId?`。
- 普通工具调用从调用会话的**当前工作目录**派生 `workspaceRoot`；`ctx.sandboxPolicy.resolve()` 接收活跃会话与可选的显式模式（:75）；只有受约束的执行会到达 `ctx.sandbox`。
- 强制执行完整性 `SandboxEnforcement = 'full' | 'partial'`；`partial` 时要求绝对保证的消费方必须拒绝或向上暴露。
- 插件自定义工具（JS 在 Host 进程内运行）不在沙箱里——【推断】；要受限，插件自己应通过 `ctx.subprocess`/`ctx.sandbox` 或其消费方（bash/fs 工具）执行，并传入 `sandboxPolicy.resolve()` 的结果。

### 5.2 审批

**【文档明确】** `docs/subsystems/approval.zh.md:152` `approval/request`（waterfall）；`PreToolDecision.ask` 需审批服务返回 `allowed-once` 否则拒绝（`contracts.ts:482-486`）。`dsh-push-notify` 订阅 `approval/request` 做推送（见 §6.2）。

### 5.3 单 Session 工具集 / Agent 预设 / 插件级限制

- **Agent 预设**：`$PKG/dsh-agent-preset/README.zh.md`——在 Cordis YAML 里定义 Agent 子插件列表（`config: { id, plugins }`），由会话选择；修改只影响之后创建的 Agent。`sessionController.create({ agentPreset })`（`types.ts:219`）。
- **工具限制**：`ToolRestriction`（`allow`/`deny`）作用于 scope（`contracts.ts:502-507`）；`$PKG/dsh-tools/src/index.ts:273` `restrict(filter: ToolRestriction): () => void`——**必须**在 scoped 上下文（`agent.ctx`）调用，返回清理函数（运行期可增删）；上下文全局调用抛错（:276）、空过滤器是 no-op（:281）、不能改名保留的 PTC 程序入口（:288）、未知名字抛错并列出已知工具（:293）。插件可以给 Worker Session 设一个受限 `agent.ctx`。
- **权限预设**：`docs/subsystems/permission-presets.zh.md`（`dsh-client-ui-permission-presets`）；`sandbox/mode` 事件。
- 另有 `dsh-plan-mode`、`dsh-goal` 等可选插件，与本项目无直接关系。

### 5.4 子代理与工作树

- 子代理：`ctx.subagents`（`docs/subsystems/subagent.zh.md`）；最大并发 `maxActiveSubagents` 8（子代理工具定义）、深度限制委托；子代理继承调用方目录。
- 工作树：见 §2.3；`dsh-experimental-worktree` 与 `dsh-experimental-tool-worktree`。
- 参考实现 `dsh-session-superagent` 的 worker 模型多用「独立会话 + followup」，未用子代理。

---

## 6. IM 接入相关既有能力

### 6.1 DSH 是否自带 IM 会话桥接

- **官方 Connector catalog**（`$PKG/dsh-official-bundles/src/catalog.generated.ts`，`OFFICIAL_CONNECTOR_CATALOG`）：`@deepseek-ai/dsh-feishu`（在对话中使用飞书文档/消息）、`dsh-wecom`（企微文档/日程/会议/待办/消息）、`dsh-dingtalk`（钉钉日历/待办/文档/AI表格/群聊/通讯录）、`dsh-tencent-meeting`、`dsh-notion`。这些是 **Connectors 页的「连接器」**，让 Agent 调用外部服务（**CLI 方式**：如 dsh-dingtalk 走 `dws` CLI），不是常驻的机器人消息监听/会话桥。本机**未安装**（`~/.dsh/profiles/web/package.json` 无这些包）。
- **实验性 IM Bot 宿主**（`docs/capability-seams.zh.md:817-819`，源码在 `packages/experimental/im*`）：`ctx.im`（"Persistent IM automation"）、`ctx.imConnector`（"Owns bot records and secrets, runs each enabled bot as an adapter…"，"Run-time IM bots"）、`ctx.imConnectorController`（"IM bot page Remote"）；提供方 `im-connector-lark`、`im-connector-qq`、`client-ui-im-connector`。**本机安装中无这些包**（`$PKG/` 目录下无 `dsh-im*`）——【未找到】。
- 结论：**当前 0.3.0-rc.1 发布物没有可直接用的 IM 界面**；本项目需自建 Webhook/长连接接收（§4.2），或等/引入实验包。需求 §10 第 4 问（稳定身份、消息 id、三平台事件）只能靠外部 IM 平台能力 + 插件自管路由。

### 6.2 `dsh-push-notify`（本机已装）

【源码可见】`~/.dsh/profiles/web/node_modules/dsh-push-notify/index.js`（572 行）：
- `export const inject = ['webServer', 'connection']`（:5）；`ctx.webServer.register`（:392、:415）
- 订阅：`ctx.on('approval/request')`（:457）、`tools/execute`（:469，拦截 `exec.name === 'ask_user_question'` 推送）、`user-questions/request`（:490）、`agent/turn-stopping`（:506）、`session/event`（:516；`approval/asked` :526、`agent/error` 推送 :552/:568）
- 仅 **出站**推送（Bark iOS + ntfy），非双向 IM；可作「事件 → 通知」的参考写法（订阅点、路由注册、去抖）。
- 不是本项目 IM 入站的替代。

### 6.3 Git 平台 seam

- `ctx.forge`（`$PKG/dsh-experimental-forge/src/index.ts:136` `super(ctx,'forge')`）；`dsh-experimental-forge-github`、`dsh-forge-gitlab`、`dsh-experimental-forge-session` 已安装。
- **【未找到】** Gitea forge。需求 §1 的 Gitea 需插件自连 API 或后补。
- GitHub 使 `gh` CLI、GitLab 使 `glab` CLI（与 forge seam 的配合方式在后续实现阶段核对）。

---

## 7. 需求 §10 待验证事项对应

| §10 项 | 结论（宿主能力） | 依据 |
|---|---|---|
| ① 同一 Workspace 不同 Session 独立目录；文件/命令/规则/工具指向正确；按目录登记是否额外启动 | **支持**：`workingDirectory.set(agent, path)` 迁移当前执行目录；`tool-fs/tool-bash/agent-instructions/sandbox-policy` 都随当前目录；Workspace 记录本身无进程/会话/监听 | §1.1、§2.1-2.4 |
| ② 可信的完成/失败/取消/释放信号；新 Session 能否不复用对话恢复上下文 | **完成/失败/取消**：`turn/end.reason`（completed/aborted/blocked/error）+ `agent/error` + `sessionController.state/wait/follow`；**释放**：无公开 Remote，只 `AgentHandle.dispose()`（插件自建 handle 才可控）；**新 Session**：`sessionId` 新值即新会话，`session/event` 不复用；上下文靠插件注入首条消息或 `agents.create` 的 `seed`/`inheritedEventCount`（需再核对语义） | §3.1-3.4、§1.4 |
| ③ 工具意图/回执关联证据与权限限制 | `tools/pre-execute` 读 `exec`（name/arguments）并在执行前记录意图/`deny`/`ask`；`session/event` 的 `tool/call`（callId）与 `tool/result` 可关联回执；无内置外部动作账本，需插件落库；权限：`tools.restrict`、sandbox、approval、agent preset | §4.4、§5 |
| ④ IM 稳定身份与消息 id；三平台事件 | **宿主不提供**：0.3.0-rc.1 无 IM Bot 通道（官方 connector 是 CLI 工具，实验 `im-connector` 未装）；需自建 webhook/长连接，身份与消息 id 由 IM 平台/插件自管 | §6.1 |

---

## 8. 参考实现 `dsh-session-superagent`（摘要）

路径：`/home/mioto/.local/share/dsh-bundles/dsh-session-superagent`（本机 profile 以 `link:` 引用；非 npm 包，是用户自建/改动版）。

- **结构**：Host 插件（`lib/index.js` ~2880+ 行）、`lib/rooms/`（`scheduler.js`、`executor-host.js`）、HTTP 路由（16 条）与 watchers（GitHub/GitLab 监听）等。
- **Agent 驱动方式**（【源码可见】）：
  - `lib/rooms/scheduler.js:106` `whenIdle: () => current || Promise.resolve()` —— 以当前在途 Promise 作为空闲判断。
  - `lib/index.js:2881` `agent.followup(message)`、`:2885` `agent.steer(message)` —— 向 Agent 投消息。
  - `lib/rooms/executor-host.js:67-68`：`if (typeof agent.followup === 'function') { await agent.followup(message); return { ok: true, via: 'followup', sessionId } }`，否则 `agent.steer`。
  - 即：**不靠 `whenIdle()`**，而是把 followup 的返回/流作为完成依据——说明社区的常见做法是「followup + 自建结果轮询」。
- **未用宿主能力**：无 `storageDomain`/`sessionProjections`/`workingDirectory` 用法；目录固定（继承 Workspace 根）；因此对本项目的「多 worktree 目录」没有可直接抄的代码。
- **可借鉴**：
  - 插件内自建 HTTP 路由（webhook / 面板）与 `ctx.webServer.register` 用法；
  - 事件去重、outbox/重试、watcher 架构；
  - 以 Session 为单位调度、持久化票据（其自存方式）的思路。

---

## 9. 风险与缺口

1. **无公开「释放 Session」** → 插件自建 Worker 须用 `ctx.agents.create` 并持有 `AgentHandle`；若改用 Remote `create`，只能归档（不释放）或等 GC。需在实验阶段确认：`dispose()` 后会话日志是否保留（注释说 removes session from store）、以及 `sessionController` 是否仍能读到。
2. **Worktree 运行时默认 `.agents/worktrees` + 归档自动回收** → 与需求 `.worktrees/` 及「保留现场」冲突；要么配置覆盖，要么插件自管目录。`restore`/`enter` 对新 Session 接管旧工作树的语义未核。
3. **turn/end 不等待 flush** → 插件读持久日志前要 flush 或直接用事件流；不要在 `turn/end` 后立刻 `sessions.get(id)` 读存储。
4. **IM 无内置入站** → 需自建 webhook/长连接 + 身份/消息 id 自管；三平台（GitHub/GitLab/Gitea）事件要插件自己接 webhook（并处理重放与验签）。
5. **Gitea forge 缺失** → 插件直连 Gitea API。
6. **`sessionController.create` 会复用空白会话** → 若传旧 `sessionId` 可能复用；Worker 用新 id 或用 `ctx.agents.create({sessionId: 新})`。
7. **`dsh-working-directory` 目录不存在时 `ensure` 失败并回退到原始项目**（`README.zh.md` 已知限制）；worktree 被清理后若 Session 还在引用会回退到主目录——需求禁止自动回退主目录，因此插件在回收前要确保没有活 Session 指向它。
8. **`tools.restrict` 返回清理函数**（`dsh-tools/src/index.ts:273`），可运行期增删；仍建议实验确认对已发出请求的影响。

---

## 10. 需求 §8 阶段 1 最小验证实验（只提方案，不改文件）

目标：用最小代价验证「两个新 Session 分别在两个 Worktree 改同名文件，主目录不变；关闭一个 Worker 后，第三个新 Session 接续其分支并可靠取得本轮结果」。

**E1 · 同 Workspace 两 Worker 两目录（对应 §10 ①）**
1. 建测试 Git 仓库 `/tmp/e1-repo`（含 `AGENTS.md` 与一个文件 `same.txt`），登记为 Workspace A。
2. 用 `sessionController.create({ workspaceId: A, agentPreset })` 建 S1、S2；取 `resolveAgent`。
3. `git worktree add` 或用 `ctx.worktrees.create` 建两个目录（配置 `directory: '.worktrees'`，`retainOnArchive: true`）；对两个 agent `workingDirectory.set(agent, dir1/dir2)`。
4. 分别让 S1/S2 修改同名文件 `same.txt`（写入不同内容），在各自 `bash` 里 `pwd`、读 `AGENTS.md`；观察 `docs` 沙箱 `workspaceRoot` 是否为对应目录。
5. 验证主目录 `same.txt` 不变；`git status` 沙箱内可写；S1/S2 的 `SessionHeader.cwd` 仍是 Workspace 路径；Workspace 会话列表含两 Session。
6. 另外登记 worktree 目录为 Workspace B，确认**不会**出现新的 Main/Worker Session 或额外监听器（`agents.list()` 数量不变）。

**E2 · 一轮完成的可靠信号与结果获取（对应 §10 ②）**
1. 建 Worker 会话 W1，`followup("...")`；订阅 `ctx.on('session/event')` 与 `agent/status`；记录 `turn/start`、`turn/end.reason`、`tool/call`/`tool/result`。
2. 对同一 run 比较：`turn/end` 的 kind 与 `sessionController.wait()` 的 `reason`、`whenIdle()` 的时机先后；确认 `running` 跨多轮现象（连续两次 followup）。
3. 结束 W1（`handle.dispose()`）；确认日志是否保留、`sessionController.events` 是否可读。
4. 建 W2，`workingDirectory.set(agent, W1 的目录)`，注入「上轮结论摘要」作首条消息（**不复用 W1 对话**）；验证 W2 成功在原分支继续并改文件；验证 `tool/call` 的 `callId` 与 `tool/result` 能配对出本轮实际修改。
5. 重启 Host 后 `agents.list()`/`sessions.list()`：确认「已释放/已归档/仍活」的区分，及在途 Run 的恢复策略（先用 `session-auto-resume` 关闭状态验证无自动续跑）。

**E3 · 工具意图/回执与权限（对应 §10 ③）**
1. 注册 `tools/pre-execute` 监听器：对 `name === 'bash'` 且 `arguments` 含 `git push` 记录「意图」并 `deny`；观察 session 日志里 `tool/result` 是否出现拒绝结果、`callId` 是否与 `tool/call` 一致。
2. 用 `tools.restrict({ deny: ['bash'] })` 给一个 Worker 的 `agent.ctx` 试试，确认工具从模型可见列表消失；用 `ask` 触发 `approval/request`，确认 `sessionController.state().pendingInput` 出现 `approval`。
3. 验证外部 PR 的「只读审查」：用 `read-only` 沙箱模式 + 无写工具，确认写入被拒、`AGENTS.md` 来自可信检出（非 PR 分支）。

**E4 · IM 入站与身份（对应 §10 ④）**
1. 写一个最小 Host 插件，`ctx.webServer.register` 注册 `exact` POST 路由（带鉴权）模拟 webhook，记录 payload；确认能从插件内读 `request` 与返回。
2. 检查本机 `$PKG` 无 `dsh-im*` 包；确认 `dsh-feishu/dsh-dingtalk` 不在 profile；验证只能走自建路由。
3. 为至少一个 IM 平台（首个平台待定）验证：请求人稳定 id、消息 id、重投/去重字段（钉钉见 `docs/research/dingtalk-im-capabilities.md`）。

---

## 11. 主要来源（本地路径）

- `$DSH/docs/subsystems/workspace.zh.md`、`session.zh.md`、`core.zh.md`、`tools.zh.md`、`sandbox.zh.md`、`approval.zh.md`、`storage.zh.md`、`persistence.zh.md`、`session-query.zh.md`、`subagent.zh.md`
- `$DSH/docs/capability-seams.zh.md`（:817-819 `ctx.im*`；:839 `ctx.workingDirectory`）
- `$DSH/docs/agent-lifecycle.md`、`docs/tool-catalog.zh.md:57`
- `$PKG/dsh-workspace/src/{index.ts,entity.ts}`；`$PKG/dsh-api-workspace-controller/src/index.ts`
- `$PKG/dsh-api-session-controller/src/{index.ts,types.ts,commands.ts,agent.ts}`、`lib/index.js`
- `$PKG/dsh-agent/src/{index.ts,runtime-types.ts}`；`$PKG/dsh-session/src/types.ts`；`$PKG/dsh-session-store/src/index.ts`
- `$PKG/dsh-working-directory/README.zh.md`、`src/index.ts`；`$PKG/dsh-experimental-worktree/src/index.ts`、`$PKG/dsh-experimental-tool-worktree/README.zh.md`
- `$PKG/dsh-sandbox-policy/src/index.ts`、`$PKG/dsh-sandbox-policy-git/src/index.ts`、`$PKG/dsh-tools/src/{index.ts,contracts.ts}`
- `$PKG/dsh-host-webserver/src/index.ts`、`README.zh.md`；`$PKG/dsh-storage-domain/src/{index.ts,spec.ts}`
- `$PKG/dsh-sdk-jsonrpc-server/README.zh.md`；`$PKG/dsh-official-bundles/src/catalog.generated.ts`；`$PKG/dsh-tool-session-control/src/index.ts`
- `$PKG/dsh-agent-preset/skills/dsh-doc/references/{host-plugin.md,plugin-development.md}`；`$PKG/dsh-agent-preset/README.zh.md`
- `~/.dsh/profiles/web/package.json`、`~/.dsh/profiles/web/node_modules/dsh-push-notify/index.js`
- `/home/mioto/.local/share/dsh-bundles/dsh-session-superagent`（参考实现）
- `docs/research/dingtalk-im-capabilities.md`（本仓库，IM 侧参考）

---

## 12. 开放问题（实现阶段需再确认）

1. `ctx.agents.create({ seed, inheritedEventCount })` 的精确语义（能否「不带对话历史但带上下文」）。
2. `tools.restrict` 运行期增减对正在进行的模型请求的生效时机。**（阶段 0 E3 实测：下一次模型请求即生效，32 个工具中无 `bash`；不追溯已发出的请求。）**
3. `AgentHandle.dispose()` 后会话日志/会话记录是否保留，`sessionController.events` 是否仍可读。**（阶段 0 E2 实测：agents/sessions store 已移除，但 `sessionController.events/state` 仍可读；不应依赖。）**
4. `ctx.worktrees.restore` 对「新 Session 接管旧工作树」的准确入参与前置条件。
5. `dsh-session-store` 的删除/归档边界与日志保留策略（哪个插件负责清理）。
6. Gitea forge 是否在后续版本/官方包中提供，否则插件自连 API 的鉴权方式。
7. `SessionCancelRequest` 只有 `{ sessionId }`（`$PKG/dsh-api-session-controller/src/types.ts:311-313`），`AgentCancelCause` 的可选值需再核对（`dsh-session` 类型中 `TurnEndCancelCause`）。
