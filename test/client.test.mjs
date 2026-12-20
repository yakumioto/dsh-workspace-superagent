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
assert.equal(loaded.id, '@local/dsh-workspace-superagent')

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
const textOf = (children) => Array.isArray(children) ? children.join('') : String(children ?? '')
const button = (tree, label) => findAll(tree, node => node.type === 'button' && textOf(node.props.children) === label)[0]
const noopT = key => key

function makeModule(react) {
  return loaded.factory(id => {
    if (id === 'react') return react.React
    throw new Error(`unexpected require ${id}`)
  })
}

function makeCtx(call, t = noopT) {
  const ctx = {
    registered: null,
    effect(fn) { return fn() ?? (() => {}) },
    locale: {
      dicts: [],
      register(ns, dict) { this.dicts.push({ ns, langs: Object.keys(dict) }); return () => {} },
      bind() { return key => t(key) },
    },
    slots: {
      registrations: [],
      inject(_name, cb) { return cb() },
      register(def, comp) { const entry = { def, comp }; ctx.slots.registrations.push(entry); ctx.registered = entry; return () => {} },
      find(name) { return ctx.slots.registrations.find(entry => entry.def.name === name) },
    },
    connection: { rpc: { call } },
  }
  return ctx
}

test('client module declares services and registers its settings section', () => {
  const react = makeReact()
  const mod = makeModule(react)
  assert.equal(mod.name, 'workspace-superagent')
  assert.deepEqual(mod.inject, ['slots', 'locale', 'connection'])

  const ctx = makeCtx(async () => ({ ok: true, value: {} }))
  mod.apply(ctx)
  assert.equal(ctx.locale.dicts[0].ns, 'workspace-superagent')
  assert.deepEqual(ctx.locale.dicts[0].langs.sort(), ['en', 'zh'])
  const section = ctx.slots.find('settings.section')
  assert.equal(section.def.id, 'workspace-superagent')
  assert.equal(section.def.order, 30)
  assert.equal(typeof section.def.label, 'function')
  const main = ctx.slots.find('main')
  assert.equal(main.def.key, 'workspace-superagent')
  const panel = ctx.slots.find('sidebar.panellist')
  assert.equal(panel.def.id, 'workspace-superagent')
  assert.equal(typeof panel.def.label, 'function')
  assert.equal(ctx.slots.find('settings.section.icon').def.id, 'workspace-superagent')
  assert.equal(ctx.slots.registrations.length, 4)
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
    status: { ready: true, bindings: [{ workspaceId: 'w1', repository: 'o/r', workspacePath: '/tmp/w1', mainSessionId: 's1' }], activeRuns: 0, queuedRuns: 0, bots: [] },
  }
  const ctx = makeCtx(async (channel, endpoint, payload) => {
    calls.push({ channel, endpoint, payload })
    if (endpoint === 'describe') return { ok: true, value: state }
    if (endpoint === 'save') { state.revision = 'rev-2'; return { ok: true, value: { saved: true } } }
    return { ok: false, error: { code: 'x', message: 'unknown', details: {} } }
  })
  mod.apply(ctx)
  const Page = ctx.slots.find('settings.section').comp
  const element = react.React.createElement(Page, { t: noopT })

  let tree = await react.render(element)
  await settle()
  tree = await react.render(element)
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
  const Page = ctx.slots.find('settings.section').comp
  const element = react.React.createElement(Page, { t: noopT })

  let tree = await react.render(element)
  await settle()
  tree = await react.render(element)
  assert.ok(findAll(tree, node => node.props?.role === 'alert').length > 0, 'load failure is shown')

  failLoad = false
  button(tree, 'retry').props.onClick()
  tree = await react.render(element)
  await settle()
  tree = await react.render(element)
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

test('main panel shows overview and configuration tabs; settings section shows everything without tabs', async () => {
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
            bindings: [{ workspaceId: 'w1', repository: 'o/r', workspacePath: '/tmp/w1', mainSessionId: null, enabled: true }],
            bots: [{ botId: 'b1', status: 'running' }],
            activeRuns: 1,
            queuedRuns: 2,
          },
        },
      }
    }
    return { ok: true, value: {} }
  })
  mod.apply(ctx)
  const Main = ctx.slots.find('main').comp
  const element = react.React.createElement(Main, { t: noopT })

  let tree = await react.render(element)
  await settle()
  tree = await react.render(element)
  const tabs = findAll(tree, node => node.props?.role === 'tab')
  assert.deepEqual(tabs.map(node => node.props['data-tab']), ['overview', 'config'])
  // Overview shows status, not the configuration forms.
  assert.ok(findAll(tree, node => textOf(node.props?.children) === 'status.ready').length > 0)
  assert.equal(field(tree, 0, 'workspacePath'), undefined)
  // IM bot status is listed.
  assert.ok(findAll(tree, node => textOf(node.props?.children).includes('b1')).length > 0)

  tabs.find(node => node.props['data-tab'] === 'config').props.onClick()
  tree = await react.render(element)
  assert.equal(findAll(tree, node => node.props?.role === 'tab').find(node => node.props['data-tab'] === 'config').props['aria-selected'], 'true')
  assert.ok(field(tree, 0, 'workspacePath'), 'configuration form is on the config tab')
  assert.ok(button(tree, 'save.save'), 'save bar stays available')

  // The Settings section page shows status and forms together, without tabs.
  const Page = ctx.slots.find('settings.section').comp
  const settingsTree = await react.render(react.React.createElement(Page, { t: noopT }))
  assert.equal(findAll(settingsTree, node => node.props?.role === 'tab').length, 0)
  assert.ok(field(settingsTree, 0, 'workspacePath'))
})

test('sidebar row and settings nav icon render an svg at the requested size', () => {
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
  assert.equal(ctx.slots.find('settings.section.icon').comp, Icon)
})

test('configuration page edits the three prompts and saves only non-empty ones', async () => {
  const react = makeReact()
  const mod = makeModule(react)
  const calls = []
  const state = {
    config: { workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r' }], prompts: { worker: 'W0' } },
    revision: 'rev-1', writable: true, options: {}, credentials: {}, status: { ready: false },
  }
  const ctx = makeCtx(async (_channel, endpoint, payload) => {
    calls.push({ endpoint, payload })
    if (endpoint === 'describe') return { ok: true, value: state }
    if (endpoint === 'save') return { ok: true, value: { saved: true } }
    return { ok: true, value: {} }
  })
  mod.apply(ctx)
  const Page = ctx.slots.find('settings.section').comp
  const element = react.React.createElement(Page, { t: noopT })
  let tree = await react.render(element)
  await settle()
  tree = await react.render(element)

  const idOf = role => id => typeof id === 'string' && id.endsWith(`-prompt-${role}`)
  const worker = findAll(tree, node => idOf('worker')(node.props?.id))[0]
  const review = findAll(tree, node => idOf('review')(node.props?.id))[0]
  assert.equal(worker.props.value, 'W0')
  assert.equal(review.props.value, '')
  assert.equal(worker.type, 'textarea')

  worker.props.onChange({ currentTarget: { value: 'W1 {runId}' } })
  tree = await react.render(element)
  findAll(tree, node => idOf('main')(node.props?.id))[0].props.onChange({ currentTarget: { value: 'M1' } })
  tree = await react.render(element)
  await button(tree, 'save.save').props.onClick()
  await settle()
  const save = calls.find(call => call.endpoint === 'save')
  assert.deepEqual(save.payload.config.prompts, { worker: 'W1 {runId}', main: 'M1' })
  assert.equal('review' in save.payload.config.prompts, false)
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
    grants: [{ grantId: 'grant:u1', workspaceId: 'w1', type: 'user', targetId: 'u1', label: 'Alice' }],
    status: { ready: true, bindings: [], bots: [], grants: [], activeRuns: 0, queuedRuns: 0 },
  }
  const ctx = makeCtx(async (_channel, endpoint, payload) => {
    calls.push({ endpoint, payload })
    if (endpoint === 'describe') return { ok: true, value: structuredClone(state) }
    if (endpoint === 'authorize') {
      const grant = { grantId: 'grant:g1', workspaceId: 'w1', type: 'group', targetId: 'g1', label: '测试群' }
      state = { ...state, grants: [...state.grants, grant] }
      return { ok: true, value: { grant } }
    }
    if (endpoint === 'revokeGrant') {
      state = { ...state, grants: state.grants.filter(g => g.grantId !== payload.grantId) }
      return { ok: true, value: { removed: true } }
    }
    if (endpoint === 'save') return { ok: true, value: { saved: true } }
    return { ok: false, error: { code: 'x', message: 'unknown', details: {} } }
  })
  mod.apply(ctx)
  const Page = ctx.slots.find('settings.section').comp
  const element = react.React.createElement(Page, { t: noopT })

  let tree = await react.render(element)
  await settle()
  tree = await react.render(element)

  // Direct credential fields, with the secret as a password input; no whitelist fields.
  assert.equal(field(tree, 0, 'clientId').props.value, 'APPKEY')
  assert.equal(field(tree, 0, 'clientSecret').props.type, 'password')
  assert.equal(field(tree, 0, 'botAllowedUsers'), undefined)
  assert.equal(field(tree, 0, 'clientSecretRef'), undefined)
  assert.ok(findAll(tree, node => textOf(node.props?.children).includes('Alice')).length > 0, 'existing grant is listed')

  // Enter a code and add it.
  byId(tree, 'wsa-auth-code').props.onChange({ currentTarget: { value: 'ABC234' } })
  tree = await react.render(element)
  await byId(tree, 'wsa-auth-add').props.onClick()
  await settle()
  tree = await react.render(element)
  const authCall = calls.find(call => call.endpoint === 'authorize')
  assert.deepEqual(authCall.payload, { code: 'ABC234' })
  assert.ok(findAll(tree, node => textOf(node.props?.children).includes('测试群')).length > 0)

  // Remove the user grant.
  const removeUser = findAll(tree, node => node.type === 'button' && textOf(node.props.children) === 'auth.remove')[0]
  await removeUser.props.onClick()
  await settle()
  tree = await react.render(element)
  assert.equal(calls.find(call => call.endpoint === 'revokeGrant').payload.grantId, 'grant:u1')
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
  const Page = ctx.slots.find('settings.section').comp
  const element = react.React.createElement(Page, { t: noopT })
  let tree = await react.render(element)
  await settle()
  tree = await react.render(element)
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
