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
//
// The single import below is a type-only view of the stored records, so the
// module keeps its promise: nothing here reaches the world, and a decision can
// be replayed from the record alone (ADR 0036).

import type { Epic, EpicSub } from './records.ts'

/** An Epic's own lifecycle state. */
export type EpicState = Epic['state']
/** The state of one sub Issue of an Epic plan. */
export type EpicSubState = EpicSub['state']
/** What one Epic turn is for. */
export type EpicTurn = 'plan' | 'review' | 'decide' | 'final'
/** How a sub's dependencies let it run now. */
export type DependencyState = 'ready' | 'waiting' | 'blocked'
/** A review verdict on a sub pull request. */
export type ReviewVerdict = NonNullable<EpicSub['review']>['verdict']

/**
 * A platform Issue or PR number as the adapters report it. Gitee numbers Issues
 * with case-sensitive ids such as `IL67YF` (ADR 0029), so a number that only
 * ever reaches a prompt or a branch name is not guaranteed to be an integer;
 * the module reads them all through `String(...)` or `hasNumber`.
 */
export type PlatformNumber = string | number

/**
 * One sub Issue as this module reads and writes it: every stored field, but
 * `subId` is optional because the service mints it when it persists a plan
 * (`epic-service.ts`), and a freshly planned sub does not carry one yet. A
 * stored `EpicSub` therefore satisfies this type.
 *
 * `number` and `prNumber` are the platform's own ids, passed through unchanged
 * by the service, so this view keeps the wider `PlatformNumber` the storage
 * schema narrows to an integer.
 */
export type EpicSubRecord = Omit<EpicSub, 'subId' | 'number' | 'prNumber'> & {
  subId?: string
  number?: PlatformNumber
  prNumber?: PlatformNumber
}

/** An Epic record as this module reads and writes it: the stored record, with a planned sub's id still outstanding. */
export type EpicRecord = Omit<Epic, 'subs' | 'prNumber'> & {
  subs: EpicSubRecord[]
  prNumber?: PlatformNumber
}

/** The sub fields the prompt sections and the graph helpers read. */
export type EpicSubText = Partial<Pick<EpicSub, 'key' | 'title' | 'body' | 'dependsOn'>>

/** One normalized entry of a plan the Epic Session submitted. */
export interface EpicPlanEntry {
  key: string
  title: string
  body: string
  dependsOn: string[]
}

/** A plan after validation: the normalized entries, or why it was refused. */
export type EpicPlanResult =
  | { ok: true, subs: EpicPlanEntry[] }
  | { ok: false, error: string }

/** A transition that replaces one record, or why it was refused. */
export type EpicChange =
  | { ok: true, epic: EpicRecord }
  | { ok: false, error: string }

/** The merge gate's answer: the sub that may merge, or why it may not. */
export type EpicMergeGate =
  | { ok: true, sub: EpicSubRecord }
  | { ok: false, error: string }

/**
 * The answer of a retry decision. A retry that reaches the attempt cap also
 * returns the updated Epic, because the caller has to persist the blocked state.
 */
export type EpicRework =
  | { ok: true, limitReached?: undefined, epic: EpicRecord }
  | { ok: false, limitReached?: undefined, error: string }
  | { ok: false, limitReached: true, error: string, epic: EpicRecord }

/** Sub counts for a progress line. */
export interface EpicProgress {
  total: number
  merged: number
  failed: number
  blocked: number
  pending: number
  inProgress: number
}

export const EPIC_STATES: readonly EpicState[] = ['planning', 'running', 'pr_open', 'done', 'needs_human', 'cancelled']
export const SUB_STATES: readonly EpicSubState[] = ['pending', 'running', 'awaiting_review', 'rework', 'merged', 'abandoned', 'blocked']

/** Sub Issue plan keys are short human labels ("01", "02"); they also name the dependency edges. */
export const EPIC_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,15}$/
export const DEFAULT_EPIC_MAX_ATTEMPTS = 3
/** Terminal sub states: the Epic never dispatches them again. */
export const SETTLED_SUB_STATES: readonly EpicSubState[] = ['merged', 'abandoned']

const MAX_PLAN_SUBS = 50
const MAX_TITLE_LENGTH = 200
const MAX_BODY_LENGTH = 20000

/** Sub states that need no further turn of their own. */
const FAILED_SUB_STATES: readonly EpicSubState[] = ['rework', 'blocked']
/** Sub states that make an Epic request blocked, so dependents cannot run. */
const BLOCKING_SUB_STATES: readonly EpicSubState[] = ['abandoned', 'blocked']

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

/**
 * Validate a plan the Epic Session submitted and normalize it. Dependencies may
 * name keys defined later in the array (the plan is one list, not a stream), and
 * the graph must stay acyclic: a cycle would make every member wait forever.
 *
 * The input is what a tool call carried, so it is `unknown` until checked.
 */
export function planFromInput(subs: unknown): EpicPlanResult {
  if (!Array.isArray(subs)) return { ok: false, error: 'a plan must be an array of sub Issues' }
  const list: readonly unknown[] = subs
  if (list.length === 0) return { ok: false, error: 'a plan must name at least one sub Issue' }
  if (list.length > MAX_PLAN_SUBS) return { ok: false, error: `a plan may hold at most ${MAX_PLAN_SUBS} sub Issues` }

  const order: string[] = []
  const entries: EpicPlanEntry[] = []
  const position = new Map<string, number>()
  for (const [index, input] of list.entries()) {
    if (!isRecord(input)) return { ok: false, error: `sub ${index + 1} is not an object` }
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
    const named: readonly unknown[] = Array.isArray(raw) ? raw : []
    position.set(key, index)
    order.push(key)
    entries.push({ key, title, body, dependsOn: named.map(dep => String(dep)) })
  }

  for (const entry of entries) {
    const seen = new Set<string>()
    for (const dep of entry.dependsOn) {
      if (dep === entry.key) return { ok: false, error: `sub ${entry.key}: a sub cannot depend on itself` }
      if (!position.has(dep)) return { ok: false, error: `sub ${entry.key}: unknown dependency ${dep}` }
      if (seen.has(dep)) return { ok: false, error: `sub ${entry.key}: duplicate dependency ${dep}` }
      seen.add(dep)
    }
    // Report the plan back in plan order so a reader compares it with the input.
    entry.dependsOn = [...entry.dependsOn].sort((a, b) => (position.get(a) ?? 0) - (position.get(b) ?? 0))
  }

  const depsByKey = new Map<string, string[]>(entries.map((entry): [string, string[]] => [entry.key, entry.dependsOn]))
  const cycle = findCycle(order, key => depsByKey.get(key) ?? [])
  if (cycle) return { ok: false, error: 'the dependency graph has a cycle: ' + cycle.join(' -> ') }

  return { ok: true, subs: entries }
}

/**
 * First cycle found by a depth-first walk, as `[a, b, ..., a]` (the start is
 * repeated so the printed message reads as a loop), or null when the graph is
 * acyclic.
 */
function findCycle(order: readonly string[], depsOf: (key: string) => string[]): string[] | null {
  const WHITE = 0
  const GREY = 1
  const BLACK = 2
  const colour = new Map<string, number>(order.map((key): [string, number] => [key, WHITE]))
  const path: string[] = []

  const visit = (key: string): string[] | null => {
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
export function topologicalOrder(subs: readonly EpicSubText[] | null | undefined): string[] | null {
  const order: string[] = []
  const depsByKey = new Map<string, string[]>()
  const list: readonly EpicSubText[] = Array.isArray(subs) ? subs : []
  for (const sub of list) {
    const key = keyOf(sub)
    if (depsByKey.has(key)) continue
    depsByKey.set(key, depsOf(sub))
    order.push(key)
  }
  const emitted = new Set<string>()
  const out: string[] = []
  let progressed = true
  while (out.length < order.length && progressed) {
    progressed = false
    for (const key of order) {
      if (emitted.has(key)) continue
      const waiting = (depsByKey.get(key) ?? []).some(dep => depsByKey.has(dep) && !emitted.has(dep))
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
export function subByKey(epic: EpicRecord, key: string): EpicSubRecord | null {
  return subsOf(epic).find(sub => keyOf(sub) === String(key)) ?? null
}

/** Keys of the subs that transitively depend on `key`. */
export function dependentsOf(epic: EpicRecord, key: string): string[] {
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
export function depState(epic: EpicRecord, sub: EpicSubText): DependencyState {
  const deps = [...transitiveDeps(epic, keyOf(sub))].map(key => subByKey(epic, key)).filter(dep => dep !== null)
  if (deps.some(dep => BLOCKING_SUB_STATES.includes(dep.state))) return 'blocked'
  if (deps.some(dep => dep.state !== 'merged')) return 'waiting'
  return 'ready'
}

/** Subs the Epic Session may start now, in plan order. */
export function dispatchableSubs(epic: EpicRecord): EpicSubRecord[] {
  // Only `pending` is dispatchable. `rework` means "the Epic Session must decide
  // whether to retry or abandon" and `reworkSub` is that decision: dispatching a
  // `rework` sub would both re-run it and ask for the same decision every tick.
  return subsOf(epic).filter(sub => sub.state === 'pending' && depState(epic, sub) === 'ready')
}

/** Subs that a dependency failure made unrunnable but which are not settled yet. */
export function blockedSubs(epic: EpicRecord): EpicSubRecord[] {
  return subsOf(epic).filter(sub =>
    !SETTLED_SUB_STATES.includes(sub.state) && depState(epic, sub) === 'blocked')
}

// ---------------------------------------------------------------------------
// What the Epic Session must do next
// ---------------------------------------------------------------------------

/** True when every sub reached a terminal state (an Epic with no subs is not settled). */
export function epicSettled(epic: EpicRecord): boolean {
  const subs = subsOf(epic)
  return subs.length > 0 && subs.every(sub => SETTLED_SUB_STATES.includes(sub.state))
}

/** Subs whose PR waits for an Epic review, sorted by key. */
export function pendingReviewSubs(epic: EpicRecord): EpicSubRecord[] {
  return subsOf(epic)
    .filter(sub => sub.state === 'awaiting_review' && hasNumber(sub.prNumber))
    .sort((a, b) => keyOf(a).localeCompare(keyOf(b)))
}

/** Subs that need a decision: rework them, or abandon them. */
export function failedSubs(epic: EpicRecord): EpicSubRecord[] {
  return subsOf(epic).filter(sub => FAILED_SUB_STATES.includes(sub.state))
}

/**
 * What the next Epic turn is for, or null when nothing is due now. One Epic
 * turn runs at a time (`activeRun`), a decision on a failed sub always comes
 * before reviewing or finishing, and 'done'/'cancelled'/'needs_human' wait for
 * an operator instead of burning turns.
 */
export function epicTurnNeeded(epic: EpicRecord, { activeRun = false }: { activeRun?: boolean } = {}): EpicTurn | null {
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
export function applyPlan(epic: EpicRecord, subs: unknown, now: string): EpicChange {
  const plan = planFromInput(subs)
  if (!plan.ok) return plan
  const existing = new Map<string, EpicSubRecord>(subsOf(epic).map((sub): [string, EpicSubRecord] => [keyOf(sub), sub]))
  const planned = new Set<string>(plan.subs.map(entry => entry.key))
  for (const [key, sub] of existing) {
    if (planned.has(key)) continue
    if (String(sub.state ?? 'pending') !== 'pending') {
      return { ok: false, error: `the plan drops sub ${key}, which has already started` }
    }
  }
  const nextSubs = plan.subs.map((entry): EpicSubRecord => {
    const previous = existing.get(entry.key)
    return previous ? carrySub(previous, entry) : { ...entry, state: 'pending', attempts: 0 }
  })
  return { ok: true, epic: { ...epic, state: 'running', subs: nextSubs, updatedAt: now } }
}

/** Fields of a started sub that a replan must not lose. */
const CARRIED_SUB_FIELDS = ['subId', 'ticketId', 'number', 'runId', 'prNumber', 'prUrl', 'headSha', 'review', 'error', 'note'] as const

/** Keep a started sub's live fields while taking its text and edges from the new plan. */
function carrySub(previous: EpicSubRecord, entry: EpicPlanEntry): EpicSubRecord {
  // The live fields are copied by name rather than one by one, so the record is
  // assembled as a plain object and the last step states the stored shape.
  const carried: Record<string, unknown> = { ...entry, state: String(previous.state ?? 'pending'), attempts: Number(previous.attempts ?? 0) }
  for (const name of CARRIED_SUB_FIELDS) if (previous[name] !== undefined) carried[name] = previous[name]
  return carried as EpicSubRecord
}

/** Record that the sub's Run started, with the Ticket and Issue it works on. */
export function applySubRun(
  epic: EpicRecord,
  key: string,
  { runId, ticketId, number, now }: { runId?: string, ticketId?: string, number?: PlatformNumber, now: string },
): EpicRecord {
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
export function applySubResult(
  epic: EpicRecord,
  key: string,
  {
    status, prNumber, prUrl, headSha, error, now,
  }: { status?: string, prNumber?: PlatformNumber, prUrl?: string, headSha?: string, error?: string, now: string },
): EpicRecord {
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
export function applyReview(
  epic: EpicRecord,
  key: string,
  { verdict, headSha, summary, now }: { verdict?: string, headSha?: string, summary?: string, now: string },
): EpicChange {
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
export function canMergeSub(
  epic: EpicRecord,
  key: string,
  { ready, headSha }: { ready?: boolean, headSha?: string | null } = {},
): EpicMergeGate {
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
export function reworkSub(
  epic: EpicRecord,
  key: string,
  { reason, maxAttempts = DEFAULT_EPIC_MAX_ATTEMPTS, now }: { reason?: string, maxAttempts?: number, now: string },
): EpicRework {
  const sub = subByKey(epic, key)
  if (!sub) return { ok: false, error: `unknown sub ${key}` }
  const limit = Number(maxAttempts ?? DEFAULT_EPIC_MAX_ATTEMPTS)
  const attempts = Number(sub.attempts ?? 0) + 1
  const overLimit = attempts >= limit
  const worked = withSub(epic, key, current => ({
    ...without(current, 'review'),
    attempts,
    state: overLimit ? 'blocked' : 'pending',
    note: String(reason ?? ''),
  }), now)
  const next = markBlockedDependents(worked, now)
  if (overLimit) return { ok: false, limitReached: true, error: `sub ${key} reached the rework limit of ${limit} attempts`, epic: next }
  return { ok: true, epic: next }
}

/** Give up on one sub; everything that depends on it becomes blocked. */
export function abandonSub(
  epic: EpicRecord,
  key: string,
  { reason, now }: { reason?: string, now: string },
): EpicRecord {
  const next = withSub(epic, key, sub => ({ ...sub, state: 'abandoned', note: String(reason ?? '') }), now)
  return markBlockedDependents(next, now)
}

/** Record that the sub PR was merged into the Epic branch (its dependents wake up). */
export function markMerged(
  epic: EpicRecord,
  key: string,
  { sha, now }: { sha?: string, now: string },
): EpicRecord {
  return withSub(epic, key, sub => ({ ...sub, state: 'merged', headSha: sha ?? sub.headSha }), now)
}

/** Record a newer sub PR head; a new push invalidates the verdict of the old one. */
export function applySubHead(
  epic: EpicRecord,
  key: string,
  { headSha, now }: { headSha?: string, now: string },
): EpicRecord {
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
export function epicStateAfterRun(
  epic: EpicRecord,
  {
    runStatus, reportStatus, interruptedBy, now,
  }: { runStatus?: string, reportStatus?: string, interruptedBy?: string, now: string },
): EpicRecord {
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
export function epicProgress(epic: EpicRecord): EpicProgress {
  const subs = subsOf(epic)
  const count = (state: string) => subs.filter(sub => String(sub.state) === state).length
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
function subPlanLine(sub: EpicSubRecord): string {
  const issue = hasNumber(sub.number) ? ` #${sub.number}` : ''
  const deps = depsOf(sub).length > 0 ? depsOf(sub).join(', ') : 'none'
  const pr = hasNumber(sub.prNumber) ? `#${sub.prNumber}` : 'none'
  return `- [${String(sub.state)}] ${keyOf(sub)}${issue}: ${String(sub.title ?? '')} (deps: ${deps}) attempts=${Number(sub.attempts ?? 0)} pr=${pr}`
}

/** Markdown section describing the Epic and its subs for the Epic Session prompt. */
export function epicPromptSection(epic: EpicRecord, { baseBranch }: { baseBranch?: string } = {}): string {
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
export function subPromptSection(
  epic: EpicRecord,
  sub: EpicSubText | null | undefined,
  { baseBranch }: { baseBranch?: string } = {},
): string {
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
export const EPIC_PROMPT_TURN_TEXT: Record<EpicTurn, string> = {
  plan: 'Split the Epic into sub Issues and record the plan (keys, titles, bodies and dependencies) with `superagent_epic_plan`, then end the turn.',
  review: 'Review the sub pull requests listed as awaiting review, record one verdict for each with `superagent_epic_review`, and merge the passing ones with `superagent_epic_merge`.',
  decide: 'A sub failed or is blocked: rework it with `superagent_epic_sub(key, \'rework\')` or abandon it with `superagent_epic_sub(key, \'abandon\')`, naming the sub by its plan key (for example `01`).',
  final: 'Every sub is settled: make sure the Epic\'s own pull request to the base branch exists, then report — a human merges it.',
}

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

/** A value that survived a `typeof` check, as a plain field bag. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function subsOf(epic: EpicRecord): EpicSubRecord[] {
  return Array.isArray(epic?.subs) ? epic.subs : []
}

function keyOf(sub: EpicSubText | null | undefined): string {
  return String(sub?.key ?? '')
}

function depsOf(sub: EpicSubText | null | undefined): string[] {
  return Array.isArray(sub?.dependsOn) ? sub.dependsOn.map(dep => String(dep)) : []
}

/** Platform Issue and PR numbers are strings on some platforms (see ADR 0029). */
function hasNumber(value: unknown): boolean {
  return value !== undefined && value !== null && String(value) !== ''
}

/** A cleared value must read as absent, not as an undefined field. */
function without<T extends object, K extends keyof T>(object: T, ...names: K[]): Omit<T, K> {
  const copy = { ...object }
  for (const name of names) Reflect.deleteProperty(copy, name)
  return copy
}

/** Every key the sub depends on, directly or through other subs. */
function transitiveDeps(epic: EpicRecord, key: string): Set<string> {
  const self = String(key)
  const seen = new Set<string>()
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
function withSub(
  epic: EpicRecord,
  key: string,
  change: (sub: EpicSubRecord) => EpicSubRecord,
  now: string,
): EpicRecord {
  let found = false
  const subs = subsOf(epic).map(sub => {
    if (keyOf(sub) !== String(key)) return sub
    found = true
    return change(sub)
  })
  return found ? { ...epic, subs, updatedAt: now } : { ...epic }
}

/** Mark every unrunnable dependent as blocked after a sub became blocked or abandoned. */
function markBlockedDependents(epic: EpicRecord, now: string): EpicRecord {
  const blocked = blockedSubs(epic)
  if (blocked.length === 0) return epic
  const keys = new Set<string>(blocked.map(keyOf))
  return {
    ...epic,
    subs: subsOf(epic).map((sub): EpicSubRecord => keys.has(keyOf(sub)) ? { ...sub, state: 'blocked' } : sub),
    updatedAt: now,
  }
}
