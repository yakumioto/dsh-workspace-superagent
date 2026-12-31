// The operator RPC's result and error vocabulary.
//
// Every endpoint of `./admin/` answers in the Connection RPC result shape: a
// value, or a structured failure the page renders. Nothing here knows about the
// plugin's domain, so the domain modules share this file without depending on
// each other.

/** One configuration problem: the field path the page marks and what is wrong. */
export interface AdminIssue {
  path: string
  message: string
}

/** The extra facts a failure carries (a validation's issues, a refusal's reason). */
export type AdminDetails = Record<string, unknown>

/** A failed endpoint call. */
export interface AdminFailure {
  ok: false
  error: { code: string; message: string; details: AdminDetails }
}

/** A successful endpoint call. */
export interface AdminSuccess<T> {
  ok: true
  value: T
}

/** What one endpoint call returned. */
export type AdminResult<T> = AdminSuccess<T> | AdminFailure

/**
 * A failure that carries its own code and details, so a caller can report it
 * through `fail` unchanged (`save` rejects its own config conflicts this way,
 * and `handle` turns any escaping one back into a result).
 */
export class AdminError extends Error {
  declare readonly code: string
  declare readonly details: AdminDetails
  constructor(code: string, message: string, details: AdminDetails = {}) {
    super(message)
    this.name = 'AdminError'
    this.code = code
    this.details = details
  }
}

/** A failed result, in the shape the page reads. */
export function fail(code: string, message: string, details: AdminDetails = {}): AdminFailure {
  return { ok: false, error: { code, message, details } }
}

/** Whether a value is a plain object: any non-null object that is not an array. */
export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The failure a draft with field issues is rejected with. */
export function invalid(issues: AdminIssue[]): AdminError {
  return new AdminError('superagent/invalid-config', 'The configuration has errors that need to be fixed.', { issues })
}

/**
 * A thrown value's message as text, or the value itself when it carries none.
 * A `null`/`undefined` message falls back to the value, an empty one does not.
 */
export function errorMessage(error: unknown): string {
  const detail = isObject(error) && error.message !== undefined && error.message !== null ? error.message : error
  return String(detail)
}
