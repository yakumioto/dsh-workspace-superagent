// Event intake and admission: persists every normalized event, updates its
// Ticket, and decides whether a Run is needed. Pure decisions live in
// ticket-logic.js; this module is the storage-facing part.
import { eventKey, ticketKey } from '../store/domain.js'
import { shortHash } from '../util/ids.js'
import {
  evaluateAdmission, stateAfterEvent, afterRunEnd, appliesToTicket, isNewerVersion, isOlderVersion,
  isSameVersion, failureCount, isReviewTrigger,
} from './ticket-logic.js'
import { matchPrIntent, hasUnresolvedPrIntent, issueRefsInPr } from './provenance.js'
import { SYNTHETIC_PR_EVENT_KINDS } from './readiness.js'

const ISSUE_COMMENT_HISTORY = 20

/**
 * Keep the latest Issue comments on the Ticket so a Run can see every comment
 * in its context, not only the event that happened to trigger it.
 */
function withIssueComment(comments, event) {
  const body = String(event.body ?? '')
  if (!body.trim()) return comments
  const key = event.commentId !== undefined ? String(event.commentId) : event.providerEventId
  const existing = Array.isArray(comments) ? comments : []
  if (key && existing.some(comment => comment.key === key)) return existing
  const entry = {
    ...(key ? { key } : {}),
    ...(event.actor ? { actor: event.actor } : {}),
    body: body.slice(0, 4000),
    ...(event.version ? { version: event.version } : {}),
  }
  return [...existing, entry].slice(-ISSUE_COMMENT_HISTORY)
}

export function createRouter({ repo, log = () => {}, createRun }) {
  function newTicket(workspaceId, event) {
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
  function allCalls() { return [...repo.calls.entries()].map(([, c]) => c) }

  function workRunOnBranch(workspaceId, branch) {
    if (!branch) return null
    const runs = repo.runsOfWorkspace(workspaceId)
      .filter(r => r.branch === branch && r.purpose !== 'review')
      .sort((a, b) => String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? '')) || String(b.runId).localeCompare(String(a.runId)))
    return runs[0] ?? null
  }

  function intendedSource(workspaceId, pr, actor) {
    const calls = allCalls()
    const intent = matchPrIntent(calls, workspaceId, pr)
    if (intent) return { kind: 'run', runId: intent.runId, actor, callId: intent.callId }
    // A still-unconfirmed creation intent means the plugin may be creating the
    // PR itself; admission must wait for reconciliation, not claim it by branch.
    if (hasUnresolvedPrIntent(calls, workspaceId, { branch: pr.headRef, number: pr.number })) return null
    const run = workRunOnBranch(workspaceId, pr.headRef)
    return run ? { kind: 'run', runId: run.runId, actor } : null
  }

  function prSource(workspaceId, event) {
    return event._source ?? intendedSource(workspaceId, event, event.actor) ?? { kind: 'external', actor: event.actor }
  }

  /**
   * Where an Issue came from. The plugin's own `superagent_create_issue`
   * CallIntent records the originating IM message (`inboundKey`) when an
   * IM-triggered Session created it after an IM conversation; a Worker-created Issue has a
   * CallIntent without `inboundKey`; anything else was created by a developer
   * directly on the platform.
   */
  function issueSource(workspaceId, event) {
    const call = allCalls().find(c =>
      c?.toolName === 'superagent_create_issue' && c.workspaceId === workspaceId &&
      Number(c?.receipt?.issueNumber ?? c?.expectedExternal?.number) === Number(event.number) &&
      (!c?.expectedExternal?.repository || String(c.expectedExternal.repository).toLowerCase() === String(event.repository).toLowerCase()))
    if (!call) return { kind: 'external', actor: event.actor }
    return {
      kind: call.inboundKey ? 'im' : 'agent',
      actor: event.actor,
      callId: call.callId,
      ...(call.inboundKey ? { inboundKey: call.inboundKey } : {}),
    }
  }

  function reconcileIssueSource(workspaceId, ticket, event) {
    if (ticket.source?.kind === 'im') return ticket
    const source = issueSource(workspaceId, event)
    return source.kind === 'external' ? ticket : { ...ticket, source }
  }

  function reconcilePrSource(workspaceId, ticket, event) {
    if (ticket.objectType !== 'pr' || ticket.source?.kind === 'run') return ticket
    const source = intendedSource(workspaceId, {
      number: ticket.number, headRef: event.headRef ?? ticket.headRef, headSha: event.headSha,
    }, ticket.source?.actor)
    return source ? { ...ticket, source } : ticket
  }

  /** Branch-attributed internal PR: carry the Run's branch/worktree and link its Issue. */
  async function attributePrToRun(workspaceId, prTicket, source, now) {
    if (prTicket.objectType !== 'pr' || source?.kind !== 'run' || source.callId) return prTicket
    const run = repo.runOf(source.runId)
    if (!run || run.purpose === 'review' || !run.branch) return prTicket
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

  async function persistEvent(workspaceId, event, status = 'pending') {
    const key = eventKey(workspaceId, event.providerEventId)
    const existing = repo.events.get(key)
    if (existing && existing.status !== 'pending') return { event: existing, duplicate: true }
    if (existing) return { event: existing, duplicate: false }
    const record = {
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
   * Handle one normalized GitHub event.
   * @returns {Promise<{duplicate?: boolean, ticketId?: string, runId?: string, reason?: string}>}
   */
  async function handleEvent(binding, event, options = {}) {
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
      const recorded = { ...stored, status: 'ignored', summary: 'stale-version' }
      await repo.events.put(eventKey(workspaceId, event.providerEventId), recorded)
      return { admit: false, reason: 'stale-version', ticketId: key }
    }
    const derived = stateAfterEvent(ticket, event)
    // A comment/review event carries the comment text in `body`; it must not
    // overwrite the ticket's own title/description (requirement §4.1-§4.3).
    const commentLike = ['issue_commented', 'pr_comment', 'pr_review_comment', 'pr_review_submitted', 'pr_check_failed', 'pr_check_completed', ...SYNTHETIC_PR_EVENT_KINDS].includes(event.kind)
    const selfComment = event.commentId !== undefined && event.commentId !== null
      && allCalls().some(call => call?.receipt?.commentId !== undefined && call?.receipt?.commentId !== null
        && String(call.receipt.commentId) === String(event.commentId))
    const next = {
      ...ticket,
      title: event.title ?? ticket.title,
      body: commentLike ? ticket.body : (event.body ?? ticket.body),
      labels: event.labels?.length ? event.labels : ticket.labels,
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
    const result = await maybeSchedule(binding, ticket, event, policy, options)
    // Reasons a Run could start later without a new event: the lock clears,
    // or a creation receipt may still resolve an unknown PR provenance.
    const busyReasons = new Set(['ticket-busy', 'branch-busy', 'provenance-unknown'])
    const status = result.runId ? 'handled' : (busyReasons.has(result.reason) ? 'pending' : 'ignored')
    await repo.events.put(eventKey(workspaceId, event.providerEventId), { ...stored, status, summary: result.reason })
    return result
  }

  function isStaleEvent(ticket, event) {
    // A check result is valid only for the checked commit.
    if (event.kind === 'pr_check_failed' && event.headSha && ticket.headSha && event.headSha !== ticket.headSha) return true
    if (event.kind === 'pr_synchronized' && event.headSha && ticket.headSha && event.headSha === ticket.headSha) return true
    return false
  }

  async function linkReferencedIssues(workspaceId, prTicket, event) {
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

  async function maybeSchedule(binding, ticket, event, policy, options = {}) {
    const workspaceId = binding.workspaceId
    // Ticket lock includes a queued Run: two events never enqueue two Runs.
    const activeRun = repo.activeRunOfTicket(ticket.ticketId)
    const runs = repo.runsOfTicket(ticket.ticketId)
    const failedCount = failureCount(runs)
    const branch = ticket.branch ?? (ticket.objectType === 'issue' ? branchForIssue(ticket) : (ticket.source?.kind === 'run' ? ticket.branch : undefined))
    // Branch lock: running or queued writers on the same branch serialize.
    const branchBusy = branch
      ? repo.runsOfWorkspace(workspaceId).some(r =>
        (r.status === 'running' || r.status === 'queued') && r.branch === branch && r.ticketId !== ticket.ticketId)
      : false
    const activeCount = repo.activeRuns(workspaceId).length
    const calls = allCalls()
    const externalIds = new Set(calls.filter(c => c?.receipt?.commentId).map(c => `comment:${c.receipt.commentId}`))
    const unresolvedIntent = ticket.objectType === 'pr' && ticket.source?.kind !== 'run'
      ? hasUnresolvedPrIntent(calls, workspaceId, { branch: event.headRef ?? ticket.headRef, number: ticket.number })
      : null
    const decision = evaluateAdmission({
      ticket: { ...ticket, branch },
      event,
      policy,
      activeRun,
      branchBusy,
      activeCount,
      failedCount,
      selfLogin: options.selfLogin ?? null,
      externalIds,
      unresolvedIntent,
    })
    if (!decision.admit) return { ...decision, ticketId: ticket.ticketId }

    // A comment that revives a waiting or processed Issue clears the wait
    // markers and processed marker so the Run works from a tracking ticket and
    // readiness can mark it processed again once the new work is ready.
    let scheduledTicket = ticket
    if (ticket.objectType === 'issue' && event.kind === 'issue_commented'
      && (ticket.state === 'waiting_external' || ticket.state === 'processed'
        || ticket.waitReason !== undefined || ticket.recoveryCondition !== undefined || ticket.processed !== undefined)) {
      const rest = { ...ticket }
      delete rest.processed
      scheduledTicket = {
        ...rest, state: 'tracking', waitReason: undefined, recoveryCondition: undefined,
        updatedAt: new Date().toISOString(),
      }
      await repo.tickets.put(ticket.ticketId, scheduledTicket)
    }
    const purpose = ticket.objectType === 'pr' && ticket.source?.kind !== 'run' && isReviewTrigger(event.kind) ? 'review' : 'work'
    // Review runs are pinned to the reviewed commit: a later force-push makes
    // that result stale instead of letting it be attributed to the new head.
    const reviewedHead = purpose === 'review' ? (event.headSha ?? ticket.headSha) : undefined
    const run = await createRun({
      workspaceId,
      ticket: scheduledTicket,
      branch: purpose === 'review' ? undefined : branch,
      triggerEventIds: [eventKey(workspaceId, event.providerEventId)],
      kind: event.kind,
      purpose,
      ...(reviewedHead ? { reviewedHead } : {}),
      event,
    })
    return { admit: true, reason: 'scheduled', ticketId: ticket.ticketId, runId: run.runId }
  }

  function branchForIssue(ticket) {
    if (ticket.branch) return ticket.branch
    return `agent/issue-${ticket.number}`
  }

  /**
   * Operator requeue: explicitly start a new Run for a ticket parked in
   * `waiting_external` (a Worker report `waiting`, a finished Run with no
   * usable entry, or an Issue waiting for work). Platform comments on a PR
   * ticket do not admit a Run (see evaluateAdmission); a comment on an open
   * Issue does, so this remains the explicit recovery entry for everything
   * else. It bypasses the retry limit on purpose: an operator asked for this Run.
   * @returns {Promise<{admit: boolean, reason: string, ticketId?: string, runId?: string, workspaceId?: string}>}
   */
  async function requeueTicket(ticketId) {
    const ticket = repo.tickets.get(ticketId)
    if (!ticket) return { admit: false, reason: 'ticket-missing' }
    if (ticket.state !== 'waiting_external') return { admit: false, reason: 'ticket-not-waiting' }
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
    const updated = {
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
   * Operator review: explicitly start a read-only review Run for an external
   * PR ticket at its recorded head. It is the recovery entry for a review
   * trigger that was suppressed before admission was fixed, and may be used
   * on a PR that is already closed or merged for a retrospective review.
   * The Run never gets a branch, so an external PR still grants no write
   * access. @returns {Promise<{admit: boolean, reason: string, ticketId?: string, runId?: string, workspaceId?: string}>}
   */
  async function reviewTicket(ticketId) {
    const ticket = repo.tickets.get(ticketId)
    if (!ticket) return { admit: false, reason: 'ticket-missing' }
    if (ticket.objectType !== 'pr' || ticket.source?.kind === 'run') return { admit: false, reason: 'not-external-pr' }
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

  async function finishRun(runId, outcome) {
    const run = repo.runOf(runId)
    if (!run) return
    const ticket = repo.tickets.get(run.ticketId)
    const updatedRun = { ...run, ...outcome, endedAt: outcome.endedAt ?? new Date().toISOString() }
    await repo.runs.put(runId, updatedRun)
    if (ticket) {
      const policy = repo.bindingOf(run.workspaceId)?.policy ?? { retryLimit: 3 }
      const failed = failureCount(repo.runsOfTicket(ticket.ticketId).map(r => r.runId === runId ? updatedRun : r))
      const after = afterRunEnd(ticket, updatedRun, policy, { failedCount: failed })
      await repo.tickets.put(ticket.ticketId, { ...ticket, ...after, updatedAt: new Date().toISOString() })
    }
  }

  return { handleEvent, persistEvent, finishRun, requeueTicket, reviewTicket, newTicket, appliesToTicket, linkReferencedIssues }
}
