# Git 平台主动轮询调研（GitHub / GitLab / Gitea）

日期：2026-12-19 · 依据：GitHub REST API（apiVersion 2022-11-28 文档页，抓取日 2026-12-19）、
GitLab 官方文档与 `gitlab-org/gitlab` 仓库文档源码（`master`，抓取日 2026-12-19）、
Gitea v1.22.0 的 Swagger 模板与源码（`templates/swagger/v1_json.tmpl`、`models/` 等，抓取日 2026-12-19）。

背景：插件目前由 Git 平台回调 webhook（`lib/forge/webhooks.js` 的 `parseWebhook`），归一化到
`lib/forge/*-events.js` 的 Event，再交给 `lib/core/service.js` 的 `ingest`。本次调研只回答
「不用入站 webhook，改成主动轮询时需要什么」。调研完成后该方案已落地为阶段 4（见 `docs/adr/0005-poll-git-platforms.md`）：原有 webhook 路由与密钥字段已移除，本文件保留为端点与限制的一手依据。

标注约定：

- 【官方确认】= 引用到的官方文档/源码原文支持该结论，给出 URL。
- 【未验证推断】= 基于官方事实的推论，或本次未找到官方原文；落地前需要实测确认。

## 0. 轮询要产出的事件（来自现有归一化代码）【官方确认：本仓库源码】

`lib/forge/github-events.js`、`gitlab-events.js`、`gitea-events.js` 产出的 `kind` 与字段
（`repository`、`objectType`、`number`、`actor`、`labels`、`title`、`body`、`version`、`state`、
`commentId`、`headSha`、`headRef`、`baseRef`、`reviewState`、`checkId`、`conclusion`、
`merged`/`mergedBy`、`providerEventId`）。轮询需要发现的变化：

| 对象 | 需要的 kind |
|---|---|
| Issue | `issue_opened` `issue_edited` `issue_closed` `issue_reopened` `issue_labeled` `issue_unlabeled` `issue_assigned` `issue_commented` |
| PR/MR | `pr_opened` `pr_synchronized` `pr_closed` `pr_merged` `pr_reopened` `pr_labeled` `pr_review_requested` |
| PR/MR 讨论 | `pr_comment`（对话评论）、`pr_review_comment`（diff 行评论） |
| PR/MR 审查 | `pr_review_submitted`（`reviewState`：approved / changes_requested / commented / requested） |
| CI（以 PR head sha 为准） | `pr_check_completed` / `pr_check_failed`（`checkId`、`conclusion`、`headSha`） |

`lib/core/ticket-logic.js` 决定哪些 kind 真的会触发工作：Issue 侧只看
`issue_opened/labeled/unlabeled/reopened/commented/edited`；内部 PR 只看
`pr_review_submitted/pr_comment/pr_review_comment/pr_check_failed`；外部 PR 只看
`pr_opened/pr_synchronized/pr_reopened`。因此 **review / review comment / CI 只需对已跟踪的
内部 PR 轮询**，而 Issue 发现、PR 打开/同步/重开（外部 PR 审查触发）必须对所有对象可见。

幂等键：`lib/core/router.js` 用 `eventKey(workspaceId, event.providerEventId)` 作为事件主键，
所以轮询产出的每条事件仍必须有一个跨轮次稳定的 `providerEventId`。

---

## 1. GitHub

### 1.1 可用于发现变化的端点【官方确认】

| 需求 | 端点与参数 | 官方依据 |
|---|---|---|
| Issue 与 PR 的「对象变化」 | `GET /repos/{owner}/{repo}/issues?state=all&since=<ISO8601>&per_page=100&page=N` | `since`：「Only show results that were last updated after the given time. This is a timestamp in ISO 8601 format: YYYY-MM-DDTHH:MM:SSZ.」同页说明 REST 把 PR 也当 Issue，响应里带 `pull_request` 键（[List repository issues](https://docs.github.com/en/rest/issues/issues?apiVersion=2022-11-28#list-repository-issues)） |
| Issue/PR 对话评论 | `GET /repos/{owner}/{repo}/issues/comments?since=<ISO8601>&per_page=100` | `since` 同义（[List issue comments for a repository](https://docs.github.com/en/rest/issues/comments?apiVersion=2022-11-28#list-issue-comments-for-a-repository)） |
| PR 行内（review）评论 | `GET /repos/{owner}/{repo}/pulls/comments?since=<ISO8601>&per_page=100` | `since`：「Only show results that were last updated after the given time.」（[List review comments in a repository](https://docs.github.com/en/rest/pulls/comments?apiVersion=2022-11-28#list-review-comments-in-a-repository)） |
| PR 对象（head sha、merged、draft 等） | `GET /repos/{owner}/{repo}/pulls?state=all&sort=updated&direction=desc&per_page=100` | 无 `since`/`updated_after` 参数，只有 `state/head/base/sort/direction/page/per_page`（[List pull requests](https://docs.github.com/en/rest/pulls/pulls?apiVersion=2022-11-28#list-pull-requests)） |
| PR 审查 | `GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews` | 「Lists all reviews for a specified pull request. The list of reviews returns in chronological order.」无时间过滤、无仓库级列表（[List reviews for a pull request](https://docs.github.com/en/rest/pulls/reviews?apiVersion=2022-11-28#list-reviews-for-a-pull-request)） |
| Check runs（以 head sha 查） | `GET /repos/{owner}/{repo}/commits/{ref}/check-runs?filter=latest` | `filter`：`latest` 只返回最近一次同名 check run；可传 SHA/branch/tag（[List check runs for a Git reference](https://docs.github.com/en/rest/checks/runs?apiVersion=2022-11-28#list-check-runs-for-a-git-reference)） |
| Commit statuses（以 head sha 查） | `GET /repos/{owner}/{repo}/commits/{ref}/status` | 返回合并状态 `state` 与 `statuses[]`（[Get the combined status for a specific reference](https://docs.github.com/en/rest/commits/statuses?apiVersion=2022-11-28#get-the-combined-status-for-a-specific-reference)） |
| Issue 事件（label/close 等历史） | `GET /repos/{owner}/{repo}/issues/events` | 只有 `per_page/page`，**没有 since/时间过滤**（[List issue events for a repository](https://docs.github.com/en/rest/issues/events?apiVersion=2022-11-28#list-issue-events-for-a-repository)） |

【官方确认】列表端点的 `since` 语义是「updated after」，响应项带 `updated_at`，且
`per_page` 最大 100（GitHub 分页文档）；`since` 是严格「after」还是含等号文档没写，
同秒多条可能落在窗口外。

### 1.2 Notifications / Events / Search 的定位【官方确认】

- **Notifications API**（`GET /notifications`、`GET /repos/{owner}/{repo}/notifications`）：
  - 只有已认证用户自己的通知线程：「thread contains information about the current discussion of an issue, pull request, or commit」；文档注明这些通知是你**订阅**的活动（[About notifications](https://docs.github.com/en/subscriptions-and-notifications/concepts/about-notifications)：「Notifications are updates that you receive for specific activity that you are subscribed to.」）。
  - 因此**不能作为 Issue/PR discovery 的主通道**：未 watch 的仓库里新建 Issue、新评论不会给你通知；个人账号的 `watching` 设置决定覆盖（官方原文同上）。通知已读状态在 UI 标记后默认从 `GET /notifications` 消失，需要用 `all=true`；`since`、`before` 可用。
  - 理由枚举只有 `comment/author/state_change/review_requested/ci_activity/...`，其中 `ci_activity` 是「A GitHub Actions workflow run that you triggered was completed」，**不覆盖一般的 check run/status 结果**[官方确认]（[List notifications](https://docs.github.com/en/rest/activity/notifications?apiVersion=2022-11-28#list-notifications-for-the-authenticated-user) 的 reason 说明）。
  - 安全性：需 `notifications` 或 `repo` scope；**不支持 fine-grained PAT、GitHub App user/installation token**（同页 Fine-grained 一节：「This endpoint does not work with GitHub App user access tokens, GitHub App installation access tokens, or fine-grained personal access tokens.」）。
  - 上限与轮询：非 Saved 通知保留 3 个月（About notifications）。官方推荐用 `Last-Modified`/`If-Modified-Since` 轮询，304 不消耗额度；响应头 `X-Poll-Interval` 给出最小轮询间隔（Notifications 页：「Notifications are optimized for polling with the Last-Modified header... There is an X-Poll-Interval header... Please obey the header.」）。

- **Events API**（`GET /repos/{owner}/{repo}/events`）：文档原文「This API is not built to serve real-time use cases. Depending on the time of day, event latency can be anywhere from 30s to 6h.」并且没有 `since` 参数；事件类型列表（[GitHub event types](https://docs.github.com/en/rest/using-the-rest-api/github-event-types?apiVersion=2022-11-28)）里没有 `CheckRunEvent`/`CheckSuiteEvent`。**不适合做主轮询通道**。[官方确认]
  - 公共事件时间线还限制「up to 300 events」「只有最近 30 天」；ETag 轮询可用，同样带 `X-Poll-Interval`（[REST API endpoints for events](https://docs.github.com/en/rest/activity/events?apiVersion=2022-11-28)）。[官方确认]

- **Search API**（`GET /search/issues?q=repo:owner/name updated:>=2026-12-19T00:00:00Z`）：
  - 搜索限定符 `updated:` 支持 `>=`/`<` 和时间戳（[Searching issues and pull requests](https://docs.github.com/en/search-github/searching-on-github/searching-issues-and-pull-requests)）；结果**最多 1000 条**、**30 次/分钟**（未认证 10 次/分钟）（[Search issues and pull requests](https://docs.github.com/en/rest/search/search?apiVersion=2022-11-28#search-issues-and-pull-requests)）；fine-grained token「不需要任何权限」；结果按综合排序，**不保证按更新时间稳定排序**（未明确写，推断）。
  - 适合作为**首次 bootstrap/补漏回填**，不适合作为每分钟主通道。[未验证推断]

### 1.3 认证与权限【官方确认】

- 当前实现通过 `gh` CLI（`lib/forge/github.js`）用已登录用户身份；轮询继续用 `gh api` 可复用同一套认证。经典 PAT 需要 `repo` scope（私有仓库的 issue/PR/check）；Notifications 还需 `notifications` scope。
- Fine-grained PAT（逐端点文档的「Fine-grained access tokens」）：
  - Issues 列表/评论：`Issues` repository permissions (read)（issue comments 还需 `Pull requests` read 之一）。
  - PR 列表/审查/行内评论：`Pull requests` repository permissions (read)。
  - Commit statuses：`Commit statuses` repository permissions (read)。
  - **Check runs：文档只列 GitHub App user access tokens 与 GitHub App installation access tokens，未列 fine-grained PAT**（[List check runs](https://docs.github.com/en/rest/checks/runs?apiVersion=2022-11-28#list-check-runs-for-a-git-reference)）。→ 如果要支持 fine-grained PAT，check run 结果只能用 classic PAT/App token，或以 `GET /commits/{ref}/status`（Commit statuses）补，但后者不包含 GitHub Actions check run。[官方确认 + 未验证推断]

### 1.4 限流与条件请求【官方确认】

- 主额度：已认证 **5,000 请求/小时**（按用户/安装），未认证 **60 请求/小时**；GitHub App 安装 token 通常 5,000/小时（企业云更高）。（[Rate limits for the REST API](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)）
- 搜索另算：**30 次/分钟**（Search code 10 次/分钟；未认证 10 次/分钟）。（[Search issues](https://docs.github.com/en/rest/search/search?apiVersion=2022-11-28#search-issues-and-pull-requests)）
- 条件请求：官方原文「Making a conditional request does not count against your primary rate limit if a 304 response is returned and the request was made while correctly authorized with an Authorization header.」（[Best practices for using the REST API](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api)）。即 **304 不扣额度**，200 正常扣。请求参数必须每次一致，否则 ETag 变化。
- 二级限流：文档明确有 secondary rate limits，滥用会返回 403/429；响应里给 `Retry-After`（官方 best practices 要求遵守），并要「pause between mutative requests」「avoid concurrent requests」。（同上）
- 轮询态度：官方 best practices 有专门一节「Avoid polling：You should subscribe to webhook events instead of polling the API ... If you cannot use webhooks and you must poll the API, poll as efficiently as possible to avoid exceeding the rate limit.」并给出：固定节奏、遵守 `x-poll-interval`、用条件请求、保持参数稳定、用稳定排序。还特别指出 `sort=updated` 会在条目变化时重排，导致翻页数据漂移——**翻页期间 URL 的 page 会看到重复/错位**。（[Best practices](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api)）[官方确认]

### 1.5 幂等标识【官方确认 + 推断】

- 无 webhook 的 `X-GitHub-Delivery`；轮询能拿到的天然唯一 ID：
  - 评论：`comment.id`（issue/PR 对话评论）与 `comment.id`（review comment 的 id 另有命名空间）。
  - review：`review.id` + `submitted_at`。
  - check run：`check_run.id`（同名 check 会多次，`filter=latest` 只给最新的）；status：`statuses[].id`（无稳定 id 时用 `sha + context + state + updated_at`）。
  - Issue/PR 自身的「变化」没有事件 id：只能用 **`number + updated_at` + 推导出的 kind** 作为 `providerEventId`，并且需要保存上一次快照来推导 kind（状态、labels、title/body 的 diff）。【未验证推断】
- `updated_at` 是 ISO 8601（`YYYY-MM-DDTHH:MM:SSZ`，秒级精度）；同一秒内的两次编辑只有同一个 `updated_at`，必须以「快照 diff」而不是「时间戳唯一」为依据，并在游标上保留重叠窗口（见 §4）。【官方确认：时间格式；推断：同秒风险】

### 1.6 GitHub 推荐轮询方案【未验证推断（基于上面官方事实）】

- **发现 Issue/PR 变化**：`GET /repos/{o}/{r}/issues?state=all&since=<cursor - 120s>&sort=updated&direction=asc&per_page=100`（`sort=updated` + 升序便于翻页；但文档提示 updated 排序会重排，推荐只拉第一页以 `since` 截断，翻页时以 `updated_at` 做游标）；响应里 `pull_request` 键存在即 PR，再 `GET /pulls/{n}` 取 head/base/merged 等字段；`issue.state_reason`/`labels`/`title`/`body` 与库内上次快照比较，得出 `issue_opened/labeled/closed/reopened/edited` 等 kind。
- **评论**：`GET /issues/comments?since=<cursor - 120s>` 与 `GET /pulls/comments?since=<cursor - 120s>`，两条独立游标，按 `id` 去重；配合本仓库的 `commentId` 抑制自身评论（`ticket-logic.js` 的 `externalIds`）。
- **PR 审查**：无仓库级 `since`，只对**已跟踪且未终态的内部 PR**（已合并/已关闭的 PR 不再跟踪）逐条 `GET /pulls/{n}/reviews`（`submitted_at` > 游标），外部 PR 只需 `pr_opened`/`pr_synchronized`/`pr_reopened`，不用拉 review。
- **CI**：对每个已跟踪且未终态的 PR 的 `head.sha` 调 `GET /commits/{sha}/check-runs?filter=latest` 与 `GET /commits/{sha}/status`；每条 check run 用 `check_run.id + conclusion + completed_at` 去重；状态未变不发事件。已知 webhook 的 `head_sha` 语义一致，`checkName/checkId/conclusion/headSha` 字段可照旧归一化。
- **轮询间隔**：基线 60s（活跃仓库可 60–120s）；收到 403/429 按 `Retry-After` 或指数退避（2× 到 15 分钟）；每个列表端点带 `If-None-Match`/`If-Modified-Since`，304 视为「无变化」且不耗额度。遵守响应 `X-Poll-Interval`（若存在）。
- **bootstrap**：首次启动以「当前时间 - 安全窗口」为游标，**不补发**历史事件；可选回填用 Search API（`updated:>=...`、1000 条上限）一次性建 Ticket。需要产品决策：是否要把已有开放 Issue 纳入跟踪，还是只跟踪启用之后的变化。

---

## 2. GitLab（GitLab.com 与自建实例）

### 2.1 可用于发现变化的端点【官方确认】

| 需求 | 端点与参数 | 官方依据 |
|---|---|---|
| Issue 变化 | `GET /projects/:id/issues?state=all&updated_after=<ISO8601>&order_by=updated_at&sort=asc&per_page=100` | `updated_after`：「Return issues updated on or after the given time」；`updated_before` 同理；`order_by` 支持 `updated_at`（[List project issues](https://docs.gitlab.com/api/issues/#list-project-issues)） |
| MR 变化 | `GET /projects/:id/merge_requests?state=all&updated_after=<ISO8601>&order_by=updated_at&sort=asc&per_page=100` | `updated_after`：「Returns merge requests updated on or after the given date and time」；`updated_before` 同理（[List project merge requests](https://docs.gitlab.com/api/merge_requests/#list-project-merge-requests)） |
| Issue/MR 评论（note） | 仅按对象：`GET /projects/:id/issues/:issue_iid/notes?sort=asc&order_by=created_at`、`GET /projects/:id/merge_requests/:merge_request_iid/notes?...` | 只有 `sort`/`order_by`（created_at/updated_at）/`activity_filter`，**没有 updated_after/时间过滤，也没有全项目 notes 列表**（[Notes API](https://docs.gitlab.com/api/notes/)）；评论 id 为 `note.id` |
| MR 审查 | `GET /projects/:id/merge_requests/:iid/approvals`（及 `approval_state`）按 MR；系统 note（approved/changes requested）也可在 notes 里看到 | 审批接口需要按 MR 查（[Merge request approvals API](https://docs.gitlab.com/api/merge_request_approvals/)）；MR 列表响应带 `reviewers`（[List MRs](https://docs.gitlab.com/api/merge_requests/#list-project-merge-requests)） |
| Pipeline（CI） | `GET /projects/:id/pipelines?updated_after=<ISO8601>&sha=<head_sha>&status=...`；MR 维度：`GET /projects/:id/merge_requests/:iid/pipelines` | `updated_after`「updated after the specified date」、`sha`/`ref`/`status` 过滤（[List project pipelines](https://docs.gitlab.com/api/pipelines/#list-project-pipelines)）；[MR pipelines](https://docs.gitlab.com/api/merge_requests/#list-merge-request-pipelines) |
| 项目活动（辅助） | `GET /projects/:id/events?action=...&target_type=note&after=YYYY-MM-DD&before=YYYY-MM-DD` | `before/after` 是**日期粒度**，且「Both parameters exclude the specified day」；项目事件按 UTC 日边界；事件只有元数据没有正文；`target_type` 可含 `issue`/`merge_request`/`note`（[Events API](https://docs.gitlab.com/api/events/#list-all-visible-events-for-a-project)） |

【官方确认】GitLab 的 list endpoints 用 `updated_after` 是「on or after」（含等号），
不能用来做严格游标；`updated_before` 可做区间分页。分页是 offset（`page`/`per_page`，
默认 20、最大 100；返回 `Link` 头），部分端点支持 keyset（[REST API pagination](https://docs.gitlab.com/api/rest/#pagination)）。
自建实例的 `max offset allowed limit` 可配置；超过会报错。

### 2.2 Notifications / Events / Todos 的定位【官方确认】

- GitLab **没有与 GitHub Notifications 等价的「通知收件箱 API」**。文档里同名的 `GET /todos`（To-Do）是「待办清单」：按 `action/project_id/state/type` 过滤，只包含「被指派/被 @/审批被请求」等需要处理的事项，不是所有订阅活动的流（[Todos API](https://docs.gitlab.com/api/todos/)）。→ **不能作为发现通道**。
- Events API 日期参数是「日」级别且**排除指定日**：`after` 取次日整点起的 UTC 日界，吞吐上每次都要整天重扫；事件本身不含 body/标题变化细节，仍需再拉对象。只适合作为**低频对账/补漏**，不适合作为主通道。[官方确认 + 未验证推断]
- 不存在「项目级 notes 列表 + since」：评论只能对每个已跟踪对象拉 notes（`sort=asc&order_by=created_at` + 本地 `created_at > cursor`），或靠对象 `updated_at` 变了再补拉（GitLab 的 issue/MR 在新增 note 时是否更新 `updated_at`，文档未明确 —— 【未验证推断】，需要实测）。

### 2.3 认证与权限【官方确认】

- 认证：`PRIVATE-TOKEN` 头（现有 `lib/forge/gitlab.js` 已用）；个人/项目/群组 access token。
- Scope：`read_api` 授予 API 只读访问（及其范围内的容器/包仓库）；`api` 为完整读写；`read_user` 只能读 `/user` 和用户只读接口（[Access token scopes](https://docs.gitlab.com/security/tokens/access_token_scopes/)）。轮询用 `read_api` 即可，写操作（评论/打标签）需要 `api`（或同 token 带写权限）——当前 webhook 模式下插件本来就做写操作，token 至少应为 `api`。[官方确认 + 推断]
- 自建实例：同一套 `GET /api/v4/...`、同一个 token 机制；限流由实例管理员配置（见下）。

### 2.4 限流与条件请求【官方确认】

- GitLab.com：**Authenticated API traffic for a user 2,000 requests each minute**；另有「All traffic from an IP address 2,000 requests each minute」等桶（[GitLab.com rate limits](https://docs.gitlab.com/user/gitlab_com/rate_limits/)）；超限返回 `429 Too Many Requests` 并带 `Retry-After`（同页）。
- 自建（Self-Managed）：`Admin > Settings > Network` 里「Unauthenticated API requests (per IP)」「Authenticated API requests (per user)」**默认均关闭（disabled by default）**，管理员才开启；默认周期 3600s（[User and IP rate limits](https://docs.gitlab.com/administration/settings/user_and_ip_rate_limits/)）。因此自建实例的限流不可统一假设，需读响应头（`RateLimit-*`）并按 429/`Retry-After` 退避（[Rate limits](https://docs.gitlab.com/security/rate_limits/)）。
- 条件请求：本次在 GitLab REST API 官方文档与 rate-limit 文档中**没有找到**「304 不消耗额度」的承诺（GitLab 的 ETag 缓存文档是内部开发规范 `doc/development/polling.md`，面向 GitLab 自己的前端，不适用于第三方 API 客户端）→ **按「请求都计数」处理**，不要依赖 304 免额。若响应确实返回 ETag，可做带宽优化，但不应当作配额优化。[未验证推断]

### 2.5 幂等标识【官方确认 + 推断】

- Issue/MR 变化：`updated_at`（ISO 8601，带毫秒，如 `2016-08-11T11:32:35.169Z`）；没有事件 id，必须保存快照推导 kind。`providerEventId` 建议 `mr:<iid>:<updated_at>:<kind>` / `issue:<iid>:<updated_at>:<kind>`。[未验证推断]
- Note：`note.id`（评论/系统 note 都有 id）；用 `note.id` 即可稳定去重。
- Pipeline：`pipeline.id` + `status` + `updated_at`（pipeline 状态会多次变化，同一 id 会重复出现）。
- Approval：没有独立 approval 事件 id；可用系统 note 的 `note.id` 推断 approval 事件，或 `approval_state` 的 `approved_by[].user.id` + MR iid 组合。[未验证推断]
- 时间精度：GitLab 时间戳到毫秒，较 GitHub（秒）更细，但列表 `updated_after` 是「on or after」，仍要去重 + 重叠窗口。

### 2.6 GitLab 推荐轮询方案【未验证推断（基于官方事实）】

- 发现 Issue 变化：`GET /projects/:id/issues?state=all&updated_after=<cursor-120s>&order_by=updated_at&sort=asc&per_page=100`；按 `updated_at` 升序翻页直到最后一条 `updated_at` 推进游标；kind 由快照 diff（state 变化→closed/reopened；labels 变化→labeled；否则 edited）。
- 发现 MR 变化：MR 的 `updated_after`（同上），再 `GET /projects/:id/merge_requests/:iid` 取 head sha 等完整字段；`merged_at` 非空→`pr_merged`。
- 评论 / review：**只对已跟踪对象**（Ticket 表里的 issue/MR，或 `updated_at` 变化的候选对象）拉 `notes?sort=asc&order_by=created_at`，用 `note.id` 去重；`note.system`、diff note 类型区分 `pr_comment` / `pr_review_comment` / `pr_review_submitted`（GitLab 的「approve」是系统 note / approvals 接口，`reviewState` 用 approved）。
- CI：对已跟踪 MR 的 `head sha` 用 `GET /projects/:id/pipelines?sha=<sha>` 或 `merge_requests/:iid/pipelines`，按 `status` 与 `id` 生成 `pr_check_completed/failed`；`updated_after` 可用于全局增量发现新 pipeline（需要 `sha` 关联回 PR）。
- 间隔：60s；GitLab.com 2,000/min 足够；自建实例若开启限流则按响应头退避；错误指数退避到 15 分钟，429 用 `Retry-After`。
- bootstrap：首次以当前时间 - 安全窗口为游标，不补发；可选回填用 Events API（日粒度）或按 `updated_after=近期` 一次性扫描。是否需要回填是产品决策。

---

## 3. Gitea（1.22 为主，自建实例）

### 3.1 可用于发现变化的端点【官方确认：v1.22.0 Swagger 与源码】

依据：`https://raw.githubusercontent.com/go-gitea/gitea/v1.22.0/templates/swagger/v1_json.tmpl`
（Swagger 2.0；下文参数与描述均来自该文件）；Gitea API 文档首页
（https://docs.gitea.com/api/1.22/，Swagger 2.0 规范）。

| 需求 | 端点与参数 | 依据（1.22 Swagger 原文） |
|---|---|---|
| Issue 变化 | `GET /repos/{owner}/{repo}/issues?state=all&since=<RFC3339>&limit=50&page=N` | `since`：「Only show items updated after the given time. This is a timestamp in RFC 3339 format」；另有 `before`、`type`（issues/pulls）、`state`、`q`。`Issue` 结构含 `pull_request` 字段 → **PR 也在这份列表里**（用 `type=pulls` 可只看 PR） |
| Issue/PR 对话评论（仓库级） | `GET /repos/{owner}/{repo}/issues/comments?since=<RFC3339>&limit=50` | `since`：「if provided, only comments updated since the provided time are returned.」另有 `before`；评论有 `id` |
| 单 Issue 时间线（评论+事件） | `GET /repos/{owner}/{repo}/issues/{index}/timeline?since=<RFC3339>` | 「List all comments and events on an issue」；支持 `since`/`before` |
| PR 对象 | `GET /repos/{owner}/{repo}/pulls?state=all&limit=50&page=N` | **没有 `since`/`updated_after`**（只有 `state/sort/milestone/labels/page/limit`）→ 只能全量分页，或先用 issues 列表的 `since` 找出变化的 PR 编号再按编号取详情 |
| PR 审查 | `GET /repos/{owner}/{repo}/pulls/{index}/reviews` | 无时间过滤（只有 `page`/`limit`）；`PullReview` 有 `id`、`submitted_at`、`state`、`commit_id`、`official`。**无仓库级 review 列表** |
| Review 行评论 | `GET /repos/{owner}/{repo}/pulls/{index}/reviews/{id}/comments` | 只能按 review 取，无仓库级/无 since |
| CI（提交状态） | `GET /repos/{owner}/{repo}/commits/{ref}/status`（合并状态）与 `GET /repos/{owner}/{repo}/commits/{ref}/statuses`、`GET /repos/{owner}/{repo}/statuses/{sha}` | 按 sha/ref 查；`CommitStatus` 有 `id`、`state`、`context`、`created_at`、`updated_at`；`CommitStatus` 也带 `description`/`target_url` |
| 通知 | `GET /notifications?all=true&since=<RFC3339>`、`GET /repos/{owner}/{repo}/notifications?...` | 有 `since`/`before`/`all`/`status-types`/`subject-type`；`NotificationThread` 有 `id`、`updated_at`、`subject.{type,state,title,url}` |

- Gitea 1.22 没有仓库级 events/activity API，也没有 Actions task 列表接口（`/repos/{owner}/{repo}/actions/tasks` 在 **1.23.0** 才出现，1.22 Swagger 无此路径）。[官方确认：Swagger]
- Gitea 1.22 没有 `status` webhook（本仓库 `docs/research/stage3-git-platforms.md §1.3` 已实测记录）；CI 只能通过上面的 status API 轮询。

### 3.2 Notifications 的定位【官方确认：源码】

`models/activities/notification_list.go` 的 `createOrUpdateIssueNotifications`：接收者是
`GetIssueWatchersIDs` + `GetRepoWatchersIDs` + `GetParticipantIDsByIssue`（去掉触发者本人、
去掉显式 unwatch）。因此**只有 watch 了仓库/Issue 或参与过该 Issue 的用户才会收到通知线程**；
新 Issue 在没有 watch 的仓库里不会进入 `GET /notifications`。→ 与 GitHub 一样，
Notifications **不能替代 Issue/PR discovery**。且 Gitea 通知覆盖不了 commit status（通知 source
只有 issue/pull_request/commit/repository 之类），CI 仍需 status API。

### 3.3 认证与权限【官方确认】

- `Authorization: token <token>`（[Gitea API Usage](https://docs.gitea.com/1.22/development/api-usage/)：`Authorization: token ...` 等 4 种方式）。
- Token scopes（[Gitea 1.22 OAuth2 provider / token scopes](https://docs.gitea.com/1.22/development/oauth2-provider/)）：
  - `read:issue`：issues/*、labels/*、milestones/*（issue 评论、附件、milestone 等）
  - `read:repository`：`/repos/*` API routes except `/repos/issues/*`（仓库文件、pull request、release 等）→ PR、statuses 走它
  - `read:notification`：通知
  - 无 scope 不被支持（「A scope is required even for public repositories」）
  - 写操作（评论、标签、合并）需要 `write:issue` / `write:repository`
- Token 由用户设置页创建（`/user/settings/applications`）或 API（`POST /users/{username}/tokens`）。

### 3.4 限流与条件请求【官方确认 + 未验证推断】

- Gitea 1.22 的 `docs.gitea.com/1.22/administration/config-cheat-sheet` 中**没有任何 rate limit 配置项**；
  v1.22.0 源码 `modules/web/middleware/` 下没有 rate limit 中间件文件（只有 binding/cookie/data/flash/locale/request）。
  → 核心 Gitea **没有内置 API 限流**，实际上限由反向代理/实例容量决定。429/`Retry-After` 可能由前置代理产生。[官方确认：配置文档与源码目录；推断：无限流]
- 未在 Gitea API 文档/Swagger 中找到 ETag/`If-None-Match`/`X-RateLimit-*` 的承诺；不要假设条件请求能免额。[未验证推断]
- 分页：`page`/`limit`；`modules/setting/api.go` 默认 `DefaultPagingNum=30`、`MaxResponseItems=50`（配置项 `[api] DEFAULT_PAGING_NUM`/`MAX_RESPONSE_ITEMS` 可改）；响应带 `Link` 头与 `x-total-count`（[API Usage](https://docs.gitea.com/1.22/development/api-usage/)）。

### 3.5 幂等标识【官方确认 + 推断】

- Issue/PR 变化：`Issue.number` + `updated_at`（RFC 3339）+ 推导 kind；`Issue.pull_request` 可区分 PR。快照 diff 与 GitHub 相同。
- 评论：`comment.id`（timeline/comments 均有 id）。
- Review：`PullReview.id` + `submitted_at` + `state`；review 评论：`review.id` + `comment.id`。
- Status：`CommitStatus.id` + `state` + `updated_at`（同一 context 会多次上报，id 会变）。
- 时间精度：Gitea `updated_at` 为 RFC 3339（Go `time.Time`，秒级/可能纳秒取决于序列化；具体精度以实测为准，按秒级处理并留重叠窗口）。[未验证推断]

### 3.6 Gitea 推荐轮询方案【未验证推断（基于官方事实）】

- **统一变化发现**：用 `GET /repos/{owner}/{repo}/issues?state=all&since=<cursor-120s>&limit=50&page=N`（PR 也包含在内，`type=pulls` 可只取 PR；按 `updated_at` 升序分页直到推进游标），再按 `number` 取 `GET /repos/{repo}/pulls/{index}` 得到 head sha、merged、base/head ref。
  （`/pulls` 没有 since，避免每次全量翻页；先用 issues 的 `since` 找候选编号。）
- **评论**：`GET /repos/{repo}/issues/comments?since=<cursor-120s>&limit=50`，按 `id` 去重；PR 对话评论与 Issue 评论都在此接口（用 `issue.pull_request` / `is_pull` 判断），diff 行评论需要按 PR 的 reviews 再取 comments。
- **Review**：只对已跟踪且未终态的 PR：`GET /repos/{repo}/pulls/{index}/reviews`（无 since，全量比对 `submitted_at`/`state`），再按需 `.../reviews/{id}/comments`。
- **CI**：对已跟踪且未终态的 PR 的 head sha `GET /repos/{repo}/commits/{sha}/status`（合并状态，现有 `giteaCiState` 已用）或 `/statuses/{sha}`（明细，含 `id`），按 `id + state + updated_at` 去重；无任何状态时 Gitea 返回 `pending` 但 `total_count=0`（本仓库 `readiness.js` 已按 `none` 处理）。
- **间隔**：60s；因无内置限流，按实例压力自适应，错误退避 2×→15 分钟；429/`Retry-After`（若有）遵守。自建小实例建议 60–120s 起步。
- **bootstrap**：当前时间 - 安全窗口为游标，不补发旧事件；如需回填用 `since` 从近期时间点一次性扫描。

---

## 4. 跨平台共性：游标、幂等与退避建议【未验证推断（综合官方事实）】

1. **游标保存位置**：每个 workspace 每个平台一组游标（放在现有 workspace/binding 的设置里）：
   - `issuesSince` / `mrsSince` / `commentsSince` / `reviewCommentsSince` / `prsSince` / `pipelinesSince`（各平台按可用端点取舍）。
   - 游标值是**已处理到的最大 `updated_at`**；**下次查询起点 = 游标 - 120s 重叠窗口**（吸收同秒/时钟偏差/列表分页漂移），窗口内重复项靠 `providerEventId` 去重。
2. **bootstrap / 不重复处理旧事件**：
   - 首次启用时把游标初始化到「启用时刻（或 `now - 安全窗口`）」，只发现之后的变化；
   - 若需要把启用时已存在的开放 Issue 纳入跟踪，单独做一次「基线扫描」并按策略决定是否建 Ticket（是否给已有 Issue 建 Ticket 需要产品决策）。
   - 重启时游标从持久化读取，不重新 bootstrap。
3. **幂等 ID 不能只靠时间戳**：用平台对象 id（comment id、review id、status id、pipeline id）+ 快照 `updated_at`；Issue/PR 的变化是「快照 diff → kind」，建议 `providerEventId = <platform>:<objectType>:<number>:<updated_at>:<kind>`。
4. **游标推进时机**：一页处理成功后再推进；某端点失败时保留旧游标并重试，不能因为顺序失败跳过时间窗。
5. **退避**：正常 60s 一次；失败 2×→5→10→15 分钟封顶；429/403 优先按 `Retry-After`（GitHub 还看 `x-poll-interval`）；记录 rate limit 响应头（GitHub `x-ratelimit-remaining/reset`、GitLab `RateLimit-*`）用于自适应稀疏化。
6. **条件请求**：仅 GitHub 官方承诺 304 免额（且必须带 `Authorization` 才免）；GitLab/Gitea 未找到官方承诺，不要据此降低轮询间隔。
7. **权限最小化**：
   - GitHub 用现有 `gh` 登录（classic PAT 需 `repo`，要 Notifications 还需 `notifications`）；fine-grained PAT 需 Issues/Pull requests/Commit statuses (read)，且 **Check runs 不支持 fine-grained PAT**。
   - GitLab token `read_api` 起（写操作需 `api`）。
   - Gitea token 需 `read:issue`、`read:repository`（PR/status），可选 `read:notification`。

## 5. 风险与限制（必须写进实现的已知限制）

- **Notifications 都不是 discovery 通道**：GitHub（订阅制、fine-grained PAT 不支持）、GitLab（无通知收件箱 API，只有 To-Dos）、Gitea（watchers/participants + 源码验证）都会漏掉「你没订阅的新 Issue/PR」。所以三个平台都必须用对象列表（`since`/`updated_after`）作为主发现路径，Notifications 最多做加速提示。[官方确认]
- **GitLab 评论/审查没有仓库级增量端点**：只能对已跟踪对象拉 notes；因此**未跟踪的 Issue 上新评论不会被发现**，除非 issue 自身的 `updated_at` 因评论而变化（文档未确认 —— 需实测）。如果业务要求「新 Issue 上的评论也要唤醒」，GitLab 只能靠 Events API 日粒度（成本高）或定期扫全量 issue → 需要产品取舍。
- **GitLab 自建实例限流配置不一**：默认关闭，但管理员可开启 600/7200 等值；需以响应头/429 为准。
- **Gitea 没有 `/pulls?since`，也没有仓库级 review 列表**；PR 变化依赖 issues 列表包含 PR 这一事实（1.22 Swagger 的 `type` 参数与 `Issue.pull_request` 字段确认），版本升级后需回归验证。
- **Gitea 无内置限流、无 ETag 文档**：轮询频率由自己控制，别把轮询间隔打到秒级。
- **时间戳精度与 `since` 边界**：GitHub 秒级、GitLab 毫秒级、Gitea RFC3339；`since`「after」/`updated_after`「on or after」语义不同，必须用重叠窗口 + 幂等去重。
- **排序漂移**：GitHub 文档明确 `sort=updated` 会在条目变化时重排（翻页错位）；所有平台用 `sort=updated asc` + 以 `updated_at` 截断游标，翻页时注意新增条目可能进入前面的页。
- **GitHub Search** 受 1000 条上限 + 30 次/分钟限制，只适合回填，不适合实时。
- **GitHub Events API** 延迟 30s–6h、不含 check run、无 `since`，不可作为主轮询。
- **平台态度**：GitHub 官方 best practices 明确「Avoid polling：优先 webhook；如果不能用 webhook 才尽量高效地 poll」（并给出条件请求/`x-poll-interval` 规则）。GitLab 开发文档也把 webhook 描述为「instead of needing to poll the API」（[Webhooks developer guide](https://docs.gitlab.com/development/webhooks/index.md)）。Gitea 1.22 无 webhook status 事件只能轮询 CI。[官方确认]
  → 结论：**轮询是 webhook 不可用时的退化方案**；实现需以「平台自身的轮询最佳实践」为准（尤其是 GitHub 的 `x-poll-interval` 与条件请求）。

## 6. 建议汇总（每平台最小端点集）

| 平台 | Issue/PR 发现（含 state/labels/closed） | 评论 | Review | CI | 游标 | 间隔 |
|---|---|---|---|---|---|---|
| GitHub | `GET /repos/{o}/{r}/issues?state=all&since=…`（PR 以 `pull_request` 键区分）+ `GET /pulls/{n}` 取 head/merged | `/issues/comments?since=…` + `/pulls/comments?since=…` | 仅已跟踪且未终态的 PR：`/pulls/{n}/reviews` | `/commits/{sha}/check-runs?filter=latest` + `/commits/{sha}/status` | `issues_since`、`issue_comments_since`、`review_comments_since`、`pr_updated_at`（+ 事件表去重） | 60s，遵守 `X-Poll-Interval`，304 免额，指数退避 |
| GitLab | `/projects/{id}/issues?updated_after=…`、`/projects/{id}/merge_requests?updated_after=…` | 仅已跟踪对象：`/issues/{iid}/notes`、`/merge_requests/{iid}/notes` | 仅已跟踪且未终态的 MR：`/merge_requests/{iid}/approvals` 或 notes 系统消息 | `/projects/{id}/pipelines?updated_after=…&sha=<head>` 或 `/merge_requests/{iid}/pipelines` | `issues_updated_after`、`mrs_updated_after`、`pipelines_updated_after`、各对象 note 游标 | 60s，429 `Retry-After`，自建限流看响应头 |
| Gitea | `/repos/{o}/{r}/issues?state=all&since=…`（含 PR，`pull_request` 字段/`type=pulls`）+ `/pulls/{n}` | `/repos/{o}/{r}/issues/comments?since=…` | 仅已跟踪且未终态的 PR：`/pulls/{n}/reviews`（+ `/reviews/{id}/comments`） | `/commits/{sha}/status` 或 `/statuses/{sha}` | `issues_since`、`comments_since`、PR 的 `updated_at`、status 水位 | 60s，无内置限流但控制频率，退避 |

**需要产品/架构决策的点**：
1. 首次启用是否回填/纳入已有开放 Issue（以及是否为此建 Ticket）？
2. GitLab 评论/审查只能对已跟踪对象拉取，是否接受「未跟踪 Issue 的新评论不触发」；若要覆盖，是否用 Events API 做低频对账（日粒度、成本高）？
3. GitHub Check runs 不支持 fine-grained PAT 这一限制：是否坚持用 `gh` 的 classic 登录/App token，还是接受只能用 commit statuses？
4. 是否要保留 webhook 作为「存在则加速、轮询兜底」的混合模式（本次要求是去掉入站路由，需确认是否彻底移除）。
5. 各平台轮询间隔与每秒并发预算（GitHub 5,000 请求/小时的上限下，PR/check 的数量级要先定）。

---

## 来源（抓取日 2026-12-19）

- GitHub REST：issues、issue comments、PR comments、PRs、reviews、checks runs、commit statuses、issue events、notifications、events、search、rate limits、best practices、event types、notifications concept、search syntax：
  - https://docs.github.com/en/rest/issues/issues?apiVersion=2022-11-28
  - https://docs.github.com/en/rest/issues/comments?apiVersion=2022-11-28
  - https://docs.github.com/en/rest/pulls/comments?apiVersion=2022-11-28
  - https://docs.github.com/en/rest/pulls/pulls?apiVersion=2022-11-28
  - https://docs.github.com/en/rest/pulls/reviews?apiVersion=2022-11-28
  - https://docs.github.com/en/rest/checks/runs?apiVersion=2022-11-28
  - https://docs.github.com/en/rest/commits/statuses?apiVersion=2022-11-28
  - https://docs.github.com/en/rest/issues/events?apiVersion=2022-11-28
  - https://docs.github.com/en/rest/activity/notifications?apiVersion=2022-11-28
  - https://docs.github.com/en/rest/activity/events?apiVersion=2022-11-28
  - https://docs.github.com/en/rest/search/search?apiVersion=2022-11-28
  - https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
  - https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api
  - https://docs.github.com/en/rest/using-the-rest-api/github-event-types?apiVersion=2022-11-28
  - https://docs.github.com/en/subscriptions-and-notifications/concepts/about-notifications
  - https://docs.github.com/en/search-github/searching-on-github/searching-issues-and-pull-requests
- GitLab：issues、merge_requests、notes、pipelines、events、merge_request_approvals、todos、REST pagination、access token scopes、gitlab.com rate limits、self-managed rate limits、webhooks developer guide：
  - https://docs.gitlab.com/api/issues/
  - https://docs.gitlab.com/api/merge_requests/
  - https://docs.gitlab.com/api/notes/
  - https://docs.gitlab.com/api/pipelines/
  - https://docs.gitlab.com/api/events/
  - https://docs.gitlab.com/api/merge_request_approvals/
  - https://docs.gitlab.com/api/todos/
  - https://docs.gitlab.com/api/rest/ （分页）
  - https://docs.gitlab.com/security/tokens/access_token_scopes/
  - https://docs.gitlab.com/user/gitlab_com/rate_limits/
  - https://docs.gitlab.com/administration/settings/user_and_ip_rate_limits/
  - https://docs.gitlab.com/development/webhooks/index.md
- Gitea：1.22 Swagger（`https://raw.githubusercontent.com/go-gitea/gitea/v1.22.0/templates/swagger/v1_json.tmpl`，经 https://docs.gitea.com/api/1.22/ 发布）、API Usage、config cheat sheet、OAuth2 provider（token scopes）、源码：
  - https://docs.gitea.com/1.22/development/api-usage/
  - https://docs.gitea.com/1.22/administration/config-cheat-sheet
  - https://docs.gitea.com/1.22/development/oauth2-provider/
  - https://github.com/go-gitea/gitea/blob/v1.22.0/models/activities/notification_list.go （通知接收者：watchers/participants）
  - https://github.com/go-gitea/gitea/blob/v1.22.0/modules/setting/api.go （分页默认值 30/50）
- 本仓库：`lib/forge/*-events.js`、`lib/core/ticket-logic.js`、`lib/core/router.js`、`docs/research/stage3-git-platforms.md`。

> 更新（2026-12-24，issue #123）：已关闭的 Issue 与已合并/已关闭的 PR 属于终态，不再进入 `tracked`，也不再请求其 reviews / approvals / checks / statuses；各工作区现在并行轮询（同一工作区不重叠）。见 ADR 0005 §7–§8。
