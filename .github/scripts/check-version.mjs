// package.json's `version` is the only release version carrier (ADR 0030):
// the plugin's release window derives the next version from Conventional
// Commits, a release PR writes it into package.json (with its lockfile), and
// the tagged version must equal it. This check verifies that package.json
// declares a strict X.Y.Z version and that package-lock.json mirrors it, so an
// npm publish never goes out with the two disagreeing.
//
// On a pull request it also prints a non-fatal hint when the PR title is not a
// Conventional Commit (`type(scope): summary`): the release window derives the
// next version from those titles. It never requires a per-PR version bump.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseVersion, parseConventionalTitle } from '../../lib/core/release.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const version = typeof manifest.version === 'string' ? manifest.version.trim() : ''

if (!parseVersion(version)) {
  console.error(`package.json has no valid X.Y.Z version: ${JSON.stringify(version)}`)
  process.exit(1)
}

let lockVersion = null
try {
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))
  lockVersion = lock?.version ?? lock?.packages?.['']?.version ?? null
} catch {
  lockVersion = null
}
if (lockVersion === null || String(lockVersion).trim() !== version) {
  console.error(`package.json version is ${version} but package-lock.json version is ${lockVersion ?? '(missing)'}`)
  process.exit(1)
}

function main() {
  if (process.env.GITHUB_EVENT_NAME !== 'pull_request') {
    console.log(`package.json and package-lock.json agree on ${version}`)
    return
  }
  const title = String(process.env.PR_TITLE ?? '').trim()
  if (title !== '' && !parseConventionalTitle(title).conventional) {
    console.log(`Note: PR title ${JSON.stringify(title)} is not a Conventional Commit (type(scope): summary); the release window derives versions from those titles, so this PR will not bump the version unless its merged commit title is conventional.`)
  }
  console.log(`package.json and package-lock.json agree on ${version}`)
}

try {
  main()
} catch (error) {
  console.error(`Version check failed: ${String(error?.message ?? error)}`)
  process.exit(1)
}
