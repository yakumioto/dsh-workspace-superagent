// @ts-nocheck
// One-off IM tasks: the Run that executes one, its cancellation, and the result delivered
// back to the conversation that started it.
import { taskBranchFor, taskReportText, taskTicketId } from './task.ts'
import { newId } from '../util/ids.ts'

/** What the assembly root hands this module. */
export interface TasksDeps {
  log: any
  repo: any
  api: any
}

export function createTasks({ log, repo, api }: TasksDeps) {
  function activeTaskRuns(workspaceId) {
    return repo.runsOfWorkspace(workspaceId)
      .filter(r => r.purpose === 'task' && (r.status === 'queued' || r.status === 'running'))
  }

  /**
   * A task Run ended: deliver its result to the IM conversation that started
   * it as a new internal message of that conversation's long-lived Session.
   * The IM Session then writes the user-facing reply in its own words. A
   * planned plugin stop is not reported: the next start resumes the task.
   */
  async function reportTaskRunEnd(runId) {
    const run = repo.runOf(runId)
    if (!run || run.purpose !== 'task' || !run.taskId) return
    if (run.status === 'queued' || run.status === 'running') return
    if (run.status === 'interrupted' && run.interruptedBy === 'shutdown') return
    const task = repo.taskOf(run.taskId)
    if (!task) return
    if (task.resultInboundKey && repo.inbound.get(task.resultInboundKey)) return
    await deliverTaskResult(task, run)
  }

  async function deliverTaskResult(task, run) {
    const latest = repo.taskOf(task.taskId) ?? task
    const key = `task-result|${task.taskId}`
    if (latest.resultInboundKey && repo.inbound.get(key)) return
    const now = new Date().toISOString()
    const cancelled = run.status === 'cancelled' && latest.cancelRequestedAt
    const effectiveRun = cancelled && !run.error
      ? { ...run, error: `cancelled by the operator (${latest.cancelRequestedAt})` }
      : run
    const record = {
      key, platform: task.platform, botId: task.botId, workspaceId: task.sourceWorkspaceId,
      conversationId: task.conversationId,
      ...(task.conversationType ? { conversationType: task.conversationType } : {}),
      senderId: 'superagent', senderDisplayName: 'SuperAgent',
      text: taskReportText({ run: effectiveRun, repository: task.repository }),
      replyTarget: task.replyTarget, receivedAt: now, state: 'pending', synthetic: true,
    }
    // Claim first, then create the inbound message (fixed key, so a second
    // caller or a crash between the two writes cannot create a second
    // message): the startup scan delivers a claimed task whose message is
    // missing, and the normal inbound retry path delivers a pending one.
    await repo.tasks.put(task.taskId, {
      ...latest, resultInboundKey: key, resultDeliveredAt: now, updatedAt: now,
    })
    await repo.inbound.put(key, record)
    log(`task ${task.taskId}: result delivered to ${task.conversationKey}`)
    await api.dispatchInbound(record)
  }

  /**
   * Deliver the results of tasks whose Run already ended without a delivered
   * result (for example a Run interrupted by a crash before the process
   * could report it). Runs during startup after the adapters are available.
   */
  async function deliverFinishedTasks() {
    for (const task of repo.allTasks()) {
      if (task.resultInboundKey && repo.inbound.get(task.resultInboundKey)) continue
      const run = repo.runOf(task.runId)
      if (!run || run.status === 'queued' || run.status === 'running') continue
      if (run.status === 'interrupted' && run.interruptedBy === 'shutdown' && (task.attempts ?? 0) < 1) continue
      await deliverTaskResult(task, run)
    }
  }

  /**
   * After a planned plugin stop, a task Run interrupted by it resumes as a new
   * Run of the same task (same branch, one retry) so the user still gets the
   * result; a task whose retry is spent reports its interruption instead.
   */
  async function resumeTasksAfterShutdown() {
    for (const task of repo.allTasks()) {
      if (task.resultInboundKey && repo.inbound.get(task.resultInboundKey)) continue
      const run = repo.runOf(task.runId)
      if (!run || run.purpose !== 'task' || run.status !== 'interrupted' || run.interruptedBy !== 'shutdown') continue
      const attempts = task.attempts ?? 0
      const target = repo.bindingOf(task.workspaceId)
      // No further retry (or the task's workspace is gone): the startup scan
      // after the adapters are up reports the interrupted Run instead.
      if (attempts >= 1 || !target || target.enabled === false) continue
      const runId = newId('run')
      const now = new Date().toISOString()
      await repo.runs.put(runId, {
        runId, workspaceId: task.workspaceId, ticketId: taskTicketId(runId),
        triggerEventIds: [], sessionId: '', branch: taskBranchFor(task.taskId),
        purpose: 'task', taskId: task.taskId, status: 'queued', startedAt: now,
      })
      await repo.tasks.put(task.taskId, { ...task, runId, attempts: attempts + 1, updatedAt: now })
      log(`task ${task.taskId}: resumed as ${runId} after a planned plugin stop`)
    }
  }

  async function waitForHumanOnUnknownIntent(call, reason) {
    const run = repo.runOf(call.runId)
    if (!run) return
    const ticket = repo.tickets.get(run.ticketId)
    if (!ticket) return
    // Only the ticket that would have received the side effect needs a human:
    // for a PR creation that is either the Issue ticket or an existing PR
    // ticket on the same branch.
    const branch = call.expectedExternal?.branch
    for (const t of repo.ticketsOfWorkspace(run.workspaceId)) {
      if (t.ticketId === ticket.ticketId || (branch && t.objectType === 'pr' && t.branch === branch)) {
        await repo.tickets.put(t.ticketId, { ...t, state: 'needs_human', waitReason: reason, updatedAt: new Date().toISOString() })
      }
    }
  }

  return { activeTaskRuns, deliverFinishedTasks, deliverTaskResult, reportTaskRunEnd, resumeTasksAfterShutdown, waitForHumanOnUnknownIntent }
}
