import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyPublishVersion } from '../.github/scripts/verify-publish-version.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

test('publish version check accepts matching tag, VERSION and package.json versions', () => {
  assert.deepEqual(
    verifyPublishVersion({ tag: 'v0.10.0', versionFile: '0.10.0\n', packageVersion: '0.10.0' }),
    { ok: true, version: '0.10.0', errors: [] },
  )
  assert.equal(verifyPublishVersion({ tag: 'v0.10.0', versionFile: 'v0.10.0', packageVersion: '0.10.0' }).ok, true)
})

test('publish version check refuses a mismatched or malformed release version', () => {
  assert.equal(verifyPublishVersion({ tag: 'v0.11.0', versionFile: '0.10.0', packageVersion: '0.10.0' }).ok, false)
  assert.equal(verifyPublishVersion({ tag: 'v0.10.0', versionFile: '0.10.0', packageVersion: '0.11.0' }).ok, false)
  assert.equal(verifyPublishVersion({ tag: '0.10.0', versionFile: '0.10.0', packageVersion: '0.10.0' }).ok, false)
  assert.equal(verifyPublishVersion({ tag: 'v0.10.0-beta.1', versionFile: '0.10.0', packageVersion: '0.10.0' }).ok, false)
  assert.equal(verifyPublishVersion({ tag: 'v0.10.0', versionFile: '0.10', packageVersion: '0.10.0' }).ok, false)
})

test('publish workflow runs on a published Release and publishes with NPM_TOKEN', () => {
  const workflow = readFileSync(join(root, '.github/workflows/publish.yml'), 'utf8')
  assert.match(workflow, /release:\s*\n\s*types: \[published\]/)
  assert.match(workflow, /secrets\.NPM_TOKEN/)
  assert.match(workflow, /npm publish/)
})
