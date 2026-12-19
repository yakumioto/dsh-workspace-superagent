# dsh-session-superagent 展示形式调研（供 dsh-workspace-superagent 借鉴）

> 日期：2026-12-19。只读调研。源码：`/home/mioto/workspace/me/dsh-session-superagent`（v2.0.128，
> 通过 `~/.local/share/dsh-bundles/dsh-session-superagent -> 仓库` 软链接安装）、
> `/home/mioto/workspace/me/dsh-workspace-superagent`（@local/dsh-workspace-superagent，0.1.0）。
> 官方包：`~/.npm-global/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/`（0.3.0-rc.1）。

## 1. dsh-session-superagent 的 UI 入口清单（client.js）

| # | slot | 注册参数 | 组件 | 用途/条件 | 证据 |
|---|------|----------|------|-----------|------|
| 1 | `main`（keyed/root） | `{ name:'main', key: GLOBAL_PANEL_ID='session-superagent' }` | `SuperagentGlobalPage` | 左侧全局中枢页（`scope:'global'`）；在 `mountGlobalEntries()` 中注册，依赖 `layout.selectPanel` 存在，可重入 | client.js:447, 5986-5990, 6136-6141 |
| 2 | `sidebar.panellist`（list/root） | `{ name:'sidebar.panellist', id:'session-superagent', order:20, label: () => tabNameLabel() }` | `SuperagentNavIcon`（16px DeepSeek 鲸鱼线稿） | 左栏全局入口行；与 main 同 id；label 是 thunk，随品牌名重读 | client.js:5995-5998, 6143-6148 |
| 3 | `sidebar.right.pane.tab`（keyed/session） | `{ name:'sidebar.right.pane.tab', key: RIGHT_TAB_ID='dsh-session-superagent/session' }` | `SuperagentSessionPage` | 右栏 tab body（`scope:'session'`） | client.js:448, 5990-5993, 6222-6226 |
| 4 | `sidebar.right.pane.tab.title`（keyed/session） | `{ name:'sidebar.right.pane.tab.title', key: RIGHT_TAB_ID }` | `SuperagentRightTabTitle`（图标+标题） | 右栏 tab 标题 | client.js:6045-6047, 6229-6232 |
| 5 | （服务，不是 slot）`ctx.sidebarRightTabs.register` | `{ id: RIGHT_TAB_ID, kind:'sessionSuperagent', priority:'builtin', title:()=>tabNameLabel(), guide:[{id,order:20,title,description,icon}] }` | — | 声明右栏 tab type + guide 卡；`hostSidebarRight.openTab(RIGHT_TAB_KIND)` 打开 | client.js:449, 485, 6187-6212 |
| 6 | `conversation.session.header.utilities`（list/session） | `{ name:…, id:'session-superagent-current', order:-6 }` | `SuperagentHeaderUtility` | 会话头部切换右栏按钮；用 `sidebarRight.view` 订阅 pressed 态，缺失 `sidebarRight` 时禁用 | client.js:454, 6000-6043, 6255-6258 |
| 7 | `conversation.composer.dock`（list/session） | `{ name:…, id:'session-superagent-orbit', order:-10 }` | `StatusOrbit` | 输入框下方的“轨道环”装饰入口；点击打开弹层 | client.js:6356-6365 |

- **没有** `settings.section`，也没有 `plugins.*` 页面（全仓 grep 无该注册，只有 CSS 类 `.dt-settings`）。
  “设置”是 **主面板内部的一个 tab**：`main` key=`session-superagent` 的页面里有 SegTabs 四个（+modular）：
  `overview / judge / trigger / settings / modular`（client.js:5873-5882），`settings` 渲染 `settings` 树（5941-5944）。
  面板内设置再以“左栏导航 + 右侧内容”的 `.dt-settings` 网格呈现（5634-5641，分区清单 5616-5627）。
- 注册全部是 `ctx.slots.inject(slotName, () => ctx.slots.register(opts, Component))`
  （声明感知的等待式注册），再套 `mountBrandEntry()` 以便品牌名变化时重挂（6120-6160）。
- `inject: ['slots']`（client.js:6050-6051）；服务（layout/sidebarRight/sidebarRightTabs/sessions）按“可能晚到”的
  可选服务检测 + `ctx.inject([...], onHostServicesReady)` 补挂（6268-6315）。

## 2. 主面板与侧栏入口的布局/交互（可复制模式）

1. 在 `apply(ctx)` 里同时注册两处，**同一个 id**：
   ```js
   const PANEL_ID = 'workspace-superagent' // 需为 MainPanelId
   ctx.slots.inject('main', () => ctx.slots.register(
     { name: 'main', key: PANEL_ID }, GlobalPage))
   ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
     { name: 'sidebar.panellist', id: PANEL_ID, order: 20, label: () => t('nav') }, NavIcon))
   ```
   证据：client.js:6136-6148；契约：`main` 为 keyed/root，无 owner props（`dsh-client-ui-layout/src/client/index.ts:77`），
   `SidebarRoot` 渲染 `renderSlot('main', {})` 按 `activePanelId` 派发 entryKey（`AppFrame.tsx:59-62`）；
   `sidebar.panellist` 是 root-scoped list（`dsh-client-ui-sidebar/src/client/contract/slots.ts:53`），行组件收到
   `size`、`active`（`SidebarPanelIconOwnerProps`，同文件 116-121）；label 可字符串或 thunk，按 locale 重读
   （`ui-slots/src/client/index.ts:803-806`；sidebar 读取 id/order/label，见 `ui-sidebar/src/client/index.ts:58-66`）。
2. 从侧栏打开：宿主自己处理点击 → `selectPanel(id)`（`SidebarRoot.tsx:83`，调用 `usePanelInfo` 的
   `activePanelId === id` 判选中）。插件**不需要**调用 open。
3. 从别处打开：`ctx.get('layout').selectPanel(PANEL_ID)`（layout README.md:36,63；session 的“完整面板”按钮
   在 client.js:5840 这么用）；**不要**自己开路由，面板内是 `useState` 的局部 tab 切换（client.js:5834-5889）。
4. 标题/图标：左侧行由 sidebar 用 panellist 的 `label` 与 `SuperagentNavIcon` 画；主面板自己的标题
   `<h1>BRAND</h1>` 由页面画（client.js:5837）。页面用 `data-scope='global'|'session'` 区分全局页与右栏
   轻量视图（同一组件 `SuperagentPage`，client.js:3902-3906, 5834；右栏用 CSS 隐藏 toolbar/tabs 等，
   PORTED_CSS 862 附近）。
5. 右栏：注册 type + 两个 keyed slot（`sidebar.right.pane.tab` / `...title`，key=definition.id），
   再用 `ctx.sidebarRight.openTab(kind)` 打开（client.js:485）。契约见 sidebar-right README.md:85-86；
   `sidebar.right.pane.tab` 是 session-scoped keyed（`ui-sidebar-right/src/client/index.ts:249-250`），
   props 经 `useTabInfo()` 取 `{sidebar, panel, tab}`，sessionId 由框架按 session scope 注入
   （`ui-slots/src/client/index.ts:652-676`）。

## 3. 它的“设置”区域：数据源与交互

- 数据源：HTTP fetch 到同源路由，`BASE='/session-superagent'`（client.js:718），`discoverBase()` 探测
  `/session-superagent/rN` 取最新实例（725-752），`call(path, options)` 统一 fetch、JSON、304/ETag、
  `/state` 带 `sessionId` / `?sessionId=` 分作用域（750-818）。服务端路由：
  `/session-superagent/state`（lib/index.js:5384）、`/credentials`（6195）、`/gates`（6338）、
  `/draft`（5881）、`/watch`（5942）、`/update`（6449）、`/goal`（6540）等。
- 交互模式：**受控表单 + 显式保存**，点保存才 `POST`（例如 `/credentials` 在 client.js:4513-4560，
  `/gates` 3492，`/goal` 4564）；有“dirty 判据”（如 credentialsDirty 4509），保存后“回读 /state”
  确认（`run(..., { requireReload: true })`），并用 draftVersion/seq ref 防旧响应覆盖新输入
  （4150-4160 附近、4541-4556）。重命名/草稿切换有未保存确认对话框（5921-5937）。
- 分组：`.dt-settings` 两列网格（左 `dt-settings-nav` + 右 `dt-settings-body`），分区
  `source/creds/gate/update/diagnose/goal/glossary`，由 `SETTINGS_SECTIONS` + 子序列取内容
  （client.js:5616-5641）。注意：React 会剥掉 `key`，所以按顺序取而不是按 key 查（5631-5633 的注释是踩坑记录）。
- 是否用官方 primitives：**try/catch 可选 require** `@deepseek-ai/dsh-client-ui-primitives`
  （client.js:383, 427，逐组件独立探测 Button/Input/Switch/SegmentedTabs/Tag/Tooltip/Modal/Toast…），
  缺失时回退自写 `Btn/Input/SegTabs/...`；样式是手写 CSS（`PORTED_CSS` 字符串 847-862），只用
  `--dsw-alias-*` token（主题跟随），**没有**接入 `ctx.locale`（文案硬编码中文，仅 modular 模块按服务端
  `locale` 取文案 1860）；`inject` 只有 `slots`。结论：它是“自写控件 + token + 可选官方原语”，非纯官方组件。

## 4. 官方 slot 契约（核对结果）

- `main`：`{ kind:'keyed'; scope:'root' }`，root-scoped，**无 owner props**；`selectPanel(id)` 查 `main`
  注册表，缺 key 抛错；`conversation` 为保留 key（layout `src/client/index.ts:77`，README.md:36）。
  渲染 `renderSlot('main', {}, { entryKey: panelId ?? 'conversation' })`，无 Session 绑定（AppFrame.tsx:59-62）。
- `sidebar.panellist`：`{ kind:'list'; scope:'root'; owner: SidebarPanelIconOwnerProps }`（`size, active`）
  （sidebar `contract/slots.ts:53,116-121`；README.md:42）；同 id 对应 `main` 的 key，选中态由 sidebar 画。
- `sidebar.right.pane.tab` / `.title`：`{ kind:'keyed'; scope:'session' }`，通过 `useTabInfo()` 取
  `{ sidebar, panel, tab }`（`sidebar-right/README.md:86`；`src/client/index.ts:249-250`）；type 声明
  `ctx.sidebarRightTabs.register({ id, kind, patterns?, priority?, canOpen?, title, guide?, keepMounted? })`，
  打开 `ctx.sidebarRight.openTab(kind)`（README.md:85,95）；Session 绑定，布局存 localStorage（README.md:99-104）。
- `conversation.session.header.utilities`：`{ kind:'list'; scope:'session'; owner: ConversationHeaderActionOwnerProps }`
  （owner props 为空标记；组件收标准 session props 的 `sessionId`）（conversation `contract/slots.ts:260-263,435-438`）。
- `conversation.composer.dock`：`{ kind:'list'; scope:'session' }`（同文件 319），在输入卡片下方、composer 内，
  浮层必须 portal 到 body（同文件 312-318 / conversation README.md:129）。
- `settings.section`：`{ kind:'list'; scope:'root'; owner: SettingsSectionOwnerProps = { close: () => void } }`
  （settings `contract/slots.ts:80,172`；注册 options 为 `id/order/label(可 thunk)/locale`）。Settings 页列所有
  entry，Plugin Manager 也会在插件 bundle 行渲染（plugin-manager README.md:106）；可选 `settings.section.icon`
  按同 id 匹配（settings `src/.../slots.ts:88`，README.md:47）。

## 5. 对 dsh-workspace-superagent 的取舍与建议

现状：`client.js` 只有 `settings.section`（id `workspace-superagent`, order 30, label thunk, locale NS，
client.js:686-694），页面内：运行状态、webhook 路径、workspaces 表单；数据经 `ctx.connection.rpc.call('/workspace-superagent-admin', …)`
（client.js:398-402，`describe`/`save`，带 `revision` 乐观锁 462-470），dirty 对比（444），sticky `.wsa-savebar`
（226-228, 663-668），自写 `.wsa-*` CSS + `ctx.locale.register` 中英词典（676），`inject:['slots','locale','connection']`（697）。

- **保留 `settings.section`**：它是官方设置导航/Plugin Manager 的正式入口，无需改动；`workspace-superagent`
  的配置以“设置”身份出现最合适（契约证据见 §4）。不要删。
- **建议增加左栏 `main` + `sidebar.panellist` 入口（id 与 main 同 key）**：把“配置/状态页”提升为一个可随时打开的
  全局面板（轮询状态、webhook 路径、workspaces 列表与快速增删改），比只在设置弹层里更可发现。参照 §2 的
  可复制模式；**不要**把现有设置页整体迁走（保留 settings.section 复用同一页面组件，按 scope 微调）。
- **不建议**：
  - `sidebar.right.pane.tab`：那是 per-session 绑定（`scope:'session'`），workspace 级配置不属于某个会话；
    要做会话级洞察才加，且需额外实现 type 注册 + guide + title 三处（§4）。
  - `conversation.composer.dock`：纯装饰/会话内快捷提示，和配置页无关，不要照搬 orbit。
  - `conversation.session.header.utilities`：会话级入口，除非要做“本会话的 workspace superagent 状态”按钮。
- **页面形态**：照它用 `.dt-settings` 式左导航 + 内容分区（可借 `dt-*` 类名/`--dsw-alias-*` token），
  无需引入新 CSS 体系；它已证明自写控件 + token 能跟随主题，但若要用官方控件可 `require('@deepseek-ai/dsh-client-ui-primitives')`
  并降级——注意该包在 shared baseline，`dsh.client.external` 无需声明（`dsh-client-modules/README.md:63`）。
- **locale**：session-superagent 只 `inject:['slots']`，文案硬编码；`workspace-superagent` 已有 `locale`，
  继续用 `label: () => t('nav')` 与 `locale: NS`（已是正确做法，client.js:686-693）。

## 6. 安装 / manifest / HMR

- `dsh.client` 声明：session-superagent `package.json:133-142`（`platform:'web'`, `inject:['@deepseek-ai/dsh-client-ui-conversation']`）；
  workspace-superagent `package.json:27-39`（`inject:[dsh-client-ui-settings, dsh-client-ui-plugin-manager, dsh-client-connection, dsh-client-locale]`）。
  `dsh.client.inject` 是**包级依赖边**（保证 provider 工厂先到并参与组合），不是 Cordis 服务 inject
  （`dsh-client-modules/src/client/manifest.ts:101-104`；README.md:63）；Cordis 服务注入仍写在 `client.js`
  返回对象的 `inject`（session: 6051；workspace: 697）。新增 `main`/`sidebar.panellist` 注册**不强制**把
  `dsh-client-ui-layout`/`dsh-client-ui-sidebar` 写进 `dsh.client.inject`（session-superagent 也没写，靠
  `ctx.slots.inject` 等声明；若要更早装配可用它们补边）。这些 UI 包在 web-app 已装配：
  `dsh-web-app/cordis.patch.yml` 列出 `ui-layout`(300)、`ui-sidebar`(337)、`ui-sidebar-right`(341)、
  `ui-settings`(383)、`ui-plugin-manager`(404)、`ui-primitives`(316)，且 `dsh-web-app/package.json:96-137` 依赖它们。
- 激活/生效：client bundle 由 host 扫描 `dsh.client` 生成，编辑 `client.js` 后由 `dsh-client-hmr`
  以 500ms 轮询 stat（`mtime/ctime/size` 计算 rev，`dsh-client-modules/src/index.ts:248,1041-1044`）
  自动触发重建→浏览器换 fiber（`dsh-client-hmr/README.md:30-47`，`pollIntervalMs` 默认 500 见 README 表 42）。
  因此**不需要** `plugin_manager set_plugin`（已启用插件改文件即可，HMR 自动 reload）；若是新启用/改
  `package.json` manifest，才走 plugin_manager 或重启对应 profile。
- 本机 web profile 已把两者列为 bundle：`~/.dsh/profiles/web/package.json` 的 `bundles` 含
  `dsh-session-superagent` 与 `@local/dsh-workspace-superagent`。

## 证据索引（关键文件）
- session-superagent：`client.js`（447-454 常量；5834-5993 页面/入口组件；6050-6270 注册；6356-6365 dock；
  5616-5650/5834-5944 设置 tab；718-818 fetch；383/427 primitives），`lib/index.js`（5384 state 等路由），`package.json:133-142`。
- workspace-superagent：`client.js`（397-470 rpc/load/save；663-668 savebar；676-696 apply/注册；14-30 zh），
  `package.json:27-39`。
- 官方：`dsh-client-ui-layout/README.md:36,63` + `src/client/index.ts:77` + `src/client/AppFrame.tsx:59-62`；
  `dsh-client-ui-sidebar/README.md:42` + `src/client/contract/slots.ts:53,116-121` + `src/client/SidebarRoot.tsx:83`；
  `dsh-client-ui-sidebar-right/README.md:85-86,99` + `src/client/index.ts:249-250`；
  `dsh-client-ui-conversation/src/client/contract/slots.ts:260-263,312-319,435-438`；
  `dsh-client-ui-settings/README.md:45-47` + `src/client/contract/slots.ts:80,88,172`；
  `dsh-client-ui-plugin-manager/README.md:106`；
  `dsh-client-modules/README.md:63` + `src/client/manifest.ts:101-104,247`；
  `dsh-client-hmr/README.md:30-47`；`dsh-web-app/cordis.patch.yml:300,316,337,341,383,404`、`package.json:96-137`。
