// Issue and PR identifiers. GitHub, GitLab and Gitea number Issues and PRs
// with integers; Gitee numbers PRs with integers but Issues with
// case-sensitive alphanumeric ids such as `IL67YF`. Every identity comparison,
// storage key, branch name, URL and event id therefore keeps the platform
// identifier as an exact string, while a pure positive integer still becomes a
// number so stored data and existing callers keep their shape.

/**
 * One platform identifier in its canonical form: a safe integer for a numeric
 * value, otherwise the trimmed non-empty string.
 */
export type PlatformNumber = number | string

/**
 * The canonical form of one platform identifier: a safe integer for a pure
 * positive integer value, otherwise the trimmed non-empty string; undefined
 * for an empty or missing value.
 */
export function canonicalNumber(value: unknown): PlatformNumber | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : undefined
  const text = String(value ?? '').trim()
  if (text === '') return undefined
  if (/^[1-9]\d*$/.test(text)) {
    const number = Number(text)
    if (Number.isSafeInteger(number)) return number
  }
  if (text === '0') return 0
  return text
}

/** Lossless string identity for one platform identifier. */
export function numberKey(value: unknown): string {
  const number = canonicalNumber(value)
  return number === undefined ? '' : String(number)
}

/** Whether two platform identifiers name the same object. */
export function sameNumber(a: unknown, b: unknown): boolean {
  const left = numberKey(a)
  return left !== '' && left === numberKey(b)
}

/**
 * Whether a value is a usable Issue/PR identifier: a positive integer or a
 * non-empty alphanumeric platform id (Gitee).
 */
export function isIssueNumber(value: unknown): boolean {
  const number = canonicalNumber(value)
  if (typeof number === 'number') return Number.isInteger(number) && number > 0
  return typeof number === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(number)
}

/** Whether a Set contains one identifier in any equivalent form. */
export function numberSetHas(set: ReadonlySet<unknown> | null | undefined, value: unknown): boolean {
  if (!set) return false
  const key = numberKey(value)
  if (key === '') return false
  for (const item of set) if (numberKey(item) === key) return true
  return false
}
