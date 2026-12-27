# 已处理（Readiness）流程调研

日期：2026-12-19 · 版本：DSH 0.3.0-rc.1、Gitea 1.22、GitLab 17.10、GitHub REST 2022-11-28

本任务要落地一条流程：Issue 创建 → Worker 开 PR → 监听 PR 到「可合并」→ 给 Issue 打
`已处理` 标签并写一条评论 → 若 Issue 来自 IM，则在同一 IM 对话里回复用户。`已处理` 的定义是
**CI 通过且代码无冲突**；插件不关闭 Issue，关闭语义写进 PR 正文，合并时由平台关闭。

## 1. 「可合并」在三个平台上的字段

| 平台 | 冲突 | CI 状态 | 备注 |
|---|---|---|---|
| GitHub (`gh api`/`gh pr view`) | `mergeable`: `MERGEABLE` / `CONFLICTING` / `UNKNOWN` | `statusCheckRollup[]`：CheckRun(`status`,`conclusion`) 与 StatusContext(`state`) | `mergeable` 异步计算，新建 PR 立即查询常为 `UNKNOWN`；本次实现把 `UNKNOWN` 视为「未就绪」，留给轮询再查。`isDraft` 为草稿时不算就绪。 |
| GitLab (`GET /projects/:id/merge_requests/:iid`) | `has_conflicts`（布尔）或 `merge_status`（`can_be_merged` / `cannot_be_merged`） | `head_pipeline.status`（fallback `pipeline.status`） | 本次优先用 `has_conflicts`；`merge_status` 异步计算，立即查询可能是 `checking`，视为未知。`draft`/`work_in_progress` 不算就绪。 |
| Gitea (`GET /repos/{owner}/{repo}/pulls/{n}` + `GET /repos/{owner}/{repo}/commits/{sha}/status`) | `pull.mergeable`（布尔） | 合并状态接口的 `state`（`success`/`failure`/`pending`/`error`） | Gitea 1.22 **没有** CI 状态 webhook（`docs/research/stage3-git-platforms.md §1.3`），只能轮询。提交无任何状态时 Gitea 报 `pending`，本次按 `total_count=0`/空列表归为 `none`（无 CI 视为通过）。 |

共享判定在 `lib/core/readiness.js` 的 `isReadyForMerge`：`state` 为 open、未合并、非草稿、
`hasConflicts === false` 且 `ciState` 为 `pass` 或 `none`。各平台的原始字段到这三个事实的
转换在 `lib/forge/readiness.js`（`githubCiState`/`githubHasConflicts`/`gitlabCiState`/
`giteaCiState`）。`unknown` 永远不等于就绪。

## 2. 给 Issue 加标签

| 平台 | 调用 | 缺失标签时 |
|---|---|---|
| GitHub | `POST /repos/{owner}/{repo}/issues/{n}/labels` body `labels[]=<name>` | 返回 422（不自动创建）；本次实现失败后 `gh label create --force` 再重试一次 |
| GitLab | `PUT /projects/:id/issues/:iid` body `add_labels=<name>` | GitLab 自动创建缺失的项目标签 |
| Gitea | `POST /repos/{owner}/{repo}/issues/{index}/labels` body `{labels:[name]}` | 需标签已存在；本次实现失败后 `POST /repos/{owner}/{repo}/labels`（name+color）再重试一次 |

来源：[Gitea API issueAddLabel](https://docs.gitea.com/api/1.24/operations/issue-add-label/)、
[GitLab Merge requests/Issues API `add_labels`](https://docs.gitlab.com/api/merge_requests/)、
GitHub「Creating a label」与 `issues.addLabels` 的 422 行为。

## 3. 合并后由平台关闭 Issue（插件不关闭）

- GitHub：PR 正文中的 closing keyword（`Closes`/`Fixes`/`Resolves` + `#n`），合并到默认分支时关闭。
- GitLab：MR 描述里的 closing pattern（`Closes #n`）合并时关闭 Issue。
- Gitea：工单/MR 描述中的 `close`/`closes`/`fixed` 等关键字，MR 合并时关闭（且合并者需有权限）。
  来源：[Gitea 自动链接引用](https://docs.gitea.com/zh-cn/1.27/usage/issues-prs/automatically-linked-references)。

因此插件在 `superagent_create_pr` 写入 PR 正文时追加 `Closes #<issue>`（`withClosingReference`，
已有同一 issue 的 closing 关键字时不重复追加）。插件自身不调用任何 close API。

## 4. 如何判定「已处理」的时机：webhook + 轮询

- 平台没有「PR 变为可合并」的专门事件，`mergeable` 还是异步计算的；Gitea 连 CI 状态都没有
  webhook。因此采用「PR 相关 webhook 触发即时检查 + 定时轮询（`readinessPollMs`，默认 60s）」。
- 检查范围：`source.kind === 'run'` 且未关闭/未合并的内部 PR Ticket，且它链接的 Issue 尚未
  `processed.complete`。外部 PR、已关闭 Issue 与草稿 PR 一律跳过。已 `processed.complete` 的
  Issue 仍会继续检查其 PR 是否与基线分支冲突（见 §7），但不会重复标记。
- 「无 CI」的宽限期：新建 PR 时 GitHub 的空 `statusCheckRollup`、GitLab 的 `head_pipeline: null`
  都可能只是 CI 尚未注册。因此 `ciState === 'none'` 只在 PR 创建满 `NO_CI_GRACE_MS`（60s）后
  才算就绪；宽限期内继续等。真正没有 CI 的项目会在宽限期后被标记。

## 5. IM 回复如何找到原来的对话

`dispatchInbound` 把每条入站消息作为带 `inboundKey`（即入站记录 key，`dingtalk|botId|messageId`）
的 user 消息交给一个新 Session；所有插件 Session 使用同一个 `source.kind`。创建 Issue 的
`superagent_create_issue` 在 Session 中执行时，从 Session 日志里找**最近一条** user 消息，
若它带 `inboundKey` 就记到
`superagent_create_issue` 的 CallIntent 上。Ticket 创建时从 CallIntent 推出
`source = { kind: 'im', inboundKey }`（开发者直接在平台创建的 Issue 无此 CallIntent，记
`external`）。若平台的 `issue_opened` webhook 先于 CallIntent 落库，Ticket 仍是 `external`，
标记时再回查 CallIntent ledger 找 `inboundKey` 作为兜底。标记 `processed` 时，只有 `source.kind === 'im'` 且带 `inboundKey` 才调用
`sendReply(inboundKey, ...)`，因此回复落在「对应的 IM 对话」里；开发者创建的 Issue 只写评论和
标签。

## 6. 触发模型的变化与防自触发

- `triggerLabels` 默认值从 `['ready-for-agent']` 改为 `[]`：空表示无标签门槛，Issue 一创建
  （`issue_opened`）就会触发 Run，符合「创建 issue 自动触发 worker 处理」。
- 代价是机器人自己的评论也会成为 `issue_commented` 事件。之前 Issue 分支不查 `self-event`
  （只有 PR 分支查），空标签时会自触发循环。本次给 Issue 分支补上 commentId 的 CallIntent
  抑制（与 PR 一致）；**没有**按 `selfLogin` 直接屏蔽 Issue 评论——GitHub 上机器人可能就是人
  本人的 `gh` 账号，人的评论仍应触发的语义不变。
- `processed` 的 Issue 不再准入任何 Run（状态检查 `ticket-not-pending`），因此标记之后平台回发
  的自身标签/评论 webhook 不会造成循环。

## 7. 冲突修复（2026-12-21 补充）

合并冲突不再只当作「未就绪」：readiness 轮询对内部 PR 调用 `viewPr`，当
`hasConflicts === true`（且非草稿、未关闭/合并、有链接的 Issue）时，生成合成事件
`pr_conflict_detected`（`lib/core/readiness.js` 的 `conflictFixEvent`）交给同一个 router。
事件 id 绑定 PR head 与基线分支 head（`readiness:conflict:<repo>:pr:<n>:<head>:<base>`），
相同 head/base 的重复轮询被去重，新的 head 或 base 会再次派发；旧 head 的冲突事件按过期事件
忽略。该 kind 已加入内部 PR 的触发集合，经准入后在同一 PR 分支上启动 work Run，Worker 收到
事件正文（合并基线分支、解决冲突、运行检查、提交并推送）。本次同时修复了 GitHub
`gh pr view --json` 请求已不存在的 `merged` 字段导致 `viewPr` 总是抛错的问题（改为由
`state`/`mergedAt` 推导）。

## 8. 合并前版本检查（2026-12-21 补充；2026-12-27 起废止）

> 本节记录的是已废止的历史设计：Issue #172 按 #170 方案 B 移除了 `VERSION` 文件、合并前版本检查与 `pr_version_missing`，版本改由 Conventional Commits 标题推导，详见 ADR 0030。以下内容仅作历史保留。

合并后发布要求合并提交的顶层 `VERSION` 文件严格高于最新 `vX.Y.Z` tag，否则发布被阻断（2026-12-22
起版本来源为 `VERSION` 文件，不再读 `package.json`；见 ADR 0013）。
现在同一检查在合并前的 readiness 阶段执行：对已满足 CI/无冲突的内部 PR，读取 PR head 的
`VERSION` 与平台 tag；版本非法或不高于最新 tag 时，不把 Issue 标为 `processed`，在 PR 上
评论一次（CallIntent 按 PR、head、版本、最新 tag、原因去重），并派发合成事件
`pr_version_missing`（`lib/core/readiness.js` 的 `versionFixEvent`，事件 id 绑定 head 与失败
检查），在原 PR 分支启动 work Run 递增版本。`release` 关闭、平台读取失败或无 head 时跳过该检查。
