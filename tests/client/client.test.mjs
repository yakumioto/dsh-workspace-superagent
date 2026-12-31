import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const file = fileURLToPath(new URL('../../lib/client.js', import.meta.url))
let loaded
globalThis.window = {
  confirm: () => true,
  __ModuleLoader__: { load(def) { loaded = def } },
}
const styles = []
globalThis.document = {
  createElement: () => ({ dataset: {}, textContent: '', remove() {} }),
  head: { appendChild: node => { styles.push(node) } },
}
new Function(readFileSync(file, 'utf8'))()
assert.equal(loaded.id, '@yakumioto/dsh-workspace-superagent')

// Minimal React runtime: hooks belong to the page component (the only
// hook-using component here), and a state change re-renders from the root.
function makeReact() {
  const hooks = []
  let cursor = 0
  let dirty = false
  let pendingEffects = []

  const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))

  const React = {
    Fragment: Symbol('fragment'),
    createElement(type, props, ...children) {
      const flat = []
      const push = (child) => {
        if (Array.isArray(child)) child.forEach(push)
        else if (child !== null && child !== undefined && child !== false) flat.push(child)
      }
      children.forEach(push)
      return { type, props: { ...(props ?? {}), children: flat } }
    },
    useState(initial) {
      const i = cursor++
      if (!(i in hooks)) hooks[i] = { value: typeof initial === 'function' ? initial() : initial }
      const slot = hooks[i]
      const set = (value) => {
        const next = typeof value === 'function' ? value(slot.value) : value
        if (Object.is(next, slot.value)) return
        slot.value = next
        dirty = true
      }
      return [slot.value, set]
    },
    useRef(initial) {
      const i = cursor++
      if (!(i in hooks)) hooks[i] = { current: initial }
      return hooks[i]
    },
    useMemo(fn, deps) {
      const i = cursor++
      if (!(i in hooks) || !same(hooks[i].deps, deps)) hooks[i] = { value: fn(), deps }
      return hooks[i].value
    },
    useCallback(fn, deps) {
      return React.useMemo(() => fn, deps)
    },
    useId() {
      const i = cursor++
      if (!(i in hooks)) hooks[i] = 'h' + i
      return hooks[i]
    },
    useEffect(fn, deps) {
      const i = cursor++
      const prev = hooks[i]
      if (!prev || !same(prev.deps, deps)) pendingEffects.push({ i, fn })
      hooks[i] = { deps }
    },
  }

  function expand(node) {
    if (node === null || node === undefined || typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map(expand)
    if (typeof node.type === 'function') return expand(node.type(node.props))
    if (node.type === React.Fragment) return expand(node.props.children)
    return { ...node, props: { ...node.props, children: expand(node.props.children) } }
  }

  return {
    React,
    async render(element) {
      let tree
      for (let pass = 0; pass < 30; pass += 1) {
        cursor = 0
        dirty = false
        tree = expand(element)
        const run = pendingEffects
        pendingEffects = []
        for (const effect of run) {
          const slot = hooks[effect.i]
          if (slot.cleanup) slot.cleanup()
          slot.cleanup = effect.fn()
        }
        if (!dirty) break
        await new Promise(resolve => setTimeout(resolve, 0))
      }
      return tree
    },
  }
}

function findAll(tree, predicate, out = []) {
  if (tree === null || tree === undefined || typeof tree !== 'object') return out
  if (Array.isArray(tree)) { for (const node of tree) findAll(node, predicate, out); return out }
  if (predicate(tree)) out.push(tree)
  findAll(tree.props?.children, predicate, out)
  return out
}

const byId = (tree, id) => findAll(tree, node => node.props?.id === id)[0]
const field = (tree, workspace, name) => findAll(tree, node => typeof node.props?.id === 'string' && node.props.id.endsWith(`-w-${workspace}-${name}`))[0]
const settle = () => new Promise(resolve => setTimeout(resolve, 0))

async function switchTab(react, element, tree, tab) {
  findAll(tree, node => node.props?.role === 'tab').find(node => node.props['data-tab'] === tab).props.onClick()
  return react.render(element)
}

async function renderMainPanel(react, ctx, tab = 'overview', t = noopT) {
  const Main = ctx.slots.find('main').comp
  const element = react.React.createElement(Main, { t })
  let tree = await react.render(element)
  await settle()
  tree = await react.render(element)
  if (tab !== 'overview') tree = await switchTab(react, element, tree, tab)
  return { tree, element }
}
const textOf = (children) => Array.isArray(children) ? children.join('') : String(children ?? '')
function stringsOf(node, out = []) {
  if (typeof node === 'string') out.push(node)
  else if (node && typeof node === 'object') {
    if (Array.isArray(node)) node.forEach(child => stringsOf(child, out))
    else stringsOf(node.props?.children, out)
  }
  return out
}
const button = (tree, label) => findAll(tree, node => node.type === 'button' && stringsOf(node).join('') === label)[0]
const noopT = key => key

// Minimal stand-ins for the DSH client primitives the page renders. They
// mirror the real components' public props (Button variant/size, Switch
// checked/label, Tag tone, StateDot state, icons size) and element shapes.
function makePrimitives(React) {
  const h = React.createElement
  const Button = function Button({ variant, size, icon, children, ...rest }) {
    return h('button', { type: 'button', 'data-variant': variant ?? 'ghost', 'data-size': size ?? 'md', ...rest }, icon ?? null, children)
  }
  const StateDot = ({ state, size, className }) => h('span', { className, 'data-state-dot': state, 'data-size': size })
  const Switch = ({ checked, onChange, label, disabled, title, className, describedBy }) => h('button', {
    type: 'button', role: 'switch', 'aria-checked': checked, 'aria-label': label, 'aria-describedby': describedBy,
    title, disabled, className, onClick: () => onChange(!checked),
  })
  const Tag = ({ tone, className, children }) => h('span', { className, 'data-tone': tone ?? 'outline' }, children)
  const iconNames = [
    'IconChevronDownOutlineRegular', 'IconChevronRightOutlineRegular', 'IconFolderCloseRegular',
    'IconPlusOutlineRegular', 'IconRefreshOutlineRegular', 'IconCheckCircleOutlineRegular',
  ]
  const icons = {}
  for (const name of iconNames) icons[name] = props => h('svg', { 'data-icon': name, ...props })
  return { Button, StateDot, Switch, Tag, ...icons }
}

function makeModule(react) {
  return loaded.factory(id => {
    if (id === 'react') return react.React
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return makePrimitives(react.React)
    throw new Error(`unexpected require ${id}`)
  })
}

const EMPTY_CATALOG = { default: { provider: 'p', model: 'm' }, groups: [] }

function makeCtx(call, t = noopT, catalog = EMPTY_CATALOG) {
  const ctx = {
    registered: null,
    effect(fn) { return fn() ?? (() => {}) },
    locale: {
      dicts: [],
      register(ns, dict) { this.dicts.push({ ns, langs: Object.keys(dict), dict }); return () => {} },
      bind() { return key => t(key) },
      resolveText(text) { return typeof text === 'string' ? text : text?.en ?? text?.zh ?? '' },
    },
    slots: {
      registrations: [],
      inject(_name, cb) { return cb() },
      register(def, comp) { const entry = { def, comp }; ctx.slots.registrations.push(entry); ctx.registered = entry; return () => {} },
      find(name) { return ctx.slots.registrations.find(entry => entry.def.name === name) },
    },
    connection: { rpc: { call } },
    remote: {
      calls: 0,
      models: {
        catalog: async () => {
          ctx.remote.calls += 1
          if (typeof catalog === 'function') return catalog()
          return { ok: true, value: catalog }
        },
      },
    },
  }
  return ctx
}

test('client module declares services and registers its main panel and sidebar entry', () => {
  const react = makeReact()
  const mod = makeModule(react)
  assert.equal(mod.name, 'workspace-superagent')
  assert.deepEqual(mod.inject, ['slots', 'locale', 'connection', 'remote', 'remote.models'])

  const ctx = makeCtx(async () => ({ ok: true, value: {} }))
  mod.apply(ctx)
  assert.equal(ctx.locale.dicts[0].ns, 'workspace-superagent')
  assert.deepEqual(ctx.locale.dicts[0].langs.sort(), ['en', 'zh'])
  const main = ctx.slots.find('main')
  assert.equal(main.def.key, 'workspace-superagent')
  const panel = ctx.slots.find('sidebar.panellist')
  assert.equal(panel.def.id, 'workspace-superagent')
  assert.equal(panel.def.order, 15)
  assert.equal(typeof panel.def.label, 'function')
  assert.equal(ctx.slots.find('settings.section'), undefined)
  assert.equal(ctx.slots.find('settings.section.icon'), undefined)
  assert.equal(ctx.slots.registrations.length, 2)
  assert.ok(styles.length >= 1)
})

test('page loads config, edits it and saves a complete draft with its revision', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const calls = []
  const state = {
    config: {
      pollIntervalMs: 60000,
      workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github', triggerLabels: ['ready-for-agent'] }],
    },
    revision: 'rev-1',
    writable: true,
    options: { workspaces: [{ id: 'w1', path: '/tmp/w1' }], presets: [{ id: 'standard' }] },
    credentials: {},
    status: { ready: true, bindings: [{ workspaceId: 'w1', repository: 'o/r', workspacePath: '/tmp/w1' }], activeRuns: 0, queuedRuns: 0, bots: [] },
  }
  const ctx = makeCtx(async (channel, endpoint, payload) => {
    calls.push({ channel, endpoint, payload })
    if (endpoint === 'describe') return { ok: true, value: state }
    if (endpoint === 'save') { state.revision = 'rev-2'; return { ok: true, value: { saved: true } } }
    return { ok: false, error: { code: 'x', message: 'unknown', details: {} } }
  })
  mod.apply(ctx)
  const { tree: loaded, element } = await renderMainPanel(react, ctx, 'workspaces')
  let tree = loaded
  assert.equal(calls[0].endpoint, 'describe')
  assert.ok(field(tree, 0, 'repository'))

  // Edit an existing row.
  field(tree, 0, 'repository').props.onChange({ currentTarget: { value: 'o/r2' } })
  tree = await react.render(element)
  assert.equal(field(tree, 0, 'repository').props.value, 'o/r2')

  // Add a workspace row and fill its required fields.
  button(tree, 'workspaces.add').props.onClick()
  tree = await react.render(element)
  assert.ok(field(tree, 1, 'workspacePath'))
  field(tree, 1, 'workspacePath').props.onChange({ currentTarget: { value: '/tmp/w2' } })
  tree = await react.render(element)
  field(tree, 1, 'repository').props.onChange({ currentTarget: { value: 'o/w2' } })
  tree = await react.render(element)

  const save = button(tree, 'save.save')
  assert.equal(save.props.disabled, false)
  await save.props.onClick()
  await settle()
  tree = await react.render(element)

  const saveCall = calls.find(call => call.endpoint === 'save')
  assert.ok(saveCall)
  assert.equal(saveCall.channel, '/workspace-superagent-admin')
  assert.equal(saveCall.payload.revision, 'rev-1')
  assert.equal(saveCall.payload.config.workspaces.length, 2)
  assert.equal(saveCall.payload.config.workspaces[0].repository, 'o/r2')
  assert.equal(saveCall.payload.config.workspaces[1].workspacePath, '/tmp/w2')
  assert.equal(saveCall.payload.config.workspaces[1].repository, 'o/w2')
  assert.equal(saveCall.payload.config.pollIntervalMs, 60000)
  assert.ok(calls.filter(call => call.endpoint === 'describe').length >= 2, 're-reads after save')
  assert.ok(findAll(tree, node => node.props?.role === 'status' && textOf(node.props.children).includes('save.saved')).length > 0)
})

test('configuration page shows one Session timeout field with a 24-hour default and saves a custom value', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: { workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r' }] },
    revision: 'rev-1', writable: true, options: {}, credentials: {}, status: { ready: false },
  }
  const saves = []
  const ctx = makeCtx(async (_channel, endpoint, payload) => {
    if (endpoint === 'describe') return { ok: true, value: state }
    if (endpoint === 'save') { saves.push(payload); return { ok: true, value: { saved: true } } }
    return { ok: true, value: {} }
  })
  mod.apply(ctx)
  const { tree: loadedTree, element } = await renderMainPanel(react, ctx, 'workspaces')
  let tree = loadedTree

  const timeoutFields = findAll(tree, node => typeof node.props?.id === 'string' && /-w-0-.*timeoutMs$/i.test(node.props.id))
  assert.equal(timeoutFields.length, 1, 'exactly one Session timeout field is shown')
  const fieldNode = field(tree, 0, 'sessionTimeoutMs')
  assert.ok(fieldNode)
  assert.equal(fieldNode.props.value, '24h')
  fieldNode.props.onChange({ currentTarget: { value: '7200000' } })
  tree = await react.render(element)
  await button(tree, 'save.save').props.onClick()
  await settle()
  assert.equal(saves.at(-1).config.workspaces[0].sessionTimeoutMs, 7200000)
})

test('page surfaces load failure, recovers on retry, and shows save issues', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  let failLoad = true
  const ctx = makeCtx(async (_channel, endpoint) => {
    if (endpoint === 'describe') {
      if (failLoad) return { ok: false, error: { code: 'x', message: 'boom', details: {} } }
      return {
        ok: true,
        value: {
          config: { workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r' }] },
          revision: 'r',
          writable: true,
          options: {},
          credentials: {},
          status: { ready: false },
        },
      }
    }
    if (endpoint === 'save') {
      return { ok: false, error: { code: 'superagent/invalid-config', message: 'bad', details: { issues: [{ path: 'workspaces.0.repository', message: 'repository is required' }] } } }
    }
    return { ok: true, value: {} }
  })
  mod.apply(ctx)
  const { tree: loaded, element } = await renderMainPanel(react, ctx, 'overview')
  let tree = loaded
  assert.ok(findAll(tree, node => node.props?.role === 'alert').length > 0, 'load failure is shown')

  failLoad = false
  button(tree, 'retry').props.onClick()
  tree = await react.render(element)
  await settle()
  tree = await react.render(element)
  tree = await switchTab(react, element, tree, 'workspaces')
  assert.ok(field(tree, 0, 'workspacePath'))

  const path = field(tree, 0, 'workspacePath')
  path.props.onChange({ currentTarget: { value: '/tmp/w1x' } })
  tree = await react.render(element)
  const save = button(tree, 'save.save')
  await save.props.onClick()
  await settle()
  tree = await react.render(element)
  assert.ok(findAll(tree, node => node.props?.role === 'alert' && String(node.props?.className).includes('wsa-notice')).length > 0, 'save error banner is shown')
  assert.ok(findAll(tree, node => textOf(node.props?.children) === 'repository is required').length > 0, 'issue message is shown')
})

test('the optional automatic-archive switch defaults off and saves when checked', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: { workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r' }] },
    revision: 'r1',
    writable: true,
    options: {},
    credentials: {},
    status: { ready: true },
  }
  const saves = []
  const ctx = makeCtx(async (_channel, endpoint, payload) => {
    if (endpoint === 'describe') return { ok: true, value: state }
    if (endpoint === 'save') {
      saves.push(payload)
      return { ok: true, value: { saved: true } }
    }
    return { ok: true, value: {} }
  })
  mod.apply(ctx)
  const { tree: loadedTree, element } = await renderMainPanel(react, ctx, 'settings')
  let tree = loadedTree

  const row = () => byId(tree, findAll(tree, node => typeof node.props?.id === 'string'
    && node.props.id.endsWith('-autoArchiveSessions'))[0]?.props?.id)
  const autoArchive = () => findAll(row(), node => node.props?.role === 'switch')[0]
  assert.ok(autoArchive(), 'the auto-archive switch is shown')
  assert.equal(autoArchive().props['aria-checked'], false)
  assert.equal(autoArchive().props['aria-label'], 'autoArchive.enable')
  autoArchive().props.onClick()
  tree = await react.render(element)
  assert.equal(autoArchive().props['aria-checked'], true)

  await button(tree, 'save.save').props.onClick()
  await settle()
  assert.equal(saves.length, 1)
  assert.equal(saves[0].config.autoArchiveSessions, true)
})

test('main panel shows overview, workspaces and settings tabs and is the only entry', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const ctx = makeCtx(async (_channel, endpoint) => {
    if (endpoint === 'describe') {
      return {
        ok: true,
        value: {
          config: { workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r' }] },
          revision: 'r1',
          writable: true,
          options: {},
          credentials: {},
          status: {
            ready: true,
            bindings: [{ workspaceId: 'w1', repository: 'o/r', workspacePath: '/tmp/w1', enabled: true }],
            bots: [{ botId: 'b1', workspaceId: 'w1', platform: 'dingtalk', status: 'running' }],
            activeRuns: 1,
            queuedRuns: 2,
          },
        },
      }
    }
    return { ok: true, value: {} }
  })
  mod.apply(ctx)
  const { tree: loaded, element } = await renderMainPanel(react, ctx, 'overview')
  let tree = loaded
  const tabs = findAll(tree, node => node.props?.role === 'tab')
  assert.deepEqual(tabs.map(node => node.props['data-tab']), ['overview', 'workspaces', 'settings'])
  assert.deepEqual(tabs.map(node => textOf(node.props.children)), ['tab.overview', 'tab.workspaces', 'tab.settings'])
  assert.equal(tabs[0].props['aria-selected'], 'true')
  assert.equal(tabs[1].props['aria-selected'], 'false')
  // Overview shows status, not the configuration forms.
  assert.ok(findAll(tree, node => textOf(node.props?.children) === 'status.ready').length > 0)
  assert.equal(field(tree, 0, 'workspacePath'), undefined)
  assert.equal(button(tree, 'update.check'), undefined)
  assert.equal(findAll(tree, node => typeof node.props?.id === 'string' && node.props.id.endsWith('-pollIntervalMs')).length, 0)
  // IM bot status is listed.
  assert.ok(findAll(tree, node => textOf(node.props?.children).includes('b1')).length > 0)
  assert.equal(findAll(tree, node => node.props?.className === 'wsa-savebar')[0].props.hidden, true, 'clean form hides the save bar on overview')

  tree = await switchTab(react, element, tree, 'workspaces')
  assert.equal(findAll(tree, node => node.props?.role === 'tab').find(node => node.props['data-tab'] === 'workspaces').props['aria-selected'], 'true')
  assert.ok(field(tree, 0, 'workspacePath'), 'workspace form is on the workspaces tab')
  assert.equal(button(tree, 'update.check'), undefined)
  assert.equal(findAll(tree, node => typeof node.props?.id === 'string' && node.props.id.endsWith('-pollIntervalMs')).length, 0)
  assert.equal(findAll(tree, node => node.props?.className === 'wsa-savebar')[0].props.hidden, true, 'save bar stays shared and hidden while clean')

  tree = await switchTab(react, element, tree, 'settings')
  assert.equal(findAll(tree, node => node.props?.role === 'tab').find(node => node.props['data-tab'] === 'settings').props['aria-selected'], 'true')
  assert.ok(findAll(tree, node => textOf(node.props?.children) === 'update.title').length > 0, 'plugin update is on the settings tab')
  const pollInput = findAll(tree, node => typeof node.props?.id === 'string' && node.props.id.endsWith('-pollIntervalMs'))[0]
  assert.ok(pollInput, 'poll interval is on the settings tab')
  assert.equal(field(tree, 0, 'workspacePath'), undefined)
  assert.equal(findAll(tree, node => node.props?.className === 'wsa-savebar')[0].props.hidden, true, 'save bar stays shared and hidden while clean on settings')

  // There is only the sidebar entry and its main panel; the Settings page has no
  // duplicate section or icon for this plugin.
  assert.deepEqual(ctx.slots.registrations.map(entry => entry.def.name).sort(), ['main', 'sidebar.panellist'])
})

test('tab labels exist in both languages', () => {
  const react = makeReact()
  const mod = makeModule(react)
  const ctx = makeCtx(async () => ({ ok: true, value: {} }))
  mod.apply(ctx)
  const { zh, en } = ctx.locale.dicts[0].dict
  assert.equal(zh['tab.overview'], '总览')
  assert.equal(zh['tab.workspaces'], '工作区')
  assert.equal(zh['tab.settings'], '设置')
  assert.equal(en['tab.overview'], 'Overview')
  assert.equal(en['tab.workspaces'], 'Workspaces')
  assert.equal(en['tab.settings'], 'Settings')
  assert.equal(zh['tab.config'], undefined)
  assert.equal(en['tab.config'], undefined)
})

test('the three main panel tabs share one draft and its save bar', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const saves = []
  const state = {
    config: { pollIntervalMs: 60000, workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r' }] },
    revision: 'r1', writable: true, options: {}, credentials: {},
    status: { ready: true, bindings: [], activeRuns: 0, queuedRuns: 0, bots: [] },
  }
  const ctx = makeCtx(async (_channel, endpoint, payload) => {
    if (endpoint === 'describe') return { ok: true, value: state }
    if (endpoint === 'save') { saves.push(payload); return { ok: true, value: { saved: true } } }
    return { ok: true, value: {} }
  })
  mod.apply(ctx)
  const { tree: loaded, element } = await renderMainPanel(react, ctx, 'overview')
  let tree = loaded
  const clickTab = async key => { tree = await switchTab(react, element, tree, key) }
  // Edit a workspace field, then a settings field; both edits survive tab switches.
  await clickTab('workspaces')
  field(tree, 0, 'repository').props.onChange({ currentTarget: { value: 'o/r2' } })
  tree = await react.render(element)
  await clickTab('settings')
  const pollInput = () => findAll(tree, node => typeof node.props?.id === 'string' && node.props.id.endsWith('-pollIntervalMs'))[0]
  pollInput().props.onChange({ currentTarget: { value: '120000' } })
  tree = await react.render(element)
  await clickTab('overview')
  assert.ok(button(tree, 'save.save'), 'dirty save bar is visible on overview')
  await clickTab('workspaces')
  assert.equal(field(tree, 0, 'repository').props.value, 'o/r2', 'workspace edit survives tab switches')
  await clickTab('settings')
  assert.equal(pollInput().props.value, '120000', 'settings edit survives tab switches')
  await button(tree, 'save.save').props.onClick()
  await settle()
  tree = await react.render(element)
  assert.equal(saves.length, 1)
  assert.equal(saves[0].config.pollIntervalMs, 120000)
  assert.equal(saves[0].config.workspaces[0].repository, 'o/r2')
})

test('overview lists each bound workspace once with its own IM bot, and shows an unbound hint', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: {
      workspaces: [
        { workspacePath: '/tmp/w1', repository: 'o/r1', forge: 'github', triggerLabels: [] },
        { workspacePath: '/tmp/w2', repository: 'o/r2', forge: 'github', triggerLabels: [] },
      ],
    },
    revision: 'r1',
    writable: true,
    options: {
      workspaces: [
        { id: 'w1', path: '/tmp/w1', title: 'Alpha' },
        { id: 'w2', path: '/tmp/w2', title: 'Beta' },
      ],
    },
    credentials: {},
    status: {
      ready: true,
      bindings: [
        { workspaceId: 'w1', workspacePath: '/tmp/w1', repository: 'o/r1', enabled: true, activeRuns: 1, queuedRuns: 2 },
        { workspaceId: 'w2', workspacePath: '/tmp/w2', repository: 'o/r2', enabled: true, activeRuns: 0, queuedRuns: 0 },
      ],
      bots: [{ botId: 'bot-one', workspaceId: 'w1', platform: 'dingtalk', status: 'running' }],
      activeRuns: 1,
      queuedRuns: 2,
    },
  }
  const ctx = makeCtx(async (_channel, endpoint) => (endpoint === 'describe' ? { ok: true, value: state } : { ok: true, value: {} }))
  mod.apply(ctx)
  const { tree: loadedTree } = await renderMainPanel(react, ctx, 'overview')
  let tree = loadedTree

  const rows = findAll(tree, node => node.props?.className === 'wsa-status-workspace')
  assert.equal(rows.length, 2)
  const rowText = row => stringsOf(row).join('')
  assert.ok(rowText(rows[0]).includes('o/r1'))
  assert.ok(rowText(rows[0]).includes('Alpha'))
  assert.ok(rowText(rows[0]).includes('bot-one'))
  assert.ok(rowText(rows[0]).includes('status.platform.dingtalk'))
  assert.ok(rowText(rows[0]).includes('status.workspaceRuns'))
  assert.equal(rowText(rows[1]).includes('bot-one'), false, 'the bot belongs only to its own workspace row')
  assert.ok(rowText(rows[1]).includes('status.noBot'))
  assert.equal(findAll(tree, node => textOf(node.props?.children) === 'status.bots').length, 0, 'no separate IM bot section')
})

test('merged overview status locale strings exist in both languages', () => {
  const react = makeReact()
  const mod = makeModule(react)
  const ctx = makeCtx(async () => ({ ok: true, value: {} }))
  mod.apply(ctx)
  const { zh, en } = ctx.locale.dicts[0].dict
  for (const dict of [zh, en]) {
    for (const key of ['status.noBot', 'status.botStopped', 'status.botStarting', 'status.botRunning', 'status.botFailed', 'status.platform.dingtalk', 'status.platform.ilink', 'status.workspaceRuns']) {
      assert.equal(typeof dict[key], 'string', key)
      assert.notEqual(dict[key], '', key)
    }
  }
  assert.equal(zh['status.platform.dingtalk'], '钉钉')
  assert.equal(zh['status.platform.ilink'], '微信 iLink')
  assert.equal(en['status.noBot'], 'No IM bot bound')
})

test('sidebar row icon renders an svg at the requested size', () => {
  const react = makeReact()
  const mod = makeModule(react)
  const ctx = makeCtx(async () => ({ ok: true, value: {} }))
  mod.apply(ctx)
  const Icon = ctx.slots.find('sidebar.panellist').comp
  const node = Icon({ size: 18, active: true })
  assert.equal(node.type, 'svg')
  assert.equal(node.props.width, 18)
  assert.equal(node.props.height, 18)
  assert.equal(node.props['aria-hidden'], 'true')
  assert.equal(ctx.slots.find('settings.section.icon'), undefined)
})


const MODEL_CATALOG = {
  default: { provider: 'deepseek', model: 'chat', reasoningEffort: 'high' },
  groups: [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      models: [
        { id: 'chat', name: 'DeepSeek Chat' },
        {
          id: 'reasoner',
          name: 'DeepSeek Reasoner',
          reasoning: { efforts: [{ id: 'high', name: 'High' }, { id: 'low', name: 'Low' }], defaultEffort: 'high' },
        },
      ],
    },
    { id: 'other', name: 'Other provider', models: [{ id: 'x', name: 'Model X', badge: { text: { en: 'Beta', zh: '测试版' }, tone: 'info' } }] },
  ],
}

const modelKey = (provider, model) => `${provider}\u0000${model}`

test('workspace model is one dropdown from the DSH model catalog, with effort and clearing to default', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: {
      webhookPath: '/superagent/github',
      giteaWebhookPath: '/superagent/gitea',
      gitlabWebhookPath: '/superagent/gitlab',
      workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github', triggerLabels: [] }],
    },
    revision: 'rev-1',
    writable: true,
    options: {},
    credentials: {},
    status: { ready: false },
  }
  const saves = []
  const ctx = makeCtx(async (_channel, endpoint, payload) => {
    if (endpoint === 'describe') return { ok: true, value: state }
    if (endpoint === 'save') {
      saves.push(payload)
      state.revision = `rev-${saves.length + 1}`
      state.config = payload.config
      return { ok: true, value: { saved: true } }
    }
    return { ok: false, error: { code: 'x', message: 'unknown', details: {} } }
  }, noopT, MODEL_CATALOG)
  mod.apply(ctx)
  const { tree: loaded, element } = await renderMainPanel(react, ctx, 'workspaces')
  let tree = loaded

  // No free-text provider/model inputs remain.
  assert.equal(field(tree, 0, 'modelProvider'), undefined)
  assert.equal(field(tree, 0, 'modelModel'), undefined)
  const modelSelect = field(tree, 0, 'model')
  assert.equal(modelSelect.type, 'select')
  assert.equal(modelSelect.props.value, '')

  // Options are grouped by provider, matching the catalog.
  const optgroups = findAll(tree, node => node.type === 'optgroup')
  assert.deepEqual(optgroups.map(group => group.props.label), ['DeepSeek', 'Other provider'])
  const deepseekOptions = findAll(optgroups[0], node => node.type === 'option')
  assert.deepEqual(deepseekOptions.map(option => option.props.value), [modelKey('deepseek', 'chat'), modelKey('deepseek', 'reasoner')])
  assert.equal(deepseekOptions[0].props.children[0], 'DeepSeek Chat')
  const otherOptions = findAll(optgroups[1], node => node.type === 'option')
  assert.equal(otherOptions[0].props.children.join(''), 'Model X · Beta')
  assert.equal(findAll(modelSelect, node => node.type === 'option')[0].props.value, '', 'follow-host-default option is empty')
  assert.equal(field(tree, 0, 'modelEffort'), undefined, 'no effort field for an unset model')

  // Pick a model with reasoning efforts: the default effort is selected and can be changed.
  modelSelect.props.onChange({ currentTarget: { value: modelKey('deepseek', 'reasoner') } })
  tree = await react.render(element)
  let effortSelect = field(tree, 0, 'modelEffort')
  assert.equal(effortSelect.type, 'select')
  assert.equal(effortSelect.props.value, 'high')
  assert.deepEqual(findAll(effortSelect, node => node.type === 'option').map(option => option.props.value), ['', 'high', 'low'])
  effortSelect.props.onChange({ currentTarget: { value: 'low' } })
  tree = await react.render(element)

  await button(tree, 'save.save').props.onClick()
  await settle()
  tree = await react.render(element)
  assert.deepEqual(saves[0].config.workspaces[0].model, { provider: 'deepseek', model: 'reasoner', reasoningEffort: 'low' })

  // Saved model is shown on the reloaded form.
  const modelSelectAfterSave = field(tree, 0, 'model')
  assert.equal(modelSelectAfterSave.props.value, modelKey('deepseek', 'reasoner'))

  // Back to "follow the host default": the model key is removed, including its effort.
  modelSelectAfterSave.props.onChange({ currentTarget: { value: '' } })
  tree = await react.render(element)
  assert.equal(field(tree, 0, 'modelEffort'), undefined)
  await button(tree, 'save.save').props.onClick()
  await settle()
  tree = await react.render(element)
  assert.equal('model' in saves[1].config.workspaces[0], false)
  assert.equal(saves[1].config.workspaces[0].model, undefined)
})

test('a stale workspace model stays visible and keeps its value with a warning', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: {
      webhookPath: '/superagent/github',
      giteaWebhookPath: '/superagent/gitea',
      gitlabWebhookPath: '/superagent/gitlab',
      workspaces: [{
        workspacePath: '/tmp/w1',
        repository: 'o/r',
        forge: 'github',
        triggerLabels: [],
        model: { provider: 'retired', model: 'old-model', reasoningEffort: 'max' },
      }],
    },
    revision: 'rev-1',
    writable: true,
    options: {},
    credentials: {},
    status: { ready: false },
  }
  let saved
  const ctx = makeCtx(async (_channel, endpoint, payload) => {
    if (endpoint === 'describe') return { ok: true, value: state }
    if (endpoint === 'save') { saved = payload; state.revision = 'rev-2'; return { ok: true, value: { saved: true } } }
    return { ok: false, error: { code: 'x', message: 'unknown', details: {} } }
  }, noopT, MODEL_CATALOG)
  mod.apply(ctx)
  const { tree: loaded, element } = await renderMainPanel(react, ctx, 'workspaces')
  let tree = loaded

  const modelSelect = field(tree, 0, 'model')
  assert.equal(modelSelect.props.value, modelKey('retired', 'old-model'))
  const staleOption = findAll(modelSelect, node => node.type === 'option' && node.props.value === modelKey('retired', 'old-model'))[0]
  assert.ok(staleOption, 'stale model has its own option so the value is not lost')
  assert.ok(textOf(staleOption.props.children).includes('field.modelStale'))
  assert.ok(findAll(tree, node => textOf(node.props?.children) === 'field.modelStaleHint').length > 0, 'stale warning is shown')
  assert.equal(field(tree, 0, 'modelEffort'), undefined, 'directory has no efforts for a model it does not list')

  // Editing another field and saving keeps the stale model and its effort.
  field(tree, 0, 'repository').props.onChange({ currentTarget: { value: 'o/r2' } })
  tree = await react.render(element)
  await button(tree, 'save.save').props.onClick()
  await settle()
  assert.deepEqual(saved.config.workspaces[0].model, { provider: 'retired', model: 'old-model', reasoningEffort: 'max' })
})

test('model catalog failure shows a readable error instead of an empty dropdown', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: { workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r' }] },
    revision: 'r',
    writable: true,
    options: {},
    credentials: {},
    status: { ready: false },
  }
  const ctx = makeCtx(async (_channel, endpoint) => {
    if (endpoint === 'describe') return { ok: true, value: state }
    return { ok: true, value: {} }
  }, noopT, () => ({ ok: false, error: { code: 'models/unavailable', message: 'catalog offline' } }))
  mod.apply(ctx)
  const { tree: loaded } = await renderMainPanel(react, ctx, 'workspaces')
  let tree = loaded

  const alert = findAll(tree, node => node.props?.role === 'alert' && textOf(node.props?.children).includes('field.modelCatalogFailed'))
  assert.ok(alert.length > 0, 'catalog failure is explained')
  // The form is still usable and the dropdown still offers the default.
  const modelSelect = field(tree, 0, 'model')
  assert.equal(modelSelect.type, 'select')
  assert.ok(findAll(modelSelect, node => node.type === 'option' && node.props.value === '').length > 0)
})


test('model dropdown puts the DeepSeek routes first, names the account provider, and explains a failed provider', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const catalog = {
    default: { provider: 'deepseek-account', model: 'acct' },
    groups: [
      { id: 'deepseek', name: 'DeepSeek', models: [{ id: 'chat', name: 'Chat' }] },
      { id: 'deepseek-account', name: 'DeepSeek Account', models: [{ id: 'acct', name: 'Account model' }] },
    ],
    failures: [{ id: 'broken', name: 'Broken', message: 'provider timed out' }],
  }
  const state = {
    config: { workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', model: { provider: 'broken', model: 'kept' } }] },
    revision: 'r',
    writable: true,
    options: {},
    credentials: {},
    status: { ready: false },
  }
  const ctx = makeCtx(async (_channel, endpoint) => (endpoint === 'describe' ? { ok: true, value: state } : { ok: true, value: {} }), noopT, catalog)
  mod.apply(ctx)
  const { tree: loadedTree } = await renderMainPanel(react, ctx, 'workspaces')
  let tree = loadedTree

  const groups = findAll(tree, node => node.type === 'optgroup')
  assert.deepEqual(groups.map(group => group.props.label), ['field.modelProviderAccount', 'DeepSeek'])
  // A model of a provider whose catalog lookup failed is not called stale.
  const select = field(tree, 0, 'model')
  assert.ok(findAll(select, node => node.type === 'option' && node.props.value === modelKey('broken', 'kept')).length > 0)
  assert.equal(findAll(tree, node => textOf(node.props?.children) === 'field.modelStaleHint').length, 0)
  assert.ok(findAll(tree, node => textOf(node.props?.children) === 'field.modelGroupFailed').length > 0)
})

test('configuration page shows built-in default prompts, saves overrides and resets to defaults', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const calls = []
  const defaultPrompts = { worker: 'DEFAULT W', review: 'DEFAULT R', triage: 'DEFAULT T', task: 'DEFAULT TA', im: 'DEFAULT M', release: 'DEFAULT REL' }
  const state = {
    config: { workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r' }], prompts: { worker: 'W0' } },
    revision: 'rev-1', writable: true, options: {}, credentials: {}, status: { ready: false },
    defaultPrompts,
  }
  const ctx = makeCtx(async (_channel, endpoint, payload) => {
    calls.push({ endpoint, payload })
    if (endpoint === 'describe') return { ok: true, value: state }
    if (endpoint === 'save') return { ok: true, value: { saved: true } }
    return { ok: true, value: {} }
  })
  mod.apply(ctx)
  const { tree: loadedTree, element } = await renderMainPanel(react, ctx, 'settings')
  let tree = loadedTree

  const idOf = role => id => typeof id === 'string' && id.endsWith(`-prompt-${role}`)
  const promptOf = role => findAll(tree, node => idOf(role)(node.props?.id))[0]
  // A configured prompt shows its custom text; unset ones show the built-in default.
  assert.equal(promptOf('worker').props.value, 'W0')
  assert.equal(promptOf('review').props.value, 'DEFAULT R')
  assert.equal(promptOf('im').props.value, 'DEFAULT M')
  assert.equal(promptOf('worker').type, 'textarea')

  // Editing a default-filled prompt saves it as a custom prompt.
  promptOf('review').props.onChange({ currentTarget: { value: 'R1 {branch}' } })
  tree = await react.render(element)
  promptOf('worker').props.onChange({ currentTarget: { value: 'W1 {runId}' } })
  tree = await react.render(element)
  await button(tree, 'save.save').props.onClick()
  await settle()
  const save = calls.filter(call => call.endpoint === 'save').at(-1)
  assert.deepEqual(save.payload.config.prompts, { worker: 'W1 {runId}', review: 'R1 {branch}' })

  // Restore default puts the built-in text back in the textarea.
  tree = await react.render(element)
  const resetButton = findAll(tree, node => node.type === 'button' && node.props?.id === `${promptOf('worker').props.id}-reset`)[0] || findAll(tree, node => node.type === 'button' && textOf(node.props.children) === 'prompts.reset')[0]
  assert.ok(resetButton)
  resetButton.props.onClick()
  tree = await react.render(element)
  assert.equal(promptOf('worker').props.value, 'DEFAULT W')

  // Clearing a prompt saves no override: it falls back to the built-in default at runtime.
  promptOf('im').props.onChange({ currentTarget: { value: '' } })
  tree = await react.render(element)
  await button(tree, 'save.save').props.onClick()
  await settle()
  const save2 = calls.filter(call => call.endpoint === 'save').at(-1)
  assert.equal('im' in (save2.payload.config.prompts ?? {}), false)
})

test('saving prompts that still equal the defaults stores no custom override', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const calls = []
  const defaultPrompts = { worker: 'DEFAULT W', review: 'DEFAULT R', triage: 'DEFAULT T', task: 'DEFAULT TA', im: 'DEFAULT M', release: 'DEFAULT REL' }
  const state = {
    config: { workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r' }], prompts: { worker: 'DEFAULT W' } },
    revision: 'rev-1', writable: true, options: {}, credentials: {}, status: { ready: false },
    defaultPrompts,
  }
  const ctx = makeCtx(async (_channel, endpoint, payload) => {
    calls.push({ endpoint, payload })
    if (endpoint === 'describe') return { ok: true, value: state }
    if (endpoint === 'save') return { ok: true, value: { saved: true } }
    return { ok: true, value: {} }
  })
  mod.apply(ctx)
  const { tree: loadedTree, element } = await renderMainPanel(react, ctx, 'settings')
  let tree = loadedTree
  // Opening the page with default-valued prompts is not a pending edit.
  assert.equal(button(tree, 'save.save').props.disabled, true)
  const promptOf = role => findAll(tree, node => typeof node.props?.id === 'string' && node.props.id.endsWith(`-prompt-${role}`))[0]
  promptOf('im').props.onChange({ currentTarget: { value: 'M1' } })
  tree = await react.render(element)
  await button(tree, 'save.save').props.onClick()
  await settle()
  const save = calls.find(call => call.endpoint === 'save')
  // worker equaled its default and im was edited: only im is persisted.
  assert.deepEqual(save.payload.config.prompts, { im: 'M1' })
})

test('the Epic prompt is editable and its override survives a save', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const calls = []
  const defaultPrompts = { worker: 'W', review: 'R', triage: 'T', task: 'TA', im: 'M', release: 'REL', epic: 'DEFAULT E' }
  const state = {
    config: { workspaces: [], prompts: { worker: 'W0', epic: 'E0' } },
    revision: 'r1', writable: true, options: {}, credentials: {}, status: { ready: false },
    defaultPrompts,
  }
  const ctx = makeCtx(async (_channel, endpoint, payload) => {
    calls.push({ endpoint, payload })
    if (endpoint === 'describe') return { ok: true, value: state }
    if (endpoint === 'save') return { ok: true, value: { saved: true } }
    return { ok: true, value: {} }
  })
  mod.apply(ctx)
  const { tree: loadedTree, element } = await renderMainPanel(react, ctx, 'settings')
  let tree = loadedTree
  const promptOf = role => findAll(tree, node => typeof node.props?.id === 'string' && node.props.id.endsWith(`-prompt-${role}`))[0]

  // A configured Epic prompt opens with its own text, not a blank editor.
  assert.equal(promptOf('epic').props.value, 'E0')
  promptOf('epic').props.onChange({ currentTarget: { value: 'E1 {baseBranch}' } })
  tree = await react.render(element)
  await button(tree, 'save.save').props.onClick()
  await settle()
  const save = calls.filter(call => call.endpoint === 'save').at(-1)
  assert.deepEqual(save.payload.config.prompts, { worker: 'W0', epic: 'E1 {baseBranch}' })
})

test('config page edits direct bot credentials and manages authorization codes and grants', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const calls = []
  let state = {
    config: {
      webhookPath: '/superagent/github',
      giteaWebhookPath: '/superagent/gitea',
      gitlabWebhookPath: '/superagent/gitlab',
      workspaces: [{
        workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github', triggerLabels: [],
        bot: { botId: 'b1', platform: 'dingtalk', clientId: 'APPKEY', clientSecret: 'APPSECRET', enabled: true },
      }],
    },
    revision: 'r1',
    writable: true,
    options: {},
    credentials: {},
    status: {
      ready: true, activeRuns: 0, queuedRuns: 0,
      bots: [],
      bindings: [{
        workspaceId: 'w1', workspacePath: '/tmp/w1',
        grants: [{ grantId: 'grant:u1', workspaceId: 'w1', type: 'user', targetId: 'u1', label: 'Alice' }],
      }],
    },
  }
  const ctx = makeCtx(async (_channel, endpoint, payload) => {
    calls.push({ endpoint, payload })
    if (endpoint === 'describe') return { ok: true, value: structuredClone(state) }
    if (endpoint === 'authorize') {
      const grant = { grantId: 'grant:g1', workspaceId: payload.workspaceId, type: 'group', targetId: 'g1', label: '测试群' }
      const binding = state.status.bindings.find(b => b.workspaceId === payload.workspaceId)
      binding.grants = [...binding.grants, grant]
      return { ok: true, value: { grant } }
    }
    if (endpoint === 'revokeGrant') {
      for (const binding of state.status.bindings) binding.grants = binding.grants.filter(g => g.grantId !== payload.grantId)
      return { ok: true, value: { removed: true } }
    }
    if (endpoint === 'save') return { ok: true, value: { saved: true } }
    return { ok: false, error: { code: 'x', message: 'unknown', details: {} } }
  })
  mod.apply(ctx)
  const { tree: loaded, element } = await renderMainPanel(react, ctx, 'workspaces')
  let tree = loaded

  // Direct credential fields, with the secret as a password input; no whitelist fields.
  assert.equal(field(tree, 0, 'clientId').props.value, 'APPKEY')
  assert.equal(field(tree, 0, 'clientSecret').props.type, 'password')
  assert.deepEqual(findAll(field(tree, 0, 'botPlatform'), node => node.type === 'option').map(option => option.props.value), ['dingtalk', 'ilink'])
  assert.equal(field(tree, 0, 'botAllowedUsers'), undefined)
  assert.equal(field(tree, 0, 'clientSecretRef'), undefined)
  assert.ok(findAll(tree, node => textOf(node.props?.children).includes('Alice')).length > 0, 'existing grant is listed')

  // The code input and the add button share one row, so they line up.
  const authRow = findAll(tree, node => node.props?.className === 'wsa-auth-row')[0]
  assert.ok(authRow, 'authorization input and button are in one row')
  assert.ok(findAll(authRow, node => typeof node.props?.id === 'string' && node.props.id.endsWith('-w-0-auth-code')).length === 1)
  assert.ok(findAll(authRow, node => typeof node.props?.id === 'string' && node.props.id.endsWith('-w-0-auth-add')).length === 1)

  // Enter a code and add it to this workspace.
  const authCodeId = findAll(tree, node => typeof node.props?.id === 'string' && node.props.id.endsWith('-w-0-auth-code'))[0].props.id
  const authAddId = findAll(tree, node => typeof node.props?.id === 'string' && node.props.id.endsWith('-w-0-auth-add'))[0].props.id
  byId(tree, authCodeId).props.onChange({ currentTarget: { value: 'ABC234' } })
  tree = await react.render(element)
  await byId(tree, authAddId).props.onClick()
  await settle()
  tree = await react.render(element)
  const authCall = calls.find(call => call.endpoint === 'authorize')
  assert.deepEqual(authCall.payload, { code: 'ABC234', workspaceId: 'w1' })
  assert.ok(findAll(tree, node => textOf(node.props?.children).includes('测试群')).length > 0)

  // Remove the user grant.
  const removeUser = findAll(tree, node => node.type === 'button' && textOf(node.props.children) === 'auth.remove')[0]
  await removeUser.props.onClick()
  await settle()
  tree = await react.render(element)
  assert.deepEqual(calls.find(call => call.endpoint === 'revokeGrant').payload, { grantId: 'grant:u1', workspaceId: 'w1' })
  assert.ok(findAll(tree, node => textOf(node.props?.children).includes('Alice')).length === 0)

  // Editing credentials saves the direct values.
  field(tree, 0, 'clientSecret').props.onChange({ currentTarget: { value: 'NEWSECRET' } })
  tree = await react.render(element)
  await button(tree, 'save.save').props.onClick()
  await settle()
  tree = await react.render(element)
  const saved = calls.find(call => call.endpoint === 'save').payload.config.workspaces[0].bot
  assert.equal(saved.clientId, 'APPKEY')
  assert.equal(saved.clientSecret, 'NEWSECRET')
  assert.equal(saved.clientIdRef, undefined)
  assert.equal(saved.allowedUsers, undefined)
})

test('each workspace card lists, adds and removes only its own grants, collapsible by default', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const calls = []
  const state = {
    config: {
      workspaces: [
        { workspacePath: '/tmp/w1', repository: 'o/r1', forge: 'github' },
        { workspacePath: '/tmp/w2', repository: 'o/r2', forge: 'github' },
      ],
    },
    revision: 'r1', writable: true, options: {}, credentials: {},
    status: {
      ready: true, activeRuns: 0, queuedRuns: 0, bots: [],
      bindings: [
        { workspaceId: 'w1', workspacePath: '/tmp/w1', grants: [
          { grantId: 'grant:a', workspaceId: 'w1', type: 'user', targetId: 'u1', label: 'Alice' },
        ] },
        { workspaceId: 'w2', workspacePath: '/tmp/w2', grants: [
          { grantId: 'grant:b', workspaceId: 'w2', type: 'group', targetId: 'g2', label: 'BetaGroup' },
        ] },
      ],
    },
  }
  const ctx = makeCtx(async (_channel, endpoint, payload) => {
    calls.push({ endpoint, payload })
    if (endpoint === 'describe') return { ok: true, value: structuredClone(state) }
    if (endpoint === 'authorize') {
      const grant = { grantId: 'grant:new', workspaceId: payload.workspaceId, type: 'user', targetId: 'u9', label: 'NewUser' }
      state.status.bindings.find(b => b.workspaceId === payload.workspaceId).grants.push(grant)
      return { ok: true, value: { grant } }
    }
    if (endpoint === 'revokeGrant') {
      const binding = state.status.bindings.find(b => b.workspaceId === payload.workspaceId)
      binding.grants = binding.grants.filter(g => g.grantId !== payload.grantId)
      return { ok: true, value: { removed: true } }
    }
    return { ok: true, value: {} }
  })
  mod.apply(ctx)
  const { tree: loadedTree, element } = await renderMainPanel(react, ctx, 'workspaces')
  let tree = loadedTree

  // Each workspace card owns its grant list: Alice under w1, BetaGroup under w2.
  const cardOf = (fragment) => findAll(tree, node => node.props?.className === 'wsa-card'
    && stringsOf(node).some(text => text.includes(fragment)))[0]
  const cardText = fragment => stringsOf(cardOf(fragment)).join('')
  assert.ok(cardOf('o/r1'), 'workspace 1 card renders')
  assert.ok(cardText('o/r1').includes('Alice'))
  assert.ok(!cardText('o/r1').includes('BetaGroup'))
  assert.ok(cardText('o/r2').includes('BetaGroup'))
  assert.ok(!cardText('o/r2').includes('Alice'))

  // Authorization areas start collapsed and toggle independently of the card.
  const authToggles = findAll(tree, node => node.type === 'button' && node.props['data-toggle'] === 'auth')
  assert.equal(authToggles.length, 2, 'one authorization toggle per bound workspace')
  for (const toggle of authToggles) {
    assert.equal(toggle.props['aria-expanded'], 'false')
    assert.equal(byId(tree, toggle.props['aria-controls']).props.hidden, true)
  }
  authToggles[0].props.onClick()
  tree = await react.render(element)
  const after = findAll(tree, node => node.type === 'button' && node.props['data-toggle'] === 'auth')
  assert.equal(after[0].props['aria-expanded'], 'true')
  assert.equal(after[1].props['aria-expanded'], 'false')

  // Add a code in workspace 1 only.
  const w1CodeId = findAll(tree, node => typeof node.props?.id === 'string' && node.props.id.endsWith('-w-0-auth-code'))[0].props.id
  const w1AddId = findAll(tree, node => typeof node.props?.id === 'string' && node.props.id.endsWith('-w-0-auth-add'))[0].props.id
  byId(tree, w1CodeId).props.onChange({ currentTarget: { value: 'ABC234' } })
  tree = await react.render(element)
  await byId(tree, w1AddId).props.onClick()
  await settle()
  tree = await react.render(element)
  assert.deepEqual(calls.find(call => call.endpoint === 'authorize').payload, { code: 'ABC234', workspaceId: 'w1' })
  assert.ok(cardText('o/r1').includes('NewUser'))
  assert.ok(!cardText('o/r2').includes('NewUser'))

  // Remove Alice from workspace 1: workspace 2's grant is untouched.
  const w1Card = cardOf('o/r1')
  const removeButton = findAll(w1Card, node => node.type === 'button' && textOf(node.props.children) === 'auth.remove')[0]
  await removeButton.props.onClick()
  await settle()
  tree = await react.render(element)
  assert.deepEqual(calls.find(call => call.endpoint === 'revokeGrant').payload, { grantId: 'grant:a', workspaceId: 'w1' })
  assert.ok(!cardText('o/r1').includes('Alice'))
  assert.ok(cardText('o/r2').includes('BetaGroup'))
})

test('authorization locale strings exist in both languages', () => {
  const react = makeReact()
  const mod = makeModule(react)
  const ctx = makeCtx(async () => ({ ok: true, value: {} }))
  mod.apply(ctx)
  const { zh, en } = ctx.locale.dicts[0].dict
  for (const dict of [zh, en]) {
    for (const key of ['auth.expand', 'auth.collapse', 'auth.saveFirst', 'auth.notReady']) {
      assert.equal(typeof dict[key], 'string')
      assert.notEqual(dict[key], '')
    }
  }
  assert.notEqual(zh['auth.expand'], en['auth.expand'])
})

test('tokenRef is a password input in both languages and shows the configured badge', async () => {
  const preview = 'glpat-***'
  for (const lang of ['zh', 'en']) {
    const react = makeReact()
    const mod = makeModule(react)
    const state = {
      config: {
        workspaces: [{
          workspacePath: '/tmp/w1', repository: 'group/proj', forge: 'gitlab', host: 'git.example',
          tokenRef: preview, triggerLabels: [],
        }],
      },
      revision: 'rev-1',
      writable: true,
      options: { workspaces: [{ id: 'w1', path: '/tmp/w1', title: 'w1' }], presets: [{ id: 'standard' }] },
      credentials: { [preview]: { configured: true } },
      status: { ready: true, bindings: [], activeRuns: 0, queuedRuns: 0, bots: [] },
    }
    const ctx = makeCtx(async (_channel, endpoint) => {
      if (endpoint === 'describe') return { ok: true, value: state }
      return { ok: true, value: {} }
    })
    mod.apply(ctx)
    const dict = ctx.locale.dicts[0].dict[lang]
    const { tree } = await renderMainPanel(react, ctx, 'workspaces', key => dict[key] ?? key)
    const input = field(tree, 0, 'tokenRef')
    assert.equal(input.props.type, 'password', `${lang}: tokenRef is a password input`)
    assert.equal(input.props.value, preview)
    assert.ok(
      findAll(tree, node => Array.isArray(node.props?.children) && node.props.children.includes(dict['field.tokenRef'])).length > 0,
      `${lang}: tokenRef label is shown`,
    )
    assert.ok(
      findAll(tree, node => Array.isArray(node.props?.children) && node.props.children.includes(dict['credential.configured'])).length > 0,
      `${lang}: configured badge is shown`,
    )
  }
})

test('removing the bot from a workspace row drops its bot block from the saved draft', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const calls = []
  const ctx = makeCtx(async (_channel, endpoint, payload) => {
    calls.push({ endpoint, payload })
    if (endpoint === 'describe') {
      return {
        ok: true,
        value: {
          config: {
            webhookPath: '/superagent/github', giteaWebhookPath: '/superagent/gitea', gitlabWebhookPath: '/superagent/gitlab',
            workspaces: [{
              workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github', triggerLabels: [],
              bot: { botId: 'b1', platform: 'dingtalk', clientId: 'A', clientSecret: 'B', enabled: true },
            }],
          },
          revision: 'r1', writable: true, options: {}, credentials: {}, grants: [], status: { ready: false },
        },
      }
    }
    if (endpoint === 'save') return { ok: true, value: { saved: true } }
    return { ok: true, value: {} }
  })
  mod.apply(ctx)
  const { tree: loadedTree, element } = await renderMainPanel(react, ctx, 'workspaces')
  let tree = loadedTree
  const remove = button(tree, 'field.botRemove')
  assert.ok(remove, 'the bot block has an explicit remove button')
  remove.props.onClick()
  tree = await react.render(element)
  assert.equal(field(tree, 0, 'botId'), undefined)
  await button(tree, 'save.save').props.onClick()
  await settle()
  const saved = calls.find(call => call.endpoint === 'save').payload.config.workspaces[0]
  assert.equal(saved.bot, undefined)
})

test('workspace cards are collapsible, collapsed by default, with accessible controls', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: {
      workspaces: [
        { workspacePath: '/tmp/w1', repository: 'o/r1', forge: 'github', triggerLabels: ['a'] },
        { workspacePath: '/tmp/w2', repository: 'o/r2', forge: 'gitlab', triggerLabels: [] },
      ],
    },
    revision: 'r1', writable: true, options: {}, credentials: {}, status: { ready: false },
  }
  const ctx = makeCtx(async (_channel, endpoint) => (endpoint === 'describe' ? { ok: true, value: state } : { ok: true, value: {} }))
  mod.apply(ctx)
  const { tree: loadedTree, element } = await renderMainPanel(react, ctx, 'workspaces')
  let tree = loadedTree

  // Every workspace starts collapsed, with the title row visible and fields hidden.
  const toggles = findAll(tree, node => node.type === 'button' && node.props['aria-expanded'] !== undefined && String(node.props['aria-controls']).includes('-w-'))
  assert.equal(toggles.length, 2, 'one collapse toggle per workspace')
  for (const toggle of toggles) {
    assert.equal(toggle.props['aria-expanded'], 'false')
    assert.ok(toggle.props['aria-controls'], 'toggle points at its panel')
    const panel = byId(tree, toggle.props['aria-controls'])
    assert.ok(panel, 'aria-controls resolves to a rendered panel')
    assert.equal(panel.props.hidden, true, 'collapsed panel is hidden')
  }
  assert.equal(byId(tree, toggles[0].props['aria-controls']).props.hidden, true)

  // Titles remain.
  assert.ok(findAll(tree, node => textOf(node.props?.children).includes('o/r1') && textOf(node.props?.children).includes('/tmp/w1')).length > 0)

  // Expanding one workspace shows its fields but keeps the other one collapsed.
  toggles[0].props.onClick()
  tree = await react.render(element)
  const after = findAll(tree, node => node.type === 'button' && node.props['aria-expanded'] !== undefined && String(node.props['aria-controls']).includes('-w-'))
  assert.equal(after[0].props['aria-expanded'], 'true')
  assert.equal(after[1].props['aria-expanded'], 'false')
  const panel0 = byId(tree, after[0].props['aria-controls'])
  assert.equal(panel0.props.hidden, false)
  assert.equal(field(tree, 0, 'repository').props.value, 'o/r1')
  assert.equal(byId(tree, after[1].props['aria-controls']).props.hidden, true)

  // Editing while expanded, then collapsing and expanding again, keeps the value.
  field(tree, 0, 'repository').props.onChange({ currentTarget: { value: 'o/r1-edited' } })
  tree = await react.render(element)
  after[0].props.onClick()
  tree = await react.render(element)
  const collapsedAgain = findAll(tree, node => node.type === 'button' && node.props['aria-expanded'] !== undefined && String(node.props['aria-controls']).includes('-w-'))
  assert.equal(collapsedAgain[0].props['aria-expanded'], 'false')
  collapsedAgain[0].props.onClick()
  tree = await react.render(element)
  assert.equal(field(tree, 0, 'repository').props.value, 'o/r1-edited', 'value survives collapsing')
  const reExpanded = findAll(tree, node => node.type === 'button' && node.props['aria-expanded'] !== undefined && String(node.props['aria-controls']).includes('-w-'))
  assert.equal(byId(tree, reExpanded[1].props['aria-controls']).props.hidden, true, 'other card stays collapsed')

  // Removing the first workspace drops its UI state cleanly.
  button(tree, 'workspaces.remove').props.onClick()
  tree = await react.render(element)
  const afterRemove = findAll(tree, node => node.type === 'button' && node.props['aria-expanded'] !== undefined && String(node.props['aria-controls']).includes('-w-'))
  assert.equal(afterRemove.length, 1)
  assert.equal(afterRemove[0].props['aria-expanded'], 'false', 'remaining card keeps its collapsed state')
  assert.equal(byId(tree, afterRemove[0].props['aria-controls']).props.hidden, true)
  afterRemove[0].props.onClick()
  tree = await react.render(element)
  assert.equal(field(tree, 0, 'repository').props.value, 'o/r2')
})

test('discarding edits keeps workspace cards expandable and stops a stale expanded key', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: { workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r1' }, { workspacePath: '/tmp/w2', repository: 'o/r2' }] },
    revision: 'r1', writable: true, options: {}, credentials: {}, status: { ready: false },
  }
  const ctx = makeCtx(async (_channel, endpoint) => (endpoint === 'describe' ? { ok: true, value: state } : { ok: true, value: {} }))
  mod.apply(ctx)
  const { tree: loadedTree, element } = await renderMainPanel(react, ctx, 'workspaces')
  let tree = loadedTree

  // Remove the first card and discard the change: the restored row must still
  // have its own UI key and be expandable.
  button(tree, 'workspaces.remove').props.onClick()
  tree = await react.render(element)
  const discard = findAll(tree, node => node.type === 'button' && textOf(node.props.children) === 'save.discard')[0]
  discard.props.onClick()
  tree = await react.render(element)

  const toggles = findAll(tree, node => node.type === 'button' && node.props['aria-expanded'] !== undefined && String(node.props['aria-controls']).includes('-w-'))
  assert.equal(toggles.length, 2)
  assert.equal(toggles[0].props['aria-expanded'], 'false', 'restored cards start collapsed')
  toggles[1].props.onClick()
  tree = await react.render(element)
  const after = findAll(tree, node => node.type === 'button' && node.props['aria-expanded'] !== undefined && String(node.props['aria-controls']).includes('-w-'))
  assert.equal(after[1].props['aria-expanded'], 'true', 'restored card can expand')
  assert.equal(field(tree, 1, 'repository').props.value, 'o/r2')
})

test('a newly added workspace expands by default without losing collapsed ones', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: { workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r1' }] },
    revision: 'r1', writable: true, options: {}, credentials: {}, status: { ready: false },
  }
  const ctx = makeCtx(async (_channel, endpoint) => (endpoint === 'describe' ? { ok: true, value: state } : { ok: true, value: {} }))
  mod.apply(ctx)
  const { tree: loadedTree, element } = await renderMainPanel(react, ctx, 'workspaces')
  let tree = loadedTree

  button(tree, 'workspaces.add').props.onClick()
  tree = await react.render(element)
  const toggles = findAll(tree, node => node.type === 'button' && node.props['aria-expanded'] !== undefined && String(node.props['aria-controls']).includes('-w-'))
  assert.equal(toggles.length, 2)
  assert.equal(toggles[0].props['aria-expanded'], 'false')
  assert.equal(toggles[1].props['aria-expanded'], 'true')
  const panel = byId(tree, toggles[1].props['aria-controls'])
  assert.equal(panel.props.hidden, false)
  assert.ok(field(tree, 1, 'workspacePath'), 'new row is directly editable')
  assert.equal(byId(tree, toggles[0].props['aria-controls']).props.hidden, true)
})

test('collapse labels exist in both locales', () => {
  const react = makeReact()
  const mod = makeModule(react)
  const ctx = makeCtx(async () => ({ ok: true, value: {} }))
  mod.apply(ctx)
  const { zh, en } = ctx.locale.dicts[0].dict
  for (const dict of [zh, en]) {
    assert.equal(typeof dict['workspaces.expand'], 'string')
    assert.equal(typeof dict['workspaces.collapse'], 'string')
    assert.notEqual(dict['workspaces.expand'], '')
    assert.notEqual(dict['workspaces.collapse'], '')
  }
  assert.notEqual(zh['workspaces.expand'], en['workspaces.expand'])
  assert.notEqual(zh['workspaces.collapse'], en['workspaces.collapse'])
})

test('prompt editors are collapsible, collapsed by default, with accessible controls', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const defaultPrompts = { worker: 'DEFAULT W', review: 'DEFAULT R', triage: 'DEFAULT T', task: 'DEFAULT TA', im: 'DEFAULT M', release: 'DEFAULT REL' }
  const state = {
    config: { workspaces: [], prompts: { worker: 'W0' } },
    revision: 'r1', writable: true, options: {}, credentials: {}, status: { ready: false },
    defaultPrompts,
  }
  const ctx = makeCtx(async (_channel, endpoint) => (endpoint === 'describe' ? { ok: true, value: state } : { ok: true, value: {} }))
  mod.apply(ctx)
  const { tree: loadedTree, element } = await renderMainPanel(react, ctx, 'settings')
  let tree = loadedTree

  const togglesOf = t => findAll(t, node => node.type === 'button' && node.props['aria-expanded'] !== undefined)
  const promptOf = (t, role) => findAll(t, node => typeof node.props?.id === 'string' && node.props.id.endsWith(`-prompt-${role}`))[0]

  // Every prompt starts collapsed, with the role title visible and its editor hidden.
  let toggles = togglesOf(tree)
  assert.equal(toggles.length, 7, 'one collapse toggle per prompt role')
  assert.equal(promptOf(tree, 'triage').props.value, 'DEFAULT T', 'triage shows its default when unset')
  for (const toggle of toggles) {
    assert.equal(toggle.props['aria-expanded'], 'false')
    assert.ok(toggle.props['aria-controls'], 'toggle points at its panel')
    const panel = byId(tree, toggle.props['aria-controls'])
    assert.ok(panel, 'aria-controls resolves to a rendered panel')
    assert.equal(panel.props.hidden, true, 'collapsed prompt panel is hidden')
  }
  assert.equal(promptOf(tree, 'worker').props.value, 'W0')

  // Expanding one prompt reveals only its editor and its restore-default button.
  toggles[0].props.onClick()
  tree = await react.render(element)
  toggles = togglesOf(tree)
  assert.equal(toggles[0].props['aria-expanded'], 'true')
  assert.equal(toggles[1].props['aria-expanded'], 'false')
  const panel0 = byId(tree, toggles[0].props['aria-controls'])
  assert.equal(panel0.props.hidden, false)
  assert.equal(byId(tree, toggles[1].props['aria-controls']).props.hidden, true)
  assert.ok(findAll(panel0, node => node.type === 'textarea')[0])
  assert.ok(findAll(panel0, node => node.type === 'button').some(node => textOf(node.props.children) === 'prompts.reset'))

  // Editing, collapsing and re-expanding keeps the edited value.
  promptOf(tree, 'worker').props.onChange({ currentTarget: { value: 'W1 {runId}' } })
  tree = await react.render(element)
  togglesOf(tree)[0].props.onClick()
  tree = await react.render(element)
  assert.equal(togglesOf(tree)[0].props['aria-expanded'], 'false')
  togglesOf(tree)[0].props.onClick()
  tree = await react.render(element)
  assert.equal(promptOf(tree, 'worker').props.value, 'W1 {runId}', 'value survives collapsing')
})

test('prompt collapse labels exist in both locales', () => {
  const react = makeReact()
  const mod = makeModule(react)
  const ctx = makeCtx(async () => ({ ok: true, value: {} }))
  mod.apply(ctx)
  const { zh, en } = ctx.locale.dicts[0].dict
  for (const dict of [zh, en]) {
    for (const key of ['prompts.expand', 'prompts.collapse']) {
      assert.equal(typeof dict[key], 'string')
      assert.notEqual(dict[key], '')
    }
  }
  assert.notEqual(zh['prompts.expand'], en['prompts.expand'])
  assert.notEqual(zh['prompts.collapse'], en['prompts.collapse'])
})

test('release toggle is on by default on the workspace card and saves an explicit off', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: {
      pollIntervalMs: 60000,
      workspaces: [
        { workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github', triggerLabels: [] },
        { workspacePath: '/tmp/w2', repository: 'o/w2', forge: 'github', triggerLabels: [], release: false },
      ],
    },
    revision: 'rev-1',
    writable: true,
    options: { workspaces: [{ id: 'w1', path: '/tmp/w1' }, { id: 'w2', path: '/tmp/w2' }], presets: [{ id: 'standard' }] },
    credentials: {},
    status: { ready: true, bindings: [], activeRuns: 0, queuedRuns: 0, bots: [] },
  }
  const saves = []
  const ctx = makeCtx(async (_channel, endpoint, payload) => {
    if (endpoint === 'describe') return { ok: true, value: state }
    if (endpoint === 'save') { saves.push(payload); state.revision = `rev-${saves.length + 1}`; return { ok: true, value: { saved: true } } }
    return { ok: false, error: { code: 'x', message: 'unknown', details: {} } }
  })
  mod.apply(ctx)
  const { tree: loaded, element } = await renderMainPanel(react, ctx, 'workspaces')
  let tree = loaded

  // Expand the first card; the toggle is on because release defaults on.
  findAll(tree, node => node.type === 'button' && typeof node.props?.onClick === 'function' && node.props?.['aria-controls']).at(0).props.onClick()
  tree = await react.render(element)
  const switchOf = (name) => {
    const row = findAll(tree, node => typeof node.props?.id === 'string' && node.props.id.endsWith(`-w-0-${name}`))[0]
      ?? findAll(tree, node => typeof node.props?.id === 'string' && node.props.id.endsWith(`-${name}`))[0]
    return findAll(row, node => node.props?.role === 'switch')[0]
  }
  const releaseOf = index => {
    const row = findAll(tree, node => typeof node.props?.id === 'string' && node.props.id.endsWith(`-w-${index}-release`))[0]
    return findAll(row, node => node.props?.role === 'switch')[0]
  }
  const first = releaseOf(0)
  assert.ok(first, 'release switch is rendered on the workspace card')
  assert.equal(first.props['aria-checked'], true)
  assert.equal(first.props['aria-label'], 'field.release')
  const second = releaseOf(1)
  assert.equal(second.props['aria-checked'], false, 'explicitly disabled workspace shows unchecked')
  assert.ok(findAll(tree, node => textOf(node.props?.children) === 'field.releaseHint').length > 0)

  // Turn release off on the first workspace and save.
  first.props.onClick()
  tree = await react.render(element)
  await button(tree, 'save.save').props.onClick()
  await settle()
  assert.equal(saves.length, 1)
  assert.equal(saves[0].config.workspaces[0].release, false)
  assert.equal(saves[0].config.workspaces[1].release, false)
  assert.equal(switchOf('release').props['aria-checked'], false)
})

test('release locale strings exist in both languages', () => {
  const react = makeReact()
  const mod = makeModule(react)
  const ctx = makeCtx(async () => ({ ok: true, value: {} }))
  mod.apply(ctx)
  const { zh, en } = ctx.locale.dicts[0].dict
  for (const dict of [zh, en]) {
    for (const key of ['field.release', 'field.releaseHint']) {
      assert.equal(typeof dict[key], 'string', key)
      assert.notEqual(dict[key], '', key)
    }
  }
  assert.notEqual(zh['field.release'], en['field.release'])
})

const UPDATE_INFO = {
  supported: true,
  repository: 'yakumioto/dsh-workspace-superagent',
  current: 'c60b24b75554cafb0c64d1f2c80e51af4455025e',
  latest: '5aa34bad5cbf096e64f681bc67ce024cdb500601',
  available: true,
  checkedAt: '2026-12-21T00:00:00Z',
  error: null,
}

function makeUpdateCtx(update, overrides = {}) {
  const state = {
    config: { pollIntervalMs: 60000, workspaces: [] },
    revision: 'r1',
    writable: true,
    options: {},
    credentials: {},
    status: { ready: true, bindings: [], activeRuns: 0, queuedRuns: 0, bots: [] },
    update,
  }
  const calls = []
  const ctx = makeCtx(async (_channel, endpoint, payload) => {
    calls.push({ endpoint, payload })
    if (endpoint === 'describe') return { ok: true, value: state }
    if (endpoint === 'checkUpdate') {
      const next = { ...state.update, latest: '9999999999999999999999999999999999999999', available: true }
      state.update = next
      return { ok: true, value: next }
    }
    if (endpoint === 'updatePlugin') {
      if (overrides.updateError) return { ok: false, error: overrides.updateError }
      const pending = overrides.pendingReload === true
      const next = {
        ...state.update, current: state.update.latest, available: false, checkedAt: '2026-12-21T00:05:00Z',
        ...(pending ? { pendingReload: { installed: state.update.latest, at: '2026-12-21T00:05:00Z' } } : { pendingReload: null }),
      }
      state.update = next
      return { ok: true, value: { updated: true, current: next.current, latest: next.latest, reload: pending ? { reloaded: false, pending: true } : { reloaded: true }, status: next } }
    }
    return { ok: true, value: {} }
  })
  return { ctx, calls, state }
}

async function renderUpdatePage(react, ctx) {
  const mod = makeModule(react)
  mod.apply(ctx)
  return renderMainPanel(react, ctx, 'settings')
}

test('update section compares commits, checks for updates and applies the upgrade', async () => {
  const react = makeReact()
  const { ctx, calls } = makeUpdateCtx(structuredClone(UPDATE_INFO))
  const { tree: first, element } = await renderUpdatePage(react, ctx)
  const pageText = node => JSON.stringify(node)
  assert.ok(pageText(first).includes('c60b24b75554'), 'shows the installed commit')
  assert.ok(pageText(first).includes('5aa34bad5cbf'), 'shows the latest commit')
  assert.ok(findAll(first, node => textOf(node.props?.children) === 'update.available').length > 0)
  assert.ok(button(first, 'update.apply'), 'update button is present')

  await button(first, 'update.check').props.onClick()
  let tree = await react.render(element)
  await settle()
  tree = await react.render(element)
  assert.ok(calls.some(call => call.endpoint === 'checkUpdate'))
  assert.ok(pageText(tree).includes('999999999999'))
  assert.ok(findAll(tree, node => textOf(node.props?.children) === 'update.available').length > 0)

  await button(tree, 'update.apply').props.onClick()
  tree = await react.render(element)
  await settle()
  tree = await react.render(element)
  assert.ok(calls.some(call => call.endpoint === 'updatePlugin'))
  assert.ok(findAll(tree, node => textOf(node.props?.children) === 'update.applied').length > 0)
})

test('update apply is disabled while the form has unsaved changes', async () => {
  const react = makeReact()
  const { ctx } = makeUpdateCtx(structuredClone(UPDATE_INFO))
  const { tree, element } = await renderUpdatePage(react, ctx)
  const poll = findAll(tree, node => typeof node.props?.id === 'string' && node.props.id.endsWith('-pollIntervalMs'))[0]
  poll.props.onChange({ currentTarget: { value: '30000' } })
  const dirtyTree = await react.render(element)
  assert.equal(button(dirtyTree, 'update.apply').props.disabled, true)
  assert.equal(button(dirtyTree, 'update.apply').props.title, 'update.dirty')
})

test('update section reports unsupported installs and failed updates', async () => {
  const react = makeReact()
  const { ctx } = makeUpdateCtx({ supported: false, available: false })
  const { tree } = await renderUpdatePage(react, ctx)
  assert.ok(findAll(tree, node => textOf(node.props?.children) === 'update.unsupported').length > 0)
  assert.equal(button(tree, 'update.apply'), undefined)

  const react2 = makeReact()
  const failing = makeUpdateCtx(structuredClone(UPDATE_INFO), { updateError: { code: 'superagent/update-failed', message: 'ERR_PNPM_FETCH_404' } })
  const { tree: failedTree, element } = await renderUpdatePage(react2, failing.ctx)
  await button(failedTree, 'update.apply').props.onClick()
  let next = await react2.render(element)
  await settle()
  next = await react2.render(element)
  const alert = findAll(next, node => node.props?.role === 'alert' && String(node.props?.className).includes('wsa-notice'))[0]
  assert.ok(alert)
  assert.match(textOf(alert.props.children), /update\.failed/)
})

test('a busy update shows that the new version waits for the idle window before reloading', async () => {
  const react = makeReact()
  const { ctx } = makeUpdateCtx(structuredClone(UPDATE_INFO), { pendingReload: true })
  const { tree: before, element } = await renderUpdatePage(react, ctx)
  await button(before, 'update.apply').props.onClick()
  let tree = await react.render(element)
  await settle()
  tree = await react.render(element)
  assert.ok(findAll(tree, node => textOf(node.props?.children) === 'update.pendingReload').length > 0)
})

test('the page shows a pending reload from the update snapshot', async () => {
  const react = makeReact()
  const update = {
    ...UPDATE_INFO,
    available: false,
    current: '0.17.0',
    latest: '0.17.0',
    pendingReload: { installed: '0.17.0', at: '2026-12-25T10:00:00Z' },
  }
  const { ctx } = makeUpdateCtx(update)
  const { tree } = await renderUpdatePage(react, ctx)
  assert.ok(JSON.stringify(tree).includes('update.pendingReload'))
})

test('update locale strings exist in both languages', () => {
  const react = makeReact()
  const mod = makeModule(react)
  const ctx = makeCtx(async () => ({ ok: true, value: {} }))
  mod.apply(ctx)
  const { zh, en } = ctx.locale.dicts[0].dict
  for (const dict of [zh, en]) {
    for (const key of ['update.title', 'update.hint', 'update.current', 'update.latest', 'update.currentVersion', 'update.latestVersion', 'update.available', 'update.newVersion', 'update.notes', 'update.commitSummary', 'update.upToDate', 'update.unknown', 'update.currentUnknown', 'update.currentVersionUnknown', 'update.unsupported', 'update.check', 'update.checking', 'update.apply', 'update.applying', 'update.applied', 'update.failed', 'update.checkFailed', 'update.checkFailedHint', 'update.checkFailedHintGit', 'update.dirty', 'update.checkedAt', 'update.pendingReload']) {
      assert.equal(typeof dict[key], 'string', key)
      assert.notEqual(dict[key], '', key)
    }
  }
  assert.notEqual(zh['update.apply'], en['update.apply'])
})

test('update section shows the new version and update notes for an available update', async () => {
  const react = makeReact()
  const update = {
    ...UPDATE_INFO,
    version: '0.6.0',
    tag: 'v0.6.0',
    notes: '## v0.6.0\n\n- Issue #47: 版本检查\n- PR #48: feat(release)',
    notesSource: 'release',
  }
  const { ctx } = makeUpdateCtx(update)
  const { tree } = await renderUpdatePage(react, ctx)
  const pageText = JSON.stringify(tree)
  assert.ok(pageText.includes('update.newVersion'))
  assert.ok(pageText.includes('v0.6.0'))
  assert.ok(pageText.includes('update.notes'))
  assert.ok(pageText.includes('Issue #47: 版本检查'))
  assert.ok(pageText.includes('PR #48: feat(release)'))
})

test('update notes disappear after the update has been applied', async () => {
  const react = makeReact()
  const update = {
    ...UPDATE_INFO,
    version: '0.6.0',
    tag: 'v0.6.0',
    notes: 'REMOVED_AFTER_UPDATE',
    notesSource: 'release',
  }
  const { ctx } = makeUpdateCtx(update)
  const { tree: before, element } = await renderUpdatePage(react, ctx)
  assert.ok(JSON.stringify(before).includes('REMOVED_AFTER_UPDATE'))

  await button(before, 'update.apply').props.onClick()
  let tree = await react.render(element)
  await settle()
  tree = await react.render(element)
  const pageText = JSON.stringify(tree)
  assert.ok(!pageText.includes('REMOVED_AFTER_UPDATE'))
  assert.ok(findAll(tree, node => textOf(node.props?.children) === 'update.applied').length > 0)
})

test('update section falls back to the version and commit summaries without a Release', async () => {
  const react = makeReact()
  const update = {
    ...UPDATE_INFO,
    version: '0.6.0',
    tag: null,
    notes: '- fix(update): show notes',
    notesSource: 'commits',
  }
  const { ctx } = makeUpdateCtx(update)
  const { tree } = await renderUpdatePage(react, ctx)
  const pageText = JSON.stringify(tree)
  assert.ok(pageText.includes('v0.6.0'))
  assert.ok(pageText.includes('update.commitSummary'))
  assert.ok(pageText.includes('- fix(update): show notes'))
  assert.ok(!pageText.includes('"update.notes"'))
})

test('update notes stay hidden when the plugin is already up to date', async () => {
  const react = makeReact()
  const update = {
    ...UPDATE_INFO,
    available: false,
    version: '0.6.0',
    tag: 'v0.6.0',
    notes: 'STALE_NOTES',
    notesSource: 'release',
  }
  const { ctx } = makeUpdateCtx(update)
  const { tree } = await renderUpdatePage(react, ctx)
  const pageText = JSON.stringify(tree)
  assert.ok(!pageText.includes('STALE_NOTES'))
  assert.ok(findAll(tree, node => textOf(node.props?.children) === 'update.upToDate').length > 0)
})

test('update section shows npm versions instead of commits for an npm install', async () => {
  const react = makeReact()
  const update = {
    supported: true,
    kind: 'npm',
    current: '0.16.2',
    latest: '0.17.0',
    available: true,
    checkedAt: '2026-12-22T00:00:00Z',
    error: null,
    version: '0.17.0',
    tag: null,
    notes: '## v0.17.0\n\n- npm support',
    notesSource: 'release',
  }
  const { ctx } = makeUpdateCtx(update)
  const { tree } = await renderUpdatePage(react, ctx)
  const pageText = JSON.stringify(tree)
  assert.ok(pageText.includes('update.currentVersion'))
  assert.ok(pageText.includes('0.16.2'))
  assert.ok(pageText.includes('update.latestVersion'))
  assert.ok(pageText.includes('0.17.0'))
  assert.ok(!pageText.includes('update.current"'), 'no commit label for npm')
  assert.ok(!pageText.includes('update.upToDate'), 'no up-to-date message while available')
  assert.ok(findAll(tree, node => textOf(node.props?.children) === 'update.available').length > 0)
  assert.ok(pageText.includes('npm support'))
})

test('update section gives an actionable hint when the check fails but keeps the installed version', async () => {
  const react = makeReact()
  const { ctx } = makeUpdateCtx({
    supported: true,
    kind: 'npm',
    current: '0.16.2',
    latest: null,
    available: false,
    checkedAt: '2026-12-22T00:00:00Z',
    error: 'npm registry request https://registry.npmjs.org/@yakumioto/dsh-workspace-superagent failed: fetch failed',
  })
  const { tree } = await renderUpdatePage(react, ctx)
  const pageText = JSON.stringify(tree)
  assert.ok(pageText.includes('0.16.2'), 'the installed version stays visible')
  assert.ok(findAll(tree, node => textOf(node.props?.children) === 'update.checkFailedHint').length > 0)
  assert.ok(findAll(tree, node => textOf(node.props?.children) === 'update.checkFailed').length > 0)
})

test('a git install check failure suggests the git update command', async () => {
  const react = makeReact()
  const { ctx } = makeUpdateCtx({ ...UPDATE_INFO, latest: null, available: false, error: 'fatal: could not read from remote' })
  const { tree } = await renderUpdatePage(react, ctx)
  assert.ok(findAll(tree, node => textOf(node.props?.children) === 'update.checkFailedHintGit').length > 0)
  assert.equal(findAll(tree, node => textOf(node.props?.children) === 'update.checkFailedHint').length, 0)
})

test('update section reports an unknown npm version with the npm wording', async () => {
  const react = makeReact()
  const { ctx } = makeUpdateCtx({
    supported: true,
    kind: 'npm',
    current: null,
    latest: '0.17.0',
    available: true,
    checkedAt: '2026-12-22T00:00:00Z',
    error: 'installed-version-unknown',
  })
  const { tree } = await renderUpdatePage(react, ctx)
  assert.ok(JSON.stringify(tree).includes('update.currentVersionUnknown'))
})

test('workspace path is chosen from DSH workspaces and named by their titles', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: {
      workspaces: [
        { workspacePath: '/tmp/w1', repository: 'o/r1', forge: 'github', triggerLabels: [] },
        { workspacePath: '/tmp/legacy', repository: 'o/r2', forge: 'github', triggerLabels: [] },
      ],
    },
    revision: 'r1',
    writable: true,
    options: {
      workspaces: [
        { id: 'w1', path: '/tmp/w1', title: 'Alpha' },
        { id: 'w2', path: '/tmp/w2', title: 'Beta' },
      ],
    },
    credentials: {},
    status: {
      ready: true,
      bindings: [{ workspaceId: 'w1', workspacePath: '/tmp/w1', repository: 'o/r1' }],
      activeRuns: 0,
      queuedRuns: 0,
      bots: [],
    },
  }
  const ctx = makeCtx(async (_channel, endpoint) => (endpoint === 'describe' ? { ok: true, value: state } : { ok: true, value: {} }))
  mod.apply(ctx)
  const { tree: overviewTree, element } = await renderMainPanel(react, ctx, 'overview')
  // Bound-workspace status names its workspace by the DSH title.
  assert.ok(findAll(overviewTree, node => node.props?.className === 'wsa-rowsub' && textOf(node.props.children).includes('Alpha')).length > 0)
  let tree = await switchTab(react, element, overviewTree, 'workspaces')

  const select0 = field(tree, 0, 'workspacePath')
  assert.equal(select0.type, 'select')
  const options0 = findAll(select0, node => node.type === 'option')
  assert.deepEqual(options0.map(option => [option.props.value, textOf(option.props.children)]), [
    ['', 'field.workspacePathPlaceholder'],
    ['/tmp/w1', 'Alpha'],
    ['/tmp/w2', 'Beta'],
  ])

  // A saved path that is no longer a DSH workspace stays selectable so the
  // dropdown never silently clears it.
  const select1 = field(tree, 1, 'workspacePath')
  assert.equal(select1.props.value, '/tmp/legacy')
  assert.equal(findAll(select1, node => node.type === 'option' && node.props?.value === '/tmp/legacy').length, 1)

  // Card titles and bound-workspace status use the DSH workspace title.
  const titles = findAll(tree, node => node.props?.className === 'wsa-rowtitle' && textOf(node.props.children).includes(' — '))
  assert.ok(textOf(titles[0].props.children).includes('Alpha'))
  assert.equal(textOf(titles[0].props.children).includes('/tmp/w1'), false)
  assert.ok(textOf(titles[1].props.children).includes('/tmp/legacy'))

  select0.props.onChange({ currentTarget: { value: '/tmp/w2' } })
  tree = await react.render(element)
  assert.equal(field(tree, 0, 'workspacePath').props.value, '/tmp/w2')
})

test('workspace locale strings exist in both languages', () => {
  const react = makeReact()
  const mod = makeModule(react)
  const ctx = makeCtx(async () => ({ ok: true, value: {} }))
  mod.apply(ctx)
  const { zh, en } = ctx.locale.dicts[0].dict
  for (const dict of [zh, en]) {
    for (const key of ['field.workspacePath', 'field.workspacePathHint', 'field.workspacePathPlaceholder', 'field.workspacePathMissing', 'workspace.unnamed']) {
      assert.equal(typeof dict[key], 'string', key)
      assert.notEqual(dict[key], '', key)
    }
  }
})

test('an iLink bot row can start a QR-code login, ask for the phone PIN and fill the credentials on confirmation', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const calls = []
  let statusResponse = { status: 'need_verifycode', sessionId: 'q1', image: 'data:image/gif;base64,QR' }
  const state = {
    config: {
      workspaces: [{
        workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github', triggerLabels: [],
        bot: { botId: 'wx', platform: 'ilink', clientId: '', clientSecret: '', enabled: true },
      }],
    },
    revision: 'r1', writable: true, options: {}, credentials: {},
    status: { ready: true, activeRuns: 0, queuedRuns: 0, bots: [], bindings: [] },
  }
  const ctx = makeCtx(async (_channel, endpoint, payload) => {
    calls.push({ endpoint, payload })
    if (endpoint === 'describe') return { ok: true, value: structuredClone(state) }
    if (endpoint === 'ilinkQrStart') {
      return { ok: true, value: { sessionId: 'q1', status: 'wait', image: 'data:image/gif;base64,QR', qrcodeUrl: 'https://liteapp.weixin.qq.com/q/x' } }
    }
    if (endpoint === 'ilinkQrStatus') return { ok: true, value: statusResponse }
    if (endpoint === 'ilinkQrVerify') {
      statusResponse = { sessionId: 'q1', status: 'confirmed', ilinkBotId: 'bot@im.bot', botToken: 'TOKEN', image: 'data:image/gif;base64,QR' }
      return { ok: true, value: { sessionId: 'q1', status: 'wait' } }
    }
    if (endpoint === 'ilinkQrCancel') return { ok: true, value: { cancelled: true } }
    return { ok: false, error: { code: 'x', message: 'unknown', details: {} } }
  })
  mod.apply(ctx)
  const { tree: loadedTree, element } = await renderMainPanel(react, ctx, 'workspaces')
  let tree = loadedTree

  // The iLink row offers a QR login; the DingTalk row does not.
  const startId = findAll(tree, node => typeof node.props?.id === 'string' && node.props.id.endsWith('-w-0-ilinkQrStart'))[0]
  assert.ok(startId, 'iLink row has a QR start button')
  assert.equal(findAll(tree, node => typeof node.props?.id === 'string' && node.props.id.endsWith('-w-0-ilinkQrStart')).length, 1)

  await startId.props.onClick()
  await settle()
  tree = await react.render(element)
  const call = calls.find(c => c.endpoint === 'ilinkQrStart')
  assert.ok(call)
  // The QR image is rendered, and the need_verifycode status shows the PIN input.
  const img = findAll(tree, node => node.type === 'img' && String(node.props?.src ?? '').startsWith('data:image/'))[0]
  assert.ok(img, 'QR image is shown')
  const codeInput = findAll(tree, node => typeof node.props?.id === 'string' && node.props.id.endsWith('-w-0-ilinkQrCode'))[0]
  assert.ok(codeInput, 'PIN input appears when the phone asks for a code')

  codeInput.props.onChange({ currentTarget: { value: '123456' } })
  tree = await react.render(element)
  const verifyId = findAll(tree, node => typeof node.props?.id === 'string' && node.props.id.endsWith('-w-0-ilinkQrVerify'))[0]
  await verifyId.props.onClick()
  await settle()
  tree = await react.render(element)
  const verify = calls.find(c => c.endpoint === 'ilinkQrVerify')
  assert.deepEqual(verify.payload, { sessionId: 'q1', code: '123456' })
  assert.equal(field(tree, 0, 'clientId').props.value, 'bot@im.bot')
  assert.equal(field(tree, 0, 'clientSecret').props.value, 'TOKEN')
  // The confirmation polls once more to read the credential status.
  assert.ok(calls.some(c => c.endpoint === 'ilinkQrStatus' && c.payload.sessionId === 'q1'))

  // Saving stores the scanned credentials.
  await button(tree, 'save.save').props.onClick()
  await settle()
  const saved = calls.find(c => c.endpoint === 'save').payload.config.workspaces[0].bot
  assert.equal(saved.clientId, 'bot@im.bot')
  assert.equal(saved.clientSecret, 'TOKEN')
  assert.equal(saved.platform, 'ilink')
})

test('iLink QR locale strings exist in both languages', () => {
  const react = makeReact()
  const mod = makeModule(react)
  const ctx = makeCtx(async () => ({ ok: true, value: {} }))
  mod.apply(ctx)
  const { zh, en } = ctx.locale.dicts[0].dict
  for (const dict of [zh, en]) {
    for (const key of ['ilink.qrStart', 'ilink.qrHint', 'ilink.qrScan', 'ilink.qrVerify', 'ilink.qrCancel', 'ilink.qrConfirmed', 'ilink.qrFailed']) {
      assert.equal(typeof dict[key], 'string', key)
      assert.notEqual(dict[key], '', key)
    }
  }
})

test('workspace proxy fields load string/object config and save an object only when set', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: {
      pollIntervalMs: 60000,
      workspaces: [
        { workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github', triggerLabels: [], proxy: 'socks5://127.0.0.1:1080' },
        { workspacePath: '/tmp/w2', repository: 'o/w2', forge: 'github', triggerLabels: [] },
      ],
    },
    revision: 'rev-1',
    writable: true,
    options: { workspaces: [{ id: 'w1', path: '/tmp/w1' }, { id: 'w2', path: '/tmp/w2' }], presets: [{ id: 'standard' }] },
    credentials: {},
    status: { ready: true, bindings: [], activeRuns: 0, queuedRuns: 0, bots: [] },
  }
  const saves = []
  const ctx = makeCtx(async (_channel, endpoint, payload) => {
    if (endpoint === 'describe') return { ok: true, value: state }
    if (endpoint === 'save') { saves.push(payload); state.revision = `rev-${saves.length + 1}`; return { ok: true, value: { saved: true } } }
    return { ok: false, error: { code: 'x', message: 'unknown', details: {} } }
  })
  mod.apply(ctx)
  const { tree: loaded, element } = await renderMainPanel(react, ctx, 'workspaces')
  let tree = loaded
  findAll(tree, node => node.type === 'button' && typeof node.props?.onClick === 'function' && node.props?.['aria-controls']).at(0).props.onClick()
  tree = await react.render(element)

  const url = field(tree, 0, 'proxyUrl')
  assert.equal(url.props.value, 'socks5://127.0.0.1:1080', 'string form is shown as the proxy URL')
  assert.ok(findAll(tree, node => textOf(node.props?.children) === 'field.proxyHint').length > 0)
  url.props.onChange({ currentTarget: { value: 'http://127.0.0.1:7890' } })
  tree = await react.render(element)
  field(tree, 0, 'proxyNoProxy').props.onChange({ currentTarget: { value: ' localhost,.internal ' } })
  tree = await react.render(element)
  await button(tree, 'save.save').props.onClick()
  await settle()
  assert.equal(saves.length, 1)
  assert.deepEqual(saves[0].config.workspaces[0].proxy, { url: 'http://127.0.0.1:7890', noProxy: 'localhost,.internal' })
  assert.equal('proxy' in saves[0].config.workspaces[1], false, 'an unset proxy stays omitted')
})

test('proxy locale strings exist in both languages', () => {
  const react = makeReact()
  const mod = makeModule(react)
  const ctx = makeCtx(async () => ({ ok: true, value: {} }))
  mod.apply(ctx)
  const { zh, en } = ctx.locale.dicts[0].dict
  for (const dict of [zh, en]) {
    for (const key of ['field.proxy', 'field.proxyHint', 'field.proxyPlaceholder', 'field.proxyNoProxy', 'field.proxyNoProxyHint']) {
      assert.equal(typeof dict[key], 'string', key)
      assert.notEqual(dict[key], '', key)
    }
  }
  assert.notEqual(zh['field.proxy'], en['field.proxy'])
})

test('overview lists needs_human tickets with a state label and requeues them', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const calls = []
  const state = {
    config: { workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r' }] },
    revision: 'r1', writable: true, options: {}, credentials: {},
    status: {
      ready: true, bindings: [], activeRuns: 0, queuedRuns: 0, bots: [],
      waitingTickets: [
        { ticketId: 'w1|o/r|issue|2', workspaceId: 'w1', state: 'waiting_external', objectType: 'issue', number: 2, repository: 'o/r', title: 'Wait', waitReason: 'need info' },
        { ticketId: 'w1|o/r|issue|3', workspaceId: 'w1', state: 'needs_human', objectType: 'issue', number: 3, repository: 'o/r', title: 'Human', waitReason: 'run interrupted' },
      ],
    },
  }
  const ctx = makeCtx(async (_channel, endpoint, payload) => {
    if (endpoint === 'describe') return { ok: true, value: state }
    if (endpoint === 'requeue') { calls.push(payload); return { ok: true, value: { requeued: true } } }
    return { ok: true, value: {} }
  })
  mod.apply(ctx)
  const { tree } = await renderMainPanel(react, ctx, 'overview')
  const rows = findAll(tree, node => node.props?.className === 'wsa-rowhead')
  assert.equal(rows.length, 2)
  assert.ok(stringsOf(rows[0]).join('').includes('need info'))
  assert.ok(stringsOf(rows[1]).join('').includes('status.needsHuman'))
  assert.ok(stringsOf(rows[1]).join('').includes('run interrupted'))
  const requeueButtons = findAll(tree, node => node.type === 'button' && textOf(node.props.children) === 'status.requeue')
  assert.equal(requeueButtons.length, 2)
  const confirm = globalThis.window.confirm
  const prompts = []
  try {
    // A needs_human requeue asks the operator to confirm the side effects first.
    globalThis.window.confirm = message => { prompts.push(message); return false }
    await requeueButtons[1].props.onClick()
    await settle()
    assert.deepEqual(calls, [])
    globalThis.window.confirm = message => { prompts.push(message); return true }
    await requeueButtons[1].props.onClick()
    await settle()
    assert.deepEqual(calls, [{ ticketId: 'w1|o/r|issue|3' }])
    assert.deepEqual(prompts, ['status.requeueNeedsHuman', 'status.requeueNeedsHuman'])
  } finally {
    globalThis.window.confirm = confirm
  }
})

test('external Issue approval: overview lists awaiting Issues with triage summary and approves or rejects them', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const calls = []
  const state = {
    config: { workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r' }] },
    revision: 'r1', writable: true, options: {}, credentials: {},
    status: {
      ready: true, bindings: [], activeRuns: 0, queuedRuns: 0, bots: [],
      awaitingApproval: [
        {
          ticketId: 'w1|o/r|issue|7', workspaceId: 'w1', objectType: 'issue', number: 7, repository: 'o/r',
          title: 'Crash on login', author: 'eve', url: 'https://github.com/o/r/issues/7',
          triage: { verdict: 'actionable', summary: 'clear bug, small scope', at: 't', commentUrl: '' },
        },
      ],
    },
  }
  const ctx = makeCtx(async (_channel, endpoint, payload) => {
    if (endpoint === 'describe') return { ok: true, value: state }
    if (endpoint === 'approve' || endpoint === 'reject') { calls.push({ endpoint, payload }); return { ok: true, value: {} } }
    return { ok: true, value: {} }
  })
  mod.apply(ctx)
  const { tree } = await renderMainPanel(react, ctx, 'overview')
  const rows = findAll(tree, node => node.props?.className === 'wsa-rowhead')
  assert.equal(rows.length, 1)
  const text = stringsOf(rows[0]).join('')
  assert.ok(text.includes('eve'))
  assert.ok(text.includes('Crash on login'))
  assert.ok(text.includes('clear bug, small scope'))
  const link = findAll(rows[0], node => node.type === 'a')[0]
  assert.equal(link.props.href, 'https://github.com/o/r/issues/7')
  const approve = findAll(tree, node => node.type === 'button' && textOf(node.props.children) === 'status.approve')[0]
  const reject = findAll(tree, node => node.type === 'button' && textOf(node.props.children) === 'status.reject')[0]
  const confirm = globalThis.window.confirm
  try {
    globalThis.window.confirm = () => true
    await approve.props.onClick()
    await settle()
    await reject.props.onClick()
    await settle()
    assert.deepEqual(calls, [
      { endpoint: 'approve', payload: { ticketId: 'w1|o/r|issue|7' } },
      { endpoint: 'reject', payload: { ticketId: 'w1|o/r|issue|7' } },
    ])
  } finally { globalThis.window.confirm = confirm }
})

test('external Issue approval: a failed approve shows an error; no approval section without awaiting Issues', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: { workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r' }] },
    revision: 'r1', writable: true, options: {}, credentials: {},
    status: {
      ready: true, bindings: [], activeRuns: 0, queuedRuns: 0, bots: [],
      awaitingApproval: [
        { ticketId: 'w1|o/r|issue|7', workspaceId: 'w1', objectType: 'issue', number: 7, repository: 'o/r', title: 'T', author: 'eve', url: '', triage: { summary: 's' } },
      ],
    },
  }
  const ctx = makeCtx(async (_channel, endpoint) => {
    if (endpoint === 'describe') return { ok: true, value: state }
    if (endpoint === 'approve') return { ok: false, error: { code: 'x', message: 'refused' } }
    return { ok: true, value: {} }
  })
  mod.apply(ctx)
  const { tree, element } = await renderMainPanel(react, ctx, 'overview')
  const approve = findAll(tree, node => node.type === 'button' && textOf(node.props.children) === 'status.approve')[0]
  // The test context's call() throws a plain error object; the page shows the message.
  await approve.props.onClick()
  await settle()
  const updated = await react.render(element)
  const alert = findAll(updated, node => node.props?.role === 'alert' && node.props?.className === 'wsa-error')[0]
  assert.ok(alert)
})

test('approval config fields and triage prompt labels exist in both languages', () => {
  const react = makeReact()
  const mod = makeModule(react)
  const ctx = makeCtx(async () => ({ ok: true, value: {} }))
  mod.apply(ctx)
  const { zh, en } = ctx.locale.dicts[0].dict
  for (const dict of [zh, en]) {
    for (const key of ['field.approveExternalIssues', 'field.approveExternalIssuesHint', 'field.maxAwaitingApproval', 'field.maxAwaitingApprovalHint',
      'prompts.triage', 'prompts.triageHint', 'status.approve', 'status.reject', 'status.approvalFailed', 'status.rejectConfirm']) {
      assert.equal(typeof dict[key], 'string', key)
      assert.notEqual(dict[key], '', key)
    }
  }
  assert.notEqual(zh['prompts.triage'], en['prompts.triage'])
})

// ---- Redesigned control panel (issue #154) --------------------------------

test('overview dashboard summarizes runs, inbox and bound workspaces', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: { workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r' }] },
    revision: 'r1', writable: true, options: {}, credentials: {},
    status: {
      ready: true, activeRuns: 3, queuedRuns: 4,
      bindings: [{ workspaceId: 'w1', workspacePath: '/tmp/w1', repository: 'o/r', enabled: true, activeRuns: 1, queuedRuns: 2 }],
      bots: [],
      waitingTickets: [
        { ticketId: 't1', workspaceId: 'w1', state: 'waiting_external', objectType: 'issue', number: 2, repository: 'o/r', title: 'Wait', waitReason: 'need info' },
        { ticketId: 't2', workspaceId: 'w1', state: 'needs_human', objectType: 'issue', number: 3, repository: 'o/r', title: 'Human', waitReason: 'run interrupted' },
      ],
      awaitingApproval: [
        { ticketId: 't3', workspaceId: 'w1', objectType: 'issue', number: 7, repository: 'o/r', title: 'Approve me', author: 'eve', url: 'https://github.com/o/r/issues/7', triage: { summary: 'looks fine' } },
      ],
    },
  }
  const ctx = makeCtx(async (_channel, endpoint) => (endpoint === 'describe' ? { ok: true, value: state } : { ok: true, value: {} }))
  mod.apply(ctx)
  const { tree } = await renderMainPanel(react, ctx, 'overview')

  const summary = findAll(tree, node => node.props?.className === 'wsa-summary')[0]
  assert.ok(summary, 'summary row is shown')
  const summaryText = stringsOf(summary).join('')
  assert.ok(summaryText.includes('status.ready'))
  assert.ok(summaryText.includes('status.activeRuns'))
  assert.ok(summaryText.includes('status.queuedRuns'))
  assert.ok(summaryText.includes('inbox.title'))
  assert.ok(summaryText.includes('status.bindings'))
  assert.deepEqual(findAll(summary, node => node.type === 'strong').map(node => node.props.children[0]), [3, 4, 3, 1],
    'active, queued, inbox total and bound workspaces')

  const inbox = findAll(tree, node => node.props?.className === 'wsa-section wsa-inbox')[0]
  assert.ok(inbox, 'inbox section is shown')
  const articles = findAll(inbox, node => node.type === 'article')
  assert.equal(articles.length, 3, 'approvals, needs_human and waiting_external merge into one list')
  const inboxText = stringsOf(inbox).join('')
  assert.ok(inboxText.includes('need info'))
  assert.ok(inboxText.includes('run interrupted'))
  assert.ok(inboxText.includes('looks fine'))
  assert.ok(inboxText.includes('@eve'))
  assert.ok(inboxText.includes('Issue #7'))
  assert.ok(inboxText.includes('inbox.approve'))
  assert.ok(inboxText.includes('status.needsHuman'))
  assert.ok(inboxText.includes('inbox.external'))
  assert.ok(findAll(inbox, node => node.type === 'a' && node.props.href === 'https://github.com/o/r/issues/7').length === 1)
  assert.equal(findAll(inbox, node => textOf(node.props?.children) === 'status.reject').length, 1, 'approval has a reject button')
  assert.equal(findAll(inbox, node => textOf(node.props?.children) === 'status.approve').length, 1)
  assert.equal(findAll(inbox, node => textOf(node.props?.children) === 'status.requeue').length, 2)
})

test('overview inbox filters by type and shows the matching empty state', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: { workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r' }] },
    revision: 'r1', writable: true, options: {}, credentials: {},
    status: {
      ready: true, bindings: [], activeRuns: 0, queuedRuns: 0, bots: [],
      waitingTickets: [
        { ticketId: 't1', workspaceId: 'w1', state: 'waiting_external', objectType: 'issue', number: 2, repository: 'o/r', title: 'Wait', waitReason: 'need info' },
      ],
      awaitingApproval: [],
    },
  }
  const ctx = makeCtx(async (_channel, endpoint) => (endpoint === 'describe' ? { ok: true, value: state } : { ok: true, value: {} }))
  mod.apply(ctx)
  const { tree: loaded, element } = await renderMainPanel(react, ctx, 'overview')
  let tree = loaded

  const select = () => findAll(tree, node => node.props?.['aria-label'] === 'inbox.filter')[0]
  assert.ok(select(), 'type filter is shown')
  assert.deepEqual(findAll(select(), node => node.type === 'option').map(option => option.props.value),
    ['all', 'approval', 'human', 'external'])

  select().props.onChange({ currentTarget: { value: 'approval' } })
  tree = await react.render(element)
  assert.equal(findAll(tree, node => node.type === 'article').length, 0)
  assert.ok(stringsOf(tree).join('').includes('inbox.filtered'), 'filtered empty state when the list has items')
  select().props.onChange({ currentTarget: { value: 'external' } })
  tree = await react.render(element)
  assert.equal(findAll(tree, node => node.type === 'article').length, 1)
})

test('an empty inbox shows the nothing-to-do state', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: { workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r' }] },
    revision: 'r1', writable: true, options: {}, credentials: {},
    status: { ready: true, bindings: [], activeRuns: 0, queuedRuns: 0, bots: [], waitingTickets: [], awaitingApproval: [] },
  }
  const ctx = makeCtx(async (_channel, endpoint) => (endpoint === 'describe' ? { ok: true, value: state } : { ok: true, value: {} }))
  mod.apply(ctx)
  const { tree } = await renderMainPanel(react, ctx, 'overview')
  const inbox = findAll(tree, node => node.props?.className === 'wsa-section wsa-inbox')[0]
  assert.ok(stringsOf(inbox).join('').includes('inbox.empty'))
})

test('workspace status table aggregates bots, counts runs and jumps to the workspace form', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: {
      workspaces: [
        { workspacePath: '/tmp/w1', repository: 'o/r1', forge: 'github' },
        { workspacePath: '/tmp/w2', repository: 'o/r2', forge: 'github' },
      ],
    },
    revision: 'r1', writable: true,
    options: { workspaces: [{ id: 'w1', path: '/tmp/w1', title: 'Alpha' }, { id: 'w2', path: '/tmp/w2', title: 'Beta' }] },
    credentials: {},
    status: {
      ready: true, activeRuns: 1, queuedRuns: 0,
      bindings: [
        { workspaceId: 'w1', workspacePath: '/tmp/w1', repository: 'o/r1', enabled: true, activeRuns: 1, queuedRuns: 2 },
        { workspaceId: 'w2', workspacePath: '/tmp/w2', repository: 'o/r2', enabled: true, activeRuns: 0, queuedRuns: 0 },
      ],
      bots: [
        { botId: 'bot-one', workspaceId: 'w1', platform: 'dingtalk', status: 'running' },
        { botId: 'bot-two', workspaceId: 'w1', platform: 'ilink', status: 'failed' },
      ],
    },
  }
  const ctx = makeCtx(async (_channel, endpoint) => (endpoint === 'describe' ? { ok: true, value: state } : { ok: true, value: {} }))
  mod.apply(ctx)
  const { tree: loaded, element } = await renderMainPanel(react, ctx, 'overview')
  let tree = loaded

  const table = findAll(tree, node => node.props?.className === 'wsa-section wsa-projects')[0]
  assert.ok(table, 'workspace status table is shown')
  const caps = findAll(table, node => node.props?.className === 'wsa-columns').map(node => stringsOf(node).join(''))
  assert.deepEqual(caps, ['status.activeRuns', 'status.queuedRuns'])
  const rows = findAll(table, node => node.props?.className === 'wsa-status-workspace')
  assert.equal(rows.length, 2)
  const rowText = row => stringsOf(row).join('')
  assert.ok(rowText(rows[0]).includes('Alpha'))
  assert.ok(rowText(rows[0]).includes('o/r1'))
  assert.ok(rowText(rows[0]).includes('bot-one'))
  assert.ok(rowText(rows[0]).includes('bot-two'))
  assert.equal(rowText(rows[1]).includes('bot-one'), false, 'the bot belongs only to its own workspace row')
  assert.ok(rowText(rows[1]).includes('status.noBot'))
  assert.equal(findAll(rows[0], node => node.props?.['data-state-dot'] === 'done').length, 1)
  assert.equal(findAll(rows[0], node => node.props?.['data-state-dot'] === 'error').length, 1)
  const counts = findAll(rows[0], node => node.props?.className === 'wsa-count')
  assert.deepEqual(counts.map(node => node.props.children[0]), [1, 2])
  assert.equal(counts[0].props['data-empty'], false)
  assert.equal(findAll(rows[1], node => node.props?.className === 'wsa-count').every(node => node.props['data-empty'] === true), true)
  assert.equal(findAll(table, node => node.props?.['data-icon'] === 'IconFolderCloseRegular').length, 2)

  // Clicking a row opens the Workspaces tab with that card expanded.
  const rowButton = findAll(rows[1], node => node.type === 'button')[0]
  await rowButton.props.onClick()
  tree = await react.render(element)
  assert.equal(findAll(tree, node => node.props?.role === 'tab').find(node => node.props['data-tab'] === 'workspaces').props['aria-selected'], 'true')
  const cardToggles = findAll(tree, node => node.type === 'button' && node.props['aria-expanded'] !== undefined
    && /-w-\d+-panel$/.test(String(node.props['aria-controls'])))
  assert.equal(cardToggles.length, 2, 'one card toggle per workspace')
  assert.equal(cardToggles[0].props['aria-expanded'], 'false')
  assert.equal(cardToggles[1].props['aria-expanded'], 'true', 'the clicked workspace is expanded')
})

test('workspace status table shows an empty state with no bound workspace', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: { workspaces: [] },
    revision: 'r1', writable: true, options: {}, credentials: {},
    status: { ready: true, bindings: [], activeRuns: 0, queuedRuns: 0, bots: [] },
  }
  const ctx = makeCtx(async (_channel, endpoint) => (endpoint === 'describe' ? { ok: true, value: state } : { ok: true, value: {} }))
  mod.apply(ctx)
  const { tree } = await renderMainPanel(react, ctx, 'overview')
  const table = findAll(tree, node => node.props?.className === 'wsa-section wsa-projects')[0]
  assert.ok(stringsOf(table).join('').includes('workspaces.empty'))
})

test('the save bar is hidden while clean and appears with unsaved edits', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: { workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r' }] },
    revision: 'r1', writable: true, options: {}, credentials: {},
    status: { ready: true, bindings: [], activeRuns: 0, queuedRuns: 0, bots: [] },
  }
  const ctx = makeCtx(async (_channel, endpoint) => (endpoint === 'describe' ? { ok: true, value: state } : { ok: true, value: {} }))
  mod.apply(ctx)
  const { tree: loaded, element } = await renderMainPanel(react, ctx, 'workspaces')
  let tree = loaded
  const savebar = () => findAll(tree, node => node.props?.className === 'wsa-savebar')[0]
  assert.ok(savebar(), 'save bar node is rendered')
  assert.equal(savebar().props.hidden, true, 'clean form hides the save bar')
  field(tree, 0, 'repository').props.onChange({ currentTarget: { value: 'o/r2' } })
  tree = await react.render(element)
  assert.equal(savebar().props.hidden, false, 'dirty form shows the save bar')
  assert.ok(button(tree, 'save.save'))
})

test('settings sections are ordered poll, auto-archive, prompts and update', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: { workspaces: [] },
    revision: 'r1', writable: true, options: {}, credentials: {},
    status: { ready: true, bindings: [], activeRuns: 0, queuedRuns: 0, bots: [] },
  }
  const ctx = makeCtx(async (_channel, endpoint) => (endpoint === 'describe' ? { ok: true, value: state } : { ok: true, value: {} }))
  mod.apply(ctx)
  const { tree } = await renderMainPanel(react, ctx, 'settings')
  const headings = findAll(tree, node => typeof node.props?.className === 'string' && node.props.className === 'wsa-heading')
    .map(node => stringsOf(node).join(''))
  assert.deepEqual(headings, ['poll.title', 'autoArchive.title', 'prompts.title', 'update.title'])
})

test('prompts list the placeholder variables per role and keep the im-only ones', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: { workspaces: [], prompts: {} },
    revision: 'r1', writable: true, options: {}, credentials: {}, status: { ready: false },
    defaultPrompts: { worker: 'W', review: 'R', triage: 'T', task: 'TA', im: 'M', release: 'REL' },
  }
  const ctx = makeCtx(async (_channel, endpoint) => (endpoint === 'describe' ? { ok: true, value: state } : { ok: true, value: {} }))
  mod.apply(ctx)
  const { tree: loaded, element } = await renderMainPanel(react, ctx, 'settings')
  let tree = loaded

  const toggles = findAll(tree, node => node.type === 'button' && node.props['aria-expanded'] !== undefined)
  assert.equal(toggles.length, 7)
  for (const toggle of toggles) toggle.props.onClick()
  tree = await react.render(element)
  const section = findAll(tree, node => node.props?.className === 'wsa-section' && stringsOf(node).join('').includes('prompts.title'))[0]
  const panels = findAll(section, node => typeof node.props?.id === 'string' && /-prompt-(worker|review|triage|task|im|release|epic)-panel$/.test(node.props.id))
  assert.equal(panels.length, 7, 'one panel per prompt role')
  for (const panel of panels) {
    const text = stringsOf(panel).join('')
    assert.ok(text.includes('prompts.variables'))
    for (const variable of ['{repository}', '{baseBranch}', '{worktreePath}', '{branch}', '{runId}', '{ticketId}', '{ticketNumber}', '{ticketTitle}', '{eventKind}']) {
      assert.ok(text.includes(variable), `${panel.props.id} lists ${variable}`)
    }
    const im = panel.props.id.endsWith('-prompt-im-panel')
    for (const variable of ['{platform}', '{conversationType}', '{conversationId}', '{sender}', '{replyTargetRef}', '{text}']) {
      assert.equal(text.includes(variable), im, `${panel.props.id} ${im ? 'includes' : 'omits'} IM variable ${variable}`)
    }
    const release = panel.props.id.endsWith('-prompt-release-panel')
    for (const variable of ['{targetVersion}', '{targetTag}', '{currentVersion}', '{currentTag}']) {
      assert.equal(text.includes(variable), release, `${panel.props.id} ${release ? 'includes' : 'omits'} release variable ${variable}`)
    }
    assert.ok(text.includes('prompts.reset'))
  }
  // Collapsing shows an icon chevron rather than a text arrow.
  const toggle = findAll(tree, node => node.type === 'button' && node.props['aria-expanded'] !== undefined)[0]
  assert.equal(findAll(toggle, node => node.props?.['data-icon'] === 'IconChevronDownOutlineRegular').length, 1)
})

test('the update section polls describe every 5 seconds while a reload is pending', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const pending = { supported: true, available: false, current: 'c', latest: 'c', pendingReload: { installed: '0.33.0', at: 't' } }
  const state = {
    config: { workspaces: [] },
    revision: 'r1', writable: true, options: {}, credentials: {},
    status: { ready: true, bindings: [], activeRuns: 0, queuedRuns: 0, bots: [] },
    update: pending,
  }
  let describes = 0
  const ctx = makeCtx(async (_channel, endpoint) => {
    if (endpoint === 'describe') { describes += 1; return { ok: true, value: structuredClone(state) } }
    return { ok: true, value: {} }
  })
  // Capture the delayed poll without waiting five real seconds.
  const timeouts = []
  const realSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 5000) { timeouts.push(fn); return { unref() {} } }
    return realSetTimeout(fn, ms, ...args)
  }
  try {
    mod.apply(ctx)
    const { tree } = await renderMainPanel(react, ctx, 'settings')
    assert.ok(stringsOf(tree).join('').includes('update.pendingReload'))
    assert.ok(timeouts.length >= 1, 'a delayed describe poll is scheduled')
    const before = describes
    state.update = { ...pending, pendingReload: null }
    timeouts.shift()()
    await settle()
    await settle()
    assert.equal(describes, before + 1, 'the scheduled poll reads describe once')
    const updated = await react.render(react.React.createElement(ctx.slots.find('main').comp, { t: noopT }))
    assert.ok(!JSON.stringify(updated).includes('update.pendingReload'), 'the pending notice clears once the reload finishes')
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
})

test('header is sticky with a tablist, refresh button and add-workspace button hidden on settings', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: { workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r' }] },
    revision: 'r1', writable: true, options: {}, credentials: {},
    status: { ready: true, bindings: [], activeRuns: 0, queuedRuns: 0, bots: [] },
  }
  const ctx = makeCtx(async (_channel, endpoint) => (endpoint === 'describe' ? { ok: true, value: state } : { ok: true, value: {} }))
  mod.apply(ctx)
  const { tree: loaded, element } = await renderMainPanel(react, ctx, 'overview')
  let tree = loaded

  const header = findAll(tree, node => node.props?.className === 'wsa-header')[0]
  assert.ok(header, 'sticky header is rendered')
  assert.ok(findAll(header, node => node.props?.role === 'tablist').length === 1)
  assert.ok(findAll(header, node => node.props?.['aria-label'] === 'refresh').length === 1)
  assert.ok(findAll(header, node => node.props?.['aria-label'] === 'workspaces.add').length === 1)

  tree = await switchTab(react, element, tree, 'settings')
  assert.equal(findAll(tree, node => node.props?.['aria-label'] === 'workspaces.add').length, 0, 'no add button on settings')
})

test('workspace cards group advanced fields into four <details> sections', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: { workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github' }] },
    revision: 'r1', writable: true, options: {}, credentials: {},
    status: { ready: true, bindings: [], activeRuns: 0, queuedRuns: 0, bots: [] },
  }
  const ctx = makeCtx(async (_channel, endpoint) => (endpoint === 'describe' ? { ok: true, value: state } : { ok: true, value: {} }))
  mod.apply(ctx)
  const { tree: loaded, element } = await renderMainPanel(react, ctx, 'workspaces')
  let tree = loaded
  const toggle = findAll(tree, node => node.type === 'button' && node.props['aria-expanded'] === 'false' && String(node.props['aria-controls']).includes('-w-0-panel'))[0]
  toggle.props.onClick()
  tree = await react.render(element)
  const card = findAll(tree, node => node.props?.className === 'wsa-card')[0]
  const details = findAll(card, node => node.type === 'details')
  assert.equal(details.length, 4)
  const summaries = details.map(node => stringsOf(findAll(node, child => child.type === 'summary')[0]).join(''))
  assert.deepEqual(summaries, ['panel.network', 'panel.rules', 'panel.execution', 'panel.release'])
  // The top-level grid keeps path, repository, forge, base branch and host.
  for (const name of ['workspacePath', 'repository', 'forge', 'baseBranch', 'host']) {
    assert.ok(field(tree, 0, name), `${name} stays in the top-level grid`)
  }
})

test('clicking a workspace status row focuses and scrolls to its form toggle', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: { workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r1', forge: 'github' }] },
    revision: 'r1', writable: true, options: {}, credentials: {},
    status: {
      ready: true, activeRuns: 0, queuedRuns: 0, bots: [],
      bindings: [{ workspaceId: 'w1', workspacePath: '/tmp/w1', repository: 'o/r1', enabled: true, activeRuns: 0, queuedRuns: 0 }],
    },
  }
  const ctx = makeCtx(async (_channel, endpoint) => (endpoint === 'describe' ? { ok: true, value: state } : { ok: true, value: {} }))
  mod.apply(ctx)
  const { tree: loaded } = await renderMainPanel(react, ctx, 'overview')
  const row = findAll(loaded, node => node.props?.className === 'wsa-status-workspace')[0]
  const calls = []
  const looked = []
  const fakeToggle = {
    focus: (opts) => calls.push(['focus', opts]),
    scrollIntoView: (opts) => calls.push(['scrollIntoView', opts]),
  }
  const savedWindow = { raf: globalThis.window.requestAnimationFrame, doc: globalThis.document.getElementById }
  try {
    globalThis.window.requestAnimationFrame = fn => { fn(); return 1 }
    globalThis.document.getElementById = id => {
      looked.push(id)
      return id.endsWith('-w-0-toggle') ? fakeToggle : null
    }
    findAll(row, node => node.type === 'button')[0].props.onClick()
    assert.equal(looked.length, 1)
    assert.ok(looked[0].endsWith('-w-0-toggle'), 'looks up the first workspace card toggle')
    assert.deepEqual(calls, [['focus', { preventScroll: true }], ['scrollIntoView', { block: 'start', container: 'nearest' }]])
  } finally {
    globalThis.window.requestAnimationFrame = savedWindow.raf
    globalThis.document.getElementById = savedWindow.doc
  }
})

test('a failed refresh shows an error and the next refresh clears it', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  let fail = true
  const state = {
    config: { workspaces: [] },
    revision: 'r1', writable: true, options: {}, credentials: {},
    status: { ready: true, bindings: [], activeRuns: 0, queuedRuns: 0, bots: [] },
  }
  const ctx = makeCtx(async (_channel, endpoint) => {
    if (endpoint === 'describe') {
      if (fail) return { ok: false, error: { code: 'x', message: 'offline' } }
      return { ok: true, value: state }
    }
    return { ok: true, value: {} }
  })
  mod.apply(ctx)
  const { tree: loaded, element } = await renderMainPanel(react, ctx, 'overview')
  let tree = loaded
  // Initial load failed; retry to get a ready page.
  fail = false
  button(tree, 'retry').props.onClick()
  await settle()
  tree = await react.render(element)
  await settle()
  tree = await react.render(element)
  assert.ok(findAll(tree, node => node.props?.className === 'wsa-summary').length > 0)

  fail = true
  const refresh = findAll(tree, node => node.props?.['aria-label'] === 'refresh')[0]
  await refresh.props.onClick()
  await settle()
  tree = await react.render(element)
  assert.ok(findAll(tree, node => node.props?.role === 'alert' && node.props?.className === 'wsa-error').some(node => stringsOf(node).join('').includes('panel.refreshError')))
  fail = false
  await findAll(tree, node => node.props?.['aria-label'] === 'refresh')[0].props.onClick()
  await settle()
  tree = await react.render(element)
  assert.equal(findAll(tree, node => node.props?.role === 'alert' && node.props?.className === 'wsa-error').length, 0)
})

test('duration fields show human-readable values and save readable input as milliseconds', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: {
      pollIntervalMs: 60000,
      workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', sessionTimeoutMs: 86400000 }],
    },
    revision: 'rev-1', writable: true, options: {}, credentials: {}, status: { ready: false },
  }
  const saves = []
  const ctx = makeCtx(async (_channel, endpoint, payload) => {
    if (endpoint === 'describe') return { ok: true, value: state }
    if (endpoint === 'save') { saves.push(payload); return { ok: true, value: { saved: true } } }
    return { ok: true, value: {} }
  })
  mod.apply(ctx)
  const { tree: loadedTree, element } = await renderMainPanel(react, ctx, 'settings')
  let tree = loadedTree
  const pollInput = () => findAll(tree, node => typeof node.props?.id === 'string' && node.props.id.endsWith('-pollIntervalMs'))[0]
  assert.equal(pollInput().props.value, '1m', 'default poll interval is shown as 1m')
  pollInput().props.onChange({ currentTarget: { value: '1h30m' } })
  tree = await react.render(element)
  assert.equal(pollInput().props['aria-invalid'], undefined, 'a combined duration is valid')
  tree = await switchTab(react, element, tree, 'workspaces')
  assert.equal(field(tree, 0, 'sessionTimeoutMs').props.value, '24h', '24 hours is shown as 24h')
  field(tree, 0, 'sessionTimeoutMs').props.onChange({ currentTarget: { value: '60m' } })
  tree = await react.render(element)
  await button(tree, 'save.save').props.onClick()
  await settle()
  assert.equal(saves.length, 1)
  assert.equal(saves[0].config.pollIntervalMs, 90 * 60 * 1000)
  assert.equal(saves[0].config.workspaces[0].sessionTimeoutMs, 3600000)
})

test('duration fields accept 0 and plain milliseconds and keep their special meanings', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: {
      pollIntervalMs: 0,
      workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r' }],
    },
    revision: 'rev-1', writable: true, options: {}, credentials: {}, status: { ready: false },
  }
  const saves = []
  const ctx = makeCtx(async (_channel, endpoint, payload) => {
    if (endpoint === 'describe') return { ok: true, value: state }
    if (endpoint === 'save') { saves.push(payload); return { ok: true, value: { saved: true } } }
    return { ok: true, value: {} }
  })
  mod.apply(ctx)
  const { tree: loadedTree, element } = await renderMainPanel(react, ctx, 'settings')
  let tree = loadedTree
  const pollInput = () => findAll(tree, node => typeof node.props?.id === 'string' && node.props.id.endsWith('-pollIntervalMs'))[0]
  assert.equal(pollInput().props.value, '0', '0 (polling off) is shown as 0')
  pollInput().props.onChange({ currentTarget: { value: '0ms' } })
  tree = await react.render(element)
  assert.equal(pollInput().props['aria-invalid'], undefined)
  tree = await switchTab(react, element, tree, 'workspaces')
  await button(tree, 'save.save').props.onClick()
  await settle()
  assert.equal(saves.length, 1)
  assert.equal(saves[0].config.pollIntervalMs, 0)
})

test('duration fields show a field-level error for invalid input and never save a wrong value', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: {
      workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', sessionTimeoutMs: 3600000 }],
    },
    revision: 'rev-1', writable: true, options: {}, credentials: {}, status: { ready: false },
  }
  const saves = []
  const ctx = makeCtx(async (_channel, endpoint, payload) => {
    if (endpoint === 'describe') return { ok: true, value: state }
    if (endpoint === 'save') { saves.push(payload); return { ok: true, value: { saved: true } } }
    return { ok: true, value: {} }
  })
  mod.apply(ctx)
  const { tree: loadedTree, element } = await renderMainPanel(react, ctx, 'workspaces')
  let tree = loadedTree
  const fieldError = (name) => {
    const id = field(tree, 0, name).props.id
    const wrapper = findAll(tree, node => node.props?.className === 'wsa-field'
      && findAll(node, child => child.props?.id === id).length > 0)[0]
    return findAll(wrapper, node => node.props?.className === 'wsa-error')[0]
  }
  for (const bad of ['abc', '10x', '', '-5s']) {
    field(tree, 0, 'sessionTimeoutMs').props.onChange({ currentTarget: { value: bad } })
    tree = await react.render(element)
    assert.equal(field(tree, 0, 'sessionTimeoutMs').props['aria-invalid'], 'true', `invalid ${JSON.stringify(bad)}`)
    assert.ok(fieldError('sessionTimeoutMs'), `field error shown for ${JSON.stringify(bad)}`)
  }
  // sessionTimeoutMs keeps its minimum of 1 ms.
  field(tree, 0, 'sessionTimeoutMs').props.onChange({ currentTarget: { value: '0s' } })
  tree = await react.render(element)
  assert.equal(field(tree, 0, 'sessionTimeoutMs').props['aria-invalid'], 'true', 'sessionTimeoutMs keeps its minimum of 1')
  assert.ok(fieldError('sessionTimeoutMs'))
  field(tree, 0, 'sessionTimeoutMs').props.onChange({ currentTarget: { value: '1s' } })
  tree = await react.render(element)
  assert.equal(field(tree, 0, 'sessionTimeoutMs').props['aria-invalid'], undefined)

  // An invalid value is passed through unchanged, so the Host rejects it with
  // a field error instead of the panel silently storing NaN or a default.
  field(tree, 0, 'sessionTimeoutMs').props.onChange({ currentTarget: { value: 'abc' } })
  tree = await react.render(element)
  await button(tree, 'save.save').props.onClick()
  await settle()
  assert.equal(saves.length, 1)
  assert.equal(saves[0].config.workspaces[0].sessionTimeoutMs, 'abc')
})

test('the poll interval field shows a field-level error for invalid durations', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: { pollIntervalMs: 60000, workspaces: [] },
    revision: 'rev-1', writable: true, options: {}, credentials: {}, status: { ready: false },
  }
  const ctx = makeCtx(async (_channel, endpoint) => {
    if (endpoint === 'describe') return { ok: true, value: state }
    if (endpoint === 'save') return { ok: true, value: { saved: true } }
    return { ok: true, value: {} }
  })
  mod.apply(ctx)
  const { tree: loadedTree, element } = await renderMainPanel(react, ctx, 'settings')
  let tree = loadedTree
  const pollInput = () => findAll(tree, node => typeof node.props?.id === 'string' && node.props.id.endsWith('-pollIntervalMs'))[0]
  for (const bad of ['abc', '10x', '', '-5s']) {
    pollInput().props.onChange({ currentTarget: { value: bad } })
    tree = await react.render(element)
    assert.equal(pollInput().props['aria-invalid'], 'true', `invalid ${JSON.stringify(bad)}`)
    const wrapper = findAll(tree, node => node.props?.className === 'wsa-field'
      && findAll(node, child => child.props?.id === pollInput().props.id).length > 0)[0]
    assert.ok(findAll(wrapper, node => node.props?.className === 'wsa-error')[0], `field error shown for ${JSON.stringify(bad)}`)
  }
})

test('duration locale strings mention readable examples and remove the millisecond-only labels', () => {
  const react = makeReact()
  const mod = makeModule(react)
  const ctx = makeCtx(async () => ({ ok: true, value: {} }))
  mod.apply(ctx)
  const { zh, en } = ctx.locale.dicts[0].dict
  for (const dict of [zh, en]) {
    for (const key of ['poll.interval', 'poll.hint', 'field.sessionTimeoutMs', 'field.sessionTimeoutMsHint', 'duration.invalid', 'duration.tooSmall']) {
      assert.equal(typeof dict[key], 'string', key)
      assert.notEqual(dict[key], '', key)
    }
  }
  assert.ok(!zh['poll.interval'].includes('毫秒'))
  assert.ok(!en['poll.interval'].includes('(ms)'))
  assert.ok(!zh['field.sessionTimeoutMs'].includes('毫秒'))
  assert.ok(!en['field.sessionTimeoutMs'].includes('(ms)'))
  assert.ok(!zh['field.sessionTimeoutMsHint'].includes('86400000'))
  assert.ok(!en['field.sessionTimeoutMsHint'].includes('86400000'))
  assert.ok(zh['duration.invalid'].includes('30s'))
  assert.ok(en['duration.invalid'].includes('30s'))
})

test('the workspace card has no API URL field; saving sends the host without apiUrl', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: {
      workspaces: [{
        workspacePath: '/tmp/w1', repository: 'g/p', forge: 'gitlab', host: 'http://10.190.128.13/', triggerLabels: [],
        apiUrl: 'http://10.190.128.13/api/v4',
      }],
    },
    revision: 'rev-1', writable: true, options: {}, credentials: {}, status: { ready: false },
  }
  const saves = []
  const ctx = makeCtx(async (_channel, endpoint, payload) => {
    if (endpoint === 'describe') return { ok: true, value: state }
    if (endpoint === 'save') { saves.push(payload); return { ok: true, value: { saved: true } } }
    return { ok: true, value: {} }
  })
  mod.apply(ctx)
  const { tree: loaded, element } = await renderMainPanel(react, ctx, 'workspaces')
  let tree = loaded
  findAll(tree, node => node.type === 'button' && node.props['aria-expanded'] === 'false' && String(node.props['aria-controls']).includes('-w-0-panel'))[0].props.onClick()
  tree = await react.render(element)
  assert.equal(field(tree, 0, 'apiUrl'), undefined, 'the API URL field is not rendered')
  const dict = ctx.locale.dicts[0].dict
  for (const lang of ['zh', 'en']) {
    assert.equal(dict[lang]['field.apiUrl'], undefined, `${lang}: the apiUrl label is removed`)
    assert.equal(dict[lang]['field.apiUrlHint'], undefined, `${lang}: the apiUrl hint is removed`)
  }
  assert.ok(field(tree, 0, 'host'), 'the host field stays')
  const hint = findAll(tree, node => node.props?.className === 'wsa-hint' && textOf(node.props.children).includes('field.hostHint'))
  assert.ok(hint.length > 0, 'the host hint explains automatic derivation')
  field(tree, 0, 'host').props.onChange({ currentTarget: { value: 'git.example.com:8080' } })
  tree = await react.render(element)
  await button(tree, 'save.save').props.onClick()
  await settle()
  assert.equal(saves.length, 1)
  assert.equal(saves[0].config.workspaces[0].host, 'git.example.com:8080')
  assert.equal('apiUrl' in saves[0].config.workspaces[0], false, 'a save never writes apiUrl')
})

test('a malformed host shows a field-level error so no broken URL is derived', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: { workspaces: [{ workspacePath: '/tmp/w1', repository: 'g/p', forge: 'gitlab', host: 'git.example.com', triggerLabels: [] }] },
    revision: 'rev-1', writable: true, options: {}, credentials: {}, status: { ready: false },
  }
  const ctx = makeCtx(async (_channel, endpoint) => (endpoint === 'describe' ? { ok: true, value: state } : { ok: true, value: {} }))
  mod.apply(ctx)
  const { tree: loaded, element } = await renderMainPanel(react, ctx, 'workspaces')
  let tree = loaded
  findAll(tree, node => node.type === 'button' && node.props['aria-expanded'] === 'false' && String(node.props['aria-controls']).includes('-w-0-panel'))[0].props.onClick()
  tree = await react.render(element)
  const hostError = () => {
    const id = field(tree, 0, 'host').props.id
    const wrapper = findAll(tree, findNode => findNode.props?.className === 'wsa-field'
      && findAll(findNode, child => child.props?.id === id).length > 0)[0]
    return findAll(wrapper, node => node.props?.className === 'wsa-error')[0]
  }
  assert.equal(hostError(), undefined, 'a valid host has no error')
  for (const bad of ['ftp://x', 'git example.com']) {
    field(tree, 0, 'host').props.onChange({ currentTarget: { value: bad } })
    tree = await react.render(element)
    assert.equal(field(tree, 0, 'host').props['aria-invalid'], 'true', bad)
    assert.ok(hostError(), `host error shown for ${JSON.stringify(bad)}`)
  }
  for (const ok of ['git.example.com', 'http://10.190.128.13/', 'git.example.com:8080', 'https://x/gitlab']) {
    field(tree, 0, 'host').props.onChange({ currentTarget: { value: ok } })
    tree = await react.render(element)
    assert.equal(field(tree, 0, 'host').props['aria-invalid'], undefined, ok)
    assert.equal(hostError(), undefined, ok)
  }
})


test('overview lists each Epic with its subs, states, dependencies and PR links', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const ctx = makeCtx(async (_channel, endpoint) => {
    if (endpoint === 'describe') {
      return {
        ok: true,
        value: {
          config: { workspaces: [] },
          revision: 'r1',
          writable: true,
          options: {},
          credentials: {},
          status: {
            ready: true, bindings: [], bots: [], activeRuns: 0, queuedRuns: 0,
            epics: [{
              epicId: 'w1|w1|o/r|issue|7',
              workspaceId: 'w1',
              ticketId: 'w1|o/r|issue|7',
              number: 7,
              repository: 'o/r',
              title: 'Split the login flow',
              state: 'running',
              branch: 'agent/issue-7',
              baseBranch: 'main',
              prNumber: 30,
              prUrl: 'https://github.com/o/r/pull/30',
              url: 'https://github.com/o/r/issues/7',
              subs: [
                { key: '01', title: 'Extract the session store', state: 'merged', dependsOn: [], attempts: 1, number: 11, prNumber: 21, prUrl: 'https://github.com/o/r/pull/21' },
                { key: '02', title: 'Add the cookie adapter', state: 'awaiting_review', dependsOn: ['01'], attempts: 2, number: 12, prNumber: 22, prUrl: 'https://github.com/o/r/pull/22' },
                { key: '03', title: 'Cover the migration', state: 'pending', dependsOn: ['01', '02'], attempts: 0, number: null, prNumber: null, prUrl: '' },
              ],
            }],
          },
        },
      }
    }
    return { ok: true, value: {} }
  })
  mod.apply(ctx)
  const { tree } = await renderMainPanel(react, ctx, 'overview')

  const section = findAll(tree, node => node.props?.className === 'wsa-section wsa-epics')[0]
  assert.ok(section, 'the Epic section is its own section on the overview')
  assert.ok(stringsOf(section).includes('epic.title'), 'the section has a heading')
  assert.ok(stringsOf(section).includes('Split the login flow'), 'the Epic title comes from its Issue')
  assert.ok(stringsOf(section).includes('epic.state.running'), 'the Epic state is labelled')
  const links = findAll(section, node => node.type === 'a').map(node => node.props.href)
  assert.ok(links.includes('https://github.com/o/r/issues/7'), 'the Epic Issue is linked')
  assert.ok(links.includes('https://github.com/o/r/pull/30'), 'the Epic own PR is linked')

  const subs = findAll(section, node => node.props?.className === 'wsa-sub')
  assert.equal(subs.length, 3, 'one row per sub, in plan order')
  const subText = subs.map(node => stringsOf(node).join(' '))
  assert.ok(subText[0].includes('01') && subText[0].includes('Extract the session store'), subText[0])
  assert.ok(subText[1].includes('Add the cookie adapter'), subText[1])
  assert.ok(subText[1].includes('epic.sub.deps') && subText[1].includes('01'), 'a dependent sub names its deps')
  assert.ok(subText[2].includes('02'), subText[2])
  assert.ok(subText[0].includes('epic.sub.none'), 'a sub with no dependency says so')
  assert.ok(subText[1].includes('epic.state.awaiting_review'), 'each sub shows its state')
  assert.ok(subText[1].includes('epic.sub.attempts'), 'each sub shows its attempts')
  const subLinks = findAll(section, node => node.type === 'a').map(node => node.props.href)
  assert.ok(subLinks.includes('https://github.com/o/r/pull/21'), 'each sub PR is linked')
})

test('the Epic section is omitted when no Epic exists', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const ctx = makeCtx(async (_channel, endpoint) => (endpoint === 'describe'
    ? {
        ok: true,
        value: {
          config: { workspaces: [] }, revision: 'r1', writable: true, options: {}, credentials: {},
          status: { ready: true, bindings: [], bots: [], activeRuns: 0, queuedRuns: 0, epics: [] },
        },
      }
    : { ok: true, value: {} }))
  mod.apply(ctx)
  const { tree } = await renderMainPanel(react, ctx, 'overview')
  assert.equal(findAll(tree, node => node.props?.className === 'wsa-section wsa-epics').length, 0,
    'no Epic means no empty section')
})

test('an Epic that needs a human is shown, falling back to its Issue reference for a missing title', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const ctx = makeCtx(async (_channel, endpoint) => (endpoint === 'describe'
    ? {
        ok: true,
        value: {
          config: { workspaces: [] }, revision: 'r1', writable: true, options: {}, credentials: {},
          status: {
            ready: true, bindings: [], bots: [], activeRuns: 0, queuedRuns: 0,
            epics: [{
              epicId: 'w1|w1|o/r|issue|9', workspaceId: 'w1', ticketId: 'w1|o/r|issue|9', number: 9,
              repository: 'o/r', title: '', state: 'needs_human', branch: 'agent/issue-9', baseBranch: 'main',
              prNumber: null, prUrl: '', url: '', subs: [],
            }],
          },
        },
      }
    : { ok: true, value: {} }))
  mod.apply(ctx)
  const { tree } = await renderMainPanel(react, ctx, 'overview')
  const section = findAll(tree, node => node.props?.className === 'wsa-section wsa-epics')[0]
  assert.ok(section, 'an Epic that needs a human is shown')
  const text = stringsOf(section).join(' ')
  assert.ok(text.includes('epic.state.needs_human'))
  assert.ok(text.includes('#9'), text)
  // Its Issue has no link in this workspace, so no anchor is rendered.
  assert.equal(findAll(section, node => node.type === 'a').length, 0)
})

test('Epic and sub state labels exist in both languages', () => {
  const react = makeReact()
  const mod = makeModule(react)
  const ctx = makeCtx(async () => ({ ok: true, value: {} }))
  mod.apply(ctx)
  const { zh, en } = ctx.locale.dicts[0].dict
  const keys = [
    'epic.title', 'epic.issue', 'epic.pr', 'epic.sub.heading', 'epic.sub.none', 'epic.sub.deps', 'epic.sub.attempts',
    'epic.state.planning', 'epic.state.running', 'epic.state.pr_open', 'epic.state.done', 'epic.state.needs_human',
    'epic.state.cancelled', 'epic.state.pending', 'epic.state.awaiting_review', 'epic.state.rework',
    'epic.state.merged', 'epic.state.abandoned', 'epic.state.blocked',
  ]
  for (const dict of [zh, en]) {
    for (const key of keys) {
      assert.equal(typeof dict[key], 'string', key)
      assert.notEqual(dict[key], '', key)
    }
  }
  assert.equal(zh['epic.title'], 'Epic 计划')
  assert.equal(zh['epic.sub.none'], '无依赖')
  assert.equal(zh['epic.state.needs_human'], '需人工核对')
  assert.equal(en['epic.sub.none'], 'no deps')
  assert.equal(en['epic.state.awaiting_review'], 'Awaiting review')
})

// --- A save says whether it took effect in place (#218) ---

async function saveAndReadNotice(applied) {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: {
      pollIntervalMs: 60000,
      workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github', triggerLabels: [] }],
    },
    revision: 'rev-1',
    writable: true,
    options: {}, credentials: {}, status: { ready: true, bindings: [], activeRuns: 0, queuedRuns: 0, bots: [] },
  }
  const ctx = makeCtx(async (_channel, endpoint, payload) => {
    if (endpoint === 'describe') return { ok: true, value: state }
    if (endpoint === 'save') {
      state.revision = `rev-${(payload?.config?.pollIntervalMs ?? 0) + 2}`
      return { ok: true, value: { saved: true, applied } }
    }
    return { ok: true, value: {} }
  })
  mod.apply(ctx)
  const { tree: loadedTree, element } = await renderMainPanel(react, ctx, 'settings')
  let tree = loadedTree
  const pollInput = () => findAll(tree, node => typeof node.props?.id === 'string' && node.props.id.endsWith('-pollIntervalMs'))[0]
  pollInput().props.onChange({ currentTarget: { value: '30000' } })
  tree = await react.render(element)
  await button(tree, 'save.save').props.onClick()
  await settle()
  await settle()
  tree = await react.render(element)
  return findAll(tree, node => node.props?.role === 'status')
    .map(node => textOf(node.props.children))
    .filter(text => text.includes('save.saved'))
}

test('a save that applies in place reports it took effect immediately, not a restart', async () => {
  const notices = await saveAndReadNotice('runtime')
  assert.ok(notices.length > 0, 'a notice is shown')
  assert.ok(notices.some(text => text === 'save.savedLive'), `live notice expected, got ${JSON.stringify(notices)}`)
  assert.equal(notices.some(text => text === 'save.saved'), false, 'no restart notice')
})

test('a save that reloads the plugin keeps the restart notice', async () => {
  const notices = await saveAndReadNotice('reload')
  assert.ok(notices.some(text => text === 'save.saved'), `restart notice expected, got ${JSON.stringify(notices)}`)
  assert.equal(notices.some(text => text === 'save.savedLive'), false, 'no immediate notice')
})

test('the save bar does not promise a restart before the save', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const state = {
    config: { workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r' }] },
    revision: 'rev-1', writable: true, options: {}, credentials: {}, status: { ready: false },
  }
  const ctx = makeCtx(async (_channel, endpoint) => {
    if (endpoint === 'describe') return { ok: true, value: state }
    return { ok: true, value: { saved: true, applied: 'runtime' } }
  })
  mod.apply(ctx)
  const { tree: cleanTree, element } = await renderMainPanel(react, ctx, 'settings')
  let tree = cleanTree
  const pollInput = () => findAll(tree, node => typeof node.props?.id === 'string' && node.props.id.endsWith('-pollIntervalMs'))[0]
  pollInput().props.onChange({ currentTarget: { value: '30000' } })
  tree = await react.render(element)
  const hints = findAll(tree, node => node.props?.role === 'status').map(node => textOf(node.props.children))
  // The harness binds `t` to the key, so the rendered hint is the dirty key.
  assert.ok(hints.includes('save.dirty'), `dirty hint expected, got ${JSON.stringify(hints)}`)
  assert.equal(button(tree, 'save.save').props.disabled, false)
})

test('the runtime-settings copy exists in both languages and names the immediate fields', () => {
  const react = makeReact()
  const mod = makeModule(react)
  const ctx = makeCtx(async () => ({ ok: true, value: {} }))
  mod.apply(ctx)
  const { zh, en } = ctx.locale.dicts[0].dict
  for (const dict of [zh, en]) {
    assert.equal(typeof dict['save.savedLive'], 'string')
    assert.equal(typeof dict['save.saved'], 'string')
    assert.notEqual(dict['save.savedLive'], dict['save.saved'], 'the two outcomes read differently')
    // The hint names the immediate runtime fields and the restart, instead of
    // claiming a restart is certain.
    assert.match(dict['general.pathHint'], /concurrency|并发/)
    assert.match(dict['general.pathHint'], /restart|重启/)
    assert.match(dict['save.dirty'], /restart|重启/)
  }
  assert.match(zh['save.savedLive'], /立即生效/)
  assert.match(en['save.savedLive'], /immediately/)
  assert.match(en['save.saved'], /restart/)
  assert.match(zh['save.saved'], /重启/)
  // Saving itself is no longer described as a restart.
  assert.doesNotMatch(zh['save.saving'], /重启/)
  assert.doesNotMatch(en['save.saving'], /restart/i)
})
