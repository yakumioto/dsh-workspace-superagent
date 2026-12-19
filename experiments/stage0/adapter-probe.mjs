// E4 supplement: exercise the planned DingTalk ImAdapter contract against the
// real dingtalk-stream SDK, with a fake socket (no platform credentials).
import http from 'node:http'
import { DWClient, TOPIC_ROBOT } from 'dingtalk-stream'

// --- tiny fake reply endpoint standing in for sessionWebhook ---
const replies = []
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => { body += c })
  req.on('end', () => {
    replies.push({ method: req.method, url: req.url, body: JSON.parse(body || '{}') })
    res.setHeader('content-type', 'application/json')
    res.end('{"errcode":0,"errmsg":"ok"}')
  })
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
const webhookBase = `http://127.0.0.1:${server.address().port}`

function createAdapter({ clientId, clientSecret }) {
  const client = new DWClient({ clientId, clientSecret })
  const sentFrames = []
  client.socket = { send: (raw) => sentFrames.push(JSON.parse(raw)), removeAllListeners() {}, close() {}, on() {}, readyState: 3 }
  const seen = new Map()
  const queue = []
  let onInbound = () => {}
  let stopped = false

  client.registerCallbackListener(TOPIC_ROBOT, (msg) => {
    // Normalize from the Stream frame: key = frame headers.messageId,
    // identity = senderStaffId, replyTarget = sessionWebhook + expiry.
    let payload = {}
    try { payload = JSON.parse(msg.data) } catch {}
    const key = msg.headers.messageId
    // ACK first, then hand to the async queue (never await business work here).
    client.socketCallBackResponse(key, 'OK')
    if (seen.has(key)) return
    seen.set(key, Date.now())
    queue.push({
      key,
      platform: 'dingtalk',
      conversation: { id: payload.conversationId, type: payload.conversationType === '1' ? 'dm' : 'group' },
      sender: { platformUserId: payload.senderStaffId, displayName: payload.senderNick },
      text: payload.text?.content ?? '',
      replyTarget: { kind: 'dingtalk-session-webhook', url: payload.sessionWebhook, expiresAt: payload.sessionWebhookExpiredTime, robotCode: payload.robotCode },
      receivedAt: new Date().toISOString(),
    })
  })

  async function send(target, text) {
    if (target.expiresAt <= Date.now()) {
      return { via: 'fallback-api', note: 'sessionWebhook expired; must use robot/oToMessages or groupMessages API' }
    }
    const response = await fetch(target.url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ msgtype: 'text', text: { content: text } }),
    })
    return { via: 'sessionWebhook', status: response.status }
  }

  return {
    client, sentFrames, seen, queue,
    setOnInbound: (fn) => { onInbound = fn },
    async start() {
      // Business consumer: runs asynchronously after ACK.
      ;(async () => {
        while (!stopped) {
          if (queue.length === 0) { await new Promise(r => setTimeout(r, 5)); continue }
          const msg = queue.shift()
          await onInbound(msg)
        }
      })()
    },
    async stop() { stopped = true; client.disconnect() },
    send,
  }
}

const adapter = createAdapter({ clientId: 'e0-probe-appkey', clientSecret: 'e0-probe-secret' })
const received = []
const ackBeforeHandle = []
const sendResults = []
adapter.setOnInbound(async (msg) => {
  const ackCountWhenHandled = adapter.sentFrames.length
  ackBeforeHandle.push({ key: msg.key, ackCountWhenHandled })
  received.push(msg)
  sendResults.push({ key: msg.key, result: await adapter.send(msg.replyTarget, `echo:${msg.text}`) })
})
await adapter.start()

// key order check: normalize dedupe
const payload = {
  msgtype: 'text', text: { content: 'hello e0' }, msgId: 'msg-business-1',
  conversationId: 'cid-1', conversationType: '1',
  senderStaffId: 'user-001', senderNick: 'tester', robotCode: 'dingrobot1',
  sessionWebhook: `${webhookBase}/robot/sendBySession?session=abc`,
  sessionWebhookExpiredTime: Date.now() + 3600_000,
}
const frame = (messageId, extra = {}) => JSON.stringify({
  specVersion: '1.0', type: 'CALLBACK',
  headers: { appId: 'app', connectionId: 'conn', contentType: 'application/json', messageId, time: String(Date.now()), topic: TOPIC_ROBOT },
  data: JSON.stringify({ ...payload, ...extra }),
})
adapter.client.onDownStream(frame('frame-msg-001'))
adapter.client.onDownStream(frame('frame-msg-001')) // redelivery: must be ignored
// different sender text for a second distinct message
adapter.client.onDownStream(frame('frame-msg-002', { text: { content: 'second' }, senderStaffId: 'user-002' }))
// expired sessionWebhook => fallback marker
adapter.client.onDownStream(frame('frame-msg-003', { text: { content: 'expired' }, sessionWebhookExpiredTime: Date.now() - 1000 }))

await new Promise(r => setTimeout(r, 400))
await adapter.stop()
server.close()

console.log(JSON.stringify({
  sdkVersion: '2.1.6-beta.1',
  ackFrames: adapter.sentFrames.map(f => ({ messageId: f.headers.messageId, code: f.code })),
  received: received.map(m => ({ key: m.key, user: m.sender.platformUserId, text: m.text, replyTargetKind: m.replyTarget.kind })),
  dedupedKeys: [...adapter.seen.keys()],
  replyCount: replies.length,
  replies: replies.map(r => ({ url: r.url, body: r.body })),
  ackBeforeBusinessHandler: ackBeforeHandle,
  sendResults,
  expiredFallback: sendResults.find(r => r.key === 'frame-msg-003'),
  note: 'offline: SDK frame processing + adapter contract only; no DingTalk gateway connection',
}, null, 1))
