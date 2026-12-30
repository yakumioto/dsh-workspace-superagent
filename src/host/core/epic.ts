// @ts-nocheck
// Epic orchestration. One Epic Issue is developed on its own branch
// `agent/issue-<epicNumber>`; its Worker Session splits the work into sub
// Issues, each developed on its own `agent/issue-<subNumber>` branch cut from
// the Epic branch and a PR whose base is the Epic branch. The Epic Session
// reviews those sub PRs and merges the passing ones into the Epic branch; the
// Epic's own PR to the project base branch is always merged by a human.
//
// Everything here is a pure decision over plain objects: no I/O, no clock (the
// caller passes `now`), no mutation. The service layer reads state, asks this
// module what the next turn is and how a record changes, then persists.

export const EPIC_STATES = ['planning', 'running', 'pr_open', 'done', 'needs_human', 'cancelled']
export const SUB_STATES = ['pending', 'running', 'awaiting_review', 'rework', 'merged', 'abandoned', 'blocked']

/** Sub Issue plan keys are short human labels ("01", "02"); they also name the dependency edges. */
export const EPIC_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,15}$/
export const DEFAULT_EPIC_MAX_ATTEMPTS = 3
/** Terminal sub states: the Epic never dispatches them again. */
export const SETTLED_SUB_STATES = ['merged', 'abandoned']

const MAX_PLAN_SUBS = 50
const MAX_TITLE_LENGTH = 200
const MAX_BODY_LENGTH = 20000

/** Sub states that need no further turn of their own. */
const FAILED_SUB_STATES = ['rework', 'blocked']
/** Sub states that make an Epic request blocked, so dependents cannot run. */
const BLOCKING_SUB_STATES = ['abandoned', 'blocked']

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

/**
 * Validate a plan the Epic Session submitted and normalize it. Dependencies may
 * name keys defined later in the array (the plan is one list, not a stream), and
 * the graph must stay acyclic: a cycle would make every member wait forever.
 */
export function planFromInput(subs) {
  if (!Array.isArray(subs)) return { ok: false, error: 'a plan must be an array of sub Issues' }
  if (subs.length === 0) return { ok: false, error: 'a plan must name at least one sub Issue' }
  if (subs.length > MAX_PLAN_SUBS) return { ok: false, error: `a plan may hold at most ${MAX_PLAN_SUBS} sub Issues` }

  const order = []
  const entries = []
  const position = new Map()
  for (const [index, input] of subs.entries()) {
    if (!input || typeof input !== 'object') return { ok: false, error: `sub ${index + 1} is not an object` }
    const key = String(input.key ?? '')
    if (!EPIC_KEY_RE.test(key)) return { ok: false, error: `sub ${index + 1}: key "${key}" is not a short label of letters, digits, "-" or "_" (at most 16 characters)` }
    if (position.has(key)) return { ok: false, error: `duplicate sub key ${key}` }
    const title = String(input.title ?? '').trim()
    if (title === '') return { ok: false, error: `sub ${key}: a title is required` }
    if (title.length > MAX_TITLE_LENGTH) return { ok: false, error: `sub ${key}: the title is longer than ${MAX_TITLE_LENGTH} characters` }
    const body = String(input.body ?? '').trim()
    if (body.length > MAX_BODY_LENGTH) return { ok: false, error: `sub ${key}: the body is longer than ${MAX_BODY_LENGTH} characters` }
    const raw = input.dependsOn
    if (raw !== undefined && raw !== null && !Array.isArray(raw)) return { ok: false, error: `sub ${key}: dependsOn must be an array of keys` }
    position.set(key, index)
    order.push(key)
    entries.push({ key, title, body, dependsOn: (raw ?? []).map(dep => String(dep)) })
  }

  for (const entry of entries) {
    const seen = new Set()
    for (const dep of entry.dependsOn) {
      if (dep === entry.key) return { ok: false, error: `sub ${entry.key}: a sub cannot depend on itself` }
      if (!position.has(dep)) return { ok: false, error: `sub ${entry.key}: unknown dependency ${dep}` }
      if (seen.has(dep)) return { ok: false, error: `sub ${entry.key}: duplicate dependency ${dep}` }
      seen.add(dep)
    }
    // Report the plan back in plan order so a reader compares it with the input.
    entry.dependsOn = [...entry.dependsOn].sort((a, b) => position.get(a) - position.get(b))
  }

  const depsByKey = new Map(entries.map(entry => [entry.key, entry.dependsOn]))
  const cycle = findCycle(order, key => depsByKey.get(key) ?? [])
  if (cycle) return { ok: false, error: 'the dependency graph has a cycle: ' + cycle.join(' -> ') }

  return { ok: true, subs: entries }
}

/**
 * First cycle found by a depth-first walk, as `[a, b, ..., a]` (the start is
 * repeated so the printed message reads as a loop), or null when the graph is
 * acyclic.
 */
function findCycle(order, depsOf) {
  const WHITE = 0
  const GREY = 1
  const BLACK = 2
  const colour = new Map(order.map(key => [key, WHITE]))
  const path = []

  const visit = key => {
    colour.set(key, GREY)
    path.push(key)
    for (const dep of depsOf(key)) {
      if (!colour.has(dep)) continue
      const state = colour.get(dep)
      if (state === GREY) return [...path.slice(path.indexOf(dep)), dep]
      if (state === WHITE) {
        const found = visit(dep)
        if (found) return found
      }
    }
    path.pop()
    colour.set(key, BLACK)
    return null
  }

  for (const key of order) {
    if (colour.get(key) !== WHITE) continue
    const found = visit(key)
    if (found) return found
  }
  return null
}

/**
 * Keys in dependency order (ties broken by plan order), or null when the graph
 * has a cycle. A dependency naming a key that is not in the list is ignored:
 * there is nothing to order it against.
 */
export function topologicalOrder(subs) {
  const order = []
  const depsByKey = new Map()
  for (const sub of Array.isArray(subs) ? subs : []) {
    const key = keyOf(sub)
    if (depsByKey.has(key)) continue
    depsByKey.set(key, depsOf(sub))
    order.push(key)
  }
  const emitted = new Set()
  const out = []
  let progressed = true
  while (out.length < order.length && progressed) {
    progressed = false
    for (const key of order) {
      if (emitted.has(key)) continue
      const waiting = depsByKey.get(key).some(dep => depsByKey.has(dep) && !emitted.has(dep))
      if (waiting) continue
      emitted.add(key)
      out.push(key)
      progressed = true
    }
  }
  return out.length === order.length ? out : null
}

// ---------------------------------------------------------------------------
// Lookups and dependency state
// ---------------------------------------------------------------------------

/** The sub record of one plan key, or null. */
export function subByKey(epic, key) {
  return subsOf(epic).find(sub => keyOf(sub) === String(key)) ?? null
}

/** Keys of the subs that transitively depend on `key`. */
export function dependentsOf(epic, key) {
  const target = String(key)
  return subsOf(epic)
    .map(keyOf)
    .filter(subKey => subKey !== target && transitiveDeps(epic, subKey).has(target))
}

/**
 * 'blocked' when any transitive dependency was abandoned or blocked, 'waiting'
 * while any of them is still unfinished, else 'ready'. A sub without
 * dependencies is ready.
 */
export function depState(epic, sub) {
  const deps = [...transitiveDeps(epic, keyOf(sub))].map(key => subByKey(epic, key)).filter(Boolean)
  if (deps.some(dep => BLOCKING_SUB_STATES.includes(String(dep.state)))) return 'blocked'
  if (deps.some(dep => String(dep.state) !== 'merged')) return 'waiting'
  return 'ready'
}

/** Subs the Epic Session may start now, in plan order. */
export function dispatchableSubs(epic) {
  // Only `pending` is dispatchable. `rework` means "the Epic Session must decide
  // whether to retry or abandon" and `reworkSub` is that decision: dispatching a
  // `rework` sub would both re-run it and ask for the same decision every tick.
  return subsOf(epic).filter(sub => String(sub.state) === 'pending' && depState(epic, sub) === 'ready')
}

/** Subs that a dependency failure made unrunnable but which are not settled yet. */
export function blockedSubs(epic) {
  return subsOf(epic).filter(sub =>
    !SETTLED_SUB_STATES.includes(String(sub.state)) && depState(epic, sub) === 'blocked')
}

// ---------------------------------------------------------------------------
// What the Epic Session must do next
// ---------------------------------------------------------------------------

/** True when every sub reached a terminal state (an Epic with no subs is not settled). */
export function epicSettled(epic) {
  const subs = subsOf(epic)
  return subs.length > 0 && subs.every(sub => SETTLED_SUB_STATES.includes(String(sub.state)))
}

/** Subs whose PR waits for an Epic review, sorted by key. */
export function pendingReviewSubs(epic) {
  return subsOf(epic)
    .filter(sub => String(sub.state) === 'awaiting_review' && hasNumber(sub.prNumber))
    .sort((a, b) => keyOf(a).localeCompare(keyOf(b)))
}

/** Subs that need a decision: rework them, or abandon them. */
export function failedSubs(epic) {
  return subsOf(epic).filter(sub => FAILED_SUB_STATES.includes(String(sub.state)))
}

/**
 * What the next Epic turn is for, or null when nothing is due now. One Epic
 * turn runs at a time (`activeRun`), a decision on a failed sub always comes
 * before reviewing or finishing, and 'done'/'cancelled'/'needs_human' wait for
 * an operator instead of burning turns.
 */
export function epicTurnNeeded(epic, { activeRun = false } = {}) {
  const state = String(epic?.state ?? '')
  if (state === 'done' || state === 'cancelled' || state === 'needs_human') return null
  if (activeRun === true) return null
  if (state === 'planning' || subsOf(epic).length === 0) return 'plan'
  if (failedSubs(epic).length > 0) return 'decide'
  if (pendingReviewSubs(epic).length > 0) return 'review'
  if (state === 'running' && epicSettled(epic)) return 'final'
  return null
}

// ---------------------------------------------------------------------------
// State transitions (each returns a new Epic; the one passed in is untouched)
// ---------------------------------------------------------------------------

/**
 * Replace the plan. A key kept from the old plan keeps its live fields, so a
 * replan never restarts work that has already begun; a sub that has started
 * cannot be dropped at all.
 */
export function applyPlan(epic, subs, now) {
  const plan = planFromInput(subs)
  if (!plan.ok) return plan
  const existing = new Map(subsOf(epic).map(sub => [keyOf(sub), sub]))
  const planned = new Set(plan.subs.map(entry => entry.key))
  for (const [key, sub] of existing) {
    if (planned.has(key)) continue
    if (String(sub.state ?? 'pending') !== 'pending') {
      return { ok: false, error: `the plan drops sub ${key}, which has already started` }
    }
  }
  const nextSubs = plan.subs.map(entry => {
    const previous = existing.get(entry.key)
    return previous ? carrySub(previous, entry) : { ...entry, state: 'pending', attempts: 0 }
  })
  return { ok: true, epic: { ...epic, state: 'running', subs: nextSubs, updatedAt: now } }
}

/** Fields of a started sub that a replan must not lose. */
const CARRIED_SUB_FIELDS = ['subId', 'ticketId', 'number', 'runId', 'prNumber', 'prUrl', 'headSha', 'review', 'error', 'note']

/** Keep a started sub's live fields while taking its text and edges from the new plan. */
function carrySub(previous, entry) {
  const carried = { ...entry, state: String(previous.state ?? 'pending'), attempts: Number(previous.attempts ?? 0) }
  for (const name of CARRIED_SUB_FIELDS) if (previous[name] !== undefined) carried[name] = previous[name]
  return carried
}

/** Record that the sub's Run started, with the Ticket and Issue it works on. */
export function applySubRun(epic, key, { runId, ticketId, number, now } = {}) {
  return withSub(epic, key, sub => ({
    ...sub,
    state: 'running',
    ...(runId !== undefined ? { runId } : {}),
    ...(ticketId !== undefined ? { ticketId } : {}),
    ...(number !== undefined ? { number } : {}),
  }), now)
}

/**
 * Record a finished sub Run. A success is only believed when it carries a PR
 * number; anything else leaves the sub in rework for the Epic Session to judge
 * (`reworkSub` owns the attempt cap).
 */
export function applySubResult(epic, key, { status, prNumber, prUrl, headSha, error, now } = {}) {
  const text = String(status ?? '')
  const opened = text === 'succeeded' && hasNumber(prNumber)
  return withSub(epic, key, sub => opened
    ? {
        ...sub,
        state: 'awaiting_review',
        prNumber,
        ...(prUrl !== undefined ? { prUrl } : {}),
        ...(headSha !== undefined ? { headSha } : {}),
      }
    : {
        ...sub,
        state: 'rework',
        error: String(error ?? (text === 'succeeded'
          ? 'the run finished without a pull request'
          : `the run ended ${text === '' ? 'without a status' : text}`)),
      }, now)
}

/**
 * Record a review verdict. A verdict bound to an older head is refused: applying
 * it would approve code nobody read.
 */
export function applyReview(epic, key, { verdict, headSha, summary, now } = {}) {
  const sub = subByKey(epic, key)
  if (!sub) return { ok: false, error: `unknown sub ${key}` }
  if (String(sub.state) !== 'awaiting_review') return { ok: false, error: `sub ${key} is not awaiting review` }
  if (verdict !== 'passed' && verdict !== 'changes_requested') return { ok: false, error: `unknown review verdict ${String(verdict)}` }
  const subSha = String(sub.headSha ?? '')
  const reviewedSha = headSha === undefined || headSha === null ? subSha : String(headSha)
  if (reviewedSha !== subSha) return { ok: false, error: `the verdict is for ${reviewedSha || 'an unknown commit'}, but sub ${key} is at ${subSha || 'an unknown commit'}` }
  return {
    ok: true,
    epic: withSub(epic, key, current => ({
      ...current,
      state: verdict === 'passed' ? 'awaiting_review' : 'rework',
      review: { verdict, headSha: reviewedSha, summary: String(summary ?? ''), at: now },
    }), now),
  }
}

/**
 * Whether the Epic Session may merge this sub PR into the Epic branch: it passed
 * review for its current head and the platform reports it ready to merge (see
 * `isReadyForMerge`). The Epic branch is not the project base branch, so this
 * merge is the one merge the plugin's own flow performs; the Epic's final PR is
 * still left to a human.
 */
export function canMergeSub(epic, key, { ready, headSha } = {}) {
  const sub = subByKey(epic, key)
  if (!sub) return { ok: false, error: `unknown sub ${key}` }
  if (String(sub.state) !== 'awaiting_review') return { ok: false, error: `sub ${key} is not awaiting review` }
  const review = sub.review
  if (!review || String(review.verdict) !== 'passed') return { ok: false, error: `sub ${key} has no passed review` }
  const subSha = String(sub.headSha ?? '')
  const reviewedSha = String(review.headSha ?? '')
  if (subSha !== '' && reviewedSha !== '' && subSha !== reviewedSha) return { ok: false, error: `the review of sub ${key} is for an older commit` }
  if (ready !== true) return { ok: false, error: `the pull request of sub ${key} is not ready to merge` }
  if (headSha !== undefined && headSha !== null && String(headSha) !== subSha) return { ok: false, error: `the pull request of sub ${key} moved to ${String(headSha)}` }
  return { ok: true, sub }
}

/**
 * Take the decision to retry one sub: count the attempt and put the sub back to
 * `pending`, so the next tick dispatches it again while the Epic turn ends here.
 * The attempt that reaches the cap blocks the sub and its dependents instead of
 * looping forever, so the caller gets the updated Epic together with the failure
 * and can persist the blocked state.
 *
 * A sub left blocked at the cap keeps `failedSubs` non-empty, which keeps asking
 * for a decision: the caller must move the Epic to `needs_human` when it gets
 * `limitReached` (ADR 0036 §12), otherwise every tick would request the same
 * undecidable turn.
 */
export function reworkSub(epic, key, { reason, maxAttempts = DEFAULT_EPIC_MAX_ATTEMPTS, now } = {}) {
  const sub = subByKey(epic, key)
  if (!sub) return { ok: false, error: `unknown sub ${key}` }
  const limit = Number(maxAttempts ?? DEFAULT_EPIC_MAX_ATTEMPTS)
  const attempts = Number(sub.attempts ?? 0) + 1
  const overLimit = attempts >= limit
  const worked = withSub(epic, key, current => ({
    ...without(current, 'review', 'error'),
    attempts,
    state: overLimit ? 'blocked' : 'pending',
    note: String(reason ?? ''),
  }), now)
  const next = markBlockedDependents(worked, now)
  if (overLimit) return { ok: false, limitReached: true, error: `sub ${key} reached the rework limit of ${limit} attempts`, epic: next }
  return { ok: true, epic: next }
}

/** Give up on one sub; everything that depends on it becomes blocked. */
export function abandonSub(epic, key, { reason, now } = {}) {
  const next = withSub(epic, key, sub => ({ ...sub, state: 'abandoned', note: String(reason ?? '') }), now)
  return markBlockedDependents(next, now)
}

/** Record that the sub PR was merged into the Epic branch (its dependents wake up). */
export function markMerged(epic, key, { sha, now } = {}) {
  return withSub(epic, key, sub => ({ ...sub, state: 'merged', headSha: sha ?? sub.headSha }), now)
}

/** Record a newer sub PR head; a new push invalidates the verdict of the old one. */
export function applySubHead(epic, key, { headSha, now } = {}) {
  return withSub(epic, key, sub => {
    const next = String(headSha ?? '')
    const kept = sub.review && String(sub.review.headSha ?? '') === next ? sub.review : undefined
    const changed = { ...sub, headSha: next }
    return kept ? { ...changed, review: kept } : without(changed, 'review')
  }, now)
}

/**
 * State of the Epic after one of its own (purpose `epic`) Runs finished. A Run
 * that failed or asked for a human leaves everything to a human; a success only
 * opens the final PR once every sub is settled. `done` is never set here: a
 * human still merges the Epic PR.
 *
 * `runStatus` uses the Run vocabulary (`succeeded`/`failed`/`cancelled`/
 * `interrupted`/`unverified`), where a `needs_human` report closes the Run as
 * `unverified`; pass `reportStatus` too when the caller has it, so an explicit
 * `needs_human` report needs no inference.
 *
 * `pr_open` is sticky: the Epic PR exists, so a later cancelled turn must not
 * drop the Epic back to `running`, which would ask for the final turn again on
 * every tick.
 *
 * An interruption by a planned plugin stop is not a failure (ADR 0036 §15):
 * the turn is re-derived from the stored plan on the next tick, so the Epic
 * keeps its state. A crash, a failure or an unverified Run still needs a human,
 * because an unconfirmed external action must be looked at before a retry.
 */
export function epicStateAfterRun(epic, { runStatus, reportStatus, interruptedBy, now } = {}) {
  const state = String(epic?.state ?? '')
  if (state === 'done' || state === 'cancelled') return { ...epic, updatedAt: now }
  const status = String(runStatus ?? '')
  if (status === 'interrupted' && String(interruptedBy ?? '') === 'shutdown') {
    return { ...epic, updatedAt: now }
  }
  const needsHuman = ['failed', 'interrupted', 'unverified', 'needs_human'].includes(status)
    || String(reportStatus ?? '') === 'needs_human'
  if (needsHuman) return { ...epic, state: 'needs_human', updatedAt: now }
  if (state === 'pr_open') return { ...epic, updatedAt: now }
  const next = status === 'succeeded' && epicSettled(epic) ? 'pr_open' : 'running'
  return { ...epic, state: next, updatedAt: now }
}

// ---------------------------------------------------------------------------
// Summaries for prompts and the control panel
// ---------------------------------------------------------------------------

/** Sub counts for a progress line. */
export function epicProgress(epic) {
  const subs = subsOf(epic)
  const count = state => subs.filter(sub => String(sub.state) === state).length
  return {
    total: subs.length,
    merged: count('merged'),
    failed: count('rework'),
    blocked: count('blocked'),
    pending: count('pending'),
    inProgress: count('running') + count('awaiting_review'),
  }
}

/** One line per sub, in plan order: state, key, Issue, title, deps, attempts and PR. */
function subPlanLine(sub) {
  const issue = hasNumber(sub.number) ? ` #${sub.number}` : ''
  const deps = depsOf(sub).length > 0 ? depsOf(sub).join(', ') : 'none'
  const pr = hasNumber(sub.prNumber) ? `#${sub.prNumber}` : 'none'
  return `- [${String(sub.state)}] ${keyOf(sub)}${issue}: ${String(sub.title ?? '')} (deps: ${deps}) attempts=${Number(sub.attempts ?? 0)} pr=${pr}`
}

/** Markdown section describing the Epic and its subs for the Epic Session prompt. */
export function epicPromptSection(epic, { baseBranch } = {}) {
  const branch = String(epic?.branch ?? '')
  const base = String(baseBranch ?? epic?.baseBranch ?? '')
  const turn = epicTurnNeeded(epic)
  const lines = ['## Epic']
  lines.push(`- Epic Issue: #${String(epic?.number ?? '')} on branch \`${branch}\` (base \`${base}\`)`)
  lines.push(`- state: ${String(epic?.state ?? '')}`)
  for (const sub of subsOf(epic)) lines.push(subPlanLine(sub))
  lines.push(`- next: ${turn ? EPIC_PROMPT_TURN_TEXT[turn] : 'nothing is due now; report the current state and end the turn.'}`)
  return lines.join('\n')
}

/** Markdown section for a sub Run: what to build, and which branch its PR targets. */
export function subPromptSection(epic, sub, { baseBranch } = {}) {
  const branch = String(epic?.branch ?? '')
  const base = String(baseBranch ?? epic?.baseBranch ?? '')
  const key = keyOf(sub)
  const lines = ['## Epic sub task']
  lines.push(`- Epic Issue: #${String(epic?.number ?? '')} on branch \`${branch}\` (base \`${base}\`)`)
  lines.push(`- sub: ${key === '' ? '' : `${key} — `}${String(sub?.title ?? '')}`)
  const body = String(sub?.body ?? '').trim()
  if (body !== '') {
    lines.push('- sub Issue body:')
    for (const line of body.split('\n')) lines.push(`  ${line}`)
  }
  const deps = depsOf(sub)
  lines.push(`- depends on: ${deps.length === 0 ? 'none' : deps.map(dep => `${dep} (${String(subByKey(epic, dep)?.state ?? 'unknown')})`).join(', ')}`)
  lines.push(`- Open the pull request with base \`${branch}\`, not \`${base}\`: the Epic Session merges it into the Epic branch, and a human merges the Epic's own pull request later.`)
  return lines.join('\n')
}

/** What one Epic turn is for, in the words the Epic Session needs. */
export const EPIC_PROMPT_TURN_TEXT = {
  plan: 'Split the Epic into sub Issues and record the plan (keys, titles, bodies and dependencies) with `superagent_epic_plan`, then end the turn.',
  review: 'Review the sub pull requests listed as awaiting review, record one verdict for each with `superagent_epic_review`, and merge the passing ones with `superagent_epic_merge`.',
  decide: 'A sub failed or is blocked: rework it with `superagent_epic_sub(key, \'rework\')` or abandon it with `superagent_epic_sub(key, \'abandon\')`, naming the sub by its plan key (for example `01`).',
  final: 'Every sub is settled: make sure the Epic\'s own pull request to the base branch exists, then report — a human merges it.',
}

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

function subsOf(epic) {
  return Array.isArray(epic?.subs) ? epic.subs : []
}

function keyOf(sub) {
  return String(sub?.key ?? '')
}

function depsOf(sub) {
  return Array.isArray(sub?.dependsOn) ? sub.dependsOn.map(dep => String(dep)) : []
}

/** Platform Issue and PR numbers are strings on some platforms (see ADR 0029). */
function hasNumber(value) {
  return value !== undefined && value !== null && String(value) !== ''
}

/** A cleared value must read as absent, not as an undefined field. */
function without(object, name) {
  const copy = { ...object }
  delete copy[name]
  return copy
}

/** Every key the sub depends on, directly or through other subs. */
function transitiveDeps(epic, key) {
  const self = String(key)
  const seen = new Set()
  const stack = depsOf(subByKey(epic, self))
  while (stack.length > 0) {
    const dep = String(stack.pop())
    if (dep === self || seen.has(dep)) continue
    seen.add(dep)
    stack.push(...depsOf(subByKey(epic, dep)))
  }
  return seen
}

/**
 * Copy the Epic with one sub replaced; an unknown key returns an unchanged
 * copy. `change` receives the current sub and returns its replacement.
 */
function withSub(epic, key, change, now) {
  let found = false
  const subs = subsOf(epic).map(sub => {
    if (keyOf(sub) !== String(key)) return sub
    found = true
    return change(sub)
  })
  return found ? { ...epic, subs, updatedAt: now } : { ...epic }
}

/** Mark every unrunnable dependent as blocked after a sub became blocked or abandoned. */
function markBlockedDependents(epic, now) {
  const blocked = blockedSubs(epic)
  if (blocked.length === 0) return epic
  const keys = new Set(blocked.map(keyOf))
  return { ...epic, subs: subsOf(epic).map(sub => keys.has(keyOf(sub)) ? { ...sub, state: 'blocked' } : sub), updatedAt: now }
}
