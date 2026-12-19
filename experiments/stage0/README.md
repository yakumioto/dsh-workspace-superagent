# 阶段 0 宿主实验（E1–E4）复现

在隔离的 DSH_HOME 里用 overlay 插件驱动 E1–E4，不触碰正式 `~/.dsh`。

```bash
# 1. 准备隔离环境（与本次实验一致）
#    /tmp/e0-dsh/profiles/web = @deepseek-ai/dsh-base + @deepseek-ai/dsh-web-app
#    /tmp/e0-work/main  (git, branch main) + worktrees wt-a(e1-a), wt-b(e1-b)
#    AGENTS.md 含 "# AGENTS E1 MARKER"，same.txt 为 "base"
# 2. 每次重跑前重置 worktree
git -C /tmp/e0-work/wt-a checkout -- . && rm -f /tmp/e0-work/wt-a/e2-w1.txt /tmp/e0-work/wt-a/e2-continue.txt /tmp/e0-work/wt-a/e0-ask.txt /tmp/e0-work/wt-a/e3-restrict.txt /tmp/e0-work/wt-a/e0-pend.txt
git -C /tmp/e0-work/wt-b checkout -- . && rm -f /tmp/e0-work/wt-b/e2-w1.txt /tmp/e0-work/wt-b/e2-continue.txt /tmp/e0-work/wt-b/e0-ask.txt /tmp/e0-work/wt-b/e3-restrict.txt /tmp/e0-work/wt-b/e0-pend.txt
# 3. 运行
DSH_HOME=/tmp/e0-dsh dsh --profile web \
  --patch "$(pwd)/experiments/stage0/stage0.patch.yml" \
  --host 127.0.0.1 --port 0 --no-open
# 4. 读结果
cat /tmp/e0-dsh/stage0-result.json
```

- `stage0.patch.yml` 里的 `name` 是绝对路径 `file:///tmp/e0-dsh/stage0.mjs`；换目录运行时把 `stage0.mjs` 复制到 `/tmp/e0-dsh/` 或改 patch。
- 插件内注册 mock `LlmAdapter`（provider `e0mock`），按用户消息里的 `E0PLAN:{...}` 发出工具调用，不依赖真实模型。
- 报告与结论：`docs/research/stage0-host-experiments.md`；最后一次运行的精简结果：`results.json`。

## DingTalk SDK 离线 probe

`/tmp/e0-dsh/imtest` 里 `npm install dingtalk-stream@2.1.6-beta.1` 后运行：

```bash
cd /tmp/e0-dsh/imtest && cp <repo>/experiments/stage0/dingtalk-sdk-probe.mjs . && node dingtalk-sdk-probe.mjs
```

它只驱动 `DWClient.onDownStream()` 合成 CALLBACK / EVENT 帧，不连平台、不需要凭据；输出存档在同目录 `dingtalk-sdk-probe.out`。

## 适配器契约原型 probe

`experiments/stage0/adapter-probe.mjs` 用真实 SDK 的假 socket + 本地 HTTP 端点验证「ACK 先于业务处理 / 帧 `headers.messageId` 去重 / replyTarget 发送 / 过期回退」。运行方式同上面的 SDK probe（在 `/tmp/e0-dsh/imtest` 下 `node adapter-probe.mjs`），输出存档在 `adapter-probe.out`。

## 凭据被拒的 connect 行为 probe

`connect-fail-probe.mjs` 用假凭据调用真实网关端点，观察 `DWClient.connect()` 不抛错而是静默留在 `connected=false`（输出存档 `connect-fail-probe.out`）。该 probe 会访问 `https://api.dingtalk.com` 与 `https://oapi.dingtalk.com`，需要出网。

## 本地假网关 WebSocket 全链路 probe

`fake-gateway-probe.mjs` 起一个本地 `ws` 服务器冒充 Stream 网关、桩掉 `getEndpoint()`，让真实 `DWClient` 走 WebSocket 连接 + CALLBACK + 显式 ACK 全链路（不访问平台，无需凭据）。依赖 `/tmp/e0-dsh/imtest/node_modules` 里的 `dingtalk-stream` 与 `ws`。

## 重启 / 恢复 / 持久化 probe

`restart-probe.mjs`、`resume-probe.mjs`、`resolve-probe.mjs`、`resume-tools-probe.mjs`、`archive-probe.mjs`、`storage-probe.mjs` 各自是一次独立的 `DSH_HOME=/tmp/e0-dsh dsh --profile web --patch <probe.patch.yml> --host 127.0.0.1 --port 0 --no-open` 启动，通过环境变量传 session id；结果存档在 `probe-out/`（`restart-result.json`、`resume-result.json`、`resolve-result.json`、`resume-tools-{passthrough,composed}.json`、`archive-result-{archive,check}.json`、`storage-result-{write,read}.json`）。对应的 `.patch.yml` 形如：

```yaml
- insert:
    - id: e0-restart-probe
      name: "file:///tmp/e0-dsh/restart-probe.mjs"
```

（运行前把脚本复制到 `/tmp/e0-dsh/`，patch 文件放同目录；`E0_RESTART_IDS`/`E0_RESUME_ID`/`E0_RESUME_MODE`/`E0_ARCHIVE_PHASE`/`E0_STORAGE_PHASE` 为对应开关。）

## E4 真实钉钉 Stream 验证（已通过，2026-12-19）

凭据放 `/tmp/e0-dsh/dingtalk.json`（权限 600，内容 `{"clientId":"...","clientSecret":"..."}`，不进仓库；凭据与结果已脱敏，归档见 `probe-out/dingtalk-live-result.json`），运行：

```bash
cd /tmp/e0-dsh && node dingtalk-live-probe.mjs
```

它会真实 `DWClient.connect()` 到钉钉 Stream 网关，收到机器人消息后立刻 `socketCallBackResponse(headers.messageId,'OK')`，再异步用 payload 的 `sessionWebhook` 回一条文本；结果写入 `/tmp/e0-dsh/dingtalk-live-result.json`（不含凭据）。判据：`connected=true`、`gotRealMessage=true`、`replySentAndWebhookAnswered=true`。若 `connect()` 没有进入 `connected=true`，脚本按凭据错误退出（钉钉 `connect()` 不抛错，见 `connect-fail-probe`）。

实测备注：真实网关**不下发** SDK 期望的 `SYSTEM/REGISTERED` 帧（`client.registered` 恒为 `false`），但 `connected=true` 且消息可达；就绪判断请用 `connected`。本次连接约 145 s 后收到一条真实单聊消息，立即 ACK 并用 `sessionWebhook` 回文本得到 `errcode:0`。
