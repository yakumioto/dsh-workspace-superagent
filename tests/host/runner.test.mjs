import test from 'node:test'
import assert from 'node:assert/strict'
import { createRunner } from '../../src/host/core/runner.ts'
import { createSessionRegistry } from '../../src/host/core/session-registry.ts'
import { createSessionLauncher } from '../../src/host/core/session-lifecycle.ts'
import { createRepo } from '../../src/host/store/repo.ts'
import { shortHash } from '../../src/host/util/ids.ts'
import { taskBranchFor } from '../../src/host/core/task.ts'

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

const policy = {
  triggerLabels: [], allowedIdentities: [], maxConcurrency: 2, retryLimit: 3,
  agentPreset: 'standard', worktreeDir: '.worktrees', baseBranch: 'main',
}
const binding = {
  workspaceId: 'w1', workspacePath: '/repo', enabled: true, policy, createdAt: 't',
  project: { forge: 'github', host: 'github.com', repository: 'o/r' },
}

/** A runner wired to a fake host, a fake sandbox policy and a fake git. */
async function harness({
  purpose = 'work', proxy, sessionTimeoutMs, cancelGraceMs,
  holdTurn = false, cancelEmits = false, disposeOnDeliver = false, baseSync = null,
  archivedSessionId = null, taskRepository = 'o/r', forgeExtra = {},
  report = { status: 'succeeded', summary: 'done' }, reviewHead = 'sha-1',
  descendants = [],
} = {}) {
  const repo = createRepo(memoryDomain())
  const bound = {
    ...binding,
    policy: {
      ...binding.policy,
      ...(proxy === undefined ? {} : { proxy }),
      ...(sessionTimeoutMs === undefined ? {} : { sessionTimeoutMs }),
    },
  }
  await repo.bindings.put('w1', bound)
  const review = purpose === 'review'
  const release = purpose === 'release'
  const triage = purpose === 'triage'
  const task = purpose === 'task'
  const taskRecord = task
    ? {
      taskId: 'task-1', workspaceId: 'w1', repository: taskRepository, sourceWorkspaceId: 'w1',
      conversationKey: 'w1|dingtalk|b1|dm|dm-c1', platform: 'dingtalk', botId: 'b1',
      conversationId: 'dm-c1', conversationType: 'dm', replyTarget: { kind: 'dingtalk' },
      instruction: 'Update the market entry doc\nand open a PR.', createdAt: 't', updatedAt: 't',
    }
    : null
  if (taskRecord) await repo.tasks.put(taskRecord.taskId, taskRecord)
  const releaseRoot = 'release-task-1'
  const releaseRecord = release
    ? {
      taskId: releaseRoot, workspaceId: 'w1', repository: 'o/r', baseBranch: 'main', state: 'preparing',
      currentVersion: '0.14.0', targetVersion: '0.15.0', targetTag: 'v0.15.0',
      versionPrBranch: 'release/v0.15.0', createdAt: 't', updatedAt: 't',
    }
    : null
  if (releaseRecord) await repo.releaseTasks.put(releaseRecord.taskId, releaseRecord)
  const ticket = release || task
    ? null
    : review
      ? {
        ticketId: 'w1|o/r|pr|5', workspaceId: 'w1', objectType: 'pr', number: 5, repository: 'o/r',
        state: 'tracking', title: 'PR', labels: [], links: [], createdAt: 't', updatedAt: 't',
        source: { kind: 'external', actor: 'eve' }, headSha: reviewHead, headRef: 'feature/x',
      }
      : {
        ticketId: 'w1|o/r|issue|1', workspaceId: 'w1', objectType: 'issue', number: 1, repository: 'o/r',
        state: 'tracking', title: 'Fix', labels: [], links: [], createdAt: 't', updatedAt: 't',
        source: { kind: 'external', actor: 'eve' },
      }
  if (ticket) await repo.tickets.put(ticket.ticketId, ticket)
  const taskRunId = 'run-1'
  const run = {
    runId: 'run-1', workspaceId: 'w1',
    ticketId: task ? `task:${taskRunId}` : release ? `release:${releaseRecord.taskId}` : ticket.ticketId,
    triggerEventIds: [],
    sessionId: '', status: 'queued', purpose, startedAt: 't',
    ...(task ? { taskId: taskRecord.taskId, branch: taskBranchFor(taskRecord.taskId) } : {}),
    ...(review ? { reviewedHead: reviewHead } : release ? { branch: 'release/v0.15.0', releaseTaskId: releaseRecord.taskId } : triage ? {} : (!task ? { branch: 'agent/issue-1' } : {})),
  }
  await repo.runs.put(run.runId, run)

  const events = []
  const turnEnds = []
  const reportRefusals = []
  const listeners = new Map()
  const registered = []
  const released = []
  const presetCalls = []
  const appended = []
  const drains = []
  const liveAgents = new Map()
  let restricted = null
  const sandboxPolicy = {
    registerWritableRoot(session, directory) {
      registered.push({ session, directory })
      return () => { released.push({ session, directory }); events.push('release') }
    },
  }
  const ctx = {
    on(type, fn) {
      const list = listeners.get(type) ?? []
      list.push(fn)
      listeners.set(type, list)
      return () => listeners.set(type, list.filter(f => f !== fn))
    },
    get(name) {
      if (name === 'sandboxPolicy') return sandboxPolicy
      if (name === 'agents') return { get: id => liveAgents.get(id), list: () => [...liveAgents.values()] }
      if (name === 'permissionPresets') {
        return { set: (session, preset) => { presetCalls.push({ session, preset }) } }
      }
      if (name === 'workspaceRegistry' && archivedSessionId) {
        return { archivedSessionIds: [archivedSessionId] }
      }
      if (name === 'subagents') {
        return {
          async listDescendants() {
            return descendants
          },
          async drainDescendants(agents) {
            for (const agent of agents) {
              drains.push(String(agent.id))
              events.push('drain')
            }
          },
        }
      }
      return undefined
    },
    emit(type, ...args) {
      if (type === 'session/event' && args[1]?.type === 'turn/end') turnEnds.push(args[1])
      for (const fn of [...(listeners.get(type) ?? [])]) fn(...args)
    },
  }
  const runCalls = []
  let runCommand = async (argv, options = {}) => {
    runCalls.push({ argv, cwd: options.cwd, env: options.env })
    if (argv.join(' ') === 'git rev-parse --path-format=absolute --git-common-dir') {
      return { code: 0, stdout: '/repo/.git\n', stderr: '' }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  const worktreeCalls = []
  const worktrees = {
    ensure: async (binding_, ticket_, branch, baseCommit, options = {}) => {
      worktreeCalls.push({ branch, ticketId: ticket_?.ticketId, baseCommit, options })
      return {
      worktreeId: 'w1|agent/issue-1', path: '/repo/.worktrees/issue-1',
      baseCommit: baseSync?.commit ?? 'base-1',
      ...(baseSync ? { baseSync } : {}),
      }
    },
    ensureReview: async (_binding, _ticket, headSha) => ({ worktreeId: `w1|pr-5@${headSha}`, path: '/repo/.worktrees/pr-5', baseCommit: headSha }),
    ensureBaseSnapshot: async () => ({
      ok: true, baseBranch: 'main', commit: 'base-1', path: '/repo/.worktrees/base-base-1',
      created: false, sync: { ok: true, baseBranch: 'main', commit: 'base-1', fetchedAt: '2026-12-26T00:00:00.000Z' },
    }),
    releaseSnapshot: () => {},
    retain: async () => {},
  }
  let log = () => {}
  let runner
  const delivered = []
  let reportToSend = report
  const cancelCauses = []
  const deliveredPrompts = []
  const sessionEntries = []
  const workerTitles = []
  const createCalls = []
  const memberCalls = []
  const adoptCalls = []
  const host = {
    async createOwnedSession({ sessionId, title, setup, resume, cwd, previousTitle }) {
      workerTitles.push({ sessionId, title })
      createCalls.push({ sessionId, title, resume: resume === true, cwd, previousTitle })
      const agent = {
        id: sessionId,
        session: { id: sessionId, append: (type, data) => appended.push({ type, data }) },
        cancel(reason) {
          cancelCauses.push(reason)
          if (cancelEmits) ctx.emit('session/event', agent.session, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: reason ?? { kind: 'cancelled' } } } })
        },
      }
      const agentCtx = { tools: { restrict: filter => { restricted = filter; return () => {} } } }
      if (setup) await setup(agentCtx, agent)
      return {
        agent,
        async dispose() { events.push('dispose') },
      }
    },
    async ensureMember(workspaceId, agent) {
      memberCalls.push({ workspaceId, sessionId: String(agent.id) })
    },
    async adopt(agent, { title, previousTitle } = {}) {
      adoptCalls.push({ sessionId: String(agent.id), title, previousTitle })
      return { agent, titleApplied: false, adopted: true, dispose: async () => {} }
    },
    deliver(agent, message) {
      delivered.push(String(agent.id))
      deliveredPrompts.push(String(message ?? ''))
      sessionEntries.push(sessions.get(String(agent.id)))
      // A refused report (the Worker claimed success with a subagent still
      // working) is an error the model sees, not an unhandled rejection.
      runner.receiveReport(String(agent.id), reportToSend).catch(error => {
        reportRefusals.push(String(error?.message ?? error))
      })
      if (disposeOnDeliver) {
        ctx.emit('session/disposed', agent.session)
        return
      }
      if (!holdTurn) {
        ctx.emit('session/event', { id: String(agent.id) }, {
          type: 'turn/end', data: { reason: { kind: 'completed' } },
        })
      }
    },
  }
  const sessions = createSessionRegistry()
  const launcher = createSessionLauncher({
    ctx, host, sessions, log: message => log(message),
    ...(cancelGraceMs === undefined ? {} : { cancelGraceMs }),
  })
  const startCalls = []
  const realStart = launcher.start
  launcher.start = (options) => {
    startCalls.push(options)
    return realStart(options)
  }
  const comments = []
  let commentFails = false
  const forge = {
    // Most work Runs end with a PR on their branch; PR-specific tests
    // override this per case.
    async findPrForBranch(_repository, branch) {
      return [{ number: 12, url: 'u12', state: 'open', headRefName: branch }]
    },
    async comment(repository, number, body, options) {
      if (commentFails) throw new Error('platform refused the comment')
      const posted = { id: 100 + comments.length, url: `https://forge.example/o/r/pull/${number}#c${100 + comments.length}` }
      comments.push({ repository, number, body, ...(options ?? {}) })
      return posted
    },
    ...forgeExtra,
  }
  runner = createRunner({
    ctx, repo, host, worktrees, forge, run: (argv, options) => runCommand(argv, options),
    log: (message) => log(message),
    finishRun: async (_runId, outcome) => { events.push(`finish:${outcome.status}`) },
    sessions, launcher,
  })
  return {
    runner, repo, run, ticket, sessions, worktreeCalls, sessionEntries, host, ctx, registered, released, events, runCalls, delivered, deliveredPrompts, appended, presetCalls,
    cancelCauses, turnEnds, comments, forge, reportRefusals,
    setCommentFails(next) { commentFails = next },
    setReport(next) { reportToSend = next },
    workerTitles, createCalls, memberCalls, adoptCalls, drains, startCalls,
    liveAgents,
    restricted: () => restricted,
    setRunCommand(next) { runCommand = next },
    setLog(next) { log = next },
    throwOnRegister() {
      sandboxPolicy.registerWritableRoot = () => { throw new Error('registration refused') }
    },
  }
}

test('runner: a release version PR Run uses a synthetic release Ticket and the release prompt', async () => {
  const h = await harness({ purpose: 'release' })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'succeeded')
  const prompt = h.deliveredPrompts[0]
  assert.match(prompt, /## Release task/)
  assert.match(prompt, /Release current version: 0\.14\.0/)
  assert.match(prompt, /Target version: 0\.15\.0/)
  assert.match(prompt, /Target tag: v0\.15\.0/)
  assert.match(prompt, /AGENTS\.md/)
  assert.match(prompt, /release\/v0\.15\.0/)
  assert.match(prompt, /Do not create a tag or Release/)
  assert.equal(h.workerTitles[0].title, `版本 · v0.15.0 · 发布版本 PR · ${shortHash('run-1', 4)}`)
})

test('runner: a task Run works in the conversation\'s workspace on its own branch and reports with the task prompt', async () => {
  const h = await harness({ purpose: 'task' })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'succeeded')
  const prompt = h.deliveredPrompts[0]
  assert.match(prompt, /one-off task/i)
  assert.match(prompt, /Update the market entry doc/)
  assert.match(prompt, /open a PR/)
  assert.equal(h.worktreeCalls[0].branch, taskBranchFor('task-1'))
  assert.equal(h.worktreeCalls[0].ticketId, 'task:run-1')
  assert.equal(h.workerTitles[0].title, `任务 · o/r · Update the market entry doc · ${shortHash('run-1', 4)}`)
})

test('runner: a task with a target repository hint still runs in the conversation\'s workspace, and the hint is not a limit', async () => {
  const h = await harness({ purpose: 'task', taskRepository: 'awesome-dsh-plugin/awesome-dsh-plugin' })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'succeeded')
  const prompt = h.deliveredPrompts[0]
  assert.match(prompt, /Target repository hint from the conversation: awesome-dsh-plugin\/awesome-dsh-plugin/)
  assert.match(prompt, /Working directory: \/repo\/.worktrees\/issue-1/)
  assert.equal(h.sessionEntries.length, 1)
  assert.equal(h.sessionEntries[0].binding.workspaceId, 'w1', 'the task Session is bound to the originating workspace')
  // The title keeps this workspace's project as its object (short, truncated
  // attributes only): a free-form hint never enters the untruncated segment.
  assert.equal(h.workerTitles[0].title, `任务 · o/r · Update the market entry doc · ${shortHash('run-1', 4)}`)
})

test('runner: a Work Run pins danger-full-access, sets the preset, and registers the shared Git dir before releasing it', async () => {
  const h = await harness({ purpose: 'work' })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'succeeded')
  assert.equal(h.appended.find(e => e.type === 'sandbox/mode')?.data?.mode, 'danger-full-access')
  assert.equal(h.appended.find(e => e.type === 'approval/policy')?.data?.policy, 'never')
  assert.ok(h.presetCalls.some(c => c.preset === 'danger-full-access'))
  assert.equal(h.restricted(), null)
  assert.deepEqual(h.registered.map(r => r.directory), ['/repo/.git'])
  assert.equal(h.registered[0].session, h.released[0]?.session)
  assert.equal(h.released.length, 1)
  assert.deepEqual(h.events, ['release', 'drain', 'dispose', 'finish:succeeded'])
  // The git lookup ran in the worktree, not the main checkout.
  const probe = h.runCalls.find(c => c.argv.join(' ') === 'git rev-parse --path-format=absolute --git-common-dir')
  assert.equal(probe.cwd, '/repo/.worktrees/issue-1')
})

test('runner: a work Run records the fetched base sync and tells the Worker about it', async () => {
  const baseSync = {
    ok: true, baseBranch: 'main', commit: 'b'.repeat(40), source: 'origin',
    fetchedAt: '2026-12-22T00:00:00.000Z',
  }
  const h = await harness({ purpose: 'work', baseSync })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'succeeded')
  const saved = h.repo.runOf('run-1')
  assert.equal(saved.baseCommit, baseSync.commit)
  assert.deepEqual(saved.baseSync, baseSync)
  assert.match(h.deliveredPrompts[0], new RegExp(`origin/main: ${baseSync.commit}`))
  assert.match(h.deliveredPrompts[0], new RegExp(`Worktree base commit: ${baseSync.commit}`))
})

test('runner: a review Run also runs with full access and the full tool set, and never registers the shared Git dir', async () => {
  const h = await harness({ purpose: 'review' })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'succeeded')
  assert.equal(h.appended.find(e => e.type === 'sandbox/mode')?.data?.mode, 'danger-full-access')
  assert.ok(h.presetCalls.some(c => c.preset === 'danger-full-access'))
  assert.ok(!h.presetCalls.some(c => c.preset === 'read-only'))
  assert.equal(h.restricted(), null)
  assert.equal(h.registered.length, 0)
  assert.equal(h.released.length, 0)
  assert.ok(!h.runCalls.some(c => c.argv.includes('--git-common-dir')))
})

test('runner: a failed git common dir lookup or registration only logs and leaves the Run outcome unchanged', async () => {
  for (const mode of ['lookup', 'register']) {
    const h = await harness({ purpose: 'work' })
    if (mode === 'lookup') {
      h.setRunCommand(async (argv) => argv.includes('--git-common-dir')
        ? { code: 128, stdout: '', stderr: 'fatal: not a git repository' }
        : { code: 0, stdout: '', stderr: '' })
    } else {
      h.throwOnRegister()
    }
    const logs = []
    h.setLog(message => logs.push(message))
    const status = await h.runner.execute(h.run.runId)
    assert.equal(status, 'succeeded', mode)
    assert.ok(logs.some(l => /git common dir/.test(l)), mode)
  }
})

test('runner: the Worker prompt carries the triggering event body stored in the event payload', async () => {
  const h = await harness({ purpose: 'work' })
  const body = 'PR #9 has merge conflicts with main. Merge the latest main and resolve them.'
  await h.repo.events.put('w1|ev-1', {
    eventId: 'w1|ev-1', workspaceId: 'w1', providerEventId: 'ev-1', kind: 'pr_conflict_detected',
    objectType: 'pr', number: 9, version: 'v1', receivedAt: 't', status: 'pending',
    payload: { kind: 'pr_conflict_detected', objectType: 'pr', number: 9, body, repository: 'o/r' },
  })
  await h.repo.runs.put(h.run.runId, { ...h.run, triggerEventIds: ['w1|ev-1'] })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'succeeded')
  assert.equal(h.deliveredPrompts.length, 1)
  assert.match(h.deliveredPrompts[0], /pr_conflict_detected/)
  assert.match(h.deliveredPrompts[0], /merge conflicts with main/)
})

test('runner: a queued synthetic repair Run never starts a Session once the PR is merged', async () => {
  const h = await harness({
    purpose: 'work',
    forgeExtra: { async viewPr() { return { number: 5, state: 'closed', merged: true } } },
  })
  const prTicket = {
    ticketId: 'w1|o/r|pr|5', workspaceId: 'w1', objectType: 'pr', number: 5, repository: 'o/r',
    state: 'waiting_external', externalState: 'open', title: 'PR', labels: [], links: [],
    branch: 'agent/issue-1', headSha: 'head-1', source: { kind: 'run', runId: 'run-0' },
    createdAt: 't', updatedAt: 't',
  }
  await h.repo.tickets.put(prTicket.ticketId, prTicket)
  await h.repo.events.put('w1|ev-1', {
    eventId: 'w1|ev-1', workspaceId: 'w1', providerEventId: 'ev-1', kind: 'pr_base_sync',
    objectType: 'pr', number: 5, version: 'v1', receivedAt: 't', status: 'pending',
    payload: { kind: 'pr_base_sync', objectType: 'pr', number: 5, state: 'open', repository: 'o/r', body: 'behind main' },
  })
  await h.repo.runs.put(h.run.runId, { ...h.run, ticketId: prTicket.ticketId, triggerEventIds: ['w1|ev-1'] })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'cancelled')
  assert.equal(h.createCalls.length, 0, 'no Worker Session is created')
  assert.equal(h.delivered.length, 0, 'no Session is given a prompt')
  assert.equal(h.worktreeCalls.length, 0, 'no worktree is prepared')
  const ended = h.repo.runOf(h.run.runId)
  assert.equal(ended.status, 'cancelled')
  assert.match(ended.error, /PR #5 .*merged/)
  const ticket = h.repo.tickets.get(prTicket.ticketId)
  assert.equal(ticket.state, 'closed')
  assert.equal(ticket.externalState, 'merged')
})

test('runner: a synthetic repair Run on an already-terminal Ticket skips without reading the platform', async () => {
  let reads = 0
  const h = await harness({
    purpose: 'work',
    forgeExtra: { async viewPr() { reads += 1; return { number: 5, state: 'open', merged: false } } },
  })
  const prTicket = {
    ticketId: 'w1|o/r|pr|5', workspaceId: 'w1', objectType: 'pr', number: 5, repository: 'o/r',
    state: 'closed', externalState: 'merged', title: 'PR', labels: [], links: [],
    branch: 'agent/issue-1', headSha: 'head-1', source: { kind: 'run', runId: 'run-0' },
    createdAt: 't', updatedAt: 't',
  }
  await h.repo.tickets.put(prTicket.ticketId, prTicket)
  await h.repo.events.put('w1|ev-1', {
    eventId: 'w1|ev-1', workspaceId: 'w1', providerEventId: 'ev-1', kind: 'pr_conflict_detected',
    objectType: 'pr', number: 5, version: 'v1', receivedAt: 't', status: 'pending',
    payload: { kind: 'pr_conflict_detected', objectType: 'pr', number: 5, state: 'open', repository: 'o/r', body: 'conflict' },
  })
  await h.repo.runs.put(h.run.runId, { ...h.run, ticketId: prTicket.ticketId, triggerEventIds: ['w1|ev-1'] })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'cancelled')
  assert.equal(reads, 0, 'a Ticket the poll already repaired needs no platform read')
  assert.equal(h.createCalls.length, 0)
  assert.match(h.repo.runOf(h.run.runId).error, /PR #5 is merged; the pr_conflict_detected repair is skipped/)
})

test('runner: a synthetic repair Run on a PR that is still open starts normally', async () => {
  const h = await harness({
    purpose: 'work',
    forgeExtra: { async viewPr() { return { number: 5, state: 'open', merged: false, hasConflicts: false, behindBase: true } } },
  })
  const prTicket = {
    ticketId: 'w1|o/r|pr|5', workspaceId: 'w1', objectType: 'pr', number: 5, repository: 'o/r',
    state: 'waiting_external', externalState: 'open', title: 'PR', labels: [], links: [],
    branch: 'agent/issue-1', headSha: 'head-1', source: { kind: 'run', runId: 'run-0' },
    createdAt: 't', updatedAt: 't',
  }
  await h.repo.tickets.put(prTicket.ticketId, prTicket)
  await h.repo.events.put('w1|ev-1', {
    eventId: 'w1|ev-1', workspaceId: 'w1', providerEventId: 'ev-1', kind: 'pr_base_sync',
    objectType: 'pr', number: 5, version: 'v1', receivedAt: 't', status: 'pending',
    payload: { kind: 'pr_base_sync', objectType: 'pr', number: 5, state: 'open', repository: 'o/r', body: 'behind main' },
  })
  await h.repo.runs.put(h.run.runId, { ...h.run, ticketId: prTicket.ticketId, triggerEventIds: ['w1|ev-1'] })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'succeeded')
  assert.equal(h.createCalls.length, 1)
  assert.equal(h.repo.tickets.get(prTicket.ticketId).externalState, 'open')
})

test('runner: an unreadable PR state never blocks a queued synthetic repair Run', async () => {
  const h = await harness({
    purpose: 'work',
    forgeExtra: { async viewPr() { throw new Error('platform unavailable') } },
  })
  const prTicket = {
    ticketId: 'w1|o/r|pr|5', workspaceId: 'w1', objectType: 'pr', number: 5, repository: 'o/r',
    state: 'waiting_external', externalState: 'open', title: 'PR', labels: [], links: [],
    branch: 'agent/issue-1', headSha: 'head-1', source: { kind: 'run', runId: 'run-0' },
    createdAt: 't', updatedAt: 't',
  }
  await h.repo.tickets.put(prTicket.ticketId, prTicket)
  await h.repo.events.put('w1|ev-1', {
    eventId: 'w1|ev-1', workspaceId: 'w1', providerEventId: 'ev-1', kind: 'pr_base_sync',
    objectType: 'pr', number: 5, version: 'v1', receivedAt: 't', status: 'pending',
    payload: { kind: 'pr_base_sync', objectType: 'pr', number: 5, state: 'open', repository: 'o/r', body: 'behind main' },
  })
  await h.repo.runs.put(h.run.runId, { ...h.run, ticketId: prTicket.ticketId, triggerEventIds: ['w1|ev-1'] })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'succeeded', 'an unknown state is not a terminal one')
  assert.equal(h.createCalls.length, 1)
})

test('runner: a Worker is titled by its ticket and joins its workspace', async () => {
  const h = await harness({ purpose: 'work' })
  await h.runner.execute(h.run.runId)
  assert.equal(h.workerTitles[0].title, `问题 · #1 · Fix · ${shortHash('run-1', 4)}`)
  assert.deepEqual(h.memberCalls, [{ workspaceId: 'w1', sessionId: h.workerTitles[0].sessionId }])
})

test('runner: a review Worker is titled by its PR', async () => {
  const h = await harness({ purpose: 'review' })
  await h.runner.execute(h.run.runId)
  assert.equal(h.workerTitles[0].title, `评审 · #5 · PR · ${shortHash('run-1', 4)}`)
})

test('runner: a PR Worker on the same PR is titled differently from its review', async () => {
  const work = await harness({ purpose: 'work' })
  const ticket = { ...work.ticket, ticketId: 'w1|o/r|pr|5', objectType: 'pr', number: 5, repository: 'o/r', title: 'PR' }
  await work.repo.tickets.put(ticket.ticketId, ticket)
  const run = { ...work.run, ticketId: ticket.ticketId, branch: 'agent/pr-5' }
  await work.repo.runs.put(run.runId, run)
  await work.runner.execute(run.runId)
  const review = await harness({ purpose: 'review' })
  await review.runner.execute(review.run.runId)
  assert.equal(work.workerTitles[0].title, `合并 · #5 · PR · ${shortHash('run-1', 4)}`)
  assert.notEqual(work.workerTitles[0].title, review.workerTitles[0].title)
})

test('runner: ending a Run drains the Worker\'s derived subagent Sessions before disposing', async () => {
  const h = await harness({ purpose: 'work' })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'succeeded')
  assert.deepEqual(h.drains, [h.workerTitles[0].sessionId])
  assert.ok(h.events.indexOf('drain') < h.events.indexOf('dispose'), 'drain precedes the Worker dispose')
})

test('runner: a workspace proxy reaches its git subprocesses and stays absent when unset', async () => {
  const proxy = { url: 'http://127.0.0.1:7890' }
  const proxied = await harness({ proxy })
  await proxied.runner.execute(proxied.run.runId)
  const gitCalls = proxied.runCalls.filter(call => call.argv[0] === 'git')
  assert.ok(gitCalls.length > 0)
  for (const call of gitCalls) {
    assert.equal(call.env.HTTPS_PROXY, proxy.url)
    assert.equal(call.env.HTTP_PROXY, proxy.url)
    assert.equal(call.env.ALL_PROXY, proxy.url)
  }
  const plain = await harness()
  await plain.runner.execute(plain.run.runId)
  assert.ok(plain.runCalls.every(call => call.env === undefined))
})

test('runner: a work Run registers its Session and its Run', async () => {
  const h = await harness({ purpose: 'work' })
  await h.runner.execute(h.run.runId)
  assert.equal(h.sessionEntries.length, 1)
  assert.equal(h.sessionEntries[0].run.runId, 'run-1')
  assert.equal(h.sessionEntries[0].inboundKey, undefined)
  assert.equal(h.sessions.get(h.sessionEntries[0].agent.id), null)
})

test('runner: a review Run registers its Session and its Run', async () => {
  const h = await harness({ purpose: 'review' })
  await h.runner.execute(h.run.runId)
  assert.equal(h.sessionEntries.length, 1)
  assert.equal(h.sessionEntries[0].run.runId, 'run-1')
})

test('runner: the workspace sessionTimeoutMs times out a work Session and disposes it', async () => {
  const h = await harness({ purpose: 'work', sessionTimeoutMs: 20, holdTurn: true, cancelEmits: true })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'cancelled')
  assert.ok(h.events.includes('dispose'))
  assert.equal(h.sessions.size, 0)
  assert.deepEqual(h.cancelCauses, [{ kind: 'user' }])
})

test('runner: a review Run\'s Session uses the same workspace sessionTimeoutMs', async () => {
  const h = await harness({ purpose: 'review', sessionTimeoutMs: 20, holdTurn: true, cancelEmits: true })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'cancelled')
  assert.ok(h.events.includes('dispose'))
})

test('runner: a timed-out Session that never ends is disposed after the cancel grace', async () => {
  const h = await harness({ purpose: 'work', sessionTimeoutMs: 20, holdTurn: true, cancelGraceMs: 20 })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'cancelled')
  assert.ok(h.events.includes('dispose'))
  assert.deepEqual(h.cancelCauses, [{ kind: 'user' }])
})

test('runner: a timed-out Session cancels with a DSH-legal cause and its evidence never records kind timeout', async () => {
  const h = await harness({ purpose: 'work', sessionTimeoutMs: 20, holdTurn: true, cancelEmits: true })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'cancelled')
  assert.deepEqual(h.cancelCauses, [{ kind: 'user' }])
  const saved = h.repo.runOf('run-1')
  assert.equal(saved.evidence.turnEnd, 'aborted')
  assert.doesNotMatch(JSON.stringify(saved.evidence), /timeout/)
  assert.deepEqual(h.turnEnds.map(event => event.data.reason), [{ kind: 'aborted', reason: { kind: 'user' } }])
  assert.doesNotMatch(JSON.stringify(h.turnEnds), /"timeout"/)
})

test('session lifecycle: the cancel-grace fallback turnEnd is an aborted user cancellation, not kind timeout', async () => {
  const listeners = new Map()
  const cancelCauses = []
  const ctx = {
    on(type, fn) {
      const list = listeners.get(type) ?? []
      list.push(fn)
      listeners.set(type, list)
      return () => listeners.set(type, list.filter(f => f !== fn))
    },
    get() { return undefined },
  }
  const host = {
    async createOwnedSession({ sessionId }) {
      return {
        agent: {
          id: sessionId,
          session: { id: sessionId },
          cancel(cause) { cancelCauses.push(cause) },
        },
        async dispose() {},
      }
    },
    async ensureMember() {},
    deliver() {},
  }
  const launcher = createSessionLauncher({ ctx, host, sessions: createSessionRegistry(), cancelGraceMs: 10 })
  const run = launcher.start({
    sessionId: 's-timeout', binding: { workspaceId: 'w1' },
    workspacePath: '/repo', prompt: 'p', source: { kind: 'test' }, timeoutMs: 10,
  })
  const outcome = await run.done
  assert.equal(outcome.ok, true)
  assert.equal(outcome.timedOut, true)
  assert.deepEqual(cancelCauses, [{ kind: 'user' }])
  assert.deepEqual(outcome.turnEnd.data.reason, { kind: 'aborted', reason: { kind: 'user' } })
  assert.doesNotMatch(JSON.stringify(outcome.turnEnd), /"timeout"/)
})

test('runner: a Session disposed without turn/end stays unverified', async () => {
  const h = await harness({ purpose: 'work', holdTurn: true, disposeOnDeliver: true })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'unverified')
  assert.ok(h.events.includes('dispose'))
})

async function openDevelopmentPr(h) {
  assert.equal(await h.runner.execute(h.run.runId), 'succeeded')
  return h.runner.linkPrForRun({
    binding, ticket: h.ticket, run: h.repo.runOf(h.run.runId), pr: { number: 12 },
  })
}

async function followUp(h, ticket, kind) {
  const runId = 'run-' + (h.delivered.length + 1)
  const eventId = 'event-' + runId
  await h.repo.events.put(eventId, { eventId, kind })
  await h.repo.runs.put(runId, { ...h.run, ticketId: ticket.ticketId, runId, triggerEventIds: [eventId] })
  assert.equal(await h.runner.execute(runId), 'succeeded')
  return h.repo.runOf(runId)
}

test('runner: internal PR repairs and Issue follow-ups reuse the original Session with a new Run each time', async () => {
  const h = await harness()
  const pr = await openDevelopmentPr(h)
  const original = h.repo.runOf(h.run.runId)
  for (const kind of ['pr_conflict_detected', 'pr_check_failed', 'pr_review_submitted', 'issue_commented', 'pr_base_sync']) {
    const run = await followUp(h, kind === 'issue_commented' ? h.ticket : pr, kind)
    assert.equal(run.sessionId, original.sessionId, kind)
    assert.equal(run.worktreeId, original.worktreeId)
    assert.equal(h.sessionEntries.at(-1).run.runId, run.runId)
    assert.equal(h.sessions.size, 0)
    assert.ok(h.deliveredPrompts.at(-1).includes(kind))
    assert.equal(h.registered.length, h.released.length)
  }
})

test('runner: an unavailable Session falls back once before delivery and the next Run uses the replacement', async () => {
  const h = await harness()
  const pr = await openDevelopmentPr(h)
  const original = h.delivered[0]
  const open = h.host.createOwnedSession
  const attempts = []
  h.host.createOwnedSession = async options => {
    attempts.push([options.sessionId, options.resume])
    if (options.sessionId === original) throw new Error('session not found')
    return open(options)
  }
  const replacement = await followUp(h, pr, 'pr_conflict_detected')
  assert.notEqual(replacement.sessionId, original)
  const next = await followUp(h, h.ticket, 'issue_commented')
  assert.equal(next.sessionId, replacement.sessionId)
  assert.deepEqual(attempts, [[original, true], [replacement.sessionId, false], [replacement.sessionId, true]])
  assert.equal(h.delivered.length, 3)
})

test('runner: a follow-up Run borrows the host idle Agent when its Session is held open in the GUI', async () => {
  const h = await harness()
  const pr = await openDevelopmentPr(h)
  const original = h.delivered[0]
  const idleAgent = {
    id: original,
    status: 'idle',
    session: { id: original, append: () => {} },
    cancel() {},
  }
  h.liveAgents.set(original, idleAgent)
  const run = await followUp(h, pr, 'pr_conflict_detected')
  assert.equal(run.status, 'succeeded')
  assert.equal(run.sessionId, original)
  assert.equal(h.adoptCalls.length, 1)
  assert.equal(h.adoptCalls[0].sessionId, original)
  assert.equal(h.createCalls.length, 1, 'the follow-up Run never created or resumed the Session itself')
  assert.equal(h.delivered.at(-1), original)
  assert.equal(h.events.includes('dispose'), true, 'the host Agent is not disposed by the plugin')
})

test('runner: a Session held by a busy host Agent or another writer defers the Run without using the retry budget', async () => {
  for (const reason of ['busy', 'owned']) {
    const h = await harness()
    const pr = await openDevelopmentPr(h)
    const original = h.delivered[0]
    let attempts = 0
    const open = h.host.createOwnedSession
    if (reason === 'busy') {
      h.liveAgents.set(original, { id: original, status: 'running', session: { id: original }, cancel() {} })
    }
    // The host's resume rejects the second writer while its own Agent (busy)
    // or another process holds the Session's write handle.
    h.host.createOwnedSession = async options => {
      attempts++
      if (options.sessionId === original) {
        const error = new Error(`session "${original}" is already owned by an active write handle`)
        error.name = 'SessionAlreadyOwnedError'
        throw error
      }
      return open(options)
    }
    const finishesBefore = h.events.filter(event => String(event).startsWith('finish:')).length
    await h.repo.runs.put('next', { ...h.run, ticketId: pr.ticketId, runId: 'next' })
    assert.equal(await h.runner.execute('next'), 'queued')
    const deferred = h.repo.runOf('next')
    assert.equal(deferred.status, 'queued')
    assert.equal(deferred.sessionId, original)
    assert.equal(deferred.endedAt, undefined)
    assert.ok(Date.parse(deferred.deferredUntil) > Date.now())
    assert.equal(attempts, 1)
    assert.equal(h.events.filter(event => String(event).startsWith('finish:')).length, finishesBefore,
      'a deferred Run is not finished as failed')
    assert.equal(h.sessions.size, 0)
    assert.equal(h.delivered.length, 1, 'no prompt was delivered to a Session someone else holds')

    // The owner lets go: the queued Run is retried and succeeds.
    h.liveAgents.delete(original)
    h.host.createOwnedSession = async options => {
      attempts++
      assert.equal(options.sessionId, original)
      assert.equal(options.resume, true)
      return open(options)
    }
    const resumed = await h.runner.execute('next')
    assert.equal(resumed, 'succeeded')
    assert.equal(h.repo.runOf('next').sessionId, original)
    assert.equal(h.repo.runOf('next').deferredUntil, undefined)
    assert.equal(h.repo.runOf('next').status, 'succeeded')
  }
})

test('runner: never revive archived Sessions, closed PRs or unrelated branches', async () => {
  for (const reason of ['archived', 'closed', 'merged', 'other branch', 'other workspace', 'other repository', 'other tree', 'external', 'reference']) {
    const h = await harness()
    const pr = await openDevelopmentPr(h)
    if (reason === 'archived') {
      const get = h.ctx.get
      h.ctx.get = key => key === 'workspaceRegistry' ? { archivedSessionIds: [h.delivered[0]] } : get(key)
    }
    if (reason === 'closed' || reason === 'merged') pr.externalState = reason
    if (reason === 'other branch') pr.branch = 'other'
    if (reason === 'other workspace') pr.workspaceId = 'other'
    if (reason === 'other repository') await h.repo.bindings.put('w1', { ...binding, project: { ...binding.project, repository: 'o/new' } })
    if (reason === 'other tree') pr.worktreeId = 'w1|different'
    if (reason === 'external') pr.source = { kind: 'external' }
    if (reason === 'reference') h.repo.tickets.get(h.ticket.ticketId).links[0].relation = 'referenced-by'
    const next = await followUp(h, h.ticket, 'issue_commented')
    assert.notEqual(next.sessionId, h.delivered[0], reason)
  }
})

test('runner: prior standalone repair Sessions do not displace the PR creator on upgrade', async () => {
  const h = await harness()
  const pr = await openDevelopmentPr(h)
  const origin = h.repo.runOf(h.run.runId)
  await h.repo.runs.put('old-repair', {
    ...origin, runId: 'old-repair', ticketId: pr.ticketId, sessionId: 'legacy', startedAt: '2099-01-01',
  })
  assert.equal((await followUp(h, pr, 'pr_check_failed')).sessionId, origin.sessionId)
})

test('runner: never retry a delivered prompt or race another owner after a resume error', async () => {
  for (const reason of ['busy', 'delivery']) {
    const h = await harness()
    const pr = await openDevelopmentPr(h)
    const original = h.delivered[0]
    const open = h.host.createOwnedSession
    let attempts = 0
    h.host.createOwnedSession = async options => {
      attempts++
      if (reason === 'busy') throw new Error('already loaded')
      return open(options)
    }
    if (reason === 'busy') {
      const get = h.ctx.get
      h.ctx.get = key => key === 'agents' ? { get: id => id === original ? { status: 'running' } : undefined } : get(key)
    } else {
      h.host.deliver = () => { throw new Error('delivery outcome unknown') }
    }
    await h.repo.runs.put('next', { ...h.run, ticketId: pr.ticketId, runId: 'next' })
    assert.notEqual(await h.runner.execute('next'), 'succeeded')
    assert.equal(h.repo.runOf('next').sessionId, original)
    assert.equal(attempts, 1)
    assert.equal(h.sessions.size, 0)
  }
})

test('runner: a review Run posts a passing conclusion on the PR and records a confirmed review-comment CallIntent', async () => {
  const h = await harness({ purpose: 'review', report: { status: 'succeeded', summary: 'No issues found.' } })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'succeeded')
  assert.equal(h.comments.length, 1)
  assert.equal(h.comments[0].repository, 'o/r')
  assert.equal(h.comments[0].number, 5)
  assert.equal(h.comments[0].objectType, 'pr')
  assert.match(h.comments[0].body, /Review passed for commit `sha-1`/)
  assert.match(h.comments[0].body, /No issues found\./)
  const calls = [...h.repo.calls.entries()].map(([, c]) => c).filter(c => c.toolName === 'superagent_review_comment')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].status, 'confirmed')
  assert.equal(calls[0].runId, 'run-1')
  assert.deepEqual(calls[0].expectedExternal, { number: 5, repository: 'o/r', headSha: 'sha-1', bodyDigest: calls[0].argumentsDigest })
  assert.ok(calls[0].receipt.commentId)
})

test('runner: a review Run with findings posts them, and a repeated review of the same commit posts nothing new', async () => {
  const finding = { status: 'failed', summary: 'One correctness issue.', changes: ['lib/a.js drops the error branch'], next: 'Return the error instead of ignoring it.' }
  const h = await harness({ purpose: 'review', report: finding })
  await h.runner.execute(h.run.runId)
  assert.equal(h.comments.length, 1)
  assert.match(h.comments[0].body, /Review found issues for commit `sha-1`/)
  assert.match(h.comments[0].body, /Findings:\n- lib\/a\.js drops the error branch/)
  assert.match(h.comments[0].body, /Next: Return the error instead of ignoring it\./)
  // Repeat the review of the same commit: same conclusion text ⇒ no second comment.
  await h.repo.runs.put('run-2', { ...h.run, runId: 'run-2', status: 'queued', endedAt: undefined, sessionId: '' })
  await h.runner.execute('run-2')
  assert.equal(h.comments.length, 1)
  const confirmed = [...h.repo.calls.entries()].map(([, c]) => c).filter(c => c.toolName === 'superagent_review_comment' && c.status === 'confirmed')
  assert.equal(confirmed.length, 1)
})

test('runner: a review of a new commit posts a new conclusion naming the reviewed commit', async () => {
  const h = await harness({ purpose: 'review', report: { status: 'succeeded', summary: 'Looks good.' } })
  await h.runner.execute(h.run.runId)
  assert.equal(h.comments.length, 1)
  const ticket = { ...h.repo.tickets.get(h.ticket.ticketId), headSha: 'sha-2' }
  await h.repo.tickets.put(ticket.ticketId, ticket)
  await h.repo.runs.put('run-2', { ...h.run, runId: 'run-2', status: 'queued', endedAt: undefined, sessionId: '', reviewedHead: 'sha-2' })
  // A later push moves the head again while the review of sha-2 runs.
  await h.repo.runs.put('run-2', { ...h.repo.runOf('run-2'), reviewedHead: 'sha-2' })
  const status = await h.runner.execute('run-2')
  assert.equal(status, 'succeeded')
  assert.equal(h.comments.length, 2)
  assert.match(h.comments[1].body, /Review passed for commit `sha-2`/)
})

test('runner: a review comment whose outcome is unknown is not retried', async () => {
  const h = await harness({ purpose: 'review', report: { status: 'succeeded', summary: 'all good' } })
  h.setCommentFails(true)
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'succeeded')
  const calls = [...h.repo.calls.entries()].map(([, c]) => c).filter(c => c.toolName === 'superagent_review_comment')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].status, 'unknown')
  assert.match(calls[0].lastError, /platform refused the comment/)
  // Second attempt on the same commit: the unknown outcome stops any retry.
  await h.repo.runs.put('run-2', { ...h.run, runId: 'run-2', status: 'queued', endedAt: undefined, sessionId: '' })
  await h.runner.execute('run-2')
  const again = [...h.repo.calls.entries()].map(([, c]) => c).filter(c => c.toolName === 'superagent_review_comment')
  assert.equal(again.length, 1)
})

test('runner: a work Run does not post a review conclusion', async () => {
  const h = await harness({ purpose: 'work', report: { status: 'succeeded', summary: 'done' } })
  await h.runner.execute(h.run.runId)
  assert.equal(h.comments.length, 0)
})

test('runner: a Run interrupted by a planned shutdown records that cause on the Run', async () => {
  const h = await harness({ purpose: 'work', holdTurn: true })
  const pending = h.runner.execute(h.run.runId)
  while (h.delivered.length === 0) await new Promise(resolve => setTimeout(resolve, 1))
  h.runner.beginShutdown()
  h.ctx.emit('session/event', { id: h.workerTitles[0].sessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.equal(await pending, 'interrupted')
  const run = h.repo.runOf('run-1')
  assert.equal(run.status, 'interrupted')
  assert.equal(run.interruptedBy, 'shutdown')
})

// ---- External Issue triage + Session reuse --------------------------------

test('runner: a triage Run reads a detached base snapshot, has no branch/worktree, posts one triage comment and records its CallIntent', async () => {
  const h = await harness({ purpose: 'triage', report: { status: 'succeeded', summary: 'Clear bug in login flow', changes: ['Missing reproduction steps', 'Small scope'] } })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'succeeded')
  const saved = h.repo.runOf('run-1')
  assert.equal(saved.branch, undefined)
  assert.equal(saved.worktreeId, undefined)
  assert.equal(saved.baseCommit, 'base-1')
  assert.match(h.deliveredPrompts[0], /Read-only triage/)
  assert.match(h.deliveredPrompts[0], /Do not start development/)
  assert.equal(h.workerTitles[0].title, `分诊 · #1 · Fix · ${shortHash('run-1', 4)}`)
  // The snapshot is read-only: no shared Git dir grant and no branch worktree.
  assert.equal(h.registered.length, 0)

  // One comment on the Issue, with its CallIntent for echo suppression.
  assert.equal(h.comments.length, 1)
  assert.equal(h.comments[0].objectType, 'issue')
  assert.match(h.comments[0].body, /Triage: looks actionable/)
  assert.match(h.comments[0].body, /Clear bug in login flow/)
  assert.match(h.comments[0].body, /Missing reproduction steps/)
  const calls = [...h.repo.calls.entries()].map(([, c]) => c)
  const intent = calls.find(c => c.toolName === 'superagent_triage_comment')
  assert.equal(intent.status, 'confirmed')
  assert.equal(intent.receipt.commentId, 100)
  // The persisted triage conclusion carries the verdict and comment receipt.
  const ticket = h.repo.tickets.get(h.ticket.ticketId)
  assert.equal(ticket.triage.verdict, 'actionable')
  assert.equal(ticket.triage.summary, 'Clear bug in login flow')
  assert.equal(ticket.triage.commentId, 100)
})

test('runner: a triage Run is read-only by prompt only, and a failed triage comment is never retried', async () => {
  const h = await harness({ purpose: 'triage', report: { status: 'waiting', summary: 'needs reproduction steps' } })
  h.setCommentFails(true)
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'unverified')
  const intent = [...h.repo.calls.entries()].map(([, c]) => c).find(c => c.toolName === 'superagent_triage_comment')
  assert.equal(intent.status, 'unknown')
  // A repeated triage with the same conclusion does not post a second comment.
  h.setCommentFails(false)
  const again = await harness({ purpose: 'triage', report: { status: 'waiting', summary: 'needs reproduction steps' } })
  await again.runner.execute(again.run.runId)
  assert.equal(again.comments.length, 1)
})

test('runner: an approved work Run resumes the triage Session, moves its cwd to the new worktree and says the triage is over', async () => {
  const h = await harness({ purpose: 'work' })
  const ticket = { ...h.repo.tickets.get(h.ticket.ticketId), approval: { at: 't1' } }
  await h.repo.tickets.put(ticket.ticketId, ticket)
  await h.repo.runs.put('triage-run', {
    runId: 'triage-run', workspaceId: 'w1', ticketId: ticket.ticketId, triggerEventIds: [],
    sessionId: 'session-triage', purpose: 'triage', status: 'succeeded', startedAt: 't0', endedAt: 't1',
    report: { status: 'succeeded', summary: 'clear' },
  })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'succeeded')
  assert.equal(h.repo.runOf('run-1').sessionId, 'session-triage')
  const created = h.createCalls[0]
  assert.equal(created.sessionId, 'session-triage')
  assert.equal(created.resume, true)
  assert.equal(created.cwd, '/repo/.worktrees/issue-1')
  assert.match(h.deliveredPrompts[0], /Approved from triage/)
  assert.match(h.deliveredPrompts[0], /triage phase is over/)
  assert.match(h.deliveredPrompts[0], /agent\/issue-1/)
  // The resumed Session is retitled from the plugin's own triage title.
  assert.equal(created.previousTitle, `分诊 · #1 · Fix · ${shortHash('triage-run', 4)}`)
})

test('runner: triage and the re-triage after a rejection reuse the Issue Session; an archived Session is not reused', async () => {
  const h = await harness({ purpose: 'triage' })
  await h.repo.runs.put('triage-0', {
    runId: 'triage-0', workspaceId: 'w1', ticketId: h.ticket.ticketId, triggerEventIds: [],
    sessionId: 'session-triage', purpose: 'triage', status: 'succeeded', startedAt: 't0', endedAt: 't1',
  })
  await h.runner.execute(h.run.runId)
  assert.equal(h.repo.runOf('run-1').sessionId, 'session-triage')
  assert.equal(h.createCalls[0].resume, true)

  // An archived prior Session starts a fresh one.
  const archived = await harness({ purpose: 'triage', archivedSessionId: 'session-archived' })
  await archived.repo.runs.put('triage-0', {
    runId: 'triage-0', workspaceId: 'w1', ticketId: archived.ticket.ticketId, triggerEventIds: [],
    sessionId: 'session-archived', purpose: 'triage', status: 'succeeded', startedAt: 't0', endedAt: 't1',
  })
  const status = await archived.runner.execute(archived.run.runId)
  assert.equal(status, 'succeeded')
  assert.notEqual(archived.repo.runOf('run-1').sessionId, 'session-archived')
  assert.equal(archived.createCalls[0].resume, false)
})

test('runner: a triage Run is capped at 10 minutes (or the configured timeout when shorter); a work Run keeps the full timeout', async () => {
  const triage = await harness({ purpose: 'triage' })
  await triage.runner.execute(triage.run.runId)
  assert.equal(triage.startCalls[0].timeoutMs, 10 * 60 * 1000)

  const shortConfigured = await harness({ purpose: 'triage', sessionTimeoutMs: 120_000 })
  await shortConfigured.runner.execute(shortConfigured.run.runId)
  assert.equal(shortConfigured.startCalls[0].timeoutMs, 120_000)

  const tiny = await harness({ purpose: 'triage', sessionTimeoutMs: 1 })
  await tiny.runner.execute(tiny.run.runId)
  assert.equal(tiny.startCalls[0].timeoutMs, 60_000, 'never below a one-minute floor')

  const work = await harness({ purpose: 'work' })
  await work.runner.execute(work.run.runId)
  assert.equal(work.startCalls[0].timeoutMs, 24 * 60 * 60 * 1000)
})


// ---- issue #177 review: cancellation and frozen base commit ----

test('runner: a release Run worktree is cut from the release task base commit', async () => {
  const h = await harness({ purpose: 'release' })
  await h.repo.releaseTasks.put('release-task-1', { ...h.repo.releaseTasks.get('release-task-1'), baseCommit: 'frozen-base-1' })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'succeeded')
  assert.equal(h.worktreeCalls[0].baseCommit, 'frozen-base-1')
})

test('runner: a cancelled release task never starts its queued Worker Run', async () => {
  const h = await harness({ purpose: 'release' })
  await h.repo.releaseTasks.put('release-task-1', { ...h.repo.releaseTasks.get('release-task-1'), state: 'cancelled' })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'cancelled')
  assert.equal(h.repo.runOf('run-1').status, 'cancelled')
  assert.equal(h.delivered.length, 0, 'no prompt is delivered to a cancelled release Worker')
})

test('runner: a release Run that is cancelled while running aborts the turn and refuses push/PR', async () => {
  const h = await harness({ purpose: 'release', holdTurn: true })
  const started = h.runner.execute(h.run.runId)
  while (h.delivered.length === 0) await new Promise(resolve => setTimeout(resolve, 1))
  const sessionId = h.delivered[0]
  await h.repo.releaseTasks.put('release-task-1', { ...h.repo.releaseTasks.get('release-task-1'), state: 'cancelled' })
  // While the Run is still active on the Session, the worker tools re-check the task.
  await assert.rejects(() => h.runner.pushFromWorker(sessionId), /release task was cancelled/)
  await assert.rejects(() => h.runner.createPrFromWorker(sessionId, { title: 'chore: release v0.15.0', body: 'B', base: 'main' }), /release task was cancelled/)
  assert.equal(h.runCalls.filter(call => call.argv[0] === 'git' && call.argv[1] === 'push').length, 0)
  // A cancellation recorded while the turn is live also aborts the Worker.
  h.ctx.emit('session/event', { id: sessionId }, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  assert.equal(await started, 'cancelled')
})

// ---- issue #177 review: PR creation claims only what matches the intent ----

test('runner: createPr refuses a same-name branch PR that does not match the Run head, and records the receipt fields', async () => {
  const prs = [{ number: 77, url: 'u77', state: 'open', headRefName: 'release/v0.15.0', baseRefName: 'main', headRefOid: 'someone-else' }]
  const pushes = []
  const h = await harness({
    purpose: 'release', holdTurn: true,
    forgeExtra: {
      async findPrForBranch() { return prs },
      async createPr(repo, input) { pushes.push(input); return { number: 78, url: 'u78', headSha: 'run-head' } },
    },
  })
  // The worktree HEAD is the commit this Run intends to open the PR for.
  h.setRunCommand(async (argv) => {
    if (argv.join(' ') === 'git rev-parse HEAD') return { code: 0, stdout: 'run-head\n', stderr: '' }
    return { code: 0, stdout: '', stderr: '' }
  })
  const started = h.runner.execute(h.run.runId)
  while (h.delivered.length === 0) await new Promise(resolve => setTimeout(resolve, 1))
  const sessionId = h.delivered[0]
  // The existing same-name PR has another head: the Run refuses to claim it.
  await assert.rejects(() => h.runner.createPrFromWorker(sessionId, { title: 'chore: release v0.15.0', body: 'B', base: 'main' }), /does not match this Run's creation intent/)
  const call = [...h.repo.calls.entries()].map(([, c]) => c).find(c => c.toolName === 'superagent_create_pr')
  assert.equal(call.status, 'unknown')
  assert.equal(call.receipt, undefined)
  h.ctx.emit('session/event', { id: sessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await started
})

test('runner: a created PR receipt carries the repository, branch, base and head', async () => {
  const created = []
  const h = await harness({
    purpose: 'release', holdTurn: true,
    forgeExtra: {
      async findPrForBranch() { return [] },
      async createPr(repo, input) { created.push(input); return { number: 78, url: 'u78', headSha: 'run-head' } },
    },
  })
  await h.repo.worktrees.put('w1|agent/issue-1', { worktreeId: 'w1|agent/issue-1', path: '/repo/.worktrees/issue-1', state: 'active' })
  h.setRunCommand(async (argv) => {
    if (argv.join(' ') === 'git rev-parse HEAD') return { code: 0, stdout: 'run-head\n', stderr: '' }
    return { code: 0, stdout: '', stderr: '' }
  })
  const started = h.runner.execute(h.run.runId)
  while (h.delivered.length === 0) await new Promise(resolve => setTimeout(resolve, 1))
  const result = await h.runner.createPrFromWorker(h.delivered[0], { title: 'chore: release v0.15.0', body: 'B', base: 'main' })
  assert.equal(result.number, 78)
  const call = h.repo.calls.get(`pr:${h.run.runId}:${shortHash('release/v0.15.0' + 'chore: release v0.15.0')}`)
  assert.equal(call.status, 'confirmed')
  assert.deepEqual(
    { repository: call.receipt.repository, branch: call.receipt.branch, base: call.receipt.base, headSha: call.receipt.headSha },
    { repository: 'o/r', branch: 'release/v0.15.0', base: 'main', headSha: 'run-head' },
  )
  assert.equal(call.expectedExternal.repository, 'o/r', 'the intent records the repository')
  assert.equal(call.expectedExternal.base, 'main')
  assert.equal(call.expectedExternal.headSha, 'run-head')
  const prTicket = h.repo.tickets.get('w1|o/r|pr|78')
  assert.equal(prTicket.source.kind, 'release', 'a release PR ticket is never an internal development PR')
  h.ctx.emit('session/event', { id: h.delivered[0] }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await started
})

// ---- issue #177 second review: authorized repair pushes and repair Runs ----

test('runner: a release Run push records the task-authorized head; a repair Run reuses the existing version PR and never opens a second one', async () => {
  const h = await harness({ purpose: 'release', holdTurn: true, forgeExtra: {
    async findPrForBranch() { return [] },
    async viewPr() { return { number: 41, url: 'u41', state: 'OPEN', headRefName: 'release/v0.15.0', baseRefName: 'main', headRefOid: 'head-42' } },
    async createPr() { throw new Error('a repair Run must not create a second PR') },
  } })
  h.setRunCommand(async (argv) => {
    const command = argv.join(' ')
    if (command === 'git rev-parse HEAD') return { code: 0, stdout: 'head-42\n', stderr: '' }
    if (command === 'git rev-parse --path-format=absolute --git-common-dir') return { code: 0, stdout: '/repo/.git\n', stderr: '' }
    return { code: 0, stdout: '', stderr: '' }
  })
  await h.repo.worktrees.put('w1|agent/issue-1', { worktreeId: 'w1|agent/issue-1', workspaceId: 'w1', path: '/repo/.worktrees/issue-1', branch: 'release/v0.15.0', state: 'active' })
  const started = h.runner.execute(h.run.runId)
  while (h.delivered.length === 0) await new Promise(resolve => setTimeout(resolve, 1))
  const sessionId = h.delivered[0]
  // A release-task Run's push is recorded on the task as its authorized head.
  await h.runner.pushFromWorker(sessionId)
  let release = h.repo.releaseTasks.get('release-task-1')
  assert.equal(release.versionPrAuthorizedHead, 'head-42')
  // A repair Run (the same task's next Run) reuses the existing PR.
  await h.repo.runs.put('run-1', { ...h.repo.runs.get('run-1'), repair: true })
  await h.repo.releaseTasks.put('release-task-1', { ...h.repo.releaseTasks.get('release-task-1'), versionPrNumber: 41, versionPrHeadSha: 'head-41' })
  const create = await h.runner.createPrFromWorker(sessionId, { title: 'chore: release v0.15.0', body: 'B', base: 'main' })
  assert.equal(create.number, 41, 'the repair Run returns the existing version PR')
  assert.equal(h.repo.releaseTasks.get('release-task-1').versionPrAuthorizedHead, 'head-42')
  h.ctx.emit('session/event', { id: sessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await started
})

test('runner: a repair Run with no open version PR refuses to create one', async () => {
  const h = await harness({ purpose: 'release', holdTurn: true, forgeExtra: {
    async findPrForBranch() { return [] },
    async viewPr() { return { number: 41, state: 'MERGED', merged: true } },
  } })
  h.repo.runs.put('run-1', { ...h.repo.runs.get('run-1'), repair: true })
  await h.repo.releaseTasks.put('release-task-1', { ...h.repo.releaseTasks.get('release-task-1'), versionPrNumber: 41, versionPrHeadSha: 'head-41' })
  const started = h.runner.execute(h.run.runId)
  while (h.delivered.length === 0) await new Promise(resolve => setTimeout(resolve, 1))
  await assert.rejects(
    () => h.runner.createPrFromWorker(h.delivered[0], { title: 'chore: release v0.15.0', body: 'B', base: 'main' }),
    /is not open/,
  )
  h.ctx.emit('session/event', { id: h.delivered[0] }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await started
})

test('runner: createPr refuses a PR title that does not follow Conventional Commits', async () => {
  let created = 0
  const h = await harness({
    purpose: 'release', holdTurn: true,
    forgeExtra: {
      async findPrForBranch() { return [] },
      async createPr() { created += 1; return { number: 78, url: 'u78' } },
    },
  })
  const started = h.runner.execute(h.run.runId)
  while (h.delivered.length === 0) await new Promise(resolve => setTimeout(resolve, 1))
  await assert.rejects(
    () => h.runner.createPrFromWorker(h.delivered[0], { title: 'Update stuff', body: 'B', base: 'main' }),
    /PR title must follow Conventional Commits.*does not match/,
  )
  assert.equal(created, 0, 'no PR is opened for an invalid title')
  h.ctx.emit('session/event', { id: h.delivered[0] }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await started
})

// ---- issue #189: a work Run must land on a PR/MR ----

test('runner: a report of success while its subagent is still working is refused and the Run ends unverified', async () => {
  const h = await harness({ purpose: 'work', descendants: [{ kind: 'child', id: 'child-1', path: 'reviewer' }] })
  h.liveAgents.set('child-1', { id: 'child-1', status: 'running' })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'unverified')
  const saved = h.repo.runOf('run-1')
  assert.equal(saved.report, undefined, 'the refused report never becomes the Run result')
  assert.match(saved.error, /reported success while 1 subagent\(s\) it started were still working \(child-1\)/)
  assert.equal(h.reportRefusals.length, 1)
  assert.match(h.reportRefusals[0], /Wait for them \(wait_agent\)/)
})

test('runner: a subagent that already finished its turn does not block a success report', async () => {
  const h = await harness({ purpose: 'work', descendants: [{ kind: 'child', id: 'child-1', path: 'reviewer' }] })
  // Parked between turns: the Agent exists but is not inside a turn.
  h.liveAgents.set('child-1', { id: 'child-1', status: 'idle' })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'succeeded')
  assert.equal(h.repo.runOf('run-1').report.status, 'succeeded')
  assert.equal(h.reportRefusals.length, 0)
})

test('runner: a non-success report is accepted while its subagent is still working', async () => {
  const h = await harness({ purpose: 'work', descendants: [{ kind: 'child', id: 'child-1' }], report: { status: 'waiting', next: 'waiting on the reviewer' } })
  h.liveAgents.set('child-1', { id: 'child-1', status: 'running' })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'unverified')
  assert.equal(h.repo.runOf('run-1').report.status, 'waiting')
  assert.equal(h.reportRefusals.length, 0)
})

test('runner: a host that cannot list subagent descendants does not block every report', async () => {
  const h = await harness({ purpose: 'work' })
  // Drop the listing service: the Worker is prompt-level-protected only.
  h.ctx.get = ((get) => name => name === 'subagents' ? undefined : get(name))(h.ctx.get)
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'succeeded')
})

test('runner: a descendant listing that fails is logged, not turned into a blocked report', async () => {
  const logs = []
  const h = await harness({ purpose: 'work' })
  h.setLog(message => logs.push(message))
  h.ctx.get = ((get) => name => name === 'subagents'
    ? { async listDescendants() { throw new Error('catalog unreadable') } }
    : get(name))(h.ctx.get)
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'succeeded')
  assert.match(h.repo.runOf('run-1').report.status, /^succeeded$/)
  assert.ok(logs.some(line => /could not read subagent descendants: catalog unreadable/.test(line)))
})

test('runner: without a live Agent registry the descendant listing alone blocks nothing', async () => {
  const h = await harness({ purpose: 'work', descendants: [{ kind: 'child', id: 'child-1' }] })
  h.ctx.get = ((get) => name => name === 'agents' ? undefined : get(name))(h.ctx.get)
  h.liveAgents.set('child-1', { id: 'child-1', status: 'running' })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'succeeded')
})

test('runner: a work Run that reports success without a PR is unverified and parks the ticket in needs_human', async () => {
  const logs = []
  const h = await harness({ purpose: 'work', forgeExtra: { async findPrForBranch() { return [] } } })
  h.setLog(message => logs.push(message))
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'unverified')
  const saved = h.repo.runOf('run-1')
  assert.equal(saved.status, 'unverified')
  assert.match(saved.error, /no PR was created for branch agent\/issue-1/)
  const ticket = h.repo.tickets.get(h.ticket.ticketId)
  assert.equal(ticket.state, 'needs_human')
  assert.match(ticket.waitReason, /no PR was created for branch agent\/issue-1/)
  assert.ok(logs.some(line => /no PR was created for branch agent\/issue-1/.test(line)))
  assert.ok(h.events.includes('finish:unverified'))
  assert.ok(h.events.indexOf('finish:unverified') >= 0)
})

test('runner: a work Run whose branch already has an open PR (created via CLI) stays succeeded', async () => {
  const h = await harness({ purpose: 'work', forgeExtra: {
    async findPrForBranch(repo, branch) {
      return [{ number: 31, url: 'u31', state: 'OPEN', headRefName: branch, headRefOid: 'head-1' }]
    },
  } })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'succeeded')
  assert.equal(h.repo.runOf('run-1').error, undefined)
})

test('runner: a merged PR counts, a closed-unmerged PR does not', async () => {
  const merged = await harness({ purpose: 'work', forgeExtra: {
    async findPrForBranch(repo, branch) {
      return [{ number: 32, url: 'u32', state: 'closed', merged: true, headRefName: branch }]
    },
  } })
  assert.equal(await merged.runner.execute(merged.run.runId), 'succeeded')
  const closed = await harness({ purpose: 'work', forgeExtra: {
    async findPrForBranch(repo, branch) {
      return [{ number: 33, url: 'u33', state: 'closed', merged: false, headRefName: branch }]
    },
  } })
  assert.equal(await closed.runner.execute(closed.run.runId), 'unverified')
  assert.equal(closed.repo.tickets.get(closed.ticket.ticketId).state, 'needs_human')
  // A PR on another branch is never this branch's delivery.
  const otherBranch = await harness({ purpose: 'work', forgeExtra: {
    async findPrForBranch(repo, branch) {
      return [{ number: 34, url: 'u34', state: 'open', headRefName: 'someone/else' }]
    },
  } })
  assert.equal(await otherBranch.runner.execute(otherBranch.run.runId), 'unverified')
})

test('runner: a failed PR lookup is not treated as delivered', async () => {
  const h = await harness({ purpose: 'work', forgeExtra: {
    async findPrForBranch() { throw new Error('forge unreachable') },
  } })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'unverified')
  assert.match(h.repo.runOf('run-1').error, /could not verify.*agent\/issue-1.*forge unreachable/)
  const ticket = h.repo.tickets.get(h.ticket.ticketId)
  assert.equal(ticket.state, 'needs_human')
  assert.match(ticket.waitReason, /could not verify/)
})

test('runner: a work Run on a closed PR ticket is not asked for a PR, and non-succeeded reports skip the PR check', async () => {
  const closed = await harness({ purpose: 'work', forgeExtra: { async findPrForBranch() { return [] } } })
  const prTicket = {
    ticketId: 'w1|o/r|pr|8', workspaceId: 'w1', objectType: 'pr', number: 8, repository: 'o/r',
    state: 'closed', externalState: 'merged', title: 'PR', labels: [], links: [], createdAt: 't', updatedAt: 't',
    source: { kind: 'run' }, branch: 'agent/issue-1',
  }
  await closed.repo.tickets.put(prTicket.ticketId, prTicket)
  const run = { ...closed.run, ticketId: prTicket.ticketId }
  await closed.repo.runs.put(run.runId, run)
  assert.equal(await closed.runner.execute(run.runId), 'succeeded')

  const waiting = await harness({ purpose: 'work', report: { status: 'waiting', summary: 'need info' }, forgeExtra: { async findPrForBranch() { return [] } } })
  assert.equal(await waiting.runner.execute(waiting.run.runId), 'unverified')
  assert.equal(waiting.repo.runOf('run-1').error, undefined, 'a waiting report is not a PR failure')
})

// ---- issue #215: Epic turns and sub Runs ----

/** An Epic record for the harness's issue Ticket, plus the given subs. */
function epicRecord({ subs = [], sessionId = '', state = 'running' } = {}) {
  return {
    epicId: 'e1', workspaceId: 'w1', ticketId: 'w1|o/r|issue|1', number: 1,
    repository: 'o/r', branch: 'agent/issue-1', baseBranch: 'main',
    state, sessionId, subs, createdAt: 't', updatedAt: 't',
  }
}

test('runner: an Epic turn works on the Epic branch, keeps one Session and uses the epic prompt', async () => {
  const h = await harness({ purpose: 'epic' })
  // The scheduling pass does not set a branch: the Epic record owns it.
  await h.repo.runs.put('run-1', { ...h.repo.runs.get('run-1'), branch: undefined })
  await h.repo.epics.put('w1|w1|o/r|issue|1', epicRecord({ state: 'planning' }))
  const status = await h.runner.execute('run-1')
  assert.equal(status, 'succeeded')
  const prompt = h.deliveredPrompts[0]
  assert.match(prompt, /## Epic/)
  assert.match(prompt, /Epic Issue: #1 on branch `agent\/issue-1`/)
  assert.match(prompt, /- next: /)
  // The branch and worktree came from the Epic record, not from the Issue ticket.
  assert.equal(h.worktreeCalls[0].branch, 'agent/issue-1')
  // The first turn mints the Session and the Epic stores it.
  const stored = h.repo.epics.get('w1|w1|o/r|issue|1')
  assert.equal(stored.sessionId, h.delivered[0])
  assert.equal(h.workerTitles[0].title, `Epic · #1 · Fix · ${shortHash('run-1', 4)}`)
})

test('runner: a later Epic turn resumes the Session the Epic stored', async () => {
  const h = await harness({ purpose: 'epic', holdTurn: true })
  await h.repo.epics.put('w1|w1|o/r|issue|1', epicRecord({ sessionId: 'epic-session-1' }))
  const started = h.runner.execute('run-1')
  while (h.delivered.length === 0) await new Promise(resolve => setTimeout(resolve, 1))
  assert.equal(h.delivered[0], 'epic-session-1')
  assert.equal(h.repo.epics.get('w1|w1|o/r|issue|1').sessionId, 'epic-session-1')
  h.ctx.emit('session/event', { id: 'epic-session-1' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await started
})

test('runner: a sub Run cuts its branch from the Epic branch and carries the sub section', async () => {
  const sub = {
    subId: 'sub-01', key: '01', ticketId: 'w1|o/r|issue|1', number: 1,
    title: 'Extract the store', body: '', dependsOn: [], state: 'running', attempts: 0,
  }
  const h = await harness({ purpose: 'work', holdTurn: true, forgeExtra: {
    async findPrForBranch() { return [{ number: 12, url: 'u12', state: 'open', headRefName: 'agent/issue-1' }] },
  } })
  await h.repo.epics.put('w1|w1|o/r|issue|215', epicRecord({ subs: [sub] }))
  const started = h.runner.execute('run-1')
  while (h.delivered.length === 0) await new Promise(resolve => setTimeout(resolve, 1))
  assert.match(h.deliveredPrompts[0], /Epic branch/)
  // The sub branch is cut from the Epic branch instead of the project base.
  assert.deepEqual(h.worktreeCalls[0].options, { baseBranch: 'agent/issue-1' })
  h.ctx.emit('session/event', { id: h.delivered[0] }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await started
})

test('runner: a sub Run may only open its pull request against the Epic branch', async () => {
  const sub = {
    subId: 'sub-01', key: '01', ticketId: 'w1|o/r|issue|1', number: 1,
    title: 'Extract the store', body: '', dependsOn: [], state: 'running', attempts: 0,
  }
  const created = []
  const h = await harness({ purpose: 'work', holdTurn: true, forgeExtra: {
    async findPrForBranch() { return [] },
    async createPr(_repo, args) { created.push(args); return { number: 78, url: 'u78' } },
  } })
  await h.repo.epics.put('w1|w1|o/r|issue|215', epicRecord({ subs: [sub] }))
  await h.repo.worktrees.put('w1|agent/issue-1', { worktreeId: 'w1|agent/issue-1', workspaceId: 'w1', path: '/repo/.worktrees/issue-1', branch: 'agent/issue-1', state: 'active' })
  const started = h.runner.execute('run-1')
  while (h.delivered.length === 0) await new Promise(resolve => setTimeout(resolve, 1))
  const sessionId = h.delivered[0]
  await assert.rejects(
    () => h.runner.createPrFromWorker(sessionId, { title: 'feat: add it', body: 'B', base: 'main' }),
    /must target the Epic branch agent\/issue-1, not main/,
  )
  assert.equal(created.length, 0, 'no PR is opened against the wrong base')
  // Without an explicit base the plugin targets the Epic branch itself.
  await h.runner.createPrFromWorker(sessionId, { title: 'feat: add it', body: 'B' })
  assert.equal(created.length, 1)
  assert.equal(created[0].base, 'agent/issue-1')
  h.ctx.emit('session/event', { id: sessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await started
})
