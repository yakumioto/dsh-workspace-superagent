import test from 'node:test'
import assert from 'node:assert/strict'
import { buildPollEvents, snapshotId } from '../../src/host/forge/poll-events.ts'
import { createEventPoller, POLL_OVERLAP_MS } from '../../src/host/core/poller.ts'
import { createRouter } from '../../src/host/core/router.ts'
import { createRepo } from '../../src/host/store/repo.ts'

const BASE = '2026-12-19T00:00:00.000Z'

function issue(extra = {}) {
  return {
    objectType: 'issue', number: 4, title: 'fix', body: 'body', state: 'open',
    labels: [], actor: 'alice', createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T01:00:00.000Z', ...extra,
  }
}
function pr(extra = {}) {
  return {
    objectType: 'pr', number: 6, title: 'pr', body: 'body', state: 'open',
    labels: [], actor: 'alice', createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T01:00:00.000Z', headSha: 'sha-1', headRef: 'feature', baseRef: 'main', ...extra,
  }
}
function snapshotOf(object) {
  return new Map([[snapshotId(object.objectType, object.number), { ...object }]])
}

test('poller: a confirmed superagent_create_issue Issue still opens when the first baseline is later', async () => {
  const binding = {
    workspaceId: 'w1', enabled: true, project: { forge: 'gitlab', repository: 'g/p' },
    policy: { triggerLabels: [], allowedIdentities: [], maxConcurrency: 2, retryLimit: 3 },
  }
  const repo = await fakeRepo(binding)
  const created = issue({ number: 4, createdAt: '2026-12-18T23:59:00.000Z', updatedAt: '2026-12-19T00:04:00.000Z' })
  // An object created while the baseline request is in flight is still baseline
  // history: the baseline never replays it.
  const inFlight = issue({ number: 5, createdAt: '2026-12-19T00:05:30.000Z', updatedAt: '2026-12-19T00:05:30.000Z' })
  await repo.calls.put('issue:c1', {
    callId: 'issue:c1', workspaceId: 'w1', runId: 'run-im', toolName: 'superagent_create_issue',
    status: 'confirmed', receipt: { issueNumber: 4 }, inboundKey: 'dingtalk|b1|m1',
    expectedExternal: { number: 4, repository: 'g/p', title: created.title },
  })
  const forge = {
    async pollOpenObjects() { return { objects: [created, inFlight] } },
    async pollChanges() { return { objects: [created], comments: [], reviews: [], checks: [] } },
  }
  const runs = []
  const router = createRouter({
    repo, createRun: async args => { runs.push(args); return { runId: `run-${runs.length}` } },
  })
  const poller = createEventPoller({
    repo, forgeFor: () => forge, ingest: (b, event) => router.handleEvent(b, event),
    now: () => Date.parse('2026-12-19T00:05:00.000Z'),
  })
  await poller.poll()
  const ticket = repo.ticketOf('w1', 'g/p', 'issue', 4)
  assert.equal(ticket?.state, 'pending')
  assert.equal(ticket?.source?.kind, 'im')
  assert.equal(runs.length, 1)
  assert.equal(runs[0].kind, 'issue_opened')

  // The snapshot is stored and the Ticket exists: the next poll adds nothing.
  await poller.poll()
  assert.equal(runs.length, 1)
  assert.equal(repo.eventsOfWorkspace('w1').length, 1)
})

test('poller: a self-created Issue with a stored baseline snapshot but no Ticket gets one open event', async () => {
  const binding = {
    workspaceId: 'w1', enabled: true, project: { forge: 'github', repository: 'o/r' },
    policy: { triggerLabels: [], allowedIdentities: [], maxConcurrency: 2, retryLimit: 3 },
  }
  const repo = await fakeRepo(binding, {
    poll_state: [{ workspaceId: 'w1', since: '2026-12-19T00:05:00.000Z', bootstrappedAt: BASE, updatedAt: BASE }],
  })
  await repo.poll_snapshots.put('w1|issue:4', { workspaceId: 'w1', ...issue({ createdAt: '2026-12-18T23:59:00.000Z' }) })
  await repo.calls.put('issue:c1', {
    callId: 'issue:c1', workspaceId: 'w1', runId: 'run-im', toolName: 'superagent_create_issue',
    status: 'confirmed', receipt: { issueNumber: 4 },
    expectedExternal: { number: 4, repository: 'o/r' },
  })
  // The platform lists nothing: the Issue has not changed since the baseline.
  const forge = { async pollChanges() { return { objects: [], comments: [], reviews: [], checks: [] } } }
  const runs = []
  const router = createRouter({
    repo, createRun: async args => { runs.push(args); return { runId: `run-${runs.length}` } },
  })
  const poller = createEventPoller({
    repo, forgeFor: () => forge, ingest: (b, event) => router.handleEvent(b, event),
    now: () => Date.parse('2026-12-19T00:06:00.000Z'),
  })
  await poller.poll()
  assert.equal(repo.ticketOf('w1', 'o/r', 'issue', 4)?.state, 'pending')
  assert.equal(runs.length, 1)

  // The stored snapshot already exists: the next poll must not open it again.
  await poller.poll()
  assert.equal(runs.length, 1)
  assert.equal(repo.eventsOfWorkspace('w1').length, 1)
})

test('poll events: a new issue/PR created after the baseline is opened once', () => {
  const opened = buildPollEvents({
    forge: 'github', repository: 'o/r', baselineAt: BASE, previous: new Map(),
    observations: { objects: [issue({ createdAt: '2026-12-19T00:00:01.000Z' })] },
  })
  assert.equal(opened.events.length, 1)
  assert.equal(opened.events[0].kind, 'issue_opened')
  assert.equal(opened.events[0].providerEventId, 'poll:github:issue:4:issue_opened:2026-12-18T01:00:00.000Z')
  assert.equal(opened.snapshots.length, 1)

  const prOpened = buildPollEvents({
    forge: 'github', repository: 'o/r', baselineAt: BASE, previous: new Map(),
    observations: { objects: [pr({ createdAt: '2026-12-19T00:00:01.000Z' })] },
  })
  assert.equal(prOpened.events[0].kind, 'pr_opened')
  assert.equal(prOpened.events[0].headSha, 'sha-1')

  // A pre-baseline object with no snapshot is only recorded as a baseline
  // snapshot: it never emits an event on its own.
  const old = buildPollEvents({
    forge: 'github', repository: 'o/r', baselineAt: BASE, previous: new Map(),
    observations: { objects: [issue({ state: 'closed' })] },
  })
  assert.equal(old.events.length, 0)
  assert.equal(old.snapshots.length, 1)
})

test('poll events: an object with no identifier is not snapshotted but still emits its event', () => {
  // `poll_snapshots` requires `number` to be a string or an integer, and the
  // write path does not validate, so recording an object without one would
  // leave a record that makes the NEXT `openDatabase()` throw — the plugin would
  // not start again. Such an object cannot be keyed either, so the round drops
  // it from the snapshots. Its events are unaffected: an event is not stored
  // under the snapshot key.
  const noNumber = buildPollEvents({
    forge: 'github', repository: 'o/r', baselineAt: BASE, previous: new Map(),
    observations: { objects: [{ ...issue(), number: undefined, createdAt: '2026-12-19T00:00:01.000Z' }] },
  })
  assert.equal(noNumber.snapshots.length, 0, 'an object with no number is never snapshotted')
  assert.equal(noNumber.events.length, 1, 'the event is still derived')
  assert.equal(noNumber.events[0].kind, 'issue_opened')
  assert.equal(noNumber.events[0].number, undefined)

  const nullNumber = buildPollEvents({
    forge: 'github', repository: 'o/r', baselineAt: BASE, previous: new Map(),
    observations: { objects: [{ ...issue(), number: null, createdAt: '2026-12-19T00:00:01.000Z' }] },
  })
  assert.equal(nullNumber.snapshots.length, 0, 'a null number is not a key either')

  // An empty string and a zero are different matters: both are legal, storable,
  // readable keys, so they must survive — dropping either would lose a record
  // the baseline kept.
  for (const number of ['', 0]) {
    const kept = buildPollEvents({
      forge: 'github', repository: 'o/r', baselineAt: BASE, previous: new Map(),
      observations: { objects: [{ ...issue(), number, createdAt: '2026-12-19T00:00:01.000Z' }] },
    })
    assert.deepEqual(kept.snapshots.map(snapshot => snapshot.number), [number], `the identifier ${JSON.stringify(number)} is storable and stays`)
    assert.equal(kept.events[0].number, number)
  }
})

test('poll events: a confirmed superagent_create_issue Issue is opened even when the baseline is later', () => {
  // Created before the baseline, but the plugin itself created it: it is not
  // history. Without the self-created flag the same object is discarded.
  const selfCreated = buildPollEvents({
    forge: 'gitlab', repository: 'g/p', baselineAt: BASE, previous: new Map(),
    selfCreatedIssues: new Set([4]),
    observations: { objects: [issue({ createdAt: '2026-12-18T23:59:00.000Z' })] },
  })
  assert.equal(selfCreated.events.length, 1)
  assert.equal(selfCreated.events[0].kind, 'issue_opened')
  assert.equal(selfCreated.events[0].providerEventId, 'poll:gitlab:issue:4:issue_opened:2026-12-18T01:00:00.000Z')

  // A self-created Issue that is already closed is not opened/started.
  const closed = buildPollEvents({
    forge: 'gitlab', repository: 'g/p', baselineAt: BASE, previous: new Map(),
    selfCreatedIssues: new Set([4]),
    observations: { objects: [issue({ createdAt: '2026-12-18T23:59:00.000Z', state: 'closed' })] },
  })
  assert.equal(closed.events.length, 0)
})

test('poll events: snapshot diff derives closed/reopened/label/edited/sync/merged kinds', () => {
  const labeled = buildPollEvents({
    forge: 'github', repository: 'o/r', baselineAt: BASE, previous: snapshotOf(issue()),
    observations: { objects: [issue({ labels: ['ready-for-agent'], updatedAt: '2026-12-19T00:01:00.000Z' })] },
  })
  assert.equal(labeled.events.length, 1)
  assert.equal(labeled.events[0].kind, 'issue_labeled')
  assert.deepEqual(labeled.events[0].labels, ['ready-for-agent'])

  const unlabeled = buildPollEvents({
    forge: 'github', repository: 'o/r', baselineAt: BASE, previous: snapshotOf(issue({ labels: ['ready-for-agent'] })),
    observations: { objects: [issue({ updatedAt: '2026-12-19T00:02:00.000Z' })] },
  })
  assert.equal(unlabeled.events[0].kind, 'issue_unlabeled')

  const closed = buildPollEvents({
    forge: 'github', repository: 'o/r', baselineAt: BASE, previous: snapshotOf(issue()),
    observations: { objects: [issue({ state: 'closed', updatedAt: '2026-12-19T00:03:00.000Z' })] },
  })
  assert.equal(closed.events[0].kind, 'issue_closed')

  const reopened = buildPollEvents({
    forge: 'github', repository: 'o/r', baselineAt: BASE, previous: snapshotOf(issue({ state: 'closed' })),
    observations: { objects: [issue({ updatedAt: '2026-12-19T00:04:00.000Z' })] },
  })
  assert.equal(reopened.events[0].kind, 'issue_reopened')

  const edited = buildPollEvents({
    forge: 'github', repository: 'o/r', baselineAt: BASE, previous: snapshotOf(issue()),
    observations: { objects: [issue({ title: 'new title', updatedAt: '2026-12-19T00:05:00.000Z' })] },
  })
  assert.equal(edited.events[0].kind, 'issue_edited')

  const synced = buildPollEvents({
    forge: 'github', repository: 'o/r', baselineAt: BASE, previous: snapshotOf(pr()),
    observations: { objects: [pr({ headSha: 'sha-2', updatedAt: '2026-12-19T00:06:00.000Z' })] },
  })
  assert.equal(synced.events[0].kind, 'pr_synchronized')
  assert.equal(synced.events[0].headSha, 'sha-2')

  const merged = buildPollEvents({
    forge: 'github', repository: 'o/r', baselineAt: BASE, previous: snapshotOf(pr()),
    observations: { objects: [pr({ state: 'closed', merged: true, mergedBy: 'owner', updatedAt: '2026-12-19T00:07:00.000Z' })] },
  })
  assert.equal(merged.events[0].kind, 'pr_merged')
  assert.equal(merged.events[0].mergedBy, 'owner')

  const unchanged = buildPollEvents({
    forge: 'github', repository: 'o/r', baselineAt: BASE, previous: snapshotOf(issue()),
    observations: { objects: [issue()] },
  })
  assert.equal(unchanged.events.length, 0)
})

test('poll events: comments/reviews/checks carry the snapshot fields and stable ids', () => {
  const prev = snapshotOf(pr())
  const observations = {
    objects: [],
    comments: [
      { objectType: 'issue', number: 4, id: 11, body: 'hello', actor: 'bob', version: '2026-12-19T00:10:00.000Z' },
      { objectType: 'pr', number: 6, id: 12, body: 'inline', actor: 'bob', review: true, version: '2026-12-19T00:11:00.000Z' },
    ],
    reviews: [{ number: 6, reviewId: 9, reviewState: 'approved', actor: 'carol', body: '', version: '2026-12-19T00:12:00.000Z' }],
    checks: [{ number: 6, headSha: 'sha-1', checkId: '77', checkName: 'ci', conclusion: 'failure', version: '2026-12-19T00:13:00.000Z' }],
  }
  const first = buildPollEvents({ forge: 'github', repository: 'o/r', baselineAt: BASE, previous: prev, observations })
  const kinds = first.events.map(e => e.kind).sort()
  assert.deepEqual(kinds, ['issue_commented', 'pr_check_failed', 'pr_review_comment', 'pr_review_submitted'])
  const review = first.events.find(e => e.kind === 'pr_review_submitted')
  assert.equal(review.reviewState, 'approved')
  assert.equal(review.commentId, undefined)
  const fail = first.events.find(e => e.kind === 'pr_check_failed')
  assert.equal(fail.checkId, '77')
  assert.equal(fail.headSha, 'sha-1')
  const inline = first.events.find(e => e.kind === 'pr_review_comment')
  assert.equal(inline.commentId, 12)
  assert.equal(inline.title, 'pr')
  assert.equal(inline.headSha, 'sha-1')

  // Re-scanning the same window produces the same ids, so the router dedupes.
  const again = buildPollEvents({ forge: 'github', repository: 'o/r', baselineAt: BASE, previous: prev, observations })
  assert.deepEqual(again.events.map(e => e.providerEventId), first.events.map(e => e.providerEventId))
})

test('poll events: GitLab approvals emit only newly added approvers', () => {
  const prev = snapshotOf(pr())
  const baseline = buildPollEvents({
    forge: 'gitlab', repository: 'g/p', baselineAt: BASE, previous: prev,
    observations: { objects: [], approvals: [{ number: 6, approvedBy: ['alice'] }] },
  })
  assert.equal(baseline.events.length, 0)
  const recorded = new Map(baseline.snapshots.map(s => [snapshotId(s.objectType, s.number), s]))
  assert.deepEqual(recorded.get('pr:6').approvedBy, ['alice'])
  const next = buildPollEvents({
    forge: 'gitlab', repository: 'g/p', baselineAt: BASE, previous: recorded,
    observations: { objects: [], approvals: [{ number: 6, approvedBy: ['alice', 'bob'] }] },
  })
  assert.equal(next.events.length, 1)
  assert.equal(next.events[0].kind, 'pr_review_submitted')
  assert.equal(next.events[0].reviewState, 'approved')
  assert.equal(next.events[0].actor, 'bob')
  assert.equal(next.events[0].providerEventId, 'poll:gitlab:review:6:approval:bob:2026-12-18T01:00:00.000Z')
})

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

async function fakeRepo(binding, initial = {}) {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put(binding.workspaceId, binding)
  for (const [key, value] of Object.entries(initial.tickets ?? {})) await repo.tickets.put(key, value)
  for (const state of initial.poll_state ?? []) await repo.poll_state.put(state.workspaceId, state)
  return repo
}

test('poller: first poll records a baseline, later polls ingest changes and advance the cursor', async () => {
  const binding = { workspaceId: 'w1', enabled: true, project: { forge: 'github', repository: 'o/r' }, policy: {} }
  const repo = await fakeRepo(binding)
  const calls = []
  const forge = {
    async pollOpenObjects(repository) {
      calls.push(['open', repository])
      return { objects: [issue()] }
    },
    async pollChanges(repository, options) {
      calls.push(['changes', repository, options])
      return {
        objects: [issue({ labels: ['ready-for-agent'], updatedAt: '2026-12-19T00:06:00.000Z' })],
        comments: [],
        reviews: [],
        checks: [],
      }
    },
  }
  const events = []
  const poller = createEventPoller({
    repo,
    forgeFor: () => forge,
    ingest: async (b, event) => { events.push([b.workspaceId, event]) },
    now: () => Date.parse('2026-12-19T00:05:00.000Z'),
    intervalMs: 60000,
  })
  await poller.poll()
  assert.equal(calls[0][0], 'open')
  assert.equal(events.length, 0)
  assert.equal(repo.poll_state.get('w1').since, '2026-12-19T00:05:00.000Z')
  assert.equal(repo.snapshotsOfWorkspace('w1').length, 1)

  await poller.poll()
  assert.equal(calls[1][0], 'changes')
  assert.equal(calls[1][2].since, new Date(Date.parse('2026-12-19T00:05:00.000Z') - POLL_OVERLAP_MS).toISOString())
  assert.equal(events.length, 1)
  assert.equal(events[0][1].kind, 'issue_labeled')
  assert.equal(repo.poll_state.get('w1').since, '2026-12-19T00:05:00.000Z')
})

test('poller: failures keep the cursor and back off until the next attempt', async () => {
  const binding = { workspaceId: 'w1', enabled: true, project: { forge: 'github', repository: 'o/r' }, policy: {} }
  const repo = await fakeRepo(binding)
  let clock = Date.parse('2026-12-19T00:05:00.000Z')
  let fail = false
  const forge = {
    async pollOpenObjects() { return { objects: [] } },
    async pollChanges() {
      if (fail) throw new Error('boom')
      return { objects: [], comments: [], reviews: [], checks: [] }
    },
  }
  const poller = createEventPoller({
    repo, forgeFor: () => forge, ingest: async () => {}, now: () => clock, intervalMs: 60000,
  })
  await poller.poll()
  const before = repo.poll_state.get('w1').since
  fail = true
  clock += 60000
  await poller.poll()
  const failed = repo.poll_state.get('w1')
  assert.equal(failed.since, before)
  assert.equal(failed.failures, 1)
  assert.match(failed.lastError, /boom/)
  assert.equal(Date.parse(failed.skipUntil), clock + 120000)

  // Inside the backoff window the platform is not called.
  let called = 0
  forge.pollChanges = async () => { called += 1; return { objects: [], comments: [], reviews: [], checks: [] } }
  clock += 30000
  await poller.poll()
  assert.equal(called, 0)
  clock += 100000
  await poller.poll()
  assert.equal(called, 1)
  assert.equal(repo.poll_state.get('w1').failures, 0)
})

test('poller: tracked PRs are passed to the forge for reviews/checks', async () => {
  const binding = { workspaceId: 'w1', enabled: true, project: { forge: 'github', repository: 'o/r' }, policy: {} }
  const repo = await fakeRepo(binding, {
    tickets: {
      'w1|o/r|pr|6': { ticketId: 't6', workspaceId: 'w1', objectType: 'pr', number: 6, repository: 'o/r', source: { kind: 'run' }, headSha: 'sha-1', externalState: 'open', state: 'waiting_external' },
      'w1|o/r|pr|7': { ticketId: 't7', workspaceId: 'w1', objectType: 'pr', number: 7, repository: 'o/r', source: { kind: 'external' }, externalState: 'open', state: 'tracking' },
    },
    poll_state: [{ workspaceId: 'w1', since: '2026-12-19T00:05:00.000Z', bootstrappedAt: BASE, updatedAt: BASE }],
  })
  let seen
  const forge = {
    async pollChanges(repository, options) {
      seen = options
      return { objects: [], comments: [], reviews: [], checks: [] }
    },
  }
  const poller = createEventPoller({ repo, forgeFor: () => forge, ingest: async () => {}, now: () => Date.parse('2026-12-19T00:06:00.000Z') })
  await poller.poll()
  assert.deepEqual(seen.tracked.prs, [
    { number: 6, headSha: 'sha-1', internal: true, state: 'waiting_external', externalState: 'open' },
    { number: 7, headSha: '', internal: false, state: 'tracking', externalState: 'open' },
  ])
})

test('poller: trackedFor drops terminal Issues and PRs and keeps open and processed Issues', async () => {
  const binding = { workspaceId: 'w1', enabled: true, project: { forge: 'github', repository: 'o/r' }, policy: {} }
  const ticket = (objectType, number, extra) => ({
    ticketId: `t${number}`, workspaceId: 'w1', objectType, number, repository: 'o/r', source: { kind: 'external' }, ...extra,
  })
  const repo = await fakeRepo(binding, {
    tickets: {
      'w1|o/r|issue|1': ticket('issue', 1, { state: 'closed', externalState: 'closed' }),
      'w1|o/r|issue|2': ticket('issue', 2, { state: 'tracking', externalState: 'open' }),
      'w1|o/r|issue|3': ticket('issue', 3, { state: 'processed', externalState: 'open' }),
      'w1|o/r|issue|4': ticket('issue', 4, { state: 'closed', externalState: 'open' }),
      'w1|o/r|pr|6': ticket('pr', 6, { state: 'closed', externalState: 'merged', source: { kind: 'run' } }),
      'w1|o/r|pr|7': ticket('pr', 7, { state: 'closed', externalState: 'closed', source: { kind: 'run' } }),
      'w1|o/r|pr|8': ticket('pr', 8, { state: 'closed', externalState: 'open', source: { kind: 'run' } }),
      'w1|o/r|pr|9': ticket('pr', 9, { state: 'waiting_external', externalState: 'open', source: { kind: 'run' }, headSha: 'sha-9' }),
      'w1|o/r|pr|10': ticket('pr', 10, { state: 'tracking', externalState: 'open', source: { kind: 'external' } }),
    },
    poll_state: [{ workspaceId: 'w1', since: '2026-12-19T00:05:00.000Z', bootstrappedAt: BASE, updatedAt: BASE }],
  })
  let seen
  const forge = {
    async pollChanges(repository, options) {
      seen = options
      return { objects: [], comments: [], reviews: [], checks: [] }
    },
  }
  const poller = createEventPoller({ repo, forgeFor: () => forge, ingest: async () => {}, now: () => Date.parse('2026-12-19T00:06:00.000Z') })
  await poller.poll()
  assert.deepEqual(seen.tracked.objects, [
    { objectType: 'issue', number: 2 },
    { objectType: 'issue', number: 3 },
    { objectType: 'pr', number: 9 },
    { objectType: 'pr', number: 10 },
  ])
  assert.deepEqual(seen.tracked.prs, [
    { number: 9, headSha: 'sha-9', internal: true, state: 'waiting_external', externalState: 'open' },
    { number: 10, headSha: '', internal: false, state: 'tracking', externalState: 'open' },
  ])
})

test('poller: Workspaces poll in parallel; a slow or failing workspace does not block another', async () => {
  const binding = (workspaceId) => ({ workspaceId, enabled: true, project: { forge: 'github', repository: `o/${workspaceId}` }, policy: {} })
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('slow', binding('slow'))
  await repo.bindings.put('fast', binding('fast'))
  await repo.bindings.put('broken', binding('broken'))
  for (const workspaceId of ['slow', 'fast', 'broken']) {
    await repo.poll_state.put(workspaceId, { workspaceId, since: '2026-12-19T00:05:00.000Z', bootstrappedAt: BASE, updatedAt: BASE })
  }
  let releaseSlow
  const slowGate = new Promise(resolve => { releaseSlow = resolve })
  const calls = []
  const forgeFor = (b) => ({
    async pollChanges(repository) {
      calls.push(repository)
      if (repository === 'o/slow') await slowGate
      if (repository === 'o/broken') throw new Error('boom')
      return { objects: [], comments: [], reviews: [], checks: [] }
    },
  })
  const clock = Date.parse('2026-12-19T00:06:00.000Z')
  const poller = createEventPoller({
    repo, forgeFor, ingest: async () => {}, now: () => clock, intervalMs: 60000,
  })

  const waitFor = async (condition) => {
    for (let i = 0; i < 100 && !condition(); i += 1) await new Promise(resolve => setImmediate(resolve))
    assert.ok(condition(), 'condition not reached')
  }
  const current = new Date(clock).toISOString()
  const first = poller.poll()
  // Let the fast and broken workspaces finish while the slow one is still running.
  await waitFor(() => repo.poll_state.get('fast').since === current && repo.poll_state.get('broken').failures === 1)
  assert.equal(repo.poll_state.get('slow').since, '2026-12-19T00:05:00.000Z')

  // A second tick while the first round is still open must not overlap the
  // slow workspace (still running) but may poll the finished ones again.
  const second = poller.poll()
  await waitFor(() => calls.filter(r => r === 'o/fast').length === 2)
  assert.equal(calls.filter(r => r === 'o/slow').length, 1)

  releaseSlow()
  await Promise.all([first, second])
  assert.equal(repo.poll_state.get('slow').since, current)
})

test('poller: a closed Issue excluded from tracked still reopens when the platform lists it as open', async () => {
  const binding = { workspaceId: 'w1', enabled: true, project: { forge: 'github', repository: 'o/r' }, policy: {} }
  const repo = await fakeRepo(binding, {
    tickets: {
      'w1|o/r|issue|1': { ticketId: 't1', workspaceId: 'w1', objectType: 'issue', number: 1, repository: 'o/r', state: 'closed', externalState: 'closed', source: { kind: 'external' } },
    },
    poll_state: [{ workspaceId: 'w1', since: '2026-12-19T00:05:00.000Z', bootstrappedAt: BASE, updatedAt: BASE }],
  })
  repo.poll_snapshots.put('w1|issue|1', { workspaceId: 'w1', objectType: 'issue', number: 1, state: 'closed', labels: [], title: 'fix', body: 'body', actor: 'alice', createdAt: '2026-12-18T00:00:00.000Z', updatedAt: '2026-12-18T01:00:00.000Z' })
  let seen
  const forge = {
    async pollChanges(repository, options) {
      seen = options
      return {
        objects: [issue({ number: 1, state: 'open', updatedAt: '2026-12-19T00:05:30.000Z' })],
        comments: [], reviews: [], checks: [],
      }
    },
  }
  const events = []
  const poller = createEventPoller({ repo, forgeFor: () => forge, ingest: async (b, e) => { events.push(e) }, now: () => Date.parse('2026-12-19T00:06:00.000Z') })
  await poller.poll()
  assert.deepEqual(seen.tracked.objects, [])
  assert.deepEqual(events.map(e => e.kind), ['issue_reopened'])
})

test('poll events: label order alone is not a change; an approval in the same poll as a push is not lost', () => {
  const sameOrderChanged = buildPollEvents({
    forge: 'github', repository: 'o/r', baselineAt: BASE,
    previous: snapshotOf(issue({ labels: ['a', 'b'] })),
    observations: { objects: [issue({ labels: ['b', 'a'], updatedAt: '2026-12-19T00:20:00.000Z' })] },
  })
  assert.equal(sameOrderChanged.events.length, 0)

  const prev = snapshotOf(pr({ approvedBy: [] }))
  const result = buildPollEvents({
    forge: 'gitlab', repository: 'g/p', baselineAt: BASE, previous: prev,
    observations: {
      objects: [pr({ headSha: 'sha-2', updatedAt: '2026-12-19T00:21:00.000Z' })],
      approvals: [{ number: 6, approvedBy: ['bob'] }],
    },
  })
  const kinds = result.events.map(e => e.kind).sort()
  assert.deepEqual(kinds, ['pr_review_submitted', 'pr_synchronized'])
  const approval = result.events.find(e => e.kind === 'pr_review_submitted')
  assert.equal(approval.actor, 'bob')
  assert.equal(approval.reviewState, 'approved')
})

test('poll events: history older than the baseline is not replayed as a comment/review/check', () => {
  const prev = snapshotOf(pr())
  const observations = {
    objects: [],
    comments: [
      { objectType: 'pr', number: 6, id: 1, body: 'old', actor: 'bob', version: '2026-12-18T23:59:00.000Z' },
      { objectType: 'pr', number: 6, id: 2, body: 'new', actor: 'bob', version: '2026-12-19T00:01:00.000Z' },
    ],
    reviews: [
      { number: 6, reviewId: 1, reviewState: 'approved', actor: 'carol', version: '2026-12-18T23:00:00.000Z' },
    ],
    checks: [
      { number: 6, headSha: 'sha-1', checkId: '1', checkName: 'ci', conclusion: 'failure', version: '2026-12-18T22:00:00.000Z' },
    ],
  }
  const result = buildPollEvents({ forge: 'github', repository: 'o/r', baselineAt: BASE, previous: prev, observations })
  assert.deepEqual(result.events.map(e => [e.kind, e.commentId]), [['pr_comment', 2]])
})

test('the record store: every table name is a safe SQLite identifier', async () => {
  const { recordSchema } = await import('../../src/host/store/schema.ts')
  for (const name of Object.keys(recordSchema.tables)) {
    // The table name is interpolated into the store's DDL and statements, so it
    // must stay a plain lowercase identifier.
    assert.match(name, /^[a-z][a-z0-9_]*$/, `table ${name} must be a lowercase identifier`)
  }
})

test('poll events: the creator trust in a snapshot is carried on the opened event and kept in the snapshot', () => {
  const fresh = { createdAt: '2026-12-19T00:01:00.000Z', updatedAt: '2026-12-19T00:01:00.000Z' }
  const snapshot = issue({ ...fresh, trusted: false, number: 7 })
  const result = buildPollEvents({
    forge: 'github', repository: 'o/r',
    observations: { objects: [snapshot] },
    previous: new Map(),
    baselineAt: '2026-12-19T00:00:00.000Z',
  })
  const opened = result.events.find(e => e.kind === 'issue_opened')
  assert.equal(opened.actor, 'alice')
  assert.equal(opened.trusted, false)
  assert.equal(result.snapshots[0].trusted, false)

  // A trusted creator is carried the same way; an unknown flag is omitted.
  const trusted = buildPollEvents({
    forge: 'github', repository: 'o/r',
    observations: { objects: [issue({ ...fresh, number: 8, trusted: true })] },
    previous: new Map(), baselineAt: '2026-12-19T00:00:00.000Z',
  })
  assert.equal(trusted.events.find(e => e.kind === 'issue_opened').trusted, true)
  assert.equal(trusted.snapshots[0].trusted, true)
  const unknown = buildPollEvents({
    forge: 'github', repository: 'o/r',
    observations: { objects: [issue({ ...fresh, number: 9 })] },
    previous: new Map(), baselineAt: '2026-12-19T00:00:00.000Z',
  })
  assert.equal('trusted' in unknown.events.find(e => e.kind === 'issue_opened'), false)
  assert.equal('trusted' in unknown.snapshots[0], false)
})

test('poll events: the creator is carried on comment events too, so a later actor cannot change the creator', () => {
  const fresh = { createdAt: '2026-12-19T00:01:00.000Z', updatedAt: '2026-12-19T00:01:00.000Z' }
  const result = buildPollEvents({
    forge: 'github', repository: 'o/r',
    observations: {
      objects: [issue({ ...fresh, number: 7, actor: 'eve', trusted: false })],
      comments: [{ objectType: 'issue', number: 7, id: 1, body: 'hi', actor: 'alice', version: '2026-12-19T00:02:00.000Z' }],
    },
    previous: new Map([[snapshotId('issue', 7), { ...issue({ ...fresh, number: 7, actor: 'eve', trusted: false }), labels: [] }]]),
    baselineAt: '2026-12-19T00:00:00.000Z',
  })
  const comment = result.events.find(e => e.kind === 'issue_commented')
  assert.equal(comment.actor, 'alice')
  assert.equal(comment.creator, 'eve')
  assert.equal(comment.trusted, false)
})

test('poller: a function interval is resolved at each backoff computation', async () => {
  const binding = { workspaceId: 'w1', enabled: true, project: { forge: 'github', repository: 'o/r' }, policy: {} }
  const repo = await fakeRepo(binding)
  let clock = Date.parse('2026-12-19T00:05:00.000Z')
  let interval = 60000
  const forge = {
    async pollOpenObjects() { return { objects: [] } },
    async pollChanges() { throw new Error('boom') },
  }
  const poller = createEventPoller({
    repo, forgeFor: () => forge, ingest: async () => {}, now: () => clock,
    // The service passes a getter so a saved interval change also moves the
    // backoff ceiling of the next failure, not just the next timer tick.
    intervalMs: () => interval,
  })
  await poller.poll()
  await poller.poll()
  assert.equal(Date.parse(repo.poll_state.get('w1').skipUntil), clock + 2 * 60000)

  // The operator saved a shorter interval: the next backoff follows it.
  interval = 10000
  clock += 120000
  await poller.poll()
  assert.equal(repo.poll_state.get('w1').failures, 2)
  assert.equal(Date.parse(repo.poll_state.get('w1').skipUntil), clock + 4 * 10000)
})
