// @ts-nocheck
// Strict Conventional Commits validation for commit messages and PR titles.
// Release version derivation still uses the looser parser in release.js; this
// module is the rule enforced by the repository CI and the Worker's
// `superagent_create_pr`: the header must be `type(scope): summary` with a
// known type and a non-empty summary, and a breaking change is marked by `!`
// after the type or scope or by a `BREAKING CHANGE:` / `BREAKING-CHANGE:`
// footer in the body.

export const CONVENTIONAL_TYPES = [
  'feat', 'fix', 'docs', 'chore', 'refactor', 'perf', 'test', 'build', 'ci', 'style', 'revert',
]

const HEADER_RE = /^([a-z]+)(?:\(([^()\r\n]+)\))?(!)?: (.+)$/

/**
 * Validate one commit message or PR title. Returns `{ ok: true, type, scope,
 * subject, breaking }` when the header is a Conventional Commit, otherwise
 * `{ ok: false, error }` with a human-readable reason.
 */
export function validateConventionalCommit(message) {
  const text = String(message ?? '').replace(/\r\n/g, '\n')
  const lines = text.split('\n')
  const header = (lines[0] ?? '').trim()
  const match = HEADER_RE.exec(header)
  if (!match) {
    return {
      ok: false,
      error: `"${header}" does not match "type(scope): summary" (for example "feat(api): add endpoint")`,
    }
  }
  const [, type, scope, bang, rawSubject] = match
  if (!CONVENTIONAL_TYPES.includes(type)) {
    return {
      ok: false,
      error: `type "${type}" is not one of ${CONVENTIONAL_TYPES.join(', ')}`,
    }
  }
  const subject = rawSubject.trim()
  if (!subject) {
    return { ok: false, error: 'the summary after "type(scope): " is empty' }
  }
  const footer = lines.slice(1).some(line => /^BREAKING[ -]CHANGE:\s*/.test(line.trim()))
  return {
    ok: true,
    type,
    scope: scope ?? null,
    subject,
    breaking: Boolean(bang) || footer,
  }
}

/** True when the message's header is a valid Conventional Commit. */
export function isConventionalCommit(message) {
  return validateConventionalCommit(message).ok
}
