// WeChat (iLink) QR-code login. The protocol is documented in
// docs/research/ilink-im-capabilities.md: `get_bot_qrcode` returns a bind QR
// (`qrcode` to poll with, `qrcode_img_content` to render), `get_qrcode_status`
// long-polls the scan state, and `confirmed` yields the bot credentials
// (`ilink_bot_id` + `bot_token`) the operator would otherwise copy by hand.
import { randomUUID } from 'node:crypto'
import qrcode from 'qrcode-generator'
import { ILINK_BASE_URL as BASE_URL, ilinkHeaders } from './ilink.ts'
import { redact } from '../util/redact.ts'
const QR_LONG_POLL_MS = 35_000
const SESSION_TTL_MS = 10 * 60_000

/** Whether a value is a JSON object we can read named fields from. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** A thrown value's message when it has one, otherwise the value itself. */
function errorDetail(error: unknown): unknown {
  if (isRecord(error) && error.message !== undefined && error.message !== null) return error.message
  return error
}

/** The `get_qrcode_status` response body, as far as the login reads it. */
interface QrStatusResponse {
  status?: unknown
  redirect_host?: unknown
  ilink_bot_id?: unknown
  bot_token?: unknown
  ilink_user_id?: unknown
  baseurl?: unknown
}

/** The `get_bot_qrcode` response body. */
interface QrCreateResponse {
  ret?: unknown
  qrcode?: unknown
  qrcode_img_content?: unknown
}

/** A QR login session's lifecycle state. */
type QrSessionStatus =
  | 'wait'
  | 'scaned'
  | 'need_verifycode'
  | 'confirmed'
  | 'expired'
  | 'verify_code_blocked'
  | 'binded_redirect'
  | 'cancelled'
  | 'failed'

/** What a status snapshot exposes to the configuration page. */
export interface IlinkQrSnapshot {
  sessionId: string
  status: QrSessionStatus
  image?: string
  qrcodeUrl?: string
  ilinkBotId?: string
  botToken?: string
  userId?: string
  baseUrl?: string
  error?: string
}

/** The extra fields a terminal transition can record on the session. */
interface QrDoneExtra {
  error?: string
  ilinkBotId?: string
  botToken?: string
  userId?: string
  baseUrl?: string
}

/** One QR login session, from the first poll to a terminal status. */
interface QrSession {
  id: string
  status: QrSessionStatus
  qrcode: string
  qrcodeUrl: string
  image: string
  baseUrl: string
  createdAt: number
  stopped: boolean
  pendingVerifyCode?: string
  controller?: AbortController
  wake?: (() => void) | null
  timer?: ReturnType<typeof setTimeout> | null
  waiter?: { resolve: () => void } | null
  ilinkBotId?: string
  botToken?: string
  userId?: string
  error?: string
}

/** What the QR login options accept. */
interface IlinkQrLoginOptions {
  fetchImpl?: typeof fetch
  pollDelayMs?: number
  log?: (line: string) => void
}

/** The QR login surface the admin page drives. */
export interface IlinkQrLogin {
  start(): Promise<IlinkQrSnapshot>
  status(sessionId: string): IlinkQrSnapshot | null
  verify(sessionId: string, code: unknown): IlinkQrSnapshot | null
  cancel(sessionId: string): boolean
  dispose(): void
}

/** Render the QR content (the reference implementation's qrcode_img_content) as an image. */
export function qrImage(content: string): string {
  const size = content.length > 200 ? 8 : 6
  const code = qrcode(0, 'M')
  code.addData(content)
  code.make()
  return code.createDataURL(size, size * 2)
}

/** The server's `qrcode_img_content` (a URL to display); the raw `qrcode` is only the poll key. */
function qrContentOf(qr: QrCreateResponse): string {
  if (typeof qr.qrcode_img_content === 'string' && qr.qrcode_img_content.trim() !== '') return qr.qrcode_img_content
  return ''
}

/** Create the iLink QR-code login flow the configuration page drives. */
export function createIlinkQrLogin({
  fetchImpl = fetch,
  pollDelayMs = 1000,
  log = () => {},
}: IlinkQrLoginOptions = {}): IlinkQrLogin {
  const sessions = new Map<string, QrSession>()

  function snapshot(session: QrSession): IlinkQrSnapshot {
    return {
      sessionId: session.id,
      status: session.status,
      ...(session.image ? { image: session.image } : {}),
      ...(session.qrcodeUrl ? { qrcodeUrl: session.qrcodeUrl } : {}),
      ...(session.ilinkBotId ? { ilinkBotId: session.ilinkBotId } : {}),
      ...(session.botToken ? { botToken: session.botToken } : {}),
      ...(session.userId ? { userId: session.userId } : {}),
      ...(session.baseUrl ? { baseUrl: session.baseUrl } : {}),
      ...(session.error ? { error: session.error } : {}),
    }
  }

  function done(session: QrSession, status: QrSessionStatus, extra: QrDoneExtra = {}): void {
    session.status = status
    Object.assign(session, extra)
    session.stopped = true
    session.waiter?.resolve()
    session.waiter = null
  }

  function sleep(session: QrSession, ms: number): Promise<void> {
    return new Promise<void>(resolve => {
      if (ms <= 0) { resolve(); return }
      session.wake = () => resolve()
      session.timer = setTimeout(() => {
        session.timer = null
        session.wake = null
        resolve()
      }, ms)
      session.timer.unref?.()
    })
  }

  async function pollStatus(session: QrSession): Promise<QrStatusResponse> {
    const controller = new AbortController()
    session.controller = controller
    let timedOut = false
    const timeout = setTimeout(() => { timedOut = true; controller.abort() }, QR_LONG_POLL_MS)
    timeout.unref?.()
    let params = `qrcode=${encodeURIComponent(session.qrcode)}`
    if (session.pendingVerifyCode) params += `&verify_code=${encodeURIComponent(session.pendingVerifyCode)}`
    try {
      const response = await fetchImpl(`${session.baseUrl}/ilink/bot/get_qrcode_status?${params}`, {
        method: 'GET',
        headers: ilinkHeaders({ json: false }),
        signal: controller.signal,
      })
      const text = await response.text()
      if (!response.ok) throw new Error(`HTTP ${response.status} ${redact(text).slice(0, 200)}`)
      const parsed: unknown = JSON.parse(text)
      return isRecord(parsed) ? parsed as QrStatusResponse : { status: 'wait' }
    } catch (error) {
      // A client timeout or a network error is the same as `status: "wait"`.
      if (timedOut || (isRecord(error) && error.name === 'AbortError')) return { status: 'wait' }
      log(`ilink qr: status poll failed: ${redact(String(errorDetail(error)))}`)
      return { status: 'wait' }
    } finally {
      clearTimeout(timeout)
    }
  }

  async function loop(session: QrSession): Promise<void> {
    while (!session.stopped) {
      expireStale()
      if (session.stopped) return
      const data = await pollStatus(session)
      if (session.stopped) return
      const status = typeof data.status === 'string' ? data.status : 'wait'
      if (status === 'wait') {
        await sleep(session, pollDelayMs)
        continue
      }
      if (status === 'scaned') {
        session.pendingVerifyCode = undefined
        session.status = 'scaned'
        await sleep(session, pollDelayMs)
        continue
      }
      if (status.includes('need_verifycode')) {
        // Read the digits shown on the phone; the next poll carries verify_code.
        session.status = 'need_verifycode'
        await new Promise<void>(resolve => { session.waiter = { resolve } })
        session.waiter = null
        if (session.stopped) return
        continue
      }
      if (status === 'scaned_but_redirect') {
        if (typeof data.redirect_host === 'string' && data.redirect_host !== '') {
          session.baseUrl = `https://${data.redirect_host}`
        }
        await sleep(session, pollDelayMs)
        continue
      }
      if (status === 'confirmed') {
        if (typeof data.ilink_bot_id !== 'string' || data.ilink_bot_id === '') {
          done(session, 'failed', { error: 'confirmed without ilink_bot_id' })
          return
        }
        done(session, 'confirmed', {
          ilinkBotId: data.ilink_bot_id,
          botToken: typeof data.bot_token === 'string' ? data.bot_token : '',
          userId: typeof data.ilink_user_id === 'string' ? data.ilink_user_id : undefined,
          baseUrl: typeof data.baseurl === 'string' && data.baseurl !== '' ? data.baseurl : session.baseUrl,
        })
        return
      }
      if (status === 'expired' || status === 'verify_code_blocked' || status === 'binded_redirect') {
        done(session, status)
        return
      }
      log(`ilink qr: unknown status ${redact(status)}`)
      done(session, 'failed', { error: `unexpected QR status: ${status}` })
      return
    }
  }

  function purge(): void {
    const now = Date.now()
    for (const [id, session] of sessions) {
      if (now - session.createdAt > SESSION_TTL_MS && session.stopped) sessions.delete(id)
    }
  }

  /** A login session that sat unanswered past its TTL ends as expired. */
  function expireStale(): void {
    const now = Date.now()
    for (const session of sessions.values()) {
      if (!session.stopped && now - session.createdAt > SESSION_TTL_MS) {
        session.stopped = true
        session.status = 'expired'
        if (session.timer) clearTimeout(session.timer)
        session.wake?.()
        session.wake = null
        try { session.controller?.abort() } catch {}
        session.waiter?.resolve()
        session.waiter = null
      }
    }
  }

  return {
    async start(): Promise<IlinkQrSnapshot> {
      purge()
      const response = await fetchImpl(`${BASE_URL}/ilink/bot/get_bot_qrcode?bot_type=3`, {
        method: 'POST',
        headers: ilinkHeaders(),
        body: JSON.stringify({ local_token_list: [] }),
      })
      const text = await response.text()
      if (!response.ok) throw new Error(`ilink get_bot_qrcode failed: HTTP ${response.status} ${redact(text).slice(0, 200)}`)
      let parsed: unknown
      try { parsed = JSON.parse(text) } catch { throw new Error('ilink get_bot_qrcode failed: invalid JSON') }
      const data: QrCreateResponse = isRecord(parsed) ? parsed as QrCreateResponse : {}
      if (data.ret !== undefined && data.ret !== 0) throw new Error(`ilink get_bot_qrcode failed: ret ${String(data.ret)}`)
      if (typeof data.qrcode !== 'string' || data.qrcode === '') throw new Error('ilink get_bot_qrcode failed: no qrcode')
      const content = qrContentOf(data)
      if (content === '') throw new Error('ilink get_bot_qrcode failed: no qrcode_img_content')
      const session: QrSession = {
        id: randomUUID(),
        status: 'wait',
        qrcode: data.qrcode,
        qrcodeUrl: content,
        image: qrImage(content),
        baseUrl: BASE_URL,
        createdAt: Date.now(),
        stopped: false,
      }
      sessions.set(session.id, session)
      void loop(session).catch((error: unknown) => {
        log(`ilink qr: poll loop failed: ${redact(String(errorDetail(error)))}`)
        done(session, 'failed', { error: String(errorDetail(error)) })
      })
      return snapshot(session)
    },

    status(sessionId: string): IlinkQrSnapshot | null {
      expireStale()
      const session = sessions.get(sessionId)
      return session ? snapshot(session) : null
    },

    /** Submit the digits shown on the phone; returns the new snapshot. */
    verify(sessionId: string, code: unknown): IlinkQrSnapshot | null {
      const session = sessions.get(sessionId)
      if (!session) return null
      if (session.status !== 'need_verifycode') return snapshot(session)
      session.pendingVerifyCode = String(code ?? '').trim()
      session.status = 'wait'
      session.waiter?.resolve()
      return snapshot(session)
    },

    cancel(sessionId: string): boolean {
      const session = sessions.get(sessionId)
      if (!session || session.stopped) return false
      session.stopped = true
      session.status = 'cancelled'
      if (session.timer) clearTimeout(session.timer)
      session.wake?.()
      session.wake = null
      try { session.controller?.abort() } catch {}
      session.waiter?.resolve()
      session.waiter = null
      return true
    },

    dispose(): void {
      for (const id of [...sessions.keys()]) this.cancel(id)
    },
  }
}
