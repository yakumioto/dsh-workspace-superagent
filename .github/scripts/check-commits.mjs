// Conventional Commits check for this repository's own CI (`.github/workflows/ci.yml`).
// On a pull request it validates the PR title and every non-merge commit in the
// PR's commit range (`PR_BASE_SHA..PR_HEAD_SHA`); an invalid title or commit
// message fails the job with the offending text and the reason. The job runs
// again when the PR title is edited (`pull_request` types include `edited`).
//
// Inputs come from the environment so the script is independent of the CI
// provider and easy to exercise in unit tests:
//   PR_TITLE     the pull request title (optional)
//   PR_BASE_SHA  base commit of the pull request (optional)
//   PR_HEAD_SHA  head commit of the pull request (optional)
import { execFileSync } from 'node:child_process'
import { CONVENTIONAL_TYPES, validateConventionalCommit } from '../../src/host/core/conventional-commit.js'

function report(label, subject) {
  const result = validateConventionalCommit(subject)
  if (result.ok) {
    console.log(`ok: ${label} ${JSON.stringify(subject)}`)
    return true
  }
  console.error(`invalid Conventional Commit ${label}: ${JSON.stringify(subject)} — ${result.error}`)
  return false
}

const title = process.env.PR_TITLE
const base = String(process.env.PR_BASE_SHA ?? '').trim()
const head = String(process.env.PR_HEAD_SHA ?? '').trim()

if (title === undefined && !(base && head)) {
  console.log('no PR title or commit range given; skip Conventional Commits check')
  process.exit(0)
}

let failed = false
const types = CONVENTIONAL_TYPES.join(', ')
if (title !== undefined) {
  if (!report('PR title', title)) failed = true
}
if (base && head) {
  let output = ''
  try {
    output = execFileSync('git', ['log', '--no-merges', '--format=%s', `${base}..${head}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    })
  } catch {
    console.error(`cannot read commits ${base}..${head}; the checkout needs the base and head history (fetch-depth: 0)`)
    process.exit(1)
  }
  const subjects = output.split('\n').map(line => line.trim()).filter(Boolean)
  for (const subject of subjects) {
    if (!report('commit', subject)) failed = true
  }
  if (subjects.length === 0) console.log('no commits in the PR range')
}
if (failed) {
  console.error(`Every PR title and commit message must follow Conventional Commits: "type(scope): summary" with type one of ${types}; mark a breaking change with "!" after type/scope or a "BREAKING CHANGE:" / "BREAKING-CHANGE:" footer.`)
  process.exit(1)
}
console.log('PR title and commits follow Conventional Commits')
