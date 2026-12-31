import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCommandRunner } from '../../src/host/util/command.ts'
import { createWorktreeManager, WORKTREE_RETENTION_MS } from '../../src/host/core/worktrees.ts'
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

test('commitsSince reads the commits after the tag up to the fetched base commit and fails closed on an unresolved tag', async () => {
  const fixture = await makeFixture()
  try {
    const repo = createRepo(memoryDomain())
    const binding = bindingFor(fixture.workspace)
    const manager = createWorktreeManager({ run: baseRun, repo, log: () => {} })
    await git(fixture.workspace, 'tag', 'v0.1.0')
    const tagSha = await git(fixture.workspace, 'rev-parse', 'v0.1.0')
    await fixture.advance('v2')
    await fixture.advance('v3')
    const read = await manager.commitsSince(binding, { sinceSha: tagSha, sinceTag: 'v0.1.0' })
    assert.equal(read.ok, true)
    assert.equal(read.commits.length, 2)
    const messages = read.commits.map(commit => commit.message)
    assert.ok(messages.some(message => /update v2/.test(message)))
    assert.ok(messages.some(message => /update v3/.test(message)))
    assert.ok(read.commits.every(commit => /^[0-9a-f]{40}$/.test(commit.sha)))
    assert.equal(read.baseCommit, read.commits[0].sha, 'git log lists the newest commit first')

    // A tag commit not present locally is resolved from its tag name instead.
    const viaTag = await manager.commitsSince(binding, { sinceSha: 'f'.repeat(40), sinceTag: 'v0.1.0' })
    assert.equal(viaTag.ok, true)
    assert.equal(viaTag.commits.length, 2)
    // Neither the SHA nor the tag resolves: a failure, never a whole-history guess.
    const missing = await manager.commitsSince(binding, { sinceSha: 'f'.repeat(40), sinceTag: 'v9.9.9' })
    assert.equal(missing.ok, false)
    assert.match(missing.error, /cannot resolve the latest release tag/)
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
    const branch = 'release/v0.17.0'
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
    // A release task still in flight does not hold the tree once its PR is
    // closed: the retry tick starts a fresh Run that recreates it.
    await repo.releaseTasks.put('release:1', {
      taskId: 'release:1', workspaceId: binding.workspaceId, repository: 'o/r', baseBranch: 'main',
      state: 'pr_open', currentVersion: '0.16.0', targetVersion: '0.17.0', targetTag: 'v0.17.0',
      versionPrBranch: branch, createdAt: 't', updatedAt: 't',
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

    // A release tree whose version PR was closed unmerged (no task in flight).
    const releaseBranch = 'release/v0.16.1'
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
    // A plugin directory with a git registration but no durable record.
    const orphanPath = join(fixture.workspace, '.worktrees', 'issue-98')
    await git(fixture.workspace, 'worktree', 'add', '-b', 'agent/issue-98', orphanPath, 'origin/main')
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

test('mergedBaseCommits reads only the base-branch commits that landed after the confirmed base, and fails closed', async () => {
  const fixture = await makeFixture()
  try {
    const repo = createRepo(memoryDomain())
    const binding = bindingFor(fixture.workspace)
    const manager = createWorktreeManager({ run: baseRun, repo, log: () => {} })
    // A release branch cut from the frozen base commit with one version commit.
    const base = await git(fixture.workspace, 'rev-parse', 'origin/main')
    const branch = 'release/v0.18.0'
    await git(fixture.workspace, 'checkout', '-q', '-b', branch, base)
    await writeFile(join(fixture.workspace, 'version.txt'), '0.18.0\n')
    await git(fixture.workspace, 'add', 'version.txt')
    await git(fixture.workspace, 'commit', '-q', '-m', 'chore(release): 0.18.0')
    await git(fixture.workspace, 'checkout', '-q', 'main')
    await git(fixture.workspace, 'merge', '--no-ff', '-q', '-m', "Merge branch 'release/v0.18.0'", branch)
    const mergeSha = await git(fixture.workspace, 'rev-parse', 'HEAD')

    // The version PR's own commit is not a base-branch advance.
    const read = await manager.mergedBaseCommits(binding, { base, merge: mergeSha })
    assert.equal(read.ok, true, read.error)
    assert.deepEqual(read.commits, [], 'the version PR commits are not base-branch advances')

    // Main advanced after the confirm, then a fresh release branch off the
    // confirmed base is merged: the base-branch commit is reported while the
    // version branch's own commit is not.
    await writeFile(join(fixture.workspace, 'api.txt'), 'breaking\n')
    await git(fixture.workspace, 'add', 'api.txt')
    await git(fixture.workspace, 'commit', '-q', '-m', 'feat!: breaking change on main')
    const moved = await git(fixture.workspace, 'rev-parse', 'HEAD')
    await git(fixture.workspace, 'checkout', '-q', '-b', 'release/v0.19.0', base)
    await writeFile(join(fixture.workspace, 'version19.txt'), '0.19.0\n')
    await git(fixture.workspace, 'add', 'version19.txt')
    await git(fixture.workspace, 'commit', '-q', '-m', 'chore(release): 0.19.0')
    await git(fixture.workspace, 'checkout', '-q', 'main')
    await git(fixture.workspace, 'merge', '--no-ff', '-q', '-m', "Merge branch 'release/v0.19.0'", 'release/v0.19.0')
    const merge2 = await git(fixture.workspace, 'rev-parse', 'HEAD')
    const read2 = await manager.mergedBaseCommits(binding, { base, merge: merge2 })
    assert.equal(read2.ok, true, read2.error)
    assert.ok(read2.commits.some(commit => commit.sha === moved), 'a base-branch commit after the confirm is reported')
    // The first version merge is itself a base-branch commit after the older
    // frozen base; the version branch's own commit is still excluded.
    assert.ok(read2.commits.some(commit => commit.sha === mergeSha), 'an earlier merge on the base branch is reported')
    assert.ok(read2.commits.every(commit => /^[0-9a-f]{40}$/.test(commit.sha)))

    // A base commit that is not an ancestor (history rewritten) fails closed.
    const other = await git(fixture.workspace, 'commit-tree', '-m', 'unrelated', `${base}^{tree}`)
    const unrelated = await manager.mergedBaseCommits(binding, { base: other, merge: mergeSha })
    assert.equal(unrelated.ok, false)
    assert.match(unrelated.error, /not an ancestor/)

    const missing = await manager.mergedBaseCommits(binding, { base, merge: 'f'.repeat(40) })
    assert.equal(missing.ok, false)
    assert.match(missing.error, /cannot resolve the commit range/)
  } finally {
    await fixture.cleanup()
  }
})

test('mergedBaseCommits detects base-branch advances across normal, squash and rebase merges, and accepts an unchanged baseline', async () => {
  const fixture = await makeFixture()
  try {
    const repo = createRepo(memoryDomain())
    const binding = bindingFor(fixture.workspace)
    const manager = createWorktreeManager({ run: baseRun, repo, log: () => {} })
    const base = await git(fixture.workspace, 'rev-parse', 'origin/main')
    const makeVersionCommit = async (branch, file, text, from = base) => {
      await git(fixture.workspace, 'checkout', '-q', '-b', branch, from)
      await writeFile(join(fixture.workspace, file), text)
      await git(fixture.workspace, 'add', file)
      await git(fixture.workspace, 'commit', '-q', '-m', 'chore(release): version')
      return await git(fixture.workspace, 'rev-parse', 'HEAD')
    }
    const mergeBusinessBranch = async () => {
      await git(fixture.workspace, 'checkout', '-q', 'main')
      await git(fixture.workspace, 'checkout', '-q', '-b', 'business', base)
      await writeFile(join(fixture.workspace, 'api.txt'), 'removed\n')
      await git(fixture.workspace, 'add', 'api.txt')
      await git(fixture.workspace, 'commit', '-q', '-m', 'feat!: remove API')
      await git(fixture.workspace, 'checkout', '-q', 'main')
      await git(fixture.workspace, 'merge', '--no-ff', '-q', '-m', "Merge branch 'business'", 'business')
      return await git(fixture.workspace, 'rev-parse', 'HEAD')
    }

    // Normal merge, base unchanged: the version PR alone is in range.
    const v1 = await makeVersionCommit('release/v0.18.0', 'version1.txt', '0.18.0\n')
    await git(fixture.workspace, 'checkout', '-q', 'main')
    await writeFile(join(fixture.workspace, 'base.txt'), 'base\n')
    await git(fixture.workspace, 'add', 'base.txt')
    await git(fixture.workspace, 'commit', '-q', '-m', 'chore: note')
    // (main advanced by one commit after the base; redo the scenario with a fresh base)
    const freshBase = await git(fixture.workspace, 'rev-parse', 'HEAD')
    const v2 = await makeVersionCommit('release/v0.19.0', 'version2.txt', '0.19.0\n', freshBase)
    await git(fixture.workspace, 'checkout', '-q', 'main')
    await git(fixture.workspace, 'merge', '--no-ff', '-q', '-m', "Merge branch 'release/v0.19.0'", 'release/v0.19.0')
    const normal = await git(fixture.workspace, 'rev-parse', 'HEAD')
    const ok = await manager.mergedBaseCommits(binding, { base: freshBase, merge: normal, head: v2 })
    assert.equal(ok.ok, true, ok.error)
    assert.deepEqual(ok.commits, [], 'an unchanged baseline accepts the normal merge')
    assert.notEqual(v1, v2)

    // Normal merge after a business branch landed on main: the business
    // commits (and their merge commit) are reported.
    const v3 = await makeVersionCommit('release/v0.20.0', 'version3.txt', '0.20.0\n', freshBase)
    await mergeBusinessBranch()
    await git(fixture.workspace, 'merge', '--no-ff', '-q', '-m', "Merge branch 'release/v0.20.0'", 'release/v0.20.0')
    const normalAdvanced = await git(fixture.workspace, 'rev-parse', 'HEAD')
    const normalRead = await manager.mergedBaseCommits(binding, { base: freshBase, merge: normalAdvanced, head: v3 })
    assert.equal(normalRead.ok, true, normalRead.error)
    assert.ok(normalRead.commits.some(commit => /remove API/.test(commit.message)), 'the business branch commit is reported')
    assert.ok(normalRead.commits.some(commit => commit.message.includes('business')), 'the merge commit is reported')

    // Squash merge with an advanced base reports the base-branch commit.
    const v4 = await makeVersionCommit('release/v0.21.0', 'version4.txt', '0.21.0\n', freshBase)
    await git(fixture.workspace, 'checkout', '-q', 'main')
    await writeFile(join(fixture.workspace, 'other.txt'), 'other\n')
    await git(fixture.workspace, 'add', 'other.txt')
    await git(fixture.workspace, 'commit', '-q', '-m', 'fix: base advance')
    await git(fixture.workspace, 'merge', '--squash', '-q', 'release/v0.21.0')
    await git(fixture.workspace, 'commit', '-q', '-m', 'chore(release): squash version PR')
    const squashAdvanced = await git(fixture.workspace, 'rev-parse', 'HEAD')
    const squashRead = await manager.mergedBaseCommits(binding, { base: freshBase, merge: squashAdvanced, head: v4 })
    assert.equal(squashRead.ok, true, squashRead.error)
    assert.ok(squashRead.commits.some(commit => /base advance/.test(commit.message)), 'the base-branch commit before the squash is reported')

    // Squash merge on an unchanged baseline passes the tree check.
    const squashBase = await git(fixture.workspace, 'rev-parse', 'HEAD')
    const v5 = await makeVersionCommit('release/v0.22.0', 'version5.txt', '0.22.0\n', squashBase)
    await git(fixture.workspace, 'checkout', '-q', 'main')
    await git(fixture.workspace, 'merge', '--squash', '-q', 'release/v0.22.0')
    await git(fixture.workspace, 'commit', '-q', '-m', 'chore(release): squash version PR')
    const squashOk = await git(fixture.workspace, 'rev-parse', 'HEAD')
    const squashUnchanged = await manager.mergedBaseCommits(binding, { base: squashBase, merge: squashOk, head: v5 })
    assert.equal(squashUnchanged.ok, true, squashUnchanged.error)
    assert.deepEqual(squashUnchanged.commits, [], 'a squash merge on the frozen base is accepted')

    // Rebase merge: the replayed commit is verified against the authorized PR
    // head tree; a base-branch commit before the rebase is reported.
    const rebaseBase = await git(fixture.workspace, 'rev-parse', 'HEAD')
    await makeVersionCommit('release/v0.23.0', 'version6.txt', '0.23.0\n', rebaseBase)
    await git(fixture.workspace, 'checkout', '-q', 'main')
    await writeFile(join(fixture.workspace, 'rebase.txt'), 'rebase\n')
    await git(fixture.workspace, 'add', 'rebase.txt')
    await git(fixture.workspace, 'commit', '-q', '-m', 'refactor: base before rebase')
    await git(fixture.workspace, 'checkout', '-q', 'release/v0.23.0')
    await git(fixture.workspace, 'rebase', '-q', 'main')
    const rebasedHeads = await git(fixture.workspace, 'rev-parse', 'HEAD')
    await git(fixture.workspace, 'checkout', '-q', 'main')
    await git(fixture.workspace, 'merge', '--ff-only', '-q', 'release/v0.23.0')
    const rebaseAdvanced = await git(fixture.workspace, 'rev-parse', 'HEAD')
    const rebaseRead = await manager.mergedBaseCommits(binding, { base: rebaseBase, merge: rebaseAdvanced, head: rebasedHeads })
    assert.equal(rebaseRead.ok, true, rebaseRead.error)
    assert.ok(rebaseRead.commits.some(commit => /base before rebase/.test(commit.message)), 'the base-branch commit before the rebase is reported')

    // Rebase merge on an unchanged baseline (replayed commit, new SHA).
    const rebaseOkBase = await git(fixture.workspace, 'rev-parse', 'HEAD')
    const v7 = await makeVersionCommit('release/v0.24.0', 'version7.txt', '0.24.0\n', rebaseOkBase)
    await git(fixture.workspace, 'checkout', '-q', 'main')
    await git(fixture.workspace, 'cherry-pick', v7)
    const cherryPick = await git(fixture.workspace, 'rev-parse', 'HEAD')
    const rebaseOk = await manager.mergedBaseCommits(binding, { base: rebaseOkBase, merge: cherryPick, head: v7 })
    assert.equal(rebaseOk.ok, true, rebaseOk.error)
    assert.deepEqual(rebaseOk.commits, [], 'a rebased commit matching the PR head tree is accepted')
  } finally {
    await fixture.cleanup()
  }
})
