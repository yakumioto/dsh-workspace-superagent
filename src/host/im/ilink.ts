// @ts-nocheck
// WeChat (iLink) bot adapter. The bot API is HTTP JSON with long polling
// (`/ilink/bot/getupdates`): one configured bot per bot_token, replies carry
// the latest inbound `context_token`, and bots only have direct conversations.
// The protocol is documented in docs/research/ilink-im-capabilities.md.
import { randomInt, randomUUID } from 'node:crypto'
import { redact } from '../util/redact.ts'

export const ILINK_BASE_URL = 'https://ilinkai.weixin.qq.com'
// openclaw-weixin protocol version reported in base_info.channel_version; the
// server reads the first three numbers as the client version.
const CHANNEL_VERSION = '3.0.0'
export const ILINK_APP_CLIENT_VERSION = '196608' // 0x00030000
// Server long-poll default; a response may suggest another timeout.
const DEFAULT_LONGPOLL_MS = 70_000

/** Common iLink request headers; a bot request also carries its bearer token. */
export function ilinkHeaders({ token, json = true } = {}) {
  if (!json) return { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': ILINK_APP_CLIENT_VERSION }
  return {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    'X-WECHAT-UIN': Buffer.from(String(randomInt(0, 2 ** 32))).toString('base64'),
    'iLink-App-Id': 'bot',
    'iLink-App-ClientVersion': ILINK_APP_CLIENT_VERSION,
  }
}

/** JSON.parse that keeps the uint64 IDs (message_id/msg_id/svr_id) as strings. */
export function parseIlinkJson(text) {
  try {
    const quoted = String(text).replace(
      /("(?:message_id|msg_id|svr_id)"\s*:\s*)(\d+)/g,
      '$1"$2"',
    )
    return JSON.parse(quoted)
  } catch {
    return null
  }
}

/** Normalize one WeixinMessage into the platform-neutral InboundMessage. */
export function normalizeIlinkMessage(message) {
  if (!message || typeof message !== 'object') return null
  if (message.message_type !== 1) return null // 1 = user, 2 = bot
  if (message.message_state === 1) return null // generating: not a finished inbound message
  const messageId = message.message_id === undefined || message.message_id === null ? '' : String(message.message_id)
  const userId = typeof message.from_user_id === 'string' ? message.from_user_id : ''
  if (messageId === '' || userId === '') return null
  const item = Array.isArray(message.item_list)
    ? message.item_list.find(entry => entry?.type === 1 && typeof entry.text_item?.text === 'string')
    : undefined
  if (!item) return null
  // A finite but out-of-range timestamp (a malformed or hostile response)
  // makes toISOString throw; fall back to now instead of failing the whole
  // long-poll loop, because an escaping rejection there exits DSH.
  const receivedAt = safeIsoString(message.create_time_ms) ?? new Date().toISOString()
  return {
    key: messageId,
    platform: 'ilink',
    conversation: { id: userId, type: 'dm' },
    sender: { platformUserId: userId },
    text: item.text_item.text,
    replyTarget: {
      kind: 'ilink',
      userId,
      ...(typeof message.context_token === 'string' && message.context_token !== ''
        ? { contextToken: message.context_token }
        : {}),
    },
    receivedAt,
  }
}

/** `new Date(ms).toISOString()`, or null when `ms` is not a valid Date value. */
function safeIsoString(ms) {
  try {
    return new Date(ms).toISOString()
  } catch {
    return null
  }
}

export function createIlinkAdapter({
  loadCredentials,
  fetchImpl = fetch,
  log = () => {},
} = {}) {
  const clients = new Map() // botId -> { bot, status, onInbound, controller, timer }
  const seen = new Set() // process-local guard; durable dedupe lives in storage

  function body(extra) {
    return { ...extra, base_info: { channel_version: CHANNEL_VERSION, bot_agent: 'dsh-workspace-superagent' } }
  }

  async function post(path, payload, { token, signal } = {}) {
    const response = await fetchImpl(`${ILINK_BASE_URL}${path}`, {
      method: 'POST',
      headers: ilinkHeaders({ token }),
      body: JSON.stringify(payload),
      ...(signal ? { signal } : {}),
    })
    const text = await response.text()
    const data = parseIlinkJson(text) ?? {}
    if (!response.ok) throw new Error(`ilink: HTTP ${response.status} ${redact(text).slice(0, 200)}`)
    return data
  }

  function errorCode(data) {
    if (data?.ret !== undefined && data.ret !== 0) return data.ret
    if (data?.errcode !== undefined && data.errcode !== 0) return data.errcode
    return 0
  }

  async function loop(entry, bot, token) {
    const cursor = { value: '' }
    let pollTimeoutMs = DEFAULT_LONGPOLL_MS
    let delay = 5000
    while (clients.get(bot.botId) === entry) {
      const controller = new AbortController()
      entry.controller = controller
      let timedOut = false
      const timeout = setTimeout(() => { timedOut = true; controller.abort() }, pollTimeoutMs)
      timeout.unref?.()
      let data
      try {
        data = await post('/ilink/bot/getupdates', body({ get_updates_buf: cursor.value }), { token, signal: controller.signal })
      } catch (error) {
        clearTimeout(timeout)
        if (clients.get(bot.botId) !== entry) return
        // A client timeout is an empty long-poll result, not an error: poll
        // again with the same cursor without backing off.
        if (timedOut) continue
        log(`ilink ${bot.botId}: poll failed: ${redact(String(error?.message ?? error))}`)
        await wait(entry, delay)
        delay = Math.min(delay * 2, 60000)
        continue
      }
      clearTimeout(timeout)
      if (clients.get(bot.botId) !== entry) return
      const code = errorCode(data)
      if (code === -14) {
        entry.status = 'failed'
        log(`ilink ${bot.botId}: bot token is stale; scan the QR code again`)
        return
      }
      if (code !== 0) {
        log(`ilink ${bot.botId}: poll rejected: ${redact(JSON.stringify(data)).slice(0, 200)}`)
        await wait(entry, delay)
        delay = Math.min(delay * 2, 60000)
        continue
      }
      delay = 5000
      const suggested = Number(data.longpolling_timeout_ms)
      if (Number.isFinite(suggested) && suggested > 0) pollTimeoutMs = Math.min(Math.max(suggested + 10_000, 5_000), 120_000)
      if (typeof data.get_updates_buf === 'string' && data.get_updates_buf !== '') cursor.value = data.get_updates_buf
      for (const raw of Array.isArray(data.msgs) ? data.msgs : []) {
        // One malformed message must not end the loop for every later message.
        let message
        try {
          message = normalizeIlinkMessage(raw)
        } catch (error) {
          log(`ilink ${bot.botId}: dropped an unreadable message: ${redact(String(error?.message ?? error))}`)
          continue
        }
        if (!message) continue
        const seenKey = `${bot.botId}|${message.key}`
        if (seen.has(seenKey)) continue
        seen.add(seenKey)
        if (seen.size > 5000) seen.delete(seen.values().next().value)
        message.botId = bot.botId
        try {
          const result = entry.onInbound(message)
          if (result && typeof result.catch === 'function') result.catch(error => log(`ilink ${bot.botId}: inbound failed: ${redact(error?.message ?? error)}`))
        } catch (error) {
          log(`ilink ${bot.botId}: inbound failed: ${redact(error?.message ?? error)}`)
        }
      }
    }
  }

  async function wait(entry, ms) {
    await new Promise(resolve => {
      entry.wake = resolve
      entry.timer = setTimeout(resolve, ms)
      entry.timer.unref?.()
    })
    entry.wake = null
  }

  return {
    platform: 'ilink',

    async start(bot, onInbound) {
      if (clients.has(bot.botId)) return
      const entry = { bot, status: 'starting', onInbound, controller: null, timer: null, wake: null }
      clients.set(bot.botId, entry)
      let cred
      try {
        cred = await loadCredentials(bot)
      } catch (error) {
        entry.status = 'failed'
        log(`ilink ${bot.botId}: credentials unavailable: ${redact(error?.message ?? error)}`)
        return
      }
      const token = cred?.clientSecret || ''
      if (!token) {
        entry.status = 'failed'
        log(`ilink ${bot.botId}: bot token not configured`)
        return
      }
      try {
        await post('/ilink/bot/msg/notifystart', body({}), { token })
      } catch { /* lifecycle notification is best-effort */ }
      if (clients.get(bot.botId) !== entry) return
      entry.status = 'running'
      // The loop is detached, so its failure is reported here: the host turns
      // an unhandled rejection into a fatal process exit (issue #217).
      void loop(entry, bot, token).catch(error => {
        entry.status = 'failed'
        log(`ilink ${bot.botId}: poll loop failed: ${redact(String(error?.message ?? error))}`)
      })
    },

    async stop(botId) {
      const entry = clients.get(botId)
      if (!entry) return
      clients.delete(botId)
      if (entry.timer) clearTimeout(entry.timer)
      try { entry.wake?.() } catch {}
      try { entry.controller?.abort() } catch {}
      entry.status = 'stopped'
      try {
        const cred = await loadCredentials(entry.bot)
        if (cred?.clientSecret) await post('/ilink/bot/msg/notifystop', body({}), { token: cred.clientSecret })
      } catch { /* lifecycle notification is best-effort */ }
    },

    async send(bot, target, text) {
      if (target?.kind !== 'ilink' || !target.userId) throw new Error('ilink: reply target is not an iLink user')
      const cred = await loadCredentials(bot)
      const token = cred?.clientSecret || ''
      if (!token) throw new Error('ilink: bot token not configured')
      const data = await post('/ilink/bot/sendmessage', body({
        msg: {
          from_user_id: '',
          to_user_id: target.userId,
          client_id: randomUUID(),
          message_type: 2,
          message_state: 2,
          context_token: target.contextToken ?? '',
          item_list: [{ type: 1, text_item: { text } }],
        },
      }), { token })
      if (errorCode(data) !== 0) {
        throw new Error(`ilink: send failed: ${redact(JSON.stringify(data)).slice(0, 200)}`)
      }
      return { messageId: data?.message_id === undefined ? undefined : String(data.message_id), via: 'api' }
    },

    status(botId) {
      return clients.get(botId)?.status ?? 'stopped'
    },
  }
}
