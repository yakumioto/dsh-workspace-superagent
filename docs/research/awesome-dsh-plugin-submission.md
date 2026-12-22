# 收录到 awesome-dsh-plugin 的准备

日期：2026-12-21（Asia/Shanghai）。对照来源：
<https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/main/contributing.md>
（2026-12-21 读取，仓库共 308 行）；宿主版本 DSH 0.3.0-rc.1，另核对 npm 上
0.3.0-rc.4 的 `@deepseek-ai/dsh` 依赖。

## 收录条件核对

- `package.json` 声明 `dsh.bundle.patch = ./cordis.patch.yml`，`cordis.patch.yml` 里有
  一行 `insert`（id `workspace-superagent`，name 等于包名）。
- 仓库创建于 2026-12-14，满足「至少 1 天」；有 `lib/`、`client.js`、`test/` 中的真实代码。
- GitHub topic `dsh-plugin` 已添加（`gh repo edit --add-topic dsh-plugin`）；仓库描述改为
  事实描述。
- 官方 `@deepseek-ai/*` 依赖只放在 `peerDependencies`，不再出现在 `dependencies`。
- 仓库有 MIT `LICENSE`，`package.json` 的 `license` 与 `repository` 指回本仓库。
- README 顶部有中英文一句功能描述，安装说明以 GitHub 公开安装方式为主。

## 为什么 `@deepseek-ai/schemastery` 用 `>=3.20.0-0 <4.0.0`

DSH 各版本自带的 schemastery 版本：0.2.0-rc.1 `~3.18.4`、0.2.2-rc.5 `~3.19.0`、
0.3.0-rc.1 `~3.20.0`、0.3.0-rc.4 `~3.20.1`。本插件 README 面向 0.3.0-rc.1，旧版
`^3.20.0` 会把 `3.20.0-alpha.*` 这类预发布版本排除在外；`>=3.20.0-0 <4.0.0` 在 3.20.0
元组上带预发布比较符，可匹配 `3.20.0-alpha.1`、`3.20.0`、`3.20.1` 及后续 3.x 稳定版
（node-semver 规则，见贡献指南 174–182 行）。它不匹配其他次版本的预发布（例如
`3.21.0-alpha.1`）；如果宿主改用新次版本的预发布 schemastery，需要按贡献指南再加显式
`||` 分支。

DSH 的兼容性预检只读取 `@deepseek-ai/dsh` 与 `@deepseek-ai/dsh-*` 的 peer
（DSH 0.3.0-rc.1 的 `dsh-app-boot/lib/index.js:8002`：
`if (name !== "@deepseek-ai/dsh" && !name.startsWith("@deepseek-ai/dsh-")) continue`），
因此 `@deepseek-ai/schemastery` 放进 `peerDependencies` 不会被误当作 DSH 版本范围。
`devDependencies` 保留同一范围，本地测试安装仍能解析到同一份 schemastery。

## 安装形态

> 2026-12-22 更新：插件随后已发布到 npm，npm 探测与市场安装方式见文末「2026-12-22 更新」；本节保留当日调研时的 GitHub 安装形态。

本插件不发布 npm 包，公开安装形态是直接从 GitHub 源码安装。贡献指南的站点脚本对
GitHub 条目生成的就是 `dsh plugin --profile web add github:owner/repo`
（awesome-dsh-plugin `scripts/build-site.mjs:446-447`）。

在临时 `DSH_HOME=/tmp/dsh-market-test` 的全新 profile 实测（当时 GitHub 默认分支的
v0.2.0，schemastery 还在 `dependencies`）：

```sh
DSH_HOME=/tmp/dsh-market-test dsh plugin --profile web add github:yakumioto/dsh-workspace-superagent
```

退出码 0；profile 的 `package.json` 记录
`"@local/dsh-workspace-superagent": "github:yakumioto/dsh-workspace-superagent"`，
`dsh.profile.bundles` 包含 `@local/dsh-workspace-superagent`，`node_modules` 下装好
`lib/`、`client.js`、`cordis.patch.yml`、`locale/`。`@local/...` 包名与
`private: true` 不阻止 pnpm 从 Git 安装；README 已写明市场/公开安装命令，并说明
该包名只是历史名称。

随后在另一个全新 profile（`DSH_HOME=/tmp/dsh-market-test2`）安装本分支
`github:yakumioto/dsh-workspace-superagent#agent/issue-27`（v0.2.1，schemastery 已是
`peerDependencies`），同样以退出码 0 安装成功；lockfile 记录的 peer 是
`@deepseek-ai/schemastery: '>=3.20.0-0 <4.0.0'`。

profile 的 `pnpm-workspace.yaml` 固定 `nodeLinker: hoisted`、`autoInstallPeers: false`，
所以把 schemastery 改成 peer 后 pnpm 会给出 peer 警告且不在 profile 里安装它；
DSH 的运行时解析层会把 `@deepseek-ai/schemastery` 指向宿主安装自带的副本
（`dsh-app-boot/lib/index.js:9228` 的 `collectInstallationScopePackages` 沿宿主依赖图
收集，`routeLinked` 对 peer 名走 interception）。实测在临时 profile 上运行
`DSH_HOME=/tmp/dsh-market-test2 dsh --profile web --dump-config-schema`，输出里
`workspace-superagent` 行的 `status` 为 `schema`、`configRef` 为 `#/$defs/config120`，
没有模块缺失错误（该命令因 0.3.0-rc.1 自带条目的无关 warning 返回 1）。

## 尚未做的可选项

贡献指南把 npm 发布、`assets/icon-180.png`、仓库根 `screenshots.json`、GitHub Release
预构建 tarball 都列为可选/建议项。本次没有发布 npm、没有新增图标和截图，也没有附加
tarball；后续需要时再补。提交 awesome-dsh-plugin 的条目数据（
`data/plugins/yakumioto__dsh-workspace-superagent.yml`，category `workflow`）由后续 issue
单独处理。

## 2026-12-22 更新：npm 发布与市场 npm 安装

- `@yakumioto/dsh-workspace-superagent` 已发布到 npm（0.10.0、0.11.0，latest 0.11.0），
  npm 包元数据的 `repository.url` 指回 `github.com/yakumioto/dsh-workspace-superagent`。
  本地 web profile 也已按 npm 依赖 `"^0.11.0"` 安装。
- awesome-dsh-plugin 的 `scripts/probe-npm.mjs` 会从仓库 `package.json` 读取包名，到
  npm registry 查包并核对 `repository` 指回同一仓库；成功后把包名写入 npm 映射，站点与
  dsh-market 的安装命令随之改为 `dsh plugin --profile web add <包名>`。
- 2026-12-22 抓取 `https://awesome-dsh-plugin.com/plugins.json` 时，该条目仍是
  `"npm": null`、`"install": "dsh plugin --profile web add github:yakumioto/dsh-workspace-superagent"`；
  目录 `updated` 为 2026-12-21，还没有做发布后的 npm 探测。本仓库账号对
  `awesome-dsh-plugin/awesome-dsh-plugin` 只有公开读权限，无法触发其 `workflow_dispatch`
  定向刷新，只能等待下一次 nightly 构建（02:23 UTC）重新探测。届时以公开
  `plugins.json` 中该条目 `npm` 非空、`install` 为
  `dsh plugin --profile web add @yakumioto/dsh-workspace-superagent` 为准。
