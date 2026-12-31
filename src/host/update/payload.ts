// Reading untrusted input: a JSON payload (a `gh api` reply, a profile
// manifest), one field of it, the text of a failed command and a thrown value.
//
// Nothing here decides what a payload means. `parseJson` and `field` hand the
// caller `unknown` so each module narrows the one field it reads instead of
// trusting a shape on the way in; `tail` and `errorText` shape a failure into
// the short text a log line or an error message carries.

/** Parse a JSON document, or null when the text is not JSON. */
export function parseJson(text: unknown): unknown {
  try { return JSON.parse(String(text ?? '')) } catch { return null }
}

/**
 * One field of a JSON value, or undefined when the value is not an object or
 * carries no such field. This is the shape the untyped code read as
 * `payload?.field`.
 */
export function field(source: unknown, key: string): unknown {
  if (typeof source !== 'object' || source === null) return undefined
  return (source as Record<string, unknown>)[key]
}

/** The tail of a command's output or a payload, trimmed and bounded for a log line. */
export function tail(text: unknown, limit = 800): string {
  const trimmed = String(text ?? '').trim()
  return trimmed.length > limit ? trimmed.slice(-limit) : trimmed
}

/** A thrown value's message, read the way the untyped code read `error?.message`. */
export function errorText(error: unknown): string {
  if (error === null || (typeof error !== 'object' && typeof error !== 'function')) return String(error)
  return String('message' in error ? error.message ?? error : error)
}
