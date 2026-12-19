// "Processed" semantics. An Issue is processed when its PR is ready to merge:
// CI passed and the code has no conflict. Every platform adapter normalizes
// the platform's own fields into three facts on `viewPr`:
//   hasConflicts: boolean | null   (null = unknown / not yet computed)
//   draft: boolean                 (a draft PR is not ready)
//   ciState: 'pass' | 'fail' | 'pending' | 'none' | 'unknown'
// This module owns the single decision so all platforms share one definition.

import { closesIssueIn } from './provenance.js'

export const PROCESSED_LABEL = '已处理'

/**
 * True when the PR can be treated as ready to merge: CI has passed (or the
 * project runs no CI) and the code has no merge conflict.
 */
export function isReadyForMerge(pr) {
  if (!pr) return false
  const state = String(pr.state ?? '').toLowerCase()
  if (state && !['open', 'opened'].includes(state)) return false
  if (pr.merged === true) return false
  if (pr.draft === true) return false
  if (pr.hasConflicts !== false) return false
  return pr.ciState === 'pass' || pr.ciState === 'none'
}

/**
 * Add `Closes #<issue>` to a PR body so the platform closes the Issue when the
 * PR is merged. The plugin itself never closes an Issue.
 */
export function withClosingReference(body, issueNumber, repository = null) {
  const text = String(body ?? '').trim()
  if (closesIssueIn(text, issueNumber, repository)) return String(body ?? '')
  const suffix = `Closes #${issueNumber}`
  return text === '' ? suffix : `${text}\n\n${suffix}`
}

/** Comment posted on the Issue once its PR is ready to merge. */
export function processedCommentText({ issue, pr }) {
  const issueNumber = issue?.number !== undefined ? `Issue #${issue.number} ` : ''
  const number = pr?.number !== undefined ? `#${pr.number}` : 'PR'
  const link = pr?.url ? `\n${pr.url}` : ''
  return `已处理：${issueNumber}的 PR ${number} 已满足合并条件（CI 通过，无代码冲突）。PR 合并后本 Issue 会自动关闭。${link}`
}

/** Chat reply sent to the IM conversation that created the Issue. */
export function processedReplyText({ issue, pr }) {
  const title = issue?.title ? `「${issue.title}」` : ''
  const number = issue?.number !== undefined ? `Issue #${issue.number}` : 'Issue'
  const prNumber = pr?.number !== undefined ? `PR #${pr.number}` : 'PR'
  const link = pr?.url ? `：${pr.url}` : ''
  return `你提交的需求${title}已处理（${number}）。${prNumber} 已可合并${link}`
}
