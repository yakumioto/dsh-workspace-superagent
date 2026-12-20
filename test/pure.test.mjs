import test from 'node:test'
import assert from 'node:assert/strict'
import { evaluateAdmission, stateAfterEvent, isNewerVersion, afterRunEnd } from '../lib/core/ticket-logic.js'
import { guardDecision } from '../lib/tools/guards.js'
import { normalizeDingtalkFrame } from '../lib/im/dingtalk.js'
import { isAllowedSender } from '../lib/im/types.js'
import { redact } from '../lib/util/redact.js'

const policy = { triggerLabels: ['ready-for-agent'], allowedIdentities: [], maxConcurrency: 2, retryLimit: 3 }
const issueTicket = { ticketId: 't1', objectType: 'issue', number: 42, repository: 'o/r', state: 'pending', labels: [] }
const labelEvent = { kind: 'issue_labeled', objectType: 'issue', number: 42, repository: 'o/r', labels: ['ready-for-agent'], version: 'v2' }

test('admission needs the trigger label', () => {
  const noLabel = { ...labelEvent, labels: [] }
  assert.equal(evaluateAdmission({ ticket: issueTicket, event: noLabel, policy }).admit, false)
  assert.equal(evaluateAdmission({ ticket: issueTicket, event: labelEvent, policy }).admit, true)
})

test('a label event on an issue already waiting_external does not start a second run', () => {
  assert.equal(evaluateAdmission({ ticket: { ...issueTicket, state: 'waiting_external' }, event: labelEvent, policy }).reason, 'ticket-not-pending')
  assert.equal(evaluateAdmission({ ticket: { ...issueTicket, state: 'tracking' }, event: labelEvent, policy }).admit, true)
  assert.equal(evaluateAdmission({ ticket: { ...issueTicket, state: 'closed' }, event: { ...labelEvent, kind: 'issue_reopened' }, policy }).admit, true)
})

test('admission rejects an active run, branch lock and needs_human; concurrency queues instead of denying', () => {
  assert.equal(evaluateAdmission({ ticket: issueTicket, event: labelEvent, policy, activeRun: { runId: 'r' } }).reason, 'ticket-busy')
  assert.equal(evaluateAdmission({ ticket: issueTicket, event: labelEvent, policy, branchBusy: true }).reason, 'branch-busy')
  const queued = evaluateAdmission({ ticket: issueTicket, event: labelEvent, policy, activeCount: 2 })
  assert.equal(queued.admit, true)
  assert.equal(queued.reason, 'queued')
  assert.equal(evaluateAdmission({ ticket: { ...issueTicket, state: 'needs_human' }, event: labelEvent, policy }).reason, 'needs-human')
})

test('admission counts failures against retryLimit', () => {
  assert.equal(evaluateAdmission({ ticket: issueTicket, event: labelEvent, policy, failedCount: 3 }).reason, 'retry-limit')
  assert.equal(evaluateAdmission({ ticket: issueTicket, event: labelEvent, policy, failedCount: 2 }).admit, true)
})

test('external PR admits a read-only review attempt only on open/synchronize/reopen, never on review events', () => {
  const prTicket = { ticketId: 'p1', objectType: 'pr', number: 5, repository: 'o/r', state: 'tracking', source: { kind: 'external' } }
  const review = { kind: 'pr_review_submitted', objectType: 'pr', number: 5, repository: 'o/r', actor: 'bob' }
  assert.equal(evaluateAdmission({ ticket: prTicket, event: review, policy }).reason, 'external-pr')
  const opened = { kind: 'pr_opened', objectType: 'pr', number: 5, repository: 'o/r', actor: 'bob', headRef: 'feature/x' }
  assert.equal(evaluateAdmission({ ticket: prTicket, event: opened, policy }).admit, true)
  assert.equal(evaluateAdmission({ ticket: prTicket, event: opened, policy: { ...policy, reviewExternalPr: false } }).admit, false)
  const internal = { ...prTicket, source: { kind: 'run', runId: 'r1' } }
  assert.equal(evaluateAdmission({ ticket: internal, event: review, policy }).admit, true)
  assert.equal(evaluateAdmission({ ticket: internal, event: opened, policy }).admit, false)
})

test('PR own comment does not self-trigger', () => {
  const internal = { ticketId: 'p1', objectType: 'pr', number: 5, repository: 'o/r', state: 'tracking', source: { kind: 'run', runId: 'r1' } }
  const ev = { kind: 'pr_comment', objectType: 'pr', number: 5, repository: 'o/r', actor: 'bot', commentId: 77 }
  assert.equal(evaluateAdmission({ ticket: internal, event: ev, policy, selfLogin: 'bot' }).reason, 'self-event')
  assert.equal(evaluateAdmission({ ticket: internal, event: ev, policy, externalIds: new Set(['comment:77']) }).reason, 'self-event')
})

test('state transitions: issue closed/reopened, PR merged/closed', () => {
  const t = { ...issueTicket }
  assert.equal(stateAfterEvent(t, { kind: 'issue_closed', objectType: 'issue' }).state, 'closed')
  assert.equal(stateAfterEvent({ ...t, state: 'closed' }, { kind: 'issue_reopened', objectType: 'issue' }).state, 'pending')
  const p = { ticketId: 'p1', objectType: 'pr', state: 'waiting_external' }
  assert.equal(stateAfterEvent(p, { kind: 'pr_merged', objectType: 'pr' }).state, 'closed')
  assert.equal(stateAfterEvent(p, { kind: 'pr_merged', objectType: 'pr' }).externalState, 'merged')
  assert.equal(stateAfterEvent(p, { kind: 'pr_closed', objectType: 'pr' }).externalState, 'closed')
})

test('old event version never overwrites newer state (same version does not raise state)', () => {
  assert.equal(isNewerVersion('2026-01-02', '2026-01-01'), true)
  assert.equal(isNewerVersion('2026-01-01', '2026-01-02'), false)
  assert.equal(isNewerVersion('2026-01-01', '2026-01-01'), false)
  assert.equal(isNewerVersion(undefined, 'x'), false)
})

test('worker guard denies merge, push, rebase and forge merges; gh pr create and non-git commands pass', () => {
  assert.equal(guardDecision('bash', { command: 'git merge main' }, 'worker').kind, 'deny')
  assert.equal(guardDecision('bash', { command: 'git push --force origin agent/x' }, 'worker').kind, 'deny')
  assert.equal(guardDecision('bash', { command: 'git push origin agent/issue-42' }, 'worker').kind, 'deny')
  assert.equal(guardDecision('bash', { command: 'git rebase main' }, 'worker').kind, 'deny')
  assert.equal(guardDecision('bash', { command: 'gh pr merge 8 --squash' }, 'worker').kind, 'deny')
  assert.equal(guardDecision('bash', { command: 'glab mr merge 8' }, 'worker').kind, 'deny')
  assert.equal(guardDecision('bash', { command: 'tea pulls merge 8' }, 'worker').kind, 'deny')
  assert.equal(guardDecision('bash', { command: 'curl -X PUT https://api.github.com/repos/o/r/pulls/8/merge' }, 'worker').kind, 'deny')
  // A Worker may open its PR with the platform CLI; provenance falls back to
  // the Run branch instead of requiring a superagent_create_pr CallIntent.
  assert.equal(guardDecision('bash', { command: 'gh pr create --title x' }, 'worker'), null)
  assert.equal(guardDecision('bash', { command: 'gh pr create --title x --body y' }, 'worker'), null)
  assert.equal(guardDecision('bash', { command: 'glab mr create --title x' }, 'worker'), null)
  assert.equal(guardDecision('bash', { command: 'tea pulls create --title x' }, 'worker'), null)
  assert.equal(guardDecision('bash', { command: 'npm test' }, 'worker'), null)
  assert.equal(guardDecision('bash', { command: 'git merge main' }, 'main'), null)
})

test('dingtalk frame normalization uses frame messageId, senderStaffId and sessionWebhook', () => {
  const msg = normalizeDingtalkFrame({
    headers: { messageId: 'frame-1' },
    data: JSON.stringify({
      msgtype: 'text', text: { content: 'hi' }, msgId: 'biz-1', conversationId: 'cid', conversationType: '1',
      senderStaffId: 'u1', senderNick: 'Nick', robotCode: 'r1',
      sessionWebhook: 'https://hook', sessionWebhookExpiredTime: 123,
    }),
  })
  assert.equal(msg.key, 'frame-1')
  assert.equal(msg.conversation.type, 'dm')
  assert.equal(msg.sender.platformUserId, 'u1')
  assert.equal(msg.replyTarget.expiresAt, 123)
  assert.equal(msg.replyTarget.url, 'https://hook')
})

test('allowed sender: empty allowedUsers rejects everyone; group whitelist applies only to groups', () => {
  const bot = { allowedUsers: ['u1'], allowedGroups: ['g1'] }
  assert.equal(isAllowedSender(bot, { sender: { platformUserId: 'u1' }, conversation: { type: 'dm', id: 'c' } }), true)
  assert.equal(isAllowedSender({ allowedUsers: [] }, { sender: { platformUserId: 'u1' }, conversation: { type: 'dm', id: 'c' } }), false)
  assert.equal(isAllowedSender(bot, { sender: { platformUserId: 'u2' }, conversation: { type: 'dm', id: 'c' } }), false)
  assert.equal(isAllowedSender(bot, { sender: { platformUserId: 'u1' }, conversation: { type: 'group', id: 'g2' } }), false)
  assert.equal(isAllowedSender(bot, { sender: { platformUserId: 'u1' }, conversation: { type: 'group', id: 'g1' } }), true)
})

test('redact masks tokens and secrets', () => {
  assert.equal(/ghp_/.test(redact('token ghp_abcdefghijklmnopqrstuvwxyz123456')), false)
  assert.equal(redact('clientSecret: abcdef123456').includes('abcdef123456'), false)
  assert.match(redact('Bearer someverylongsecret'), /Bearer \*\*\*/)
})
