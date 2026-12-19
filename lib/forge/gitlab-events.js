// GitLab webhook verification and normalization. Field names follow the
// GitLab docs (webhook events: Merge Request Hook, Issue Hook, Note Hook,
// Pipeline Hook) — see docs/research/stage3-git-platforms.md.
import { createHmac, timingSafeEqual } from 'node:crypto'

/** Legacy secret-token header: plain equality in constant time. */
export function verifyGitlabToken(secret, header) {
  if (!secret || !header) return false
  const a = Buffer.from(String(secret))
  const b = Buffer.from(String(header))
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/** Standard Webhooks signing token: `v1,<base64 hmac>` over id.timestamp.body. */
export function verifyGitlabSignature(signingToken, { id, timestamp, body, signature }) {
  if (!signingToken || !signature || !id || !timestamp) return false
  const key = Buffer.from(String(signingToken).replace(/^whsec_/, ''), 'base64')
  const expected = 'v1,' + createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64')
  const list = String(signature).split(' ')
  for (const sig of list) {
    const a = Buffer.from(expected)
    const b = Buffer.from(sig)
    if (a.length === b.length && timingSafeEqual(a, b)) return true
  }
  return false
}

const labelTitles = list => (list ?? []).map(l => typeof l === 'string' ? l : l?.title ?? l?.name).filter(Boolean)

/**
 * GitLab webhook timestamps look like `2026-12-19 07:33:46 UTC`; normalize to
 * ISO-8601 so the router's timestamp ordering applies across platforms.
 */
export function gitlabVersion(t) {
  const text = String(t ?? '')
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC$/.exec(text)
  if (m) return `${m[1]}T${m[2]}Z`
  return text.replace(' ', 'T').replace(/ UTC$/, 'Z')
}
function iso(t) { return gitlabVersion(t) }

export function normalizeGitlabEvent(eventName, payload, deliveryId) {
  const event = String(eventName ?? '')
  const project = payload.project ?? payload.repository ?? {}
  const repo = project.path_with_namespace ?? payload.repository?.name ?? ''
  const actor = payload.user?.username ?? payload.user?.name
  const objKind = payload.object_kind ?? ''

  if (event === 'Merge Request Hook' || objKind === 'merge_request') {
    const a = payload.object_attributes ?? {}
    const action = a.action ?? 'update'
    const labels = labelTitles(a.labels ?? payload.labels)
    const base = {
      providerEventId: deliveryId, repository: repo, objectType: 'pr', number: a.iid,
      actor, labels, title: a.title, body: a.description ?? '',
      version: iso(a.updated_at), headSha: a.last_commit?.id, headRef: a.source_branch, baseRef: a.target_branch,
      state: a.state === 'opened' ? 'open' : a.state, merged: Boolean(a.merged_at), mergedBy: payload.user?.username,
    }
    if (action === 'open' || action === 'reopen') return { ...base, kind: action === 'open' ? 'pr_opened' : 'pr_reopened' }
    if (action === 'merge') return { ...base, kind: 'pr_merged' }
    if (action === 'close') return { ...base, kind: 'pr_closed' }
    // Only an update that carries oldrev is a code push to the source branch
    // (docs: oldrev is present only when there are actual code changes).
    if (action === 'update') return a.oldrev ? { ...base, kind: 'pr_synchronized', previousHeadSha: a.oldrev } : null
    if (action === 'approval' || action === 'approved') {
      return { ...base, kind: 'pr_review_submitted', reviewState: 'approved', body: '', actor: payload.user?.username }
    }
    if (action === 'unapproval' || action === 'unapproved') return null
    return null
  }
  if (event === 'Issue Hook' || objKind === 'issue') {
    const a = payload.object_attributes ?? {}
    const action = a.action ?? 'update'
    const labels = labelTitles(a.labels ?? payload.labels)
    const state = a.state === 'opened' ? 'open' : a.state
    const base = {
      providerEventId: deliveryId, repository: repo, objectType: 'issue', number: a.iid,
      actor, labels, title: a.title, body: a.description ?? '', version: iso(a.updated_at), state,
    }
    if (action === 'open') return { ...base, kind: 'issue_opened' }
    if (action === 'close') return { ...base, kind: 'issue_closed' }
    if (action === 'reopen') return { ...base, kind: 'issue_reopened' }
    if (action === 'update') {
      // A label change is the admission signal; an ordinary edit (description,
      // title, close) is not. `changes.labels` names the field that changed.
      const changed = payload.changes ?? {}
      const labelChange = Object.prototype.hasOwnProperty.call(changed, 'labels')
      return labelChange ? { ...base, kind: 'issue_labeled' } : null
    }
    return null
  }
  if (event === 'Note Hook' || objKind === 'note') {
    const attrs = payload.object_attributes ?? {}
    if (attrs.action !== 'create' || attrs.system) return null
    const mr = payload.merge_request
    const issue = payload.issue
    const target = mr ?? issue
    if (!target) return null
    const isPr = Boolean(mr) || attrs.noteable_type === 'MergeRequest'
    const number = isPr ? (mr?.iid ?? target.iid) : (issue?.iid ?? target.iid)
    return {
      providerEventId: deliveryId, repository: repo,
      objectType: isPr ? 'pr' : 'issue', number,
      kind: isPr ? 'pr_comment' : 'issue_commented',
      actor: payload.user?.username ?? payload.user?.name,
      body: attrs.note ?? '', commentId: attrs.id,
      labels: labelTitles(payload.merge_request?.labels ?? payload.issue?.labels),
      title: target.title,
      version: iso(attrs.updated_at ?? attrs.created_at),
      state: (target.state === 'opened' ? 'open' : target.state) ?? 'open',
      headSha: mr?.last_commit?.id, headRef: mr?.source_branch, baseRef: mr?.target_branch,
    }
  }
  if (event === 'Pipeline Hook' || objKind === 'pipeline') {
    const a = payload.object_attributes ?? {}
    const mr = payload.merge_request
    if (!mr) return null
    const failed = ['failed', 'canceled', 'cancelled'].includes(a.status)
    return {
      providerEventId: deliveryId, repository: repo, objectType: 'pr', number: mr.iid,
      kind: failed ? 'pr_check_failed' : 'pr_check_completed',
      actor, checkName: a.name ?? 'pipeline', checkId: a.id, conclusion: a.status,
      headSha: a.sha, version: iso(a.finished_at ?? a.updated_at ?? a.created_at),
      title: mr.title, labels: [], state: mr.state === 'opened' ? 'open' : mr.state,
      headRef: mr.source_branch, baseRef: mr.target_branch,
    }
  }
  return null
}
