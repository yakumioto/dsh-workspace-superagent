# DSH Workspace SuperAgent

简体中文 · [English](README.en.md)

[![DSH 插件](https://img.shields.io/badge/DSH-Plugin-4D6BFE)](https://github.com/deepseek-ai/DeepSeek-Harness) [![npm 版本](https://img.shields.io/npm/v/@yakumioto/dsh-workspace-superagent)](https://www.npmjs.com/package/@yakumioto/dsh-workspace-superagent) [![npm 月下载量](https://img.shields.io/npm/dm/@yakumioto/dsh-workspace-superagent)](https://www.npmjs.com/package/@yakumioto/dsh-workspace-superagent) [![CI](https://github.com/yakumioto/dsh-workspace-superagent/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/yakumioto/dsh-workspace-superagent/actions/workflows/ci.yml) [![MIT 许可证](https://img.shields.io/npm/l/@yakumioto/dsh-workspace-superagent)](https://github.com/yakumioto/dsh-workspace-superagent/blob/main/LICENSE)

**微信或钉钉里报个 bug，AI 改好后把 PR 链接发回原聊天。**

Workspace SuperAgent 是 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/DeepSeek-Harness) 插件。AI 负责改代码、跑测试、提交改动（PR）。**合入主干分支始终由你决定。**

## 从 npm 安装

使用 DSH 的 `web` 配置时，运行以下命令。

```sh
dsh plugin --profile web add @yakumioto/dsh-workspace-superagent
```

npm 上的发布包已经包含构建产物 `lib/`，安装时不需要自己编译。从本地检出（`link:`、`file:`，或 `plugin_manager install_bundle({ target: "/path/to/checkout" })`）或 GitHub 源码安装时加载的是源码，需要先在检出目录里执行：

```sh
npm ci && npm run build
```

仓库不再提交 `lib/`；少了这一步，插件没有可加载的入口。

这条命令同时产出浏览器部分：`scripts/build.mjs` 用 esbuild 把 `src/client/` 打包成 `lib/client.js`（`exports["./client"]`），仓库不提交 `client.js`。`npm test` 通过 `pretest`（`node scripts/build.mjs --client`）先重建这份产物，因此测试跑在真实产物上；只改浏览器部分时也可以用同一条命令只重建它。

改代码时按 `npm ci` → `npm run build` → `npm run check` 的顺序：`check` 依次跑类型检查、构建、版本检查、单元测试与 lint，任何一项失败都会停下。构建产物的位置与这一步的必要性见[测试与检查](docs/guide.md#测试与检查)。

[接入微信和 GitHub，试跑第一个任务](#第一次试用)

## 从一句话到一份 PR

> 编辑个人资料时，我连点了两次「保存」，结果收到了两条成功提醒。帮我改一下，保存期间只允许点一次。

把这条消息发给项目的机器人，就可以先去忙别的。

1. **记录需求。** 机器人在项目里创建一条任务（Issue），把链接发给你。符合你设置的规则后，AI 就会开始处理。
2. **提交改动。** AI 在单独的项目副本里修改代码、运行测试，再提交一份改动供你查看。
3. **通知你检查。** 等自动检查通过、没有合并冲突、版本也符合项目要求后，机器人会在原来的聊天里通知你。

看完发现还漏了一种情况？直接在这份改动下留下评审意见。

> 如果保存失败了，记得让按钮恢复可点击，不然用户没法重试。

AI 会把后续修改补到原来的 PR 里。你可以对照前后的变化，满意了再合并。

## 还可以怎么用？

- **多件事分开做。** 修保存按钮的同时，也可以让 AI 给搜索页加筛选条件。每个任务有自己的工作目录，改动分开看。
- **大任务可以拆开做。** 一个任务要改的地方太多时，AI 会把它拆成多个子任务（Epic）：子任务按依赖关系并行推进，每个子任务的改动先由 AI 评审，通过后合入同一条集成分支，最后合成一份 PR 交给你合并。
- **跟进后续变化。** 如果自动检查没通过，或其他人先合并了代码，插件会安排 AI 尝试修复或同步最新代码，再跑检查。
- **可以跳过聊天这一步。** 直接在 GitHub、GitLab、Gitea 或 Gitee 上新建任务也可以，不必接入聊天机器人。

## 第一次试用

建议先用一个只有你自己能操作的测试项目。下面以微信和 GitHub 为例。

在 DSH 里打开项目，确认能用 Git 提交和推送代码，并用 GitHub 命令行工具登录（`gh auth login`）。保持 DSH 运行，插件才能收到手机发来的消息。

1. **选项目。** 在 DSH 侧边栏打开「工作区 SuperAgent」→「工作区」→「添加工作区」。选中项目目录，填写 GitHub 仓库名，例如 `你的用户名/项目名`。试用时建议关闭「允许在 IM 中确认发布」。
2. **连微信。** 勾选「绑定 IM 机器人」，选择微信，给机器人起一个 ID（如 `my-bot`），点「扫码绑定微信」，按提示确认并保存配置。微信目前只支持文字私聊。
3. **完成授权。** 给机器人私发一句「你好」。把收到的一次性授权码填回该工作区的「授权」区域，10 分钟内点「添加授权」。
4. **试一个小任务。** 授权后再发「请在 README 末尾加一句『欢迎在 Issues 里反馈问题』，只改这一处。」打开 GitHub 的 Issues 看任务，再去 Pull requests 看具体改动。

> 准备接入公开项目？先在配置里设置「允许的身份」和「触发标签」，限制谁能让 AI 开始工作、哪些任务会触发它。两项都留空时，任何人新建的任务都可能触发 AI。

## 了解更多

[钉钉和其他平台的配置](docs/guide.md#配置) · [更新插件](docs/guide.md#更新) · [完整使用手册](docs/guide.md) · [反馈问题](https://github.com/yakumioto/dsh-workspace-superagent/issues) · [参与贡献](docs/guide.md#贡献方式) · [MIT 许可](LICENSE)
