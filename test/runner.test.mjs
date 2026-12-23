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
  purpose = 'work', proxy, workerTimeoutMs, sessionTimeoutMs, cancelGraceMs,
  holdTurn = false, cancelEmits = false, disposeOnDeliver = false, baseSync = null,
} = {}) {
  const repo = createRepo(memoryDomain())
  const bound = {
    ...binding,
    policy: {
      ...binding.policy,
      ...(proxy === undefined ? {} : { proxy }),
      ...(workerTimeoutMs === undefined ? {} : { workerTimeoutMs }),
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
        source: { kind: 'external', actor: 'eve' }, headSha: 'sha-1', headRef: 'feature/x',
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
    ...(review ? { reviewedHead: 'sha-1' } : release ? { branch: 'release/v0.15.0', releaseId: releaseRecord.releaseId } : { branch: 'agent/issue-1' }),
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
    ensureReview: async () => ({ worktreeId: 'w1|pr-5@sha-1', path: '/repo/.worktrees/pr-5', baseCommit: 'sha-1' }),
    retain: async () => {},
  }
  let log = () => {}
  let runner
  const delivered = []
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
      void runner.receiveReport(String(agent.id), { status: 'succeeded', summary: 'done' })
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
  runner = createRunner({
    ctx, repo, host, worktrees, run: (argv, options) => runCommand(argv, options),
    log: (message) => log(message),
    finishRun: async (_runId, outcome) => { events.push(`finish:${outcome.status}`) },
    sessions, launcher,
    sessionTimeoutMs: () => sessionTimeoutMs ?? null,
  })
  return {
    runner, repo, run, ticket, sessions, sessionEntries, registered, released, events, runCalls, delivered, deliveredPrompts, appended, presetCalls,
    cancelCauses, turnEnds,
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

test('runner: a worker Session is registered with the worker trigger and its Run', async () => {
  const h = await harness({ purpose: 'work' })
  await h.runner.execute(h.run.runId)
  assert.equal(h.sessionEntries.length, 1)
  assert.equal(h.sessionEntries[0].trigger, 'worker')
  assert.equal(h.sessionEntries[0].run.runId, 'run-1')
  assert.equal(h.sessions.get(h.sessionEntries[0].agent.id), null)
})

test('runner: a review Session is registered with the review trigger and its Run', async () => {
  const h = await harness({ purpose: 'review' })
  await h.runner.execute(h.run.runId)
  assert.equal(h.sessionEntries.length, 1)
  assert.equal(h.sessionEntries[0].trigger, 'review')
  assert.equal(h.sessionEntries[0].run.runId, 'run-1')
})

test('runner: a timed-out worker Session is cancelled and disposed', async () => {
  const h = await harness({ purpose: 'work', workerTimeoutMs: 20, holdTurn: true, cancelEmits: true })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'cancelled')
  assert.ok(h.events.includes('dispose'))
  assert.equal(h.sessions.size, 0)
  assert.deepEqual(h.cancelCauses, [{ kind: 'user' }])
})

test('runner: sessionTimeoutMs is the fallback timeout when workerTimeoutMs is unset', async () => {
  const h = await harness({ purpose: 'work', sessionTimeoutMs: 20, holdTurn: true, cancelEmits: true })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'cancelled')
  assert.ok(h.events.includes('dispose'))
})

test('runner: a timed-out Session that never ends is disposed after the cancel grace', async () => {
  const h = await harness({ purpose: 'work', workerTimeoutMs: 20, holdTurn: true, cancelGraceMs: 20 })
  const status = await h.runner.execute(h.run.runId)
  assert.equal(status, 'cancelled')
  assert.ok(h.events.includes('dispose'))
  assert.deepEqual(h.cancelCauses, [{ kind: 'user' }])
})

test('runner: a timed-out Session cancels with a DSH-legal cause and its evidence never records kind timeout', async () => {
  const h = await harness({ purpose: 'work', workerTimeoutMs: 20, holdTurn: true, cancelEmits: true })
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
    sessionId: 's-timeout', binding: { workspaceId: 'w1' }, trigger: 'worker',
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
