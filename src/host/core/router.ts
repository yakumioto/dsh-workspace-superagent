// Event intake and admission: persists every normalized event, updates its
// Ticket, and decides whether a Run is needed. Pure decisions live in
// ticket-logic.ts; this module is the storage-facing part.
import { eventKey, ticketKey } from '../store/domain.ts'
import { shortHash } from '../util/ids.ts'
import { redact } from '../util/redact.ts'
import {
  evaluateAdmission, stateAfterEvent, afterRunEnd, appliesToTicket, isNewerVersion, isOlderVersion,
  isSameVersion, failureCount, isReviewTrigger, needsIssueApproval,
} from './ticket-logic.ts'
import type { Admission } from './ticket-logic.ts'
import { matchPrIntent, hasUnresolvedPrIntent, issueRefsInPr, intentMatchesIssue, prSourceKindForRun } from './provenance.ts'
import type { PrIdentity } from './provenance.ts'
import { SYNTHETIC_PR_EVENT_KINDS } from './readiness.ts'
import type { ReadinessFacts } from './readiness.ts'
import { sameNumber } from '../util/number-id.ts'
import { errorText } from './session-host.ts'
import type {
  Binding, CallIntent, LedgerCall, Policy, Run, Ticket, TicketSource, WorkEvent,
} from './records.ts'
import type { RepoPort } from './ports.ts'

const ISSUE_COMMENT_HISTORY = 20
/** Issue changes that are delivered into an active Run instead of queued. */
const ISSUE_STEER_KINDS = new Set(['issue_edited', 'issue_commented', 'issue_labeled', 'issue_unlabeled'])
/** Issue changes produced by the IM update tool (its polled echo is suppressed). */
const ISSUE_UPDATE_KINDS = new Set(['issue_edited', 'issue_labeled', 'issue_unlabeled'])

/**
 * One normalized platform event, as the poller, the readiness poll and the IM
 * tools hand it to the router. Every field the router reads is named here; the
 * PR facts stay optional because only some events carry them.
 */
export interface RouterEvent extends ReadinessFacts {
  providerEventId: string
  kind: string
  objectType: 'issue' | 'pr'
  number: string | number
  repository: string
  title?: string
  body?: string
  state?: string
  version?: string
  actor?: string
  /** The Issue author on a polled snapshot (trust belongs to the creator, not the actor). */
  creator?: string
  trusted?: boolean
  commentId?: string | number
  labels?: string[]
  summary?: string
  headSha?: string
  headRef?: string
  baseRef?: string
  merged?: boolean
  /** Set by a caller that already resolved the PR's provenance. */
  _source?: TicketSource
}

/**
 * The storage this module reads. `RepoPort` covers it, except the CallIntent
 * ledger, whose `receipt`/`expectedExternal` the schema keeps opaque while this
 * module compares their fields (see `LedgerCall`); the ledger's read side is
 * declared with those fields named and its write side keeps the stored record.
 */
export interface RouterStore extends Omit<RepoPort, 'calls'> {
  calls: {
    get(callId: string): LedgerCall | undefined
    entries(): Iterable<[string, LedgerCall]>
    put(callId: string, value: CallIntent): Promise<void>
  }
}

/** What a Run is asked to do, as the router's admission decision settles it. */
export interface CreateRunOptions {
  workspaceId: string
  ticket: Ticket
  branch?: string
  triggerEventIds: string[]
  kind: string
  purpose: string
  reviewedHead?: string
  /** The event that asked for the Run; absent for an operator action. */
  event?: RouterEvent
}

/** Create the queued Run admission decided on. */
export type CreateRun = (options: CreateRunOptions) => Promise<Run> | Run

/** Steer one Issue change into the Run already working on it. */
export interface SteerIssueUpdateArgs {
  workspaceId: string
  ticket: Ticket
  event: RouterEvent
  activeRun: Run
}

/** True when the change reached the active Run's Session. */
export type SteerIssueUpdate = (
  args: SteerIssueUpdateArgs,
) => Promise<boolean | void> | boolean | void

/** Everything `createRouter` accepts. */
export interface RouterOptions {
  repo: RouterStore
  log?: (message: string) => void
  createRun: CreateRun
  steerIssueUpdate?: SteerIssueUpdate | null
}

/** What handling one event decided. */
export interface HandleResult {
  admit?: boolean
  duplicate?: boolean
  ticketId?: string
  runId?: string
  reason?: string
}

/** What an operator action on one Ticket decided. */
export interface RouterResult {
  admit: boolean
  reason: string
  ticketId?: string
  runId?: string
  workspaceId?: string
}

/** The optional per-event inputs a caller may supply. */
export interface HandleEventOptions {
  selfLogin?: string | null
}

/** The per-event inputs `maybeSchedule` reads. */
export interface ScheduleOptions {
  selfUpdate?: boolean
  selfLogin?: string | null
}

/** One Ticket's fields plus the branch admission should judge it by. */
type AdmissionTicketInput = Ticket & { branch?: string }

/** The Run fields a finished Run reports; the router stamps `endedAt`. */
export type RunOutcome = Partial<Run>

/** The router the service keeps. */
export interface Router {
  handleEvent(binding: Binding, event: RouterEvent, options?: HandleEventOptions): Promise<HandleResult>
  persistEvent(
    workspaceId: string,
    event: RouterEvent,
    status?: WorkEvent['status'],
  ): Promise<{ event: WorkEvent, duplicate: boolean }>
  finishRun(runId: string, outcome: RunOutcome): Promise<void>
  requeueTicket(ticketId: string): Promise<RouterResult>
  reviewTicket(ticketId: string): Promise<RouterResult>
  approveTicket(ticketId: string): Promise<RouterResult>
  rejectTicket(ticketId: string): Promise<RouterResult>
  newTicket(workspaceId: string, event: RouterEvent): Ticket
  appliesToTicket: typeof appliesToTicket
  linkReferencedIssues(workspaceId: string, prTicket: Ticket, event: RouterEvent): Promise<void>
}

/**
 * Keep the latest Issue comments on the Ticket so a Run can see every comment
 * in its context, not only the event that happened to trigger it.
 */
function withIssueComment(
  comments: Ticket['comments'],
  event: RouterEvent,
): Ticket['comments'] {
  const body = String(event.body ?? '')
  if (!body.trim()) return comments
  const key = event.commentId !== undefined ? String(event.commentId) : event.providerEventId
  const existing = Array.isArray(comments) ? comments : []
  if (key && existing.some(comment => comment.key === key)) return existing
  const entry: NonNullable<Ticket['comments']>[number] = {
    ...(key ? { key } : {}),
    ...(event.actor ? { actor: event.actor } : {}),
    body: body.slice(0, 4000),
    ...(event.version ? { version: event.version } : {}),
  }
  return [...existing, entry].slice(-ISSUE_COMMENT_HISTORY)
}

export function createRouter({
  repo, log = () => {}, createRun, steerIssueUpdate = null,
}: RouterOptions): Router {
  function newTicket(workspaceId: string, event: RouterEvent): Ticket {
    const now = new Date().toISOString()
    const isPr = event.objectType === 'pr'
    return {
      ticketId: ticketKey(workspaceId, event.repository, event.objectType, event.number),
      workspaceId,
      objectType: event.objectType,
      number: event.number,
      repository: event.repository,
      state: 'pending',
      title: event.title,
      body: event.body,
      labels: event.labels ?? [],
      externalState: event.objectType === 'issue' ? event.state : (event.kind === 'pr_merged' || event.merged === true ? 'merged' : event.state ?? 'open'),
      source: isPr ? prSource(workspaceId, event) : issueSource(workspaceId, event),
      links: [],
      lastObservedVersion: event.version,
      ...(event.objectType === 'pr' && event.headRef ? { headRef: event.headRef } : {}),
      ...(event.objectType === 'pr' && event.baseRef ? { baseRef: event.baseRef } : {}),
      createdAt: now,
      updatedAt: now,
    }
  }

  // Provenance: a PR is internal when it matches a confirmed superagent_create_pr
  // CallIntent, or when its head branch is the branch of a work Run in this
  // workspace (a Worker may open the PR with gh/glab/tea instead of the plugin
  // tool). The event may have arrived before the creation receipt, so every
  // PR event is checked against the ledger and the Runs.
  function allCalls(): LedgerCall[] { return [...repo.calls.entries()].map(([, c]) => c) }

  function workRunOnBranch(workspaceId: string, branch: string | undefined): Run | null {
    if (!branch) return null
    const runs = repo.runsOfWorkspace(workspaceId)
      .filter(r => r.branch === branch && r.purpose !== 'review' && r.purpose !== 'task' && r.purpose !== 'release')
      .sort((a, b) => String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? '')) || String(b.runId).localeCompare(String(a.runId)))
    return runs[0] ?? null
  }

  /** A task Run's PR: a task PR (never an internal development PR). */
  function taskRunOnBranch(workspaceId: string, branch: string | undefined): Run | null {
    if (!branch) return null
    const runs = repo.runsOfWorkspace(workspaceId)
      .filter(r => r.branch === branch && r.purpose === 'task')
      .sort((a, b) => String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? '')) || String(b.runId).localeCompare(String(a.runId)))
    return runs[0] ?? null
  }

  function intendedSource(workspaceId: string, pr: PrIdentity, actor: string | undefined): TicketSource | null {
    const calls = allCalls()
    const intent = matchPrIntent(calls, workspaceId, pr)
    if (intent) {
      const run = repo.runOf(intent.runId)
      return { kind: prSourceKindForRun(run), runId: intent.runId, actor, callId: intent.callId }
    }
    // A still-unconfirmed creation intent means the plugin may be creating the
    // PR itself; admission must wait for reconciliation, not claim it by branch.
    if (hasUnresolvedPrIntent(calls, workspaceId, { branch: pr.headRef, number: pr.number })) return null
    const taskRun = taskRunOnBranch(workspaceId, pr.headRef)
    if (taskRun) return { kind: 'task', runId: taskRun.runId, actor }
    const run = workRunOnBranch(workspaceId, pr.headRef)
    return run ? { kind: 'run', runId: run.runId, actor } : null
  }

  function prSource(workspaceId: string, event: RouterEvent): TicketSource {
    return event._source ?? intendedSource(workspaceId, event, event.actor) ?? { kind: 'external', actor: event.actor }
  }

  /**
   * Where an Issue came from. The plugin's own `superagent_create_issue`
   * CallIntent records the originating IM message (`inboundKey`) when an
   * IM-triggered Session created it after an IM conversation; a Worker-created Issue has a
   * CallIntent without `inboundKey`; anything else was created by a developer
   * directly on the platform.
   */
  function issueSource(workspaceId: string, event: RouterEvent): TicketSource {
    const call = allCalls().find(c => intentMatchesIssue(c, workspaceId, event.repository, event.number))
    // A polled event's `creator` is the Issue's author; its `actor` may be a
    // later labeler or commenter. Trust belongs to the creator only.
    const creator = event.creator ?? event.actor
    if (!call) {
      return {
        kind: 'external', actor: creator,
        ...(typeof event.trusted === 'boolean' ? { trusted: event.trusted } : {}),
      }
    }
    return {
      kind: call.inboundKey ? 'im' : 'agent',
      actor: creator,
      callId: call.callId,
      ...(call.inboundKey ? { inboundKey: call.inboundKey } : {}),
    }
  }

  function reconcileIssueSource(workspaceId: string, ticket: Ticket, event: RouterEvent): Ticket {
    if (ticket.source?.kind === 'im') return ticket
    const source = issueSource(workspaceId, event)
    if (source.kind !== 'external') return { ...ticket, source }
    // A polled snapshot always describes the creator's trust, whoever acted
    // this time; only accept it for the recorded creator.
    if (typeof event.trusted === 'boolean' && source.actor === ticket.source?.actor
      && ticket.source?.trusted !== event.trusted) {
      // The recorded source keeps its shape; only the trust bit is replaced.
      return { ...ticket, source: { ...ticket.source, trusted: event.trusted } as TicketSource }
    }
    return ticket
  }

  function reconcilePrSource(workspaceId: string, ticket: Ticket, event: RouterEvent): Ticket {
    if (ticket.objectType !== 'pr' || ticket.source?.kind === 'run' || ticket.source?.kind === 'task' || ticket.source?.kind === 'release') return ticket
    const source = intendedSource(workspaceId, {
      number: ticket.number, headRef: event.headRef ?? ticket.headRef, headSha: event.headSha,
    }, ticket.source?.actor)
    return source ? { ...ticket, source } : ticket
  }

  /** Branch-attributed internal PR: carry the Run's branch/worktree and link its Issue. */
  async function attributePrToRun(
    workspaceId: string,
    prTicket: Ticket,
    source: TicketSource | undefined,
    now: string,
  ): Promise<Ticket> {
    if (prTicket.objectType !== 'pr' || source?.kind !== 'run' || source.callId) return prTicket
    // A branch-attributed source always names its Run; without one there is
    // nothing to attribute this PR to.
    const run = source.runId === undefined ? null : repo.runOf(source.runId)
    if (!run || run.purpose === 'review' || run.purpose === 'task' || run.purpose === 'release' || !run.branch) return prTicket
    let links = [...(prTicket.links ?? [])]
    const runTicket = run.ticketId ? repo.tickets.get(run.ticketId) : null
    const issueTicket = runTicket?.objectType === 'issue'
      ? runTicket
      : repo.ticketsOfWorkspace(workspaceId).find(t => t.objectType === 'issue' && t.branch === run.branch)
    if (issueTicket && issueTicket.ticketId !== prTicket.ticketId) {
      const existing = links.find(l => l.ticketId === issueTicket.ticketId)
      if (!existing) links.push({ ticketId: issueTicket.ticketId, relation: 'implements', originRunId: run.runId })
      else if (existing.relation !== 'implements') {
        links = links.map(l => l === existing ? { ...l, relation: 'implements', originRunId: run.runId } : l)
      }
      const issueLinks = [...(issueTicket.links ?? [])]
      if (!issueLinks.some(l => l.ticketId === prTicket.ticketId)) {
        await repo.tickets.put(issueTicket.ticketId, {
          ...issueTicket, links: [...issueLinks, { ticketId: prTicket.ticketId, relation: 'implemented-by', originRunId: run.runId }], updatedAt: now,
        })
      }
    }
    return {
      ...prTicket, links,
      branch: prTicket.branch ?? run.branch,
      worktreeId: prTicket.worktreeId ?? run.worktreeId,
    }
  }

  async function persistEvent(
    workspaceId: string,
    event: RouterEvent,
    status: WorkEvent['status'] = 'pending',
  ): Promise<{ event: WorkEvent, duplicate: boolean }> {
    const key = eventKey(workspaceId, event.providerEventId)
    const existing = repo.events.get(key)
    if (existing && existing.status !== 'pending') return { event: existing, duplicate: true }
    if (existing) return { event: existing, duplicate: false }
    const record: WorkEvent = {
      eventId: key,
      workspaceId,
      providerEventId: event.providerEventId,
      kind: event.kind,
      objectType: event.objectType,
      number: event.number,
      actor: event.actor,
      version: event.version,
      payloadHash: shortHash(JSON.stringify(event)),
      receivedAt: new Date().toISOString(),
      status,
      summary: event.summary,
      payload: event,
    }
    await repo.events.put(key, record)
    return { event: record, duplicate: false }
  }

  /**
   * Is this event the echo of the plugin's own `superagent_update_issue`? A
   * confirmed update that was already routed (steered into the active Run, or
   * recorded as the event that asked for the next Run) is an echo: the polled
   * edit must not queue a second Run. An update whose steering failed stays in
   * the queue through its own pending event, so its echo is not suppressed.
   */
  function selfUpdateEcho(workspaceId: string, event: RouterEvent): boolean {
    // The event the tool itself routed is the request, not an echo: it must
    // stay eligible for re-evaluation while it waits for the ticket lock.
    if (String(event.providerEventId ?? '').startsWith('update:')) return false
    if (event.objectType !== 'issue') return false
    if (!ISSUE_UPDATE_KINDS.has(event.kind)) return false
    return allCalls().some(call => {
      if (call?.toolName !== 'superagent_update_issue' || call.workspaceId !== workspaceId) return false
      if (call.receipt?.steered !== true && call.receipt?.handled !== true) return false
      const expected = call.expectedExternal ?? {}
      if (!sameNumber(expected.number ?? call.receipt?.issueNumber, event.number)) return false
      if (expected.repository && String(expected.repository).toLowerCase() !== String(event.repository ?? '').toLowerCase()) return false
      if (event.kind === 'issue_edited') {
        if (expected.title === undefined && expected.body === undefined) return false
        if (expected.title !== undefined && String(expected.title) !== String(event.title ?? '')) return false
        if (expected.body !== undefined && String(expected.body) !== String(event.body ?? '')) return false
        return true
      }
      if (!Array.isArray(expected.labels) || !Array.isArray(event.labels)) return false
      const before = new Set(expected.labels)
      const after = new Set(event.labels)
      return before.size === after.size && [...before].every(label => after.has(label))
    })
  }

  /** Handle one normalized Git event. */
  async function handleEvent(
    binding: Binding,
    event: RouterEvent,
    options: HandleEventOptions = {},
  ): Promise<HandleResult> {
    const workspaceId = binding.workspaceId
    const policy = binding.policy
    if (event.repository && event.repository.toLowerCase() !== binding.project.repository.toLowerCase()) {
      return { reason: 'repository-mismatch' }
    }
    const persisted = await persistEvent(workspaceId, event)
    if (persisted.duplicate) return { duplicate: true, reason: 'duplicate' }
    const stored = persisted.event

    const key = ticketKey(workspaceId, event.repository, event.objectType, event.number)
    let ticket = repo.tickets.get(key)
    const created = !ticket
    if (!ticket) {
      ticket = newTicket(workspaceId, event)
    } else if (ticket.objectType === 'issue') {
      ticket = reconcileIssueSource(workspaceId, ticket, event)
    } else {
      ticket = reconcilePrSource(workspaceId, ticket, event)
    }
    if (ticket.objectType === 'pr' && ticket.source?.kind === 'run') {
      ticket = await attributePrToRun(workspaceId, ticket, ticket.source, new Date().toISOString())
    }
    // Old version never overwrites newer state. The event is still recorded,
    // and is only evaluated when it is not a stale snapshot.
    const same = isSameVersion(event.version, ticket.lastObservedVersion)
    const newer = isNewerVersion(event.version, ticket.lastObservedVersion)
    // A snapshot at the same version is still a current fact (a comment and a
    // close within the same second share `updated_at`), so it may update state.
    const current = newer || same
    // An old snapshot (for example a failed check for a superseded commit) is
    // recorded but never overwrites state or starts work (AT-11).
    const strictlyOlder = !created && isOlderVersion(event.version, ticket.lastObservedVersion)
    const stale = strictlyOlder || (!created && !current && isStaleEvent(ticket, event)) ||
      (!created && SYNTHETIC_PR_EVENT_KINDS.has(event.kind) && event.headSha && ticket.headSha && event.headSha !== ticket.headSha)
    if (stale) {
      // A receipt may have upgraded the source even though the event is old.
      if (ticket !== repo.tickets.get(key)) await repo.tickets.put(key, { ...ticket, updatedAt: new Date().toISOString() })
      const recorded: WorkEvent = { ...stored, status: 'ignored', summary: 'stale-version' }
      await repo.events.put(eventKey(workspaceId, event.providerEventId), recorded)
      return { admit: false, reason: 'stale-version', ticketId: key }
    }
    const derived = stateAfterEvent(ticket, event)
    // A comment/review event carries the comment text in `body`; it must not
    // overwrite the ticket's own title/description (requirement §4.1-§4.3).
    const commentLike = ['issue_commented', 'pr_comment', 'pr_review_comment', 'pr_review_submitted', 'pr_check_failed', 'pr_check_completed', ...SYNTHETIC_PR_EVENT_KINDS].includes(event.kind)
    const selfComment = event.commentId !== undefined && event.commentId !== null
      && allCalls().some(call => call?.receipt?.commentId !== undefined && call?.receipt?.commentId !== null
        && String(call.receipt?.commentId) === String(event.commentId))
    const selfUpdate = selfUpdateEcho(workspaceId, event)
    const next: Ticket = {
      ...ticket,
      title: event.title ?? ticket.title,
      body: commentLike ? ticket.body : (event.body ?? ticket.body),
      labels: Array.isArray(event.labels) ? event.labels : ticket.labels,
      ...(current || created ? { state: derived.state, externalState: derived.externalState ?? ticket.externalState } : {}),
      ...(current && derived.clearWait ? { waitReason: undefined, recoveryCondition: undefined } : {}),
      lastObservedVersion: newer ? event.version : ticket.lastObservedVersion,
      ...(event.headRef && (current || created || !ticket.headRef) ? { headRef: event.headRef } : {}),
      ...(event.baseRef && (current || created || !ticket.baseRef) ? { baseRef: event.baseRef } : {}),
      ...(event.kind === 'issue_commented' && !selfComment ? { comments: withIssueComment(ticket.comments, event) } : {}),
      updatedAt: new Date().toISOString(),
    }
    if (event.headSha && (current || created || !ticket.headSha)) next.headSha = event.headSha
    // A reopened processed Issue asks for work again: drop the processed marker
    // so the readiness watcher may mark it again later.
    if (event.kind === 'issue_reopened') delete next.processed
    // Business links: an external PR body that references an Issue links the
    // two tickets for context only; it never grants write access.
    if (event.objectType === 'pr' && (event.kind === 'pr_opened' || created)) {
      await linkReferencedIssues(workspaceId, next, event)
    }
    await repo.tickets.put(key, next)
    ticket = next

    // Self-author comment filter uses stored call intents / external ids.
    const result = await maybeSchedule(binding, ticket, event, policy, { ...options, selfUpdate })
    // Reasons a Run could start later without a new event: the lock clears,
    // or a creation receipt may still resolve an unknown PR provenance.
    const busyReasons = new Set(['ticket-busy', 'branch-busy', 'provenance-unknown', 'approval-limit'])
    const status: WorkEvent['status'] = result.runId || result.reason === 'steered' ? 'handled' : (busyReasons.has(result.reason ?? '') ? 'pending' : 'ignored')
    await repo.events.put(eventKey(workspaceId, event.providerEventId), { ...stored, status, summary: result.reason })
    return result
  }

  function isStaleEvent(ticket: Ticket, event: RouterEvent): boolean {
    // A check result is valid only for the checked commit.
    if (event.kind === 'pr_check_failed' && event.headSha && ticket.headSha && event.headSha !== ticket.headSha) return true
    if (event.kind === 'pr_synchronized' && event.headSha && ticket.headSha && event.headSha === ticket.headSha) return true
    return false
  }

  async function linkReferencedIssues(workspaceId: string, prTicket: Ticket, event: RouterEvent): Promise<void> {
    const refs = issueRefsInPr(event.body)
    if (refs.length === 0) return
    const links = [...(prTicket.links ?? [])]
    for (const number of refs) {
      const issueKey = ticketKey(workspaceId, prTicket.repository, 'issue', number)
      const issue = repo.tickets.get(issueKey)
      if (!issue) continue
      if (!links.some(l => l.ticketId === issueKey)) {
        links.push({ ticketId: issueKey, relation: 'references', originRunId: prTicket.source?.runId })
      }
      if (!issue.links?.some(l => l.ticketId === prTicket.ticketId)) {
        await repo.tickets.put(issueKey, {
          ...issue, updatedAt: new Date().toISOString(),
          links: [...(issue.links ?? []), { ticketId: prTicket.ticketId, relation: 'referenced-by', originRunId: prTicket.source?.runId }],
        })
      }
    }
    prTicket.links = links
  }

  async function maybeSchedule(
    binding: Binding,
    ticket: Ticket,
    event: RouterEvent,
    policy: Policy,
    options: ScheduleOptions = {},
  ): Promise<HandleResult> {
    const workspaceId = binding.workspaceId
    // Ticket lock includes a queued Run: two events never enqueue two Runs.
    const activeRun = repo.activeRunOfTicket(ticket.ticketId)
    const runs = repo.runsOfTicket(ticket.ticketId)
    const failedCount = failureCount(runs)
    const hadWorkRun = runs.some(r => r.purpose === 'work')
    const branch = ticket.branch ?? (ticket.objectType === 'issue' ? branchForIssue(ticket) : (ticket.source?.kind === 'run' ? ticket.branch : undefined))
    // Branch lock: running or queued writers on the same branch serialize.
    const branchBusy = branch
      ? repo.runsOfWorkspace(workspaceId).some(r =>
        (r.status === 'running' || r.status === 'queued') && r.branch === branch && r.ticketId !== ticket.ticketId)
      : false
    const activeCount = repo.activeRuns(workspaceId).length
    const awaitingApprovalCount = repo.ticketsOfState(workspaceId, 'awaiting_approval').length
    const calls = allCalls()
    const externalIds = new Set(calls.filter(c => c?.receipt?.commentId).map(c => `comment:${c.receipt?.commentId}`))
    const unresolvedIntent = ticket.objectType === 'pr' && ticket.source?.kind !== 'run'
      ? hasUnresolvedPrIntent(calls, workspaceId, { branch: event.headRef ?? ticket.headRef, number: ticket.number })
      : null
    // An Issue change the plugin itself already steered into the active Run
    // must not queue anything when the poller reads it back.
    if (options.selfUpdate) return { admit: false, reason: 'self-event', ticketId: ticket.ticketId }
    const admissionTicket: AdmissionTicketInput = { ...ticket, branch }
    const decision: Admission = evaluateAdmission({
      ticket: admissionTicket,
      event,
      policy,
      activeRun,
      branchBusy,
      activeCount,
      failedCount,
      selfLogin: options.selfLogin ?? null,
      externalIds,
      unresolvedIntent,
      hadWorkRun,
      awaitingApprovalCount,
    })
    if (!decision.admit) {
      // An Issue change while its Run is active is steered into that Run
      // instead of queuing a second Run. Admission rules above still decide
      // first: only a change that would otherwise wait for the ticket lock is
      // steered. If steering is unavailable the event stays pending as before.
      if (decision.reason === 'ticket-busy' && activeRun?.status === 'running'
        && typeof steerIssueUpdate === 'function' && ticket.objectType === 'issue'
        && ISSUE_STEER_KINDS.has(event.kind)) {
        try {
          const steered = await steerIssueUpdate({ workspaceId, ticket, event, activeRun })
          if (steered) return { admit: false, reason: 'steered', ticketId: ticket.ticketId }
        } catch (error) {
          log(`steer failed for ${ticket.ticketId}: ${redact(errorText(error))}`)
        }
      }
      return { ...decision, ticketId: ticket.ticketId }
    }

    // A comment (or an edit of a processed Issue) that revives a waiting,
    // processed or needs_human Issue clears the wait markers and processed
    // marker so the Run works from a tracking ticket and readiness can mark it
    // processed again once the new work is ready.
    let scheduledTicket = ticket
    if (ticket.objectType === 'issue'
      && (event.kind === 'issue_commented' || (event.kind === 'issue_edited' && ticket.state === 'processed'))
      && (ticket.state === 'waiting_external' || ticket.state === 'processed' || ticket.state === 'needs_human'
        || ticket.state === 'rejected' || ticket.waitReason !== undefined || ticket.recoveryCondition !== undefined
        || ticket.processed !== undefined)) {
      const rest: Ticket = { ...ticket }
      delete rest.processed
      scheduledTicket = {
        ...rest, state: 'tracking', waitReason: undefined, recoveryCondition: undefined,
        updatedAt: new Date().toISOString(),
      }
      await repo.tickets.put(ticket.ticketId, scheduledTicket)
    }
    const purpose = decision.purpose === 'triage'
      ? 'triage'
      : (ticket.objectType === 'pr' && ticket.source?.kind !== 'run' && isReviewTrigger(event.kind) ? 'review' : 'work')
    // Review runs are pinned to the reviewed commit: a later force-push makes
    // that result stale instead of letting it be attributed to the new head.
    const reviewedHead = purpose === 'review' ? (event.headSha ?? ticket.headSha) : undefined
    const run = await createRun({
      workspaceId,
      ticket: scheduledTicket,
      branch: purpose === 'review' || purpose === 'triage' ? undefined : branch,
      triggerEventIds: [eventKey(workspaceId, event.providerEventId)],
      kind: event.kind,
      purpose,
      ...(reviewedHead ? { reviewedHead } : {}),
      event,
    })
    return { admit: true, reason: 'scheduled', ticketId: ticket.ticketId, runId: run.runId }
  }

  function branchForIssue(ticket: Ticket): string {
    if (ticket.branch) return ticket.branch
    return `agent/issue-${ticket.number}`
  }

  /**
   * Operator requeue: explicitly start a new Run for a ticket parked in
   * `waiting_external` or `needs_human` (a Worker report `waiting`, a finished
   * Run with no usable entry, an interrupted/failed Run, or an Issue waiting
   * for work). Platform comments on a PR ticket do not admit a Run (see
   * evaluateAdmission); a comment on an open Issue does, so this remains the
   * explicit recovery entry for everything else. It bypasses the retry limit
   * on purpose: an operator asked for this Run after checking side effects.
   */
  async function requeueTicket(ticketId: string): Promise<RouterResult> {
    const ticket = repo.tickets.get(ticketId)
    if (!ticket) return { admit: false, reason: 'ticket-missing' }
    if (ticket.state !== 'waiting_external' && ticket.state !== 'needs_human') return { admit: false, reason: 'ticket-not-waiting' }
    // An external Issue never bypasses triage/approval through a manual
    // requeue: retrying its admission means another read-only triage, and the
    // operator's approval is the only work path.
    const hadWorkRun = repo.runsOfTicket(ticket.ticketId).some(r => r.purpose === 'work')
    const binding = repo.bindingOf(ticket.workspaceId)
    if (needsIssueApproval(ticket, binding?.policy ?? {}, { hadWorkRun })) {
      if (ticket.externalState && ticket.externalState !== 'open') return { admit: false, reason: 'closed' }
      if (repo.activeRunOfTicket(ticket.ticketId)) return { admit: false, reason: 'ticket-busy' }
      const now = new Date().toISOString()
      const updated: Ticket = {
        ...ticket, state: 'tracking', waitReason: undefined, recoveryCondition: undefined, updatedAt: now,
      }
      await repo.tickets.put(ticket.ticketId, updated)
      const run = await createRun({
        workspaceId: ticket.workspaceId,
        ticket: updated,
        branch: undefined,
        triggerEventIds: [],
        kind: 'manual',
        purpose: 'triage',
      })
      return { admit: true, reason: 'triage-requeued', ticketId: ticket.ticketId, runId: run.runId, workspaceId: ticket.workspaceId }
    }
    if (ticket.externalState && ticket.externalState !== 'open') return { admit: false, reason: 'closed' }
    // External PRs only get read-only review Runs, which recover through their
    // own review triggers (opened/synchronized/reopened).
    if (ticket.objectType === 'pr' && ticket.source?.kind !== 'run') return { admit: false, reason: 'external-pr' }
    if (repo.activeRunOfTicket(ticket.ticketId)) return { admit: false, reason: 'ticket-busy' }
    const branch = ticket.branch ?? (ticket.objectType === 'issue' ? branchForIssue(ticket) : undefined)
    if (!branch) return { admit: false, reason: 'no-branch' }
    const branchBusy = repo.runsOfWorkspace(ticket.workspaceId).some(r =>
      (r.status === 'running' || r.status === 'queued') && r.branch === branch && r.ticketId !== ticket.ticketId)
    if (branchBusy) return { admit: false, reason: 'branch-busy' }
    const updated: Ticket = {
      ...ticket, state: 'tracking', waitReason: undefined, recoveryCondition: undefined,
      updatedAt: new Date().toISOString(),
    }
    await repo.tickets.put(ticket.ticketId, updated)
    const run = await createRun({
      workspaceId: ticket.workspaceId,
      ticket: { ...updated, branch },
      branch,
      triggerEventIds: [],
      kind: 'manual',
      purpose: 'work',
    })
    return { admit: true, reason: 'requeued', ticketId: ticket.ticketId, runId: run.runId, workspaceId: ticket.workspaceId }
  }

  /**
   * Operator approval for a triaged external Issue: start the work Run the
   * approval gate held back. The triage Run's Session is reused by the runner
   * (no new Session); the branch/worktree is created only now.
   */
  async function approveTicket(ticketId: string): Promise<RouterResult> {
    const ticket = repo.tickets.get(ticketId)
    if (!ticket) return { admit: false, reason: 'ticket-missing' }
    if (ticket.objectType !== 'issue') return { admit: false, reason: 'not-issue' }
    if (ticket.state !== 'awaiting_approval') return { admit: false, reason: 'not-awaiting-approval' }
    if (ticket.externalState && ticket.externalState !== 'open') return { admit: false, reason: 'closed' }
    if (repo.activeRunOfTicket(ticket.ticketId)) return { admit: false, reason: 'ticket-busy' }
    const binding = repo.bindingOf(ticket.workspaceId)
    if (!binding) return { admit: false, reason: 'binding-missing' }
    const branch = ticket.branch ?? branchForIssue(ticket)
    const branchBusy = repo.runsOfWorkspace(ticket.workspaceId).some(r =>
      (r.status === 'running' || r.status === 'queued') && r.branch === branch && r.ticketId !== ticket.ticketId)
    if (branchBusy) return { admit: false, reason: 'branch-busy' }
    const now = new Date().toISOString()
    const updated: Ticket = {
      ...ticket, state: 'tracking', waitReason: undefined, recoveryCondition: undefined,
      approval: { at: now },
      updatedAt: now,
    }
    await repo.tickets.put(ticket.ticketId, updated)
    const run = await createRun({
      workspaceId: ticket.workspaceId,
      ticket: { ...updated, branch },
      branch,
      triggerEventIds: [],
      kind: 'approval',
      purpose: 'work',
    })
    return { admit: true, reason: 'approved', ticketId: ticket.ticketId, runId: run.runId, workspaceId: ticket.workspaceId }
  }

  /**
   * Operator rejection of a triaged external Issue: it never starts work by
   * itself again. A later comment or reopen only asks for a fresh read-only
   * triage and returns it to awaiting_approval.
   */
  async function rejectTicket(ticketId: string): Promise<RouterResult> {
    const ticket = repo.tickets.get(ticketId)
    if (!ticket) return { admit: false, reason: 'ticket-missing' }
    if (ticket.objectType !== 'issue') return { admit: false, reason: 'not-issue' }
    if (ticket.state !== 'awaiting_approval') return { admit: false, reason: 'not-awaiting-approval' }
    if (repo.activeRunOfTicket(ticket.ticketId)) return { admit: false, reason: 'ticket-busy' }
    const now = new Date().toISOString()
    await repo.tickets.put(ticket.ticketId, {
      ...ticket, state: 'rejected', waitReason: 'development was rejected by the operator',
      recoveryCondition: 'a new comment or reopen asks for a fresh triage',
      updatedAt: now,
    })
    return { admit: true, reason: 'rejected', ticketId: ticket.ticketId, workspaceId: ticket.workspaceId }
  }

  /**
   * Operator review: explicitly start a read-only review Run for an external
   * PR ticket at its recorded head. It is the recovery entry for a review
   * trigger that was suppressed before admission was fixed, and may be used
   * on a PR that is already closed or merged for a retrospective review.
   * The Run never gets a branch, so an external PR still grants no write
   * access.
   */
  async function reviewTicket(ticketId: string): Promise<RouterResult> {
    const ticket = repo.tickets.get(ticketId)
    if (!ticket) return { admit: false, reason: 'ticket-missing' }
    if (ticket.objectType !== 'pr' || ticket.source?.kind === 'run' || ticket.source?.kind === 'task') return { admit: false, reason: 'not-external-pr' }
    if (repo.bindingOf(ticket.workspaceId)?.policy?.reviewExternalPr === false) return { admit: false, reason: 'review-disabled' }
    // pump() never starts a queued Run on a needs_human ticket, so scheduling
    // one there would silently never run.
    if (ticket.state === 'needs_human') return { admit: false, reason: 'needs-human' }
    if (repo.activeRunOfTicket(ticket.ticketId)) return { admit: false, reason: 'ticket-busy' }
    if (!ticket.headSha) return { admit: false, reason: 'no-head' }
    const run = await createRun({
      workspaceId: ticket.workspaceId,
      ticket,
      branch: undefined,
      triggerEventIds: [],
      kind: 'manual',
      purpose: 'review',
      reviewedHead: ticket.headSha,
    })
    return { admit: true, reason: 'review-scheduled', ticketId: ticket.ticketId, runId: run.runId, workspaceId: ticket.workspaceId }
  }

  async function finishRun(runId: string, outcome: RunOutcome): Promise<void> {
    const run = repo.runOf(runId)
    if (!run) return
    const ticket = repo.tickets.get(run.ticketId)
    const updatedRun: Run = { ...run, ...outcome, endedAt: outcome.endedAt ?? new Date().toISOString() }
    await repo.runs.put(runId, updatedRun)
    if (ticket) {
      const policy = repo.bindingOf(run.workspaceId)?.policy ?? { retryLimit: 3 }
      const failed = failureCount(repo.runsOfTicket(ticket.ticketId).map(r => r.runId === runId ? updatedRun : r))
      const after = afterRunEnd(ticket, updatedRun, policy, { failedCount: failed })
      await repo.tickets.put(ticket.ticketId, { ...ticket, ...after, updatedAt: new Date().toISOString() })
    }
  }

  return {
    handleEvent, persistEvent, finishRun, requeueTicket, reviewTicket, approveTicket, rejectTicket,
    newTicket, appliesToTicket, linkReferencedIssues,
  }
}
