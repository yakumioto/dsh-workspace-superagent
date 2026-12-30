// PR provenance and cross-ticket references. Pure helpers over stored CallIntent
// records and PR text: a confirmed CallIntent proves a PR was created by the
// plugin (design §4.2); an event may arrive before the receipt, so a matching
// intent turns an event-created ticket into an internal one. A PR whose head
// branch is a work Run's branch is internal too (ADR 0005); that lookup lives
// in the router, beside the Runs table.
//
// The parameters below are structural, not the stored `CallIntent` record: a
// caller (and a unit test) may hold only the handful of fields these predicates
// read, and a real record satisfies them.
import { canonicalNumber, isIssueNumber, numberKey, sameNumber } from '../util/number-id.ts'

/** The `receipt` half of a CallIntent, as far as provenance reads it. */
export interface CallReceiptRef {
  prNumber?: string | number
  issueNumber?: string | number
}

/** The `expectedExternal` half of a CallIntent, as far as provenance reads it. */
export interface CallExpectedRef {
  branch?: string
  base?: string
  headSha?: string
  number?: string | number
  prNumber?: string | number
  repository?: string
}

/** A CallIntent record, seen only through the fields provenance needs. */
export interface CallRef {
  workspaceId?: string
  toolName?: string
  status?: string
  receipt?: CallReceiptRef
  expectedExternal?: CallExpectedRef
}

/** The PR identity a provenance check compares against. */
export interface PrIdentity {
  number?: string | number
  headRef?: string
  headSha?: string
}

/** Does one CallIntent describe the PR identified by `pr`? */
export function intentMatchesPr(call: CallRef | null | undefined, workspaceId: string, pr: PrIdentity): boolean {
  if (!call || call.workspaceId !== workspaceId || call.toolName !== 'superagent_create_pr') return false
  // Only a confirmed call proves provenance. An unconfirmed intent is handled
  // by `hasUnresolvedPrIntent`: it blocks write-side admission instead.
  if (!call.receipt?.prNumber) return false
  if (pr.number !== undefined && sameNumber(call.receipt.prNumber, pr.number)) return true
  const expected = call.expectedExternal ?? {}
  if (pr.number !== undefined && sameNumber(expected.prNumber, pr.number)) return true
  if (!expected.branch) return false
  if (expected.branch !== pr.headRef) return false
  if (expected.headSha && pr.headSha && expected.headSha !== pr.headSha) return false
  return true
}

/**
 * Source kind of a PR a Run creates or owns: a one-off task's PR, a release
 * task's version PR, or an ordinary internal development PR. Task and release
 * PRs are never internal development PRs (no review, work triggers or base
 * sync).
 */
export function prSourceKindForRun(run: { purpose?: string } | null | undefined): 'task' | 'release' | 'run' {
  if (run?.purpose === 'task') return 'task'
  if (run?.purpose === 'release') return 'release'
  return 'run'
}

/** First CallIntent (any status) matching the PR. */
export function matchPrIntent<T extends CallRef>(calls: Iterable<T>, workspaceId: string, pr: PrIdentity): T | null {
  for (const call of calls) {
    if (intentMatchesPr(call, workspaceId, pr)) return call
  }
  return null
}

/** The Issue number one `superagent_create_issue` CallIntent refers to, or null. */
export function issueIntentNumber(call: CallRef | null | undefined): string | number | null {
  if (!call || call.toolName !== 'superagent_create_issue') return null
  // `isIssueNumber` lives in an untyped util module, so it cannot narrow the
  // canonical form for us; narrow here instead of casting.
  const number = canonicalNumber(call.receipt?.issueNumber ?? call.expectedExternal?.number)
  if (typeof number === 'number') return isIssueNumber(number) ? number : null
  if (typeof number === 'string') return isIssueNumber(number) ? number : null
  return null
}

/** Does one CallIntent create the Issue identified by (repository, number)? */
export function intentMatchesIssue(
  call: CallRef | null | undefined,
  workspaceId: string,
  repository: string,
  number: string | number,
): boolean {
  if (!call || call.workspaceId !== workspaceId) return false
  if (!sameNumber(issueIntentNumber(call), number)) return false
  const expected = call.expectedExternal?.repository
  return !expected || String(expected).toLowerCase() === String(repository).toLowerCase()
}

/**
 * Issue numbers this workspace created itself with a confirmed
 * `superagent_create_issue` CallIntent: the plugin's own creations are not
 * baseline history, whatever their creation time.
 */
export function selfCreatedIssueNumbers(
  calls: Iterable<CallRef>,
  workspaceId: string,
  repository: string,
): Set<string> {
  const numbers = new Set<string>()
  for (const call of calls) {
    if (call?.workspaceId !== workspaceId || call?.toolName !== 'superagent_create_issue') continue
    if (call.status !== 'confirmed') continue
    const number = issueIntentNumber(call)
    if (number === null) continue
    if (!intentMatchesIssue(call, workspaceId, repository, number)) continue
    // Keys are stored in lossless string form so a Set survives reloads and
    // compares `'7'` and `7` as the same identifier.
    numbers.add(numberKey(number))
  }
  return numbers
}

/**
 * Is the source of this PR still unknown? An intent recorded for the branch
 * that has neither a receipt nor a matching ticket event means the plugin may
 * have created the PR or may still be retrying; write actions must wait for
 * reconciliation.
 */
export function hasUnresolvedPrIntent<T extends CallRef>(
  calls: Iterable<T>,
  workspaceId: string,
  { branch, number }: { branch?: string, number?: string | number } = {},
): T | null {
  for (const call of calls) {
    if (call.workspaceId !== workspaceId || call.toolName !== 'superagent_create_pr') continue
    if (call.status === 'failed') continue
    if (call.receipt?.prNumber && number !== undefined && sameNumber(call.receipt.prNumber, number)) continue
    const expected = call.expectedExternal ?? {}
    const matchesBranch = branch && expected.branch === branch
    if (call.status === 'intent' && matchesBranch) return call
    if (call.status === 'unknown' && matchesBranch && !call.receipt?.prNumber) return call
  }
  return null
}

// A reference accepts an integer (GitHub/GitLab/Gitea) and Gitee's opaque
// Issue id (`#IL67YF`).
const CLOSING_RE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+))?#([A-Za-z0-9][A-Za-z0-9_-]*)\b/gi
const REFERENCE_RE = /\b(?:issues?|refs?|references)\s+#([A-Za-z0-9][A-Za-z0-9_-]*)\b/gi

/** Issue numbers a PR body declares it closes or references (business links, not provenance). */
export function issueRefsInPr(body: string | null | undefined): (string | number)[] {
  const text = String(body ?? '')
  const found = new Set<string | number>()
  CLOSING_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = CLOSING_RE.exec(text)) !== null) {
    const number = canonicalNumber(match[2])
    if (number !== undefined) found.add(number)
  }
  REFERENCE_RE.lastIndex = 0
  while ((match = REFERENCE_RE.exec(text)) !== null) {
    const number = canonicalNumber(match[1])
    if (number !== undefined) found.add(number)
  }
  return [...found].filter(n => isIssueNumber(n))
}

/**
 * True when `body` already carries a closing keyword for issue `number` in
 * `repository`. A closing reference to another repository (`Closes other/r#7`)
 * does not count: merging would not close this repository's Issue.
 */
export function closesIssueIn(
  body: string | null | undefined,
  number: string | number,
  repository: string | null = null,
): boolean {
  const text = String(body ?? '')
  CLOSING_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = CLOSING_RE.exec(text)) !== null) {
    if (!sameNumber(match[2], number)) continue
    const prefix = match[1]
    if (prefix && repository && prefix.toLowerCase() !== String(repository).toLowerCase()) continue
    return true
  }
  return false
}
