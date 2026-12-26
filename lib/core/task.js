// One-off tasks started from an IM conversation: a task is a Run with
// purpose `task` in the target workspace (never a platform Ticket), whose
// result is delivered back to the conversation that asked for it as an
// internal task-result message.
import { shortHash } from '../util/ids.js'

/** Prefix of a task Run's branch (`task/<8 hex>`), one per task Run. */
export const TASK_BRANCH_PREFIX = 'task'
const TASK_BRANCH_RE = /^task\/[0-9a-f]{8}$/

/** Branch of a task Run (one Task, one fresh branch). */
export function taskBranchFor(runId) {
  return `${TASK_BRANCH_PREFIX}/${shortHash(runId, 8)}`
}

/** Whether a branch is a plugin task Run's branch. */
export function isTaskBranch(branch) {
  return TASK_BRANCH_RE.test(String(branch ?? ''))
}

/** Synthetic Ticket id of a task Run: there is no platform Ticket. */
export function taskTicketId(runId) {
  return `task:${runId}`
}

/** The synthetic Ticket a task Run carries so the Worker prompt can cite it. */
export function taskTicketFor(run, binding, task = null) {
  const now = new Date().toISOString()
  const instruction = String(task?.instruction ?? '')
  return {
    ticketId: run.ticketId,
    workspaceId: run.workspaceId,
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

/**
 * Resolve the workspace binding a task may target. Only an enabled workspace
 * configured by the operator is a valid target: this is the enforced gate
 * (not only a prompt instruction) on which repositories a task can change.
 * `repository` is required and matches the binding's project repository
 * (case-insensitive `owner/repo`).
 */
export function resolveTaskTarget(bindings, repository) {
  const wanted = String(repository ?? '').trim().toLowerCase()
  if (wanted === '') return null
  return (bindings ?? []).find(binding => binding?.enabled !== false
    && String(binding?.project?.repository ?? '').toLowerCase() === wanted) ?? null
}

/** First line of a task instruction, for a Session title summary. */
export function taskSummary(instruction) {
  return String(instruction ?? '').split('\n').find(line => line.trim() !== '')?.trim() ?? ''
}

/**
 * The internal message that tells the originating IM conversation a task
 * finished. It is delivered as a new message of that conversation's
 * long-lived Session: the IM Session writes the user-facing reply from this
 * structured result (the plugin never replies for it, so the user gets one
 * answer in the conversation's own voice).
 */
export function taskReportText({ run, repository }) {
  const report = run.report
  const lines = []
  lines.push('[SuperAgent] A one-off task you started has finished.')
  lines.push('This is an internal task-result message, not a new user request: tell the user what happened with `superagent_reply(replyTargetRef=..., text=...)` in your own words, then end your turn. Include the outcome, the repository and branch, and any link. If the task failed or was cancelled, say so. Do not start another task unless the user asks.')
  lines.push('')
  lines.push('## Task result')
  lines.push(`- taskId: ${run.taskId ?? ''}`)
  lines.push(`- status: ${run.status}`)
  lines.push(`- repository: ${repository ?? ''}`)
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
