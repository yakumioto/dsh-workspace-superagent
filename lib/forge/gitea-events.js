// Gitea webhook verification and normalization. Field names and header
// semantics follow the Gitea 1.22 webhook payloads observed on a local
// instance (docs/research/stage3-git-platforms.md).
import { createHmac, timingSafeEqual } from 'node:crypto'

/** Verify Gitea's `X-Gitea-Signature` (hex HMAC-SHA256, no prefix) or the GitHub-compatible header. */
export function verifyGiteaSignature(secret, rawBody, header) {
  if (!secret || !header) return false
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex')
  const raw = String(header).replace(/^sha256=/, '')
  const a = Buffer.from(expected)
  const b = Buffer.from(raw)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

const labelName = l => typeof l === 'string' ? l : l?.name
function labelsOf(payload) {
  const list = payload.pull_request?.labels ?? payload.issue?.labels ?? []
  const names = list.map(labelName).filter(Boolean)
  // Gitea may report labels as objects; strings mean the label names directly.
  return names
}

function issueState(state) {
  if (state === 'closed') return 'closed'
  if (state === 'open' || state === 'opened') return 'open'
  return state
}

function prBase(pr, payload, extra = {}) {
  return {
    repository: payload.repository?.full_name ?? '',
    objectType: 'pr',
    number: pr?.number ?? payload.number,
    actor: payload.sender?.login,
    labels: labelsOf(payload),
    title: pr?.title,
    body: pr?.body ?? '',
    version: String(pr?.updated_at ?? ''),
    headSha: pr?.head?.sha,
    headRef: pr?.head?.ref,
    baseRef: pr?.base?.ref,
    state: pr?.state,
    merged: Boolean(pr?.merged),
    mergedBy: typeof pr?.merged_by === 'string' ? pr.merged_by : pr?.merged_by?.login,
    ...extra,
  }
}

export function normalizeGiteaEvent(eventName, eventType, payload, deliveryId) {
  const action = payload.action
  const repo = payload.repository?.full_name ?? ''
  const sender = payload.sender?.login
  const kindName = String(eventName ?? '')
  const typeName = String(eventType ?? '')
  if (kindName === 'issues' || typeName === 'issue_label') {
    const issue = payload.issue
    if (!issue || issue.pull_request) return null
    let kind
    if (typeName === 'issue_label' || action === 'label_updated' || action === 'label_cleared') kind = 'issue_labeled'
    else if (action === 'opened') kind = 'issue_opened'
    else if (action === 'closed') kind = 'issue_closed'
    else if (action === 'reopened') kind = 'issue_reopened'
    else if (action === 'edited') kind = 'issue_edited'
    else if (action === 'assigned') kind = 'issue_assigned'
    else return null
    return {
      providerEventId: deliveryId, repository: repo, objectType: 'issue', number: issue.number,
      kind, actor: sender, labels: labelsOf(payload), title: issue.title, body: issue.body ?? '',
      version: String(issue.updated_at ?? ''), state: issueState(issue.state),
    }
  }
  if (typeName === 'issue_comment') {
    const issue = payload.issue
    const comment = payload.comment
    if (!issue || !comment || action !== 'created') return null
    const isPr = Boolean(payload.is_pull) || Boolean(issue.pull_request)
    // A Gitea issue comment payload carries no head SHA; the ticket's own
    // head stays the observed version for PR comments.
    return {
      providerEventId: deliveryId, repository: repo, objectType: isPr ? 'pr' : 'issue', number: issue.number,
      kind: isPr ? 'pr_comment' : 'issue_commented',
      actor: (typeof comment.user === 'string' ? comment.user : comment.user?.login) ?? sender,
      body: comment.body ?? '', commentId: comment.id,
      labels: labelsOf(payload), title: issue.title, version: String(comment.updated_at ?? comment.created_at ?? ''),
      state: issueState(issue.state),
    }
  }
  if (kindName === 'pull_request' || typeName === 'pull_request' || typeName.startsWith('pull_request_')) {
    const pr = payload.pull_request
    if (!pr) return null
    // Review deliveries carry a `review` object and a review-specific type.
    if (typeName.includes('review')) {
      const reviewType = String(payload.review?.type ?? typeName)
      const commentLike = reviewType.includes('review_comment')
      const state = reviewType.includes('approved') ? 'approved'
        : reviewType.includes('rejected') ? 'changes_requested'
        : reviewType.includes('requested') ? 'requested'
        : 'commented'
      return prBase(pr, payload, {
        providerEventId: deliveryId,
        kind: commentLike ? 'pr_review_comment' : (state === 'requested' ? 'pr_review_requested' : 'pr_review_submitted'),
        reviewState: state, body: payload.review?.content ?? '',
        actor: payload.review?.user?.login ?? sender,
        version: String(payload.review?.submitted_at ?? pr.updated_at ?? ''),
      })
    }
    let kind
    if (action === 'opened' || action === 'reopened') kind = 'pr_' + action
    else if (action === 'synchronized' || typeName === 'pull_request_sync') kind = 'pr_synchronized'
    else if (action === 'closed') kind = pr.merged ? 'pr_merged' : 'pr_closed'
    else if (action === 'labeled' || action === 'label_updated') kind = 'pr_labeled'
    else return null
    return prBase(pr, payload, { providerEventId: deliveryId, kind })
  }
  return null
}
