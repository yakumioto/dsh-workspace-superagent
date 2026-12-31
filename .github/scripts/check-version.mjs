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
// On a `vX.Y.Z` tag push (the npm publish job) the tag must equal the version
// in package.json and the lockfile; a tag naming anything else is refused.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeVersion, targetVersionFromReleaseBranch } from '../../src/host/release/release.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const version = typeof manifest.version === 'string' ? manifest.version.trim() : ''

if (normalizeVersion(version) !== version) {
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
// main (checks only) has no head branch to read a target from.
const isPullRequest = process.env.GITHUB_EVENT_NAME === undefined || process.env.GITHUB_EVENT_NAME === 'pull_request'
const headRef = isPullRequest ? String(process.env.GITHUB_HEAD_REF ?? process.env.PR_HEAD_REF ?? '').trim() : ''

// A tag push publishes npm: the tag (refs/tags/vX.Y.Z) must declare exactly
// the version in package.json and the lockfile. A malformed or mismatching tag
// is refused before any publish step can run.
const isTagPush = process.env.GITHUB_EVENT_NAME === 'push'
  && (process.env.GITHUB_REF_TYPE === 'tag' || String(process.env.GITHUB_REF ?? '').startsWith('refs/tags/'))
if (isTagPush) {
  const tagRef = String(process.env.GITHUB_REF_NAME ?? String(process.env.GITHUB_REF ?? '').replace(/^refs\/tags\//, '')).trim()
  const target = normalizeVersion(tagRef)
  if (!target) {
    console.error(`release tag ${JSON.stringify(tagRef)} is not a vX.Y.Z version tag`)
    process.exit(1)
  }
  if (version !== target) {
    console.error(`release tag ${tagRef} declares version ${target}, but package.json (and package-lock.json) is ${version}`)
    process.exit(1)
  }
  console.log(`release tag ${tagRef}: package.json and package-lock.json declare ${target}`)
  process.exit(0)
}
const expected = targetVersionFromReleaseBranch(headRef)
if (expected) {
  if (version !== expected) {
    console.error(`release branch ${headRef} expects version ${expected}, but package.json (and package-lock.json) is ${version}`)
    process.exit(1)
  }
  console.log(`release branch ${headRef}: package.json and package-lock.json declare ${expected}`)
  process.exit(0)
}

console.log(`package.json and package-lock.json agree on ${version}`)
