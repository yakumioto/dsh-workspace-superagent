// E4 live probe: connect the real DingTalk Stream gateway, wait for one real
// bot message, ACK it, then reply asynchronously through its sessionWebhook.
// Credentials come from /tmp/e0-dsh/dingtalk.json ({clientId, clientSecret}),
// never printed or written into the result.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
const require = createRequire('/tmp/e0-dsh/imtest/')
const { DWClient, TOPIC_ROBOT } = require('dingtalk-stream')

const cred = JSON.parse(readFileSync('/tmp/e0-dsh/dingtalk.json', 'utf8'))
const outPath = '/tmp/e0-dsh/dingtalk-live-result.json'
const result = {
  startedAt: new Date().toISOString(),
  sdk: 'dingtalk-stream@2.1.6-beta.1',
  events: [],
}
const save = () => writeFileSync(outPath, JSON.stringify(result, null, 1))

const client = new DWClient({ clientId: cred.clientId, clientSecret: cred.clientSecret })
client.config.autoReconnect = false
client.config.keepAlive = true
client.debug = false

const inbound = []
client.registerCallbackListener(TOPIC_ROBOT, async (msg) => {
  // ACK immediately, before any business work.
  client.socketCallBackResponse(msg.headers.messageId, 'OK')
  let payload = {}
  try { payload = JSON.parse(msg.data) } catch {}
  const rec = {
    at: new Date().toISOString(),
    frameMessageId: msg.headers.messageId,
    msgId: payload.msgId ?? null,
    senderStaffId: payload.senderStaffId ?? null,
    senderNick: payload.senderNick ?? null,
    conversationId: payload.conversationId ?? null,
    conversationType: payload.conversationType ?? null,
    robotCode: payload.robotCode ?? null,
    text: payload.text?.content ?? null,
    hasSessionWebhook: typeof payload.sessionWebhook === 'string',
    conversationTitle: payload.conversationTitle ?? null,
    sessionWebhookExpiredTime: payload.sessionWebhookExpiredTime ?? null,
    reply: null,
  }
  result.events.push(rec)
  if (inbound.length >= 5) return // enough for one run
  inbound.push(rec)
  save()
  // Async reply via sessionWebhook (text).
  const webhook = payload.sessionWebhook
  if (typeof webhook === 'string') {
    try {
      const res = await fetch(webhook, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ msgtype: 'text', text: { content: 'e0-stage0 ACK ok: ' + (payload.text?.content ?? '') } }),
      })
      rec.reply = { via: 'sessionWebhook', status: res.status, body: (await res.text()).slice(0, 200) }
    } catch (e) { rec.reply = { via: 'sessionWebhook', error: String(e?.message ?? e) } }
    save()
  }
})

function finish(code) {
  result.finishedAt = new Date().toISOString()
  result.connected = client.connected
  result.registered = client.registered
  save()
  try { client.disconnect() } catch {}
  setTimeout(() => process.exit(code), 300)
}

await client.connect()
result.afterConnect = { connected: client.connected, registered: client.registered, ms: 0 }
save()
if (!client.connected) { result.error = 'connect() did not reach connected=true (check credentials / gateway)'; finish(2) }
else {
  // Wait up to 120s for a real message.
  const t0 = Date.now()
  while (Date.now() - t0 < 300000) {
    if (result.events.some(e => e.reply !== null)) break
    await new Promise(r => setTimeout(r, 500))
  }
  result.waitedMs = Date.now() - t0
  result.gotRealMessage = result.events.length > 0
  result.replySentAndWebhookAnswered = result.events.some(e => e.reply && e.reply.status === 200)
  finish(result.gotRealMessage ? 0 : 3)
}
