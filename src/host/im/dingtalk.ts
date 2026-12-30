// DingTalk Stream adapter (enterprise internal app robot). One DWClient per
// bot; ACK is sent synchronously inside the callback before any business
// handling, dedupe key is the Stream frame's `headers.messageId`, and the
// reply target is the payload's sessionWebhook with an active-send fallback.
import { DWClient, TOPIC_ROBOT } from 'dingtalk-stream'
import type { DWClientDownStream } from 'dingtalk-stream'
import { redact } from '../util/redact.ts'
import type { BotBinding } from '../core/records.ts'
import type {
  DingtalkReplyTarget,
  ImAdapter,
  ImBotStatus,
  ImCredentials,
  ImInboundHandler,
  ImInboundMessage,
  ImMessage,
  ImReplyTarget,
  ImSendResult,
} from './types.ts'

const ROBOT_TOPIC = TOPIC_ROBOT

/** The Stream frame fields the adapter reads; the SDK frame is a superset. */
interface DingtalkFrame {
  headers: { messageId: string }
  data?: string
}

/** The robot message payload carried in a frame's `data` JSON. */
interface DingtalkPayload {
  msgtype?: string
  text?: { content?: string }
  conversationType?: string | number
  conversationId?: string
  conversationTitle?: string
  senderStaffId?: string
  senderId?: string
  senderNick?: string
  sessionWebhook?: string
  sessionWebhookExpiredTime?: string | number
  robotCode?: string
}

/** The `gettoken` response body. */
interface DingtalkTokenResponse {
  access_token?: string
}

/** The active-send response body, which reports the message key as `processQueryKey`. */
interface DingtalkActiveSendResponse {
  processQueryKey?: string
}

/** The sessionWebhook reply acknowledgement. */
interface DingtalkWebhookAck {
  errcode?: number
  processQueryKey?: string
}

/** The DWClient subset the adapter drives so a fake can stand in for the SDK. */
interface DingtalkClient {
  connected: boolean
  registerCallbackListener(topic: string, callback: (frame: DWClientDownStream) => void): unknown
  connect(): Promise<void>
  disconnect(): void
  socketCallBackResponse(messageId: string, result: unknown): void
}

/** The options the adapter hands the SDK's DWClient constructor. */
type DingtalkClientOptions = ConstructorParameters<typeof DWClient>[0]

/** One running bot: its client, connection status and retry timer. */
interface ClientEntry {
  bot: BotBinding
  status: ImBotStatus
  onInbound: ImInboundHandler
  client: DingtalkClient | null
  timer: ReturnType<typeof setTimeout> | null
}

/** Whether a JSON value is an object we can read named fields from. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** A thrown value's message when it has one, otherwise the value itself. */
function errorDetail(error: unknown): unknown {
  if (isRecord(error) && error.message !== undefined && error.message !== null) return error.message
  return error
}

/** What Dingtalk adapter options accept. */
interface DingtalkAdapterOptions {
  loadCredentials: (bot: BotBinding) => Promise<ImCredentials> | ImCredentials
  fetchImpl?: typeof fetch
  log?: (line: string) => void
  clientFactory?: (options: DingtalkClientOptions) => DingtalkClient
}

/** Turn a Stream robot frame into the platform-neutral message. */
export function normalizeDingtalkFrame(frame: DingtalkFrame): ImMessage | null {
  let payload: DingtalkPayload = {}
  try { payload = JSON.parse(frame.data ?? '{}') as DingtalkPayload } catch { payload = {} }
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

/** Create the DingTalk adapter (one Stream client per bot). */
export function createDingtalkAdapter({
  loadCredentials,
  fetchImpl = fetch,
  log = () => {},
  clientFactory = options => new DWClient(options),
}: DingtalkAdapterOptions): ImAdapter & { setStatus(botId: string, status: ImBotStatus): void } {
  const clients = new Map<string, ClientEntry>() // botId -> { client, bot, status, onInbound, timer }
  const seen = new Set<string>() // process-local secondary guard; durable dedupe lives in storage

  async function getAccessToken(cred: ImCredentials): Promise<string> {
    const response = await fetchImpl(`https://oapi.dingtalk.com/gettoken?appkey=${encodeURIComponent(String(cred.clientId))}&appsecret=${encodeURIComponent(String(cred.clientSecret))}`)
    const data = await response.json() as DingtalkTokenResponse | null
    if (!data?.access_token) throw new Error('dingtalk: access token request failed')
    return data.access_token
  }

  async function sendActive(cred: ImCredentials, target: DingtalkReplyTarget, text: string): Promise<ImSendResult> {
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
    const data = await response.json().catch(() => ({})) as DingtalkActiveSendResponse
    if (!response.ok) throw new Error(`dingtalk active send failed: HTTP ${response.status} ${redact(JSON.stringify(data)).slice(0, 200)}`)
    return { messageId: data.processQueryKey, via: 'api' }
  }

  return {
    platform: 'dingtalk' as const,

    async start(bot: BotBinding, onInbound: ImInboundHandler): Promise<void> {
      if (clients.has(bot.botId)) return
      const entry: ClientEntry = { bot, status: 'starting', onInbound, client: null, timer: null }
      clients.set(bot.botId, entry)
      let cred: ImCredentials | undefined
      try {
        cred = await loadCredentials(bot)
        if (!cred?.clientId || !cred?.clientSecret) throw new Error('dingtalk credentials not configured')
      } catch (error) {
        entry.status = 'failed'
        log(`dingtalk ${bot.botId}: credentials unavailable: ${redact(errorDetail(error))}`)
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
          if (first !== undefined) seen.delete(first)
        }
        const inbound: ImInboundMessage = Object.assign(message, { botId: bot.botId })
        try {
          const result = onInbound(inbound)
          if (result && typeof result.catch === 'function') result.catch((error: unknown) => log(`dingtalk ${bot.botId}: inbound failed: ${redact(errorDetail(error))}`))
        } catch (error) {
          log(`dingtalk ${bot.botId}: inbound failed: ${redact(errorDetail(error))}`)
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
        const retry = async (): Promise<void> => {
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

    async stop(botId: string): Promise<void> {
      const entry = clients.get(botId)
      if (!entry) return
      clients.delete(botId)
      if (entry.timer) clearTimeout(entry.timer)
      try { entry.client?.disconnect() } catch {}
      entry.status = 'stopped'
    },

    async send(bot: BotBinding, target: ImReplyTarget | undefined, text: string): Promise<ImSendResult> {
      const cred = await loadCredentials(bot)
      const dingtalkTarget: DingtalkReplyTarget | null = target?.kind === 'dingtalk' ? target : null
      if (dingtalkTarget && dingtalkTarget.url && dingtalkTarget.expiresAt > Date.now()) {
        try {
          const response = await fetchImpl(dingtalkTarget.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ msgtype: 'text', text: { content: text } }),
          })
          const data = await response.json().catch(() => ({})) as DingtalkWebhookAck
          if (response.ok && (data.errcode === undefined || data.errcode === 0)) {
            return { messageId: data.processQueryKey, via: 'sessionWebhook' }
          }
        } catch { /* fall through to active send */ }
      }
      if (!dingtalkTarget?.robotCode || !dingtalkTarget?.conversationId) throw new Error('dingtalk reply target cannot fall back to active send')
      return sendActive(cred, dingtalkTarget, text)
    },

    status(botId: string): ImBotStatus {
      return clients.get(botId)?.status ?? 'stopped'
    },

    setStatus(botId: string, status: ImBotStatus): void {
      const entry = clients.get(botId)
      if (entry) entry.status = status
    },
  }
}
