// The top-level VERSION file is the only release version source (ADR 0013).
// package.json mirrors it for npm tooling; a publish must never go out with the
// two disagreeing.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseVersionFile } from '../../lib/core/release.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const versionText = readFileSync(join(root, 'VERSION'), 'utf8')
const version = parseVersionFile(versionText)
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

if (!version) {
  console.error(`VERSION has no valid X.Y.Z version: ${JSON.stringify(versionText.trim())}`)
  process.exit(1)
}
if (manifest.version !== version) {
  console.error(`VERSION is ${version} but package.json version is ${manifest.version}`)
  process.exit(1)
}
console.log(`VERSION and package.json agree on ${version}`)
