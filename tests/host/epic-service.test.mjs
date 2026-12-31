import test from 'node:test'
import assert from 'node:assert/strict'
import { createRepo } from '../../src/host/store/repo.ts'
import { createEpicOrchestrator } from '../../src/host/core/epic-service.ts'
import { ticketKey } from '../../src/host/store/domain.ts'
import { subByKey } from '../../src/host/core/epic.ts'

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
  triggerLabels: ['ready-for-agent'], allowedIdentities: [], maxConcurrency: 2, retryLimit: 3,
  agentPreset: 'standard', worktreeDir: '.worktrees', baseBranch: 'main',
}
const binding = {
  workspaceId: 'w1', workspacePath: '/tmp/w1',
  project: { forge: 'github', host: 'github.com', repository: 'o/r' },
  enabled: true, policy, createdAt: 't',
}

/** A forge whose issues and PRs are plain in-memory records. */
function fakeForge({ prs = new Map(), mergeResult = () => ({ merged: true, sha: 'mergesha' }) } = {}) {
  const issues = []
  const comments = []
  let nextIssue = 100
  return {
    issues, comments, prs,
    async createIssue(_repo, { title, body }) {
      nextIssue += 1
      issues.push({ number: nextIssue, title, body, url: `https://x/issues/${nextIssue}` })
      return { number: nextIssue, url: `https://x/issues/${nextIssue}` }
    },
    async comment(_repo, number, body) {
      comments.push({ number, body })
      return { id: comments.length, url: `https://x/comment/${comments.length}` }
    },
    async findPrForBranch(_repo, branch) {
      return [...prs.values()].filter(pr => pr.headRefName === branch)
    },
    async viewPr(_repo, number) {
      return prs.get(number) ?? null
    },
    async mergePr(_repo, number) {
      const result = mergeResult(number)
      if (result.merged) {
        const pr = prs.get(number)
        if (pr) prs.set(number, { ...pr, merged: true, state: 'merged' })
      }
      return result
    },
  }
}

/** An Epic Issue Ticket, the state a plan turn starts from. */
async function epicFixture({ forge = fakeForge() } = {}) {
  const repo = createRepo(memoryDomain())
  await repo.bindings.put('w1', binding)
  const now = 't0'
  const ticket = {
    ticketId: ticketKey('w1', 'o/r', 'issue', 215), workspaceId: 'w1', objectType: 'issue',
    number: 215, repository: 'o/r', state: 'pending', title: 'Epic', body: 'Do the thing.',
    labels: [], externalState: 'open', source: { kind: 'agent' }, links: [],
    branch: 'agent/issue-215', createdAt: now, updatedAt: now,
  }
  await repo.tickets.put(ticket.ticketId, ticket)
  const runs = []
  const orchestrator = createEpicOrchestrator({
    repo, forgeFor: () => forge,
    scheduleEpicRun: async ({ epic, turn }) => {
      const run = { runId: `epicrun-${runs.length}`, purpose: 'epic', turn, ticketId: epic.ticketId, workspaceId: 'w1', branch: epic.branch }
      runs.push(run)
      await repo.runs.put(run.runId, { ...run, status: 'queued', triggerEventIds: [], sessionId: '', startedAt: 't' })
      return run
    },
    scheduleSubRun: async ({ epic, sub }) => {
      const run = { runId: `subrun-${runs.length}`, purpose: 'work', ticketId: sub.ticketId, workspaceId: 'w1', branch: `agent/issue-${sub.number}` }
      runs.push(run)
      await repo.runs.put(run.runId, { ...run, status: 'queued', triggerEventIds: [], sessionId: '', startedAt: 't' })
      return run
    },
  })
  return { repo, forge, ticket, orchestrator, runs }
}

const PLAN = [
  { key: '01', title: 'Extract the store', body: 'Move persistence behind one module.' },
  { key: '02', title: 'Add the CLI flag' },
  { key: '03', title: 'Wire the service', dependsOn: ['01'] },
]

test('plan creates one ordinary Issue and Ticket per sub and links them to the Epic', async () => {
  const { repo, forge, ticket, orchestrator } = await epicFixture()
  const result = await orchestrator.plan({ binding, ticket, run: { runId: 'run-1', sessionId: 'session-1' }, subs: PLAN })
  assert.equal(result.subs.length, 3)
  assert.equal(forge.issues.length, 3)
  const epic = repo.epicOfTicket('w1', ticket.ticketId)
  assert.equal(epic.state, 'running')
  assert.equal(epic.sessionId, 'session-1')
  assert.equal(epic.branch, 'agent/issue-215')
  // Every sub is a normal Ticket the existing Worker path already understands.
  for (const sub of epic.subs) {
    const subTicket = repo.tickets.get(sub.ticketId)
    assert.equal(subTicket.objectType, 'issue')
    assert.equal(subTicket.state, 'pending')
    assert.equal(subTicket.branch, `agent/issue-${subTicket.number}`)
    assert.equal(subTicket.source.kind, 'agent')
    assert.deepEqual(subTicket.links, [{ ticketId: ticket.ticketId, relation: 'sub-of' }])
  }
  // The sub Issues name the Epic branch as their PR target.
  assert.match(forge.issues[2].body, /cut from the Epic branch `agent\/issue-215`/)
  assert.match(forge.issues[2].body, /Depends on: 01\./)
  // The Epic records them from its side too.
  const epicTicket = repo.tickets.get(ticket.ticketId)
  assert.equal(epicTicket.links.filter(link => link.relation === 'has-sub').length, 3)
})

test('plan refuses a second call once the Epic has its own pull request', async () => {
  const { repo, ticket, orchestrator } = await epicFixture()
  await orchestrator.plan({ binding, ticket, run: { runId: 'run-1', sessionId: 's1' }, subs: PLAN })
  const epic = repo.epicOfTicket('w1', ticket.ticketId)
  await repo.epics.put(`${epic.workspaceId}|${epic.ticketId}`, { ...epic, state: 'pr_open' })
  await assert.rejects(
    () => orchestrator.plan({ binding, ticket, run: { runId: 'run-2' }, subs: PLAN }),
    /already pr_open and cannot be replanned/,
  )
})

test('plan rejects an invalid graph before creating any Issue', async () => {
  const { forge, ticket, orchestrator } = await epicFixture()
  await assert.rejects(
    () => orchestrator.plan({
      binding, ticket, run: { runId: 'run-1' },
      subs: [{ key: '01', title: 'a', dependsOn: ['02'] }, { key: '02', title: 'b', dependsOn: ['01'] }],
    }),
    /cycle/,
  )
  assert.equal(forge.issues.length, 0)
})

test('a replan keeps the Issues of subs that already started', async () => {
  const { repo, forge, ticket, orchestrator } = await epicFixture()
  await orchestrator.plan({ binding, ticket, run: { runId: 'run-1', sessionId: 's1' }, subs: PLAN })
  const before = repo.epicOfTicket('w1', ticket.ticketId)
  const started = before.subs.map(sub => ({ ...sub, state: sub.key === '01' ? 'running' : sub.state }))
  await repo.epics.put(`w1|${ticket.ticketId}`, { ...before, subs: started })
  const result = await orchestrator.plan({
    binding, ticket, run: { runId: 'run-2', sessionId: 's1' },
    subs: [{ ...PLAN[0], title: 'Extract the store (renamed)' }, PLAN[1], PLAN[2]],
  })
  // A replan reuses every sub's existing Issue; nothing is created again.
  assert.equal(forge.issues.length, 3)
  const epic = repo.epicOfTicket('w1', ticket.ticketId)
  assert.equal(subByKey(epic, '01').state, 'running')
  assert.equal(subByKey(epic, '01').number, result.subs[0].number)
  assert.equal(subByKey(epic, '01').title, 'Extract the store (renamed)')
})

test('tick dispatches the plan turn for an Epic with no subs', async () => {
  const { repo, ticket, orchestrator, runs } = await epicFixture()
  await orchestrator.plan({ binding, ticket, run: { runId: 'run-1', sessionId: 's1' }, subs: PLAN })
  // Drop the plan back to planning, as if the plan turn never landed.
  const epic = repo.epicOfTicket('w1', ticket.ticketId)
  await repo.epics.put(`w1|${ticket.ticketId}`, { ...epic, state: 'planning', subs: [] })
  await orchestrator.tick(binding)
  assert.equal(runs.length, 1)
  assert.equal(runs[0].turn, 'plan')
})

test('tick dispatches only the subs whose dependencies are merged', async () => {
  const { ticket, orchestrator, runs } = await epicFixture()
  await orchestrator.plan({ binding, ticket, run: { runId: 'run-1', sessionId: 's1' }, subs: PLAN })
  await orchestrator.tick(binding)
  // 01 and 02 are independent; 03 waits for 01.
  assert.deepEqual(runs.filter(run => run.purpose === 'work').map(run => run.ticketId).sort(),
    [ticketKey('w1', 'o/r', 'issue', 101), ticketKey('w1', 'o/r', 'issue', 102)].sort())
  // A second tick does not double-dispatch while those Runs are active.
  const count = runs.length
  await orchestrator.tick(binding)
  assert.equal(runs.length, count)
})

test('a merged sub wakes its dependent on the next tick', async () => {
  const { repo, ticket, orchestrator, runs } = await epicFixture()
  await orchestrator.plan({ binding, ticket, run: { runId: 'run-1', sessionId: 's1' }, subs: PLAN })
  const epic = repo.epicOfTicket('w1', ticket.ticketId)
  const one = subByKey(epic, '01')
  await repo.epics.put(`w1|${ticket.ticketId}`, {
    ...epic,
    subs: epic.subs.map(sub => sub.key === '01' ? { ...sub, state: 'merged' } : sub),
  })
  await orchestrator.tick(binding)
  assert.ok(runs.some(run => run.ticketId === ticketKey('w1', 'o/r', 'issue', one.number + 2)),
    '03 is dispatched once 01 merged')
})

test('onRunEnd records the sub pull request and moves the sub to awaiting review', async () => {
  const forge = fakeForge()
  const { repo, ticket, orchestrator } = await epicFixture({ forge })
  await orchestrator.plan({ binding, ticket, run: { runId: 'run-1', sessionId: 's1' }, subs: PLAN })
  const epic = repo.epicOfTicket('w1', ticket.ticketId)
  const one = subByKey(epic, '01')
  forge.prs.set(7, {
    number: 7, url: 'https://x/pr/7', headRefName: `agent/issue-${one.number}`,
    state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass', headRefOid: 'sha7',
  })
  await orchestrator.onRunEnd({
    runId: 'subrun-1', workspaceId: 'w1', ticketId: one.ticketId, branch: `agent/issue-${one.number}`,
    purpose: 'work', status: 'succeeded',
  })
  const after = subByKey(repo.epicOfTicket('w1', ticket.ticketId), '01')
  assert.equal(after.state, 'awaiting_review')
  assert.equal(after.prNumber, 7)
  assert.equal(after.headSha, 'sha7')
})

test('a sub Run that succeeded without a pull request needs a decision', async () => {
  const { repo, ticket, orchestrator } = await epicFixture()
  await orchestrator.plan({ binding, ticket, run: { runId: 'run-1', sessionId: 's1' }, subs: PLAN })
  const one = subByKey(repo.epicOfTicket('w1', ticket.ticketId), '01')
  await orchestrator.onRunEnd({
    runId: 'subrun-1', workspaceId: 'w1', ticketId: one.ticketId,
    branch: `agent/issue-${one.number}`, purpose: 'work', status: 'succeeded',
  })
  const after = subByKey(repo.epicOfTicket('w1', ticket.ticketId), '01')
  assert.equal(after.state, 'rework')
  assert.match(after.error, /pull request/)
})

test('a sub Run cut off by a planned plugin stop stays running instead of becoming a rework', async () => {
  const { repo, ticket, orchestrator } = await epicFixture()
  await orchestrator.plan({ binding, ticket, run: { runId: 'run-1', sessionId: 's1' }, subs: PLAN })
  await orchestrator.tick(binding)
  const one = subByKey(repo.epicOfTicket('w1', ticket.ticketId), '01')
  assert.equal(one.state, 'running', 'the tick dispatched the sub')
  await orchestrator.onRunEnd({
    runId: 'subrun-1', workspaceId: 'w1', ticketId: one.ticketId,
    branch: `agent/issue-${one.number}`, purpose: 'work', status: 'interrupted', interruptedBy: 'shutdown',
  })
  // The startup recovery requeues the sub Ticket, so the Epic must not ask for
  // a decision it would only answer by re-running the same sub again.
  assert.equal(subByKey(repo.epicOfTicket('w1', ticket.ticketId), '01').state, 'running')
})

test('review posts one comment on the sub pull request and binds the verdict to its head', async () => {
  const forge = fakeForge()
  const { repo, ticket, orchestrator } = await epicFixture({ forge })
  await orchestrator.plan({ binding, ticket, run: { runId: 'run-1', sessionId: 's1' }, subs: PLAN })
  const one = subByKey(repo.epicOfTicket('w1', ticket.ticketId), '01')
  forge.prs.set(7, { number: 7, headRefName: `agent/issue-${one.number}`, state: 'open', headRefOid: 'sha7' })
  await orchestrator.onRunEnd({
    runId: 'subrun-1', workspaceId: 'w1', ticketId: one.ticketId,
    branch: `agent/issue-${one.number}`, purpose: 'work', status: 'succeeded',
  })
  const result = await orchestrator.review({ binding, ticket, key: '01', verdict: 'passed', summary: 'looks good' })
  assert.equal(result.verdict, 'passed')
  assert.equal(forge.comments.length, 1)
  assert.equal(forge.comments[0].number, 7)
  assert.match(forge.comments[0].body, /Epic review of #7 at sha7: passed/)
  const after = subByKey(repo.epicOfTicket('w1', ticket.ticketId), '01')
  assert.deepEqual(after.review.verdict, 'passed')
  assert.equal(after.review.headSha, 'sha7')
})

test('merge refuses a sub without a passed review and merges one that has it', async () => {
  const forge = fakeForge()
  const { repo, ticket, orchestrator } = await epicFixture({ forge })
  await orchestrator.plan({ binding, ticket, run: { runId: 'run-1', sessionId: 's1' }, subs: PLAN })
  const one = subByKey(repo.epicOfTicket('w1', ticket.ticketId), '01')
  forge.prs.set(7, {
    number: 7, headRefName: `agent/issue-${one.number}`, state: 'open',
    merged: false, draft: false, hasConflicts: false, ciState: 'pass', headRefOid: 'sha7',
  })
  await orchestrator.onRunEnd({
    runId: 'subrun-1', workspaceId: 'w1', ticketId: one.ticketId,
    branch: `agent/issue-${one.number}`, purpose: 'work', status: 'succeeded',
  })
  await assert.rejects(() => orchestrator.merge({ binding, ticket, key: '01' }), /has no passed review/)
  await orchestrator.review({ binding, ticket, key: '01', verdict: 'passed', summary: 'ok' })
  const merged = await orchestrator.merge({ binding, ticket, key: '01' })
  assert.equal(merged.merged, true)
  assert.equal(merged.sha, 'mergesha')
  assert.equal(subByKey(repo.epicOfTicket('w1', ticket.ticketId), '01').state, 'merged')
})

test('merge is refused while the platform says the pull request is not ready', async () => {
  const forge = fakeForge()
  const { repo, ticket, orchestrator } = await epicFixture({ forge })
  await orchestrator.plan({ binding, ticket, run: { runId: 'run-1', sessionId: 's1' }, subs: PLAN })
  const one = subByKey(repo.epicOfTicket('w1', ticket.ticketId), '01')
  // A draft with a failing check is not mergeable however the review went.
  forge.prs.set(7, {
    number: 7, headRefName: `agent/issue-${one.number}`, state: 'open',
    merged: false, draft: true, hasConflicts: false, ciState: 'fail', headRefOid: 'sha7',
  })
  await orchestrator.onRunEnd({
    runId: 'subrun-1', workspaceId: 'w1', ticketId: one.ticketId,
    branch: `agent/issue-${one.number}`, purpose: 'work', status: 'succeeded',
  })
  await orchestrator.review({ binding, ticket, key: '01', verdict: 'passed', summary: 'ok' })
  await assert.rejects(() => orchestrator.merge({ binding, ticket, key: '01' }), /not ready to merge/)
})

test('a refused merge leaves the sub awaiting review for the next tick to retry', async () => {
  const forge = fakeForge({ mergeResult: () => ({ merged: false, message: 'not mergeable yet' }) })
  const { repo, ticket, orchestrator } = await epicFixture({ forge })
  await orchestrator.plan({ binding, ticket, run: { runId: 'run-1', sessionId: 's1' }, subs: PLAN })
  const one = subByKey(repo.epicOfTicket('w1', ticket.ticketId), '01')
  forge.prs.set(7, {
    number: 7, headRefName: `agent/issue-${one.number}`, state: 'open',
    merged: false, draft: false, hasConflicts: false, ciState: 'pass', headRefOid: 'sha7',
  })
  await orchestrator.onRunEnd({
    runId: 'subrun-1', workspaceId: 'w1', ticketId: one.ticketId,
    branch: `agent/issue-${one.number}`, purpose: 'work', status: 'succeeded',
  })
  await orchestrator.review({ binding, ticket, key: '01', verdict: 'passed', summary: 'ok' })
  const result = await orchestrator.merge({ binding, ticket, key: '01' })
  assert.equal(result.merged, false)
  assert.equal(subByKey(repo.epicOfTicket('w1', ticket.ticketId), '01').state, 'awaiting_review')
})

test('decide rework puts the sub back to pending so the next tick retries it', async () => {
  const { repo, ticket, orchestrator } = await epicFixture()
  await orchestrator.plan({ binding, ticket, run: { runId: 'run-1', sessionId: 's1' }, subs: PLAN })
  const one = subByKey(repo.epicOfTicket('w1', ticket.ticketId), '01')
  await orchestrator.onRunEnd({
    runId: 'subrun-1', workspaceId: 'w1', ticketId: one.ticketId,
    branch: `agent/issue-${one.number}`, purpose: 'work', status: 'failed', error: 'tests failed',
  })
  const result = await orchestrator.decide({ binding, ticket, key: '01', action: 'rework', reason: 'try again' })
  assert.equal(result.attempts, 1)
  const after = subByKey(repo.epicOfTicket('w1', ticket.ticketId), '01')
  assert.equal(after.state, 'pending')
  assert.equal(after.attempts, 1)
})

test('decide rework releases a sub Ticket parked in needs_human by an unverified Run', async () => {
  // `markNeedsHuman` parks the Ticket and the pump skips a needs_human Ticket
  // forever; without releasing it the Epic's retry decision would never run.
  const { repo, ticket, orchestrator } = await epicFixture()
  await orchestrator.plan({ binding, ticket, run: { runId: 'run-1', sessionId: 's1' }, subs: PLAN })
  const one = subByKey(repo.epicOfTicket('w1', ticket.ticketId), '01')
  await repo.tickets.put(one.ticketId, {
    ...repo.tickets.get(one.ticketId), state: 'needs_human', waitReason: 'no PR was created for branch …',
  })
  await orchestrator.onRunEnd({
    runId: 'subrun-1', workspaceId: 'w1', ticketId: one.ticketId,
    branch: `agent/issue-${one.number}`, purpose: 'work', status: 'unverified', error: 'no PR was created for branch x',
  })
  await orchestrator.decide({ binding, ticket, key: '01', action: 'rework', reason: 'try again' })
  const subTicket = repo.tickets.get(one.ticketId)
  assert.equal(subTicket.state, 'pending')
  assert.equal(subTicket.waitReason, undefined)
})

test('decide abandon blocks only the dependents of that sub', async () => {
  const { repo, ticket, orchestrator } = await epicFixture()
  await orchestrator.plan({ binding, ticket, run: { runId: 'run-1', sessionId: 's1' }, subs: PLAN })
  const result = await orchestrator.decide({ binding, ticket, key: '01', action: 'abandon', reason: 'not needed' })
  assert.deepEqual(result.blocked, ['03'])
  const epic = repo.epicOfTicket('w1', ticket.ticketId)
  assert.equal(subByKey(epic, '01').state, 'abandoned')
  assert.equal(subByKey(epic, '03').state, 'blocked')
  // 02 is independent and still runs.
  assert.equal(subByKey(epic, '02').state, 'pending')
})

test('the rework limit hands the Epic to a human instead of looping', async () => {
  const { repo, ticket, orchestrator } = await epicFixture()
  await orchestrator.plan({ binding, ticket, run: { runId: 'run-1', sessionId: 's1' }, subs: PLAN })
  const one = subByKey(repo.epicOfTicket('w1', ticket.ticketId), '01')
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await orchestrator.onRunEnd({
      runId: `subrun-${attempt}`, workspaceId: 'w1', ticketId: one.ticketId,
      branch: `agent/issue-${one.number}`, purpose: 'work', status: 'failed', error: 'boom',
    })
    const result = await orchestrator.decide({ binding, ticket, key: '01', action: 'rework', reason: 'again' })
    if (result.limitReached) {
      assert.equal(result.state, 'needs_human')
      const epic = repo.epicOfTicket('w1', ticket.ticketId)
      assert.equal(epic.state, 'needs_human')
      assert.equal(subByKey(epic, '01').state, 'blocked')
      return
    }
    assert.equal(result.attempts, attempt + 1)
  }
  assert.fail('the third rework should have reached the limit')
})

test('an Epic turn that failed needs a human', async () => {
  const { repo, ticket, orchestrator } = await epicFixture()
  await orchestrator.plan({ binding, ticket, run: { runId: 'run-1', sessionId: 's1' }, subs: PLAN })
  await orchestrator.onRunEnd({ runId: 'epicrun-1', workspaceId: 'w1', ticketId: ticket.ticketId, purpose: 'epic', status: 'failed' })
  assert.equal(repo.epicOfTicket('w1', ticket.ticketId).state, 'needs_human')
})

test('an Epic turn that reports needs_human needs a human even though the Run is unverified', async () => {
  const { repo, ticket, orchestrator } = await epicFixture()
  await orchestrator.plan({ binding, ticket, run: { runId: 'run-1', sessionId: 's1' }, subs: PLAN })
  await orchestrator.onRunEnd({
    runId: 'epicrun-1', workspaceId: 'w1', ticketId: ticket.ticketId, purpose: 'epic',
    status: 'unverified', report: { status: 'needs_human', summary: 'looks wrong' },
  })
  assert.equal(repo.epicOfTicket('w1', ticket.ticketId).state, 'needs_human')
})

test('an Epic turn that claims success without its own pull request needs a human', async () => {
  const { repo, ticket, orchestrator } = await epicFixture()
  await orchestrator.plan({ binding, ticket, run: { runId: 'run-1', sessionId: 's1' }, subs: PLAN })
  // Settle every sub so the Epic is due for its final turn.
  const epic = repo.epicOfTicket('w1', ticket.ticketId)
  await repo.epics.put(`w1|${ticket.ticketId}`, {
    ...epic, subs: epic.subs.map(sub => ({ ...sub, state: 'merged' })),
  })
  await orchestrator.onRunEnd({ runId: 'epicrun-1', workspaceId: 'w1', ticketId: ticket.ticketId, purpose: 'epic', status: 'succeeded' })
  const after = repo.epicOfTicket('w1', ticket.ticketId)
  assert.equal(after.state, 'needs_human')
  assert.match(after.error, /without a pull request/)
})

test('an Epic whose own pull request is merged ends as done', async () => {
  const { repo, ticket, orchestrator } = await epicFixture()
  await orchestrator.plan({ binding, ticket, run: { runId: 'run-1', sessionId: 's1' }, subs: PLAN })
  const epic = repo.epicOfTicket('w1', ticket.ticketId)
  await repo.epics.put(`w1|${ticket.ticketId}`, { ...epic, state: 'pr_open', prNumber: 9 })
  await repo.tickets.put(ticketKey('w1', 'o/r', 'pr', 9), {
    ticketId: ticketKey('w1', 'o/r', 'pr', 9), workspaceId: 'w1', objectType: 'pr', number: 9,
    repository: 'o/r', state: 'waiting_external', branch: 'agent/issue-215',
    externalState: 'merged', source: { kind: 'run' }, createdAt: 't', updatedAt: 't',
  })
  await orchestrator.tick(binding)
  assert.equal(repo.epicOfTicket('w1', ticket.ticketId).state, 'done')
})

test('an Epic whose own pull request was closed is cancelled and dispatches nothing more', async () => {
  const { repo, ticket, orchestrator, runs } = await epicFixture()
  await orchestrator.plan({ binding, ticket, run: { runId: 'run-1', sessionId: 's1' }, subs: PLAN })
  const epic = repo.epicOfTicket('w1', ticket.ticketId)
  await repo.epics.put(`w1|${ticket.ticketId}`, { ...epic, state: 'pr_open', prNumber: 9 })
  await repo.tickets.put(ticketKey('w1', 'o/r', 'pr', 9), {
    ticketId: ticketKey('w1', 'o/r', 'pr', 9), workspaceId: 'w1', objectType: 'pr', number: 9,
    repository: 'o/r', state: 'waiting_external', branch: 'agent/issue-215',
    externalState: 'closed', source: { kind: 'run' }, createdAt: 't', updatedAt: 't',
  })
  await orchestrator.tick(binding)
  assert.equal(repo.epicOfTicket('w1', ticket.ticketId).state, 'cancelled')
  assert.equal(runs.length, 0)
})

test('a tick over a workspace without Epics does nothing', async () => {
  const { orchestrator, runs } = await epicFixture()
  await orchestrator.tick(binding)
  assert.equal(runs.length, 0)
})

test('an Epic turn interrupted by a planned plugin stop resumes instead of parking for a human', async () => {
  const { repo, ticket, orchestrator, runs } = await epicFixture()
  await orchestrator.plan({ binding, ticket, run: { runId: 'run-1', sessionId: 's1' }, subs: PLAN })
  // The router parks the Ticket of an interrupted Run; the Epic owns its own state.
  await repo.tickets.put(ticket.ticketId, { ...repo.tickets.get(ticket.ticketId), state: 'needs_human' })
  await orchestrator.onRunEnd({
    runId: 'epicrun-1', workspaceId: 'w1', ticketId: ticket.ticketId,
    purpose: 'epic', status: 'interrupted', interruptedBy: 'shutdown',
  })
  const after = repo.epicOfTicket('w1', ticket.ticketId)
  assert.equal(after.state, 'running', 'a planned stop is not a failure')
  assert.equal(repo.tickets.get(ticket.ticketId).state, 'tracking', 'the Ticket is released for the next turn')
  // The next tick dispatches the turn that was interrupted.
  const before = runs.length
  await orchestrator.tick(binding)
  assert.ok(runs.length > before, 'the retried turn is scheduled')
})

test('an Epic turn interrupted by a crash still needs a human', async () => {
  const { repo, ticket, orchestrator } = await epicFixture()
  await orchestrator.plan({ binding, ticket, run: { runId: 'run-1', sessionId: 's1' }, subs: PLAN })
  await orchestrator.onRunEnd({
    runId: 'epicrun-1', workspaceId: 'w1', ticketId: ticket.ticketId,
    purpose: 'epic', status: 'interrupted',
  })
  assert.equal(repo.epicOfTicket('w1', ticket.ticketId).state, 'needs_human')
})

test('tick releases an Epic Ticket that an admitted work Run parked in needs_human', async () => {
  const { repo, ticket, orchestrator, runs } = await epicFixture()
  await orchestrator.plan({ binding, ticket, run: { runId: 'run-1', sessionId: 's1' }, subs: PLAN })
  // A comment on the Epic Issue admits an ordinary work Run; its end leaves the
  // Ticket in needs_human, which the pump skips forever.
  await repo.tickets.put(ticket.ticketId, { ...repo.tickets.get(ticket.ticketId), state: 'needs_human' })
  const before = runs.length
  await orchestrator.tick(binding)
  assert.equal(repo.tickets.get(ticket.ticketId).state, 'tracking')
  assert.ok(runs.length > before, 'the turn is dispatched anyway')
})
