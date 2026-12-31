// Issue #218: a save applies in place. The plugin owns its settings file
// (`store/settings.ts`), so the service reads one live object whose fields a
// save replaces, and the admin path then tells the service what the change
// costs. These tests drive the service the way a save does — write the field,
// then apply — and assert the durable state and the timers follow, with no
// reload and nothing interrupted.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createService } from '../../src/host/core/service.ts'
import { createRuntimeConfig } from '../../src/host/core/runtime-config.ts'
import { createPluginUpdater } from '../../src/host/update.ts'
import { openSettings } from '../../src/host/store/settings.ts'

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
 * A service over a mutable config object: `config` is the object a settings
 * save replaces fields in, so the running service reads the saved value.
 *
 * With `settings` it is a real settings file instead, and the configuration is
 * what `load()` answers — the same value the entry hands `createService`
 * (`src/index.ts:109-120`, `:164-169`), so a `load()` that stopped answering the
 * live object would show up as a save the service never sees.
 */
async function makeService({ live: initial = {}, rows = [], started = false, settings, adapters = new Map() } = {}) {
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
    workspaceRegistry: { create: async path => ({ id: path.endsWith('/w2') ? 'w2' : 'w1' }) },
    agents: { get: () => undefined, list: () => [] },
    workingDirectory: { get: () => undefined, set: async () => {} },
    sessionController: { create: async () => ({ sessionId: 'main-1' }), resolveAgent: async () => ({ agent: {} }) },
    agentPresets: { list: async () => [], mount: async () => {} },
  }
  const config = settings ? settings.load() : { workspaces: rows.filter(row => !row.runtime), ...initial }
  const service = await createService({
    openStore: () => memoryDomain(),
    ctx,
    config,
    log: () => {},
    adapters,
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
    service, ctx, timers, config, settings,
    /**
     * Save fields the way the admin path does: write them into the live config,
     * then tell the service what the change costs.
     */
    async save(patch, kind = 'retune') {
      if (settings === undefined) Object.assign(config, patch)
      else settings.save({ ...structuredClone(settings.live), ...patch })
      await service.applyRuntimeConfig(kind)
    },
    timer(milliseconds) {
      return timers.find(handle => handle.ms === milliseconds)
    },
  }
}

const row = (extra = {}) => ({ workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github', ...extra })

test('a save through the real settings file reaches the running service', async (t) => {
  // The whole point of ADR 0043 decision 7: the service is handed what
  // `settings.load()` answers and keeps that object for its life, so a save has
  // to reach the very same object. A `load()` that answered a detached copy
  // would leave every save in force on disk and absent from the running service.
  const directory = mkdtempSync(join(tmpdir(), 'superagent-live-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'settings.json')
  // readiness is off, so 60000 is the poll timer alone and 15000 means only the save.
  writeFileSync(path, JSON.stringify({ pollIntervalMs: 60000, readinessPollMs: 0, workspaces: [row()], workspacePolicy: {} }))
  const settings = openSettings(path)

  const harness = await makeService({ settings, started: true })
  assert.ok(harness.timer(60000), 'the poll timer runs at the configured interval')

  await harness.save({ pollIntervalMs: 15000 })

  assert.equal(harness.timer(60000), undefined, 'the old interval stopped')
  assert.ok(harness.timer(15000), 'the running service reads the saved interval')
  assert.equal(
    JSON.parse(readFileSync(path, 'utf8')).pollIntervalMs,
    15000,
    'the same value is on disk, so a restart agrees with the process',
  )
})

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
  const runtime = createRuntimeConfig(harness.config)
  assert.equal(runtime.prompts().worker, 'W0')
  harness.config.prompts = { worker: 'W1' }
  assert.equal(runtime.prompts().worker, 'W1', 'no cached snapshot between calls')
})

test('a rebind re-derives the workspace in place, without interrupting a running Run', async () => {
  const harness = await makeService({ rows: [row()] })
  await harness.service.repo.runs.put('run-1', {
    runId: 'run-1', workspaceId: 'w1', ticketId: 'w1|o/r|issue|1', purpose: 'work',
    status: 'running', triggerEventIds: [], sessionId: 's-1', startedAt: 't',
  })

  // A save that changes a binding field: the row is written, then the service is
  // told the change has to rebind the workspace.
  harness.config.workspaces = [row({ repository: 'o/r2', triggerLabels: ['ready'] })]
  await harness.service.applyRuntimeConfig('rebind')

  const binding = harness.service.repo.bindingOf('w1')
  assert.equal(binding.project.repository, 'o/r2', 'the next decision reads the saved binding')
  assert.deepEqual(binding.policy.triggerLabels, ['ready'])
  // A rebind is still an in-place change: nothing is cancelled, no Run is marked.
  const run = harness.service.repo.runOf('run-1')
  assert.equal(run.status, 'running')
  assert.equal(run.interruptedBy, undefined)
})

/** An adapter that records every start and stop, keyed by bot id. */
function recordingAdapter(platform = 'dingtalk') {
  const calls = []
  const serving = new Map()
  return {
    platform,
    calls,
    start(bot, onInbound) {
      // Same contract as the real adapters: a bot it already serves is left alone.
      if (serving.has(bot.botId)) return
      calls.push(['start', bot.botId, bot.clientId, bot.clientSecret])
      serving.set(bot.botId, bot)
    },
    stop(botId) {
      if (!serving.has(botId)) return
      calls.push(['stop', botId])
      serving.delete(botId)
    },
    send() { return Promise.resolve({ via: 'sessionWebhook' }) },
    status(botId) { return serving.has(botId) ? 'running' : 'stopped' },
    onInbound: undefined,
  }
}

const botRow = (bot = {}, extra = {}) => row({ bot: { botId: 'b1', platform: 'dingtalk', clientId: 'id-1', clientSecret: 's-1', enabled: true, ...bot }, ...extra })

test('disabling a bot stops its connection, and enabling it again starts a new one', async () => {
  const adapter = recordingAdapter()
  const harness = await makeService({ rows: [botRow()], started: true, adapters: new Map([['dingtalk', adapter]]) })
  assert.deepEqual(adapter.calls, [['start', 'b1', 'id-1', 's-1']], 'the enabled bot is connected at start')

  // Turning the bot off in the page is a save: the connection must go, not just
  // the record's flag, or the old client keeps receiving and sending.
  harness.config.workspaces = [botRow({ enabled: false })]
  await harness.service.applyRuntimeConfig('rebind')
  assert.deepEqual(adapter.calls.slice(1), [['stop', 'b1']], 'the disabled bot was stopped')
  assert.equal(adapter.status('b1'), 'stopped')
  assert.equal(harness.service.repo.botOf('b1').enabled, false)

  harness.config.workspaces = [botRow()]
  await harness.service.applyRuntimeConfig('rebind')
  assert.deepEqual(adapter.calls.slice(2), [['start', 'b1', 'id-1', 's-1']], 'the re-enabled bot connects again')
  assert.equal(adapter.status('b1'), 'running')
})

test('rotating a bot credential reconnects with the new one', async () => {
  const adapter = recordingAdapter()
  const harness = await makeService({ rows: [botRow()], started: true, adapters: new Map([['dingtalk', adapter]]) })
  assert.deepEqual(adapter.calls, [['start', 'b1', 'id-1', 's-1']])

  // The adapters ignore a start for a bot id they already serve, so a rotated
  // secret has to stop the old connection first or it never reaches the wire.
  harness.config.workspaces = [botRow({ clientSecret: 's-2' })]
  await harness.service.applyRuntimeConfig('rebind')
  assert.deepEqual(adapter.calls.slice(1), [['stop', 'b1'], ['start', 'b1', 'id-1', 's-2']])
  assert.equal(adapter.status('b1'), 'running')
  assert.equal(harness.service.repo.botOf('b1').clientSecret, 's-2')
})

test('a save that leaves a bot untouched does not reconnect it', async () => {
  const adapter = recordingAdapter()
  const harness = await makeService({
    rows: [botRow()],
    started: true,
    adapters: new Map([['dingtalk', adapter]]),
  })
  assert.equal(adapter.calls.length, 1)

  // Changing a workspace binding is a rebind, but the bot itself did not move:
  // its connection must survive, or every unrelated save would drop and re-open
  // the bot's socket.
  harness.config.workspaces = [row({
    repository: 'o/r2',
    bot: { botId: 'b1', platform: 'dingtalk', clientId: 'id-1', clientSecret: 's-1', enabled: true },
  })]
  await harness.service.applyRuntimeConfig('rebind')
  assert.deepEqual(adapter.calls, [['start', 'b1', 'id-1', 's-1']], 'the connection was left alone')
})

test('a plain object config is all the service needs', async () => {
  const ctx = {
    get: () => undefined,
    on: () => () => {},
    logger: { info() {} },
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
  const service = await createService({
    openStore: () => memoryDomain(),
    ctx, config, log: () => {}, adapters: new Map(),
  })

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
