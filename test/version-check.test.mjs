// The CI version check (`.github/scripts/check-version.mjs`) is exercised on a
// real temporary git repository: a PR must raise VERSION above both the base
// branch's VERSION and the latest vX.Y.Z tag (ADR 0019), a release version
// sync branch is exempt, and non-PR runs keep the consistency-only check.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm, cp, symlink, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))

async function git(cwd, ...args) {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout.trim()
}

async function makeFixture() {
  const root = await mkdtemp(join(tmpdir(), 'wsa-version-check-'))
  await cp(join(repoRoot, 'lib'), join(root, 'lib'), { recursive: true })
  await cp(join(repoRoot, '.github/scripts'), join(root, '.github/scripts'), { recursive: true })
  await symlink(join(repoRoot, 'node_modules'), join(root, 'node_modules'), 'dir')
  await git(root, 'init', '-q', '-b', 'main')
  await git(root, 'config', 'user.email', 'test@example.com')
  await git(root, 'config', 'user.name', 'Test')
  await writeManifest(root, '0.10.0')
  await git(root, 'add', '.')
  await git(root, 'commit', '-qm', 'base')
  await git(root, 'tag', 'v0.10.0')
  await git(root, 'branch', '-M', 'main')
  await git(root, 'update-ref', 'refs/remotes/origin/main', await git(root, 'rev-parse', 'HEAD'))
  return root
}

async function writeManifest(root, version) {
  await writeFile(join(root, 'VERSION'), `${version}\n`)
  await writeFile(join(root, 'package.json'), `${JSON.stringify({ name: 'x', type: 'module', version }, null, 2)}\n`)
}

/** Commit `files` on a PR branch on top of origin/main (which stays at base). */
async function commitPrChanges(root, files) {
  await git(root, 'checkout', '-q', '-B', 'pr-branch')
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, dirname(path)), { recursive: true })
    await writeFile(join(root, path), content)
  }
  await git(root, 'add', '.')
  await git(root, 'commit', '-qm', 'pr change')
}

async function runCheck(root, env = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, ['.github/scripts/check-version.mjs'], {
      cwd: root,
      env: { PATH: process.env.PATH, GITHUB_EVENT_NAME: 'pull_request', GITHUB_BASE_REF: 'main', ...env },
    })
    return { code: 0, stdout, stderr }
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }
  }
}

test('ci version check: a PR raising VERSION above the base branch and latest tag passes', async () => {
  const root = await makeFixture()
  try {
    await writeManifest(root, '0.11.0')
    const result = await runCheck(root)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /0\.11\.0/)
    assert.match(result.stdout, /0\.10\.0/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ci version check: a PR equal to the base branch VERSION fails with the current, base and tag versions', async () => {
  const root = await makeFixture()
  try {
    // main is at 0.10.0 and tagged v0.10.0: declaring 0.10.0 again is not a bump.
    const result = await runCheck(root)
    assert.notEqual(result.code, 0)
    assert.match(result.stderr, /not higher than the base branch.*0\.10\.0/)
    assert.match(result.stderr, /not higher than the latest tag v0\.10\.0/)
    assert.match(result.stderr, /Current VERSION: 0\.10\.0/)
    assert.match(result.stderr, /Base branch \(main\) VERSION: 0\.10\.0/)
    assert.match(result.stderr, /Latest tag: v0\.10\.0/)
    assert.match(result.stderr, /Raise the top-level VERSION file/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ci version check: a PR at the latest tag but above the base VERSION still fails on the tag', async () => {
  const root = await makeFixture()
  try {
    // main moves on: it declares 0.9.0 while v0.10.0 is already tagged, and
    // the PR declares 0.10.0 — above the base, but equal to the latest tag.
    await writeManifest(root, '0.9.0')
    await git(root, 'commit', '-qam', 'base at 0.9.0')
    await git(root, 'update-ref', 'refs/remotes/origin/main', await git(root, 'rev-parse', 'HEAD'))
    await writeManifest(root, '0.10.0')
    await git(root, 'commit', '-qam', 'pr declares 0.10.0')
    const result = await runCheck(root)
    assert.notEqual(result.code, 0)
    assert.match(result.stderr, /not higher than the latest tag v0\.10\.0/)
    assert.doesNotMatch(result.stderr, /not higher than the base branch/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ci version check: a release version sync branch is exempt; non-PR runs only compare VERSION and package.json', async () => {
  const root = await makeFixture()
  try {
    // A release sync PR may sit at the latest tag: it is the PR that writes
    // the release version before tagging.
    await writeManifest(root, '0.10.0')
    const exempt = await runCheck(root, { GITHUB_HEAD_REF: 'release/v0.10.0' })
    assert.equal(exempt.code, 0, exempt.stderr)
    assert.match(exempt.stdout, /release version sync branch/)
    // publish (push to main) does not run the bump check at all.
    const publish = await runCheck(root, { GITHUB_EVENT_NAME: 'push', GITHUB_HEAD_REF: '' })
    assert.equal(publish.code, 0, publish.stderr)
    assert.match(publish.stdout, /agree on 0\.10\.0/)
    // An inconsistency between VERSION and package.json still fails everywhere.
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'x', type: 'module', version: '0.9.0' }))
    const mismatch = await runCheck(root, { GITHUB_EVENT_NAME: 'push' })
    assert.notEqual(mismatch.code, 0)
    assert.match(mismatch.stderr, /package\.json version is 0\.9\.0/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ci version check: with no vX.Y.Z tag the v0.0.0 baseline applies', async () => {
  const root = await makeFixture()
  try {
    await git(root, 'tag', '-d', 'v0.10.0')
    await writeManifest(root, '0.10.1')
    const bumped = await runCheck(root)
    assert.equal(bumped.code, 0, bumped.stderr)
    assert.match(bumped.stdout, /v0\.0\.0/)
    // VERSION 0.0.0 is not a bump over the v0.0.0 baseline (base also 0.0.0).
    await writeManifest(root, '0.0.0')
    await git(root, 'commit', '-qam', 'zero')
    await git(root, 'update-ref', 'refs/remotes/origin/main', await git(root, 'rev-parse', 'HEAD'))
    await writeManifest(root, '0.10.1')
    await git(root, 'commit', '-qam', 'bump head')
    await writeFile(join(root, 'VERSION'), '0.0.0\n')
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'x', type: 'module', version: '0.0.0' }))
    const zero = await runCheck(root)
    assert.notEqual(zero.code, 0)
    assert.match(zero.stderr, /not higher than the latest tag v0\.0\.0 \(no vX\.Y\.Z tag\)/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ci version check: a documentation-only PR skips the version bump but still checks VERSION/package.json consistency', async () => {
  const root = await makeFixture()
  try {
    await commitPrChanges(root, {
      'README.md': '# README\n',
      'docs/guide.md': 'guide\n',
      'GLOSSARY.md': 'glossary\n',
    })
    const docsOnly = await runCheck(root)
    assert.equal(docsOnly.code, 0, docsOnly.stderr)
    assert.match(docsOnly.stdout, /only documentation changed; version bump check skipped/)
    // The consistency check still runs on a documentation-only PR.
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'x', type: 'module', version: '0.9.0' }, null, 2))
    await git(root, 'commit', '-qam', 'tamper package.json')
    const mismatch = await runCheck(root)
    assert.notEqual(mismatch.code, 0)
    assert.match(mismatch.stderr, /package\.json version is 0\.9\.0/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ci version check: a PR with one code file alongside docs keeps the strict bump rule and error message', async () => {
  const root = await makeFixture()
  try {
    await commitPrChanges(root, {
      'README.md': '# README\n',
      'lib/x.js': 'export const x = 1\n',
    })
    const result = await runCheck(root)
    assert.notEqual(result.code, 0)
    assert.match(result.stderr, /not higher than the base branch.*0\.10\.0/)
    assert.match(result.stderr, /not higher than the latest tag v0\.10\.0/)
    assert.match(result.stderr, /Current VERSION: 0\.10\.0/)
    assert.match(result.stderr, /Base branch \(main\) VERSION: 0\.10\.0/)
    assert.match(result.stderr, /Latest tag: v0\.10\.0/)
    assert.doesNotMatch(result.stdout, /version bump check skipped/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ci version check: moving a code file into docs counts as a code change and keeps the bump rule', async () => {
  const root = await makeFixture()
  try {
    await mkdir(join(root, 'lib'), { recursive: true })
    await writeFile(join(root, 'lib/a.js'), 'export const a = 1\n')
    await git(root, 'add', '.')
    await git(root, 'commit', '-qm', 'add lib file on base')
    await git(root, 'update-ref', 'refs/remotes/origin/main', await git(root, 'rev-parse', 'HEAD'))
    await git(root, 'checkout', '-q', '-B', 'pr-branch')
    await mkdir(join(root, 'docs'), { recursive: true })
    await git(root, 'mv', 'lib/a.js', 'docs/a.md')
    await git(root, 'commit', '-qm', 'move code file into docs')
    const result = await runCheck(root)
    assert.notEqual(result.code, 0, 'a rename out of lib/ is still a code change')
    assert.match(result.stderr, /not higher than the base branch/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ci version check: a documentation-only PR with a non-ASCII path still skips the bump', async () => {
  const root = await makeFixture()
  try {
    await commitPrChanges(root, { 'docs/设计说明.md': '说明\n' })
    const result = await runCheck(root)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /only documentation changed; version bump check skipped/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ci version check: a documentation-only PR that still raises VERSION passes as before', async () => {
  const root = await makeFixture()
  try {
    await commitPrChanges(root, { 'README.md': '# README\n' })
    await writeManifest(root, '0.11.0')
    await git(root, 'commit', '-qam', 'bump')
    const result = await runCheck(root)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /VERSION 0\.11\.0 is a bump/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ci workflow: pull_request checks out the PR head with full history and fetches the base branch for the version check', async () => {
  const ci = await readFile(join(repoRoot, '.github/workflows/ci.yml'), 'utf8')
  const testJob = ci.slice(ci.indexOf('  test:'), ci.indexOf('  dsh-compat:'))
  assert.match(testJob, /fetch-depth: 0/)
  assert.match(testJob, /ref: \$\{\{ github\.event\.pull_request\.head\.sha/)
  assert.match(testJob, /git fetch --no-tags origin "\+refs\/heads\/\$\{GITHUB_BASE_REF\}:refs\/remotes\/origin\/\$\{GITHUB_BASE_REF\}"/)
  assert.match(testJob, /npm run version:check/)
  assert.match(testJob, /PR_HEAD_REPO: \$\{\{ github\.event\.pull_request\.head\.repo\.full_name \}\}/)
})

test('ci version check: a fork PR cannot opt out by naming its branch release/vX.Y.Z', async () => {
  const root = await makeFixture()
  try {
    const forkExempt = await runCheck(root, {
      GITHUB_HEAD_REF: 'release/v0.10.0',
      PR_HEAD_REPO: 'someone/fork',
      PR_BASE_REPO: 'yakumioto/dsh-workspace-superagent',
    })
    assert.notEqual(forkExempt.code, 0, 'a fork PR named release/vX.Y.Z is still version-gated')
    assert.match(forkExempt.stderr, /not higher than the base branch/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ci version check: a missing base branch VERSION fails with an actionable message', async () => {
  const root = await makeFixture()
  try {
    await writeFile(join(root, 'VERSION'), '0.11.0\n')
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'x', type: 'module', version: '0.11.0' }))
    await git(root, 'commit', '-qam', 'bump')
    // Remove VERSION on the base branch only.
    await git(root, 'checkout', '-q', 'HEAD~1')
    await rm(join(root, 'VERSION'))
    await git(root, 'commit', '-qam', 'drop VERSION on base')
    await git(root, 'update-ref', 'refs/remotes/origin/main', await git(root, 'rev-parse', 'HEAD'))
    await git(root, 'checkout', '-q', 'main')
    const result = await runCheck(root)
    assert.notEqual(result.code, 0)
    assert.match(result.stderr, /base branch VERSION is missing or invalid/)
    assert.match(result.stderr, /Base branch \(main\) VERSION: \(missing\)/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
