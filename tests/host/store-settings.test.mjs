// The operator's configuration file: `<root>/settings.json`.
//
// The workspace rows used to live in the DSH profile's `cordis.patch.yml`, which
// put the plugin's own business configuration in the host's composition file and
// made a save ride the host's config editor and plugin reload. They live in this
// plugin's storage directory instead, in one readable JSON document the plugin
// reads at start and writes on save.
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSettings } from '../../src/host/store/settings.ts'

/** A throwaway directory, removed when the test ends. */
function temporaryDirectory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'superagent-settings-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** One workspace row, as the operator writes it. */
function row(overrides = {}) {
  return { workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github', triggerLabels: [], ...overrides }
}

test('a missing settings file reads as the empty configuration', (t) => {
  const path = join(temporaryDirectory(t), 'settings.json')
  const settings = openSettings(path)
  assert.deepEqual(settings.load(), {})
})

test('a saved configuration is the file an operator can read and edit', (t) => {
  const path = join(temporaryDirectory(t), 'settings.json')
  const settings = openSettings(path)
  settings.save({ workspaces: [row()], pollIntervalMs: 60000 })

  const raw = JSON.parse(readFileSync(path, 'utf8'))
  assert.deepEqual(raw, { workspaces: [row()], pollIntervalMs: 60000 })
  // Indented, so a human edits it without a reformat step.
  assert.match(readFileSync(path, 'utf8'), /\n {2}"workspaces"/)
  assert.deepEqual(openSettings(path).load(), { workspaces: [row()], pollIntervalMs: 60000 })
})

test('a saved configuration is owner-only and its directory owner-only', (t) => {
  const dir = join(temporaryDirectory(t), 'workspace_superagent')
  const path = join(dir, 'settings.json')
  openSettings(path).save({ workspaces: [] })
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  assert.equal(statSync(path).mode & 0o777, 0o600)
})

test('a hand-written file that breaks the schema is rejected before it can reach the service', (t) => {
  const path = join(temporaryDirectory(t), 'settings.json')
  writeFileSync(path, JSON.stringify({ workspaces: [{ workspacePath: '/tmp/w1' }] }))
  // A row with no repository would make a binding nothing can dispatch on, so
  // the read names the field instead of starting the service with it.
  assert.throws(() => openSettings(path).load(), /workspaces\[0\]\.repository/)

  writeFileSync(path, JSON.stringify({ workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', maxConcurrency: 'many' }] }))
  assert.throws(() => openSettings(path).load(), /workspaces\[0\]\.maxConcurrency/)

  // A save is validated the same way, so a bad value cannot first reach disk.
  assert.throws(() => openSettings(path).save({ workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', maxConcurrency: 'many' }] }))
})

test('a save that fails to write leaves the live configuration where it was', (t) => {
  const dir = temporaryDirectory(t)
  const path = join(dir, 'settings.json')
  const settings = openSettings(path)
  settings.save({ workspaces: [row()], pollIntervalMs: 60000 })

  // A save whose target is a directory can never be replaced: the write fails
  // and the operator is told so. The running service keeps reading the old
  // document, so the page's error agrees with what is actually in force.
  rmSync(path)
  mkdirSync(path)
  assert.throws(() => settings.save({ workspaces: [row()], pollIntervalMs: 5000 }), /settings file/)
  assert.equal(settings.live.pollIntervalMs, 60000)
})

test('a save re-saves the live object it was just given', (t) => {
  // `load()` answers the live object, so a caller can hand that very object back
  // to `save()`; the file then has to keep every field it held.
  const path = join(temporaryDirectory(t), 'settings.json')
  const settings = openSettings(path)
  settings.save({ workspaces: [row()], pollIntervalMs: 60000 })
  const live = settings.load()
  settings.save(live)
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { workspaces: [row()], pollIntervalMs: 60000 })
  assert.equal(settings.live.pollIntervalMs, 60000)
})

test('an existing directory that is too open is tightened to owner-only on save', (t) => {
  const dir = join(temporaryDirectory(t), 'workspace_superagent')
  mkdirSync(dir, { mode: 0o755 })
  chmodSync(dir, 0o755)
  openSettings(join(dir, 'settings.json')).save({ workspaces: [] })
  assert.equal(statSync(dir).mode & 0o777, 0o700)
})

test('a file that is not JSON reports the path, not a parser stack', (t) => {
  const path = join(temporaryDirectory(t), 'settings.json')
  writeFileSync(path, '{ workspaces: []')
  assert.throws(() => openSettings(path).load(), (error) => error.message.includes(path))
})

test('a write replaces the file atomically, leaving no partial document behind', (t) => {
  const dir = temporaryDirectory(t)
  const path = join(dir, 'settings.json')
  const settings = openSettings(path)
  settings.save({ workspaces: [row()] })
  settings.save({ workspaces: [row({ repository: 'o/r2' })] })
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).workspaces[0].repository, 'o/r2')
  // A reader either sees the previous file or the next one, never a fragment:
  // the write goes through a sibling temporary file that is renamed into place.
  assert.deepEqual(readdirSort(dir), ['settings.json'])
})

/** A directory's entry names, sorted, for the "no leftovers" assertions. */
function readdirSort(dir) {
  return readdirSync(dir).sort()
}
