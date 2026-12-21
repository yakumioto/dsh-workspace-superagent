import test from 'node:test'
import assert from 'node:assert/strict'
import { createService } from '../lib/core/service.js'

function memoryDomain() {
  const tables = new Map()
  const table = name => {
    if (!tables.has(name)) tables.set(name, new Map())
    const m = tables.get(name)
    return {
      get: k => m.get(k),
      entries: () => m.entries(),
      keys: () => m.keys(),
      get size() { return m.size },
      async put(k, v) { m.set(k, v) },
      async delete(k) { return m.delete(k) },
    }
  }
  return { name: 'test', table }
}

// A DSH Workspace as the plugin sees it: the membership list and detachSession.
function fakeWorkspace(id, path) {
  return {
    id,
    path,
    sessionIds: [],
    async detachSession(sessionId) {
      this.sessionIds = this.sessionIds.filter(existing => existing !== sessionId)
    },
    async attachSession(sessionId) {
      if (!this.sessionIds.includes(sessionId)) this.sessionIds.unshift(sessionId)
    },
  }
}

async function makeService({ boundMain, eventsBySession = {}, archived = [] } = {}) {
  const domain = memoryDomain()
  const workspace = fakeWorkspace('w1', '/tmp/w1')
  let minted = 0
  const delivered = []
  const blank = new Set()
  const liveAgents = new Map()
  const titles = new Map()
  const listeners = new Map()
  const makeAgent = id => ({
    id,
    session: { id, readEvents: async () => eventsBySession[id] ?? [] },
    model: { select() {} },
    followup: message => { delivered.push(message) },
    whenIdle: async () => {},
  })
  const services = {
    agents: {
      get: id => liveAgents.get(id),
      list: () => [],
      resume: async ({ resumeSessionId }) => {
        const agent = makeAgent(resumeSessionId)
        liveAgents.set(resumeSessionId, agent)
        return { agent }
      },
    },
    sessionController: {
      // Mirrors DSH: `workspaceId` attaches the new Session to the Workspace
      // membership; `cwd` mints a fresh Session that belongs to no Workspace.
      create: async (request) => {
        const sessionId = `session-${++minted}`
        if (request.workspaceId !== undefined) workspace.sessionIds.unshift(sessionId)
        blank.add(sessionId)
        const agent = makeAgent(sessionId)
        liveAgents.set(sessionId, agent)
        return { sessionId }
      },
      resolveAgent: async sessionId => ({ agent: liveAgents.get(sessionId) }),
    },
    sessionTitle: {
      get: session => titles.get(session.id),
      rename: (session, title) => { titles.set(session.id, { title, source: { kind: 'user' } }) },
    },
    workingDirectory: { get: () => undefined, set: async () => {} },
    agentPresets: { list: async () => [], mount: async () => {} },
    workspaceRegistry: {
      create: async () => workspace,
      get: id => (id === workspace.id ? workspace : undefined),
      list: () => [workspace],
      archivedSessionIds: archived,
    },
  }
  const ctx = {
    ...services,
    get(name) { return services[name] },
    on(type, fn) {
      const list = listeners.get(type) ?? []
      list.push(fn)
      listeners.set(type, list)
      return () => listeners.set(type, list.filter(f => f !== fn))
    },
    emit(type, ...args) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(...args)
    },
    logger: { info() {} },
    storageDomain: { open: async () => domain },
  }
  const config = {
    workspaces: [{
      workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github',
      bot: { botId: 'b1', platform: 'dingtalk', clientId: 'APPKEY', clientSecret: 'APPSECRET', enabled: true },
    }],
  }
  const service = await createService({ ctx, config, log: () => {}, adapters: new Map() })
  await service.syncBindings()
  if (boundMain !== undefined) {
    const binding = service.repo.bindingOf('w1')
    await service.repo.bindings.put('w1', { ...binding, mainSessionId: boundMain })
    workspace.sessionIds.unshift(boundMain)
    blank.add(boundMain)
  }
  // What the GUI's "New Session" does (`createInWorkspace`): take the first
  // blank, unarchived member of the Workspace, or create one if there is none.
  const guiNewSession = async () => {
    const candidate = workspace.sessionIds.find(id => blank.has(id))
    if (candidate) return candidate
    const created = await services.sessionController.create({ workspaceId: workspace.id })
    return created.sessionId
  }
  return { service, workspace, delivered, liveAgents, guiNewSession, titles, ctx, archived }
}

test('a freshly created Main Session is not a member of the workspace blank-session pool', async () => {
  const { service, workspace } = await makeService()
  const agent = await service.ensureMain(service.repo.bindingOf('w1'))
  assert.ok(agent?.id)
  assert.equal(workspace.sessionIds.includes(agent.id), false)
  assert.equal(service.repo.bindingOf('w1').mainSessionId, agent.id)
})

test('the GUI New Session never takes over the Main Session, even before the first IM message', async () => {
  const { service, workspace, guiNewSession } = await makeService()
  const main = await service.ensureMain(service.repo.bindingOf('w1'))
  const human = await guiNewSession()
  assert.notEqual(human, main.id)
  // The human's blank is the one the GUI should take over on the next click.
  assert.equal(await guiNewSession(), human)
})

test('resuming a bound Main Session removes it from the workspace pool but keeps human sessions', async () => {
  const { service, workspace } = await makeService({ boundMain: 'session-main' })
  workspace.sessionIds.push('session-human')
  const agent = await service.ensureMain(service.repo.bindingOf('w1'))
  assert.equal(agent.id, 'session-main')
  assert.deepEqual(workspace.sessionIds, ['session-human'])
})

test('a bound Main Session that already holds a human GUI message is replaced by a fresh plugin-only Main Session', async () => {
  const human = { type: 'user/message', data: { source: { kind: 'user', rpcId: 'r1' } } }
  const im = { type: 'user/message', data: { source: { kind: 'superagent-im', inboundKey: 'k1' } } }
  const { service, workspace } = await makeService({
    boundMain: 'session-taken',
    eventsBySession: { 'session-taken': [im, human] },
  })
  const agent = await service.ensureMain(service.repo.bindingOf('w1'))
  assert.notEqual(agent.id, 'session-taken')
  assert.equal(service.repo.bindingOf('w1').mainSessionId, agent.id)
  // The human's conversation stays theirs, in the Workspace; the fresh Main
  // Session is outside the Workspace's blank-session pool.
  assert.deepEqual(workspace.sessionIds, ['session-taken'])
  assert.equal(workspace.sessionIds.includes(agent.id), false)
})

test('a human GUI message appended to a bound Main Session later makes the next ensureMain replace it', async () => {
  const events = [{ seq: 1, type: 'user/message', data: { source: { kind: 'superagent-im', inboundKey: 'k1' } } }]
  const { service } = await makeService({
    boundMain: 'session-live',
    eventsBySession: { 'session-live': events },
  })
  const binding = service.repo.bindingOf('w1')
  const first = await service.ensureMain(binding)
  assert.equal(first.id, 'session-live')
  events.push({ seq: 2, type: 'user/message', data: { source: { kind: 'user', rpcId: 'r2' } } })
  const second = await service.ensureMain(service.repo.bindingOf('w1'))
  assert.notEqual(second.id, 'session-live')
})

test('a bound Main Session with only IM and plugin messages is kept on resume', async () => {
  const im = { type: 'user/message', data: { source: { kind: 'superagent-im', inboundKey: 'k1' } } }
  const reminder = { type: 'user/message', data: { source: { kind: 'runtime-context' } } }
  const { service, workspace } = await makeService({
    boundMain: 'session-clean',
    eventsBySession: { 'session-clean': [im, reminder] },
  })
  const agent = await service.ensureMain(service.repo.bindingOf('w1'))
  assert.equal(agent.id, 'session-clean')
  assert.deepEqual(workspace.sessionIds, [])
})

test('a Main Session joins its workspace after its first turn and is titled', async () => {
  const { service, workspace, ctx, titles } = await makeService()
  const agent = await service.ensureMain(service.repo.bindingOf('w1'))
  assert.equal(workspace.sessionIds.includes(agent.id), false)
  assert.equal(titles.get(agent.id)?.title, 'SuperAgent Main · o/r')
  ctx.emit('session/event', agent.session, { type: 'turn/start' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(workspace.sessionIds.includes(agent.id), true)
})

test('an archived bound Main Session is replaced by a fresh Main Session instead of reviving it', async () => {
  const archived = []
  const { service, workspace, liveAgents } = await makeService({
    boundMain: 'session-archived',
    archived,
  })
  archived.push('session-archived')
  const agent = await service.ensureMain(service.repo.bindingOf('w1'))
  assert.notEqual(agent.id, 'session-archived')
  assert.equal(service.repo.bindingOf('w1').mainSessionId, agent.id)
  assert.equal(workspace.sessionIds.includes(agent.id), false)
  assert.equal(liveAgents.has('session-archived'), false)
})
