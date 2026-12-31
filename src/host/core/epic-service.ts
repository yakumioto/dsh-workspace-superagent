// Epic orchestration runtime. `src/host/core/epic.ts` decides what should happen
// from the durable Epic record; this module performs it: it creates the sub
// Issues, schedules the Runs, drives the platform writes an Epic turn needs and
// folds Run outcomes back into the record.
//
// Every decision still comes from the record, so a restart resumes by calling
// `tick` again instead of replaying anything (ADR 0036 §2, §7).

import { newId, shortHash } from '../util/ids.ts'
import { epicKey, ticketKey } from '../store/domain.ts'
import { isReadyForMerge } from './readiness.ts'
import type { Binding, CallIntent, Epic, Run, Ticket } from './records.ts'
import type { CommentReceipt, ForgeResolver, PrFacts, RepoPort } from './ports.ts'
import {
  applyPlan, applyReview, applySubResult, applySubRun, canMergeSub, dispatchableSubs,
  epicStateAfterRun, epicTurnNeeded, markMerged, reworkSub, abandonSub,
  subByKey, dependentsOf,
  type EpicPlanEntry, type EpicRecord, type EpicSubRecord, type EpicTurn, type PlatformNumber,
} from './epic.ts'

/** A queued Run as a scheduler hands it back: the Epic only records its id. */
export interface ScheduledRun {
  runId: string
}

/** What the router knows about a finished Run beyond the stored record. */
export interface RunEndOutcome {
  status?: string
  report?: { status?: string } | null
  interruptedBy?: string
}

/**
 * A finished Run as the Epic fold reads it. It is always a stored Run, but the
 * caller may not have one: `service.ts` hands `{}` when the record is gone and
 * the `workspaceId` check below is what makes that harmless.
 */
export type EndedRun = Partial<Run>

/** The Run of a plan turn: its id, and the Session that owns the Epic. */
export interface PlanningRun {
  runId: string
  sessionId?: string
}

/**
 * The Epic record this module writes, plus the Run that planned it. The storage
 * schema has no such field, so it rides along on the record unchanged.
 */
export type StoredEpic = EpicRecord & { plannedByRunId?: string }

/** The two schedulers an Epic turn needs; each queues one Run and returns it, or nothing when it cannot. */
export interface EpicOrchestratorDeps {
  repo: RepoPort
  log?: (message: string) => void
  forgeFor: ForgeResolver
  scheduleEpicRun: (request: { epic: EpicRecord, turn: EpicTurn }) => Promise<ScheduledRun | null | undefined>
  scheduleSubRun: (request: { epic: EpicRecord, sub: EpicSubRecord }) => Promise<ScheduledRun | null | undefined>
}

/** What `superagent_epic_plan` answers. */
export interface EpicPlanOutcome {
  epicId: string
  subs: { key: string, number?: PlatformNumber, ticketId?: string }[]
}

/** What `superagent_epic_review` answers. */
export interface EpicReviewOutcome {
  key: string
  verdict: string
  headSha: string | null
}

/** What `superagent_epic_merge` answers. */
export type EpicMergeOutcome =
  | { key: string, merged: true, sha: string | null }
  | { key: string, merged: false, message: string }

/** What `superagent_epic_sub` answers. */
export type EpicDecision =
  | { key: string, action: string, blocked: string[] }
  | { key: string, action: string, limitReached: true, error: string, state: Epic['state'] }
  | { key: string, action: string, attempts: number }

/** Sub Issue body: what to build, and which branch its PR targets. */
function subIssueBody(
  epic: Pick<EpicRecord, 'number' | 'branch' | 'baseBranch'>,
  entry: EpicPlanEntry,
): string {
  const deps = entry.dependsOn.length > 0 ? entry.dependsOn.join(', ') : 'none'
  return [
    entry.body ?? '',
    '',
    '---',
    `Part of Epic #${epic.number}. Its branch is cut from the Epic branch \`${epic.branch}\`,`,
    `and its pull request targets \`${epic.branch}\`, not \`${epic.baseBranch}\`.`,
    `Do not merge anything yourself: merging into \`${epic.branch}\` is the Epic Session's job.`,
    `Depends on: ${deps}.`,
  ].join('\n').trim()
}

/** The review conclusion posted on a sub PR so the verdict is visible with the code. */
function reviewCommentText({ sub, verdict, summary, headSha }: {
  sub: Pick<EpicSubRecord, 'prNumber'>
  verdict: string
  summary?: string
  headSha?: string
}): string {
  const head = headSha ? ` at ${headSha.slice(0, 12)}` : ''
  return [
    `**Epic review of #${sub.prNumber}${head}: ${verdict === 'passed' ? 'passed' : 'changes requested'}**`,
    '',
    String(summary ?? '').trim() || (verdict === 'passed' ? 'No blocking findings.' : 'See the review summary.'),
    '',
    verdict === 'passed'
      ? 'This sub pull request is merged into the Epic branch by the Epic Session.'
      : 'The Epic Session reworks this sub Issue on the same branch and pull request.',
  ].join('\n')
}

/** A thrown value's message, read the way the untyped code read `error?.message`. */
function errorText(error: unknown): string {
  if (error === null || (typeof error !== 'object' && typeof error !== 'function')) return String(error)
  return String('message' in error ? error.message ?? error : error)
}

export function createEpicOrchestrator({
  repo, log = () => {}, forgeFor, scheduleEpicRun, scheduleSubRun,
}: EpicOrchestratorDeps) {
  const nowText = () => new Date().toISOString()

  /**
   * Persist one Epic. This module's record view leaves `subId` optional (a
   * freshly planned sub gets one in `plan`) and keeps the platform's own numbers
   * as reported, while the store's `Epic` states both in its stored form: the
   * plan turn mints the sub ids (`subIdOf`) before the first write, so the
   * record is a stored Epic here.
   */
  async function putEpic(epic: EpicRecord): Promise<void> {
    await repo.epics.put(epicKey(epic.workspaceId, epic.ticketId), epic as Epic)
  }

  /**
   * Record a platform write once. The CallIntent is what suppresses the echo of
   * our own comment and proves the Issue was created by the plugin (`issueSource`
   * then trusts it, so a sub Issue is never triaged as external).
   */
  async function recordCall(
    callId: string,
    workspaceId: string,
    { toolName, expectedExternal, runId }: { toolName: string, expectedExternal: unknown, runId?: string },
    perform: () => Promise<unknown>,
  ): Promise<{ ok: true, receipt: unknown } | { ok: false, error: string }> {
    const existing = repo.calls.get(callId)
    if (existing?.receipt) return { ok: true, receipt: existing.receipt }
    const intent: CallIntent = {
      callId, workspaceId, runId: runId ?? 'system', toolName,
      argumentsDigest: shortHash(JSON.stringify(expectedExternal)),
      expectedExternal, status: 'intent', createdAt: nowText(),
    }
    await repo.calls.put(callId, intent)
    try {
      const receipt = await perform()
      await repo.calls.put(callId, { ...intent, status: 'confirmed', receipt })
      return { ok: true, receipt }
    } catch (error) {
      const message = errorText(error)
      await repo.calls.put(callId, { ...intent, status: 'unknown', lastError: message })
      return { ok: false, error: message }
    }
  }

  /** A deterministic sub id, so a replan of an unstarted Epic keeps the same ids. */
  function subIdOf(epic: EpicRecord, key: string): string {
    return `sub-${shortHash(`${epic.epicId}|${key}`, 10)}`
  }

  /**
   * Create the platform Issue and Ticket of one sub entry. The Ticket exists
   * before any Run, so the sub's own Run, its PR and the panel all read one
   * record instead of waiting for the poller to discover the Issue.
   */
  async function createSubIssue(
    binding: Binding,
    epic: StoredEpic,
    entry: EpicPlanEntry,
  ): Promise<{ ticketId: string, number: PlatformNumber, url?: string }> {
    const forge = forgeFor(binding)
    const repository = binding.project.repository
    const body = subIssueBody(epic, entry)
    const created = await forge.createIssue(repository, { title: entry.title, body, labels: [] })
    const number = created.number
    const callId = `epic-issue:${shortHash(`${binding.workspaceId}|${number}`)}`
    await repo.calls.put(callId, {
      callId, workspaceId: binding.workspaceId, runId: epic.plannedByRunId ?? 'system',
      toolName: 'superagent_create_issue',
      argumentsDigest: shortHash(entry.title + body),
      expectedExternal: { number, url: created.url, title: entry.title, repository },
      status: 'confirmed', receipt: { issueNumber: number }, createdAt: nowText(),
    })
    const ticketId = ticketKey(binding.workspaceId, repository, 'issue', number)
    const now = nowText()
    const branch = `agent/issue-${number}`
    await repo.tickets.put(ticketId, {
      ticketId, workspaceId: binding.workspaceId, objectType: 'issue',
      number, repository, state: 'pending',
      title: entry.title, body, labels: [], externalState: 'open',
      source: { kind: 'agent', callId },
      links: [{ ticketId: epic.ticketId, relation: 'sub-of' }],
      branch, createdAt: now, updatedAt: now,
    })
    return { ticketId, number, url: created.url }
  }

  /** Link a sub Ticket back from the Epic Issue so the plan is visible on the platform. */
  async function linkSubToEpic(
    binding: Binding,
    epic: StoredEpic,
    { ticketId }: { ticketId: string, number: PlatformNumber },
  ): Promise<void> {
    const epicTicket = repo.tickets.get(epic.ticketId)
    if (!epicTicket) return
    const links = [...(epicTicket.links ?? [])]
    if (!links.some(link => link.ticketId === ticketId)) {
      links.push({ ticketId, relation: 'has-sub' })
      await repo.tickets.put(epic.ticketId, { ...epicTicket, links, updatedAt: nowText() })
    }
  }

  /**
   * Tool `superagent_epic_plan`: declare (or replace) the plan of the Epic this
   * Run works on. Creating the sub Issues is the one place this module writes to
   * the platform on a plan turn.
   */
  async function plan({ binding, ticket, run, subs }: {
    binding: Binding
    ticket: Ticket
    run: PlanningRun
    subs: unknown
  }): Promise<EpicPlanOutcome> {
    if (ticket.objectType !== 'issue') throw new Error('superagent_epic_plan: only an Issue can be an Epic')
    const existing = repo.epicOfTicket(binding.workspaceId, ticket.ticketId)
    if (existing && ['pr_open', 'done', 'cancelled'].includes(existing.state)) {
      throw new Error(`superagent_epic_plan: the Epic is already ${existing.state} and cannot be replanned`)
    }
    const now = nowText()
    const base: StoredEpic = existing ?? {
      epicId: newId('epic'),
      workspaceId: binding.workspaceId,
      ticketId: ticket.ticketId,
      number: Number(ticket.number),
      repository: binding.project.repository,
      branch: ticket.branch ?? `agent/issue-${ticket.number}`,
      baseBranch: binding.policy.baseBranch,
      state: 'planning',
      sessionId: run.sessionId ?? '',
      plannedByRunId: run.runId,
      subs: [], createdAt: now, updatedAt: now,
    }
    const applied = applyPlan(base, subs, now)
    if (!applied.ok) throw new Error(`superagent_epic_plan: ${applied.error}`)
    const planned: StoredEpic = { ...applied.epic, sessionId: base.sessionId, plannedByRunId: base.plannedByRunId ?? run.runId }
    // Every entry gets a stable sub id; only entries without a platform Issue
    // need one created, so a replan that keeps a started sub loses nothing.
    const subsWithIds: EpicSubRecord[] = []
    for (const entry of planned.subs) {
      let sub: EpicSubRecord = { ...entry, subId: entry.subId ?? subIdOf(planned, entry.key) }
      if (sub.number === undefined) {
        const made = await createSubIssue(binding, planned, entry)
        sub = { ...sub, ticketId: made.ticketId, number: made.number }
        await linkSubToEpic(binding, planned, made)
        log(`epic ${planned.epicId}: sub ${entry.key} is Issue #${made.number}`)
      }
      subsWithIds.push(sub)
    }
    const epic: StoredEpic = { ...planned, subs: subsWithIds, updatedAt: nowText() }
    await putEpic(epic)
    return { epicId: epic.epicId, subs: epic.subs.map(sub => ({ key: sub.key, number: sub.number, ticketId: sub.ticketId })) }
  }

  /** Load an Epic for a tool call, or explain why the call cannot proceed. */
  function requireEpic(binding: Binding, ticket: Ticket, toolName: string): Epic {
    const epic = repo.epicOfTicket(binding.workspaceId, ticket.ticketId)
    if (!epic) throw new Error(`${toolName}: this Issue is not an Epic; declare a plan with superagent_epic_plan first`)
    return epic
  }

  /** Tool `superagent_epic_review`: record one verdict on a sub PR and publish it. */
  async function review({ binding, ticket, key, verdict, summary }: {
    binding: Binding
    ticket: Ticket
    key: string
    verdict: string
    summary?: string
  }): Promise<EpicReviewOutcome> {
    const epic = requireEpic(binding, ticket, 'superagent_epic_review')
    const sub = subByKey(epic, key)
    if (!sub) throw new Error(`superagent_epic_review: unknown sub ${key}`)
    const prNumber = sub.prNumber
    if (sub.number === undefined || prNumber === undefined) {
      throw new Error(`superagent_epic_review: sub ${key} has no pull request yet`)
    }
    const result = applyReview(epic, key, { verdict, headSha: sub.headSha, summary, now: nowText() })
    if (!result.ok) throw new Error(`superagent_epic_review: ${result.error}`)
    await putEpic(result.epic)
    // The verdict must be visible where the code is; the CallIntent keeps the
    // echo of this comment from admitting a review Run on the sub PR.
    const text = reviewCommentText({ sub, verdict, summary, headSha: sub.headSha })
    const callId = `epic-review:${sub.subId}:${String(sub.headSha ?? '')}`
    const posted = await recordCall(callId, binding.workspaceId,
      { toolName: 'superagent_review_comment', expectedExternal: { number: prNumber, bodyDigest: shortHash(text) } },
      async () => {
        const comment: CommentReceipt = await forgeFor(binding).comment(binding.project.repository, prNumber, text, { objectType: 'pr' })
        return { commentId: comment.id, url: comment.url }
      })
    if (!posted.ok) log(`epic ${epic.epicId}: review comment on #${prNumber} failed: ${String(posted.error)}`)
    return { key, verdict, headSha: sub.headSha ?? null }
  }

  /** Tool `superagent_epic_merge`: merge a passing sub PR into the Epic branch. */
  async function merge({ binding, ticket, key }: {
    binding: Binding
    ticket: Ticket
    key: string
  }): Promise<EpicMergeOutcome> {
    const epic = requireEpic(binding, ticket, 'superagent_epic_merge')
    const sub = subByKey(epic, key)
    if (!sub) throw new Error(`superagent_epic_merge: unknown sub ${key}`)
    if (sub.prNumber === undefined) throw new Error(`superagent_epic_merge: sub ${key} has no pull request yet`)
    const forge = forgeFor(binding)
    const facts = await forge.viewPr(binding.project.repository, sub.prNumber)
    if (!facts) throw new Error(`superagent_epic_merge: pull request #${sub.prNumber} is unreadable`)
    const gate = canMergeSub(epic, key, { ready: isReadyForMerge(facts), headSha: facts.headRefOid })
    if (!gate.ok) throw new Error(`superagent_epic_merge: ${gate.error}`)
    const merged = await forge.mergePr(binding.project.repository, sub.prNumber, { method: 'merge' })
    if (!merged.merged) {
      // Gitea and Gitee compute mergeability asynchronously, and a required
      // check may have gone red since the review: the next tick retries.
      return { key, merged: false, message: merged.message ?? 'the platform refused the merge' }
    }
    const next = markMerged(epic, key, { sha: merged.sha, now: nowText() })
    await putEpic(next)
    log(`epic ${epic.epicId}: merged sub ${key} (#${sub.prNumber}) into ${epic.branch}`)
    return { key, merged: true, sha: merged.sha ?? null }
  }

  /** Tool `superagent_epic_sub`: the Epic Session's decision on a failed sub. */
  async function decide({ binding, ticket, key, action, reason }: {
    binding: Binding
    ticket: Ticket
    key: string
    action: string
    reason?: string
  }): Promise<EpicDecision> {
    const epic = requireEpic(binding, ticket, 'superagent_epic_sub')
    const sub = subByKey(epic, key)
    if (!sub) throw new Error(`superagent_epic_sub: unknown sub ${key}`)
    const now = nowText()
    if (action === 'abandon') {
      const next = abandonSub(epic, key, { reason, now })
      await putEpic(next)
      return { key, action, blocked: dependentsOf(next, key) }
    }
    if (action !== 'rework') throw new Error(`superagent_epic_sub: action must be "rework" or "abandon", not ${String(action)}`)
    const result = reworkSub(epic, key, { reason, now })
    // The attempt that reaches the cap blocks the sub for good: the Epic needs a
    // human, otherwise every tick would ask for the same undecidable turn.
    // `reworkSub` only omits the Epic when the sub is unknown, which `sub` above rules out.
    const next: EpicRecord = result.limitReached === true
      ? { ...result.epic, state: 'needs_human', error: result.error }
      : result.ok === true ? result.epic : epic
    await putEpic(next)
    // The retry is only actionable if its Ticket can be dispatched again: a sub
    // Run that ended unverified parked the Ticket in `needs_human`, which the
    // pump skips forever, so the Epic's own decision is what releases it. The
    // Epic Session is the decision authority for a sub, so this needs no human.
    await releaseSubTicket(binding, sub.ticketId, now)
    if (!result.ok) return { key, action, limitReached: true, error: result.error, state: next.state }
    return { key, action, attempts: (subByKey(next, key)?.attempts ?? 0) }
  }

  /** Put a sub Ticket back into a dispatchable state after the Epic chose to retry it. */
  async function releaseSubTicket(binding: Binding, ticketId: string | undefined, now: string): Promise<void> {
    if (!ticketId) return
    const ticket = repo.tickets.get(ticketId)
    if (!ticket || ticket.state === 'pending') return
    if (ticket.state === 'closed' || ticket.state === 'processed') return
    await repo.tickets.put(ticketId, {
      ...ticket, state: 'pending', waitReason: undefined, recoveryCondition: undefined, updatedAt: now,
    })
  }

  /** Fold a finished Run into the Epic it belongs to. */
  async function onRunEnd(run: EndedRun | null | undefined, outcome: RunEndOutcome = {}): Promise<void> {
    if (!run?.workspaceId) return
    const binding = repo.bindingOf(run.workspaceId)
    if (!binding) return
    // A stored Run always carries its Ticket id; the `{}` a caller may hand over
    // has no workspaceId and returned above, exactly as before.
    const ticketId = run.ticketId as string
    const outcomeStatus = outcome.status ?? run.status
    const reportStatus = (outcome.report ?? run.report)?.status

    if (run.purpose === 'epic') {
      const epic = repo.epicOfTicket(run.workspaceId, ticketId)
      if (!epic) return
      // A planned plugin stop resumes as a new turn of the same Session on the
      // next tick, so it must not park the Epic for a human (ADR 0036 §15).
      const interruptedBy = (outcome.interruptedBy ?? run.interruptedBy)
      let next = epicStateAfterRun(epic, { runStatus: outcomeStatus, reportStatus, interruptedBy, now: nowText() })
      if (next.state === 'pr_open' && next.prNumber === undefined) {
        // The final turn claimed the work is done: the Epic's own PR is the
        // deliverable, so prove it exists before treating the Epic as planned.
        const found = await findEpicPr(binding, next)
        next = found
          ? { ...next, prNumber: found.number, prUrl: found.url ?? next.prUrl }
          : { ...next, state: 'needs_human', error: 'the Epic turn finished without a pull request to the base branch' }
      }
      await putEpic(next)
      // The router parks an interrupted Run's Ticket in `needs_human`, but an
      // Epic the tick is still driving is not waiting for a human: leaving the
      // Ticket parked would stop the next turn from ever being dispatched (the
      // pump skips a needs_human Ticket). The Epic's own state is the truth.
      if (next.state !== 'needs_human') await unparkEpicTicket(ticketId, nowText())
      log(`epic ${next.epicId}: turn ${run.runId} ended ${outcomeStatus} -> ${next.state}`)
      return
    }

    if (run.purpose !== 'work') return
    const epic = repo.epicOfSubTicket(run.workspaceId, ticketId)
    if (!epic) return
    const sub = epic.subs.find(item => item.ticketId === ticketId)
    if (!sub) return
    // A sub Run cut off by a planned plugin stop is resumed by the startup
    // recovery, which requeues its own Ticket: the sub is still running, so its
    // Epic record must not be turned into a rework the Epic has to decide.
    const interruptedBy = (outcome.interruptedBy ?? run.interruptedBy)
    if (outcomeStatus === 'interrupted' && String(interruptedBy ?? '') === 'shutdown') return
    // A success is only believed when the sub PR really exists; the Run end is
    // the moment the platform can be asked, and its facts become the record.
    let prNumber: PlatformNumber | undefined = sub.prNumber
    let prUrl = sub.prUrl
    let headSha = sub.headSha
    if (outcomeStatus === 'succeeded' && prNumber === undefined) {
      const found = await findSubPr(binding, run.branch ?? subBranchOf(sub))
      if (found) {
        prNumber = found.number
        prUrl = found.url
        headSha = found.headRefOid ?? headSha
      }
    } else if (prNumber !== undefined) {
      const facts = await forgeFor(binding).viewPr(binding.project.repository, prNumber).catch(() => null)
      if (facts?.headRefOid) headSha = facts.headRefOid
    }
    const applied = applySubResult(epic, sub.key, { status: outcomeStatus, prNumber, prUrl, headSha, error: run.error, now: nowText() })
    // A newer head invalidates the verdict of the head that was reviewed.
    const next = headSha && applied.subs.find(item => item.key === sub.key)?.state === 'awaiting_review'
      ? { ...applied, subs: applied.subs.map(item => item.key === sub.key && item.review && item.review.headSha !== headSha
        ? clearReview(item) : item) }
      : applied
    if (next !== epic) await putEpic(next)
  }

  function clearReview(sub: EpicSubRecord): EpicSubRecord {
    const copy = { ...sub }
    delete copy.review
    return copy
  }

  /** Return the Epic Issue Ticket to a dispatchable state after a turn the tick will repeat. */
  async function unparkEpicTicket(ticketId: string, now: string): Promise<void> {
    const ticket = repo.tickets.get(ticketId)
    if (!ticket || ticket.state !== 'needs_human') return
    await repo.tickets.put(ticketId, {
      ...ticket, state: 'tracking', waitReason: undefined, recoveryCondition: undefined, updatedAt: now,
    })
  }

  function subBranchOf(sub: EpicSubRecord): string | undefined {
    return sub.number === undefined ? undefined : `agent/issue-${sub.number}`
  }

  async function findSubPr(binding: Binding, branch: string | undefined): Promise<PrFacts | null> {
    if (!branch) return null
    const found = await forgeFor(binding).findPrForBranch(binding.project.repository, branch).catch(() => [])
    return (Array.isArray(found) ? found : []).find(pr => {
      const state = String(pr.state ?? '').toLowerCase()
      return pr.merged === true || state === 'merged' || state === 'open' || state === 'opened'
    }) ?? null
  }

  async function findEpicPr(binding: Binding, epic: EpicRecord): Promise<{ number: PlatformNumber, url?: string } | null> {
    const found = await findSubPr(binding, epic.branch)
    // A platform list may omit the number of a PR it reports; such a PR cannot
    // be recorded on the Epic (nor merged into it), so it is not an Epic PR.
    if (!found || found.number === undefined) return null
    return { number: found.number, url: found.url }
  }

  /**
   * One scheduling pass over one workspace's Epics (ADR 0036 §7): dispatch the
   * Runs that are due and finish the Epics whose own PR reached a terminal
   * state. Nothing here is remembered between ticks.
   */
  async function tick(binding: Binding): Promise<void> {
    if (binding.enabled === false) return
    for (const epic of repo.epicsOfWorkspace(binding.workspaceId)) {
      if (!['planning', 'running', 'pr_open'].includes(epic.state)) continue
      try {
        await tickOne(binding, epic)
      } catch (error) {
        log(`epic ${epic.epicId}: tick failed: ${errorText(error)}`)
      }
    }
  }

  async function tickOne(binding: Binding, epic: Epic): Promise<void> {
    const finished = await settleFromEpicPr(binding, epic)
    if (finished) return
    // The pump skips a `needs_human` Ticket, and an ordinary work Run that a
    // comment admitted on the Epic Issue can park it that way. The Epic's own
    // record is the schedule (ADR 0036 §2), so an Epic the tick is still driving
    // releases its Ticket instead of stalling every following turn.
    await unparkEpicTicket(epic.ticketId, nowText())
    const active = repo.activeRuns(binding.workspaceId)
    const epicRunActive = active.some(run => run.purpose === 'epic' && run.ticketId === epic.ticketId)
    let current: EpicRecord = epic
    for (const sub of dispatchableSubs(current)) {
      if (!sub.ticketId) continue
      if (repo.activeRunOfTicket(sub.ticketId)) continue
      const run = await scheduleSubRun({ epic: current, sub })
      if (!run) continue
      current = applySubRun(current, sub.key, { runId: run.runId, ticketId: sub.ticketId, number: sub.number, now: nowText() })
      await putEpic(current)
      log(`epic ${current.epicId}: dispatched sub ${sub.key} as ${run.runId}`)
    }
    const turn = epicTurnNeeded(current, { activeRun: epicRunActive })
    if (!turn) return
    const run = await scheduleEpicRun({ epic: current, turn })
    if (run) log(`epic ${current.epicId}: dispatched ${turn} turn as ${run.runId}`)
  }

  /**
   * An Epic ends when its own PR reaches the project base branch: merged is
   * `done`, closed unmerged is `cancelled` (ADR 0036 §14). Read from the PR
   * Ticket the poller maintains, so no event wiring is needed.
   */
  async function settleFromEpicPr(binding: Binding, epic: Epic): Promise<boolean> {
    if (epic.state !== 'pr_open') return false
    const pr = repo.ticketsOfWorkspace(binding.workspaceId)
      .find(t => t.objectType === 'pr' && t.branch === epic.branch)
    if (!pr) return false
    const merged = pr.externalState === 'merged'
    if (!merged && pr.externalState !== 'closed') return false
    const next: EpicRecord = {
      ...epic,
      state: merged ? 'done' : 'cancelled',
      updatedAt: nowText(),
      ...(merged ? {} : { error: 'the Epic pull request was closed unmerged; no further sub is dispatched' }),
    }
    await putEpic(next)
    log(`epic ${next.epicId}: own PR ${merged ? 'merged' : 'closed'} -> ${next.state}`)
    return true
  }

  return { plan, review, merge, decide, tick, onRunEnd }
}
