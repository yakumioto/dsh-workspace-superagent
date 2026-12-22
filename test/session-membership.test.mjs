import test from 'node:test'
import assert from 'node:assert/strict'
import { createSessionHost, truncateSessionTitle } from '../lib/core/session-host.js'

function makeHost() {
  const workspace = {
    id: 'w1',
    path: '/tmp/w1',
    sessionIds: [],
    async attachSession(sessionId) {
      if (!this.sessionIds.includes(sessionId)) this.sessionIds.unshift(sessionId)
    },
    async detachSession(sessionId) {
      this.sessionIds = this.sessionIds.filter(existing => existing !== sessionId)
    },
  }
  const listeners = new Map()
  const titled = []
  const titles = new Map()
  let minted = 0
  const agents = new Map()
  const makeAgent = (id, boundary) => {
    const agent = {
      id,
      session: { id, boundary, append: (type, data) => { if (type === 'session/title') titled.push({ id, data }) } },
    }
    agents.set(id, agent)
    return agent
  }
  const services = {
    agents: {
      get: id => agents.get(id),
      turnBoundaryOf: session => session.boundary,
      create: async ({ sessionId }) => {
        const agent = makeAgent(sessionId ?? `session-${++minted}`, { openTurnStartSeq: null, lastTurn: 0 })
        return { agent, dispose: async () => {} }
      },
      resume: async ({ resumeSessionId }) => {
        const agent = makeAgent(resumeSessionId, { openTurnStartSeq: null, lastTurn: 1 })
        return { agent }
      },
    },
    sessionController: {
      create: async () => ({ sessionId: `session-${++minted}` }),
      resolveAgent: async sessionId => ({ agent: makeAgent(sessionId, { openTurnStartSeq: null, lastTurn: 0 }) }),
    },
    workingDirectory: { set: async () => {} },
    agentPresets: { mount: async () => {} },
    workspaceRegistry: {
      get: id => (id === 'w1' ? workspace : undefined),
    },
    sessionTitle: {
      get: session => titles.get(session.id),
      rename: (session, title) => {
        titles.set(session.id, { title, source: { kind: 'user' } })
        titled.push({ id: session.id, title })
      },
    },
  }
  const ctx = {
    get: name => services[name],
    on(type, fn) {
      const list = listeners.get(type) ?? []
      list.push(fn)
      listeners.set(type, list)
      return () => listeners.set(type, list.filter(f => f !== fn))
    },
    emit(type, ...args) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(...args)
    },
  }
  const host = createSessionHost(ctx, { log: () => {} })
  return { host, workspace, titled, titles, emit: (type, ...args) => ctx.emit(type, ...args), makeAgent, services }
}

test('a titled Session keeps the plugin title and a user rename is not overwritten', async () => {
  const { host, titles, makeAgent } = makeHost()
  const agent = makeAgent('session-t', { openTurnStartSeq: null, lastTurn: 0 })
  await host.ensureTitle(agent, 'SuperAgent IM · o/r')
  assert.equal(titles.get('session-t').title, 'SuperAgent IM · o/r')
  titles.set('session-t', { title: 'Human title', source: { kind: 'user' } })
  await host.ensureTitle(agent, 'SuperAgent IM · o/r')
  assert.equal(titles.get('session-t').title, 'Human title')
})

test('a Session without a title yet gets the plugin title even after an automatic title', async () => {
  const { host, titles, makeAgent } = makeHost()
  const agent = makeAgent('session-a', { openTurnStartSeq: null, lastTurn: 1 })
  titles.set('session-a', { title: 'Automatic title', source: { kind: 'fallback' } })
  await host.ensureTitle(agent, 'WSA#1 - Fix')
  assert.equal(titles.get('session-a').title, 'WSA#1 - Fix')
})

test('a Worker is titled and joins its workspace on its first turn', async () => {
  const { host, workspace, titles, emit } = makeHost()
  const handle = await host.createOwnedSession({
    sessionId: 'session-w', workspacePath: '/tmp/w1', title: 'WSA#3 - Fix',
  })
  await host.ensureMember('w1', handle.agent)
  assert.equal(titles.get('session-w').title, 'WSA#3 - Fix')
  assert.deepEqual(workspace.sessionIds, [])
  emit('session/event', handle.agent.session, { type: 'turn/start' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(workspace.sessionIds, ['session-w'])
})

test('a failed attach is retried on the next turn start', async () => {
  const { host, workspace, emit } = makeHost()
  const original = workspace.attachSession
  let failures = 1
  workspace.attachSession = async function (sessionId) {
    if (failures-- > 0) throw new Error('workspace directory temporarily missing')
    return original.call(this, sessionId)
  }
  const handle = await host.createOwnedSession({ sessionId: 'session-retry', workspacePath: '/tmp/w1' })
  const agent = handle.agent
  await host.ensureMember('w1', agent)
  emit('session/event', agent.session, { type: 'turn/start' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(workspace.sessionIds, [])
  emit('session/event', agent.session, { type: 'turn/start' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(workspace.sessionIds, [agent.id])
})

test('ensureMember detaches a blank Session and attaches it on the first turn start', async () => {
  const { host, workspace, emit } = makeHost()
  const handle = await host.createOwnedSession({ sessionId: 'session-b', workspacePath: '/tmp/w1' })
  workspace.sessionIds.push('session-b')
  await host.ensureMember('w1', handle.agent)
  assert.deepEqual(workspace.sessionIds, [])
  emit('session/event', handle.agent.session, { type: 'turn/start' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(workspace.sessionIds, ['session-b'])
})

test('disposing a Session before its first turn drops the pending attach', async () => {
  const { host, workspace, emit } = makeHost()
  const handle = await host.createOwnedSession({ sessionId: 'session-d', workspacePath: '/tmp/w1' })
  await host.ensureMember('w1', handle.agent)
  emit('session/disposed', handle.agent.session)
  emit('session/event', handle.agent.session, { type: 'turn/start' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(workspace.sessionIds, [])
})

test('titles are capped to the host UTF-8 byte budget without splitting characters', () => {
  const long = 'WSA#3 - ' + '修复'.repeat(40)
  const title = truncateSessionTitle(long, 80)
  assert.ok(Buffer.byteLength(title, 'utf8') <= 80)
  assert.ok(!title.includes('\uFFFD'))
})
