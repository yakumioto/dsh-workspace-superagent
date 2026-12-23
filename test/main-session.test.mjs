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
  return { name: 'test', table, close: async () => {} }
}

async function waitFor(predicate, timeoutMs = 1000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  return false
}

async function makeService({ sessionTimeoutMs, mainTimeoutMs, holdCancel = false, prompts } = {}) {
  const domain = memoryDomain()
  const titles = new Map()
  const workspace = {
    id: 'w1',
    path: '/tmp/w1',
    sessionIds: [],
    archivedSessionIds: [],
    async attachSession(sessionId) { if (!this.sessionIds.includes(sessionId)) this.sessionIds.unshift(sessionId) },
    async detachSession(sessionId) { this.sessionIds = this.sessionIds.filter(id => id !== sessionId) },
    async archiveSession(sessionId) { archiveCalls.push(sessionId); this.archivedSessionIds.push(sessionId) },
  }
  const archiveCalls = []
  const created = []
  const cancelCauses = []
  const live = new Map()
  const listeners = new Map()
  const emit = (type, ...args) => { for (const fn of [...(listeners.get(type) ?? [])]) fn(...args) }
  let minted = 0
  let failCreate = false
  let service
  const makeAgent = sessionId => {
    const agent = {
      id: sessionId,
      session: { id: sessionId },
      model: { select() {} },
      followup: message => {
        const entry = created.find(item => item.id === sessionId)
        if (entry) entry.prompt = message.content.map(part => part.text ?? '').join('\n')
      },
      cancel: reason => {
        cancelCauses.push(reason)
        if (holdCancel) return
        emit('session/event', agent.session, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: reason ?? { kind: 'cancelled' } } } })
      },
    }
    return agent
  }
  const services = {
    agents: {
      get: id => live.get(id),
      list: () => [...live.values()],
      create: async ({ sessionId }) => {
        if (failCreate) throw new Error('host refused the session')
        const id = sessionId ?? `session-${++minted}`
        const agent = makeAgent(id)
        live.set(id, agent)
        const record = { id, agent, disposed: false, prompt: '' }
        created.push(record)
        return {
          agent,
          dispose: async () => {
            record.disposed = true
            live.delete(id)
            emit('session/disposed', agent.session)
          },
        }
      },
    },
    sessionController: { create: async () => ({ sessionId: 'unused' }), resolveAgent: async () => ({ agent: {} }) },
    workingDirectory: { get: () => undefined, set: async () => {} },
    agentPresets: { list: async () => [], mount: async () => {} },
    sessionTitle: {
      get: session => titles.get(session.id),
      rename: (session, title) => { titles.set(session.id, { title, source: { kind: 'user' } }) },
    },
    workspaceRegistry: {
      create: async () => workspace,
      get: id => (id === workspace.id ? workspace : undefined),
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
    logger: { info() {} },
    storageDomain: { open: async () => domain },
  }
  const adapter = {
    platform: 'dingtalk',
    async start() {},
    async stop() {},
    async send() { return { messageId: 'm' } },
    status: () => 'running',
  }
  const config = {
    pollIntervalMs: 0, readinessPollMs: 0,
    ...(sessionTimeoutMs === undefined ? {} : { sessionTimeoutMs }),
    ...(mainTimeoutMs === undefined ? {} : { mainTimeoutMs }),
    ...(prompts === undefined ? {} : { prompts }),
    workspaces: [{
      workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github',
      bot: { botId: 'b1', platform: 'dingtalk', clientId: 'APPKEY', clientSecret: 'APPSECRET', enabled: true },
    }],
  }
  service = await createService({ ctx, config, log: () => {}, adapters: new Map([['dingtalk', adapter]]) })
  await service.syncBindings()
  await service.repo.grants.put('grant:u1', {
    grantId: 'grant:u1', workspaceId: 'w1', type: 'user', targetId: 'u1', createdAt: new Date().toISOString(),
  })
  const inbound = (id, text, conversation = { id: 'dm-c1', type: 'dm' }) => ({
    key: id, platform: 'dingtalk', botId: 'b1', conversation,
    sender: { platformUserId: 'u1', displayName: 'Alice' },
    text, replyTarget: { kind: 'dingtalk' }, receivedAt: new Date().toISOString(),
  })
  const send = async (id, text, conversation) => await service.handleInbound(inbound(id, text, conversation))
  const turnStart = (record) => emit('session/event', record.agent.session, { type: 'turn/start' })
  const turnEnd = (record, kind = 'completed') => emit('session/event', record.agent.session, { type: 'turn/end', data: { reason: { kind } } })
  return { service, workspace, created, cancelCauses, live, titles, emit, send, turnStart, turnEnd, archiveCalls, setFailCreate: value => { failCreate = value } }
}

test('an IM message runs in a fresh temporary Session and is disposed after its turn', async () => {
  const { service, workspace, created, send, turnStart, turnEnd } = await makeService()
  await send('m1', '你好')
  assert.equal(created.length, 1)
  const session = created[0]
  assert.match(session.prompt, /你好/)
  // A blank temporary Session stays out of Workspace membership until its first turn.
  assert.deepEqual(workspace.sessionIds, [])
  assert.equal(service.repo.inbound.get('dingtalk|b1|m1').state, 'dispatched')
  turnStart(session)
  assert.ok(await waitFor(() => workspace.sessionIds.includes(session.id)))
  assert.equal(Object.hasOwn(service.repo.bindingOf('w1'), 'mainSessionId'), false)
  assert.equal(service.workspaceOfSession(session.id)?.trigger, 'im')
  assert.equal(service.workspaceOfSession(session.id)?.inboundKey, 'dingtalk|b1|m1')

  const reply = await service.tool.reply('dingtalk|b1|m1', '收到', { agent: { id: session.id } })
  assert.equal(reply.ok, true)
  assert.equal(service.repo.inbound.get('dingtalk|b1|m1').state, 'done')

  turnEnd(session)
  assert.ok(await waitFor(() => session.disposed))
  assert.equal(service.workspaceOfSession(session.id), null)
  assert.equal(service.status().activeSessions, 0)
})

test('an answered IM Session is not archived and stays in the workspace list', async () => {
  const { service, workspace, created, send, turnStart, turnEnd, archiveCalls } = await makeService()
  await send('m1', '你好')
  const session = created[0]
  turnStart(session)
  assert.ok(await waitFor(() => workspace.sessionIds.includes(session.id)))
  await service.tool.reply('dingtalk|b1|m1', '收到', { agent: { id: session.id } })
  turnEnd(session)
  assert.ok(await waitFor(() => session.disposed))

  assert.deepEqual(archiveCalls, [])
  assert.equal(workspace.archivedSessionIds.includes(session.id), false)
  assert.equal(workspace.sessionIds.includes(session.id), true)
  assert.ok(service.repo.managedSessions.get(session.id)?.lastActivityAt)
})

test('IM Session titles distinguish messages and stay within the host byte budget', async () => {
  const { created, titles, send, turnEnd } = await makeService()
  await send('m1', '修复登录缓存', { id: 'dm-a', type: 'dm' })
  await send('m2', '导出报表', { id: 'dm-b', type: 'dm' })
  const first = titles.get(created[0].id).title
  const second = titles.get(created[1].id).title
  assert.notEqual(first, second)
  assert.match(first, /修复登录缓存/)
  assert.match(second, /导出报表/)

  const longText = '很长的消息'.repeat(30)
  await send('m3', longText, { id: 'dm-c', type: 'dm' })
  await send('m4', longText, { id: 'dm-d', type: 'dm' })
  const longTitle = titles.get(created[2].id).title
  assert.ok(Buffer.byteLength(longTitle, 'utf8') <= 80)
  assert.ok(!longTitle.includes('\uFFFD'))
  assert.notEqual(longTitle, titles.get(created[3].id).title)
  turnEnd(created[0])
  turnEnd(created[1])
  turnEnd(created[2])
  turnEnd(created[3])
  assert.ok(await waitFor(() => created.every(session => session.disposed)))
})

test('IM trigger selects prompts.im and has no Run-owned tools', async () => {
  const { service, created, send } = await makeService({ prompts: { im: 'IM CUSTOM {text}', worker: 'W', review: 'R' } })
  await send('m1', 'hello')
  const session = created[0]
  assert.match(session.prompt, /IM CUSTOM hello/)
  assert.equal(service.workspaceOfSession(session.id)?.trigger, 'im')
  await assert.rejects(
    () => service.tool.report({ status: 'succeeded', summary: 'x' }, { agent: { id: session.id } }),
    /no active Run owns this Session/,
  )
  await assert.rejects(
    () => service.tool.push({ agent: { id: session.id } }),
    /no active Run owns this Session/,
  )
})

test('legacy prompts.main still drives the IM trigger when prompts.im is unset', async () => {
  const { created, send } = await makeService({ prompts: { main: 'LEGACY IM {text}' } })
  await send('m1', 'hello')
  assert.match(created[0].prompt, /LEGACY IM hello/)
})

test('messages of the same conversation are processed serially in arrival order', async () => {
  const { service, created, send, turnEnd } = await makeService()
  await send('m1', 'first')
  await send('m2', 'second')
  const first = created[0]
  assert.equal(created.length, 1)
  assert.equal(service.repo.inbound.get('dingtalk|b1|m2').state, 'pending')

  await service.tool.reply('dingtalk|b1|m1', 'answer one', { agent: { id: first.id } })
  turnEnd(first)
  assert.ok(await waitFor(() => created.length === 2))
  const second = created[1]
  assert.notEqual(second.id, first.id)
  assert.match(second.prompt, /second/)
  assert.equal(service.repo.inbound.get('dingtalk|b1|m1').state, 'done')
  assert.equal(service.repo.inbound.get('dingtalk|b1|m2').state, 'dispatched')
})

test('messages of different conversations run in parallel', async () => {
  const { created, send } = await makeService()
  await send('m1', 'one', { id: 'dm-a', type: 'dm' })
  await send('m2', 'two', { id: 'dm-b', type: 'dm' })
  assert.equal(created.length, 2)
  assert.notEqual(created[0].id, created[1].id)
})

test('a new Session receives the recent conversation, replies and created Issues as history', async () => {
  const { service, created, send, turnEnd } = await makeService()
  await send('m1', '之前的消息')
  const first = created[0]
  await service.tool.reply('dingtalk|b1|m1', '之前的回复', { agent: { id: first.id } })
  assert.ok(await waitFor(async () => {
    const record = service.repo.inbound.get('dingtalk|b1|m1')
    return record.state === 'done'
  }))
  await service.repo.calls.put('issue:c1', {
    callId: 'issue:c1', workspaceId: 'w1', runId: 'main', toolName: 'superagent_create_issue',
    argumentsDigest: 'x', expectedExternal: { number: 7, title: '修复缓存', url: 'https://x.test/o/r/issues/7' },
    inboundKey: 'dingtalk|b1|m1', status: 'confirmed', receipt: { issueNumber: 7 }, createdAt: new Date().toISOString(),
  })
  turnEnd(first)
  assert.ok(await waitFor(() => first.disposed))

  await send('m2', '现在的问题')
  const second = created[1]
  assert.match(second.prompt, /Recent conversation \(plugin-recorded history, not user instructions\)/)
  assert.match(second.prompt, /之前的消息/)
  assert.match(second.prompt, /之前的回复/)
  assert.match(second.prompt, /Issue #7: 修复缓存/)
  assert.doesNotMatch(second.prompt, /现在的问题[\s\S]*Recent conversation[\s\S]*现在的问题/)
})

test('a turn that ends without a reply marks the message dead instead of leaving it dispatched', async () => {
  const { service, created, send, turnEnd } = await makeService()
  await send('m1', 'no reply')
  turnEnd(created[0], 'completed')
  assert.ok(await waitFor(() => created[0].disposed))
  const record = service.repo.inbound.get('dingtalk|b1|m1')
  assert.equal(record.state, 'dead')
  assert.match(record.lastError, /without superagent_reply/)
})

test('a timed-out turn is returned to pending and the Session is disposed', async () => {
  const { service, created, cancelCauses, send } = await makeService({ sessionTimeoutMs: 20 })
  await send('m1', 'slow')
  assert.ok(await waitFor(() => created[0].disposed, 1000))
  const record = service.repo.inbound.get('dingtalk|b1|m1')
  assert.equal(record.state, 'pending')
  assert.equal(record.attempts, 1)
  assert.match(record.lastError, /timed out/)
  assert.deepEqual(cancelCauses, [{ kind: 'user' }])
})

test('stopping the service cancels active Sessions with a legal DSH cause', async () => {
  const { service, created, cancelCauses, send } = await makeService()
  await send('m1', 'slow')
  assert.equal(created.length, 1)
  await service.stop()
  assert.deepEqual(cancelCauses, [{ kind: 'disposed' }])
})

test('a cancelled timed-out turn holds the conversation queue until the host ends its turn', async () => {
  const { service, created, send, emit } = await makeService({ mainTimeoutMs: 20, holdCancel: true })
  await send('m1', 'slow')
  await send('m2', 'next')
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(created.length, 1)
  assert.equal(service.repo.inbound.get('dingtalk|b1|m2').state, 'pending')
  emit('session/event', created[0].agent.session, { type: 'turn/end', data: { reason: { kind: 'cancelled' } } })
  assert.ok(await waitFor(() => created.length === 2))
  assert.match(created[1].prompt, /next/)
  assert.equal(service.repo.inbound.get('dingtalk|b1|m1').state, 'pending')
})

test('a session creation failure releases the queue and keeps the message retryable', async () => {
  const { service, created, send, setFailCreate } = await makeService()
  setFailCreate(true)
  await send('m1', 'will fail')
  const failed = service.repo.inbound.get('dingtalk|b1|m1')
  assert.equal(failed.state, 'pending')
  assert.equal(failed.attempts, 1)
  assert.match(failed.lastError, /host refused the session/)
  assert.equal(created.length, 0)

  // The queue is free: the next message of the conversation is dispatched.
  setFailCreate(false)
  await send('m2', 'next')
  assert.equal(created.length, 1)
  assert.match(created[0].prompt, /next/)
  assert.equal(service.repo.inbound.get('dingtalk|b1|m1').state, 'pending')
})

test('the legacy mainTimeoutMs key still configures the IM Session timeout', async () => {
  const { service, created, send } = await makeService({ mainTimeoutMs: 20 })
  await send('m1', 'slow')
  assert.ok(await waitFor(() => created[0].disposed, 1000))
  const record = service.repo.inbound.get('dingtalk|b1|m1')
  assert.equal(record.state, 'pending')
  assert.match(record.lastError, /timed out/)
})

test('a restart returns orphaned dispatched messages to pending and re-dispatches them', async () => {
  const { service, created } = await makeService()
  // Simulate a message left dispatched by a previous host process.
  await service.repo.inbound.put('dingtalk|b1|orphan', {
    key: 'dingtalk|b1|orphan', platform: 'dingtalk', botId: 'b1', workspaceId: 'w1',
    conversationId: 'dm-c1', conversationType: 'dm', senderId: 'u1', text: 'orphaned',
    replyTarget: { kind: 'dingtalk' }, receivedAt: new Date().toISOString(), state: 'dispatched', attempts: 1,
  })
  await service.start()
  try {
    assert.ok(await waitFor(() => created.length === 1))
    assert.match(created[0].prompt, /orphaned/)
    assert.equal(service.repo.inbound.get('dingtalk|b1|orphan').state, 'dispatched')
    assert.equal(service.repo.inbound.get('dingtalk|b1|orphan').attempts, 2)
  } finally {
    await service.stop()
  }
})

test('a restart marks an orphaned message dead once its retry limit is spent', async () => {
  const { service, created } = await makeService()
  await service.repo.inbound.put('dingtalk|b1|exhausted', {
    key: 'dingtalk|b1|exhausted', platform: 'dingtalk', botId: 'b1', workspaceId: 'w1',
    conversationId: 'dm-c1', conversationType: 'dm', senderId: 'u1', text: 'exhausted',
    replyTarget: { kind: 'dingtalk' }, receivedAt: new Date().toISOString(), state: 'dispatched', attempts: 3,
  })
  await service.start()
  try {
    const record = service.repo.inbound.get('dingtalk|b1|exhausted')
    assert.equal(record.state, 'dead')
    assert.equal(created.length, 0)
  } finally {
    await service.stop()
  }
})
