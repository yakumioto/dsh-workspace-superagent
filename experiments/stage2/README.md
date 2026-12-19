# 阶段 2 集成验证（独立审查与异常）

隔离 `DSH_HOME=/tmp/sa2-dsh`，真实插件 + mock LLM + 假 `gh` CLI + 本地 HTTP 发送签名 GitHub webhook。
不触碰线上 `~/.dsh` 与 `dsh.mioto.me` 服务。

## 准备

```bash
rm -rf /tmp/sa2-work && mkdir -p /tmp/sa2-work/repo /tmp/sa2-work/bin
cd /tmp/sa2-work/repo && git init -q -b main && git config user.email t@e.invalid && git config user.name t
printf 'root rules\n' > README.md
printf '# AGENTS\nTRUSTED BASE RULES MARKER\n' > AGENTS.md
git add . && git commit -qm init
git init -q --bare /tmp/sa2-work/origin.git && git remote add origin /tmp/sa2-work/origin.git && git push -q -u origin main
cp experiments/stage2/fake-gh.cjs /tmp/sa2-work/bin/gh && chmod +x /tmp/sa2-work/bin/gh

rm -rf /tmp/sa2-dsh && mkdir -p /tmp/sa2-dsh/profiles/web
cat > /tmp/sa2-dsh/profiles/web/package.json <<'J'
{"name":"dsh-profile-web","private":true,"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base","@deepseek-ai/dsh-web-app"]}},"dependencies":{}}
J
cp experiments/stage2/sa-mock.mjs /tmp/sa2-dsh/
cp experiments/stage2/sa.patch.yml /tmp/sa2-dsh/
```

## 运行主场景

```bash
cd /tmp/sa2-dsh && SA2_WEBHOOK_SECRET=sa2-secret DSH_WORKSPACE_SUPERAGENT_DEBUG_LOG=/tmp/sa2-dsh/debug.log \
  PATH=/tmp/sa2-work/bin:$PATH DSH_HOME=/tmp/sa2-dsh timeout 240 \
  dsh --profile web --patch /tmp/sa2-dsh/sa.patch.yml --host 127.0.0.1 --port 0 --no-open
```

结果在 `/tmp/sa2-dsh/result.json`，状态在 `/tmp/sa2-dsh/storages/workspace_superagent.json`。

## 崩溃恢复场景

```bash
rm -rf /tmp/sa2-dsh/storages /tmp/sa2-dsh/sessions
cp experiments/stage2/sa-crash.mjs /tmp/sa2-dsh/
SA2_PHASE=crash ... dsh --profile web --patch /tmp/sa2-dsh/sa-crash.patch.yml --host 127.0.0.1 --port 0 --no-open   # 进程在 Run 中被 SIGKILL
SA2_PHASE=recover ... dsh --profile web --patch /tmp/sa2-dsh/sa-crash.patch.yml --host 127.0.0.1 --port 0 --no-open
```

## 判据（最近一次运行）

| 检查 | 实际 |
|---|---|
| 外部 PR 只读审查 | 外部 PR #10 opened → 1 个 `purpose=review` Run，`succeeded`；27 个工具、不含 `bash`/`write`；模型请求含主分支 `AGENTS.md` 标记、不含 PR 的 `AGENTS.md` 标记；评论由 `superagent_comment` 发出；PR worktree 无 `hacked.txt`，HEAD 等于待审提交 |
| 重放/过时 | 同 delivery 重放 `duplicate:true`；旧提交 CI 失败 `admit:false`（external-pr），不产生新 Run |
| 内部 PR 归并 | Issue #20 Run → PR #11 Ticket `source.kind=run`，与 `issue|20` 互相 link；`pr|11` 与 `issue|20` 独立；PR 正文 `Fixes #20` 只建上下文链接 |
| 并发与排队 | `maxConcurrency=2` 下 3 个 Issue Run 依次执行，观测到峰值 2 个同时 `running` |
| 失败上限 | `retryLimit=2`，Issue #30 两次 `failed` 后 Ticket `needs_human`（`waitReason: retry limit reached after 2 failed runs`） |
| 目录回收 | PR #11 合并后 `agent/issue-20` worktree `reclaimed`（`delivered and clean`，无 --force）；未合并分支与审查 PR 未合并的目录保留 `retained` |
| 重启恢复 | 被 SIGKILL 时 `running` 的 Run 在重启后为 `interrupted`，Ticket `needs_human`；重启后待投递 IM 消息被 Main 重放（`imRequests=2`，第二次仅文本回复不重复发消息）；新 Issue 仍正常开新 Run |

## 未覆盖

- 真实 GitHub API 与外部 PR 评论往返（使用假 gh）；真实钉钉网关（阶段 0 已验）
- 创建 PR 回执丢失的在线路径（单测覆盖 intent 匹配与 provenance-unknown 挂起）
- 多实例并发
