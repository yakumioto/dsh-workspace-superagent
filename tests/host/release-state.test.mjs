// Direct unit tests for the release state machine (`src/host/release/state.ts`).
//
// The other release tests drive this module through the manager, so they can
// only reach the decisions a whole stage happens to take; these call the pure
// functions themselves, which is the point of the module existing apart from the
// storage and platform stages. Nothing here touches a repository, a clock or a
// forge.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ACTIVE_STATES, BUMP_LEVEL, NO_TAG_BASELINE, OPEN_STATES, VERSION_RE,
  bumpFromCommit, bumpFromCommits, bumpVersion, compareVersions, formatTag,
  isReleaseTaskInFlight, isReleaseTaskOpen, isReleaseVersionBranch, isValidVersion,
  latestTaggedVersion, latestVersionTag, normalizeVersion, parseConventionalCommit,
  parseVersion, releaseBranchFor, sameReleaseProject, taggedVersions,
  targetVersionFromReleaseBranch,
} from '../../src/host/release/state.ts'

test('state: a version is strict, and normalization accepts the loose token forms', () => {
  assert.deepEqual(parseVersion('1.2.3'), { major: 1, minor: 2, patch: 3 })
  // Strict means no leading `v`, no prerelease, no leading zero, no padding.
  assert.equal(parseVersion('v1.2.3'), null)
  assert.equal(parseVersion('01.2.3'), null)
  assert.equal(parseVersion('1.2.3-rc.1'), null)
  // Surrounding whitespace is trimmed before the strict parse.
  assert.deepEqual(parseVersion(' 1.2.3 '), { major: 1, minor: 2, patch: 3 })
  assert.equal(parseVersion(null), null)
  assert.equal(parseVersion(undefined), null)

  assert.equal(normalizeVersion('v0.6.0'), '0.6.0')
  assert.equal(normalizeVersion(' 0.6.0\n'), '0.6.0')
  assert.equal(normalizeVersion('1.2'), null)
  assert.equal(normalizeVersion('1.2.3-rc.1'), null)

  assert.equal(isValidVersion('1.2.3'), true)
  assert.equal(isValidVersion('v1.2.3'), false)
  assert.equal(VERSION_RE.test('1.2.3'), true)
  assert.equal(VERSION_RE.test('v1.2.3'), false)
})

test('state: version comparison is numeric per part, not lexicographic', () => {
  assert.equal(compareVersions('0.37.0', '0.38.0'), -1)
  assert.equal(compareVersions('0.99.99', '1.0.0'), -1)
  assert.equal(compareVersions('0.10.0', '0.9.0'), 1, '10 > 9 numerically')
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0)
  // An unparseable side compares equal: the caller decides what that means.
  assert.equal(compareVersions('nope', '1.0.0'), 0)
})

test('state: tags yield only strict vX.Y.Z versions, highest wins', () => {
  assert.deepEqual(taggedVersions([
    { name: 'v0.9.0', sha: 'a' },
    { name: 'v0.10.0', sha: 'b' },
    { name: 'nightly' },
    { name: 'v1.0' },
    { name: 'v1.0.0-rc.1' },
    { name: '1.2.3' },
  ]), ['0.9.0', '0.10.0'])

  assert.equal(latestTaggedVersion([]), null)
  assert.equal(latestTaggedVersion([{ name: 'nightly' }]), null)
  assert.equal(latestTaggedVersion([{ name: 'v0.9.0' }, { name: 'v0.10.0' }]), '0.10.0')
  assert.deepEqual(
    latestVersionTag([{ name: 'v0.9.0', sha: 'a' }, { name: 'v0.10.0', sha: 'b' }]),
    { name: 'v0.10.0', version: '0.10.0', sha: 'b' },
  )
  // A tag the platform reported without a sha stays without one.
  assert.deepEqual(latestVersionTag([{ name: 'v0.10.0' }]), { name: 'v0.10.0', version: '0.10.0' })
})

test('state: a bump starts from 0.0.0 and never touches a higher part', () => {
  assert.equal(NO_TAG_BASELINE, '0.0.0')
  assert.equal(bumpVersion(null, 'patch'), '0.0.1')
  assert.equal(bumpVersion(undefined), '0.0.1', 'patch is the default')
  assert.equal(bumpVersion('1.2.3', 'patch'), '1.2.4')
  assert.equal(bumpVersion('1.2.3', 'minor'), '1.3.0')
  assert.equal(bumpVersion('1.2.3', 'major'), '2.0.0')
  // A loose token is normalized before the bump.
  assert.equal(bumpVersion('v1.2.3', 'patch'), '1.2.4')
  // An unparseable version has no bump to compute.
  assert.equal(bumpVersion('abc', 'patch'), null)
})

test('state: tag and branch naming round-trip', () => {
  assert.equal(formatTag('1.2.3'), 'v1.2.3')
  // It only prepends `v` to the trimmed text; it does not normalize a token.
  assert.equal(formatTag(' 1.2.3 '), 'v1.2.3')
  assert.equal(releaseBranchFor('1.2.3'), 'release/v1.2.3')
  assert.equal(isReleaseVersionBranch('release/v1.2.3'), true)
  assert.equal(isReleaseVersionBranch(' release/v1.2.3 '), true)
  assert.equal(isReleaseVersionBranch('release/v1.2'), false)
  assert.equal(isReleaseVersionBranch('agent/issue-231'), false)
  assert.equal(isReleaseVersionBranch(null), false)
  assert.equal(targetVersionFromReleaseBranch('release/v1.2.3'), '1.2.3')
  assert.equal(targetVersionFromReleaseBranch('agent/issue-231'), null)
})

test('state: a Conventional Commit decides the bump, breaking wins over everything', () => {
  assert.deepEqual(parseConventionalCommit('feat(api): add endpoint'), {
    conventional: true, type: 'feat', scope: 'api', subject: 'add endpoint', breaking: false,
  })
  assert.equal(parseConventionalCommit('feat!: drop old api').breaking, true)
  assert.equal(parseConventionalCommit('fix(core)!: change').breaking, true)
  assert.equal(parseConventionalCommit('fix: thing\n\nBREAKING CHANGE: old api removed').breaking, true)
  assert.equal(parseConventionalCommit('fix: thing\n\nBREAKING-CHANGE: old api removed').breaking, true)
  assert.equal(parseConventionalCommit('update docs').conventional, false)
  assert.equal(parseConventionalCommit(null).conventional, false)

  assert.equal(bumpFromCommit('feat: x'), 'minor')
  assert.equal(bumpFromCommit('fix: x'), 'patch')
  assert.equal(bumpFromCommit('perf: x'), 'patch')
  assert.equal(bumpFromCommit('docs: x'), 'none')
  assert.equal(bumpFromCommit('not conventional'), 'none')
  assert.equal(bumpFromCommit('feat!: x'), 'major')
  assert.equal(bumpFromCommit('docs: x\n\nBREAKING CHANGE: gone'), 'major')

  // A bare commit object is read through its message or subject.
  assert.equal(bumpFromCommits(['docs: x', { message: 'feat: y' }, { subject: 'fix: z' }]), 'minor')
  assert.equal(bumpFromCommits([]), 'none')
  assert.equal(bumpFromCommits(['fix!: x', 'feat: y']), 'major', 'major outranks minor')
  // Ranking is explicit, so a new level cannot silently tie with an old one.
  assert.ok(BUMP_LEVEL.major > BUMP_LEVEL.minor)
  assert.ok(BUMP_LEVEL.minor > BUMP_LEVEL.patch)
  assert.ok(BUMP_LEVEL.patch > BUMP_LEVEL.none)
})

test('state: in-flight and open are distinct, and open is the wider set', () => {
  for (const state of ACTIVE_STATES) {
    assert.equal(isReleaseTaskInFlight(state), true, state)
    assert.equal(isReleaseTaskOpen(state), true, state)
  }
  // A paused task holds no work of its own but still blocks a new release.
  assert.equal(isReleaseTaskInFlight('paused'), false)
  assert.equal(isReleaseTaskOpen('paused'), true)
  for (const state of ['done', 'cancelled', 'failed', 'publishing']) {
    assert.equal(isReleaseTaskInFlight(state), false, state)
    assert.equal(isReleaseTaskOpen(state), false, state)
  }
  assert.deepEqual([...OPEN_STATES], [...ACTIVE_STATES, 'paused'])
})

test('state: a task belongs to a project by repository, and by forge/host once recorded', () => {
  const project = { forge: 'github', host: 'github.com', repository: 'o/r' }
  // A task written before forge/host were recorded matches on the repository
  // alone, which is the first case below.
  assert.equal(sameReleaseProject({ ...task(), repository: 'o/r' }, project), true)
  assert.equal(sameReleaseProject({ ...task(), repository: 'o/other' }, project), false)
  assert.equal(sameReleaseProject({ ...task(), repository: 'o/r', forge: 'gitlab' }, project), false)
  assert.equal(sameReleaseProject({ ...task(), repository: 'o/r', host: 'gitlab.com' }, project), false)
  assert.equal(sameReleaseProject({ ...task(), repository: 'o/r', forge: 'github', host: 'github.com' }, project), true)
  assert.equal(sameReleaseProject(null, project), false)
  assert.equal(sameReleaseProject({ ...task(), repository: 'o/r' }, null), false)
  assert.equal(sameReleaseProject({ ...task(), repository: 'o/r' }, { ...project, repository: undefined }), false)
})

/** The smallest release task the project comparison reads. */
function task() {
  return { taskId: 'r1', workspaceId: 'w1', repository: 'o/r', state: 'preparing' }
}
