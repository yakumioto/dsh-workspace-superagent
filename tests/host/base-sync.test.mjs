import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCommandRunner } from '../../src/host/util/command.ts'
import { createWorktreeManager } from '../../src/host/core/worktrees.ts'
import { createRepo } from '../../src/host/store/repo.ts'
import { createService } from '../../src/host/core/service.ts'

const baseRun = createCommandRunner({ get: () => undefined }, process.cwd())

async function git(cwd, ...args) {
  const result = await baseRun(['git', ...args], { cwd })
  if (result.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout.trim()
}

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

const ticket = {
  ticketId: 'w1|o/r|issue|1', workspaceId: 'w1', objectType: 'issue', number: 1,
  repository: 'o/r', state: 'tracking', title: 'T', labels: [], links: [],
  createdAt: 't', updatedAt: 't', source: { kind: 'external', actor: 'a' },
}

function bindingFor(workspace) {
  return {
    workspaceId: 'w1', workspacePath: workspace, enabled: true, createdAt: 't',
    project: { forge: 'github', host: 'github.com', repository: 'o/r' },
    policy: {
      triggerLabels: [], allowedIdentities: [], maxConcurrency: 2, retryLimit: 3,
      agentPreset: 'standard', worktreeDir: '.worktrees', baseBranch: 'main',
    },
  }
}

async function makeFixture() {
  const root = await mkdtemp(join(tmpdir(), 'wsa-base-sync-'))
  const remote = join(root, 'remote.git')
  const workspace = join(root, 'workspace')
  await git(root, 'init', '--bare', '-q', remote)
  await git(root, 'clone', '-q', remote, workspace)
  await git(workspace, 'config', 'user.email', 'test@example.com')
  await git(workspace, 'config', 'user.name', 'Test')
  await writeFile(join(workspace, 'file.txt'), 'v1\n')
  await git(workspace, 'add', 'file.txt')
  await git(workspace, 'commit', '-m', 'v1')
  await git(workspace, 'branch', '-M', 'main')
  await git(workspace, 'push', '-q', '-u', 'origin', 'main')
  await git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main')
  const other = join(root, 'other')
  await git(root, 'clone', '-q', remote, other)
  await git(other, 'config', 'user.email', 'test@example.com')
  await git(other, 'config', 'user.name', 'Test')
  const advance = async (content) => {
    await writeFile(join(other, 'file.txt'), content)
    await git(other, 'commit', '-qam', `update ${content}`)
    await git(other, 'push', '-q', 'origin', 'main')
    return await git(other, 'rev-parse', 'HEAD')
  }
  return { root, remote, workspace, other, advance, cleanup: () => rm(root, { recursive: true, force: true }) }
}

test('a new work Run worktree is based on the latest origin/<baseBranch>, not local HEAD', async () => {
  const fixture = await makeFixture()
  try {
    const remoteHead = await fixture.advance('v2\n')
    const localHead = await git(fixture.workspace, 'rev-parse', 'HEAD')
    assert.notEqual(remoteHead, localHead)
    const repo = createRepo(memoryDomain())
    const manager = createWorktreeManager({ run: baseRun, repo, log: () => {} })
    const tree = await manager.ensure(bindingFor(fixture.workspace), ticket, 'agent/issue-1', undefined)
    assert.equal(tree.baseCommit, remoteHead)
    assert.equal(tree.baseSync.ok, true)
    assert.equal(tree.baseSync.source, 'origin')
    assert.equal(await readFile(join(tree.path, 'file.txt'), 'utf8'), 'v2\n')
    const record = repo.worktrees.get(tree.worktreeId)
    assert.equal(record.baseCommit, remoteHead)
    assert.equal(record.baseSync.commit, remoteHead)
    // The user's checkout and working tree stay untouched.
    assert.equal(await readFile(join(fixture.workspace, 'file.txt'), 'utf8'), 'v1\n')
    assert.equal(await git(fixture.workspace, 'rev-parse', 'HEAD'), localHead)
    assert.equal(await git(fixture.workspace, 'status', '--porcelain'), '')
  } finally {
    await fixture.cleanup()
  }
})

test('reusing an existing branch worktree still fetches the latest base', async () => {
  const fixture = await makeFixture()
  try {
    const repo = createRepo(memoryDomain())
    const manager = createWorktreeManager({ run: baseRun, repo, log: () => {} })
    const binding = bindingFor(fixture.workspace)
    const first = await manager.ensure(binding, ticket, 'agent/issue-1', undefined)
    const originalBase = first.baseCommit
    const remoteHead = await fixture.advance('v2\n')
    const reused = await manager.ensure(binding, ticket, 'agent/issue-1', undefined)
    assert.equal(reused.created, false)
    assert.equal(reused.baseCommit, originalBase)
    assert.equal(reused.baseSync.ok, true)
    assert.equal(reused.baseSync.commit, remoteHead)
    assert.equal(repo.worktrees.get(reused.worktreeId).baseSync.commit, remoteHead)
  } finally {
    await fixture.cleanup()
  }
})

test('an existing local branch without a worktree records its own tip as the worktree base', async () => {
  const fixture = await makeFixture()
  try {
    const branchTip = await git(fixture.workspace, 'rev-parse', 'HEAD')
    await git(fixture.workspace, 'branch', 'agent/issue-1')
    const remoteHead = await fixture.advance('v2\n')
    const repo = createRepo(memoryDomain())
    const manager = createWorktreeManager({ run: baseRun, repo, log: () => {} })
    const tree = await manager.ensure(bindingFor(fixture.workspace), ticket, 'agent/issue-1', undefined)
    assert.equal(tree.baseSync.ok, true)
    assert.equal(tree.baseSync.commit, remoteHead)
    assert.equal(tree.baseCommit, branchTip)
    assert.equal(repo.worktrees.get(tree.worktreeId).baseCommit, branchTip)
    assert.equal(await readFile(join(tree.path, 'file.txt'), 'utf8'), 'v1\n')
  } finally {
    await fixture.cleanup()
  }
})

test('a failed fetch is logged and falls back to local HEAD explicitly', async () => {
  const fixture = await makeFixture()
  try {
    await fixture.advance('v2\n')
    await git(fixture.workspace, 'remote', 'set-url', 'origin', join(fixture.root, 'missing.git'))
    const localHead = await git(fixture.workspace, 'rev-parse', 'HEAD')
    const repo = createRepo(memoryDomain())
    const logs = []
    const manager = createWorktreeManager({ run: baseRun, repo, log: message => logs.push(message) })
    const tree = await manager.ensure(bindingFor(fixture.workspace), ticket, 'agent/issue-1', undefined)
    assert.equal(tree.baseCommit, localHead)
    assert.equal(tree.baseSync.ok, false)
    assert.equal(tree.baseSync.source, 'local-head')
    assert.match(tree.baseSync.error, /fetch origin main failed/)
    assert.ok(logs.some(message => /base sync:.*fetch origin main failed[\s\S]*falling back to local HEAD/.test(message)))
    assert.equal(await readFile(join(tree.path, 'file.txt'), 'utf8'), 'v1\n')
    assert.equal(repo.worktrees.get(tree.worktreeId).baseSync.ok, false)
  } finally {
    await fixture.cleanup()
  }
})

test('base fetch runs through the workspace proxy', async () => {
  const repo = createRepo(memoryDomain())
  const calls = []
  const run = async (argv, options = {}) => {
    calls.push({ argv, cwd: options.cwd, env: options.env })
    if (argv.includes('fetch')) return { code: 1, stdout: '', stderr: 'fatal: unable to access' }
    return { code: 1, stdout: '', stderr: '' }
  }
  const manager = createWorktreeManager({ run, repo, log: () => {} })
  const binding = bindingFor('/repo')
  binding.policy = { ...binding.policy, proxy: 'http://127.0.0.1:7890' }
  const result = await manager.syncBase(binding)
  assert.equal(result.ok, false)
  const fetch = calls.find(call => call.argv[0] === 'git' && call.argv[1] === 'fetch')
  assert.equal(fetch.cwd, '/repo')
  assert.equal(fetch.env.HTTPS_PROXY, 'http://127.0.0.1:7890')
})

test('concurrent fetches and snapshot refreshes share one fetch and create one snapshot', async () => {
  const fixture = await makeFixture()
  try {
    const remoteHead = await fixture.advance('v2\n')
    let fetches = 0
    let adds = 0
    const run = async (argv, options = {}) => {
      if (argv[0] === 'git' && argv[1] === 'fetch' && argv[2] === 'origin') {
        fetches += 1
        await new Promise(resolve => setTimeout(resolve, 30))
      }
      if (argv[0] === 'git' && argv[1] === 'worktree' && argv[2] === 'add' && argv.includes('--detach')) adds += 1
      return await baseRun(argv, options)
    }
    const repo = createRepo(memoryDomain())
    const manager = createWorktreeManager({ run, repo, log: () => {} })
    const binding = bindingFor(fixture.workspace)
    const [one, two] = await Promise.all([
      manager.ensureBaseSnapshot(binding, { throttleMs: 60_000 }),
      manager.ensureBaseSnapshot(binding, { throttleMs: 60_000 }),
    ])
    assert.equal(fetches, 1)
    assert.equal(adds, 1)
    assert.equal(one.ok, true)
    assert.equal(two.ok, true)
    assert.equal(one.path, two.path)
    assert.equal(one.commit, remoteHead)
    assert.equal(await readFile(join(one.path, 'file.txt'), 'utf8'), 'v2\n')
    // A sequential call inside the throttle window reuses the result.
    const three = await manager.ensureBaseSnapshot(binding, { throttleMs: 60_000 })
    assert.equal(three.path, one.path)
    assert.equal(fetches, 1)
    // Worker Runs fetch fresh, but two concurrent ones share one in-flight fetch.
    await Promise.all([manager.syncBase(binding), manager.syncBase(binding)])
    assert.equal(fetches, 2)
    // Refreshing to a newer base creates a new content-addressed snapshot.
    const newer = await fixture.advance('v3\n')
    const refreshed = await manager.ensureBaseSnapshot(binding, { throttleMs: 0 })
    assert.equal(refreshed.commit, newer)
    assert.notEqual(refreshed.path, one.path)
    assert.equal(await readFile(join(refreshed.path, 'file.txt'), 'utf8'), 'v3\n')
    assert.equal(await readFile(join(one.path, 'file.txt'), 'utf8'), 'v2\n')
  } finally {
    await fixture.cleanup()
  }
})

async function makeImService(workspacePath) {
  const domain = memoryDomain()
  const workspace = {
    id: 'w1', path: workspacePath, sessionIds: [],
    async attachSession() {}, async detachSession() {},
  }
  const created = []
  const live = new Map()
  const listeners = new Map()
  const emit = (type, ...args) => { for (const fn of [...(listeners.get(type) ?? [])]) fn(...args) }
  const services = {
    agents: {
      get: id => live.get(id),
      list: () => [...live.values()],
      create: async ({ sessionId, meta }) => {
        const record = { id: sessionId, meta, prompt: '', disposed: false }
        const agent = {
          id: sessionId,
          session: { id: sessionId },
          followup: message => { record.prompt = message.content.map(part => part.text ?? '').join('\n') },
          cancel: () => emit('session/event', agent.session, { type: 'turn/end', data: { reason: { kind: 'cancelled' } } }),
        }
        record.agent = agent
        live.set(sessionId, agent)
        created.push(record)
        return {
          agent,
          dispose: async () => {
            record.disposed = true
            live.delete(sessionId)
            emit('session/disposed', agent.session)
          },
        }
      },
      resume: async ({ resumeSessionId }) => {
        const record = { id: resumeSessionId, prompt: '', disposed: false, resumed: true }
        const agent = {
          id: resumeSessionId,
          session: { id: resumeSessionId },
          followup: message => { record.prompt = message.content.map(part => part.text ?? '').join('\n') },
          cancel: () => emit('session/event', agent.session, { type: 'turn/end', data: { reason: { kind: 'cancelled' } } }),
        }
        record.agent = agent
        live.set(resumeSessionId, agent)
        created.push(record)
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
    workspaceRegistry: { create: async () => workspace, get: id => (id === 'w1' ? workspace : undefined) },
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
    platform: 'dingtalk', async start() {}, async stop() {}, async send() { return { messageId: 'm' } }, status: () => 'running',
  }
  const config = {
    pollIntervalMs: 0, readinessPollMs: 0,
    workspaces: [{
      workspacePath, repository: 'o/r', forge: 'github',
      bot: { botId: 'b1', platform: 'dingtalk', clientId: 'APPKEY', clientSecret: 'APPSECRET', enabled: true },
    }],
  }
  const service = await createService({ ctx, config, log: () => {}, adapters: new Map([['dingtalk', adapter]]) })
  await service.syncBindings()
  await service.repo.grants.put('grant:u1', {
    grantId: 'grant:u1', workspaceId: 'w1', type: 'user', targetId: 'u1', createdAt: new Date().toISOString(),
  })
  const send = async (key, text) => service.handleInbound({
    key, platform: 'dingtalk', botId: 'b1', conversation: { id: 'c1', type: 'dm' },
    sender: { platformUserId: 'u1', displayName: 'Alice' }, text,
    replyTarget: { kind: 'dingtalk' }, receivedAt: new Date().toISOString(),
  })
  return { service, created, emit, send, workspace }
}

test('an IM Session is pointed at a read-only snapshot of the latest base without touching the workspace', async () => {
  const fixture = await makeFixture()
  try {
    const remoteHead = await fixture.advance('v2\n')
    const localHead = await git(fixture.workspace, 'rev-parse', 'HEAD')
    const { service, created, emit, send, workspace } = await makeImService(fixture.workspace)
    await send('m1', 'what changed on main?')
    assert.equal(created.length, 1)
    const session = created[0]
    // Option (a): the Session cwd stays the workspace path.
    assert.equal(session.meta.cwd, fixture.workspace)
    assert.match(session.prompt, new RegExp(`Workspace local HEAD: ${localHead}`))
    assert.match(session.prompt, new RegExp(`origin/main: ${remoteHead}`))
    assert.match(session.prompt, /1 commit\(s\) behind origin\/main/)
    const snapshot = [...service.repo.worktrees.entries()]
      .map(([, record]) => record)
      .find(record => record.baseSnapshot)
    assert.ok(snapshot)
    assert.equal(snapshot.baseCommit, remoteHead)
    assert.match(session.prompt, new RegExp(snapshot.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.equal(await readFile(join(snapshot.path, 'file.txt'), 'utf8'), 'v2\n')
    // The user's checkout and working tree are unchanged.
    assert.equal(await readFile(join(fixture.workspace, 'file.txt'), 'utf8'), 'v1\n')
    assert.equal(await git(fixture.workspace, 'rev-parse', 'HEAD'), localHead)
    assert.equal(await git(fixture.workspace, 'status', '--porcelain'), '')
    emit('session/event', created[0].agent.session, {
      type: 'turn/end', data: { reason: { kind: 'completed' } },
    })
    const started = Date.now()
    while (!created[0].disposed && Date.now() - started < 1000) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(created[0].disposed, true)
    assert.deepEqual(workspace.sessionIds, [])
  } finally {
    await fixture.cleanup()
  }
})

test('a sub branch with baseBranch is cut from the Epic branch, not from origin/<baseBranch>', async () => {
  const fixture = await makeFixture()
  try {
    // The Epic branch carries a commit the project base branch does not have.
    await git(fixture.workspace, 'checkout', '-q', '-b', 'agent/issue-215')
    await writeFile(join(fixture.workspace, 'epic.txt'), 'epic\n')
    await git(fixture.workspace, 'add', 'epic.txt')
    await git(fixture.workspace, 'commit', '-q', '-m', 'epic work')
    await git(fixture.workspace, 'push', '-q', 'origin', 'agent/issue-215')
    const epicHead = await git(fixture.workspace, 'rev-parse', 'HEAD')
    await git(fixture.workspace, 'checkout', '-q', 'main')
    await git(fixture.workspace, 'branch', '-q', '-D', 'agent/issue-215')

    const repo = createRepo(memoryDomain())
    const manager = createWorktreeManager({ run: baseRun, repo, log: () => {} })
    const tree = await manager.ensure(
      bindingFor(fixture.workspace), ticket, 'agent/issue-1', undefined,
      { baseBranch: 'agent/issue-215' },
    )
    // The sub branch starts at the Epic head, so the Epic's work is present.
    assert.equal(tree.baseCommit, epicHead)
    assert.equal(await readFile(join(tree.path, 'file.txt'), 'utf8'), 'v1\n')
    assert.equal(await readFile(join(tree.path, 'epic.txt'), 'utf8'), 'epic\n')
    assert.equal(await git(tree.path, 'rev-parse', 'HEAD'), epicHead)
  } finally {
    await fixture.cleanup()
  }
})

test('a sub branch is cut from the Epic branch even when the Epic branch advanced past the fetch cache', async () => {
  const fixture = await makeFixture()
  try {
    await git(fixture.workspace, 'checkout', '-q', '-b', 'agent/issue-215')
    await writeFile(join(fixture.workspace, 'epic.txt'), 'epic\n')
    await git(fixture.workspace, 'add', 'epic.txt')
    await git(fixture.workspace, 'commit', '-q', '-m', 'epic work')
    await git(fixture.workspace, 'push', '-q', 'origin', 'agent/issue-215')
    const epicHead = await git(fixture.workspace, 'rev-parse', 'HEAD')
    await git(fixture.workspace, 'checkout', '-q', 'main')

    const repo = createRepo(memoryDomain())
    const manager = createWorktreeManager({ run: baseRun, repo, log: () => {} })
    const binding = bindingFor(fixture.workspace)
    // Prime the workspace fetch cache with the base branch.
    await manager.ensure(binding, ticket, 'agent/issue-2', undefined)
    // The sub branch still resolves the Epic branch's own tip.
    const subTicket = { ...ticket, ticketId: 'w1|o/r|issue|3', number: 3 }
    const tree = await manager.ensure(binding, subTicket, 'agent/issue-3', undefined, { baseBranch: 'agent/issue-215' })
    assert.equal(tree.baseCommit, epicHead)
  } finally {
    await fixture.cleanup()
  }
})
