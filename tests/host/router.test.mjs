import test from 'node:test'
import assert from 'node:assert/strict'
import { createRepo } from '../../src/host/store/repo.ts'
import { createRouter } from '../../src/host/core/router.ts'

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

const policy = { triggerLabels: ['ready-for-agent'], allowedIdentities: [], maxConcurrency: 2, retryLimit: 3, agentPreset: 'standard', worktreeDir: '.worktrees', baseBranch: 'main' }
const binding = { workspaceId: 'w1', workspacePath: '/tmp/w1', project: { forge: 'github', host: 'github.com', repository: 'o/r' }, enabled: true, policy, createdAt: 't' }

const labelEvent = (delivery, extra = {}) => ({
  providerEventId: delivery, repository: 'o/r', objectType: 'issue', number: 1, kind: 'issue_labeled',
  actor: 'alice', labels: ['ready-for-agent'], version: 'v1', title: 'Fix', state: 'open',
  // A maintainer-created Issue goes straight to work; external creators are
  // covered by the dedicated triage/approval tests below.
  trusted: true, ...extra,
})

test('router: label event creates ticket + run once; replay is a duplicate', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const created = []
  const router = createRouter({ repo, createRun: async args => { const r = { runId: `run-${created.length + 1}`, ...args }; created.push(r); return r } })
  const first = await router.handleEvent(binding, labelEvent('d1'))
  assert.equal(first.admit, true)
  assert.equal(created.length, 1)
  assert.equal(created[0].branch, 'agent/issue-1')
  const ticket = repo.ticketOf('w1', 'o/r', 'issue', 1)
  assert.equal(ticket.state, 'pending')
  const again = await router.handleEvent(binding, labelEvent('d1'))
  assert.equal(again.duplicate, true)
  assert.equal(created.length, 1)
})

test('router: event without trigger label only records the ticket', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  let runs = 0
  const router = createRouter({ repo, createRun: async () => { runs += 1; return { runId: 'x' } } })
  const res = await router.handleEvent(binding, labelEvent('d1', { kind: 'issue_opened', labels: [] }))
  assert.equal(res.admit, false)
  assert.equal(res.reason, 'no-trigger-label')
  assert.equal(runs, 0)
  assert.ok(repo.ticketOf('w1', 'o/r', 'issue', 1))
})

test('router: repository mismatch is refused before persistence', async () => {
  const repo = createRepo(memoryDomain())
  const router = createRouter({ repo, createRun: async () => ({ runId: 'x' }) })
  const res = await router.handleEvent(binding, labelEvent('d1', { repository: 'other/repo' }))
  assert.equal(res.reason, 'repository-mismatch')
  assert.equal(repo.events.size, 0)
})

test('router: an event arriving while a run is active stays pending for re-evaluation', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  let runs = 0
  const router = createRouter({ repo, createRun: async () => { runs += 1; return { runId: `run-${runs}` } } })
  const first = await router.handleEvent(binding, labelEvent('d1'))
  await repo.runs.put(first.runId, { runId: first.runId, workspaceId: 'w1', ticketId: first.ticketId, triggerEventIds: [], sessionId: '', branch: 'agent/issue-1', status: 'running', startedAt: 't' })
  const second = await router.handleEvent(binding, labelEvent('d2', { kind: 'issue_labeled', version: 'v2' }))
  assert.equal(second.admit, false)
  assert.equal(second.reason, 'ticket-busy')
  assert.equal(repo.eventOf('w1', 'd2').status, 'pending')
  assert.equal(runs, 1)
})

const commentEvent = (delivery, extra = {}) => ({
  providerEventId: delivery, repository: 'o/r', objectType: 'issue', number: 1, kind: 'issue_commented',
  actor: 'alice', body: 'please change the behaviour', commentId: delivery,
  labels: ['ready-for-agent'], version: 'v1', title: 'Fix', state: 'open', ...extra,
})

test('router: an edit on a processed Issue revives it as a new work Run', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const created = []
  const router = createRouter({ repo, createRun: async (args) => { created.push(args); return { runId: `run-${created.length}` } } })
  await repo.tickets.put('w1|o/r|issue|1', {
    ticketId: 'w1|o/r|issue|1', workspaceId: 'w1', objectType: 'issue', number: 1, repository: 'o/r',
    state: 'processed', externalState: 'open', labels: ['ready-for-agent'], links: [],
    processed: { at: 't', prNumber: 3, round: 'run-1', complete: true }, createdAt: 't', updatedAt: 't',
  })
  const edited = await router.handleEvent(binding, labelEvent('edit-1', { kind: 'issue_edited', version: 'v2', body: 'updated requirement' }))
  assert.equal(edited.admit, true)
  assert.equal(created.length, 1)
  assert.equal(created[0].purpose, 'work')
  const ticket = repo.ticketOf('w1', 'o/r', 'issue', 1)
  assert.equal(ticket.state, 'tracking')
  assert.equal(ticket.processed, undefined)
})

test('router: a comment on a waiting_external or processed Issue admits a Run and clears waiting/processed state', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const created = []
  const router = createRouter({ repo, createRun: async (args) => { created.push(args); return { runId: `run-${created.length}` } } })
  await repo.tickets.put('w1|o/r|issue|1', {
    ticketId: 'w1|o/r|issue|1', workspaceId: 'w1', objectType: 'issue', number: 1, repository: 'o/r',
    state: 'waiting_external', externalState: 'open', waitReason: 'waiting for PR review',
    recoveryCondition: 'new pr review or comment', labels: ['ready-for-agent'], links: [],
    createdAt: 't', updatedAt: 't',
  })
  const waiting = await router.handleEvent(binding, commentEvent('c1'))
  assert.equal(waiting.admit, true)
  assert.equal(created.length, 1)
  const waitingTicket = repo.ticketOf('w1', 'o/r', 'issue', 1)
  assert.equal(waitingTicket.state, 'tracking')
  assert.equal(waitingTicket.waitReason, undefined)
  assert.equal(waitingTicket.recoveryCondition, undefined)

  await repo.tickets.put('w1|o/r|issue|2', {
    ticketId: 'w1|o/r|issue|2', workspaceId: 'w1', objectType: 'issue', number: 2, repository: 'o/r',
    state: 'processed', externalState: 'open', labels: ['ready-for-agent'], links: [],
    processed: { at: 't', prNumber: 3, complete: true },
    createdAt: 't', updatedAt: 't',
  })
  const processed = await router.handleEvent(binding, commentEvent('c2', { number: 2 }))
  assert.equal(processed.admit, true)
  const processedTicket = repo.ticketOf('w1', 'o/r', 'issue', 2)
  assert.equal(processedTicket.state, 'tracking')
  assert.equal(processedTicket.processed, undefined)

  // A self comment never clears the waiting state or starts a Run.
  await repo.tickets.put('w1|o/r|issue|3', {
    ticketId: 'w1|o/r|issue|3', workspaceId: 'w1', objectType: 'issue', number: 3, repository: 'o/r',
    state: 'waiting_external', externalState: 'open', waitReason: 'waiting for PR review',
    labels: ['ready-for-agent'], links: [], createdAt: 't', updatedAt: 't',
  })
  const selfComment = { ...commentEvent('c3', { number: 3 }), commentId: 77 }
  await repo.calls.put('comment:self', {
    callId: 'comment:self', workspaceId: 'w1', runId: 'run-x', toolName: 'superagent_comment',
    argumentsDigest: 'x', status: 'confirmed', receipt: { commentId: 77 }, createdAt: 't',
  })
  const self = await router.handleEvent(binding, selfComment)
  assert.equal(self.admit, false)
  assert.equal(self.reason, 'self-event')
  const selfTicket = repo.ticketOf('w1', 'o/r', 'issue', 3)
  assert.equal(selfTicket.state, 'waiting_external')
  assert.equal(selfTicket.waitReason, 'waiting for PR review')
  assert.equal(selfTicket.comments, undefined)
  assert.equal(created.length, 2)
})

test('router: comments merged while a Run is active are kept for the next Run without duplicates', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const created = []
  const router = createRouter({ repo, createRun: async (args) => { created.push(args); return { runId: `run-${created.length}` } } })
  await repo.tickets.put('w1|o/r|issue|1', {
    ticketId: 'w1|o/r|issue|1', workspaceId: 'w1', objectType: 'issue', number: 1, repository: 'o/r',
    state: 'tracking', externalState: 'open', labels: ['ready-for-agent'], links: [],
    createdAt: 't', updatedAt: 't',
  })
  const first = await router.handleEvent(binding, commentEvent('m1', { body: 'first idea', version: 'v2' }))
  assert.equal(first.admit, true)
  const run = repo.runOf(first.runId) ?? {}
  await repo.runs.put(first.runId, {
    ...run, runId: first.runId, workspaceId: 'w1', ticketId: first.ticketId,
    triggerEventIds: [], sessionId: '', branch: 'agent/issue-1', status: 'running', startedAt: 't',
  })
  const second = await router.handleEvent(binding, commentEvent('m2', { body: 'second idea', version: 'v3' }))
  assert.equal(second.admit, false)
  assert.equal(second.reason, 'ticket-busy')
  const busyTicket = repo.ticketOf('w1', 'o/r', 'issue', 1)
  assert.deepEqual(busyTicket.comments.map(c => c.body), ['first idea', 'second idea'])

  // The queued event is re-evaluated after the Run ends: both comments stay
  // in the ticket context, and re-handling the same event adds no copy.
  await repo.runs.put(first.runId, { ...repo.runOf(first.runId), status: 'succeeded' })
  const again = await router.handleEvent(binding, commentEvent('m2', { body: 'second idea', version: 'v3' }))
  assert.equal(again.admit, true)
  const ticket = repo.ticketOf('w1', 'o/r', 'issue', 1)
  assert.deepEqual(ticket.comments.map(c => c.body), ['first idea', 'second idea'])
  assert.equal(created.length, 2)
})

test('router: external PR opened starts one read-only review run; review events do not', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const created = []
  const router = createRouter({ repo, createRun: async args => { const r = { runId: `run-${created.length + 1}`, ...args }; created.push(r); return r } })
  const res = await router.handleEvent(binding, {
    providerEventId: 'p1', repository: 'o/r', objectType: 'pr', number: 9, kind: 'pr_opened', actor: 'bob', version: 'v1', title: 'ext', state: 'open', labels: [],
  })
  assert.equal(res.admit, true)
  assert.equal(created.length, 1)
  assert.equal(created[0].purpose, 'review')
  assert.equal(created[0].branch, undefined)
  const ticket = repo.ticketOf('w1', 'o/r', 'pr', 9)
  assert.equal(ticket.source.kind, 'external')
  await repo.runs.put(created[0].runId, { runId: created[0].runId, workspaceId: 'w1', ticketId: ticket.ticketId, triggerEventIds: [], sessionId: '', status: 'running', startedAt: 't' })
  const review = await router.handleEvent(binding, {
    providerEventId: 'p2', repository: 'o/r', objectType: 'pr', number: 9, kind: 'pr_review_submitted', actor: 'bob', version: 'v2', state: 'open', labels: [],
  })
  assert.equal(review.admit, false)
  assert.equal(review.reason, 'external-pr')
})

test('router: an external PR opened by the bot login still gets one read-only review pinned to its head', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const created = []
  const router = createRouter({ repo, createRun: async args => { const r = { runId: `run-${created.length + 1}`, ...args }; created.push(r); return r } })
  const res = await router.handleEvent(binding, {
    providerEventId: 'p1', repository: 'o/r', objectType: 'pr', number: 9, kind: 'pr_opened', actor: 'bot', version: 'v1', title: 'ext', state: 'open', labels: [], headRef: 'fix/x', headSha: 'h1',
  }, { selfLogin: 'bot' })
  assert.equal(res.admit, true)
  assert.equal(created.length, 1)
  assert.equal(created[0].purpose, 'review')
  assert.equal(created[0].branch, undefined)
  assert.equal(created[0].reviewedHead, 'h1')
  const ticket = repo.ticketOf('w1', 'o/r', 'pr', 9)
  assert.equal(ticket.source.kind, 'external')
})

test('review: an operator can start a read-only review for an external PR ticket, even after it merged', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const created = []
  const router = createRouter({ repo, createRun: async (args) => { created.push(args); return { runId: `run-${created.length}` } } })
  const external = {
    ticketId: 'w1|o/r|pr|5', workspaceId: 'w1', objectType: 'pr', number: 5, repository: 'o/r',
    state: 'tracking', externalState: 'open', source: { kind: 'external' }, headSha: 'h5', labels: [], links: [],
    createdAt: 't', updatedAt: 't',
  }
  await repo.tickets.put(external.ticketId, external)
  const scheduled = await router.reviewTicket(external.ticketId)
  assert.equal(scheduled.admit, true)
  assert.equal(scheduled.reason, 'review-scheduled')
  assert.equal(created.length, 1)
  assert.equal(created[0].purpose, 'review')
  assert.equal(created[0].branch, undefined)
  assert.equal(created[0].reviewedHead, 'h5')
  assert.equal(created[0].kind, 'manual')

  // A merged PR is terminal for admission, but an explicit retrospective review still works.
  await repo.tickets.put(external.ticketId, { ...external, state: 'closed', externalState: 'merged' })
  assert.equal((await router.reviewTicket(external.ticketId)).admit, true)
  assert.equal(created.length, 2)

  // A needs_human ticket would never start its queued Run.
  await repo.tickets.put(external.ticketId, { ...external, state: 'needs_human' })
  assert.equal((await router.reviewTicket(external.ticketId)).reason, 'needs-human')
  await repo.tickets.put(external.ticketId, { ...external, state: 'closed', externalState: 'merged' })
  // Internal PRs, a workspace with external review turned off, missing tickets, a busy ticket and a head-less ticket are refused.
  await repo.bindings.put('w1', { ...binding, policy: { ...binding.policy, reviewExternalPr: false } })
  assert.equal((await router.reviewTicket(external.ticketId)).reason, 'review-disabled')
  await repo.bindings.put('w1', binding)
  const internal = { ...external, ticketId: 'w1|o/r|pr|6', number: 6, source: { kind: 'run', runId: 'r1' }, state: 'tracking', externalState: 'open' }
  await repo.tickets.put(internal.ticketId, internal)
  assert.equal((await router.reviewTicket(internal.ticketId)).reason, 'not-external-pr')
  assert.equal((await router.reviewTicket('nope')).reason, 'ticket-missing')
  await repo.runs.put('busy', { runId: 'busy', workspaceId: 'w1', ticketId: external.ticketId, triggerEventIds: [], sessionId: '', status: 'queued', startedAt: 't' })
  assert.equal((await router.reviewTicket(external.ticketId)).reason, 'ticket-busy')
  await repo.runs.put('busy', { runId: 'busy', workspaceId: 'w1', ticketId: external.ticketId, triggerEventIds: [], sessionId: '', status: 'cancelled', startedAt: 't' })
  await repo.tickets.put('w1|o/r|pr|7', { ...external, ticketId: 'w1|o/r|pr|7', number: 7, headSha: undefined })
  assert.equal((await router.reviewTicket('w1|o/r|pr|7')).reason, 'no-head')
})

test('router: run completion sets ticket state, and retry limit moves it to needs_human', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const router = createRouter({ repo, createRun: async () => ({ runId: 'r1' }) })
  const first = await router.handleEvent(binding, labelEvent('d1'))
  await repo.runs.put(first.runId, { runId: first.runId, workspaceId: 'w1', ticketId: first.ticketId, triggerEventIds: [], sessionId: '', branch: 'agent/issue-1', status: 'running', startedAt: 't' })
  await router.finishRun(first.runId, { status: 'succeeded', report: { status: 'succeeded', summary: 'ok' } })
  assert.equal(repo.ticketOf('w1', 'o/r', 'issue', 1).state, 'waiting_external')
  // simulate failures reaching the limit
  const ticket = repo.ticketOf('w1', 'o/r', 'issue', 1)
  for (let i = 0; i < 3; i++) {
    const id = `f${i}`
    await repo.runs.put(id, { runId: id, workspaceId: 'w1', ticketId: ticket.ticketId, triggerEventIds: [], sessionId: '', branch: 'agent/issue-1', status: 'failed', startedAt: 't' })
  }
  const res = await router.handleEvent(binding, labelEvent('d3', { kind: 'issue_reopened', version: 'v3' }))
  assert.equal(res.reason, 'retry-limit')
})

test('requeue: an operator can requeue a waiting_external ticket without a new event', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const created = []
  const router = createRouter({ repo, createRun: async (args) => { created.push(args); return { runId: `run-${created.length}` } } })
  const first = await router.handleEvent(binding, labelEvent('d1'))
  await repo.runs.put(first.runId, { runId: first.runId, workspaceId: 'w1', ticketId: first.ticketId, triggerEventIds: [], sessionId: '', branch: 'agent/issue-1', status: 'running', startedAt: 't' })
  await router.finishRun(first.runId, { status: 'unverified', report: { status: 'waiting', summary: 'need info' } })
  const waiting = repo.ticketOf('w1', 'o/r', 'issue', 1)
  assert.equal(waiting.state, 'waiting_external')
  const result = await router.requeueTicket(waiting.ticketId)
  assert.equal(result.admit, true)
  assert.equal(result.reason, 'requeued')
  assert.equal(created.length, 2)
  assert.equal(created[1].kind, 'manual')
  assert.equal(created[1].branch, 'agent/issue-1')
  assert.equal(repo.ticketOf('w1', 'o/r', 'issue', 1).state, 'tracking')
})

test('requeue: refuses missing, non-waiting, busy or external-PR tickets', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  let runs = 0
  const router = createRouter({ repo, createRun: async () => { runs += 1; return { runId: 'r' } } })
  assert.equal((await router.requeueTicket('nope')).reason, 'ticket-missing')
  const pending = {
    ticketId: 'w1|o/r|issue|2', workspaceId: 'w1', objectType: 'issue', number: 2, repository: 'o/r',
    state: 'pending', externalState: 'open', labels: [], links: [], createdAt: 't', updatedAt: 't',
  }
  await repo.tickets.put(pending.ticketId, pending)
  assert.equal((await router.requeueTicket(pending.ticketId)).reason, 'ticket-not-waiting')
  // A busy ticket cannot be requeued twice.
  await repo.tickets.put(pending.ticketId, { ...pending, state: 'waiting_external' })
  await repo.runs.put('busy', { runId: 'busy', workspaceId: 'w1', ticketId: pending.ticketId, triggerEventIds: [], sessionId: '', status: 'queued', startedAt: 't' })
  const busy = await router.requeueTicket(pending.ticketId)
  assert.equal(busy.admit, false)
  assert.equal(busy.reason, 'ticket-busy')
  // An external PR only gets read-only reviews; requeue is for work Runs.
  const externalPr = {
    ticketId: 'w1|o/r|pr|5', workspaceId: 'w1', objectType: 'pr', number: 5, repository: 'o/r',
    state: 'waiting_external', externalState: 'open', source: { kind: 'external' }, labels: [], links: [], createdAt: 't', updatedAt: 't',
  }
  await repo.tickets.put(externalPr.ticketId, externalPr)
  const pr = await router.requeueTicket(externalPr.ticketId)
  assert.equal(pr.admit, false)
  assert.equal(pr.reason, 'external-pr')
  assert.equal(runs, 0)
})

test('router: an Issue change during an active Run is steered into that Run, not queued', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  let runs = 0
  const steered = []
  const router = createRouter({
    repo,
    createRun: async () => { runs += 1; return { runId: `run-${runs}` } },
    steerIssueUpdate: async (args) => { steered.push(args); return true },
  })
  const first = await router.handleEvent(binding, labelEvent('d1'))
  await repo.runs.put(first.runId, {
    runId: first.runId, workspaceId: 'w1', ticketId: first.ticketId,
    triggerEventIds: [], sessionId: 's1', branch: 'agent/issue-1', status: 'running', startedAt: 't',
  })
  const edited = await router.handleEvent(binding, labelEvent('d2', {
    kind: 'issue_edited', title: 'Fix (v2)', body: 'updated body', version: 'v2',
  }))
  assert.equal(edited.reason, 'steered')
  assert.equal(edited.admit, false)
  assert.equal(runs, 1)
  assert.equal(steered.length, 1)
  assert.equal(steered[0].ticket.ticketId, 'w1|o/r|issue|1')
  assert.equal(steered[0].event.kind, 'issue_edited')
  assert.equal(steered[0].activeRun.runId, first.runId)
  assert.equal(repo.eventOf('w1', 'd2').status, 'handled')
  assert.equal(repo.eventOf('w1', 'd2').summary, 'steered')
  // The Ticket still sees the updated snapshot.
  const ticket = repo.ticketOf('w1', 'o/r', 'issue', 1)
  assert.equal(ticket.title, 'Fix (v2)')
  assert.equal(ticket.body, 'updated body')
})

test('router: a failed steer falls back to the busy/pending path', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  let runs = 0
  const router = createRouter({
    repo,
    createRun: async () => { runs += 1; return { runId: `run-${runs}` } },
    steerIssueUpdate: async () => false,
  })
  const first = await router.handleEvent(binding, labelEvent('d1'))
  await repo.runs.put(first.runId, {
    runId: first.runId, workspaceId: 'w1', ticketId: first.ticketId,
    triggerEventIds: [], sessionId: '', branch: 'agent/issue-1', status: 'running', startedAt: 't',
  })
  const edited = await router.handleEvent(binding, labelEvent('d2', {
    kind: 'issue_edited', title: 'Fix (v2)', version: 'v2',
  }))
  assert.equal(edited.reason, 'ticket-busy')
  assert.equal(repo.eventOf('w1', 'd2').status, 'pending')
  assert.equal(runs, 1)
})

test('router: an exception from steering keeps the event pending', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  let runs = 0
  const router = createRouter({
    repo,
    createRun: async () => { runs += 1; return { runId: `run-${runs}` } },
    steerIssueUpdate: async () => { throw new Error('agent cannot be steered') },
  })
  const first = await router.handleEvent(binding, labelEvent('d1'))
  await repo.runs.put(first.runId, {
    runId: first.runId, workspaceId: 'w1', ticketId: first.ticketId,
    triggerEventIds: [], sessionId: 's1', branch: 'agent/issue-1', status: 'running', startedAt: 't',
  })
  const edited = await router.handleEvent(binding, labelEvent('d2', {
    kind: 'issue_commented', body: 'please also do X', commentId: 'd2', version: 'v2',
  }))
  assert.equal(edited.reason, 'ticket-busy')
  assert.equal(repo.eventOf('w1', 'd2').status, 'pending')
})

test('router: admission rules still win over steering (needs_human, closed, label, actor)', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const steered = []
  const router = createRouter({
    repo,
    createRun: async () => ({ runId: 'run-1' }),
    steerIssueUpdate: async (args) => { steered.push(args); return true },
  })
  const first = await router.handleEvent(binding, labelEvent('d1'))
  await repo.runs.put(first.runId, {
    runId: first.runId, workspaceId: 'w1', ticketId: first.ticketId,
    triggerEventIds: [], sessionId: 's1', branch: 'agent/issue-1', status: 'running', startedAt: 't',
  })
  const ticket = repo.ticketOf('w1', 'o/r', 'issue', 1)
  await repo.tickets.put(ticket.ticketId, { ...ticket, state: 'needs_human' })
  const human = await router.handleEvent(binding, labelEvent('d2', { kind: 'issue_edited', version: 'v2' }))
  assert.equal(human.reason, 'needs-human')
  await repo.tickets.put(ticket.ticketId, { ...ticket, state: 'closed' })
  const closed = await router.handleEvent(binding, labelEvent('d3', { kind: 'issue_edited', version: 'v3' }))
  assert.equal(closed.reason, 'closed')
  await repo.tickets.put(ticket.ticketId, { ...ticket, state: 'tracking' })
  const untriggered = await router.handleEvent(binding, labelEvent('d4', { kind: 'issue_edited', version: 'v4', labels: ['other'] }))
  assert.equal(untriggered.reason, 'no-trigger-label')
  const restricted = { ...binding, policy: { ...policy, allowedIdentities: ['alice'] } }
  const blockedActor = await router.handleEvent(restricted, labelEvent('d5', { kind: 'issue_edited', version: 'v5', actor: 'mallory' }))
  assert.equal(blockedActor.reason, 'actor-not-allowed')
  assert.equal(steered.length, 0)
  assert.equal(repo.eventOf('w1', 'd2').status, 'ignored')
})

test('router: the polled echo of a steered IM update is suppressed, not steered twice or queued', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const steered = []
  let runs = 0
  const router = createRouter({
    repo,
    createRun: async () => { runs += 1; return { runId: `run-${runs}` } },
    steerIssueUpdate: async (args) => { steered.push(args); return true },
  })
  const first = await router.handleEvent(binding, labelEvent('d1'))
  await repo.runs.put(first.runId, {
    runId: first.runId, workspaceId: 'w1', ticketId: first.ticketId,
    triggerEventIds: [], sessionId: 's1', branch: 'agent/issue-1', status: 'running', startedAt: 't',
  })
  const ticket = repo.ticketOf('w1', 'o/r', 'issue', 1)
  await repo.calls.put('cu1', {
    callId: 'cu1', workspaceId: 'w1', runId: 'system', toolName: 'superagent_update_issue',
    argumentsDigest: 'x', status: 'confirmed', createdAt: 't',
    expectedExternal: { number: 1, repository: 'o/r', title: 'Fix (v2)' },
    receipt: { issueNumber: 1, steered: true, handled: true },
  })
  await repo.tickets.put(ticket.ticketId, { ...ticket, title: 'Fix (v2)' })
  const echo = await router.handleEvent(binding, labelEvent('d2', {
    kind: 'issue_edited', title: 'Fix (v2)', version: 'v2',
  }))
  assert.equal(echo.reason, 'self-event')
  assert.equal(steered.length, 0)
  assert.equal(runs, 1)
  assert.equal(repo.eventOf('w1', 'd2').status, 'ignored')
  assert.equal(repo.eventOf('w1', 'd2').summary, 'self-event')
  // A later human edit (different title) is still steered.
  const human = await router.handleEvent(binding, labelEvent('d3', {
    kind: 'issue_edited', title: 'Fix (v3 by human)', version: 'v3',
  }))
  assert.equal(human.reason, 'steered')
  assert.equal(steered.length, 1)
})

test('router: a polled review-conclusion comment from the plugin is a self-event on an external PR and starts no review', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const created = []
  const router = createRouter({ repo, createRun: async (args) => { created.push(args); return { runId: `run-${created.length}` } } })
  await repo.tickets.put('w1|o/r|pr|5', {
    ticketId: 'w1|o/r|pr|5', workspaceId: 'w1', objectType: 'pr', number: 5, repository: 'o/r',
    state: 'tracking', externalState: 'open', labels: [], links: [],
    source: { kind: 'external' }, headSha: 'sha-1', headRef: 'feature/x',
    createdAt: 't', updatedAt: 't',
  })
  // The plugin's own conclusion comment carried a confirmed receipt.
  await repo.calls.put('review-comment:w1|o/r|pr|5:sha-1:abc', {
    callId: 'review-comment:w1|o/r|pr|5:sha-1:abc', workspaceId: 'w1', runId: 'run-1',
    toolName: 'superagent_review_comment', argumentsDigest: 'abc',
    expectedExternal: { number: 5, repository: 'o/r', headSha: 'sha-1', bodyDigest: 'abc' },
    status: 'confirmed', receipt: { commentId: 901, url: 'u' }, createdAt: 't',
  })
  const event = {
    providerEventId: 'poll:github:comment:pr_comment:901:v1', repository: 'o/r', objectType: 'pr', number: 5,
    kind: 'pr_comment', actor: 'bot', body: 'Review passed for commit `sha-1`.', commentId: 901,
    labels: [], version: 'v1', title: 'PR', state: 'open', headRef: 'feature/x', headSha: 'sha-1',
  }
  const result = await router.handleEvent(binding, event)
  assert.equal(result.admit, false)
  assert.equal(result.reason, 'self-event')
  assert.equal(created.length, 0)
})

test('requeue: an operator can requeue a needs_human ticket after checking side effects', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const created = []
  const router = createRouter({ repo, createRun: async (args) => { created.push(args); return { runId: `run-${created.length}` } } })
  const first = await router.handleEvent(binding, labelEvent('d1'))
  await repo.runs.put(first.runId, { runId: first.runId, workspaceId: 'w1', ticketId: first.ticketId, triggerEventIds: [], sessionId: '', branch: 'agent/issue-1', status: 'running', startedAt: 't' })
  await router.finishRun(first.runId, { status: 'interrupted' })
  const human = repo.ticketOf('w1', 'o/r', 'issue', 1)
  assert.equal(human.state, 'needs_human')
  const result = await router.requeueTicket(human.ticketId)
  assert.equal(result.admit, true)
  assert.equal(result.reason, 'requeued')
  assert.equal(created.length, 2)
  assert.equal(created[1].kind, 'manual')
  const updated = repo.ticketOf('w1', 'o/r', 'issue', 1)
  assert.equal(updated.state, 'tracking')
  assert.equal(updated.waitReason, undefined)
  assert.equal(updated.recoveryCondition, undefined)
})

test('router: a needs_human Issue is revived by a comment or a reopen, and other events still wait', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const created = []
  const router = createRouter({ repo, createRun: async (args) => {
    const run = { runId: `run-${created.length + 1}`, ...args, startedAt: 't' }
    created.push(run)
    return run
  } })
  const first = await router.handleEvent(binding, labelEvent('d1'))
  await repo.runs.put(first.runId, { runId: first.runId, workspaceId: 'w1', ticketId: first.ticketId, triggerEventIds: [], sessionId: '', branch: 'agent/issue-1', status: 'interrupted', startedAt: 't' })
  await router.finishRun(first.runId, { status: 'interrupted' })
  const ticket = repo.ticketOf('w1', 'o/r', 'issue', 1)
  assert.equal(ticket.state, 'needs_human')

  const ignored = await router.handleEvent(binding, labelEvent('d2', { version: 'v2', kind: 'issue_edited' }))
  assert.equal(ignored.reason, 'needs-human')
  assert.equal(repo.ticketOf('w1', 'o/r', 'issue', 1).state, 'needs_human')

  const revived = await router.handleEvent(binding, labelEvent('d3', {
    version: 'v3', kind: 'issue_commented', body: 'please continue', commentId: 'c1',
  }))
  assert.equal(revived.reason, 'scheduled')
  assert.equal(created.length, 2)
  const reopened = repo.ticketOf('w1', 'o/r', 'issue', 1)
  assert.equal(reopened.state, 'tracking')
  assert.equal(reopened.waitReason, undefined)
  assert.equal(reopened.recoveryCondition, undefined)

  // After the second Run fails again, an explicit reopen admits a fresh Run.
  await repo.runs.put(created[1].runId, { runId: created[1].runId, workspaceId: 'w1', ticketId: ticket.ticketId, triggerEventIds: [], sessionId: '', branch: 'agent/issue-1', status: 'interrupted', startedAt: 't' })
  await router.finishRun(created[1].runId, { status: 'interrupted' })
  assert.equal(repo.ticketOf('w1', 'o/r', 'issue', 1).state, 'needs_human')
  const reopen = await router.handleEvent(binding, labelEvent('d4', { version: 'v4', kind: 'issue_reopened' }))
  assert.equal(reopen.reason, 'scheduled')
  assert.equal(created.length, 3)
  const afterReopen = repo.ticketOf('w1', 'o/r', 'issue', 1)
  assert.equal(afterReopen.state, 'pending')
  assert.equal(afterReopen.waitReason, undefined)
})

// ---- External Issue triage + approval ------------------------------------

const externalIssue = (delivery, extra = {}) => labelEvent(delivery, { actor: 'eve', trusted: false, ...extra })

test('router: an external Issue is triaged once (no branch) and never starts work directly', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const created = []
  const router = createRouter({ repo, createRun: async (args) => { created.push(args); return { runId: `run-${created.length}` } } })
  const res = await router.handleEvent(binding, externalIssue('e1', { kind: 'issue_opened' }))
  assert.equal(res.admit, true)
  assert.equal(created.length, 1)
  assert.equal(created[0].purpose, 'triage')
  assert.equal(created[0].branch, undefined)
  const ticket = repo.ticketOf('w1', 'o/r', 'issue', 1)
  assert.equal(ticket.source.kind, 'external')
  assert.equal(ticket.source.trusted, false)

  // Waiting for approval: comments, edits and labels neither start work nor
  // re-triage the Issue.
  await repo.runs.put(created[0].runId, {
    runId: created[0].runId, workspaceId: 'w1', ticketId: ticket.ticketId, triggerEventIds: [], sessionId: 's-triage',
    purpose: 'triage', status: 'running', startedAt: 't',
  })
  await router.finishRun(created[0].runId, { status: 'unverified', report: { status: 'succeeded', summary: 'clear bug' } })
  assert.equal(repo.ticketOf('w1', 'o/r', 'issue', 1).state, 'awaiting_approval')
  for (const event of [
    commentEvent('e2', { trusted: false, version: 'v2', body: 'more detail' }),
    labelEvent('e3', { trusted: false, kind: 'issue_edited', version: 'v3', title: 'New title' }),
    labelEvent('e4', { trusted: false, kind: 'issue_labeled', version: 'v4', labels: ['ready-for-agent', 'bug'] }),
  ]) {
    const next = await router.handleEvent(binding, event)
    assert.equal(next.admit, false)
    assert.equal(next.reason, 'awaiting-approval')
  }
  assert.equal(created.length, 1)
  assert.equal(repo.ticketOf('w1', 'o/r', 'issue', 1).state, 'awaiting_approval')
})

test('router: approve schedules a work Run on the Issue branch; reject blocks work and later comments only re-triage', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const created = []
  const router = createRouter({ repo, createRun: async (args) => { created.push(args); return { runId: `run-${created.length}` } } })
  const res = await router.handleEvent(binding, externalIssue('a1', { kind: 'issue_opened' }))
  await repo.runs.put(created[0].runId, {
    runId: created[0].runId, workspaceId: 'w1', ticketId: res.ticketId, triggerEventIds: [], sessionId: 's-triage',
    purpose: 'triage', status: 'running', startedAt: 't',
  })
  await router.finishRun(created[0].runId, { status: 'unverified', report: { status: 'succeeded', summary: 'ok' } })
  assert.equal(repo.ticketOf('w1', 'o/r', 'issue', 1).state, 'awaiting_approval')

  const approved = await router.approveTicket(res.ticketId)
  assert.equal(approved.admit, true)
  assert.equal(created.length, 2)
  assert.equal(created[1].purpose, 'work')
  assert.equal(created[1].branch, 'agent/issue-1')
  const ticket = repo.ticketOf('w1', 'o/r', 'issue', 1)
  assert.equal(ticket.state, 'tracking')
  assert.ok(ticket.approval?.at)

  // Cannot approve a ticket that is no longer awaiting approval.
  assert.equal((await router.approveTicket(res.ticketId)).reason, 'not-awaiting-approval')

  // Rejection path on a second external Issue.
  const second = await router.handleEvent(binding, externalIssue('a2', { number: 2, kind: 'issue_opened' }))
  await repo.runs.put(created[2].runId, {
    runId: created[2].runId, workspaceId: 'w1', ticketId: second.ticketId, triggerEventIds: [], sessionId: 's-triage-2',
    purpose: 'triage', status: 'running', startedAt: 't',
  })
  await router.finishRun(created[2].runId, { status: 'unverified', report: { status: 'succeeded', summary: 'ok' } })
  const rejected = await router.rejectTicket(second.ticketId)
  assert.equal(rejected.admit, true)
  assert.equal(repo.ticketOf('w1', 'o/r', 'issue', 2).state, 'rejected')
  assert.equal((await router.approveTicket(second.ticketId)).reason, 'not-awaiting-approval')

  // A comment on a rejected Issue only re-triages read-only, even from a
  // maintainer; it never starts a work Run.
  const revived = await router.handleEvent(binding, commentEvent('a3', { number: 2, actor: 'alice', trusted: true, version: 'v5', body: 'please reconsider' }))
  assert.equal(revived.admit, true)
  assert.equal(created.length, 4)
  assert.equal(created[3].purpose, 'triage')
  assert.equal(created[3].branch, undefined)
  assert.equal(repo.ticketOf('w1', 'o/r', 'issue', 2).state, 'tracking')
  await repo.runs.put(created[3].runId, {
    runId: created[3].runId, workspaceId: 'w1', ticketId: second.ticketId, triggerEventIds: [], sessionId: 's-triage-2',
    purpose: 'triage', status: 'running', startedAt: 't',
  })
  await router.finishRun(created[3].runId, { status: 'unverified', report: { status: 'succeeded', summary: 'ok again' } })
  assert.equal(repo.ticketOf('w1', 'o/r', 'issue', 2).state, 'awaiting_approval')
})

test('router: a maintainer comment on an external Issue never authorizes work; reopening only re-triages', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const created = []
  const router = createRouter({ repo, createRun: async (args) => { created.push(args); return { runId: `run-${created.length}` } } })
  const res = await router.handleEvent(binding, externalIssue('r1', { kind: 'issue_opened' }))
  assert.equal(created[0].purpose, 'triage')
  await repo.runs.put(created[0].runId, {
    runId: created[0].runId, workspaceId: 'w1', ticketId: res.ticketId, triggerEventIds: [], sessionId: 's1',
    purpose: 'triage', status: 'running', startedAt: 't',
  })
  await router.finishRun(created[0].runId, { status: 'unverified', report: { status: 'succeeded', summary: 'ok' } })
  const reopened = await router.handleEvent(binding, labelEvent('r2', { trusted: true, kind: 'issue_reopened', version: 'v2' }))
  assert.equal(reopened.admit, true)
  assert.equal(created.length, 2)
  assert.equal(created[1].purpose, 'triage')
  assert.equal(created[1].branch, undefined)
})

test('router: the triage comment echo is suppressed and the plugin comment never re-triggers a run', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const created = []
  const router = createRouter({ repo, createRun: async (args) => { created.push(args); return { runId: `run-${created.length}` } } })
  const res = await router.handleEvent(binding, externalIssue('t1', { kind: 'issue_opened' }))
  await repo.calls.put('triage-comment:c', {
    callId: 'triage-comment:c', workspaceId: 'w1', runId: created[0].runId,
    toolName: 'superagent_triage_comment', argumentsDigest: 'x', expectedExternal: { number: 1 },
    status: 'confirmed', receipt: { commentId: 900 }, createdAt: 't',
  })
  await repo.runs.put(created[0].runId, {
    runId: created[0].runId, workspaceId: 'w1', ticketId: res.ticketId, triggerEventIds: [], sessionId: 's1',
    purpose: 'triage', status: 'running', startedAt: 't',
  })
  await router.finishRun(created[0].runId, { status: 'unverified', report: { status: 'succeeded', summary: 'ok' } })
  const echo = await router.handleEvent(binding, commentEvent('t2', { trusted: false, commentId: 900, version: 'v9', body: 'triage text' }))
  assert.equal(echo.admit, false)
  assert.equal(echo.reason, 'awaiting-approval')
  assert.equal(created.length, 1)
  assert.equal(repo.ticketOf('w1', 'o/r', 'issue', 1).state, 'awaiting_approval')
})

test('router: maxAwaitingApproval stops a new external Issue from starting triage', async () => {
  const repo = createRepo(memoryDomain())
  const limited = { ...binding, policy: { ...policy, maxAwaitingApproval: 1 } }
  await repo.bindings.put('w1', limited)
  const created = []
  const router = createRouter({ repo, createRun: async (args) => { created.push(args); return { runId: `run-${created.length}` } } })
  await router.handleEvent(limited, externalIssue('m1', { kind: 'issue_opened' }))
  await repo.runs.put(created[0].runId, {
    runId: created[0].runId, workspaceId: 'w1', ticketId: 'w1|o/r|issue|1', triggerEventIds: [], sessionId: 's1',
    purpose: 'triage', status: 'running', startedAt: 't',
  })
  await router.finishRun(created[0].runId, { status: 'unverified', report: { status: 'succeeded', summary: 'ok' } })
  const second = await router.handleEvent(limited, externalIssue('m2', { number: 2, kind: 'issue_opened' }))
  assert.equal(second.admit, false)
  assert.equal(second.reason, 'approval-limit')
  assert.equal(created.length, 1)
  // Held as pending, so an approval/rejection that frees a slot re-evaluates it.
  assert.equal(repo.eventOf('w1', 'm2').status, 'pending')
})

test('router: requeue of an external Issue in needs_human starts another triage, never work', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const created = []
  const router = createRouter({ repo, createRun: async (args) => { created.push(args); return { runId: `run-${created.length}` } } })
  const res = await router.handleEvent(binding, externalIssue('q1', { kind: 'issue_opened' }))
  await repo.runs.put(created[0].runId, {
    runId: created[0].runId, workspaceId: 'w1', ticketId: res.ticketId, triggerEventIds: [], sessionId: 's1',
    purpose: 'triage', status: 'running', startedAt: 't',
  })
  await router.finishRun(created[0].runId, { purpose: 'triage', status: 'failed', error: 'triage crashed' })
  assert.equal(repo.ticketOf('w1', 'o/r', 'issue', 1).state, 'needs_human')
  const requeued = await router.requeueTicket(res.ticketId)
  assert.equal(requeued.admit, true)
  assert.equal(created.length, 2)
  assert.equal(created[1].purpose, 'triage')
  assert.equal(created[1].branch, undefined)
})

test('router: a trusted creator (owner/maintainer) goes straight to work without triage', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const created = []
  const router = createRouter({ repo, createRun: async (args) => { created.push(args); return { runId: `run-${created.length}` } } })
  const res = await router.handleEvent(binding, labelEvent('c1', { kind: 'issue_opened' }))
  assert.equal(res.admit, true)
  assert.equal(created[0].purpose, 'work')
  assert.equal(created[0].branch, 'agent/issue-1')
})

test('router: a maintainer acting on an external Issue (label/comment) never makes its creator trusted', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const created = []
  const router = createRouter({ repo, createRun: async (args) => { created.push(args); return { runId: `run-${created.length}` } } })
  // The first event we see is a maintainer labeling a ticket with no prior
  // Ticket: the creator is still eve (untrusted), the actor alice (trusted).
  const res = await router.handleEvent(binding, {
    ...labelEvent('x1', { kind: 'issue_labeled', actor: 'alice', creator: 'eve', trusted: false }),
  })
  assert.equal(res.admit, true)
  assert.equal(created[0].purpose, 'triage')
  const ticket = repo.ticketOf('w1', 'o/r', 'issue', 1)
  assert.equal(ticket.source.actor, 'eve')
  assert.equal(ticket.source.trusted, false)
  await repo.runs.put(created[0].runId, {
    runId: created[0].runId, workspaceId: 'w1', ticketId: ticket.ticketId, triggerEventIds: [], sessionId: 's1',
    purpose: 'triage', status: 'running', startedAt: 't',
  })
  await router.finishRun(created[0].runId, { status: 'unverified', report: { status: 'succeeded', summary: 'ok' } })
  // A later maintainer comment: still only awaiting, no work.
  const comment = await router.handleEvent(binding, commentEvent('x2', { actor: 'alice', creator: 'eve', trusted: false, version: 'v9' }))
  assert.equal(comment.reason, 'awaiting-approval')
  assert.equal(repo.ticketOf('w1', 'o/r', 'issue', 1).source.trusted, false)
})

test('router: an IM-created Issue opens straight to work (no triage), like any trusted creator', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const created = []
  const router = createRouter({ repo, createRun: async (args) => { created.push(args); return { runId: `run-${created.length}` } } })
  // A confirmed issue-creation CallIntent with an inboundKey proves the IM source.
  await repo.calls.put('issue:im-1', {
    callId: 'issue:im-1', workspaceId: 'w1', runId: 'run-im', toolName: 'superagent_create_issue',
    status: 'confirmed', inboundKey: 'dingtalk|b1|m1', receipt: { issueNumber: 1 },
    expectedExternal: { number: 1, repository: 'o/r' },
  })
  const res = await router.handleEvent(binding, {
    ...labelEvent('im-open', { kind: 'issue_opened', actor: 'eve', trusted: false }),
  })
  assert.equal(res.admit, true)
  assert.equal(created.length, 1)
  assert.equal(created[0].purpose, 'work')
  assert.equal(created[0].branch, 'agent/issue-1')
  const ticket = repo.ticketOf('w1', 'o/r', 'issue', 1)
  assert.equal(ticket.source.kind, 'im')
})

test('router: a PR on a task Run branch is a task PR and is never admitted as work or review', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  await repo.runs.put('run-task', {
    runId: 'run-task', workspaceId: 'w1', ticketId: 'task:run-task', taskId: 'task-1',
    purpose: 'task', branch: 'task/abcdef12', status: 'succeeded', triggerEventIds: [], sessionId: '', startedAt: 't',
  })
  const created = []
  const router = createRouter({ repo, createRun: async args => { created.push(args); return { runId: `run-${created.length}` } } })
  const res = await router.handleEvent(binding, {
    providerEventId: 'p1', repository: 'o/r', objectType: 'pr', number: 9, kind: 'pr_opened', actor: 'bob',
    version: 'v1', title: 'task PR', state: 'open', labels: [], headRef: 'task/abcdef12',
  })
  const ticket = repo.ticketOf('w1', 'o/r', 'pr', 9)
  assert.equal(ticket.source.kind, 'task')
  assert.equal(ticket.source.runId, 'run-task')
  assert.equal(res.admit, false)
  assert.equal(created.length, 0)
})

test('router: a PR on a release Run branch is never attributed to the release Run by branch name', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  await repo.releaseTasks.put('release-1', {
    taskId: 'release-1', workspaceId: 'w1', forge: 'github', host: 'github.com', repository: 'o/r',
    baseBranch: 'main', state: 'preparing', currentVersion: '0.37.0', targetVersion: '0.38.0',
    targetTag: 'v0.38.0', versionPrBranch: 'release/v0.38.0', versionPrRunId: 'run-release',
    createdAt: 't', updatedAt: 't',
  })
  await repo.runs.put('run-release', {
    runId: 'run-release', workspaceId: 'w1', ticketId: 'release:release-1', releaseTaskId: 'release-1',
    purpose: 'release', branch: 'release/v0.38.0', status: 'queued', triggerEventIds: [], sessionId: '', startedAt: 't',
  })
  const created = []
  const router = createRouter({ repo, createRun: async args => { created.push(args); return { runId: `run-${created.length}` } } })
  await router.handleEvent(binding, {
    providerEventId: 'p1', repository: 'o/r', objectType: 'pr', number: 41, kind: 'pr_opened', actor: 'bob',
    version: 'v1', title: 'same-name branch PR', state: 'open', labels: [], headRef: 'release/v0.38.0', headSha: 'h1',
  })
  const ticket = repo.ticketOf('w1', 'o/r', 'pr', 41)
  assert.equal(ticket.source.kind, 'external', 'a same-name branch PR is external, not the release Run')
  assert.equal(ticket.source.runId, undefined)
  // At most an ordinary external review may start; never a work Run on the
  // release branch attributed through the release Run.
  assert.ok(created.every(run => run.purpose !== 'work' && run.branch !== 'release/v0.38.0'))
})
