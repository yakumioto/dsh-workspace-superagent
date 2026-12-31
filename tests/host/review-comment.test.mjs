import test from 'node:test'
import assert from 'node:assert/strict'
import { reviewCommentText } from '../../src/host/core/review-comment.ts'

test('review comment text: pass, findings, waiting and stale-commit wording', () => {
  const passed = reviewCommentText({ reviewedHead: 'abc123', report: { status: 'succeeded', summary: 'No issues found.' } })
  assert.match(passed, /^Review passed for commit `abc123`\./)
  assert.match(passed, /No issues found\./)

  const findings = reviewCommentText({
    reviewedHead: 'abc123',
    report: {
      status: 'failed', summary: 'One correctness issue.',
      changes: ['lib/a.js drops the error branch', 'lib/b.js misses a test'],
      checks: 'npm test failed', unverified: 'not run on Windows', next: 'Return the error instead.',
    },
  })
  assert.match(findings, /Review found issues for commit `abc123`\./)
  assert.match(findings, /Findings:\n- lib\/a\.js drops the error branch\n- lib\/b\.js misses a test/)
  assert.match(findings, /Checks: npm test failed/)
  assert.match(findings, /Unverified: not run on Windows/)
  assert.match(findings, /Next: Return the error instead\./)

  const waiting = reviewCommentText({ reviewedHead: 'abc123', report: { status: 'waiting', summary: 'Need the issue link.' } })
  assert.match(waiting, /Review waiting for information for commit `abc123`\./)

  const moved = reviewCommentText({
    reviewedHead: 'abc123', headSha: 'def456', report: { status: 'succeeded', summary: 'ok' },
  })
  assert.match(moved, /This review covered commit `abc123`; the pull request head has since moved to `def456`\./)
})

test('review comment text is deterministic for the same report (dedupe key)', () => {
  const report = { status: 'succeeded', summary: 'same' }
  assert.equal(reviewCommentText({ reviewedHead: 'x', report }), reviewCommentText({ reviewedHead: 'x', report }))
  assert.notEqual(reviewCommentText({ reviewedHead: 'x', report }), reviewCommentText({ reviewedHead: 'y', report }))
})
