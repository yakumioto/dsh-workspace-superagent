// One-off IM tasks: the Run that executes one, its cancellation, and the result delivered
// back to the conversation that started it.
import { taskBranchFor, taskReportText, taskTicketId } from './task.ts'
import { newId } from '../util/ids.ts'
import type { CallIntent, InboundMessage, Run, Task } from './records.ts'
import type { AssemblyApi } from './assembly.ts'

/** What the assembly root hands this module. */
export interface TasksDeps {
  log: (message: string) => void
  repo: TaskStore
  api: Pick<AssemblyApi, 'dispatchInbound'>
}

/**
 * The storage this module reads and writes: the Runs, Tasks and inbound
 * messages a one-off task needs.
 */
export interface TaskStore {
  runs: {
    get(key: string): Run | undefined
    put(key: string, value: Run): Promise<void>
  }
  tasks: {
    get(key: string): Task | undefined
    put(key: string, value: Task): Promise<void>
  }
  inbound: {
    get(key: string): InboundMessage | undefined
    put(key: string, value: InboundMessage): Promise<void>
  }
  tickets: {
    get(key: string): { ticketId: string } | undefined
    put(key: string, value: unknown): Promise<void>
  }
  runsOfWorkspace(workspaceId: string): Run[]
  runOf(runId: string): Run | undefined
  taskOf(taskId: string): Task | undefined
  allTasks(): Task[]
  bindingOf(workspaceId: string): { enabled?: boolean } | undefined
  ticketsOfWorkspace(workspaceId: string): { ticketId: string, objectType: string, branch?: string }[]
}

/** The task verbs the service exposes to the pump, the tools and startup. */
export interface Tasks {
  activeTaskRuns(workspaceId: string): Run[]
  deliverFinishedTasks(): Promise<void>
  deliverTaskResult(task: Task, run: Run): Promise<void>
  reportTaskRunEnd(runId: string): Promise<void>
  resumeTasksAfterShutdown(): Promise<void>
  waitForHumanOnUnknownIntent(call: CallIntent, reason: string): Promise<void>
}

/** The `expectedExternal` a creation intent records the PR branch on. */
interface CallExpectedRef {
  branch?: string
}

export function createTasks({ log, repo, api }: TasksDeps): Tasks {
  function activeTaskRuns(workspaceId: string): Run[] {
    return repo.runsOfWorkspace(workspaceId)
      .filter(r => r.purpose === 'task' && (r.status === 'queued' || r.status === 'running'))
  }

  /**
   * A task Run ended: deliver its result to the IM conversation that started
   * it as a new internal message of that conversation's long-lived Session.
   * The IM Session then writes the user-facing reply in its own words. A
   * planned plugin stop is not reported: the next start resumes the task.
   */
  async function reportTaskRunEnd(runId: string): Promise<void> {
    const run = repo.runOf(runId)
    if (!run || run.purpose !== 'task' || !run.taskId) return
    if (run.status === 'queued' || run.status === 'running') return
    if (run.status === 'interrupted' && run.interruptedBy === 'shutdown') return
    const task = repo.taskOf(run.taskId)
    if (!task) return
    if (task.resultInboundKey && repo.inbound.get(task.resultInboundKey)) return
    await deliverTaskResult(task, run)
  }

  async function deliverTaskResult(task: Task, run: Run): Promise<void> {
    const latest = repo.taskOf(task.taskId) ?? task
    const key = `task-result|${task.taskId}`
    if (latest.resultInboundKey && repo.inbound.get(key)) return
    const now = new Date().toISOString()
    const cancelled = run.status === 'cancelled' && latest.cancelRequestedAt
    const effectiveRun: Run = cancelled && !run.error
      ? { ...run, error: `cancelled by the operator (${latest.cancelRequestedAt})` }
      : run
    const record: InboundMessage = {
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
  async function deliverFinishedTasks(): Promise<void> {
    for (const task of repo.allTasks()) {
      if (task.resultInboundKey && repo.inbound.get(task.resultInboundKey)) continue
      const run = repo.runOf(task.runId ?? '')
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
  async function resumeTasksAfterShutdown(): Promise<void> {
    for (const task of repo.allTasks()) {
      if (task.resultInboundKey && repo.inbound.get(task.resultInboundKey)) continue
      const run = repo.runOf(task.runId ?? '')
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

  async function waitForHumanOnUnknownIntent(call: CallIntent, reason: string): Promise<void> {
    const run = repo.runOf(call.runId)
    if (!run) return
    const ticket = repo.tickets.get(run.ticketId)
    if (!ticket) return
    // Only the ticket that would have received the side effect needs a human:
    // for a PR creation that is either the Issue ticket or an existing PR
    // ticket on the same branch.
    const branch = (call.expectedExternal as CallExpectedRef | undefined)?.branch
    for (const t of repo.ticketsOfWorkspace(run.workspaceId)) {
      if (t.ticketId === ticket.ticketId || (branch && t.objectType === 'pr' && t.branch === branch)) {
        await repo.tickets.put(t.ticketId, { ...t, state: 'needs_human', waitReason: reason, updatedAt: new Date().toISOString() })
      }
    }
  }

  return { activeTaskRuns, deliverFinishedTasks, deliverTaskResult, reportTaskRunEnd, resumeTasksAfterShutdown, waitForHumanOnUnknownIntent }
}
