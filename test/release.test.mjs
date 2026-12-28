import test from 'node:test'
import assert from 'node:assert/strict'
import { createRepo } from '../lib/store/repo.js'
import { createService } from '../lib/core/service.js'
import {
  parseVersion, normalizeVersion, formatTag, compareVersions, isValidVersion, releaseNotes,
  bumpVersion, latestTaggedVersion, latestVersionTag, releaseBranchFor, isReleaseVersionBranch,
  targetVersionFromReleaseBranch, parseConventionalCommit, bumpFromCommit, bumpFromCommits,
  createReleaseManager, isReleaseTaskInFlight, isReleaseTaskOpen, NO_TAG_BASELINE,
} from '../lib/core/release.js'

function memoryDomain() {
  const tables = new Map()
  const table = name => {
    if (!tables.has(name)) tables.set(name, new Map())
    const m = tables.get(name)
    return {
      get: k => m.get(k), entries: () => m.entries(), keys: () => m.keys(), get size() { return m.size },
      async put(k, v) { m.set(k, v) }, async delete(k) { return m.delete(k) },
    }
  }
  return { name: 'test', table }
}

const policy = { triggerLabels: [], allowedIdentities: [], maxConcurrency: 2, retryLimit: 3, agentPreset: 'standard', worktreeDir: '.worktrees', baseBranch: 'main' }
const binding = { workspaceId: 'w1', workspacePath: '/tmp/w1', project: { forge: 'github', host: 'github.com', repository: 'o/r' }, enabled: true, policy, createdAt: 't' }

function fakeForge({ tags = [], branchPrs = [], mergeShas = {}, ciState = 'pass', failures = {} } = {}) {
  const calls = { tags: [], releases: [], comments: [], views: [] }
  const state = {
    tags: tags.map(tag => ({ ...tag })), releases: new Map(), branchPrs: [...branchPrs],
    mergeShas: { ...mergeShas }, ciState, prViews: new Map(),
  }
  const forge = {
    calls, state,
    async listTags() {
      if (failures.listTags) { const error = new Error(failures.listTags); failures.listTags = null; throw error }
      return state.tags.map(tag => ({ ...tag }))
    },
    async findPrForBranch(repo, branch) {
      return state.branchPrs.filter(pr => pr.headRefName === branch).map(pr => ({ ...pr }))
    },
    async viewPr(repo, number) {
      calls.views.push(number)
      const pr = state.prViews.get(number)
      return pr ? { ...pr } : null
    },
    async getMergeCommit(repo, number) {
      return state.mergeShas[number] ?? `merge-${number}`
    },
    async commitCiState(repo, sha) {
      if (failures.commitCiState) { const error = new Error(failures.commitCiState); failures.commitCiState = null; throw error }
      return typeof state.ciState === 'function' ? state.ciState(sha) : state.ciState
    },
    async createTag(repo, input) {
      calls.tags.push(input)
      state.tags.push({ name: input.name, sha: input.sha })
      return { name: input.name, sha: input.sha }
    },
    async createRelease(repo, input) {
      calls.releases.push(input)
      const created = { tag: input.tag, url: `https://x.test/o/r/releases/${input.tag}` }
      state.releases.set(input.tag, created)
      return created
    },
    async findRelease(repo, tag) { return state.releases.get(tag) ?? null },
    async comment() { return { id: 1, url: 'c' } },
  }
  return forge
}

function commit(message, sha = 'c') {
  return { sha, message }
}

function setup({ options = {}, commits = null, tags } = {}) {
  const repo = createRepo(memoryDomain())
  const forge = fakeForge({ tags: tags ?? [{ name: 'v0.37.0', sha: 'tag-sha' }], ...options })
  const runs = []
  let listCommitsCalls = 0
  const listCommits = commits === null && options.listCommits === undefined
    ? async () => { listCommitsCalls += 1; return { baseCommit: 'base-tip', commits: [commit('feat: add feature')] } }
    : async () => {
      listCommitsCalls += 1
      if (typeof commits === 'function') return await commits()
      return { baseCommit: 'base-tip', commits: commits ?? [] }
    }
  const manager = createReleaseManager({
    repo, forgeFor: () => forge, listCommits, log: () => {},
    startVersionRun: async (bindingArg, task) => {
      const run = { runId: `run-release-${runs.length + 1}`, workspaceId: bindingArg.workspaceId, ticketId: `release:${task.taskId}`, releaseTaskId: task.taskId, purpose: 'release', branch: task.versionPrBranch, status: 'queued', startedAt: 't' }
      runs.push(run)
      await repo.runs.put(run.runId, run)
      return run
    },
  })
  return { repo, forge, manager, runs, listCommitsCalls: () => listCommitsCalls }
}

// ---- version derivation helpers ----

test('version parsing and normalization: strict X.Y.Z, optional leading v and whitespace', () => {
  assert.deepEqual(parseVersion('1.2.3'), { major: 1, minor: 2, patch: 3 })
  assert.equal(parseVersion('v1.2.3'), null, 'parseVersion is strict (no leading v)')
  assert.equal(normalizeVersion('v0.6.0'), '0.6.0')
  assert.equal(normalizeVersion(' 0.6.0\n'), '0.6.0')
  assert.equal(normalizeVersion('1.2'), null)
  assert.equal(normalizeVersion('1.2.3-rc.1'), null)
  assert.equal(isValidVersion('0.0.1'), true)
  assert.equal(formatTag('0.38.0'), 'v0.38.0')
  assert.equal(compareVersions('0.37.0', '0.38.0'), -1)
  assert.equal(compareVersions('1.0.0', '0.99.99'), 1)
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0)
})

test('latest tag baseline: highest strict vX.Y.Z tag wins and non-version tags are ignored', () => {
  const tags = [{ name: 'v0.36.0', sha: 'a' }, { name: 'v0.37.0', sha: 'b' }, { name: 'nightly', sha: 'c' }, { name: 'v0.2.0-beta', sha: 'd' }, { name: 'release-1', sha: 'e' }]
  assert.equal(latestTaggedVersion(tags), '0.37.0')
  assert.deepEqual(latestVersionTag(tags), { name: 'v0.37.0', version: '0.37.0', sha: 'b' })
  assert.equal(latestTaggedVersion([]), null)
  assert.equal(latestVersionTag([]), null)
  assert.equal(NO_TAG_BASELINE, '0.0.0')
})

test('bump application: major/minor/patch from the latest version (none → fresh 0.0.x)', () => {
  assert.equal(bumpVersion('0.37.0', 'patch'), '0.37.1')
  assert.equal(bumpVersion('0.37.0', 'minor'), '0.38.0')
  assert.equal(bumpVersion('0.37.0', 'major'), '1.0.0')
  assert.equal(bumpVersion(null, 'patch'), '0.0.1')
  assert.equal(bumpVersion('v0.37.0', 'minor'), '0.38.0')
  assert.equal(bumpVersion('bad', 'patch'), null)
})

test('conventional commits: breaking is major, feat minor, fix/perf patch, everything else none', () => {
  assert.deepEqual(parseConventionalCommit('feat(api): add endpoint'), { conventional: true, type: 'feat', scope: 'api', subject: 'add endpoint', breaking: false })
  assert.equal(parseConventionalCommit('feat!: drop old api').breaking, true)
  assert.equal(parseConventionalCommit('fix(core)!: change').breaking, true)
  assert.equal(parseConventionalCommit('fix: thing\n\nBREAKING CHANGE: old api removed').breaking, true)
  assert.equal(parseConventionalCommit('fix: thing\n\nBREAKING-CHANGE: old api removed').breaking, true)
  assert.equal(parseConventionalCommit('update docs').conventional, false)
  assert.equal(bumpFromCommit('feat(api): add endpoint'), 'minor')
  assert.equal(bumpFromCommit('fix: crash'), 'patch')
  assert.equal(bumpFromCommit('perf: faster'), 'patch')
  assert.equal(bumpFromCommit('feat!: drop old api'), 'major')
  assert.equal(bumpFromCommit('docs: readme'), 'none')
  assert.equal(bumpFromCommit('chore: bump deps'), 'none')
  assert.equal(bumpFromCommit('random commit'), 'none')
  assert.equal(bumpFromCommits([commit('docs: readme'), commit('fix: crash'), commit('feat: new')]), 'minor')
  assert.equal(bumpFromCommits([commit('feat: x'), commit('feat!: break')]), 'major')
  assert.equal(bumpFromCommits([commit('docs: x')]), 'none')
  assert.equal(bumpFromCommits([]), 'none')
})

test('release branches: release/vX.Y.Z encodes its target version; other branches are not release branches', () => {
  assert.equal(releaseBranchFor('0.38.0'), 'release/v0.38.0')
  assert.equal(isReleaseVersionBranch('release/v0.38.0'), true)
  assert.equal(isReleaseVersionBranch('release/0.38.0'), false)
  assert.equal(isReleaseVersionBranch('agent/issue-1'), false)
  assert.equal(targetVersionFromReleaseBranch('release/v0.38.0'), '0.38.0')
  assert.equal(targetVersionFromReleaseBranch('release/main'), null)
})

test('release notes list the conventional subjects of the commits after the tag', () => {
  const notes = releaseNotes({ tag: 'v0.38.0', commits: [commit('feat(api): add endpoint'), commit('fix: crash\n\nbody')] })
  assert.match(notes, /^## v0\.38\.0/)
  assert.match(notes, /- add endpoint/)
  assert.match(notes, /- crash/)
  assert.doesNotMatch(notes, /body/)
})

// ---- release task request (IM confirm) ----

test('release request: computes the target version from the latest tag and the base commit range, freezes it and starts a version PR Run', async () => {
  const { repo, manager, runs, listCommitsCalls } = setup({
    commits: [commit('fix: bug', 's1'), commit('feat(api): new endpoint', 's2')],
  })
  const result = await manager.request(binding)
  assert.equal(result.ok, true)
  const task = repo.releaseTaskOf(result.task.taskId)
  assert.equal(task.state, 'preparing')
  assert.equal(task.currentVersion, '0.37.0')
  assert.equal(task.currentTag, 'v0.37.0')
  assert.equal(task.targetVersion, '0.38.0')
  assert.equal(task.targetTag, 'v0.38.0')
  assert.equal(task.bump, 'minor')
  assert.equal(task.versionPrBranch, 'release/v0.38.0')
  assert.equal(task.baseBranch, 'main')
  assert.match(task.notes, /## v0\.38\.0/)
  assert.equal(runs.length, 1)
  assert.equal(runs[0].purpose, 'release')
  assert.equal(runs[0].branch, 'release/v0.38.0')
  assert.equal(runs[0].releaseTaskId, task.taskId)
  assert.equal(task.versionPrRunId, runs[0].runId)
  assert.equal(listCommitsCalls(), 1)
})

test('release request: no changes since the tag, no bump commits or a taken tag start no task', async () => {
  const empty = setup({ commits: [] })
  assert.equal((await empty.manager.request(binding)).reason, 'no-changes')

  const docsOnly = setup({ commits: [commit('docs: update readme')] })
  const docsResult = await docsOnly.manager.request(binding)
  assert.equal(docsResult.ok, false)
  assert.equal(docsResult.reason, 'no-bump')
  assert.equal(docsResult.currentVersion, '0.37.0')
  assert.equal(docsOnly.repo.releaseTasks.size, 0)

  // The target is derived from the latest tag itself, so an existing tag can
  // never equal it: a newer tag only moves the baseline (a higher bump is
  // computed from it instead).
  const newer = setup({ commits: [commit('feat: x')], options: { tags: [{ name: 'v0.37.0', sha: 'a' }, { name: 'v0.38.0', sha: 'b' }] } })
  const newerResult = await newer.manager.request(binding)
  assert.equal(newerResult.ok, true)
  assert.equal(newer.repo.releaseTaskOf(newerResult.task.taskId).targetTag, 'v0.39.0')
})

test('release request: one release task per project; a second confirm is refused while the first is open', async () => {
  const { manager, repo } = setup()
  const first = await manager.request(binding)
  assert.equal(first.ok, true)
  const second = await manager.request(binding)
  assert.equal(second.ok, false)
  assert.equal(second.reason, 'in-progress')
  assert.equal(second.task.taskId, first.task.taskId)
  assert.equal(repo.releaseTasks.size, 1)
})

test('release request: a disabled workspace refuses, and no tag baseline starts from 0.0.0', async () => {
  const disabled = setup()
  const off = await disabled.manager.request({ ...binding, policy: { ...policy, release: false } })
  assert.equal(off.reason, 'disabled')

  const noTag = setup({ tags: [], commits: [commit('feat: first feature')] })
  const result = await noTag.manager.request(binding)
  assert.equal(result.ok, true)
  const task = noTag.repo.releaseTaskOf(result.task.taskId)
  assert.equal(task.currentVersion, '0.0.0')
  assert.equal(task.currentTag, undefined)
  assert.equal(task.targetVersion, '0.1.0')
  assert.equal(task.targetTag, 'v0.1.0')
})

test('restart durability: a new manager resumes the same frozen target and never recomputes it', async () => {
  const { repo, forge, manager, listCommitsCalls } = setup({
    options: { branchPrs: [] },
    commits: [commit('feat: new feature')],
  })
  const first = await manager.request(binding)
  assert.equal(first.ok, true)
  const task = repo.releaseTaskOf(first.task.taskId)
  assert.equal(task.targetVersion, '0.38.0')
  const before = listCommitsCalls()

  // The plugin restarts: a new manager over the same durable repo, with a
  // commit source that would now compute a different version.
  const restarted = createReleaseManager({
    repo, forgeFor: () => forge, log: () => {},
    listCommits: async () => ({ baseCommit: 'later', commits: [commit('feat!: breaking'), commit('feat: more')] }),
    startVersionRun: async () => ({ runId: 'run-later' }),
  })
  const resumed = restarted.current(binding)
  assert.equal(resumed.taskId, task.taskId)
  assert.equal(resumed.targetVersion, '0.38.0')
  assert.equal(resumed.targetTag, 'v0.38.0')
  const ticked = await restarted.tick(binding)
  assert.equal(ticked.length, 1)
  assert.equal(ticked[0].targetVersion, '0.38.0')
  assert.equal(ticked[0].targetTag, 'v0.38.0')
  assert.equal(repo.releaseTaskOf(task.taskId).targetVersion, '0.38.0')
  assert.equal(listCommitsCalls(), before, 'the restart does not read commits again')
})

// ---- task state machine ----

test('task flow: preparing finds the open version PR, a human merges it, verification passes, then the plugin tags and releases', async () => {
  const { repo, forge, manager, runs } = setup({
    options: {
      branchPrs: [{ number: 41, state: 'open', headRefName: 'release/v0.38.0', baseRefName: 'main', merged: false }],
      mergeShas: { 41: 'merge-41' },
      ciState: 'pass',
    },
  })
  const started = await manager.request(binding)
  const taskId = started.task.taskId
  let task = repo.releaseTaskOf(taskId)
  assert.equal(task.state, 'pr_open')
  assert.equal(task.versionPrNumber, 41)
  assert.equal(runs.length, 0, 'an existing open version PR on the branch is reused without a new Run')

  // While the PR is open, a tick changes nothing and creates no tag.
  await manager.tick(binding)
  assert.equal(forge.calls.tags.length, 0)

  // The human merges the version PR.
  forge.state.prViews.set(41, { number: 41, state: 'MERGED', merged: true, headRefName: 'release/v0.38.0', baseRefName: 'main', headRefOid: 'head-41', mergeCommitSha: 'merge-41' })
  const afterMerge = await manager.tick(binding)
  assert.equal(afterMerge.length, 1)
  task = repo.releaseTaskOf(taskId)
  assert.equal(task.state, 'released')
  assert.equal(task.mergeSha, 'merge-41')
  assert.equal(task.tagSha, 'merge-41')
  assert.equal(forge.calls.tags.length, 1)
  assert.deepEqual(forge.calls.tags[0], { name: 'v0.38.0', sha: 'merge-41' })
  assert.equal(forge.calls.releases.length, 1)
  assert.equal(forge.calls.releases[0].tag, 'v0.38.0')
  assert.equal(forge.calls.releases[0].sha, 'merge-41')
  assert.equal(task.releaseUrl, 'https://x.test/o/r/releases/v0.38.0')
})

test('task flow: the merge commit must belong to this task - a version PR merged into another base or from another head pauses the task', async () => {
  for (const [label, facts] of [
    ['another base', { headRefName: 'release/v0.38.0', baseRefName: 'develop' }],
    ['another head', { headRefName: 'release/v9.9.9', baseRefName: 'main' }],
  ]) {
    const { repo, forge, manager } = setup({
      options: { branchPrs: [{ number: 41, state: 'open', headRefName: 'release/v0.38.0', baseRefName: 'main', merged: false }], mergeShas: { 41: 'merge-41' } },
    })
    const started = await manager.request(binding)
    forge.state.prViews.set(41, { number: 41, state: 'MERGED', merged: true, headRefOid: 'h', mergeCommitSha: 'merge-41', ...facts })
    await manager.tick(binding)
    const task = repo.releaseTaskOf(started.task.taskId)
    assert.equal(task.state, 'paused', label)
    assert.match(task.error, new RegExp(label === 'another base' ? 'merged into develop' : 'merged from release/v9.9.9'))
    assert.equal(forge.calls.tags.length, 0, `${label}: no tag is created`)
  }
})

test('task flow: a pause for a wrong head/base stays paused on retry - the verification is re-proven', async () => {
  const { repo, forge, manager } = setup({
    options: { branchPrs: [{ number: 41, state: 'open', headRefName: 'release/v0.38.0', baseRefName: 'main', merged: false }], mergeShas: { 41: 'merge-41' }, ciState: 'pass' },
  })
  const started = await manager.request(binding)
  forge.state.prViews.set(41, { number: 41, state: 'MERGED', merged: true, headRefName: 'release/v0.38.0', baseRefName: 'develop', mergeCommitSha: 'merge-41' })
  await manager.tick(binding)
  let task = repo.releaseTaskOf(started.task.taskId)
  assert.equal(task.state, 'paused')
  assert.equal(task.versionPrBase, 'develop', 'the mismatching fact is recorded')
  const retried = await manager.retry(binding)
  assert.equal(retried.ok, true)
  task = repo.releaseTaskOf(started.task.taskId)
  assert.equal(task.state, 'paused', 'the wrong-base merge is refused again on retry')
  assert.match(task.error, /merged into develop/)
  assert.equal(forge.calls.tags.length, 0)
})

test('task flow: an existing target tag whose commit cannot be read pauses the task; missing PR head/base fails closed', async () => {
  const { repo, forge, manager } = setup({
    options: { branchPrs: [{ number: 41, state: 'open', headRefName: 'release/v0.38.0', baseRefName: 'main', merged: false }], mergeShas: { 41: 'merge-41' }, ciState: 'pass' },
  })
  const started = await manager.request(binding)
  forge.state.tags.push({ name: 'v0.38.0', sha: '' })
  forge.state.prViews.set(41, { number: 41, state: 'MERGED', merged: true, headRefName: 'release/v0.38.0', baseRefName: 'main', mergeCommitSha: 'merge-41' })
  await manager.tick(binding)
  const task = repo.releaseTaskOf(started.task.taskId)
  assert.equal(task.state, 'paused')
  assert.match(task.error, /cannot be read/)
  assert.equal(forge.calls.tags.length, 0)

  const noFacts = setup({
    options: { branchPrs: [{ number: 41, state: 'open', headRefName: 'release/v0.38.0', baseRefName: 'main', merged: false }], mergeShas: { 41: 'merge-41' }, ciState: 'pass' },
  })
  const started2 = await noFacts.manager.request(binding)
  // The PR merge is seen but neither the event nor a later view gives its head/base.
  noFacts.forge.state.prViews.set(41, { number: 41, state: 'MERGED', merged: true, mergeCommitSha: 'merge-41' })
  await noFacts.manager.tick(binding)
  const task2 = noFacts.repo.releaseTaskOf(started2.task.taskId)
  assert.equal(task2.state, 'paused')
  assert.match(task2.error, /head\/base could not be verified/)
  assert.equal(noFacts.forge.calls.tags.length, 0)
})

test('task flow: a mid-task tick that fires a version PR Run while one is already queued starts no duplicate', async () => {
  const { repo, manager, runs } = setup({ options: { branchPrs: [] } })
  const started = await manager.request(binding)
  const taskId = started.task.taskId
  assert.equal(runs.length, 1)
  await manager.tick(binding)
  await manager.tick(binding)
  assert.equal(runs.length, 1, 'the active version PR Run is awaited, not duplicated')
  assert.equal(repo.releaseTaskOf(taskId).versionPrAttempts, 1)
})

test('task flow: failing CI on the merge commit pauses the task without a tag; retry resumes the same frozen target', async () => {
  const { repo, forge, manager } = setup({
    options: {
      branchPrs: [{ number: 41, state: 'open', headRefName: 'release/v0.38.0', baseRefName: 'main', merged: false }],
      mergeShas: { 41: 'merge-41' },
      ciState: 'fail',
    },
  })
  const started = await manager.request(binding)
  const taskId = started.task.taskId
  forge.state.prViews.set(41, { number: 41, state: 'MERGED', merged: true, headRefName: 'release/v0.38.0', baseRefName: 'main', mergeCommitSha: 'merge-41' })
  await manager.tick(binding)
  let task = repo.releaseTaskOf(taskId)
  assert.equal(task.state, 'paused')
  assert.match(task.error, /CI failed/)
  assert.equal(forge.calls.tags.length, 0)

  // Retry re-checks the frozen target; once CI passes the tag is created.
  forge.state.ciState = 'pass'
  const retried = await manager.retry(binding)
  assert.equal(retried.ok, true)
  task = repo.releaseTaskOf(taskId)
  assert.equal(task.state, 'released')
  assert.equal(task.targetVersion, '0.38.0')
  assert.deepEqual(forge.calls.tags[0], { name: 'v0.38.0', sha: 'merge-41' })
})

test('task flow: a taken tag by another commit pauses the task - the existing tag is never moved', async () => {
  const { repo, forge, manager } = setup({
    options: {
      branchPrs: [{ number: 41, state: 'open', headRefName: 'release/v0.38.0', baseRefName: 'main', merged: false }],
      mergeShas: { 41: 'merge-41' },
      ciState: 'pass',
    },
  })
  const started = await manager.request(binding)
  const taskId = started.task.taskId
  // Someone else took v0.38.0 between the request and the merge.
  forge.state.tags.push({ name: 'v0.38.0', sha: 'other-sha' })
  forge.state.prViews.set(41, { number: 41, state: 'MERGED', merged: true, headRefName: 'release/v0.38.0', baseRefName: 'main', mergeCommitSha: 'merge-41' })
  await manager.tick(binding)
  const task = repo.releaseTaskOf(taskId)
  assert.equal(task.state, 'paused')
  assert.match(task.error, /already points at another commit/)
  assert.equal(forge.calls.tags.length, 0, 'the taken tag is not moved or recreated')
  // The other commit's tag remains intact.
  assert.equal(forge.state.tags.find(tag => tag.name === 'v0.38.0').sha, 'other-sha')
})

test('task flow: a version PR closed without merging pauses the task and a retry starts a fresh version PR Run', async () => {
  const { repo, forge, manager, runs } = setup({ options: { branchPrs: [] } })
  const started = await manager.request(binding)
  const taskId = started.task.taskId
  assert.equal(runs.length, 1, 'no version PR yet: a Worker Run is started')
  assert.equal(repo.releaseTaskOf(taskId).state, 'preparing')
  // The Worker opened the version PR.
  forge.state.branchPrs = [{ number: 41, state: 'open', headRefName: 'release/v0.38.0', baseRefName: 'main', merged: false }]
  await manager.tick(binding)
  assert.equal(repo.releaseTaskOf(taskId).state, 'pr_open')
  forge.state.prViews.set(41, { number: 41, state: 'closed', merged: false, headRefName: 'release/v0.38.0', baseRefName: 'main' })
  forge.state.branchPrs = [{ number: 41, state: 'closed', merged: false, headRefName: 'release/v0.38.0', baseRefName: 'main' }]
  await manager.tick(binding)
  let task = repo.releaseTaskOf(taskId)
  assert.equal(task.state, 'paused')
  assert.match(task.error, /closed without merging/)
  // The closed PR is gone from the branch; the retry starts a fresh Run.
  forge.state.branchPrs = []
  const retried = await manager.retry(binding)
  assert.equal(retried.ok, true)
  task = repo.releaseTaskOf(taskId)
  assert.equal(task.state, 'preparing')
  assert.equal(runs.length, 2)
  assert.equal(task.targetVersion, '0.38.0', 'the frozen target is unchanged')
})

test('task cancellation: a preparing/pr_open task or a paused verification can be cancelled; a tagged task cannot', async () => {
  const { repo, manager } = setup({
    options: { branchPrs: [{ number: 41, state: 'open', headRefName: 'release/v0.38.0', baseRefName: 'main', merged: false }] },
  })
  const started = await manager.request(binding)
  const cancelled = await manager.cancel(binding)
  assert.equal(cancelled.ok, true)
  assert.equal(repo.releaseTaskOf(started.task.taskId).state, 'cancelled')
  // A cancelled task no longer blocks a new release.
  assert.equal((await manager.request(binding)).ok, true)

  // A paused verification (CI failed, tag taken) can still be cancelled: the
  // tag was never created, so no half-done release exists.
  const pausedVerifying = setup({
    options: {
      branchPrs: [{ number: 41, state: 'open', headRefName: 'release/v0.38.0', baseRefName: 'main', merged: false }],
      mergeShas: { 41: 'merge-41' }, ciState: 'fail',
    },
  })
  const started2 = await pausedVerifying.manager.request(binding)
  pausedVerifying.forge.state.prViews.set(41, { number: 41, state: 'MERGED', merged: true, headRefName: 'release/v0.38.0', baseRefName: 'main', mergeCommitSha: 'merge-41' })
  await pausedVerifying.manager.tick(binding)
  assert.equal(pausedVerifying.repo.releaseTaskOf(started2.task.taskId).state, 'paused')
  assert.equal((await pausedVerifying.manager.cancel(binding)).ok, true)

  // Once the tag exists the release is irreversible.
  const tagged = setup({
    options: {
      branchPrs: [{ number: 41, state: 'open', headRefName: 'release/v0.38.0', baseRefName: 'main', merged: false }],
      mergeShas: { 41: 'merge-41' }, ciState: 'pass',
    },
  })
  const started3 = await tagged.manager.request(binding)
  tagged.forge.state.prViews.set(41, { number: 41, state: 'MERGED', merged: true, headRefName: 'release/v0.38.0', baseRefName: 'main', mergeCommitSha: 'merge-41' })
  await tagged.manager.tick(binding)
  assert.equal(tagged.repo.releaseTaskOf(started3.task.taskId).state, 'released')
  const refused = await tagged.manager.cancel(binding, started3.task.taskId)
  assert.equal(refused.ok, false)
  assert.equal(refused.reason, 'not-open')
})

test('task status: the open task is reported; finished tasks remain historical', async () => {
  const { repo, manager } = setup({ options: { ciState: 'pass', branchPrs: [{ number: 41, state: 'open', headRefName: 'release/v0.38.0', baseRefName: 'main', merged: false }] } })
  assert.equal(manager.status(binding), null)
  const started = await manager.request(binding)
  assert.equal(manager.status(binding).taskId, started.task.taskId)
  assert.equal(manager.status(binding).state, 'pr_open')
  assert.equal(isReleaseTaskOpen('pr_open'), true)
  assert.equal(isReleaseTaskInFlight('pr_open'), true)
  assert.equal(isReleaseTaskInFlight('paused'), false)
  assert.equal(isReleaseTaskInFlight('released'), false)
  assert.equal(manager.blockingTask(binding).taskId, started.task.taskId)
  await repo.releaseTasks.put(started.task.taskId, { ...repo.releaseTaskOf(started.task.taskId), state: 'cancelled' })
  assert.equal(manager.blockingTask(binding), null)
})

// ---- service integration ----

function fakeSubprocess(calls, { commits = 'feat: add release flow', tag = 'v0.37.0', tagSha = 'tag-sha' } = {}) {
  const result = (exitCode, text = '') => ({
    done: Promise.resolve({ exitCode }),
    collected: { stdout: { readFrom: () => ({ text }) }, stderr: { readFrom: () => ({ text: '' }) } },
  })
  return {
    spawn({ argv }) {
      calls.push(argv)
      const command = argv.join(' ')
      if (command.includes('api user')) return result(0, JSON.stringify({ login: 'bot' }))
      if (command.includes('/tags?')) return result(0, JSON.stringify([{ name: tag, commit: { sha: tagSha } }]))
      if (command.includes('release view')) return result(1)
      if (command.includes('/contents/')) return result(1)
      if (command.startsWith('git fetch')) return result(0)
      if (command.includes('rev-parse --verify refs/remotes/origin/main')) return result(0, `${'9'.repeat(40)}\n`)
      if (command.includes('rev-parse')) return result(0, `${'8'.repeat(40)}\n`)
      if (command.includes('git log')) return result(0, `${'8'.repeat(40)}\x00${commits}\x1e\n`)
      if (command.includes('git status') || command.includes('git worktree')) return result(0)
      return result(0, '')
    },
  }
}

test('service integration: confirm in IM computes and freezes the target, seeds a release task and starts a version PR Run', async () => {
  const calls = []
  const domain = memoryDomain()
  const ctx = {
    get(name) {
      if (name === 'subprocess') return fakeSubprocess(calls)
      return undefined
    },
    on: () => () => {},
    logger: { info() {} },
    storageDomain: { open: async () => domain },
    workspaceRegistry: { create: async () => ({ id: 'w1' }) },
    agents: { get: () => undefined, list: () => [] },
    workingDirectory: { get: () => undefined, set: async () => {} },
    sessionController: { create: async () => ({ sessionId: 'main-1' }), resolveAgent: async () => ({ agent: {} }) },
    agentPresets: { list: async () => [], mount: async () => {} },
  }
  const config = { pollIntervalMs: 0, readinessPollMs: 0, workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github' }] }
  const service = await createService({ ctx, config, log: () => {}, adapters: new Map() })
  await service.syncBindings()
  const binding = service.repo.bindingOf('w1')
  assert.equal(binding.policy.release, undefined, 'release defaults to on when not configured')
  assert.equal('releaseWindowMs' in binding.policy, false, 'the release window setting is gone')

  const result = await service.releases.request(binding)
  assert.equal(result.ok, true)
  const task = service.repo.releaseTaskOf(result.task.taskId)
  assert.equal(task.currentTag, 'v0.37.0')
  assert.equal(task.targetVersion, '0.38.0')
  assert.equal(task.targetTag, 'v0.38.0')
  assert.equal(task.versionPrBranch, 'release/v0.38.0')
  assert.equal(task.state, 'preparing')
  const releaseRuns = service.repo.runsOfWorkspace('w1').filter(run => run.releaseTaskId === task.taskId)
  assert.equal(releaseRuns.length, 1)
  assert.equal(releaseRuns[0].purpose, 'release')
  assert.equal(releaseRuns[0].branch, 'release/v0.38.0')
  assert.equal(releaseRuns[0].status, 'queued')
  assert.equal(task.versionPrRunId, releaseRuns[0].runId)
  assert.equal(calls.some(argv => argv.join(' ').includes('git log')), true, 'the base commit range was read')
})

test('service integration: an obsolete releaseWindowMs setting is dropped by the admin draft normalizer', async () => {
  const { normalizeDraft } = await import('../lib/admin.js')
  const result = normalizeDraft(
    { workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', releaseWindowMs: 600000 }] },
    { workspaces: [] },
    { directoryExists: () => true },
  )
  assert.equal('releaseWindowMs' in result.workspaces[0], false, 'an obsolete releaseWindowMs is dropped')
})
