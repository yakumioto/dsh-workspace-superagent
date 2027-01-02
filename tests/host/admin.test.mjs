import test from 'node:test'
import assert from 'node:assert/strict'
import { createAdmin, createAdminRpc, normalizeDraft, registerAdminChannel, revisionOf } from '../../src/host/admin.ts'
import { Config } from '../../src/config.ts'
import { DEFAULT_PROMPTS } from '../../src/host/core/worker-prompt.ts'
import { DEFAULT_SESSION_TIMEOUT_MS } from '../../src/host/core/session-lifecycle.ts'
import { WORKSPACE_POLICY_DEFAULTS, mergeWorkspacePolicy } from '../../src/host/core/runtime-config.ts'

const baseConfig = {
  pollIntervalMs: 60000,
  workspaces: [{
    workspacePath: '/tmp/w1',
    repository: 'o/r',
    forge: 'github',
    triggerLabels: ['ready-for-agent'],
  }],
}

function makeAdmin(overrides = {}) {
  let config = structuredClone(baseConfig)
  let saves = 0
  const admin = createAdmin({
    config,
    revision: () => revisionOf(config),
    service: () => ({
      status: () => ({ bots: [], activeRuns: 1, queuedRuns: 2 }),
      repo: {
        allBindings: () => [{ workspaceId: 'w1', workspacePath: '/tmp/w1', project: { repository: 'o/r', forge: 'github', host: 'github.com' } }],
        activeRuns: () => [],
        queuedRuns: () => [],
      },
    }),
    saveConfig: async (change) => {
      const next = change(config)
      saves += 1
      config = next
    },
    workspaces: () => [{ id: 'w1', path: '/tmp/w1', title: 'w1' }],
    presets: async () => [{ id: 'standard' }],
    credentials: async (ref) => ({ configured: ref === 'GH_TOKEN', source: 'file' }),
    directoryExists: () => true,
    ...overrides,
  })
  return { admin, saves: () => saves, current: () => config }
}

test('admin describe returns the effective config, revision, options and credential presence', async () => {
  const { admin } = makeAdmin()
  const result = await admin.handle('describe', {})
  assert.equal(result.ok, true)
  assert.equal(result.value.config.workspaces.length, 1)
  assert.equal(result.value.revision, revisionOf(baseConfig))
  assert.deepEqual(result.value.options.workspaces.map(item => item.id), ['w1'])
  assert.deepEqual(result.value.options.presets.map(item => item.id), ['standard'])
  assert.deepEqual(result.value.credentials, {})
  assert.equal(result.value.status.ready, true)
  assert.equal(result.value.status.activeRuns, 1)
  assert.equal(result.value.status.queuedRuns, 2)
  assert.deepEqual(result.value.defaultPrompts, DEFAULT_PROMPTS)
  assert.equal(typeof result.value.defaultPrompts.worker, 'string')
  assert.ok(result.value.defaultPrompts.worker.length > 0)
})

test('admin save validates a complete draft, drops defaults, and commits it once', async () => {
  const { admin, saves, current } = makeAdmin()
  const described = await admin.handle('describe', {})
  const draft = {
    pollIntervalMs: 30000,
    workspaces: [{
      workspacePath: '/tmp/w1',
      repository: 'o/r',
      forge: 'github',
      triggerLabels: ['ready-for-agent'],
      maxConcurrency: '4',
      allowedIdentities: [' alice ', 'bob', 'alice'],
      bot: { botId: 'b1', platform: 'dingtalk', clientId: 'APPKEY', clientSecret: 'APPSECRET', allowedUsers: ['u1'], allowedGroups: [], enabled: true },
    }],
  }
  const result = await admin.handle('save', { revision: described.value.revision, config: draft })
  assert.equal(result.ok, true)
  assert.equal(saves(), 1)
  const saved = current().workspaces[0]
  // A runtime field is stored in the workspace's policy entry, not in its row.
  assert.equal(current().workspacePolicy['/tmp/w1'].maxConcurrency, 4)
  assert.equal(Object.hasOwn(saved, 'maxConcurrency'), false)
  assert.deepEqual(saved.allowedIdentities, ['alice', 'bob'])
  assert.equal(current().workspacePolicy['/tmp/w1'].retryLimit, undefined)
  assert.equal(saved.bot.botId, 'b1')
  assert.equal(saved.bot.clientId, 'APPKEY')
  assert.equal(saved.bot.clientSecret, 'APPSECRET')
  assert.equal(saved.bot.allowedGroups, undefined)
  assert.equal(saved.bot.allowedUsers, undefined)
  assert.equal(saved.bot.clientIdRef, undefined)
  assert.equal(current().pollIntervalMs, 30000)
})

test('admin save rejects an invalid draft and writes nothing', async () => {
  const { admin, saves } = makeAdmin()
  const described = await admin.handle('describe', {})
  const result = await admin.handle('save', {
    revision: described.value.revision,
    config: {
      pollIntervalMs: -1,
      workspaces: [
        { workspacePath: 'relative/path', repository: '' },
        { workspacePath: '/tmp/w1', repository: 'o/r', forge: 'gitea' },
        { workspacePath: '/tmp/w1', repository: 'o/r', maxConcurrency: 0, model: { provider: 'p' } },
      ],
    },
  })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'superagent/invalid-config')
  const paths = result.error.details.issues.map(issue => issue.path)
  assert.ok(paths.includes('pollIntervalMs'))
  assert.ok(paths.includes('workspaces.0.workspacePath'))
  assert.ok(paths.includes('workspaces.0.repository'))
  assert.ok(paths.includes('workspaces.1.host'), 'gitea needs a host')
  assert.ok(paths.includes('workspaces.2.workspacePath'))
  assert.ok(paths.includes('workspaces.2.maxConcurrency'))
  assert.ok(paths.includes('workspaces.2.model'))
  assert.equal(saves(), 0)
})

test('admin save refuses a stale revision as a conflict', async () => {
  let committed = 0
  const { admin } = makeAdmin({
    // The profile changed after the page read its revision: the editor hands
    // the save the new raw config.
    saveConfig: async (change) => {
      change({ ...baseConfig, pollIntervalMs: 1000 })
      committed += 1
    },
  })
  const described = await admin.handle('describe', {})
  const result = await admin.handle('save', { revision: described.value.revision, config: described.value.config })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'superagent/config-conflict')
  assert.equal(committed, 0)
})

test('admin save refuses when this surface has no writable configuration at all', async () => {
  // A surface wired without `saveConfig` is the only remaining way to be
  // read-only: a page-hosted plugin owns its settings file, so "the profile pins
  // a higher layer" no longer describes anything.
  const { admin, saves } = makeAdmin({ saveConfig: undefined })
  const described = await admin.handle('describe', {})
  const result = await admin.handle('save', { revision: described.value.revision, config: described.value.config })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'superagent/not-writable')
  assert.equal(saves(), 0)
})

test('admin save maps a config-editor rejection to a structured failure', async () => {
  const { admin } = makeAdmin({ saveConfig: async () => { throw new Error('Configuration for "x" is overridden by a home patch') } })
  const described = await admin.handle('describe', {})
  const result = await admin.handle('save', { revision: described.value.revision, config: described.value.config })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'superagent/save-failed')
  assert.match(result.error.message, /overridden/)
})

test('admin rejects unknown endpoints and malformed requests', async () => {
  const { admin } = makeAdmin()
  assert.equal((await admin.handle('nope', {})).error.code, 'superagent/unknown-endpoint')
  assert.equal((await admin.handle('save', 'x')).error.code, 'superagent/invalid-request')
  assert.equal((await admin.handle('save', { revision: 'r', config: null })).error.code, 'superagent/invalid-request')
  assert.equal((await admin.handle('save', { config: {} })).error.code, 'superagent/invalid-request')
})

test('admin status without a running service is a not-ready snapshot', async () => {
  const { admin } = makeAdmin({ service: () => undefined })
  const result = await admin.handle('status', {})
  assert.equal(result.ok, true)
  assert.equal(result.value.ready, false)
})

test('admin status keeps each bot tied to its workspace for the merged overview', async () => {
  const { admin } = makeAdmin({
    service: () => ({
      status: () => ({
        bots: [{ botId: 'b1', workspaceId: 'w1', platform: 'dingtalk', status: 'running' }],
        activeRuns: 0,
        queuedRuns: 0,
      }),
      repo: {
        allBindings: () => [{ workspaceId: 'w1', workspacePath: '/tmp/w1', project: { repository: 'o/r', forge: 'github', host: 'github.com' } }],
        activeRuns: () => [],
        queuedRuns: () => [],
      },
    }),
  })
  const result = await admin.handle('status', {})
  assert.deepEqual(result.value.bots, [{ botId: 'b1', workspaceId: 'w1', platform: 'dingtalk', status: 'running' }])
})

test('a workspace Session timeout defaults to 24 hours in the policy, not in the row', () => {
  // The runtime fields no longer live in a workspace row (a volatile field
  // cannot sit inside an array), so the row keeps no default for them; the
  // runtime resolves the 24-hour default from the policy.
  const resolved = Config({ workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r' }] })
  assert.equal(Object.hasOwn(resolved.workspaces[0], 'sessionTimeoutMs'), false)
  assert.equal(DEFAULT_SESSION_TIMEOUT_MS, 86400000)
  assert.equal(mergeWorkspacePolicy({}, {}).sessionTimeoutMs, 24 * 60 * 60 * 1000)
  assert.equal(Object.hasOwn(Config({}), 'sessionTimeoutMs'), false)
})

test('normalizeDraft keeps unknown top-level fields and reports a missing directory', () => {
  const current = { ...baseConfig, custom: { keep: true } }
  const next = normalizeDraft({
    pollIntervalMs: 45000,
    workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r' }],
  }, current, { directoryExists: path => path === '/tmp/w1' })
  assert.equal(next.pollIntervalMs, 45000)
  assert.deepEqual(next.custom, { keep: true })
  assert.throws(
    () => normalizeDraft({ workspaces: [{ workspacePath: '/tmp/missing', repository: 'o/r' }] }, current, { directoryExists: () => false }),
    (error) => error.code === 'superagent/invalid-config' && error.details.issues.some(issue => issue.path === 'workspaces.0.workspacePath'),
  )
})

test('normalizeDraft validates the workspace Session timeout and keeps only prompt roles', () => {
  const current = { ...baseConfig }
  const next = normalizeDraft({
    workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', sessionTimeoutMs: '9999' }],
    prompts: { worker: 'W', review: 'R', triage: 'T', task: 'TA', im: 'IM', other: 'ignored' },
  }, current, { directoryExists: () => true })
  assert.deepEqual(next.prompts, { worker: 'W', review: 'R', triage: 'T', task: 'TA', im: 'IM' })
  assert.equal(next.workspacePolicy['/tmp/w1'].sessionTimeoutMs, 9999)
  assert.equal(Object.hasOwn(next.workspaces[0], 'sessionTimeoutMs'), false)

  // The 24-hour default is omitted; an explicit custom value is kept.
  const defaults = normalizeDraft({
    workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', sessionTimeoutMs: 86400000 }],
  }, current, { directoryExists: () => true })
  assert.equal(Object.hasOwn(defaults, 'workspacePolicy'), false, 'the 24-hour default is not written')

  // A top-level timeout is not part of the schema and is dropped on save.
  const dropped = normalizeDraft({
    sessionTimeoutMs: 9999,
    workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r' }],
  }, current, { directoryExists: () => true })
  assert.equal('sessionTimeoutMs' in dropped, false)

  assert.throws(
    () => normalizeDraft({
      workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', sessionTimeoutMs: 0 }],
    }, current, { directoryExists: () => true }),
    (error) => error.code === 'superagent/invalid-config'
      && error.details.issues.some(issue => issue.path === 'workspaces.0.sessionTimeoutMs'),
  )
})

test('normalizeDraft saves and clears the optional automatic-archive switch', () => {
  const config = { ...baseConfig }
  const on = normalizeDraft({ ...config, autoArchiveSessions: true }, config)
  assert.equal(on.autoArchiveSessions, true)
  const off = normalizeDraft({ ...config, autoArchiveSessions: false }, on)
  assert.equal(Object.hasOwn(off, 'autoArchiveSessions'), false)
  assert.equal(Object.hasOwn(normalizeDraft({ ...config, autoArchiveSessions: false }, config), 'autoArchiveSessions'), false)
  assert.throws(
    () => normalizeDraft({ ...config, autoArchiveSessions: 'yes' }, config),
    (error) => error.code === 'superagent/invalid-config'
      && error.details.issues.some(issue => issue.path === 'autoArchiveSessions'),
  )
})

test('admin describe returns the configured workspace Session timeout', async () => {
  const configured = {
    ...baseConfig,
    workspaces: [{ ...baseConfig.workspaces[0], sessionTimeoutMs: 1234 }],
  }
  const admin = createAdmin({
    config: configured,
    revision: () => revisionOf(configured),
    service: () => undefined,
    workspaces: () => [],
    presets: async () => [],
    credentials: async () => undefined,
  })
  const result = await admin.handle('describe', {})
  assert.equal(result.ok, true)
  assert.equal(result.value.config.workspaces[0].sessionTimeoutMs, 1234)
})

test('revisionOf changes when the raw config changes', () => {
  assert.equal(revisionOf({ a: 1 }), revisionOf({ a: 1 }))
  assert.notEqual(revisionOf({ a: 1 }), revisionOf({ a: 2 }))
})

test('credential references named by a config are reported; bot credentials are direct values, not references', async () => {
  const seen = []
  const config = {
    ...baseConfig,
    workspaces: [{
      workspacePath: '/tmp/w1',
      repository: 'o/r',
      tokenRef: 'GH_TOKEN',
      bot: { botId: 'b1', platform: 'dingtalk', clientId: 'APPKEY', clientSecret: 'APPSECRET' },
    }],
  }
  const { admin } = makeAdmin({
    config,
    revision: () => revisionOf(config),
    credentials: async (ref) => { seen.push(ref); return { configured: true } },
  })
  const result = await admin.handle('describe', {})
  assert.equal(result.ok, true)
  assert.deepEqual(Object.keys(result.value.credentials).sort(), ['GH_TOKEN'])
  assert.deepEqual([...new Set(seen)].sort(), ['GH_TOKEN'])
  assert.equal(result.value.config.workspaces[0].tokenRef, 'GH_TOKEN')
})

test('direct platform tokens are masked in describe and preserved or replaced on save', async () => {
  const token = 'glpat-abcdefghijklmnopqrstuvwxyz'
  const workspace = {
    workspacePath: '/tmp/w1',
    repository: 'group/proj',
    forge: 'gitlab',
    host: 'git.example',
    triggerLabels: ['ready-for-agent'],
  }
  let stored = { ...baseConfig, workspaces: [{ ...workspace, tokenRef: token }] }
  const seen = []
  const make = () => createAdmin({
    config: stored,
    revision: () => revisionOf(stored),
    service: () => undefined,
    saveConfig: async (change) => { stored = change(stored) },
    workspaces: () => [],
    presets: async () => [],
    credentials: async (ref) => { seen.push(ref); return { configured: false } },
    directoryExists: () => true,
  })
  let admin = make()

  const first = await admin.handle('describe', {})
  assert.equal(first.ok, true)
  const masked = first.value.config.workspaces[0].tokenRef
  assert.equal(masked, 'glpat-***')
  assert.equal(first.value.credentials[masked].configured, true)
  assert.equal(JSON.stringify(first.value).includes(token), false)
  assert.deepEqual(seen, [], 'a direct token is not sent to the credential lookup')

  // Saving the masked preview back unchanged keeps the stored token.
  const unchanged = await admin.handle('save', { revision: revisionOf(stored), config: first.value.config })
  assert.equal(unchanged.ok, true)
  assert.equal(stored.workspaces[0].tokenRef, token)

  // A newly typed direct token replaces the stored one.
  const next = 'glpat-newdirecttoken1234567890'
  const draft = { ...first.value.config, workspaces: [{ ...first.value.config.workspaces[0], tokenRef: next }] }
  const replaced = await admin.handle('save', { revision: revisionOf(stored), config: draft })
  assert.equal(replaced.ok, true)
  assert.equal(stored.workspaces[0].tokenRef, next)

  // Describe reports the replacement configured and still masks it.
  admin = make()
  const second = await admin.handle('describe', {})
  const remasked = second.value.config.workspaces[0].tokenRef
  assert.equal(remasked, 'glpat-***')
  assert.equal(second.value.credentials[remasked].configured, true)
  assert.equal(JSON.stringify(second.value).includes(next), false)

  // Moving the row to another workspace keeps the stored token too.
  const moved = {
    ...second.value.config,
    workspaces: [{ ...second.value.config.workspaces[0], workspacePath: '/tmp/w2' }],
  }
  const movedResult = await admin.handle('save', { revision: second.value.revision, config: moved })
  assert.equal(movedResult.ok, true)
  assert.equal(stored.workspaces[0].workspacePath, '/tmp/w2')
  assert.equal(stored.workspaces[0].tokenRef, next)

  // Clearing the field removes the stored token.
  const cleared = {
    ...second.value.config,
    workspaces: [{ ...second.value.config.workspaces[0], workspacePath: '/tmp/w2', tokenRef: '' }],
  }
  const removed = await admin.handle('save', { revision: revisionOf(stored), config: cleared })
  assert.equal(removed.ok, true)
  assert.equal(stored.workspaces[0].tokenRef, undefined)
})

test('a direct token without a known shape is fully masked in describe', async () => {
  const token = 'opaque-token-value-12345'
  const config = {
    ...baseConfig,
    workspaces: [{ ...baseConfig.workspaces[0], forge: 'gitea', host: 'gitea.example', tokenRef: token }],
  }
  const admin = createAdmin({
    config,
    revision: () => revisionOf(config),
    service: () => undefined,
    workspaces: () => [],
    presets: async () => [],
    credentials: async () => undefined,
    directoryExists: () => true,
  })
  const result = await admin.handle('describe', {})
  assert.equal(result.ok, true)
  const masked = result.value.config.workspaces[0].tokenRef
  assert.notEqual(masked, token)
  assert.equal(result.value.credentials[masked].configured, true)
  assert.equal(JSON.stringify(result.value).includes(token), false)
})

test('an unresolved credential reference stays visible and unconfigured', async () => {
  const config = {
    ...baseConfig,
    workspaces: [{ ...baseConfig.workspaces[0], tokenRef: 'GIT_TOKEN' }],
  }
  const admin = createAdmin({
    config,
    revision: () => revisionOf(config),
    service: () => undefined,
    workspaces: () => [],
    presets: async () => [],
    credentials: async (ref) => ({ configured: ref === 'GH_TOKEN', source: 'file' }),
    directoryExists: () => true,
  })
  const result = await admin.handle('describe', {})
  assert.equal(result.ok, true)
  assert.equal(result.value.config.workspaces[0].tokenRef, 'GIT_TOKEN')
  assert.equal(result.value.credentials.GIT_TOKEN.configured, false)
  assert.equal(result.value.credentials.GIT_TOKEN.source, 'file')
})


test('admin save preserves fields the page does not show', async () => {
  const config = {
    ...baseConfig,
    workspaces: [{
      workspacePath: '/tmp/w1',
      repository: 'o/r',
      ghCommand: '/opt/gh',
      model: { provider: 'p', model: 'm', reasoningEffort: 'high' },
    }],
  }
  let saved
  const { admin } = makeAdmin({
    config,
    revision: () => revisionOf(config),
    saveConfig: async (change) => { saved = change(config) },
  })
  const described = await admin.handle('describe', {})
  // The page echoes only the fields it shows.
  const result = await admin.handle('save', {
    revision: described.value.revision,
    config: {
      pollIntervalMs: 60000,
      workspaces: [{
        workspacePath: '/tmp/w1',
        repository: 'o/r',
        forge: 'github',
        triggerLabels: ['ready-for-agent'],
        model: { provider: 'p', model: 'm' },
      }],
    },
  })
  assert.equal(result.ok, true)
  assert.equal(saved.workspaces[0].ghCommand, '/opt/gh')
  assert.deepEqual(saved.workspacePolicy['/tmp/w1'].model, { provider: 'p', model: 'm', reasoningEffort: 'high' })
  assert.equal(Object.hasOwn(saved.workspaces[0], 'model'), false)

  // A different model pair drops the stale effort.
  const next = normalizeDraft({
    pollIntervalMs: 60000,
    workspaces: [{
      workspacePath: '/tmp/w1',
      repository: 'o/r',
      model: { provider: 'p2', model: 'm2' },
    }],
  }, config)
  assert.deepEqual(next.workspacePolicy['/tmp/w1'].model, { provider: 'p2', model: 'm2' })

  // The page sends the effort field; an empty one clears it to the model default.
  const cleared = normalizeDraft({
    webhookPath: '/superagent/github',
    giteaWebhookPath: '/superagent/gitea',
    gitlabWebhookPath: '/superagent/gitlab',
    workspaces: [{
      workspacePath: '/tmp/w1',
      repository: 'o/r',
      model: { provider: 'p', model: 'm', reasoningEffort: '' },
    }],
  }, config)
  assert.deepEqual(cleared.workspacePolicy['/tmp/w1'].model, { provider: 'p', model: 'm' })

  // A chosen effort is saved as given.
  const chosen = normalizeDraft({
    webhookPath: '/superagent/github',
    giteaWebhookPath: '/superagent/gitea',
    gitlabWebhookPath: '/superagent/gitlab',
    workspaces: [{
      workspacePath: '/tmp/w1',
      repository: 'o/r',
      model: { provider: 'p', model: 'm', reasoningEffort: 'low' },
    }],
  }, config)
  assert.deepEqual(chosen.workspacePolicy['/tmp/w1'].model, { provider: 'p', model: 'm', reasoningEffort: 'low' })
})

test('admin save rejects a bot without botId and a negative poll interval', async () => {
  const { admin, saves } = makeAdmin()
  const described = await admin.handle('describe', {})
  const result = await admin.handle('save', {
    revision: described.value.revision,
    config: {
      pollIntervalMs: -5,
      workspaces: [{
        workspacePath: '/tmp/w1',
        repository: 'o/r',
        bot: { botId: '', platform: 'dingtalk', clientId: 'APPKEY', clientSecret: 'APPSECRET' },
      }],
    },
  })
  assert.equal(result.ok, false)
  const paths = result.error.details.issues.map(issue => issue.path)
  assert.ok(paths.includes('pollIntervalMs'))
  assert.ok(paths.includes('workspaces.0.bot.botId'))
  assert.equal(saves(), 0)
})

test('release toggle: omitted means on, explicit false is kept, default true is dropped', () => {
  const on = normalizeDraft({
    workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r' }],
  }, baseConfig)
  assert.equal(Object.hasOwn(on, 'workspacePolicy'), false, 'default release (on) is not persisted')
  const off = normalizeDraft({
    workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', release: false }],
  }, baseConfig)
  assert.equal(off.workspacePolicy['/tmp/w1'].release, false)
  const explicitOn = normalizeDraft({
    workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', release: true }],
  }, baseConfig)
  assert.equal(Object.hasOwn(explicitOn, 'workspacePolicy'), false)
  assert.throws(
    () => normalizeDraft({ workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', release: 'yes' }] }, baseConfig),
    (error) => error.code === 'superagent/invalid-config'
      && error.details.issues.some(issue => issue.path === 'workspaces.0.release'),
  )
})

test('normalizeDraft accepts human-readable durations and stores whole milliseconds', () => {
  const next = normalizeDraft({
    pollIntervalMs: '1m',
    workspaces: [{
      workspacePath: '/tmp/w1',
      repository: 'o/r',
      sessionTimeoutMs: '24h',
    }],
  }, baseConfig)
  assert.equal(next.pollIntervalMs, 60000)
  // 24h is the default, so it is omitted from the persisted policy.
  assert.equal(Object.hasOwn(next, 'workspacePolicy'), false)

  const custom = normalizeDraft({
    pollIntervalMs: '1h30m',
    workspaces: [{
      workspacePath: '/tmp/w1',
      repository: 'o/r',
      sessionTimeoutMs: '2h',
    }],
  }, baseConfig)
  assert.equal(custom.pollIntervalMs, 90 * 60 * 1000)
  assert.equal(custom.workspacePolicy['/tmp/w1'].sessionTimeoutMs, 2 * 60 * 60 * 1000)

  // A plain number is still milliseconds; 0 keeps its meaning for pollIntervalMs.
  const zero = normalizeDraft({
    pollIntervalMs: '0',
    workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r' }],
  }, baseConfig)
  assert.equal(zero.pollIntervalMs, 0)
})

test('normalizeDraft rejects unparseable, negative and too-small durations with field errors', () => {
  for (const bad of ['abc', '10x', '', -1, '-5s', '1.5s']) {
    assert.throws(
      () => normalizeDraft({
        pollIntervalMs: bad,
        workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r' }],
      }, baseConfig),
      (error) => error.code === 'superagent/invalid-config'
        && error.details.issues.some(issue => issue.path === 'pollIntervalMs'),
      `pollIntervalMs ${JSON.stringify(bad)}`,
    )
    assert.throws(
      () => normalizeDraft({
        workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', sessionTimeoutMs: bad }],
      }, baseConfig),
      (error) => error.code === 'superagent/invalid-config'
        && error.details.issues.some(issue => issue.path === 'workspaces.0.sessionTimeoutMs'),
      `workspace durations ${JSON.stringify(bad)}`,
    )
  }
  // sessionTimeoutMs keeps its minimum of 1 ms.
  assert.throws(
    () => normalizeDraft({
      workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', sessionTimeoutMs: '0' }],
    }, baseConfig),
    (error) => error.code === 'superagent/invalid-config'
      && error.details.issues.some(issue => issue.path === 'workspaces.0.sessionTimeoutMs'),
  )
  assert.equal(normalizeDraft({
    workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', sessionTimeoutMs: '1ms' }],
  }, baseConfig).workspacePolicy['/tmp/w1'].sessionTimeoutMs, 1)
})

test('admin rpc refuses a non-owner peer', async () => {
  const { admin } = makeAdmin()
  const rpc = createAdminRpc(admin)
  const denied = await rpc('describe', {}, undefined, { principal: { kind: 'viewer' } })
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'superagent/forbidden')
  const allowed = await rpc('describe', {}, undefined, { principal: { kind: 'owner' } })
  assert.equal(allowed.ok, true)
})

test('admin save accepts gitlab without an explicit host (runtime default)', () => {
  const next = normalizeDraft({
    pollIntervalMs: 60000,
    workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', forge: 'gitlab' }],
  }, baseConfig)
  assert.equal(next.workspaces[0].forge, 'gitlab')
})

test('admin requeue asks the service to requeue the ticket and reports the new Run', async () => {
  const calls = []
  const { admin } = makeAdmin({
    service: () => ({
      status: () => ({ bots: [], activeRuns: 0, queuedRuns: 0 }),
      repo: {
        allBindings: () => [{ workspaceId: 'w1', workspacePath: '/tmp/w1', project: { repository: 'o/r', forge: 'github', host: 'github.com' } }],
        activeRuns: () => [],
        queuedRuns: () => [],
        ticketsOfState: () => [],
      },
      requeueTicket: async (ticketId) => {
        calls.push(ticketId)
        return { admit: true, reason: 'requeued', ticketId, runId: 'run-9', workspaceId: 'w1' }
      },
    }),
  })
  const result = await admin.handle('requeue', { ticketId: 'w1|o/r|issue|2' })
  assert.equal(result.ok, true)
  assert.deepEqual(result.value, { requeued: true, ticketId: 'w1|o/r|issue|2', runId: 'run-9' })
  assert.deepEqual(calls, ['w1|o/r|issue|2'])
})

test('admin requeue refuses a ticket that is not waiting and reports a missing ticket', async () => {
  const { admin } = makeAdmin({
    service: () => ({
      status: () => ({ bots: [], activeRuns: 0, queuedRuns: 0 }),
      repo: { allBindings: () => [], activeRuns: () => [], queuedRuns: () => [], ticketsOfState: () => [] },
      requeueTicket: async () => ({ admit: false, reason: 'ticket-not-waiting' }),
    }),
  })
  const refused = await admin.handle('requeue', { ticketId: 'w1|o/r|issue|2' })
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'superagent/requeue-refused')
  assert.equal(refused.error.details.reason, 'ticket-not-waiting')
  assert.equal((await admin.handle('requeue', {})).error.code, 'superagent/invalid-request')
})

test('admin review asks the service to start a read-only review and reports the new Run', async () => {
  const calls = []
  const { admin } = makeAdmin({
    service: () => ({
      status: () => ({ bots: [], activeRuns: 0, queuedRuns: 0 }),
      repo: { allBindings: () => [], activeRuns: () => [], queuedRuns: () => [], ticketsOfState: () => [] },
      reviewTicket: async (ticketId) => {
        calls.push(ticketId)
        return { admit: true, reason: 'review-scheduled', ticketId, runId: 'run-11', workspaceId: 'w1' }
      },
    }),
  })
  const result = await admin.handle('review', { ticketId: 'w1|o/r|pr|119' })
  assert.equal(result.ok, true)
  assert.deepEqual(result.value, { reviewed: true, ticketId: 'w1|o/r|pr|119', runId: 'run-11' })
  assert.deepEqual(calls, ['w1|o/r|pr|119'])
})

test('admin review refuses a ticket without a reviewable external PR and reports a missing ticket', async () => {
  const { admin } = makeAdmin({
    service: () => ({
      status: () => ({ bots: [], activeRuns: 0, queuedRuns: 0 }),
      repo: { allBindings: () => [], activeRuns: () => [], queuedRuns: () => [], ticketsOfState: () => [] },
      reviewTicket: async () => ({ admit: false, reason: 'not-external-pr' }),
    }),
  })
  const refused = await admin.handle('review', { ticketId: 'w1|o/r|pr|9' })
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'superagent/review-refused')
  assert.equal(refused.error.details.reason, 'not-external-pr')
  assert.equal((await admin.handle('review', {})).error.code, 'superagent/invalid-request')
})

test('admin status lists waiting and needs_human tickets that an operator can requeue', async () => {
  const waiting = {
    ticketId: 'w1|o/r|issue|2', workspaceId: 'w1', objectType: 'issue', number: 2, repository: 'o/r',
    title: 'Fix', state: 'waiting_external', waitReason: 'need info', labels: [], links: [],
  }
  const human = {
    ticketId: 'w1|o/r|issue|3', workspaceId: 'w1', objectType: 'issue', number: 3, repository: 'o/r',
    title: 'Interrupted', state: 'needs_human', waitReason: 'run interrupted; verify side effects before retrying',
    labels: [], links: [],
  }
  const externalPr = {
    ticketId: 'w1|o/r|pr|5', workspaceId: 'w1', objectType: 'pr', number: 5, repository: 'o/r',
    state: 'waiting_external', source: { kind: 'external' },
  }
  const { admin } = makeAdmin({
    service: () => ({
      status: () => ({ bots: [], activeRuns: 0, queuedRuns: 0 }),
      repo: {
        allBindings: () => [{ workspaceId: 'w1' }],
        activeRuns: () => [],
        queuedRuns: () => [],
        ticketsOfState: (workspaceId, state) => [waiting, human, externalPr].filter(t => t.state === state),
      },
    }),
  })
  const result = await admin.handle('status', {})
  assert.deepEqual(result.value.waitingTickets.map(t => [t.ticketId, t.state]), [
    ['w1|o/r|issue|2', 'waiting_external'],
    ['w1|o/r|issue|3', 'needs_human'],
  ])
  assert.equal(result.value.waitingTickets[0].waitReason, 'need info')
  assert.equal(result.value.waitingTickets[1].waitReason, 'run interrupted; verify side effects before retrying')
})

test('admin describe includes the updater snapshot and defaults when no updater is wired', async () => {
  const { admin } = makeAdmin()
  const described = await admin.handle('describe', {})
  assert.equal(described.value.update.supported, false)
  assert.equal(described.value.update.available, false)
  assert.equal((await admin.handle('checkUpdate', {})).error.code, 'superagent/update-unsupported')
  assert.equal((await admin.handle('updatePlugin', {})).error.code, 'superagent/update-unsupported')
})

test('admin checkUpdate and updatePlugin delegate to the updater and report its result', async () => {
  const seen = []
  let available = true
  const updater = {
    status: () => ({ supported: true, repository: 'yakumioto/dsh-workspace-superagent', current: 'old', latest: 'new', available }),
    check: async () => { seen.push('check'); return updater.status() },
    update: async () => {
      seen.push('update')
      available = false
      return { updated: true, current: 'new', latest: 'new', reload: { reloaded: true }, status: updater.status() }
    },
  }
  const { admin } = makeAdmin({ updater: () => updater })
  const described = await admin.handle('describe', {})
  assert.equal(described.value.update.supported, true)
  assert.equal(described.value.update.available, true)

  const checked = await admin.handle('checkUpdate', {})
  assert.equal(checked.ok, true)
  assert.equal(checked.value.latest, 'new')

  const updated = await admin.handle('updatePlugin', {})
  assert.equal(updated.ok, true)
  assert.equal(updated.value.updated, true)
  assert.equal(updated.value.current, 'new')
  assert.equal(updated.value.reload.reloaded, true)
  assert.equal(updated.value.status.available, false)
  assert.deepEqual(seen, ['check', 'update'])
})

test('admin updatePlugin reports up-to-date, refused and failed updates', async () => {
  const { admin: upToDate } = makeAdmin({ updater: () => ({ status: () => ({ supported: true, available: false }), check: async () => ({}), update: async () => ({ updated: false, reason: 'up-to-date' }) }) })
  const current = await upToDate.handle('updatePlugin', {})
  assert.equal(current.ok, true)
  assert.equal(current.value.updated, false)
  assert.equal(current.value.reason, 'up-to-date')

  const { admin: unsupported } = makeAdmin({ updater: () => ({ status: () => ({ supported: false, available: false }), update: async () => ({ updated: false, reason: 'unsupported' }) }) })
  assert.equal((await unsupported.handle('updatePlugin', {})).error.code, 'superagent/update-unsupported')

  const { admin: failing } = makeAdmin({ updater: () => ({ status: () => ({ supported: true, available: true }), update: async () => ({ updated: false, reason: 'command-failed', message: 'ERR_PNPM_FETCH_404' }) }) })
  const failed = await failing.handle('updatePlugin', {})
  assert.equal(failed.ok, false)
  assert.equal(failed.error.code, 'superagent/update-failed')
  assert.match(failed.error.message, /ERR_PNPM_FETCH_404/)
})

test('admin describe flattens workspace registry entities into plain values the RPC can serialize', async () => {
  const entity = { id: 'w1', host: { private: true }, record: { path: '/tmp/w1', title: 'Alpha' } }
  Object.defineProperties(entity, {
    path: { get() { return this.record.path } },
    title: { get() { return this.record.title } },
  })
  const { admin } = makeAdmin({ workspaces: () => [entity] })
  const result = await admin.handle('describe', {})
  assert.equal(result.ok, true)
  assert.deepEqual(result.value.options.workspaces, [{ id: 'w1', path: '/tmp/w1', title: 'Alpha' }])
  assert.deepEqual(JSON.parse(JSON.stringify(result.value.options.workspaces)), [{ id: 'w1', path: '/tmp/w1', title: 'Alpha' }])
})

test('workspace proxy: string and object forms normalize, validate protocol and drop defaults', () => {
  const next = normalizeDraft({
    workspaces: [
      { workspacePath: '/tmp/w1', repository: 'o/r', proxy: ' socks5://127.0.0.1:1080 ' },
      { workspacePath: '/tmp/w2', repository: 'o/r2', proxy: { url: ' http://127.0.0.1:7890 ', noProxy: ' localhost,.internal ' } },
      { workspacePath: '/tmp/w3', repository: 'o/r3', proxy: { url: 'http://127.0.0.1:7890', noProxy: '   ' } },
      { workspacePath: '/tmp/w4', repository: 'o/r4', proxy: '' },
    ],
  }, baseConfig, { directoryExists: () => true })
  assert.deepEqual(next.workspaces[0].proxy, { url: 'socks5://127.0.0.1:1080' })
  assert.deepEqual(next.workspaces[1].proxy, { url: 'http://127.0.0.1:7890', noProxy: 'localhost,.internal' })
  assert.deepEqual(next.workspaces[2].proxy, { url: 'http://127.0.0.1:7890' })
  assert.equal('proxy' in next.workspaces[3], false)
  assert.throws(
    () => normalizeDraft({ workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', proxy: 'ftp://127.0.0.1:21' }] }, baseConfig),
    (error) => error.code === 'superagent/invalid-config'
      && error.details.issues.some(issue => issue.path === 'workspaces.0.proxy'),
  )
  assert.throws(
    () => normalizeDraft({ workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', proxy: { url: '' } }] }, baseConfig),
    (error) => error.code === 'superagent/invalid-config'
      && error.details.issues.some(issue => issue.path === 'workspaces.0.proxy'),
  )
})

test('admin channel registration uses rpc.handle when the Connection provides it', () => {
  const calls = []
  const disposer = () => {}
  const scope = {
    connection: {
      rpc: { handle: (channel, handler) => { calls.push(['handle', channel, handler]); return disposer } },
      register: () => { throw new Error('register must not be used when rpc.handle works') },
    },
  }
  const handler = () => {}
  assert.equal(registerAdminChannel(scope, '/workspace-superagent-admin', handler), disposer)
  assert.deepEqual(calls, [['handle', '/workspace-superagent-admin', handler]])
})

test('admin channel registration falls back to connection.register on DSH 0.2.2', () => {
  const calls = []
  const disposer = () => {}
  const scope = {
    connection: {
      rpc: { handle: () => { throw new Error('cannot get property "webServer" without inject') } },
      register: (owner, channel, handler) => { calls.push([owner, channel, handler]); return disposer },
    },
  }
  const handler = () => {}
  assert.equal(registerAdminChannel(scope, '/workspace-superagent-admin', handler), disposer)
  assert.deepEqual(calls, [[scope, '/workspace-superagent-admin', handler]])
})

test('admin channel registration rethrows when neither registration path is available', () => {
  const scope = { connection: { rpc: { handle: () => { throw new Error('boom') } } } }
  assert.throws(() => registerAdminChannel(scope, '/workspace-superagent-admin', () => {}), /boom/)
})

// ---- External Issue approval panel ----------------------------------------

test('admin status lists Issues awaiting approval with author, triage summary and Issue link', async () => {
  const awaiting = {
    ticketId: 'w1|o/r|issue|7', workspaceId: 'w1', objectType: 'issue', number: 7, repository: 'o/r',
    title: 'Crash on login', state: 'awaiting_approval', source: { kind: 'external', actor: 'eve', trusted: false },
    triage: { at: 't', verdict: 'actionable', summary: 'clear bug, small scope', commentId: 100, url: 'https://github.com/o/r/issues/7#issuecomment-100' },
    labels: [], links: [],
  }
  const glAwaiting = {
    ticketId: 'w2|g/p|issue|9', workspaceId: 'w2', objectType: 'issue', number: 9, repository: 'g/p',
    title: 'Feature', state: 'awaiting_approval', source: { kind: 'external', actor: 'bob', trusted: false },
    triage: { at: 't', verdict: 'needs-info', summary: 'needs repro' }, labels: [], links: [],
  }
  const prAwaiting = {
    ticketId: 'w1|o/r|pr|8', workspaceId: 'w1', objectType: 'pr', number: 8, repository: 'o/r',
    title: 'PR', state: 'awaiting_approval', source: { kind: 'external' }, labels: [], links: [],
  }
  const bindings = [
    { workspaceId: 'w1', project: { forge: 'github', host: 'github.com', repository: 'o/r' } },
    { workspaceId: 'w2', project: { forge: 'gitlab', host: 'gitlab.example', repository: 'g/p' } },
  ]
  const tickets = [awaiting, glAwaiting, prAwaiting]
  const { admin } = makeAdmin({
    service: () => ({
      status: () => ({ bots: [], activeRuns: 0, queuedRuns: 0 }),
      repo: {
        allBindings: () => bindings,
        activeRuns: () => [],
        queuedRuns: () => [],
        ticketsOfState: (workspaceId, state) => tickets.filter(t => t.workspaceId === workspaceId && t.state === state),
      },
    }),
  })
  const result = await admin.handle('status', {})
  assert.deepEqual(result.value.awaitingApproval.map(t => t.ticketId), ['w1|o/r|issue|7', 'w2|g/p|issue|9'])
  const [first, second] = result.value.awaitingApproval
  assert.equal(first.author, 'eve')
  assert.equal(first.title, 'Crash on login')
  assert.equal(first.url, 'https://github.com/o/r/issues/7')
  assert.equal(first.triage.verdict, 'actionable')
  assert.equal(first.triage.summary, 'clear bug, small scope')
  assert.equal(first.triage.commentUrl, 'https://github.com/o/r/issues/7#issuecomment-100')
  assert.equal(second.url, 'https://gitlab.example/g/p/-/issues/9')
  assert.equal(second.triage.summary, 'needs repro')
})

test('admin approve and reject ask the service and report success, refusal and invalid requests', async () => {
  const calls = []
  const { admin } = makeAdmin({
    service: () => ({
      status: () => ({ bots: [], activeRuns: 0, queuedRuns: 0 }),
      repo: { allBindings: () => [], activeRuns: () => [], queuedRuns: () => [], ticketsOfState: () => [] },
      approveTicket: async (ticketId) => {
        calls.push(['approve', ticketId])
        return { admit: true, reason: 'approved', ticketId, runId: 'run-12', workspaceId: 'w1' }
      },
      rejectTicket: async (ticketId) => {
        calls.push(['reject', ticketId])
        return { admit: true, reason: 'rejected', ticketId, workspaceId: 'w1' }
      },
    }),
  })
  const approved = await admin.handle('approve', { ticketId: 'w1|o/r|issue|7' })
  assert.deepEqual(approved.value, { approved: true, ticketId: 'w1|o/r|issue|7', runId: 'run-12' })
  const rejected = await admin.handle('reject', { ticketId: 'w1|o/r|issue|8' })
  assert.deepEqual(rejected.value, { rejected: true, ticketId: 'w1|o/r|issue|8' })
  assert.deepEqual(calls, [['approve', 'w1|o/r|issue|7'], ['reject', 'w1|o/r|issue|8']])
  assert.equal((await admin.handle('approve', {})).error.code, 'superagent/invalid-request')
  assert.equal((await admin.handle('reject', {})).error.code, 'superagent/invalid-request')

  const { admin: refusing } = makeAdmin({
    service: () => ({
      status: () => ({ bots: [], activeRuns: 0, queuedRuns: 0 }),
      repo: { allBindings: () => [], activeRuns: () => [], queuedRuns: () => [], ticketsOfState: () => [] },
      approveTicket: async () => ({ admit: false, reason: 'not-awaiting-approval' }),
      rejectTicket: async () => ({ admit: false, reason: 'ticket-missing' }),
    }),
  })
  const refused = await refusing.handle('approve', { ticketId: 'w1|o/r|issue|7' })
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'superagent/approve-refused')
  assert.equal(refused.error.details.reason, 'not-awaiting-approval')
  const missing = await refusing.handle('reject', { ticketId: 'nope' })
  assert.equal(missing.error.code, 'superagent/ticket-missing')
  assert.equal((await refusing.handle('approve', { ticketId: 'x' })).error.code, 'superagent/approve-refused')
})

test('normalizeDraft saves and clears approveExternalIssues and maxAwaitingApproval; defaults keep the approval gate on', () => {
  const config = { ...baseConfig }
  // Defaults: approveExternalIssues is true (approval on) and maxAwaitingApproval is 20.
  const defaults = normalizeDraft({ ...config }, config)
  assert.equal(Object.hasOwn(defaults, 'workspacePolicy'), false)
  assert.equal(WORKSPACE_POLICY_DEFAULTS.approveExternalIssues, true)
  assert.equal(WORKSPACE_POLICY_DEFAULTS.maxAwaitingApproval, 20)

  const off = normalizeDraft({ ...config, workspaces: [{ ...config.workspaces[0], approveExternalIssues: false }] }, config)
  assert.equal(off.workspacePolicy['/tmp/w1'].approveExternalIssues, false)
  const limited = normalizeDraft({ ...config, workspaces: [{ ...config.workspaces[0], maxAwaitingApproval: 5 }] }, config)
  assert.equal(limited.workspacePolicy['/tmp/w1'].maxAwaitingApproval, 5)
  assert.equal((() => {
    const none = normalizeDraft({ ...config, workspaces: [{ ...config.workspaces[0], maxAwaitingApproval: 0 }] }, config)
    return none.workspacePolicy['/tmp/w1'].maxAwaitingApproval
  })(), 0)
  assert.throws(
    () => normalizeDraft({ ...config, workspaces: [{ ...config.workspaces[0], approveExternalIssues: 'yes' }] }, config),
    (error) => error.code === 'superagent/invalid-config'
      && error.details.issues.some(issue => issue.path === 'workspaces.0.approveExternalIssues'),
  )
  assert.throws(
    () => normalizeDraft({ ...config, workspaces: [{ ...config.workspaces[0], maxAwaitingApproval: -1 }] }, config),
    (error) => error.code === 'superagent/invalid-config'
      && error.details.issues.some(issue => issue.path === 'workspaces.0.maxAwaitingApproval'),
  )
})

test('admin describe returns approveExternalIssues and maxAwaitingApproval as configured', async () => {
  const configured = {
    ...baseConfig,
    workspaces: [{ ...baseConfig.workspaces[0], approveExternalIssues: false, maxAwaitingApproval: 3 }],
  }
  const admin = createAdmin({
    config: configured,
    revision: () => revisionOf(configured),
    service: () => undefined,
    workspaces: () => [],
    presets: async () => [],
    credentials: async () => undefined,
  })
  const result = await admin.handle('describe', {})
  assert.equal(result.ok, true)
  assert.equal(result.value.config.workspaces[0].approveExternalIssues, false)
  assert.equal(result.value.config.workspaces[0].maxAwaitingApproval, 3)
})

test('admin save accepts gitee with a host and requires the host; forge list includes gitee', () => {
  const accepted = normalizeDraft({
    pollIntervalMs: 60000,
    workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', forge: 'gitee', host: 'gitee.com', tokenRef: 'GITEE_TOKEN' }],
  }, baseConfig)
  assert.equal(accepted.workspaces[0].forge, 'gitee')
  assert.equal(accepted.workspaces[0].host, 'gitee.com')
  assert.throws(() => normalizeDraft({
    pollIntervalMs: 60000,
    workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', forge: 'gitee' }],
  }, baseConfig), (error) => error.details?.issues?.some(issue => issue.path === 'workspaces.0.host'))
})

test('admin status builds the Gitee Issue link from the string issue id', async () => {
  const giteeAwaiting = {
    ticketId: 'w3|o/r|issue|IL67YF', workspaceId: 'w3', objectType: 'issue', number: 'IL67YF', repository: 'o/r',
    title: 'Gitee issue', state: 'awaiting_approval', source: { kind: 'external', actor: 'eve', trusted: false },
    triage: { at: 't', verdict: 'actionable', summary: 's' }, labels: [], links: [],
  }
  const { admin } = makeAdmin({
    service: () => ({
      status: () => ({ bots: [], activeRuns: 0, queuedRuns: 0 }),
      repo: {
        allBindings: () => [{ workspaceId: 'w3', project: { forge: 'gitee', host: 'gitee.com', repository: 'o/r' } }],
        activeRuns: () => [],
        queuedRuns: () => [],
        ticketsOfState: (workspaceId, state) => (state === 'awaiting_approval' ? [giteeAwaiting] : []),
      },
    }),
  })
  const result = await admin.handle('status', {})
  assert.equal(result.value.awaitingApproval[0].url, 'https://gitee.com/o/r/issues/IL67YF')
  assert.equal(result.value.awaitingApproval[0].number, 'IL67YF')
})

test('normalizeDraft normalizes a host with a scheme/port/subpath and rejects malformed hosts', () => {
  const draft = (host, extra = {}) => normalizeDraft({
    workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', forge: 'gitlab', host, ...extra }],
  }, baseConfig, { directoryExists: () => true })
  assert.equal(draft('http://10.190.128.13/').workspaces[0].host, 'http://10.190.128.13')
  assert.equal(draft('https://x/').workspaces[0].host, 'https://x')
  assert.equal(draft('git.example.com:8080').workspaces[0].host, 'git.example.com:8080')
  assert.equal(draft('http://x/gitlab/').workspaces[0].host, 'http://x/gitlab')
  assert.equal('host' in draft('github.com', { forge: 'github' }).workspaces[0], false, 'the github.com default stays omitted')
  for (const bad of ['ftp://x', 'http://', 'git example.com']) {
    assert.throws(() => draft(bad), (error) => error.code === 'superagent/invalid-config'
      && error.details.issues.some(issue => issue.path === 'workspaces.0.host'), bad)
  }
})

test('normalizeDraft keeps a stored apiUrl the page no longer sends and validates a draft-supplied one', () => {
  const current = {
    ...baseConfig,
    workspaces: [{ ...baseConfig.workspaces[0], forge: 'gitlab', host: 'http://10.190.128.13', apiUrl: 'http://10.190.128.13/api/v4' }],
  }
  const kept = normalizeDraft({
    workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', forge: 'gitlab', host: 'http://10.190.128.13/' }],
  }, current, { directoryExists: () => true })
  assert.equal(kept.workspaces[0].host, 'http://10.190.128.13')
  assert.equal(kept.workspaces[0].apiUrl, 'http://10.190.128.13/api/v4', 'an old apiUrl override survives a save without the field')
  const cleared = normalizeDraft({
    workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', forge: 'gitlab', host: 'http://10.190.128.13', apiUrl: '' }],
  }, current, { directoryExists: () => true })
  assert.equal('apiUrl' in cleared.workspaces[0], false)
  const override = normalizeDraft({
    workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', forge: 'gitlab', host: 'http://10.190.128.13', apiUrl: 'https://proxy.example/gitlab/api/v4' }],
  }, current, { directoryExists: () => true })
  assert.equal(override.workspaces[0].apiUrl, 'https://proxy.example/gitlab/api/v4')
  assert.throws(() => normalizeDraft({
    workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', forge: 'gitlab', host: 'http://10.190.128.13', apiUrl: 'ftp://x/api' }],
  }, current, { directoryExists: () => true }), (error) => error.code === 'superagent/invalid-config'
    && error.details.issues.some(issue => issue.path === 'workspaces.0.apiUrl'))
})

test('admin status builds the Issue link with the host scheme and subpath', async () => {
  const awaiting = {
    ticketId: 'w1|g/p|issue|3', workspaceId: 'w1', objectType: 'issue', number: 3, repository: 'g/p',
    title: 'Host scheme', state: 'awaiting_approval', source: { kind: 'external', actor: 'eve', trusted: false },
    labels: [], links: [],
  }
  const { admin } = makeAdmin({
    service: () => ({
      status: () => ({ bots: [], activeRuns: 0, queuedRuns: 0 }),
      repo: {
        allBindings: () => [{ workspaceId: 'w1', project: { forge: 'gitlab', host: 'http://x/gitlab', repository: 'g/p' } }],
        activeRuns: () => [],
        queuedRuns: () => [],
        ticketsOfState: () => [awaiting],
      },
    }),
  })
  const result = await admin.handle('status', {})
  assert.equal(result.value.awaitingApproval[0].url, 'http://x/gitlab/g/p/-/issues/3')
})

test('admin status lists no Epics when the workspace has none', async () => {
  const { admin } = makeAdmin({
    service: () => ({
      status: () => ({ bots: [], activeRuns: 0, queuedRuns: 0 }),
      repo: { allBindings: () => [], activeRuns: () => [], queuedRuns: () => [], allEpics: () => [] },
    }),
  })
  const result = await admin.handle('status', {})
  assert.deepEqual(result.value.epics, [])
})

test('admin status reports one Epic with its subs, Issue link and PR facts', async () => {
  const ticket = {
    ticketId: 'w1|o/r|issue|7', workspaceId: 'w1', objectType: 'issue', number: 7, repository: 'o/r',
    title: 'Split the login flow', state: 'tracking', labels: [], links: [],
  }
  const epic = {
    epicId: 'w1|w1|o/r|issue|7',
    workspaceId: 'w1',
    ticketId: 'w1|o/r|issue|7',
    number: 7,
    repository: 'o/r',
    branch: 'agent/issue-7',
    baseBranch: 'main',
    state: 'running',
    sessionId: 's1',
    subs: [
      {
        subId: 'w1|w1|o/r|issue|7|01', key: '01', ticketId: 'w1|o/r|issue|11', number: 11,
        title: 'Extract the session store', body: 'b', dependsOn: [], state: 'merged', attempts: 1,
        prNumber: 21, prUrl: 'https://github.com/o/r/pull/21', headSha: 'a1',
      },
      {
        subId: 'w1|w1|o/r|issue|7|02', key: '02', ticketId: 'w1|o/r|issue|12', number: 12,
        title: 'Add the cookie adapter', body: 'b', dependsOn: ['01'], state: 'awaiting_review', attempts: 2,
        prNumber: 22, prUrl: 'https://github.com/o/r/pull/22', headSha: 'a2',
      },
      {
        subId: 'w1|w1|o/r|issue|7|03', key: '03',
        title: 'Cover the migration', body: 'b', dependsOn: ['02'], state: 'pending', attempts: 0,
      },
    ],
    createdAt: 't', updatedAt: 't',
  }
  const { admin } = makeAdmin({
    service: () => ({
      status: () => ({ bots: [], activeRuns: 1, queuedRuns: 0 }),
      repo: {
        allBindings: () => [{ workspaceId: 'w1', workspacePath: '/tmp/w1', project: { forge: 'github', host: 'github.com', repository: 'o/r' } }],
        activeRuns: () => [],
        queuedRuns: () => [],
        allEpics: () => [epic],
        tickets: { get: id => (id === ticket.ticketId ? ticket : undefined) },
      },
    }),
  })
  const result = await admin.handle('status', {})
  assert.equal(result.value.epics.length, 1)
  const [row] = result.value.epics
  assert.equal(row.epicId, epic.epicId)
  assert.equal(row.title, 'Split the login flow')
  assert.equal(row.state, 'running')
  assert.equal(row.branch, 'agent/issue-7')
  assert.equal(row.baseBranch, 'main')
  assert.equal(row.url, 'https://github.com/o/r/issues/7')
  assert.equal(row.prNumber, null, 'an Epic without its own PR reports null')
  assert.equal(row.prUrl, '')
  assert.deepEqual(row.subs.map(sub => [sub.key, sub.state, sub.dependsOn, sub.attempts]), [
    ['01', 'merged', [], 1],
    ['02', 'awaiting_review', ['01'], 2],
    ['03', 'pending', ['02'], 0],
  ])
  assert.equal(row.subs[0].prNumber, 21)
  assert.equal(row.subs[0].prUrl, 'https://github.com/o/r/pull/21')
  assert.equal(row.subs[0].number, 11)
  assert.equal(row.subs[2].number, null, 'a sub without a Ticket yet reports null')
  assert.equal(row.subs[2].prNumber, null)
})

test('admin status sorts settled Epics below the live ones and tolerates a missing binding', async () => {
  const epic = (number, state) => ({
    epicId: `w1|w1|o/r|issue|${number}`,
    workspaceId: number === 3 ? 'w2' : 'w1',
    ticketId: `w${number}|o/r|issue|${number}`,
    number,
    repository: 'o/r',
    branch: `agent/issue-${number}`,
    baseBranch: 'main',
    state,
    sessionId: `s${number}`,
    subs: [],
    createdAt: 't', updatedAt: 't',
  })
  // A done Epic comes first in the repo's own order, so only the sort can move it.
  const epics = [epic(1, 'done'), epic(2, 'running'), epic(3, 'needs_human'), epic(4, 'cancelled'), epic(5, 'planning')]
  const { admin } = makeAdmin({
    service: () => ({
      status: () => ({ bots: [], activeRuns: 0, queuedRuns: 0 }),
      repo: {
        // Workspace w2 has no binding at all: the row is still listed, with no URL.
        allBindings: () => [{ workspaceId: 'w1', project: { forge: 'github', host: 'github.com', repository: 'o/r' } }],
        activeRuns: () => [],
        queuedRuns: () => [],
        allEpics: () => epics,
        tickets: { get: id => ({ ticketId: id, title: `Issue ${id}`, number: 1, repository: 'o/r' }) },
      },
    }),
  })
  const result = await admin.handle('status', {})
  assert.deepEqual(result.value.epics.map(row => [row.number, row.state]), [
    [2, 'running'], [3, 'needs_human'], [5, 'planning'], [1, 'done'], [4, 'cancelled'],
  ])
  assert.equal(result.value.epics[0].url, 'https://github.com/o/r/issues/1')
  assert.equal(result.value.epics[1].url, '', 'an Epic in an unbound workspace has no Issue link')
})

test('admin status keeps working when the repo has no Epic accessor', async () => {
  const { admin } = makeAdmin()
  const result = await admin.handle('status', {})
  assert.deepEqual(result.value.epics, [])
})

// --- Runtime policy: saving a workspace's retunable fields in place (#218) ---

// A config written after the runtime fields moved out of the workspace rows:
// the row is exactly what normalizeDraft produces for it, so a save that only
// retunes the policy leaves the row byte-identical and needs no reload.
const migratedConfig = {
  pollIntervalMs: 60000,
  workspacePolicy: { '/tmp/w1': { maxConcurrency: 5 } },
  workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', triggerLabels: [] }],
}

function policyAdmin(current) {
  let saved
  const { admin } = makeAdmin({
    config: current,
    revision: () => revisionOf(current),
    saveConfig: async (change) => { saved = change(current) },
  })
  return { admin, saved: () => saved }
}

test('describe presents every workspace runtime field where the page edits it, resolved to the value it runs with', async () => {
  const { admin } = policyAdmin(structuredClone(migratedConfig))
  const result = await admin.handle('describe', {})
  assert.equal(result.ok, true)
  // The page edits a workspace's runtime fields in its row, so the view carries
  // the resolved policy there instead of the stored map — one place to read.
  assert.equal(Object.hasOwn(result.value.config, 'workspacePolicy'), false)
  const row = result.value.config.workspaces[0]
  assert.equal(row.maxConcurrency, 5)
  // The rest of the row is the effective value, so the form shows a concrete
  // value without the stored config repeating a default.
  assert.equal(row.retryLimit, 3)
  assert.equal(row.agentPreset, 'standard')
  assert.equal(row.sessionTimeoutMs, 86400000)
  assert.equal(row.reviewExternalPr, true)
  assert.equal(row.approveExternalIssues, true)
  assert.equal(row.maxAwaitingApproval, 20)
  assert.equal(row.reclaimWorktrees, true)
  assert.equal(row.release, true)
  assert.equal(row.repository, 'o/r')
  assert.equal(Object.hasOwn(row, 'model'), false)
})

test('a save that only retunes a runtime field writes workspacePolicy, clears the row key and applies in place', async () => {
  const { admin, saved } = policyAdmin(structuredClone(migratedConfig))
  const described = await admin.handle('describe', {})
  const result = await admin.handle('save', {
    revision: described.value.revision,
    config: {
      pollIntervalMs: 60000,
      workspaces: [{
        workspacePath: '/tmp/w1',
        repository: 'o/r',
        triggerLabels: [],
        maxConcurrency: '7',
      }],
    },
  })
  assert.equal(result.ok, true)
  assert.equal(result.value.saved, true)
  // A save reports only that the draft is persisted and in effect: there is no
  // restart to report, whatever the change costs.
  assert.equal(Object.hasOwn(result.value, 'applied'), false)
  const next = saved()
  assert.equal(next.workspacePolicy['/tmp/w1'].maxConcurrency, 7)
  assert.equal(Object.hasOwn(next.workspaces[0], 'maxConcurrency'), false)
  // The row is untouched, so the save only rewrites the policy map.
  assert.deepEqual(next.workspaces, migratedConfig.workspaces)
})

test('a legacy row keeps its runtime value through the page and through a save that does not mention it', async () => {
  // Written before the fields moved out of the rows.
  const legacy = {
    pollIntervalMs: 60000,
    workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', maxConcurrency: 5, sessionTimeoutMs: 7200000 }],
  }
  const { admin, saved } = policyAdmin(structuredClone(legacy))

  const described = await admin.handle('describe', {})
  // The form sees the row's value instead of falling back to the default of 2.
  assert.equal(described.value.config.workspaces[0].maxConcurrency, 5)
  assert.equal(described.value.config.workspaces[0].sessionTimeoutMs, 7200000)

  // The page echoes the policy values back inside the row; a save that does not
  // touch them must not reset them to their defaults.
  const result = await admin.handle('save', {
    revision: described.value.revision,
    config: {
      pollIntervalMs: 60000,
      workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r' }],
    },
  })
  assert.equal(result.ok, true)
  // Moving the fields out of the row rewrites the row. Nothing reloads either
  // way: the reply says the draft is saved and in effect.
  assert.equal(Object.hasOwn(result.value, 'applied'), false)
  const next = saved()
  assert.equal(next.workspacePolicy['/tmp/w1'].maxConcurrency, 5)
  assert.equal(next.workspacePolicy['/tmp/w1'].sessionTimeoutMs, 7200000)
  assert.equal(Object.hasOwn(next.workspaces[0], 'maxConcurrency'), false)
  assert.equal(Object.hasOwn(next.workspaces[0], 'sessionTimeoutMs'), false)

  // Once migrated, the same value survives a second save unchanged and in place.
  const second = policyAdmin(structuredClone(next))
  const describedAgain = await second.admin.handle('describe', {})
  const again = await second.admin.handle('save', {
    revision: describedAgain.value.revision,
    config: {
      pollIntervalMs: 45000,
      workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r' }],
    },
  })
  assert.equal(again.ok, true)
  assert.equal(Object.hasOwn(again.value, 'applied'), false)
  assert.equal(second.saved().workspacePolicy['/tmp/w1'].maxConcurrency, 5)
})

test('changing a binding field saves in place; a default runtime value is not written', async () => {
  const { admin, saved } = policyAdmin(structuredClone(migratedConfig))
  const described = await admin.handle('describe', {})
  const result = await admin.handle('save', {
    revision: described.value.revision,
    config: {
      pollIntervalMs: 60000,
      workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r2' }],
    },
  })
  assert.equal(result.ok, true)
  assert.equal(Object.hasOwn(result.value, 'applied'), false)
  assert.equal(saved().workspaces[0].repository, 'o/r2')

  // Setting every runtime field back to its default leaves no policy entry at
  // all rather than a map of values the runtime already uses.
  const cleared = policyAdmin(structuredClone(migratedConfig))
  const clearedDescribed = await cleared.admin.handle('describe', {})
  await cleared.admin.handle('save', {
    revision: clearedDescribed.value.revision,
    config: {
      pollIntervalMs: 60000,
      workspaces: [{
        workspacePath: '/tmp/w1',
        repository: 'o/r',
        triggerLabels: [],
        maxConcurrency: 2,
        retryLimit: 3,
        agentPreset: 'standard',
        sessionTimeoutMs: '24h',
        reviewExternalPr: true,
        approveExternalIssues: true,
        maxAwaitingApproval: 20,
        reclaimWorktrees: true,
        release: true,
      }],
    },
  })
  assert.equal(Object.hasOwn(cleared.saved(), 'workspacePolicy'), false)

  // An explicit non-default value is written, including the flags that default on.
  // This config has no policy entry yet, so an unmentioned value stays unwritten.
  const plain = { pollIntervalMs: 60000, workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', triggerLabels: [] }] }
  const explicit = policyAdmin(structuredClone(plain))
  const explicitDescribed = await explicit.admin.handle('describe', {})
  const explicitSave = await explicit.admin.handle('save', {
    revision: explicitDescribed.value.revision,
    config: {
      pollIntervalMs: 60000,
      workspaces: [{
        workspacePath: '/tmp/w1',
        repository: 'o/r',
        triggerLabels: [],
        release: false,
        maxAwaitingApproval: 0,
        agentPreset: 'review',
      }],
    },
  })
  assert.equal(Object.hasOwn(explicitSave.value, 'applied'), false)
  const entry = explicit.saved().workspacePolicy['/tmp/w1']
  assert.equal(entry.release, false)
  assert.equal(entry.maxAwaitingApproval, 0)
  assert.equal(entry.agentPreset, 'review')
  assert.equal(entry.maxConcurrency, undefined, 'an unmentioned value is left to the runtime default')
  assert.equal(entry.retryLimit, undefined)
  assert.equal(explicit.saved().workspaces[0].release, undefined, 'the row carries binding fields only')
})

test('the workspace model round-trips through workspacePolicy and a partial pair is still rejected', async () => {
  const { admin, saved } = policyAdmin(structuredClone(migratedConfig))
  const described = await admin.handle('describe', {})
  const result = await admin.handle('save', {
    revision: described.value.revision,
    config: {
      pollIntervalMs: 60000,
      workspaces: [{
        workspacePath: '/tmp/w1',
        repository: 'o/r',
        triggerLabels: [],
        model: { provider: 'p', model: 'm', reasoningEffort: 'high' },
      }],
    },
  })
  assert.equal(result.ok, true)
  assert.equal(Object.hasOwn(result.value, 'applied'), false)
  assert.deepEqual(saved().workspacePolicy['/tmp/w1'].model, { provider: 'p', model: 'm', reasoningEffort: 'high' })
  assert.equal(Object.hasOwn(saved().workspaces[0], 'model'), false)

  // The page shows it back where the form reads it.
  const again = policyAdmin(structuredClone(saved()))
  const describedAgain = await again.admin.handle('describe', {})
  assert.deepEqual(describedAgain.value.config.workspaces[0].model, { provider: 'p', model: 'm', reasoningEffort: 'high' })

  // A half-filled pair keeps the page's field path and its message.
  const broken = await again.admin.handle('save', {
    revision: describedAgain.value.revision,
    config: {
      pollIntervalMs: 60000,
      workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', model: { provider: 'p' } }],
    },
  })
  assert.equal(broken.ok, false)
  assert.equal(broken.error.code, 'superagent/invalid-config')
  const hit = broken.error.details.issues.find(issue => issue.path === 'workspaces.0.model')
  assert.ok(hit)
  assert.equal(hit.message, 'model requires both provider and model')
})

test('a migrated config survives the round trip through the page form without losing its runtime values', async () => {
  // The trap: the form reads a workspace's runtime fields off its row, so a
  // page view that removed them would render the defaults and save them back,
  // silently destroying a stored value the operator never touched.
  const { admin, saved } = policyAdmin(structuredClone(migratedConfig))
  const described = await admin.handle('describe', {})
  const page = described.value.config

  // What the client's fromWorkspace/toConfig pair does with one row: every
  // runtime field it shows is read back out and echoed into the draft.
  const row = page.workspaces[0]
  const echoed = {
    workspacePath: row.workspacePath,
    repository: row.repository,
    triggerLabels: row.triggerLabels,
    maxConcurrency: String(row.maxConcurrency),
    retryLimit: String(row.retryLimit),
    agentPreset: row.agentPreset,
    sessionTimeoutMs: row.sessionTimeoutMs,
    reviewExternalPr: row.reviewExternalPr,
    approveExternalIssues: row.approveExternalIssues,
    maxAwaitingApproval: String(row.maxAwaitingApproval),
    reclaimWorktrees: row.reclaimWorktrees,
    release: row.release,
  }
  assert.equal(echoed.maxConcurrency, '5')

  const result = await admin.handle('save', {
    revision: described.value.revision,
    config: { pollIntervalMs: page.pollIntervalMs, workspaces: [echoed] },
  })
  assert.equal(result.ok, true)
  // The row is echoed unchanged, so only the policy map is rewritten.
  assert.equal(Object.hasOwn(result.value, 'applied'), false)
  assert.equal(saved().workspacePolicy['/tmp/w1'].maxConcurrency, 5)
  assert.equal(Object.hasOwn(saved().workspaces[0], 'maxConcurrency'), false)
})

test('removing a workspace drops its policy entry instead of leaving it behind', () => {
  const current = {
    pollIntervalMs: 60000,
    workspacePolicy: { '/tmp/a': { maxConcurrency: 5 }, '/tmp/b': { retryLimit: 1 } },
    workspaces: [
      { workspacePath: '/tmp/a', repository: 'o/r' },
      { workspacePath: '/tmp/b', repository: 'o/r' },
    ],
  }
  const next = normalizeDraft({ workspaces: [{ workspacePath: '/tmp/a', repository: 'o/r' }] }, current)
  assert.deepEqual(next.workspacePolicy, { '/tmp/a': { maxConcurrency: 5 } })
})
