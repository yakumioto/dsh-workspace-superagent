import test from 'node:test'
import assert from 'node:assert/strict'
import Schema from '@deepseek-ai/schemastery'
import { Config } from '../../src/config.ts'
import {
  VOLATILE_CONFIG_KEYS,
  WORKSPACE_POLICY_DEFAULTS,
  classifyConfigChange,
  createRuntimeConfig,
  isVolatileRef,
  mergeWorkspacePolicy,
  readLive,
} from '../../src/host/core/runtime-config.ts'
import { DEFAULT_SESSION_TIMEOUT_MS } from '../../src/host/core/session-lifecycle.ts'

// A resolved plugin config: the Loader hands a volatile field over as a stable
// reference it commits in place, which is exactly what `Schema.resolve` builds,
// so a test flips a value the same way a save of a runtime-only change does.
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

function resolvedConfig(raw) {
  return Schema.resolve(raw, Config)[0]
}

/** Commit a value into a resolved config's volatile reference, as a save does. */
function commit(ref, value) {
  assert.equal(isVolatileRef(ref), true, 'a volatile field should resolve to a reference')
  ref[VOLATILE_WRITE](value)
}

test('a resolved config hands volatile fields over as references and keeps binding fields plain', () => {
  const config = resolvedConfig({ workspaces: [{ workspacePath: '/repo', repository: 'o/r' }] })
  for (const key of ['readinessPollMs', 'pollIntervalMs', 'autoArchiveSessions', 'updateRegistry', 'prompts', 'workspacePolicy']) {
    assert.equal(isVolatileRef(config[key]), true, `${key} should be a live reference`)
  }
  assert.equal(Array.isArray(config.workspaces), true)
  assert.equal(isVolatileRef(config.workspaces[0]), false)
  assert.equal(readLive(config.pollIntervalMs), 60000)
  assert.equal(readLive(60000), 60000)
  assert.deepEqual(readLive(config.prompts), {})
  assert.deepEqual(readLive(config.workspacePolicy), {})
})

test('a volatile field cannot sit inside a workspace row, which is why the policy is a root map', () => {
  // Schemastery admits a volatile field only on a fixed object path, so it
  // refuses one under an array item or under a map value. That is the
  // constraint the root-level `workspacePolicy` map exists to satisfy, so it is
  // asserted here rather than assumed.
  const row = Schema.object({ workspacePath: Schema.string(), maxConcurrency: Schema.natural().volatile() })
  assert.throws(
    () => Schema.resolve({ workspaces: [{ workspacePath: '/repo' }] }, Schema.object({ workspaces: Schema.array(row).default([]) })),
    /fixed object path/,
  )
  const inMap = Schema.object({ policy: Schema.dict(Schema.object({ maxConcurrency: Schema.natural().volatile() })).default({}) })
  assert.throws(
    () => Schema.resolve({ policy: { '/repo': { maxConcurrency: 5 } } }, inMap),
    /fixed object path/,
  )
  // The whole map, by contrast, is a fixed path, so it can be volatile.
  const accepted = Schema.object({ workspacePolicy: Schema.dict(Schema.object({ maxConcurrency: Schema.natural() })).default({}).volatile() })
  const [resolved] = Schema.resolve({ workspacePolicy: { '/repo': { maxConcurrency: 5 } } }, accepted)
  assert.deepEqual(resolved.workspacePolicy.get(), { '/repo': { maxConcurrency: 5 } })
})

test('a volatile map field reports the new value after a save commits it in place', () => {
  const config = resolvedConfig({
    pollIntervalMs: 60000,
    workspacePolicy: { '/repo': { maxConcurrency: 2 } },
    workspaces: [{ workspacePath: '/repo', repository: 'o/r' }],
  })
  const runtime = createRuntimeConfig(config)
  assert.equal(runtime.pollIntervalMs(), 60000)
  assert.deepEqual(runtime.policyOf('/repo'), { maxConcurrency: 2 })

  commit(config.pollIntervalMs, 15000)
  commit(config.workspacePolicy, { '/repo': { maxConcurrency: 8 } })

  assert.equal(runtime.pollIntervalMs(), 15000)
  assert.deepEqual(runtime.policyOf('/repo'), { maxConcurrency: 8 })
  assert.equal(runtime.policyFor(config.workspaces[0]).maxConcurrency, 8)
})

test('a plain config keeps working without a reference anywhere', () => {
  const runtime = createRuntimeConfig({
    pollIntervalMs: 30000,
    readinessPollMs: 0,
    autoArchiveSessions: true,
    updateRegistry: ' https://registry.example.com ',
    prompts: { worker: 'do the work' },
    workspacePolicy: { '/repo': { retryLimit: 5 } },
    workspaces: [{ workspacePath: '/repo', repository: 'o/r' }],
  })
  assert.equal(runtime.pollIntervalMs(), 30000)
  assert.equal(runtime.readinessPollMs(), 0)
  assert.equal(runtime.autoArchiveSessions(), true)
  assert.equal(runtime.updateRegistry(), 'https://registry.example.com')
  assert.deepEqual(runtime.prompts(), { worker: 'do the work' })
  assert.equal(runtime.policyFor(runtime.workspaces()[0]).retryLimit, 5)
})

test('an absent or malformed config falls back to the documented defaults', () => {
  const runtime = createRuntimeConfig(undefined)
  assert.deepEqual(runtime.workspaces(), [])
  assert.deepEqual(runtime.workspacePolicy(), {})
  assert.deepEqual(runtime.prompts(), {})
  assert.equal(runtime.pollIntervalMs(), 60000)
  assert.equal(runtime.readinessPollMs(), 60000)
  assert.equal(runtime.autoArchiveSessions(), false)
  assert.equal(runtime.updateRegistry(), undefined)

  const odd = createRuntimeConfig({ pollIntervalMs: 'soon', workspacePolicy: [], prompts: 'nope', updateRegistry: '  ' })
  assert.equal(odd.pollIntervalMs(), 60000)
  assert.deepEqual(odd.workspacePolicy(), {})
  assert.deepEqual(odd.prompts(), {})
  assert.equal(odd.updateRegistry(), undefined)
})

test('a workspace policy keeps the stored policy shape: required fields present, unset flags omitted', () => {
  const defaults = mergeWorkspacePolicy({}, {})
  assert.equal(defaults.maxConcurrency, WORKSPACE_POLICY_DEFAULTS.maxConcurrency)
  assert.equal(defaults.retryLimit, WORKSPACE_POLICY_DEFAULTS.retryLimit)
  assert.equal(defaults.agentPreset, WORKSPACE_POLICY_DEFAULTS.agentPreset)
  assert.equal(defaults.sessionTimeoutMs, DEFAULT_SESSION_TIMEOUT_MS)
  // An unset optional flag stays absent so the runtime default wins: writing
  // `false` for one the operator never set would change behaviour.
  for (const key of ['reviewExternalPr', 'approveExternalIssues', 'reclaimWorktrees', 'release', 'model']) {
    assert.equal(Object.hasOwn(defaults, key), false, `${key} should be omitted when unset`)
  }
  // The awaiting-approval cap is compared numerically by admission, so it is
  // always present and its default applies even when no row sets it.
  assert.equal(defaults.maxAwaitingApproval, WORKSPACE_POLICY_DEFAULTS.maxAwaitingApproval)

  const tuned = mergeWorkspacePolicy({}, {
    maxConcurrency: 4,
    release: false,
    reviewExternalPr: false,
    maxAwaitingApproval: 3,
    model: { provider: 'deepseek', model: 'deepseek-v4' },
  })
  assert.equal(tuned.maxConcurrency, 4)
  assert.equal(tuned.release, false)
  assert.equal(tuned.reviewExternalPr, false)
  assert.equal(tuned.maxAwaitingApproval, 3)
  assert.deepEqual(tuned.model, { provider: 'deepseek', model: 'deepseek-v4' })
})

test('a policy override wins over the row, and a row still carrying runtime fields still applies', () => {
  const row = { workspacePath: '/repo', repository: 'o/r', maxConcurrency: 5, retryLimit: 9, release: false }

  // No override recorded (a config written before the policy moved out of the
  // rows): the row's own value is the one that runs.
  const legacy = mergeWorkspacePolicy(row, undefined)
  assert.equal(legacy.maxConcurrency, 5)
  assert.equal(legacy.retryLimit, 9)
  assert.equal(legacy.release, false)

  // An override wins field by field, and an override that does not mention a
  // field leaves the row's value in place.
  const overridden = mergeWorkspacePolicy(row, { maxConcurrency: 2 })
  assert.equal(overridden.maxConcurrency, 2)
  assert.equal(overridden.retryLimit, 9)
  assert.equal(overridden.release, false)
})

test('a save that only retunes runtime fields applies in place; a binding change reloads', () => {
  const before = {
    pollIntervalMs: 60000,
    prompts: { worker: 'a' },
    workspacePolicy: { '/repo': { maxConcurrency: 2 } },
    workspaces: [{ workspacePath: '/repo', repository: 'o/r', triggerLabels: ['ready'] }],
  }
  const sameRow = structuredClone(before)
  sameRow.pollIntervalMs = 15000
  sameRow.prompts = { worker: 'b' }
  sameRow.workspacePolicy = { '/repo': { maxConcurrency: 8, release: false } }
  assert.equal(classifyConfigChange(before, sameRow), 'runtime')

  // A row is entirely non-volatile, so rewriting one reloads — including the
  // single save that moves a legacy row's runtime fields into the policy map.
  const rowToPolicy = structuredClone(before)
  rowToPolicy.workspaces = [{ workspacePath: '/repo', repository: 'o/r', triggerLabels: ['ready'], maxConcurrency: 2 }]
  rowToPolicy.workspacePolicy = { '/repo': {} }
  assert.equal(classifyConfigChange(before, rowToPolicy), 'reload')

  // Everything that decides which workspace, project or credential a Run uses
  // is a rebind, including adding or removing a row.
  for (const mutate of [
    next => { next.workspaces[0].repository = 'o/other' },
    next => { next.workspaces[0].workspacePath = '/other' },
    next => { next.workspaces[0].tokenRef = 'GITHUB_TOKEN' },
    next => { next.workspaces[0].bot = { botId: 'b', platform: 'dingtalk' } },
    next => { next.workspaces = [] },
    next => { next.workspaces.push({ workspacePath: '/two', repository: 'o/two' }) },
  ]) {
    const next = structuredClone(before)
    mutate(next)
    assert.equal(classifyConfigChange(before, next), 'reload', mutate.toString())
  }
})

test('the save classification ignores key order, as the Loader comparison does', () => {
  // A hand-edited profile file can hold the same config with its keys in
  // another order. The Loader compares structurally, so the reply must not
  // claim a restart that will not happen.
  const before = {
    workspaces: [{ repository: 'o/r', workspacePath: '/repo', triggerLabels: [] }],
    pollIntervalMs: 60000,
  }
  const after = {
    pollIntervalMs: 5000,
    workspaces: [{ triggerLabels: [], workspacePath: '/repo', repository: 'o/r' }],
  }
  assert.equal(classifyConfigChange(before, after), 'runtime')

  // Reordering never hides a real difference inside a row.
  const changed = {
    pollIntervalMs: 5000,
    workspaces: [{ triggerLabels: ['go'], workspacePath: '/repo', repository: 'o/r' }],
  }
  assert.equal(classifyConfigChange(before, changed), 'reload')

  // A key that is present but undefined is the same config as one without it.
  assert.equal(classifyConfigChange({ prompts: { worker: 'a' } }, { prompts: { worker: 'a' }, updateRegistry: undefined }), 'runtime')
  // An explicit null on a binding field is not the same as an absent one.
  assert.equal(
    classifyConfigChange({ workspaces: [{ workspacePath: '/repo', repository: 'o/r' }] },
      { workspaces: [{ workspacePath: '/repo', repository: 'o/r', baseBranch: null }] }),
    'reload',
  )
})

test('a snapshot resolves every reference, for consumers outside the running plugin', () => {
  const config = resolvedConfig({ pollIntervalMs: 5000, prompts: { im: 'reply' }, workspaces: [] })
  const snapshot = createRuntimeConfig(config).snapshot()
  assert.equal(snapshot.pollIntervalMs, 5000)
  assert.deepEqual(snapshot.prompts, { im: 'reply' })
  assert.deepEqual(snapshot.workspaces, [])
  for (const key of ['readinessPollMs', 'autoArchiveSessions', 'updateRegistry', 'workspacePolicy']) {
    assert.equal(isVolatileRef(snapshot[key]), false, `${key} should be resolved in a snapshot`)
  }
})

test('the volatile key list and the schema that marks fields volatile agree', () => {
  // A field the schema marks volatile but the list omits would leave the live
  // reference in the snapshot; a field listed but not volatile would let the
  // page promise an in-place save the Loader turns into a reload.
  const schemaVolatile = Object.keys(Config.dict).filter(key => Config.dict[key]?.meta?.volatile).sort()
  assert.deepEqual([...VOLATILE_CONFIG_KEYS].sort(), schemaVolatile)
})
