import test from 'node:test'
import assert from 'node:assert/strict'
import { createAgentToolRegistry, registerTools } from '../../src/host/tools/register.ts'
import { createSessionLauncher } from '../../src/host/core/session-lifecycle.ts'
import { createSessionRegistry } from '../../src/host/core/session-registry.ts'

const TOOL_NAMES = [
  'superagent_reply', 'superagent_search_issues', 'superagent_create_issue', 'superagent_update_issue',
  'superagent_get_ticket', 'superagent_start_task', 'superagent_release', 'superagent_cancel_task',
  'superagent_report', 'superagent_push', 'superagent_create_pr', 'superagent_comment',
  'superagent_epic_plan', 'superagent_epic_review', 'superagent_epic_merge', 'superagent_epic_sub',
]

const deps = {
  reply: async () => ({ ok: 'reply' }),
  searchIssues: async () => ({ ok: 'searchIssues' }),
  createIssue: async () => ({ ok: 'createIssue' }),
  updateIssue: async () => ({ ok: 'updateIssue' }),
  getTicket: async () => ({ ok: 'getTicket' }),
  startTask: async () => ({ ok: 'startTask' }),
  release: async () => ({ ok: 'release' }),
  cancelTask: async () => ({ ok: 'cancelTask' }),
  report: async () => ({ ok: 'report' }),
  push: async () => ({ ok: 'push' }),
  createPr: async () => ({ ok: 'createPr' }),
  comment: async () => ({ ok: 'comment' }),
  epicPlan: async () => ({ ok: 'epicPlan' }),
  epicReview: async () => ({ ok: 'epicReview' }),
  epicMerge: async () => ({ ok: 'epicMerge' }),
  epicSub: async () => ({ ok: 'epicSub' }),
}

function fakeToolsService() {
  const included = new Set()
  const registered = []
  return {
    included,
    registered,
    include(source) {
      included.add(source)
      return () => { included.delete(source) }
    },
    register(definition) {
      registered.push(definition)
      return () => {}
    },
  }
}

test('plugin tools are visible only to Agents granted by the registry', () => {
  const registry = createAgentToolRegistry()
  const ctx = { tools: fakeToolsService() }
  const off = registerTools(ctx, deps, registry)
  const pluginAgent = {}
  const userAgent = {}

  assert.deepEqual(registry.getAll().map(tool => tool.name), TOOL_NAMES)
  assert.deepEqual(registry.getAll(userAgent), [])
  assert.equal(registry.get('superagent_report', userAgent), undefined)

  registry.grant(pluginAgent)
  assert.deepEqual(registry.getAll(pluginAgent).map(tool => tool.name), TOOL_NAMES)
  assert.equal(registry.get('superagent_report', pluginAgent).name, 'superagent_report')
  assert.equal(registry.get('superagent_report', userAgent), undefined)
  assert.deepEqual(registry.getAll(userAgent), [])

  registry.revoke(pluginAgent)
  assert.deepEqual(registry.getAll(pluginAgent), [])
  off()
})

test('registerTools includes the registry with ctx.tools instead of registering global tools', async () => {
  const tools = fakeToolsService()
  const registry = createAgentToolRegistry()
  const ctx = { tools }
  const off = registerTools(ctx, deps, registry)

  assert.equal(tools.registered.length, 0, 'no tool is registered globally')
  assert.equal(tools.included.has(registry), true)
  const agent = {}
  registry.grant(agent)
  const report = registry.get('superagent_report', agent)
  assert.match(report.description, /succeeded only after its branch has an open or merged pull request/i)
  assert.match(registry.get('superagent_create_pr', agent).description, /must end with a PR\/MR on its branch/i)
  assert.deepEqual(await report.execute({ status: 'succeeded', summary: 'done' }, { agent }), { ok: 'report' })

  off()
  assert.equal(tools.included.has(registry), false)
  assert.deepEqual(registry.getAll(), [], 'unloading drops every tool definition')
  assert.deepEqual(registry.getAll(agent), [])
})

test('unloading and loading the plugin again registers the same names without a conflict', () => {
  const tools = fakeToolsService()
  const ctx = { tools }
  const first = createAgentToolRegistry()
  const offFirst = registerTools(ctx, deps, first)
  offFirst()

  const second = createAgentToolRegistry()
  const offSecond = registerTools(ctx, deps, second)
  assert.equal(tools.included.has(second), true)
  assert.deepEqual(second.getAll().map(tool => tool.name), TOOL_NAMES)
  const agent = {}
  second.grant(agent)
  assert.equal(second.getAll(agent).length, TOOL_NAMES.length)
  offSecond()
  assert.equal(tools.included.has(second), false)
})

function launcherHarness({ adoptedAgent = null } = {}) {
  const registry = createAgentToolRegistry()
  for (const name of TOOL_NAMES) registry.register({ name, execute: async () => ({}) })
  const sessions = createSessionRegistry()
  const listeners = new Map()
  const emit = (type, ...args) => { for (const fn of [...(listeners.get(type) ?? [])]) fn(...args) }
  let lastAgent = null
  const host = {
    async createOwnedSession({ sessionId, setup }) {
      lastAgent = { id: sessionId, session: { id: sessionId }, followup() {}, cancel() {} }
      // Like the host: setup runs with the Agent scope before the Agent is published.
      if (setup) await setup({}, lastAgent)
      return { agent: lastAgent, titleApplied: false, dispose: async () => {} }
    },
    async adopt(agent) {
      lastAgent = agent
      return { agent, titleApplied: false, adopted: true, dispose: async () => {} }
    },
    async ensureMember() {},
    deliver(agent, prompt) { agent.prompt = prompt },
  }
  const ctx = {
    on(type, fn) {
      const list = listeners.get(type) ?? []
      list.push(fn)
      listeners.set(type, list)
      return () => listeners.set(type, list.filter(item => item !== fn))
    },
    get(name) {
      if (name !== 'agents') return undefined
      return { get: id => (adoptedAgent && id === adoptedAgent.id ? adoptedAgent : undefined) }
    },
  }
  const launcher = createSessionLauncher({
    ctx, host, sessions, log: () => {}, archive: null, agentTools: registry,
  })
  const start = (options = {}) => launcher.start({
    binding: { workspaceId: 'w1' }, prompt: 'hi', source: { kind: 'superagent' }, ...options,
  })
  const turnEnd = (agent) => emit('session/event', agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  return { registry, start, turnEnd, agent: () => lastAgent }
}

test('a plugin-owned Session is granted the plugin tools for its turn and loses them when released', async () => {
  const h = launcherHarness()
  const userAgent = { id: 'user-1' }
  const started = h.start({ sessionId: 's1' })
  assert.equal((await started.ready).ok, true)
  const agent = h.agent()
  assert.equal(h.registry.getAll(agent).length, TOOL_NAMES.length)
  assert.deepEqual(h.registry.getAll(userAgent), [])
  assert.equal(h.registry.getAll(agent).length, TOOL_NAMES.length)

  h.turnEnd(agent)
  assert.equal((await started.done).ok, true)
  assert.deepEqual(h.registry.getAll(agent), [])
})

test('a resumed Session gets the tools again on its new Agent', async () => {
  const h = launcherHarness()
  const first = h.start({ sessionId: 's3' })
  await first.ready
  const firstAgent = h.agent()
  h.turnEnd(firstAgent)
  await first.done
  assert.deepEqual(h.registry.getAll(firstAgent), [])

  const second = h.start({ sessionId: 's3', resume: true })
  await second.ready
  const resumed = h.agent()
  assert.notEqual(resumed, firstAgent)
  assert.equal(h.registry.getAll(resumed).length, TOOL_NAMES.length)
  h.turnEnd(resumed)
  await second.done
  assert.deepEqual(h.registry.getAll(resumed), [])
})

test('a borrowed host Agent is granted the tools while borrowed and loses them on return', async () => {
  const idle = { id: 's2', status: 'idle', session: { id: 's2' }, followup() {}, cancel() {} }
  const h = launcherHarness({ adoptedAgent: idle })
  assert.deepEqual(h.registry.getAll(idle), [])
  const started = h.start({ sessionId: 's2', adoptedAgent: idle })
  assert.equal((await started.ready).ok, true)
  assert.equal(h.agent(), idle)
  assert.equal(h.registry.getAll(idle).length, TOOL_NAMES.length)
  assert.deepEqual(h.registry.getAll({ id: 'user-2' }), [])

  h.turnEnd(idle)
  assert.equal((await started.done).ok, true)
  assert.deepEqual(h.registry.getAll(idle), [])
})
