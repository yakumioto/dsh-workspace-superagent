// "Processed" semantics. An Issue is processed when its PR is ready to merge:
// CI passed and the code has no conflict. Every platform adapter normalizes
// the platform's own fields into three facts on `viewPr`:
//   hasConflicts: boolean | null   (null = unknown / not yet computed)
//   draft: boolean                 (a draft PR is not ready)
//   ciState: 'pass' | 'fail' | 'pending' | 'none' | 'unknown'
// This module owns the single decision so all platforms share one definition.
//
// The fact shapes below are structural and every field is optional: a platform
// adapter fills what its API reports, and a unit test builds a bare literal.
// A full `PrFacts` satisfies them, which is what keeps one definition of
// "ready" across four platforms.
import { closesIssueIn } from './provenance.ts'
import type { CiState } from './ports.ts'

export const PROCESSED_LABEL = '已处理'

/** The PR facts this module reads. Unknown fields stay absent, not false. */
export interface ReadinessFacts {
  state?: string
  merged?: boolean
  draft?: boolean
  hasConflicts?: boolean | null
  ciState?: CiState
  headRefOid?: string
  headRefName?: string
  baseRefOid?: string
  baseRefName?: string
  title?: string
  body?: string
  url?: string
  updatedAt?: string
  number?: string | number
}

/** The Ticket fields a repair event copies over from the observed PR. */
export interface PrTicketRef {
  number: string | number
  headSha?: string
  headRef?: string
  baseRef?: string
  title?: string
  lastObservedVersion?: string
}

/**
 * True when the PR can be treated as ready to merge: CI has passed (or the
 * project runs no CI) and the code has no merge conflict.
 */
export function isReadyForMerge(pr: ReadinessFacts | null | undefined): boolean {
  if (!pr) return false
  const state = String(pr.state ?? '').toLowerCase()
  if (state && !['open', 'opened'].includes(state)) return false
  if (pr.merged === true) return false
  if (pr.draft === true) return false
  if (pr.hasConflicts !== false) return false
  return pr.ciState === 'pass' || pr.ciState === 'none'
}

/** Terminal external state of a PR (`merged`/`closed`), or null while it is open. */
export function terminalPrState(facts: ReadinessFacts | null | undefined): 'merged' | 'closed' | null {
  if (!facts) return null
  if (facts.merged === true) return 'merged'
  const state = String(facts.state ?? '').toLowerCase()
  if (state === 'merged') return 'merged'
  if (state === 'closed') return 'closed'
  return null
}

/** Event kind of a synthetic conflict-repair request (see conflictFixEvent). */
export const CONFLICT_EVENT_KIND = 'pr_conflict_detected'

/** Event kind of a synthetic request to merge the latest base branch into the PR branch. */
export const BASE_SYNC_EVENT_KIND = 'pr_base_sync'

/** Synthetic PR events the readiness poll dispatches; all are PR work triggers. */
export const SYNTHETIC_PR_EVENT_KINDS: ReadonlySet<string> = new Set([CONFLICT_EVENT_KIND, BASE_SYNC_EVENT_KIND])

/**
 * A synthetic PR work event built by this module. It is not a stored
 * `WorkEvent` yet: the router turns it into one, and it deliberately carries
 * the PR facts it was built from so admission can re-check them.
 */
export interface SyntheticPrEvent extends ReadinessFacts {
  providerEventId: string
  repository: string
  objectType: 'pr'
  number: string | number
  kind: string
  body: string
  state: string
  version?: string
  headSha?: string
  headRef?: string
  baseRef?: string
}

/**
 * Terminal state a synthetic PR event reports about its own PR, or null while
 * the PR is still open. A synthetic event carries the facts it was built from,
 * so admission can refuse it even when the local Ticket still says `open`.
 */
export function terminalEventPrState(event: (ReadinessFacts & { kind?: string }) | null | undefined): 'merged' | 'closed' | null {
  if (!event || !event.kind || !SYNTHETIC_PR_EVENT_KINDS.has(event.kind)) return null
  return terminalPrState(event)
}

/** What a repair event's body text is rendered from. */
interface RepairBodyContext {
  target: string
  prNumber: string | number
}

/**
 * Build a synthetic PR work event whose providerEventId is bound to the PR
 * head and the base commit (or base ref when the commit is unknown), so a
 * repeated poll of the same (head, base) is deduped while a new head or base
 * asks again. `version` reuses the Ticket's observed version instead of
 * inventing a synthetic token: the router adopts `event.version` as
 * `lastObservedVersion`, and a non-ISO token would break the timestamp
 * ordering of later snapshots.
 *
 * A merged or closed PR is terminal: no repair request is built for it at all
 * (issue #219). The event also carries the real state instead of a hardcoded
 * `open`, so admission can refuse a stale event.
 */
function prRepairEvent({ kind, idPrefix, repository, prTicket, facts = {}, body }: {
  kind: string
  idPrefix: string
  repository: string
  prTicket: PrTicketRef
  facts?: ReadinessFacts
  body: (context: RepairBodyContext) => string
}): SyntheticPrEvent | null {
  if (terminalPrState(facts)) return null
  const headSha = facts.headRefOid || prTicket.headSha || ''
  const baseSha = facts.baseRefOid || ''
  const baseRef = facts.baseRefName || prTicket.baseRef || ''
  const headRef = facts.headRefName || prTicket.headRef || ''
  const baseToken = baseSha || baseRef
  const title = facts.title ?? prTicket.title ?? ''
  const version = prTicket.lastObservedVersion || facts.updatedAt || ''
  return {
    repository,
    objectType: 'pr',
    number: prTicket.number,
    kind,
    ...(title ? { title } : {}),
    state: String(facts.state ?? 'open').toLowerCase(),
    ...(version ? { version } : {}),
    body: body({ target: baseRef || 'the base branch', prNumber: prTicket.number }),
    ...(headSha ? { headSha } : {}),
    ...(headRef ? { headRef } : {}),
    ...(baseRef ? { baseRef } : {}),
    providerEventId: `${idPrefix}:${repository}:pr:${prTicket.number}:${headSha}:${baseToken}`,
  }
}

/**
 * True when an open PR has a merge conflict that a Worker should resolve.
 * `null`/unknown mergeability is not a conflict.
 */
export function hasMergeConflict(pr: ReadinessFacts | null | undefined): boolean {
  if (!pr) return false
  const state = String(pr.state ?? '').toLowerCase()
  if (state && !['open', 'opened'].includes(state)) return false
  if (pr.merged === true) return false
  return pr.hasConflicts === true
}

/**
 * Synthetic event asking a Worker to merge the base branch into the PR branch
 * and resolve its conflicts. The providerEventId is bound to the PR head and
 * base commits: repeated polls of the same conflict are deduped by the router,
 * while a new head or base asks again. `version` is the Ticket's observed
 * version so it never replaces the platform's timestamp ordering.
 */
export function conflictFixEvent({ repository, prTicket, facts = {} }: {
  repository: string
  prTicket: PrTicketRef
  facts?: ReadinessFacts
}): SyntheticPrEvent | null {
  return prRepairEvent({
    kind: CONFLICT_EVENT_KIND,
    idPrefix: 'readiness:conflict',
    repository, prTicket, facts,
    body: ({ target, prNumber }) => `PR #${prNumber} has merge conflicts with ${target}. Merge the latest ${target} into the PR branch, resolve every conflict, run the project's checks, commit and push the fix.`,
  })
}

/**
 * Synthetic event asking a Worker to merge the latest base branch into an
 * open PR branch that is behind it. The providerEventId is bound to the PR
 * head and the base commit: repeated polls of the same (head, base) are deduped
 * by the router, while a new head or a new base asks again. The Worker push
 * triggers the platform's CI for the PR again; a merge conflict is resolved by
 * the same Worker (or by the conflict-repair event if it remains conflicted).
 */
export function baseSyncEvent({ repository, prTicket, facts = {} }: {
  repository: string
  prTicket: PrTicketRef
  facts?: ReadinessFacts
}): SyntheticPrEvent | null {
  return prRepairEvent({
    kind: BASE_SYNC_EVENT_KIND,
    idPrefix: 'readiness:base-sync',
    repository, prTicket, facts,
    body: ({ target, prNumber }) => `PR #${prNumber} is behind ${target}. Merge the latest ${target} into the PR branch, resolve any conflict, run the project's checks, commit and push the update so the PR's CI runs against the new base.`,
  })
}

/**
 * One comment on an external PR that conflicts with or is behind its base
 * branch. External PRs are read-only for the plugin: it never pushes to their
 * branch, so a stale PR is reported to its author instead of being repaired.
 */
export function externalPrStaleCommentText({ baseRef, conflict }: { baseRef?: string, conflict?: boolean }): string {
  const target = baseRef || 'the base branch'
  if (conflict) {
    return `This PR has merge conflicts with \`${target}\`. Please merge the latest \`${target}\` into the PR branch and resolve the conflicts.`
  }
  return `This PR is behind \`${target}\`. Please merge the latest \`${target}\` into the PR branch so the PR is up to date.`
}

/**
 * Add `Closes #<issue>` to a PR body so the platform closes the Issue when the
 * PR is merged. The plugin itself never closes an Issue.
 */
export function withClosingReference(
  body: string | null | undefined,
  issueNumber: string | number,
  repository: string | null = null,
): string {
  const text = String(body ?? '').trim()
  if (closesIssueIn(text, issueNumber, repository)) return String(body ?? '')
  const suffix = `Closes #${issueNumber}`
  return text === '' ? suffix : `${text}\n\n${suffix}`
}

/** The Issue fields a processed notice reads. */
export interface ProcessedIssueRef {
  number?: string | number
  title?: string
}

/** The PR fields a processed notice reads. */
export interface ProcessedPrRef {
  number?: string | number
  url?: string
  headSha?: string
}

/** Comment posted on the Issue once its PR is ready to merge. */
export function processedCommentText({ issue, pr }: { issue?: ProcessedIssueRef | null, pr?: ProcessedPrRef | null }): string {
  const issueNumber = issue?.number !== undefined ? `Issue #${issue.number} ` : ''
  const number = pr?.number !== undefined ? `#${pr.number}` : 'PR'
  const link = pr?.url ? `\n${pr.url}` : ''
  const commit = pr?.headSha ? `（提交 ${shortSha(pr.headSha)}）` : ''
  return `已处理：${issueNumber}的 PR ${number} 已满足合并条件（CI 通过，无代码冲突）${commit}。PR 合并后本 Issue 会自动关闭。${link}`
}

/** Chat reply sent to the IM conversation that created the Issue. */
export function processedReplyText({ issue, pr }: { issue?: ProcessedIssueRef | null, pr?: ProcessedPrRef | null }): string {
  const title = issue?.title ? `「${issue.title}」` : ''
  const number = issue?.number !== undefined ? `Issue #${issue.number}` : 'Issue'
  const prNumber = pr?.number !== undefined ? `PR #${pr.number}` : 'PR'
  const link = pr?.url ? `：${pr.url}` : ''
  const commit = pr?.headSha ? `（提交 ${shortSha(pr.headSha)}）` : ''
  return `你提交的需求${title}已处理（${number}）。${prNumber} 已可合并${commit}${link}`
}

/** Short commit id shown in a processed notice so a later round is distinguishable. */
function shortSha(sha: string | number): string {
  return String(sha).slice(0, 7)
}
