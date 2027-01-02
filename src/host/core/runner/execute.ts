// The Run lifecycle: prepare one queued Run, start its Session, wait for the
// turn, and record the outcome the report, the turn end and the platform agree
// on.
//
// Two purposes share the machinery:
//   * work   — an Issue or an internal PR: worktree on the Run branch.
//   * review — an external PR: detached tree pinned to the reviewed commit.
//   * triage — an external Issue: detached snapshot of the base branch, read
//              only, no branch and no worktree; its Session is reused by the
//              work Run once a maintainer approves the Issue.
// Both run with full access and the complete tool set; behaviour is shaped by
// the operator-editable prompt, never by tool restrictions.
import { randomUUID } from 'node:crypto'
import { redact } from '../../util/redact.ts'
import { shortHash } from '../../util/ids.ts'
import { developmentPr, developmentSessionId } from '../development-session.ts'
import {
  formatSessionTitle, isSessionOwnedError, SESSION_SOURCE_KIND,
} from '../session-host.ts'
import { DEFAULT_SESSION_TIMEOUT_MS } from '../session-lifecycle.ts'
import { epicKey } from '../../store/schema.ts'
import { taskTicketFor, taskSummary } from '../task.ts'
import { buildWorkerPrompt } from '../worker-prompt.ts'
import type { PromptEvent } from '../worker-prompt.ts'
import type { AgentHandle, HostContext } from '../ports.ts'
import type { Run, Ticket } from '../records.ts'
import type { SessionOutcome } from '../session-lifecycle.ts'
import type { RunCounter, RunnerRunRow, RunStatus, RunnerScope } from './types.ts'
import { messageOf } from './types.ts'
import type { PromptBaseSync } from '../worker-prompt.ts'
import type { RunBaseSync } from './types.ts'
import { adoptableHostAgent, isArchivedSession, sessionIsHeld } from './adopt.ts'
import { latestTriageRun, proxiedRun, releaseTaskOf, triageSessionId } from './scope.ts'
import {
  commentReviewConclusion, commentTriageConclusion, markNeedsHuman, releaseTicketFor,
  skipTerminalRepair, syntheticRepairKind, verifyWorkPr,
} from './report.ts'

/**
 * A triage Run is a short, read-only judgement: it never needs the full work
 * Session timeout (24 hours by default), so it is capped well below it.
 */
const TRIAGE_TIMEOUT_CAP_MS = 10 * 60 * 1000
// Base wait of a Run whose Session is held by a busy host Agent or another
// writer; each deferral doubles it up to the cap. The service starts a deferred
// Run earlier once the host keeps its Session idle (borrowable).
const SESSION_DEFER_MS = 15 * 1000
const SESSION_DEFER_MAX_MS = 5 * 60 * 1000

/** The host services one Run's Session setup reads, as the host exposes them. */
interface PermissionPresetsService {
  set?(session: unknown, preset: string): void
}

interface SandboxPolicyService {
  registerWritableRoot?(session: unknown, directory: string): () => void
}

/** The Session object behind a Worker's Agent (see `ports.AgentHandle`). */
interface LiveSession {
  append(event: string, data: unknown): void
}

function liveSessionOf(agent: AgentHandle): LiveSession {
  return agent.session as unknown as LiveSession
}

/**
 * The Run row as the pump writes it: a worktree cut that resolved no commit
 * records `baseCommit: null` and the cut's fetch outcome rides along as
 * `baseSync`, neither of which the storage schema names. The store persists the
 * schema's fields, so the extra ones are dropped at the write.
 */
function runRow(row: RunnerRunRow): Run {
  return row as Run
}

/**
 * The base-branch facts for the prompt. The Run row keeps `commit: null` for a
 * cut that resolved none (a triage snapshot that fell back), while the prompt's
 * view omits a commit it does not have: the header line reads the same either
 * way, and the row keeps what actually happened.
 */
function promptBaseSync(baseSync: RunBaseSync | null): PromptBaseSync | null {
  if (!baseSync) return null
  const { commit, ...rest } = baseSync
  return typeof commit === 'string' ? { ...rest, commit } : rest
}

/** Start one Run to completion; see the module header for the three purposes. */
export async function execute(scope: RunnerScope, runId: string): Promise<RunStatus> {
  const { ctx, repo, worktrees, log, finishRun, state } = scope
  const run = repo.runOf(runId)
  if (!run) return 'missing'
  // The Run row as the pump last wrote it: every write below builds on the
  // current record, not on the snapshot this call started from.
  const latestRun = (): Run => repo.runOf(runId) ?? run
  const binding = repo.bindingOf(run.workspaceId)
  const release = run.purpose === 'release' && run.releaseTaskId ? repo.releaseTasks.get(run.releaseTaskId) : null
  if (release?.state === 'cancelled') {
    const ended: Run = { ...run, status: 'cancelled', error: 'release task was cancelled', endedAt: new Date().toISOString() }
    await repo.runs.put(runId, ended)
    if (run.worktreeId) await worktrees.retain(run.worktreeId, 'retained')
    if (finishRun) await finishRun(runId, ended)
    return 'cancelled'
  }
  const task = run.purpose === 'task'
  const taskRecord = task && run.taskId ? repo.taskOf(run.taskId) : null
  // A task Run's Ticket is synthetic (`task.ts`), so it arrives structurally
  // rather than as a stored `Ticket`; the fields read below are the same ones.
  const ticket: Ticket | null = repo.tickets.get(run.ticketId)
    ?? (release && binding ? releaseTicketFor(run, release, binding) : null)
    ?? (task && binding ? taskTicketFor(run, binding, taskRecord) as Ticket : null)
  if (!binding || !ticket) {
    await repo.runs.put(runId, { ...run, status: 'failed', error: 'binding or ticket missing', endedAt: new Date().toISOString() })
    if (finishRun) await finishRun(runId, { status: 'failed', error: 'binding or ticket missing' })
    return 'failed'
  }
  // A synthetic PR repair Run (base sync or conflict fix) was queued while the
  // PR was open; a human may have merged or closed it while the Run waited for
  // a slot. Terminal state wins: no worktree, no Session and no wasted Worker
  // turn for a PR that needs no repair (issue #219).
  const repairKind = syntheticRepairKind(scope, run, ticket)
  if (repairKind) {
    const skipped = await skipTerminalRepair(scope, run, ticket, repairKind)
    if (skipped) {
      await repo.runs.put(runId, {
        ...run, status: 'cancelled', error: skipped.reason, endedAt: new Date().toISOString(),
      })
      if (finishRun) await finishRun(runId, { status: 'cancelled', error: skipped.reason })
      log(`run ${runId}: skipped ${skipped.kind}: ${skipped.reason}`)
      return 'cancelled'
    }
  }
  const review = run.purpose === 'review'
  const triage = run.purpose === 'triage'
  // An Epic turn is a Run of the Epic Issue that resumes the Epic's one
  // long-lived Session (ADR 0036 §6); a work Run of a sub Issue is cut from the
  // Epic branch and targets it with its PR (ADR 0036 §4).
  const epicTurn = run.purpose === 'epic'
  const epicRecord = epicTurn ? repo.epicOfTicket(run.workspaceId, run.ticketId) : null
  const subEpic = run.purpose === 'work' && binding ? repo.epicOfSubTicket(run.workspaceId, run.ticketId) : null
  let sessionId = `session-${randomUUID()}`
  const started = new Date().toISOString()
  const branch = review || triage ? undefined : (run.branch
    ?? (epicTurn ? epicRecord?.branch : null)
    ?? (ticket.objectType === 'issue' ? ticket.branch ?? `agent/issue-${ticket.number}` : ticket.branch))
  let worktreePath: string | null = null
  let worktreeId: string | null = null
  let baseCommit: string | null | undefined = run.baseCommit
  let baseSync: RunnerRunRow['baseSync'] = null
  try {
    if (review) {
      const headSha = run.reviewedHead ?? ticket.headSha
      const tree = await worktrees.ensureReview(binding, ticket, headSha, ticket.headRef)
      worktreePath = tree.path
      worktreeId = tree.worktreeId
      baseCommit = tree.baseCommit
    } else if (triage) {
      // Read-only triage: a detached snapshot of the base branch, never the
      // user's checkout. No branch and no development worktree exist yet; both
      // are created only after the operator approves the Issue.
      const snapshot = await worktrees.ensureBaseSnapshot(binding, { holder: runId })
      if (snapshot.ok && snapshot.path) {
        worktreePath = snapshot.path
        baseCommit = snapshot.commit
        baseSync = {
          ok: true, baseBranch: snapshot.baseBranch, commit: snapshot.commit,
          fetchedAt: snapshot.sync?.fetchedAt, ...(snapshot.relation ? { relation: snapshot.relation } : {}),
        }
      } else {
        worktreePath = binding.workspacePath
        baseSync = {
          ok: false, baseBranch: snapshot.baseBranch, commit: snapshot.commit ?? null,
          error: snapshot.error ?? 'base snapshot unavailable',
          fetchedAt: snapshot.sync?.fetchedAt,
        }
      }
    } else if (ticket.objectType === 'issue' || ticket.source?.kind === 'run' || run.purpose === 'release' || task) {
      // A release version PR is cut from the frozen base commit the target
      // version was computed from; every other new branch starts from the
      // just-fetched origin/<baseBranch> and ensure() resolves an existing
      // branch's own tip instead. A sub Issue's branch is cut from the Epic
      // branch, not the project base branch, so its PR composes onto the Epic's
      // integration branch.
      const tree = await worktrees.ensure(binding, ticket, branch as string, release?.baseCommit,
        subEpic ? { baseBranch: subEpic.branch } : {})
      worktreePath = tree.path
      worktreeId = tree.worktreeId
      baseCommit = tree.baseCommit
      baseSync = tree.baseSync ?? null
    }
  } catch (error) {
    const errorText = redact(messageOf(error))
    await repo.runs.put(runId, { ...run, status: 'failed', sessionId, error: errorText, endedAt: new Date().toISOString() })
    if (finishRun) await finishRun(runId, { status: 'failed', error: errorText })
    log(`run ${runId}: worktree failed: ${errorText}`)
    return 'failed'
  }

  const pr = run.purpose === 'work' && ticket.workspaceId === binding.workspaceId && ticket.repository === binding.project.repository
    ? developmentPr(repo, ticket, branch) : null
  let previousId: string | null = triage
    ? triageSessionId(repo, ticket)
    : developmentSessionId(repo, pr, worktreeId)
  // The Epic Session is one long-lived Session the Epic stores on its record, so
  // every turn continues the same conversation (ADR 0036 §6).
  if (epicTurn && epicRecord?.sessionId) previousId = epicRecord.sessionId
  let approvedFromTriage = false
  const hadWorkRun = repo.runsOfTicket(ticket.ticketId).some(r => r.runId !== runId && r.purpose === 'work')
  if (!previousId && run.purpose === 'work' && !pr && !hadWorkRun && ticket.approval) {
    // "One Issue, one Session": the first work Run after approval continues the
    // triage Session instead of opening a new one; its cwd moves to the
    // worktree. Later work Runs without an open PR keep the existing rule.
    previousId = triageSessionId(repo, ticket)
    approvedFromTriage = Boolean(previousId)
  }
  // The triage Session is titled "分诊 · …"; when the same Session resumes as the
  // approved work Run, its own previous title is replaced (a human rename
  // stays). Only the plugin's triage title is known to be ours.
  let previousTitle: string | undefined
  if (approvedFromTriage && previousId) {
    const triageRun = latestTriageRun(repo, ticket)
    if (triageRun) {
      previousTitle = formatSessionTitle({
        type: '分诊', object: `#${ticket.number}`, summary: ticket.title ?? '', id: shortHash(triageRun.runId, 4),
      })
    }
  }
  const archived = previousId && isArchivedSession(scope, previousId)
  if (previousId && !archived) sessionId = previousId
  else if (archived) previousId = null
  // A Session kept live and idle by the host (for example one opened in the
  // GUI) is borrowed for this turn instead of creating a second writer.
  const adoptedAgent = sessionId === previousId ? adoptableHostAgent(scope, sessionId) : undefined
  const baseRun: RunnerRunRow = { ...run }
  delete baseRun.deferredUntil
  delete baseRun.error
  await repo.runs.put(runId, runRow({
    ...baseRun, status: 'running', sessionId, startedAt: started,
    ...(previousId && pr ? { continuationOf: pr.source.runId } : {}),
    ...(worktreeId ? { worktreeId } : {}), ...(branch ? { branch } : {}), baseCommit,
    ...(baseSync ? { baseSync } : {}),
    ...(review ? { reviewedHead: baseCommit } : {}),
  }))
  // The first Epic turn mints the Session; later turns resume it from here.
  if (epicTurn && epicRecord && epicRecord.sessionId !== sessionId) {
    await repo.epics.put(epicKey(epicRecord.workspaceId, epicRecord.ticketId), { ...epicRecord, sessionId, updatedAt: started })
  }

  const priorRuns = repo.runsOfTicket(ticket.ticketId).filter(r => r.runId !== runId && r.endedAt)
  const linkedTickets = (ticket.links ?? [])
    .map(l => repo.tickets.get(l.ticketId)).filter((t): t is Ticket => Boolean(t))
  const record = (run.triggerEventIds ?? []).map(id => repo.events.get(id)).find(Boolean)
  // The stored Event wraps the normalized event in `payload`; the Worker prompt
  // needs the event's own kind/body/actor fields.
  const payload = record?.payload !== null && typeof record?.payload === 'object' ? record.payload : undefined
  const event: PromptEvent = record ? { ...record, ...(payload ?? {}) } : { kind: 'manual', body: '' }
  const prompt = buildWorkerPrompt({
    ticket, linkedTickets, event, run, priorRuns, binding,
    worktreePath: worktreePath ?? binding.workspacePath,
    branch: review ? `detached at ${String(baseCommit ?? '').slice(0, 12)}` : (branch ?? binding.policy.baseBranch),
    review,
    triage,
    approvedFromTriage,
    baseSync: promptBaseSync(baseSync),
    worktreeBase: baseCommit,
    release,
    releaseRepair: run.repair === true,
    task,
    taskInstruction: taskRecord?.instruction ?? '',
    taskRepository: taskRecord?.repository ?? '',
    epic: epicTurn ? epicRecord : null,
    epicSub: subEpic ? { epic: subEpic, sub: subEpic.subs.find(item => item.ticketId === ticket.ticketId) } : null,
    prompts: scope.prompts(),
  })
  const sessionTitle = formatSessionTitle({
    type: release ? '版本' : review ? '评审' : triage ? '分诊' : task ? '任务' : epicTurn ? 'Epic' : ticket.objectType === 'issue' ? '问题' : '合并',
    object: release ? release.targetTag : task ? (binding.project?.repository ?? ticket.repository ?? '') : `#${ticket.number}`,
    summary: release ? '发布版本 PR' : task ? taskSummary(taskRecord?.instruction ?? ticket.title ?? '') : ticket.title ?? '',
    id: shortHash(runId, 4),
  })

  const runCounter: RunCounter = { calls: 0, turnEnd: null, errors: [] }
  state.toolCalls.set(runId, runCounter)
  let releaseGitDir: (() => void) | null = null
  const timeoutMs = triage
    ? Math.max(60_000, Math.min(binding.policy.sessionTimeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS, TRIAGE_TIMEOUT_CAP_MS))
    : (binding.policy.sessionTimeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS)
  const start = () => scope.launcher.start({
    sessionId, resume: sessionId === previousId,
    ...(adoptedAgent ? { adoptedAgent } : {}),
    binding,
    run: { runId },
    workspacePath: binding.workspacePath,
    preset: binding.policy.agentPreset,
    model: binding.policy.model,
    cwd: worktreePath ?? undefined,
    title: sessionTitle,
    ...(previousTitle ? { previousTitle } : {}),
    setup: async (_agentCtx: HostContext, agent: AgentHandle) => {
      // Unattended: no human answers ask_user_question or approvals, so a Worker
      // must never block on either (stage 0 finding: ask hangs when no local
      // answerer exists). Approval policy stays `never`; it is a session knob,
      // not a tool restriction.
      liveSessionOf(agent).append('approval/policy', { policy: 'never' })
      // The host's defaultPreset only seeds a genuinely fresh session. Because
      // the approval policy is pinned above, the host's pinInitialPermission
      // sees a partially initialized session and never applies defaultPreset;
      // write the mode explicitly so a Worker is never silently downgraded to
      // workspace-write.
      liveSessionOf(agent).append('sandbox/mode', { mode: 'danger-full-access' })
      try {
        // The permission presets service is the plugin's own host service, not
        // an agent-scoped one: it is reached through the Run pump's context.
        const presets = ctx.get?.('permissionPresets') as PermissionPresetsService | undefined
        presets?.set?.(agent.session, 'danger-full-access')
      } catch (error) {
        log(`run ${runId}: danger-full-access preset unavailable: ${redact(messageOf(error))}`)
      }
    },
    prompt,
    source: { kind: SESSION_SOURCE_KIND, fields: { runId, ticketId: ticket.ticketId } },
    timeoutMs,
    abortIf: () => state.shuttingDown || releaseTaskOf(repo, run)?.state === 'cancelled',
    onEvent: (event) => {
      if (event.type === 'tool/call') runCounter.calls += 1
      const data = event.data
      const message = data && typeof data === 'object' && 'message' in data ? data.message : undefined
      const errorFlag = message !== null && typeof message === 'object' && 'isError' in message ? message.isError : undefined
      const toolCallId = message !== null && typeof message === 'object' && 'toolCallId' in message ? message.toolCallId : undefined
      if (event.type === 'tool/result' && errorFlag) runCounter.errors.push(String(toolCallId ?? ''))
      if (event.type === 'turn/end' && runCounter.turnEnd === null) runCounter.turnEnd = event
    },
    onError: (payload) => {
      const error = payload?.error
      const message = error !== null && typeof error === 'object' && 'message' in error
        ? (error as { message?: unknown }).message
        : undefined
      runCounter.errors.push(`agent/error:${String(message ?? error ?? 'unknown').slice(0, 200)}`)
    },
    prepare: async (handle) => {
      // A linked worktree's index/objects/refs live in the repository's shared
      // Git directory, which is outside the Worker's workspace root (the
      // worktree). The host only grants that directory to Sessions of
      // `dsh-experimental-worktree`; a plugin-owned worktree must register it
      // itself or `git add`/`commit` is denied by the sandbox. Review Runs are
      // read-only and never get the grant. Failure only logs: the Run's
      // semantics stay the Worker's report.
      if (review || triage || !worktreePath) return
      try {
        const common = await proxiedRun(scope, binding)(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: worktreePath })
        const directory = common.code === 0 ? common.stdout.trim() : ''
        if (!directory) {
          log(`run ${runId}: git common dir not resolved: ${redact(common.stderr.trim()).slice(0, 200)}`)
        } else {
          const sandboxPolicy = ctx.get?.('sandboxPolicy') as SandboxPolicyService | undefined
          if (typeof sandboxPolicy?.registerWritableRoot === 'function') {
            releaseGitDir = sandboxPolicy.registerWritableRoot(handle.agent.session, directory)
          }
        }
      } catch (error) {
        log(`run ${runId}: git common dir grant failed: ${redact(messageOf(error))}`)
      }
    },
    beforeDispose: async () => {
      try { releaseGitDir?.() } catch (error) { log(`run ${runId}: git common dir release failed: ${redact(messageOf(error))}`) }
      releaseGitDir = null
    },
  })
  let outcome: SessionOutcome = await start().done
  // A Session still held by its host Agent (busy) or by another write handle is
  // not a failure of the Run: wait in the queue and retry once the owner
  // releases it, without consuming the retry budget or racing the owner.
  const deferredReason = !outcome.ok && !state.shuttingDown && (
    outcome.phase === 'busy'
    || (outcome.phase === 'create' && isSessionOwnedError(outcome.error))
  ) ? String(outcome.error ?? 'session is in use') : null
  if (deferredReason) {
    state.toolCalls.delete(runId)
    state.reportRefusals.delete(runId)
    if (triage) worktrees.releaseSnapshot(binding.workspaceId, runId)
    const current = latestRun()
    const deferrals = current.deferrals ?? 0
    await repo.runs.put(runId, {
      ...current, status: 'queued', sessionId,
      deferrals: deferrals + 1,
      deferredUntil: new Date(Date.now() + Math.min(SESSION_DEFER_MAX_MS, SESSION_DEFER_MS * 2 ** deferrals)).toISOString(),
      error: redact(deferredReason),
    })
    log(`run ${runId}: session ${sessionId} is in use, deferred: ${redact(deferredReason)}`)
    return 'queued'
  }
  // Only retry a failed open. Once delivery started a retry might duplicate
  // external effects. Never race a live owner of the original Session.
  if (sessionId === previousId && !outcome.ok && outcome.phase === 'create'
    && !state.shuttingDown && !sessionIsHeld(scope, previousId as string)) {
    log(`run ${runId}: could not resume ${previousId}, starting fresh: ${redact(outcome.error)}`)
    sessionId = `session-${randomUUID()}`
    await repo.runs.put(runId, { ...latestRun(), sessionId })
    outcome = await start().done
  }
  state.toolCalls.delete(runId)
  if (!outcome.ok && outcome.aborted) {
    const endedAt = new Date().toISOString()
    const interrupted: Run = {
      ...latestRun(), status: 'interrupted', endedAt, interruptedBy: 'shutdown',
      error: 'host shut down before the worker session started',
    }
    await repo.runs.put(runId, interrupted)
    if (worktreeId) await worktrees.retain(worktreeId, 'retained')
    if (triage) worktrees.releaseSnapshot(binding.workspaceId, runId)
    if (finishRun) await finishRun(runId, interrupted)
    log(`run ${runId}: interrupted (shutdown before start)`)
    return 'interrupted'
  }
  if (!outcome.ok && outcome.phase !== undefined && ['create', 'attach', 'prepare'].includes(outcome.phase)) {
    const errorText = redact(String(outcome.error ?? 'worker session start failed'))
    await repo.runs.put(runId, { ...run, status: 'failed', sessionId, error: errorText, endedAt: new Date().toISOString() })
    if (triage) worktrees.releaseSnapshot(binding.workspaceId, runId)
    if (finishRun) await finishRun(runId, { status: 'failed', error: errorText })
    log(`run ${runId}: worker ${outcome.phase} failed: ${errorText}`)
    return 'failed'
  }
  if (!outcome.ok) log(`run ${runId}: deliver/wait failed: ${redact(String(outcome.error ?? 'unknown'))}`)
  const turnEnd = runCounter.turnEnd
  const timedOut = outcome.timedOut === true
  const report = state.reports.get(runId)

  let status: Run['status']
  let error: string | undefined
  const turnKind = turnEnd?.data?.reason?.kind
  if (state.shuttingDown) {
    // Host shutdown is not a business outcome: the Run is interrupted. The
    // cause is recorded so the next start can tell a planned plugin reload
    // (configuration save) from a crash and resume it after verifying that its
    // external actions are settled.
    status = 'interrupted'
    error = 'host shut down while the run was active'
  } else if (timedOut) status = 'cancelled'
  else if (turnKind === 'error' || turnKind === 'blocked') status = 'failed'
  else if (turnKind === 'aborted') status = 'cancelled'
  else if (report) {
    // A needs_human report still closes the Run with no verified success:
    // Run.status stays in its own vocabulary (unverified) and the report drives
    // the Ticket's needs_human state.
    status = report.status === 'succeeded' ? 'succeeded'
      : report.status === 'failed' ? 'failed'
        : 'unverified'
    if (report.status === 'succeeded' && turnKind !== 'completed') {
      // A report without a clean turn end is not verified success (AT-12).
      status = 'unverified'
      error = `turn ended without completion (${turnKind ?? 'unknown'})`
    }
    if (review && report.status === 'succeeded' && run.reviewedHead && ticket.headSha && run.reviewedHead !== ticket.headSha) {
      status = 'unverified'
      error = 'reviewed commit is no longer the PR head'
    }
  } else if (turnKind === 'disposed') {
    status = 'interrupted'
    error = 'worker session was disposed before reporting'
  } else {
    status = 'unverified'
    error = state.reportRefusals.get(runId) ?? (turnEnd ? 'no report tool call' : 'turn did not end')
  }
  if (status === 'succeeded' && report && (run.purpose ?? 'work') === 'work') {
    // A work Run's deliverable is a PR/MR on its branch: claiming success
    // without one would park the Ticket silently at "waiting for PR review". The
    // PR may have been created with the plugin tool or with the platform CLI, so
    // attribution is by branch, never by CallIntent.
    const closedTicket = ticket && (ticket.state === 'closed' || (ticket.objectType === 'pr' && (ticket.externalState === 'merged' || ticket.externalState === 'closed')))
    if (binding && run.branch && !closedTicket) {
      const check = await verifyWorkPr(scope, binding, run)
      if (check) {
        status = 'unverified'
        error = check
      }
    }
  }
  if (status === 'failed' && turnKind === 'error') error = redact(JSON.stringify(turnEnd?.data?.reason?.error ?? {}).slice(0, 300))
  if (status === 'failed' && runCounter.errors.length > 0 && !error) error = runCounter.errors[0]
  const evidence = { toolCalls: runCounter.calls, turnEnd: turnKind ?? 'none', errors: runCounter.errors.length || undefined }
  const endedAt = new Date().toISOString()
  const finalRun: Run = {
    ...latestRun(), status, endedAt, report, evidence,
    ...(error ? { error } : {}),
  }
  delete finalRun.deferrals
  delete finalRun.deferredUntil
  if (status === 'interrupted' && state.shuttingDown) finalRun.interruptedBy = 'shutdown'
  else delete finalRun.interruptedBy
  await repo.runs.put(runId, finalRun)
  if (worktreeId) await worktrees.retain(worktreeId, 'retained')
  if (triage) worktrees.releaseSnapshot(binding.workspaceId, runId)

  // An external PR's review result must be visible on the PR itself, not only
  // in the private Run report: always post the conclusion comment (passed,
  // findings, or waiting) unless the Run was interrupted.
  if (review && report && status !== 'interrupted') {
    await commentReviewConclusion(scope, { binding, ticket, run: finalRun, report })
  }
  if (triage && report && status !== 'interrupted') {
    const receipt = await commentTriageConclusion(scope, { binding, ticket, run: finalRun, report })
    const latest = repo.tickets.get(ticket.ticketId) ?? ticket
    const verdict = report.status === 'succeeded' ? 'actionable'
      : report.status === 'waiting' ? 'needs-info'
        : report.status === 'failed' ? 'not-actionable'
          : report.status === 'needs_human' ? 'needs-human' : 'unknown'
    await repo.tickets.put(ticket.ticketId, {
      ...latest,
      triage: {
        at: endedAt,
        ...(report.summary ? { summary: String(report.summary) } : {}),
        verdict,
        ...(receipt?.commentId !== undefined && receipt?.commentId !== null ? { commentId: receipt.commentId } : {}),
        ...(receipt?.url ? { url: receipt.url } : {}),
      },
      updatedAt: new Date().toISOString(),
    })
  }

  if (status === 'unverified' && error && /^(no PR was created|could not verify PR)/.test(error)) {
    await markNeedsHuman(scope, binding, ticket, error)
  }
  if (finishRun) {
    await finishRun(runId, finalRun)
  }
  log(`run ${runId}: ${status}${report ? '' : ' (no report)'}${error && status === 'unverified' ? ` (${error})` : ''}`)
  state.reportRefusals.delete(runId)
  return status
}
