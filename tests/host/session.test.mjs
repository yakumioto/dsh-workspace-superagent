import test from 'node:test'
import assert from 'node:assert/strict'
import { createService } from '../../src/host/core/service.ts'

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

async function repoPutRunning(service, runId) {
  const run = service.repo.runOf(runId)
  if (run) await service.repo.runs.put(runId, { ...run, status: 'running' })
}

async function waitFor(predicate, timeoutMs = 1000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  return false
}

async function makeService({
  sessionTimeoutMs, holdCancel = false, prompts, tables,
  archivedSessionIds = [], persistedSessions = [], liveSessionIds = [], liveIdleSessionIds = [], workspaces,
} = {}) {
  const domain = typeof tables === 'function' ? tables() : tables ?? memoryDomain()
  const titles = new Map()
  const archivedIds = new Set(archivedSessionIds)
  const archiveCalls = []
  const workspacesById = new Map()
  const workspace = {
    id: 'w1',
    path: '/tmp/w1',
    sessionIds: [],
    archivedSessionIds: [...archivedSessionIds],
    async attachSession(sessionId) { if (!this.sessionIds.includes(sessionId)) this.sessionIds.unshift(sessionId) },
    async detachSession(sessionId) { this.sessionIds = this.sessionIds.filter(id => id !== sessionId) },
    async archiveSession(sessionId) { archiveCalls.push(sessionId); archivedIds.add(sessionId); this.archivedSessionIds.push(sessionId) },
  }
  workspacesById.set('/tmp/w1', workspace)
  const created = []
  const resumed = []
  const persisted = new Set(persistedSessions)
  const cancelCauses = []
  const live = new Map()
  for (const id of liveSessionIds) live.set(id, { id, status: 'running', session: { id } })
  const sent = []
  const listeners = new Map()
  const emit = (type, ...args) => [...(listeners.get(type) ?? [])].map(fn => fn(...args))
  let minted = 0
  let failCreate = false
  let failResume = false
  let service
  const makeAgent = sessionId => {
    const agent = {
      id: sessionId,
      session: { id: sessionId },
      model: { select() {} },
      followup: message => {
        agent.prompt = message.content.map(part => part.text ?? '').join('\n')
        const entry = [...created, ...resumed].find(item => item.id === sessionId && !item.disposed)
        if (entry) entry.prompt = agent.prompt
      },
      cancel: reason => {
        cancelCauses.push(reason)
        if (holdCancel) return
        emit('session/event', agent.session, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: reason ?? { kind: 'cancelled' } } } })
      },
    }
    return agent
  }
  // Host-kept idle Agents (a Session opened in the GUI stays live): the Host
  // owns them, so the plugin must deliver into them instead of replacing them.
  const idleAgents = []
  for (const id of liveIdleSessionIds) {
    const agent = makeAgent(id)
    agent.status = 'idle'
    agent.inbox = { nextTurn: [], nextStep: [] }
    live.set(id, agent)
    idleAgents.push(agent)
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
        persisted.add(id)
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
      resume: async ({ resumeSessionId }) => {
        if (failResume || !persisted.has(resumeSessionId) || archivedIds.has(resumeSessionId)) throw new Error('session cannot be resumed')
        const agent = makeAgent(resumeSessionId)
        live.set(resumeSessionId, agent)
        const record = { id: resumeSessionId, agent, disposed: false, prompt: '', resumed: true }
        resumed.push(record)
        return {
          agent,
          dispose: async () => {
            record.disposed = true
            live.delete(resumeSessionId)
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
      create: async path => {
        const existing = workspacesById.get(path)
        if (existing) return existing
        const createdWorkspace = path === '/tmp/w1' ? workspace : {
          id: `w${workspacesById.size + 1}`, path, sessionIds: [], archivedSessionIds: [],
          async attachSession(sessionId) { if (!this.sessionIds.includes(sessionId)) this.sessionIds.unshift(sessionId) },
          async detachSession(sessionId) { this.sessionIds = this.sessionIds.filter(id => id !== sessionId) },
          async archiveSession(sessionId) { this.archivedSessionIds.push(sessionId) },
        }
        workspacesById.set(path, createdWorkspace)
        return createdWorkspace
      },
      get: id => [...workspacesById.values()].find(item => item.id === id),
      get archivedSessionIds() { return [...workspacesById.values()].flatMap(item => item.archivedSessionIds) },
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
    async send(bot, target, text) { sent.push({ bot, target, text }); return { messageId: 'm' } },
    status: () => 'running',
  }
  const config = {
    pollIntervalMs: 0, readinessPollMs: 0,
    ...(prompts === undefined ? {} : { prompts }),
    workspaces: workspaces ?? [{
      workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github',
      ...(sessionTimeoutMs === undefined ? {} : { sessionTimeoutMs }),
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
  return { service, adapter, sent, domain, workspace, workspacesById, created, resumed, cancelCauses, live, idleAgents, titles, emit, send, turnStart, turnEnd, archiveCalls, archivedIds, persisted, setFailCreate: value => { failCreate = value }, setFailResume: value => { failResume = value } }
}

/** Stub the task Run's worktree and reclaim calls so tests need no real git. */
function stubTaskWorktrees(service) {
  service.worktrees.ensure = async (binding_, ticket_, branch) => ({
    worktreeId: `${binding_.workspaceId}|${branch}`, path: `/tmp/${binding_.workspaceId}/${branch}`,
    baseCommit: 'b1', baseSync: { ok: true, baseBranch: 'main', commit: 'b1', fetchedAt: 't' },
  })
  service.worktrees.reclaimWorkspace = async () => ({})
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
  assert.equal(service.workspaceOfSession(session.id)?.inboundKey, 'dingtalk|b1|m1')

  const reply = await service.tool.reply('dingtalk|b1|m1', '收到', { agent: { id: session.id } })
  assert.equal(reply.ok, true)
  assert.equal(service.repo.inbound.get('dingtalk|b1|m1').state, 'done')

  turnEnd(session)
  assert.ok(await waitFor(() => session.disposed))
  assert.equal(service.workspaceOfSession(session.id), null)
  assert.equal(service.status().activeSessions, 0)
})

test('an authorized IM message gets an immediate acknowledgement without marking it done', async () => {
  const { service, created, send, sent, turnEnd } = await makeService()
  await send('m1', '你好')
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /已收到/)
  assert.equal(sent[0].target.kind, 'dingtalk')
  // The acknowledgement is not the reply: the message stays dispatched and
  // the Session still answers it.
  assert.equal(service.repo.inbound.get('dingtalk|b1|m1').state, 'dispatched')
  assert.equal(created.length, 1)
  const session = created[0]
  await service.tool.reply('dingtalk|b1|m1', '正式回答', { agent: { id: session.id } })
  assert.equal(service.repo.inbound.get('dingtalk|b1|m1').state, 'done')
  assert.equal(sent.length, 2)
  assert.match(sent[1].text, /正式回答/)
  turnEnd(session)
})

test('re-delivering a pending message never repeats its acknowledgement', async () => {
  const first = await makeService()
  await first.send('m1', '你好')
  const acks = () => first.sent.filter(item => /已收到/.test(item.text))
  assert.equal(acks().length, 1)
  const record = first.service.repo.inbound.get('dingtalk|b1|m1')
  assert.equal(first.service.repo.outbox.get(`ack:${record.key}`)?.kind, 'im-ack')

  // The retry path re-delivers the same pending message: no second ack.
  await first.service.repo.inbound.put(record.key, { ...record, state: 'pending' })
  await first.service.handleInbound({
    key: 'm1', platform: 'dingtalk', botId: 'b1', conversation: { id: 'dm-c1', type: 'dm' },
    sender: { platformUserId: 'u1', displayName: 'Alice' }, text: '你好',
    replyTarget: { kind: 'dingtalk' }, receivedAt: record.receivedAt,
  })
  assert.equal(acks().length, 1)

  // A restart replaying the same pending message sends no ack either.
  const second = await makeService({ tables: () => first.domain, persistedSessions: [first.created[0].id] })
  try {
    await second.service.start()
    assert.ok(await waitFor(() => second.resumed.length === 1), 'the restart re-delivers the pending message first')
    assert.equal(second.sent.filter(item => /已收到/.test(item.text)).length, 0)
  } finally {
    await second.service.stop()
  }
})

test('a pending message left without a receipt gets it once on replay, and a stale failed receipt is dropped', async () => {
  const { service, sent } = await makeService()
  // A message stored before its receipt was sent (for example a crash between
  // the two writes) is acknowledged when the retry tick replays it.
  const record = {
    key: 'dingtalk|b1|crashed', platform: 'dingtalk', botId: 'b1', workspaceId: 'w1',
    conversationId: 'dm-c1', conversationType: 'dm', senderId: 'u1', text: 'hello',
    replyTarget: { kind: 'dingtalk' }, receivedAt: new Date().toISOString(), state: 'pending',
  }
  await service.repo.inbound.put(record.key, record)
  await service.replayPendingInbound()
  assert.equal(sent.filter(item => /已收到/.test(item.text)).length, 1)
  await service.replayPendingInbound()
  assert.equal(sent.filter(item => /已收到/.test(item.text)).length, 1, 'the receipt is sent once')

  // A receipt that failed to send is never retried after the message was
  // answered or superseded.
  await service.repo.inbound.put(record.key, { ...record, state: 'done' })
  await service.repo.outbox.put(`ack:${record.key}`, {
    outboxId: `ack:${record.key}`, kind: 'im-ack', idempotencyKey: `ack:${record.key}`,
    payload: { inboundKey: record.key, text: '已收到，正在交由会话处理中。' }, status: 'pending', attempts: 1, createdAt: new Date().toISOString(),
  })
  await service.retryOutbox()
  assert.equal(sent.filter(item => /已收到/.test(item.text)).length, 1)
  assert.equal(service.repo.outbox.get(`ack:${record.key}`).status, 'dead')
})

test('an unauthorized message gets only the pairing code, never an acknowledgement', async () => {
  const { service, sent } = await makeService()
  await service.handleInbound({
    key: 'stranger-1', platform: 'dingtalk', botId: 'b1', conversation: { id: 'dm-c1', type: 'dm' },
    sender: { platformUserId: 'u9' }, text: 'hi', replyTarget: { kind: 'dingtalk' },
    receivedAt: new Date().toISOString(),
  })
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /授权码/)
  assert.doesNotMatch(sent[0].text, /已收到/)
})

test('a message that interrupts the running turn gets its own acknowledgement', async () => {
  const { service, created, send, sent, turnStart } = await makeService({ holdCancel: true })
  await send('m1', 'first')
  const first = created[0]
  turnStart(first)
  await send('m2', 'second')
  // m2 is acknowledged immediately even while the cancelled turn still runs.
  assert.equal(sent.filter(item => /已收到/.test(item.text)).length, 2)
  assert.equal(service.repo.inbound.get('dingtalk|b1|m1').state, 'interrupted')
  assert.equal(service.repo.inbound.get('dingtalk|b1|m2').state, 'pending')
  assert.equal(sent.filter(item => /已收到/.test(item.text)).length, 2)
})

test('a question asked by an IM conversation still goes to a human answerer', async () => {
  const { emit, send, created } = await makeService()
  await send('m1', '你好')
  const session = created[0]
  const delegated = []
  // An IM conversation is attended: the plugin's unattended answerer (issue
  // #221) must not claim its questions, so the restate-and-confirm flow of
  // #196 keeps waiting for the user.
  const [answer] = emit('user-questions/request', { agent: { id: session.id }, questions: [{ id: 'q1', question: '这样理解对吗？' }] },
    (...args) => { delegated.push(args); return Promise.resolve({ answers: [{ id: 'q1', selected: ['对'] }] }) })
  assert.ok(await waitFor(() => delegated.length === 1))
  // The host's human answer is what the question returns: the plugin passed it
  // through instead of answering itself.
  assert.deepEqual(await answer, { answers: [{ id: 'q1', selected: ['对'] }] })
})

test('a question asked by an unattended Run is answered by the plugin instead of waiting', async () => {
  const { service, created, send, turnStart, emit } = await makeService()
  await send('m1', '请改一下另一个仓库的文档')
  const imSession = created[0]
  turnStart(imSession)
  stubTaskWorktrees(service)
  // A task Run is a plugin-owned unattended Run: the real service registers its
  // answerer, and the real Run registration is what the answerer must recognise
  // (issue #221).
  const started = await service.tool.startTask(
    { repository: 'awesome/plugins', instruction: 'Update the entry.' },
    { agent: { id: imSession.id } },
  )
  assert.ok(await waitFor(() => created.length === 2))
  const runSession = created[1]
  assert.equal(service.workspaceOfSession(runSession.id)?.run?.runId, service.repo.taskOf(started.taskId).runId)

  const delegated = []
  const [answer] = emit('user-questions/request',
    { agent: { id: runSession.id }, questions: [{ id: 'q1', question: '这个配置项放在哪个文件？' }] },
    (...args) => { delegated.push(args); return Promise.resolve({ answers: [{ id: 'q1', selected: ['用户选了'] }] }) })
  const settled = await answer
  // The human answerer after it is never consulted, and the reply grants nothing.
  assert.equal(delegated.length, 0)
  assert.equal(settled.answers.length, 1)
  assert.equal(settled.answers[0].id, 'q1')
  assert.deepEqual(settled.answers[0].selected, [])
  assert.match(settled.answers[0].custom, /No user is present/)
  assert.match(settled.answers[0].custom, /superagent_report/)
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

test('IM conversation titles follow the latest topic, keep it for acknowledgements and stay within the host byte budget', async () => {
  const { created, resumed, titles, send, turnEnd } = await makeService()
  await send('m1', '分析 SMB 播放卡顿', { id: 'dm-a', type: 'dm' })
  const session = created[0]
  assert.equal(titles.get(session.id).title, '问答 · 分析 SMB 播放卡顿')
  turnEnd(session)
  assert.ok(await waitFor(() => session.disposed))
  assert.ok(await waitFor(() => resumed.length === 0))

  // The next message of the same conversation resumes the Session and updates its title.
  await send('m2', '优化预读取策略', { id: 'dm-a', type: 'dm' })
  const second = resumed[0]
  assert.equal(second.id, session.id)
  assert.equal(titles.get(session.id).title, '问答 · 优化预读取策略')
  turnEnd(second)
  assert.ok(await waitFor(() => second.disposed))

  // An acknowledgement keeps the current topic title.
  await send('m3', '继续', { id: 'dm-a', type: 'dm' })
  assert.equal(resumed[1].id, session.id)
  assert.equal(titles.get(session.id).title, '问答 · 优化预读取策略')
  turnEnd(resumed[1])
  assert.ok(await waitFor(() => resumed[1].disposed))

  // No title carries the project name or a short hash, and long text is cut at 80 bytes.
  const longText = '很长的消息'.repeat(30)
  await send('m4', longText, { id: 'dm-b', type: 'dm' })
  const longTitle = titles.get(created[1].id).title
  assert.ok(Buffer.byteLength(longTitle, 'utf8') <= 80)
  assert.ok(!longTitle.includes('\uFFFD'))
  assert.match(longTitle, /^问答 · 很长的消息/)
  assert.doesNotMatch(longTitle, /o\/r/)
  assert.doesNotMatch(longTitle, /[0-9a-f]{4}$/)
  turnEnd(created[1])
  assert.ok(await waitFor(() => created[1].disposed))
})

test('a human-renamed conversation Session keeps its title when the topic changes', async () => {
  const { created, resumed, titles, send, turnEnd } = await makeService()
  await send('m1', '分析 SMB 播放卡顿')
  const session = created[0]
  assert.equal(titles.get(session.id).title, '问答 · 分析 SMB 播放卡顿')
  titles.set(session.id, { title: '我的会话', source: { kind: 'user' } })
  turnEnd(session)
  assert.ok(await waitFor(() => session.disposed))

  await send('m2', '优化预读取策略')
  assert.equal(resumed[0].id, session.id)
  assert.equal(titles.get(session.id).title, '我的会话')
})

test('an IM message Session uses prompts.im and has no Run-owned tools', async () => {
  const { service, created, send } = await makeService({ prompts: { im: 'IM CUSTOM {text}', worker: 'W', review: 'R' } })
  await send('m1', 'hello')
  const session = created[0]
  assert.match(session.prompt, /IM CUSTOM hello/)
  assert.equal(service.workspaceOfSession(session.id)?.inboundKey, 'dingtalk|b1|m1')
  await assert.rejects(
    () => service.tool.report({ status: 'succeeded', summary: 'x' }, { agent: { id: session.id } }),
    /no active Run owns this Session/,
  )
  await assert.rejects(
    () => service.tool.push({ agent: { id: session.id } }),
    /no active Run owns this Session/,
  )
})

test('a newer message interrupts the running turn and is delivered next in the same Session', async () => {
  const { service, created, resumed, cancelCauses, send, turnStart } = await makeService()
  await send('m1', 'first')
  const first = created[0]
  turnStart(first)
  await send('m2', 'second')

  assert.deepEqual(cancelCauses, [{ kind: 'user' }])
  const interrupted = service.repo.inbound.get('dingtalk|b1|m1')
  assert.equal(interrupted.state, 'interrupted')
  assert.match(interrupted.lastError, /newer message/)
  assert.ok(await waitFor(() => resumed.length === 1))
  assert.equal(resumed[0].id, first.id)
  assert.match(resumed[0].prompt, /second/)
  assert.equal(service.repo.inbound.get('dingtalk|b1|m2').state, 'dispatched')
  // The interrupted message is never retried or re-queued.
  assert.equal(service.repo.inbound.get('dingtalk|b1|m1').state, 'interrupted')
})

test('a newer message interrupts the running turn; earlier queued messages wait behind it', async () => {
  const { service, created, resumed, cancelCauses, send, turnStart, emit } = await makeService({ holdCancel: true })
  await send('m1', 'first')
  const first = created[0]
  turnStart(first)
  await send('m2', 'second')
  await send('m3', 'third')

  assert.equal(service.repo.inbound.get('dingtalk|b1|m1').state, 'interrupted')
  assert.equal(service.repo.inbound.get('dingtalk|b1|m2').state, 'pending')
  assert.equal(service.repo.inbound.get('dingtalk|b1|m3').state, 'pending')
  assert.equal(cancelCauses.length, 1)
  assert.equal(resumed.length, 0)

  emit('session/event', first.agent.session, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  assert.ok(await waitFor(() => resumed.length === 1))
  assert.equal(resumed[0].id, first.id)
  assert.match(resumed[0].prompt, /third/)
  assert.equal(service.repo.inbound.get('dingtalk|b1|m3').state, 'dispatched')
  assert.equal(service.repo.inbound.get('dingtalk|b1|m1').state, 'interrupted')

  // The earlier queued message is still answered after the newer one.
  emit('session/event', resumed[0].agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.ok(await waitFor(() => resumed.length === 2))
  assert.match(resumed[1].prompt, /second/)
})

test('an older pending message re-delivered by a retry never interrupts the newer turn', async () => {
  const { service, created, resumed, cancelCauses, send, turnStart, emit } = await makeService()
  await send('m1', 'first')
  const first = created[0]
  turnStart(first)
  await send('m2', 'second')
  assert.equal(service.repo.inbound.get('dingtalk|b1|m1').state, 'interrupted')
  assert.ok(await waitFor(() => resumed.length === 1))
  const second = resumed[0]
  assert.equal(second.id, first.id)
  assert.match(second.prompt, /second/)
  const cancellations = cancelCauses.length

  // The retry tick re-delivers an older pending message while the newer turn runs.
  await service.repo.inbound.put('dingtalk|b1|m0', {
    ...service.repo.inbound.get('dingtalk|b1|m1'),
    key: 'dingtalk|b1|m0', text: 'older', state: 'pending',
    receivedAt: new Date(Date.now() - 60_000).toISOString(),
  })
  await service.handleInbound({
    key: 'm0', platform: 'dingtalk', botId: 'b1', conversation: { id: 'dm-c1', type: 'dm' },
    sender: { platformUserId: 'u1', displayName: 'Alice' },
    text: 'older', replyTarget: { kind: 'dingtalk' }, receivedAt: new Date(Date.now() - 60_000).toISOString(),
  })
  // It waits for the newer turn instead of interrupting it.
  assert.equal(service.repo.inbound.get('dingtalk|b1|m0').state, 'pending')
  assert.equal(service.repo.inbound.get('dingtalk|b1|m2').state, 'dispatched')
  assert.equal(cancelCauses.length, cancellations)
  emit('session/event', second.agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.ok(await waitFor(() => resumed.length === 2))
  assert.match(resumed[1].prompt, /older/)
})

test('an interrupted message cannot be replied to and its turn end leaves the new message alone', async () => {
  const { service, created, resumed, send, turnStart, emit } = await makeService({ holdCancel: true })
  await send('m1', 'first')
  const first = created[0]
  turnStart(first)
  await send('m2', 'second')

  await assert.rejects(
    () => service.tool.reply('dingtalk|b1|m1', 'late answer', { agent: { id: first.id } }),
    /interrupted/,
  )
  emit('session/event', first.agent.session, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  assert.ok(await waitFor(() => resumed.length === 1))
  assert.match(resumed[0].prompt, /second/)
  assert.equal(service.repo.inbound.get('dingtalk|b1|m1').state, 'interrupted')
  assert.equal(service.repo.inbound.get('dingtalk|b1|m2').state, 'dispatched')
  await service.tool.reply('dingtalk|b1|m2', 'answer two', { agent: { id: resumed[0].id } })
  assert.equal(service.repo.inbound.get('dingtalk|b1|m2').state, 'done')
})

test('a newer message arriving while the previous one is still starting prevents its turn', async () => {
  const { service, created, send } = await makeService()
  const first = send('m1', 'first')
  const second = send('m2', 'second')
  await Promise.all([first, second])

  assert.equal(service.repo.inbound.get('dingtalk|b1|m1').state, 'interrupted')
  assert.ok(await waitFor(() => created.length === 1))
  assert.equal(created.length, 1)
  assert.match(created[0].prompt, /second/)
  assert.equal(service.repo.inbound.get('dingtalk|b1|m2').state, 'dispatched')
})

test('messages of different conversations run in parallel', async () => {
  const { created, send } = await makeService()
  await send('m1', 'one', { id: 'dm-a', type: 'dm' })
  await send('m2', 'two', { id: 'dm-b', type: 'dm' })
  assert.equal(created.length, 2)
  assert.notEqual(created[0].id, created[1].id)
})

test('a follow-up message resumes the conversation Session and injects only that message', async () => {
  const { service, created, resumed, send, turnEnd } = await makeService()
  await send('m1', '之前的消息')
  const first = created[0]
  await service.tool.reply('dingtalk|b1|m1', '之前的回复', { agent: { id: first.id } })
  assert.ok(await waitFor(async () => {
    const record = service.repo.inbound.get('dingtalk|b1|m1')
    return record.state === 'done'
  }))
  turnEnd(first)
  assert.ok(await waitFor(() => first.disposed))

  await send('m2', '现在的问题')
  const second = resumed[0]
  assert.equal(second.id, first.id)
  assert.match(second.prompt, /现在的问题/)
  assert.doesNotMatch(second.prompt, /之前的消息/)
  assert.doesNotMatch(second.prompt, /之前的回复/)
  assert.doesNotMatch(second.prompt, /Recent conversation/i)
  assert.equal(service.workspaceOfSession(second.id)?.inboundKey, 'dingtalk|b1|m2')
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

test('every Session uses the workspace sessionTimeoutMs, defaulting to 24 hours', async () => {
  const { service, created, send, turnEnd } = await makeService()
  assert.equal(service.repo.bindingOf('w1').policy.sessionTimeoutMs, 24 * 60 * 60 * 1000)
  const custom = await makeService({ sessionTimeoutMs: 45000 })
  assert.equal(custom.service.repo.bindingOf('w1').policy.sessionTimeoutMs, 45000)
  await send('m1', 'hello')
  turnEnd(created[0])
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

test('an interrupted turn releases the conversation queue only when the host ends its turn', async () => {
  const { service, created, resumed, send, turnStart, emit, cancelCauses } = await makeService({ holdCancel: true })
  await send('m1', 'slow')
  const first = created[0]
  turnStart(first)
  await send('m2', 'next')
  assert.deepEqual(cancelCauses, [{ kind: 'user' }])
  assert.equal(service.repo.inbound.get('dingtalk|b1|m2').state, 'pending')
  assert.equal(resumed.length, 0)
  emit('session/event', first.agent.session, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  assert.ok(await waitFor(() => resumed.length === 1))
  assert.equal(resumed[0].id, first.id)
  assert.match(resumed[0].prompt, /next/)
  assert.equal(service.repo.inbound.get('dingtalk|b1|m1').state, 'interrupted')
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

  // The queue is free: the next message of the conversation is dispatched and
  // the failed message stays pending for a retry.
  setFailCreate(false)
  await send('m2', 'next')
  assert.equal(created.length, 1)
  assert.match(created[0].prompt, /next/)
  assert.equal(service.repo.inbound.get('dingtalk|b1|m1').state, 'pending')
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

test('a second message after a plugin restart resumes the persisted conversation Session', async () => {
  const first = await makeService()
  await first.send('m1', '第一个问题')
  const session = first.created[0]
  await first.service.tool.reply('dingtalk|b1|m1', '回答', { agent: { id: session.id } })
  first.turnEnd(session)
  assert.ok(await waitFor(() => session.disposed))
  const binding = first.service.repo.imConversations.get('w1|dingtalk|b1|dm|dm-c1')
  assert.equal(binding.sessionId, session.id)

  // A new service process over the same durable storage.
  const second = await makeService({ tables: () => first.domain, persistedSessions: [session.id] })
  await second.send('m2', '接着问')
  assert.equal(second.created.length, 0)
  assert.equal(second.resumed.length, 1)
  assert.equal(second.resumed[0].id, session.id)
  assert.match(second.resumed[0].prompt, /接着问/)
})

test('/new unbinds the conversation and replies; the next message starts a fresh Session', async () => {
  const { service, created, resumed, send, turnEnd, sent } = await makeService()
  await send('m1', '旧话题')
  const first = created[0]
  await service.tool.reply('dingtalk|b1|m1', '回答', { agent: { id: first.id } })
  turnEnd(first)
  assert.ok(await waitFor(() => first.disposed))

  await send('m2', '/new')
  assert.ok(await waitFor(() => sent.length === 3))
  assert.match(sent.at(-1).text, /新对话/)
  assert.equal(sent.filter(item => /已收到/.test(item.text)).length, 1, 'the /new command is replied to directly, without an ack')
  assert.equal(service.repo.inbound.get('dingtalk|b1|m2').state, 'done')
  assert.equal(service.repo.imConversations.get('w1|dingtalk|b1|dm|dm-c1'), undefined)

  await send('m3', '新话题')
  assert.equal(resumed.length, 0)
  assert.equal(created.length, 2)
  assert.notEqual(created[1].id, first.id)
  assert.match(created[1].prompt, /新话题/)
  assert.equal(service.repo.imConversations.get('w1|dingtalk|b1|dm|dm-c1').sessionId, created[1].id)
})

test('/release is handled by the plugin itself and answered directly, without a Session', async () => {
  const { service, created, sent, send } = await makeService()
  const requests = []
  const original = service.releases.request
  service.releases.request = async (binding) => {
    requests.push(binding.repository)
    return { ok: true, task: { taskId: 'release-1', targetVersion: '0.38.0', targetTag: 'v0.38.0', currentVersion: '0.37.0', versionPrBranch: 'release/v0.38.0' }, record: { taskId: 'release-1' } }
  }
  try {
    await send('m1', '/release')
    assert.ok(await waitFor(() => sent.length === 1))
    assert.equal(sent.filter(item => /已收到/.test(item.text)).length, 0, '/release is answered directly, without an ack')
    assert.equal(requests.length, 1)
    assert.equal(created.length, 0, 'no conversation Session is started for a release command')
    assert.match(sent[0].text, /v0\.38\.0/)
    assert.match(sent[0].text, /release\/v0\.38\.0/)
    assert.equal(service.repo.inbound.get('dingtalk|b1|m1').state, 'done')

    // /release status reports the current task without creating one.
    service.releases.status = () => ({ taskId: 'release-1', state: 'pr_open', currentVersion: '0.37.0', targetVersion: '0.38.0', targetTag: 'v0.38.0', versionPrNumber: 41 })
    await send('m2', '/release status')
    assert.ok(await waitFor(() => sent.length === 2))
    assert.match(sent[1].text, /pr_open/)
    assert.match(sent[1].text, /#41/)
    assert.equal(requests.length, 1)
    assert.equal(created.length, 0)
    assert.equal(sent.filter(item => /已收到/.test(item.text)).length, 0)
  } finally {
    service.releases.request = original
  }
})

test('/release replies with the reason when a confirm starts no release task', async () => {
  const { service, sent, send } = await makeService()
  service.releases.request = async () => ({ ok: false, reason: 'no-bump', currentVersion: '0.37.0', currentTag: 'v0.37.0' })
  await send('m1', '/release')
  assert.ok(await waitFor(() => sent.length === 1))
  assert.match(sent[0].text, /v0\.37\.0/)
  assert.match(sent[0].text, /没有/)
})

test('superagent_release is refused for a Worker Run and allowed for an IM conversation Session', async () => {
  const { service, created, send, turnEnd } = await makeService()
  await send('m1', '准备发布')
  const session = created[0]
  service.releases.status = () => null
  const result = await service.tool.release({ action: 'status' }, { agent: { id: session.id } })
  assert.deepEqual(result, { ok: true, action: 'status', task: null })
  await assert.rejects(
    service.tool.release({ action: 'status' }, { agent: { id: 'no-such-session' } }),
    /superagent_release: only an IM conversation Session/,
  )
  await assert.rejects(
    service.tool.release({ action: 'bogus' }, { agent: { id: session.id } }),
    /action must be confirm, cancel, retry or status/,
  )
  turnEnd(session)
})

test('an archived conversation Session is replaced by a fresh one and the binding is updated', async () => {
  const first = await makeService()
  await first.send('m1', '旧问题')
  const session = first.created[0]
  await first.service.tool.reply('dingtalk|b1|m1', '回答', { agent: { id: session.id } })
  first.turnEnd(session)
  assert.ok(await waitFor(() => session.disposed))

  // The host archived the Session outside the plugin.
  first.workspace.archivedSessionIds.push(session.id)
  const second = await makeService({
    tables: () => first.domain, persistedSessions: [session.id],
    archivedSessionIds: [session.id],
  })
  await second.send('m2', '新问题')
  assert.equal(second.resumed.length, 0)
  assert.equal(second.created.length, 1)
  assert.notEqual(second.created[0].id, session.id)
  assert.match(second.created[0].prompt, /新问题/)
  assert.equal(second.service.repo.imConversations.get('w1|dingtalk|b1|dm|dm-c1').sessionId, second.created[0].id)
})

test('a conversation Session that cannot be resumed is replaced by a fresh one', async () => {
  const { service, created, resumed, send, turnEnd, setFailResume } = await makeService()
  await send('m1', '旧问题')
  const first = created[0]
  turnEnd(first)
  assert.ok(await waitFor(() => first.disposed))

  setFailResume(true)
  await send('m2', '新问题')
  assert.equal(resumed.length, 0)
  assert.equal(created.length, 2)
  assert.notEqual(created[1].id, first.id)
  assert.match(created[1].prompt, /新问题/)
  assert.equal(service.repo.imConversations.get('w1|dingtalk|b1|dm|dm-c1').sessionId, created[1].id)
})

test('different users and groups keep separate conversation Sessions', async () => {
  const { service, created, send, turnEnd } = await makeService()
  await service.repo.grants.put('grant:g1', {
    grantId: 'grant:g1', workspaceId: 'w1', type: 'group', targetId: 'g1', createdAt: new Date().toISOString(),
  })
  await send('m1', '私聊一', { id: 'dm-a', type: 'dm' })
  await send('m2', '群聊一', { id: 'g1', type: 'group' })
  await send('m3', '另一个私聊', { id: 'dm-b', type: 'dm' })
  assert.equal(created.length, 3)
  assert.equal(new Set(created.map(item => item.id)).size, 3)
  assert.equal(service.repo.allImConversations().length, 3)
  for (const session of created) turnEnd(session)
  assert.ok(await waitFor(() => created.every(item => item.disposed)))
})

test('a removed or renamed bot drops its conversation bindings', async () => {
  const first = await makeService()
  await first.send('m1', '旧话题')
  const session = first.created[0]
  first.turnEnd(session)
  assert.ok(await waitFor(() => session.disposed))
  assert.equal(first.service.repo.allImConversations().length, 1)

  // The operator removes the bot from the configuration.
  const next = await makeService({ tables: () => first.domain, workspaces: [] })
  await next.service.syncBindings()
  assert.equal(next.service.repo.allImConversations().length, 0)
})

test('a reply with another message ref is rejected', async () => {
  const { created, resumed, send, turnEnd, service } = await makeService()
  await send('m1', '旧话题')
  const first = created[0]
  await service.tool.reply('dingtalk|b1|m1', '回答', { agent: { id: first.id } })
  turnEnd(first)
  assert.ok(await waitFor(() => first.disposed))
  await send('m2', '新话题')
  const second = resumed[0]
  await assert.rejects(
    () => service.tool.reply('dingtalk|b1|m1', '重复回答', { agent: { id: second.id } }),
    /replyTargetRef must be the current message/,
  )
  // The current message's ref still works.
  const reply = await service.tool.reply('dingtalk|b1|m2', '回答二', { agent: { id: second.id } })
  assert.equal(reply.ok, true)
})

test('a live conversation Session owned by another process is not replaced', async () => {
  const first = await makeService()
  await first.send('m1', '第一句')
  const session = first.created[0]
  first.turnEnd(session)
  assert.ok(await waitFor(() => session.disposed))
  const second = await makeService({
    tables: () => first.domain, persistedSessions: [session.id], liveSessionIds: [session.id],
  })
  await second.send('m2', '第二句')
  assert.equal(second.resumed.length, 0)
  assert.equal(second.service.repo.inbound.get('dingtalk|b1|m2').state, 'pending')
  assert.equal(second.service.repo.imConversations.get('w1|dingtalk|b1|dm|dm-c1').sessionId, session.id)
})

test('an IM message is delivered into a host-kept idle conversation Session', async () => {
  const first = await makeService()
  await first.send('m1', '第一句')
  const session = first.created[0]
  first.turnEnd(session)
  assert.ok(await waitFor(() => session.disposed))

  // DSH 0.4 keeps a Session opened in the GUI live: an idle Agent the host
  // owns. The plugin must deliver into it, not wait for it to disappear.
  const second = await makeService({
    tables: () => first.domain, persistedSessions: [session.id], liveIdleSessionIds: [session.id],
  })
  await second.send('m2', '第二句')
  assert.equal(second.resumed.length, 0)
  assert.equal(second.service.repo.inbound.get('dingtalk|b1|m2').state, 'dispatched')
  const idle = second.idleAgents[0]
  assert.match(idle.prompt, /第二句/)
  await second.service.tool.reply('dingtalk|b1|m2', '回答', { agent: { id: session.id } })
  assert.equal(second.service.repo.inbound.get('dingtalk|b1|m2').state, 'done')
  second.emit('session/event', idle.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.equal(second.live.has(session.id), true, 'the host-owned Agent is not disposed by the plugin')
  assert.deepEqual(second.workspace.sessionIds, [], 'the borrowed Session is not re-attached: it already belongs to its Workspace')
})

test('an idle host Agent that started running before delivery leaves the message pending', async () => {
  const first = await makeService()
  await first.send('m1', '第一句')
  const session = first.created[0]
  first.turnEnd(session)
  assert.ok(await waitFor(() => session.disposed))

  const second = await makeService({
    tables: () => first.domain, persistedSessions: [session.id], liveIdleSessionIds: [session.id],
  })
  const idle = second.idleAgents[0]
  idle.status = 'running'
  await second.send('m2', '第二句')
  assert.equal(second.service.repo.inbound.get('dingtalk|b1|m2').state, 'pending')
  assert.equal(second.service.repo.inbound.get('dingtalk|b1|m2').attempts, undefined)
})

test('a planned stop marks a running Run, and the next start resumes it once its side effects are settled', async () => {
  const first = await makeService()
  const ticket = {
    ticketId: 'w1|o/r|issue|7', workspaceId: 'w1', objectType: 'issue', number: 7, repository: 'o/r',
    state: 'tracking', externalState: 'open',
    labels: ['ready-for-agent'], links: [], createdAt: 't', updatedAt: 't',
  }
  await first.service.repo.tickets.put(ticket.ticketId, ticket)
  await first.service.repo.runs.put('run-old', {
    runId: 'run-old', workspaceId: 'w1', ticketId: ticket.ticketId, triggerEventIds: [], sessionId: 's-old',
    branch: 'agent/issue-7', status: 'queued', startedAt: 't',
  })
  let release
  const held = new Promise(resolve => { release = resolve })
  let started = false
  first.service.runner.execute = async (runId) => {
    started = true
    await repoPutRunning(first.service, runId)
    await held
    return 'succeeded'
  }
  first.service.pump('w1')
  assert.ok(await waitFor(() => started))
  const stopping = first.service.stop()
  await new Promise(resolve => setTimeout(resolve, 10))
  release()
  await stopping
  assert.equal(first.service.repo.runOf('run-old').interruptedBy, 'shutdown')

  const second = await makeService({ tables: () => first.domain })
  const executed = []
  second.service.runner.execute = async (runId) => { executed.push(runId); return 'succeeded' }
  await second.service.start()
  try {
    assert.ok(await waitFor(() => executed.length === 1))
    assert.notEqual(executed[0], 'run-old')
    assert.equal(second.service.repo.runOf('run-old').status, 'interrupted')
    const resumed = second.service.repo.ticketOf('w1', 'o/r', 'issue', 7)
    assert.equal(resumed.state, 'tracking')
    assert.equal(resumed.waitReason, undefined)
    assert.deepEqual(second.service.repo.runsOfTicket(ticket.ticketId).map(r => r.runId).sort(), ['run-old', executed[0]].sort())
    assert.deepEqual(second.service.repo.runOf(executed[0]).triggerEventIds, [])
  } finally {
    await second.service.stop()
  }
})

test('a crashed Run still waits for a human after restart (only a planned reload resumes automatically)', async () => {
  const { service } = await makeService()
  const ticket = {
    ticketId: 'w1|o/r|issue|8', workspaceId: 'w1', objectType: 'issue', number: 8, repository: 'o/r',
    state: 'tracking', externalState: 'open', labels: ['ready-for-agent'], links: [], createdAt: 't', updatedAt: 't',
  }
  await service.repo.tickets.put(ticket.ticketId, ticket)
  await service.repo.runs.put('run-crash', {
    runId: 'run-crash', workspaceId: 'w1', ticketId: ticket.ticketId, triggerEventIds: [], sessionId: 's-crash',
    branch: 'agent/issue-8', status: 'running', startedAt: 't',
  })
  const executed = []
  service.runner.execute = async (runId) => { executed.push(runId); return 'succeeded' }
  await service.start()
  try {
    await waitFor(() => service.repo.runOf('run-crash').status === 'interrupted')
    assert.equal(service.repo.runOf('run-crash').interruptedBy, undefined)
    assert.equal(service.repo.ticketOf('w1', 'o/r', 'issue', 8).state, 'needs_human')
    assert.equal(executed.length, 0)
  } finally {
    await service.stop()
  }
})

test('a planned reload with an unconfirmed external action still waits for a human instead of retrying', async () => {
  const { service } = await makeService()
  const ticket = {
    ticketId: 'w1|o/r|issue|9', workspaceId: 'w1', objectType: 'issue', number: 9, repository: 'o/r',
    state: 'needs_human', externalState: 'open', waitReason: 'run interrupted; verify side effects before retrying',
    labels: ['ready-for-agent'], links: [], createdAt: 't', updatedAt: 't',
  }
  await service.repo.tickets.put(ticket.ticketId, ticket)
  await service.repo.runs.put('run-old', {
    runId: 'run-old', workspaceId: 'w1', ticketId: ticket.ticketId, triggerEventIds: [], sessionId: 's-old',
    branch: 'agent/issue-9', status: 'interrupted', interruptedBy: 'shutdown', startedAt: 't', endedAt: 't',
  })
  await service.repo.calls.put('comment:run-old:x', {
    callId: 'comment:run-old:x', workspaceId: 'w1', runId: 'run-old', toolName: 'superagent_comment',
    argumentsDigest: 'x', expectedExternal: { number: 9, bodyDigest: 'x' }, status: 'intent', createdAt: 't',
  })
  const executed = []
  service.runner.execute = async (runId) => { executed.push(runId); return 'succeeded' }
  await service.start()
  try {
    const parked = service.repo.ticketOf('w1', 'o/r', 'issue', 9)
    assert.equal(parked.state, 'needs_human')
    assert.match(parked.waitReason, /could not be confirmed|unconfirmed|verify/)
    assert.equal(service.repo.calls.get('comment:run-old:x').status, 'unknown')
    assert.equal(executed.length, 0)
  } finally {
    await service.stop()
  }
})

test('an older unknown action does not block resuming a Run interrupted by a planned stop', async () => {
  const { service } = await makeService()
  const ticket = {
    ticketId: 'w1|o/r|issue|10', workspaceId: 'w1', objectType: 'issue', number: 10, repository: 'o/r',
    state: 'needs_human', externalState: 'open', waitReason: 'plugin stopped while the run was active (planned reload); it resumes after restart',
    labels: ['ready-for-agent'], links: [], createdAt: 't', updatedAt: 't',
  }
  await service.repo.tickets.put(ticket.ticketId, ticket)
  await service.repo.runs.put('run-older', {
    runId: 'run-older', workspaceId: 'w1', ticketId: ticket.ticketId, triggerEventIds: [], sessionId: 's-0',
    branch: 'agent/issue-10', status: 'failed', startedAt: 't0', endedAt: 't0',
  })
  await service.repo.runs.put('run-last', {
    runId: 'run-last', workspaceId: 'w1', ticketId: ticket.ticketId, triggerEventIds: [], sessionId: 's-1',
    branch: 'agent/issue-10', status: 'interrupted', interruptedBy: 'shutdown', startedAt: 't1', endedAt: 't1',
  })
  await service.repo.calls.put('comment:run-older:x', {
    callId: 'comment:run-older:x', workspaceId: 'w1', runId: 'run-older', toolName: 'superagent_comment',
    argumentsDigest: 'x', expectedExternal: { number: 10, bodyDigest: 'x' }, status: 'unknown', createdAt: 't0',
  })
  const executed = []
  service.runner.execute = async (runId) => { executed.push(runId); return 'succeeded' }
  await service.start()
  try {
    assert.ok(await waitFor(() => executed.length === 1))
    assert.notEqual(executed[0], 'run-last')
    assert.equal(service.repo.ticketOf('w1', 'o/r', 'issue', 10).state, 'tracking')
  } finally {
    await service.stop()
  }
})

test('the service is busy while a Session turn runs and wakes idle waiters after it ends', async () => {
  const { service, created, send, turnEnd } = await makeService()
  assert.equal(service.isBusy(), false)
  await send('m1', '你好')
  assert.equal(service.isBusy(), true)
  const waiting = service.waitForIdle()
  turnEnd(created[0])
  await waitFor(() => created[0].disposed)
  await waiting
  assert.equal(service.isBusy(), false)
})

test('the service is busy while a Run is running and wakes idle waiters when it finishes', async () => {
  const { service } = await makeService()
  const ticket = {
    ticketId: 'w1|o/r|issue|11', workspaceId: 'w1', objectType: 'issue', number: 11, repository: 'o/r',
    state: 'tracking', externalState: 'open', labels: ['ready-for-agent'], links: [], createdAt: 't', updatedAt: 't',
  }
  await service.repo.tickets.put(ticket.ticketId, ticket)
  await service.repo.runs.put('run-busy', {
    runId: 'run-busy', workspaceId: 'w1', ticketId: ticket.ticketId, triggerEventIds: [], sessionId: 's-busy',
    branch: 'agent/issue-11', status: 'queued', startedAt: 't',
  })
  let release
  const held = new Promise(resolve => { release = resolve })
  service.runner.execute = async (runId) => {
    await repoPutRunning(service, runId)
    await held
    await service.repo.runs.put(runId, { ...service.repo.runOf(runId), status: 'succeeded' })
    return 'succeeded'
  }
  service.pump('w1')
  assert.ok(await waitFor(() => service.repo.runOf('run-busy')?.status === 'running'))
  assert.equal(service.isBusy(), true)
  const waiting = service.waitForIdle()
  release()
  await waitFor(() => service.isBusy() === false)
  await waiting
  assert.equal(service.isBusy(), false)
})

test('a queued Run alone does not make the service busy', async () => {
  const { service } = await makeService()
  const ticket = {
    ticketId: 'w1|o/r|issue|12', workspaceId: 'w1', objectType: 'issue', number: 12, repository: 'o/r',
    state: 'tracking', externalState: 'open', labels: [], links: [], createdAt: 't', updatedAt: 't',
  }
  await service.repo.tickets.put(ticket.ticketId, ticket)
  await service.repo.runs.put('run-queued', {
    runId: 'run-queued', workspaceId: 'w1', ticketId: ticket.ticketId, triggerEventIds: [], sessionId: '',
    branch: 'agent/issue-12', status: 'queued', startedAt: 't',
  })
  assert.equal(service.isBusy(), false)
})

test('a Run deferred while its Session is held is not started before its retry time unless the Session is idle again', async () => {
  const { service, live } = await makeService()
  const ticket = {
    ticketId: 'w1|o/r|issue|13', workspaceId: 'w1', objectType: 'issue', number: 13, repository: 'o/r',
    state: 'tracking', externalState: 'open', labels: [], links: [], createdAt: 't', updatedAt: 't',
  }
  await service.repo.tickets.put(ticket.ticketId, ticket)
  await service.repo.runs.put('run-deferred', {
    runId: 'run-deferred', workspaceId: 'w1', ticketId: ticket.ticketId, triggerEventIds: [], sessionId: 's-held',
    branch: 'agent/issue-13', status: 'queued', startedAt: 't',
    deferredUntil: new Date(Date.now() + 60000).toISOString(),
  })
  live.set('s-held', { id: 's-held', status: 'running', session: { id: 's-held' } })
  const executed = []
  service.runner.execute = async (runId) => {
    executed.push(runId)
    await service.repo.runs.put(runId, { ...service.repo.runOf(runId), status: 'succeeded', endedAt: 't' })
    return 'succeeded'
  }
  service.pump('w1')
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(executed, [], 'a held Session keeps the deferred Run waiting')

  // The host now keeps the Session idle: it can be borrowed without waiting.
  live.set('s-held', { id: 's-held', status: 'idle', session: { id: 's-held' } })
  service.pump('w1')
  assert.ok(await waitFor(() => executed.length === 1))
  assert.equal(executed[0], 'run-deferred')
})

test('a conversation queue that is still draining keeps the service busy until its next turn ends', async () => {
  const { service, created, resumed, send, turnStart, emit } = await makeService({ holdCancel: true })
  await send('m1', 'first')
  const first = created[0]
  turnStart(first)
  await send('m2', 'second')
  await send('m3', 'third')
  emit('session/event', first.agent.session, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  assert.ok(await waitFor(() => resumed.length === 1))
  let idle = false
  void service.waitForIdle().then(() => { idle = true })

  // The third-message turn ends; the queued second message starts its own
  // dispatch immediately, before its Session is registered.
  emit('session/event', resumed[0].agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.equal(service.isBusy(), true, 'the queue is still draining')
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(idle, false, 'waitForIdle does not resolve between queued messages')
  assert.ok(await waitFor(() => resumed.length === 2))
  emit('session/event', resumed[1].agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.ok(await waitFor(() => idle))
  assert.equal(service.isBusy(), false)
})

test('a failed IM dispatch still wakes a waiter registered while its queue was busy', async () => {
  const { service, send, setFailCreate } = await makeService()
  setFailCreate(true)
  const inFlight = send('m1', '你好')
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(service.isBusy(), true, 'the conversation queue is busy while dispatching')
  let idle = false
  const waiting = service.waitForIdle().then(() => { idle = true })
  await inFlight
  await waiting
  assert.equal(idle, true)
  assert.equal(service.isBusy(), false)
})

// ---- One-off tasks started from an IM conversation -------------------------

test('an IM Session starts a one-off task: the task Run is created in the originating workspace, then its result is delivered to that conversation', async () => {
  const { service, created, resumed, sent, send, turnStart, turnEnd } = await makeService({
    workspaces: [
      { workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github', bot: { botId: 'b1', platform: 'dingtalk', clientId: 'k', clientSecret: 's', enabled: true } },
      { workspacePath: '/tmp/w2', repository: 'awesome/plugins', forge: 'github' },
    ],
  })
  await send('m1', '请帮我去插件市场删掉那段过时说明')
  const imSession = created[0]
  turnStart(imSession)
  stubTaskWorktrees(service)
  const started = await service.tool.startTask(
    { repository: 'awesome/plugins', instruction: 'Remove the stale note from the market entry and open a PR.' },
    { agent: { id: imSession.id } },
  )
  assert.equal(started.ok, true)
  assert.equal(started.repository, 'awesome/plugins')
  const taskRecord = service.repo.taskOf(started.taskId)
  assert.equal(taskRecord.sourceWorkspaceId, 'w1')
  assert.equal(taskRecord.workspaceId, 'w1')
  assert.equal(taskRecord.repository, 'awesome/plugins')
  assert.equal(taskRecord.conversationKey, 'w1|dingtalk|b1|dm|dm-c1')
  const run = service.repo.runOf(taskRecord.runId)
  assert.equal(run.purpose, 'task')
  assert.equal(run.workspaceId, 'w1', 'the task Session is created in the conversation\'s own workspace')
  assert.equal(run.ticketId, `task:${run.runId}`)
  assert.ok(run.branch.startsWith('task/'))

  // The task Run starts in the originating workspace on its own temporary Session.
  assert.ok(await waitFor(() => created.length === 2 && service.workspaceOfSession(created[1].id)))
  const taskSession = created[1]
  assert.notEqual(taskSession.id, imSession.id)
  assert.equal(service.workspaceOfSession(taskSession.id)?.binding.workspaceId, 'w1')
  assert.match(taskSession.prompt, /Remove the stale note/)
  assert.match(taskSession.prompt, /one-off task/i)
  assert.match(taskSession.prompt, /Target repository hint from the conversation: awesome\/plugins/)
  turnStart(taskSession)
  // The IM Session answers the user and ends its turn before the task finishes.
  await service.tool.reply('dingtalk|b1|m1', '好的，我在另一个仓库处理，完成后告诉你。', { agent: { id: imSession.id } })
  turnEnd(imSession)
  assert.ok(await waitFor(() => imSession.disposed))

  await service.tool.report({ status: 'succeeded', summary: 'Removed the note and opened a PR', links: ['https://example.test/pr/7'] }, { agent: { id: taskSession.id } })
  turnEnd(taskSession)
  assert.ok(await waitFor(() => taskSession.disposed))
  // The IM conversation Session gets a task-result message; no direct IM reply was sent.
  assert.ok(await waitFor(() => resumed.length === 1))
  assert.equal(resumed[0].id, imSession.id)
  assert.match(resumed[0].prompt, /task you started has finished/)
  assert.match(resumed[0].prompt, /Removed the note and opened a PR/)
  assert.match(resumed[0].prompt, /https:\/\/example\.test\/pr\/7/)
  assert.equal(sent.length, 2, 'the receipt and the earlier reply, not a plugin reply')
  assert.equal(sent.filter(item => /已收到/.test(item.text)).length, 1)
  // The IM Session writes the user-facing reply itself.
  const resultKey = service.repo.inbound.get('task-result|' + started.taskId)?.key
  assert.ok(resultKey)
  await service.tool.reply(resultKey, '已完成，PR 链接：https://example.test/pr/7', { agent: { id: imSession.id } })
  assert.equal(sent.length, 3)
  assert.match(sent[2].text, /https:\/\/example\.test\/pr\/7/)
  turnEnd(resumed[0])
})

test('a task may target any repository, even one that is not a configured workspace', async () => {
  const { service, created, send, turnStart, resumed, turnEnd } = await makeService()
  await send('m1', '去 awesome-dsh-plugin 改条目并开 PR')
  const imSession = created[0]
  turnStart(imSession)
  stubTaskWorktrees(service)
  const started = await service.tool.startTask(
    { repository: 'awesome-dsh-plugin/awesome-dsh-plugin', instruction: 'Remove the stale entry and open a PR.' },
    { agent: { id: imSession.id } },
  )
  assert.equal(started.ok, true)
  assert.equal(started.repository, 'awesome-dsh-plugin/awesome-dsh-plugin')
  const taskRecord = service.repo.taskOf(started.taskId)
  assert.equal(taskRecord.workspaceId, 'w1')
  assert.equal(taskRecord.repository, 'awesome-dsh-plugin/awesome-dsh-plugin')
  const run = service.repo.runOf(started.runId)
  assert.equal(run.workspaceId, 'w1')
  assert.ok(await waitFor(() => created.length === 2 && service.workspaceOfSession(created[1].id)))
  const taskSession = created[1]
  assert.equal(service.workspaceOfSession(taskSession.id)?.binding.workspaceId, 'w1')
  assert.match(taskSession.prompt, /awesome-dsh-plugin\/awesome-dsh-plugin/)
  turnStart(taskSession)
  await service.tool.reply('dingtalk|b1|m1', '好的，我开始处理。', { agent: { id: imSession.id } })
  turnEnd(imSession)
  assert.ok(await waitFor(() => imSession.disposed))
  // The task still reports its result back to the originating conversation.
  await service.tool.report({ status: 'succeeded', summary: 'Entry updated; PR opened', links: ['https://example.test/pr/9'] }, { agent: { id: taskSession.id } })
  turnEnd(taskSession)
  assert.ok(await waitFor(() => taskSession.disposed))
  assert.ok(await waitFor(() => resumed.length === 1))
  assert.equal(resumed[0].id, imSession.id)
  assert.match(resumed[0].prompt, /task you started has finished/)
  assert.match(resumed[0].prompt, /awesome-dsh-plugin\/awesome-dsh-plugin/)
  assert.match(resumed[0].prompt, /https:\/\/example\.test\/pr\/9/)
})

test('a task may start without a repository hint and still runs in the originating workspace', async () => {
  const { service, created, send, turnStart } = await makeService()
  await send('m1', '查一下线上那个服务的状态')
  const imSession = created[0]
  turnStart(imSession)
  stubTaskWorktrees(service)
  // The repository hint is optional, and the conversation's own repository is
  // allowed: a task is not limited by project or git repository.
  const started = await service.tool.startTask(
    { instruction: 'Check the service status and report back.' },
    { agent: { id: imSession.id } },
  )
  assert.equal(started.ok, true)
  assert.equal(started.repository, '')
  const taskRecord = service.repo.taskOf(started.taskId)
  assert.equal(taskRecord.workspaceId, 'w1')
  assert.equal(taskRecord.repository, '')
  // The IM prompt has no configured-repository list to offer or exclude.
  assert.doesNotMatch(imSession.prompt, /## Task repositories/)
  assert.doesNotMatch(imSession.prompt, /configured workspace/)
})

test('a task may target the conversation\'s own repository (a change to this project is no longer refused)', async () => {
  const { service, created, send, turnStart } = await makeService()
  await send('m1', '改一下本项目的 docs')
  const imSession = created[0]
  turnStart(imSession)
  stubTaskWorktrees(service)
  const started = await service.tool.startTask(
    { repository: 'o/r', instruction: 'Do something in this project' },
    { agent: { id: imSession.id } },
  )
  assert.equal(started.ok, true)
  const taskRecord = service.repo.taskOf(started.taskId)
  assert.equal(taskRecord.workspaceId, 'w1')
  assert.equal(taskRecord.repository, 'o/r')
  assert.ok(await waitFor(() => created.length === 2 && service.workspaceOfSession(created[1].id)))
  assert.equal(service.workspaceOfSession(created[1].id)?.binding.workspaceId, 'w1')
})

test('only an IM conversation Session may start a task; a Run-owned Session is refused', async () => {
  const { service, created, send, turnStart } = await makeService({
    workspaces: [
      { workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github', bot: { botId: 'b1', platform: 'dingtalk', clientId: 'k', clientSecret: 's', enabled: true } },
      { workspacePath: '/tmp/w2', repository: 'awesome/plugins', forge: 'github' },
    ],
  })
  await send('m1', 'hello')
  const imSession = created[0]
  turnStart(imSession)
  stubTaskWorktrees(service)
  const started = await service.tool.startTask(
    { repository: 'awesome/plugins', instruction: 'Update docs' },
    { agent: { id: imSession.id } },
  )
  assert.ok(started.taskId)
  assert.ok(await waitFor(() => created.length === 2 && service.workspaceOfSession(created[1].id)))
  // The task Run's own Session (no IM conversation, bound to a Run) is refused.
  await assert.rejects(
    () => service.tool.startTask(
      { repository: 'awesome/plugins', instruction: 'nested' },
      { agent: { id: created[1].id } },
    ),
    /only an IM conversation Session can start a task/,
  )
  // An arbitrary Session id is refused too.
  await assert.rejects(
    () => service.tool.startTask({ repository: 'o/r', instruction: 'x' }, { agent: { id: 'not-a-session' } }),
    /only an IM conversation Session can start a task/,
  )
})

test('a task finished while the IM conversation is busy waits for its turn and then reports, exactly once', async () => {
  const { service, created, resumed, send, turnStart, turnEnd } = await makeService({
    workspaces: [
      { workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github', bot: { botId: 'b1', platform: 'dingtalk', clientId: 'k', clientSecret: 's', enabled: true } },
      { workspacePath: '/tmp/w2', repository: 'awesome/plugins', forge: 'github' },
    ],
  })
  await send('m1', 'go do the task')
  const imSession = created[0]
  turnStart(imSession)
  stubTaskWorktrees(service)
  const started = await service.tool.startTask(
    { repository: 'awesome/plugins', instruction: 'Update docs' },
    { agent: { id: imSession.id } },
  )
  assert.ok(started.taskId)
  assert.ok(await waitFor(() => created.length === 2 && service.workspaceOfSession(created[1].id)))
  const taskSession = created[1]
  turnStart(taskSession)
  await service.tool.report({ status: 'succeeded', summary: 'done' }, { agent: { id: taskSession.id } })
  turnEnd(taskSession)
  assert.ok(await waitFor(() => taskSession.disposed))
  // The IM session is still answering the original message: the result queues,
  // and is delivered only after that turn ends.
  assert.equal(resumed.length, 0)
  await service.tool.reply('dingtalk|b1|m1', 'OK, 我在做', { agent: { id: imSession.id } })
  assert.equal(service.repo.inbound.get('dingtalk|b1|m1').state, 'done')
  turnEnd(imSession)
  assert.ok(await waitFor(() => resumed.length === 1))
  assert.equal(resumed[0].id, imSession.id)
  assert.match(resumed[0].prompt, /task you started has finished/)
})

test('a task can be cancelled from its conversation while queued, and the conversation is told', async () => {
  const { service, created, resumed, send, turnStart, turnEnd } = await makeService({
    workspaces: [
      { workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github', bot: { botId: 'b1', platform: 'dingtalk', clientId: 'k', clientSecret: 's', enabled: true } },
      { workspacePath: '/tmp/w2', repository: 'awesome/plugins', forge: 'github' },
    ],
  })
  await send('m1', 'go')
  const imSession = created[0]
  turnStart(imSession)
  const started = await service.tool.startTask(
    { repository: 'awesome/plugins', instruction: 'Update docs' },
    { agent: { id: imSession.id } },
  )
  service.pump = () => {} // keep the task queued
  const cancelled = await service.tool.cancelTask({ taskId: started.taskId }, { agent: { id: imSession.id } })
  assert.equal(cancelled.ok, true)
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(service.repo.runOf(started.runId).status, 'cancelled')
  await service.tool.reply('dingtalk|b1|m1', '已取消', { agent: { id: imSession.id } })
  turnEnd(imSession)
  assert.ok(await waitFor(() => resumed.length === 1))
  assert.match(resumed[0].prompt, /task you started has finished/)
  assert.match(resumed[0].prompt, /cancelled/)
  // A finished task cannot be cancelled again.
  const again = await service.tool.cancelTask({ taskId: started.taskId }, { agent: { id: imSession.id } })
  assert.equal(again.ok, false)
})

test('another conversation cannot cancel a task it did not start', async () => {
  const { service, created, send, turnStart } = await makeService({
    workspaces: [
      { workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github', bot: { botId: 'b1', platform: 'dingtalk', clientId: 'k', clientSecret: 's', enabled: true } },
      { workspacePath: '/tmp/w2', repository: 'awesome/plugins', forge: 'github' },
    ],
  })
  await send('m1', 'go')
  const imSession = created[0]
  turnStart(imSession)
  const started = await service.tool.startTask(
    { repository: 'awesome/plugins', instruction: 'Update docs' },
    { agent: { id: imSession.id } },
  )
  assert.ok(started.taskId)
  await send('m2', 'other', { id: 'dm-c2', type: 'dm' })
  const other = created[1]
  await assert.rejects(
    () => service.tool.cancelTask({ taskId: started.taskId }, { agent: { id: other.id } }),
    /not started by this conversation/,
  )
})

test('a task interrupted by a planned plugin stop resumes once as a new Run on the same branch', async () => {
  const first = await makeService({
    workspaces: [
      { workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github', bot: { botId: 'b1', platform: 'dingtalk', clientId: 'k', clientSecret: 's', enabled: true } },
      { workspacePath: '/tmp/w2', repository: 'awesome/plugins', forge: 'github' },
    ],
  })
  await first.send('m1', 'go')
  const imSession = first.created[0]
  first.turnStart(imSession)
  stubTaskWorktrees(first.service)
  const started = await first.service.tool.startTask(
    { repository: 'awesome/plugins', instruction: 'Update docs' },
    { agent: { id: imSession.id } },
  )
  const task = first.service.repo.taskOf(started.taskId)
  const target = first.service.repo.bindingOf(task.workspaceId)
  const run = first.service.repo.runOf(started.runId)
  await first.service.repo.runs.put(run.runId, { ...run, status: 'running', interruptedBy: 'shutdown', endedAt: 't', error: 'host shut down' })

  const second = await makeService({
    tables: () => first.domain,
    workspaces: [
      { workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github', bot: { botId: 'b1', platform: 'dingtalk', clientId: 'k', clientSecret: 's', enabled: true } },
      { workspacePath: '/tmp/w2', repository: 'awesome/plugins', forge: 'github' },
    ],
  })
  const executed = []
  second.service.runner.execute = async (runId) => { executed.push(runId); return 'succeeded' }
  await second.service.start()
  try {
    assert.ok(await waitFor(() => executed.length === 1))
    const resumedRun = second.service.repo.runOf(executed[0])
    assert.equal(resumedRun.purpose, 'task')
    assert.equal(resumedRun.taskId, task.taskId)
    assert.equal(resumedRun.branch, run.branch)
    assert.equal(second.service.repo.taskOf(task.taskId).attempts, 1)
    assert.equal(second.service.repo.taskOf(task.taskId).runId, executed[0])
    assert.equal(target.workspaceId, resumedRun.workspaceId)
  } finally {
    await second.service.stop()
  }
})
