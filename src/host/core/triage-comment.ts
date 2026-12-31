// The Issue-visible triage conclusion. A triage Run is read-only and its
// report lives in the Run; the plugin turns that report into one comment on
// the external Issue, so the Issue page carries the verdict, the missing
// information and the reply for the author even when the Worker posted no
// comment of its own.
import type { RunReport } from './records.ts'

/** The report a triage Run publishes; null when it published none. */
type TriageReport = RunReport | null | undefined

const CONCLUSION: Record<RunReport['status'], string> = {
  succeeded: 'Triage: looks actionable',
  waiting: 'Triage: waiting for information',
  failed: 'Triage: not actionable as filed',
  needs_human: 'Triage: needs a maintainer decision',
}

/** The one input this module reads: a Run's report. */
export interface TriageCommentInput {
  report: TriageReport
}

/** The heading for one report status, or the neutral fallback. */
function conclusionOf(report: TriageReport): string {
  const status = report?.status
  return (status ? CONCLUSION[status] : null) ?? 'Triage finished'
}

/**
 * Comment text for one triage Run. Deterministic for the same report, so the
 * CallIntent key (which digests this text) dedupes a repeated triage of the
 * same Issue state.
 * @param {object} input - the Run's report.
 */
export function triageCommentText({ report }: TriageCommentInput): string {
  const conclusion = conclusionOf(report)
  const lines = [`${conclusion}.`]
  const summary = String(report?.summary ?? '').trim()
  if (summary) lines.push('', summary)
  const findings = Array.isArray(report?.changes) ? report.changes.map(String).filter(item => item.trim()) : []
  if (findings.length > 0) {
    lines.push('', report?.status === 'succeeded' ? 'Scope and notes:' : 'What is missing or unclear:', ...findings.map(item => `- ${item}`))
  }
  const links = Array.isArray(report?.links) ? report.links.map(String).filter(item => item.trim()) : []
  if (links.length > 0) lines.push('', `References: ${links.join(', ')}`)
  const details = [
    report?.next ? `Next: ${report.next}` : null,
    report?.unverified ? `Unverified: ${report.unverified}` : null,
  ].filter((detail): detail is string => Boolean(detail))
  if (details.length > 0) lines.push('', ...details)
  lines.push('', 'This was an automated triage. A maintainer will decide whether to start development.')
  return lines.join('\n')
}
