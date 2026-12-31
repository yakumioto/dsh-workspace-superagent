// Issue #218: a save that changes only volatile config fields is committed in
// place by DSH's Loader, so the plugin must read the live value instead of the
// one it started with. These tests drive the service exactly the way the Loader
// does — with `{ get() }` references it can flip in place — and assert the durable
// state and the timers follow, without a reload.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createService } from '../../src/host/core/service.ts'
import { createRuntimeConfig } from '../../src/host/core/runtime-config.ts'
import { createPluginUpdater } from '../../src/host/update.ts'

const WRITE = Symbol.for('cosmokit.volatile.write')

/** A volatile field as the Loader hands it over: a stable reference it writes to. */
function volatileRef(read) {
  return { get: read, [WRITE]: () => {} }
}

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

/**
 * A service over a mutable config: `live` holds the current value of every
 * volatile field, and `save()` writes a new one the way the Loader does — in
 * place, without touching any other field.
 */
async function makeService({ live: initial = {}, rows = [], started = false } = {}) {
  const live = { ...initial }
  const listeners = new Map()
  const timers = []
  const ctx = {
    get: () => undefined,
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
    storageDomain: { open: async () => memoryDomain() },
    workspaceRegistry: { create: async path => ({ id: path.endsWith('/w2') ? 'w2' : 'w1' }) },
    agents: { get: () => undefined, list: () => [] },
    workingDirectory: { get: () => undefined, set: async () => {} },
    sessionController: { create: async () => ({ sessionId: 'main-1' }), resolveAgent: async () => ({ agent: {} }) },
    agentPresets: { list: async () => [], mount: async () => {} },
  }
  // Every root field the plugin reads live is a reference; the workspace rows
  // are a plain array because they are binding fields.
  const config = { workspaces: rows.filter(row => !row.runtime) }
  for (const key of ['pollIntervalMs', 'readinessPollMs', 'autoArchiveSessions', 'updateRegistry', 'prompts']) {
    config[key] = volatileRef(() => live[key])
  }
  config.workspacePolicy = volatileRef(() => live.workspacePolicy ?? {})
  const service = await createService({
    ctx,
    config,
    log: () => {},
    adapters: new Map(),
    setIntervalFn: (fn, ms) => {
      const handle = { fn, ms, unref() {} }
      timers.push(handle)
      return handle
    },
    clearIntervalFn: (handle) => {
      const index = timers.indexOf(handle)
      if (index !== -1) timers.splice(index, 1)
    },
  })
  await service.syncBindings()
  if (started) await service.start()
  return {
    service, ctx, timers, live,
    /** Save a volatile field in place, then hand the service the Loader event. */
    async save(patch) {
      Object.assign(live, patch)
      ctx.emit('loader/volatile-update', patch)
      // The listener applies asynchronously; settle it before asserting.
      await service.applyRuntimeConfig()
    },
    timer(milliseconds) {
      return timers.find(handle => handle.ms === milliseconds)
    },
  }
}

const row = (extra = {}) => ({ workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github', ...extra })

test('a saved workspace policy changes the binding policy in place and keeps its identity', async () => {
  const harness = await makeService({
    rows: [row({ maxConcurrency: 4 })],
    live: { workspacePolicy: { '/tmp/w1': { retryLimit: 9 } } },
  })
  const before = harness.service.repo.bindingOf('w1')
  assert.equal(before.policy.retryLimit, 9)
  assert.equal(before.policy.maxConcurrency, 4, 'an unconfigured runtime field keeps the value the row still carries')

  await harness.save({ workspacePolicy: { '/tmp/w1': { retryLimit: 2, maxConcurrency: 7 } } })

  const after = harness.service.repo.bindingOf('w1')
  assert.equal(after.policy.retryLimit, 2)
  assert.equal(after.policy.maxConcurrency, 7)
  assert.equal(after.createdAt, before.createdAt, 'a retune does not rebind the workspace')
  assert.equal(after.enabled, true)
  assert.deepEqual(after.project, before.project)
  // The other required fields are still present: the stored shape is unchanged.
  assert.equal(after.policy.agentPreset, 'standard')
  assert.equal(after.policy.sessionTimeoutMs, 24 * 60 * 60 * 1000)
})

test('a policy entry that stops overriding a field falls back again instead of keeping a stale value', async () => {
  const harness = await makeService({
    rows: [row({ maxConcurrency: 5 })],
    live: { workspacePolicy: { '/tmp/w1': { maxConcurrency: 8, release: false } } },
  })
  assert.equal(harness.service.repo.bindingOf('w1').policy.maxConcurrency, 8)
  assert.equal(harness.service.repo.bindingOf('w1').policy.release, false)

  await harness.save({ workspacePolicy: {} })

  const policy = harness.service.repo.bindingOf('w1').policy
  assert.equal(policy.maxConcurrency, 5, 'the row value applies again')
  assert.equal(policy.release, undefined, 'an absent flag means its default, never a stale override')
})

test('the live prompts replace the configured ones on the next prompt build', async () => {
  const harness = await makeService({
    rows: [row()],
    live: { prompts: { worker: 'W0' } },
  })
  const runtime = createRuntimeConfig({ prompts: volatileRef(() => harness.live.prompts) })
  assert.equal(runtime.prompts().worker, 'W0')
  harness.live.prompts = { worker: 'W1' }
  assert.equal(runtime.prompts().worker, 'W1', 'no cached snapshot between calls')
})

test('the volatile listener applies the same update a direct call does', async () => {
  const harness = await makeService({
    rows: [row()],
    live: { workspacePolicy: {} },
  })
  assert.equal(harness.service.repo.bindingOf('w1').policy.maxConcurrency, 2)

  // A save the Loader commits in place, without calling applyRuntimeConfig.
  harness.live.workspacePolicy = { '/tmp/w1': { maxConcurrency: 6 } }
  harness.ctx.emit('loader/volatile-update', {})
  await waitFor(() => harness.service.repo.bindingOf('w1').policy.maxConcurrency === 6)
  assert.equal(harness.service.repo.bindingOf('w1').policy.maxConcurrency, 6)
})

test('a plain object config keeps working: no references, nothing to listen to', async () => {
  const ctx = {
    get: () => undefined,
    on: () => () => {},
    logger: { info() {} },
    storageDomain: { open: async () => memoryDomain() },
    workspaceRegistry: { create: async () => ({ id: 'w1' }) },
    agents: { get: () => undefined, list: () => [] },
    workingDirectory: { get: () => undefined, set: async () => {} },
    sessionController: { create: async () => ({ sessionId: 'main-1' }), resolveAgent: async () => ({ agent: {} }) },
    agentPresets: { list: async () => [], mount: async () => {} },
  }
  const config = {
    pollIntervalMs: 0, readinessPollMs: 0, prompts: { worker: 'W' },
    workspacePolicy: { '/tmp/w1': { retryLimit: 6 } },
    workspaces: [row()],
  }
  const service = await createService({ ctx, config, log: () => {}, adapters: new Map() })
  await service.syncBindings()
  const binding = service.repo.bindingOf('w1')
  assert.equal(binding.policy.retryLimit, 6)
  assert.equal(binding.policy.maxConcurrency, 2)
  await service.applyRuntimeConfig()
  assert.equal(service.repo.bindingOf('w1').policy.retryLimit, 6)
})

test('a live save reschedules the poll timers instead of waiting for the old interval', async () => {
  const harness = await makeService({
    rows: [row()],
    live: { pollIntervalMs: 60000, readinessPollMs: 0 },
    started: true,
  })
  assert.ok(harness.timer(60000), 'the poll timer runs at the configured interval')
  // The fixed-rate retry timer is not config-driven and survives a reschedule.
  const retry = harness.timer(15000)
  assert.ok(retry, 'the fixed retry timer runs')

  await harness.save({ pollIntervalMs: 5000 })
  assert.equal(harness.timer(60000), undefined, 'the old poll timer is gone')
  assert.ok(harness.timer(5000), 'the new interval is in force immediately')
  assert.equal(harness.timer(15000), retry, 'the same retry timer is still there, untouched')

  // 0 still disables polling entirely.
  await harness.save({ pollIntervalMs: 0 })
  assert.equal(harness.timer(5000), undefined)
})

test('a live save moves the readiness and reclaim timers with readinessPollMs', async () => {
  const harness = await makeService({
    rows: [row()],
    live: { pollIntervalMs: 60000, readinessPollMs: 30000 },
    started: true,
  })
  assert.ok(harness.timer(30000), 'readiness and reclaim both run at readinessPollMs')
  assert.ok(harness.timer(60000), 'the poll timer runs at pollIntervalMs')

  await harness.save({ readinessPollMs: 10000 })
  assert.equal(harness.timer(30000), undefined, 'the old readiness timer is gone')
  const readiness = harness.timers.filter(handle => handle.ms === 10000)
  assert.equal(readiness.length, 2, 'both the readiness and the reclaim timer follow the new interval')

  // 0 turns readiness off; the reclaim timer then follows the poll interval.
  await harness.save({ readinessPollMs: 0 })
  assert.equal(harness.timers.filter(handle => handle.ms === 10000).length, 0)
  assert.equal(harness.timers.filter(handle => handle.ms === 60000).length, 2, 'poll and reclaim timers share the poll interval')
})

test('a live save starts and stops the session archive timer', async () => {
  const harness = await makeService({
    rows: [row()],
    live: { pollIntervalMs: 0, readinessPollMs: 0, autoArchiveSessions: false },
    started: true,
  })
  const archiveMs = 60 * 60 * 1000
  assert.equal(harness.timer(archiveMs), undefined)

  await harness.save({ autoArchiveSessions: true })
  assert.ok(harness.timer(archiveMs), 'turning the option on starts the hourly timer')

  await harness.save({ autoArchiveSessions: false })
  assert.equal(harness.timer(archiveMs), undefined, 'turning it off clears it')
})

test('a live save never interrupts a Run: the binding record is rewritten, not reloaded', async () => {
  const harness = await makeService({ rows: [row()], live: { workspacePolicy: {} } })
  await harness.service.repo.runs.put('run-1', {
    runId: 'run-1', workspaceId: 'w1', ticketId: 'w1|o/r|issue|1', purpose: 'work',
    status: 'running', triggerEventIds: [], sessionId: 's-1', startedAt: 't',
  })
  await harness.save({ workspacePolicy: { '/tmp/w1': { maxConcurrency: 3 } } })

  const run = harness.service.repo.runOf('run-1')
  assert.equal(run.status, 'running', 'the in-flight Run is untouched')
  assert.equal(run.interruptedBy, undefined)
  assert.equal(harness.service.repo.bindingOf('w1').policy.maxConcurrency, 3)
})

test('raising maxConcurrency starts a queued Run at once, without waiting for another event', async () => {
  const harness = await makeService({
    rows: [row()],
    live: { pollIntervalMs: 0, readinessPollMs: 0, workspacePolicy: { '/tmp/w1': { maxConcurrency: 1 } } },
    started: true,
  })
  const ticket = {
    ticketId: 'w1|o/r|issue|21', workspaceId: 'w1', objectType: 'issue', number: 21, repository: 'o/r',
    state: 'tracking', externalState: 'open', labels: [], links: [], createdAt: 't', updatedAt: 't',
  }
  await harness.service.repo.tickets.put(ticket.ticketId, ticket)
  await harness.service.repo.runs.put('run-running', {
    runId: 'run-running', workspaceId: 'w1', ticketId: ticket.ticketId, triggerEventIds: [], sessionId: 's-1',
    branch: 'agent/issue-21', status: 'running', startedAt: 't0',
  })
  await harness.service.repo.runs.put('run-queued', {
    runId: 'run-queued', workspaceId: 'w1', ticketId: 'w1|o/r|issue|22', triggerEventIds: [], sessionId: '',
    branch: 'agent/issue-22', status: 'queued', startedAt: 't1',
  })
  const executed = []
  harness.service.runner.execute = async (runId) => {
    executed.push(runId)
    await harness.service.repo.runs.put(runId, { ...harness.service.repo.runOf(runId), status: 'succeeded', endedAt: 't' })
    return 'succeeded'
  }
  // The single slot is taken, so a pump has nothing to start.
  harness.service.pump('w1')
  assert.deepEqual(executed, [])

  await harness.save({ workspacePolicy: { '/tmp/w1': { maxConcurrency: 2 } } })
  assert.ok(await waitFor(() => executed.includes('run-queued')), 'the freed slot starts the queued Run')
})

test('the self-updater resolves the registry at each metadata read', async () => {
  const urls = []
  let registry = 'https://registry.one.example'
  const updater = createPluginUpdater({
    name: 'pkg',
    source: '^1.0.0',
    profileDir: '/tmp/profile',
    run: async () => ({ code: 1, stdout: '', stderr: '' }),
    readLock: () => "importers:\n  .:\n    dependencies:\n      pkg:\n        specifier: ^1.0.0\n        version: 1.0.0\n",
    readInstalled: () => JSON.stringify({ version: '1.0.0' }),
    registry: () => registry,
    fetchImpl: async (url) => {
      urls.push(String(url))
      return { ok: true, status: 200, text: async () => JSON.stringify({ 'dist-tags': { latest: '1.1.0' } }) }
    },
  })
  await updater.check()
  assert.equal(urls[0], 'https://registry.one.example/pkg')

  registry = 'https://registry.two.example/'
  await updater.check()
  assert.equal(urls[1], 'https://registry.two.example/pkg', 'the trailing slash is trimmed and the new base is used')
})

async function waitFor(predicate, timeoutMs = 1000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  return false
}
