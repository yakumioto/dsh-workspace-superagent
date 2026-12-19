// GitHub webhook verification and normalization. Pure: no I/O, no host
// services — the tests pin every branch of the mapping.
import { createHmac, timingSafeEqual } from 'node:crypto'

/** Verify `X-Hub-Signature-256: sha256=<hex>` against the raw request body. */
export function verifyGithubSignature(secret, rawBody, header) {
  if (!secret || !header) return false
  const expected = 'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex')
  const a = Buffer.from(expected)
  const b = Buffer.from(String(header))
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function labelsOf(payload) {
  return (payload.issue?.labels ?? payload.pull_request?.labels ?? [])
    .map(l => typeof l === 'string' ? l : l?.name).filter(Boolean)
}

function normalizePr(payload, action, deliveryId) {
  const pr = payload.pull_request
  const base = {
    providerEventId: deliveryId,
    repository: payload.repository?.full_name ?? '',
    objectType: 'pr',
    number: pr.number,
    actor: payload.sender?.login,
    labels: labelsOf(payload),
    title: pr.title,
    body: pr.body ?? '',
    version: pr.updated_at ?? String(pr.head?.sha ?? ''),
    headSha: pr.head?.sha,
    headRef: pr.head?.ref,
    baseRef: pr.base?.ref,
    state: pr.state,
    merged: pr.merged ?? false,
    mergedBy: pr.merged_by?.login,
  }
  if (action === 'opened' || action === 'reopened') return { ...base, kind: 'pr_' + action }
  if (action === 'synchronize') return { ...base, kind: 'pr_synchronized' }
  if (action === 'closed') return { ...base, kind: base.merged ? 'pr_merged' : 'pr_closed' }
  if (action === 'labeled' || action === 'unlabeled') return { ...base, kind: 'pr_' + action }
  if (action === 'review_requested') return { ...base, kind: 'pr_review_requested' }
  return null
}

function normalizeReview(payload, deliveryId) {
  const pr = payload.pull_request
  if (!pr) return null
  const state = payload.review?.state?.toLowerCase()
  return {
    providerEventId: deliveryId,
    repository: payload.repository?.full_name ?? '',
    objectType: 'pr',
    number: pr.number,
    kind: 'pr_review_submitted',
    reviewId: payload.review?.id,
    reviewState: state,
    actor: payload.review?.user?.login ?? payload.sender?.login,
    body: payload.review?.body ?? '',
    title: pr.title,
    labels: labelsOf(payload),
    version: payload.review?.submitted_at ?? pr.updated_at ?? '',
    headSha: pr.head?.sha,
    headRef: pr.head?.ref,
    baseRef: pr.base?.ref,
    state: pr.state,
  }
}

function normalizeComment(payload, deliveryId) {
  const isPr = Boolean(payload.pull_request) || payload.issue?.pull_request !== undefined
  const number = payload.issue?.number ?? payload.pull_request?.number
  if (number === undefined) return null
  const pr = payload.pull_request
  return {
    providerEventId: deliveryId,
    repository: payload.repository?.full_name ?? '',
    objectType: isPr ? 'pr' : 'issue',
    number,
    kind: isPr ? 'pr_comment' : 'issue_commented',
    actor: payload.comment?.user?.login ?? payload.sender?.login,
    body: payload.comment?.body ?? '',
    commentId: payload.comment?.id,
    labels: labelsOf(payload),
    title: payload.issue?.title ?? pr?.title,
    version: payload.comment?.updated_at ?? payload.comment?.created_at ?? '',
    headSha: pr?.head?.sha,
    headRef: pr?.head?.ref,
    baseRef: pr?.base?.ref,
    state: payload.issue?.state ?? pr?.state,
  }
}

function normalizeIssue(payload, action, deliveryId) {
  const issue = payload.issue
  if (!issue || issue.pull_request !== undefined) return null
  const base = {
    providerEventId: deliveryId,
    repository: payload.repository?.full_name ?? '',
    objectType: 'issue',
    number: issue.number,
    actor: payload.sender?.login,
    labels: labelsOf(payload),
    title: issue.title,
    body: issue.body ?? '',
    version: issue.updated_at ?? '',
    state: issue.state,
    stateReason: issue.state_reason,
  }
  if (['opened', 'closed', 'reopened', 'labeled', 'unlabeled', 'assigned', 'edited'].includes(action)) {
    return { ...base, kind: 'issue_' + action }
  }
  return null
}

function normalizeCheck(payload, deliveryId) {
  const check = payload.check_run
  if (!check) return null
  const prs = check.pull_requests ?? []
  const pr = prs[0]
  if (!pr) return null
  const conclusion = check.conclusion
  const failed = conclusion === 'failure' || conclusion === 'timed_out' || conclusion === 'cancelled'
  return {
    providerEventId: deliveryId,
    repository: payload.repository?.full_name ?? '',
    objectType: 'pr',
    number: pr.number,
    kind: failed ? 'pr_check_failed' : 'pr_check_completed',
    actor: payload.sender?.login,
    checkName: check.name,
    checkId: check.id,
    conclusion,
    headSha: check.head_sha,
    version: String(check.completed_at ?? check.updated_at ?? ''),
    title: check.name,
    labels: [],
  }
}

/**
 * Normalize one GitHub webhook delivery. Returns null for events the plugin
 * does not track (so the route can answer 202 and drop them).
 */
export function normalizeGithubEvent(eventName, payload, deliveryId) {
  switch (eventName) {
    case 'issues':
      return normalizeIssue(payload, payload.action, deliveryId)
    case 'issue_comment':
      return normalizeComment(payload, deliveryId)
    case 'pull_request':
      return normalizePr(payload, payload.action, deliveryId)
    case 'pull_request_review':
      return normalizeReview(payload, deliveryId)
    case 'pull_request_review_comment':
      return normalizePrComment(payload, deliveryId)
    case 'check_run':
      return normalizeCheck(payload, deliveryId)
    default:
      return null
  }
}

function normalizePrComment(payload, deliveryId) {
  const pr = payload.pull_request
  if (!pr) return null
  return {
    providerEventId: deliveryId,
    repository: payload.repository?.full_name ?? '',
    objectType: 'pr',
    number: pr.number,
    kind: 'pr_review_comment',
    actor: payload.comment?.user?.login ?? payload.sender?.login,
    body: payload.comment?.body ?? '',
    commentId: payload.comment?.id,
    title: pr.title,
    labels: labelsOf(payload),
    version: payload.comment?.updated_at ?? pr.updated_at ?? '',
    headSha: pr.head?.sha,
    headRef: pr.head?.ref,
    baseRef: pr.base?.ref,
    state: pr.state,
  }
}
