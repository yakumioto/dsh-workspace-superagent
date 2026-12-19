# 阶段 3 · 三平台兼容性验收

GitHub 沿用阶段 1/2 的隔离验证（`experiments/stage1`、`experiments/stage2`，mock LLM + 假 `gh` + 本地签名 webhook）。
本目录新增 GitLab 与 Gitea 的验证：同一套核心流程（Issue → 准入 → Run → Worker → 开 PR → Review 修复 → 人工合并 → 票据更新/目录回收），通过两个平台的 ForgePort 与 webhook 归一化。

平台事实与已知限制见 `docs/research/stage3-git-platforms.md`。

## Gitea（真实本地 Gitea 1.22.6）

```bash
docker run -d --name sa3-gitea -p 127.0.0.1:3303:3000 -p 127.0.0.1:2223:22 \
  -e GITEA__server__ROOT_URL=http://127.0.0.1:3303/ -e GITEA__server__HTTP_PORT=3000 \
  -e GITEA__database__DB_TYPE=sqlite3 -e GITEA__server__SSH_PORT=2223 \
  -e GITEA__server__SSH_LISTEN_PORT=2222 -e GITEA__server__DOMAIN=127.0.0.1 \
  -e GITEA__service__DISABLE_REGISTRATION=true -e GITEA__security__INSTALL_LOCK=true \
  -e GITEA__webhook__ALLOWED_HOST_LIST='*' -v /tmp/sa3-gitea/data:/data gitea/gitea:1.22
```

准备（详见 `docs/research/stage3-git-platforms.md`）：建管理员 `saadmin`（测试密码，仅存于本地容器；通过 `SA3_GITEA_ADMIN_PASSWORD` 传给 harness）与协作者 `sarev`、token、仓库 `saadmin/sa3e2e`（含 `AGENTS.md` 标记与 `ready-for-agent` 标签）、webhook 指向 `http://<LAN IP>:3312/superagent/gitea`。

```bash
cd /tmp/sa3-dsh && SA3_GITEA_HOOK_BASE=http://192.168.50.144:3312 \
  SA3_GITEA_TOKEN=... SA3_GITEA_REV_TOKEN=... SA3_GITEA_WEBHOOK_SECRET=sa3secret \
  DSH_WORKSPACE_SUPERAGENT_DEBUG_LOG=/tmp/sa3-dsh/debug.log DSH_HOME=/tmp/sa3-dsh timeout 180 \
  dsh --profile web --patch /tmp/sa3-dsh/sa.patch.yml --host 192.168.50.144 --port 3312 --no-open
```

注意：DSH web 不接受 `--host 0.0.0.0`；Gitea 容器要走宿主机 LAN IP（不是 `127.0.0.1`）才能回调到插件。`sa.patch.yml` 的 `tokenRef`/`webhookSecretRef` 通过环境变量提供。

结果在 `/tmp/sa3-dsh/result.json`。

### 最近一次运行的判据

| 检查 | 实际 |
|---|---|
| Issue 标签准入 | Gitea Issue #1 `issue_label` → `admit:true` → 1 个 work Run `succeeded`，branch `agent/issue-1` |
| Worker 开 PR | Gitea PR #2（`agent/issue-1`）由 `superagent_create_pr` 创建；PR Ticket `source.kind=run` 并与 Issue Ticket 互相 link |
| 评论 | `superagent_comment` 在 Issue 留下评论 |
| 外部 PR 只读审查 | Gitea PR #3（外部分支，PR 内改了 `AGENTS.md`）→ 1 个 `purpose=review` Run `succeeded`；请求工具不含 `bash`/`write`；请求含主分支 `AGENTS.md` 标记、不含 PR 的；评论发出；PR worktree 无 `hacked.txt` |
| Review 触发修复 | 协作者 `sarev` 对 PR #2 提交 REQUEST_CHANGES → `pr_review_submitted` → 第 2 个 work Run 在同一分支 `agent/issue-1` `succeeded` |
| 人工合并 | `Do: merge` 合并 PR #2 → PR Ticket `closed`/`merged`，Issue 关闭后 Ticket `closed` |
| 未合并关闭（AT-15） | 外部 PR #3 被 PATCH 关闭（未合并）→ PR Ticket `closed`/`externalState=closed`（与 merged 分开记录） |
| 目录回收 | `agent/issue-1` worktree `reclaimed`；外部 PR 未合并关闭后审查目录仍 `retained`（`reviewed PR is not merged`） |
| 版本 | Gitea 1.22.6；gh 2.101.0（GitHub 侧沿用阶段 1/2 假 `gh`，未连真实 GitHub API） |

## GitLab（真实本地 GitLab CE 17.10.0 实测）

```bash
docker run -d --name sa4-gitlab --hostname gitlab.local --memory=4g --shm-size=256m \
  -p 127.0.0.1:3400:3400 -p 127.0.0.1:2224:22 \
  -e GITLAB_OMNIBUS_CONFIG="external_url 'http://127.0.0.1:3400'; puma['worker_processes']=1; sidekiq['concurrency']=5; prometheus_monitoring['enable']=false;" \
  -v /tmp/sa4-gitlab/config:/etc/gitlab -v /tmp/sa4-gitlab/logs:/var/log/gitlab -v /tmp/sa4-gitlab/data:/var/opt/gitlab \
  gitlab/gitlab-ce:17.10.0-ce.0
```

准备：root PAT；用户 `sa4bot`（项目 Maintainer）、`sa4rev`/`sa4ext`（Developer）；项目 `root/sa4repo`（public、main）；标签 `ready-for-agent`；项目 webhook `http://<LAN IP>:3313/superagent/gitlab` + token；仓库提交主分支 `AGENTS.md` 标记；`PUT /api/v4/application/settings {"allow_local_requests_from_web_hooks_and_services":true}`（否则本地地址 webhook 被拒）。

```bash
cd /tmp/sa4-dsh && SA4_PROJECT=4 SA4_WEBHOOK_TOKEN=... SA4_BOT_TOKEN=... SA4_REV_TOKEN=... \
  SA4_EXT_TOKEN=... SA4_ROOT_TOKEN=... DSH_HOME=/tmp/sa4-dsh timeout 240 \
  dsh --profile web --patch /tmp/sa4-dsh/sa-gitlab-live.patch.yml --host 192.168.50.144 --port 3313 --no-open
```

结果在 `/tmp/sa4-dsh/result.json`。最近一次运行（GitLab 17.10.0）：

| 检查 | 实际 |
|---|---|
| Issue 准入 | Issue #1（现场带 `ready-for-agent` 创建）→ `issue_opened` → work Run `succeeded`，branch `agent/issue-1` |
| 真实 MR 开 PR | `superagent_create_pr` 走 GitLab REST 创建 MR !1；PR Ticket `source.kind=run`，Issue Ticket 互链 |
| 评论 | `superagent_comment` 写入 Issue note |
| Review 触发修复 | `sa4rev` 在 MR !1 发 note → 真实 Note Hook → 第 2 个 work Run 同分支 `succeeded` |
| 外部 MR 只读审查 | `sa4ext` 的 MR !2（PR 内改 `AGENTS.md`）→ review Run `succeeded`；工具无 `bash`/`write`；请求含主分支 AGENTS、不含 PR 的；评论写入；无 `hacked.txt` |
| 未合并关闭 | MR !2 close → PR Ticket `closed`/`closed`，审查目录 `retained`（`reviewed PR is not merged`） |
| 人工合并 | `sa4root` 合并 MR !1 → PR Ticket `closed`/`merged`，关联 Issue #1 由 GitLab 自动关闭后 Ticket `closed`/`closed` |
| 目录回收 | `agent/issue-1` worktree `reclaimed`（`delivered and clean`） |

`sa-gitlab.mjs` + `gitlab-stub.mjs` 的 stub 版本保留，用于不依赖 Docker 的快速回归。

## GitLab（REST v4 stub + 文档口径负载）

GitLab 没有真实实例可用（内存不足以起 GitLab CE），用 `gitlab-stub.mjs` 模拟 REST v4，webhook 负载按官方文档样例字段构造，通过真实插件的 `/superagent/gitlab` 路由与 `X-Gitlab-Token` 校验：

```bash
cd /tmp/sa3-dsh && SA3_GL_WEBHOOK_TOKEN=glsecret SA3_GL_TOKEN=glstub \
  DSH_HOME=/tmp/sa3-dsh timeout 180 dsh --profile web --patch /tmp/sa3-dsh/sa-gitlab.patch.yml \
  --host 127.0.0.1 --port 0 --no-open
```

结果在 `/tmp/sa3-dsh/gitlab-result.json`。最近一次运行：Issue Hook open（无标签，不派发）→ Issue Hook update（`changes.labels`）→ work Run `succeeded`，branch `agent/issue-1`；Merge Request Hook open → PR Ticket `source.kind=run`（来自 ForgePort/CallIntent，不是分支名）；Note Hook on MR → 修复 Run 在同分支 `succeeded`；Pipeline Hook failed（新 head）→ 第 3 个 Run `succeeded`；MR merge + Issue close Hook → Ticket `closed`/`merged`、Issue `closed`；worktree `reclaimed`。

## 已记录的限制 / 未覆盖

- GitLab 真实实例已跑通核心流程；GitLab 侧未单独跑 webhook 重放（AT-11 由共享核心单测与其他平台覆盖）。
- Gitea 1.22 无 CI 状态 webhook：Gitea 上 CI 失败不会自动触发修复 Run（无轮询补查，见调研 §1.3）。
- 所有平台都没有事件轮询补查（design §8 的「Webhook 为主 + 低频轮询补查」只实现了 webhook）；ForgePort 没有 CI/check 查询方法，Worker 无法在插件工具中取 CI 日志（需求 §7.1）。
- 真实 GitHub API（阶段 1/2 用假 `gh`）。
- 自身回声抑制：平台登录名通过 `whoami()` 解析（GitHub `gh api user`、Gitea/GitLab `/user`），评论回声另按 CallIntent 的 commentId 抑制。
