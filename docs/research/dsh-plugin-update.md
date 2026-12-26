# 重新安装 / 更新 DSH 插件时为何报 `ambiguous-install`

日期：2026-12-20（Asia/Shanghai）。环境：本机 `@deepseek-ai/dsh 0.3.0-rc.1`，同时解包对比了 npm 上的 `0.3.0-rc.4`（两版逻辑相同）。
`$PKG` = `/home/mioto/.npm-global/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai`，
`$PM` = `$PKG/dsh-plugin-manager`，`$UI` = `$PKG/dsh-client-ui-plugin-manager`。

## 现象

issue #16：在已安装本插件的机器上，于 DSH 插件页再次用 GitHub 地址
（`https://github.com/yakumioto/dsh-workspace-superagent`）安装，报
「无法从依赖变更中确定安装了哪一个包」（`ambiguous-install`）。
用户的意图是更新插件，不是重装。

## 根因（DSH 侧）

1. 错误文案映射：`$UI/src/client/locales.ts:288`
   `reasonAmbiguousInstall: '无法从依赖变更中确定安装了哪一个包'`。
2. `installBundle`（`$PM/src/index.ts:1048`）用 profile 的 `dependencies` 在 pnpm 前后的
   差异确定装了哪个包（`:1152-1160`）：

   ```ts
   const after = readProfileManifest('dsh', this.profile.dir).dependencies ?? {}
   const installed = Object.keys(after).filter(name => before[name] !== after[name])
   if (installed.length === 0) {
     const local = specPackageName(spec, after, this.profile.dir)
     if (local !== undefined && Object.hasOwn(after, local)) installed.push(local)
   }
   const target = installed[0]
   if (installed.length !== 1 || target === undefined) throw new ManagementFailure('ambiguous-install')
   ```

3. `specPackageName`（`:268-274`）只把提交的 spec 与保存的依赖逐字比较（仅额外认 SSH
   与 tarball 的等价写法），不归一化 GitHub 的多种写法。本插件的 profile 保存的是
   `"@local/dsh-workspace-superagent": "github:yakumioto/dsh-workspace-superagent"`，
   而用户在页面填的是 `https://github.com/...`，两者不相等。
4. pnpm 会把 URL 写回成保存的 `github:` 短形式，因此按 URL 再装一次时 manifest 不变、
   差异为空；回退的 `specPackageName` 也认不出 URL，于是 `installed.length === 0`，
   抛 `ambiguous-install`。
5. 同 spec 再装一次（用 `github:...` 短形式）在 HMR profile 上会先在
   `:1057-1063` 被判为 `already-installed`（DSH 升级指南
   `docs/upgrade-guide/v0.2.1-alpha.2/plugin-install-over-installed/guide.zh.md`
   已写：要安装已安装包的其他版本，先 `removeBundle(name)` 再 `installBundle(spec)`）。

实测（pnpm 11.22.0，隔离目录 `/tmp` 下的空 profile）：

| 操作 | package.json 的依赖 | pnpm-lock 指向的 commit |
|---|---|---|
| 初始（保存 `github:` 短形式，lock 为旧提交） | 不变 | 旧提交 `bd521dc` |
| `pnpm add https://github.com/yakumioto/dsh-workspace-superagent` | 归一化为 `github:` 短形式 | 未因此变化 |
| `pnpm add github:yakumioto/dsh-workspace-superagent` | 不变（字节相同） | 重新解析到最新 `e7d9de8` |
| `dsh plugin --profile web update @local/dsh-workspace-superagent` | 不变 | 重新解析到最新 `e7d9de8` |
| `dsh plugin --profile web add github:yakumioto/dsh-workspace-superagent`（lock 陈旧时） | 不变 | 重新解析到最新 `e7d9de8` |
| `dsh plugin --profile web remove ...` 再 `add github:...` | 删除后恢复同一 spec | 重新解析到最新 `e7d9de8` |

表中的第 2、3 行在 DSH 的 `installBundle` 里分别是 issue 报错的路径：第 2 行保存的是
`github:` 短形式，`specPackageName(URL)` 认不出，pnpm 又把 URL 写回短形式，diff 为空，
回退也认不出 → `ambiguous-install`；第 3 行与保存值逐字相同，HMR 下在 pnpm 之前就判
`already-installed`（虽然单独跑 pnpm 时它确实会重解析 lock）。第 4–6 行能真正解析到新提交。

## 为什么插件页的「更新」帮不上忙

`updateBundle`（`$PM/src/index.ts:796`）只接受两类已装副本：registry 包，或
**固定到完整 commit** 的 Git 副本（`updateRefusal` 的 `pinnedGitOrigin`，`:185-205`）。
本插件保存的是浮动的 `github:owner/repo`，所以 `listBundles` 不会给出 `update` 字段，
插件页没有可点的更新按钮。

## 可行的更新方式（本仓库采用为文档）

1. DSH 插件管理器：对 `@local/dsh-workspace-superagent` 先 `remove_bundle`，再
   `install_bundle` 同一 spec（安装来源是 URL 时也可以填原 URL，pnpm 会归一化）。
2. CLI（GitHub 安装）：
   `dsh plugin --profile <profile> update @local/dsh-workspace-superagent`，
   或 `dsh plugin --profile <profile> add github:yakumioto/dsh-workspace-superagent`。
   之后按返回结果重启或重载。
3. 本地 `link:` 安装：直接更新源码目录，下一次 profile recomposition 时生效
   （`$PKG/dsh-hmr/README.md`：linked 包文件在磁盘上变化后，下一次
   recomposition 替换模块）；路径变了才需要 remove+install。

## 未在 DSH 核心侧修复

DSH 的 `ambiguous-install` 判断在 DSH 插件管理器自身（`installBundle` /
`specPackageName`），本仓库无法修改；dshmarket 对此有私有兜底（在更新前把 profile 的
依赖临时钉到已装 commit，让差异恰好一项，见
`github.com/dsh-market/dsh-market@5e80c1c` 的 `src/routes.ts:5629-5660` 与
`src/profile.ts:386` 的 `declareProfileDependency`），但那是第三方市场的内部流程，
本插件不应照抄去写 profile 的 `package.json`。

## DSH Desktop 的宿主入口与自带 CLI（issue #158）

日期：2026-12-26（Asia/Shanghai）。对照源码 tag `dsh-v0.3.0-rc.5` 与 `dsh-v0.4.0-alpha.1`，
来源 `deepseek-ai/deepseek-harness`（`apps/desktop/cli/dsh.cmd`、`apps/desktop-host/src/cli.ts`、
`apps/desktop/src/host-process.ts`、`apps/desktop/src/node-environment.ts`），以及 issue #158
在 Windows 11 + DSH Desktop 0.3.0-rc.5 上的实测。

- Desktop 的插件宿主进程由 Electron 以 Node 模式启动，`process.argv[1]` 是
  `...\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\index.js`
  （`host-process.ts` 拼出的 `entry`）。它不匹配 `lib/update.js` 原有的
  `bin.js`/`bin`/`dsh` 入口正则，于是回退到 `cmd.exe /d /s /c dsh`，而 Desktop 不会把
  `dsh` 放进 PATH，报 `'dsh' is not recognized`。
- 安装包自带 CLI 的 Windows launcher 是 `resources\runtime\cli\bin\dsh.cmd`，它设置
  `ELECTRON_RUN_AS_NODE=1` 后运行
  `"%~dp0..\..\..\..\DeepSeek Harness.exe" --expose-internals "%~dp0..\..\..\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js" %*`
  （macOS/Linux 的 `bin/dsh` 同理）。
- `dsh-desktop-host/lib/cli.js` 调用 `runCli({ manageDesktopProfile: true, packageManager: ... })`，
  是 Desktop 保留 profile 的授权管理入口（普通 npm `dsh` 对 `--profile desktop` 报
  `profile "desktop" is managed exclusively by the Electron application`），并带内置 pnpm。
- 因此 `defaultDshCommand()` 识别 desktop-host 入口后返回
  `[process.execPath, '--expose-internals', <同目录>/cli.js]`，并在 Electron 宿主下为子进程
  设置 `ELECTRON_RUN_AS_NODE=1`。`--expose-internals` 与 Desktop launcher 一致（HMR 等内部
  模块需要，见 `dsh-hmr/src/index.ts:311`）。
- 未在真实 Windows Desktop 上执行升级命令；结论基于源码与单元测试。issue 提到的
  `DSH_NODE_EXECUTABLE` 探测与配置项逃生口未采用：宿主入口识别已直接命中该场景。
