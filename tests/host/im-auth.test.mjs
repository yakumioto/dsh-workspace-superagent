import test from 'node:test'
import assert from 'node:assert/strict'
import { createService } from '../../src/host/core/service.ts'
import { createAdmin, createAdminRpc } from '../../src/host/admin.ts'
import { normalizeDraft } from '../../src/host/admin.ts'
import { authorizationTarget, isAuthorizedByGrants } from '../../src/host/im/types.ts'
import { authPromptText, generateAuthCode, normalizeAuthCode, reusableCode } from '../../src/host/im/auth.ts'

async function waitFor(predicate, timeoutMs = 1000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  return false
}

function memoryDomain(tables = new Map()) {
  const table = name => {
    if (!tables.has(name)) tables.set(name, new Map())
    const m = tables.get(name)
    return {
      get: k => m.get(k),
      entries: () => m.entries(),
      keys: () => m.keys(),
      get size() { return m.size },
      async put(k, v) { m.set(k, v) },
      async delete(k) { return m.delete(k) },
    }
  }
  return { name: 'test', table }
}

function fakeAdapter() {
  const sent = []
  const started = []
  return {
    platform: 'dingtalk',
    sent,
    started,
    async start(bot, onInbound) { started.push(bot.botId); this.onInbound = onInbound },
    async stop(botId) { this.stopped = botId },
    async send(bot, target, text) { sent.push({ botId: bot.botId, target, text }); return { messageId: 'm' } },
    status() { return 'running' },
  }
}

async function makeService(config, { tables, adapters } = {}) {
  const delivered = []
  const disposed = []
  const live = new Map()
  let minted = 0
  let service
  const listeners = new Map()
  const emit = (type, ...args) => { for (const fn of [...(listeners.get(type) ?? [])]) fn(...args) }
  const makeAgent = id => {
    const agent = {
      id,
      session: { id },
      model: { select() {} },
      followup: message => {
        delivered.push(message)
        // The model answers immediately in these authorization tests.
        queueMicrotask(() => emit('session/event', agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } }))
      },
      cancel() {},
    }
    return agent
  }
  const domain = memoryDomain(tables)
  const services = {
    agents: {
      get: id => live.get(id),
      list: () => [...live.values()],
      create: async ({ sessionId }) => {
        const id = sessionId ?? `session-${++minted}`
        const agent = makeAgent(id)
        live.set(id, agent)
        return {
          agent,
          dispose: async () => {
            disposed.push(id)
            live.delete(id)
            emit('session/disposed', agent.session)
          },
        }
      },
      resume: async ({ resumeSessionId }) => {
        const id = resumeSessionId
        const agent = makeAgent(id)
        live.set(id, agent)
        return {
          agent,
          dispose: async () => {
            disposed.push(id)
            live.delete(id)
            emit('session/disposed', agent.session)
          },
        }
      },
    },
    workingDirectory: { get: () => undefined, set: async () => {} },
    agentPresets: { list: async () => [], mount: async () => {} },
  }
  const ctx = {
    ...services,
    get(name) { return services[name] },
    on(type, fn) {
      const list = listeners.get(type) ?? []
      list.push(fn)
      listeners.set(type, list)
      return () => listeners.set(type, list.filter(f => f !== fn))
    },
    logger: { info() {} },
    storageDomain: { open: async () => domain },
    workspaceRegistry: { create: async path => ({ id: path.endsWith('/w2') ? 'w2' : 'w1' }) },
  }
  const adapter = fakeAdapter()
  service = await createService({ ctx, config, log: () => {}, adapters: adapters ?? new Map([['dingtalk', adapter]]) })
  await service.syncBindings()
  return { service, adapter, delivered, domain, disposed, live }
}

const botConfig = (overrides = {}) => ({
  workspaces: [{
    workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github',
    bot: { botId: 'b1', platform: 'dingtalk', clientId: 'APPKEY', clientSecret: 'APPSECRET', enabled: true },
  }],
  ...overrides,
})

const dm = (id, sender = 'u1', text = 'hi', title) => ({
  key: id, platform: 'dingtalk', botId: 'b1',
  conversation: { id: 'dm-c1', type: 'dm', ...(title ? { title } : {}) },
  sender: { platformUserId: sender, displayName: 'Alice' },
  text, replyTarget: { kind: 'dingtalk' },
  receivedAt: new Date().toISOString(),
})

const group = (id, conversationId = 'g1', sender = 'u1') => ({
  key: id, platform: 'dingtalk', botId: 'b1',
  conversation: { id: conversationId, type: 'group', title: '测试群' },
  sender: { platformUserId: sender, displayName: 'Alice' },
  text: 'hi', replyTarget: { kind: 'dingtalk' },
  receivedAt: new Date().toISOString(),
})

test('bot credentials: direct values work, legacy clientIdRef/clientSecretRef values are read as the actual values', async () => {
  const { service } = await makeService(botConfig())
  const bot = service.repo.botOf('b1')
  assert.deepEqual(await service.loadCredentials(bot), { clientId: 'APPKEY', clientSecret: 'APPSECRET' })

  const legacy = await makeService({
    workspaces: [{
      workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github',
      bot: { botId: 'b1', platform: 'dingtalk', clientIdRef: 'LEGACY_ID', clientSecretRef: 'LEGACY_SECRET', allowedUsers: ['yakumioto'], enabled: true },
    }],
  })
  const legacyBot = legacy.service.repo.botOf('b1')
  assert.deepEqual(await legacy.service.loadCredentials(legacyBot), { clientId: 'LEGACY_ID', clientSecret: 'LEGACY_SECRET' })
  assert.equal(legacyBot.allowedUsers, undefined)
})

test('normalizeDraft keeps direct credential fields and drops allowedUsers/allowedGroups', () => {
  const current = { ...botConfig() }
  const next = normalizeDraft({
    webhookPath: '/superagent/github', giteaWebhookPath: '/superagent/gitea', gitlabWebhookPath: '/superagent/gitlab',
    workspaces: [{
      workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github', triggerLabels: [],
      bot: { botId: 'b1', platform: 'dingtalk', clientId: 'NEWID', clientSecret: 'NEWSECRET', allowedUsers: ['u1'], allowedGroups: ['g1'], enabled: true },
    }],
  }, current, { directoryExists: () => true })
  assert.equal(next.workspaces[0].bot.clientId, 'NEWID')
  assert.equal(next.workspaces[0].bot.clientSecret, 'NEWSECRET')
  assert.equal(next.workspaces[0].bot.clientIdRef, undefined)
  assert.equal(next.workspaces[0].bot.allowedUsers, undefined)
  assert.equal(next.workspaces[0].bot.allowedGroups, undefined)

  // A legacy draft naming clientIdRef/clientSecretRef is read as the values.
  const legacyNext = normalizeDraft({
    webhookPath: '/superagent/github', giteaWebhookPath: '/superagent/gitea', gitlabWebhookPath: '/superagent/gitlab',
    workspaces: [{
      workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github', triggerLabels: [],
      bot: { botId: 'b1', platform: 'dingtalk', clientIdRef: 'OLDID', clientSecretRef: 'OLDSECRET', enabled: true },
    }],
  }, current, { directoryExists: () => true })
  assert.equal(legacyNext.workspaces[0].bot.clientId, 'OLDID')
  assert.equal(legacyNext.workspaces[0].bot.clientSecret, 'OLDSECRET')
})

test('authorization helpers pick the sender for dm and the group for group messages', () => {
  assert.deepEqual(authorizationTarget(dm('x')), { type: 'user', targetId: 'u1', label: 'Alice' })
  assert.deepEqual(authorizationTarget(group('x', 'g1')), { type: 'group', targetId: 'g1', label: '测试群' })
  const grants = [{ type: 'user', targetId: 'u1' }, { type: 'group', targetId: 'g1' }]
  assert.equal(isAuthorizedByGrants(grants, dm('x', 'u1')), true)
  assert.equal(isAuthorizedByGrants(grants, dm('x', 'u2')), false)
  assert.equal(isAuthorizedByGrants(grants, group('x', 'g1')), true)
  assert.equal(isAuthorizedByGrants(grants, group('x', 'g2')), false)
  // A group grant never authorizes a direct message, nor the reverse.
  assert.equal(isAuthorizedByGrants([{ type: 'group', targetId: 'g1' }], dm('x', 'u1')), false)
  assert.equal(isAuthorizedByGrants([{ type: 'user', targetId: 'u1' }], group('x', 'g1')), false)
})

test('unauthorized dm gets a code, the code authorizes that user, and the next message goes through', async () => {
  const { service, adapter, delivered } = await makeService(botConfig())
  await service.handleInbound(dm('m1'))
  assert.equal(adapter.sent.length, 1)
  const code = adapter.sent[0].text.match(/授权码 ([A-Z0-9]{6})/)[1]
  const record = service.repo.inbound.get('dingtalk|b1|m1')
  assert.equal(record.state, 'done')
  assert.equal(delivered.length, 0)

  const authorized = await service.authorizeCode(code)
  assert.equal(authorized.ok, true)
  assert.equal(authorized.grant.type, 'user')
  assert.equal(authorized.grant.targetId, 'u1')

  await service.handleInbound(dm('m2'))
  assert.equal(delivered.length, 1)
  assert.ok(['dispatched', 'dead'].includes(service.repo.inbound.get('dingtalk|b1|m2').state))

  // The same code is single-use.
  assert.equal((await service.authorizeCode(code)).reason, 'used')
  assert.equal(service.repo.grantsOfWorkspace('w1').length, 1)
})

test('group messages issue a group code that authorizes the whole group', async () => {
  const { service, adapter, delivered } = await makeService(botConfig())
  await service.handleInbound(group('g-m1', 'g1', 'u1'))
  const code = adapter.sent[0].text.match(/授权码 ([A-Z0-9]{6})/)[1]
  assert.equal((await service.authorizeCode(code)).grant.type, 'group')
  const grant = service.repo.grantsOfWorkspace('w1')[0]
  assert.equal(grant.targetId, 'g1')
  assert.equal(grant.label, '测试群')

  // Another sender in the same group is now authorized.
  await service.handleInbound(group('g-m2', 'g1', 'u9'))
  assert.equal(delivered.length, 1)
  // A different group is not.
  await service.handleInbound(group('g-m3', 'g2', 'u9'))
  assert.equal(delivered.length, 1)
})

test('codes reuse while unexpired for the same target, and expire and are rejected', async () => {
  const { service, adapter } = await makeService(botConfig())
  await service.handleInbound(dm('m1'))
  await service.handleInbound(dm('m2'))
  const first = adapter.sent[0].text.match(/授权码 ([A-Z0-9]{6})/)[1]
  const second = adapter.sent[1].text.match(/授权码 ([A-Z0-9]{6})/)[1]
  assert.equal(first, second)
  // A different target gets a different code.
  await service.handleInbound(dm('m3', 'u2'))
  const third = adapter.sent[2].text.match(/授权码 ([A-Z0-9]{6})/)[1]
  assert.notEqual(third, first)

  // Expire the code for u1 directly in storage.
  const record = service.repo.authCodes.get(first)
  await service.repo.authCodes.put(first, { ...record, expiresAt: new Date(Date.now() - 1000).toISOString() })
  assert.equal((await service.authorizeCode(first)).reason, 'expired')
  // A late reuse request mints a new code rather than the expired one.
  await service.handleInbound(dm('m4'))
  const fresh = adapter.sent[3].text.match(/授权码 ([A-Z0-9]{6})/)[1]
  assert.notEqual(fresh, first)
  assert.equal((await service.authorizeCode('nopezz')).reason, 'unknown')
  assert.equal((await service.authorizeCode('  ')).reason, 'invalid')
  // Normalized case-insensitively.
  assert.equal((await service.authorizeCode(` ${fresh.toLowerCase()} `)).ok, true)
})

test('grants: multiple users and groups, removal revokes authorization immediately', async () => {
  const { service, adapter, delivered } = await makeService(botConfig())
  await service.handleInbound(dm('m1', 'u1'))
  await service.handleInbound(dm('m2', 'u2'))
  await service.handleInbound(group('m3', 'g1'))
  const codes = adapter.sent.map(item => item.text.match(/授权码 ([A-Z0-9]{6})/)[1])
  for (const code of codes) assert.equal((await service.authorizeCode(code)).ok, true)
  assert.equal(service.repo.grantsOfWorkspace('w1').length, 3)

  await service.handleInbound(dm('m4', 'u1'))
  await service.handleInbound(dm('m5', 'u2'))
  await service.handleInbound(group('m6', 'g1', 'u3'))
  assert.ok(await waitFor(() => delivered.length === 3), 'the three authorized messages are dispatched')

  const userGrant = service.repo.grantsOfWorkspace('w1').find(g => g.type === 'user' && g.targetId === 'u1')
  assert.equal(await service.revokeGrant(userGrant.grantId), true)
  await service.handleInbound(dm('m7', 'u1'))
  assert.equal(delivered.length, 3, 'revoked user is no longer dispatched')
  await service.handleInbound(dm('m8', 'u2'))
  assert.ok(await waitFor(() => delivered.length === 4), 'other grants stay')
  assert.equal(await service.revokeGrant('missing'), false)
})

test('bot lifecycle: rename keeps grants and leaves one bot record; removal deletes bot and grants; duplicate binding is refused', async () => {
  const config = botConfig()
  const { service, domain } = await makeService(config)
  // Authorize one user under the original bot.
  await service.handleInbound(dm('m1'))
  const adapter = service.adapters.get('dingtalk')
  const code = adapter.sent[0].text.match(/授权码 ([A-Z0-9]{6})/)[1]
  assert.equal((await service.authorizeCode(code)).ok, true)
  assert.equal(service.repo.allGrants().length, 1)

  // Rename the bot in the same workspace: the old record is replaced, grants stay.
  config.workspaces[0].bot.botId = 'b2'
  await service.syncBindings()
  const bots = [...service.repo.bots.entries()].map(([id, b]) => ({ id, ...b }))
  assert.equal(bots.length, 1)
  assert.equal(bots[0].botId, 'b2')
  assert.equal(bots[0].workspaceId, 'w1')
  assert.equal(service.repo.grantsOfWorkspace('w1').length, 1)
  await service.handleInbound({ ...dm('m9'), botId: 'b2' })
  assert.ok(['dispatched', 'dead'].includes(service.repo.inbound.get('dingtalk|b2|m9').state))

  // Remove the bot from the config: its record and grants vanish.
  delete config.workspaces[0].bot
  await service.syncBindings()
  assert.equal(service.repo.bots.size, 0)
  assert.equal(service.repo.allGrants().length, 0)
  assert.equal([...service.repo.authCodes.entries()].length, 0)

  // Cross-workspace duplicate binding is still refused.
  const dup = await makeService({
    workspaces: [
      { workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github', bot: { botId: 'same', platform: 'dingtalk', clientId: 'A', clientSecret: 'B' } },
      { workspacePath: '/tmp/w2', repository: 'o/r2', forge: 'github', bot: { botId: 'same', platform: 'dingtalk', clientId: 'A', clientSecret: 'B' } },
    ],
  })
  const bound = dup.service.repo.botsOfWorkspace('w2')
  assert.equal(bound.length, 0)
  assert.equal(dup.service.repo.botsOfWorkspace('w1').length, 1)
  assert.ok(domain)
})

test('service status reports each bot with its workspace and platform for the merged overview', async () => {
  const { service } = await makeService(botConfig())

  assert.deepEqual(service.status().bots, [{ botId: 'b1', workspaceId: 'w1', platform: 'dingtalk', status: 'running' }])
})

test('admin RPC: authorize and revokeGrant require the owner and validate their payloads', async () => {
  const { service } = await makeService(botConfig())
  await service.handleInbound(dm('m1'))
  const adapter = service.adapters.get('dingtalk')
  const code = adapter.sent[0].text.match(/授权码 ([A-Z0-9]{6})/)[1]

  const admin = createAdmin({ config: { workspaces: [] }, revision: 'r', isWritable: () => true, service: () => service })
  const rpc = createAdminRpc(admin)

  const denied = await rpc('authorize', { code }, undefined, { principal: { kind: 'viewer' } })
  assert.equal(denied.error.code, 'superagent/forbidden')
  const deniedRevoke = await rpc('revokeGrant', { grantId: 'x' }, undefined, { principal: { kind: 'viewer' } })
  assert.equal(deniedRevoke.error.code, 'superagent/forbidden')

  assert.equal((await rpc('authorize', {}, undefined, { principal: { kind: 'owner' } })).error.code, 'superagent/invalid-request')
  assert.equal((await rpc('authorize', 'nope', undefined, { principal: { kind: 'owner' } })).error.code, 'superagent/invalid-request')
  assert.equal((await rpc('authorize', { code: 'NOPE00' }, undefined, { principal: { kind: 'owner' } })).error.code, 'superagent/code-unknown')

  const ok = await rpc('authorize', { code }, undefined, { principal: { kind: 'owner' } })
  assert.equal(ok.ok, true)
  assert.equal(ok.value.grant.targetId, 'u1')
  assert.equal((await rpc('authorize', { code }, undefined, { principal: { kind: 'owner' } })).error.code, 'superagent/code-used')

  const described = await rpc('describe', {}, undefined, { principal: { kind: 'owner' } })
  assert.equal(described.value.grants, undefined, 'grants are not flattened at the top level')
  assert.equal(described.value.status.grants, undefined)
  assert.equal(described.value.status.bindings[0].workspaceId, 'w1')
  assert.equal(described.value.status.bindings[0].grants.length, 1)
  assert.equal(described.value.status.bindings[0].grants[0].workspaceId, 'w1')

  assert.equal((await rpc('revokeGrant', {}, undefined, { principal: { kind: 'owner' } })).error.code, 'superagent/invalid-request')
  assert.equal((await rpc('revokeGrant', { grantId: 'nope' }, undefined, { principal: { kind: 'owner' } })).error.code, 'superagent/unknown-grant')
  const revoked = await rpc('revokeGrant', { grantId: ok.value.grant.grantId }, undefined, { principal: { kind: 'owner' } })
  assert.equal(revoked.ok, true)
  assert.equal(service.repo.grantsOfWorkspace('w1').length, 0)
})

test('auth code helper: code shape, case normalization and prompt text', () => {
  assert.match(generateAuthCode(), /^[A-Z2-9]{6}$/)
  assert.equal(normalizeAuthCode(' ab12cd '), 'AB12CD')
  assert.match(authPromptText('ABC234'), /ABC234.*10 分钟/)
  const now = Date.now()
  const codes = [{ code: 'A', type: 'user', targetId: 'u1', expiresAt: new Date(now + 60000).toISOString() }, { code: 'B', type: 'user', targetId: 'u1', expiresAt: new Date(now + 60000).toISOString(), usedAt: new Date(now).toISOString() }]
  assert.equal(reusableCode(codes, { type: 'user', targetId: 'u1' }, now)?.code, 'A')
  assert.equal(reusableCode(codes, { type: 'user', targetId: 'u2' }, now), null)
})

test('grants are isolated per workspace: A authorizes only A, revoking in A leaves B intact', async () => {
  const config = {
    workspaces: [
      { workspacePath: '/tmp/w1', repository: 'o/r1', forge: 'github', bot: { botId: 'b1', platform: 'dingtalk', clientId: 'A', clientSecret: 'B', enabled: true } },
      { workspacePath: '/tmp/w2', repository: 'o/r2', forge: 'github', bot: { botId: 'b2', platform: 'dingtalk', clientId: 'C', clientSecret: 'D', enabled: true } },
    ],
  }
  const { service, adapter, delivered } = await makeService(config)
  const msg = (id, botId) => ({ ...dm(id, 'u1'), botId })

  // Pair and authorize user u1 in workspace A only.
  await service.handleInbound(msg('a1', 'b1'))
  const code = adapter.sent[0].text.match(/授权码 ([A-Z0-9]{6})/)[1]
  const authorized = await service.authorizeCode(code, { workspaceId: 'w1' })
  assert.equal(authorized.ok, true)
  assert.equal(authorized.grant.workspaceId, 'w1')
  assert.equal(service.grantsOf('w1').length, 1)
  assert.equal(service.grantsOf('w2').length, 0)

  // Workspace A's grant does not authorize the same sender in workspace B:
  // B's bot replies with its own pairing code instead.
  await service.handleInbound(msg('b1', 'b2'))
  assert.equal(delivered.length, 0)
  assert.equal(adapter.sent.length, 2)
  assert.equal(service.repo.inbound.get('dingtalk|b2|b1').state, 'done')

  // A's code cannot be redeemed for B, and its grant cannot be reclaimed as B's.
  await service.handleInbound(msg('a2', 'b1'))
  assert.equal(delivered.length, 1, 'workspace A still admits its authorized sender')
  await service.handleInbound(msg('b2', 'b2'))
  // Authorize B separately.
  const codeB = adapter.sent.at(-1).text.match(/授权码 ([A-Z0-9]{6})/)[1]
  assert.equal((await service.authorizeCode(codeB, { workspaceId: 'w1' })).reason, 'workspace-mismatch')
  const okB = await service.authorizeCode(codeB, { workspaceId: 'w2' })
  assert.equal(okB.ok, true)
  assert.equal(service.grantsOf('w2')[0].workspaceId, 'w2')
  await service.handleInbound(msg('b3', 'b2'))
  assert.equal(delivered.length, 2, 'workspace B now admits its authorized sender')

  // Revoking A's grant leaves B's grant and traffic intact.
  const grantA = service.grantsOf('w1')[0]
  assert.equal(await service.revokeGrant(grantA.grantId), true)
  assert.equal(service.grantsOf('w1').length, 0)
  assert.equal(service.grantsOf('w2').length, 1)
  await service.handleInbound(msg('a3', 'b1'))
  assert.equal(delivered.length, 2, 'revoked sender in A is no longer dispatched')
  await service.handleInbound(msg('b4', 'b2'))
  assert.equal(delivered.length, 3, 'B still admits its own grant')
})

test('admin RPC scopes authorize and revokeGrant to a workspace when workspaceId is given', async () => {
  const config = {
    workspaces: [
      { workspacePath: '/tmp/w1', repository: 'o/r1', forge: 'github', bot: { botId: 'b1', platform: 'dingtalk', clientId: 'A', clientSecret: 'B', enabled: true } },
      { workspacePath: '/tmp/w2', repository: 'o/r2', forge: 'github', bot: { botId: 'b2', platform: 'dingtalk', clientId: 'C', clientSecret: 'D', enabled: true } },
    ],
  }
  const { service, adapter } = await makeService(config)
  const admin = createAdmin({ config, revision: 'r', isWritable: () => true, service: () => service })
  const rpc = createAdminRpc(admin)
  const owner = { principal: { kind: 'owner' } }

  await service.handleInbound({ ...dm('a1', 'u1'), botId: 'b1' })
  const code = adapter.sent[0].text.match(/授权码 ([A-Z0-9]{6})/)[1]
  assert.equal((await rpc('authorize', { code, workspaceId: 'w2' }, undefined, owner)).error.code, 'superagent/code-workspace-mismatch')
  assert.equal(service.grantsOf('w1').length, 0)
  assert.equal(service.grantsOf('w2').length, 0)
  const authorized = await rpc('authorize', { code, workspaceId: 'w1' }, undefined, owner)
  assert.equal(authorized.ok, true)
  assert.equal(authorized.value.grant.workspaceId, 'w1')
  assert.equal((await rpc('authorize', { code: 'ABC234', workspaceId: '' }, undefined, owner)).error.code, 'superagent/invalid-request')

  const grantId = authorized.value.grant.grantId
  assert.equal((await rpc('revokeGrant', { grantId, workspaceId: 'w2' }, undefined, owner)).error.code, 'superagent/unknown-grant')
  assert.equal(service.grantsOf('w1').length, 1, 'a mismatched workspaceId cannot revoke the grant')
  const revoked = await rpc('revokeGrant', { grantId, workspaceId: 'w1' }, undefined, owner)
  assert.equal(revoked.ok, true)
  assert.equal(service.grantsOf('w1').length, 0)
})

test('an ilink bot uses the ilink adapter and authorizes by sender id (direct messages only)', async () => {
  const sent = []
  const ilink = {
    platform: 'ilink',
    async start() {},
    async stop() {},
    async send(bot, target, text) { sent.push({ bot, target, text }); return { messageId: 'm' } },
    status() { return 'running' },
  }
  const config = {
    workspaces: [{
      workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github',
      bot: { botId: 'wx', platform: 'ilink', clientId: 'bot@im.bot', clientSecret: 'TOKEN', enabled: true },
    }],
  }
  const { service, delivered } = await makeService(config, { adapters: new Map([['ilink', ilink]]) })
  assert.equal(service.repo.botsOfWorkspace('w1')[0].platform, 'ilink')
  const msg = (id, sender) => ({
    key: id, platform: 'ilink', botId: 'wx',
    conversation: { id: sender, type: 'dm' },
    sender: { platformUserId: sender },
    text: 'hi', replyTarget: { kind: 'ilink', userId: sender, contextToken: 'ctx' },
    receivedAt: new Date().toISOString(),
  })
  await service.handleInbound(msg('m1', 'u1@im.wechat'))
  assert.equal(delivered.length, 0)
  const code = sent[0].text.match(/授权码 ([A-Z0-9]{6})/)[1]
  const authorized = await service.authorizeCode(code)
  assert.equal(authorized.ok, true)
  assert.equal(authorized.grant.type, 'user')
  assert.equal(authorized.grant.targetId, 'u1@im.wechat')
  assert.equal(authorized.grant.platform, 'ilink')
  await service.handleInbound(msg('m2', 'u1@im.wechat'))
  assert.equal(delivered.length, 1)
})
