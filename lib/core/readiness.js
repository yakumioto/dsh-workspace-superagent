// "Processed" semantics. An Issue is processed when its PR is ready to merge:
// CI passed and the code has no conflict. Every platform adapter normalizes
// the platform's own fields into three facts on `viewPr`:
//   hasConflicts: boolean | null   (null = unknown / not yet computed)
//   draft: boolean                 (a draft PR is not ready)
//   ciState: 'pass' | 'fail' | 'pending' | 'none' | 'unknown'
// This module owns the single decision so all platforms share one definition.

import { closesIssueIn } from './provenance.js'

export const PROCESSED_LABEL = '已处理'

/**
 * True when the PR can be treated as ready to merge: CI has passed (or the
 * project runs no CI) and the code has no merge conflict.
 */
export function isReadyForMerge(pr) {
  if (!pr) return false
  const state = String(pr.state ?? '').toLowerCase()
  if (state && !['open', 'opened'].includes(state)) return false
  if (pr.merged === true) return false
  if (pr.draft === true) return false
  if (pr.hasConflicts !== false) return false
  return pr.ciState === 'pass' || pr.ciState === 'none'
}

/** Terminal external state of a PR (`merged`/`closed`), or null while it is open. */
export function terminalPrState(facts) {
  if (!facts) return null
  if (facts.merged === true) return 'merged'
  const state = String(facts.state ?? '').toLowerCase()
  if (state === 'merged') return 'merged'
  if (state === 'closed') return 'closed'
  return null
}

/** Event kind of a synthetic conflict-repair request (see conflictFixEvent). */
export const CONFLICT_EVENT_KIND = 'pr_conflict_detected'

/** Event kind of a synthetic pre-merge version bump request. */
export const VERSION_EVENT_KIND = 'pr_version_missing'

/** Event kind of a synthetic request to merge the latest base branch into the PR branch. */
export const BASE_SYNC_EVENT_KIND = 'pr_base_sync'

/** Synthetic PR events the readiness poll dispatches; all are PR work triggers. */
export const SYNTHETIC_PR_EVENT_KINDS = new Set([CONFLICT_EVENT_KIND, VERSION_EVENT_KIND, BASE_SYNC_EVENT_KIND])

/**
 * Synthetic event asking a Worker to raise the version in the top-level `VERSION`
 * file in an open
 * PR. The providerEventId is bound to the PR head and the failed version check
 * (version, latest tag, reason) so repeated polls are deduped while a new head
 * or a newly tagged version asks again. `version` is the Ticket's observed
 * version so the router ordering stays consistent with platform timestamps.
 */
export function versionFixEvent({ repository, prTicket, facts = {}, check }) {
  const headSha = facts.headRefOid || prTicket.headSha || ''
  const headRef = facts.headRefName || prTicket.headRef || ''
  const baseRef = facts.baseRefName || prTicket.baseRef || ''
  const title = facts.title ?? prTicket.title ?? ''
  const version = prTicket.lastObservedVersion || facts.updatedAt || ''
  const detail = check.reason === 'version-invalid'
    ? '`VERSION` has no valid version (expected X.Y.Z, with an optional leading v).'
    : check.reason === 'version-not-above-base'
      ? `\`VERSION\` version is ${check.version} but the base branch ${baseRef || 'base'} is at ${check.baseVersion} (latest tag ${check.latestTag ?? 'none'}).`
      : `\`VERSION\` version is ${check.version} but the latest tag is ${check.latestTag ?? 'none (v0.0.0 baseline)'}.`
  return {
    repository,
    objectType: 'pr',
    number: prTicket.number,
    kind: VERSION_EVENT_KIND,
    ...(title ? { title } : {}),
    state: 'open',
    ...(version ? { version } : {}),
    body: `PR #${prTicket.number} cannot be released: ${detail} Add or bump the top-level \`VERSION\` file in this PR (a feature increments the minor, a fix the patch; it must be higher than the base branch's \`VERSION\` and every existing \`vX.Y.Z\` tag), commit and push.`,
    ...(headSha ? { headSha } : {}),
    ...(headRef ? { headRef } : {}),
    ...(baseRef ? { baseRef } : {}),
    providerEventId: `readiness:version:${repository}:pr:${prTicket.number}:${headSha}:${check.version}:${check.latestTag ?? ''}:${check.baseVersion ?? ''}:${check.reason}`,
  }
}

/**
 * Build a synthetic PR work event whose providerEventId is bound to the PR
 * head and the base commit (or base ref when the commit is unknown), so a
 * repeated poll of the same (head, base) is deduped while a new head or base
 * asks again. `version` reuses the Ticket's observed version instead of
 * inventing a synthetic token: the router adopts `event.version` as
 * `lastObservedVersion`, and a non-ISO token would break the timestamp
 * ordering of later snapshots.
 */
function prRepairEvent({ kind, idPrefix, repository, prTicket, facts = {}, body }) {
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
    state: 'open',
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
export function hasMergeConflict(pr) {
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
export function conflictFixEvent({ repository, prTicket, facts = {} }) {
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
export function baseSyncEvent({ repository, prTicket, facts = {} }) {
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
export function externalPrStaleCommentText({ baseRef, conflict }) {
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
export function withClosingReference(body, issueNumber, repository = null) {
  const text = String(body ?? '').trim()
  if (closesIssueIn(text, issueNumber, repository)) return String(body ?? '')
  const suffix = `Closes #${issueNumber}`
  return text === '' ? suffix : `${text}\n\n${suffix}`
}

/** Comment posted on the Issue once its PR is ready to merge. */
export function processedCommentText({ issue, pr }) {
  const issueNumber = issue?.number !== undefined ? `Issue #${issue.number} ` : ''
  const number = pr?.number !== undefined ? `#${pr.number}` : 'PR'
  const link = pr?.url ? `\n${pr.url}` : ''
  return `已处理：${issueNumber}的 PR ${number} 已满足合并条件（CI 通过，无代码冲突）。PR 合并后本 Issue 会自动关闭。${link}`
}

/** Chat reply sent to the IM conversation that created the Issue. */
export function processedReplyText({ issue, pr }) {
  const title = issue?.title ? `「${issue.title}」` : ''
  const number = issue?.number !== undefined ? `Issue #${issue.number}` : 'Issue'
  const prNumber = pr?.number !== undefined ? `PR #${pr.number}` : 'PR'
  const link = pr?.url ? `：${pr.url}` : ''
  return `你提交的需求${title}已处理（${number}）。${prNumber} 已可合并${link}`
}
