import test from 'node:test'
import assert from 'node:assert/strict'
import {
  EPIC_STATES, SUB_STATES, EPIC_KEY_RE, DEFAULT_EPIC_MAX_ATTEMPTS, SETTLED_SUB_STATES,
  EPIC_PROMPT_TURN_TEXT, planFromInput, topologicalOrder, subByKey, dependentsOf, depState,
  dispatchableSubs, blockedSubs, epicSettled, pendingReviewSubs, failedSubs, epicTurnNeeded,
  applyPlan, applySubRun, applySubResult, applyReview, canMergeSub, reworkSub, abandonSub,
  markMerged, applySubHead, epicStateAfterRun, epicProgress, epicPromptSection, subPromptSection,
} from '../../src/host/core/epic.ts'

// The plan from the Issue/ADR example: 01 and 02 independent, 03 after 01,
// 04 after 01 and 03.
const EXAMPLE_PLAN = [
  { key: '01', title: 'Extract the store', body: 'Move persistence behind one module.' },
  { key: '02', title: 'Add the CLI flag' },
  { key: '03', title: 'Wire the service', dependsOn: ['01'] },
  { key: '04', title: 'Document it', dependsOn: ['01', '03'] },
]

const NEW_EPIC = {
  epicId: 'e1', workspaceId: 'w1', ticketId: 'w1|o/r|issue|215', number: 215,
  repository: 'o/r', branch: 'agent/issue-215', baseBranch: 'main', state: 'planning',
  subs: [], createdAt: 't0', updatedAt: 't0',
}

/** An Epic planned from `subs` and already running. */
function startedEpic(subs = EXAMPLE_PLAN) {
  const result = applyPlan(NEW_EPIC, subs, 't1')
  assert.equal(result.ok, true, result.error)
  return result.epic
}

/** An Epic whose sub `key` is running its own Run. */
function withSubRun(epic, key) {
  return applySubRun(epic, key, { runId: `run-${key}`, ticketId: `w1|o/r|issue|${key}`, number: Number(key), now: 't2' })
}

/** An Epic whose sub `key` opened a PR at `sha`. */
function withSubPr(epic, key, sha = `sha-${key}`) {
  const running = withSubRun(epic, key)
  return applySubResult(running, key, { status: 'succeeded', prNumber: Number(key), prUrl: `https://x/pr/${key}`, headSha: sha, now: 't3' })
}

/** The sub of `key` in `epic`. */
function sub(epic, key) {
  return subByKey(epic, key)
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

test('the exported state lists and patterns are the documented ones', () => {
  assert.deepEqual(EPIC_STATES, ['planning', 'running', 'pr_open', 'done', 'needs_human', 'cancelled'])
  assert.deepEqual(SUB_STATES, ['pending', 'running', 'awaiting_review', 'rework', 'merged', 'abandoned', 'blocked'])
  assert.deepEqual(SETTLED_SUB_STATES, ['merged', 'abandoned'])
  assert.equal(DEFAULT_EPIC_MAX_ATTEMPTS, 3)
  assert.equal(EPIC_KEY_RE.test('01'), true)
  assert.equal(EPIC_KEY_RE.test('sub-a_1'), true)
  assert.equal(EPIC_KEY_RE.test(''), false)
  assert.equal(EPIC_KEY_RE.test('-01'), false)
  assert.equal(EPIC_KEY_RE.test('01 02'), false)
  assert.equal(EPIC_KEY_RE.test('x'.repeat(17)), false)
})

// ---------------------------------------------------------------------------
// planFromInput
// ---------------------------------------------------------------------------

test('a valid plan is normalized and keeps its order', () => {
  const result = planFromInput([
    { key: '01', title: '  Extract the store  ', body: ' body text \n', dependsOn: ['02'] },
    { key: '02', title: 'Add the CLI flag' },
  ])
  assert.equal(result.ok, true)
  assert.deepEqual(result.subs, [
    { key: '01', title: 'Extract the store', body: 'body text', dependsOn: ['02'] },
    { key: '02', title: 'Add the CLI flag', body: '', dependsOn: [] },
  ])
})

test('a dependency may name a key defined later in the plan', () => {
  const result = planFromInput([{ key: '02', title: 'B', dependsOn: ['01'] }, { key: '01', title: 'A' }])
  assert.equal(result.ok, true)
  assert.deepEqual(result.subs.map(entry => entry.key), ['02', '01'])
  assert.deepEqual(result.subs[0].dependsOn, ['01'])
})

test('dependsOn is sorted into plan order', () => {
  const result = planFromInput([
    { key: '04', title: 'D', dependsOn: ['03', '01'] },
    { key: '01', title: 'A' },
    { key: '03', title: 'C' },
  ])
  assert.equal(result.ok, true)
  assert.deepEqual(result.subs[0].dependsOn, ['01', '03'])
})

test('a duplicate key is refused and names the key', () => {
  const result = planFromInput([{ key: '01', title: 'A' }, { key: '01', title: 'B' }])
  assert.equal(result.ok, false)
  assert.match(result.error, /duplicate/)
  assert.match(result.error, /01/)
})

test('a key that is not a short label is refused', () => {
  const result = planFromInput([{ key: 'not a key', title: 'A' }])
  assert.equal(result.ok, false)
  assert.match(result.error, /not a key/)
})

test('an unknown dependency is refused', () => {
  const result = planFromInput([{ key: '01', title: 'A', dependsOn: ['99'] }])
  assert.equal(result.ok, false)
  assert.match(result.error, /99/)
})

test('a self dependency is refused', () => {
  const result = planFromInput([{ key: '01', title: 'A', dependsOn: ['01'] }])
  assert.equal(result.ok, false)
  assert.match(result.error, /itself/)
})

test('a duplicate dependency is refused', () => {
  const result = planFromInput([{ key: '01', title: 'A' }, { key: '02', title: 'B', dependsOn: ['01', '01'] }])
  assert.equal(result.ok, false)
  assert.match(result.error, /duplicate dependency 01/)
})

test('a cycle is refused with the cycle in the message', () => {
  const result = planFromInput([
    { key: '01', title: 'A', dependsOn: ['03'] },
    { key: '02', title: 'B', dependsOn: ['01'] },
    { key: '03', title: 'C', dependsOn: ['02'] },
  ])
  assert.equal(result.ok, false)
  assert.match(result.error, /cycle/)
  for (const key of ['01', '02', '03']) assert.ok(result.error.includes(key), `error names ${key}`)
})

test('a missing or empty plan is refused', () => {
  assert.equal(planFromInput(null).ok, false)
  assert.equal(planFromInput('01').ok, false)
  assert.equal(planFromInput([]).ok, false)
})

test('a plan with more than 50 subs is refused', () => {
  const many = Array.from({ length: 51 }, (_, index) => ({ key: `s${index}`, title: `T${index}` }))
  const result = planFromInput(many)
  assert.equal(result.ok, false)
  assert.match(result.error, /50/)
})

test('a title that is blank or too long, or a body that is too long, is refused', () => {
  assert.equal(planFromInput([{ key: '01', title: '   ' }]).ok, false)
  assert.equal(planFromInput([{ key: '01', title: 'x'.repeat(201) }]).ok, false)
  assert.equal(planFromInput([{ key: '01', title: 'A', body: 'x'.repeat(20001) }]).ok, false)
})

// ---------------------------------------------------------------------------
// topologicalOrder
// ---------------------------------------------------------------------------

test('topologicalOrder puts the example plan in dependency order', () => {
  const plan = planFromInput(EXAMPLE_PLAN)
  assert.equal(plan.ok, true)
  assert.deepEqual(topologicalOrder(plan.subs), ['01', '02', '03', '04'])
})

test('topologicalOrder of a chained plan is the chain', () => {
  assert.deepEqual(topologicalOrder([
    { key: 'c', title: 'C', dependsOn: ['b'] },
    { key: 'b', title: 'B', dependsOn: ['a'] },
    { key: 'a', title: 'A' },
  ]), ['a', 'b', 'c'])
})

test('topologicalOrder is null when the graph has a cycle', () => {
  const subs = [{ key: '01', title: 'A', dependsOn: ['02'] }, { key: '02', title: 'B', dependsOn: ['01'] }]
  assert.equal(topologicalOrder(subs), null)
})

// ---------------------------------------------------------------------------
// Lookups and dependency state
// ---------------------------------------------------------------------------

test('subByKey finds a sub or returns null', () => {
  const epic = startedEpic()
  assert.equal(sub(epic, '01').title, 'Extract the store')
  assert.equal(sub(epic, 'nope'), null)
})

test('dependentsOf lists every transitive dependent', () => {
  const epic = startedEpic()
  assert.deepEqual(dependentsOf(epic, '01').sort(), ['03', '04'])
  assert.deepEqual(dependentsOf(epic, '03'), ['04'])
  assert.deepEqual(dependentsOf(epic, '04'), [])
})

test('at the start only the independent subs are dispatchable', () => {
  const epic = startedEpic()
  assert.equal(depState(epic, sub(epic, '01')), 'ready')
  assert.equal(depState(epic, sub(epic, '02')), 'ready')
  assert.equal(depState(epic, sub(epic, '03')), 'waiting')
  assert.equal(depState(epic, sub(epic, '04')), 'waiting')
  assert.deepEqual(dispatchableSubs(epic).map(key => key.key), ['01', '02'])
})

test('merging 01 makes 03 dispatchable while 04 still waits on it', () => {
  const epic = markMerged(startedEpic(), '01', { sha: 'sha-01', now: 't4' })
  assert.equal(depState(epic, sub(epic, '03')), 'ready')
  assert.equal(depState(epic, sub(epic, '04')), 'waiting')
  assert.deepEqual(dispatchableSubs(epic).map(key => key.key), ['02', '03'])
})

test('abandoning 01 blocks its dependents but not the independent sub', () => {
  const epic = abandonSub(startedEpic(), '01', { reason: 'cannot be done', now: 't4' })
  assert.equal(sub(epic, '01').state, 'abandoned')
  assert.equal(sub(epic, '03').state, 'blocked')
  assert.equal(sub(epic, '04').state, 'blocked')
  assert.equal(depState(epic, sub(epic, '03')), 'blocked')
  assert.deepEqual(dispatchableSubs(epic).map(key => key.key), ['02'])
})

test('blockedSubs names only subs that are not settled yet', () => {
  const epic = abandonSub(startedEpic(), '01', { reason: 'no', now: 't4' })
  assert.deepEqual(blockedSubs(epic).map(key => key.key).sort(), ['03', '04'])
  assert.deepEqual(blockedSubs(startedEpic()), [])
})

// ---------------------------------------------------------------------------
// epicSettled / pendingReviewSubs / failedSubs
// ---------------------------------------------------------------------------

test('an Epic is settled only when every sub is merged or abandoned', () => {
  assert.equal(epicSettled(startedEpic()), false)
  assert.equal(epicSettled({ ...startedEpic(), subs: [] }), false)
  const merged = markMerged(markMerged(markMerged(markMerged(startedEpic(), '01', { now: 't4' }), '02', { now: 't4' }), '03', { now: 't4' }), '04', { now: 't4' })
  assert.equal(epicSettled(merged), true)
})

test('pendingReviewSubs lists awaiting-review subs with a PR, sorted by key', () => {
  let epic = withSubPr(startedEpic(), '02')
  epic = withSubPr(epic, '01')
  epic = withSubRun(epic, '03')
  assert.deepEqual(pendingReviewSubs(epic).map(key => key.key), ['01', '02'])
})

test('failedSubs lists rework and blocked subs', () => {
  // 02 has no dependents, so its failure needs a decision; abandoning 01 blocks 03 and 04.
  let epic = applySubResult(withSubRun(startedEpic(), '02'), '02', { status: 'failed', error: 'boom', now: 't3' })
  epic = abandonSub(epic, '01', { reason: 'no', now: 't4' })
  assert.deepEqual(failedSubs(epic).map(key => key.key).sort(), ['02', '03', '04'])
})

// ---------------------------------------------------------------------------
// epicTurnNeeded
// ---------------------------------------------------------------------------

test('a planning Epic needs a plan turn', () => {
  assert.equal(epicTurnNeeded(NEW_EPIC), 'plan')
  assert.equal(epicTurnNeeded({ ...NEW_EPIC, state: 'running' }), 'plan')
})

test('no turn is due while an Epic Run is active', () => {
  assert.equal(epicTurnNeeded(startedEpic(), { activeRun: true }), null)
  assert.equal(epicTurnNeeded({ ...NEW_EPIC, state: 'planning' }, { activeRun: true }), null)
})

test('no turn is due for done, cancelled or needs_human Epics', () => {
  const settled = { ...startedEpic(), state: 'done' }
  assert.equal(epicTurnNeeded(settled), null)
  assert.equal(epicTurnNeeded({ ...startedEpic(), state: 'cancelled' }), null)
  assert.equal(epicTurnNeeded({ ...startedEpic(), state: 'needs_human' }), null)
})

test('a review turn is due when a sub PR awaits review', () => {
  assert.equal(epicTurnNeeded(withSubPr(startedEpic(), '01')), 'review')
})

test('a decide turn comes before a review turn', () => {
  let epic = withSubPr(startedEpic(), '01')
  epic = applySubResult(withSubRun(epic, '02'), '02', { status: 'failed', error: 'boom', now: 't4' })
  assert.equal(epicTurnNeeded(epic), 'decide')
})

test('a final turn is due once every sub is settled', () => {
  let epic = startedEpic()
  for (const key of ['01', '02', '03', '04']) epic = markMerged(epic, key, { now: 't4' })
  assert.equal(epicTurnNeeded(epic), 'final')
})

test('no turn is due while subs are still running', () => {
  assert.equal(epicTurnNeeded(withSubRun(startedEpic(), '01')), null)
})

// ---------------------------------------------------------------------------
// applyPlan
// ---------------------------------------------------------------------------

test('applyPlan starts a planned Epic running with pending subs', () => {
  const epic = startedEpic()
  assert.equal(epic.state, 'running')
  assert.equal(epic.updatedAt, 't1')
  assert.deepEqual(epic.subs.map(key => [key.key, key.state, key.attempts]), [
    ['01', 'pending', 0], ['02', 'pending', 0], ['03', 'pending', 0], ['04', 'pending', 0],
  ])
  assert.equal(epic.subs[0].ticketId, undefined)
  assert.equal(epic.subs[0].number, undefined)
})

test('applyPlan never mutates the Epic it is given', () => {
  const before = JSON.stringify(NEW_EPIC)
  const result = applyPlan(NEW_EPIC, EXAMPLE_PLAN, 't1')
  assert.equal(JSON.stringify(NEW_EPIC), before)
  assert.notEqual(result.epic, NEW_EPIC)
})

test('applyPlan keeps the live fields of a sub that already started', () => {
  let epic = withSubPr(withSubRun(startedEpic(), '01'), '01')
  epic = applyReview(epic, '01', { verdict: 'passed', summary: 'ok', now: 't4' }).epic
  const replanned = applyPlan(epic, [
    { key: '01', title: 'Extract the store, revised', body: 'new body' },
    { key: '02', title: 'Add the CLI flag' },
  ], 't5')
  assert.equal(replanned.ok, true)
  const kept = sub(replanned.epic, '01')
  assert.equal(kept.title, 'Extract the store, revised')
  assert.equal(kept.state, 'awaiting_review')
  assert.equal(kept.runId, 'run-01')
  assert.equal(kept.prNumber, 1)
  assert.equal(kept.review.verdict, 'passed')
  assert.equal(kept.attempts, 0)
  // 03 and 04 were still pending, so dropping them from the plan is allowed.
  assert.deepEqual(replanned.epic.subs.map(key => key.key), ['01', '02'])
})

test('applyPlan refuses a plan that drops a sub which already started', () => {
  const epic = withSubRun(startedEpic(), '01')
  const result = applyPlan(epic, [{ key: '02', title: 'Add the CLI flag' }], 't5')
  assert.equal(result.ok, false)
  assert.match(result.error, /01/)
})

test('applyPlan refuses an invalid plan', () => {
  const result = applyPlan(NEW_EPIC, [{ key: '01', title: 'A', dependsOn: ['99'] }], 't1')
  assert.equal(result.ok, false)
  assert.match(result.error, /99/)
})

// ---------------------------------------------------------------------------
// applySubRun / applySubResult
// ---------------------------------------------------------------------------

test('applySubRun records the running Run, its Ticket and its Issue number', () => {
  const epic = applySubRun(startedEpic(), '01', { runId: 'run-1', ticketId: 'w1|o/r|issue|216', number: 216, now: 't2' })
  assert.deepEqual(
    { state: sub(epic, '01').state, runId: sub(epic, '01').runId, ticketId: sub(epic, '01').ticketId, number: sub(epic, '01').number },
    { state: 'running', runId: 'run-1', ticketId: 'w1|o/r|issue|216', number: 216 },
  )
  assert.equal(epic.updatedAt, 't2')
})

test('a succeeded sub Run with a PR awaits review', () => {
  const epic = applySubResult(withSubRun(startedEpic(), '01'), '01', {
    status: 'succeeded', prNumber: 7, prUrl: 'https://x/pr/7', headSha: 'abc1234', now: 't3',
  })
  const current = sub(epic, '01')
  assert.equal(current.state, 'awaiting_review')
  assert.equal(current.prNumber, 7)
  assert.equal(current.prUrl, 'https://x/pr/7')
  assert.equal(current.headSha, 'abc1234')
  assert.equal(current.attempts, 0)
})

test('a succeeded sub Run without a PR goes to rework', () => {
  const epic = applySubResult(withSubRun(startedEpic(), '01'), '01', { status: 'succeeded', now: 't3' })
  assert.equal(sub(epic, '01').state, 'rework')
  assert.match(sub(epic, '01').error, /pull request/)
})

test('a failed sub Run goes to rework with its error and no attempt spent', () => {
  const epic = applySubResult(withSubRun(startedEpic(), '01'), '01', { status: 'failed', error: 'tests failed', now: 't3' })
  assert.equal(sub(epic, '01').state, 'rework')
  assert.equal(sub(epic, '01').error, 'tests failed')
  assert.equal(sub(epic, '01').attempts, 0)
})

// ---------------------------------------------------------------------------
// applyReview / canMergeSub
// ---------------------------------------------------------------------------

test('a passed review is recorded and leaves the sub awaiting review', () => {
  const epic = withSubPr(startedEpic(), '01', 'abc1234')
  const result = applyReview(epic, '01', { verdict: 'passed', headSha: 'abc1234', summary: 'looks good', now: 't4' })
  assert.equal(result.ok, true)
  const current = sub(result.epic, '01')
  assert.equal(current.state, 'awaiting_review')
  assert.deepEqual(current.review, { verdict: 'passed', headSha: 'abc1234', summary: 'looks good', at: 't4' })
})

test('changes_requested moves the sub back to rework', () => {
  const epic = withSubPr(startedEpic(), '01', 'abc1234')
  const result = applyReview(epic, '01', { verdict: 'changes_requested', summary: 'rename it', now: 't4' })
  assert.equal(result.ok, true)
  assert.equal(sub(result.epic, '01').state, 'rework')
  assert.equal(sub(result.epic, '01').review.verdict, 'changes_requested')
})

test('a verdict for an older head is refused', () => {
  const epic = withSubPr(startedEpic(), '01', 'abc1234')
  const result = applyReview(epic, '01', { verdict: 'passed', headSha: 'old9999', summary: 'ok', now: 't4' })
  assert.equal(result.ok, false)
  assert.match(result.error, /old9999/)
  assert.equal(sub(epic, '01').review, undefined)
})

test('a review of a sub that is not awaiting review is refused', () => {
  const result = applyReview(startedEpic(), '01', { verdict: 'passed', summary: 'ok', now: 't4' })
  assert.equal(result.ok, false)
  assert.match(result.error, /not awaiting review/)
  assert.equal(applyReview(startedEpic(), 'nope', { verdict: 'passed', now: 't4' }).ok, false)
})

test('canMergeSub refuses a sub without a review', () => {
  const epic = withSubPr(startedEpic(), '01', 'abc1234')
  const result = canMergeSub(epic, '01', { ready: true })
  assert.equal(result.ok, false)
  assert.match(result.error, /no passed review/)
})

test('canMergeSub refuses a review that belongs to another head', () => {
  let epic = withSubPr(startedEpic(), '01', 'abc1234')
  epic = applyReview(epic, '01', { verdict: 'passed', headSha: 'abc1234', now: 't4' }).epic
  const stale = canMergeSub(epic, '01', { ready: true, headSha: 'def5678' })
  assert.equal(stale.ok, false)
  const pushed = applySubHead(epic, '01', { headSha: 'def5678', now: 't5' })
  const afterPush = canMergeSub(pushed, '01', { ready: true, headSha: 'def5678' })
  assert.equal(afterPush.ok, false)
  assert.match(afterPush.error, /no passed review/)
})

test('canMergeSub refuses a PR the platform does not report ready', () => {
  let epic = withSubPr(startedEpic(), '01', 'abc1234')
  epic = applyReview(epic, '01', { verdict: 'passed', headSha: 'abc1234', now: 't4' }).epic
  assert.equal(canMergeSub(epic, '01', { ready: false }).ok, false)
  assert.equal(canMergeSub(epic, '01').ok, false)
  assert.equal(canMergeSub(epic, 'nope', { ready: true }).ok, false)
})

test('canMergeSub accepts a passing review at the current head', () => {
  let epic = withSubPr(startedEpic(), '01', 'abc1234')
  epic = applyReview(epic, '01', { verdict: 'passed', headSha: 'abc1234', now: 't4' }).epic
  const result = canMergeSub(epic, '01', { ready: true, headSha: 'abc1234' })
  assert.equal(result.ok, true)
  assert.equal(result.sub.key, '01')
})

// ---------------------------------------------------------------------------
// reworkSub
// ---------------------------------------------------------------------------

test('reworkSub counts one attempt and keeps the branch and PR', () => {
  const opened = withSubPr(startedEpic(), '01')
  const result = reworkSub(opened, '01', { reason: 'missing tests', now: 't5' })
  assert.equal(result.ok, true)
  const current = sub(result.epic, '01')
  // Deciding to retry puts the sub back to pending: the retry itself is the next
  // tick's dispatch, not another decision.
  assert.equal(current.state, 'pending')
  assert.equal(current.attempts, 1)
  assert.equal(current.prNumber, 1)
  assert.equal(current.note, 'missing tests')
  assert.equal(current.review, undefined)
  assert.deepEqual(dispatchableSubs(result.epic).map(key => key.key), ['01', '02'])
})

test('a rework sub waits for the decision instead of being dispatched', () => {
  // A failed sub asks for exactly one decision turn; dispatching it in the same
  // tick would re-run it and ask again forever.
  const epic = applySubResult(withSubRun(startedEpic(), '01'), '01', { status: 'failed', error: 'boom', now: 't3' })
  assert.deepEqual(dispatchableSubs(epic).map(key => key.key), ['02'])
  assert.deepEqual(failedSubs(epic).map(key => key.key), ['01'])
  assert.equal(epicTurnNeeded(epic), 'decide')
})

test('reworkSub at the attempt limit blocks the sub and its dependents and still returns the Epic', () => {
  let epic = withSubRun(startedEpic(), '01')
  epic = applySubResult(epic, '01', { status: 'failed', error: 'boom', now: 't3' })
  const result = reworkSub(epic, '01', { reason: 'boom again', maxAttempts: 1, now: 't5' })
  assert.equal(result.ok, false)
  assert.equal(result.limitReached, true)
  assert.match(result.error, /limit/)
  assert.equal(sub(result.epic, '01').state, 'blocked')
  assert.equal(sub(result.epic, '01').attempts, 1)
  assert.equal(sub(result.epic, '03').state, 'blocked')
  assert.equal(sub(result.epic, '04').state, 'blocked')
  assert.deepEqual(dispatchableSubs(result.epic).map(key => key.key), ['02'])
})

test('reworkSub blocks with the default attempt cap on the third try', () => {
  let epic = withSubRun(startedEpic(), '01')
  epic = applySubResult(epic, '01', { status: 'failed', error: 'boom', now: 't3' })
  const first = reworkSub(epic, '01', { reason: 'one', now: 't5' })
  assert.equal(first.ok, true)
  assert.equal(sub(first.epic, '01').attempts, 1)
  const second = reworkSub(first.epic, '01', { reason: 'two', now: 't5' })
  assert.equal(second.ok, true)
  assert.equal(sub(second.epic, '01').attempts, 2)
  const third = reworkSub(second.epic, '01', { reason: 'three', now: 't5' })
  assert.equal(third.limitReached, true)
  assert.equal(sub(third.epic, '01').state, 'blocked')
  assert.equal(sub(third.epic, '01').attempts, 3)
})

// ---------------------------------------------------------------------------
// abandonSub / markMerged / applySubHead
// ---------------------------------------------------------------------------

test('abandonSub marks every transitive dependent blocked', () => {
  const epic = abandonSub(startedEpic(), '01', { reason: 'not needed', now: 't4' })
  assert.equal(sub(epic, '01').state, 'abandoned')
  assert.equal(sub(epic, '01').note, 'not needed')
  assert.equal(sub(epic, '03').state, 'blocked')
  assert.equal(sub(epic, '04').state, 'blocked')
  assert.equal(sub(epic, '02').state, 'pending')
})

test('markMerged wakes the next subs up', () => {
  const merged = markMerged(startedEpic(), '01', { sha: 'merge-sha', now: 't4' })
  assert.equal(sub(merged, '01').state, 'merged')
  assert.equal(sub(merged, '01').headSha, 'merge-sha')
  assert.deepEqual(dispatchableSubs(merged).map(key => key.key), ['02', '03'])
  const all = markMerged(markMerged(merged, '02', { now: 't5' }), '03', { now: 't5' })
  assert.deepEqual(dispatchableSubs(all).map(key => key.key), ['04'])
})

test('applySubHead keeps a review of the same head and clears an older one', () => {
  let epic = withSubPr(startedEpic(), '01', 'abc1234')
  epic = applyReview(epic, '01', { verdict: 'passed', headSha: 'abc1234', now: 't4' }).epic
  const same = applySubHead(epic, '01', { headSha: 'abc1234', now: 't5' })
  assert.equal(sub(same, '01').review.verdict, 'passed')
  const pushed = applySubHead(epic, '01', { headSha: 'def5678', now: 't5' })
  assert.equal(sub(pushed, '01').headSha, 'def5678')
  assert.equal(sub(pushed, '01').review, undefined)
})

// ---------------------------------------------------------------------------
// epicStateAfterRun / epicProgress
// ---------------------------------------------------------------------------

test('an Epic Run that failed leaves the Epic to a human', () => {
  const epic = epicStateAfterRun(startedEpic(), { runStatus: 'failed', now: 't5' })
  assert.equal(epic.state, 'needs_human')
  assert.equal(epic.updatedAt, 't5')
  for (const runStatus of ['interrupted', 'unverified']) {
    assert.equal(epicStateAfterRun(startedEpic(), { runStatus, now: 't5' }).state, 'needs_human')
  }
})

test('an Epic turn interrupted by a planned plugin stop keeps the Epic so the next tick retries it', () => {
  const epic = epicStateAfterRun(startedEpic(), { runStatus: 'interrupted', interruptedBy: 'shutdown', now: 't5' })
  assert.equal(epic.state, 'running')
  assert.equal(epic.updatedAt, 't5')
  // A crash-interrupted turn is different: a human checks the side effects first.
  assert.equal(epicStateAfterRun(startedEpic(), { runStatus: 'interrupted', interruptedBy: 'crash', now: 't5' }).state, 'needs_human')
})

test('an Epic Run whose report asked for a human leaves the Epic to a human', () => {
  const epic = epicStateAfterRun(startedEpic(), { runStatus: 'unverified', reportStatus: 'needs_human', now: 't5' })
  assert.equal(epic.state, 'needs_human')
})

test('a cancelled Epic Run leaves the Epic running', () => {
  assert.equal(epicStateAfterRun(startedEpic(), { runStatus: 'cancelled', now: 't5' }).state, 'running')
})

test('pr_open survives a later cancelled turn instead of asking for the final turn again', () => {
  let settled = startedEpic()
  for (const key of ['01', '02', '03', '04']) settled = markMerged(settled, key, { now: 't4' })
  const opened = epicStateAfterRun(settled, { runStatus: 'succeeded', now: 't5' })
  assert.equal(opened.state, 'pr_open')
  assert.equal(epicTurnNeeded(opened), null)
  const cancelled = epicStateAfterRun(opened, { runStatus: 'cancelled', now: 't6' })
  assert.equal(cancelled.state, 'pr_open')
  assert.equal(epicTurnNeeded(cancelled), null)
})

test('a succeeded Epic Run opens the final PR only once every sub is settled', () => {
  assert.equal(epicStateAfterRun(startedEpic(), { runStatus: 'succeeded', now: 't5' }).state, 'running')
  let settled = startedEpic()
  for (const key of ['01', '02', '03', '04']) settled = markMerged(settled, key, { now: 't4' })
  const state = epicStateAfterRun(settled, { runStatus: 'succeeded', now: 't5' })
  assert.equal(state.state, 'pr_open')
  assert.notEqual(state.state, 'done')
})

test('epicProgress counts the sub states', () => {
  // 01 is merged; 02 failed once (rework); 03 then becomes dispatchable and runs;
  // abandoning 04 leaves no blocked sub because it has no dependents.
  let epic = withSubPr(startedEpic(), '01')
  epic = applySubResult(withSubRun(epic, '02'), '02', { status: 'failed', error: 'boom', now: 't4' })
  epic = markMerged(epic, '01', { now: 't5' })
  epic = applySubRun(epic, '03', { runId: 'run-03', now: 't6' })
  epic = abandonSub(epic, '04', { reason: 'no', now: 't7' })
  assert.deepEqual(epicProgress(epic), { total: 4, merged: 1, failed: 1, blocked: 0, pending: 0, inProgress: 1 })
})

test('epicProgress counts a blocked sub and its blocked dependents', () => {
  const epic = abandonSub(startedEpic(), '01', { reason: 'no', now: 't4' })
  assert.deepEqual(epicProgress(epic), { total: 4, merged: 0, failed: 0, blocked: 2, pending: 1, inProgress: 0 })
})

// ---------------------------------------------------------------------------
// Prompt sections
// ---------------------------------------------------------------------------

test('epicPromptSection names the branches, every sub and the next turn', () => {
  const epic = withSubPr(startedEpic(), '01')
  const text = epicPromptSection(epic, { baseBranch: 'main' })
  assert.match(text, /^## Epic/)
  assert.match(text, /agent\/issue-215/)
  assert.match(text, /main/)
  assert.match(text, /state: running/)
  for (const key of ['01', '02', '03', '04']) assert.match(text, new RegExp(`\\[.*\\] ${key}`))
  assert.match(text, /- \[awaiting_review\] 01 #1: Extract the store \(deps: none\) attempts=0 pr=#1/)
  assert.match(text, /- \[pending\] 03: Wire the service \(deps: 01\) attempts=0 pr=none/)
  assert.match(text, /- \[pending\] 04: Document it \(deps: 01, 03\) attempts=0 pr=none/)
  assert.match(text, /superagent_epic_review/)
})

test('epicPromptSection omits an unknown Issue number cleanly', () => {
  const text = epicPromptSection(startedEpic(), { baseBranch: 'main' })
  assert.match(text, /- \[pending\] 01: Extract the store/)
  assert.ok(!text.includes('undefined'))
})

test('subPromptSection describes one sub task and the PR base', () => {
  const epic = withSubPr(startedEpic(), '01')
  const text = subPromptSection(epic, sub(epic, '01'), { baseBranch: 'main' })
  assert.match(text, /^## Epic sub task/)
  assert.match(text, /#215/)
  assert.match(text, /agent\/issue-215/)
  assert.match(text, /main/)
  assert.match(text, /01/)
  assert.match(text, /Extract the store/)
  assert.match(text, /Move persistence behind one module/)
  assert.match(text, /depends on: none/)
  assert.match(text, /base `agent\/issue-215`/)
})

test('subPromptSection lists each dependency with its state', () => {
  const epic = markMerged(startedEpic(), '01', { now: 't4' })
  const text = subPromptSection(epic, sub(epic, '03'), { baseBranch: 'main' })
  assert.match(text, /depends on: 01 \(merged\)/)
})

test('subPromptSection works without a key', () => {
  const epic = startedEpic()
  const text = subPromptSection(epic, { title: 'Ad hoc', body: '', dependsOn: [] }, { baseBranch: 'main' })
  assert.match(text, /- sub: Ad hoc/)
})

test('every Epic turn has prompt text naming the tool it needs', () => {
  assert.deepEqual(Object.keys(EPIC_PROMPT_TURN_TEXT).sort(), ['decide', 'final', 'plan', 'review'])
  assert.match(EPIC_PROMPT_TURN_TEXT.plan, /superagent_epic_plan/)
  assert.match(EPIC_PROMPT_TURN_TEXT.review, /superagent_epic_review/)
  assert.match(EPIC_PROMPT_TURN_TEXT.review, /superagent_epic_merge/)
  assert.match(EPIC_PROMPT_TURN_TEXT.decide, /superagent_epic_sub/)
  assert.match(EPIC_PROMPT_TURN_TEXT.final, /pull request/)
})
