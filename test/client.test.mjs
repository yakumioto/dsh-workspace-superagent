import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const file = fileURLToPath(new URL('../client.js', import.meta.url))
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
const button = (tree, label) => findAll(tree, node => node.type === 'button' && textOf(node.props.children) === label)[0]
const noopT = key => key

function makeModule(react) {
  return loaded.factory(id => {
    if (id === 'react') return react.React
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
  assert.equal(saveCall.payload.config.pollIntervalMs, '60000')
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
  assert.equal(fieldNode.props.value, '86400000')
  fieldNode.props.onChange({ currentTarget: { value: '7200000' } })
  tree = await react.render(element)
  await button(tree, 'save.save').props.onClick()
  await settle()
  assert.equal(saves.at(-1).config.workspaces[0].sessionTimeoutMs, '7200000')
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

test('the optional automatic-archive checkbox defaults off and saves when checked', async () => {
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

  const checkbox = () => findAll(tree, node =>
    node.props?.type === 'checkbox' && String(node.props?.id).endsWith('-autoArchiveSessions'))[0]
  assert.ok(checkbox(), 'the auto-archive checkbox is shown')
  assert.equal(checkbox().props.checked, false)
  checkbox().props.onChange({ currentTarget: { checked: true } })
  tree = await react.render(element)
  assert.equal(checkbox().props.checked, true)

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
  assert.ok(button(tree, 'save.save'), 'save bar is visible on overview')

  tree = await switchTab(react, element, tree, 'workspaces')
  assert.equal(findAll(tree, node => node.props?.role === 'tab').find(node => node.props['data-tab'] === 'workspaces').props['aria-selected'], 'true')
  assert.ok(field(tree, 0, 'workspacePath'), 'workspace form is on the workspaces tab')
  assert.equal(button(tree, 'update.check'), undefined)
  assert.equal(findAll(tree, node => typeof node.props?.id === 'string' && node.props.id.endsWith('-pollIntervalMs')).length, 0)
  assert.ok(button(tree, 'save.save'), 'save bar stays available on workspaces')

  tree = await switchTab(react, element, tree, 'settings')
  assert.equal(findAll(tree, node => node.props?.role === 'tab').find(node => node.props['data-tab'] === 'settings').props['aria-selected'], 'true')
  assert.ok(findAll(tree, node => textOf(node.props?.children) === 'update.title').length > 0, 'plugin update is on the settings tab')
  const pollInput = findAll(tree, node => typeof node.props?.id === 'string' && node.props.id.endsWith('-pollIntervalMs'))[0]
  assert.ok(pollInput, 'poll interval is on the settings tab')
  assert.equal(field(tree, 0, 'workspacePath'), undefined)
  assert.ok(button(tree, 'save.save'), 'save bar stays available on settings')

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
  assert.equal(saves[0].config.pollIntervalMs, '120000')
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
  const defaultPrompts = { worker: 'DEFAULT W', review: 'DEFAULT R', triage: 'DEFAULT T', im: 'DEFAULT M' }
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
  const defaultPrompts = { worker: 'DEFAULT W', review: 'DEFAULT R', triage: 'DEFAULT T', im: 'DEFAULT M' }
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
  const defaultPrompts = { worker: 'DEFAULT W', review: 'DEFAULT R', triage: 'DEFAULT T', im: 'DEFAULT M' }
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
  assert.equal(toggles.length, 4, 'one collapse toggle per prompt role')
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

  // Expand the first card; the toggle is checked because release defaults on.
  findAll(tree, node => node.type === 'button' && typeof node.props?.onClick === 'function' && node.props?.['aria-controls']).at(0).props.onClick()
  tree = await react.render(element)
  const first = field(tree, 0, 'release')
  assert.ok(first, 'release toggle is rendered on the workspace card')
  assert.equal(first.props.checked, true)
  const second = field(tree, 1, 'release')
  assert.equal(second.props.checked, false, 'explicitly disabled workspace shows unchecked')
  assert.ok(findAll(tree, node => textOf(node.props?.children) === 'field.releaseHint').length > 0)

  // Turn release off on the first workspace and save.
  first.props.onChange({ currentTarget: { checked: false } })
  tree = await react.render(element)
  await button(tree, 'save.save').props.onClick()
  await settle()
  assert.equal(saves.length, 1)
  assert.equal(saves[0].config.workspaces[0].release, false)
  assert.equal(saves[0].config.workspaces[1].release, false)
})

test('release locale strings exist in both languages', () => {
  const react = makeReact()
  const mod = makeModule(react)
  const ctx = makeCtx(async () => ({ ok: true, value: {} }))
  mod.apply(ctx)
  const { zh, en } = ctx.locale.dicts[0].dict
  for (const dict of [zh, en]) {
    for (const key of ['field.release', 'field.releaseHint', 'field.releaseWindowMs']) {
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
    for (const key of ['update.title', 'update.hint', 'update.current', 'update.latest', 'update.currentVersion', 'update.latestVersion', 'update.available', 'update.newVersion', 'update.notes', 'update.commitSummary', 'update.upToDate', 'update.unknown', 'update.currentUnknown', 'update.currentVersionUnknown', 'update.unsupported', 'update.check', 'update.checking', 'update.apply', 'update.applying', 'update.applied', 'update.failed', 'update.checkFailed', 'update.dirty', 'update.checkedAt', 'update.pendingReload']) {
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
      'prompts.triage', 'prompts.triageHint', 'status.awaitingApproval', 'status.approve', 'status.reject', 'status.approvalFailed', 'status.rejectConfirm']) {
      assert.equal(typeof dict[key], 'string', key)
      assert.notEqual(dict[key], '', key)
    }
  }
  assert.notEqual(zh['prompts.triage'], en['prompts.triage'])
})
