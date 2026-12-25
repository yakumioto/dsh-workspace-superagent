import test from 'node:test'
import assert from 'node:assert/strict'
import { createRunner } from '../lib/core/runner.js'
import { createSessionRegistry } from '../lib/core/session-registry.js'
import { createSessionLauncher } from '../lib/core/session-lifecycle.js'
import { createRepo } from '../lib/store/repo.js'
import { shortHash } from '../lib/util/ids.js'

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
  report = { status: 'succeeded', summary: 'done' }, reviewHead = 'sha-1',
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
  const releaseRecord = release
    ? {
      releaseId: 'release:w1:o/r:pr:1', workspaceId: 'w1', repository: 'o/r', state: 'version_pr',
      version: '0.15.0', tag: 'v0.15.0', items: [], createdAt: 't', updatedAt: 't',
    }
    : null
  if (releaseRecord) await repo.releases.put(releaseRecord.releaseId, releaseRecord)
  const ticket = release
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
  const run = {
    runId: 'run-1', workspaceId: 'w1',
    ticketId: release ? `release:${releaseRecord.releaseId}` : ticket.ticketId,
    triggerEventIds: [],
    sessionId: '', status: 'queued', purpose, startedAt: 't',
    ...(review ? { reviewedHead: reviewHead } : release ? { branch: 'release/v0.15.0', releaseId: releaseRecord.releaseId } : { branch: 'agent/issue-1' }),
  }
  await repo.runs.put(run.runId, run)

  const events = []
  const turnEnds = []
  const listeners = new Map()
  const registered = []
  const released = []
  const presetCalls = []
  const appended = []
  const drains = []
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
      if (name === 'permissionPresets') {
        return { set: (session, preset) => { presetCalls.push({ session, preset }) } }
      }
      if (name === 'subagents') {
        return {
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
  const worktrees = {
    ensure: async () => ({
      worktreeId: 'w1|agent/issue-1', path: '/repo/.worktrees/issue-1',
      baseCommit: baseSync?.commit ?? 'base-1',
      ...(baseSync ? { baseSync } : {}),
    }),
    ensureReview: async (_binding, _ticket, headSha) => ({ worktreeId: `w1|pr-5@${headSha}`, path: '/repo/.worktrees/pr-5', baseCommit: headSha }),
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
  const memberCalls = []
  const host = {
    async createOwnedSession({ sessionId, title, setup }) {
      workerTitles.push({ sessionId, title })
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
    deliver(agent, message) {
      delivered.push(String(agent.id))
      deliveredPrompts.push(String(message ?? ''))
      sessionEntries.push(sessions.get(String(agent.id)))
      void runner.receiveReport(String(agent.id), reportToSend)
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
  const comments = []
  let commentFails = false
  const forge = {
    async comment(repository, number, body, options) {
      if (commentFails) throw new Error('platform refused the comment')
      const posted = { id: 100 + comments.length, url: `https://forge.example/o/r/pull/${number}#c${100 + comments.length}` }
      comments.push({ repository, number, body, ...(options ?? {}) })
      return posted
    },
  }
  runner = createRunner({
    ctx, repo, host, worktrees, forge, run: (argv, options) => runCommand(argv, options),
    log: (message) => log(message),
    finishRun: async (_runId, outcome) => { events.push(`finish:${outcome.status}`) },
    sessions, launcher,
  })
  return {
    runner, repo, run, ticket, sessions, sessionEntries, host, ctx, registered, released, events, runCalls, delivered, deliveredPrompts, appended, presetCalls,
    cancelCauses, turnEnds, comments, forge,
    setCommentFails(next) { commentFails = next },
    setReport(next) { reportToSend = next },
    workerTitles, memberCalls, drains,
    restricted: () => restricted,
    setRunCommand(next) { runCommand = next },
    setLog(next) { log = next },
    throwOnRegister() {
      sandboxPolicy.registerWritableRoot = () => { throw new Error('registration refused') }
    },
  }
}

test('runner: a release version sync Run uses a synthetic release Ticket and the release prompt', async () => {
  const h = await harness({ purpose: 'release' })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'succeeded')
  const prompt = h.deliveredPrompts[0]
  assert.match(prompt, /Release version sync/)
  assert.match(prompt, /release window release:w1:o\/r:pr:1/)
  assert.match(prompt, /target version 0\.15\.0 \(tag v0\.15\.0\)/)
  assert.match(prompt, /package\.json/)
  assert.match(prompt, /release\/v0\.15\.0/)
  assert.equal(h.workerTitles[0].title, `版本 · v0.15.0 · 版本同步 · ${shortHash('run-1', 4)}`)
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
  for (const kind of ['pr_conflict_detected', 'pr_check_failed', 'pr_review_submitted', 'issue_commented', 'pr_base_sync', 'pr_version_missing']) {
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
