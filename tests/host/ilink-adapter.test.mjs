import test from 'node:test'
import assert from 'node:assert/strict'
import { createIlinkAdapter, normalizeIlinkMessage, parseIlinkJson } from '../../src/host/im/ilink.ts'
import { normalizeDraft } from '../../src/host/admin.ts'

const tick = async (n = 4) => {
  for (let i = 0; i < n; i += 1) await new Promise(resolve => setTimeout(resolve, 0))
}

const aborted = () => Object.assign(new Error('aborted'), { name: 'AbortError' })

function textResponse(text, { ok = true, status = 200 } = {}) {
  return { ok, status, async text() { return text } }
}

const USER_MESSAGE = (messageId) =>
  `{"message_id":${messageId},"from_user_id":"u1@im.wechat","to_user_id":"bot@im.bot","message_type":1,"message_state":2,"context_token":"ctx-1","create_time_ms":1766300000000,"item_list":[{"type":1,"text_item":{"text":"你好"}}]}`

function pollingFetch({ updates, send = '{"ret":0,"message_id":18446744073709551615}', onPoll } = {}) {
  const calls = []
  let polls = 0
  const fetchImpl = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : undefined
    calls.push({ url, method: options.method, headers: options.headers ?? {}, body, signal: options.signal })
    if (url.endsWith('/ilink/bot/msg/notifystart') || url.endsWith('/ilink/bot/msg/notifystop')) {
      return textResponse('{"ret":0}')
    }
    if (url.endsWith('/ilink/bot/getupdates')) {
      polls += 1
      if (onPoll) return await onPoll(polls, options)
      if (polls > 1) {
        return await new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(aborted()))
        })
      }
      return textResponse(updates ?? '{"ret":0,"msgs":[],"get_updates_buf":""}')
    }
    if (url.endsWith('/ilink/bot/sendmessage')) return textResponse(send)
    throw new Error(`unexpected url ${url}`)
  }
  return { fetchImpl, calls }
}

test('parseIlinkJson keeps uint64 ids as strings and normalizeIlinkMessage extracts a direct text message', () => {
  const parsed = parseIlinkJson(`{"ret":0,"message_id":18446744073709551615,"msg":{"message_id":12345678901234567890,"item_list":[{"msg_id":9007199254740993}]}}`)
  assert.equal(parsed.message_id, '18446744073709551615')
  assert.equal(parsed.msg.message_id, '12345678901234567890')
  assert.equal(parsed.msg.item_list[0].msg_id, '9007199254740993')
  assert.equal(parseIlinkJson('not json'), null)

  const message = normalizeIlinkMessage(JSON.parse('{"message_id":"42","from_user_id":"u1@im.wechat","message_type":1,"context_token":"ctx-1","create_time_ms":1766300000000,"item_list":[{"type":1,"text_item":{"text":"你好"}}]}'))
  assert.equal(message.key, '42')
  assert.equal(message.platform, 'ilink')
  assert.deepEqual(message.conversation, { id: 'u1@im.wechat', type: 'dm' })
  assert.deepEqual(message.sender, { platformUserId: 'u1@im.wechat' })
  assert.equal(message.text, '你好')
  assert.deepEqual(message.replyTarget, { kind: 'ilink', userId: 'u1@im.wechat', contextToken: 'ctx-1' })
  assert.equal(message.receivedAt, new Date(1766300000000).toISOString())

  assert.equal(normalizeIlinkMessage({ message_id: 1, from_user_id: 'u', item_list: [{ type: 2, image_item: {} }] }), null)
  assert.equal(normalizeIlinkMessage({ message_id: 1, from_user_id: 'u', message_type: 2, item_list: [{ type: 1, text_item: { text: 'self' } }] }), null)
  assert.equal(normalizeIlinkMessage({ from_user_id: 'u', message_type: 1, item_list: [{ type: 1, text_item: { text: 'no id' } }] }), null)
  assert.equal(normalizeIlinkMessage({ message_id: 1, from_user_id: 'u', message_type: 1, message_state: 1, item_list: [{ type: 1, text_item: { text: 'generating' } }] }), null)
})

// A malformed or hostile payload must never break the long-poll loop: the loop
// is detached, so a rejection escaping it reaches the host's process-level
// handler and exits DSH (issue #217).
test('an out-of-range create_time_ms is normalized instead of throwing out of the long-poll loop', async () => {
  const message = normalizeIlinkMessage({
    message_id: '7', from_user_id: 'u1@im.wechat', message_type: 1, create_time_ms: 1e20,
    item_list: [{ type: 1, text_item: { text: '你好' } }],
  })
  assert.equal(message.key, '7')
  assert.ok(Number.isFinite(Date.parse(message.receivedAt)), 'receivedAt is still a valid timestamp')

  const inbound = []
  const { fetchImpl } = pollingFetch({
    updates: `{"ret":0,"msgs":[{"message_id":"8","from_user_id":"u1@im.wechat","message_type":1,"create_time_ms":1e20,"item_list":[{"type":1,"text_item":{"text":"还在"}}]}],"get_updates_buf":"b1"}`,
  })
  const adapter = createIlinkAdapter({
    loadCredentials: async () => ({ clientId: 'bot@im.bot', clientSecret: 'TOKEN' }),
    fetchImpl,
  })
  await adapter.start({ botId: 'b1', platform: 'ilink', clientId: 'bot@im.bot', clientSecret: 'TOKEN', enabled: true }, message => { inbound.push(message) })
  await tick()
  await adapter.stop('b1')
  assert.deepEqual(inbound.map(m => m.text), ['还在'], 'a bad timestamp drops nothing')
})

test('adapter long-polls getupdates with bot auth, advances the cursor, and delivers normalized inbound', async () => {
  const { fetchImpl, calls } = pollingFetch({
    updates: `{"ret":0,"msgs":[${USER_MESSAGE('18446744073709551615')}],"get_updates_buf":"cursor-1"}`,
  })
  const adapter = createIlinkAdapter({ loadCredentials: async () => ({ clientId: 'bot@im.bot', clientSecret: 'TOKEN' }), fetchImpl })
  const received = []
  const bot = { botId: 'b1', platform: 'ilink', clientId: 'bot@im.bot', clientSecret: 'TOKEN', enabled: true }
  await adapter.start(bot, msg => { received.push(msg) })
  await tick()
  assert.equal(adapter.status('b1'), 'running')
  assert.equal(received.length, 1)
  assert.equal(received[0].botId, 'b1')
  assert.equal(received[0].key, '18446744073709551615')
  assert.equal(received[0].text, '你好')
  assert.deepEqual(received[0].replyTarget, { kind: 'ilink', userId: 'u1@im.wechat', contextToken: 'ctx-1' })

  const polls = calls.filter(call => call.url.endsWith('/ilink/bot/getupdates'))
  assert.ok(polls.length >= 2)
  assert.equal(polls[0].url, 'https://ilinkai.weixin.qq.com/ilink/bot/getupdates')
  assert.equal(polls[0].body.get_updates_buf, '')
  assert.equal(polls[1].body.get_updates_buf, 'cursor-1')
  assert.equal(polls[0].headers.Authorization, 'Bearer TOKEN')
  assert.equal(polls[0].headers.AuthorizationType, 'ilink_bot_token')
  assert.equal(polls[0].headers['iLink-App-Id'], 'bot')
  assert.ok(typeof polls[0].headers['X-WECHAT-UIN'] === 'string' && polls[0].headers['X-WECHAT-UIN'].length > 0)
  assert.equal(calls[0].url, 'https://ilinkai.weixin.qq.com/ilink/bot/msg/notifystart')

  await adapter.stop('b1')
  assert.equal(adapter.status('b1'), 'stopped')
})

test('adapter sends text with context_token and returns the 64-bit message id as a string', async () => {
  const { fetchImpl, calls } = pollingFetch({ updates: '{"ret":0,"msgs":[],"get_updates_buf":""}' })
  const adapter = createIlinkAdapter({ loadCredentials: async () => ({ clientId: 'bot@im.bot', clientSecret: 'TOKEN' }), fetchImpl })
  const bot = { botId: 'b1', platform: 'ilink' }
  const result = await adapter.send(bot, { kind: 'ilink', userId: 'u1@im.wechat', contextToken: 'ctx-1' }, '回复文本')
  assert.equal(result.messageId, '18446744073709551615')
  const sent = calls.find(call => call.url.endsWith('/ilink/bot/sendmessage'))
  assert.equal(sent.method, 'POST')
  assert.equal(sent.headers.Authorization, 'Bearer TOKEN')
  assert.equal(sent.body.msg.to_user_id, 'u1@im.wechat')
  assert.equal(sent.body.msg.context_token, 'ctx-1')
  assert.equal(sent.body.msg.message_type, 2)
  assert.equal(sent.body.msg.message_state, 2)
  assert.deepEqual(sent.body.msg.item_list, [{ type: 1, text_item: { text: '回复文本' } }])
  assert.ok(typeof sent.body.msg.client_id === 'string' && sent.body.msg.client_id.length > 0)

  const failing = createIlinkAdapter({
    loadCredentials: async () => ({ clientId: 'bot@im.bot', clientSecret: 'TOKEN' }),
    fetchImpl: async () => textResponse('{"ret":-2,"errmsg":"24h window"}'),
  })
  await assert.rejects(() => failing.send(bot, { kind: 'ilink', userId: 'u1@im.wechat' }, 'x'), /ilink: send failed/)
  await assert.rejects(() => failing.send(bot, { kind: 'dingtalk' }, 'x'), /ilink: reply target/)
})

test('adapter marks the bot failed on a stale token (-14) or missing credentials', async () => {
  const stale = createIlinkAdapter({
    loadCredentials: async () => ({ clientId: 'bot@im.bot', clientSecret: 'TOKEN' }),
    fetchImpl: async (url, options) => {
      const body = options.body ? JSON.parse(options.body) : {}
      if (body.get_updates_buf === '') return textResponse('{"ret":0,"msgs":[],"get_updates_buf":"c1"}')
      return textResponse('{"ret":-14,"errmsg":"stale"}')
    },
  })
  await stale.start({ botId: 'b2', platform: 'ilink' }, () => {})
  await tick(6)
  assert.equal(stale.status('b2'), 'failed')
  await stale.stop('b2')

  let fetched = 0
  const noCreds = createIlinkAdapter({
    loadCredentials: async () => ({}),
    fetchImpl: async () => { fetched += 1; return textResponse('{}') },
  })
  await noCreds.start({ botId: 'b3', platform: 'ilink' }, () => {})
  assert.equal(noCreds.status('b3'), 'failed')
  assert.equal(fetched, 0)
})

test('admin accepts the ilink platform with direct bot credentials', () => {
  const next = normalizeDraft({
    pollIntervalMs: 60000,
    workspaces: [{
      workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github', triggerLabels: [],
      bot: { botId: 'wx', platform: 'ilink', clientId: 'bot@im.bot', clientSecret: 'TOKEN', enabled: true },
    }],
  }, {}, { directoryExists: () => true })
  assert.equal(next.workspaces[0].bot.platform, 'ilink')
  assert.equal(next.workspaces[0].bot.clientId, 'bot@im.bot')
  assert.equal(next.workspaces[0].bot.clientSecret, 'TOKEN')
})
