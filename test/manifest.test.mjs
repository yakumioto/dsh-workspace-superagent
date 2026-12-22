import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { PACKAGE_NAME } from '../lib/update.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const read = (name) => readFileSync(join(root, name), 'utf8')
const manifest = JSON.parse(read('package.json'))
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

test('package declares the DSH bundle patch next to a matching cordis patch row', () => {
  assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.ok(existsSync(join(root, 'cordis.patch.yml')))
  assert.match(read('cordis.patch.yml'), new RegExp(`name:\\s*['"]?${escapeRegExp(manifest.name)}['"]?`))
})

test('official @deepseek-ai packages are peers, never runtime dependencies', () => {
  const dependencies = Object.keys(manifest.dependencies ?? {})
  assert.deepEqual(dependencies.filter((name) => name.startsWith('@deepseek-ai/')), [])
  assert.equal(
    manifest.peerDependencies?.['@deepseek-ai/schemastery'],
    '>=3.20.0-0 <4.0.0',
  )
})

test('package is a versioned MIT package linked back to its repository', () => {
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/)
  // The top-level VERSION file is the release version source; package.json
  // mirrors it for npm tooling and must stay in sync.
  assert.ok(existsSync(join(root, 'VERSION')))
  assert.equal(read('VERSION').trim(), manifest.version)
  assert.equal(JSON.parse(read('package-lock.json')).version, manifest.version)
  assert.equal(manifest.license, 'MIT')
  assert.ok(existsSync(join(root, 'LICENSE')))
  assert.equal(manifest.repository?.url, 'git+https://github.com/yakumioto/dsh-workspace-superagent.git')
})

test('package uses a public npm name shared by the update code, client module and lockfile', () => {
  assert.equal(manifest.name, '@yakumioto/dsh-workspace-superagent')
  assert.notEqual(manifest.private, true)
  assert.equal(PACKAGE_NAME, manifest.name)
  assert.match(read('client.js'), new RegExp(`id: '${escapeRegExp(manifest.name)}'`))
  const lock = JSON.parse(read('package-lock.json'))
  assert.equal(lock.name, manifest.name)
  assert.equal(lock.packages[''].name, manifest.name)
})
