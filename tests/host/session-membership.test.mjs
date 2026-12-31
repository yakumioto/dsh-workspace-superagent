import test from 'node:test'
import assert from 'node:assert/strict'
import { createSessionHost, formatSessionTitle, truncateSessionTitle } from '../../src/host/core/session-host.ts'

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
  await host.ensureTitle(agent, '问答 · 分析 SMB 播放卡顿')
  assert.equal(titles.get('session-t').title, '问答 · 分析 SMB 播放卡顿')
  titles.set('session-t', { title: 'Human title', source: { kind: 'user' } })
  await host.ensureTitle(agent, '问答 · 分析 SMB 播放卡顿')
  assert.equal(titles.get('session-t').title, 'Human title')
})

test('a Session without a title yet gets the plugin title even after an automatic title', async () => {
  const { host, titles, makeAgent } = makeHost()
  const agent = makeAgent('session-a', { openTurnStartSeq: null, lastTurn: 1 })
  titles.set('session-a', { title: 'Automatic title', source: { kind: 'fallback' } })
  await host.ensureTitle(agent, '问题 · #1 · Fix · abcd')
  assert.equal(titles.get('session-a').title, '问题 · #1 · Fix · abcd')
})

test('a Worker is titled and joins its workspace on its first turn', async () => {
  const { host, workspace, titles, emit } = makeHost()
  const handle = await host.createOwnedSession({
    sessionId: 'session-w', workspacePath: '/tmp/w1', title: '问题 · #3 · Fix · abcd',
  })
  await host.ensureMember('w1', handle.agent)
  assert.equal(titles.get('session-w').title, '问题 · #3 · Fix · abcd')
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
  const long = '问题 · #3 · ' + '修复'.repeat(40)
  const title = truncateSessionTitle(long, 80)
  assert.ok(Buffer.byteLength(title, 'utf8') <= 80)
  assert.ok(!title.includes('\uFFFD'))
})

test('formatSessionTitle joins type, object, summary and short id with the fixed separator', () => {
  assert.equal(formatSessionTitle({ type: '问答', summary: '如何部署', id: '2c70' }), '问答 · 如何部署 · 2c70')
  assert.equal(formatSessionTitle({ type: '问题', object: '#91', summary: '修复登录', id: 'abcd' }), '问题 · #91 · 修复登录 · abcd')
  assert.equal(formatSessionTitle({ type: '合并', object: '#93', summary: '统一标题', id: 'abcd' }), '合并 · #93 · 统一标题 · abcd')
  assert.equal(formatSessionTitle({ type: '评审', object: '#93', summary: '统一标题', id: 'abcd' }), '评审 · #93 · 统一标题 · abcd')
  assert.equal(formatSessionTitle({ type: '版本', object: 'v0.16.3', summary: '发布版本 PR', id: 'abcd' }), '版本 · v0.16.3 · 发布版本 PR · abcd')
})

test('formatSessionTitle truncates only the summary, keeps the short id and stays within 80 bytes', () => {
  for (const prefix of ['问答', '问题 · #91', '评审 · #100', '版本 · v0.16.3']) {
    const title = formatSessionTitle({
      type: prefix.split(' · ')[0],
      object: prefix.includes(' · ') ? prefix.split(' · ')[1] : undefined,
      summary: '修复'.repeat(60),
      id: 'abcd',
    })
    assert.ok(Buffer.byteLength(title, 'utf8') <= 80, title)
    assert.ok(title.endsWith('… · abcd'), title)
    assert.ok(!title.includes('\uFFFD'))
    assert.ok(title.startsWith(prefix + ' · '), title)
  }
})

test('a returning Worker resumes the persisted Session and reapplies setup and cwd', async () => {
  const { host, services } = makeHost()
  const calls = []
  const resume = services.agents.resume
  services.agents.resume = async options => {
    calls.push(['resume', options.resumeSessionId])
    const handle = await resume(options)
    await options.setup({}, handle.agent)
    return handle
  }
  services.agentPresets.mount = async (_, preset) => calls.push(['mount', preset])
  services.workingDirectory.set = async (agent, cwd) => calls.push(['cwd', agent.id, cwd])
  const handle = await host.createOwnedSession({
    sessionId: 'worker-1', resume: true, preset: 'standard', cwd: '/tmp/issue-1',
    setup: async (_, agent) => calls.push(['setup', agent.id]),
  })
  assert.equal(handle.agent.id, 'worker-1')
  assert.deepEqual(calls, [
    ['resume', 'worker-1'], ['mount', 'standard'], ['setup', 'worker-1'], ['cwd', 'worker-1', '/tmp/issue-1'],
  ])
})

test('a conversation Session is retitled from the plugin previous title but not from a human title', async () => {
  const { host, titles, makeAgent } = makeHost()
  titles.set('session-c', { title: '问答 · 旧话题', source: { kind: 'user' } })
  const agent = makeAgent('session-c', { openTurnStartSeq: null, lastTurn: 1 })
  await host.ensureTitle(agent, '问答 · 新话题', { previousTitle: '问答 · 旧话题' })
  assert.equal(titles.get('session-c').title, '问答 · 新话题')
  titles.set('session-c', { title: '人工标题', source: { kind: 'user' } })
  await host.ensureTitle(agent, '问答 · 又一个话题', { previousTitle: '问答 · 新话题' })
  assert.equal(titles.get('session-c').title, '人工标题')
})
