// Version check for this repository's own CI. The release flow treats the
// latest Git tag as the released version and reads no repository version file
// (see the Release section of AGENTS.md); this repository is a Node package,
// so its CI still verifies that package.json declares a strict X.Y.Z version
// and that package-lock.json mirrors it, so an npm publish never goes out with
// the two disagreeing.
//
// On a pull request from a release branch (`release/vX.Y.Z`) the expected
// version is the one in the branch name: package.json and the lockfile must
// both equal it (a mismatch fails the PR). Every other PR is only checked for
// consistency between the version files — no PR needs to raise a version.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const version = typeof manifest.version === 'string' ? manifest.version.trim() : ''
const VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const RELEASE_BRANCH_RE = /^release\/v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

if (!VERSION_RE.test(version)) {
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

// The release-branch target rule applies to pull requests only: a push to
// main (the npm publish job) has no head branch to read a target from.
const isPullRequest = process.env.GITHUB_EVENT_NAME === undefined || process.env.GITHUB_EVENT_NAME === 'pull_request'
const headRef = isPullRequest ? String(process.env.GITHUB_HEAD_REF ?? process.env.PR_HEAD_REF ?? '').trim() : ''
const match = RELEASE_BRANCH_RE.exec(headRef)
if (match) {
  const expected = `${match[1]}.${match[2]}.${match[3]}`
  if (version !== expected) {
    console.error(`release branch ${headRef} expects version ${expected}, but package.json (and package-lock.json) is ${version}`)
    process.exit(1)
  }
  console.log(`release branch ${headRef}: package.json and package-lock.json declare ${expected}`)
  process.exit(0)
}

console.log(`package.json and package-lock.json agree on ${version}`)
