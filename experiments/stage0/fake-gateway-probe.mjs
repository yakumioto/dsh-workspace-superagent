// Offline end-to-end over a real WebSocket: fake DingTalk Stream gateway (local
// ws server) + real DWClient.connect(), but getEndpoint() is stubbed so no
// platform credentials or outbound calls are needed.
import { WebSocketServer } from 'ws'
import { DWClient, TOPIC_ROBOT } from 'dingtalk-stream'

const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
await new Promise(r => server.on('listening', r))
const port = server.address().port

const receivedFromClient = []
const client = new DWClient({ clientId: 'e0-fake-appkey', clientSecret: 'e0-fake-secret' })
client.config.autoReconnect = false
client.config.keepAlive = false
// Stub the gateway handshake: the real SDK would POST /v1.0/gateway/connections/open.
client.getEndpoint = async function () { this.dw_url = `ws://127.0.0.1:${port}`; return this }

const inbound = []
client.registerCallbackListener(TOPIC_ROBOT, (msg) => {
  // adapter: ACK first via the socket, then hand off to async queue.
  client.socketCallBackResponse(msg.headers.messageId, 'OK')
  inbound.push(msg.headers.messageId)
})

server.on('connection', (sock) => {
  sock.on('message', (raw) => receivedFromClient.push(JSON.parse(raw.toString())))
  sock.send(JSON.stringify({ type: 'SYSTEM', headers: { topic: 'CONNECTED' }, data: '' }))
  sock.send(JSON.stringify({
    specVersion: '1.0', type: 'CALLBACK',
    headers: { appId: 'app', connectionId: 'c1', contentType: 'application/json', messageId: 'ws-frame-001', time: String(Date.now()), topic: TOPIC_ROBOT },
    data: JSON.stringify({ msgtype: 'text', text: { content: 'over websocket' }, msgId: 'biz-1', conversationId: 'cid-1', conversationType: '1', senderStaffId: 'u1', senderNick: 'n', robotCode: 'r1', sessionWebhook: 'https://example.invalid/hook', sessionWebhookExpiredTime: Date.now() + 60000 }),
  }))
})

await client.connect()
await new Promise(r => setTimeout(r, 300))
const result = {
  sdkVersion: '2.1.6-beta.1',
  wsConnected: client.connected,
  inboundKeysOverWs: inbound,
  ackFramesFromClient: receivedFromClient.map(f => ({ type: f.type, code: f.code, messageId: f.headers?.messageId, data: f.data })),
  note: 'fake local gateway; getEndpoint stubbed; real SDK WebSocket/ACK path exercised, platform auth not exercised',
}
client.disconnect()
server.close()
console.log(JSON.stringify(result, null, 1))
process.exit(0)
