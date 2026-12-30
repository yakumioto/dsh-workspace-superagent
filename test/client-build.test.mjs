import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../scripts/build-client.mjs', import.meta.url))

test('the committed client.js bundle is up to date with src/client/, regardless of the working directory', () => {
  const result = spawnSync(process.execPath, [script, '--check'], { encoding: 'utf8', cwd: '/tmp' })
  assert.equal(result.status, 0, result.stderr || result.stdout)
})
