// Conventional Commits validation: the strict header rule shared by the Worker
// PR creation path and this repository's CI script.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, cp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { validateConventionalCommit, isConventionalCommit, CONVENTIONAL_TYPES } from '../../src/host/core/conventional-commit.ts'

const execFileAsync = promisify(execFile)
const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

async function git(cwd, ...args) {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout.trim()
}

test('conventional commits: valid headers and breaking markers are accepted', () => {
  assert.deepEqual(validateConventionalCommit('feat(api): add endpoint'), {
    ok: true, type: 'feat', scope: 'api', subject: 'add endpoint', breaking: false,
  })
  assert.deepEqual(validateConventionalCommit('fix: correct typo'), {
    ok: true, type: 'fix', scope: null, subject: 'correct typo', breaking: false,
  })
  assert.equal(validateConventionalCommit('feat!: drop old option').breaking, true)
  assert.equal(validateConventionalCommit('feat(api)!: drop old option').breaking, true)
  assert.equal(validateConventionalCommit('chore: tidy\n\nBREAKING CHANGE: removed x').breaking, true)
  assert.equal(validateConventionalCommit('chore: tidy\r\n\r\nBREAKING-CHANGE: removed x').breaking, true)
  for (const type of CONVENTIONAL_TYPES) {
    assert.equal(isConventionalCommit(`${type}: something`), true, type)
  }
})

test('conventional commits: invalid headers are rejected with a reason', () => {
  for (const bad of ['T', 'update stuff', 'feature: unknown type', 'Feat: upper case type', 'feat:no space', 'feat: ', '', 'feat(: bad scope', 'fix(scope)! : bad']) {
    const result = validateConventionalCommit(bad)
    assert.equal(result.ok, false, bad)
    assert.equal(typeof result.error, 'string')
    assert.ok(result.error.length > 0)
  }
  assert.match(validateConventionalCommit('feature: x').error, /is not one of/)
  assert.match(validateConventionalCommit('T').error, /does not match/)
})

async function makeFixture() {
  const root = await mkdtemp(join(tmpdir(), 'wsa-commits-check-'))
  await mkdir(join(root, '.github'), { recursive: true })
  await mkdir(join(root, 'src/host/core'), { recursive: true })
  await cp(join(repoRoot, 'src/host/core/conventional-commit.ts'), join(root, 'src/host/core/conventional-commit.ts'))
  await cp(join(repoRoot, '.github/scripts'), join(root, '.github/scripts'), { recursive: true })
  await git(root, 'init', '-q', '-b', 'main')
  await git(root, 'config', 'user.email', 'test@example.com')
  await git(root, 'config', 'user.name', 'Test')
  await git(root, 'commit', '-q', '--allow-empty', '-m', 'chore: base')
  return root
}

async function runScript(root, env = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, ['.github/scripts/check-commits.mjs'], {
      cwd: root,
      env: { PATH: process.env.PATH, ...env },
    })
    return { code: 0, stdout, stderr }
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }
  }
}

test('ci commit check: a compliant PR title and commit range pass, the offending commit fails', async () => {
  const root = await makeFixture()
  try {
    const base = await git(root, 'rev-parse', 'HEAD')
    await git(root, 'commit', '-q', '--allow-empty', '-m', 'feat(api): add endpoint')
    await git(root, 'commit', '-q', '--allow-empty', '-m', 'fix: handle empty input')
    const head = await git(root, 'rev-parse', 'HEAD')
    const ok = await runScript(root, { PR_TITLE: 'fix: handle empty input', PR_BASE_SHA: base, PR_HEAD_SHA: head })
    assert.equal(ok.code, 0, ok.stderr)
    assert.match(ok.stdout, /follow Conventional Commits/)

    const badTitle = await runScript(root, { PR_TITLE: 'Update stuff', PR_BASE_SHA: base, PR_HEAD_SHA: head })
    assert.notEqual(badTitle.code, 0)
    assert.match(badTitle.stderr, /invalid Conventional Commit PR title: "Update stuff"/)

    await git(root, 'commit', '-q', '--allow-empty', '-m', 'changed stuff')
    const badHead = await git(root, 'rev-parse', 'HEAD')
    const badCommit = await runScript(root, { PR_TITLE: 'fix: ok', PR_BASE_SHA: base, PR_HEAD_SHA: badHead })
    assert.notEqual(badCommit.code, 0)
    assert.match(badCommit.stderr, /invalid Conventional Commit commit: "changed stuff"/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ci workflow: runs the commits check on pull requests and when the PR title is edited', async () => {
  const ci = await readFile(join(repoRoot, '.github/workflows/ci.yml'), 'utf8')
  assert.match(ci, /pull_request:(?:\n\s*#.*)*\n\s+types:\s*\[[^\]]*\bedited\b/)
  const job = ci.slice(ci.indexOf('  conventional-commits:'), ci.indexOf('  publish:'))
  assert.match(job, /fetch-depth: 0/)
  assert.match(job, /npm run commits:check/)
  assert.match(job, /PR_TITLE: \$\{\{ github\.event\.pull_request\.title \}\}/)
  assert.match(job, /PR_BASE_SHA: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/)
  assert.match(job, /PR_HEAD_SHA: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/)
})
