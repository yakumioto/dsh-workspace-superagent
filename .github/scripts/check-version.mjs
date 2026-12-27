// Version check for this repository's own CI (ADR 0030). The plugin core treats
// the latest Git tag as the release baseline and does not read package.json;
// this repository is a Node package, so its CI still verifies that package.json
// declares a strict X.Y.Z version and that package-lock.json mirrors it, so an
// npm publish never goes out with the two disagreeing.
//
// On a pull request it also enforces that the PR title is a Conventional Commit
// (`type(scope): summary`, `!` for a breaking change): the release window
// derives the next version from those titles, so a non-conforming title would
// silently contribute no bump. Other repositories decide their own CI rules.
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
  if (process.env.GITHUB_EVENT_NAME === 'pull_request') {
    const title = String(process.env.PR_TITLE ?? '').trim()
    if (title !== '') {
      const parsed = parseConventionalTitle(title)
      if (!parsed.conventional || parsed.type === null) {
        console.error(`PR title ${JSON.stringify(title)} is not a Conventional Commit (type(scope): summary, type feat/fix/docs/chore/refactor/perf/test/build/ci/style/revert). The release window derives the next version from PR titles.`)
        process.exit(1)
      }
    }
  }
  console.log(`package.json and package-lock.json agree on ${version}`)
}

try {
  main()
} catch (error) {
  console.error(`Version check failed: ${String(error?.message ?? error)}`)
  process.exit(1)
}
