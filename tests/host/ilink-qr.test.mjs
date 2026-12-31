import test from 'node:test'
import assert from 'node:assert/strict'
import { createIlinkQrLogin } from '../../src/host/im/ilink-qr.ts'
import { createAdmin } from '../../src/host/admin.ts'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(2)
  }
  throw new Error('waitFor timed out')
}

function textResponse(text, { ok = true, status = 200 } = {}) {
  return { ok, status, async text() { return text } }
}

const QR = { qrcode: 'QR1', qrcode_img_content: 'https://liteapp.weixin.qq.com/q/x?qrcode=QR1&bot_type=3' }

function qrFetch({ qr = QR, statuses = [{ status: 'wait' }] } = {}) {
  const calls = []
  let polls = 0
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, method: options.method, headers: options.headers ?? {}, body: options.body ? JSON.parse(options.body) : undefined })
    if (url.startsWith('https://ilinkai.weixin.qq.com/ilink/bot/get_bot_qrcode')) {
      return textResponse(JSON.stringify(qr))
    }
    if (url.includes('/ilink/bot/get_qrcode_status')) {
      const next = statuses[Math.min(polls, statuses.length - 1)]
      polls += 1
      return textResponse(typeof next === 'string' ? next : JSON.stringify(next))
    }
    throw new Error(`unexpected url ${url}`)
  }
  return { fetchImpl, calls, polls: () => polls }
}

test('ilink QR login: start fetches a QR code as an image and polls until confirmed', async () => {
  const { fetchImpl, calls } = qrFetch({
    statuses: [
      { status: 'wait' },
      { status: 'scaned' },
      { status: 'confirmed', ilink_bot_id: 'abc@im.bot', bot_token: 'TOKEN', ilink_user_id: 'me@im.wechat', baseurl: 'https://ilinkai.weixin.qq.com' },
    ],
  })
  const login = createIlinkQrLogin({ fetchImpl, pollDelayMs: 0 })
  const started = await login.start()
  assert.equal(started.status, 'wait')
  assert.match(started.image, /^data:image\/gif;base64,/)
  assert.equal(typeof started.sessionId, 'string')
  assert.equal(started.botToken, undefined)

  const qrCall = calls[0]
  assert.equal(qrCall.method, 'POST')
  assert.equal(qrCall.url, 'https://ilinkai.weixin.qq.com/ilink/bot/get_bot_qrcode?bot_type=3')
  assert.deepEqual(qrCall.body, { local_token_list: [] })
  assert.equal(qrCall.headers['iLink-App-Id'], 'bot')
  assert.equal(qrCall.headers['iLink-App-ClientVersion'], '196608')

  await waitFor(() => login.status(started.sessionId).status === 'confirmed')
  const confirmed = login.status(started.sessionId)
  assert.equal(confirmed.ilinkBotId, 'abc@im.bot')
  assert.equal(confirmed.botToken, 'TOKEN')
  assert.equal(confirmed.userId, 'me@im.wechat')
  const polls = calls.filter(call => call.url.includes('/ilink/bot/get_qrcode_status'))
  assert.equal(polls[0].url, 'https://ilinkai.weixin.qq.com/ilink/bot/get_qrcode_status?qrcode=QR1')
  assert.equal(polls[0].method, 'GET')
  assert.equal(polls[0].headers['iLink-App-Id'], 'bot')
  login.dispose()
})

test('ilink QR login: a PIN request waits for verify_code and sends it on the next poll', async () => {
  const { fetchImpl, calls } = qrFetch({
    statuses: [
      { status: 'need_verifycode' },
      { status: 'scaned' },
      { status: 'confirmed', ilink_bot_id: 'bot@im.bot', bot_token: 'T2' },
    ],
  })
  const login = createIlinkQrLogin({ fetchImpl, pollDelayMs: 0 })
  const started = await login.start()
  await waitFor(() => login.status(started.sessionId).status === 'need_verifycode')
  // While waiting for the digits, no further poll is sent.
  await sleep(10)
  const before = calls.filter(call => call.url.includes('/ilink/bot/get_qrcode_status')).length
  assert.equal(before, 1)

  const after = login.verify(started.sessionId, ' 123456 ')
  assert.equal(after.status, 'wait')
  await waitFor(() => login.status(started.sessionId).status === 'confirmed')
  const polls = calls.filter(call => call.url.includes('/ilink/bot/get_qrcode_status'))
  assert.match(polls[1].url, /[?&]verify_code=123456(&|$)/)
  assert.equal(polls[2].url.includes('verify_code'), false, 'the accepted code is dropped from later polls')
  assert.equal(login.status(started.sessionId).botToken, 'T2')
  login.dispose()
})

test('ilink QR login: scaned_but_redirect moves later polls to the redirect host', async () => {
  const { fetchImpl, calls } = qrFetch({
    statuses: [
      { status: 'scaned_but_redirect', redirect_host: 'idc.example.com' },
      { status: 'confirmed', ilink_bot_id: 'b1@im.bot', bot_token: 'T3' },
    ],
  })
  const login = createIlinkQrLogin({ fetchImpl, pollDelayMs: 0 })
  const started = await login.start()
  await waitFor(() => login.status(started.sessionId).status === 'confirmed')
  const polls = calls.filter(call => call.url.includes('/ilink/bot/get_qrcode_status'))
  assert.match(polls[1].url, /^https:\/\/idc\.example\.com\/ilink\/bot\/get_qrcode_status\?qrcode=QR1/)
  login.dispose()
})

test('ilink QR login: expired, blocked and already-bound QR sessions stop polling', async () => {
  for (const [response, expected] of [
    [{ status: 'expired' }, 'expired'],
    [{ status: 'verify_code_blocked' }, 'verify_code_blocked'],
    [{ status: 'binded_redirect' }, 'binded_redirect'],
    [{ status: 'confirmed' }, 'failed'],
  ]) {
    const { fetchImpl, polls } = qrFetch({ statuses: [response] })
    const login = createIlinkQrLogin({ fetchImpl, pollDelayMs: 0 })
    const started = await login.start()
    await waitFor(() => login.status(started.sessionId).status === expected)
    await sleep(10)
    assert.equal(polls(), 1, `no polling after ${expected}`)
    login.dispose()
  }
})

test('ilink QR login: a QR response without qrcode_img_content is rejected instead of showing the poll key', async () => {
  const login = createIlinkQrLogin({ fetchImpl: async () => textResponse(JSON.stringify({ qrcode: 'QR1' })) })
  await assert.rejects(() => login.start(), /no qrcode_img_content/)
})

test('ilink QR login: a failed QR fetch rejects and cancel stops the session', async () => {
  const failing = createIlinkQrLogin({ fetchImpl: async () => textResponse('{}', { ok: false, status: 500 }) })
  await assert.rejects(() => failing.start(), /ilink get_bot_qrcode/)

  const { fetchImpl } = qrFetch({ statuses: [{ status: 'wait' }] })
  const login = createIlinkQrLogin({ fetchImpl, pollDelayMs: 50 })
  const started = await login.start()
  assert.equal(login.cancel(started.sessionId), true)
  assert.equal(login.status(started.sessionId).status, 'cancelled')
  assert.equal(login.cancel('missing'), false)
  assert.equal(login.status('missing'), null)
})

test('admin exposes the ilink QR login endpoints to the owner channel', async () => {
  const { fetchImpl } = qrFetch({
    statuses: [{ status: 'need_verifycode' }, { status: 'confirmed', ilink_bot_id: 'b1@im.bot', bot_token: 'T4' }],
  })
  const login = createIlinkQrLogin({ fetchImpl, pollDelayMs: 0 })
  const admin = createAdmin({
    config: { workspaces: [] },
    revision: () => 'r1',
    isWritable: () => true,
    ilinkQr: login,
  })
  const started = await admin.handle('ilinkQrStart', {})
  assert.equal(started.ok, true)
  const sessionId = started.value.sessionId
  assert.match(started.value.image, /^data:image\/gif;base64,/)
  await waitFor(() => login.status(sessionId).status === 'need_verifycode')
  const waiting = await admin.handle('ilinkQrStatus', { sessionId })
  assert.equal(waiting.ok, true)
  assert.equal(waiting.value.status, 'need_verifycode')

  const verified = await admin.handle('ilinkQrVerify', { sessionId, code: '123456' })
  assert.equal(verified.ok, true)
  await waitFor(() => login.status(sessionId).status === 'confirmed')
  const confirmed = await admin.handle('ilinkQrStatus', { sessionId })
  assert.equal(confirmed.value.status, 'confirmed')
  assert.equal(confirmed.value.botToken, 'T4')
  assert.equal(confirmed.value.ilinkBotId, 'b1@im.bot')

  const unknown = await admin.handle('ilinkQrStatus', { sessionId: 'nope' })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'superagent/ilink-qr-unknown')
  assert.equal((await admin.handle('ilinkQrVerify', { sessionId, code: '' })).error.code, 'superagent/invalid-request')
  assert.equal((await admin.handle('ilinkQrCancel', { sessionId })).ok, true)

  const noQr = createAdmin({ config: { workspaces: [] }, revision: () => 'r1', isWritable: () => true })
  const unavailable = await noQr.handle('ilinkQrStart', {})
  assert.equal(unavailable.ok, false)
  assert.equal(unavailable.error.code, 'superagent/not-ready')
  login.dispose()
})
