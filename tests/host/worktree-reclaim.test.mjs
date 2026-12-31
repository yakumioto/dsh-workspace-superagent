import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createService } from '../../src/host/core/service.ts'

function memoryDomain() {
  const tables = new Map()
  const table = name => {
    if (!tables.has(name)) tables.set(name, new Map())
    const m = tables.get(name)
    return {
      get: k => m.get(k), entries: () => m.entries(), keys: () => m.keys(), get size() { return m.size },
      async put(k, v) { m.set(k, v) }, async delete(k) { return m.delete(k) },
    }
  }
  return { name: 'test', table, async close() {} }
}

const WORKTREE_ID = 'w1|agent/issue-1'

function fakeSubprocess(calls) {
  const sha = 'a'.repeat(40)
  return {
    spawn({ argv, cwd, env }) {
      calls.push({ argv, cwd, env })
      const command = argv.join(' ')
      let out = ''
      if (command === 'git rev-parse HEAD') out = `${sha}\n`
      else if (command === 'git status --porcelain') out = ''
      const handle = {
        done: Promise.resolve({ exitCode: 0 }),
        collected: {
          stdout: { readFrom: () => ({ text: out }) },
          stderr: { readFrom: () => ({ text: '' }) },
        },
      }
      return handle
    },
  }
}

async function makeService({ readinessPollMs = 0, proxy } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'wsa-reclaim-'))
  const worktreePath = join(dir, '.worktrees', 'issue-1')
  await mkdir(worktreePath, { recursive: true })
  const domain = memoryDomain()
  const calls = []
  const listeners = new Map()
  const liveAgents = []
  const wd = new Map()
  const attached = []
  const workspace = {
    id: 'w1',
    path: dir,
    sessionIds: [],
    async attachSession(id) { attached.push(id) },
    async detachSession() {},
  }
  const mainAgent = {
    id: 'main-1',
    session: { id: 'main-1', readEvents: async () => [] },
    model: { select() {} },
    followup() {},
    whenIdle: async () => {},
  }
  const services = {
    subprocess: fakeSubprocess(calls),
    agents: { get: () => undefined, list: () => [...liveAgents] },
    sessionController: {
      create: async () => ({ sessionId: 'main-1' }),
      resolveAgent: async () => ({ agent: mainAgent }),
    },
    workingDirectory: { get: session => wd.get(session?.id), set: async () => {} },
    agentPresets: { list: async () => [], mount: async () => {} },
    workspaceRegistry: {
      create: async () => workspace,
      get: id => (id === workspace.id ? workspace : undefined),
      list: () => [workspace],
      archivedSessionIds: [],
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
    pollIntervalMs: 0, readinessPollMs,
    workspaces: [{ workspacePath: dir, repository: 'o/r', forge: 'github', ...(proxy ? { proxy } : {}) }],
  }
  const service = await createService({ ctx, config, log: () => {}, adapters: new Map() })
  await service.syncBindings()
  const binding = service.repo.bindingOf('w1')
  await service.repo.tickets.put('w1|o/r|issue|1', {
    ticketId: 'w1|o/r|issue|1', workspaceId: 'w1', objectType: 'issue', number: 1, repository: 'o/r',
    state: 'closed', externalState: 'closed', labels: [], links: [], createdAt: 't', updatedAt: 't',
  })
  await service.repo.tickets.put('w1|o/r|pr|2', {
    ticketId: 'w1|o/r|pr|2', workspaceId: 'w1', objectType: 'pr', number: 2, repository: 'o/r',
    state: 'closed', externalState: 'merged', branch: 'agent/issue-1', labels: [], links: [],
    createdAt: 't', updatedAt: 't',
  })
  const worktree = {
    worktreeId: WORKTREE_ID, workspaceId: 'w1', repository: 'o/r', ticketId: 'w1|o/r|issue|1',
    path: worktreePath, branch: 'agent/issue-1', baseCommit: 'base', state: 'unknown',
    reclaimReason: 'a live Session still points at this directory', createdAt: 't', updatedAt: 't',
  }
  await service.repo.worktrees.put(WORKTREE_ID, worktree)
  return { service, binding, worktree, worktreePath, calls, liveAgents, wd, ctx }
}

async function waitFor(predicate, timeoutMs = 500) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  return false
}

test('reclaim: session/disposed triggers re-evaluation and reclaims a previously blocked worktree', async () => {
  const { service, binding, worktree, worktreePath, calls, liveAgents, wd, ctx } = await makeService()
  const session = { id: 's-live' }
  liveAgents.push({ id: 's-live', session })
  wd.set('s-live', worktreePath)
  const blocked = await service.worktrees.evaluateReclaim(binding, worktree)
  assert.equal(blocked.state, 'unknown')
  assert.match(blocked.reason, /live Session/)

  liveAgents.length = 0
  ctx.emit('session/disposed', session)
  assert.ok(await waitFor(() => service.repo.worktrees.get(WORKTREE_ID)?.state === 'reclaimed'),
    `state was ${service.repo.worktrees.get(WORKTREE_ID)?.state}`)
  assert.ok(calls.some(c => c.argv.slice(0, 3).join(' ') === 'git worktree remove'))
})

test('reclaim: a derived subagent Session does not hold the worktree forever', async () => {
  const { service, binding, worktree, worktreePath, liveAgents, wd } = await makeService()
  const child = { id: 's-child', header: { origin: 'subagent', parentSession: 's-worker' } }
  liveAgents.push({ id: 's-child', session: child })
  wd.set('s-child', worktreePath)
  const result = await service.worktrees.evaluateReclaim(binding, worktree)
  assert.equal(result.state, 'reclaimed')
})

test('reclaim: the periodic sweep reclaims a worktree that was blocked earlier', async () => {
  const { service, worktreePath, liveAgents, wd } = await makeService({ readinessPollMs: 20 })
  const session = { id: 's-live' }
  liveAgents.push({ id: 's-live', session })
  wd.set('s-live', worktreePath)
  await service.start()
  try {
    liveAgents.length = 0
    assert.ok(await waitFor(() => service.repo.worktrees.get(WORKTREE_ID)?.state === 'reclaimed', 1000),
      `state was ${service.repo.worktrees.get(WORKTREE_ID)?.state}`)
  } finally {
    await service.stop()
  }
})


test('reclaim: a workspace proxy reaches the worktree git subprocesses', async () => {
  const proxy = 'http://127.0.0.1:7890'
  const { service, binding, worktree, calls } = await makeService({ proxy })
  assert.deepEqual(binding.policy.proxy, { url: proxy })
  await service.worktrees.evaluateReclaim(binding, worktree)
  assert.ok(calls.length > 0)
  assert.ok(calls.every(call => call.env?.HTTPS_PROXY === proxy && call.env?.HTTP_PROXY === proxy && call.env?.ALL_PROXY === proxy))
})
