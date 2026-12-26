# DSH 插件可视化配置页调研（workspace-superagent）

调研日期 2026-12-19。安装版本 `@deepseek-ai/dsh 0.3.0-rc.1`（`node_modules/@deepseek-ai/dsh/package.json:4`）。
下文 `$DSH` = `/home/mioto/.npm-global/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai`，`$DOC` = `$DSH/dsh-agent-preset/skills/dsh-doc`。
现状：本插件是 Host-only bundle（`package.json` 无 `dsh.client`、无 `./client` 导出；`lib/index.js:20-22` inject `webServer, sessionController, …`；
`lib/index.js:92` webhook 路由 `auth:'anonymous'`；`lib/index.js:142-146` `ctx.provide('workspaceSuperagent', …)`；Config 见 `lib/config.js:45-50`）。
web profile `~/.dsh/profiles/web/package.json` 当前**未安装**本插件（`@local` 下只有 antd-mcp / aoci-code-mcp；`cordis_inspect Config.listConfigs(name=@local/dsh-workspace-superagent)` 返回 0 条），
`cordis_inspect Slots.listSubTree(settings.section)` 现有占用者：general(0)、models(10)、agent-presets(20)、skills-manager(25)、push-notify(25)、remote-connection(25)。

## 1. Host → Client RPC 端点

三条可行路径，按官方程度排序。

### 1a. Typert `@Remote`（官方推荐，需构建流水线）
- 业务服务 `extends TypertRemoteService` 并给方法加 `@Remote`，生成 `./remote` 产物后 Client 通过 `ctx.remote.<ns>.<method>()` 调用；调用返回 `RemoteResult<T>`（`{ok:true,value}` / `{ok:false,error}`），code 形如 `<domain>/<reason>`。
  `$DSH/dsh-typert-protocol/README.md:30-45`、`$DSH/dsh-api-gateway/README.md:58-62`。
- 装配侧必须显式在 `$DSH/dsh-api-remotes/src/client/index.ts` 的 value import 列表里 mount（`$DSH/dsh-api-remotes/README.md:30-34,77-78`：能力集合在构建期固定，Client 不发现 Host Service）。
- **结论**：纯 JS、无 tsdown 生成器的第三方 `@local` bundle 不适合走这条路（没有 `./remote` 生成物就无法 `$mount`）。reference 插件 workspace-settings / dsh-session-superagent 都没有用 Typert，而是用自建 HTTP 路由 + `fetch`（见 1c）。

### 1b. `ctx.connection.rpc.handle`：认证的自定义 RPC 通道（推荐的“小成本”方案）
- Host 注册：`ctx.connection.rpc.handle(channel, handler)`。`channel` 必须匹配 `/^\/[A-Za-z0-9._~-]+$/` 且不能是 `/api`；内部以 `kind:'prefix', path: channel, auth:'required'` 注册到 webServer，**自带认证**（cookie → Peer），返回异步 disposer；注册属于调用方 fiber 的 effect。
  `$DSH/dsh-client-connection/src/rpc-host.ts:99-107`（`get rpc()`）、`:189-210`（register，`:199 auth:'required'`）、`:328-331`（assertChannel）、`$DSH/dsh-client-connection/src/rpc.ts:179-186`（handle 签名）。
- handler 签名：`(endpoint: string, payload: unknown, signal: AbortSignal, peer: PeerScope) => Promise<{ok:true,value}|{ok:false,error:{code,message,details}}>`；抛错会变成 500 `handler failure`（`rpc-host.ts:286-289` 附近，`rpcFetchHandler`）。失败必须返回结构化 `{ok:false,error}`，不要 throw。
  `$DSH/dsh-client-connection/src/rpc.ts:15-47,127-135,160-167`。
- Host 侧需 `inject` 里含 `connection`（或 `ctx.inject(['connection','webServer'], …)`，参考 `$DSH/dsh-timeline/src/storage.ts:77-103`，它同时校验 `peer.principal.kind !== 'owner'` 才放行并返回 `{ok:false,error:{code:'timeline/forbidden',…}}`）。
- Client 调用：`const r = await ctx.connection.rpc.call('/superagent-admin', 'status', payload)`，返回 `ConnectionRpcResult<unknown>`，HTTP 非 2xx 会 **throw**（`transport failure … HTTP 4xx`），仅成功/业务失败走返回值。
  `$DSH/dsh-client-connection/src/rpc.ts:259-274`；实现 `$DSH/dsh-client-connection/src/client/rpc.ts:31-67`；真实调用 `$DSH/dsh-timeline/src/client/actions.ts:59-71`。Client 需 `inject` 含 `'connection'`；`ctx.connection` 由 `$DSH/dsh-client-connection/src/client/index.ts:340` provide，`inject = []`（`:78`），web-app 已装配（`$DSH/dsh-web-app/cordis.patch.yml:266`）。
- 最小示例（Host，加在 `lib/index.js` `apply` 内）：
```js
// inject 追加 'connection'（或 ctx.inject(['connection'], scope => …)）
const off = ctx.connection.rpc.handle('/workspace-superagent-admin', async (method, payload, signal, peer) => {
  if (peer.principal.kind !== 'owner') return { ok: false, error: { code: 'superagent/forbidden', message: 'owner only', details: {} } }
  if (method === 'status') return { ok: true, value: service.status() }
  if (method === 'save') {
    try { /* 校验 payload → editor.edit(...) */ return { ok: true, value: null } }
    catch (e) { return { ok: false, error: { code: 'superagent/save-failed', message: String(e?.message ?? e), details: {} } } }
  }
  return { ok: false, error: { code: 'superagent/unknown-method', message: method, details: {} } }
})
ctx.effect(() => off)
```
```js
// client.js 内 inject: ['slots','locale','connection']；apply(ctx) 中
const res = await ctx.connection.rpc.call('/workspace-superagent-admin', 'status', {})
if (res.ok) setStatus(res.value)   // 否则 res.error.message
```

### 1c. `connection.fetch.register`（精确 `/api` Fetch 路由）或裸 `webServer.register`
- `ctx.connection.fetch.register({ path: '/superagent-admin/…', methods: ['GET','POST'], requestBody: 'buffered'|'streaming', fetch: request => Promise<Response> })`：路径必须在 `/api` 之下，**仅 owner Peer** 可进（其他 principal 403），自动经过 Host/Origin 信任检查；返回异步 disposer。`$DSH/dsh-client-connection/src/rpc.ts:140-168`、`$DSH/dsh-client-connection/src/rpc-host.ts:170-187`；真实用法 `$DSH/dsh-client-file-upload/src/index.ts:79-87`。Client 端用普通 `fetch('/api/…')`（同源自动带 cookie）。
- 裸 `ctx.webServer.register({kind, path, handler|resource, auth})`：`auth` 缺省 `'required'`（认证），还可 `'anonymous'` 或 `(request)=>policy`；`anonymous` 仍过 Connection 的 Host/Origin 源检查。`$DSH/dsh-host-webserver/src/index.ts:115-125,95-108,780-787`、`$DSH/dsh-host-webserver/README.md:63-67`。
  **不要动**现有 `webhookHandler` 的 `auth:'anonymous'`（`lib/index.js:85-93`）；新增管理路由时**省略 auth 或写 `auth:'required'`** 即可：一个插件可同时注册匿名 webhook 和认证管理路由，彼此独立。
- 认证/CSRF 注意：无 CSRF token；依赖 cookie（由 `dsh-host-authentication-token` 签发）+ Connection 的源信任（`Host` 必须 loopback/绑定 IP/`trustedHosts` 之一，`Origin` 同 authority，`Sec-Fetch-Site: cross-site` 拒绝）——`$DSH/dsh-client-connection/README.md:41-49`。本机 web 用 `--trusted-host dsh.mioto.me`，所以浏览器从 `https://dsh.mioto.me` 调用认证路由可以过；跨站页面调用会被 403。`ctx.connection.rpc.handle` 的 `auth:'required'` 已替你覆盖这一点，无需再手写来源校验（dsh-session-superagent 自写的 `guardWrite` 只用于它的匿名路由，见 `dsh-session-superagent/lib/index.js:5643-5718`，不建议复制）。

## 2. Client 配置页注册

- manifest（模板 `$DOC/templates/decoration/package.json:6-20`；`$DSH/dsh-client-modules/README.md:34,63`）：`exports` 加 `"./client": "./client.js"`，`dsh.client: { platform: "web", inject: [...] }`（`inject` 只排序激活，不允许作为模块加载；`external` 是基线之外模块）；`immediately` 仅用于 stage-one 预取；文件进 `files`。
- 客户端 bundle 格式：`window.__ModuleLoader__.load({ id: '<package name>', factory(require) { const React = require('react'); return { name, inject: [...], apply(ctx) {...} } } })`（`$DOC/references/ui-plugin.md:7-13`，模板 `client.js`）。`require('react')` 来自共享模块表；`react-dom` 无基线，避免。
- 配置页 = `settings.section` 列表槽条目，注册选项 `name/id/order/label/locale/inject/children`（`$DSH/dsh-client-ui-settings/src/client/contract/slots.ts:80`、`$DSH/dsh-client-ui-slots/src/client/index.ts:815-821,881-916`；inspector 实测 registration = `id`(必填)、`order?`、`label: string|()=>string`）。官方示例（models 页首批）`$DSH/dsh-client-ui-settings-models/src/client/index.ts:143-153`：
```js
ctx.slots.inject('settings.section', () => ctx.slots.register({
  name: 'settings.section', id: 'models', order: 10, label: () => t('nav'), inject: injected,
}, ModelsSection))
```
- 本插件的精简版（assembly 的 `settings.section.view` factory 由 shell 拥有，`$DSH/dsh-client-ui-settings-general/src/client/index.ts:313-317`；条目会同时出现在 Settings 侧栏和 Plugins 页，`$DSH/dsh-client-ui-settings-general/src/client/SettingsSectionView.tsx:12-13`）：
```js
ctx.slots.inject('settings.section', () => ctx.slots.register({
  name: 'settings.section', id: 'workspace-superagent', order: 30,
  label: () => t('nav'), locale: NS, inject: () => ({ conn }),
}, Page))   // Page(props) 收到 t、owner.close；props.close() 离开页面
```
- `settings.section.icon`：可选导航图标，注册同 `id`，收到 `{size, active}`（`$DSH/dsh-client-ui-settings/README.md:47`）。
- 挂到 Plugins 页：无需额外 slot。`ctx.slots.register` 会给条目自动加 `module = 注册者 Loader entry 的 name`（`$DSH/dsh-client-ui-renderer/src/client/registry.ts:499-506,118-129`）；ui-plugin-manager 用 `ledger.sections.filter(s => s.module === pkg.name)` 把页放到对应 bundle/row 的详情页（`$DSH/dsh-client-ui-plugin-manager/src/client/PluginManagerPage.tsx:1692-1701`、README `:91-106`）。因为 bundle 包名 = entry name = `@local/dsh-workspace-superagent`，此配置页会自动出现在 Plugins → 本 bundle 的页面并带 **Configure** 入口；无行/无 bundle 匹配时只在 Settings 出现。
- `locale` 服务：`ctx.effect(() => ctx.locale.register(NS, { zh, en }), '…')`（必须 `zh`+`en` 都有），`const t = ctx.locale.bind(NS)`；槽注册带 `locale: NS` 会把 `t` 注入组件 props 且语言切换自动重渲染（`$DSH/dsh-client-locale/README.md:38-40`；实际用法 `workspace-settings/client/client.js:464-465,510-516`、`$DSH/dsh-client-ui-settings-shell/src/client/index.ts:44-52`）。占位符 `{message}` 用 `t('key', {message})`。
- 客户端插件 inject 至少 `['slots','locale','connection']`（用 `ctx.remote.settings` 时还要列 `'remote','remote.settings'`，见 `workspace-settings/client/client.js:525-526`）。
- 替代：若用 `configForms`（volatile 字段），可像官方页那样 `ctx.configForms.get(ns)` 拿 `ConfigForm`（`getSnapshot/subscribe/set/unset/mutate`，`$DSH/dsh-client-ui-settings/src/client/config-form-types.ts:8-80`），并用 `ctx.configForms.whileServed([ns], () => ctx.slots.inject(...))` 随 Host 是否暴露命名空间挂载/撤回（`$DSH/dsh-client-ui-settings/README.md:38-40`，`$DSH/dsh-client-ui-settings-shell/src/client/index.ts:50-53`）。

## 3. 读写插件自身 Config

- 官方模式（`$DOC/references/configuration.md:5-10`）：Host 内在 `apply` 返回后保存：
```js
const entry = ctx.fiber.entry
const editor = ctx.get('configEditor')
if (entry === undefined || editor === undefined) throw new Error('Configuration cannot be saved in this profile')
await editor.edit(entry, current => ({ ...current, field: value }))
```
- 实测签名（`cordis_inspect Service configEditor` = `$DSH/dsh-config-editor/src/index.ts:136-141`）：
  `edit(entry: Entry, change: (current: Record<string,unknown>, inherited: Record<string,unknown>) => Record<string,unknown>): Promise<void>`
  —— 返回 void（Load 器 reconcile 完成后 resolve），失败 **reject/throw**。`current` 是 entry 的完整 raw config，`inherited` 是下层继承层。`editRow(...)`（`:154-158`）同样签名但允许关闭/失败的行。`change` 抛错、校验失败、被更高层覆盖、插件启动失败都会 reject；schema 校验在 `replaceConfig`（`:235` 处 `fiber.resolveConfig(next)`）。
  错误情形 `$DSH/dsh-config-editor/README.md:35-37,71-77`：`edit` 要求行处于激活态（entry.fiber 存在），否则 “Configuration entry is no longer available”；命令行 overlay 覆盖会被拒绝。
- `inject` 是否需要 `configEditor`：**不需要**。官方样例用 `ctx.get('configEditor')` 可选读取（`$DSH/dsh-agent-default-model/src/index.ts:86-95`），这样没有 configEditor 的 profile 插件仍能跑；若要硬依赖则写进 `inject`。官方建议缺 editor 时报错给用户，而不是假定保存成功（`configuration.md:12`）。
- 保存后是否重启：非 `.volatile()` 字段 → Loader 正常生命周期，插件的 fiber 会重载（`apply` 重跑、内存状态重建）；`.volatile()` 字段原地更新，通过 `config.field.get()` 读取，并 emit `loader/volatile-update`（`configuration.md:12`；`$DSH/cordis-plugin-loader/src/config/entry.ts:180-205`，事件声明 `$DSH/cordis-plugin-loader/src/index.ts:34`；实际监听 `workspace-settings/lib/index.js:549-555`）。
- 何时知道状态刷新：编辑接口 resolve 即 Loader reconcile 完成；Host 端插件被重启所以 `ctx.provide('workspaceSuperagent')` 会重新创建（新 service 实例）。Client 端要刷新页面状态，需要主动查询（如 1b 的 `status` RPC）或监听 `ctx.on('connection/reset', …)`；Host 侧 `settings/document-updated` 是 settings 命名空间事件，不是本插件 Config 事件。目前 `workspaceSuperagent.status()` 是内存 service，UI 应在保存后（或页面挂载时）重取 status，并在成功后关闭/刷新。
- settings 服务替代路径：只暴露 `.volatile()` 字段，命名空间 = Loader entry id（`$DSH/dsh-settings/README.md:12,33,39`；`$DSH/dsh-settings/src/index.ts:304-334`）。Client 读 `ctx.remote.settings.describe()`（`ctx.configForms` 是共享镜像），写 `ctx.remote.settings.mutate(ns, ops, revision)`，冲突 code `SETTINGS_CONFLICT`（`workspace-settings/client/client.js:228-270`；Host 侧 `$DSH/dsh-api-settings-controller/README.md:32`）。要做：把 `lib/config.js:49` 的 `workspaces: Schema.array(...)` 改成 `.volatile()`，并在 Host 提供 `ctx.settings.configure({ auto: false }, ctx.fiber)` 的 optional inject（`$DSH/dsh-settings/README.md:39`；`$DSH/dsh-agent-default-model/src/index.ts:61`）。**注意**：本插件的 `workspaces` 驱动绑定 / 工具 / 适配器等长期状态，改 volatile 后需像 workspace-settings 那样监听 `loader/volatile-update` 重建绑定，或继续用 `configEditor.edit` 走整插件重启（更符合现有 service 模型）。
- `cordis_inspect Config.listConfigs` 只是给 agent 的一次性 schema 查看，不是 UI 路径；不过 `settings.describe()`/`configForms` 的 `schema` 字段可供 Client 渲染表单。

## 4. Client 端 RPC 与认证注意、管理接口 auth

见 §1b/§1c。要点：
- 用 `ctx.connection.rpc.call(channel, endpoint, payload, signal)`（自动走 cookie 认证的同源请求），不要自己拼 `/api` URL 或复制 cookie；错误分两类：传输/HTTP 失败 throw，业务失败走 `{ok:false,error:{code,message,details}}`（`$DSH/dsh-api-gateway/README.md:62`）。
- `ctx.webServer.register` 的 `auth` 是 `WebAuthenticationRule = 'anonymous' | 'required' | 'deny' | ((req)=>policy)`（`$DSH/dsh-host-webserver/src/index.ts:95-108`），缺省 `required`。现有 webhook 路由保留 `auth:'anonymous'`（`lib/index.js:92`）；管理路由可以继续用 `ctx.webServer.register({kind:'exact', path:'/superagent/admin/...', handler})`（缺省 required）或更省事用 `ctx.connection.rpc.handle`（prefix + required + 自动 Peer 注入）。
- 来源/CSRF：Host/Origin 由 Connection 统一判定（`$DSH/dsh-client-connection/README.md:49`）；不需要再写 token；若注册的是 `anonymous` 路由，仍受 Connection 源检查保护，但无身份校验，所以**管理写接口不要用 anonymous**。

## 5. UI 组件规范与主题 token / locale

- 规则（`$DOC/references/practices.md:36`、`$DOC/references/ui-plugin.md:13`）：**不要 `require('@deepseek-ai/dsh-client-ui-primitives')`** 或加载任何 Harness Client 包作为模块；`dsh.client.inject` 只允许做激活排序。样式只用 `--dsw-alias-*`（和既有的 `--dsw-*` 语义 token）；隐藏 token 改名只会降级外观。
- 现状事实（工作区 settings 的写法能否用）：`$DSH/dsh-client-ui-primitives/package.json` 声明 `dsh.client.immediately: true`，其 client 行提供了可供别的 bundle **同步 require** 的模块（`$DSH/dsh-client-modules/README.md:63`：共享基线 = shell 的冻结模块表 + ui-react 提供的 id + `ui-slots`/`ui-primitives`/`ui-dockkit` 的 immediately 行；web-app `cordis.patch.yml:310-320` 全都有）。所以 **在 0.3.0-rc.1 下 `require('@deepseek-ai/dsh-client-ui-primitives')` 运行时仍可解析**——`workspace-settings/client/client.js:23-24` 就这样用，且其单测以 stub 方式通过。但这是官方明确不建议的私有耦合（primitive 内部实现可随时变，抛错会让整个 `slot entry crashed`），模板 `decoration/client.js` 也不这么写。**结论（2026-12-26 已更新）**：新页面不要依赖 primitives；自己写受控组件（复制 markup/CSS 行为，类名用本插件前缀，保留 accessibility：`role="switch"`+`aria-checked`、Modal 的 Escape/focus 等）。**更新（ADR 0027，2026-12-26，issue #154）**：控制面板已按设计原型改用 `require('@deepseek-ai/dsh-client-ui-primitives')` 的 `Button`/`StateDot`/`Switch`/`Tag` 与图标，`package.json` 的 `dsh.client.inject` 加入该包，`engines.dsh` 下限上调到 `>=0.3.0-rc.1`（0.2.2 线没有该包的 `./client` 客户端模块，0.2.3 是未被兼容矩阵覆盖的 alpha 线）；CI 兼容矩阵移除 0.2.2，保留 0.3.0-rc.1 / 0.3.0-rc.5 / 0.4.0-alpha.1。因此上文「不要 require primitives」的结论已被该决策取代，保留为当时的调研记录。
- 可用 token（`cordis_inspect client Theme.listTokens`，运行中实测）：`--dsw-alias-bg-base`, `--dsw-alias-bg-layer-1`, `--dsw-alias-bg-layer-2`, `--dsw-alias-bg-overlay`, `--dsw-alias-border-l1`, `--dsw-alias-border-l2`, `--dsw-alias-brand-primary`, `--dsw-alias-label-primary`, `--dsw-alias-label-secondary`, `--dsw-alias-state-error-primary`, `--dsw-alias-state-idle-primary`, `--dsw-alias-state-success-primary`, `--dsw-alias-state-warn-primary`（全部 light/dark 成对）；另 `--dsw-specific-sidebar-fill`（非 alias）。CSS 源里还有更多 alias token（定义处 `$DSH/dsh-client-ui-theme/src/styles/design-platform.css:182-446`、`base.css:32`），如 `border-l3/l4`、`label-tertiary`、`interactive-bg-hover`、`settings-card-fill/stroke`、`bg-skeleton`、`button-primary-fill/hover`、`state-business-primary`（focus ring 用），可安全使用（都是 `--dsw-alias-*`）。注意作者约定：不要在页面里写死颜色（literal colors 仅 artwork）。
- 样式注入：在 `apply` 里用 `ctx.effect` 创建 `<style data-plugin="workspace-superagent">` 追加 `document.head`，disposer 时 remove（workspace-settings `client/client.js:467-473`；模板同样）。不要 `document.body` 追加 DOM、不改 app root。
- locale API：`ctx.locale.register(ns, {zh,en})`（返回 disposer，可多次调用；必须同时给 `zh` 与 `en`，可选 ja/es/fr/de/ru/pt）、`ctx.locale.bind(ns)` → `t(key, params?)`，以及 `ctx.locale.resolveText(text)`（用于插件标题/描述等 LocalizedText）。`$DSH/dsh-client-locale/README.md:38-44,92-96`。在 `ctx.effect` 里注册，插件卸载时自动清理。对紧凑的屏幕，slot 组件通过 `locale: NS` 拿 `t` 与自动重渲染。

## 6. 验证与重载

- 无浏览器控制时（`$DOC/references/verification.md:3-5`）：
  1. 语法：`node --check lib/index.js && node --check client/client.js`（模板 `/home/mioto/workspace/me/workspace-settings/package.json` 的 `check` 脚本）。
  2. manifest：照 `workspace-settings/test/manifest.mjs` 断言 `dsh.client.platform === 'web'`、`exports['./client']`、`exports['./locale/*.json']`、`files` 含 `client.js`、client.js 里 `id: '<package name>'`。
  3. 单测：`node --test test/*.test.mjs`（本仓库 `package.json` scripts.test）；可加一个 `client` 加载测试：stub `globalThis.window.__ModuleLoader__.load` 捕获 factory，stub `document`，`new Function(readFileSync(client.js))()`，`factory(require)` 里 stub `react`/`react-dom`（见 `workspace-settings/test/client.mjs:1-40,95-100`）。Host 侧新增 handler：可对 `rpc.handle` 回调做纯函数单测（传入 fake peer `{principal:{kind:'owner'}}`）。
  4. 在线检查：`cordis_inspect client Slots.listSubTree(root='settings.section')` 看新 id 是否出现（当前列 6 个）；`cordis_inspect host Config.listConfigs` 看配置 schema。没有 slot 出现说明客户端未激活/注册失败。
  5. 视觉：按 verification 约定报告“无浏览器控制，渲染未验证”。
- 修改后重载：
  - Client 文件（`client/client.js`）由 `dsh-client-hmr` 的 stat 轮询（默认 500ms，`$DSH/dsh-client-hmr/src/index.ts:32,140`；web-app `cordis.patch.yml:241-242` 已装配）检测 mtime/size 变化后调用 `ctx.clientModules.rebuilt(id)` → 浏览器端替换已打开页面的插件，无需刷新页面、无需重启 Host（`$DSH/dsh-client-hmr/README.md:28-36`；注意 HMR 只换已构建产物，裸 JS 的本地 link 目录写入即生效）。
  - Host 代码（`lib/*.js`）：web profile 的 HMR `root: []`（`$DSH/dsh-base/cordis.patch.yml:28-33`），不 watch 源码；但“linked 包文件在磁盘上变了”会在下一次 **profile recomposition** 时被替换（`$DSH/dsh-hmr/README.md:49`）。触发方式：`plugin_manager set_plugin` 对行 `workspace-superagent` 传 `enabled: true`（即使已是 enabled，也会 recompose），或修改 profile patch 触发 watch。install_bundle 对已安装 spec 是 `already-installed` 且不 reload（`$DOC/references/host-plugin.md:75-77`）。无需 `systemctl restart dsh-web`（当前 `dsh-web.service` 运行中，`web --host 192.168.50.144 --trusted-host dsh.mioto.me --port 3080 --public-url https://dsh.mioto.me`，见 `systemctl --user status dsh-web`）。
  - 本插件目前**不在** web profile 的 bundle 列表里；先用 `plugin_manager install_bundle` 传 `/home/mioto/.local/share/dsh-bundles/dsh-workspace-superagent`（或按 AGENTS 约定从 `~/.local/share/dsh-bundles/` 安装）后，新 bundle 会在安装后激活，Client 若声明 `dsh.client` 会经 `dsh-client-modules` 提供并在浏览器加载（`$DSH/dsh-client-modules/README.md:12,34`）。

## 参考文件（关键路径一览）
- `$DOC/references/ui-plugin.md`、`configuration.md`、`practices.md`、`user-actions.md`、`verification.md`、`host-plugin.md`；`$DOC/templates/decoration/{package.json,client.js,cordis.patch.yml,index.js}`。
- Host RPC：`$DSH/dsh-client-connection/{README.md,src/rpc.ts,src/rpc-host.ts}`；`$DSH/dsh-timeline/src/{storage.ts,client/actions.ts}`；`$DSH/dsh-client-file-upload/src/index.ts`。
- Settings/slot：`$DSH/dsh-client-ui-settings/src/client/contract/slots.ts`；`$DSH/dsh-client-ui-settings-models/src/client/index.ts`；`$DSH/dsh-client-ui-settings-general/src/client/{index.ts,SettingsSectionView.tsx}`；`$DSH/dsh-client-ui-plugin-manager/src/client/{PluginManagerPage.tsx,config-ledger.ts}`。
- Config：`$DSH/dsh-config-editor/{README.md,src/index.ts}`；`$DSH/dsh-settings/{README.md,src/index.ts}`；`$DSH/dsh-agent-default-model/src/index.ts`。
- Theme/locale：`$DSH/dsh-client-ui-theme/src/styles/design-platform.css`；`$DSH/dsh-client-locale/README.md`。
- 真实插件：`/home/mioto/workspace/me/workspace-settings/{client/client.js,lib/index.js,test/manifest.mjs}`；`/home/mioto/.local/share/dsh-bundles/dsh-session-superagent/{lib/index.js,client.js}`。
