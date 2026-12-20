import test from 'node:test'
import assert from 'node:assert/strict'
import { buildWorkerPrompt, buildMainPrompt } from '../lib/core/worker-prompt.js'

const binding = { project: { repository: 'o/r' }, policy: { baseBranch: 'main' } }

test('worker prompt carries event, ticket, branch, worktree, prior results and tool rules', () => {
  const prompt = buildWorkerPrompt({
    ticket: { ticketId: 'w1|o/r|pr|1', objectType: 'pr', number: 1, state: 'tracking', title: 'Fix', body: 'PR body' },
    linkedTickets: [{ ticketId: 'w1|o/r|issue|2', objectType: 'issue', number: 2, state: 'waiting_external', title: 'Bug' }],
    event: { kind: 'pr_review_submitted', actor: 'bob', version: 'v2', body: 'please add tests' },
    run: { runId: 'run-1' },
    priorRuns: [{ runId: 'run-0', status: 'succeeded', report: { summary: 'opened PR' } }],
    binding,
    worktreePath: '/tmp/repo/.worktrees/issue-1',
    branch: 'agent/issue-1',
    tools: { canCreatePr: true },
  })
  assert.match(prompt, /Current event/)
  assert.match(prompt, /pr_review_submitted/)
  assert.match(prompt, /please add tests/)
  assert.match(prompt, /Linked tickets/)
  assert.match(prompt, /w1\|o\/r\|issue\|2/)
  assert.match(prompt, /Prior runs/)
  assert.match(prompt, /opened PR/)
  assert.match(prompt, /superagent_report/)
  assert.match(prompt, /superagent_create_pr/)
  assert.match(prompt, /superagent_push/)
  assert.match(prompt, /gh pr create/)
  assert.doesNotMatch(prompt, /never open PRs/)
  assert.doesNotMatch(prompt, /Do not use `git push` or `gh pr create`/)
  assert.match(prompt, /\/tmp\/repo\/\.worktrees\/issue-1/)
})

test('main prompt includes the IM header and the reply tool instruction', () => {
  const p = buildMainPrompt({
    platform: 'dingtalk', conversation: { type: 'dm', id: 'cid' },
    sender: { platformUserId: 'u1', displayName: 'Alice' }, text: 'hi', ref: 'dingtalk|bot|frame-1',
  })
  assert.match(p, /^\[IM dingtalk dm cid from u1 \(Alice\)\]/)
  assert.match(p, /superagent_reply\(replyTargetRef="dingtalk\|bot\|frame-1"/)
  assert.match(p, /cannot start development/)
})
