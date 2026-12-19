# 阶段 0 宿主实验报告（E1–E4）

日期：2026-12-19 · DSH 0.3.0-rc.1 · 隔离 DSH_HOME：`/tmp/e0-dsh`
对照：`docs/design/workspace-superagent-design.md` §10、`docs/research/dsh-host-capabilities.md` §10

## 方法

- 用一个 overlay Host 插件（`experiments/stage0/stage0.mjs`，经 `--patch experiments/stage0/stage0.patch.yml` 加载）在**隔离的 web profile**内驱动全部实验；不触碰线上 `~/.dsh` 与 `dsh.mioto.me` 服务。
- 模型调用用插件内注册的 mock `LlmAdapter`（provider `e0mock`）代替，按最新用户消息里的 `E0PLAN:{...}` 依次发出 `write` / `bash` 工具调用，使实验不依赖真实 LLM。
- 测试仓库 `/tmp/e0-work/main`（branch `main`）+ 两个已存在 worktree `wt-a`（`e1-a`）、`wt-b`（`e1-b`），`AGENTS.md` 内容为 `# AGENTS E1 MARKER`。
- 启动：`DSH_HOME=/tmp/e0-dsh dsh --profile web --patch experiments/stage0/stage0.patch.yml --host 127.0.0.1 --port 0 --no-open`。
- 结果原始数据：`experiments/stage0/results.json`（每次运行覆盖，所含 sessionId 为最后一次运行）；补充 probe 的脚本、输出在 `experiments/stage0/` 与 `experiments/stage0/probe-out/`。
- 自动化判据：`node experiments/stage0/verify.mjs`（对 `results.json` 断言 24 项；补充 probe 的判据见各节表格）。
- 复现：重置 worktree 后运行上面的命令，插件会自行跑 E1→E4 并以退出码 0 结束进程。

## 结论总览

| 实验 | 结果 | 说明 |
|---|---|---|
| E1 同 Workspace 两 Worker 两目录 | **通过** | 两 Session 在各自 worktree 改同名文件，主目录不变；执行目录、bash、AGENTS.md、沙箱根全部跟随 |
| E2 结束信号与结果获取 | **通过** | `turn/end.reason=completed`；`dispose()` 后会话从 store/agents 移除，但持久日志仍可由 `sessionController.events/state` 读到；新 Session 接续原分支且模型请求里 0 条历史 assistant/tool 消息；重启后不自动恢复，resume 须在 setup 里重挂预设 |
| E3 权限与意图 | **通过** | `git push`/`git merge` 被 `tools/pre-execute` deny 且留下意图记录、`tool/result` 的 `callId` 与 `tool/call` 一致；`ask` 经 `approval/request` 应答后放行；只读沙箱拒绝写；`tools.restrict({deny:['bash']})` 从模型可见工具列表移除 bash；只读 + 去掉写工具组合下写文件全部失败 |
| E4 IM 入站 | **通过**（核心标准） | 本地 `webServer.register` 路由、鉴权、幂等键去重通过；`dingtalk-stream@2.1.6-beta.1` CALLBACK 显式 ACK / 帧 `headers.messageId` 去重 / EVENT 自动 ACK 离线验证；最小 `ImAdapter` 原型（ACK 先于处理、replyTarget 发送、过期回退）验证；**真实钉钉 Stream**：凭据换取 token、网关握手、收到真实机器人消息、立即 ACK、用 `sessionWebhook` 异步回文本（HTTP 200）均通过。未覆盖：真实重投时序、过期后主动发送 API、多实例投递语义 |

---

## E1 · 同 Workspace 两 Worker 两目录

| 检查项 | 观测 |
|---|---|
| 创建 | `sessionController.create({workspaceId, agentPreset:'standard'})` 建 S1、S2；`resolveAgent` 得 live Agent |
| `workingDirectory.set(agent, wt-a/wt-b)` | 返回 `/tmp/e0-work/wt-a`、`/tmp/e0-work/wt-b`；`workingDirectory.get` 一致 |
| SessionHeader.cwd | 两 Session 仍是 `/tmp/e0-work/main`（Workspace 成员资格不变） |
| `sandboxPolicy.resolve({session}).workspaceRoot` | 分别为 wt-a、wt-b；mode 为 `workspace-write` |
| 模型请求中的 AGENTS.md | 两 Session 的系统上下文都含 `# AGENTS E1 MARKER` |
| 写同名文件 | S1 `write same.txt = A-from-wt-a` 落在 wt-a；S2 `= B-from-wt-b` 落在 wt-b；`main/same.txt` 始终为 `base` |
| bash `pwd` / `cat` | S1 输出 `/tmp/e0-work/wt-a` + `A-from-wt-a`；S2 输出 `/tmp/e0-work/wt-b` + `B-from-wt-b` |
| Workspace 会话列表 | `workspace.sessionIds` 含本次两 Session，且历次运行在同一隔离 DSH_HOME 里遗留的 Session 也在（成员资格按 header cwd 匹配，不受执行目录影响） |
| 把 wt-a 登记为 Workspace | 不新建 Agent/Session：`agents.list()`、`sessions.list()` 数量在登记前后不变（本轮为 2/2），新 Workspace 的 `sessionIds` 为空 |
| `tool/call` ↔ `tool/result` | 同一 `callId` 配对，`isError=false` |

结论：E1 通过标准全部满足。

## E2 · 一轮结束信号与结果

W1 用 `ctx.agents.create({sessionId: 新id, agentOptions:{provider,model}, meta:{cwd:main}, setup: agentPresets.mount('standard')})` 创建并持有 `AgentHandle`，随后 `workingDirectory.set(W1, wt-b)`。

| 检查项 | 观测（相对时序 / 值） |
|---|---|
| `turn/end` | `{kind:'completed'}`，1 轮 3 步（含 2 次工具调用） |
| `whenIdle()` | 在 `turn/end` 之后约 3 ms 完成 |
| `sessionController.wait()` | 在 `whenIdle` 之后约 1 ms 返回 `reason:'idle'`（`pendingInput:[]`） |
| `tool/call` / `tool/result` 配对 | W1 的 `write`、`bash` 两个 `callId` 都能配到对应 `tool/result`，`isError=false` |
| 实际修改 | W1 写出 `/tmp/e0-work/wt-b/e2-w1.txt = "from W1"`；`git status` 显示新文件在 wt-b |
| `dispose()` 效果 | `agents.get(id)` 返回 `undefined`、`sessions.get(id)` 返回 `undefined`、`sessions.list()` 不含该 id |
| `dispose()` 后的可读性 | `sessionController.events({address:{kind:'session',sessionId}})` 仍可读（39 条记录）；`sessionController.state` 可读（`running:false, active:false`） |
| 新 Session W2 | 新建 `sessionId`，`workingDirectory.set(W2, wt-b)`；首个模型请求 `roles=[system,user×6]`，**assistant 消息 0 条、tool 消息 0 条**（无对话复用），只有新提示与合成上下文 |
| 接续结果 | W2 在 `wt-b` / 分支 `e1-b` 上写出 `e2-continue.txt = "from W2"`；`git status` 同时看到 `e2-w1.txt` 与 `e2-continue.txt`（W1 的结果在目录中可见） |
| 不等于「完成」的信号 | 仅作对照：`agent/status` 的 `running→idle` 与 `whenIdle` 都在 `turn/end` 后，业务判定应以 `turn/end.reason` + 报告工具为准（设计 §0-5） |

说明：W1 对话本身没有进入 W2（0 条历史 assistant/tool）；W2 的首条提示是插件注入的「上一轮摘要 + 当前事件」，与设计 §5.2-5 一致。`dispose()` 后会话日志仍是持久存储可读的，但这种可读性只是「可用而不应依赖」——Run 权威记录仍在插件 storage domain。

## E2 补充 · 重启后恢复（2026-12-19）

在同一个隔离 `DSH_HOME=/tmp/e0-dsh` 上重启新的 DSH 进程，用 `experiments/stage0/restart-probe.mjs`、`resume-probe.mjs`、`resolve-probe.mjs`、`resume-tools-probe.mjs`、`archive-probe.mjs`、`storage-probe.mjs` 驱动（每个 probe 都是独立的一次 `dsh --profile web --patch ...` 启动）。

### 重启后的可见性

| 检查 | 观测 |
|---|---|
| 启动时自动恢复 | `agents.list()=0`、`sessions.list()=0`：web profile 没有 `session-auto-resume`，重启后**不会**自动续跑；Run 恢复必须由插件自己做 |
| 已释放（dispose）会话 | `agents.get`/`sessions.get` 为 `undefined`，但 `sessionController.state` 可读（`active:false, running:false, cursor` 保留）、`events()` 可读、`sessionQuery.observeSession` 返回 `source:'prepared'`、`cwd:/tmp/e0-work/main` |
| 归档（`workspaceRegistry.archiveSession`） | 归档 id 进入 `archivedSessionIds` 并在重启后仍在；会话仍可读（归档只是阻止后续模型步，不是删除）；`state` 显示 `active:false, running:false` |
| 区分「已释放 / 已归档 / 仍活」 | 仍活：`agents.get(id)` 存在；已释放：持久日志可读但 `agents.get` 为 `undefined`；已归档：`workspaceRegistry.archivedSessionIds` 含 id。三者都不能只靠 `sessions.list()` 区分（重启后列表为空） |

### 恢复一个已 dispose 的会话

`ctx.agents.resume({ resumeSessionId: id })`（注意字段名是 `resumeSessionId`，不是 `sessionId`；传错会得到 `encodeSegment` 的 `TypeError: Cannot read properties of undefined (reading 'length')`）：

| 检查 | 观测 |
|---|---|
| 恢复结果 | 成功；`agent.id` 与原 id 相同；`workingDirectory.get(session)` = `/tmp/e0-work/wt-b`（从日志重放的执行目录）；`header.cwd` 仍为 `/tmp/e0-work/main` |
| 历史 | 恢复后 `deriveMessages()`：3 条 assistant、2 条 tool（原对话完整还原） |
| 记录的预设 | `agentPresets.presetForSession(session) = 'standard'`（来自日志） |
| **不传 setup 的 resume** | 下一个模型请求的 `tools=[]`；模型发出的 `write` 调用得到 `Error: unknown tool "write"`（turn 仍 `completed`） |
| **setup 里重新 mount 预设** | 下一个请求 33 个工具（含 `bash`、`write`），`write` 成功 |
| 走 `sessionController.resolveAgent(id)` | 成功；`workingDirectory` 与预设均恢复，`agentPresets.composedPreset(agent.ctx) = 'standard'`（controller 的 `composeAgent` 会重挂预设） |

**实现含义**：

- 插件若自己 `ctx.agents.resume()` 恢复 Main Session / Worker，必须在 `setup` 里调用 `agentPresets.mount(agentCtx, presetId)`（或直接用 `sessionController.resolveAgent`），否则恢复出的 Agent 没有任何工具。`agentPresets.presetForSession` 只是日志里的记录，不会自动挂载。
- 恢复后执行目录会自动回到持久化的 `workspace-root/change` 位置；Worktree 被清理后应靠 `workingDirectory.ensure` 的回退行为另行防呆（设计 §9-7）。
- 重启后 Run 的 `running` 状态与「是否还有活 Session」要分开：进程已退出 → `agents.get` 全是 `undefined`，`state().running=false`；是否「中断」应由插件在恢复时核对（设计 §6.4）。

### 崩溃中断的 Run（E2 补充，`experiments/stage0/crash-probe.mjs` + `probe-out/crash-result.json`）

在 turn 进行中（已记录 `tool/call`、工具 `bash sleep 30` 在途）对宿主进程 `kill -9`，再用新进程读同一个 `DSH_HOME`：

| 检查 | 观测 |
|---|---|
| 崩溃前 | 事件到 `turn/start` → `step/start` → `assistant/message` → `tool/call` → `job/registered`；没有 `tool/result`、没有 `turn/end` |
| 重启后（未 resume）读 | `sessionController.events` 已经看到合成的 `tool/result`（`isError:true`，内容「The tool call was interrupted after it was recorded, but no result is durably recorded. Its outcome is unknown...」）、`step/end` 与 `turn/end {kind:'interrupted'}`——`sessionQuery` 对崩溃遗留的 turn 做了补全（`interrupted` 是只存在于读路径/恢复的合成 closer） |
| `state()` | `active:false, running:false`，但 `cursor` 停在 27（说明日志有内容）——**不能把 `running:false` 当作「正常结束」** |
| `agents.resume({resumeSessionId})` | 成功；日志末尾仍是 `turn/end{kind:'interrupted'}`；`tool/result` 明确标注「outcome is unknown」——这正是设计 §6.4 / §6.3「结果不明先查平台、不能确认则等人工」的数据来源 |

**实现含义**：插件恢复在途 Run 时，应读 `turn/end.reason.kind === 'interrupted'` 或「有 `tool/call` 无 `tool/result`」的日志证据来判定 `interrupted`，再核对远端副作用（分支 head、PR、评论）后才能决定是否开新 Run；不能因为 `state().running === false` 就当作完成。`job/registered` 里可能有残留的后台进程记录，需按 `job/settled` 判断是否已结束。

### 连续两次 followup（E2 补充，`experiments/stage0/multi-turn-probe.mjs` + `probe-out/multi-turn-result.json`）

同一 Session 连续入队两条消息（第一条触发 `bash sleep 2` 的工具调用，第二条是纯文本）：

| 信号 | 观测（毫秒，相对探针启动） |
|---|---|
| `agent/status` | `running` 仅一次（1547），直到两个 turn 都结束才 `idle`（4263）——**`running` 覆盖整个排空区间，不是单个 Run** |
| `turn/start` / `turn/end` | turn 1：1550→4114（工具调用 + 最终文本，`completed`）；turn 2：4115→4262（`completed`） |
| `whenIdle()` | 在 1545 就 resolve（此时还没开始跑）——`whenIdle()` 在调用时若已空闲会立即返回，不能作为「这一轮完成」的信号 |
| `sessionController.wait()` | 4265 返回 `reason:'idle'`，在两个 turn 之后 |
| `state().queue` | turn 1 运行期间 `queue=1`（第二条排队）；结束变 0 |
| 对话 | 两轮共 3 条 assistant 消息（工具轮的中间文本 + 两轮最终 `done`），历史累积 |

**实现含义**：插件不能把 `agent/status` 的一次 `running→idle` 或 `whenIdle()` 当成单次 Run 的完成信号（设计 §0-5 再次被印证）；要按 `turn/end`（带 `turn` 编号）归属到具体 Run，并用插件自己的 `superagent_report` 工具结果判定该 Run 的成败。`sessionController.wait()` 返回 `idle` 也是「排空后」而非单轮。

## 补充 · storageDomain 跨重启持久化

`experiments/stage0/storage-probe.mjs`（需在隔离 DSH_HOME 下手写 domain：`defineDomain` 风格的 `{name:'e0probe', version:1, tables:{items:{valueSchema:zod}}}`）：

| 检查 | 观测 |
|---|---|
| 写 | `table.put('a', {value:'from-run-1'})` 后 `table.get` 同步返回；`table.size=2` |
| 重启后读 | 新进程 `storageDomain.open(spec)` 后 `a`/`b` 原样读回（`/tmp/e0-dsh/storages/e0probe.json` 落盘） |
| 删除 | `table.delete('b')`（或 `remove`）后 `get('b')=undefined`，`size=1` |
| schema 校验 | 用错误的记录结构写入（或打开时）会被拒：`DomainError: stored record ... does not match its schema`。`tables` 里的值必须是 `valueSchema`（zod），不是 JSON Schema 对象 |

### 目录消失时的回退（E1 补充，`experiments/stage0/wd-gone-probe.mjs` + `probe-out/wd-gone-result.json`）

把 Session 的 `workingDirectory.set` 到 `/tmp/e0-work/gone-dir`，然后删除该目录再调用 `workingDirectory.ensure(agent)`：

| 检查 | 观测 |
|---|---|
| `ensure` 返回值 | `/tmp/e0-work/main`——**回退到 header cwd（原始项目）** |
| 新增日志事件 | `workspace-root/change {cwd:'/tmp/e0-work/main'}` + 一条 `agent/inbox/spliced` 用户上下文通知：「The working directory "/tmp/e0-work/gone-dir" is unavailable. The working directory is now "/tmp/e0-work/main".」 |

**实现含义**（设计 §9-7 已列出该风险，实测证实）：回收 worktree 前必须确保没有活 Session 还指向它，否则下一次 `ensure` 会把该 Worker 的执行目录**悄悄移回主目录**（沙箱根一起变），违背「不得自动回退主目录」。插件回收前应先 `dispose()` 相关 Worker 或在回收前改写其目录；对残留 Session 做检查。

### 自管 worktree + 迁入 Worker + 沙箱内提交（E1 补充，`experiments/stage0/worktree-self-managed-probe.mjs` + `probe-out/worktree-self-managed-result.json`）

按设计 §5.2-2 用插件侧 `ctx.subprocess.spawn` 执行 `git worktree add .worktrees/issue-1 -b agent/issue-1 HEAD`（不用 `ctx.worktrees`），再把用 `sessionController.create({workspaceId})` 建的 Worker `workingDirectory.set` 进去：

| 检查 | 观测 |
|---|---|
| `git worktree add` | 退出码 0；worktree 列在 `.worktrees/issue-1 [agent/issue-1]` |
| `git config --worktree ...` | 失败（exit 128）：`fatal: --worktree cannot be used with multiple working trees unless the config extension worktreeConfig is enabled`——不要依赖它 |
| 主目录状态 | 建完 worktree 后 `git status --short` 为空（`.worktrees/` 写进 `.git/info/exclude` 后仍为空） |
| 目录迁移 | `workingDirectory.get = /tmp/e0-work/main/.worktrees/issue-1`；`sandboxPolicy.resolve()` 的 `workspaceRoot` 同步为该目录、mode `workspace-write` |
| 沙箱内 `git add` + `git commit` | 成功（exit 0），工具结果含 `[agent/issue-1 3e27d9f] e0 self-managed worktree commit`；`git log -1` 在 worktree 是新提交，主目录仍 `99567e7` |
| `git status` 主目录 | 最终仍为空 |

回收前判定的 Git 行为（手工在 `/tmp/e0-work/main` 上验证，结果已清理）：

| 命令 | 观测 |
|---|---|
| `git worktree remove <wt>`（有未提交/未跟踪改动） | 拒绝：`fatal: '<wt>' contains modified or untracked files, use --force to delete it`；目录保留 |
| `git worktree remove <wt>`（干净） | 成功，目录删除；对应的本地分支仍在（需另行 `git branch -d/-D`） |
| `git branch -d <branch>`（分支已合并到 HEAD） | 删除成功 |
| `git branch -d <branch>`（未合并）/ `--force` 的 remove | 未合并分支需要 `-D`（强制），与设计「不得自动删除未合并分支」一致：回收判定必须先检查分支已交付/合并 |

**实现含义**：linked worktree 的 Git 管理目录在共享的 common dir 下，`dsh-sandbox-policy-git` 会自动给该 Session 注册可写根（本次沙箱内提交成功即为佐证），插件无需额外授权；`.worktrees/` 用 `.git/info/exclude`（非 tracked 的 `.gitignore`）即可让主目录保持干净。另：`git config --worktree` 基础配置未启用 `extensions.worktreeConfig` 时会报 `fatal: --worktree cannot be used with multiple working trees`，不要依赖它。

## E3 · 权限与意图

| 场景 | 观测 |
|---|---|
| `tools/pre-execute` 拦截 `git push` / `git merge` | 两次调用的命令都被插件监听器判断为匹配并返回 `{kind:'deny'}`；意图记录写入（`callId`、命令、sessionId、时间）。模型侧 `tool/result` 为 `isError:true`，内容 `Error: e0-guard: git push/merge is denied by policy`，`callId` 与 `tool/call` 一致 |
| deny 后的 turn 终态 | `turn/end.reason = completed`（工具被拒绝不等于 turn 失败；判定 Run 结果必须用报告工具/状态而非 turn 是否 completed） |
| `ask` 与 `approval/request` | 插件监听器返回 `{kind:'ask', reason:'e0-approval-ask'}`，触发 `approval/asked` → 监听器返回 `allowed-once` → `approval/decided`；bash 执行，产物 `e0-ask.txt = E0-ASK-RAN` |
| 待批准期间的 `state().pendingInput` | 当没有本地应答者而由 Remote gateway 转发时：`state().pendingInput = ['approval']`，`wait()` 返回 `reason:'input-required'`；若本地监听器立即应答则 `pendingInput` 为空。二者都验证了「ask 会挂起直至应答」 |
| 只读沙箱 | `permissionPresets.set(session,'read-only')` 后 `sandboxPolicy.resolve().mode='read-only'`；`write` 工具返回 `isError:true`，`Error: [sandbox: file access denied under read-only mode]`，文件未创建。错误文案附带「可用 sandbox_permissions 提权重试」提示 |
| `tools.restrict({deny:['bash']})` | 在 `agent.ctx` 上调用成功；该 agent 下一次模型请求的 `tools` 列表共 32 个、**不含 `bash`**（标准预设 33 个）；`write` 仍可用，文件写出成功 |
| 限制的作用范围 | `restrict` 只影响该 Session 的模型可见工具；其它 Session 仍可见 `bash`（E1 的请求列表含 bash） |
| 只读审查组合（§5.4 姿态） | `permissionPresets.set(session,'read-only')` + `agent.ctx.tools.restrict({deny:['bash','write','edit','apply_patch']})`：该 Session 下一次请求 29 个工具，上述 4 个均不在列表中；模型调用 `write`/`bash` 只得到 `Error: unknown tool "write"` / `"bash"`，无任何文件写出。两道闸（工具面 + 沙箱）同时用才等于「只读审查不能写」 |

### 外部 PR 审查的 AGENTS.md 来源（E3 补充，`experiments/stage0/review-agents-probe.*`）

设计 §5.4 要求外部 PR 审查 Worker 的 `AGENTS.md` 取**可信主分支版本**。实测：把只读 Session 的 `workingDirectory.set` 到 detached 的 PR worktree（`/tmp/e0-work/pr-99`，其 `AGENTS.md` 被改成 `# AGENTS PR UNTRUSTED MARKER`）后，首个模型请求里出现的是 **PR 工作树版本**，不是主目录版本（`hasUntrusted:true, hasTrusted:false`）——`agent-instructions` 按当前执行目录向上查找，不会自动取主分支。

可行的抑制（`experiments/stage0/review-filter-probe.*`）：在该 review agent 的 `agent.ctx` 上注册 `agent/pre-step` 监听器（`prepend:true`），在 `next()` 之后重写 `decision.messages` 里 `source.kind === 'agent-instructions'` 且来自 PR 内容的文本，替换为主分支读到的 `AGENTS.md` 文本。实测首个请求 `hasTrusted:true, hasUntrusted:false`。注意：

- 这只验证了基线消息；工具触达文件后 `agent-instructions` 会追加增量消息（`source.kind === 'agent-instructions', changes`），同样需要过滤/替换。
- 若同时把 PR 分支的 `AGENTS.md` 当作待分析输入，需以普通文本注入并标注为不可信数据，不能让它以 `agent-instructions` 身份进入。
- 这是插件侧的补偿措施；宿主没有「切换指令来源」的公开开关（`workingDirectory.host`/exec-host 只影响检出位置，不改变读取哪份 `AGENTS.md`）。

额外观察（用于设计 §4/§7）：
- `tools.restrict` 的 deny 在**下一次模型请求**即生效（不是在已发出请求内）；这与设计 §11-3 的默认假设一致。
- 只读模式下 `write` 被拒后，错误提示允许模型带 `sandbox_permissions` + justification 重试，但本实验未注册应答者时会得到 `APPROVAL_UNAVAILABLE` 类失败；无人值守 Worker 应把审批策略设为 `never` 或由 `tools.restrict` 彻底去掉写工具，不能只靠 read-only 沙箱。

## E4 · IM 入站

**宿主侧与离线验证 + 真实钉钉 Stream 验证均已通过**：

| 检查项 | 观测 |
|---|---|
| `ctx.webServer.register` exact POST | 注册 `/e0/webhook/in`（`auth:'anonymous'`）与 `/e0/webhook/auth-required`（默认 `auth:'required'`） |
| 签名校验 | 未带 `x-e0-signature` → 401 `bad signature`；带正确签名 → 200 |
| 幂等键去重（模拟 Stream 的 `messageId`） | 同 `messageId` 第一次 `duplicate:false`，第二次 `duplicate:true`，`seenCount` 保持 1；不同 messageId → `duplicate:false`，`seenCount=2` |
| 默认鉴权路由 | 不带凭据访问 `/e0/webhook/auth-required` → 401 `unauthorized`（插件路由默认 required，不对外匿名开放） |
| 宿主是否带 IM 包 | 安装目录 `@deepseek-ai/dsh-*` 中无 `dsh-im*`/`dsh-dingtalk`/`dsh-feishu`/`dsh-wecom`；隔离 profile 的依赖为空。（`dingtalk-stream@2.1.6-beta.1` 只临时装在 `/tmp/e0-dsh/imtest` 做离线 probe，未装入正式环境） |

### 补充：`dingtalk-stream` SDK 离线验证（2026-12-19）

在 `/tmp/e0-dsh/imtest` 安装了真实 SDK `dingtalk-stream@2.1.6-beta.1`，不连平台、无需凭据：用 `DWClient.onDownStream()` 注入合成的 Stream 帧，脚本与输出见 `experiments/stage0/dingtalk-sdk-probe.{mjs,out}`。

| 观察 | 结果 |
|---|---|
| 机器人话题 | `TOPIC_ROBOT = "/v1.0/im/bot/messages/get"`；`registerCallbackListener(TOPIC_ROBOT, cb)` 会自动把 `{type:'CALLBACK', topic}` 加入订阅列表（另有默认 `{type:'EVENT', topic:'*'}`） |
| CALLBACK 是否自动 ACK | **否**：回调处理器不调用 `socketCallBackResponse` 时 SDK 不发送任何响应帧（`sentCount=0`），与调研 §2.4 一致 |
| 显式 ACK 内容 | `socketCallBackResponse(msg.headers.messageId, {ok:true})` 发送 `{code:200, headers:{contentType:'application/json', messageId}, message:'OK', data:'{"response":{"ok":true}}'}`；**`messageId` 取帧的 `headers.messageId`，不是业务 payload 的 `msgId`** |
| 重投 | 同 `headers.messageId` 的帧二次投递时回调再次触发（SDK 不去重），ACK 仍用同一个 key；幂等去重必须由适配器按 `headers.messageId` 做 |
| EVENT 帧 | `registerAllEventListener` 返回 `{status:'SUCCESS'}`，SDK **自动 ACK**（发给同一个 `headers.messageId`，方案与调研一致） |
| payload 字段 | 回调 `data` 的 JSON 含 `senderStaffId`、`senderNick`、`senderId`（加密）、`conversationId`、`conversationType`、`robotCode`、`sessionWebhook`、`sessionWebhookExpiredTime`、`msgId` |

该验证证实了设计 §2.2 的适配器约定（ACK 先于处理、幂等键用帧 `headers.messageId`、replyTarget 取 `sessionWebhook`、身份用 `senderStaffId`），但**没有**连接真实钉钉网关。

### 补充：适配器契约原型验证（`experiments/stage0/adapter-probe.{mjs,out}`）

在真实 SDK 上用假 socket + 本地 HTTP 端点（冒充 `sessionWebhook`）驱动一个最小 `ImAdapter` 原型，验证设计 §2.2 约定：

| 约定 | 观测 |
|---|---|
| ACK 先于业务处理 | 回调处理器立即 `socketCallBackResponse(key,'OK')`；业务消费者在独立异步循环中运行，处理时 ACK 帧已发出 |
| 幂等键用帧 `headers.messageId` | 同 `messageId` 的帧二次投递：ACK 照发，但业务只收到一次（`received` 3 条，`dedupedKeys` 3 个） |
| 身份字段 | `sender.platformUserId = senderStaffId`（user-001 / user-002）、`displayName = senderNick` |
| replyTarget 不透明 | 适配器从 payload `sessionWebhook` 构造 `{kind:'dingtalk-session-webhook', url, expiresAt}`，上层只回传该 token |
| 按 replyTarget 发送 | 本地 `sessionWebhook` 收到 `{msgtype:'text', text:{content:'echo:...'}}`，返回 200 |
| 过期回退 | `sessionWebhookExpiredTime` 已过时，适配器走上层不感知的 `fallback-api` 分支（`robot/oToMessages/batchSend` 或 `groupMessages/send`；真实 API 调用未验证） |

限制：该原型只证明 SDK 帧处理 + 适配器接口可成立，不证明真实钉钉网关的连接/鉴权/投递。去重在原型里是内存 Map，正式实现须按设计 §2.2-2 落持久队列（跨重启仍去重）。

### 补充：本地假网关上的 WebSocket/ACK 全链路（`experiments/stage0/fake-gateway-probe.{mjs,out}`）

用本地 `ws` 服务器冒充钉钉 Stream 网关（桩掉 `getEndpoint()`，不访问平台、不需要凭据），让真实 `DWClient.connect()` 走完整 WebSocket 路径：连接建立（`client.connected=true`）、收到 `CALLBACK` 帧、适配器回调里 `socketCallBackResponse(headers.messageId,'OK')` 发出 ACK 帧（`{code:200, headers.messageId:'ws-frame-001', data:'{"response":"OK"}'}`）。这证明 SDK 的 WS 收发与显式 ACK 链路可工作；平台握手鉴权（`getEndpoint` 换取 ws 地址 + ticket）仍未真实验证。

### 补充：凭据被拒时 `connect()` 的行为（`experiments/stage0/connect-fail-probe.{mjs,out}`）

用假凭据（`e0-fake-appkey` / `e0-fake-secret`）调用真实 `DWClient.connect()` 访问钉钉网关端点：`getEndpoint` 收到 HTTP 401，`getAccessToken` 失败；**`connect()` 不抛错、约 75 ms 后 resolve**，此时 `connected=false, registered=false`。实现含义：适配器不能只看 `connect()` 是否抛错，必须检查 `client.connected`/`client.registered` 并在未连接时把 Bot 状态标成 `failed`、按退避重试；失败信息只拿到「Request failed with status code 401」，日志里不要把 `clientSecret` 写进去。

### 真实钉钉 Stream 验证（2026-12-19，用户提供企业内部应用凭据后）

脚本 `experiments/stage0/dingtalk-live-probe.mjs`（凭据放 `/tmp/e0-dsh/dingtalk.json`、权限 600，不进仓库），结果（身份字段已脱敏）存档 `probe-out/dingtalk-live-result.json`：

| 步骤 | 观测 |
|---|---|
| 凭据有效性 | `GET https://oapi.dingtalk.com/gettoken` 返回 `errcode:0`，拿到 access_token（有效期 7200s） |
| 网关握手 | `POST /v1.0/gateway/connections/open` 返回 `endpoint: wss://wss-open-connection.dingtalk.com:443/connect` + `ticket`；WebSocket 约 50 ms 打开（`connect success`） |
| SDK `registered` 标志 | **始终为 `false`**：真实网关在连接期间没有下发 SDK 期望的 `SYSTEM/REGISTERED` 帧（原始 WebSocket 20 s 内也收不到任何帧，ping/pong 正常）。但消息仍能到达 → 适配器/健康检查**不能把 `client.registered` 当作连接就绪条件**，应以 `connected` + 实际收到消息判断（外部项目也有同样修复：<https://github.com/QwenLM/qwen-code/pull/6715>） |
| 收到真实机器人消息 | 约 145 s 后到达 1 条 `CALLBACK /v1.0/im/bot/messages/get` 帧：`headers.messageId`（如 `b5e1368_...`）、payload `senderStaffId`/`senderNick`/`conversationId`/`conversationType:1`（单聊）、`robotCode`、`msgId`、`sessionWebhook`、`sessionWebhookExpiredTime` 齐全 |
| ACK | 回调处理器立即 `socketCallBackResponse(headers.messageId, 'OK')`（在业务回复之前） |
| 异步回复 | 之后用 payload 的 `sessionWebhook` POST `{msgtype:'text',text:{content:'e0-stage0 ACK ok: 1'}}`，返回 HTTP 200、`{"errcode":0,"errmsg":"ok"}`；`replySentAndWebhookAnswered=true` |
| 等待期间 | 仅 1 帧到达，没有观察到重投 |

结论：设计 §10 E4 的「收到真实消息，ACK 后异步回一条文本」**通过**。仍未用真实平台覆盖：重投同 messageId 的真实去重（离线已验）、`sessionWebhook` 过期后的主动发送 API（`robot/groupMessages/send`、`robot/oToMessages/batchSend`）、同一应用多客户端投递语义。

### 实现含义（适配器）

- **不要以 `client.registered` 判断连接可用**：真实钉钉网关实测不下发 `SYSTEM/REGISTERED` 帧，SDK 的 `registered` 恒为 `false`（但 `connected=true` 且消息能到）。健康检查/就绪状态应以 `connected` 或「最近收到过帧/消息」为准，否则会误判失败并重连。
- 真实 payload 字段与调研一致：`headers.messageId` 是 ACK 与去重键；`senderStaffId`/`senderNick` 为稳定身份；`conversationType:1` 为单聊；`sessionWebhook` 可直接 POST 文本并得到 `errcode:0`。
- `connect()` 对错误凭据也会静默 resolve（`connected=false`，见 `connect-fail-probe`），但凭据正确时 `getEndpoint` 的 200 与 token 换取成功可作为前置校验。

### 未验证 / 限制

- 真实平台上的重投时序（60 s 重投，需要故意不 ACK 或断线才会触发）、`sessionWebhook` 过期后的主动发送 API 调用、同一应用多实例投递语义，均未真实覆盖。
- 本轮 E4 的「入队 + 异步回复」链路是用 HTTP 路由 + 内存 Map 模拟的；真实 SDK 验证用的是独立 probe 脚本而非 DSH 插件内的适配器。

## 对设计与调研的修正 / 补充

1. **`dispose()` 后会话日志仍可读**（设计 §11-1 的原假设「可能被移除」）：store/agents 已移除，但持久日志经 `sessionController.events/state` 仍可读。不过不应依赖；Run 证据仍由插件 storage domain 自存。
2. **`turn/end.reason=completed` 不代表业务成功**：即便 `git push` 被 deny、`write` 被只读沙箱拒绝，turn 仍以 `completed` 结束。这实证了设计 §0-5「完成不由空闲推断、以 `superagent_report` 为准」的必要性。
3. **`tools.restrict` 可在创建后运行期生效**（下一次模型请求即生效），可在 Worker 创建后按需追加限制；对已经发出的请求不追溯。
4. **`pendingInput:['approval']` 只在无本地应答者、由 Remote gateway 转发时出现**：如果插件自己注册了 `approval/request` 监听器并同步应答，则 `state()` 看不到 `pendingInput`。无人值守 Worker 应默认 `approval` 策略 `never` 或不做 ask。
5. **只读沙箱不是「不能写」的完整隔离**：`write` 的错误文本提示可用 `sandbox_permissions` 提权；要确保「只读审查不能写」，必须同时去掉写工具/工具集而非只设 `read-only`（与设计 §5.4 一致，且需用 `tools.restrict` 或预设工具集落到底）。E3 实测：只读 + `tools.restrict({deny:['bash','write','edit','apply_patch']})` 组合下，请求工具表 29 个、无这四个，调用直接 `unknown tool`。
6. **`AGENTS.md` 与沙箱根随 `workingDirectory.set` 生效**：两 Worker 的模型请求都包含 worktree 里的 `AGENTS.md`，工具路径也解析到对应 worktree — 设计 §3「4 件套跟随」得到实证。
7. **把 worktree 目录登记为 Workspace 不产生进程/会话**：仅增加注册表记录，`agents.list()`/`sessions.list()` 不变，且 `sessionIds` 为空（因为 SessionHeader.cwd 仍是主目录规格）。
8. **SessionHeader.cwd 不随目录迁移改变**：两 Worker 的 header cwd 都是主目录，Workspace 成员资格稳定；执行目录靠 `workspace-root/change` 事件。
9. **重启后不会自动恢复任何 Agent**：`agents.list()=0`、`sessions.list()=0`；已 dispose 会话的日志仍可读（`source:'prepared'`），归档会话在 `archivedSessionIds` 中持久保存。插件要自行根据 storage domain 里的 Run/绑定记录决定是否 resume。
10. **自建 resume 必须重新 mount 预设**：`agents.resume({resumeSessionId})` 不传 setup 时模型请求的工具表为空（`write` 报 `unknown tool`）；在 setup 里 `agentPresets.mount(agentCtx, 'standard')` 后 33 个工具恢复。走 `sessionController.resolveAgent(id)` 会自动重挂。
11. **storageDomain 跨重启持久、且 schema 必须是 zod 的 `valueSchema`**（不是 JSON Schema）：写错的记录在 open 时以 `DomainError: ... does not match its schema` 拒绝打开整个 domain。
12. **PR worktree 里的 `AGENTS.md` 会进入模型上下文**（E3 补充已验）：`agent-instructions` 跟随当前执行目录向上查找，不会取主分支版本。需要在 review agent 的 `agent.ctx` 注册 `agent/pre-step` 监听器（`prepend:true`）把 `source.kind==='agent-instructions'` 的消息替换为主分支文本；基线消息与后续增量 `changes` 消息都要处理。
17. **钉钉 Stream 网关不下发 SDK 期望的 `SYSTEM/REGISTERED` 帧**：实测 `client.registered` 恒为 `false`，但 `connected=true` 且真实消息能到达；适配器不能以 `registered` 作为连接就绪/健康检查条件（应以 `connected` + 实际收到帧/消息判断）。
13. **宿主被 `kill -9` 后重启，`state().running=false` 但 turn 并未正常完成**：持久日志读取时会补出 `tool/result(isError, outcome is unknown)` + `turn/end{kind:'interrupted'}`；插件应以 `interrupted` 判定并核对远端副作用，不能凭 `running:false` 或 `turn/end.completed` 判完成。
14. **`whenIdle()` 在调用时已空闲会立即 resolve；`agent/status` 的 `running` 覆盖整个排空区间（跨多个 turn）**：连续两次 followup 时只看到一次 `running`→`idle`，中间两个 `turn/end`。Run 完成必须按 `turn/end` 的 `turn` 编号归属并配 `superagent_report`，不能靠 `whenIdle`/`agent/status`。
15. **执行目录被删除时 `workingDirectory.ensure()` 静默回退到 header cwd（主项目）**，并注入一条「working directory is now main」通知；回收 worktree 前必须没有活 Session 指向它（设计 §9-7 实测证实）。
16. **插件自管 `.worktrees/<slug>` + `workingDirectory.set` 可行，且 linked worktree 内的沙箱 `git commit` 成功**（`dsh-sandbox-policy-git` 自动授予该 Session 共享 git 目录写权限）；`.worktrees/` 写进 `.git/info/exclude` 即可保持主目录 `git status` 干净。

## 复现边界与清理

- 实验只写 `/tmp/e0-dsh`（隔离 DSH_HOME）与 `/tmp/e0-work/{wt-a,wt-b}`（worktree 的未跟踪文件）；`/tmp/e0-work/main/same.txt` 在实验过程中始终为 `base`。
- 每次重跑前需要 `git -C /tmp/e0-work/wt-a checkout -- .` 并删除实验创建的未跟踪文件（`e2-w1.txt`、`e2-continue.txt`、`e0-ask.txt`、`e3-restrict.txt`、`e0-pend.txt` 等），否则第二次运行的 `write` 会走 update 路径。
