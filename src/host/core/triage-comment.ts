// @ts-nocheck
// The Issue-visible triage conclusion. A triage Run is read-only and its
// report lives in the Run; the plugin turns that report into one comment on
// the external Issue, so the Issue page carries the verdict, the missing
// information and the reply for the author even when the Worker posted no
// comment of its own.

const CONCLUSION = {
  succeeded: 'Triage: looks actionable',
  waiting: 'Triage: waiting for information',
  failed: 'Triage: not actionable as filed',
  needs_human: 'Triage: needs a maintainer decision',
}

/**
 * Comment text for one triage Run. Deterministic for the same report, so the
 * CallIntent key (which digests this text) dedupes a repeated triage of the
 * same Issue state.
 */
export function triageCommentText({ report }) {
  const conclusion = CONCLUSION[report?.status] ?? 'Triage finished'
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
  ].filter(Boolean)
  if (details.length > 0) lines.push('', ...details)
  lines.push('', 'This was an automated triage. A maintainer will decide whether to start development.')
  return lines.join('\n')
}
