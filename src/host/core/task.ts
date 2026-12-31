// One-off tasks started from an IM conversation: a task is a Run with
// purpose `task` in the conversation's own workspace (never a platform
// Ticket), whose result is delivered back to the conversation that asked for
// it as an internal task-result message. A task is not limited by project or
// git repository: it runs in the workspace that started it and may do
// anything (any repository, lookup or operations job).
import { shortHash } from '../util/ids.ts'
import type { Run, RunReport } from './records.ts'

/** Prefix of a task Run's branch (`task/<8 hex>`), one per task Run. */
export const TASK_BRANCH_PREFIX = 'task'
const TASK_BRANCH_RE = /^task\/[0-9a-f]{8}$/

/** Branch of a task Run (one Task, one fresh branch). */
export function taskBranchFor(runId: string): string {
  return `${TASK_BRANCH_PREFIX}/${shortHash(runId, 8)}`
}

/** Whether a branch is a plugin task Run's branch. */
export function isTaskBranch(branch: string | null | undefined): boolean {
  return TASK_BRANCH_RE.test(String(branch ?? ''))
}

/** Synthetic Ticket id of a task Run: there is no platform Ticket. */
export function taskTicketId(runId: string): string {
  return `task:${runId}`
}

/**
 * The fields a task Run must carry to build its synthetic Ticket. Kept
 * structural rather than `Run` so a caller can build one from a Run record
 * before all of its fields are known.
 */
export interface TaskRunRef {
  runId: string
  ticketId: string
  taskId?: string
  branch?: string
}

/** The workspace a task Ticket reports for; only the repository is read. */
export interface TaskBindingRef {
  project?: { repository?: string }
}

/** The task fields the synthetic Ticket and the result message read. */
export interface TaskRef {
  taskId?: string
  instruction?: string
  repository?: string
}

/**
 * The synthetic Ticket a task Run carries so the Worker prompt can cite it.
 *
 * It is a PR-shaped Ticket with number `0` (there is no platform object), and
 * its repository is the workspace's unless the task only gave a hint.
 */
export function taskTicketFor(run: TaskRunRef, binding: TaskBindingRef | null, task: TaskRef | null = null): {
  ticketId: string
  workspaceId: string | undefined
  objectType: 'pr'
  number: number
  repository: string
  state: string
  title: string
  body: string
  labels: string[]
  links: unknown[]
  source: { kind: 'task', runId: string }
  taskId?: string
  branch?: string
  createdAt: string
  updatedAt: string
} {
  const now = new Date().toISOString()
  const instruction = String(task?.instruction ?? '')
  return {
    ticketId: run.ticketId,
    workspaceId: (run as { workspaceId?: string }).workspaceId,
    objectType: 'pr',
    number: 0,
    repository: binding?.project?.repository ?? task?.repository ?? '',
    state: 'tracking',
    title: instruction.split('\n')[0].slice(0, 120) || `Task ${run.taskId ?? ''}`,
    body: instruction,
    labels: [],
    links: [],
    source: { kind: 'task', runId: run.runId },
    ...(run.taskId ? { taskId: run.taskId } : {}),
    branch: run.branch,
    createdAt: now,
    updatedAt: now,
  }
}

/** First line of a task instruction, for a Session title summary. */
export function taskSummary(instruction: string | null | undefined): string {
  return String(instruction ?? '').split('\n').find(line => line.trim() !== '')?.trim() ?? ''
}

/** The Run fields the task result message reads. */
export interface TaskRunResultRef {
  taskId?: string
  status: string
  branch?: string
  error?: string
  report?: RunReport
}

/**
 * The internal message that tells the originating IM conversation a task
 * finished. It is delivered as a new message of that conversation's
 * long-lived Session: the IM Session writes the user-facing reply from this
 * structured result (the plugin never replies for it, so the user gets one
 * answer in the conversation's own voice).
 */
export function taskReportText({ run, repository }: { run: TaskRunResultRef, repository: string }): string {
  const report = run.report
  const lines: string[] = []
  lines.push('[SuperAgent] A one-off task you started has finished.')
  lines.push('This is an internal task-result message, not a new user request: tell the user what happened with `superagent_reply(replyTargetRef=..., text=...)` in your own words, then end your turn. Include the outcome, any target repository the task named, the branch and any link. If the task failed or was cancelled, say so. Do not start another task unless the user asks.')
  lines.push('')
  lines.push('## Task result')
  lines.push(`- taskId: ${run.taskId ?? ''}`)
  lines.push(`- status: ${run.status}`)
  if (repository) lines.push(`- repository: ${repository}`)
  if (run.branch) lines.push(`- branch: ${run.branch}`)
  if (run.error) lines.push(`- error: ${run.error}`)
  if (report) {
    lines.push(`- report status: ${report.status ?? ''}`)
    lines.push(`- summary: ${report.summary ?? ''}`)
    if (Array.isArray(report.changes) && report.changes.length > 0) {
      lines.push('- changes:')
      for (const change of report.changes) lines.push(`  - ${change}`)
    }
    if (Array.isArray(report.links) && report.links.length > 0) {
      lines.push('- links:')
      for (const link of report.links) lines.push(`  - ${link}`)
    }
    if (report.checks) lines.push(`- checks: ${report.checks}`)
    if (report.unverified) lines.push(`- unverified: ${report.unverified}`)
    if (report.next) lines.push(`- next: ${report.next}`)
  } else {
    lines.push('- report: the task ended without a report')
  }
  lines.push('')
  return lines.join('\n')
}

/** A task Run, for callers that hold the full record. */
export type TaskRun = Run
