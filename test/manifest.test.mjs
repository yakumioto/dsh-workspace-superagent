import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import semver from 'semver'
import { PACKAGE_NAME } from '../lib/update.js'
import { checkCommitVersion } from '../lib/core/release.js'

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

test('the release commit mirrors VERSION in package.json and the lockfile, so npm publish accepts a version sync PR', () => {
  const version = read('VERSION').trim()
  assert.deepEqual(
    checkCommitVersion({ versionText: read('VERSION'), packageJsonText: read('package.json'), expected: version }),
    { ok: true, declared: version },
  )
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
    ['0.2.2-rc.1', '0.2.2-rc.2', '0.2.2-rc.3', '0.2.2-rc.4', '0.2.2-rc.5', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4'],
    'dsh-compat covers every DSH prerelease from 0.2.2-rc.1 to 0.3.0-rc.4',
  )
  // DSH evaluates engines.dsh with includePrerelease: true
  // (plugin-compatibility.ts), so rc hosts participate in the range.
  for (const version of matrixVersions) {
    assert.ok(
      semver.satisfies(version, range, { includePrerelease: true }),
      `compat matrix DSH ${version} must satisfy engines.dsh ${range}`,
    )
  }
  for (const version of ['0.2.2-rc.1', '0.2.2-rc.3', '0.2.2-rc.5', '0.3.0-rc.1', '0.3.0-rc.4']) {
    assert.ok(
      semver.satisfies(version, range, { includePrerelease: true }),
      `verified DSH ${version} must satisfy engines.dsh ${range}`,
    )
  }
  assert.equal(semver.satisfies('0.2.2-rc.0', range, { includePrerelease: true }), false)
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
