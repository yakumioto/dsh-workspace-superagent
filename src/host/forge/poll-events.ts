// Turn one poll observation set into normalized Git events. Pure: the
// platform adapters only fetch and shape API objects; the diff against the
// previous snapshot (stored by the poller) decides which event kinds a
// snapshot change means. Every event id is derived from stable platform data
// so re-scanning an overlap window can only duplicate, never re-trigger.

import { canonicalNumber, numberKey, numberSetHas } from '../util/number-id.ts'
import type { PlatformNumber } from '../util/number-id.ts'

/** One Issue or PR, as the platform calls it. */
export type PolledObjectType = 'issue' | 'pr'

/**
 * The fields one snapshot carries: what the adapters shape from a platform
 * object, and what `normalizeSnapshot` fills in with defaults. A stored
 * snapshot record adds only its workspace key.
 */
export interface SnapshotFields {
  objectType: PolledObjectType
  /** Absent only when the platform reported no identifier; `normalizeSnapshot`
   *  keeps it absent rather than inventing one. */
  number?: PlatformNumber
  title?: string
  body?: string
  state?: string
  stateReason?: string
  labels?: string[]
  actor?: string
  trusted?: boolean
  createdAt?: string
  updatedAt?: string
  closedAt?: string
  mergedAt?: string
  merged?: boolean
  mergedBy?: string
  headSha?: string
  headRef?: string
  baseRef?: string
  approvedBy?: string[]
}

/** A snapshot after normalization: every comparable field is present. */
export interface NormalizedSnapshot extends SnapshotFields {
  title: string
  body: string
  state: string
  stateReason: string
  labels: string[]
  actor: string
  createdAt: string
  updatedAt: string
  closedAt: string
  mergedAt: string
  merged: boolean
  mergedBy: string
  headSha: string
  headRef: string
  baseRef: string
}

/**
 * One normalized platform event as the poller ingests it. Only the identity of
 * the event and of its object are always present; the rest describes the kind.
 */
export interface PolledEvent {
  repository: string
  objectType: PolledObjectType
  number?: PlatformNumber
  kind: string
  providerEventId: string
  actor?: string
  creator?: string
  labels?: readonly string[]
  title?: string
  body?: string
  version?: string
  state?: string
  stateReason?: string
  trusted?: boolean
  headSha?: string
  headRef?: string
  baseRef?: string
  merged?: boolean
  mergedBy?: string
  commentId?: unknown
  reviewId?: unknown
  reviewState?: string
  checkName?: string
  checkId?: unknown
  conclusion?: string
}

/** The observed platform payloads one poll round returned, before diffing. */
export interface PollObservations {
  objects?: readonly SnapshotFields[]
  comments?: readonly PolledComment[]
  reviews?: readonly PolledReview[]
  checks?: readonly PolledCheck[]
  approvals?: readonly PolledApproval[]
}

/** One comment (or review comment) the platform reported as changed. */
export interface PolledComment {
  objectType: PolledObjectType
  /** Absent when the snapshot it was read from carried no identifier. */
  number?: PlatformNumber
  id?: unknown
  body?: string
  actor?: string
  version?: string
  review?: boolean
}

/** One submitted review of an internal PR. */
export interface PolledReview {
  number?: PlatformNumber
  reviewId?: unknown
  id?: unknown
  reviewState?: string
  state?: string
  body?: string
  actor?: string
  version?: string
}

/** One completed CI result of an internal PR's head commit. */
export interface PolledCheck {
  number?: PlatformNumber
  headSha?: string
  headRef?: string
  baseRef?: string
  actor?: string
  checkId?: unknown
  checkName?: string
  conclusion?: string
  version?: string
}

/** The approver set of one internal PR (GitLab and Gitee report it in bulk). */
export interface PolledApproval {
  number?: PlatformNumber
  approvedBy?: readonly unknown[]
}

/** What one poll round produced: the events and the snapshots to persist. */
export interface PollResult {
  events: PolledEvent[]
  snapshots: PolledSnapshot[]
}

/**
 * A snapshot as it leaves the diff: addressable, so the poller can key it. The
 * only thing the diff drops is an object with no identifier at all
 * (`undefined`/`null`): `poll_snapshots` requires a string or an integer, and
 * because the write path does not validate, such a record would sit in the
 * domain until the NEXT open rejected it. An empty string is a different
 * matter — it is a legal, storable, readable key, so it is kept.
 *
 * This is the snapshot half only. The same identifier reaches the Ticket write
 * through the router, which is a pre-existing path and unchanged here.
 */
export interface PolledSnapshot extends SnapshotFields {
  number: PlatformNumber
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : value == null ? '' : String(value)
}

function labelsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map(label => (typeof label === 'string' ? label : label?.name ?? label?.title ?? '')).filter(Boolean)
}

function sameLabelSet(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const x = new Set(a ?? [])
  const y = new Set(b ?? [])
  return x.size === y.size && [...x].every(item => y.has(item))
}

/** The durable, comparable snapshot of one Issue or PR. */
export function normalizeSnapshot(raw: SnapshotFields): NormalizedSnapshot {
  const number = canonicalNumber(raw.number)
  return {
    objectType: raw.objectType === 'pr' ? 'pr' : 'issue',
    number: number === undefined ? raw.number : number,
    title: text(raw.title),
    body: text(raw.body),
    state: text(raw.state),
    stateReason: text(raw.stateReason),
    labels: labelsOf(raw.labels),
    actor: text(raw.actor),
    ...(typeof raw.trusted === 'boolean' ? { trusted: raw.trusted } : {}),
    createdAt: text(raw.createdAt),
    updatedAt: text(raw.updatedAt),
    closedAt: text(raw.closedAt),
    mergedAt: text(raw.mergedAt),
    merged: raw.merged === true,
    mergedBy: text(raw.mergedBy),
    headSha: text(raw.headSha),
    headRef: text(raw.headRef),
    baseRef: text(raw.baseRef),
    ...(Array.isArray(raw.approvedBy) ? { approvedBy: raw.approvedBy.map(text).filter(Boolean) } : {}),
  }
}

export const snapshotId = (objectType: PolledObjectType, number: PlatformNumber | undefined): string => `${objectType}:${numberKey(number)}`

/** The issue/pr state fields a terminal check reads (a Ticket or a snapshot). */
export interface TerminalStateFields {
  state?: string
  externalState?: string
}

/** A closed Issue is terminal: it is never polled again until reopened. */
export function isTerminalIssue(ticket: TerminalStateFields): boolean {
  return ticket.state === 'closed' || ticket.externalState === 'closed'
}

/** A merged/closed PR is terminal: its reviews, checks and statuses never reopen it. */
export function isTerminalPr(ticket: TerminalStateFields): boolean {
  return ticket.externalState === 'merged' || ticket.externalState === 'closed' || ticket.state === 'closed'
}

function afterBaseline(createdAt: string, baselineAt: string): boolean {
  if (!createdAt || !baselineAt) return false
  const created = Date.parse(createdAt)
  const baseline = Date.parse(baselineAt)
  if (!Number.isFinite(created) || !Number.isFinite(baseline)) return createdAt > baselineAt
  return created > baseline
}

/** Comments/reviews/checks older than the baseline are history, not news. */
function afterBaselineTime(version: string | undefined, baselineAt: string): boolean {
  if (!baselineAt) return true
  if (!version) return true
  return afterBaseline(version, baselineAt)
}

function snapshotEvents(
  forge: string,
  repository: string,
  next: NormalizedSnapshot,
  // The stored snapshot of the previous round, as the domain kept it: every
  // field optional, because an older release may have written fewer of them.
  // Comparing an absent field with a reported one is what the baseline did.
  prev: SnapshotFields | null,
  baselineAt: string,
  selfCreatedIssues: ReadonlySet<unknown>,
): PolledEvent[] {
  const events: PolledEvent[] = []
  const version = next.updatedAt || next.headSha || ''
  const base = {
    repository,
    objectType: next.objectType,
    number: next.number,
    // The object's creator, which is not necessarily the actor of this event
    // (a labeler or commenter). Issue trust belongs to the creator only.
    creator: next.actor,
    labels: next.labels,
    title: next.title,
    body: next.body,
    version,
    state: next.state,
    ...(typeof next.trusted === 'boolean' ? { trusted: next.trusted } : {}),
    ...(next.stateReason ? { stateReason: next.stateReason } : {}),
    ...(next.headSha ? { headSha: next.headSha } : {}),
    ...(next.headRef ? { headRef: next.headRef } : {}),
    ...(next.baseRef ? { baseRef: next.baseRef } : {}),
    ...(next.merged ? { merged: true } : {}),
    ...(next.mergedBy ? { mergedBy: next.mergedBy } : {}),
  }
  const push = (kind: string, actor?: string): void => {
    events.push({
      ...base,
      kind,
      ...(actor ? { actor } : {}),
      providerEventId: `poll:${forge}:${next.objectType}:${next.number}:${kind}:${version}`,
    })
  }
  const isPr = next.objectType === 'pr'
  const labelAdded = (removed: readonly string[], added: readonly string[]): boolean => added.some(label => !removed.includes(label))
  const selfCreated = !isPr && numberSetHas(selfCreatedIssues, next.number) && next.state !== 'closed'

  if (!prev) {
    // First time this object is seen. Only an object created after polling was
    // enabled is a new opened object; anything that already existed is just
    // the baseline snapshot (an old object must not trigger work). An Issue the
    // plugin itself created is not history: its confirmed create CallIntent
    // still opens it even when the first baseline is later than its creation.
    if (!selfCreated && !afterBaseline(next.createdAt, baselineAt)) return events
    push(next.objectType === 'pr' ? 'pr_opened' : 'issue_opened', next.actor)
    if (isPr && next.merged) push('pr_merged', next.mergedBy)
    else if (next.state === 'closed') push(isPr ? 'pr_closed' : 'issue_closed')
    return events
  }

  // A plugin-created Issue that still has no Ticket (its snapshot was recorded
  // before the create CallIntent was written, or the first baseline ran after
  // its creation) is admitted now, like a newly opened object. A state flip is
  // left to the normal diff below, which turns it into reopened/closed. The
  // poller only passes Issues with no Ticket, so once the Ticket exists this
  // cannot fire again.
  if (selfCreated && prev.state === next.state) push('issue_opened', next.actor)

  const prevLabels = prev.labels ?? []
  const labelsChanged = !sameLabelSet(prevLabels, next.labels)
  if (isPr) {
    if (next.merged && !prev.merged) push('pr_merged', next.mergedBy)
    else if (prev.state !== next.state) push(next.state === 'closed' ? 'pr_closed' : 'pr_reopened')
    if (next.headSha && prev.headSha && next.headSha !== prev.headSha) push('pr_synchronized')
    if (labelsChanged) push(labelAdded(prevLabels, next.labels) ? 'pr_labeled' : 'pr_unlabeled')
  } else {
    if (prev.state !== next.state) push(next.state === 'closed' ? 'issue_closed' : 'issue_reopened')
    if (labelsChanged) push(labelAdded(prevLabels, next.labels) ? 'issue_labeled' : 'issue_unlabeled')
    if (prev.title !== next.title || prev.body !== next.body) push('issue_edited')
  }
  return events
}

/** One poll round's inputs. */
export interface BuildPollEventsInput {
  forge: string
  repository: string
  observations?: PollObservations
  /** Snapshots keyed by `snapshotId()`. */
  previous?: ReadonlyMap<string, SnapshotFields>
  /** First poll time; anything created after is new. */
  baselineAt?: string
  /** Issue numbers (lossless keys) this workspace created itself; they open regardless of the baseline. */
  selfCreatedIssues?: ReadonlySet<unknown>
}

export function buildPollEvents({
  forge,
  repository,
  observations = {},
  previous = new Map(),
  baselineAt = '',
  selfCreatedIssues = new Set(),
}: BuildPollEventsInput): PollResult {
  const events: PolledEvent[] = []
  const next = new Map<string, SnapshotFields>(previous)
  const dirty = new Set<string>()
  const current = (snapshot: { objectType: PolledObjectType; number?: PlatformNumber }): SnapshotFields | undefined =>
    next.get(snapshotId(snapshot.objectType, snapshot.number))

  for (const raw of observations.objects ?? []) {
    const snapshot = normalizeSnapshot(raw)
    const prev = current(snapshot)
    const found = snapshotEvents(forge, repository, snapshot, prev ?? null, baselineAt, selfCreatedIssues)
    for (const event of found) events.push(event)
    next.set(snapshotId(snapshot.objectType, snapshot.number), snapshot)
    dirty.add(snapshotId(snapshot.objectType, snapshot.number))
  }

  // Approval lists (GitLab): an approval has no event id of its own, so the
  // snapshot's approvedBy set is the diff basis. The first observation only
  // records the baseline (never replays approvals made before polling began).
  for (const approval of observations.approvals ?? []) {
    const key = snapshotId('pr', approval.number)
    const snapshot = next.get(key)
    // The diff basis is the PREVIOUS snapshot: the object loop above may have
    // just replaced it with the MR's new state (e.g. a push and an approval
    // arriving in the same poll).
    const earlier = previous.get(key)
    if (!snapshot || !earlier) continue
    const before = earlier.approvedBy
    const after = Array.from(new Set((approval.approvedBy ?? []).map(text).filter(Boolean)))
    next.set(key, { ...snapshot, approvedBy: after })
    dirty.add(key)
    // No recorded approver set means this PR's approvals were never observed
    // yet: approvals that already existed at the baseline are not replayed,
    // while a PR created after the baseline reports its approvers right away.
    const known = Array.isArray(before) ? before : (afterBaseline(String(snapshot.createdAt ?? ''), baselineAt) ? [] : after)
    for (const actor of after) {
      if (known.includes(actor)) continue
      events.push({
        repository, objectType: 'pr', number: snapshot.number,
        kind: 'pr_review_submitted', reviewState: 'approved', reviewId: `approval:${actor}`,
        actor, body: '', labels: snapshot.labels, title: snapshot.title,
        version: snapshot.updatedAt, state: snapshot.state,
        ...(snapshot.headSha ? { headSha: snapshot.headSha } : {}),
        ...(snapshot.headRef ? { headRef: snapshot.headRef } : {}),
        ...(snapshot.baseRef ? { baseRef: snapshot.baseRef } : {}),
        providerEventId: `poll:${forge}:review:${snapshot.number}:approval:${actor}:${snapshot.updatedAt || ''}`,
      })
    }
  }

  const fieldsOf = (objectType: PolledObjectType, number: PlatformNumber | undefined): Partial<PolledEvent> => {
    const snapshot: Partial<SnapshotFields> = next.get(snapshotId(objectType, number)) ?? {}
    return {
      ...(snapshot.actor ? { creator: snapshot.actor } : {}),
      ...(typeof snapshot.trusted === 'boolean' ? { trusted: snapshot.trusted } : {}),
      labels: snapshot.labels ?? [],
      title: snapshot.title,
      state: snapshot.state,
      ...(snapshot.headSha ? { headSha: snapshot.headSha } : {}),
      ...(snapshot.headRef ? { headRef: snapshot.headRef } : {}),
      ...(snapshot.baseRef ? { baseRef: snapshot.baseRef } : {}),
    }
  }

  for (const comment of observations.comments ?? []) {
    if (!afterBaselineTime(comment.version, baselineAt)) continue
    const objectType: PolledObjectType = comment.objectType === 'pr' ? 'pr' : 'issue'
    const number = canonicalNumber(comment.number)
    const kind = objectType === 'issue' ? 'issue_commented' : (comment.review ? 'pr_review_comment' : 'pr_comment')
    events.push({
      repository, objectType, number, kind,
      ...(comment.actor ? { actor: text(comment.actor) } : {}),
      body: text(comment.body),
      commentId: comment.id,
      version: text(comment.version),
      ...fieldsOf(objectType, number),
      providerEventId: `poll:${forge}:comment:${kind}:${comment.id}:${text(comment.version)}`,
    })
  }

  for (const review of observations.reviews ?? []) {
    if (!afterBaselineTime(review.version, baselineAt)) continue
    const number = canonicalNumber(review.number)
    const reviewState = text(review.reviewState ?? review.state)
    events.push({
      repository, objectType: 'pr', number,
      kind: 'pr_review_submitted', reviewId: review.reviewId ?? review.id,
      reviewState,
      ...(review.actor ? { actor: text(review.actor) } : {}),
      body: text(review.body),
      version: text(review.version),
      ...fieldsOf('pr', number),
      providerEventId: `poll:${forge}:review:${review.reviewId ?? review.id}:${reviewState}:${text(review.version)}`,
    })
  }

  for (const check of observations.checks ?? []) {
    if (!afterBaselineTime(check.version, baselineAt)) continue
    const number = canonicalNumber(check.number)
    const conclusion = text(check.conclusion)
    const failed = ['failure', 'timed_out', 'cancelled', 'canceled', 'error', 'startup_failure', 'action_required'].includes(conclusion)
    const kind = failed ? 'pr_check_failed' : 'pr_check_completed'
    const fields = fieldsOf('pr', number)
    events.push({
      repository, objectType: 'pr', number, kind,
      checkName: text(check.checkName), checkId: check.checkId, conclusion,
      version: text(check.version),
      ...(check.headSha ? { headSha: check.headSha } : {}),
      labels: fields.labels, title: fields.title,
      ...(check.headRef ?? fields.headRef ? { headRef: check.headRef ?? fields.headRef } : {}),
      ...(check.baseRef ?? fields.baseRef ? { baseRef: check.baseRef ?? fields.baseRef } : {}),
      ...(check.actor ? { actor: text(check.actor) } : {}),
      providerEventId: `poll:${forge}:check:${number}:${check.checkId}:${conclusion}:${text(check.version)}`,
    })
  }

  const snapshots: PolledSnapshot[] = []
  for (const [key, snapshot] of next) {
    if (!dirty.has(key) || !snapshot?.objectType) continue
    // Only an absent identifier is dropped here; `''` and `0` are valid keys.
    const number = snapshot.number
    if (number === undefined || number === null) continue
    snapshots.push({ ...snapshot, number })
  }
  return { events, snapshots }
}
