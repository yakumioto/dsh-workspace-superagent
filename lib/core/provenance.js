// PR provenance and cross-ticket references. Pure helpers over stored CallIntent
// records and PR text: a confirmed CallIntent proves a PR was created by the
// plugin (design §4.2); an event may arrive before the receipt, so a matching
// intent turns an event-created ticket into an internal one. A PR whose head
// branch is a work Run's branch is internal too (ADR 0005); that lookup lives
// in the router, beside the Runs table.

/** Does one CallIntent describe the PR identified by `pr`? */
export function intentMatchesPr(call, workspaceId, pr) {
  if (!call || call.workspaceId !== workspaceId || call.toolName !== 'superagent_create_pr') return false
  // Only a confirmed call proves provenance. An unconfirmed intent is handled
  // by `hasUnresolvedPrIntent`: it blocks write-side admission instead.
  if (!call.receipt?.prNumber) return false
  if (pr.number !== undefined && Number(call.receipt.prNumber) === Number(pr.number)) return true
  const expected = call.expectedExternal ?? {}
  if (pr.number !== undefined && Number(expected.prNumber) === Number(pr.number)) return true
  if (!expected.branch) return false
  if (expected.branch !== pr.headRef) return false
  if (expected.headSha && pr.headSha && expected.headSha !== pr.headSha) return false
  return true
}

/** First CallIntent (any status) matching the PR. */
export function matchPrIntent(calls, workspaceId, pr) {
  for (const call of calls) {
    if (intentMatchesPr(call, workspaceId, pr)) return call
  }
  return null
}

/** The Issue number one `superagent_create_issue` CallIntent refers to, or null. */
export function issueIntentNumber(call) {
  if (!call || call.toolName !== 'superagent_create_issue') return null
  const number = Number(call.receipt?.issueNumber ?? call.expectedExternal?.number)
  return Number.isInteger(number) && number > 0 ? number : null
}

/** Does one CallIntent create the Issue identified by (repository, number)? */
export function intentMatchesIssue(call, workspaceId, repository, number) {
  if (!call || call.workspaceId !== workspaceId) return false
  if (issueIntentNumber(call) !== Number(number)) return false
  const expected = call.expectedExternal?.repository
  return !expected || String(expected).toLowerCase() === String(repository).toLowerCase()
}

/**
 * Issue numbers this workspace created itself with a confirmed
 * `superagent_create_issue` CallIntent: the plugin's own creations are not
 * baseline history, whatever their creation time.
 */
export function selfCreatedIssueNumbers(calls, workspaceId, repository) {
  const numbers = new Set()
  for (const call of calls) {
    if (call?.workspaceId !== workspaceId || call?.toolName !== 'superagent_create_issue') continue
    if (call.status !== 'confirmed') continue
    const number = issueIntentNumber(call)
    if (!number) continue
    if (!intentMatchesIssue(call, workspaceId, repository, number)) continue
    numbers.add(number)
  }
  return numbers
}

/**
 * Is the source of this PR still unknown? An intent recorded for the branch
 * that has neither a receipt nor a matching ticket event means the plugin may
 * have created the PR or may still be retrying; write actions must wait for
 * reconciliation.
 */
export function hasUnresolvedPrIntent(calls, workspaceId, { branch, number } = {}) {
  for (const call of calls) {
    if (call.workspaceId !== workspaceId || call.toolName !== 'superagent_create_pr') continue
    if (call.status === 'failed') continue
    if (call.receipt?.prNumber && number !== undefined && Number(call.receipt.prNumber) === Number(number)) continue
    const expected = call.expectedExternal ?? {}
    const matchesBranch = branch && expected.branch === branch
    if (call.status === 'intent' && matchesBranch) return call
    if (call.status === 'unknown' && matchesBranch && !call.receipt?.prNumber) return call
  }
  return null
}

const CLOSING_RE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+))?#(\d+)\b/gi
const REFERENCE_RE = /\b(?:issues?|refs?|references)\s+#(\d+)\b/gi

/** Issue numbers a PR body declares it closes or references (business links, not provenance). */
export function issueRefsInPr(body) {
  const text = String(body ?? '')
  const found = new Set()
  CLOSING_RE.lastIndex = 0
  let match
  while ((match = CLOSING_RE.exec(text)) !== null) found.add(Number(match[2]))
  REFERENCE_RE.lastIndex = 0
  while ((match = REFERENCE_RE.exec(text)) !== null) found.add(Number(match[1]))
  return [...found].filter(n => Number.isInteger(n) && n > 0)
}

/**
 * True when `body` already carries a closing keyword for issue `number` in
 * `repository`. A closing reference to another repository (`Closes other/r#7`)
 * does not count: merging would not close this repository's Issue.
 */
export function closesIssueIn(body, number, repository = null) {
  const text = String(body ?? '')
  CLOSING_RE.lastIndex = 0
  let match
  while ((match = CLOSING_RE.exec(text)) !== null) {
    if (Number(match[2]) !== Number(number)) continue
    const prefix = match[1]
    if (prefix && repository && prefix.toLowerCase() !== String(repository).toLowerCase()) continue
    return true
  }
  return false
}
