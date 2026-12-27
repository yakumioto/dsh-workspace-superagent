// The CI version check (`.github/scripts/check-version.mjs`) is exercised on a
// real temporary git repository: this repository is a Node package, so its CI
// verifies that package.json declares a strict X.Y.Z version and that
// package-lock.json mirrors it (the plugin core itself uses the latest tag and
// reads no version file), and that a pull request title is a Conventional
// Commit. It never requires a per-PR version bump.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm, cp, symlink } from 'node:fs/promises'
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
  return root
}

async function writeManifest(root, version, { lockVersion = version } = {}) {
  await writeFile(join(root, 'package.json'), `${JSON.stringify({ name: 'x', type: 'module', version }, null, 2)}\n`)
  await writeFile(join(root, 'package-lock.json'), `${JSON.stringify({
    name: 'x', version: lockVersion, lockfileVersion: 3, packages: { '': { name: 'x', version: lockVersion } },
  }, null, 2)}\n`)
}

async function runCheck(root, env = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, ['.github/scripts/check-version.mjs'], {
      cwd: root,
      env: { PATH: process.env.PATH, GITHUB_EVENT_NAME: 'pull_request', ...env },
    })
    return { code: 0, stdout, stderr }
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }
  }
}

test('ci version check: package.json and package-lock.json agreeing passes on both pushes and pull requests', async () => {
  const root = await makeFixture()
  try {
    const pr = await runCheck(root, { PR_TITLE: 'feat: add a thing' })
    assert.equal(pr.code, 0, pr.stderr)
    assert.match(pr.stdout, /package\.json and package-lock\.json agree on 0\.10\.0/)
    const push = await runCheck(root, { GITHUB_EVENT_NAME: 'push' })
    assert.equal(push.code, 0, push.stderr)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ci version check: a pull request is never required to bump the version', async () => {
  const root = await makeFixture()
  try {
    // Both files stay at the base version: the old per-PR bump gate is gone.
    const result = await runCheck(root, { PR_TITLE: 'docs: fix a typo' })
    assert.equal(result.code, 0, result.stderr)
    assert.doesNotMatch(result.stdout, /bump/i)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ci version check: a package-lock.json that disagrees with package.json fails everywhere', async () => {
  const root = await makeFixture()
  try {
    await writeManifest(root, '0.10.0', { lockVersion: '0.9.0' })
    const mismatch = await runCheck(root, { GITHUB_EVENT_NAME: 'push' })
    assert.notEqual(mismatch.code, 0)
    assert.match(mismatch.stderr, /package\.json version is 0\.10\.0 but package-lock\.json version is 0\.9\.0/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ci version check: an invalid package.json version fails', async () => {
  const root = await makeFixture()
  try {
    await writeManifest(root, '1.2', { lockVersion: '1.2' })
    const invalid = await runCheck(root, { GITHUB_EVENT_NAME: 'push' })
    assert.notEqual(invalid.code, 0)
    assert.match(invalid.stderr, /has no valid X\.Y\.Z version/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ci version check: a non-Conventional PR title fails this repository CI; a conventional title passes', async () => {
  const root = await makeFixture()
  try {
    const result = await runCheck(root, { PR_TITLE: 'add a feature' })
    assert.notEqual(result.code, 0)
    assert.match(result.stderr, /not a Conventional Commit/)
    const unknownType = await runCheck(root, { PR_TITLE: 'update: add a feature' })
    assert.notEqual(unknownType.code, 0, 'a type outside the Conventional list fails too')
    const conventional = await runCheck(root, { PR_TITLE: 'feat(panel): add a feature' })
    assert.equal(conventional.code, 0, conventional.stderr)
    const breaking = await runCheck(root, { PR_TITLE: 'feat(panel)!: break the API' })
    assert.equal(breaking.code, 0, breaking.stderr)
    const push = await runCheck(root, { GITHUB_EVENT_NAME: 'push' })
    assert.equal(push.code, 0, push.stderr)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ci workflow: the test job passes the PR title to the version check and no longer checks out a PR head with history', async () => {
  const ci = await readFile(join(repoRoot, '.github/workflows/ci.yml'), 'utf8')
  const testJob = ci.slice(ci.indexOf('  test:'), ci.indexOf('  dsh-compat:'))
  assert.match(testJob, /npm run version:check/)
  assert.match(testJob, /PR_TITLE: \$\{\{ github\.event\.pull_request\.title \}\}/)
  assert.doesNotMatch(testJob, /fetch-depth: 0/)
  assert.doesNotMatch(testJob, /PR_HEAD_REPO/)
})

test('ci workflow: editing a PR title re-runs the title-driven version check', async () => {
  const ci = await readFile(join(repoRoot, '.github/workflows/ci.yml'), 'utf8')
  const trigger = ci.slice(ci.indexOf('on:'), ci.indexOf('jobs:'))
  assert.match(trigger, /pull_request:\s*\n\s*types:\s*\[[^\]]*\bedited\b/)
  for (const type of ['opened', 'synchronize', 'reopened', 'edited']) {
    assert.match(trigger, new RegExp(`\\b${type}\\b`), `${type} triggers the workflow`)
  }
})
