# 阶段 3 · Git 平台接入调研（GitHub / GitLab / Gitea）

日期：2026-12-19 · 版本：DSH 0.3.0-rc.1、Gitea 1.22.6（本地 Docker 实测）、GitLab 17.10 文档口径

本文记录阶段 3（三平台兼容性验收）实现三平台 ForgePort 与 webhook 归一化时核对的事实。GitHub 沿用阶段 1/2 的实现（`docs/research/dsh-host-capabilities.md`、`github-events.js`）。

## 1. Gitea（本地 1.22.6 实测）

本地 `docker run gitea/gitea:1.22`（sqlite、端口 3303，`GITEA__webhook__ALLOWED_HOST_LIST=*` 才允许回调本机地址），通过 1.22.6 的 Webhook 与 REST API 抓取真实负载：

### 1.1 Webhook 请求头

| 头 | 值 |
|---|---|
| `X-Gitea-Event` | 归一化事件组：`issues`、`pull_request`、`issue_comment`、`pull_request_rejected`、`pull_request_comment` 等 |
| `X-Gitea-Event-Type` | 精确类型：`users` 组下用 `issue_label`、`issue_comment`；PR 组下 `pull_request`、`pull_request_sync`、`pull_request_review_rejected`、`pull_request_review_comment` 等 |
| `X-Gitea-Delivery` | 唯一投递 ID（UUID），另有 `X-Gogs-*`、`X-GitHub-*` 兼容头（含 `X-GitHub-Event`、`X-GitHub-Delivery`） |
| `X-Gitea-Signature` | 原始请求体的 HMAC-SHA256 十六进制（无前缀） |
| `X-Hub-Signature-256` | 同一个值带 `sha256=` 前缀；`X-Hub-Signature` 为 SHA-1 |

### 1.2 事件负载（实测字段）

| 事件 | action | 关键字段 |
|---|---|---|
| issues opened | `opened` | `number`、`issue.{number,title,body,state,labels[],updated_at}`、`repository.full_name`、`sender.login` |
| issue_label | `label_updated` | 同上；`issue.labels` 为对象数组（`name`） |
| issue_comment | `created` | `issue.number`、`issue.pull_request`（PR 时非空）、`is_pull`、`comment.{id,body,user}`（`user` 是字符串 login 或对象）、无 head SHA |
| pull_request opened | `opened` | `number`、`pull_request.{number,title,state,merged,head.{ref,sha},base.ref,updated_at,labels[],mergeable}` |
| pull_request_sync | `synchronized` | 同上；`head.sha` 为新提交 |
| pull_request closed | `closed` | `pull_request.merged`（true=合并）、`merged_by`（字符串 login） |
| pull_request_review_* | `reviewed` | `pull_request` + `review.{type,content}`（无 reviewer 登录名、无 review 时间）；`type` 区分 approved / rejected / review_comment；`X-Gitea-Event` 为 `pull_request_review_*`（被拒为 `pull_request_rejected`） |

### 1.3 CI / 状态

- Gitea 1.22 的 webhook 事件列表没有 `status` / `commit_status`（`PATCH hook events=["status"]` 返回空数组）；`status` 只能通过 API 查询，暂不能通过 webhook 推送。**限制**：Gitea 上 CI 失败不会自动触发修复 Run，需轮询补查（未实现）。

### 1.4 REST API（v1）

- 鉴权：`Authorization: token <token>`。
- Issue：`POST /repos/{owner}/{repo}/issues`、`GET /repos/{owner}/{repo}/issues?state=all&q=`（`q` 过滤标题/正文，本地再按标题精确过滤）。
- PR：`POST /repos/{owner}/{repo}/pulls`、`GET /repos/{owner}/{repo}/pulls?state=all`（**不**按 `head` 过滤，需本地过滤）、`GET /pulls/{n}`。
- 评论/Review：`POST /repos/{owner}/{repo}/issues/{n}/comments`、`POST /pulls/{n}/reviews`。
- 合并：`POST /repos/{owner}/{repo}/pulls/{n}/merge`，body `{ "Do": "merge", "head_commit_id": "<当前 head>" }`；PR 刚推送后 `mergeable` 异步计算，立即合并返回 405 `Please try again later`，需要重试。
- 审查提交：需要非作者且有写权限的协作者；作者自审被拒（`reject your own pull is not allowed`）。
- 审查 ref：`refs/pull/{n}/head` 可用（`git ls-remote` 实测）。
- `GET /pulls` 返回的合并状态字段为 `merged`（bool），关闭后 `merged=true` 表示合并；`updated_at` 在合并/推送时变化。

## 2. GitLab（本地 GitLab CE 17.10.0 实测 + 官方文档口径）

来源：GitLab Docs「Webhooks」（webhook headers / signing tokens）与「Webhook events」（Merge Request Hook、Issue Hook、Note Hook、Pipeline Hook），2026-12-19 抓取。

### 2.1 Webhook 请求头

| 头 | 说明 |
|---|---|
| `X-Gitlab-Event` | 事件名：`Merge Request Hook`、`Issue Hook`、`Note Hook`、`Pipeline Hook` |
| `X-Gitlab-Token` | 旧式 secret token 明文；配置后发送 |
| `webhook-id` / `Idempotency-Key` | 同一投递重试不变的消息 ID（`webhook-id` 与 `Idempotency-Key` 相同） |
| `webhook-timestamp` | Unix 秒 |
| `webhook-signature` | 配置 signing token 时的 `v1,<base64 hmac-sha256>`，多个以空格分隔；HMAC 覆盖 `{webhook-id}.{webhook-timestamp}.{body}`，key 为 base64 解码的 signing token（去掉 `whsec_` 前缀） |

### 2.2 事件负载

- Merge Request Hook：`object_attributes.{iid,title,description,state,action,source_branch,target_branch,updated_at,last_commit.id,labels[],merged_at,oldrev}`；`action` 取值 `open`、`close`、`reopen`、`update`（`update` 若带 `oldrev` 表示源分支有新提交，即 `pr_synchronized`；否则为普通编辑，忽略）；`merge` 事件为合并；`approved`/`unapproved` 为审批。对象用 `iid` 而非 `id`。
- Issue Hook：`object_attributes.{iid,title,description,state,action,updated_at,labels}`；`action` 取值 `open`、`close`、`reopen`、`update`；标签变更只在 `changes.labels` 出现时视为 `issue_labeled`。
- Note Hook：`object_attributes.{id,note,noteable_type,action,system,updated_at}`，`action=create` 且 `system=false`；`merge_request.iid` 或 `issue.iid` 定位对象；`merge_request` 中带 `source_branch`、`target_branch`、`last_commit.id`。
- Pipeline Hook：`object_attributes.{status,sha,finished_at,name,id}` + `merge_request.iid`；失败状态 `failed`/`canceled` 映射为 `pr_check_failed`。
- 项目标识：`project.path_with_namespace`；仓库地址 `web_url`。
- 合并请求 ref：`refs/merge-requests/{iid}/head`（GitLab 约定；本地未实测）。

### 2.3 REST API（v4）

- 鉴权：`PRIVATE-TOKEN: <token>`。
- 项目用 URL 编码的路径：`/projects/{urlencoded path}`。
- Issue：`POST /projects/:id/issues`（`title`、`description`，`iid` 为返回编号）；`GET /projects/:id/issues?state=all&search=`。
- MR：`POST /projects/:id/merge_requests`（`source_branch`、`target_branch`、`title`、`description`，`iid` 为返回编号）；`GET ...?state=all&source_branch=`；MR 对象字段 `sha`、`source_branch`、`target_branch`、`merged_at`、`web_url`。
- 评论：`POST /projects/:id/merge_requests/:iid/notes` 或 `/issues/:iid/notes`（返回 `id`、`web_url`）。

## 3. 实现落点

- `lib/forge/gitea.js` / `lib/forge/gitlab.js`：两个 ForgePort（REST），与 `github.js` 同一接口（createIssue / searchIssues / getIssue / createPr / findPrForBranch / viewPr / comment）。
- `lib/forge/gitea-events.js` / `lib/forge/gitlab-events.js`：webhook 验签与归一化到统一 Event。
- `lib/forge/webhooks.js`：按刻意路由（`/superagent/github`、`/superagent/gitea`、`/superagent/gitlab`）选择平台、验签、取仓库标识并归一化。
- `lib/config.js` / `lib/store/domain.js`：`workspace.forge`（github|gitlab|gitea）、`host`、`apiUrl`、`tokenRef`、`webhookSigningTokenRef`；`project.forge` 枚举。
- `lib/forge/index.js`：`createForgeRegistry` 按 forge+host+apiUrl+tokenRef+ghCommand 缓存每个项目的 ForgePort；`reviewHeadRefs` 给出各平台的 PR 头引用（GitHub/Gitea `refs/pull/<n>/head`，GitLab `refs/merge-requests/<n>/head`）。token 通过 `ctx.credentials`/环境变量解析，不进模型上下文。core 不直接 import 平台适配器。
- `lib/core/service.js`：通过 registry 取 ForgePort；`lib/core/worktrees.js` 的审查提交拉取使用 registry 给的引用。

## 4. 已知限制

- Gitea 1.22 无 CI 状态 webhook：Gitea 平台上的失败 CI 不会自动触发修复 Run（未实现轮询补查）。
- GitLab 17.10.0 已在本地 Docker 真实实例实测（项目 `root/sa4repo`、MR/Issue/Note Hook、真实 REST 调用；驱动它的 stage-3 harness 已从版本库移除，取回方式见 [ADR 0042](../adr/0042-remove-experiments.md)）。实测发现与文档口径的差异：
  - webhook 负载的 `updated_at` 是 `YYYY-MM-DD HH:MM:SS UTC` 格式（非 ISO T/Z），归一化时转成 ISO 才能参与版本比较（`gitlabVersion`）。
  - 同一秒内的多个事件（评论与关闭同 `updated_at`）版本相同：同版本事件仍须更新票据状态（`isSameVersion`），否则关闭被丢弃。
  - MR 推送后 `detailed_merge_status` 异步计算，立即合并返回 422「Branch cannot be merged」，需要等 `mergeable`。
  - 本地地址 webhook 需要在 application settings 打开 `allow_local_requests_from_web_hooks_and_services`。
  - 含 `Closes #n` 的 MR 合并时 GitLab 自动关闭关联 Issue，并由真实 Issue close Hook 送达。
- Gitea webhook 的 `review` 对象不含 reviewer 登录名和提交时间：审查事件的 actor 取 `sender.login`，version 取 PR 的 `updated_at`。
- Gitea 的 `issue_comment` 负载不含 PR head SHA，评论事件不更新 head。
