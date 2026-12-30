# TypeScript 构建链调研（Node 类型剥离 / tsc / esbuild / npm 生命周期）

日期：2026-12-30（Asia/Shanghai）· 环境：Node v24.22.3、npm 11.19.1、`typescript@7.1.2`、`esbuild@0.28.2`、`oxlint@1.98.0`

epic #205 只登记设计与决策、不写代码，实际改造由子 Issue #206–#211 串行落地。这份调研在动手前把
epic 里每条「已确定的决策」在真实环境里验证一遍，结论写进 ADR 0031。实验都在 `/tmp` 下的临时工程里做，
**未提交任何实验脚本**；下面给出可复现的命令，需要重做时照抄即可。

## 0. 结论

| 决策 | 结论 |
|---|---|
| 工具链 Node + tsc + esbuild，不引入 Bun | 成立。Node 24.22 可直接跑 `.ts`，测试不需要打包器 |
| Host 用 tsc 输出 `lib/`，Client 用 esbuild 打单文件 | 成立。双 tsconfig 的 include 切分能让 `src/client` 完全不进 tsc emit |
| esbuild 产物仍是 `__ModuleLoader__.load({ id, factory(require) })` | 成立，但**必须**用 banner/footer 把 loader 调用包在产物外面（见 §5），否则 external 的 `require` 会落到浏览器没有的顶层作用域 |
| 产物不入库、`prepare` 时构建、`files` 带 `lib` | 成立，且比 epic 写的更省事：`prepare` 在 `npm pack` / `npm install <dir>` / `npm link` / 根目录 `install` 与 `ci` 全都会跑（见 §6）。但 `prepare` 执行时源码目录**未必装过 devDependencies**，CI 里必须先 `npm ci` |
| `strict` + `nodenext` + `rewriteRelativeImportExtensions` + `erasableSyntaxOnly` + `verbatimModuleSyntax` | 成立，且 `erasableSyntaxOnly` 恰好挡住 Node 跑不了的语法（`enum`、参数属性） |
| 测试「逐步迁移到 `.ts`」 | 成立，但**只能 `.ts`**：Node 直接拒绝 `.tsx`（`ERR_UNKNOWN_FILE_EXTENSION`） |

epic 没有写到、但 #206 立刻会撞上的四处缺口：

1. **`@types/node` 是必需 devDependency**，否则 `node:test`/`node:assert` 在 typecheck 里报 `TS2591`；`src/client` 还需要 `@types/react`、`@types/react-dom`（否则 `TS2307`）。
2. **`typescript` 的版本要显式钉住**。registry 的 `latest` 已经是 `7.1.2`（原生实现），epic 只写了「5.9+」。7.1.2 支持并实际执行了下面全部设置与 host emit，因此建议钉 `7.1.2` 线；若后续某个设置或 emit 细节回退，改用 5.9 线属于修改 ADR 的决策，不要在 #206 里当绕行处理。
3. **`dsh-compat` job 没有 `npm ci`**（`.github/workflows/ci.yml` 只 checkout + setup-node + 全局装 DSH）。一旦 `prepare` 变成 `npm run build`，该 job 的 `dsh plugin add file:$src` 会以 `npm error code 127` 失败（见 §6）。
4. **`lint` 不能直接改成 `src scripts tests`**：`tests/` 到 #211 才存在，而 oxlint 在多路径调用里**静默**丢掉不存在的路径（exit 0、无警告），37 个既有 `test/*.test.mjs` 会悄悄不再被 lint（见 §7）。

## 1. 仓库基线（实测，与 epic 描述一致）

| 指标 | 实测 |
|---|---|
| `lib/**/*.js` + `client.js` 总行数 | 16,799（`cat lib/**/*.js lib/*.js client.js \| wc -l`） |
| `lib/` 文件数 | 51 |
| 最臃肿文件 | `lib/core/service.js` 2,159、`client.js` 2,157、`lib/core/release.js` 1,215、`lib/admin.js` 955、`lib/core/runner.js` 924、`lib/core/worktrees.js` 817、`lib/update.js` 715、`lib/core/router.js` 623 |
| 测试 | `test/*.test.mjs` 37 个文件，18,523 行 |
| `experiments/` | 61 个文件，420K |

## 2. Node 直接跑 TypeScript

- `process.features.typescript` 返回 `'strip'`（Node 24.22.3）。
- `node --test 'tests/**/*.test.ts'` 直接跑源文件，用例通过，**stderr 无 ExperimentalWarning**（CI 日志不会被警告淹没）。
- 源文件里的 import 必须带 `.ts` 扩展名（`import { apply } from '../src/index.ts'`），这与 `rewriteRelativeImportExtensions` 正好互补：源码写 `.ts`，emit 出来变 `.js`。
- **`.tsx` 不能被 Node 加载**：

  ```
  TypeError [ERR_UNKNOWN_FILE_EXTENSION]: Unknown file extension ".tsx" for …/jsx-probe.test.tsx
  ```

  所以测试只用 `.ts`；需要 JSX 的用例改成测组件里抽出的纯函数，或对打包产物做测试。

## 3. tsc：设置逐条验证

`tsc --version` → `Version 7.1.2`。下列设置在 7.1.2 上全部接受且行为符合预期：

| 设置 | 验证方式与结果 |
|---|---|
| `strict` | 编译通过；把 `unknown` 当具体类型用会报错 |
| `module`/`moduleResolution: nodenext` | 接受，ESM 解析按 `.ts` 源码走 |
| `rewriteRelativeImportExtensions` | `import { normalize } from './config.ts'` 在 `lib/index.js` 里变成 `from './config.js'` |
| `erasableSyntaxOnly` | `export enum Mode {…}` 与 `constructor(private readonly v: string)` 双双 `error TS1294: This syntax is not allowed when 'erasableSyntaxOnly' is enabled.` |
| `verbatimModuleSyntax` | 接受；`import type` 保持纯类型导入，不被 emit 成运行时 import |
| `jsx: react-jsx` + `jsxImportSource: react` | 接受（`src/client/**/*.tsx` 参与 typecheck） |
| `noEmit`（`tsconfig.json`） | 全量 typecheck，不产出文件 |
| `outDir: lib` + `rootDir: src`（`tsconfig.build.json`） | 只 emit 了 `include` 里的 host 文件：`lib/index.js`、`lib/config.js`、`lib/host/util.js`；`src/client` 未产出 |

两个 tsconfig 的切法（已验证可行）：`tsconfig.build.json` 用 **include 白名单**而不是 `exclude: src/client`
——`"include": ["src/index.ts", "src/host/**/*.ts"]` 比排除法更稳，新增目录时不会意外把 client 拖进 emit。

白名单的代价要记住：只有被这几个入口**引用到**的 host 模块才进入 program、才有产物。运行时才出现的模块
（懒加载、按配置 require）不会自动 emit。因此 #206 的验收判据应写成「`lib/**/*.js` 的文件集合等于改写前的
51 个文件」，而不是只看 `npm run build` 是否成功。

两条必须补的 devDependency：

- 缺 `@types/node` 时，类型检查报 `TS2591: Cannot find name 'node:test'. Do you need to install type definitions for node?`；
- 缺 React 类型时，`src/client/**/*.tsx` 报 `TS2307: Cannot find module 'react' or its corresponding type declarations.`

## 4. 宿主包自带类型声明（不需要 ambient shim）

装有 DSH 0.4.0-rc.1 的机器上：

| 包 | 版本 | 类型入口 |
|---|---|---|
| `@deepseek-ai/dsh-client-ui-primitives` | 0.4.0-rc.1 | `exports["."].types = ./lib/types/client/index.d.ts`（`./client` 子路径也有 types） |
| `@deepseek-ai/dsh-client-connection` | 0.4.0-rc.1 | `./lib/types/client/index.d.ts` |
| `@deepseek-ai/schemastery` | 3.21.0 | `./lib/types/index.d.ts` |

也就是说 `#207` 的 Config schema 与 `#210` 的 primitives 用法都有官方 `.d.ts` 可用，只要把对应包装成
**devDependency**（运行期仍由宿主提供，不是运行时依赖）。这同时意味着 CI 的 `dsh-compat` 矩阵里那三个
DSH 版本的类型面可能不同，`#210` 的类型不应依赖只有 0.4.0-rc.1 才有的导出。

## 5. esbuild：保持 `__ModuleLoader__` 形状

浏览器半场是「CJS 工厂 + loader」：`window.__ModuleLoader__.load({ id, factory(require) })`，`factory` 用
传入的 `require` 拿 `react` 与 `@deepseek-ai/dsh-client-*`。对会被拆成独立模块的 TSX 入口（#210 起），
esbuild 会把 external 留成顶层 `require(...)` 调用，而浏览器顶层没有 `require`，所以**不能**直接打包
这样的源码。

可行写法是把 loader 调用当 banner/footer 包在 bundle body 外面（`scripts/build.mjs` 的 client 段）。注意
入口在 #206 阶段仍是 `src/client/index.js`（那时还没拆成 `.tsx`），#210 才切成 `src/client/index.tsx`，
所以入口应写成脚本里的一个具名常量，由 #210 改一处而不是重写脚本：

> #206 的 `src/client/index.js` 仍自带 `window.__ModuleLoader__.load({ id, factory(require) { … } })`，
> 因此直接 `bundle` 成 `format: 'cjs'` 即可，不能再套一层 banner/footer（会注册两次，外层 factory 导出
> 空对象）。esbuild 会把该 factory 的参数 `require` 改名为 `require2`，`scripts/build.mjs` 会校验并还原。

```js
await build({
  entryPoints: ['src/client/index.tsx'],
  bundle: true, format: 'cjs', platform: 'browser', target: 'es2022',
  jsx: 'automatic', jsxImportSource: 'react',
  external: ['react', 'react/jsx-runtime', 'react-dom', '@deepseek-ai/dsh-client-*'],
  outfile: 'lib/client.js',
  banner: { js: "window.__ModuleLoader__.load({\n  id: '@yakumioto/dsh-workspace-superagent',\n  factory(require) {\n    const module = { exports: {} }, exports = module.exports;" },
  footer: { js: "    return module.exports;\n  },\n})" },
})
```

banner 里那两行 `module`/`exports` 垫片不是装饰：esbuild 的 CJS 产物会写 `module.exports = __toCommonJS(...)`，
垫片让 footer 的 `return module.exports` 不依赖 esbuild 生成的具体标识符名字。

验证（用一个模拟的 `window.__ModuleLoader__` + 假 `react`/primitives 装载产物）：

- `load()` 收到 `id === '@yakumioto/dsh-workspace-superagent'`；
- `factory(fakeRequire)` 返回模块导出对象，`apply` 是函数，`name`/`inject` 按源码导出；
- 产物里 `require("react")`、`require("@deepseek-ai/dsh-client-ui-primitives")` 出现在 factory 体内；
- 产物里**没有** React 实现（external 生效），`node --check lib/client.js` 语法通过。

## 6. npm 生命周期：`prepare` 到底什么时候跑（对 epic 决策 3 的修正）

epic 决策 3 把代价写成「`link:` 本地安装前要跑一次 `npm run build`」。实测 npm 11.19.1 在下列场景**都会**跑
`prepare`（临时包：`prepare` 只做一件事——建 `lib/index.js`）：

| 场景 | `prepare` 是否运行 | 结果 |
|---|---|---|
| `npm pack` | 是 | `Tarball Contents: 20B lib/index.js`，`files: ["lib"]` 带上了产物 |
| `npm install ../pkgA`（本地目录依赖） | 是 | `node_modules/pkgA/lib/index.js` 存在 |
| `npm link`（在包目录内） | 是 | `lib/` 被创建，消费端拿到的是符号链接 |
| 根目录 `npm install` | 是 | `lib/` 被创建 |
| 根目录 `npm ci` | 是 | `lib/` 被创建 |

因此本地 `link:`/`file:` 安装不需要人工先 build；真正需要写进 README 的只有两点：

1. 只 clone 没装过依赖的检出没有 `lib/`（要跑 `npm install` 或 `npm run build`）；
2. `lib/` 是产物，改完源码要 `npm run build` 才会同步，`git status` 看不见它过期。

另外 `dsh-compat` 用 `dsh plugin --profile web add "file:$src"` 安装，属于上表第二行，因此兼容性矩阵
天然跑到构建产物——**前提是该 job 先在自己的 checkout 里装好依赖**。上表里的 `prepare` 是在源码目录执行的，
npm **不会**为被安装的源码目录装它的 devDependencies。实测（npm 11.19.1）：包 C 的 `prepare` 调用自己
`devDependencies` 里的 `oxlint`，消费端 `npm i ../pkgC` 直接失败：

```
npm error code 127
npm error path /tmp/preparse-aRbG/pkgC
npm error command sh -c oxlint --version > lib-version.txt
npm error sh: 1: oxlint: not found
```

先在源码目录 `npm install` 之后，同样的安装才成功。对应结论：`dsh-compat` job 必须在 `dsh plugin add` 之前
加 `npm ci`；再加一步显式 `npm run build`，价值在于把「构建失败」和「兼容性失败」区分开（否则一个
`tsc: not found` 会被读成兼容性问题）。

## 7. oxlint

`oxlint@1.98.0` 直接 lint `.ts`/`.tsx`（7 个文件、96 条规则，正常报出未使用声明），所以 `#206` 只需把
`lint` 脚本的路径从 `lib client.js test` 改成 `src scripts test` 即可，不需要为 TS 换 linter。

路径列表里的 `tests` 要等 #211 建好目录再加：**只给一个不存在的路径**时 oxlint 会报
`No files found to lint` 并 exit 1，但**混在多个路径里**时它静默忽略（`oxlint src tests-not-yet` →
`Finished … on 7 files`、exit 0、无任何提示）。`#206` 若照着 ADR 写成 `src scripts tests`，37 个既有测试文件
会在无人察觉的情况下不再被 lint。

## 8. 对各子 Issue 的具体影响

| Issue | 本次调研带来的调整 |
|---|---|
| #206 | devDependencies 补 `@types/node`（必需）、`@types/react`/`@types/react-dom`（`@deepseek-ai/schemastery` 与 `oxlint` 已是 devDependency，不要重复加）；`typescript` 钉 `7.1.2`（epic 只写 5.9+，代价见 ADR 决策 5）；`tsconfig.build.json` 用 include 白名单，验收时比对 emit 集合 = 51 个文件；`scripts/build.mjs` 的 client 段用 §5 的 banner/footer 模板、入口写成具名常量；`lint` 改为 `src scripts test`；`files` 去掉已失效的 `client.js` 条目；`dsh-compat` job 在 `dsh plugin add` 前加 `npm ci` 与 `npm run build` |
| #207 | 只 typecheck 时就需要 `@deepseek-ai/schemastery` 的 `.d.ts`（devDependency，版本与 `peerDependencies` 同范围） |
| #208 | 无（类型面由宿主包提供，无 ambient shim） |
| #209 | 无 |
| #210 | 类型来自宿主包自带 `.d.ts`，但不要用只有 0.4.0-rc.1 才有的导出（矩阵里还有 0.3.0-rc.1）；把 §5 的入口常量从 `src/client/index.js` 切成 `src/client/index.tsx`；打包模板见 §5 |
| #211 | 测试文件只能是 `.ts`（`.tsx` 无法被 `node --test` 加载），`npm test` 在此之前保持 `node --test test/*.test.mjs` 不动；建好 `tests/` 后 `lint` 路径再加 `tests`；ADR 编号：现有 `0010` 与 `0030` 各重复两次，本 epic 的构建链 ADR 已占用 `0031`，重复项校正时应从 `0032` 起 |

## 9. 复现

```bash
D=$(mktemp -d) && cd "$D"
npm i -D typescript@7.1.2 esbuild@0.28.2 oxlint@1.98.0
# 用 §3 的 tsconfig.json / tsconfig.build.json + 一个 src/index.ts、src/host/util.ts、src/config.ts
node --test 'tests/**/*.test.ts'        # §2
npx tsc -p tsconfig.json                # §3 typecheck
npx tsc -p tsconfig.build.json          # §3 host emit（只看 lib/ 下产出的文件集合）
node scripts/build.mjs                  # §5 client bundle
node --check lib/client.js              # §5 产物语法
# §6：另建一个带 prepare 的最小包，分别 pack / install / link / ci；
#     再建一个 prepare 依赖自身 devDependencies 的包，在**未装依赖**时 npm i <dir> 应失败（code 127）
# §7：oxlint src tests-not-yet   # 混合路径下不存在的路径被静默跳过（exit 0）
```
