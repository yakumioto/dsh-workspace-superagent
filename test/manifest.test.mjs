import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import semver from 'semver'
import { PACKAGE_NAME } from '../lib/update.js'
import { parseVersion } from '../lib/core/release.js'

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
  // This package is a Node package so package.json carries its published version
  // (ADR 0030: the plugin core itself uses the latest tag and reads no version
  // file); the top-level VERSION file is gone and must not come back.
  assert.equal(existsSync(join(root, 'VERSION')), false)
  assert.equal((manifest.files ?? []).includes('VERSION'), false)
  assert.equal(JSON.parse(read('package-lock.json')).version, manifest.version)
  assert.equal(manifest.license, 'MIT')
  assert.ok(existsSync(join(root, 'LICENSE')))
  assert.equal(manifest.repository?.url, 'git+https://github.com/yakumioto/dsh-workspace-superagent.git')
})

test('the release commit carries the same version in package.json and the lockfile, so npm publish accepts a release PR', () => {
  // The plugin core no longer reads package.json (the latest tag is the
  // baseline); this repository's own CI check keeps package.json, its lockfile
  // and the tag in agreement.
  const version = manifest.version
  assert.ok(parseVersion(version), 'package.json declares a strict X.Y.Z version')
  const lock = JSON.parse(read('package-lock.json'))
  assert.equal(lock.version, version)
  assert.equal(lock.packages[''].version, version)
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

test('the client requires the DSH ui primitives and declares them as an injected client module', () => {
  // The page renders Button/Switch/Tag/StateDot/icons from the DSH client
  // primitives (ADR 0027); the module must be listed in dsh.client.inject so
  // its immediately: true row loads before this bundle.
  assert.match(read('client.js'), /require\('@deepseek-ai\/dsh-client-ui-primitives'\)/)
  assert.ok(
    Array.isArray(manifest.dsh?.client?.inject) && manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-primitives'),
    'dsh.client.inject lists @deepseek-ai/dsh-client-ui-primitives',
  )
})

test('engines.dsh declares the host range and covers every CI compatibility matrix version', () => {
  const range = manifest.engines?.dsh
  assert.equal(typeof range, 'string')
  assert.ok(range.trim().length > 0)

  const ci = read('.github/workflows/ci.yml')
  const compatJob = ci.slice(ci.indexOf('dsh-compat:'), ci.indexOf('publish:'))
  const matrixVersions = [...compatJob.matchAll(/^\s+- (\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\s*$/gm)]
    .map((match) => match[1])
  assert.ok(matrixVersions.length > 0, 'ci.yml declares the dsh-compat matrix versions')
  assert.deepEqual(
    [...matrixVersions].sort(),
    ['0.3.0-rc.1', '0.3.0-rc.5', '0.4.0-alpha.1'],
    'dsh-compat covers the lowest and highest DSH version of each release line plus the current host',
  )
  // DSH evaluates engines.dsh with includePrerelease: true
  // (plugin-compatibility.ts), so rc hosts participate in the range.
  for (const version of matrixVersions) {
    assert.ok(
      semver.satisfies(version, range, { includePrerelease: true }),
      `compat matrix DSH ${version} must satisfy engines.dsh ${range}`,
    )
  }
  for (const version of ['0.3.0-rc.1', '0.3.0-rc.5', '0.4.0-alpha.1']) {
    assert.ok(
      semver.satisfies(version, range, { includePrerelease: true }),
      `verified DSH ${version} must satisfy engines.dsh ${range}`,
    )
  }
  // The client requires `@deepseek-ai/dsh-client-ui-primitives`, whose ./client
  // module exists only from 0.2.3-alpha.3 and whose supported host floor is
  // 0.3.0-rc.1; 0.2.2 hosts no longer load the plugin.
  assert.equal(semver.satisfies('0.2.2-rc.5', range, { includePrerelease: true }), false)
  assert.equal(semver.satisfies('0.2.3-alpha.3', range, { includePrerelease: true }), false)
  assert.equal(semver.satisfies('0.2.1-rc.1', range, { includePrerelease: true }), false)
  for (const version of ['0.4.0-alpha.1', '0.4.0-rc.1']) {
    assert.ok(
      semver.satisfies(version, range, { includePrerelease: true }),
      `DSH ${version} must satisfy engines.dsh ${range}`,
    )
  }
  assert.equal(semver.satisfies('0.5.0-0', range, { includePrerelease: true }), false)
  assert.equal(semver.satisfies('0.5.0-rc.1', range, { includePrerelease: true }), false)
})
