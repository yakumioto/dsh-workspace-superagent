// What a Run leaves behind: its report, the PR Ticket its creation receipt
// proves, and the review or triage conclusion it posts.
//
// Every platform write here is guarded by a CallIntent, which is what makes a
// retried tool call idempotent and what suppresses the poller's echo of the
// plugin's own comment. The ledger's read side names `receipt` and
// `expectedExternal` (`LedgerCall`), so the entries read back are the ones this
// plugin's own tools wrote.
//
// Each function takes the Run pump's `RunnerScope` first: the pump's state and
// collaborators live in exactly one `createRunner` call, never in a module.
import { redact } from '../../util/redact.ts'
import { shortHash } from '../../util/ids.ts'
import { runningDescendantSessions } from '../session-host.ts'
import { prSourceKindForRun } from '../provenance.ts'
import { reviewCommentText } from '../review-comment.ts'
import { triageCommentText } from '../triage-comment.ts'
import { SYNTHETIC_PR_EVENT_KINDS, terminalPrState } from '../readiness.ts'
import type { CallIntent, Run, RunReport, Ticket } from '../records.ts'
import type { ReleaseTask } from '../records.ts'
import type { PrFacts } from '../../forge/index.ts'
import { ledgerOf } from './scope.ts'
import type {
  CommentReceipt, RunnerBinding, RunnerPrLink, RunnerScope,
} from './types.ts'
import { messageOf } from './types.ts'

/**
 * The synthetic Ticket a release version PR Run works on. Such a Run has no
 * platform Ticket of its own, so this gives its Session the fixed release
 * branch and carries the frozen target version in the title and body.
 */
export function releaseTicketFor(
  run: Pick<Run, 'runId' | 'ticketId' | 'workspaceId' | 'branch'>,
  task: Pick<ReleaseTask, 'taskId' | 'targetVersion' | 'targetTag' | 'currentVersion'> & { currentTag?: string },
  binding: RunnerBinding,
): Ticket {
  const now = new Date().toISOString()
  return {
    ticketId: run.ticketId,
    workspaceId: run.workspaceId,
    objectType: 'pr',
    number: 0,
    repository: binding.project.repository,
    state: 'tracking',
    title: `Release ${task.targetTag} version PR`,
    body: `Update the project's version declarations to ${task.targetVersion} for release task ${task.taskId} (current release ${task.currentTag ?? task.currentVersion}, target ${task.targetTag}).`,
    labels: [],
    links: [],
    source: { kind: 'release', runId: run.runId },
    branch: run.branch,
    createdAt: now,
    updatedAt: now,
  }
}

/**
 * The synthetic PR repair kind (base sync or conflict fix) this Run was queued
 * for, or null. Synchronous on purpose: a Run that is not a synthetic repair
 * must reach its worktree and Session without an extra await.
 */
export function syntheticRepairKind(scope: RunnerScope, run: Run, ticket: Ticket): string | null {
  if (run.purpose !== 'work' || ticket.objectType !== 'pr' || ticket.source?.kind !== 'run') return null
  const record = (run.triggerEventIds ?? []).map(id => scope.repo.events.get(id)).find(Boolean)
  // The stored Event wraps the normalized event in `payload`.
  const payload = record?.payload
  const payloadKind = payload !== null && typeof payload === 'object' && 'kind' in payload ? payload.kind : undefined
  const kind = payloadKind ?? record?.kind
  return typeof kind === 'string' && SYNTHETIC_PR_EVENT_KINDS.has(kind) ? kind : null
}

/**
 * Park a Ticket for a human. A task Run has no platform Ticket of its own, and
 * the sibling PR Ticket of the same branch is parked with it so the branch
 * cannot be picked up again while a human is looking.
 */
export async function markNeedsHuman(
  scope: RunnerScope,
  binding: RunnerBinding,
  ticket: Ticket | null | undefined,
  reason: string,
): Promise<void> {
  const { repo } = scope
  if (!ticket || ticket.source?.kind === 'task') return
  const current = repo.tickets.get(ticket.ticketId) ?? ticket
  await repo.tickets.put(ticket.ticketId, {
    ...current, state: 'needs_human', waitReason: reason, updatedAt: new Date().toISOString(),
  })
  if (current.source?.kind === 'run' && current.branch) {
    for (const t of repo.ticketsOfWorkspace(binding.workspaceId)) {
      if (t.objectType === 'pr' && t.branch === current.branch && t.ticketId !== current.ticketId) {
        await repo.tickets.put(t.ticketId, { ...t, state: 'needs_human', waitReason: reason, updatedAt: new Date().toISOString() })
      }
    }
  }
}

/** Tool: the Worker's structured report. Identity is the calling Session. */
export async function receiveReport(
  scope: RunnerScope,
  sessionId: string,
  runId: string,
  report: RunReport,
): Promise<{ ok: true, runId: string }> {
  const { ctx, log, state } = scope
  // Self-review before publishing (ADR 0040): a Run that reports success while
  // a subagent it started is still working would hand a human a PR whose review
  // had not finished. The report is refused, so the Worker can wait for the
  // child and report again; a refused report never becomes the Run's result,
  // and the Run-end fallback records the reason. A descendant list the host
  // cannot produce is logged and treated as nothing running.
  if (report?.status === 'succeeded') {
    const running = await runningDescendantSessions(ctx, sessionId, log)
    if (running.length > 0) {
      const refusal = `reported success while ${running.length} subagent(s) it started were still working (${running.join(', ')}); finish their review first`
      state.reportRefusals.set(runId, refusal)
      throw new Error(`superagent_report: ${refusal}. Wait for them (wait_agent), read and act on their conclusions, fix what they found, then report again. Stop a subagent that cannot finish instead of reporting over it.`)
    }
  }
  state.reportRefusals.delete(runId)
  state.reports.set(runId, report)
  return { ok: true, runId }
}

/**
 * Merge the creation receipt into the PR Ticket, whether the PR event arrived
 * before (external ticket) or after (no ticket yet). The receipt is the
 * provenance proof, so an existing external ticket is upgraded here.
 */
export async function linkPrForRun(scope: RunnerScope, { binding, ticket, run, pr }: RunnerPrLink): Promise<Ticket> {
  const { repo } = scope
  const now = new Date().toISOString()
  const prKey = [binding.workspaceId, binding.project.repository, 'pr', String(pr.number)].join('|')
  // A task Run's PR is a task PR and a release Run's PR is a release PR: both
  // are recorded so they can be shown and reclaimed, but neither is an internal
  // development PR of this workspace (no base sync, conflict repair, review or
  // work triggers).
  const taskPr = run.purpose === 'task' || run.purpose === 'release'
  const sourceKind = prSourceKindForRun(run)
  let prTicket = repo.tickets.get(prKey)
  if (!prTicket) {
    prTicket = {
      ticketId: prKey, workspaceId: binding.workspaceId, objectType: 'pr', number: pr.number,
      repository: binding.project.repository, state: 'tracking', title: pr.title ?? '',
      labels: [], externalState: 'open',
      source: taskPr
        ? { kind: sourceKind, runId: run.runId, actor: ticket?.source?.actor }
        : { kind: 'run', runId: run.runId, actor: ticket?.source?.actor },
      links: ticket && !taskPr ? [{ ticketId: ticket.ticketId, relation: 'implements', originRunId: run.runId }] : [],
      branch: run.branch, worktreeId: run.worktreeId,
      ...(pr.headSha ? { headSha: pr.headSha } : {}),
      // No version yet: the platform's own event (whose updated_at is older
      // than this receipt's local clock) must still be adopted when it lands.
      createdAt: now, updatedAt: now,
    }
  } else if (taskPr) {
    prTicket = {
      ...prTicket, source: { kind: sourceKind, runId: run.runId, actor: prTicket.source?.actor ?? ticket?.source?.actor },
      branch: prTicket.branch ?? run.branch, worktreeId: prTicket.worktreeId ?? run.worktreeId, updatedAt: now,
    }
  } else {
    let links = [...(prTicket.links ?? [])]
    if (ticket) {
      // The PR body's `Closes #n` may have linked the Issue as `references`
      // before this receipt was recorded; the receipt upgrades that link.
      const existing = links.find(l => l.ticketId === ticket.ticketId)
      if (!existing) links.push({ ticketId: ticket.ticketId, relation: 'implements', originRunId: run.runId })
      else if (existing.relation !== 'implements') {
        links = links.map(l => l === existing ? { ...l, relation: 'implements', originRunId: run.runId } : l)
      }
    }
    const source = prTicket.source?.kind === 'run'
      ? prTicket.source
      : { kind: 'run', runId: run.runId, actor: prTicket.source?.actor ?? ticket?.source?.actor }
    prTicket = {
      ...prTicket, links, source,
      branch: prTicket.branch ?? run.branch,
      worktreeId: prTicket.worktreeId ?? run.worktreeId,
      updatedAt: now,
    }
  }
  await repo.tickets.put(prKey, prTicket)
  if (ticket && !taskPr) {
    const links = [...(ticket.links ?? [])]
    if (!links.some(l => l.ticketId === prKey)) links.push({ ticketId: prKey, relation: 'implemented-by', originRunId: run.runId })
    await repo.tickets.put(ticket.ticketId, {
      ...ticket, links,
      branch: ticket.branch ?? run.branch,
      worktreeId: ticket.worktreeId ?? run.worktreeId,
      updatedAt: now,
    })
  }
  return prTicket
}

/**
 * A synthetic PR repair Run was queued while its PR was open; a human may have
 * merged or closed the PR while the Run waited for a slot. Terminal state wins:
 * the platform is asked once, the Ticket is repaired to its terminal state and
 * no worktree or Session is created (issue #219). An unreadable answer is never
 * terminal, so a repair on an open PR still runs.
 */
export async function skipTerminalRepair(
  scope: RunnerScope,
  run: Run,
  ticket: Ticket,
  kind: string,
): Promise<{ kind: string, reason: string } | null> {
  const { repo, forgeFor, log } = scope
  const binding = repo.bindingOf(run.workspaceId)
  if (!binding) return null
  // A Ticket the poll already repaired to a terminal state needs no read.
  const known = terminalPrState({ state: ticket.externalState })
  if (known) return { kind, reason: `PR #${ticket.number} is ${known}; the ${kind} repair is skipped` }
  let facts: PrFacts | null
  try {
    facts = await forgeFor(binding).viewPr(binding.project.repository, ticket.number)
  } catch (error) {
    log(`run ${run.runId}: PR #${ticket.number} state is unknown: ${redact(messageOf(error))}`)
    return null
  }
  // `viewPr` reports a mergeability as `true`/`false`/null; the terminal
  // decision only ever asks whether the platform said merged.
  const terminal = terminalPrState(facts ? { state: facts.state, merged: facts.merged === true } : null)
  if (!terminal) return null
  await repo.tickets.put(ticket.ticketId, {
    ...ticket, state: 'closed', externalState: terminal,
    waitReason: undefined, recoveryCondition: undefined, updatedAt: new Date().toISOString(),
  })
  return { kind, reason: `PR #${ticket.number} is ${terminal}; the ${kind} repair is skipped` }
}

/**
 * Whether a work Run's branch has a delivered PR/MR (open or merged). Returns a
 * failure reason when it does not, or undefined when the branch has one. A
 * failed lookup is treated as unverified, never as delivered.
 */
export async function verifyWorkPr(scope: RunnerScope, binding: RunnerBinding, run: Run): Promise<string | undefined> {
  const { forgeFor } = scope
  const branch = run.branch
  let found
  try {
    // The caller only reaches here for a branch Run; the branch is what the
    // lookup is for, so it travels as it is.
    found = await forgeFor(binding).findPrForBranch(binding.project.repository, branch as string)
  } catch (error) {
    return `could not verify PR for branch ${branch}: ${redact(messageOf(error)).slice(0, 300)}`
  }
  const delivered = (Array.isArray(found) ? found : []).some(pr => {
    if (pr.headRefName && pr.headRefName !== branch) return false
    const state = String(pr.state ?? '').toLowerCase()
    return pr.merged === true || state === 'merged' || state === 'open' || state === 'opened'
  })
  return delivered ? undefined : `no PR was created for branch ${branch}`
}

/**
 * Post the review conclusion on the PR. A review Run's result must be visible on
 * the PR itself, so this does not depend on the Worker posting a comment. One
 * CallIntent per (PR, reviewed commit, conclusion text) dedupes repeated reviews
 * and suppresses the poller's echo of our own comment; an unknown outcome is
 * never retried (it could duplicate).
 */
export async function commentReviewConclusion(
  scope: RunnerScope,
  { binding, ticket, run, report }: {
    binding: RunnerBinding | null | undefined
    ticket: Ticket | null | undefined
    run: Run
    report: RunReport | null | undefined
  },
): Promise<CommentReceipt | undefined> {
  const { repo, forgeFor, log } = scope
  if (!binding || !ticket) return undefined
  const current = repo.tickets.get(ticket.ticketId) ?? ticket
  const reviewedHead = run.reviewedHead ?? current.headSha
  if (ticket.objectType !== 'pr' || !reviewedHead || !report) return undefined
  const text = reviewCommentText({ reviewedHead, headSha: current.headSha, report })
  // The digest covers the conclusion without the head-moved note, so a repeated
  // review of the same commit and conclusion is the same CallIntent even after
  // the PR head has moved.
  const digest = shortHash(reviewCommentText({ reviewedHead, report }))
  // The key is the PR, the reviewed commit and the conclusion text: a repeated
  // review of the same commit reuses the same CallIntent (and its confirmed
  // receipt), a new commit or changed conclusion is a new one.
  const callId = `review-comment:${ticket.ticketId}:${reviewedHead}:${digest}`
  const calls = ledgerOf(repo)
  const existing = calls.get(callId)
  if (existing) return existing.receipt as CommentReceipt
  const intent: CallIntent = {
    callId, workspaceId: binding.workspaceId, runId: run.runId, toolName: 'superagent_review_comment',
    argumentsDigest: digest,
    expectedExternal: { number: ticket.number, repository: binding.project.repository, headSha: reviewedHead, bodyDigest: digest },
    status: 'intent', createdAt: new Date().toISOString(),
  }
  await calls.put(callId, intent)
  try {
    const posted = await forgeFor(binding).comment(binding.project.repository, ticket.number, text, { objectType: 'pr' })
    const receipt = { commentId: posted.id ?? null, url: posted.url ?? null }
    await calls.put(callId, { ...intent, status: 'confirmed', receipt })
    return receipt
  } catch (error) {
    const message = redact(messageOf(error))
    await calls.put(callId, { ...intent, status: 'unknown', lastError: message })
    log(`run ${run.runId}: review comment failed: ${message}`)
    // Like a Worker comment with an unknown outcome: a human must check the PR
    // rather than risk posting a duplicate.
    await markNeedsHuman(scope, binding, ticket, 'review conclusion comment outcome is unknown; check the PR before continuing')
    return undefined
  }
}

/**
 * Post the triage conclusion on the external Issue. One CallIntent per (Issue,
 * conclusion text) dedupes a repeated triage and suppresses the poller's echo
 * of our own comment; an unknown outcome is never retried.
 */
export async function commentTriageConclusion(
  scope: RunnerScope,
  { binding, ticket, run, report }: {
    binding: RunnerBinding | null | undefined
    ticket: Ticket | null | undefined
    run: Run
    report: RunReport | null | undefined
  },
): Promise<CommentReceipt | undefined> {
  const { repo, forgeFor, log } = scope
  if (!binding || !ticket || ticket.objectType !== 'issue' || !report) return undefined
  const text = triageCommentText({ report })
  const digest = shortHash(text)
  const callId = `triage-comment:${ticket.ticketId}:${digest}`
  const calls = ledgerOf(repo)
  const existing = calls.get(callId)
  if (existing) {
    if (existing.status === 'confirmed') return existing.receipt as CommentReceipt
    return undefined
  }
  const intent: CallIntent = {
    callId, workspaceId: binding.workspaceId, runId: run.runId, toolName: 'superagent_triage_comment',
    argumentsDigest: digest,
    expectedExternal: { number: ticket.number, repository: binding.project.repository, bodyDigest: digest },
    status: 'intent', createdAt: new Date().toISOString(),
  }
  await calls.put(callId, intent)
  try {
    const posted = await forgeFor(binding).comment(binding.project.repository, ticket.number, text, { objectType: 'issue' })
    const receipt = { commentId: posted.id ?? null, url: posted.url ?? null }
    await calls.put(callId, { ...intent, status: 'confirmed', receipt })
    return receipt
  } catch (error) {
    const message = redact(messageOf(error))
    await calls.put(callId, { ...intent, status: 'unknown', lastError: message })
    log(`run ${run.runId}: triage comment failed: ${message}`)
    return undefined
  }
}
