// @ts-nocheck
// DingTalk Stream adapter (enterprise internal app robot). One DWClient per
// bot; ACK is sent synchronously inside the callback before any business
// handling, dedupe key is the Stream frame's `headers.messageId`, and the
// reply target is the payload's sessionWebhook with an active-send fallback.
import { DWClient, TOPIC_ROBOT } from 'dingtalk-stream'
import { redact } from '../util/redact.ts'

const ROBOT_TOPIC = TOPIC_ROBOT

export function normalizeDingtalkFrame(frame) {
  let payload = {}
  try { payload = JSON.parse(frame.data ?? '{}') } catch { payload = {} }
  const messageId = frame.headers?.messageId
  if (!messageId) return null
  if (payload.msgtype && payload.msgtype !== 'text') return null
  const text = payload.text?.content ?? ''
  const type = payload.conversationType === '1' || payload.conversationType === 1 ? 'dm' : 'group'
  return {
    key: messageId,
    platform: 'dingtalk',
    conversation: {
      id: payload.conversationId ?? '',
      type,
      ...(payload.conversationTitle ? { title: payload.conversationTitle } : {}),
    },
    sender: { platformUserId: payload.senderStaffId ?? payload.senderId ?? '', displayName: payload.senderNick },
    text,
    replyTarget: {
      kind: 'dingtalk',
      url: payload.sessionWebhook,
      expiresAt: Number(payload.sessionWebhookExpiredTime ?? 0),
      conversationId: payload.conversationId,
      conversationType: type,
      senderId: payload.senderStaffId,
      robotCode: payload.robotCode,
    },
    receivedAt: new Date().toISOString(),
  }
}

export function createDingtalkAdapter({ loadCredentials, fetchImpl = fetch, log = () => {}, clientFactory = opts => new DWClient(opts) }) {
  const clients = new Map() // botId -> { client, bot, status, onInbound, timer }
  const seen = new Set() // process-local secondary guard; durable dedupe lives in storage

  async function getAccessToken(cred) {
    const response = await fetchImpl(`https://oapi.dingtalk.com/gettoken?appkey=${encodeURIComponent(cred.clientId)}&appsecret=${encodeURIComponent(cred.clientSecret)}`)
    const data = await response.json()
    if (!data?.access_token) throw new Error('dingtalk: access token request failed')
    return data.access_token
  }

  async function sendActive(cred, target, text) {
    const token = await getAccessToken(cred)
    const msgParam = JSON.stringify({ content: text })
    const url = target.conversationType === 'group'
      ? 'https://api.dingtalk.com/v1.0/robot/groupMessages/send'
      : 'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend'
    const body = target.conversationType === 'group'
      ? { robotCode: target.robotCode, openConversationId: target.conversationId, msgKey: 'sampleText', msgParam }
      : { robotCode: target.robotCode, userIds: [target.senderId], msgKey: 'sampleText', msgParam }
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-acs-dingtalk-access-token': token },
      body: JSON.stringify(body),
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(`dingtalk active send failed: HTTP ${response.status} ${redact(JSON.stringify(data)).slice(0, 200)}`)
    return { messageId: data.processQueryKey, via: 'api' }
  }

  return {
    platform: 'dingtalk',

    async start(bot, onInbound) {
      if (clients.has(bot.botId)) return
      const entry = { bot, status: 'starting', onInbound, client: null, timer: null }
      clients.set(bot.botId, entry)
      let cred
      try {
        cred = await loadCredentials(bot)
        if (!cred?.clientId || !cred?.clientSecret) throw new Error('dingtalk credentials not configured')
      } catch (error) {
        entry.status = 'failed'
        log(`dingtalk ${bot.botId}: credentials unavailable: ${redact(error?.message ?? error)}`)
        return
      }
      const client = clientFactory({ clientId: cred.clientId, clientSecret: cred.clientSecret, keepAlive: true })
      entry.client = client
      client.registerCallbackListener(ROBOT_TOPIC, (frame) => {
        // ACK first, synchronously: business work happens later in the queue.
        try { client.socketCallBackResponse(frame.headers.messageId, 'OK') } catch { /* socket gone */ }
        const message = normalizeDingtalkFrame(frame)
        if (!message) return
        if (seen.has(message.key)) return
        seen.add(message.key)
        if (seen.size > 5000) {
          const first = seen.values().next().value
          seen.delete(first)
        }
        message.botId = bot.botId
        try {
          const result = onInbound(message)
          if (result && typeof result.catch === 'function') result.catch(error => log(`dingtalk ${bot.botId}: inbound failed: ${redact(error?.message ?? error)}`))
        } catch (error) {
          log(`dingtalk ${bot.botId}: inbound failed: ${redact(error?.message ?? error)}`)
        }
      })
      try {
        await client.connect()
      } catch { /* connect resolves silently on bad credentials; inspect connected */ }
      if (client.connected) {
        entry.status = 'running'
      } else {
        // connect() resolved but no socket; retry with backoff while the bot stays enabled.
        entry.status = 'failed'
        let delay = 5000
        const retry = async () => {
          if (clients.get(bot.botId) !== entry) return
          try { await client.connect() } catch {}
          if (client.connected) { entry.status = 'running'; entry.timer = null; return }
          delay = Math.min(delay * 2, 60000)
          entry.timer = setTimeout(() => { void retry() }, delay)
          entry.timer.unref?.()
        }
        entry.timer = setTimeout(() => { void retry() }, delay)
        entry.timer.unref?.()
      }
    },

    async stop(botId) {
      const entry = clients.get(botId)
      if (!entry) return
      clients.delete(botId)
      if (entry.timer) clearTimeout(entry.timer)
      try { entry.client?.disconnect() } catch {}
      entry.status = 'stopped'
    },

    async send(bot, target, text) {
      const cred = await loadCredentials(bot)
      if (target?.kind === 'dingtalk' && target.url && target.expiresAt > Date.now()) {
        try {
          const response = await fetchImpl(target.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ msgtype: 'text', text: { content: text } }),
          })
          const data = await response.json().catch(() => ({}))
          if (response.ok && (data.errcode === undefined || data.errcode === 0)) {
            return { messageId: data?.processQueryKey, via: 'sessionWebhook' }
          }
        } catch { /* fall through to active send */ }
      }
      if (!target?.robotCode || !target?.conversationId) throw new Error('dingtalk reply target cannot fall back to active send')
      return sendActive(cred, target, text)
    },

    status(botId) {
      return clients.get(botId)?.status ?? 'stopped'
    },

    setStatus(botId, status) {
      const entry = clients.get(botId)
      if (entry) entry.status = status
    },
  }
}
