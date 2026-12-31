import test from 'node:test'
import assert from 'node:assert/strict'
import { imConversationKey, imSessionTitle, isImCommand, isImReset, parseReleaseCommand } from '../../src/host/core/im-conversation.ts'

test('conversation key isolates by workspace, platform, bot, type and conversation', () => {
  const base = {
    workspaceId: 'w1', platform: 'dingtalk', botId: 'b1',
    conversationType: 'dm', conversationId: 'c1',
  }
  assert.equal(imConversationKey(base), 'w1|dingtalk|b1|dm|c1')
  assert.equal(imConversationKey({ ...base, conversationType: undefined }), 'w1|dingtalk|b1|dm|c1')
  assert.notEqual(imConversationKey(base), imConversationKey({ ...base, conversationId: 'c2' }))
  assert.notEqual(imConversationKey(base), imConversationKey({ ...base, conversationType: 'group' }))
  assert.notEqual(imConversationKey(base), imConversationKey({ ...base, botId: 'b2' }))
  assert.notEqual(imConversationKey(base), imConversationKey({ ...base, workspaceId: 'w2' }))
})

test('only an exact /new message resets the conversation', () => {
  assert.equal(isImReset('/new'), true)
  assert.equal(isImReset('  /new  '), true)
  assert.equal(isImReset('/NEW'), true)
  assert.equal(isImReset('/new please'), false)
  assert.equal(isImReset('please /new'), false)
  assert.equal(isImReset('继续'), false)
})

test('only exact /release commands parse; anything else is an ordinary message', () => {
  assert.equal(parseReleaseCommand('/release'), 'confirm')
  assert.equal(parseReleaseCommand(' /release  '), 'confirm')
  assert.equal(parseReleaseCommand('/release confirm'), 'confirm')
  assert.equal(parseReleaseCommand('/RELEASE status'), 'status')
  assert.equal(parseReleaseCommand('/release cancel'), 'cancel')
  assert.equal(parseReleaseCommand('/release retry'), 'retry')
  assert.equal(parseReleaseCommand('/release now please'), null)
  assert.equal(parseReleaseCommand('please /release'), null)
  assert.equal(parseReleaseCommand('/release-v2'), null)
  assert.equal(parseReleaseCommand('发布'), null)
})

test('a conversation title follows the latest topic and keeps it for continuation messages', () => {
  assert.equal(imSessionTitle('分析 SMB 播放卡顿'), '问答 · 分析 SMB 播放卡顿')
  assert.equal(imSessionTitle('优化预读取策略'), '问答 · 优化预读取策略')
  assert.equal(imSessionTitle('创建缓存优化需求'), '问答 · 创建缓存优化需求')
  const previous = '问答 · 分析 SMB 播放卡顿'
  for (const text of ['继续', '好的', '就这样做', '好的。', 'OK', ' 继续 ']) {
    assert.equal(imSessionTitle(text, previous), previous, text)
  }
  // Without an existing topic the message still gives the Session a title.
  assert.equal(imSessionTitle('继续', null), '问答 · 继续')
  assert.equal(imSessionTitle('继续优化预读取策略', previous), '问答 · 继续优化预读取策略')
})

test('a conversation title has no project name or short hash and stays within the byte budget', () => {
  const title = imSessionTitle('很长的消息'.repeat(40), null)
  assert.ok(Buffer.byteLength(title, 'utf8') <= 80, title)
  assert.match(title, /^问答 · /)
  assert.ok(!title.includes('o/r'))
  assert.ok(!/[0-9a-f]{4}$/.test(title.slice(-6)))
  assert.ok(!title.includes('\uFFFD'))
})

test('plugin-handled commands are recognised as one class (never receiving a message receipt)', () => {
  assert.equal(isImCommand('/new'), true)
  assert.equal(isImCommand('  /new  '), true)
  assert.equal(isImCommand('/release'), true)
  assert.equal(isImCommand('/release status'), true)
  assert.equal(isImCommand('/release now please'), false)
  assert.equal(isImCommand('继续'), false)
  assert.equal(isImCommand('/release-v2'), false)
})
