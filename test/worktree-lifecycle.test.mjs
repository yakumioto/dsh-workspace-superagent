import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCommandRunner } from '../lib/util/command.js'
import { createWorktreeManager, WORKTREE_RETENTION_MS } from '../lib/core/worktrees.js'
import { createRepo } from '../lib/store/repo.js'
import { createService } from '../lib/core/service.js'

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

function bindingFor(workspace, workspaceId = 'w1') {
  return {
    workspaceId, workspacePath: workspace, enabled: true, createdAt: 't',
    project: { forge: 'github', host: 'github.com', repository: 'o/r' },
    policy: {
      triggerLabels: [], allowedIdentities: [], maxConcurrency: 2, retryLimit: 3,
      agentPreset: 'standard', worktreeDir: '.worktrees', baseBranch: 'main',
    },
  }
}

async function makeFixture() {
  const root = await mkdtemp(join(tmpdir(), 'wsa-worktree-lifecycle-'))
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

function worktreesInMain(fixture) {
  return git(fixture.workspace, 'worktree', 'list', '--porcelain')
}

async function waitFor(predicate, timeoutMs = 2000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  return false
}

test('IM Session dispose reclaims its base snapshot', async () => {
  const fixture = await makeFixture()
  try {
    const { service, created, emit, send } = await makeImService(fixture.workspace)
    await send('m1', 'what is on main?')
    assert.equal(created.length, 1)
    const [record] = [...service.repo.worktrees.entries()].map(([, value]) => value).filter(w => w.baseSnapshot)
    assert.ok(record)
    assert.match(await worktreesInMain(fixture), new RegExp(record.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    emit('session/event', created[0].agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    assert.ok(await waitFor(() => service.repo.worktrees.get(record.worktreeId)?.state === 'reclaimed'),
      `state was ${service.repo.worktrees.get(record.worktreeId)?.state}`)
    assert.equal(await waitFor(async () => !(await worktreesInMain(fixture)).includes(record.path)), true)
  } finally {
    await fixture.cleanup()
  }
})

test('a base snapshot shared by live IM Sessions is reclaimed only after the last one releases it', async () => {
  const fixture = await makeFixture()
  try {
    const repo = createRepo(memoryDomain())
    const binding = bindingFor(fixture.workspace)
    const manager = createWorktreeManager({ run: baseRun, repo, log: () => {} })
    const first = await manager.ensureBaseSnapshot(binding, { throttleMs: 0, holder: 's1' })
    const second = await manager.ensureBaseSnapshot(binding, { throttleMs: 0, holder: 's2' })
    assert.equal(first.ok, true)
    assert.equal(first.path, second.path)
    const record = repo.worktrees.get(`${binding.workspaceId}|base@${first.commit}`)
    await manager.reclaimWorkspace(binding)
    assert.equal(repo.worktrees.get(record.worktreeId).state, 'unknown')
    assert.match(await worktreesInMain(fixture), new RegExp(record.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    manager.releaseSnapshot(binding.workspaceId, 's1')
    await manager.reclaimWorkspace(binding)
    assert.equal(repo.worktrees.get(record.worktreeId).state, 'unknown')
    manager.releaseSnapshot(binding.workspaceId, 's2')
    await manager.reclaimWorkspace(binding)
    assert.equal(repo.worktrees.get(record.worktreeId).state, 'reclaimed')
    assert.ok(!(await worktreesInMain(fixture)).includes(record.path))
  } finally {
    await fixture.cleanup()
  }
})

test('an interrupted IM turn releases its snapshot hold; the new turn holds it until it ends', async () => {
  const fixture = await makeFixture()
  try {
    const { service, created, emit, send } = await makeImService(fixture.workspace)
    await send('m1', 'first question')
    assert.equal(created.length, 1)
    const [record] = [...service.repo.worktrees.entries()].map(([, value]) => value).filter(w => w.baseSnapshot)
    assert.ok(record)

    // The newer message interrupts m1 and takes over the same Session and snapshot.
    await send('m2', 'second question')
    assert.ok(await waitFor(() => created.length === 2))
    assert.equal(created[0].disposed, true)
    assert.equal(created[1].id, created[0].id)
    assert.match(created[1].prompt, /second question/)
    assert.notEqual(service.repo.worktrees.get(record.worktreeId)?.state, 'reclaimed')

    // The new turn's hold is released when that turn ends.
    emit('session/event', created[1].agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    assert.ok(await waitFor(() => service.repo.worktrees.get(record.worktreeId)?.state === 'reclaimed'))
    assert.equal(service.repo.inbound.get('dingtalk|b1|m1').state, 'interrupted')
  } finally {
    await fixture.cleanup()
  }
})

test('a clean worktree is retained inside the retention window and reclaimed after it', async () => {
  const fixture = await makeFixture()
  try {
    const repo = createRepo(memoryDomain())
    const binding = bindingFor(fixture.workspace)
    const manager = createWorktreeManager({ run: baseRun, repo, log: () => {} })
    const ticket = { ticketId: `${binding.workspaceId}|o/r|issue|7`, objectType: 'issue', number: 7, repository: 'o/r', labels: [] }
    const tree = await manager.ensure(binding, ticket, 'agent/issue-7', undefined)
    await repo.worktrees.put(tree.worktreeId, { ...repo.worktrees.get(tree.worktreeId), ticketId: ticket.ticketId })
    await repo.tickets.put(ticket.ticketId, { ...ticket, workspaceId: binding.workspaceId, state: 'needs_human', externalState: 'open' })
    const recent = new Date().toISOString()
    await repo.runs.put('run-1', {
      runId: 'run-1', workspaceId: binding.workspaceId, ticketId: ticket.ticketId,
      status: 'failed', branch: 'agent/issue-7', worktreeId: tree.worktreeId,
      startedAt: recent, endedAt: recent,
    })
    let outcome = await manager.evaluateReclaim(binding, repo.worktrees.get(tree.worktreeId))
    assert.equal(outcome.state, 'retained')
    assert.match(outcome.reason, /retention window/)
    const old = new Date(Date.now() - WORKTREE_RETENTION_MS - 1000).toISOString()
    await repo.runs.put('run-1', { ...repo.runs.get('run-1'), endedAt: old, startedAt: old })
    outcome = await manager.evaluateReclaim(binding, repo.worktrees.get(tree.worktreeId))
    assert.equal(outcome.state, 'reclaimed')
    assert.ok(!(await worktreesInMain(fixture)).includes(tree.path))
    // The branch ref survives: committed work is never lost.
    assert.equal(await git(fixture.workspace, 'rev-parse', '--verify', 'refs/heads/agent/issue-7'), await git(fixture.workspace, 'rev-parse', 'agent/issue-7'))
  } finally {
    await fixture.cleanup()
  }
})

test('a dirty unpublished worktree is never reclaimed', async () => {
  const fixture = await makeFixture()
  try {
    const repo = createRepo(memoryDomain())
    const binding = bindingFor(fixture.workspace)
    const manager = createWorktreeManager({ run: baseRun, repo, log: () => {} })
    const ticket = { ticketId: `${binding.workspaceId}|o/r|issue|8`, objectType: 'issue', number: 8, repository: 'o/r', labels: [] }
    const tree = await manager.ensure(binding, ticket, 'agent/issue-8', undefined)
    await writeFile(join(tree.path, 'file.txt'), 'uncommitted\n')
    await repo.tickets.put(ticket.ticketId, { ...ticket, workspaceId: binding.workspaceId, state: 'closed', externalState: 'closed' })
    const old = new Date(Date.now() - WORKTREE_RETENTION_MS - 1000).toISOString()
    await repo.runs.put('run-2', {
      runId: 'run-2', workspaceId: binding.workspaceId, ticketId: ticket.ticketId,
      status: 'failed', branch: 'agent/issue-8', worktreeId: tree.worktreeId,
      startedAt: old, endedAt: old,
    })
    const outcome = await manager.evaluateReclaim(binding, repo.worktrees.get(tree.worktreeId))
    assert.equal(outcome.state, 'retained')
    assert.equal(await readFile(join(tree.path, 'file.txt'), 'utf8'), 'uncommitted\n')
  } finally {
    await fixture.cleanup()
  }
})

test('a user-made .worktrees/release-hotfix is never adopted or reclaimed', async () => {
  const fixture = await makeFixture()
  try {
    const repo = createRepo(memoryDomain())
    const binding = bindingFor(fixture.workspace)
    const manager = createWorktreeManager({ run: baseRun, repo, log: () => {} })
    await mkdir(join(fixture.workspace, '.worktrees'), { recursive: true })
    const path = join(fixture.workspace, '.worktrees', 'release-hotfix')
    await git(fixture.workspace, 'worktree', 'add', '-b', 'release/hotfix', path, 'origin/main')
    await writeFile(join(path, 'local-note.txt'), 'keep me\n')

    await manager.reclaimWorkspace(binding)

    assert.ok((await worktreesInMain(fixture)).includes(path), 'the user worktree is still registered')
    assert.equal(repo.worktrees.get(`${binding.workspaceId}|release/hotfix`), undefined,
      'a directory name alone never creates a plugin worktree record')
    assert.equal(await readFile(join(path, 'local-note.txt'), 'utf8'), 'keep me\n')
  } finally {
    await fixture.cleanup()
  }
})

test('a closed release version PR reclaims the release worktree; an open one keeps it', async () => {
  const fixture = await makeFixture()
  try {
    const repo = createRepo(memoryDomain())
    const binding = bindingFor(fixture.workspace)
    const manager = createWorktreeManager({ run: baseRun, repo, log: () => {} })
    const releaseTicket = {
      ticketId: `${binding.workspaceId}|release:pr:9`, objectType: 'pr', number: 0, repository: 'o/r',
      labels: [], source: { kind: 'release' },
    }
    const branch = 'release/main'
    const tree = await manager.ensure(binding, releaseTicket, branch, undefined)
    const prTicketId = `${binding.workspaceId}|o/r|pr|9`
    await repo.tickets.put(prTicketId, {
      ticketId: prTicketId, workspaceId: binding.workspaceId, objectType: 'pr', number: 9, repository: 'o/r',
      state: 'tracking', externalState: 'open', branch, labels: [], links: [],
    })
    let outcome = await manager.evaluateReclaim(binding, repo.worktrees.get(tree.worktreeId))
    assert.equal(outcome.state, 'retained')
    assert.match(outcome.reason, /release PR is still open/)
    await repo.tickets.put(prTicketId, {
      ...repo.tickets.get(prTicketId), state: 'closed', externalState: 'closed',
    })
    // A release record still in flight does not hold the tree once its PR is
    // closed: the retry tick starts a fresh Run that recreates it.
    await repo.releases.put('release:1', {
      releaseId: 'release:1', workspaceId: binding.workspaceId, state: 'version_pr',
      versionPrBranch: branch, items: [],
    })
    outcome = await manager.evaluateReclaim(binding, repo.worktrees.get(tree.worktreeId))
    assert.equal(outcome.state, 'reclaimed')
    assert.ok(!(await worktreesInMain(fixture)).includes(tree.path))
  } finally {
    await fixture.cleanup()
  }
})

test('an unmerged-closed issue worktree and a legacy no_release release worktree are reclaimed', async () => {
  const fixture = await makeFixture()
  try {
    const repo = createRepo(memoryDomain())
    const binding = bindingFor(fixture.workspace)
    const manager = createWorktreeManager({ run: baseRun, repo, log: () => {} })
    const issueTicket = {
      ticketId: `${binding.workspaceId}|o/r|issue|63`, objectType: 'issue', number: 63, repository: 'o/r', labels: [],
    }
    const issueTree = await manager.ensure(binding, issueTicket, 'agent/issue-63', undefined)
    await repo.tickets.put(issueTicket.ticketId, { ...issueTicket, workspaceId: binding.workspaceId, state: 'closed', externalState: 'closed', branch: 'agent/issue-63' })
    const prTicketId = `${binding.workspaceId}|o/r|pr|65`
    await repo.tickets.put(prTicketId, {
      ticketId: prTicketId, workspaceId: binding.workspaceId, objectType: 'pr', number: 65, repository: 'o/r',
      state: 'closed', externalState: 'closed', branch: 'agent/issue-63', labels: [], links: [], updatedAt: 't',
    })
    const issueOutcome = await manager.evaluateReclaim(binding, repo.worktrees.get(issueTree.worktreeId))
    assert.equal(issueOutcome.state, 'reclaimed')
    assert.ok(!(await worktreesInMain(fixture)).includes(issueTree.path))

    // Legacy shape: a release tree from a window that closed as no_release
    // whose version PR was closed unmerged.
    const releaseBranch = 'release/main'
    const releaseTicket = {
      ticketId: `${binding.workspaceId}|release:pr:86`, objectType: 'pr', number: 0, repository: 'o/r',
      labels: [], source: { kind: 'release' },
    }
    const releaseTree = await manager.ensure(binding, releaseTicket, releaseBranch, undefined)
    const releasePrId = `${binding.workspaceId}|o/r|pr|87`
    await repo.tickets.put(releasePrId, {
      ticketId: releasePrId, workspaceId: binding.workspaceId, objectType: 'pr', number: 87, repository: 'o/r',
      state: 'closed', externalState: 'closed', branch: releaseBranch, labels: [], links: [], updatedAt: 't',
    })
    await repo.releases.put('release:legacy', {
      releaseId: 'release:legacy', workspaceId: binding.workspaceId, state: 'no_release', items: [],
    })
    const releaseOutcome = await manager.evaluateReclaim(binding, repo.worktrees.get(releaseTree.worktreeId))
    assert.equal(releaseOutcome.state, 'reclaimed')
    assert.ok(!(await worktreesInMain(fixture)).includes(releaseTree.path))
  } finally {
    await fixture.cleanup()
  }
})

test('the periodic sweep reclaims historical leftovers: unflagged snapshots, dead-session holds and unrecorded directories', async () => {
  const fixture = await makeFixture()
  try {
    const { service } = await makeImService(fixture.workspace, { readinessPollMs: 20 })
    const binding = service.repo.bindingOf('w1')
    const repo = service.repo
    // A legacy snapshot record without the baseSnapshot flag.
    const head = await git(fixture.workspace, 'rev-parse', 'origin/main')
    const legacyPath = join(fixture.workspace, '.worktrees', `base-${head.slice(0, 12)}`)
    await git(fixture.workspace, 'worktree', 'add', '--detach', legacyPath, head)
    await repo.worktrees.put(`${binding.workspaceId}|base@${head}`, {
      worktreeId: `${binding.workspaceId}|base@${head}`, workspaceId: binding.workspaceId,
      repository: 'o/r', path: legacyPath, branch: `detached@${head.slice(0, 12)}`, baseCommit: head,
      detached: true, state: 'retained', reclaimReason: 'branch is not delivered (no merged PR)',
      createdAt: 't', updatedAt: 't',
    })
    // A worktree held by a Session that disappeared long ago.
    const deadPath = join(fixture.workspace, '.worktrees', 'issue-99')
    await git(fixture.workspace, 'worktree', 'add', '-b', 'agent/issue-99', deadPath, 'origin/main')
    await repo.worktrees.put(`${binding.workspaceId}|agent/issue-99`, {
      worktreeId: `${binding.workspaceId}|agent/issue-99`, workspaceId: binding.workspaceId,
      repository: 'o/r', path: deadPath, branch: 'agent/issue-99', baseCommit: head,
      ticketId: `${binding.workspaceId}|o/r|issue|99`,
      state: 'unknown', reclaimReason: 'a live Session still points at this directory', createdAt: 't', updatedAt: 't',
    })
    await repo.tickets.put(`${binding.workspaceId}|o/r|issue|99`, {
      ticketId: `${binding.workspaceId}|o/r|issue|99`, workspaceId: binding.workspaceId,
      objectType: 'issue', number: 99, repository: 'o/r', state: 'closed', externalState: 'closed',
      branch: 'agent/issue-99', labels: [], links: [],
    })
    // A plugin directory with a git registration but no worktree record: its
    // Issue ticket is the durable proof the branch is plugin-managed.
    const orphanPath = join(fixture.workspace, '.worktrees', 'issue-98')
    await git(fixture.workspace, 'worktree', 'add', '-b', 'agent/issue-98', orphanPath, 'origin/main')
    await repo.tickets.put(`${binding.workspaceId}|o/r|issue|98`, {
      ticketId: `${binding.workspaceId}|o/r|issue|98`, workspaceId: binding.workspaceId,
      objectType: 'issue', number: 98, repository: 'o/r', state: 'closed', externalState: 'closed',
      branch: 'agent/issue-98', labels: [], links: [],
    })
    // A directory with a plugin-shaped name but no ticket, Run or release
    // record is the user's own tree and must be kept.
    const userPath = join(fixture.workspace, '.worktrees', 'release-hotfix')
    await git(fixture.workspace, 'worktree', 'add', '-b', 'release/hotfix', userPath, 'origin/main')
    await writeFile(join(userPath, 'note.txt'), 'mine\n')
    // The abandoned directory predates the retention window.
    const old = new Date(Date.now() - WORKTREE_RETENTION_MS - 1000)
    await utimes(orphanPath, old, old)
    await service.start()
    try {
      assert.ok(await waitFor(async () => {
        const list = await worktreesInMain(fixture)
        return !list.includes(legacyPath) && !list.includes(deadPath) && !list.includes(orphanPath)
      }), await worktreesInMain(fixture))
    } finally {
      await service.stop()
    }
    assert.equal(repo.worktrees.get(`${binding.workspaceId}|base@${head}`).state, 'reclaimed')
    assert.equal(repo.worktrees.get(`${binding.workspaceId}|agent/issue-99`).state, 'reclaimed')
    const adopted = [...repo.worktrees.entries()].map(([, value]) => value).find(w => w.path === orphanPath)
    assert.equal(adopted?.state, 'reclaimed')
    assert.ok((await worktreesInMain(fixture)).includes(userPath), 'the user directory is untouched')
    assert.equal(repo.worktrees.get(`${binding.workspaceId}|release/hotfix`), undefined)
    assert.equal(await readFile(join(userPath, 'note.txt'), 'utf8'), 'mine\n')
  } finally {
    await fixture.cleanup()
  }
})

async function makeImService(workspacePath, { readinessPollMs = 0 } = {}) {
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
    subprocess: fakeSubprocess(),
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
    pollIntervalMs: 0, readinessPollMs,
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

// The host subprocess seam runs real git for the fixture worktrees.
function fakeSubprocess() {
  return {
    spawn({ argv, cwd, env, signal }) {
      const { spawn } = process.getBuiltinModule?.('node:child_process') ?? {}
      let child = null
      let stdout = ''
      let stderr = ''
      let done
      if (spawn) {
        child = spawn(argv[0], argv.slice(1), {
          cwd, stdio: ['ignore', 'pipe', 'pipe'],
          ...(env === undefined ? {} : { env: { ...process.env, ...env } }),
        })
        child.stdout.on('data', chunk => { stdout += chunk })
        child.stderr.on('data', chunk => { stderr += chunk })
        done = new Promise(resolve => {
          child.on('error', error => resolve({ exitCode: -1, error }))
          child.on('close', code => resolve({ exitCode: code ?? -1 }))
        })
        signal?.addEventListener?.('abort', () => { try { child.kill('SIGKILL') } catch {} })
      } else {
        done = Promise.resolve({ exitCode: -1 })
      }
      return {
        done,
        collected: {
          stdout: { readFrom: () => ({ text: stdout }) },
          stderr: { readFrom: () => ({ text: stderr }) },
        },
      }
    },
  }
}

test('a task worktree is kept while its task PR is open and reclaimed once it is closed or after retention', async () => {
  const fixture = await makeFixture()
  try {
    const repo = createRepo(memoryDomain())
    const binding = bindingFor(fixture.workspace)
    const manager = createWorktreeManager({ run: baseRun, repo, log: () => {} })
    const taskTicket = {
      ticketId: 'task:run-task', objectType: 'pr', number: 0, repository: 'o/r',
      labels: [], source: { kind: 'task', runId: 'run-task' },
    }
    const branch = 'task/abcdef12'
    const tree = await manager.ensure(binding, taskTicket, branch, undefined)
    await repo.runs.put('run-task', {
      runId: 'run-task', workspaceId: binding.workspaceId, ticketId: 'task:run-task', ticketBranch: branch,
      branch, purpose: 'task', status: 'succeeded', endedAt: new Date().toISOString(),
      triggerEventIds: [], sessionId: '', startedAt: 't',
    })
    // No PR yet and the Run just ended: the scene is kept for the retention window.
    let outcome = await manager.evaluateReclaim(binding, repo.worktrees.get(tree.worktreeId))
    assert.equal(outcome.state, 'retained')
    assert.match(outcome.reason, /task has no PR yet/)
    const prTicketId = `${binding.workspaceId}|o/r|pr|9`
    await repo.tickets.put(prTicketId, {
      ticketId: prTicketId, workspaceId: binding.workspaceId, objectType: 'pr', number: 9, repository: 'o/r',
      state: 'tracking', externalState: 'open', branch, source: { kind: 'task', runId: 'run-task' }, labels: [], links: [],
    })
    outcome = await manager.evaluateReclaim(binding, repo.worktrees.get(tree.worktreeId))
    assert.equal(outcome.state, 'retained')
    assert.match(outcome.reason, /task PR is still open/)
    await repo.tickets.put(prTicketId, { ...repo.tickets.get(prTicketId), state: 'closed', externalState: 'merged' })
    outcome = await manager.evaluateReclaim(binding, repo.worktrees.get(tree.worktreeId))
    assert.equal(outcome.state, 'reclaimed')
  } finally {
    await fixture.cleanup()
  }
})

test('release integrity: a historical release cannot claim a new worktree on the same branch', async () => {
  const fixture = await makeFixture()
  try {
    const repo = createRepo(memoryDomain())
    const binding = bindingFor(fixture.workspace)
    const manager = createWorktreeManager({ run: baseRun, repo })
    const branch = 'release/main'
    const ticket = {
      ticketId: 'release:old-release', objectType: 'pr', number: 0,
      repository: 'o/r', labels: [], source: { kind: 'release' },
    }
    const { worktreeId, path } = await manager.ensure(binding, ticket, branch)
    await repo.releases.put('old-release', {
      releaseId: 'old-release', workspaceId: binding.workspaceId, repository: 'o/r',
      state: 'released', versionPrBranch: branch, tag: 'v0.37.1', items: [{ prNumber: 1 }],
      createdAt: 't', updatedAt: 't',
    })
    await manager.reclaimWorkspace(binding)
    assert.equal(repo.worktrees.get(worktreeId).state, 'reclaimed')
    assert.ok(!(await worktreesInMain(fixture)).includes(path))

    // A user checks the surviving branch out again after the plugin has finished.
    await git(fixture.workspace, 'worktree', 'add', path, branch)
    const exclude = join(fixture.workspace, '.git', 'info', 'exclude')
    await writeFile(exclude, (await readFile(exclude, 'utf8')) + '\nlocal-only.txt\n')
    await writeFile(join(path, 'local-only.txt'), 'ignored local file')
    assert.equal(await git(path, 'status', '--porcelain'), '')
    await manager.reclaimWorkspace(binding)
    assert.ok((await worktreesInMain(fixture)).includes(path), 'the user-created tree was removed')
    assert.equal(await readFile(join(path, 'local-only.txt'), 'utf8'), 'ignored local file')
  } finally {
    await fixture.cleanup()
  }
})

test('a plugin-created worktree loses its record but is still adopted by its ownership marker', async () => {
  const fixture = await makeFixture()
  try {
    const repo = createRepo(memoryDomain())
    const binding = bindingFor(fixture.workspace)
    const manager = createWorktreeManager({ run: baseRun, repo, log: () => {} })
    const ticket = { ticketId: 'release:marker', objectType: 'pr', number: 0, repository: 'o/r', labels: [], source: { kind: 'release' } }
    const tree = await manager.ensure(binding, ticket, 'release/main')
    await repo.releases.put('marker-release', {
      releaseId: 'marker-release', workspaceId: binding.workspaceId, repository: 'o/r',
      state: 'released', versionPrBranch: 'release/main', tag: 'v0.37.1', items: [{ prNumber: 1 }],
      createdAt: 't', updatedAt: 't',
    })
    // The durable record was lost while the directory stayed.
    await repo.worktrees.delete(tree.worktreeId)
    await manager.reclaimWorkspace(binding)
    const adopted = [...repo.worktrees.entries()].map(([, value]) => value).find(w => w.path === tree.path)
    assert.ok(adopted, 'the plugin marker proves ownership')
    assert.equal(adopted.state, 'reclaimed')
    assert.ok(!(await worktreesInMain(fixture)).includes(tree.path))
  } finally {
    await fixture.cleanup()
  }
})

test('a historical release Run or merged release PR ticket cannot adopt a recreated release worktree', async () => {
  const fixture = await makeFixture()
  try {
    const repo = createRepo(memoryDomain())
    const binding = bindingFor(fixture.workspace)
    const manager = createWorktreeManager({ run: baseRun, repo, log: () => {} })
    const branch = 'release/main'
    // The branch survives a finished release; a user checks it out by hand.
    const path = join(fixture.workspace, '.worktrees', 'release-main')
    await git(fixture.workspace, 'worktree', 'add', '-b', branch, path, 'origin/main')
    await repo.releases.put('done-release', {
      releaseId: 'done-release', workspaceId: binding.workspaceId, repository: 'o/r',
      state: 'released', versionPrBranch: branch, tag: 'v0.37.1', items: [{ prNumber: 1 }],
      createdAt: 't', updatedAt: 't',
    })
    await repo.runs.put('old-release-run', {
      runId: 'old-release-run', workspaceId: binding.workspaceId, branch,
      purpose: 'release', status: 'succeeded', endedAt: 't',
    })
    const prKey = `${binding.workspaceId}|o/r|pr|810`
    await repo.tickets.put(prKey, {
      ticketId: prKey, workspaceId: binding.workspaceId, objectType: 'pr', number: 810,
      repository: 'o/r', branch, state: 'closed', externalState: 'merged', labels: [], links: [],
    })
    await manager.reclaimWorkspace(binding)
    assert.ok((await worktreesInMain(fixture)).includes(path), 'history must not adopt a user tree')
    const adopted = [...repo.worktrees.entries()].map(([, value]) => value).find(w => w.path === path)
    assert.equal(adopted, undefined)
  } finally {
    await fixture.cleanup()
  }
})
