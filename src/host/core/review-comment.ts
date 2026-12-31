// The PR-visible review conclusion. A review Run's result lives in its
// report; the plugin turns that report into one comment on the external PR,
// so the PR page itself carries the reviewed commit, the verdict and any
// findings even when the Worker posted no comment of its own.
import type { RunReport } from './records.ts'

const CONCLUSION: Record<RunReport['status'], string> = {
  succeeded: 'Review passed',
  failed: 'Review found issues',
  waiting: 'Review waiting for information',
  needs_human: 'Review needs a human decision',
}

/** The input this module reads: the reviewed commit, the PR head and the report. */
export interface ReviewCommentInput {
  reviewedHead: string | null | undefined
  /** The PR's current head commit, when it differs from the reviewed one. */
  headSha?: string | null
  report: RunReport | null | undefined
}

/** The heading for one report status, or the neutral fallback. */
function conclusionOf(report: ReviewCommentInput['report']): string {
  const status = report?.status
  return (status ? CONCLUSION[status] : null) ?? 'Review finished'
}

/**
 * Comment text for one review Run. Deterministic for the same report, so the
 * CallIntent key (which digests this text) dedupes a repeated review of the
 * same commit.
 * @param {object} input - the reviewed commit, the PR head and the report.
 */
export function reviewCommentText({ reviewedHead, headSha = null, report }: ReviewCommentInput): string {
  const sha = String(reviewedHead ?? '')
  const conclusion = conclusionOf(report)
  const lines = [`${conclusion} for commit \`${sha}\`.`]
  const summary = String(report?.summary ?? '').trim()
  if (summary) lines.push('', summary)
  const findings = Array.isArray(report?.changes) ? report.changes.map(String).filter(item => item.trim()) : []
  if (findings.length > 0) {
    lines.push('', report?.status === 'succeeded' ? 'Notes:' : 'Findings:', ...findings.map(item => `- ${item}`))
  }
  const links = Array.isArray(report?.links) ? report.links.map(String).filter(item => item.trim()) : []
  if (links.length > 0) lines.push('', `Links: ${links.join(', ')}`)
  const details = [
    report?.checks ? `Checks: ${report.checks}` : null,
    report?.unverified ? `Unverified: ${report.unverified}` : null,
    report?.next ? `Next: ${report.next}` : null,
  ].filter((detail): detail is string => Boolean(detail))
  if (details.length > 0) lines.push('', ...details)
  if (headSha && sha && headSha !== sha) {
    lines.push('', `This review covered commit \`${sha}\`; the pull request head has since moved to \`${headSha}\`.`)
  }
  return lines.join('\n')
}
