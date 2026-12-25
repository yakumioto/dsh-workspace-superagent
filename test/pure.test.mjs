import test from 'node:test'
import assert from 'node:assert/strict'
import { evaluateAdmission, stateAfterEvent, afterRunEnd, isNewerVersion } from '../lib/core/ticket-logic.js'
import { normalizeDingtalkFrame } from '../lib/im/dingtalk.js'
import { authorizationTarget, isAuthorizedByGrants } from '../lib/im/types.js'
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

test('an Issue comment admits a new run from waiting_external, processed or needs_human while the Issue is open', () => {
  const comment = {
    kind: 'issue_commented', objectType: 'issue', number: 42, repository: 'o/r',
    actor: 'alice', commentId: 9, labels: ['ready-for-agent'],
  }
  assert.equal(evaluateAdmission({ ticket: { ...issueTicket, state: 'waiting_external' }, event: comment, policy }).admit, true)
  assert.equal(evaluateAdmission({ ticket: { ...issueTicket, state: 'processed', externalState: 'open' }, event: comment, policy }).admit, true)
  assert.equal(evaluateAdmission({ ticket: { ...issueTicket, state: 'closed' }, event: comment, policy }).reason, 'closed')
  assert.equal(evaluateAdmission({ ticket: { ...issueTicket, state: 'waiting_external', externalState: 'closed' }, event: comment, policy }).reason, 'closed-external')
  assert.equal(evaluateAdmission({ ticket: { ...issueTicket, state: 'needs_human' }, event: comment, policy }).admit, true)
  assert.equal(evaluateAdmission({ ticket: { ...issueTicket, state: 'waiting_external' }, event: comment, policy, externalIds: new Set(['comment:9']) }).reason, 'self-event')
  assert.equal(evaluateAdmission({ ticket: { ...issueTicket, state: 'waiting_external' }, event: comment, policy: { ...policy, allowedIdentities: ['bob'] } }).reason, 'actor-not-allowed')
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

test('admission: a closed or merged PR ticket is never admitted again', () => {
  const internal = { ticketId: 'p1', objectType: 'pr', number: 5, repository: 'o/r', state: 'tracking', externalState: 'open', source: { kind: 'run', runId: 'r1' } }
  const comment = { kind: 'pr_comment', objectType: 'pr', number: 5, repository: 'o/r', actor: 'alice' }
  assert.equal(evaluateAdmission({ ticket: { ...internal, state: 'closed' }, event: comment, policy }).reason, 'closed')
  assert.equal(evaluateAdmission({ ticket: { ...internal, externalState: 'merged' }, event: comment, policy }).reason, 'pr-not-open')
  assert.equal(evaluateAdmission({ ticket: { ...internal, externalState: 'closed' }, event: comment, policy }).reason, 'pr-not-open')
})

test('admission: an external PR opened by the bot login still gets a read-only review', () => {
  const external = { ticketId: 'p1', objectType: 'pr', number: 5, repository: 'o/r', state: 'tracking', source: { kind: 'external' } }
  const opened = { kind: 'pr_opened', objectType: 'pr', number: 5, repository: 'o/r', actor: 'bot', headRef: 'fix/x' }
  const decision = evaluateAdmission({ ticket: external, event: opened, policy, selfLogin: 'bot' })
  assert.equal(decision.admit, true)
  // Review triggers are review-only: never a write or follow-up Run.
  assert.equal(evaluateAdmission({ ticket: external, event: { ...opened, kind: 'pr_review_submitted' }, policy, selfLogin: 'bot' }).reason, 'external-pr')
  // An external PR is still review-only: a comment never admits a Run on it;
  // the plugin's own comment (by commentId) is recognised as a self-event echo.
  const echo = { ...opened, kind: 'pr_comment', commentId: 8 }
  assert.equal(evaluateAdmission({ ticket: external, event: echo, policy, externalIds: new Set(['comment:8']) }).reason, 'self-event')
  assert.equal(evaluateAdmission({ ticket: external, event: echo, policy }).reason, 'external-pr')
})

test('admission: an internal PR still suppresses the bot login as its own event', () => {
  const internal = { ticketId: 'p1', objectType: 'pr', number: 5, repository: 'o/r', state: 'tracking', source: { kind: 'run', runId: 'r1' } }
  const comment = { kind: 'pr_comment', objectType: 'pr', number: 5, repository: 'o/r', actor: 'bot', commentId: 77 }
  assert.equal(evaluateAdmission({ ticket: internal, event: comment, policy, selfLogin: 'bot' }).reason, 'self-event')
  assert.equal(evaluateAdmission({ ticket: internal, event: comment, policy, externalIds: new Set(['comment:77']) }).reason, 'self-event')
  const review = { kind: 'pr_review_submitted', objectType: 'pr', number: 5, repository: 'o/r', actor: 'bot' }
  assert.equal(evaluateAdmission({ ticket: internal, event: review, policy, selfLogin: 'bot' }).reason, 'self-event')
  assert.equal(evaluateAdmission({ ticket: internal, event: { ...review, actor: 'alice' }, policy, selfLogin: 'bot' }).admit, true)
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

test('a merged PR is terminal: late snapshots, checks and comments never reopen it', () => {
  const merged = { ticketId: 'p1', objectType: 'pr', state: 'closed', externalState: 'merged' }
  for (const kind of ['pr_synchronized', 'pr_check_completed', 'pr_check_failed', 'pr_comment', 'pr_review_submitted', 'pr_opened']) {
    const next = stateAfterEvent(merged, { kind, objectType: 'pr' })
    assert.equal(next.externalState, 'merged', kind)
    assert.equal(next.state, 'closed', kind)
  }
  const closed = { ticketId: 'p2', objectType: 'pr', state: 'closed', externalState: 'closed' }
  assert.equal(stateAfterEvent(closed, { kind: 'pr_synchronized', objectType: 'pr' }).externalState, 'closed')
  const reopened = stateAfterEvent(closed, { kind: 'pr_reopened', objectType: 'pr' })
  assert.equal(reopened.externalState, 'open')
  assert.equal(reopened.state, 'tracking')
})

test('old event version never overwrites newer state (same version does not raise state)', () => {
  assert.equal(isNewerVersion('2026-01-02', '2026-01-01'), true)
  assert.equal(isNewerVersion('2026-01-01', '2026-01-02'), false)
  assert.equal(isNewerVersion('2026-01-01', '2026-01-01'), false)
  assert.equal(isNewerVersion(undefined, 'x'), false)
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
  assert.equal(msg.conversation.title, undefined)
})

test('authorization: dm authorizes the sender, group authorizes the group; grants match by type and target', () => {
  assert.deepEqual(authorizationTarget({ sender: { platformUserId: 'u1' }, conversation: { type: 'dm', id: 'c' } }), { type: 'user', targetId: 'u1', label: '' })
  assert.deepEqual(authorizationTarget({ sender: { platformUserId: 'u1' }, conversation: { type: 'group', id: 'g1', title: 'T' } }), { type: 'group', targetId: 'g1', label: 'T' })
  const grants = [{ type: 'user', targetId: 'u1' }, { type: 'group', targetId: 'g1' }]
  assert.equal(isAuthorizedByGrants([], { sender: { platformUserId: 'u1' }, conversation: { type: 'dm', id: 'c' } }), false)
  assert.equal(isAuthorizedByGrants(grants, { sender: { platformUserId: 'u1' }, conversation: { type: 'dm', id: 'c' } }), true)
  assert.equal(isAuthorizedByGrants(grants, { sender: { platformUserId: 'u2' }, conversation: { type: 'dm', id: 'c' } }), false)
  assert.equal(isAuthorizedByGrants(grants, { sender: { platformUserId: 'u1' }, conversation: { type: 'group', id: 'g2' } }), false)
  assert.equal(isAuthorizedByGrants(grants, { sender: { platformUserId: 'u1' }, conversation: { type: 'group', id: 'g1' } }), true)
})

test('redact masks tokens and secrets', () => {
  assert.equal(/ghp_/.test(redact('token ghp_abcdefghijklmnopqrstuvwxyz123456')), false)
  assert.equal(redact('clientSecret: abcdef123456').includes('abcdef123456'), false)
  assert.match(redact('Bearer someverylongsecret'), /Bearer \*\*\*/)
})

test('a needs_human Issue is revived by a qualifying comment or a reopen, other events still wait for a human', () => {
  const comment = {
    kind: 'issue_commented', objectType: 'issue', number: 42, repository: 'o/r',
    actor: 'alice', commentId: 10, labels: ['ready-for-agent'],
  }
  const human = { ...issueTicket, state: 'needs_human', waitReason: 'run interrupted; verify side effects before retrying' }
  assert.equal(evaluateAdmission({ ticket: human, event: comment, policy }).admit, true)
  assert.equal(evaluateAdmission({ ticket: human, event: { ...labelEvent, kind: 'issue_reopened' }, policy }).admit, true)
  assert.equal(evaluateAdmission({ ticket: human, event: labelEvent, policy }).reason, 'needs-human')
  assert.equal(evaluateAdmission({ ticket: human, event: comment, policy: { ...policy, triggerLabels: ['other'] } }).reason, 'no-trigger-label')
})

test('state transition: reopening a needs_human Issue returns it to pending and clears the wait', () => {
  const human = { ...issueTicket, state: 'needs_human', externalState: 'open', waitReason: 'run interrupted' }
  const reopened = stateAfterEvent(human, { kind: 'issue_reopened', objectType: 'issue' })
  assert.equal(reopened.state, 'pending')
  assert.equal(reopened.externalState, 'open')
  assert.equal(reopened.clearWait, true)
})

test('retry-limit exhaustion is still refused after a comment or reopen; an operator requeue is the entry', () => {
  const human = { ...issueTicket, state: 'needs_human', waitReason: 'retry limit reached after 3 failed runs' }
  const comment = { kind: 'issue_commented', objectType: 'issue', number: 42, repository: 'o/r', actor: 'alice', commentId: 11, labels: ['ready-for-agent'] }
  assert.equal(evaluateAdmission({ ticket: human, event: comment, policy, failedCount: 3 }).reason, 'retry-limit')
  assert.equal(evaluateAdmission({ ticket: human, event: { ...labelEvent, kind: 'issue_reopened' }, policy, failedCount: 3 }).reason, 'retry-limit')
  // A needs_human caused by an interrupted Run (no failed Runs) still revives.
  assert.equal(evaluateAdmission({ ticket: human, event: { ...labelEvent, kind: 'issue_reopened' }, policy, failedCount: 0 }).admit, true)
})

test('afterRunEnd: a planned plugin stop says it will resume; a crash still asks to verify side effects', () => {
  const ticket = { ...issueTicket, state: 'tracking' }
  const planned = afterRunEnd(ticket, { status: 'interrupted', interruptedBy: 'shutdown' }, { retryLimit: 3 })
  assert.equal(planned.state, 'needs_human')
  assert.match(planned.waitReason, /planned reload/)
  const crash = afterRunEnd(ticket, { status: 'interrupted' }, { retryLimit: 3 })
  assert.equal(crash.state, 'needs_human')
  assert.match(crash.waitReason, /verify side effects/)
})
