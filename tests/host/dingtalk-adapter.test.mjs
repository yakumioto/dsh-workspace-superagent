import test from 'node:test'
import assert from 'node:assert/strict'
import { createDingtalkAdapter } from '../../src/host/im/dingtalk.ts'

function fakeClientFactory() {
  const calls = { ack: [], listeners: [], connects: 0 }
  const client = {
    connected: true, registered: false,
    registerCallbackListener(topic, cb) { calls.listeners.push({ topic, cb }) },
    async connect() { calls.connects += 1; client.connected = true },
    disconnect() { client.connected = false },
    socketCallBackResponse(key, result) { calls.ack.push({ key, result }) },
  }
  return { client, calls }
}

test('adapter ACKs before business handling and dedupes by frame messageId', async () => {
  const { client, calls } = fakeClientFactory()
  const adapter = createDingtalkAdapter({
    loadCredentials: async () => ({ clientId: 'id', clientSecret: 'secret' }),
    clientFactory: () => client,
  })
  const received = []
  let ackCountAtHandle = -1
  const bot = { botId: 'b1', platform: 'dingtalk', clientIdRef: 'C1', clientSecretRef: 'C2', allowedUsers: ['u1'], enabled: true }
  await adapter.start(bot, msg => { ackCountAtHandle = calls.ack.length; received.push(msg) })
  assert.equal(adapter.status('b1'), 'running')
  const listener = calls.listeners.find(l => l.topic === '/v1.0/im/bot/messages/get').cb
  const frame = (messageId, text = 'hi') => ({
    headers: { messageId },
    data: JSON.stringify({ msgtype: 'text', text: { content: text }, conversationId: 'c1', conversationType: '1', senderStaffId: 'u1', senderNick: 'A', robotCode: 'r1', sessionWebhook: 'http://hook', sessionWebhookExpiredTime: Date.now() + 60000 }),
  })
  listener(frame('m1'))
  assert.equal(calls.ack.length, 1)
  assert.equal(calls.ack[0].key, 'm1')
  assert.equal(ackCountAtHandle, 1)
  assert.equal(received.length, 1)
  listener(frame('m1'))
  assert.equal(calls.ack.length, 2)
  assert.equal(received.length, 1)
  listener(frame('m2', 'second'))
  assert.equal(received.length, 2)
  assert.equal(received[1].key, 'm2')
  await adapter.stop('b1')
  assert.equal(adapter.status('b1'), 'stopped')
})

test('adapter rejects connect failure with failed status and does not call onInbound for non-text', async () => {
  const { client } = fakeClientFactory()
  client.connected = false
  const adapter = createDingtalkAdapter({ loadCredentials: async () => ({ clientId: 'id', clientSecret: 's' }), clientFactory: () => client })
  // keep retry timers from leaking in the test
  client.connect = async () => { client.connected = false }
  await adapter.start({ botId: 'b2' }, () => {})
  assert.equal(adapter.status('b2'), 'failed')
  await adapter.stop('b2')
  const { client: c2, calls: calls2 } = fakeClientFactory()
  const adapter2 = createDingtalkAdapter({ loadCredentials: async () => ({ clientId: 'id', clientSecret: 's' }), clientFactory: () => c2 })
  const got = []
  await adapter2.start({ botId: 'b3' }, m => got.push(m))
  const listener = calls2.listeners[0].cb
  listener({ headers: { messageId: 'm3' }, data: JSON.stringify({ msgtype: 'picture', text: { content: '' } }) })
  assert.equal(got.length, 0)
  assert.equal(calls2.ack.length, 1) // still ACKs
  await adapter2.stop('b3')
})
