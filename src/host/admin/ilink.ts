// The WeChat (iLink) QR-code login endpoints.
//
// Binding an iLink bot needs a token the operator would otherwise copy by hand,
// so the page drives a QR login instead: `ilinkQrStart` returns the QR image and
// a session id, `ilinkQrStatus` long-polls that session's state, `ilinkQrVerify`
// submits the 6-digit code the phone shows, and `ilinkQrCancel` abandons it.
//
// The flow itself lives in `../im/ilink-qr.ts`; this module only maps its
// surface onto the RPC result shape and validates each request's payload.
import { errorMessage, fail, isObject } from './errors.ts'
import type { AdminResult } from './errors.ts'
import type { AdminOptions } from './ports.ts'

/** The QR login surface the admin endpoints drive. */
type QrLogin = AdminOptions['ilinkQr']

/** A login session the page may act on: the login flow and the id it resolved. */
interface QrSession {
  login: NonNullable<QrLogin>
  sessionId: string
  value: unknown
}

/** What `ilinkQrCancel` reports. */
export interface QrCancelValue {
  cancelled: true
}

/** The iLink QR-login half of the operator operations. */
export interface IlinkViews {
  ilinkQrStart(): Promise<AdminResult<unknown>>
  ilinkQrStatus(payload: unknown): Promise<AdminResult<unknown>>
  ilinkQrVerify(payload: unknown): Promise<AdminResult<unknown>>
  ilinkQrCancel(payload: unknown): Promise<AdminResult<QrCancelValue>>
}

/** Build the QR-login operations over a login-flow getter. */
export function createIlinkViews(ilinkQrOf: () => QrLogin): IlinkViews {
  /** Start a WeChat iLink QR-code login: returns the QR image and a session id. */
  async function ilinkQrStart(): Promise<AdminResult<unknown>> {
    const login = ilinkQrOf()
    if (typeof login?.start !== 'function') return fail('superagent/not-ready', 'iLink QR login is not available.')
    try {
      const value = await login.start()
      return { ok: true, value }
    } catch (error) {
      return fail('superagent/ilink-qr-failed', `Could not get an iLink QR code: ${errorMessage(error)}`)
    }
  }

  /**
   * Resolve the session a payload names: the login flow, its id and its current
   * snapshot, or the failure the endpoint reports unchanged.
   */
  function ilinkSession(payload: unknown): { error: AdminResult<never> } | QrSession {
    const sessionId = isObject(payload) && typeof payload.sessionId === 'string' ? payload.sessionId.trim() : ''
    if (sessionId === '') return { error: fail('superagent/invalid-request', 'The request is missing its sessionId.') }
    const login = ilinkQrOf()
    if (typeof login?.status !== 'function') return { error: fail('superagent/not-ready', 'iLink QR login is not available.') }
    const value = login.status(sessionId)
    if (!value) return { error: fail('superagent/ilink-qr-unknown', 'This QR login session does not exist or has ended.') }
    return { login, sessionId, value }
  }

  async function ilinkQrStatus(payload: unknown): Promise<AdminResult<unknown>> {
    const hit = ilinkSession(payload)
    if ('error' in hit) return hit.error
    return { ok: true, value: hit.value }
  }

  async function ilinkQrVerify(payload: unknown): Promise<AdminResult<unknown>> {
    const hit = ilinkSession(payload)
    if ('error' in hit) return hit.error
    const code = isObject(payload) && typeof payload.code === 'string' ? payload.code.trim() : ''
    if (code === '') return fail('superagent/invalid-request', 'The request is missing the verify code.')
    if (typeof hit.login.verify !== 'function') return fail('superagent/not-ready', 'iLink QR login is not available.')
    return { ok: true, value: hit.login.verify(hit.sessionId, code) }
  }

  async function ilinkQrCancel(payload: unknown): Promise<AdminResult<QrCancelValue>> {
    const hit = ilinkSession(payload)
    if ('error' in hit) return hit.error
    if (typeof hit.login.cancel === 'function') hit.login.cancel(hit.sessionId)
    return { ok: true, value: { cancelled: true } }
  }

  return { ilinkQrStart, ilinkQrStatus, ilinkQrVerify, ilinkQrCancel }
}
