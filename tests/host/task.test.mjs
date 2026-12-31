import test from 'node:test'
import assert from 'node:assert/strict'
import {
  taskBranchFor, taskTicketId, taskTicketFor, taskReportText, taskSummary,
  isTaskBranch, TASK_BRANCH_PREFIX,
} from '../../src/host/core/task.ts'

const binding = (overrides = {}) => ({
  workspaceId: 'w1', workspacePath: '/tmp/w1', enabled: true, createdAt: 't',
  project: { forge: 'github', host: 'github.com', repository: 'o/r' },
  policy: { baseBranch: 'main', maxConcurrency: 2 },
  ...overrides,
})

test('a task Run gets its own branch and synthetic ticket id', () => {
  assert.equal(taskTicketId('task-1'), 'task:task-1')
  const branch = taskBranchFor('task-1')
  assert.ok(branch.startsWith(`${TASK_BRANCH_PREFIX}/`))
  assert.equal(isTaskBranch(branch), true)
  assert.equal(isTaskBranch('task/not-hex'), false)
  assert.equal(isTaskBranch('agent/issue-1'), false)
})

test('a task is not tied to a configured workspace repository: any hint is just a hint', () => {
  const task = {
    taskId: 'task-1', repository: 'awesome-dsh-plugin/awesome-dsh-plugin',
    instruction: 'Remove the stale entry and open a PR.',
  }
  // The synthetic ticket lives in the workspace the task Run belongs to; the
  // task's own target repository is an optional hint on the Task record.
  const ticket = taskTicketFor(
    { runId: 'run-1', ticketId: 'task:run-1', taskId: 'task-1', branch: 'task/abcdef12' },
    binding(), task,
  )
  assert.equal(ticket.repository, 'o/r')
  assert.equal(ticket.taskId, 'task-1')
  // Without a binding the hint is used, and without either it is empty.
  assert.equal(taskTicketFor(
    { runId: 'run-1', ticketId: 'task:run-1', taskId: 'task-1', branch: 'task/abcdef12' },
    null, task,
  ).repository, 'awesome-dsh-plugin/awesome-dsh-plugin')
})

test('the synthetic task ticket carries the instruction as its body', () => {
  const run = {
    runId: 'run-1', ticketId: 'task:task-1', taskId: 'task-1', branch: 'task/abcdef12',
  }
  const task = { taskId: 'task-1', instruction: 'Remove the stale note from the market entry\nand open a PR.' }
  const ticket = taskTicketFor(run, binding(), task)
  assert.equal(ticket.ticketId, 'task:task-1')
  assert.equal(ticket.repository, 'o/r')
  assert.equal(ticket.source.kind, 'task')
  assert.match(ticket.title, /Remove the stale note/)
  assert.match(ticket.body, /open a PR/)
  assert.equal(ticket.branch, run.branch)
  assert.equal(taskSummary(task.instruction), 'Remove the stale note from the market entry')
})

test('a task result message reports the outcome, repository, branch and links for the IM Session', () => {
  const run = {
    taskId: 'task-1', status: 'succeeded', branch: 'task/abcdef12',
    report: {
      status: 'succeeded', summary: 'Removed the stale note and opened a PR',
      changes: ['data/plugins/a__b.yml'], links: ['https://example.test/pr/7'], checks: 'yaml lint ok',
      unverified: 'not rendered yet', next: 'human review',
    },
  }
  const text = taskReportText({ run, repository: 'awesome/plugins' })
  assert.match(text, /one-off task you started has finished/)
  assert.match(text, /superagent_reply/)
  assert.match(text, /task-1/)
  assert.match(text, /succeeded/)
  assert.match(text, /awesome\/plugins/)
  assert.match(text, /task\/abcdef12/)
  assert.match(text, /Removed the stale note/)
  assert.match(text, /data\/plugins\/a__b\.yml/)
  assert.match(text, /https:\/\/example\.test\/pr\/7/)
  assert.match(text, /yaml lint ok/)
  assert.match(text, /not rendered yet/)
  assert.match(text, /human review/)

  const cancelled = taskReportText({ run: { taskId: 'task-2', status: 'cancelled', error: 'cancelled by the operator' }, repository: 'o/r' })
  assert.match(cancelled, /cancelled by the operator/)
  assert.match(cancelled, /ended without a report|report: the task ended without a report/i)
})

test('a task report names the optional target repository only when the task gave one', () => {
  const run = { taskId: 'task-1', status: 'succeeded' }
  const withHint = taskReportText({ run, repository: 'awesome-dsh-plugin/awesome-dsh-plugin' })
  assert.match(withHint, /awesome-dsh-plugin\/awesome-dsh-plugin/)
  const without = taskReportText({ run, repository: '' })
  assert.doesNotMatch(without, /^- repository:/m)
})
