# DSH Workspace SuperAgent 使用手册

[返回项目首页](../README.md) · [English](guide.en.md)

[安装](#安装) · [配置](#配置) · [功能介绍](#功能介绍) · [已知限制](#已知限制) · [贡献方式](#贡献方式)

将 DSH 工作区绑定到 Git 仓库与 IM 机器人，把消息转为 Issue、Run 和待人工评审的 Pull Request。

这是面向 DeepSeek Harness（DSH）的每工作区开发助手，支持 `engines.dsh` 声明的宿主版本 `>=0.3.0-rc.1 <0.5.0-0`（当前开发与运行宿主为 0.4.0-rc.1）。一个 DSH 工作区对应一个 Git 项目：每个 IM 对话（工作区 × 机器人 × 会话）长期复用一个 Session，每条消息恢复它、本轮结束后只销毁 Agent；满足准入策略的 Git Issue 事件触发开发 Run，Worker 在插件管理的 worktree 中工作并创建 Pull Request。内部 PR 打开期间，同一分支上的后续开发优先恢复原会话。插件只保留 Session 一个概念：所有插件自建的临时 Session 共用同一条创建/投递/等待/销毁路径，任务触发来源（IM 消息、Issue/PR 事件、review）只决定这次 Session 做什么（提示词与是否绑定 Run），不是会话类型。合入主干分支始终由人完成：插件唯一自己执行的合并是把 Epic 的子 PR 合入该 Epic 的集成分支（见「Epic 编排」）。

核心流程与能力：

- **端到端主流程**：DingTalk Stream 机器人 → IM 触发的临时 Session 创建 Issue → 准入 → Run → Worker 创建 GitHub PR → 评审事件触发新 Run，恢复原开发会话 → 人工合并。
- **独立评审与异常处理**：在独立树上评审外部 PR；PR 来源严格依据 CallIntent 账本（含回执丢失的合并场景）；事件去重与过期版本过滤；按 Ticket 和分支加锁并限制排队并发；待处理事件合并为下一次 Run；崩溃恢复（中断、副作用核对、入站重放）；失败上限与「等待而不重试」；安全回收 worktree（绝不使用 `--force`）。
- **四个 Git 平台**：同一套核心流程支持 GitHub（`gh`）、GitLab（REST v4）、Gitea（REST v1）和 Gitee（Open API v5），每个平台各有自己的 ForgePort。
- **仅出站轮询**：插件主动轮询各平台 API（`src/host/core/poller.ts`、`src/host/forge/poll-events.ts`），没有入站 webhook 路由，也不需要 webhook secret。

完整设计见 [docs/design/workspace-superagent-design.md](design/workspace-superagent-design.md)，阶段决策见 [docs/adr/0002-stage2-review-and-recovery.md](adr/0002-stage2-review-and-recovery.md) 与 [docs/adr/0003-three-git-platforms.md](adr/0003-three-git-platforms.md)，宿主实验依据见 [docs/research/stage0-host-experiments.md](research/stage0-host-experiments.md)。轮询端点、限制与理由见 [docs/research/polling-git-platforms.md](research/polling-git-platforms.md) 与 [docs/adr/0005-poll-git-platforms.md](adr/0005-poll-git-platforms.md)。

## 安装

插件发布在 npm，包名 `@yakumioto/dsh-workspace-superagent`；已发布版本以最新 `vX.Y.Z` Git tag 为准，对应 GitHub Release 与 `package.json` 的版本。使用 DSH CLI 将其安装到 DSH profile：

```
dsh plugin --profile web add @yakumioto/dsh-workspace-superagent
```

或者通过 DSH 插件管理器（不要手工编辑 profile）：

```
plugin_manager install_bundle({ target: "@yakumioto/dsh-workspace-superagent" })
```

profile 会以包名 `@yakumioto/dsh-workspace-superagent` 记录一个 npm 依赖；DSH 插件页和插件市场用语义化版本（如 `0.10.0 → 0.11.0`）显示更新。

`package.json` 的 `engines.dsh` 声明支持的 DSH 宿主范围为 `>=0.3.0-rc.1 <0.5.0-0`；0.3.0 之前的宿主已不再支持，因为客户端页面使用 DSH 的客户端 UI primitives（从 0.2.3-alpha.3 起才作为客户端模块提供，见 ADR 0027）。DSH 在安装和加载插件时按含预发布版本的语义化版本比较校验该范围，不满足的宿主会拒绝加载。声明了 `engines.dsh` 后，DSH 只依据该范围判断兼容性，忽略 `peerDependencies` 中的 `@deepseek-ai/dsh-*` 项；`@deepseek-ai/schemastery` 的 peer 声明不受影响。

仓库不再提交构建产物 `lib/`。npm 上发布的 tarball 里包含它（`files` 仍列出 `lib`，`prepare` 脚本在打包前执行 `npm run build`），所以上面的 npm 安装不需要编译；**从源码安装则必须先构建**——GitHub 源码安装和本地检出安装加载的都是仓库本身，没有 `lib/index.js` 时插件无法加载。在检出目录里执行（需要 Node 24.22.3 或更高版本）：

```
npm ci
npm run build
```

`npm run build` 由 `scripts/build.mjs` 驱动：宿主部分用 `tsc -p tsconfig.build.json` 把 `src/` 逐文件编译到 `lib/`；浏览器部分用 esbuild 把 `src/client/index.tsx` 打包成 `lib/client.js`，并套上 DSH 客户端模块加载器要求的 `window.__ModuleLoader__.load({ id, factory(require) {...} })` 外壳（ADR 0041）。只重建浏览器部分时用 `node scripts/build.mjs --client`。

也可以从 GitHub 源码安装（始终取默认分支最新提交；版本来自由该提交的 `package.json` 或 tag，但更新列表显示 commit hash 而不是版本号）：

```
dsh plugin --profile web add github:yakumioto/dsh-workspace-superagent
```

或者 `plugin_manager install_bundle({ target: "github:yakumioto/dsh-workspace-superagent" })`。profile 会以包名 `@yakumioto/dsh-workspace-superagent` 和浮动的 `github:` 依赖记录该 bundle；这种安装支持下文「更新」中的插件内置更新。它同样从源码加载，取的副本里没有 `lib/`，因此要按上面的说明先在该副本（或自己克隆的检出）里执行 `npm ci && npm run build`。

本地开发时改为安装检出目录：

```
plugin_manager install_bundle({ target: "/path/to/dsh-workspace-superagent" })
```

安装前先在该目录执行 `npm ci && npm run build`（见上），否则没有可加载的 `lib/index.js`。

`package.json` 声明 `dsh.bundle.patch = ./cordis.patch.yml`，插入一个 Host 行 `workspace-superagent`，该行不带任何配置。操作者配置不再由 profile 行承载：插件把它保存在自己的 `<Harness home>/storages/workspace_superagent/settings.json`（一份可手工编辑的 JSON 文档：插件启动时读取它，配置页保存时写回它），按下文在配置页里配置工作区即可；profile 行里的 `config` 不再被读取，也不做兼容（见 ADR 0043）。

### 更新

重新安装不等于更新：插件已安装时，DSH 会把同一个 spec 当作 `already-installed` 拒绝。任选一种方式更新：

- **DSH 插件管理器**：npm 安装可以直接使用插件页的更新动作（registry 包）；也可以先 `remove_bundle` 包 `@yakumioto/dsh-workspace-superagent`，再用同一 spec `install_bundle`。
- **CLI（npm 安装）**：`dsh plugin --profile <profile> add @yakumioto/dsh-workspace-superagent@latest --save-exact` 更新到 npm 上的最新版本，然后重启 DSH 或触发 profile 重组。
- **CLI（GitHub 安装）**：`dsh plugin --profile <profile> update @yakumioto/dsh-workspace-superagent`（或 `add github:yakumioto/dsh-workspace-superagent`）重新解析到默认分支最新提交，然后重启 DSH 或触发 profile 重组。同一 GitHub 来源的另一种写法（完整 URL 与已保存的 `github:owner/repo`）会让 pnpm 把写法归一化回已保存的形式，DSH 无法判断安装了哪个包，会报 `ambiguous-install`（“无法从依赖变更中确定安装了哪一个包”）；此时没有删除任何东西，插件继续可用。证据见 [docs/research/dsh-plugin-update.md](research/dsh-plugin-update.md)。
- **本地 `link:` 安装**：更新源码检出并重新执行 `npm run build`（插件加载的是构建产物 `lib/`，不重新构建跑的就是旧代码，新增文件也没有对应的 `lib/` 文件）；改动会在下一次 profile 重组时生效（例如对该 bundle 行执行 `plugin_manager set_plugin` 并设 `enabled: true`），或重启 DSH。若安装路径变化，删除 bundle 后从新路径重新安装。

DSH 插件页的更新动作只覆盖 registry 包和 commit 固定的 Git 副本；像本插件这样的浮动 `github:` 依赖没有更新按钮。

插件自身也提供更新：配置页的 **插件更新** 区块每 30 分钟检查安装来源，发现更新时 **立即更新** 会通过 HMR 重新加载插件：浮动的 Git 安装运行 `dsh plugin --profile <profile> update @yakumioto/dsh-workspace-superagent` 重新解析，npm 安装运行 `dsh plugin --profile <profile> add @yakumioto/dsh-workspace-superagent@<目标版本> --save-exact` 直接安装检测到的目标版本（旧依赖即使写成精确版本或无法覆盖新版本的范围也能升级）。浮动的 Git 安装（`github:owner/repo` 或 https Git 地址）用 `git ls-remote` HEAD 与 profile 的 `pnpm-lock.yaml` 记录的 commit 比较，页面显示当前与最新 commit；npm 安装（依赖写的是 `^0.16.2`、`0.16.2`、`latest` 这类版本范围）直接用进程的 `fetch` 向 npm registry 发 HTTP 请求读取该包元数据的 `dist-tags`（经 DSH 宿主的全局代理配置；不依赖本机是否装了 `npm` 可执行文件，因此 Windows 上也不会再出现 `spawn npm ENOENT`），与 `pnpm-lock.yaml`（缺失时退回已安装包 `package.json` 的 version）中的当前版本做 semver 比较，页面显示当前与最新**版本**，更新内容尽量取对应版本区间的 GitHub Release notes。lockfile 与 `git ls-remote` 输出兼容 CRLF 换行，Windows 上写出的 `pnpm-lock.yaml` 同样能读到当前版本与 commit。在 DSH Desktop 里，配置页的更新不依赖 PATH 上的 `dsh`：宿主由 `dsh-desktop-host` 的 `lib/index.js` 启动时，更新改用安装包随附的 `dsh-desktop-host/lib/cli.js`（以 Electron 可执行文件的 Node 模式运行，并带上 `ELECTRON_RUN_AS_NODE=1`），因此 Windows 上不会再报 `'dsh' is not recognized`。本地 `link:`、`file:` 或 commit 固定的安装显示“不支持”。页面还显示最近检查时间与失败信息，检查失败时保留已经读到的当前版本并提示可在终端用 `dsh plugin --profile <profile> add @yakumioto/dsh-workspace-superagent@latest --save-exact` 手工升级；配置表单有未保存改动时更新按钮不可用。安装后若仍有正在执行的 Run 或 Session turn，插件不会立即通过 HMR 重载自己（那会取消正在运行的 turn 并打断 Worker），而是先把新版本装上、把重载挂起，等所有活跃 Run / turn 结束后自动重载一次；期间配置页显示“已安装新版本，等待当前运行结束后重载”，此时无需再次点击。没有任何活跃 Run / turn 时，更新仍像以前一样安装后立即重载。保存配置与这个闲置判断无关：保存只写插件自己的 `settings.json` 并就地生效，从不重载插件，因此既不需要等待空闲窗口，也不会打断任何工作。

#### 从 `@local/dsh-workspace-superagent` 迁移

旧的安装以本地包名 `@local/dsh-workspace-superagent` 记录 bundle。profile 用包名作为 `dependencies` 的 key 和 `dsh.profile.bundles` 的条目，因此直接 `install_bundle` 新包名会留下旧依赖。请先删除旧 bundle，再安装新 bundle：

- **DSH 插件管理器**：`remove_bundle` `@local/dsh-workspace-superagent`，然后 `install_bundle` `@yakumioto/dsh-workspace-superagent`（继续使用 GitHub 源码安装时把 target 换成 `github:yakumioto/dsh-workspace-superagent`）。
- **CLI**：`dsh plugin --profile <profile> remove @local/dsh-workspace-superagent`，然后 `dsh plugin --profile <profile> add @yakumioto/dsh-workspace-superagent`（GitHub 源码安装用 `github:yakumioto/dsh-workspace-superagent`）。

之后检查 profile 的 `package.json`：`@local/dsh-workspace-superagent` 不应再出现在 `dependencies` 和 `dsh.profile.bundles` 中，只应保留 `@yakumioto/dsh-workspace-superagent`。如果 profile 级 `cordis.patch.yml` 中有锁定旧模块名的行（`name: "@local/dsh-workspace-superagent"`），必须改成 `name: "@yakumioto/dsh-workspace-superagent"`（或删掉 `name` 只保留 `id`），否则加载器会把该覆盖当作名称不匹配而跳过。修改后重启 DSH 或触发 profile 重组。

### 配置

```yaml
# <Harness home>/storages/workspace_superagent/settings.json（文件本身是 JSON，这里按 YAML 记法示意字段与默认值）
readinessPollMs: 60000                   # 轮询内部 PR 的可合并性/CI，并重新检查被阻塞的 worktree
pollIntervalMs: 60000                    # 轮询各 Git 平台的事件（0 表示关闭）
autoArchiveSessions: false               # 可选；每小时归档超过 24 小时未活动的插件 Session（默认关闭）
updateRegistry: https://registry.npmjs.org  # 可选；npm 安装检查更新时查询的 registry（默认 npmjs）
prompts:                                 # 可选的指令覆盖；留空表示使用默认值
  worker: '...'                          # {repository} {baseBranch} {worktreePath} {branch}
  review: '...'                          # {runId} {ticketId} {ticketNumber} {ticketTitle} {eventKind}
  triage: '...'                          # {repository} {baseBranch} {worktreePath} {ticketTitle} {eventKind}
  im: '...'                              # {platform} {conversationType} {conversationId} {sender} {replyTargetRef} {text}
workspacePolicy:                         # 按工作区路径索引的运行时策略；保存后立即生效，不重载插件
  /path/to/project:
    maxConcurrency: 2
    retryLimit: 3
    agentPreset: standard
    sessionTimeoutMs: 86400000           # 可选；所有 Session 通用的轮次超时（默认 24 小时）
    reviewExternalPr: true               # 评审外部 PR（prompts.review）
    approveExternalIssues: true          # 默认开启：外部作者的 Issue 先只读分诊并等待面板批准
    maxAwaitingApproval: 20              # 待审批 Issue 达到上限后不再启动新的分诊 Run（0 = 不限制）
    reclaimWorktrees: true               # 回收已交付且干净的 worktree
    release: true                        # 允许用户在 IM 中确认发布（默认开启）
    model: { provider: ..., model: ... } # 可选的临时 Session 模型覆盖
workspaces:
  - workspacePath: /path/to/project        # 已存在的目录，注册为 DSH Workspace
    forge: github                          # github（默认）| gitlab | gitea | gitee
    host: github.com                       # gitlab/gitea/gitee 必填；可写 git.example.com、http://host:8080/ 或带子路径的 https://x/gitlab
    proxy: http://127.0.0.1:7890           # 可选；该工作区经此代理访问 Git 平台（http:// 或 socks5://），也可写 { url, noProxy }
    repository: owner/name                 # 仓库路径（GitLab 为 namespace/project）
    tokenRef: GIT_TOKEN                    # gitlab/gitea/gitee 的 API token：凭据引用/环境变量名或直接令牌值（github 使用 gh 登录）
    triggerLabels: []                      # 留空 = 打开的 Issue 即启动 Run
    allowedIdentities: []                  # 留空 = 任意操作者
    baseBranch: main
    worktreeDir: .worktrees
    bot:
      botId: my-dingtalk-bot
      platform: dingtalk                     # dingtalk | ilink
      clientId: APPKEY                       # DingTalk AppKey；ilink 为 ilink_bot_id
      clientSecret: APPSECRET                # DingTalk AppSecret；ilink 为 bot_token（配置页为密码输入框）
      enabled: true
```

配置文档就是这一份 `settings.json`，保存一律就地生效：写文件后插件立即按新值工作，不重载插件、不重启进程，也不打断进行中的 Run 或 IM 轮次，页面不会为任何一种应用方式提示重启。保存按改动内容分两种应用方式，区别只在于要不要重建绑定。只改动**运行时字段**（上面的 `readinessPollMs`、`pollIntervalMs`、`autoArchiveSessions`、`updateRegistry`、`prompts`，以及 `workspacePolicy` 里每个工作区的并发、重试次数、agent preset、Session 超时、外部 PR 评审、外部 Issue 审批与上限、worktree 回收、发布开关与模型覆盖）时是 **retune**：定时器就地按新间隔重排、每个绑定的策略就地重写，运行中的 Run 与 IM 轮次照旧。改动**绑定字段**（`workspaces` 中增删行，以及每行的 `workspacePath`、`forge`、`host`、`apiUrl`、`repository`、`tokenRef`、`ghCommand`、`triggerLabels`、`allowedIdentities`、`baseBranch`、`worktreeDir`、`proxy`、`bot`，以及任何未知键）时是 **rebind**：插件就地按新的行重建绑定，并重启仍在启用的 bot 适配器（已在服务的适配器重入是空操作），不取消任何 Run。

工作区的运行时字段放在根级的 `workspacePolicy` 映射里（以 `workspacePath` 为键），而不是放在该工作区自己的行里：配置页仍为每个工作区显示一份完整表单，而这份映射就是保存时记录运行时那一半的地方，行里只留绑定那一半。运行时读取时会把它覆盖到行上，所以两者同时有值时以 `workspacePolicy` 为准。旧配置把运行时字段写在 `workspaces` 行里也能继续用：第一次保存会把这些字段迁移到 `workspacePolicy`，那一次保存改动了行本身，因此按 rebind 就地重建绑定，同样不重载插件、不取消 Run。

工作区的平台 API 地址由 `host` 按 forge 自动推导，配置页不再提供「API 地址」输入：GitLab 为 `<host>/api/v4`、Gitea 为 `<host>/api/v1`、Gitee 为 `<host>/api/v5`（GitHub 走 `gh`，不需要）。`host` 可写 `git.example.com`、`http://10.190.128.13/`、`git.example.com:8080` 或带子路径的 `http://x/gitlab`：协议按 `host` 自带的 `http://`/`https://`（缺省 `https`），尾斜杠会被去掉，端口与子路径保留，因此 `http://10.190.128.13/` 推导为 `http://10.190.128.13/api/v4`，`http://x/gitlab` 推导为 `http://x/gitlab/api/v4`；保存时 `host` 会被规范化（去掉尾斜杠、保留 scheme 与子路径），非法写法（如 `ftp://x`、带空格或查询串）会在字段上报错。旧配置里写过的 `apiUrl` 仅作兼容保留并继续优先于推导值（用于反向代理等自定义入口），面板不会改写或丢弃它；留空即使用推导值。

工作区的 `sessionTimeoutMs`（写在 `workspacePolicy` 里）是插件 Session 的统一轮次超时（默认 24 小时）；所有 Session 无论由 IM 消息、Issue/PR 事件、review、release 还是 task 触发都使用它。配置文件中的时长字段用毫秒整数；控制面板里的同类字段（`pollIntervalMs`、`sessionTimeoutMs`）接受人类可读写法：`30s`、`5m`、`1h`、`24h`、`7d`，也可组合为 `1h30m`，不带单位的纯数字按毫秒解释（兼容旧配置），单位不区分大小写。面板展示时把已保存的毫秒值格式化成可读写法（如 `1m`、`5m`、`24h`，`0` 显示为 `0`），保存时再写回毫秒整数。`pollIntervalMs` 的 `0` 表示关闭轮询，`sessionTimeoutMs` 最小为 1 毫秒；无法解析、负数或不支持单位的输入会在字段上报错，不会被保存。

`approveExternalIssues` 默认 `true`：**升级后默认行为会变化**——创建者不是仓库 owner/maintainer 的外部 Issue 不再直接启动 work Run，而是先做一次只读分诊并停在 `awaiting_approval`，等操作者在配置页点击「批准开发」后才启动。设为 `false` 恢复旧行为（外部 Issue 直接进入 work Run，与 base v0.31.0 及以前一致）。`maxAwaitingApproval` 默认 `20`：某工作区里 `awaiting_approval` 的 Issue 达到这个数量后，新的外部 Issue 不再启动分诊 Run（分诊本身也要消耗一次 LLM 调用），直到有 Issue 被批准或拒绝；`0` 表示不限制。详见「外部 Issue 分诊与审批」。

`autoArchiveSessions` 是可选的自动归档开关，默认 `false`（配置页为默认关闭的开关）。关闭时插件不注册任何归档定时器、不调用归档；开启后插件每小时检测一次，把本插件创建且最后活动时间距今超过 24 小时的 Session 归档（见「自动归档（可选）」）。

一个工作区最多绑定一个机器人。机器人凭据直接存放在 bot 配置的 `clientId` / `clientSecret` 字段中；仍使用旧字段名 `clientIdRef` / `clientSecretRef` 的现有配置会按值读取，无需迁移。机器人凭据不会进入 ticket、日志或模型上下文（对外传递时经过 `redact`）。Git/forge 的凭据引用（`tokenRef`、`webhookSecretRef`、`webhookSigningTokenRef`）仍通过 `ctx.credentials` 解析（找不到时回退到环境变量）。其中 `tokenRef` 也可以是直接填写的平台令牌值（如 `glpat-…`）；凭据引用名/环境变量名仍按引用解析（解析不到时不发送令牌），其余非空值作为直接令牌使用。配置页的 `tokenRef` 是密码输入框，直接令牌在 describe 响应与页面上只返回脱敏预览（沿用 `redact`，如 `glpat-***`）；未修改直接保存该预览会保留原令牌。

每个工作区可以配置可选代理 `proxy`（`http://` 或 `socks5://`，也可写成 `{ url, noProxy? }`；`noProxy` 是逗号分隔的主机名/域名后缀，命中的目标直连）。该工作区的 Git 平台 API（GitLab/Gitea/Gitee REST、GitHub 的 `gh`）、polling/readiness/release、以及插件为该工作区执行的 `git`/`gh` 子进程（fetch、push、ls-remote 等）都会走这个代理；未配置时行为不变（沿用环境变量或直连）。代理只注入到该工作区的请求和子进程，不会泄漏到其他工作区；配置页对应的工作区卡片可以填写代理地址和不走代理的地址。

IM 访问由**配对码授权**控制，而不是白名单。没有授权的用户或群发来的消息会被记录，但不会投递给临时 Session；机器人会在同一会话中回复一次性授权码：

```
你还没有权限，请在 DSH「工作区 SuperAgent」配置页输入授权码 XXXXXX，10 分钟内有效。
```

- 私聊消息（`conversationType === '1'`）授权其发送者（`senderStaffId`）。
- 群消息（`conversationType === '2'`）授权整个群（`conversationId`，以 `conversationTitle` 标注）。
- 授权码短期有效（10 分钟）、一次性使用、持久化在插件的记录库中；未过期时对同一目标复用。
- 操作者在配置页对应工作区的授权区域输入授权码（仅所有者可调用的管理 RPC `authorize`，带该工作区的 `workspaceId`）；授权按工作区保存，因此重命名机器人会保留授权，也可以逐条撤销（`revokeGrant`，带同一 `workspaceId`）。授权只作用于所属工作区：其他工作区的机器人不会放行同一用户或群。已授权的用户或群发来下一条消息时，会立即交给该对话的 Session 处理（首次则新建）。
- 从配置中移除机器人（解绑或移除工作区行）会删除其持久化机器人记录及该工作区的授权和授权码；重命名 `botId` 会替换记录并保留授权。

## 功能介绍

### IM 入站（DingTalk Stream）

每个启用的 DingTalk 机器人通过 `dingtalk-stream` 连接，使用帧的 `headers.messageId` 同步 ACK Stream 帧，并按该 key 持久去重；检查工作区的授权（对未授权目标签发或复用配对码），然后为每条已授权消息在所属对话的 Session 中处理。

### IM 入站（微信 iLink）

`platform: ilink` 绑定一个微信个人号机器人（`clientId` = `ilink_bot_id`，`clientSecret` = `bot_token`）。适配器用 bot token 长轮询 `/ilink/bot/getupdates`，归一化文本私聊消息（iLink 没有群聊），按 uint64 `message_id` 去重，并用 `/ilink/bot/sendmessage` 带上入站 `context_token` 回复。配置页的 iLink 机器人行提供**微信扫码绑定**（`get_bot_qrcode` / `get_qrcode_status`，包括手机上的 `need_verifycode` 验证码），确认后填入 `clientId` 和 `clientSecret`。见 [docs/research/ilink-im-capabilities.md](research/ilink-im-capabilities.md)；媒体与群聊不在范围内。

### 临时 Session 与触发条件

插件自建的所有临时 Session 都走同一条生命周期：以任务给出的路径为 `cwd` 创建或恢复 Session（使用绑定配置的预设与模型），注册到唯一的 Session 注册表，投递一个 prompt，等待本轮 `turn/end`（超时则取消，宽限时间后仍未结束也会释放），排空派生的 subagent Session 并 `dispose`。所有临时 Session 都在首个 `turn/start` 后加入所属 Workspace 的成员列表（创建时保持非成员）。任务触发来源只决定这次 Session 做什么——提示词（`prompts.im` / `prompts.worker` / `prompts.review` / `prompts.triage` / `prompts.task` / `prompts.release`）、是否绑定 Run 与队列键；所有 Session 共用工作区的 `sessionTimeoutMs`，不再按任务区分会话类型或角色。工具只按 Session 的能力工作（是否拥有活跃 Run、是否带 `inboundKey`），不依赖命名角色。插件的 `superagent_*` 工具按 Agent 注入：它们不进入宿主全局工具列表，只有插件驱动的 Agent（本轮创建、恢复或借用的宿主 idle Agent）在运行时被授予，GUI 用户自建会话看不到它们（issue #185）。

同一个 IM 对话（`workspaceId|platform|botId|conversationType|conversationId`）长期复用同一个 Session：首次收到授权消息时创建 Session，并把「对话 ↔ Session」绑定持久化在插件记录库（`<Harness home>/storages/workspace_superagent/superagent.db`，SQLite，一条记录一行）的 `im_conversations` 表（含 Session id 与当前话题标题）；后续每条消息经 `ctx.agents.resume` 恢复它，只投递当前用户消息、发送者与会话信息、`inboundKey`、最新基础分支快照与行为约束，不再注入任何历史块。本轮 `turn/end` 后插件只 `dispose` Agent（释放内存，保留 Session 及其日志），不创建新 Session。插件重启后按该绑定继续恢复原 Session；Session 已归档、被删除或确认无法恢复时自动新建 Session 并更新绑定；仍被使用的 Session（本进程或其他进程持有）不会被替换，消息保持 `pending` 等待重试且不消耗重试次数；宿主只是保活为 idle 的 Agent（例如在 GUI 中打开过的会话）不算占用，插件会直接向它投递本轮消息，本轮结束后也不 `dispose` 它。不同用户私聊、不同群聊之间完全隔离。每收到一条已授权的普通消息，插件先立刻在同一会话中回一条简短回执（「已收到，正在交由会话处理中。」），再恢复或创建会话 Session 并投递消息；回执按入站消息幂等持久化在 outbox（`kind: 'im-ack'`），重试、重放或重启都不会重复发送，也不会把该消息标为 `done`（只有会话的 `superagent_reply` 才会）。未授权的配对码消息、插件内部的合成消息（如任务结果）以及由插件直接处理并回复的命令（`/new`、`/release`）不发回执。新消息即使打断了正在进行的 turn，也照常收到自己的回执。同一对话内，新消息会**打断**正在进行的 turn：用 DSH 合法的 `user` 取消原因中止旧 Agent 的 turn，被中断的消息标为 `interrupted`（终态，不重试，且拒绝再 `superagent_reply`）；新消息排到队首，待宿主结束被取消的 turn 并释放旧 Agent 后，在同一个 Session 中下一个处理，此前已排队的消息保留原位、之后仍会被答复，不会被丢弃。重试或重放中较早的 `pending` 消息不会打断正在进行的 turn，按到达顺序等待。不同对话仍可并行。Session 在首个 `turn/start` 后加入所属 Workspace 的会话成员列表（创建时保持非成员，避免空白 Session 被 GUI「新会话」复用）。标题为 `问答 · <最新话题摘要>`，直接更新原 Session：话题变化时随之更新，「继续」「好的」「就这样做」等没有独立语义的消息保留原话题标题，不含项目名和短 id，沿用 80 字节截断规则；不为此额外发起 LLM 请求，也不覆盖人工重命名。用户在 IM 中发送 `/new` 会解除当前绑定并回复确认，下一条消息开启全新 Session，不继承旧上下文。仍在绑定的 IM 对话 Session 不会被自动归档；被替换或重置后的旧 Session 按下方规则正常归档。

IM 对话的 Session 回答问题、搜索/读取 Issue、创建 Issue（`superagent_create_issue`，按标题幂等；`kind: 'feature'` 添加 `enhancement` 标签，`kind: 'bug'` 添加 `bug` 标签）、更新已有 Issue（`superagent_update_issue(number, title?, body?, labels?)`，仅限本工作区仓库的 Issue，可改标题、正文或整组标签；变更记录 CallIntent 并经统一事件路径进入准入）并回复（`superagent_reply`）。当该 Issue 正由某个活跃 Run 的 Session 处理时，变更（无论是 `superagent_update_issue` 还是平台上的人工编辑/评论/改标签）会通过 `agent.steer` 作为一条更新消息插队投递到那个 Session 的下一步边界（该消息以 `source.kind = 'user'` 投递，因此在 GUI 中显示为可见的插队/用户消息而不是折叠的上下文注入），不再排成后续 Run；只有通过准入且本会等待 Ticket 锁的事件才走插队，投递不可用（Session 不在本进程、Agent 已释放或不支持 `steer`）时退回 pending，等当前 Run 结束后由 `reevaluatePending` 合并成下一轮；投递成功后轮询读回的同一次修改不再重复触发。对话历史、上下文恢复与压缩完全由 DSH 原生 Session 机制管理。它拥有完整工具集（不使用 `tools.restrict`）并在本轮被授予 `superagent_*` 插件工具；默认 `prompts.im` 禁止编辑代码或文件、禁止运行开发命令：当用户提出需要建 Issue 的开发需求时，先用自己的话复述它理解的目标和用户要解决的问题并等待用户确认（用户补充或修正时重新复述，直至确认；纯问答、查询或简单澄清不复述，用户已确认或表示不用确认时直接建单），确认后按双方达成一致的需求准确完整地用 `superagent_create_issue` 创建新 Issue 或用 `superagent_update_issue` 更新已有 Issue，再用 `superagent_reply` 附上 Issue 链接，而把不属于本项目功能/缺陷的一次性工作引导为用 `superagent_start_task` 发起的任务（见下文「IM 一次性任务」）。仓库提供 GitHub Issue 模板（`.github/ISSUE_TEMPLATE/feature_request.md` 和 `bug_report.md`），标签与 `superagent_create_issue` 按类型添加的标签一致。Run 创建的 Session 标题统一为 `类型 · 对象 · 摘要 · 短 id`（分隔符固定 ` · `，不带插件名）；类型段说明这次 Session 做什么（不是会话类型）：Issue 的 work Run 为 `问题 · #<N> · <Issue 标题> · <4 位 hex>`，PR 的 work Run 为 `合并 · #<N> · <PR 标题> · <4 位 hex>`，PR review Run 为 `评审 · #<N> · <PR 标题> · <4 位 hex>`，外部 Issue 的分诊 Run 为 `分诊 · #<N> · <Issue 标题> · <4 位 hex>`，release 版本 PR Run 为 `版本 · v<X.Y.Z> · 发布版本 PR · <4 位 hex>`，任务 Run 为 `任务 · <本工作区项目> · <指令摘要> · <4 位 hex>`；短 id 取自 Run id 的哈希前 4 位。IM 对话 Session 的标题为 `问答 · <最新话题摘要>`，不含对象与短 id。标题总长不超过 80 UTF-8 字节，只截断摘要段并在末尾加 `…`，Run 标题的对象与短 id 始终保留。所有 Session 在首次 turn 时加入对应仓库 Workspace。人类自己的 GUI 会话永远不会被选作 IM 对话的 Session；只有绑定 Session 本身被宿主保活时，本轮消息才会投递进它。

### IM 一次性任务

IM 对话里可以发起一次性、可以做任何事情的任务（改任何仓库的文档并开 PR、查询或运维类任务，也可以改本项目；它不是本工作区项目的 Issue）。IM 会话在判断工作不属于本项目功能/缺陷时调用 `superagent_start_task(instruction, repository?)`：

- **落点与授权**：任务唯一的落点约束是**在发起对话所在的工作区创建 Session**（`workspaceId` 为对话所在工作区），沿用该工作区的 preset、model、proxy、`sessionTimeoutMs` 与完整工具集。任务**不受项目或 git 仓库限制**：`repository` 是可选提示（`owner/repo`，用于任务提示词与结果报告；Run 标题的对象始终是本工作区项目，避免不受长度约束的自由文本进入不截断的标题对象段），插件既不按配置的工作区校验它，也不拒绝对话所在工作区自己的仓库；任意仓库（含未配置为工作区的仓库）、本项目、或没有仓库的纯查询/运维任务都可以跑。不再有「已配置工作区仓库列表」这层授权边界：授权的是该工作区的 IM 用户在本工作区内执行一次性任务，任务与工作区 Worker 具有相同可达范围。每个发起工作区同时只跑一个任务；一次任务只能由发起它的 IM 对话取消（`superagent_cancel_task`），其他对话或已结束的任务会被拒绝。
- **执行**：插件创建一条持久的 Task 记录和 `purpose: 'task'` 的临时 Run（无平台 Ticket，合成 Ticket id 为 `task:<runId>`），在发起工作区自己的分支 `task/<8 位 hex>` 的 worktree 中运行（cwd 属于本工作区）。任务 Session 与发起它的 IM 对话 Session 不是同一个 Session，不复用对话绑定；它可用完整工具集（含 shell、git 写、`gh`）。任务需要别的仓库时由 Worker 自己在本工作区检出之外建立一个检出（例如 `git clone` 到临时目录，保持任务 worktree 干净），并在那里用 git/gh 提交与开 PR（`superagent_push` / `superagent_create_pr` 只操作本工作区的 Run 分支）；本工作区检出（用户自己的 working tree）不被插件修改。任务提示词（`prompts.task`）说明任务 Session 在本工作区、不受项目/仓库限制、不改本工作区代码除非任务要求、不建分支/PR 除非任务要求、不合并。任务的 PR 记为 `source.kind = 'task'`：它不是本工作区的内部开发 PR，不触发 release、review 或 base sync；任务 worktree 在任务 PR 合并/关闭后（或没有 PR 时超过保留期）被回收。
- **反馈**：任务 Run 结束（成功、失败、取消或被中断）后，插件把结构化结果作为一条**内部消息**投递回发起它的 IM 对话（复用该对话长期 Session，来源标记 `synthetic`，不更新话题标题、不读基础快照），该 Session 再用 `superagent_reply` 用用户的语言回复实际结果（有 PR 时附上链接）。插件不直接回复用户，避免重复。任务结果消息以 task id 幂等，只投递一次。
- **资源与恢复**：任务数受每个发起工作区的单任务限制与 `maxConcurrency` 约束，时长沿用发起工作区的 `sessionTimeoutMs`；任务失败不消耗 work 的重试次数。计划内的插件停止（重启 DSH 时插件被卸载）打断的任务在下一次启动时以同一分支重试一次；崩溃打断的任务不重试，启动后把中断结果告诉对话。任务不出现在控制面板的待处理列表中（状态可通过 `status()` 的 `tasks` 查看）。

每条入站消息持久化在 `inbound` 表，状态为 `pending` / `dispatched` / `done` / `interrupted` / `dead`（未授权为 `unauthorized`）。会话创建失败、超时或 turn 以错误结束时会回到 `pending` 并按最多 3 次重试，超过上限标记为 `dead`；turn 正常结束却没有调用 `superagent_reply` 也会标记为 `dead`；正在进行的 turn 被同一对话的新消息打断时标记为 `interrupted`（终态，不重试，拒绝 `superagent_reply`）。进程重启时，遗留的 `dispatched` 消息（没有活跃临时 Session）会回到 `pending` 重试（重试次数已用尽则 `dead`）；`superagent_reply` 按 `inboundKey` 幂等，重试不会重复发送。`status()` 与配置页 RPC 暴露活跃临时 Session 数量及入站 `pending` / `dispatched` / `interrupted` / `dead` 计数。

### 自动归档（可选）

`autoArchiveSessions: true`（默认关闭）时，插件每小时检测一次，把**最后活动时间**距今超过 24 小时的本插件 Session 归档。范围是插件创建并记录在记录库 `managed_sessions` 表中的全部 Session（无论由 IM 消息、Issue/PR 事件、review 还是 release 触发）；人工在 GUI 创建的会话不在其中，永远不会被自动归档。仍处于活跃 turn 或正在运行的 Session 会被跳过；宿主通过 `workspace/session-activity` 报告的 job、subagent、schedule 等活跃工作也会使 `archiveSession` 拒绝，本次检测跳过该 Session。

- 时间基准：优先读取宿主持久化的 Session 时间戳与事件时间（`sessionQuery.readSession` 的 header `createdAt` 与全部事件 `time`；或活跃 Session 的 header `createdAt`）；宿主信息不可用时退化为插件记录（Session 创建、`turn/start`、`turn/end` 与销毁时的时间）。只有**超过** 24 小时未活动才归档，24 小时内不动。
- 归档走宿主 `workspaceRegistry.archiveSession(sessionId)`（不带 `stopActivity`）：只把 Session 写入归档集合，不删除 Session 日志、消息或工作区成员资格；归档后可在 GUI 的归档列表中手动取消归档，插件不会在之后的检测中再次自动归档用户已取消归档的 Session。
- 定时器随插件生命周期启动/停止并 `unref()`；未勾选时不注册任何归档定时器、不产生归档调用，手动触发检测也不会归档任何 Session。重启后不补跑，下一次每小时检测自然生效。`autoArchiveSessions` 是运行时字段：在配置页勾选或取消后立即生效，计时器就地启动或停止，不需要重启插件。
- 回答结束时的 `dispose` 不是归档（ADR 0014 的临时 Session 生命周期保持不变）；IM 对话 Session 回答后保持未归档。仍在 `im_conversations` 中绑定的 IM 对话 Session 与打开的内部 PR 当前使用的开发 Session 一样被跳过，不会被自动归档；`/new` 或重建后不再绑定的旧 Session 按上面的规则正常归档。

### Git 轮询

`pollIntervalMs`（默认 60 秒）：插件自己调用平台 API（`issues?since=/updated_after=`、评论、仍在跟踪且未终态的 PR 的评审、其 head commit 的 CI），把每个 Issue/PR 与上次快照做 diff，并把变化转成与之前相同的归一化事件，按稳定的事件 id 只存一次。已关闭的 Issue 与已合并/已关闭的 PR 属于终态，不再被跟踪，也不再请求它们的评审与 CI（`processed` 的 Issue 仍打开，继续跟踪）；重新打开后从平台列表重新出现并恢复跟踪。各工作区并行轮询，同一工作区不重叠，慢的或失败的工作区不会拖住其他工作区。Ticket 在下一次轮询时更新；只有通过准入才会启动 Run。首次轮询记录打开的 Issue/PR 基线，而不是重放历史活动；但本工作区通过 `superagent_create_issue` 创建（有 confirmed CallIntent）且尚无 Ticket 的 Issue 不算历史，即使它创建于基线之前，下一次轮询也会补发一次 `issue_opened` 并按准入规则决定是否启动 Run；失败时保留游标并按 2 倍退避（上限 15 分钟）。`pollIntervalMs` 与 `readinessPollMs` 都是运行时字段：改完保存后定时器就地按新间隔重排，不需要重载插件。不注册入站路由，也不需要 webhook secret。GitHub 使用 `gh` 登录（classic token / App token；细粒度 PAT 无法读取 check runs），GitLab 需要 `api`（写）权限，Gitea 需要 `read:issue` + `read:repository`（以及写权限），Gitee 使用私人令牌（`Authorization: Bearer`），令牌需具备仓库与 Issue 的读写权限。Gitee 的 Issue 编号是字符串（如 `IL67YF`，区分大小写），PR 编号才是整数：分支名、worktree 目录、Ticket key、链接和 `Closes #IL67YF` 引用都按字符串处理；纯正整数的 Issue 编号仍规范化为数字以兼容其他平台。

### 准入

准入规则是 `src/host/core/ticket-logic.ts` 中的纯函数：触发标签（留空 = 不设门槛，打开的 Issue 即启动 Run）、允许的操作者身份、Ticket 状态/锁、分支锁、工作区并发与重试上限。

未关闭 Issue 上的新评论可以在 `waiting_external`、`processed` 或 `needs_human` 状态下准入新一轮 Run，对 `processed` Issue 的编辑（`issue_edited`，例如 `superagent_update_issue`）同样会开启新一轮开发，Issue 重新打开也可把 `needs_human` 重新准入（其他事件与标签不会；已关闭 Issue 不自动触发；`needs_human` 只接受评论与重新打开，编辑和标签仍等待人工；重试上限耗尽导致的 `needs_human` 仍会被 `retry-limit` 拒绝，只能由操作员重新排队），准入时清除等待状态与 `processed` 标记；Worker 的提示词包含该 Issue 最近的评论（最多 20 条），因此即使多个待处理事件合并成一个 Run，也不会丢掉中间评论的内容。

### 外部 Issue 分诊与审批

谁能直接让 Issue 进入开发由 **Issue 的创建者** 决定，与后来评论的人无关：

- 直接进入 work Run：`source.kind === 'im'`（IM 授权用户通过会话创建）、`source.kind === 'agent'`（插件或 Worker 创建）、创建者是仓库 owner/maintainer 的外部 Issue（`source.trusted === true`），以及已有 work Run 的旧 Ticket。平台判定：GitHub 用 Issue 的 `author_association`（`OWNER` / `MEMBER` / `COLLABORATOR` 可信，`CONTRIBUTOR` / `NONE` 等外部）；GitLab 查项目成员 `access_level >= 30`（Developer 及以上）；Gitea 查仓库 owner 或 collaborator 权限（`write` / `admin`）；Gitee 查仓库 owner 或 collaborator 权限（`admin` / `write` / `push`）；拿不到成员信息、查询失败或 404 一律按外部处理。判定结果随快照记在 `ticket.source.trusted`，并缓存作者查询结果。
- 其余外部 Issue 不启动 work Run：第一次触发只创建一个 `purpose: 'triage'` 的只读分诊 Run——没有分支、没有开发 worktree，只用一份 detached 的 base 分支快照（`.worktrees/base-<commit>`，与 IM 快照相同，结束即释放）读代码；提示词（`prompts.triage`）要求它读 Issue 标题/正文/评论，判断是否明确可执行、缺什么信息、大致影响范围并写一段给作者的回复。
- 分诊结束后，插件从 Run 报告生成一条 Issue 评论（CallIntent `superagent_triage_comment`，结论与回复文本相同的评论只发一次，其 `commentId` 用于 `self-event` 回显抑制，不会被轮询当成新事件再次触发），把结论（`verdict` / `summary` / 评论 id 与链接）记在 Ticket 的 `triage` 上，Ticket 进入 **`awaiting_approval`**。分诊 Run 失败、中断或没有报告时 Ticket 进入 `needs_human`（不消耗 work 的重试次数），操作者「重新排队」会再跑一次只读分诊。
- `awaiting_approval` 期间 Issue 上的普通评论、编辑、标签事件既不启动 work Run，也不重复分诊刷评论。配置页总览的「待办事项」列表（类型为「待审批」）列出标题、作者、分诊结论与 Issue 链接，提供「批准开发」「拒绝」按钮（管理 RPC `approve` / `reject`，`{ ticketId }`）。**批准**（`approve`）把 Ticket 置回 `tracking`、写入 `approval.at`，并在 Issue 分支（`agent/issue-<N>`）上创建 work Run——分支和 worktree 只在批准之后才创建；**拒绝**（`reject`）进入 `rejected`，之后不会再自动启动 work Run。
- **任何评论都不算批准**，无论评论者是 owner/maintainer 还是外部作者：`rejected` 或被关闭后重新打开的 Issue，评论或 reopen 只重新做一次只读分诊并回到 `awaiting_approval`，仍不建 worktree、不直接开发。已在开发中的内部 PR / Issue 上的 owner/maintainer 评论仍按原规则 steer 到运行中的 Session，与审批无关。操作者对 `needs_human` 的外部 Issue「重新排队」也只会重新分诊，不会绕过审批。
- 分诊受资源限制：并发和排队沿用工作区 `maxConcurrency`；分诊 Run 的轮次超时取 `min(sessionTimeoutMs, 10 分钟)`（最少 1 分钟）；`maxAwaitingApproval` 限制待审批数量，达到上限后新的外部 Issue 不再分诊（`approval-limit`）；分诊失败不计入 work Run 的重试次数（`failureCount` 排除 `purpose: 'triage'`）。
- **与 `allowedIdentities`、`triggerLabels` 的关系**：二者是准入的前置门槛，先于可信判定生效。`allowedIdentities` 非空时，不在名单里的操作者（事件 actor）使该事件直接 `actor-not-allowed`，无论是外部 Issue 还是维护者评论；`triggerLabels` 非空时，Issue 必须带有任一触发标签才可能进入分诊或 work。通过这两道门槛后，外部 Issue 得到的 run 是只读分诊，审批后才变成 work Run。`approveExternalIssues: false` 关闭审批门后，外部 Issue 恢复与维护者创建相同的直接 work 路径。
- **分诊 Session 与开发 Session 复用**：一个 Issue 共用一个 Session。分诊 Run 新建的 Session（标题 `分诊 · #<N> · <标题> · <短 id>`）会被之后的重新分诊和批准后的 work Run 用 `ctx.agents.resume` 恢复（同一 `sessionId`），而不是新开；批准后的 work Run 先把 Session 的 `cwd` 切到新建的开发 worktree，并投递带有「分诊阶段已结束，现在按批准结果开发」说明的 work 提示词，同时把标题从插件自己的分诊标题改为 `问题 · #<N> · …`（不覆盖人工重命名）。Session 已归档或无法恢复时退回新开。分诊的「只读」是提示词约束而非工具限制（与所有临时 Session 一致）；复用后是同一 Session 从只读切到开发。

### 已处理标记（Processed）

关联 PR 通过 CI 且没有合并冲突的 Issue 会被标记为 `processed`：在 Issue 上评论、添加 `已处理` 标签，并向创建该 Issue 的 IM 会话回复（仅限 IM 创建的 Issue；开发者创建的 Issue 只评论和加标签）。插件永不关闭 Issue：PR 正文带有 `Closes #<n>`，由平台在人工合并时关闭。就绪状态在 PR 事件和轮询（`readinessPollMs`）中检查；普通 PR 不再需要提升版本，发布是独立的发布任务（见「发布」）。Issue 在有活跃 Run 时不重新标记为 `processed`；评论、编辑或重新打开会清除该标记，待新一轮（该 Issue 上最近一次 work Run）的改动就绪后再次标记，并发布一条新的「已处理」评论、向 IM 会话再回送一次通知（正文带 PR head 短 SHA，以区分轮次）；`已处理` 标签只添加一次。同一轮内的重复轮询、重启与重试按轮次标识去重（评论用轮次作用域的 CallIntent，IM 回复的 outbox 键也带轮次），不会重复发布评论或重复通知。

### 冲突修复

当轮询发现内部 PR 存在真正的合并冲突时，会生成一个合成的 `pr_conflict_detected` 事件（id 绑定到 PR 的 head 与 base commit），在 PR 分支上启动一个 work Run，要求 Worker 合并 base 分支并解决冲突。对相同 head/base 的重复轮询会去重；新的 head 或 base 会再次触发。为已被取代的 head 报告的冲突会被忽略。

### PR 合并或关闭后不再派发合成修复工作

终态优先：PR 一旦 merged 或 closed，插件就不再为它派发或启动任何合成修复工作（`pr_base_sync` 与 `pr_conflict_detected` 都包括在内）。派发时的 `(head, base)` 去重挡不住这种情况——base 分支在合并后继续前进就会产生新的 id——所以终态是显式压制，并有三道保护：

1. **派发前复核。** 轮询在派发合成事件之前，若取到的 facts 已是终态就跳过，并把本地 Ticket 的 `externalState` / `state` 修正为对应的终态；否则再读一次 PR，确认它仍然打开才 `ingest`。跳过时一定写日志（首次读到就是终态时是 `readiness: skip repair for merged PR #N`；确认读翻成终态时是 `readiness: skip base-sync for merged PR #N` / `readiness: skip conflict repair for closed PR #N`），不会静默丢弃。重复轮询同一 `(head, base)` 且事件已记录时直接早退，连确认读都不花。
2. **准入复核。** 合成事件携带它被构造时的真实状态（不再固定写 `state: 'open'`），已终态时干脆不构造事件；准入侧对合成事件额外检查这份状态，非 open 时以 `pr-not-open` 拒绝，并把 Ticket 修正为对应终态。
3. **启动前复核。** 合成修复 Run 可能在排队期间被人工合并抢了先机：Run 启动前会再确认一次 PR 仍打开，已终态时不创建 worktree、不创建 Worker Session，Run 以 `cancelled` 结束，`error` 写明原因（`PR #5 is merged; the pr_base_sync repair is skipped`），并修正 Ticket 状态。

读取 PR 失败（网络或平台错误）不等于终态：确认读失败只记日志，不阻止修复工作，避免平台抖动把该做的工作吞掉。仍然打开且确实冲突或落后的 PR 照常派发。

### 未合并 PR 自动同步最新 base

并行开发时，未合并的内部 PR 会落队。就绪轮询还会报告每个打开的内部 PR 是否落后于 base 分支（`behindBase`）：落后时生成合成的 `pr_base_sync` 事件（id 绑定到 PR 的 head 与 base commit），在 PR 分支上启动一个 work Run，要求 Worker 把最新 `origin/<baseBranch>` 合入 PR 分支、解决冲突、运行检查并推送；推送会让平台重新对该 PR 运行 CI。相同 `(head, base)` 的重复轮询由路由去重，新的 head 或 base 会再次触发；PR 合并或关闭后不再跟踪；仅覆盖插件创建的内部 PR（`source.kind === 'run'`），外部 PR 不会被改写分支（冲突或落后时改为发评论提示作者，见下文「外部 PR 评审」），版本 PR（`release/vX.Y.Z`）豁免。解冲突失败会落到 `pr_conflict_detected` 流程，CI 失败会落到 `pr_check_failed` 流程，通过后等待人工合并。本实现用 Worker Run 而不是平台 update-branch 接口（GitLab 没有等价 REST 接口，GitHub 的接口遇冲突返回 422 仍需 Worker 解冲突）。

平台支持：GitHub 通过 compare API（`behind_by > 0`，不使用仅在严格分支保护规则下才出现的 `mergeStateStatus=BEHIND`，`baseRefOid` 只是记录时的 base 提交，当前 base head 另行读取）；GitLab 通过 MR 的 `diverged_commits_count > 0`；Gitea 通过 pull 的 `merge_base` 与 `base.sha` 不同；Gitee 通过 compare 的 `base_commit.sha` 与 `merge_base_commit.sha` 不同（读取失败为 `null`）。读取失败或平台不返回该字段时为 `null`（未知），不会触发同步，降级为只在出现真实冲突时走 `pr_conflict_detected`，Worker 提示词仍要求先合并落后于 `origin/<baseBranch>` 的 base。

### Run / Worker

内部 PR 打开期间，Issue 追补、评审修改、CI 返工、冲突修复、同步基础分支和版本修复都优先通过 `ctx.agents.resume` 恢复创建 PR 的开发会话。插件核对工作区、仓库、分支和 worktree，重新挂载工具并设置工作目录。宿主只是保活为 idle 的 Agent（例如该 Session 在 GUI 中打开着）不算占用：本轮直接借用它交付消息，结束后保持宿主原样、不 `dispose`；若该 Session 仍被运行中的宿主 Agent 或其他写入者持有，Run 不会立即失败，而是回到 `queued` 并按递增间隔重试（15 秒起、翻倍、上限 5 分钟，或宿主变为 idle 时立即重试），不消耗重试次数。每轮仍有独立的 Run 和报告，结束后释放 Agent。等待执行的事件沿用现有分支锁和排队规则。

自动归档跳过打开的内部 PR 正在使用的开发会话。若会话已被手动归档，或在投递前无法恢复且没有其他实例占用，插件会新建会话，后续开发沿用该轮正常结束后的替代会话。PR 关闭或合并后不再按该 PR 恢复。外部 PR 评审和发布任务仍各自新建会话；IM 对话按对话复用同一个 Session（ADR 0023）。

Run 是无人值守的：没有用户在另一端，Worker 不等用户回复，也不把实现取舍交回用户（Run 中不需要也不应使用 `ask_user_question` 追问用户）。缺信息时它按项目自身的规则自行决定——AGENTS.md、GLOSSARY.md、`docs/adr/` 与既有代码约定，必要时查一手来源——选择最小、最贴合现有模型、最易回退的改动，并把理由写进提交信息、PR 描述或 ADR。只有确实只能由用户提供或决定的事（业务需求、外部凭据或账号、不可逆操作、授权）才停住 Run，用 `superagent_report` 以 `needs_human`（若答案一到就能继续推进则用 `waiting`）报告，并给出选项、建议与后果。这些规则是固定的：即使操作者替换了 `prompts.worker`（或其它 Run 提示词），插件仍会在每份 Run 提示词末尾追加不可配置的无人值守规则；插件还注册了 `user-questions/request` 应答器，无人值守的 Run 发出的 `ask_user_question` 由它立即以同一套固定回复作答并记录日志，回复不选择任何选项、也不批准任何事，因此业务或不可逆的决定仍不会替用户做出（ADR 0038）。IM 对话有人在场，不受影响：其复述确认照旧等待用户。

### Base 分支同步

插件从不 `pull`、`checkout` 或 `reset` 用户自己的工作区检出（它可能有未提交改动或位于其他分支）；只在需要时经工作区 `proxy` 执行 `git fetch origin <baseBranch>` 更新 `origin/<baseBranch>` 引用：

- **Work Run**：准备 worktree 前总会 fetch（同一工作区的并发 fetch 合并为同一个在途请求）。新建分支的 `baseCommit` 取 `origin/<baseBranch>` 的最新提交，并写入 Run 与 Worktree 记录；复用已有分支的 worktree 时同样执行 fetch，Worker 提示词给出 `origin/<baseBranch>` 与 worktree base commit，便于先合并最新 base。fetch 失败不会当作成功：记录日志、明确回退到本地 `HEAD`，并把 `baseSync`（ok / source / commit / error）写入 Run 与 Worktree 记录及 Worker 提示词。
- **IM 对话 Session**：每条消息启动时 fetch（同一工作区 60 秒内复用上一次结果），采用**快照 worktree** 方案（按提示词只读使用，并非技术强制）：在 `.worktrees/base-<commit>` 创建或复用固定到 `origin/<baseBranch>` 的 detached worktree。Session 的 `cwd` 仍是工作区路径，提示词给出快照路径、工作区本地 `HEAD`、`origin/<baseBranch>` 及两者的 ahead/behind 关系，会话从快照读取最新 base 的代码；因此长期存在的 Session 每轮都基于最新 base 分析，不会引用已回收的历史快照。快照按 commit 寻址，刷新到新 base 不会改动旧快照；同一工作区的并发快照刷新按工作区加锁串行。快照的持有按本轮入站消息计（而不是按 Session），本轮结束并 dispose Agent 后释放，最后一个持有者释放且快照干净、没有存活 Session 指向时即被回收。fetch 失败或快照创建失败时提示词明确说明对应失败、工作区可能已过期。

### Worker 插件工具

Worker 可以使用 `superagent_push`、`superagent_create_pr`、`superagent_comment`（抑制回显的评论）和 `superagent_report`，命令的使用本身不强制：Worker 同样可以用 `git push`、`gh pr create`（或 `glab mr create` / `tea pulls create`）以及其余 shell。工作是必须落到 PR 上：work Run 报告 `succeeded` 时插件会按该 Run 的分支查询 PR/MR，分支上没有 open 或已合并的 PR/MR（已关闭未合并、其他分支或查询失败都不算）时，Run 记为 `unverified`（error 为 `no PR was created for branch …` 或 `could not verify PR for branch …`），Ticket 进入 `needs_human` 并带同一原因，日志同样记录；该检查按分支匹配，不要求必须经由 `superagent_create_pr`。head 分支是某个 work Run 的分支的 PR 即使没有 CallIntent 也视为内部 PR（`source.kind = 'run'`，关联到该 Issue）。每个 Worker 和 IM 触发的临时 Session 都以 `danger-full-access` 和完整工具集运行，并在本轮被授予 `superagent_*` 插件工具（按 Agent 授权，GUI 会话没有）；`approval` 策略为 `never`，且无人值守的 Run 也不会停在 `ask_user_question` 上等用户（见上），因此不会阻塞。

先自审再发布是 Worker 的首要职责，写在默认提示词里：一轮工作先完成改动，再自审（读自己的 diff，或委派给 subagent 并**等它给出结论**），修复或明确驳回审查发现，之后才提交、推送、开 PR 并报告。委派审查这一半由插件在报告工具上再兜一层：`superagent_report` 报告 `succeeded` 时，只要该 Session 还有 subagent 后代仍处在 turn 中，报告会被拒绝（Worker 用 `wait_agent` 等它结束、读过结论后再报告）；停在两轮之间的 subagent 不阻塞。宿主无法列出后代时跳过该检查，规则退化为仅提示词约束（见 ADR 0040）。

### Epic 编排

一个 Issue 要改的地方太多时，可以把它当作 Epic：Worker 不独自开发，而是先用 `superagent_epic_plan(subs)` 声明计划。每个计划条目（`key`、`title`、可选 `body` 与可选 `dependsOn`）由插件创建成一条普通 Issue，即**子 Issue**；计划本身持久化在 `epics` 表里，既是状态也是调度表。这里没有标签、标记、新的 Issue 类型，也不依赖平台的子 Issue 功能。重复的 key、未知依赖、自环、环以及超过 50 条的计划会在创建任何 Issue 之前被拒绝；依赖可以指向后面的条目。

分支与 PR 的落点由插件决定，不由 Worker 决定：

- Epic 自己的集成分支是 `agent/issue-<Epic 编号>`，从项目 base 分支切出，它自己的 PR 指向 base 分支——**这份 PR 由人合并**。
- 每个子 Issue 的分支是 `agent/issue-<子 Issue 编号>`，从 Epic 分支切出，它的 PR 指向 Epic 分支。Worker 不能自行改基到别的分支，插件会拒绝其他 base。

Epic 复用同一个长期 Session（创建 Epic 时建立），每次推进是一个 `purpose: 'epic'` 的 Run，提示词取 `prompts.epic`。就绪轮询在需要推进且没有活跃 Epic Run 时启动一轮，每轮只做四件事之一：`plan`（拆分并记录计划）、`review`（评审待评审的子 PR 并合入通过者）、`decide`（对失败或被要求修改的子 Issue 决定返工或放弃）、`final`（确认 Epic 自己的 PR 已存在并报告，等人合并）。同时，每个依赖已全部 `merged` 的子 Issue 都会被派发一个普通 work Run，因此工作区并发上限、Ticket 锁和分支锁对子 Issue 照常生效。

子 PR 的评审与合并都由 Epic 会话完成：

- `superagent_epic_review(key, verdict, summary)` 记录一条结论（`passed` 或 `changes_requested`），插件把它作为一条评论发到该子 PR 上。结论绑定被评审的 head 提交：之后子分支再推送，结论即失效。
- `superagent_epic_merge(key)` 把通过评审的子 PR 合入 Epic 分支。只有该子 Issue 处于 `awaiting_review`、当前 head 有 `passed` 结论、且平台报告 PR 就绪（打开、非草稿、无冲突、CI 通过或没有 CI）时才允许；任何读不到的事实都不算通过。它永远不会把 Epic 分支合入项目 base 分支。合并走平台接口（`ForgePort.mergePr`，仅 `merge` 方式），因此 PR 记录、评审与就绪状态都保留在平台上。
- 子 PR 的 base 是 Epic 分支，所以冲突或落后时沿用既有流程（见「冲突修复」与「未合并 PR 自动同步最新 base」）。

失败与重试：子 Run 失败或被要求修改时，子 Issue 进入 `rework`，Epic 会话用 `superagent_epic_sub(key, 'rework')` 在同一分支和同一 PR 上重试，或用 `superagent_epic_sub(key, 'abandon')` 放弃。每个子 Issue 有 3 轮上限（不可配置）：达到上限的那一轮把它置为 `blocked`，Epic 进入 `needs_human` 并带上原因，等人工介入；放弃或阻塞只影响它的传递依赖者。

结束方式：Epic 自己的 PR 合入项目 base 分支时 Epic 变成 `done`；被关闭未合并时变成 `cancelled`，此后不再派发新的子 Issue（在途的允许结束，子分支保留原地）。插件不关闭子 Issue——非默认 base 上无法用 closing keyword 自动关闭——Epic 的 PR 正文会列出它们。Epic 的一轮若被计划内的插件停止打断，下次启动会作为同一 Session 的新一轮继续；崩溃、失败或没有报告则让 Epic 停在 `needs_human`。

进度在两处可见：配置页总览的 Epic 区块（每个 Epic 的状态、自己的 PR，以及每个子 Issue 的依赖、状态、尝试次数与 PR 链接），以及 `superagent_get_ticket` 返回的 Epic 段落。

### 提示词即配置

插件 Config 中的 `prompts.worker`、`prompts.review`、`prompts.triage`、`prompts.im`、`prompts.task`、`prompts.release`、`prompts.epic` 覆盖内置指令文本；配置页显示生效的提示词（未设置时为内置默认值），操作者可以编辑或恢复默认值，留空则回退默认值。与当前默认值相等的值不会被持久化。提示词是运行时字段：编辑后立即生效，从下一次构建提示词起使用新文本，不需要重载插件，也不会打断已在进行的那一轮。这些键是按任务用途配置的指令（完成 Run 的工作、评审 PR、只读分诊外部 Issue、回答 IM 消息、执行一次性任务、准备发布版本 PR、推进一轮 Epic），不是会话类型或超时配置。过去由工具限制强制执行的行为（合入主干分支留给人、PR 约定）现在只存在于这些提示词文本中，有两处例外：Epic 子 PR 合入集成分支由插件执行（见「Epic 编排」）；每份 Run 提示词末尾还带有插件追加的固定规则，替换提示词也删不掉（见下）。默认的 worker / release / task 提示词都要求每次提交符合 Conventional Commits（给出 type 列表与 `!` / `BREAKING CHANGE:` 用法），并说明 `superagent_create_pr` 的 PR 标题同样要遵循该规范；插件在 `superagent_create_pr` 路径上会拒绝不合规的标题并返回明确错误。

此外，插件会在各提示词键的可配置文本之后追加一节「Rules the plugin always appends」（`appendedRulesFor`）：操作者覆盖的只是它上面的指令，删不掉这一节。每份 Run 提示词（`worker`、`review`、`triage`、`task`、`release`、`epic`）都带有无人值守规则（ADR 0038）；`worker` 另带先自审再发布的规则：先完成改动，再自审（读自己的 diff，或委派给 subagent 并等它给出结论），修复或明确驳回审查发现，之后才提交、推送、开 PR 并报告（ADR 0040）。IM 提示词有人在场，不带这些规则。配置页只显示可编辑的提示词，不显示追加规则；报告工具在 subagent 仍在工作时拒收成功报告（见「Worker 插件工具」）。

### 外部 PR 评审

外部 PR ticket 在一个固定在所评审 commit 的独立树（detached tree）上评审，拥有与普通 Worker 相同的完整权限和工具；评审应该做什么、不该做什么由 `prompts.review` 规定。评审事件永远不会授予该分支的写权限。

就绪轮询同样检查启用了 `reviewExternalPr` 的工作区里的打开外部 PR：当它与其 base 分支存在冲突，或落后于 base（`behindBase`）时，插件不改动分支、也不为它启动 Run，而是以 PR 评论通知作者合入最新 base 分支并解决冲突（评论指出目标分支名称，如 `main`）。评论经 CallIntent 账本记录（`superagent_external_pr_comment`），只按 `(PR, head)` 去重：同一 head 上无论 base 前进多少次、或状态在冲突与落后之间切换，都只提示一次；只有 PR 有了新的 commit（head 变化）且仍然冲突或落后时才再次提示。评审通过后 base 前进导致冲突也会得到提示；草稿 PR 不提示。冲突解决（新 head）后已有的 `pr_synchronized` 事件会重新触发只读评审。

评审 Run 结束时，插件根据 Run 报告自动在 PR 上发布一条评审结论评论（无需 Worker 自己调用 `superagent_comment`）：评论写明被评审的 commit、结论（通过 / 有问题 / 等待信息）、报告摘要要点，有发现时列出具体意见与后续修改指引，PR 之后又推送新 commit 时注明评审的是哪个 commit；通过时也发一条简短的通过结论。该评论经 CallIntent（`superagent_review_comment`，带 `expectedExternal` 与 `runId`）记录，同一 PR 同一 commit 且结论摘要相同的评论只发一次，再次评审新 commit 会发新的结论评论；该 CallIntent 的 `commentId` 同时用于 `self-event` 回显抑制，插件自己的评审评论不会触发新的评审 Run。评审 Run 仍然只发评论，不获得分支写权限。

`self-event` 只用于抑制插件自己发出的评论/评审回声（按 CallIntent 的 commentId 与已登录账号比对），不会屏蔽外部 PR 的评审触发事件（`pr_opened` / `pr_synchronized` / `pr_reopened`）：即使 gh 登录账号就是 PR 作者，同账号创建的外部 PR 也会进入只读评审。对于修复前已被 `self-event` 误拦的既有外部 PR，操作者可以对它的 PR ticket 调用仅所有者可用的管理 RPC `review`（`{ ticketId }`）显式启动一次固定在 ticket 当前 `headSha` 的 `purpose=review` Run；它不授予分支，已合并的 PR 也可用于回溯评审。

例如，对 PR #119 的 ticket（`<workspaceId>|yakumioto/dsh-workspace-superagent|pr|119`）调用（需要配置页同款会话 cookie）：

```bash
curl -sS -b cookies.txt -H 'content-type: application/json' -X POST \
  https://dsh.mioto.me/workspace-superagent-admin/review \
  -d '{"type":"client-request","rpcId":"review-119","method":"review","payload":{"ticketId":"<workspaceId>|yakumioto/dsh-workspace-superagent|pr|119"}}'
```

HTTP 响应的外层是 RPC 封装 `{ type: 'server-response', rpcId, result: { ok: true, value } }`，成功时 `result.value` 为 `{ reviewed: true, ticketId, runId }`；拒绝时 `error.code` 为 `superagent/review-refused`（`details.reason` 说明原因，如 `not-external-pr`、`review-disabled`、`needs-human`、`ticket-busy`、`no-head`）或 `superagent/ticket-missing`。

### 人工合并

轮询会看到合并/关闭并更新 PR ticket（`closed`/`merged`）。`.worktrees/` 下每个插件自管目录都有生命周期终点，在终点到达且安全时用 `git worktree remove` 回收（绝不 `--force`，删除前先 `git worktree prune`）：

- **Worker worktree**：分支已交付（合并的 PR）直接回收；PR 关闭未合并、对应 Issue 已关闭（无 PR）时回收（提交已保存在分支 ref 上）；失败或未推送且 Issue 仍打开的 worktree 在保留期内保留现场（`WORKTREE_RETENTION_MS`，7 天，提供重试/检查的机会），超过保留期后回收。任何脏树（有未提交改动）永不回收，分支 ref 也从不删除。
- **Review worktree**：被评审的 PR 合并或关闭后回收。
- **Release worktree**：发布任务完成（`released`/`cancelled`）或暂停后回收；版本 PR 被关闭（未合并）时回收，下一次重试的 Run 会重建目录；版本 PR 仍打开时保留。
- **Task worktree**：任务 PR 合并或关闭后回收；没有 PR 的任务在保留期（`WORKTREE_RETENTION_MS`）结束后回收；任务 PR 仍打开时保留。
- **Base 快照**：最后一个读取它的 IM Session 结束（dispose）后回收（外部 Issue 的分诊 Run 也按 Run 持有快照，Run 结束时释放）；还有存活 Session 指向同一快照时保留。
- **历史遗留**：周期回收扫描（以及 Run 结束、Session dispose、合并/关闭事件）会为 `.worktrees/` 下已有 git 注册但缺少持久记录的目录补建记录（`createdAt` 取目录 mtime），并按上述规则回收；旧版本遗留的目录无需手工删除。目录缺失的记录在 `git worktree prune` 后标记为 `reclaimed`。

回收始终保持安全约束：没有排队/运行中的 Run、没有存活 Session（subagent 除外）指向该目录、没有未提交改动、没有依赖该分支的其他 open ticket，`git worktree remove` 拒绝时保留并标记 `unknown`。Worker 派生的 subagent Session 在其 Run 结束时会被排空（drain），绝不占用 worktree；被阻塞的 worktree 会在 Session 被释放时以及周期性回收扫描中重新评估。

### 发布

`release: true`（默认开启，按工作区配置）允许用户通过 IM 确认发布。插件不内置任何语言的版本适配逻辑（Node、Go、Rust、Python、Java、Docker、Monorepo 都由项目自己负责），也不读取仓库里的版本文件；**Git Tag 是已发布版本的唯一事实来源**。

一次发布是一个**持久的发布任务**：

1. **IM 确认触发。** 用户在 IM 对话里发送 `/release`（也可 `/release status`、`/release cancel`、`/release retry`），或由 IM 对话 Session 调用 `superagent_release(action="confirm"|"status"|"cancel"|"retry")`。`/release` 命令由插件直接处理并在对话里直接回复，不经过对话 Session。同一项目（按 forge、host、repository 组成的一致项目标识，跨工作区）同时只允许一个进行中的发布任务（`preparing`、`pr_open`、`verifying`、`tagged` 或 `paused`）；第二个确认会被拒绝并回复已有任务，跨工作区并发确认也只会创建一份任务和一个 Worker Run。
2. **计算并锁定目标版本。** 插件读取最新 `vX.Y.Z` tag 到最新基础分支提交之间的提交，按 Conventional Commits 的消息分类：breaking（类型或 scope 后的 `!`，或正文的 `BREAKING CHANGE:` / `BREAKING-CHANGE:` footer）→ major，`feat` → minor，`fix`/`perf` → patch，其余类型（`docs`/`chore`/`refactor`/`test`/`build`/`ci`/`style`/`revert`）或不符合格式的消息 → none。取最高级别应用到最新 tag（没有 tag 时为 `0.0.0`），得到目标版本（如 `v0.37.0` → `0.38.0`）。范围内没有提交、没有升级提交、或目标 tag 已被占用时不会创建任务，并回复原因。任务记录持久化当前版本/tag、目标版本/tag、bump、Release notes、基础分支与 base commit：**目标一旦确定，在本次发布过程中不变**；重启后恢复同一个目标，不会重新计算。
3. **Worker 按项目 `AGENTS.md` 准备版本 PR。** 插件创建 `purpose: 'release'` 的临时 Run（分支 `release/vX.Y.Z`，提示词 `prompts.release`），明确给出 `Release current version`、`Target version`、`Target tag` 与 `Full Changelog` 的 compare 链接，要求 Worker 阅读目标仓库 `AGENTS.md` 里的发布说明，按项目约定修改版本声明文件、在 PR 描述的发布说明块（`<!-- superagent:release-notes:start -->` 与 `<!-- superagent:release-notes:end -->` 之间）撰写本次发布说明、运行项目给出的发布校验、在 `release/vX.Y.Z` 上提交并开 PR。说明块是插件契约：风格遵循项目 `AGENTS.md` 的发布约定（中英双语时中文在前，顶部 `[中文](#cn-vX.Y.Z) | [English](#en-vX.Y.Z)` 锚点，按新增功能/体验优化/问题修复/其他变更分组并省略空分类，每条为带 PR/Issue 引用的面向用户一句话，结尾附 `Full Changelog` compare 链接），从上一个 tag 到目标 tag 的提交与关联 PR/Issue 提炼，不照抄提交标题，不含发布自身的 `chore(release)` 提交；项目没有约定时提示词给出同样的通用默认。Worker 不得自行计算或更改目标版本，不得创建 tag 或 Release、不得发布产物。插件不提供语言适配。
4. **项目 CI 校验版本文件；CI 失败由发布任务接管修复。** 发布分支名携带目标版本（`release/v0.38.0`），项目 CI 据此校验自己的版本文件（本仓库的 `check-version.mjs` 要求 `package.json` 与 `package-lock.json` 都等于分支目标版本）；普通 PR 只校验版本文件之间的一致性，不再要求提升版本。版本 PR 的 CI 失败事件（`pr_check_failed`，且失败的是 PR 当前 head）由发布任务接管：在同一任务、同一分支和同一 Worktree 上调度一个 `purpose: 'release'` 的修复 Run（提示词说明修复已有版本 PR、用 `superagent_push` 推送、不要新建 PR），同一失败事件不会重复调度。任务保留创建回执证明 PR 身份，并另行记录该任务授权的推送 head（`versionPrAuthorizedHead`）；修复后 CI 通过且人工合并即可继续发布，未经该任务授权的 head 变化仍会暂停。
5. **人工合并版本 PR。** 合并后插件做发布前校验，任一项不通过都会把任务**暂停**（`paused`）并记录原因，**禁止自动顺延版本或移动已有 Tag**：
   - 版本 PR 属于本次发布任务：必须能对上该任务版本 PR Run 的 `superagent_create_pr` 创建回执（含仓库、PR 编号、目标分支与提交），PR 当前 head 是创建提交或该任务本身授权的修复推送提交；仅有同名分支或分支归属的 PR 一律不算，暂停待人工核对。创建调用尚未落盘回执（`intent`）时先等待其回执，不凭不完整的列表暂停；重试和重启恢复先核对原 Run 的创建意图/回执，匹配时才恢复回执并进入 `pr_open`，只有确认原 Run 没有创建 PR 才启动新的 Worker Run；
   - 版本 PR 已合并到任务指定的 base 分支（head/base 与任务记录不符即暂停）；
   - 合并 SHA 确定（取 PR 的合并提交，缺失时暂停），且该合并提交的发布 CI **明确**通过：与普通 PR 就绪判断分开，要求至少一项有效检查明确 `SUCCESS`，所有检查结果完整可判定（全跳过或全 neutral 视为无有效 CI，暂停；已完成但结论缺失/无法解析按 `unknown` 等待重查；读取失败、响应不完整也等待重查）；失败暂停、pending 等待；无 CI 结果（`none`）也暂停，不靠超时推断；
   - 合并提交的第一父链（base 分支）在确认时的冻结 base commit 之后没有新增提交：普通合并取版本合并提交的第一父提交与冻结 base 比较，合并进来的业务分支提交（含合入它的 merge commit）都算范围外；squash / rebase / fast-forward 等单父提交合并单独验证实际范围（相对冻结 base 的第一父提交及与授权 PR head 的树比较），任何非规范消息、`refactor`、`revert`、merge commit 等都属于确认范围外的变更，暂停并要求重新确认，无法证明范围时同样暂停，避免以冻结目标静默发布范围外变更；
   - 目标 tag 未被其他提交占用、目标版本仍高于最新 tag。
   首次发布与恢复（`/release retry`）都会重新核对上述 CI、提交范围与远端 tag；创建 Release 前还会再次读取远端 tag，tag 缺失或指向变化即暂停，**不会自动移动或重建 tag**。创建 tag 的响应丢失（结果未知）时任务保留待核对状态，下一次 tick 或取消前先读取远端 tag：指向已验证的合并 SHA 则恢复为 `tagged` 并继续完成 Release（不重复建 tag/Release），查询失败则保持待核对，指向其他提交按冲突暂停。暂停的任务用 `/release retry` 在同一冻结目标上恢复（重试版本 PR 阶段会重新消耗 Worker Run 的重试次数）。
   取消后再重新确认同一版本：旧任务的已合并 PR 不会被仅凭分支名认领；若该 PR 可由旧任务的创建回执（及授权 head）证明，新确认会记录 `recoveredFromTaskId` 并恢复该合并 PR 的发布校验；无法证明的历史 PR 不会阻断新任务，新任务会重新启动 Worker。
6. **打 tag 与创建 Release。** 只有校验通过的合并提交才会被打上 `vX.Y.Z` tag 并创建平台 Release（GitHub / GitLab / Gitea / Gitee），标题 `Release vX.Y.Z`。发布说明的来源是版本 PR 当前的描述：插件在人工合并后、打 tag 前的每次发布前校验（包括 `/release retry`、重启恢复与 `recoveredFromTaskId` 恢复）通过 ForgePort 的 `viewPr` 读取合并后 PR 的当前描述，提取标记之间的说明块写入任务（标记本身不进入说明），创建 Release 时原样使用，因此合并前对 PR 描述的编辑都会生效，恢复路径也不会退回旧文案。PR 描述缺少该块、块未闭合或为空时**不阻塞发布**：退回确认发布时按提交标题确定的生成说明（与旧行为一致），并在日志与任务中记录已回退（`notesSource: 'commits'`、`notesFallback: true`）。CI 修复 Run 仍不新建 PR，说明块始终读自现有版本 PR 的当前描述。项目 CI 负责构建和发布产物（本仓库的 npm 由 `vX.Y.Z` tag 触发，合并到 `main` 只跑检查）。

取消与安全终止：`/release cancel` 会结束尚未成功创建 tag 的任务，**保留失败原因**（`error`），释放项目锁，并停止该任务关联的已排队或运行中的 Worker Run（排队 Run 直接取消，运行中的 Worker 被中断；Worker 在 push、创建 PR 前也会复核任务状态，任务已取消则拒绝写入）。创建 tag 的结果未知时，取消前先核对远端：目标 tag 指向已验证的合并 SHA 则恢复 `tagged` 并完成 Release（回复 `too-late`）；远端查询失败则保留待核对状态（`tag-unverified`），指向其他提交按冲突暂停（`tag-conflict`），均不取消。已有 tag 保持不变。任务一旦成功创建了自己的 tag（`tagged` 或已 `released`），不能再取消（回复 `too-late`）；处于暂停（含 paused 且未打 tag）的任务即使版本 PR 已合并且目标 tag 冲突，也可以取消以解除项目锁，再发起新的发布任务。暂停的任务在等待人工处理期间仍占用该项目的发布锁。

任务状态机：`preparing`（查找/创建工作版本 PR）→ `pr_open`（等待人工合并版本 PR）→ `verifying`（发布前校验并打 tag）→ `tagged` → `released`，另有 `paused`（保留 `resumeState`）与 `cancelled`。每次外部写入都由任务记录守护（并在写入前复核 `release` 开关，`/release retry` 与定时 tick 一样遵守 `release: false`），重启或重试会继续未完成的发布，不会重复打 tag、重复创建 Release 或重新计算目标。旧 tag 与历史 Release 保持不变。在工作区卡片中关闭 `release: false` 即可禁用（`/release` 会回复发布功能已关闭）。

### 恢复

启动时，停留在 `running` 的 Run 在核对未确认的 PR/评论意图后会变为 `interrupted`（ticket 变为 `needs_human`）；待处理的入站 IM 消息会被重新投递；排队的 Run 会恢复。计划内的插件停止（重启 DSH 时插件被卸载）打断的 Run 记为 `interruptedBy: shutdown`，下次启动在确认它没有未确认的外部动作后会自动重新排队并继续；崩溃恢复仍保持 `needs_human`。`needs_human` 的 Ticket 会出现在面板总览的「待办事项」列表（类型为「需人工核对」）里，操作员核对平台后可以重新排队，也可以用 Issue 评论或重新打开来恢复。

### 配置页

bundle 还包含浏览器部分（源码在 `src/client/`，构建产物 `lib/client.js`，声明为 `dsh.client`）。它把 **工作区 SuperAgent** 页面注册为带侧边栏入口的全局主面板（`main` key + `sidebar.panellist` 行，顺序 15，均使用 id `workspace-superagent`），这是唯一入口；DSH 设置页中不再有重复区块。页面有吸顶页头：左侧是 **总览 / 工作区 / 设置** 三个标签页，右侧是刷新按钮与「添加工作区」按钮（设置页不显示）；各标签共用同一份草稿，底部保存/放弃栏只在有未保存修改或保存中时出现；点击侧边栏入口打开时不会绑定 Session。**总览**顶部摘要行显示就绪状态与运行中、排队中、待跟进、已绑定工作区四个计数，下面是合并的「待办事项」列表（带类型筛选：全部 / 待审批 / 需人工核对 / 等待反馈）与「工作区状态」表（每行一个已启用工作区，带工作区标题与仓库、按工作区分组的 IM 机器人与状态点、运行中/排队中计数；点击该行会跳到工作区标签并展开该卡片）。**工作区**的卡片把字段收进「网络与凭据」「触发与审批」「模型与执行」「清理与发布」四组可折叠区块；**设置**页顺序为轮询、自动归档、提示词、插件更新，提示词按角色折叠并列出可用占位符。

页面功能：

- 通过需要认证的 Connection RPC 通道 `/workspace-superagent-admin` 读取生效配置和已注册的工作区；
- 在总览显示就绪状态摘要（运行中、排队中、待跟进、已绑定工作区）与合并的「待办事项」列表（待审批的外部 Issue 显示标题、作者、分诊结论摘要和 Issue 链接，并有「批准开发」「拒绝」按钮，拒绝前会二次确认；`needs_human` 与等待反馈的 Ticket 显示等待原因和「重新排队」按钮，`needs_human` 需先确认）；「工作区状态」表按已启用工作区列出标题与仓库、绑定的 IM 机器人 ID/平台/运行状态（带状态点，未绑定时显示“未绑定 IM 机器人”）以及运行中/排队中计数；每个凭据引用/直接令牌是否已配置（绝不显示密钥值）；
- 把轮询间隔、**自动归档**开关（默认关闭；勾选后每小时归档超过 24 小时未活动的插件 Session）、七个可编辑提示词（worker / review / triage / task / im / release / epic）、**外部 Issue 需先分诊并审批**开关与待审批数量上限，以及工作区行（forge、repository、token 引用或直接令牌、触发标签、并发、agent preset、模型覆盖、直接填写 `clientId`/`clientSecret` 的 IM 机器人绑定、密钥密码输入框、填充这两个字段的 iLink **微信扫码绑定**登录，以及默认开启的**允许在 IM 中确认发布**开关）作为一个完整草稿编辑，保存时先按 Config schema 校验草稿、再原子写入插件自己的 `settings.json`，随后就地应用这次改动（不重载插件、不重启进程，见下）；
- 每个工作区行可以从已注册 DSH Workspace 下拉列表中选择 DSH 工作区，选项以 DSH 标题标注；已保存但不再注册的路径仍保留为可选项，不会被悄悄清空；
- 在每个工作区卡片内按工作区管理 IM 授权：可折叠的授权区域包含授权码输入框和**添加授权**按钮（带该工作区的 `workspaceId` 调用仅所有者可用的管理 RPC `authorize`），以及该工作区的已授权用户和群列表，每条可移除（带同一 `workspaceId` 的 `revokeGrant`）。不同工作区的授权互不混用：授权只对其所属工作区的机器人有效，一个工作区机器人签发的授权码不能用于另一个工作区；
- 从 DSH 模型目录（`ctx.remote.models.catalog()`，与 DSH 自己的模型选择器相同）选择模型覆盖：一个按 provider 分组的单项下拉列表，含「跟随宿主默认」空选项（移除 `model` 键），所选模型提供推理强度时还有推理强度下拉；选择“默认”会清除 `reasoningEffort` 以使用模型默认值。已保存但不在目录中的 provider/model 仍保持选中并在保存时保留，同时给出警告；目录或某个 provider 的部分无法读取时页面会提示并保留已保存的值；
- 用 revision 哈希保护保存操作，并显示 schema/冲突错误；
- 在**设置**标签页的**插件更新**区块：Git 安装显示已安装与最新 commit，npm 安装显示当前与最新版本；还有最近检查时间，有可用更新时显示新版本和更新说明（Git 安装取已安装到最新 commit 之间的 GitHub Release notes，没有 Release 时使用 commit 摘要），以及**检查更新**和**立即更新**（见[更新](#更新)）；已安装新版本但仍在等待空闲窗口时会显示等待重载的状态。

IM 机器人区块有明确的**移除机器人**按钮（以及绑定开关）用于解绑。移除工作区行会在下次启动时禁用其持久绑定（ticket 与 Run 历史保留）；移除机器人会删除其持久化机器人记录及该工作区的授权和授权码，因此它会立即从概览中消失。重命名工作区的 `botId` 会替换旧的机器人记录并保留授权。在两个工作区中绑定相同 platform + `botId` 仍会被拒绝。页面不展示的字段（`ghCommand`，以及模型的 `reasoningEffort`）会保留原始行中的值。

保存一律就地生效：草稿按 Config schema 校验后原子写入 `<Harness home>/storages/workspace_superagent/settings.json`，插件随即就地应用，不重载插件、不重启 DSH 进程，也不打断进行中的 Run 或 IM 轮次，页面只有一句「已保存，配置已立即生效，插件未重启。」应用方式分两种。只改动**运行时字段**（轮询/就绪间隔、自动归档、插件更新 registry、提示词，以及某工作区的并发、重试次数、agent preset、Session 超时、外部 PR 评审、外部 Issue 审批开关与上限、worktree 回收、发布开关、模型覆盖）时是 **retune**：插件就地重写每个绑定的策略、按新间隔重排定时器，运行中的 Run 与 IM 轮次照旧。改动**绑定字段**（工作区的增删，或某行的 `workspacePath`、`forge`、`host`、`apiUrl`、`repository`、`tokenRef`、`ghCommand`、`triggerLabels`、`allowedIdentities`、`baseBranch`、`worktreeDir`、`proxy`、`bot`，以及任何未知键）时是 **rebind**：插件就地按新的行重建绑定与仍在启用的 bot 适配器（已在服务的适配器重入是空操作），同样不取消任何 Run。把旧配置里写在工作区行内的运行时字段迁移进 `workspacePolicy` 的第一次保存属于 rebind，也一样就地生效。插件真正停止时（重启 DSH 或重新加载插件）顺序仍是有序的：先清定时器，再等在飞的轮询、就绪检查与其他后台任务（如仍在回复的 IM 消息）落定（带超时），最后关闭记录库；停止过程中失败的后台任务只记日志，不会作为未处理 rejection 逃逸（宿主会把它当成致命错误退出整个进程）。被这种停止打断的 Run 会记为计划内停止，下次启动核对副作用，无未确认的外部动作时自动继续，否则留在 `needs_human` 等人工。安装插件更新后，只有宿主自己报告 `restart-required` 时（例如没有 HMR 的 startup-only profile）才需要整进程重启，且由宿主明确告知——插件不会靠崩溃进程换来重启。`save` 的返回只有 `{ saved: true }`，没有 `applied` 字段：一次保存不存在「已保存但未生效」这种结果。RPC 通道要求经过认证的所有者 Peer。管理 RPC 端点：`describe`、`status`、`save`、`requeue`、`review`、`authorize`、`revokeGrant`、`checkUpdate`、`updatePlugin`、`ilinkQrStart`、`ilinkQrStatus`、`ilinkQrVerify`、`ilinkQrCancel`。四个 `ilinkQr*` 端点运行微信 iLink 扫码登录；未知 session 会以 `superagent/ilink-qr-unknown` 拒绝。`describe` 包含插件更新快照（`update`：supported、kind（`git` 或 `npm`）、current、latest、available、checkedAt、error，以及远程更新的 version、tag、notes、notesSource——Git 安装的 version 来自远程 `package.json`（读不到时退回 tag），说明来自已安装与最新 commit 之间的 GitHub Release notes，没有 Release 时退回 commit 摘要；npm 安装的 current/latest 是版本号，version 为最新版本，说明来自对应版本的 GitHub Release notes），`checkUpdate` / `updatePlugin` 返回同样的快照；既非浮动 Git 也非 npm 版本的安装调用 `updatePlugin` 会以 `superagent/update-unsupported` 拒绝，更新命令失败时以 `superagent/update-failed` 拒绝。`describe` 与 `status` 按绑定分别报告授权（`status.bindings[].grants`），而不是一份全局列表；`authorize` 与 `revokeGrant` 接受可选的 `workspaceId` 把操作限定在该工作区（其他工作区的授权码会以 `superagent/code-workspace-mismatch` 拒绝，不属于该工作区的授权以 `superagent/unknown-grant` 拒绝）。不传 `workspaceId` 时端点保持原有行为。

### 已知限制

- Gitea 1.22 没有 CI 状态 webhook，这已不重要：每次轮询都会通过 commit status API 读取 CI；Gitea 上失败的 CI 现在确实会触发修复 Run。就绪轮询会读取其合并 commit status。
- 项目要求评审批准时，就绪检查需要一次评审批准；插件只检查 CI 和合并冲突。
- GitLab 核心流程已在真实的本地 GitLab CE 17.10.0 上验证；离线回归仍保留 stub harness。
- Gitee 通过 Open API v5 适配：PR 响应没有 `merge_commit_sha`，插件在 base 分支合并时间窗口的提交里按 `!N` 消息或包含 PR head 的父提交识别合并提交；Gitee 也没有仓库级 PR 评论 feed，因此逐个读取仍在跟踪的 PR 评论并按其 head 的 check-runs 读 CI；Gitee 的标签接口 `PUT` 会替换全部标签，`addLabel` 用 `POST` 追加；Gitee 的 Issue 还有 `progressing`（进行中）状态，基线轮询会同时拉取 `open` 与 `progressing`；默认 API 地址由 `host` 推导（`https://<host>/api/v5`），`host` 必填。Gitee 适配器未在真实 Gitee 实例上做端到端的有效令牌写入验证（坏令牌的 401 行为已实测）。
- 崩溃后评论结果的核对是保守的：未确认的评论保持 `unknown`（绝不重复发布），而不会到平台上搜索。
- 集成 harness 不调用真实的 GitHub API 和真实的 DingTalk 网关（假的 `gh`、注入的 IM；网关已在 stage 0 验证）。
- 微信 iLink 没有群聊，且只处理文本消息（媒体会被跳过）；绑定使用配置页上的扫码登录。

## 贡献方式

欢迎提 Issue 和 Pull Request。

### 提 Issue

- 使用仓库的 GitHub Issue 模板：`.github/ISSUE_TEMPLATE/feature_request.md`（功能）和 `bug_report.md`（缺陷），其标签与 `superagent_create_issue` 按 `kind` 添加的标签一致。
- 项目使用 `needs-triage`、`needs-info`、`ready-for-agent`、`ready-for-human`、`wontfix` 分诊标签，见 [docs/agents/triage-labels.md](agents/triage-labels.md)。
- 清晰的复现步骤、实际行为与期望行为会大大加快处理。

### 提 Pull Request

- 先阅读 [AGENTS.md](../AGENTS.md)，其中包含本项目的领域文档布局（`GLOSSARY.md`、`docs/adr/`、`docs/design/`）以及提交与发布约定。术语以 [GLOSSARY.md](../GLOSSARY.md) 为准，重要决策记录在 `docs/adr/`。
- 每次提交信息与 Pull Request 标题都必须遵循 Conventional Commits：`type(scope): summary`（`scope` 可选），type 取 `feat` / `fix` / `docs` / `chore` / `refactor` / `perf` / `test` / `build` / `ci` / `style` / `revert`；破坏性变更在 type/scope 后加 `!` 或在正文写 `BREAKING CHANGE:` footer。CI 会校验 PR 标题与该 PR 内每个非合并提交，PR 标题被编辑后重新运行校验。
- 在提交前运行 `npm run check`（类型检查 + 构建 + 版本检查 + 单元测试 + lint）。CI 在推送到 `main` 和每个 Pull Request 上依次运行 `npm run typecheck`、`npm run build`、`npm run version:check`、`npm test` 与 `npm run lint`。
- 保持改动聚焦：优先最小、正确的改动，遵循现有模式，并同步更新相关文档。
- 普通开发不要修改项目版本；发布是独立的发布任务（见「发布」）：用户在 IM 发送 `/release` 后，插件按最新 tag 到最新 base 提交的差异计算并锁定目标版本，由 Worker 按 `AGENTS.md` 的 Release 规则修改 `package.json`/`package-lock.json` 并开 `release/vX.Y.Z` PR，人工合并并通过发布前校验后插件打 tag 并创建 Release，CI 的 `publish` 任务把同一版本发布到 npm。

### 项目结构

```
src/index.ts          插件入口（apply/inject/Config）、surface
src/config.ts         Config schema
src/host/admin/       操作者 RPC（config、grants、requeue、review）；按域拆分为
                      errors/normalize/status/describe/update/ilink/mutations/resolve，
                      index.ts 汇总，src/host/admin.ts 为兼容再导出
src/host/update.ts    插件自更新的兼容入口（re-export ./update/index.ts）
src/host/update/      插件自更新（Git 远程 HEAD / npm registry 版本与 lockfile 比较，dsh plugin update / add）：
                      sources、lockfile、git、registry、describe、command、updater
src/host/release/     发布任务；按阶段拆分：index 汇总、state（纯状态机：版本解析/推进、
                      状态判定）、manager、version-pr、publish、pr-identity、tick（发布定时器）、
                      notes、shared，src/host/release/release.ts 为兼容再导出
src/host/plugin-context.ts
                      插件入口用到的 Cordis Context 成员（其余模块只收窄端口）
src/host/plugin-services.ts
                      插件入口经 ctx.get 读取的宿主服务（最小结构化形状）
src/host/store/       记录库（SQLite）+ 仓库访问
src/host/im/          IM 契约 + DingTalk Stream 与微信 iLink 适配器
src/host/forge/       GitHub/Gitea/GitLab/Gitee ForgePort + 轮询事件合成
src/host/core/        service（唯一装配根，装配契约见 core/assembly.ts）、router/准入、runner/、
                      worktrees、session host、prompts、provenance（CallIntent 匹配）；
                      service 的职责按域拆在 core/grants、core/inbound/{queue,handle,session}、
                      core/tasks、core/scheduler、core/recovery、core/bindings、core/lifecycle，
                      外加 core/service-{types,ops,surface,state}（对外契约、装配自身的读、
                      状态快照与工具表面、每个 service 实例一份的共享状态）
src/host/tools/       插件工具（register 负责注册，handlers 实现 superagent_* 工具）
src/host/util/        共享辅助函数（duration、host 经 re-export 均取自 src/shared/）
src/shared/           host 与浏览器 bundle 共用的纯函数（不得 import Node 内置模块）
src/client/           浏览器 bundle 源码（index.tsx 模块入口、page.tsx、form.ts 表单映射、
                      types.ts RPC 读视图与页面契约、components/、i18n/、styles.ts）
lib/index.js          宿主构建产物（`main` 与 `exports["."]`，不纳入版本控制）
lib/client.js         浏览器 bundle 构建产物（exports["./client"]，不纳入版本控制）
scripts/build.mjs     构建脚本（tsc 编译宿主 + esbuild 打包浏览器部分）
tests/host/           宿主侧单元测试（node --test）
tests/client/         浏览器 bundle 的单元测试（加载 lib/client.js）
tests/shared/         两半共用辅助函数的单元测试（duration、host）
```

`lib/` 是构建产物（不提交，由 `npm run build` 生成）。

### 测试与检查

需要 Node 24.22.3 或更高版本（`package.json` 的 `engines.node`）。

```bash
npm ci             # 安装依赖（构建需要 typescript 与 esbuild）
npm run build      # 构建：tsc 把 src/ 编译到 lib/，以及浏览器部分
npm run typecheck  # 按 tsconfig.json 对 src/（含浏览器部分）做类型检查
npm test           # 单元测试（node --test）
npm run lint       # 使用 oxlint 的静态检查
npm run check      # typecheck、构建、版本检查、单元测试与 lint
```

CI 在推送到 `main` 和每个 Pull Request 上依次运行 `npm run typecheck`、`npm run build`、`npm run version:check`、`npm test` 与 `npm run lint`（`.github/workflows/ci.yml`）；Pull Request 还会运行 `npm run commits:check`（`.github/scripts/check-commits.mjs`），校验 PR 标题与提交范围内的每个非合并提交符合 Conventional Commits，不合规时失败并指出不合规的文本；PR 标题被编辑（`edited`）后该任务会重新运行。Lint 使用仓库根目录的单一 `.oxlintrc.json` 配置，默认检查 `src/`、`scripts/` 和 `tests/`。`version:check`（`.github/scripts/check-version.mjs`）校验 `package.json` 与 `package-lock.json` 的版本一致；在 `release/vX.Y.Z` 的 Pull Request 上还要求两者都等于分支名中的目标版本（例如 `release/v0.38.0` → `0.38.0`），不满足时失败并输出期望版本与实际版本；普通 PR 不要求提升版本。该检查不需要仓库历史、base 分支或 tag。

同一个工作流还有一个 `dsh-compat` 矩阵任务，在 `ubuntu-latest` 上用 `actions/setup-node` 安装 Node 24，验证插件对 DSH `0.3.0-rc.1`、`0.3.0-rc.5`、`0.4.0-rc.1` 共 3 个版本的兼容性：0.3.0 线的两端版本与当前开发与运行宿主 `0.4.0-rc.1`。每个矩阵任务先用 `npm install -g @deepseek-ai/dsh@<version> pnpm` 从 npm 安装该精确版本的 DSH 及 `dsh plugin add` 所需的 pnpm，再通过 `DSH_COMPAT_SOURCE`、`DSH_COMPAT_LOGS` 指定检出目录与日志目录后运行 `.github/scripts/dsh-compat.sh`。该脚本校验 `dsh --version` 与矩阵版本一致，先在该检出里执行 `npm ci`（`$src/node_modules` 已存在时跳过）与 `npm run build`，确认 `lib/index.js` 已生成——仓库不再提交 `lib/`，而 `file:` 安装可能只是一个符号链接，宿主直接读检出里的构建产物——再在全新的 `DSH_HOME` 中把当前检出以 `file:` 安装进 `web` profile，检查组合后的配置 schema 中 `workspace-superagent` 状态为 `schema`，并在该 `DSH_HOME` 的 `<Harness home>/storages/workspace_superagent/settings.json` 写入一条关闭轮询的工作区记录（插件的配置只来自这个文件，全新的 home 等价于空配置，见 ADR 0043），启动 `dsh web --no-open`，用启动 URL 的 launch token 换取会话 cookie 后调用配置页的 `/workspace-superagent-admin/describe` RPC，确认插件服务 `ready` 且返回了这条写入的工作区记录，插件调试日志报告 `ready: 1 workspace`。单元测试同时校验 `engines.dsh` 覆盖该矩阵中的每个 DSH 版本（含预发布版本）。失败时任务会把安装、DSH web 与插件调试日志上传为 artifact。

合并到 `main` 只运行 `test` 与 `dsh-compat` 检查，**不发布 npm**；只有推送正式版本 tag `vX.Y.Z`（发布任务合并版本 PR 后由插件创建）时，同一个工作流的 `publish` 任务才在 `test` 与 `dsh-compat` 都成功后运行（Pull Request 不发布）。它先运行 `npm run version:check`，要求 tag 名 `vX.Y.Z`、`package.json` 版本与 `package-lock.json` 根包版本三者一致，不一致或 tag 不是 `vX.Y.Z` 格式即拒绝；再查询 npm 上是否已有同一版本：已存在则跳过，否则通过 npm Trusted Publishing（OIDC，`id-token: write`）执行 `npm publish --access public --provenance`，保留 `ci.yml` 文件名以沿用 Trusted Publisher 配置。首次发布需要维护者完成：包在 npm 上尚不存在时无法配置 Trusted Publisher，先在本地对发布版本执行 `npm publish --access public`，再在 npmjs.com 该包的设置里登记 Trusted Publisher（仓库 `yakumioto/dsh-workspace-superagent`，工作流文件名 `ci.yml`）。同一版本不会重复发布。插件自身的发布任务照常创建 `vX.Y.Z` tag 与 GitHub Release。

单元测试覆盖 GitHub 事件归一化、准入规则与 Ticket 状态、DingTalk 适配器契约（先 ACK、按帧 messageId 去重）、微信 iLink 适配器契约（长轮询游标、uint64 message id、context_token 回复）、提示词组装和 router。阶段 0–3 的宿主与集成 probe 脚本已从版本库移除；结论保留在 `docs/research/`，重跑方式见 [ADR 0042](adr/0042-remove-experiments.md)。

## 许可

本项目采用 MIT 许可。详见 [LICENSE](../LICENSE)。
