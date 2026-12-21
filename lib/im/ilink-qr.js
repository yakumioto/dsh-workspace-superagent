// WeChat (iLink) QR-code login. The protocol is documented in
// docs/research/ilink-im-capabilities.md: `get_bot_qrcode` returns a bind QR
// (`qrcode` to poll with, `qrcode_img_content` to render), `get_qrcode_status`
// long-polls the scan state, and `confirmed` yields the bot credentials
// (`ilink_bot_id` + `bot_token`) the operator would otherwise copy by hand.
import { randomInt, randomUUID } from 'node:crypto'
import qrcode from 'qrcode-generator'
import { redact } from '../util/redact.js'

const BASE_URL = 'https://ilinkai.weixin.qq.com'
const CHANNEL_VERSION = '3.0.0'
const APP_CLIENT_VERSION = '196608' // 0x00030000
const QR_LONG_POLL_MS = 35_000
const SESSION_TTL_MS = 10 * 60_000

/** Render the QR content (the reference implementation's qrcode_img_content) as an image. */
export function qrImage(content) {
  const size = content.length > 200 ? 8 : 6
  const code = qrcode(0, 'M')
  code.addData(content)
  code.make()
  return code.createDataURL(size, size * 2)
}

function qrContentOf(qr) {
  if (qr && typeof qr.qrcode_img_content === 'string' && qr.qrcode_img_content !== '') return qr.qrcode_img_content
  if (qr && typeof qr.qrcode === 'string' && qr.qrcode !== '') return qr.qrcode
  return ''
}

export function createIlinkQrLogin({
  fetchImpl = fetch,
  pollDelayMs = 1000,
  log = () => {},
} = {}) {
  const sessions = new Map()

  function postHeaders() {
    return {
      'Content-Type': 'application/json',
      AuthorizationType: 'ilink_bot_token',
      'X-WECHAT-UIN': Buffer.from(String(randomInt(0, 2 ** 32))).toString('base64'),
      'iLink-App-Id': 'bot',
      'iLink-App-ClientVersion': APP_CLIENT_VERSION,
    }
  }

  function getHeaders() {
    return { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': APP_CLIENT_VERSION }
  }

  function snapshot(session) {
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

  function done(session, status, extra = {}) {
    session.status = status
    Object.assign(session, extra)
    session.stopped = true
    session.waiter?.resolve()
    session.waiter = null
  }

  function sleep(session, ms) {
    return new Promise(resolve => {
      if (ms <= 0) { resolve(); return }
      session.wake = resolve
      session.timer = setTimeout(() => {
        session.timer = null
        session.wake = null
        resolve()
      }, ms)
      session.timer.unref?.()
    })
  }

  async function pollStatus(session) {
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
        headers: getHeaders(),
        signal: controller.signal,
      })
      const text = await response.text()
      if (!response.ok) throw new Error(`HTTP ${response.status} ${redact(text).slice(0, 200)}`)
      return JSON.parse(text)
    } catch (error) {
      // A client timeout or a network error is the same as `status: "wait"`.
      if (timedOut || error?.name === 'AbortError') return { status: 'wait' }
      log(`ilink qr: status poll failed: ${redact(String(error?.message ?? error))}`)
      return { status: 'wait' }
    } finally {
      clearTimeout(timeout)
    }
  }

  async function loop(session) {
    while (!session.stopped) {
      expireStale()
      if (session.stopped) return
      const data = await pollStatus(session)
      if (session.stopped) return
      const status = typeof data?.status === 'string' ? data.status : 'wait'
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
        await new Promise(resolve => { session.waiter = { resolve } })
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

  function purge() {
    const now = Date.now()
    for (const [id, session] of sessions) {
      if (now - session.createdAt > SESSION_TTL_MS && session.stopped) sessions.delete(id)
    }
  }

  /** A login session that sat unanswered past its TTL ends as expired. */
  function expireStale() {
    const now = Date.now()
    for (const session of sessions.values()) {
      if (!session.stopped && now - session.createdAt > SESSION_TTL_MS) {
        session.stopped = true
        session.status = 'expired'
        clearTimeout(session.timer)
        session.wake?.()
        session.wake = null
        try { session.controller?.abort() } catch {}
        session.waiter?.resolve()
        session.waiter = null
      }
    }
  }

  return {
    async start() {
      purge()
      const response = await fetchImpl(`${BASE_URL}/ilink/bot/get_bot_qrcode?bot_type=3`, {
        method: 'POST',
        headers: postHeaders(),
        body: JSON.stringify({ local_token_list: [] }),
      })
      const text = await response.text()
      if (!response.ok) throw new Error(`ilink get_bot_qrcode failed: HTTP ${response.status} ${redact(text).slice(0, 200)}`)
      let data
      try { data = JSON.parse(text) } catch { throw new Error('ilink get_bot_qrcode failed: invalid JSON') }
      if (data?.ret !== undefined && data.ret !== 0) throw new Error(`ilink get_bot_qrcode failed: ret ${String(data.ret)}`)
      if (typeof data?.qrcode !== 'string' || data.qrcode === '') throw new Error('ilink get_bot_qrcode failed: no qrcode')
      const content = qrContentOf(data)
      const session = {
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
      void loop(session).catch(error => {
        log(`ilink qr: poll loop failed: ${redact(String(error?.message ?? error))}`)
        done(session, 'failed', { error: String(error?.message ?? error) })
      })
      return snapshot(session)
    },

    status(sessionId) {
      expireStale()
      const session = sessions.get(sessionId)
      return session ? snapshot(session) : null
    },

    /** Submit the digits shown on the phone; returns the new snapshot. */
    verify(sessionId, code) {
      const session = sessions.get(sessionId)
      if (!session) return null
      if (session.status !== 'need_verifycode') return snapshot(session)
      session.pendingVerifyCode = String(code ?? '').trim()
      session.status = 'wait'
      session.waiter?.resolve()
      return snapshot(session)
    },

    cancel(sessionId) {
      const session = sessions.get(sessionId)
      if (!session || session.stopped) return false
      session.stopped = true
      session.status = 'cancelled'
      clearTimeout(session.timer)
      session.wake?.()
      session.wake = null
      try { session.controller?.abort() } catch {}
      session.waiter?.resolve()
      session.waiter = null
      return true
    },

    dispose() {
      for (const id of [...sessions.keys()]) this.cancel(id)
    },
  }
}
