// The CI version check (`.github/scripts/check-version.mjs`) is exercised on a
// real temporary git repository: every PR must keep package.json and
// package-lock.json consistent, a `release/vX.Y.Z` PR must declare exactly the
// branch's target version, and no PR is required to raise a version (the latest
// Git tag is the release baseline).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm, cp, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

async function git(cwd, ...args) {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout.trim()
}

async function makeFixture() {
  const root = await mkdtemp(join(tmpdir(), 'wsa-version-check-'))
  await cp(join(repoRoot, 'src'), join(root, 'src'), { recursive: true })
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
  return root
}

async function writeManifest(root, version, lockVersion = version) {
  await writeFile(join(root, 'package.json'), `${JSON.stringify({ name: 'x', type: 'module', version }, null, 2)}\n`)
  await writeFile(join(root, 'package-lock.json'), `${JSON.stringify({
    name: 'x',
    version: lockVersion,
    lockfileVersion: 3,
    packages: { '': { name: 'x', version: lockVersion } },
  }, null, 2)}\n`)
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

test('ci version check: a normal PR needs no version bump, only consistent version files', async () => {
  const root = await makeFixture()
  try {
    // The PR does not change the version at all: still valid on a normal PR.
    await writeFile(join(root, 'README.md'), 'docs change\n')
    await git(root, 'add', '.')
    await git(root, 'commit', '-qm', 'docs: change readme')
    const result = await runCheck(root, { GITHUB_HEAD_REF: 'docs/readme' })
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /agree on 0\.10\.0/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ci version check: a mismatched lockfile fails on any PR', async () => {
  const root = await makeFixture()
  try {
    await writeManifest(root, '0.11.0', '0.10.0')
    const result = await runCheck(root)
    assert.notEqual(result.code, 0)
    assert.match(result.stderr, /package\.json version is 0\.11\.0 but package-lock\.json version is 0\.10\.0/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ci version check: a release/vX.Y.Z PR must declare exactly the branch target version', async () => {
  const root = await makeFixture()
  try {
    // Correct release PR: 0.11.0 on a release/v0.11.0 branch.
    await writeManifest(root, '0.11.0')
    const ok = await runCheck(root, { GITHUB_HEAD_REF: 'release/v0.11.0' })
    assert.equal(ok.code, 0, ok.stderr)
    assert.match(ok.stdout, /release branch release\/v0\.11\.0.*0\.11\.0/)

    // Wrong version: the branch says 0.11.0 but the files say 0.12.0.
    await writeManifest(root, '0.12.0')
    const wrong = await runCheck(root, { GITHUB_HEAD_REF: 'release/v0.11.0' })
    assert.notEqual(wrong.code, 0)
    assert.match(wrong.stderr, /release branch release\/v0\.11\.0 expects version 0\.11\.0.*is 0\.12\.0/)

    // The branch version taken from a fork PR name is still validated (it is a
    // plain string check, so a wrong version still fails).
    const fork = await runCheck(root, { GITHUB_HEAD_REF: 'release/v0.11.0', PR_HEAD_REPO: 'someone/fork' })
    assert.notEqual(fork.code, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ci version check: a main push (checks only) compares package.json and the lockfile', async () => {
  const root = await makeFixture()
  try {
    const publish = await runCheck(root, { GITHUB_EVENT_NAME: 'push', GITHUB_HEAD_REF: 'release/v0.99.0' })
    assert.equal(publish.code, 0, publish.stderr)
    assert.match(publish.stdout, /agree on 0\.10\.0/)

    await writeManifest(root, '0.10.0', '0.9.0')
    const mismatch = await runCheck(root, { GITHUB_EVENT_NAME: 'push' })
    assert.notEqual(mismatch.code, 0)
    assert.match(mismatch.stderr, /package\.json version is 0\.10\.0 but package-lock\.json version is 0\.9\.0/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ci workflow: the version check needs no repository history, base branch or tags', async () => {
  const ci = await readFile(join(repoRoot, '.github/workflows/ci.yml'), 'utf8')
  const testJob = ci.slice(ci.indexOf('  test:'), ci.indexOf('  dsh-compat:'))
  assert.doesNotMatch(testJob, /fetch-depth: 0/)
  assert.doesNotMatch(testJob, /GITHUB_BASE_REF/)
  assert.doesNotMatch(testJob, /PR_HEAD_REPO/)
  assert.match(testJob, /npm run version:check/)
})

test('ci version check: the workflow no longer refers to a top-level VERSION file', async () => {
  const ci = await readFile(join(repoRoot, '.github/workflows/ci.yml'), 'utf8')
  assert.doesNotMatch(ci, /top-level VERSION|VERSION matches|contents\/VERSION/)
})

// ---- issue #177 review: npm publishes only from an official vX.Y.Z tag ----

test('ci version check: a vX.Y.Z tag push requires the tag to equal package.json and the lockfile version', async () => {
  const root = await makeFixture()
  try {
    const ok = await runCheck(root, {
      GITHUB_EVENT_NAME: 'push', GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v0.10.0',
    })
    assert.equal(ok.code, 0, ok.stderr)
    assert.match(ok.stdout, /release tag v0\.10\.0.*0\.10\.0/)

    const mismatch = await runCheck(root, {
      GITHUB_EVENT_NAME: 'push', GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v0.11.0',
    })
    assert.notEqual(mismatch.code, 0)
    assert.match(mismatch.stderr, /release tag v0\.11\.0 declares version 0\.11\.0.*is 0\.10\.0/)

    const malformed = await runCheck(root, {
      GITHUB_EVENT_NAME: 'push', GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'nightly',
    })
    assert.notEqual(malformed.code, 0)
    assert.match(malformed.stderr, /not a vX\.Y\.Z version tag/)

    // The lockfile must agree too.
    await writeManifest(root, '0.10.0', '0.9.0')
    const lockMismatch = await runCheck(root, {
      GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/tags/v0.10.0', GITHUB_REF_NAME: 'v0.10.0',
    })
    assert.notEqual(lockMismatch.code, 0)
    assert.match(lockMismatch.stderr, /package-lock\.json version is 0\.9\.0/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ci workflow: only a vX.Y.Z tag publishes npm, and a main push runs checks only', async () => {
  const ci = await readFile(join(repoRoot, '.github/workflows/ci.yml'), 'utf8')
  assert.match(ci, /push:\n\s+branches: \[main\]\n\s+tags: \['v\*'\]/)
  const publish = ci.slice(ci.indexOf('  publish:'), ci.length)
  const condition = publish.slice(publish.indexOf('if:'), publish.indexOf('\n', publish.indexOf('if:')))
  assert.match(condition, /github\.event_name == 'push'/)
  assert.match(condition, /startsWith\(github\.ref, 'refs\/tags\/v'\)/)
  assert.doesNotMatch(condition, /refs\/heads\/main/, 'a main push never publishes npm')
  assert.match(publish, /npm run version:check/)
  assert.match(publish, /GITHUB_REF_NAME: \$\{\{ github\.ref_name \}\}/)
  assert.match(publish, /GITHUB_REF_TYPE: tag/)
})
