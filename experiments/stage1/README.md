# 阶段 1 单平台跑通集成验证（阶段 1 · 钉钉消息 → Session → Issue → Run → Session → GitHub PR → Review → 修复 → 人工合并）

在隔离 `DSH_HOME=/tmp/sa1-dsh` 里，用真实插件 + mock LLM + 假 `gh` CLI + 本地 HTTP 模拟 GitHub webhook，跑完整链路。
不触碰线上 `~/.dsh` 与 `dsh.mioto.me` 服务。

## 准备

```bash
# 1. 测试仓库（主目录 + 本地裸 origin）
rm -rf /tmp/sa1-work && mkdir -p /tmp/sa1-work/repo
cd /tmp/sa1-work/repo && git init -q -b main && git config user.email t@e.invalid && git config user.name t
echo base > README.md && git add . && git commit -qm init
git init -q --bare /tmp/sa1-work/origin.git && git remote add origin /tmp/sa1-work/origin.git && git push -q -u origin main
# 2. 假 gh（shell 用 node，文件名 gh 可执行）
mkdir -p /tmp/sa1-work/bin && cp experiments/stage1/fake-gh.cjs /tmp/sa1-work/bin/gh && chmod +x /tmp/sa1-work/bin/gh
# 3. 隔离 profile 与 overlay
mkdir -p /tmp/sa1-dsh/profiles/web
cat > /tmp/sa1-dsh/profiles/web/package.json <<'J'
{"name":"dsh-profile-web","private":true,"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base","@deepseek-ai/dsh-web-app"]}},"dependencies":{}}
J
cp experiments/stage1/sa-mock.mjs /tmp/sa1-dsh/
cp experiments/stage1/sa.patch.yml /tmp/sa1-dsh/
```

## 运行

```bash
cd /tmp/sa1-dsh && DSH_WORKSPACE_SUPERAGENT_DEBUG_LOG=/tmp/sa1-dsh/debug.log \
  SA_WEBHOOK_SECRET=sa-test-secret PATH=/tmp/sa1-work/bin:$PATH \
  DSH_HOME=/tmp/sa1-dsh timeout 120 \
  dsh --profile web --patch /tmp/sa1-dsh/sa.patch.yml --host 127.0.0.1 --port 0 --no-open
```

harness 自动：注入一条钉钉单聊（由该消息的 Session 建 Issue）→ 发送 `issues/labeled` webhook 触发 Run → Worker 建 worktree、提交、`superagent_push`、`superagent_create_pr` → 发送 `pull_request_review`（changes_requested）→ 新 Run 在原分支修复 → 发送 `pull_request/closed merged`。结果在 `/tmp/sa1-dsh/result.json` 与 `/tmp/sa1-dsh/storages/workspace_superagent.json`。

## 判据（最近一次运行）

| 检查 | 实际 |
|---|---|
| IM 建单 | 处理 IM 消息的 Session 调 `superagent_create_issue`，假 gh 的 issues 多 1 条（`#1 缓存读取异常`） |
| 不回退目录、不同 Session | 3 个 Session：IM 消息 + Run1 + Run2，三个不同 id；两个 Run 的 Session 都在 `/tmp/sa1-work/repo/.worktrees/issue-1`（同一 worktree，同分支 `agent/issue-1`） |
| 权限（历史记录，早于 2026-12-20 完全访问变更） | Run 的 Session 请求的工具表 38 个（含 `bash`）；IM 消息的 Session 请求 35 个且不含 `bash`/`write`/`edit` |
| guard | Worker 的 `bash git push origin agent/issue-1` 被 `tools/pre-execute` deny，日志有 `guard denied bash ... git-push`；`superagent_push` 成功 |
| PR 归并 | 只有一张 PR Ticket（`...|o/r|pr|1`），`source.kind='run'`，Issue Ticket `links` 关联 PR Ticket |
| Run 结果 | 两个 Run 都 `succeeded`，report 摘要正确（`toolCalls: 5` / `4`） |
| Review 触发新一轮 | `pr_review_submitted` → 在 `pr|1` 上新建 Run，沿用 `agent/issue-1` 分支、worktree 不变 |
| 人工合并 | `pr_merged` 事件后 PR Ticket `state=closed, externalState=merged` |
| 目录回收（阶段 2 起） | PR 人工合并后，交付且干净的 `agent/issue-1` worktree 被 `reclaimed`（阶段 1 时期为 `retained`，不自动清理） |

## 未覆盖

- 真实钉钉网关（阶段 0 已单独验证）；本轮 IM 入站用 `svc.inbound` 注入
- 真实 GitHub API（用假 `gh`）；真实 webhook 签名之外的 GitHub 侧字段
- 外部 PR 审查、事件重放/乱序、重启恢复（阶段 2，见 `experiments/stage2/`）
