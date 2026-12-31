// The live view of the plugin's own configuration, and what a save costs.
//
// The settings file is the plugin's own (`store/settings.ts`), so every read
// happens at the moment of use and a save is applied by the plugin itself. What
// a save still decides is how much has to be brought in line: a change confined
// to values read at use time only retunes, anything that decides which
// workspace, project, credential or bot a Run uses rebinds.
import test from 'node:test'
import assert from 'node:assert/strict'
import { Config } from '../../src/config.ts'
import {
  RETUNABLE_CONFIG_KEYS,
  WORKSPACE_POLICY_DEFAULTS,
  classifyConfigChange,
  createRuntimeConfig,
  mergeWorkspacePolicy,
} from '../../src/host/core/runtime-config.ts'
import { DEFAULT_SESSION_TIMEOUT_MS } from '../../src/host/core/session-lifecycle.ts'

/** A config row, as the settings file holds it. */
function row(overrides = {}) {
  return { workspacePath: '/repo', repository: 'o/r', triggerLabels: [], ...overrides }
}

test('every accessor reads the current value, so a save needs no restart', () => {
  // The service is handed one object for its whole life and a save replaces its
  // fields: the accessors must therefore read on each call, never once.
  const config = {
    pollIntervalMs: 60000,
    readinessPollMs: 30000,
    autoArchiveSessions: false,
    updateRegistry: undefined,
    prompts: { worker: 'a' },
    workspacePolicy: { '/repo': { maxConcurrency: 2 } },
    workspaces: [row()],
  }
  const runtime = createRuntimeConfig(config)

  // What a save does: the settings file writes the next document into the same
  // object, which is the object the runtime was built from.
  config.pollIntervalMs = 15000
  config.prompts = { worker: 'b' }
  config.workspacePolicy = { '/repo': { maxConcurrency: 8 } }

  assert.equal(runtime.pollIntervalMs(), 15000)
  assert.deepEqual(runtime.prompts(), { worker: 'b' })
  assert.deepEqual(runtime.policyOf('/repo'), { maxConcurrency: 8 })
  assert.equal(runtime.policyFor(runtime.workspaces()[0]).maxConcurrency, 8)
})

test('a configured value is read as configured', () => {
  const runtime = createRuntimeConfig({
    pollIntervalMs: 30000,
    readinessPollMs: 0,
    autoArchiveSessions: true,
    updateRegistry: ' https://registry.example.com ',
    prompts: { worker: 'do the work' },
    workspacePolicy: { '/repo': { retryLimit: 5 } },
    workspaces: [row()],
  })
  assert.equal(runtime.pollIntervalMs(), 30000)
  assert.equal(runtime.readinessPollMs(), 0)
  assert.equal(runtime.autoArchiveSessions(), true)
  assert.equal(runtime.updateRegistry(), 'https://registry.example.com')
  assert.deepEqual(runtime.prompts(), { worker: 'do the work' })
  assert.equal(runtime.policyFor(runtime.workspaces()[0]).retryLimit, 5)
  assert.deepEqual(runtime.workspaces(), [row()])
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
  const stored = row({ maxConcurrency: 5, retryLimit: 9, release: false })

  // No override recorded (a settings file written before the policy moved out of
  // the rows): the row's own value is the one that runs.
  const fromRow = mergeWorkspacePolicy(stored, undefined)
  assert.equal(fromRow.maxConcurrency, 5)
  assert.equal(fromRow.retryLimit, 9)
  assert.equal(fromRow.release, false)

  // An override wins field by field, and an override that does not mention a
  // field leaves the row's value in place.
  const overridden = mergeWorkspacePolicy(stored, { maxConcurrency: 2 })
  assert.equal(overridden.maxConcurrency, 2)
  assert.equal(overridden.retryLimit, 9)
  assert.equal(overridden.release, false)
})

test('a half-filled model is no model, so it cannot shadow the row or the default', () => {
  const complete = { provider: 'deepseek', model: 'deepseek-v4' }
  // Only a complete provider+model pair selects a model; a half-filled one the
  // schema materialized as an object must not be read as a selection.
  assert.equal(mergeWorkspacePolicy({}, { model: { provider: 'deepseek' } }).model, undefined)
  assert.equal(mergeWorkspacePolicy({}, { model: { model: 'deepseek-v4' } }).model, undefined)
  assert.equal(mergeWorkspacePolicy({}, { model: { provider: '', model: '' } }).model, undefined)
  const rowModel = row({ model: complete })
  assert.deepEqual(mergeWorkspacePolicy(rowModel, { model: { provider: 'x' } }).model, complete)
  assert.deepEqual(mergeWorkspacePolicy({}, { model: complete }).model, complete)
})

test('a save that only retunes values read at use time applies in place', () => {
  const before = {
    pollIntervalMs: 60000,
    prompts: { worker: 'a' },
    workspacePolicy: { '/repo': { maxConcurrency: 2 } },
    workspaces: [row({ triggerLabels: ['ready'] })],
  }
  const retuned = structuredClone(before)
  retuned.pollIntervalMs = 15000
  retuned.readinessPollMs = 5000
  retuned.autoArchiveSessions = true
  retuned.updateRegistry = 'https://registry.example.com'
  retuned.prompts = { worker: 'b' }
  retuned.workspacePolicy = { '/repo': { maxConcurrency: 8, release: false } }
  assert.equal(classifyConfigChange(before, retuned), 'retune')
})

test('anything that decides what a Run talks to rebinds, including one workspace row', () => {
  const before = {
    pollIntervalMs: 60000,
    workspaces: [row({ triggerLabels: ['ready'] })],
  }
  // A row is not a retunable field, so rewriting one — even the save that moves
  // a legacy row's runtime value into the policy map — rebinds. Nothing is
  // reloaded either way; a rebind only re-derives the bindings in place.
  const rowCarriesPolicy = structuredClone(before)
  rowCarriesPolicy.workspaces = [row({ triggerLabels: ['ready'], maxConcurrency: 2 })]
  rowCarriesPolicy.workspacePolicy = { '/repo': {} }
  assert.equal(classifyConfigChange(before, rowCarriesPolicy), 'rebind')

  for (const mutate of [
    next => { next.workspaces[0].repository = 'o/other' },
    next => { next.workspaces[0].workspacePath = '/other' },
    next => { next.workspaces[0].tokenRef = 'GITHUB_TOKEN' },
    next => { next.workspaces[0].forge = 'gitlab' },
    next => { next.workspaces[0].bot = { botId: 'b', platform: 'dingtalk' } },
    next => { next.workspaces = [] },
    next => { next.workspaces.push(row({ workspacePath: '/two', repository: 'o/two' })) },
    // A key no decision names is still not a retunable field: rebind is the
    // honest answer, because nothing says the running instance already read it.
    next => { next.unknownSetting = 1 },
  ]) {
    const next = structuredClone(before)
    mutate(next)
    assert.equal(classifyConfigChange(before, next), 'rebind', mutate.toString())
  }
})

test('the save classification ignores key order, as the settings file can be hand-edited', () => {
  const before = {
    workspaces: [{ repository: 'o/r', workspacePath: '/repo', triggerLabels: [] }],
    pollIntervalMs: 60000,
  }
  const reordered = {
    pollIntervalMs: 5000,
    workspaces: [{ triggerLabels: [], workspacePath: '/repo', repository: 'o/r' }],
  }
  assert.equal(classifyConfigChange(before, reordered), 'retune')

  // Reordering never hides a real difference inside a row.
  const changed = {
    pollIntervalMs: 5000,
    workspaces: [{ triggerLabels: ['go'], workspacePath: '/repo', repository: 'o/r' }],
  }
  assert.equal(classifyConfigChange(before, changed), 'rebind')

  // A key that is present but undefined is the same config as one without it.
  assert.equal(classifyConfigChange({ prompts: { worker: 'a' } }, { prompts: { worker: 'a' }, updateRegistry: undefined }), 'retune')
  // An explicit null on a binding field is not the same as an absent one.
  assert.equal(
    classifyConfigChange({ workspaces: [row()] }, { workspaces: [row({ baseBranch: null })] }),
    'rebind',
  )
})

test('a snapshot is plain data, detached from the live configuration', () => {
  const config = { pollIntervalMs: 5000, prompts: { im: 'reply' }, workspaces: [row()] }
  const runtime = createRuntimeConfig(config)
  const snapshot = runtime.snapshot()
  assert.deepEqual(snapshot, config)
  // The page serializes it and the plugin keeps mutating the live object, so a
  // snapshot must not share a nested value with it.
  assert.notEqual(snapshot, config)
  config.prompts.im = 'changed'
  assert.deepEqual(snapshot.prompts, { im: 'reply' })
})

test('the retunable list is exactly the fields a save can change without rebinding', () => {
  // This list is what the reply and the rebind are computed from, and the ADR
  // documents it field by field: a field added here without being read at use
  // time would let a save leave the running instance on a stale value, and one
  // read at use time but missing here would rebind for nothing.
  assert.deepEqual([...RETUNABLE_CONFIG_KEYS].sort(), [
    'autoArchiveSessions',
    'pollIntervalMs',
    'prompts',
    'readinessPollMs',
    'updateRegistry',
    'workspacePolicy',
  ])
})

test('no field is marked volatile: the Loader does not resolve this configuration', () => {
  // The volatile marker told the Host's Loader to commit a field in place. The
  // plugin owns its settings file and applies a save itself, so a leftover
  // marker would describe a mechanism that no longer exists.
  const marked = Object.keys(Config.dict).filter(key => Config.dict[key]?.meta?.volatile)
  assert.deepEqual(marked, [])
})
