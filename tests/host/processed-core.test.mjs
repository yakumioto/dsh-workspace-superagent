import test from 'node:test'
import assert from 'node:assert/strict'
import { createRepo } from '../../src/host/store/repo.ts'
import { createRouter } from '../../src/host/core/router.ts'
import { createProcessedMarker, createReadinessWatcher } from '../../src/host/core/processed.ts'
import { evaluateAdmission } from '../../src/host/core/ticket-logic.ts'
import { createService } from '../../src/host/core/service.ts'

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
  return { name: 'test', table }
}

const policy = { triggerLabels: [], allowedIdentities: [], maxConcurrency: 2, retryLimit: 3, agentPreset: 'standard', worktreeDir: '.worktrees', baseBranch: 'main' }
const binding = { workspaceId: 'w1', workspacePath: '/tmp/w1', project: { forge: 'github', host: 'github.com', repository: 'o/r' }, enabled: true, policy, createdAt: 't' }

function fakeForge(pr) {
  const calls = { comments: [], labels: [], views: [] }
  return {
    calls,
    async viewPr(repo, number) { calls.views.push(number); return { number, ...pr } },
    async comment(repo, number, body, opts) { calls.comments.push({ repo, number, body, opts }); return { id: 1, url: 'c1' } },
    async addLabel(repo, number, label) { calls.labels.push({ repo, number, label }); return [{ name: label }] },
  }
}

function seedTickets(repo) {
  const issue = { ticketId: 'w1|o/r|issue|7', workspaceId: 'w1', objectType: 'issue', number: 7, repository: 'o/r', state: 'waiting_external', title: '导出 PDF', labels: [], source: { kind: 'im', actor: 'bot', inboundKey: 'dingtalk|b1|m1' }, links: [{ ticketId: 'w1|o/r|pr|9', relation: 'implemented-by' }], createdAt: 't', updatedAt: 't' }
  const pr = { ticketId: 'w1|o/r|pr|9', workspaceId: 'w1', objectType: 'pr', number: 9, repository: 'o/r', state: 'waiting_external', title: 'PR', links: [{ ticketId: 'w1|o/r|issue|7', relation: 'implements' }], source: { kind: 'run', runId: 'r1' }, externalState: 'open', createdAt: 't', updatedAt: 't' }
  return { issue, pr }
}

test('processed marker: ready Issue gets one comment, one label, one IM reply and state processed', async () => {
  const repo = createRepo(memoryDomain())
  const { issue, pr } = seedTickets(repo)
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const forge = fakeForge({ state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass', url: 'https://x/o/r/pull/9' })
  const replies = []
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async (key, text) => { replies.push({ key, text }); return { ok: true } } })
  const res = await marker.mark(binding, issue, pr, { number: 9, url: 'https://x/o/r/pull/9', ...await forge.viewPr('o/r', 9) })
  assert.equal(res.done, true)
  assert.equal(forge.calls.comments.length, 1)
  assert.equal(forge.calls.comments[0].number, 7)
  assert.equal(forge.calls.comments[0].opts.objectType, 'issue')
  assert.equal(forge.calls.labels[0].label, '已处理')
  assert.equal(replies.length, 1)
  assert.equal(replies[0].key, 'dingtalk|b1|m1')
  assert.match(replies[0].text, /导出 PDF/)
  const after = repo.tickets.get(issue.ticketId)
  assert.equal(after.state, 'processed')
  assert.equal(after.processed.prNumber, 9)
  assert.equal(after.processed.prUrl, 'https://x/o/r/pull/9')
  assert.equal(after.processed.complete, true)
  // second run does not repeat side effects
  await marker.mark(binding, after, pr, { number: 9, url: 'https://x/o/r/pull/9' })
  assert.equal(forge.calls.comments.length, 1)
  assert.equal(forge.calls.labels.length, 1)
  assert.equal(replies.length, 1)
})

test('processed marker: a developer-created Issue gets the comment and label but no IM reply', async () => {
  const repo = createRepo(memoryDomain())
  const { issue, pr } = seedTickets(repo)
  issue.source = { kind: 'external', actor: 'alice' }
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const forge = fakeForge({ state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass', url: 'u' })
  let replies = 0
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async () => { replies += 1; return { ok: true } } })
  const res = await marker.mark(binding, issue, pr, { number: 9, url: 'u', state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass' })
  assert.equal(res.done, true)
  assert.equal(forge.calls.comments.length, 1)
  assert.equal(forge.calls.labels.length, 1)
  assert.equal(replies, 0)
  assert.equal(repo.tickets.get(issue.ticketId).state, 'processed')
})

test('processed marker: an interrupted marking resumes without repeating finished writes', async () => {
  const repo = createRepo(memoryDomain())
  const { issue, pr } = seedTickets(repo)
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  let failLabel = true
  const forge = fakeForge({ state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass', url: 'u' })
  const realAdd = forge.addLabel
  forge.addLabel = async (...args) => { if (failLabel) throw new Error('label API down'); return realAdd(...args) }
  const replies = []
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async (k, t) => { replies.push(t); return { ok: true } } })
  const facts = { number: 9, url: 'u', state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass' }
  const first = await marker.mark(binding, issue, pr, facts)
  assert.equal(first.done, false)
  assert.equal(first.reason, 'label-failed')
  assert.equal(forge.calls.comments.length, 1)
  assert.equal(replies.length, 0, 'reply waits until every write succeeded')
  assert.equal(repo.tickets.get(issue.ticketId).state, 'processed')
  failLabel = false
  const second = await marker.mark(binding, repo.tickets.get(issue.ticketId), pr, facts)
  assert.equal(second.done, true)
  assert.equal(forge.calls.comments.length, 1, 'comment is not posted again')
  assert.equal(forge.calls.labels.length, 1)
  assert.equal(replies.length, 1)
})

test('readiness watcher: polls open internal PRs and marks the linked Issue only when ready', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const { issue, pr } = seedTickets(repo)
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const states = [
    { state: 'open', merged: false, draft: false, hasConflicts: true, ciState: 'pass', url: 'u' },
    { state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pending', url: 'u' },
    { state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass', url: 'u' },
  ]
  let current = states[0]
  const forge = { ...fakeForge(), async viewPr() { return { number: 9, ...current } } }
  const replies = []
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async (k, t) => { replies.push(t); return { ok: true } } })
  const watcher = createReadinessWatcher({ repo, forgeFor: () => forge, marker, log: () => {}, ingest: async () => {} })
  await watcher.poll()
  assert.equal(repo.tickets.get(issue.ticketId).state, 'waiting_external')
  current = states[1]
  await watcher.poll()
  assert.equal(repo.tickets.get(issue.ticketId).state, 'waiting_external')
  current = states[2]
  await watcher.poll()
  assert.equal(repo.tickets.get(issue.ticketId).state, 'processed')
  assert.equal(forge.calls.labels.length, 1)
  assert.equal(replies.length, 1)
  // A processed Issue is never marked again, but the watcher still checks the
  // PR for a later merge conflict that needs a repair Run.
  await watcher.poll()
  assert.equal(repo.tickets.get(issue.ticketId).state, 'processed')
  assert.equal(forge.calls.labels.length, 1)
  assert.equal(replies.length, 1)
})

test('readiness watcher: an Issue revived by a new work Run is marked processed again with a new comment and IM reply', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const { issue, pr } = seedTickets(repo)
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const facts = { state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass', url: 'u', headRefOid: 'head-1' }
  const forge = fakeForge(facts)
  const replies = []
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async (k, t, o) => { replies.push({ k, t, o }); return { ok: true } } })
  const watcher = createReadinessWatcher({ repo, forgeFor: () => forge, marker, log: () => {} })
  await watcher.poll()
  assert.equal(repo.tickets.get(issue.ticketId).state, 'processed')
  assert.equal(forge.calls.comments.length, 1)
  assert.equal(replies.length, 1)

  // A new comment admitted a work Run (run-2) and cleared the processed marker;
  // the Worker pushed head-2.
  const current = repo.tickets.get(issue.ticketId)
  const cleared = { ...current }
  delete cleared.processed
  await repo.runs.put('run-2', {
    runId: 'run-2', workspaceId: 'w1', ticketId: issue.ticketId, triggerEventIds: [],
    sessionId: '', branch: 'agent/issue-7', purpose: 'work', status: 'succeeded',
    startedAt: '2026-01-02T00:00:00.000Z',
  })
  await repo.tickets.put(issue.ticketId, { ...cleared, state: 'tracking' })
  facts.headRefOid = 'head-2'
  await watcher.poll()
  const again = repo.tickets.get(issue.ticketId)
  assert.equal(again.state, 'processed')
  assert.equal(again.processed.complete, true)
  assert.equal(again.processed.round, 'run-2')
  assert.equal(forge.calls.comments.length, 2, 'a new round posts a new processed comment')
  assert.equal(forge.calls.labels.length, 1, 'the processed label is added only once')
  assert.equal(replies.length, 2, 'the IM conversation is notified again for the new round')
  assert.match(replies[1].t, /head-2/)
  assert.match(forge.calls.comments[1].body, /head-2/)

  // Repeated polls in the same round never repeat the notifications.
  await watcher.poll()
  await watcher.poll()
  assert.equal(forge.calls.comments.length, 2)
  assert.equal(forge.calls.labels.length, 1)
  assert.equal(replies.length, 2)
})

test('readiness watcher: a marker resumed after restart in the same round does not repeat the processed writes', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const { issue, pr } = seedTickets(repo)
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const forge = fakeForge({ state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass', url: 'u', headRefOid: 'head-1' })
  const replies = []
  const first = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async (k, t) => { replies.push(t); return { ok: true } } })
  const facts = { number: 9, url: 'u', ...await forge.viewPr('o/r', 9) }
  await first.mark(binding, issue, pr, facts)
  assert.equal(forge.calls.comments.length, 1)
  // A fresh process restarts with a new marker instance over the same store.
  const restarted = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async (k, t) => { replies.push(t); return { ok: true } } })
  const res = await restarted.mark(binding, repo.tickets.get(issue.ticketId), pr, facts)
  assert.equal(res.reason, 'already-processed')
  assert.equal(forge.calls.comments.length, 1)
  assert.equal(forge.calls.labels.length, 1)
  assert.equal(replies.length, 1)
})

test('readiness watcher: a new round for a developer-created Issue posts a new comment but never an IM reply', async () => {
  const repo = createRepo(memoryDomain())
  const { issue, pr } = seedTickets(repo)
  issue.source = { kind: 'external', actor: 'alice' }
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const facts = { state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass', url: 'u', headRefOid: 'head-1' }
  const forge = fakeForge(facts)
  let replies = 0
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async () => { replies += 1; return { ok: true } } })
  await marker.mark(binding, issue, pr, { number: 9, url: 'u', ...facts })
  await repo.runs.put('run-2', {
    runId: 'run-2', workspaceId: 'w1', ticketId: issue.ticketId, triggerEventIds: [],
    sessionId: '', branch: 'agent/issue-7', purpose: 'work', status: 'succeeded', startedAt: '2026-01-02T00:00:00.000Z',
  })
  const cleared = { ...repo.tickets.get(issue.ticketId) }
  delete cleared.processed
  await repo.tickets.put(issue.ticketId, { ...cleared, state: 'tracking' })
  facts.headRefOid = 'head-2'
  await marker.mark(binding, repo.tickets.get(issue.ticketId), pr, { number: 9, url: 'u', ...facts })
  assert.equal(forge.calls.comments.length, 2)
  assert.equal(forge.calls.labels.length, 1)
  assert.equal(replies, 0)
})

test('readiness watcher: does not mark processed while an active Run owns the Issue', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const { issue, pr } = seedTickets(repo)
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  await repo.runs.put('active-run', {
    runId: 'active-run', workspaceId: 'w1', ticketId: issue.ticketId, triggerEventIds: [],
    sessionId: '', branch: 'agent/issue-7', status: 'queued', startedAt: 't',
  })
  const forge = fakeForge({ state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass', url: 'u' })
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async () => ({ ok: true }) })
  const watcher = createReadinessWatcher({ repo, forgeFor: () => forge, marker, log: () => {} })
  await watcher.poll()
  assert.equal(repo.tickets.get(issue.ticketId).state, 'waiting_external')
  assert.equal(forge.calls.comments.length, 0)

  await repo.runs.put('active-run', { ...repo.runs.get('active-run'), status: 'succeeded' })
  await watcher.poll()
  assert.equal(repo.tickets.get(issue.ticketId).state, 'processed')
})

test('readiness watcher: a conflicting PR dispatches one conflict-repair event bound to head and base', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const { issue, pr } = seedTickets(repo)
  pr.headSha = 'head-1'
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const forge = {
    async viewPr() {
      return {
        number: 9, state: 'open', merged: false, draft: false, hasConflicts: true, ciState: 'pass', url: 'u',
        headRefOid: 'head-1', baseRefOid: 'base-1', headRefName: 'agent/issue-7', baseRefName: 'main',
      }
    },
  }
  const ingested = []
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async () => ({ ok: true }) })
  const watcher = createReadinessWatcher({ repo, forgeFor: () => forge, marker, ingest: async (bindingArg, event) => ingested.push(event) })
  await watcher.poll()
  await watcher.poll()
  assert.equal(ingested.length, 2, 'the watcher keeps reporting the same conflict; the router dedupes it')
  assert.equal(ingested[0].kind, 'pr_conflict_detected')
  assert.equal(ingested[0].number, 9)
  assert.equal(ingested[0].headSha, 'head-1')
  assert.equal(ingested[0].baseRef, 'main')
  assert.equal(ingested[0].providerEventId, ingested[1].providerEventId)
  assert.match(ingested[0].body, /conflict/i)
})

test('readiness watcher: a PR behind the base branch starts one base-sync work Run bound to head and base', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const { issue, pr } = seedTickets(repo)
  pr.headSha = 'head-1'
  pr.branch = 'agent/issue-7'
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const forge = {
    ...fakeForge({
      state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass', url: 'u',
      headRefOid: 'head-1', headRefName: 'agent/issue-7', baseRefName: 'main', baseRefOid: 'base-2', behindBase: true,
    }),
    async getFile() { return '0.6.0' },
    async listTags() { return [{ name: 'v0.5.0', sha: 'old' }] },
  }
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async () => ({ ok: true }) })
  const ingested = []
  const watcher = createReadinessWatcher({ repo, forgeFor: () => forge, marker, ingest: async (b, e) => ingested.push(e) })
  await watcher.poll()
  await watcher.poll()
  // Same (head, base) reports the same event id: the router dedupes it.
  assert.equal(ingested.length, 2)
  assert.equal(ingested[0].kind, 'pr_base_sync')
  assert.equal(ingested[0].providerEventId, ingested[1].providerEventId)
  assert.equal(ingested[0].headSha, 'head-1')
  assert.equal(ingested[0].baseRef, 'main')
  assert.match(ingested[0].body, /behind main/)
  assert.match(ingested[0].body, /Commit|commit/)
  // Not marked processed while the base sync is pending.
  assert.notEqual(repo.tickets.get(issue.ticketId).state, 'processed')
})

test('readiness watcher: a PR merged between the facts read and the dispatch gets no base sync', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const { issue, pr } = seedTickets(repo)
  pr.headSha = 'head-1'
  pr.branch = 'agent/issue-7'
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const open = {
    number: 9, state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass', url: 'u',
    headRefOid: 'head-1', headRefName: 'agent/issue-7', baseRefName: 'main', baseRefOid: 'base-2', behindBase: true,
  }
  let views = 0
  const forge = {
    ...fakeForge(open),
    // The poll reads open + behind; the confirmation read sees the merge the
    // user performed in between (issue #219).
    async viewPr() { views += 1; return views === 1 ? { ...open } : { number: 9, state: 'closed', merged: true } },
  }
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async () => ({ ok: true }) })
  const ingested = []
  const logs = []
  const watcher = createReadinessWatcher({
    repo, forgeFor: () => forge, marker, log: message => logs.push(message),
    ingest: async (b, e) => ingested.push(e),
  })
  await watcher.poll()
  assert.equal(ingested.length, 0, 'no base-sync event for a merged PR')
  const ticket = repo.tickets.get(pr.ticketId)
  assert.equal(ticket.externalState, 'merged')
  assert.equal(ticket.state, 'closed')
  assert.ok(logs.some(l => /skip base-sync for merged PR #9/.test(l)), `the suppression is logged: ${logs.join(' | ')}`)
})

test('readiness watcher: a PR merged between the facts read and the dispatch gets no conflict repair', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const { issue, pr } = seedTickets(repo)
  pr.headSha = 'head-1'
  pr.branch = 'agent/issue-7'
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const open = {
    number: 9, state: 'open', merged: false, draft: false, hasConflicts: true, ciState: 'pass', url: 'u',
    headRefOid: 'head-1', headRefName: 'agent/issue-7', baseRefName: 'main', baseRefOid: 'base-2',
  }
  let views = 0
  // A closed (not merged) PR is terminal too: the confirmation read catches it.
  const forge = {
    ...fakeForge(open),
    async viewPr() { views += 1; return views === 1 ? { ...open } : { number: 9, state: 'closed', merged: false } },
  }
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async () => ({ ok: true }) })
  const ingested = []
  const logs = []
  const watcher = createReadinessWatcher({
    repo, forgeFor: () => forge, marker, log: message => logs.push(message),
    ingest: async (b, e) => ingested.push(e),
  })
  await watcher.poll()
  assert.equal(ingested.length, 0, 'no conflict-repair event for a closed PR')
  const ticket = repo.tickets.get(pr.ticketId)
  assert.equal(ticket.externalState, 'closed')
  assert.equal(ticket.state, 'closed')
  assert.ok(logs.some(l => /skip conflict repair for closed PR #9/.test(l)), `the suppression is logged: ${logs.join(' | ')}`)
})

test('readiness watcher: a PR already merged on the first read skips repair work and logs it', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const { issue, pr } = seedTickets(repo)
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const forge = fakeForge({ state: 'closed', merged: true, draft: false, hasConflicts: false, ciState: 'pass', url: 'u' })
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async () => ({ ok: true }) })
  const ingested = []
  const logs = []
  const watcher = createReadinessWatcher({
    repo, forgeFor: () => forge, marker, log: message => logs.push(message),
    ingest: async (b, e) => ingested.push(e),
  })
  await watcher.poll()
  assert.equal(ingested.length, 0, 'no repair for a PR the first read already reports merged')
  const ticket = repo.tickets.get(pr.ticketId)
  assert.equal(ticket.state, 'closed')
  assert.equal(ticket.externalState, 'merged')
  assert.ok(logs.some(l => /skip repair for merged PR #9/.test(l)), `the skip is logged: ${logs.join(' | ')}`)
})

test('readiness watcher: a repeat poll of an already recorded (head, base) costs no confirmation read', async () => {
  const { baseSyncEvent } = await import('../../src/host/core/readiness.ts')
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const { issue, pr } = seedTickets(repo)
  pr.headSha = 'head-1'
  pr.branch = 'agent/issue-7'
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const facts = {
    number: 9, state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass', url: 'u',
    headRefOid: 'head-1', headRefName: 'agent/issue-7', baseRefName: 'main', baseRefOid: 'base-2', behindBase: true,
  }
  const event = baseSyncEvent({ repository: 'o/r', prTicket: pr, facts })
  // The router has already recorded this (head, base) as handled.
  await repo.events.put(`w1|${event.providerEventId}`, {
    workspaceId: 'w1', providerEventId: event.providerEventId, status: 'handled',
  })
  const forge = fakeForge(facts)
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async () => ({ ok: true }) })
  const ingested = []
  const watcher = createReadinessWatcher({ repo, forgeFor: () => forge, marker, ingest: async (b, e) => ingested.push(e) })
  await watcher.poll()
  assert.equal(forge.calls.views.length, 1, 'only the poll read; no confirmation read for a known event')
  assert.equal(ingested.length, 0)
})

test('readiness watcher: a new base commit asks for a fresh base sync; a merged/closed PR is never synced', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const { issue, pr } = seedTickets(repo)
  pr.headSha = 'head-1'
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  let baseOid = 'base-1'
  let terminal = false
  const forge = {
    ...fakeForge({ state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass', url: 'u' }),
    async viewPr() {
      return terminal
        ? { number: 9, state: 'closed', merged: true, draft: false, hasConflicts: false, ciState: 'pass', url: 'u' }
        : { number: 9, state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass', url: 'u',
          headRefOid: 'head-1', headRefName: 'agent/issue-7', baseRefName: 'main', baseRefOid: baseOid, behindBase: true }
    },
    async getFile() { return '0.6.0' },
    async listTags() { return [{ name: 'v0.5.0', sha: 'old' }] },
  }
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async () => ({ ok: true }) })
  const ingested = []
  const watcher = createReadinessWatcher({ repo, forgeFor: () => forge, marker, ingest: async (b, e) => ingested.push(e) })
  await watcher.poll()
  const first = ingested[0].providerEventId
  baseOid = 'base-2'
  await watcher.poll()
  assert.notEqual(ingested[1].providerEventId, first, 'a new base commit asks again')
  // Once the PR is merged, no base-sync request is dispatched.
  terminal = true
  const before = ingested.length
  await watcher.poll()
  assert.equal(ingested.length, before)
  assert.equal(repo.tickets.get(pr.ticketId).externalState, 'merged')
})

test('readiness watcher: after a base sync a conflict goes to the conflict-repair flow and a green PR becomes ready', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const { issue, pr } = seedTickets(repo)
  pr.headSha = 'head-1'
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const facts = {
    state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass', url: 'u',
    headRefOid: 'head-1', headRefName: 'agent/issue-7', baseRefName: 'main', baseRefOid: 'base-2', behindBase: true,
  }
  let current = facts
  const forge = {
    ...fakeForge({
      state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass', url: 'u',
    }),
    async viewPr() { return { number: 9, ...current } },
    async getFile(repoArg, path, ref) { return ref === 'main' ? '0.5.0' : '0.6.0' },
    async listTags() { return [{ name: 'v0.5.0', sha: 'old' }] },
  }
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async () => ({ ok: true }) })
  const ingested = []
  const watcher = createReadinessWatcher({ repo, forgeFor: () => forge, marker, ingest: async (b, e) => ingested.push(e) })
  await watcher.poll()
  assert.equal(ingested[0].kind, 'pr_base_sync')
  // The Worker merged the base and pushed; the merge left a conflict.
  current = { ...facts, headRefOid: 'head-2', hasConflicts: true, behindBase: false }
  await repo.tickets.put(pr.ticketId, { ...repo.tickets.get(pr.ticketId), headSha: 'head-2' })
  await watcher.poll()
  assert.equal(ingested.at(-1).kind, 'pr_conflict_detected')
  // The conflict is resolved and pushed; CI passed on the sync commit.
  current = { ...facts, headRefOid: 'head-3', hasConflicts: false, behindBase: false, ciState: 'pass' }
  await repo.tickets.put(pr.ticketId, { ...repo.tickets.get(pr.ticketId), headSha: 'head-3' })
  await watcher.poll()
  assert.equal(repo.tickets.get(issue.ticketId).state, 'processed')
  assert.equal(ingested.filter(e => e.kind === 'pr_base_sync').length, 1, 'no new sync once the PR is up to date')
})

test('readiness watcher: an up-to-date external PR gets no comment and a closed Issue is not marked', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const { issue, pr } = seedTickets(repo)
  pr.source = { kind: 'external' }
  await repo.tickets.put(issue.ticketId, { ...issue, state: 'closed' })
  await repo.tickets.put(pr.ticketId, pr)
  let views = 0
  const comments = []
  const forge = {
    async viewPr() {
      views += 1
      return { state: 'open', merged: false, hasConflicts: false, behindBase: false, ciState: 'pass', headRefOid: 'h', baseRefOid: 'b', baseRefName: 'main' }
    },
    async comment(repoArg, number, body) { comments.push({ number, body }); return { id: 1 } },
  }
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async () => ({ ok: true }) })
  const watcher = createReadinessWatcher({ repo, forgeFor: () => forge, marker })
  await watcher.poll()
  assert.equal(views, 1, 'an external PR is inspected for conflicts and staleness')
  assert.equal(comments.length, 0, 'nothing to report while it is current')
  assert.equal(repo.tickets.get(issue.ticketId).state, 'closed')
})

test('admission: with no trigger labels an opened Issue starts once; its own echo and processed state never loop', async () => {
  const base = { ticketId: 't1', objectType: 'issue', number: 42, repository: 'o/r', state: 'pending', labels: [] }
  const opened = { kind: 'issue_opened', objectType: 'issue', number: 42, repository: 'o/r', actor: 'bot', labels: [] }
  assert.equal(evaluateAdmission({ ticket: base, event: opened, policy, selfLogin: 'bot' }).admit, true)
  // the plugin's own comment (commentId recorded in the CallIntent ledger)
  const comment = { ...opened, kind: 'issue_commented', commentId: 3 }
  assert.equal(evaluateAdmission({ ticket: base, event: comment, policy, externalIds: new Set(['comment:3']) }).reason, 'self-event')
  // the bot label/comment that follow the `processed` marker arrive at a processed ticket
  assert.equal(evaluateAdmission({ ticket: { ...base, state: 'processed' }, event: { ...opened, kind: 'issue_labeled' }, policy }).reason, 'ticket-not-pending')
  // a human comment on the still-open Issue does start work again
  assert.equal(evaluateAdmission({ ticket: { ...base, state: 'processed', externalState: 'open' }, event: { ...opened, kind: 'issue_commented', commentId: 4 }, policy }).admit, true)
  // the bot's own comment echo on a processed ticket is still suppressed
  assert.equal(evaluateAdmission({ ticket: { ...base, state: 'processed' }, event: { ...opened, kind: 'issue_commented', commentId: 5 }, policy, externalIds: new Set(['comment:5']) }).reason, 'self-event')
  // a configured trigger label still gates human labelling/opening
  assert.equal(evaluateAdmission({ ticket: base, event: opened, policy: { ...policy, triggerLabels: ['ready-for-agent'] } }).reason, 'no-trigger-label')
})

test('router: an IM-created Issue ticket records its IM origin from the creation CallIntent', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  await repo.calls.put('issue:c1', {
    callId: 'issue:c1', workspaceId: 'w1', runId: 'main', toolName: 'superagent_create_issue', argumentsDigest: 'x',
    expectedExternal: { number: 42 }, status: 'confirmed', receipt: { issueNumber: 42 }, inboundKey: 'dingtalk|b1|m1', createdAt: 't',
  })
  const router = createRouter({ repo, createRun: async () => ({ runId: 'r1' }) })
  await router.handleEvent(binding, { providerEventId: 'd1', repository: 'o/r', objectType: 'issue', number: 42, kind: 'issue_opened', actor: 'bot', version: 'v1', title: 't', state: 'open', labels: [] })
  const ticket = repo.ticketOf('w1', 'o/r', 'issue', 42)
  assert.equal(ticket.source.kind, 'im')
  assert.equal(ticket.source.inboundKey, 'dingtalk|b1|m1')
})

test('router: a developer-created Issue ticket is external', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const router = createRouter({ repo, createRun: async () => ({ runId: 'r1' }) })
  await router.handleEvent(binding, { providerEventId: 'd1', repository: 'o/r', objectType: 'issue', number: 43, kind: 'issue_opened', actor: 'alice', version: 'v1', title: 't', state: 'open', labels: [] })
  assert.equal(repo.ticketOf('w1', 'o/r', 'issue', 43).source.kind, 'external')
})

import { latestInboundKey, inboundKeyFromEvents } from '../../src/host/core/inbound-key.ts'

test('inbound key: the latest IM message the IM-triggered Session is answering is used', () => {
  assert.equal(latestInboundKey([
    { role: 'user', source: { kind: 'superagent', inboundKey: 'k1' } },
    { role: 'assistant', source: { kind: 'model' } },
    { role: 'user', source: { kind: 'superagent', inboundKey: 'k2' } },
  ]), 'k2')
  assert.equal(latestInboundKey([{ role: 'user', source: { kind: 'user' } }]), null)
  assert.equal(latestInboundKey([]), null)
  assert.equal(inboundKeyFromEvents([
    { type: 'user/message', data: { role: 'user', source: { kind: 'superagent', inboundKey: 'k3' } } },
    { type: 'assistant/message', data: {} },
  ]), 'k3')
})

test('processed marker: an unknown comment outcome stops for a human and never posts twice', async () => {
  const repo = createRepo(memoryDomain())
  const { issue, pr } = seedTickets(repo)
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  let attempts = 0
  const forge = fakeForge({})
  forge.comment = async () => { attempts += 1; throw new Error('connection reset after request') }
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async () => ({ ok: true }) })
  const facts = { number: 9, url: 'u', state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass' }
  const first = await marker.mark(binding, issue, pr, facts)
  assert.equal(first.reason, 'comment-outcome-unknown')
  assert.equal(attempts, 1)
  assert.equal(repo.tickets.get(issue.ticketId).state, 'needs_human')
  const second = await marker.mark(binding, repo.tickets.get(issue.ticketId), pr, facts)
  assert.equal(second.reason, 'blocked')
  assert.equal(attempts, 1)
})

test('processed marker: a PR that only references an Issue never marks it processed', async () => {
  const repo = createRepo(memoryDomain())
  const { issue, pr } = seedTickets(repo)
  pr.links = [{ ticketId: issue.ticketId, relation: 'references' }]
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const forge = fakeForge({})
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async () => ({ ok: true }) })
  assert.equal(marker.linkedIssueOf(pr), null)
})

test('processed marker: an Issue whose creation CallIntent arrived late still finds its IM conversation', async () => {
  const repo = createRepo(memoryDomain())
  const { issue, pr } = seedTickets(repo)
  issue.source = { kind: 'external', actor: 'bot' }
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  await repo.calls.put('issue:c1', {
    callId: 'issue:c1', workspaceId: 'w1', runId: 'main', toolName: 'superagent_create_issue', argumentsDigest: 'x',
    expectedExternal: { number: 7 }, status: 'confirmed', receipt: { issueNumber: 7 }, inboundKey: 'dingtalk|b1|m1', createdAt: 't',
  })
  const forge = fakeForge({ state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass', url: 'u' })
  const replies = []
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async (k, t) => { replies.push(k); return { ok: true } } })
  const res = await marker.mark(binding, issue, pr, { number: 9, url: 'u', state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass' })
  assert.equal(res.done, true)
  assert.deepEqual(replies, ['dingtalk|b1|m1'])
})

test('inbound key: only the message currently being answered counts', () => {
  assert.equal(latestInboundKey([
    { role: 'user', source: { kind: 'superagent', inboundKey: 'k1' } },
    { role: 'user', source: { kind: 'user' } },
  ]), null)
  assert.equal(inboundKeyFromEvents([
    { type: 'user/message', data: { role: 'user', source: { kind: 'superagent', inboundKey: 'k1' } } },
    { type: 'user/message', data: { role: 'user', source: { kind: 'user' } } },
  ]), null)
})

test('router: an issue creation CallIntent for another repository does not attribute this Issue', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  await repo.calls.put('issue:c1', {
    callId: 'issue:c1', workspaceId: 'w1', runId: 'main', toolName: 'superagent_create_issue', argumentsDigest: 'x',
    expectedExternal: { number: 42, repository: 'other/repo' }, status: 'confirmed', receipt: { issueNumber: 42 },
    inboundKey: 'dingtalk|b1|m1', createdAt: 't',
  })
  const router = createRouter({ repo, createRun: async () => ({ runId: 'r1' }) })
  await router.handleEvent(binding, { providerEventId: 'd1', repository: 'o/r', objectType: 'issue', number: 42, kind: 'issue_opened', actor: 'bot', version: 'v1', title: 't', state: 'open', labels: [] })
  assert.equal(repo.ticketOf('w1', 'o/r', 'issue', 42).source.kind, 'external')
})

test('readiness watcher: an empty CI result is not treated as "no CI" before the grace period', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const { issue, pr } = seedTickets(repo)
  pr.createdAt = new Date(1000).toISOString()
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const forge = { async viewPr() { return { number: 9, state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'none', url: 'u' } }, async comment() { return {} }, async addLabel() {} }
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async () => ({ ok: true }) })
  const watcher = createReadinessWatcher({ repo, forgeFor: () => forge, marker, now: () => 30_000 })
  await watcher.poll()
  assert.equal(repo.tickets.get(issue.ticketId).state, 'waiting_external')
  const late = createReadinessWatcher({ repo, forgeFor: () => forge, marker, now: () => 120_000 })
  await late.poll()
  assert.equal(repo.tickets.get(issue.ticketId).state, 'processed')
})

test('afterRunEnd: a processed Issue stays processed even when an in-flight Run ends', async () => {
  const { afterRunEnd } = await import('../../src/host/core/ticket-logic.ts')
  const ticket = { ticketId: 't', objectType: 'issue', state: 'processed' }
  for (const run of [{ status: 'succeeded' }, { status: 'failed', error: 'x' }, { status: 'waiting' }, { status: 'interrupted' }]) {
    assert.equal(afterRunEnd(ticket, run, { retryLimit: 3 }).state, 'processed')
  }
})

test('afterRunEnd: a closed or merged PR ticket is not put back to waiting_external', async () => {
  const { afterRunEnd } = await import('../../src/host/core/ticket-logic.ts')
  const tickets = [
    { ticketId: 't', objectType: 'pr', state: 'closed', externalState: 'merged' },
    { ticketId: 't', objectType: 'pr', state: 'waiting_external', externalState: 'merged' },
    { ticketId: 't', objectType: 'pr', state: 'closed', externalState: 'closed' },
  ]
  for (const ticket of tickets) {
    for (const run of [{ status: 'succeeded' }, { status: 'unverified' }, { status: 'failed' }, { status: 'interrupted' }]) {
      assert.equal(afterRunEnd(ticket, run, { retryLimit: 3 }).state, 'closed')
    }
  }
})

test('router: a late pr_synchronized at the merged version does not reopen the merged ticket', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const prTicket = {
    ticketId: 'w1|o/r|pr|9', workspaceId: 'w1', objectType: 'pr', number: 9, repository: 'o/r',
    state: 'closed', externalState: 'merged', source: { kind: 'run', runId: 'r1' },
    branch: 'agent/issue-7', headSha: 'head-1', lastObservedVersion: '2026-01-01T00:00:00Z',
    labels: [], createdAt: 't', updatedAt: 't',
  }
  await repo.tickets.put(prTicket.ticketId, prTicket)
  let created = 0
  const router = createRouter({ repo, createRun: async (args) => { created += 1; return { runId: 'run-1', ...args } } })
  await router.handleEvent(binding, {
    providerEventId: 'sync-1', repository: 'o/r', objectType: 'pr', number: 9, kind: 'pr_synchronized',
    actor: 'bot', version: '2026-01-01T00:00:00Z', headSha: 'head-1', state: 'closed', merged: true,
  })
  const ticket = repo.ticketOf('w1', 'o/r', 'pr', 9)
  assert.equal(ticket.externalState, 'merged')
  assert.equal(ticket.state, 'closed')
  assert.equal(created, 0)
})

test('readiness watcher: a merged PR repairs a stale ticket and never requests a version bump', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const { issue, pr } = seedTickets(repo)
  pr.headSha = 'head-1'
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  let reads = 0
  const forge = {
    ...fakeForge({ state: 'closed', merged: true, draft: false, hasConflicts: false, ciState: 'pass', url: 'u' }),
    async getFile() { reads += 1; return '0.5.0' },
    async listTags() { reads += 1; return [{ name: 'v0.5.0', sha: 'old' }] },
  }
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async () => ({ ok: true }) })
  const ingested = []
  const watcher = createReadinessWatcher({
    repo, forgeFor: () => forge, marker, log: () => {},
    ingest: async (b, e) => ingested.push(e),
  })
  await watcher.poll()
  assert.equal(reads, 0, 'a merged PR is never version-checked')
  assert.equal(ingested.length, 0)
  assert.equal(forge.calls.comments.length, 0)
  assert.equal(forge.calls.labels.length, 0)
  const ticket = repo.tickets.get(pr.ticketId)
  assert.equal(ticket.state, 'closed')
  assert.equal(ticket.externalState, 'merged')
  assert.equal(ticket.waitReason, undefined)
  assert.equal(repo.tickets.get(issue.ticketId).state, 'waiting_external')
})

test('readiness watcher: a ticket already marked merged but still waiting is repaired without polling', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const { issue, pr } = seedTickets(repo)
  pr.externalState = 'merged'
  pr.waitReason = 'waiting for review or merge'
  pr.recoveryCondition = 'review, comment, failed check or merge'
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  let views = 0
  const forge = { async viewPr() { views += 1; return {} } }
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async () => ({ ok: true }) })
  const watcher = createReadinessWatcher({ repo, forgeFor: () => forge, marker, log: () => {} })
  await watcher.poll()
  assert.equal(views, 0)
  const ticket = repo.tickets.get(pr.ticketId)
  assert.equal(ticket.state, 'closed')
  assert.equal(ticket.externalState, 'merged')
  assert.equal(ticket.waitReason, undefined)
  assert.equal(ticket.recoveryCondition, undefined)
})

test('router: a detected conflict starts one work Run on the PR branch; identical repeated polls are deduped', async () => {
  const { conflictFixEvent } = await import('../../src/host/core/readiness.ts')
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const { issue, pr } = seedTickets(repo)
  pr.state = 'waiting_external'
  pr.branch = 'agent/issue-7'
  pr.headSha = 'head-1'
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const created = []
  const router = createRouter({ repo, createRun: async (args) => { created.push(args); return { runId: `run-${created.length}`, ...args } } })
  const facts = { state: 'open', merged: false, hasConflicts: true, headRefOid: 'head-1', baseRefOid: 'base-1', baseRefName: 'main' }
  const event = conflictFixEvent({ repository: 'o/r', prTicket: pr, facts })
  const first = await router.handleEvent(binding, event)
  assert.equal(first.admit, true)
  assert.equal(created.length, 1)
  assert.equal(created[0].ticket.ticketId, pr.ticketId)
  assert.equal(created[0].branch, 'agent/issue-7')
  assert.equal(created[0].purpose, 'work')
  // the same head/base conflict polled again is a duplicate event
  const again = await router.handleEvent(binding, event)
  assert.equal(again.duplicate, true)
  assert.equal(created.length, 1)
  // a new base commit is a new conflict fact and may start a new Run
  const moved = conflictFixEvent({ repository: 'o/r', prTicket: pr, facts: { ...facts, baseRefOid: 'base-2' } })
  const next = await router.handleEvent(binding, moved)
  assert.equal(next.admit, true)
  assert.equal(created.length, 2)
})

test('router: a base-sync event starts one work Run on the PR branch and dedupes the same (head, base)', async () => {
  const { baseSyncEvent, BASE_SYNC_EVENT_KIND } = await import('../../src/host/core/readiness.ts')
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const { issue, pr } = seedTickets(repo)
  pr.state = 'waiting_external'
  pr.branch = 'agent/issue-7'
  pr.body = 'PR description'
  pr.headSha = 'head-1'
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const created = []
  const router = createRouter({ repo, createRun: async (args) => { created.push(args); return { runId: `run-${created.length}`, ...args } } })
  const facts = { state: 'open', merged: false, draft: false, hasConflicts: false, headRefOid: 'head-1', headRefName: 'agent/issue-7', baseRefOid: 'base-1', baseRefName: 'main' }
  const event = baseSyncEvent({ repository: 'o/r', prTicket: pr, facts })
  assert.equal(event.kind, BASE_SYNC_EVENT_KIND)
  const first = await router.handleEvent(binding, event)
  assert.equal(first.admit, true)
  assert.equal(created.length, 1)
  assert.equal(created[0].ticket.ticketId, pr.ticketId)
  assert.equal(created[0].branch, 'agent/issue-7')
  assert.equal(created[0].purpose, 'work')
  assert.equal(repo.tickets.get(pr.ticketId).body, 'PR description', 'the synthetic body never overwrites the PR body')
  // Re-poll of the same head and base is a duplicate: no second Run.
  const again = await router.handleEvent(binding, event)
  assert.equal(again.duplicate, true)
  assert.equal(created.length, 1)
  // A new base commit asks again.
  const moved = baseSyncEvent({ repository: 'o/r', prTicket: pr, facts: { ...facts, baseRefOid: 'base-2' } })
  assert.notEqual(moved.providerEventId, event.providerEventId)
  const next = await router.handleEvent(binding, moved)
  assert.equal(next.admit, true)
  assert.equal(created.length, 2)
})

test('router: a base-sync event on a merged PR is never scheduled', async () => {
  const { baseSyncEvent } = await import('../../src/host/core/readiness.ts')
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const { issue, pr } = seedTickets(repo)
  pr.state = 'closed'
  pr.externalState = 'merged'
  pr.branch = 'agent/issue-7'
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  let runs = 0
  const router = createRouter({ repo, createRun: async () => { runs += 1; return { runId: 'r' } } })
  const event = baseSyncEvent({ repository: 'o/r', prTicket: pr, facts: { state: 'open', merged: false, headRefOid: 'head-1', baseRefOid: 'base-1', baseRefName: 'main' } })
  const result = await router.handleEvent(binding, event)
  assert.equal(result.admit, false)
  assert.equal(runs, 0)
})

test('router: a synthetic event reporting a terminal PR is refused and repairs the local Ticket', async () => {
  const { baseSyncEvent, conflictFixEvent } = await import('../../src/host/core/readiness.ts')
  for (const [kind, facts, expected] of [
    ['base-sync', { state: 'open', merged: false, headRefOid: 'head-1', baseRefOid: 'base-1', baseRefName: 'main' }, 'merged'],
    ['conflict', { state: 'open', merged: false, headRefOid: 'head-1', baseRefOid: 'base-1', baseRefName: 'main' }, 'closed'],
  ]) {
    const repo = createRepo(memoryDomain())
    await repo.bindings.put('w1', binding)
    const { issue, pr } = seedTickets(repo)
    pr.branch = 'agent/issue-7'
    pr.headSha = 'head-1'
    await repo.tickets.put(issue.ticketId, issue)
    await repo.tickets.put(pr.ticketId, pr)
    let runs = 0
    const router = createRouter({ repo, createRun: async () => { runs += 1; return { runId: 'r' } } })
    const build = kind === 'base-sync' ? baseSyncEvent : conflictFixEvent
    const event = build({ repository: 'o/r', prTicket: pr, facts })
    // The local Ticket still says open; the event itself carries the terminal
    // state the poller observed (issue #219).
    await repo.tickets.put(pr.ticketId, { ...repo.tickets.get(pr.ticketId), lastObservedVersion: event.version })
    const result = await router.handleEvent(binding, { ...event, state: expected })
    assert.equal(result.admit, false, kind)
    assert.equal(result.reason, 'pr-not-open', kind)
    assert.equal(runs, 0, kind)
    const ticket = repo.tickets.get(pr.ticketId)
    assert.equal(ticket.externalState, expected, kind)
    assert.equal(ticket.state, 'closed', kind)
  }
})

test('router: a base-sync Run on a branch shared by two tickets waits (branch-busy) instead of racing', async () => {
  const { baseSyncEvent } = await import('../../src/host/core/readiness.ts')
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const { issue, pr } = seedTickets(repo)
  pr.branch = 'agent/issue-7'
  pr.headSha = 'head-1'
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  // Another ticket is actively working on the same branch.
  await repo.tickets.put('w1|o/r|issue|8', {
    ticketId: 'w1|o/r|issue|8', workspaceId: 'w1', objectType: 'issue', number: 8, repository: 'o/r',
    state: 'tracking', labels: [], links: [], source: { kind: 'external' }, createdAt: 't', updatedAt: 't',
  })
  await repo.runs.put('busy-run', {
    runId: 'busy-run', workspaceId: 'w1', ticketId: 'w1|o/r|issue|8', triggerEventIds: [],
    sessionId: '', branch: 'agent/issue-7', status: 'running', startedAt: 't',
  })
  let runs = 0
  const router = createRouter({ repo, createRun: async (args) => { runs += 1; return { runId: `r${runs}`, ...args } } })
  const event = baseSyncEvent({ repository: 'o/r', prTicket: pr, facts: { state: 'open', headRefOid: 'head-1', baseRefOid: 'base-1', baseRefName: 'main' } })
  const result = await router.handleEvent(binding, event)
  assert.equal(result.admit, false)
  assert.equal(result.reason, 'branch-busy')
  assert.equal(runs, 0)
  // The active Run finishes and the branch frees up.
  await repo.runs.put('busy-run', { ...repo.runs.get('busy-run'), status: 'succeeded', endedAt: 't2' })
  await repo.tickets.put(pr.ticketId, { ...repo.tickets.get(pr.ticketId), state: 'waiting_external' })
  const next = await router.handleEvent(binding, { ...event, providerEventId: `${event.providerEventId}:retry` })
  assert.equal(next.admit, true)
  assert.equal(runs, 1)
})

test('readiness watcher: a sync push that leaves CI pending is not marked processed until CI passes on the new head', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const { issue, pr } = seedTickets(repo)
  pr.headSha = 'head-1'
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  let current = {
    state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass', url: 'u',
    headRefOid: 'head-1', headRefName: 'agent/issue-7', baseRefName: 'main', baseRefOid: 'base-1', behindBase: true,
  }
  const forge = {
    ...fakeForge({ state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass', url: 'u' }),
    async viewPr() { return { number: 9, ...current } },
    async getFile(repoArg, path, ref) { return ref === 'main' ? '0.5.0' : '0.6.0' },
    async listTags() { return [{ name: 'v0.5.0', sha: 'old' }] },
  }
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async () => ({ ok: true }) })
  const ingested = []
  const watcher = createReadinessWatcher({ repo, forgeFor: () => forge, marker, ingest: async (b, e) => ingested.push(e) })
  await watcher.poll()
  assert.equal(ingested[0].kind, 'pr_base_sync')
  // Worker pushed the merge commit; CI now runs on the new head and is pending.
  current = { ...current, headRefOid: 'head-2', behindBase: false, ciState: 'pending' }
  await repo.tickets.put(pr.ticketId, { ...repo.tickets.get(pr.ticketId), headSha: 'head-2' })
  await watcher.poll()
  assert.equal(repo.tickets.get(issue.ticketId).state, 'waiting_external', 'pending CI on the synced head is not ready')
  // CI finished on the new head.
  current = { ...current, ciState: 'pass' }
  await watcher.poll()
  assert.equal(repo.tickets.get(issue.ticketId).state, 'processed')
})

test('readiness watcher: a merged PR repairs its ticket even when the linked Issue is already closed', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const { issue, pr } = seedTickets(repo)
  issue.state = 'closed'
  issue.externalState = 'closed'
  pr.waitReason = 'waiting for review or merge'
  pr.recoveryCondition = 'review, comment, failed check or merge'
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const forge = fakeForge({ state: 'closed', merged: true, draft: false, hasConflicts: false, ciState: 'pass', url: 'u' })
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async () => ({ ok: true }) })
  const watcher = createReadinessWatcher({ repo, forgeFor: () => forge, marker, log: () => {} })
  await watcher.poll()
  assert.deepEqual(forge.calls.views, [9], 'the PR is still queried')
  const ticket = repo.tickets.get(pr.ticketId)
  assert.equal(ticket.state, 'closed')
  assert.equal(ticket.externalState, 'merged')
  assert.equal(ticket.waitReason, undefined)
  assert.equal(ticket.recoveryCondition, undefined)
  assert.equal(repo.tickets.get(issue.ticketId).state, 'closed')
})

test('service: a pending comment survives a newer label event when pending events are merged into one Run', async () => {
  const domain = memoryDomain()
  const ctx = {
    get: (name) => name === 'subprocess'
      ? {
        spawn({ argv }) {
          const out = argv.join(' ').includes('api user') ? JSON.stringify({ login: 'alice' }) : ''
          return {
            done: Promise.resolve({ exitCode: 0 }),
            collected: { stdout: { readFrom: () => ({ text: out }) }, stderr: { readFrom: () => ({ text: '' }) } },
          }
        },
      }
      : undefined,
    on: () => () => {},
    logger: { info() {} },
    storageDomain: { open: async () => domain },
    workspaceRegistry: { create: async () => ({ id: 'w1' }) },
    agents: { get: () => undefined, list: () => [] },
    workingDirectory: { get: () => undefined, set: async () => {} },
    sessionController: { create: async () => ({ sessionId: 'main-1' }), resolveAgent: async () => ({ agent: {} }) },
    agentPresets: { list: async () => [], mount: async () => {} },
  }
  const config = {
    pollIntervalMs: 0, readinessPollMs: 0,
    workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github' }],
  }
  const service = await createService({ ctx, config, log: () => {}, adapters: new Map() })
  await service.syncBindings()
  const target = {
    ticketId: 'w1|o/r|issue|7', workspaceId: 'w1', objectType: 'issue', number: 7, repository: 'o/r',
    state: 'waiting_external', externalState: 'open', waitReason: 'waiting for PR review',
    labels: [], links: [], createdAt: 't', updatedAt: 't',
  }
  const other = {
    ticketId: 'w1|o/r|issue|8', workspaceId: 'w1', objectType: 'issue', number: 8, repository: 'o/r',
    state: 'tracking', externalState: 'open', labels: [], links: [], createdAt: 't', updatedAt: 't',
  }
  await service.repo.tickets.put(target.ticketId, target)
  await service.repo.tickets.put(other.ticketId, other)
  const eventRecord = (delivery, kind, receivedAt, payload) => ({
    eventId: `w1|${delivery}`, workspaceId: 'w1', providerEventId: delivery, kind,
    objectType: 'issue', number: 7, actor: 'alice', version: receivedAt,
    payloadHash: delivery, receivedAt, status: 'pending',
    payload: {
      providerEventId: delivery, repository: 'o/r', objectType: 'issue', number: 7, kind,
      actor: 'alice', labels: [], version: receivedAt, state: 'open', ...payload,
    },
  })
  await service.repo.events.put('w1|poll-c', eventRecord('poll-c', 'issue_commented', '2026-01-01T00:01:00Z', {
    body: 'please change the behaviour', commentId: 'c1',
  }))
  await service.repo.events.put('w1|poll-l', eventRecord('poll-l', 'issue_labeled', '2026-01-01T00:02:00Z', {
    body: '',
  }))
  // The Run on the other ticket ends and triggers re-evaluation of the
  // pending events; stub the Executor so the test stays at the service seam.
  await service.repo.runs.put('trigger-run', {
    runId: 'trigger-run', workspaceId: 'w1', ticketId: other.ticketId, triggerEventIds: [],
    sessionId: '', branch: 'agent/issue-8', status: 'queued', startedAt: 't',
  })
  service.runner.execute = async (runId) => {
    const run = service.repo.runOf(runId)
    if (run) await service.repo.runs.put(runId, { ...run, status: 'succeeded', endedAt: new Date().toISOString() })
    return 'succeeded'
  }
  service.pump('w1')
  for (let i = 0; i < 50 && service.repo.runsOfTicket(target.ticketId).length === 0; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  const runs = service.repo.runsOfTicket(target.ticketId)
  assert.equal(runs.length, 1)
  assert.equal(runs[0].branch, 'agent/issue-7')
  const ticket = service.repo.tickets.get(target.ticketId)
  assert.equal(ticket.state, 'tracking')
  assert.deepEqual(ticket.comments.map(comment => comment.body), ['please change the behaviour'])
  assert.equal(service.repo.eventOf('w1', 'poll-c').status, 'handled')
})

test('readiness watcher: a conflicting external PR gets one comment per head and no Run', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const { issue, pr } = seedTickets(repo)
  pr.source = { kind: 'external', actor: 'alice' }
  pr.headSha = 'head-1'
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  let facts = {
    number: 9, state: 'open', merged: false, draft: false, hasConflicts: true, ciState: 'pass', url: 'u',
    headRefOid: 'head-1', baseRefOid: 'base-1', headRefName: 'docs/x', baseRefName: 'main',
  }
  const forge = {
    calls: { comments: [], labels: [] },
    async viewPr() { return { ...facts } },
    async comment(repoArg, number, body, opts) { this.calls.comments.push({ repo: repoArg, number, body, opts }); return { id: 7, url: 'c7' } },
    async addLabel() { this.calls.labels.push(1); return [] },
  }
  const ingested = []
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async () => ({ ok: true }) })
  const watcher = createReadinessWatcher({ repo, forgeFor: () => forge, marker, ingest: async (b, e) => ingested.push(e) })
  await watcher.poll()
  assert.equal(ingested.length, 0, 'an external PR never starts a write Run')
  assert.equal(forge.calls.comments.length, 1)
  assert.equal(forge.calls.comments[0].number, 9)
  assert.equal(forge.calls.comments[0].opts.objectType, 'pr')
  assert.match(forge.calls.comments[0].body, /main/)
  assert.match(forge.calls.comments[0].body, /conflict/i)
  const callIds = [...repo.calls.entries()].map(([id]) => id)
  assert.equal(callIds.length, 1, 'the comment is guarded by a CallIntent')

  // Same (head, base) polled again: no second comment.
  await watcher.poll()
  assert.equal(forge.calls.comments.length, 1)

  // A new base commit while the head is unchanged does not ask again.
  facts = { ...facts, baseRefOid: 'base-2' }
  await watcher.poll()
  assert.equal(forge.calls.comments.length, 1)

  // A new head while still conflicting asks again.
  facts = { ...facts, headRefOid: 'head-2', baseRefOid: 'base-2' }
  await repo.tickets.put(pr.ticketId, { ...repo.tickets.get(pr.ticketId), headSha: 'head-2' })
  await watcher.poll()
  assert.equal(forge.calls.comments.length, 2)
  assert.equal(ingested.length, 0)
  assert.equal(forge.calls.labels.length, 0)
})

test('readiness watcher: an external PR behind its base gets a comment and reviewExternalPr: false disables it', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const { issue, pr } = seedTickets(repo)
  pr.source = { kind: 'external', actor: 'alice' }
  pr.headSha = 'head-1'
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const forge = {
    calls: { comments: [] },
    async viewPr() {
      return {
        number: 9, state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass', url: 'u',
        headRefOid: 'head-1', baseRefOid: 'base-1', headRefName: 'docs/x', baseRefName: 'main', behindBase: true,
      }
    },
    async comment(repoArg, number, body, opts) { this.calls.comments.push({ number, body, opts }); return { id: 2, url: 'c2' } },
  }
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async () => ({ ok: true }) })
  const watcher = createReadinessWatcher({ repo, forgeFor: () => forge, marker })
  await watcher.poll()
  assert.equal(forge.calls.comments.length, 1)
  assert.match(forge.calls.comments[0].body, /behind/i)
  assert.equal(forge.calls.comments[0].opts.objectType, 'pr')

  // The workspace switches external review off: no comment for a new base.
  await repo.bindings.put('w1', { ...binding, policy: { ...policy, reviewExternalPr: false } })
  await repo.tickets.put(pr.ticketId, { ...repo.tickets.get(pr.ticketId), headSha: 'head-2' })
  forge.viewPr = async () => ({
    number: 9, state: 'open', merged: false, draft: false, hasConflicts: true, ciState: 'pass', url: 'u',
    headRefOid: 'head-2', baseRefOid: 'base-3', headRefName: 'docs/x', baseRefName: 'main',
  })
  await watcher.poll()
  assert.equal(forge.calls.comments.length, 1)
})

test('readiness watcher: an external PR is notified once per head, not per base move or conflict/behind switch', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const { issue, pr } = seedTickets(repo)
  pr.source = { kind: 'external', actor: 'alice' }
  pr.headSha = 'head-1'
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  let current = {
    number: 9, state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass', url: 'u',
    headRefOid: 'head-1', baseRefOid: 'base-1', headRefName: 'docs/x', baseRefName: 'main', behindBase: true,
  }
  const forge = {
    calls: { comments: [] },
    async viewPr() { return current },
    async comment(repoArg, number, body, opts) { this.calls.comments.push({ number, body, opts }); return { id: 2, url: 'c2' } },
  }
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async () => ({ ok: true }) })
  const watcher = createReadinessWatcher({ repo, forgeFor: () => forge, marker })

  // Same head, base moves twice: only one comment.
  await watcher.poll()
  assert.equal(forge.calls.comments.length, 1)
  current = { ...current, baseRefOid: 'base-2' }
  await watcher.poll()
  current = { ...current, baseRefOid: 'base-3' }
  await watcher.poll()
  assert.equal(forge.calls.comments.length, 1)

  // The same head switching from behind to conflict does not comment again.
  current = { ...current, behindBase: false, hasConflicts: true }
  await watcher.poll()
  assert.equal(forge.calls.comments.length, 1)

  // A new head that is still stale asks again.
  await repo.tickets.put(pr.ticketId, { ...repo.tickets.get(pr.ticketId), headSha: 'head-2' })
  current = { ...current, headRefOid: 'head-2', hasConflicts: false, behindBase: true }
  await watcher.poll()
  assert.equal(forge.calls.comments.length, 2)
  assert.match(forge.calls.comments[1].body, /behind/i)

  // A new head that is clean is not commented on; a conflict on it comments once.
  await repo.tickets.put(pr.ticketId, { ...repo.tickets.get(pr.ticketId), headSha: 'head-3' })
  current = { ...current, headRefOid: 'head-3', behindBase: false, hasConflicts: false }
  await watcher.poll()
  assert.equal(forge.calls.comments.length, 2)
  current = { ...current, hasConflicts: true }
  await watcher.poll()
  assert.equal(forge.calls.comments.length, 3)
  assert.match(forge.calls.comments[2].body, /conflict/i)
})

test('service: a second round notifies the IM conversation again while the same round stays deduplicated', async () => {
  const domain = memoryDomain()
  const ghCalls = []
  const ctx = {
    get: (name) => name === 'subprocess'
      ? {
        spawn({ argv }) {
          ghCalls.push(argv)
          const command = argv.join(' ')
          let out = ''
          if (command.includes('api user')) out = JSON.stringify({ login: 'bot' })
          else if (command.includes('/comments')) out = JSON.stringify({ id: 41, html_url: 'https://x.test/c/41' })
          else if (command.includes('/labels')) out = '[]'
          return {
            done: Promise.resolve({ exitCode: 0 }),
            collected: { stdout: { readFrom: () => ({ text: out }) }, stderr: { readFrom: () => ({ text: '' }) } },
          }
        },
      }
      : undefined,
    on: () => () => {},
    logger: { info() {} },
    storageDomain: { open: async () => domain },
    workspaceRegistry: { create: async () => ({ id: 'w1' }) },
    agents: { get: () => undefined, list: () => [] },
    workingDirectory: { get: () => undefined, set: async () => {} },
    sessionController: { create: async () => ({ sessionId: 'main-1' }), resolveAgent: async () => ({ agent: {} }) },
    agentPresets: { list: async () => [], mount: async () => {} },
  }
  const config = {
    pollIntervalMs: 0, readinessPollMs: 0,
    workspaces: [{
      workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github',
      bot: { botId: 'b1', platform: 'dingtalk', clientId: 'APPKEY', clientSecret: 'APPSECRET', enabled: true },
    }],
  }
  const sent = []
  const adapter = {
    platform: 'dingtalk', async start() {}, async stop() {},
    async send(bot, target, text) { sent.push({ bot, target, text }); return { messageId: `m-${sent.length}` } },
    status: () => 'running',
  }
  const service = await createService({ ctx, config, log: () => {}, adapters: new Map([['dingtalk', adapter]]) })
  await service.syncBindings()
  const bindingRow = service.repo.bindingOf('w1')
  const { issue, pr } = seedTickets(service.repo)
  await service.repo.tickets.put(issue.ticketId, issue)
  await service.repo.tickets.put(pr.ticketId, pr)
  await service.repo.inbound.put('dingtalk|b1|m1', {
    key: 'dingtalk|b1|m1', platform: 'dingtalk', botId: 'b1', workspaceId: 'w1',
    conversationId: 'dm-c1', senderId: 'u1', text: '导出 PDF', replyTarget: { kind: 'dingtalk' },
    receivedAt: 't', state: 'done',
  })
  const head1 = { number: 9, url: 'https://x.test/o/r/pull/9', state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass', headRefOid: 'abcdef1234567890' }
  const first = await service.marker.mark(bindingRow, issue, pr, head1)
  assert.equal(first.done, true)
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /abcdef1/)

  // Same round, polled again: nothing is sent or posted again.
  const again = await service.marker.mark(bindingRow, service.repo.tickets.get(issue.ticketId), pr, head1)
  assert.equal(again.reason, 'already-processed')
  assert.equal(sent.length, 1)

  // A revived Issue finishes new work in run-2; the same failure-free round
  // notifies the conversation and comments again, the label stays single.
  await service.repo.runs.put('run-1', {
    runId: 'run-1', workspaceId: 'w1', ticketId: issue.ticketId, triggerEventIds: [], sessionId: '',
    branch: 'agent/issue-7', purpose: 'work', status: 'succeeded', startedAt: '2026-01-01T00:00:00.000Z',
  })
  await service.repo.runs.put('run-2', {
    runId: 'run-2', workspaceId: 'w1', ticketId: issue.ticketId, triggerEventIds: [], sessionId: '',
    branch: 'agent/issue-7', purpose: 'work', status: 'succeeded', startedAt: '2026-01-02T00:00:00.000Z',
  })
  const cleared = { ...service.repo.tickets.get(issue.ticketId) }
  delete cleared.processed
  await service.repo.tickets.put(issue.ticketId, { ...cleared, state: 'tracking' })
  const head2 = { ...head1, headRefOid: 'fedcba9876543210' }
  const second = await service.marker.mark(bindingRow, service.repo.tickets.get(issue.ticketId), pr, head2)
  assert.equal(second.done, true)
  assert.equal(sent.length, 2, 'the IM conversation is notified again for the new round')
  assert.match(sent[1].text, /fedcba9/)
  assert.equal(service.repo.tickets.get(issue.ticketId).processed.round, 'run-2')
  const commentPosts = ghCalls.filter(argv => argv.join(' ').includes('/issues/7/comments')).length
  const labelPosts = ghCalls.filter(argv => argv.join(' ').includes('/issues/7/labels') && argv.join(' ').includes('labels[]=已处理')).length
  assert.equal(commentPosts, 2, 'a new round posts a new processed comment')
  assert.equal(labelPosts, 1, 'the processed label is added only once')

  // Re-polling the same round after the second notification never repeats it.
  const third = await service.marker.mark(bindingRow, service.repo.tickets.get(issue.ticketId), pr, head2)
  assert.equal(third.reason, 'already-processed')
  assert.equal(sent.length, 2)
})

test('readiness watcher: an edit on a processed Issue revives it and notifies again after the new round is ready', async () => {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const { issue, pr } = seedTickets(repo)
  pr.headSha = 'head-1'
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const facts = { state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass', url: 'u', headRefOid: 'head-1' }
  const forge = fakeForge(facts)
  const replies = []
  const marker = createProcessedMarker({ repo, forgeFor: () => forge, sendReply: async (k, t) => { replies.push(t); return { ok: true } } })
  const watcher = createReadinessWatcher({ repo, forgeFor: () => forge, marker, log: () => {} })
  const created = []
  const router = createRouter({
    repo,
    createRun: async (args) => {
      const run = {
        runId: 'run-2', workspaceId: 'w1', ticketId: args.ticket.ticketId, triggerEventIds: [],
        sessionId: '', purpose: args.purpose, status: 'queued', startedAt: '2026-01-02T00:00:00.000Z',
      }
      created.push(run)
      await repo.runs.put(run.runId, run)
      return run
    },
  })
  await repo.runs.put('run-1', {
    runId: 'run-1', workspaceId: 'w1', ticketId: issue.ticketId, triggerEventIds: [], sessionId: '',
    branch: 'agent/issue-7', purpose: 'work', status: 'succeeded', startedAt: '2026-01-01T00:00:00.000Z',
  })
  await watcher.poll()
  assert.equal(repo.tickets.get(issue.ticketId).state, 'processed')
  assert.equal(forge.calls.comments.length, 1)
  assert.equal(replies.length, 1)
  const edited = await router.handleEvent(binding, {
    providerEventId: 'update:u1', kind: 'issue_edited', repository: 'o/r', objectType: 'issue', number: 7,
    actor: 'alice', title: '导出 PDF v2', body: '补充一页', labels: issue.labels, state: 'open', version: 'v2',
  })
  assert.equal(edited.admit, true)
  assert.equal(created[0].purpose, 'work')
  assert.equal(repo.tickets.get(issue.ticketId).state, 'tracking')
  assert.equal(repo.tickets.get(issue.ticketId).processed, undefined)
  // The edited round is still being worked on: readiness waits for the Run.
  await watcher.poll()
  assert.equal(repo.tickets.get(issue.ticketId).state, 'tracking')
  // The Worker pushed head-2, the Run ended and CI passes: the new round is
  // notified again (comment + IM reply), the label is not re-added.
  await repo.runs.put('run-2', { ...created[0], status: 'succeeded' })
  facts.headRefOid = 'head-2'
  await watcher.poll()
  assert.equal(repo.tickets.get(issue.ticketId).state, 'processed')
  assert.equal(repo.tickets.get(issue.ticketId).processed.round, 'run-2')
  assert.equal(forge.calls.comments.length, 2)
  assert.equal(forge.calls.labels.length, 1)
  assert.equal(replies.length, 2)
  assert.match(replies[1], /head-2/)
  // Re-polling the notified round never duplicates it.
  await watcher.poll()
  assert.equal(forge.calls.comments.length, 2)
  assert.equal(replies.length, 2)
})
