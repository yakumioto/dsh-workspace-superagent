// Pure ticket derivation from normalized Git events. No storage, no I/O.
// Every branch here is pinned by unit tests.
//
// The record parameters are structural (a Ticket, an event and a policy, each
// reduced to the fields this module reads) rather than the stored types: the
// decision stays testable from a bare literal, and a richer record still
// satisfies it. The decision results are discriminated unions so a caller
// narrows on `admit` instead of re-checking reason strings.
import { SYNTHETIC_PR_EVENT_KINDS, terminalEventPrState } from './readiness.ts'
import type { ReadinessFacts } from './readiness.ts'
import { sameNumber } from '../util/number-id.ts'

/** Which events ask for work on an Issue ticket. */
const ISSUE_TRIGGERS = new Set(['issue_opened', 'issue_labeled', 'issue_unlabeled', 'issue_reopened', 'issue_commented', 'issue_edited'])
/** Which events ask for work on an internal PR ticket (follow-up after a review, comment or failed check). */
const PR_TRIGGERS = new Set(['pr_review_submitted', 'pr_comment', 'pr_review_comment', 'pr_check_failed', ...SYNTHETIC_PR_EVENT_KINDS])
/** Which events ask for a read-only review of an external PR. */
const REVIEW_TRIGGERS = new Set(['pr_opened', 'pr_synchronized', 'pr_reopened'])
/** Issue states a comment asks work again from. */
const COMMENT_REOPENS = new Set(['waiting_external', 'processed', 'needs_human', 'rejected'])
/** Issue states an edit (superagent_update_issue or a platform edit) asks work again from. */
const EDIT_REOPENS = new Set(['processed'])
/** Issue states a reopen revives; the last three also clear their wait markers. */
const REOPEN_REVIVES = new Set(['closed', 'processed', 'needs_human', 'rejected', 'awaiting_approval'])
const REOPEN_CLEARS_WAIT = new Set(['needs_human', 'rejected', 'awaiting_approval'])

/** The seven working states of a Ticket plus `closed`. */
export type TicketState = 'pending' | 'tracking' | 'waiting_external' | 'needs_human' | 'awaiting_approval' | 'rejected' | 'closed' | 'processed'

/** The Ticket fields admission reads. */
export interface AdmissionTicket {
  objectType: 'issue' | 'pr' | string
  number?: string | number
  repository?: string
  state?: string
  externalState?: string
  labels?: string[]
  branch?: string
  approval?: { at: string }
  source?: { kind?: string, trusted?: boolean, runId?: string }
}

/** The event fields admission reads. */
export interface AdmissionEvent extends ReadinessFacts {
  kind: string
  objectType?: 'issue' | 'pr' | string
  number?: string | number
  repository?: string
  actor?: string
  commentId?: string | number
  labels?: string[]
  version?: string
}

/** The policy fields the admission decision needs. */
export interface AdmissionPolicy {
  triggerLabels: string[]
  allowedIdentities: string[]
  maxConcurrency: number
  retryLimit: number
  approveExternalIssues?: boolean
  reviewExternalPr?: boolean
  maxAwaitingApproval?: number
}

/** Just the retry budget, for a Run that is already ending. */
export interface RetryPolicy {
  retryLimit: number
}

/** Why a Ticket was refused a Run. */
export type AdmissionDenial =
  | 'no-trigger'
  | 'not-for-ticket'
  | 'needs-human'
  | 'provenance-unknown'
  | 'not-trigger'
  | 'closed'
  | 'awaiting-approval'
  | 'ticket-not-pending'
  | 'closed-external'
  | 'no-trigger-label'
  | 'actor-not-allowed'
  | 'self-event'
  | 'task-pr'
  | 'release-pr'
  | 'external-pr'
  | 'pr-not-open'
  | 'approval-limit'
  | 'ticket-busy'
  | 'branch-busy'
  | 'retry-limit'

/** A refused admission: no Run for this event now. */
export interface AdmissionDenied {
  admit: false
  reason: AdmissionDenial
}

/** An accepted admission: a work Run, or a read-only triage Run for an external Issue. */
export interface AdmissionGranted {
  admit: true
  reason: 'admitted' | 'queued'
  purpose?: 'triage'
}

export type Admission = AdmissionDenied | AdmissionGranted

export function appliesToTicket(
  ticket: { objectType?: string, number?: string | number, repository?: string },
  event: { objectType?: string, number?: string | number, repository?: string },
): boolean {
  return ticket.objectType === event.objectType && sameNumber(ticket.number, event.number) && ticket.repository === event.repository
}

export function isIssueTrigger(kind: string): boolean { return ISSUE_TRIGGERS.has(kind) }
export function isReviewTrigger(kind: string): boolean { return REVIEW_TRIGGERS.has(kind) }

/** The Run fields the failure rules read. */
export interface FailureRunRef {
  status?: string
  purpose?: string
  report?: { status?: string }
}

/**
 * A Run counts against the retry limit when it finished without a verified
 * result. A Worker that reports `waiting` (needs information, CI, a human) is
 * not a failure and does not consume retries.
 */
export function isFailureRun(run: FailureRunRef | null | undefined): boolean {
  if (!run) return false
  if (run.status === 'failed') return true
  if (run.status === 'unverified') return run.report?.status !== 'waiting'
  return false
}
// A triage Run is a lightweight, read-only check with its own retry rules:
// its failure never eats the work Run's retry budget.
export function failureCount(runs: Iterable<FailureRunRef | null | undefined> | null | undefined): number {
  return [...(runs ?? [])].filter(run => run?.purpose !== 'triage' && isFailureRun(run)).length
}

/**
 * Whether an Issue was created from a trusted source: an IM conversation
 * (an authorized user asked for it), the plugin/another Worker (agent), its
 * creator is the repository owner/maintainer, or the operator already
 * approved development of this Issue. Anything else is an external Issue
 * that must be triaged and approved before any work Run.
 */
export function isTrustedIssue(
  ticket: { approval?: { at: string }, source?: { kind?: string, trusted?: boolean } } | null | undefined,
  { hadWorkRun = false }: { hadWorkRun?: boolean } = {},
): boolean {
  if (ticket?.approval) return true
  // A Ticket that already had a work Run (created before this rule, or
  // approved) continues its development flow.
  if (hadWorkRun) return true
  const source = ticket?.source
  // Legacy tickets without a recorded provenance keep the old behaviour.
  if (!source) return true
  if (source.kind === 'im' || source.kind === 'agent') return true
  return source.kind === 'external' && source.trusted === true
}

/** An external Issue that still needs a triage and an operator approval. */
export function needsIssueApproval(
  ticket: { objectType?: string, approval?: { at: string }, source?: { kind?: string, trusted?: boolean } } | null | undefined,
  policy: { approveExternalIssues?: boolean } | null | undefined,
  { hadWorkRun = false }: { hadWorkRun?: boolean } = {},
): boolean {
  if (ticket?.objectType !== 'issue') return false
  if (policy?.approveExternalIssues === false) return false
  return !isTrustedIssue(ticket, { hadWorkRun })
}

/** Events that may start work on a PR ticket depend on its provenance. */
export function prTriggerFor(
  ticket: { source?: { kind?: string } },
  policy: { reviewExternalPr?: boolean } | null | undefined,
): ReadonlySet<string> {
  if (ticket.source?.kind === 'task' || ticket.source?.kind === 'release') return new Set()
  if (ticket.source?.kind === 'run') return PR_TRIGGERS
  if (policy?.reviewExternalPr === false) return new Set()
  return REVIEW_TRIGGERS
}

const ISO_VERSION = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2})?/

/**
 * Version tokens come in two kinds: ISO timestamps (webhook `updated_at`) and
 * commit SHAs. Only two timestamps are comparable; a SHA is never "older" than
 * a timestamp, so old snapshots are recognised only within the same kind.
 */
export function isOlderVersion(next: string | null | undefined, current: string | null | undefined): boolean {
  if (!next || !current) return false
  if (ISO_VERSION.test(next) && ISO_VERSION.test(current)) return String(next) < String(current)
  return false
}

/** Two events carrying the same version token are both current snapshots. */
export function isSameVersion(next: string | null | undefined, current: string | null | undefined): boolean {
  if (!next || !current) return false
  return String(next) === String(current)
}

/** Newer version never overwritten by an older one. ISO timestamps compare lexically. */
export function isNewerVersion(next: string | null | undefined, current: string | null | undefined): boolean {
  if (!current) return true
  if (!next) return false
  if (ISO_VERSION.test(next) && ISO_VERSION.test(current)) return String(next) > String(current)
  return String(next) !== String(current)
}

/** Labels that matter for admission: the event's snapshot, else the ticket's. */
export function effectiveLabels(
  ticket: { labels?: string[] },
  event: { labels?: string[] },
): string[] {
  if (Array.isArray(event.labels) && event.labels.length > 0) return event.labels
  return ticket.labels ?? []
}

/**
 * Decide whether a Ticket should get a new Run.
 *
 * Concurrency is a scheduling limit, not an admission denial: an admitted Run
 * that finds every slot taken is created `queued` (requirement §3.1), which is
 * why the granted variant separates `admitted` from `queued`.
 */
export function evaluateAdmission(input: {
  ticket: AdmissionTicket
  event: AdmissionEvent | null | undefined
  policy: AdmissionPolicy
  activeRun?: FailureRunRef | null
  branchBusy?: boolean
  activeCount?: number
  failedCount?: number
  selfLogin?: string | null
  externalIds?: ReadonlySet<string>
  unresolvedIntent?: unknown
  hadWorkRun?: boolean
  awaitingApprovalCount?: number
}): Admission {
  const {
    ticket, event, policy, activeRun, branchBusy, activeCount = 0,
    failedCount = 0, selfLogin = null, externalIds = new Set<string>(),
    hadWorkRun = false, awaitingApprovalCount = 0,
  } = input
  if (!event) return { admit: false, reason: 'no-trigger' }
  if (!appliesToTicket(ticket, event)) return { admit: false, reason: 'not-for-ticket' }
  // A needs_human ticket waits for a human decision: on an Issue an explicit
  // reopen or a qualifying comment asks for work again, everything else
  // (labels, edits, PR events) stays parked.
  const issueRevive = ticket.state === 'needs_human' && ticket.objectType === 'issue'
    && (event.kind === 'issue_reopened' || event.kind === 'issue_commented')
  if (ticket.state === 'needs_human' && !issueRevive) return { admit: false, reason: 'needs-human' }
  if (ticket.objectType === 'pr' && input.unresolvedIntent) {
    return { admit: false, reason: 'provenance-unknown' }
  }
  const state = ticket.state ?? ''
  if (ticket.objectType === 'issue') {
    if (!isIssueTrigger(event.kind)) return { admit: false, reason: 'not-trigger' }
    if (event.kind !== 'issue_reopened' && state === 'closed') return { admit: false, reason: 'closed' }
    // A comment on a still-open Issue asks for work again even after the
    // Issue was marked processed, is waiting for review or needs a human.
    // Labels and other events do not reopen those tickets; only
    // pending/tracking (or an explicit reopen) admits them.
    // With the gate off, an awaiting_approval Ticket is an ordinary open Issue
    // again: a comment admits it like any other waiting state.
    const gateOff = policy?.approveExternalIssues === false
    const commentReopens = event.kind === 'issue_commented'
      && (COMMENT_REOPENS.has(state) || (gateOff && state === 'awaiting_approval'))
    // An edited processed Issue asks for the change to be developed in a new
    // round (needs_human and awaiting_approval stay parked for a human).
    const editReopens = event.kind === 'issue_edited' && EDIT_REOPENS.has(state)
    // A triaged external Issue waits for the operator's decision: comments,
    // edits and labels neither start work nor re-triage it. An explicit
    // reopen asks for a fresh triage (still no work without an approval).
    // With the gate turned off, a Ticket left in awaiting_approval takes the
    // normal path again (a comment or reopen starts work).
    if (state === 'awaiting_approval' && !gateOff && event.kind !== 'issue_reopened') {
      return { admit: false, reason: 'awaiting-approval' }
    }
    if (event.kind !== 'issue_reopened' && !['pending', 'tracking'].includes(state) && !commentReopens && !editReopens) {
      return { admit: false, reason: 'ticket-not-pending' }
    }
    if (ticket.externalState === 'closed' && event.kind !== 'issue_reopened') return { admit: false, reason: 'closed-external' }
    const labels = effectiveLabels(ticket, event)
    if (policy.triggerLabels.length > 0) {
      const hit = policy.triggerLabels.some(label => labels.includes(label))
      if (!hit) return { admit: false, reason: 'no-trigger-label' }
    }
    if (policy.allowedIdentities.length > 0 && event.actor && !policy.allowedIdentities.includes(event.actor)) {
      return { admit: false, reason: 'actor-not-allowed' }
    }
    // A comment the plugin posted itself is never a request for more work
    // (its commentId is in the CallIntent ledger). Unlike the PR branch this
    // deliberately does not compare actor with the bot login: on GitHub the
    // bot may be the human's own gh account, and a human comment on an Issue
    // is a legitimate trigger.
    if (event.commentId && externalIds.has(`comment:${event.commentId}`)) return { admit: false, reason: 'self-event' }
  } else {
    // A comment the plugin itself posted (its commentId is in the CallIntent
    // ledger, including review-conclusion comments) is never a trigger on
    // either kind of PR.
    if (event.commentId && externalIds.has(`comment:${event.commentId}`)) return { admit: false, reason: 'self-event' }
    const triggers = prTriggerFor(ticket, policy)
    if (ticket.source?.kind === 'task') return { admit: false, reason: 'task-pr' }
    if (ticket.source?.kind === 'release') return { admit: false, reason: 'release-pr' }
    if (ticket.source?.kind !== 'run') {
      // External PR: read-only review only. Its events never grant write access.
      if (!isReviewTrigger(event.kind) || triggers.size === 0) return { admit: false, reason: 'external-pr' }
    } else if (!triggers.has(event.kind)) {
      return { admit: false, reason: 'not-trigger' }
    }
    if (ticket.externalState && ticket.externalState !== 'open') return { admit: false, reason: 'pr-not-open' }
    // A synthetic repair event carries the facts it was built from: a PR that
    // is already merged or closed there is terminal even while the local
    // Ticket still says `open` (issue #219). Never start repair work for it.
    if (terminalEventPrState(event)) return { admit: false, reason: 'pr-not-open' }
    if (state === 'closed') return { admit: false, reason: 'closed' }
    // The bot login may be the maintainer's own gh account. For an internal PR
    // that account can act on its own comments and reviews, so those are
    // suppressed as echoes. An external PR only reaches here on its review
    // triggers (opened/synchronized/reopened), which are never echoes: they
    // must start a read-only review even when that account opened the PR.
    if (ticket.source?.kind === 'run' && event.actor && selfLogin && event.actor === selfLogin) return { admit: false, reason: 'self-event' }
  }
  // An external Issue (its creator is not the repository owner/maintainer
  // and it was not created from IM or by the plugin) is never admitted to
  // work directly: its admission is a read-only triage Run, after which the
  // Ticket waits for the operator's approval.
  const needsTriage = needsIssueApproval(ticket, policy, { hadWorkRun })
  const maxAwaiting = policy.maxAwaitingApproval ?? 0
  if (needsTriage && maxAwaiting > 0 && awaitingApprovalCount >= maxAwaiting) {
    return { admit: false, reason: 'approval-limit' }
  }
  if (activeRun) return { admit: false, reason: 'ticket-busy' }
  if (branchBusy) return { admit: false, reason: 'branch-busy' }
  if (failedCount >= policy.retryLimit && policy.retryLimit >= 0) {
    return { admit: false, reason: 'retry-limit' }
  }
  // Concurrency is a scheduling limit, not an admission denial: the Run is
  // created queued and the pump starts it when a slot is free (requirement §3.1).
  if (activeCount >= policy.maxConcurrency) {
    return needsTriage ? { admit: true, reason: 'queued', purpose: 'triage' } : { admit: true, reason: 'queued' }
  }
  return needsTriage ? { admit: true, reason: 'admitted', purpose: 'triage' } : { admit: true, reason: 'admitted' }
}

export const TICKET_STATE = {
  pending: 'pending', tracking: 'tracking', waiting: 'waiting_external', human: 'needs_human', closed: 'closed',
  processed: 'processed', awaitingApproval: 'awaiting_approval', rejected: 'rejected',
} as const

/** The Ticket fields `stateAfterEvent` reads. */
export interface StateAfterEventTicket {
  objectType?: 'issue' | 'pr' | string
  state?: string
  externalState?: string
}

/** The state change one event implies; absent fields keep the current value. */
export interface TicketStateChange {
  state: TicketState
  externalState?: string
  clearWait?: boolean
}

/** Derive the ticket state after one event (before any Run is created). */
export function stateAfterEvent(ticket: StateAfterEventTicket, event: { kind: string }): TicketStateChange {
  const state = ticket.state
  if (ticket.objectType === 'issue') {
    if (event.kind === 'issue_closed') return { state: 'closed', externalState: 'closed', clearWait: true }
    if (event.kind === 'issue_reopened') {
      const revive = state !== undefined && REOPEN_REVIVES.has(state)
      return {
        state: revive ? 'pending' : (state === undefined ? 'pending' : state as TicketState),
        externalState: 'open',
        ...(state !== undefined && REOPEN_CLEARS_WAIT.has(state) ? { clearWait: true } : {}),
      }
    }
    if (event.kind === 'issue_opened') {
      return { state: state === 'closed' || state === undefined ? 'pending' : state as TicketState, externalState: 'open' }
    }
    return { state: (state ?? 'pending') as TicketState, externalState: ticket.externalState }
  }
  // PR
  if (event.kind === 'pr_merged') return { state: 'closed', externalState: 'merged', clearWait: true }
  if (event.kind === 'pr_closed') return { state: 'closed', externalState: 'closed', clearWait: true }
  // A synthetic repair event that carries a terminal state is a merge/close
  // fact the poller observed but could not dispatch as its own event: adopt it
  // so the Ticket stops saying `open` (issue #219).
  const reported = terminalEventPrState(event)
  if (reported) return { state: 'closed', externalState: reported, clearWait: true }
  if (event.kind === 'pr_reopened') {
    return { state: (state === 'closed' || state === undefined ? 'tracking' : state) as TicketState, externalState: 'open' }
  }
  // Merged or closed is terminal for every other PR event: a late
  // `pr_synchronized`, check or comment snapshot never reopens it.
  if (ticket.externalState === 'merged' || ticket.externalState === 'closed') {
    return { state: 'closed', externalState: ticket.externalState, clearWait: true }
  }
  if (event.kind === 'pr_opened' || event.kind === 'pr_synchronized') {
    return { state: (state ?? 'tracking') as TicketState, externalState: 'open' }
  }
  return { state: (state ?? 'tracking') as TicketState, externalState: ticket.externalState ?? 'open' }
}

/** The state a finished Run leaves behind; absent fields clear the marker. */
export interface AfterRunEnd {
  state: TicketState
  waitReason?: string
  recoveryCondition?: string
}

/** The Ticket fields `afterRunEnd` reads. */
export interface AfterRunEndTicket {
  objectType?: 'issue' | 'pr' | string
  state?: string
  externalState?: string
  waitReason?: string
}

/** The Run fields `afterRunEnd` reads. */
export interface AfterRunEndRun {
  status?: string
  purpose?: string
  error?: string
  interruptedBy?: string
  report?: { status?: string, summary?: string }
}

/** Should a finished Run put the ticket in needs_human? */
export function afterRunEnd(
  ticket: AfterRunEndTicket,
  run: AfterRunEndRun,
  policy: RetryPolicy | null | undefined,
  { failedCount = 0 }: { failedCount?: number } = {},
): AfterRunEnd {
  const state = ticket.state
  // A processed Issue stays processed whatever its in-flight Run ends with; a
  // finished Run must not reopen it and let new events admit another Run.
  if (state === 'processed') return { state: 'processed' }
  // A closed or merged PR is terminal: its in-flight Run ending never puts it
  // back to waiting for review or merge.
  if (state === 'closed' || (ticket.objectType === 'pr' && (ticket.externalState === 'merged' || ticket.externalState === 'closed'))) {
    return { state: 'closed', waitReason: undefined, recoveryCondition: undefined }
  }
  // A run that hit an unknown external outcome already parked the ticket for
  // a human; finishing the run must not quietly reset it to tracking.
  if (state === 'needs_human') {
    return { state: 'needs_human', waitReason: ticket.waitReason ?? 'needs human decision' }
  }
  if (run.status === 'interrupted') {
    // A planned plugin stop (configuration save) resumes automatically on the
    // next start; a crash or disposed Session needs a human to verify first.
    return {
      state: 'needs_human',
      waitReason: run.interruptedBy === 'shutdown'
        ? 'plugin stopped while the run was active (planned reload); it resumes after restart'
        : 'run interrupted; verify side effects before retrying',
    }
  }
  // A triage Run only decides whether an external Issue deserves work: its
  // end moves the Ticket to waiting for the operator's approval. A triage that
  // produced no conclusion parks for a human, who can requeue it (which runs
  // another triage, never work without approval).
  if (run.purpose === 'triage') {
    if (!run.report || run.status === 'failed' || run.status === 'cancelled') {
      return { state: 'needs_human', waitReason: run.error ?? 'triage did not produce a conclusion; requeue to triage again' }
    }
    return {
      state: 'awaiting_approval',
      waitReason: run.report.status === 'succeeded'
        ? undefined
        : (run.report.summary ?? run.error),
      recoveryCondition: undefined,
    }
  }
  if (run.report?.status === 'needs_human') return { state: 'needs_human', waitReason: run.report?.summary ?? 'needs human' }
  if (run.report?.status === 'waiting') {
    return {
      state: 'waiting_external', waitReason: run.report?.summary ?? 'waiting for information',
      recoveryCondition: 'new event or comment',
    }
  }
  if (isFailureRun(run)) {
    if (policy && failedCount >= policy.retryLimit) {
      return { state: 'needs_human', waitReason: `retry limit reached after ${failedCount} failed runs` }
    }
    return { state: 'tracking', waitReason: run.report?.summary ?? run.error }
  }
  if (ticket.objectType === 'issue') {
    if (run.status === 'succeeded') return { state: 'waiting_external', waitReason: 'waiting for PR review', recoveryCondition: 'new pr review or comment' }
    return { state: 'tracking' }
  }
  if (run.status === 'succeeded') return { state: 'waiting_external', waitReason: 'waiting for review or merge', recoveryCondition: 'review, comment, failed check or merge' }
  return { state: 'tracking' }
}
