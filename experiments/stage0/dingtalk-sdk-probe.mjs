// Local, offline probe of dingtalk-stream (2.1.6-beta.1) callback semantics,
// no platform credentials needed: drive DWClient.onDownStream with a synthetic
// CALLBACK frame and observe what the SDK sends back on its socket.
import { DWClient, TOPIC_ROBOT } from 'dingtalk-stream'

function makeClient() {
  const c = new DWClient({ clientId: 'e0-probe-appkey', clientSecret: 'e0-probe-secret' })
  const sent = []
  c.socket = { send: (raw) => sent.push(JSON.parse(raw)) }
  return { c, sent }
}

// 1. CALLBACK: handler must ACK explicitly via socketCallBackResponse(headers.messageId).
const { c: c1, sent: sent1 } = makeClient()
const inbound = []
c1.registerCallbackListener(TOPIC_ROBOT, (msg) => {
  inbound.push(msg)
  c1.socketCallBackResponse(msg.headers.messageId, { ok: true })
})
const payload = {
  msgtype: 'text', text: { content: 'hello e0' }, msgId: 'msg-business-1',
  conversationId: 'cid-1', conversationType: '1',
  senderStaffId: 'user-001', senderNick: 'tester', senderId: 'encrypted-id',
  robotCode: 'dingrobot1',
  sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=abc',
  sessionWebhookExpiredTime: 1893456000000,
}
const frame = (messageId) => JSON.stringify({
  specVersion: '1.0', type: 'CALLBACK',
  headers: { appId: 'app', connectionId: 'conn', contentType: 'application/json', messageId, time: String(Date.now()), topic: TOPIC_ROBOT },
  data: JSON.stringify(payload),
})
c1.onDownStream(frame('frame-msg-001'))
c1.onDownStream(frame('frame-msg-001')) // redelivery: same messageId

const { c: c2, sent: sent2 } = makeClient()
let cb2seen = false
c2.registerCallbackListener(TOPIC_ROBOT, () => { cb2seen = true })
c2.onDownStream(frame('frame-no-ack'))

const { c: c3, sent: sent3 } = makeClient()
c3.registerAllEventListener(() => ({ status: 'SUCCESS' }))
c3.onDownStream(JSON.stringify({
  specVersion: '1.0', type: 'EVENT',
  headers: { appId: 'app', connectionId: 'conn', contentType: 'application/json', messageId: 'event-msg-1', time: String(Date.now()), topic: 'user_add_org' },
  data: JSON.stringify({}),
}))

console.log(JSON.stringify({
  sdkVersion: '2.1.6-beta.1',
  callbackTopic: TOPIC_ROBOT,
  subscriptions: c1.getConfig().subscriptions,
  callback: {
    inboundKeys: inbound.map(m => m.headers.messageId),
    ackCount: sent1.length,
    ackFrames: sent1.map(s => ({ code: s.code, messageId: s.headers.messageId, data: s.data })),
    redeliverySameKey: inbound[0]?.headers.messageId === inbound[1]?.headers.messageId,
  },
  callbackWithoutAck: { received: cb2seen, sentCount: sent2.length },
  eventAutoAck: { sent: sent3.map(s => s.headers.messageId), data: sent3[0]?.data },
  payloadIdentity: {
    senderStaffId: payload.senderStaffId, senderNick: payload.senderNick,
    conversationId: payload.conversationId, conversationType: payload.conversationType,
    sessionWebhook: payload.sessionWebhook, sessionWebhookExpiredTime: payload.sessionWebhookExpiredTime,
    msgId: payload.msgId,
  },
  scope: 'offline SDK behavior only; live Stream connect/auth not exercised (no DingTalk app credentials)',
}, null, 1))
