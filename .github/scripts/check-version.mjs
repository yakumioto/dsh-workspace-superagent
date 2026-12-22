// The top-level VERSION file is the only release version source (ADR 0013).
// package.json mirrors it for npm tooling; a publish must never go out with the
// two disagreeing.
//
// On a pull request the script also requires the declared version to be a real
// bump (ADR 0019): strictly higher than the base branch's VERSION and than the
// latest vX.Y.Z tag (a v0.0.0 baseline when no tag exists). A `release/vX.Y.Z`
// version sync branch is exempt, and non-PR runs (`publish`) keep the
// consistency-only check.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { parseVersionFile, isReleaseVersionBranch, checkVersionBump } from '../../lib/core/release.js'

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

function git(args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

/** Read a file at a ref; null when the ref or the file does not exist. */
function gitShowFile(ref, path) {
  try {
    return git(['show', `${ref}:${path}`])
  } catch {
    return null
  }
}

function main() {
  if (process.env.GITHUB_EVENT_NAME !== 'pull_request') {
    console.log(`VERSION and package.json agree on ${version}`)
    return
  }
  const baseRef = process.env.GITHUB_BASE_REF || 'main'
  const headRef = process.env.GITHUB_HEAD_REF || ''
  // Only a same-repository release branch is the plugin's own version sync PR;
  // a fork PR cannot opt out by naming its branch release/vX.Y.Z.
  const sameRepo = !process.env.PR_HEAD_REPO || !process.env.PR_BASE_REPO || process.env.PR_HEAD_REPO === process.env.PR_BASE_REPO
  if (sameRepo && isReleaseVersionBranch(headRef)) {
    console.log(`VERSION and package.json agree on ${version}; ${headRef} is a release version sync branch (version-bump check skipped)`)
    return
  }
  const baseVersionText = gitShowFile(`origin/${baseRef}`, 'VERSION')
  const tags = git(['tag', '--list', 'v*']).split('\n').map(name => ({ name }))
  const result = checkVersionBump({ version, baseVersion: baseVersionText, tags })
  const latestLabel = result.latestTag ?? 'v0.0.0 (no vX.Y.Z tag)'
  if (result.ok) {
    console.log(`VERSION ${version} is a bump over the base branch ${baseRef} VERSION ${result.baseVersion} and the latest tag ${latestLabel}`)
    return
  }
  console.error('Version bump check failed. Raise the top-level VERSION file (and package.json version) so it is strictly higher than both the base branch VERSION and the latest tag, then commit and push:')
  for (const problem of result.problems) console.error(`- ${problem}`)
  console.error(`Current VERSION: ${version}`)
  console.error(`Base branch (${baseRef}) VERSION: ${result.baseVersion ?? (baseVersionText === null ? '(missing)' : baseVersionText.trim() || '(empty)')}`)
  console.error(`Latest tag: ${latestLabel}`)
  process.exit(1)
}

try {
  main()
} catch (error) {
  console.error(`Version check failed: ${String(error?.message ?? error)}`)
  process.exit(1)
}
