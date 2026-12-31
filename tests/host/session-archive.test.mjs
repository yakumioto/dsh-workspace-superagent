import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createSessionArchive, SESSION_ARCHIVE_IDLE_MS, SESSION_ARCHIVE_INTERVAL_MS,
} from '../../src/host/core/session-archive.ts'

const HOUR = 60 * 60 * 1000

function makeHarness({
  config = { autoArchiveSessions: true },
  now = () => Date.parse('2026-12-23T00:00:00.000Z'),
  hostTimes = {},
  active = new Set(),
  archiveErrors = {},
  enabled,
} = {}) {
  const records = new Map()
  const archived = []
  const archiveCalls = []
  const hostSessions = new Map()
  const timers = []
  let unrefCalled = 0
  let cleared = 0
  const workspaceRegistry = {
    get archivedSessionIds() { return archived },
    async archiveSession(sessionId) {
      const error = archiveErrors[sessionId]
      if (error) throw error
      archiveCalls.push(sessionId)
      if (!archived.includes(sessionId)) archived.push(sessionId)
    },
  }
  const ctx = {
    get(name) {
      if (name === 'workspaceRegistry') return workspaceRegistry
      if (name === 'sessionQuery') {
        return {
          async readSession(sessionId) {
            const time = hostTimes[sessionId]
            if (time === undefined) throw new Error('session not found')
            return { session: { createdAt: hostSessions.get(sessionId)?.createdAt ?? 0 }, events: [{ time }] }
          },
        }
      }
      if (name === 'agents') return { get: id => (active.has(id) ? { status: 'running' } : undefined) }
      return undefined
    },
  }
  const tickets = new Map()
  const runs = new Map()
  const imConversations = new Map()
  const repo = {
    tickets, runs, imConversations, runOf: id => runs.get(id),
    allImConversations: () => [...imConversations.values()],
    managedSessions: {
      get: sessionId => records.get(sessionId),
      put: async (sessionId, value) => { records.set(sessionId, value) },
      delete: async (sessionId) => records.delete(sessionId),
    },
    allManagedSessions: () => [...records.values()],
  }
  const archive = createSessionArchive({
    ctx, repo, config, now, log: () => {},
    ...(enabled ? { enabled } : {}),
    setIntervalFn: (fn, ms) => {
      const handle = { fn, ms, unref() { unrefCalled += 1 } }
      timers.push(handle)
      return handle
    },
    clearIntervalFn: (handle) => {
      cleared += 1
      const index = timers.indexOf(handle)
      if (index !== -1) timers.splice(index, 1)
    },
  })
  return {
    archive, records, archived, archiveCalls, hostSessions, hostTimes, timers, tickets, runs, imConversations,
    unrefs: () => unrefCalled, clears: () => cleared,
  }
}

const at = ms => new Date(ms).toISOString()

test('automatic archiving is off by default: no timer and no archive calls', async () => {
  let current = Date.parse('2026-12-23T00:00:00.000Z')
  const harness = makeHarness({ config: {}, now: () => current })
  await harness.archive.record({ sessionId: 's-old', workspaceId: 'w1' })
  current += 48 * HOUR

  assert.deepEqual(await harness.archive.tick(), [])
  assert.deepEqual(harness.archiveCalls, [])
  assert.equal(harness.archive.schedule(), false)
  assert.equal(harness.timers.length, 0)
})

test('enabled archiving archives plugin Sessions idle for more than 24 hours and leaves recent ones alone', async () => {
  let current = Date.parse('2026-12-23T00:00:00.000Z')
  const harness = makeHarness({ now: () => current })
  for (const sessionId of ['s-im', 's-worker', 's-review']) {
    harness.hostSessions.set(sessionId, { createdAt: current })
    await harness.archive.record({ sessionId, workspaceId: 'w1' })
  }
  current += 2 * HOUR
  harness.hostSessions.set('s-new', { createdAt: current })
  await harness.archive.record({ sessionId: 's-new', workspaceId: 'w1' })

  // 25 hours after the old Sessions and 23 hours after the recent one.
  current += 23 * HOUR
  const archived = await harness.archive.tick()

  assert.deepEqual(archived, ['s-im', 's-worker', 's-review'])
  assert.deepEqual(harness.archiveCalls, ['s-im', 's-worker', 's-review'])
  assert.deepEqual(harness.archived, ['s-im', 's-worker', 's-review'])
  assert.equal(harness.records.get('s-new').archivedAt, undefined)
  // Archiving only writes the host archive marker; the Session itself remains.
  for (const sessionId of ['s-im', 's-worker', 's-review']) {
    assert.ok(harness.hostSessions.has(sessionId))
    assert.ok(harness.records.has(sessionId))
    assert.ok(harness.records.get(sessionId).archivedAt)
  }
})

test('last activity decides the age, and the host Session log is authoritative when present', async () => {
  let current = Date.parse('2026-12-23T00:00:00.000Z')
  const harness = makeHarness({ now: () => current, hostTimes: {} })

  // Plugin-recorded activity: created 30 hours ago, last active 20 hours ago.
  await harness.archive.record({ sessionId: 's-touched', workspaceId: 'w1' })
  current += 10 * HOUR
  await harness.archive.touch('s-touched')
  current += 20 * HOUR
  // The host log has no entry, so the plugin record decides.
  assert.deepEqual(await harness.archive.tick(), [])

  // The host log reports recent activity for a 25-hour-old plugin record.
  const hostRecent = current - 2 * HOUR
  await harness.archive.record({ sessionId: 's-host-recent', workspaceId: 'w1' })
  harness.records.set('s-host-recent', {
    ...harness.records.get('s-host-recent'),
    createdAt: at(current - 25 * HOUR),
    lastActivityAt: at(current - 25 * HOUR),
  })
  harness.hostSessions.set('s-host-recent', { createdAt: current - 25 * HOUR })
  harness.hostTimes['s-host-recent'] = hostRecent
  assert.deepEqual(await harness.archive.tick(), [])

  // The host log is old too, so the Session is archived.
  harness.hostTimes['s-host-recent'] = current - 25 * HOUR
  assert.deepEqual(await harness.archive.tick(), ['s-host-recent'])

  // The plugin record is recent but the host log says otherwise: the host wins.
  await harness.archive.record({ sessionId: 's-host-old', workspaceId: 'w1' })
  harness.hostSessions.set('s-host-old', { createdAt: current - 25 * HOUR })
  harness.hostTimes['s-host-old'] = current - 25 * HOUR
  assert.deepEqual(await harness.archive.tick(), ['s-host-old'])
})

test('active Sessions and host-rejected archive attempts are skipped', async () => {
  let current = Date.parse('2026-12-23T00:00:00.000Z')
  const active = new Set(['s-active'])
  const busy = Object.assign(new Error('active'), { name: 'WorkspaceActiveSessionError' })
  const missing = Object.assign(new Error('missing'), { name: 'WorkspaceUnknownSessionError' })
  const harness = makeHarness({ now: () => current, active, archiveErrors: { 's-busy': busy, 's-missing': missing } })
  await harness.archive.record({ sessionId: 's-active', workspaceId: 'w1' })
  await harness.archive.record({ sessionId: 's-busy', workspaceId: 'w1' })
  await harness.archive.record({ sessionId: 's-missing', workspaceId: 'w1' })
  current += 25 * HOUR

  assert.deepEqual(await harness.archive.tick(), [])
  assert.deepEqual(harness.archiveCalls, [])
  assert.equal(harness.records.get('s-active').archivedAt, undefined)
  assert.equal(harness.records.get('s-busy').archivedAt, undefined)
  assert.equal(harness.records.has('s-missing'), false)
})

test('only plugin-managed Sessions are archived; human Sessions are untouched', async () => {
  let current = Date.parse('2026-12-23T00:00:00.000Z')
  const harness = makeHarness({ now: () => current })
  harness.hostSessions.set('human-session', { createdAt: current })
  await harness.archive.record({ sessionId: 'plugin-session', workspaceId: 'w1' })
  current += 25 * HOUR

  assert.deepEqual(await harness.archive.tick(), ['plugin-session'])
  assert.deepEqual(harness.archiveCalls, ['plugin-session'])
  assert.equal(harness.archived.includes('human-session'), false)
  assert.equal(harness.records.has('human-session'), false)
})

test('the check runs once an hour through an unref timer and stops with the plugin', async () => {
  let current = Date.parse('2026-12-23T00:00:00.000Z')
  const harness = makeHarness({ now: () => current })
  await harness.archive.record({ sessionId: 's-old', workspaceId: 'w1' })
  current += 25 * HOUR

  assert.equal(harness.archive.schedule(), true)
  assert.equal(harness.archive.schedule(), false, 'a second schedule keeps the existing timer')
  assert.equal(harness.timers.length, 1)
  assert.equal(harness.timers[0].ms, SESSION_ARCHIVE_INTERVAL_MS)
  assert.equal(SESSION_ARCHIVE_INTERVAL_MS, HOUR)
  assert.equal(SESSION_ARCHIVE_IDLE_MS, 24 * HOUR)
  assert.equal(harness.unrefs(), 1)

  harness.timers[0].fn()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(harness.archiveCalls, ['s-old'])

  harness.archive.stop()
  assert.equal(harness.clears(), 1)
  assert.equal(harness.timers.length, 0)
  harness.archive.stop()
  assert.equal(harness.clears(), 1)
})

test('an archived Session that the user unarchives is not archived again', async () => {
  let current = Date.parse('2026-12-23T00:00:00.000Z')
  const harness = makeHarness({ now: () => current })
  await harness.archive.record({ sessionId: 's-old', workspaceId: 'w1' })
  current += 25 * HOUR
  assert.deepEqual(await harness.archive.tick(), ['s-old'])

  harness.archived.splice(harness.archived.indexOf('s-old'), 1)
  assert.deepEqual(await harness.archive.tick(), [])
  assert.deepEqual(harness.archiveCalls, ['s-old'])
  assert.equal(harness.archived.includes('s-old'), false)
})

test('an open internal PR protects its current development Session until merge', async () => {
  let now = Date.parse('2026-12-23T00:00:00.000Z')
  const h = makeHarness({ now: () => now })
  const work = { workspaceId: 'w', branch: 'feature', worktreeId: 'w|feature' }
  const origin = { ...work, runId: 'r', ticketId: 'issue', purpose: 'work', startedAt: '1', endedAt: '2', sessionId: 'original' }
  const pr = { ...work, ticketId: 'pr', repository: 'o/r', objectType: 'pr', source: { kind: 'run', runId: 'r' }, externalState: 'open' }
  h.tickets.set('issue', { ticketId: 'issue', workspaceId: 'w', repository: 'o/r', objectType: 'issue' })
  h.tickets.set('pr', pr)
  h.runs.set('r', origin)
  await h.archive.record({ sessionId: 'original' })
  now += 25 * HOUR
  assert.deepEqual(await h.archive.tick(), [])
  await h.archive.record({ sessionId: 'replacement' })
  h.runs.set('next', { ...origin, runId: 'next', ticketId: 'pr', continuationOf: 'r', sessionId: 'replacement',
    startedAt: '3', endedAt: '4', evidence: { turnEnd: 'completed' } })
  now += 25 * HOUR
  assert.deepEqual(await h.archive.tick(), ['original'])
  pr.externalState = 'merged'
  assert.deepEqual(await h.archive.tick(), ['replacement'])
})

test('an IM conversation Session is protected until its binding is replaced', async () => {
  let now = Date.parse('2026-12-23T00:00:00.000Z')
  const h = makeHarness({ now: () => now })
  await h.archive.record({ sessionId: 'im-session' })
  h.imConversations.set('w1|dingtalk|b1|dm|c1', { conversationKey: 'w1|dingtalk|b1|dm|c1', sessionId: 'im-session' })
  now += 25 * HOUR
  assert.deepEqual(await h.archive.tick(), [])

  // /new replaced the binding, so the old Session is idle again and archived.
  h.imConversations.set('w1|dingtalk|b1|dm|c1', { conversationKey: 'w1|dingtalk|b1|dm|c1', sessionId: 'new-session' })
  assert.deepEqual(await h.archive.tick(), ['im-session'])
  await h.archive.record({ sessionId: 'new-session' })
  now += 25 * HOUR
  assert.deepEqual(await h.archive.tick(), [])
})

test('the switch is read live: sync() starts the timer when it turns on and stops it when it turns off', async () => {
  // A service can flip the option in place (a volatile-only save, issue #218),
  // so the archive must follow the current value instead of the one it saw when
  // it was constructed.
  let enabled = false
  const harness = makeHarness({ enabled: () => enabled })

  assert.equal(harness.archive.sync(), false)
  assert.equal(harness.timers.length, 0)

  enabled = true
  assert.equal(harness.archive.sync(), true)
  assert.equal(harness.timers.length, 1)
  assert.equal(harness.archive.sync(), true, 'syncing again keeps the running timer')
  assert.equal(harness.timers.length, 1)
  assert.equal(harness.unrefs(), 1)

  enabled = false
  assert.equal(harness.archive.sync(), false)
  assert.equal(harness.timers.length, 0, 'turning the option off clears the timer')
  assert.equal(harness.clears(), 1)

  // Turning it back on starts a fresh timer: the option is not a one-way switch.
  enabled = true
  assert.equal(harness.archive.sync(), true)
  assert.equal(harness.timers.length, 1)
  harness.archive.stop()
  assert.equal(harness.timers.length, 0)
})
