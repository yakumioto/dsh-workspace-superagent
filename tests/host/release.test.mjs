import test from 'node:test'
import assert from 'node:assert/strict'
import { createRepo } from '../../src/host/store/repo.ts'
import { createService } from '../../src/host/core/service.ts'
import {
  parseVersion, normalizeVersion, formatTag, compareVersions, isValidVersion, releaseNotes,
  bumpVersion, latestTaggedVersion, latestVersionTag, releaseBranchFor, isReleaseVersionBranch,
  targetVersionFromReleaseBranch, parseConventionalCommit, bumpFromCommit, bumpFromCommits,
  createReleaseManager, isReleaseTaskInFlight, isReleaseTaskOpen, NO_TAG_BASELINE,
  extractReleaseNotes, RELEASE_NOTES_START_MARKER, RELEASE_NOTES_END_MARKER,
} from '../../src/host/release/release.ts'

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
  return { name: 'test', table, async close() {} }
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
    repo, forgeFor: () => forge, listCommits, log: () => {}, now: options.now ?? (() => Date.now()),
    ...(options.listMergeCommits !== undefined ? { listMergeCommits: options.listMergeCommits } : {}),
    startVersionRun: async (bindingArg, task, runOptions = {}) => {
      const run = { runId: `run-release-${runs.length + 1}`, workspaceId: bindingArg.workspaceId, ticketId: `release:${task.taskId}`, releaseTaskId: task.taskId, purpose: 'release', branch: task.versionPrBranch, status: 'queued', startedAt: 't', ...(runOptions.repair ? { repair: true } : {}) }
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

test('release notes block: the first complete start/end marker pair is extracted; missing, unclosed or blank blocks are null', () => {
  const body = `Version bump details.\n\n${RELEASE_NOTES_START_MARKER}\n\n## v0.38.0\n\n- Add feature (#12)\n\n${RELEASE_NOTES_END_MARKER}\n\ntrailing text`
  assert.equal(extractReleaseNotes(body), '## v0.38.0\n\n- Add feature (#12)')
  assert.equal(extractReleaseNotes('no markers at all'), null)
  assert.equal(extractReleaseNotes(`${RELEASE_NOTES_START_MARKER}\nunclosed`), null)
  assert.equal(extractReleaseNotes(`${RELEASE_NOTES_START_MARKER}\n\n ${RELEASE_NOTES_END_MARKER}`), null)
  assert.equal(extractReleaseNotes(''), null)
  assert.equal(extractReleaseNotes(undefined), null)
  // Only the first block counts, and an end marker before the start is ignored.
  const twice = `${RELEASE_NOTES_START_MARKER}\nfirst\n${RELEASE_NOTES_END_MARKER}\n${RELEASE_NOTES_START_MARKER}\nsecond\n${RELEASE_NOTES_END_MARKER}`
  assert.equal(extractReleaseNotes(twice), 'first')
  assert.equal(extractReleaseNotes(`${RELEASE_NOTES_END_MARKER} pre ${RELEASE_NOTES_START_MARKER}\nkept\n${RELEASE_NOTES_END_MARKER}`), 'kept')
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

test('release lock: two workspaces bound to the same repository share one in-progress release task', async () => {
  const { manager, repo } = setup()
  const other = { ...binding, workspaceId: 'w2', workspacePath: '/tmp/w2' }
  const first = await manager.request(binding)
  assert.equal(first.ok, true)
  const second = await manager.request(other)
  assert.equal(second.ok, false)
  assert.equal(second.reason, 'in-progress')
  assert.equal(second.task.taskId, first.task.taskId)
  // A different repository is independent.
  const otherRepo = { ...other, project: { ...binding.project, repository: 'o/other' } }
  assert.equal((await manager.request(otherRepo)).ok, true)
  // A workspace cannot retry or cancel a task it does not own.
  assert.equal((await manager.retry(other, first.task.taskId)).reason, 'not-found')
  assert.equal((await manager.cancel(other, first.task.taskId)).reason, 'not-found')
  assert.equal(repo.releaseTasks.size, 2)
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
  const resumed = restarted.displayedTask(binding)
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

/**
 * Simulate the release Worker Run opening the version PR through the plugin
 * tool: the PR ticket is attributed to the Run's CreatePR CallIntent (the
 * ownership evidence) and the branch lists the PR.
 */
async function workerOpensVersionPr({ repo, forge }, taskId, { number = 41, branch = 'release/v0.38.0' } = {}) {
  const task = repo.releaseTaskOf(taskId)
  const runId = task.versionPrRunId
  await repo.calls.put(`pr:${runId}:${number}`, {
    callId: `pr:${runId}:${number}`, workspaceId: 'w1', runId, toolName: 'superagent_create_pr',
    argumentsDigest: 'd', status: 'confirmed',
    expectedExternal: { repository: 'o/r', branch, base: 'main', headSha: 'head-41' },
    receipt: { prNumber: number, url: `u${number}`, headSha: 'head-41', repository: 'o/r' },
    createdAt: 't',
  })
  const ticketId = `w1|o/r|pr|${number}`
  await repo.tickets.put(ticketId, {
    ticketId, workspaceId: 'w1', objectType: 'pr', number, repository: 'o/r', state: 'tracking',
    externalState: 'open', labels: [], links: [], source: { kind: 'run', runId }, branch, createdAt: 't', updatedAt: 't',
  })
  forge.state.branchPrs.push({ number, state: 'open', headRefName: branch, baseRefName: 'main', headRefOid: 'head-41', merged: false })
}

async function mergeVersionPr(forge, { number = 41, headRefName = 'release/v0.38.0', baseRefName = 'main', mergeCommitSha = 'merge-41', ...extra } = {}) {
  forge.state.prViews.set(number, { number, state: 'MERGED', merged: true, headRefName, baseRefName, headRefOid: 'head-41', mergeCommitSha, ...extra })
}

test('task flow: the Worker opens the version PR, a human merges it, verification passes, then the plugin tags and releases', async () => {
  const h = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'pass' } })
  const { repo, forge, manager, runs } = h
  const started = await manager.request(binding)
  const taskId = started.task.taskId
  let task = repo.releaseTaskOf(taskId)
  assert.equal(task.state, 'preparing')
  assert.equal(runs.length, 1, 'a version PR Worker Run is started')

  // The Worker opens the version PR through the plugin tool (ownership evidence).
  await workerOpensVersionPr(h, taskId)
  await manager.tick(binding)
  task = repo.releaseTaskOf(taskId)
  assert.equal(task.state, 'pr_open')
  assert.equal(task.versionPrNumber, 41)

  // While the PR is open, a tick changes nothing and creates no tag.
  await manager.tick(binding)
  assert.equal(forge.calls.tags.length, 0)

  // The human merges the version PR.
  await mergeVersionPr(forge)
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

test('release notes: a block in the merged version PR description becomes the Release notes', async () => {
  const h = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'pass' } })
  const { repo, forge, manager } = h
  const started = await manager.request(binding)
  const taskId = started.task.taskId
  await workerOpensVersionPr(h, taskId)
  await manager.tick(binding)

  const block = '## v0.38.0\n\n### 新增功能\n\n- 新增发布说明块 (#182)\n\nFull Changelog: https://github.com/o/r/compare/v0.37.0...v0.38.0'
  // The description is read when the PR is merged, including an edit made
  // after the PR was opened.
  await mergeVersionPr(forge, { body: `Bump to 0.38.0.\n\n${RELEASE_NOTES_START_MARKER}\n${block}\n${RELEASE_NOTES_END_MARKER}\n` })
  await manager.tick(binding)
  const task = repo.releaseTaskOf(taskId)
  assert.equal(task.state, 'released')
  assert.equal(task.notes, block)
  assert.equal(task.notesSource, 'pr')
  assert.ok(task.generatedNotes, 'the generated fallback stays recorded')
  assert.equal(forge.calls.releases[0].notes, block)
})

test('release notes: a missing or blank block falls back to the generated notes without blocking the release', async () => {
  for (const body of ['No notes here', `${RELEASE_NOTES_START_MARKER}\n  \n${RELEASE_NOTES_END_MARKER}`, `${RELEASE_NOTES_START_MARKER}\nunclosed`]) {
    const logs = []
    const repo = createRepo(memoryDomain())
    const forge = fakeForge({ tags: [{ name: 'v0.37.0', sha: 'tag-sha' }], mergeShas: { 41: 'merge-41' }, ciState: 'pass' })
    const manager = createReleaseManager({
      repo, forgeFor: () => forge, log: line => logs.push(line), now: () => Date.now(),
      listCommits: async () => ({ baseCommit: 'base-tip', commits: [commit('feat: add feature')] }),
      startVersionRun: async (bindingArg, task) => {
        const run = { runId: 'run-release-1', workspaceId: bindingArg.workspaceId, ticketId: `release:${task.taskId}`, releaseTaskId: task.taskId, purpose: 'release', branch: task.versionPrBranch, status: 'queued', startedAt: 't' }
        await repo.runs.put(run.runId, run)
        return run
      },
    })
    const h = { repo, forge }
    const started = await manager.request(binding)
    const taskId = started.task.taskId
    const generated = repo.releaseTaskOf(taskId).notes
    await workerOpensVersionPr(h, taskId)
    await manager.tick(binding)
    await mergeVersionPr(forge, { body })
    await manager.tick(binding)
    const task = repo.releaseTaskOf(taskId)
    assert.equal(task.state, 'released', 'the release is not blocked')
    assert.equal(task.notes, generated, 'the generated notes are used')
    assert.equal(task.notesSource, 'commits')
    assert.equal(task.notesFallback, true)
    assert.equal(forge.calls.releases[0].notes, generated)
    assert.ok(logs.some(line => /no release-notes block/.test(line)), 'the fallback is logged')
  }
})

test('release notes: retry and restart re-read the version PR description and keep the block', async () => {
  const h = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'fail' } })
  const { repo, forge, manager } = h
  const block = '## v0.38.0\n\n- 发布说明块 (#182)'
  const started = await manager.request(binding)
  const taskId = started.task.taskId
  await workerOpensVersionPr(h, taskId)
  await manager.tick(binding)
  await mergeVersionPr(forge, { body: `${RELEASE_NOTES_START_MARKER}\n${block}\n${RELEASE_NOTES_END_MARKER}` })
  await manager.tick(binding)
  assert.equal(repo.releaseTaskOf(taskId).state, 'paused')
  assert.equal(repo.releaseTaskOf(taskId).notes, block)

  // A restart resumes the paused task with the same block.
  const restarted = createReleaseManager({
    repo, forgeFor: () => forge, log: () => {}, now: () => Date.now(),
    listCommits: async () => ({ baseCommit: 'other', commits: [commit('feat!: would be a major')] }),
  })
  forge.state.ciState = 'pass'
  const retried = await restarted.retry(binding, taskId)
  assert.equal(retried.ok, true)
  const task = repo.releaseTaskOf(taskId)
  assert.equal(task.state, 'released')
  assert.equal(task.notes, block)
  assert.equal(forge.calls.releases[0].notes, block)
})

test('release notes: recovering a previous task re-reads the PR description instead of copying stale notes', async () => {
  const h = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'fail' } })
  const { repo, forge, manager } = h
  const started = await manager.request(binding)
  await workerOpensVersionPr(h, started.task.taskId)
  await manager.tick(binding)
  await mergeVersionPr(forge, { body: `${RELEASE_NOTES_START_MARKER}\nold block\n${RELEASE_NOTES_END_MARKER}` })
  await manager.tick(binding)
  assert.equal((await manager.cancel(binding, started.task.taskId)).ok, true)

  // The PR description was edited to a new block before the new confirmation.
  forge.state.prViews.set(41, { ...forge.state.prViews.get(41), body: `${RELEASE_NOTES_START_MARKER}\n## v0.38.0\n\n- edited block (#182)\n${RELEASE_NOTES_END_MARKER}` })
  forge.state.ciState = 'pass'
  const second = await manager.request(binding)
  assert.equal(second.ok, true)
  const task = repo.releaseTaskOf(second.task.taskId)
  assert.equal(task.recoveredFromTaskId, started.task.taskId)
  assert.equal(task.state, 'released')
  assert.equal(task.notes, '## v0.38.0\n\n- edited block (#182)')
  assert.equal(forge.calls.releases[0].notes, '## v0.38.0\n\n- edited block (#182)')
})

test('task flow: a version PR on the release branch that this task cannot prove it created is never adopted', async () => {
  const { repo, forge, manager, runs } = setup({ options: { ciState: 'pass' } })
  const started = await manager.request(binding)
  const taskId = started.task.taskId
  // A leftover open PR on the branch from an earlier, cancelled release: no
  // CreatePR CallIntent of this task's Run and no attributed PR ticket.
  forge.state.branchPrs.push({ number: 41, state: 'open', headRefName: 'release/v0.38.0', baseRefName: 'main', merged: false })
  await manager.tick(binding)
  const task = repo.releaseTaskOf(taskId)
  assert.equal(task.state, 'paused')
  assert.match(task.error, /not proven to belong to this release task/)
  assert.equal(runs.length, 1)
  assert.equal(forge.calls.tags.length, 0)
})

test('task flow: the merge commit must belong to this task - a version PR merged into another base or from another head pauses the task', async () => {
  for (const [label, facts] of [
    ['another base', { headRefName: 'release/v0.38.0', baseRefName: 'develop' }],
    ['another head', { headRefName: 'release/v9.9.9', baseRefName: 'main' }],
  ]) {
    const h = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'pass' } })
    const { repo, forge, manager } = h
    const started = await manager.request(binding)
    await workerOpensVersionPr(h, started.task.taskId)
    await manager.tick(binding)
    assert.equal(repo.releaseTaskOf(started.task.taskId).state, 'pr_open')
    await mergeVersionPr(forge, { ...facts })
    await manager.tick(binding)
    const task = repo.releaseTaskOf(started.task.taskId)
    assert.equal(task.state, 'paused', label)
    assert.match(task.error, new RegExp(label === 'another base' ? 'merged into develop' : 'merged from release/v9.9.9'))
    assert.equal(forge.calls.tags.length, 0, `${label}: no tag is created`)
  }
})

test('task flow: a pause for a wrong head/base stays paused on retry - the verification is re-proven', async () => {
  const h = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'pass' } })
  const { repo, forge, manager } = h
  const started = await manager.request(binding)
  await workerOpensVersionPr(h, started.task.taskId)
  await manager.tick(binding)
  await mergeVersionPr(forge, { baseRefName: 'develop' })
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

test('task flow: an existing target tag whose commit cannot be read pauses; missing PR head/base fails closed', async () => {
  const h = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'pass' } })
  const { repo, forge, manager } = h
  const started = await manager.request(binding)
  await workerOpensVersionPr(h, started.task.taskId)
  await manager.tick(binding)
  forge.state.tags.push({ name: 'v0.38.0', sha: '' })
  await mergeVersionPr(forge)
  await manager.tick(binding)
  const task = repo.releaseTaskOf(started.task.taskId)
  assert.equal(task.state, 'paused')
  assert.match(task.error, /cannot be read/)
  assert.equal(forge.calls.tags.length, 0)

  const noFacts = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'pass' } })
  const started2 = await noFacts.manager.request(binding)
  // A platform whose PR list carries no head/base names: ownership is proven
  // through the Run's CreatePR CallIntent, but the merge cannot be verified.
  await workerOpensVersionPr(noFacts, started2.task.taskId)
  noFacts.forge.state.branchPrs = [{ number: 41, state: 'open', headRefName: 'release/v0.38.0', headRefOid: 'head-41', merged: false }]
  await noFacts.manager.tick(binding)
  noFacts.forge.state.prViews.set(41, { number: 41, state: 'MERGED', merged: true, mergeCommitSha: 'merge-41', headRefOid: 'head-41' })
  await noFacts.manager.tick(binding)
  const task2 = noFacts.repo.releaseTaskOf(started2.task.taskId)
  assert.equal(task2.state, 'paused')
  assert.match(task2.error, /head\/base could not be verified/)
  assert.equal(noFacts.forge.calls.tags.length, 0)
})

test('task flow: a mid-task tick that fires a version PR Run while one is already queued starts no duplicate', async () => {
  const { repo, manager, runs } = setup()
  const started = await manager.request(binding)
  const taskId = started.task.taskId
  assert.equal(runs.length, 1)
  await manager.tick(binding)
  await manager.tick(binding)
  assert.equal(runs.length, 1, 'the active version PR Run is awaited, not duplicated')
  assert.equal(repo.releaseTaskOf(taskId).versionPrAttempts, 1)
})

test('task flow: failing CI on the merge commit pauses the task without a tag; retry resumes the same frozen target', async () => {
  const h = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'fail' } })
  const { repo, forge, manager } = h
  const started = await manager.request(binding)
  const taskId = started.task.taskId
  await workerOpensVersionPr(h, taskId)
  await manager.tick(binding)
  await mergeVersionPr(forge)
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

test('task flow: pending CI waits; no CI result pauses instead of being inferred as a pass after a timeout', async () => {
  let nowMs = 1_000_000
  const h = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'pending', now: () => nowMs } })
  const { repo, forge, manager } = h
  const started = await manager.request(binding)
  const taskId = started.task.taskId
  await workerOpensVersionPr(h, taskId)
  await manager.tick(binding)
  await mergeVersionPr(forge)
  await manager.tick(binding)
  assert.equal(repo.releaseTaskOf(taskId).state, 'verifying', 'pending CI waits, no tag yet')
  assert.equal(forge.calls.tags.length, 0)

  // No CI result: never treated as a pass, no matter how long the task waits.
  forge.state.ciState = 'none'
  await manager.tick(binding)
  nowMs += 61_000
  await manager.tick(binding)
  let task = repo.releaseTaskOf(taskId)
  assert.equal(task.state, 'paused')
  assert.match(task.error, /no CI result exists/)
  assert.equal(forge.calls.tags.length, 0)

  // Only an explicit pass allows the tag.
  forge.state.ciState = 'pass'
  const retried = await manager.retry(binding)
  assert.equal(retried.ok, true)
  task = repo.releaseTaskOf(taskId)
  assert.equal(task.state, 'released')
  assert.equal(forge.calls.tags.length, 1)
})

test('task flow: a taken tag by another commit pauses the task - the existing tag is never moved', async () => {
  const h = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'pass' } })
  const { repo, forge, manager } = h
  const started = await manager.request(binding)
  const taskId = started.task.taskId
  await workerOpensVersionPr(h, taskId)
  await manager.tick(binding)
  // Someone else took v0.38.0 between the request and the merge.
  forge.state.tags.push({ name: 'v0.38.0', sha: 'other-sha' })
  await mergeVersionPr(forge)
  await manager.tick(binding)
  const task = repo.releaseTaskOf(taskId)
  assert.equal(task.state, 'paused')
  assert.match(task.error, /already points at another commit/)
  assert.equal(forge.calls.tags.length, 0, 'the taken tag is not moved or recreated')
  assert.equal(forge.state.tags.find(tag => tag.name === 'v0.38.0').sha, 'other-sha')
})

test('task flow: a version PR closed without merging pauses the task and a retry starts a fresh version PR Run', async () => {
  const h = setup()
  const { repo, forge, manager, runs } = h
  const started = await manager.request(binding)
  const taskId = started.task.taskId
  assert.equal(runs.length, 1, 'no version PR yet: a Worker Run is started')
  assert.equal(repo.releaseTaskOf(taskId).state, 'preparing')
  await workerOpensVersionPr(h, taskId)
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

test('task cancellation: an untagged task may be cancelled at any stage; a task that created its tag cannot', async () => {
  const h = setup()
  const { repo, manager } = h
  const started = await manager.request(binding)
  const cancelled = await manager.cancel(binding)
  assert.equal(cancelled.ok, true)
  assert.equal(repo.releaseTaskOf(started.task.taskId).state, 'cancelled')
  // A cancelled task no longer blocks a new release.
  assert.equal((await manager.request(binding)).ok, true)

  // A merged version PR whose verification is stuck (CI pending/failing) may
  // be ended by a human: no tag exists and the project lock is released.
  const merged = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'pending' } })
  const started2 = await merged.manager.request(binding)
  await workerOpensVersionPr(merged, started2.task.taskId)
  await merged.manager.tick(binding)
  await mergeVersionPr(merged.forge)
  await merged.manager.tick(binding)
  assert.equal(merged.repo.releaseTaskOf(started2.task.taskId).state, 'verifying')
  const ended = await merged.manager.cancel(binding)
  assert.equal(ended.ok, true, 'a verifying task without a tag may be ended safely')
  assert.equal(merged.repo.releaseTaskOf(started2.task.taskId).state, 'cancelled')
  assert.equal(merged.forge.calls.tags.length, 0)
  assert.equal((await merged.manager.request(binding)).ok, true, 'the project lock is released')

  // A task that created its tag cannot be cancelled.
  const released = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'pass' } })
  const started3 = await released.manager.request(binding)
  await workerOpensVersionPr(released, started3.task.taskId)
  await released.manager.tick(binding)
  await mergeVersionPr(released.forge)
  await released.manager.tick(binding)
  const tooLate = await released.manager.cancel(binding, started3.task.taskId)
  assert.equal(tooLate.ok, false)
  assert.equal(tooLate.reason, 'not-open', 'a released task is already finished')

  // A task that created its tag but whose Release failed is too late to cancel.
  const tagged = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'pass' } })
  const started4 = await tagged.manager.request(binding)
  await workerOpensVersionPr(tagged, started4.task.taskId)
  await tagged.manager.tick(binding)
  await mergeVersionPr(tagged.forge)
  tagged.forge.createRelease = async () => { throw new Error('release API down') }
  await tagged.manager.tick(binding)
  assert.equal(tagged.repo.releaseTaskOf(started4.task.taskId).state, 'tagged')
  const taggedCancel = await tagged.manager.cancel(binding, started4.task.taskId)
  assert.equal(taggedCancel.ok, false)
  assert.equal(taggedCancel.reason, 'too-late', 'a task whose tag exists cannot be cancelled')
})

test('task status: the open task is reported; finished tasks remain historical', async () => {
  const h = setup({ options: { ciState: 'pass' } })
  const { repo, manager } = h
  assert.equal(manager.status(binding), null)
  const started = await manager.request(binding)
  assert.equal(manager.status(binding).taskId, started.task.taskId)
  assert.equal(manager.status(binding).state, 'preparing')
  await workerOpensVersionPr(h, started.task.taskId)
  await manager.tick(binding)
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

function fakeSubprocess(calls, { commits = 'feat: add release flow', tag = 'v0.37.0', tagSha = 'tag-sha', branchPrs = [], prViews = {} } = {}) {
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
      if (command.startsWith('gh pr list')) return result(0, JSON.stringify(branchPrs))
      if (command.startsWith('gh pr view')) {
        const number = Number(command.match(/gh pr view (\d+)/)?.[1])
        const view = prViews[number]
        return result(view ? 0 : 1, view ? JSON.stringify(view) : '')
      }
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
  const { normalizeDraft } = await import('../../src/host/admin.ts')
  const result = normalizeDraft(
    { workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', releaseWindowMs: 600000 }] },
    { workspaces: [] },
    { directoryExists: () => true },
  )
  assert.equal('releaseWindowMs' in result.workspaces[0], false, 'an obsolete releaseWindowMs is dropped')
})

// ---- issue #177 review regression tests ----

test('regression 4a: an existing target tag on the merge commit still requires passing CI before the Release', async () => {
  const h = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'fail' } })
  const { repo, forge, manager } = h
  const started = await manager.request(binding)
  await workerOpensVersionPr(h, started.task.taskId)
  await manager.tick(binding)
  await mergeVersionPr(forge)
  forge.state.tags.push({ name: 'v0.38.0', sha: 'merge-41' })
  await manager.tick(binding)
  const task = repo.releaseTaskOf(started.task.taskId)
  assert.equal(task.state, 'paused', 'a pre-existing tag does not bypass the CI gate')
  assert.match(task.error, /CI failed/)
  assert.equal(forge.calls.tags.length, 0, 'the existing tag is never recreated or moved')
  assert.equal(forge.calls.releases.length, 0, 'no Release for a commit whose CI failed')
})

test('regression 4b: a Release retry re-checks the remote tag; a moved or missing tag pauses and never recreates it', async () => {
  for (const mode of ['moved', 'missing']) {
    const h = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'pass' } })
    const { repo, forge, manager } = h
    const started = await manager.request(binding)
    const taskId = started.task.taskId
    await workerOpensVersionPr(h, taskId)
    await manager.tick(binding)
    await mergeVersionPr(forge)
    const original = forge.createRelease
    forge.createRelease = async () => { throw new Error('release API down') }
    await manager.tick(binding)
    let task = repo.releaseTaskOf(taskId)
    assert.equal(task.state, 'tagged', 'the tag exists, the Release creation failed')
    forge.createRelease = original
    if (mode === 'moved') forge.state.tags = forge.state.tags.map(tag => tag.name === 'v0.38.0' ? { ...tag, sha: 'moved-sha' } : tag)
    if (mode === 'missing') forge.state.tags = forge.state.tags.filter(tag => tag.name !== 'v0.38.0')
    await manager.retry(binding, taskId)
    task = repo.releaseTaskOf(taskId)
    assert.equal(task.state, 'paused', mode)
    assert.match(task.error, mode === 'moved' ? /points at another commit/ : /no longer exists/)
    assert.equal(forge.calls.tags.length, 1, `${mode}: the tag is not recreated or moved`)
    assert.equal(forge.calls.releases.length, 0, `${mode}: no Release is created`)
  }
})

test('regression 8: a workspace with release: false cannot retry a paused task into a tag', async () => {
  const h = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'fail' } })
  const { repo, forge, manager } = h
  const started = await manager.request(binding)
  const taskId = started.task.taskId
  await workerOpensVersionPr(h, taskId)
  await manager.tick(binding)
  await mergeVersionPr(forge)
  await manager.tick(binding)
  assert.equal(repo.releaseTaskOf(taskId).state, 'paused')
  forge.state.ciState = 'pass'
  const off = { ...binding, policy: { ...policy, release: false } }
  const retried = await manager.retry(off, taskId)
  assert.equal(retried.ok, false)
  assert.equal(retried.reason, 'disabled')
  assert.equal(repo.releaseTaskOf(taskId).state, 'paused')
  assert.equal(forge.calls.tags.length, 0, 'retry respects the release switch')
})


test('regression 1: a same-name branch PR without a CreatePR receipt is never adopted as the version PR', async () => {
  const h = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'pass' } })
  const { repo, forge, manager } = h
  const started = await manager.request(binding)
  // No superagent_create_pr CallIntent: someone else's PR on the same branch.
  forge.state.branchPrs.push({ number: 41, state: 'open', headRefName: 'release/v0.38.0', baseRefName: 'main', merged: false })
  await manager.tick(binding)
  let task = repo.releaseTaskOf(started.task.taskId)
  assert.equal(task.state, 'paused')
  assert.match(task.error, /not proven to belong to this release task/)
  // Even if that PR is merged, no tag or Release is created.
  await mergeVersionPr(forge)
  await manager.tick(binding)
  task = repo.releaseTaskOf(started.task.taskId)
  assert.equal(task.state, 'paused')
  assert.equal(forge.calls.tags.length, 0)
})

test('regression 5: concurrent confirms from two workspaces on the same project create one task and one Worker', async () => {
  const h = setup({ options: { ciState: 'pass' } })
  const { repo, manager, runs } = h
  const other = { ...binding, workspaceId: 'w2', workspacePath: '/tmp/w2' }
  const [a, b] = await Promise.all([manager.request(binding), manager.request(other)])
  const ok = [a, b].filter(result => result.ok)
  assert.equal(ok.length, 1, 'only one confirm wins')
  assert.equal([a, b].filter(result => result.reason === 'in-progress').length, 1)
  assert.equal(repo.releaseTasks.size, 1)
  assert.equal(runs.length, 1, 'one version PR Worker Run')

  // A different forge/host with the same repository name is a different project.
  const otherHost = { ...other, workspaceId: 'w3', project: { ...binding.project, host: 'git.example.com' } }
  assert.equal((await manager.request(otherHost)).ok, true)
  assert.equal(repo.releaseTasks.size, 2)
})

test('regression 9: business commits merged after the confirmed base pause the release instead of publishing under the frozen version', async () => {
  let mergeCommits = []
  const h = setup({
    options: {
      mergeShas: { 41: 'merge-41' }, ciState: 'pass',
      listMergeCommits: async () => ({ ok: true, commits: mergeCommits }),
    },
  })
  const { repo, forge, manager } = h
  const started = await manager.request(binding)
  const taskId = started.task.taskId
  await workerOpensVersionPr(h, taskId)
  await manager.tick(binding)
  await mergeVersionPr(forge)
  // Only the version bump commit is in the merged range: release proceeds.
  mergeCommits = []
  await manager.tick(binding)
  assert.equal(repo.releaseTaskOf(taskId).state, 'released')

  // Main received a breaking change after the confirm: the merged range now
  // contains business commits the frozen target did not account for.
  mergeCommits = [commit('feat!: breaking change', 'm2')]
  const h2 = setup({
    options: {
      mergeShas: { 41: 'merge-41' }, ciState: 'pass',
      listMergeCommits: async () => ({ ok: true, commits: mergeCommits }),
    },
  })
  const started2 = await h2.manager.request(binding)
  await workerOpensVersionPr(h2, started2.task.taskId)
  await h2.manager.tick(binding)
  await mergeVersionPr(h2.forge)
  await h2.manager.tick(binding)
  const task = h2.repo.releaseTaskOf(started2.task.taskId)
  assert.equal(task.state, 'paused')
  assert.match(task.error, /base branch advanced after the confirmed base/)
  assert.equal(h2.forge.calls.tags.length, 0, 'the frozen target is not silently published')
})

test('regression 7: cancelling a release task cancels its queued Worker Run and any running Worker', async () => {
  const h = setup({ options: { ciState: 'pass' } })
  const { repo, forge, runs } = h
  const cancelledRuns = []
  const managerWithCancel = createReleaseManager({
    repo, forgeFor: () => forge, listCommits: async () => ({ baseCommit: 'b', commits: [commit('feat: x')] }),
    startVersionRun: async (bindingArg, task, runOptions = {}) => {
      const run = { runId: `run-release-${runs.length + 1}`, workspaceId: bindingArg.workspaceId, ticketId: `release:${task.taskId}`, releaseTaskId: task.taskId, purpose: 'release', branch: task.versionPrBranch, status: 'queued', startedAt: 't', ...(runOptions.repair ? { repair: true } : {}) }
      runs.push(run)
      await repo.runs.put(run.runId, run)
      return run
    },
    cancelVersionRuns: async task => { cancelledRuns.push(task.taskId) },
  })
  const started = await managerWithCancel.request(binding)
  const result = await managerWithCancel.cancel(binding, started.task.taskId)
  assert.equal(result.ok, true)
  assert.deepEqual(cancelledRuns, [started.task.taskId], 'the service is asked to end the version PR Worker Run')
})

test('regression 7b: scheduled version runs stop when the release task is cancelled through the service', async () => {
  // The runner/release callbacks are wired by the service; verify the manager
  // gives up starting a Worker for an already-cancelled task.
  const h = setup({ options: { ciState: 'pass' } })
  const { repo, forge } = h
  let started = 0
  const manager = createReleaseManager({
    repo, forgeFor: () => forge, log: () => {},
    listCommits: async () => ({ baseCommit: 'b', commits: [commit('feat: x')] }),
    startVersionRun: async (bindingArg, task) => {
      started += 1
      const run = { runId: `run-release-${started}`, workspaceId: bindingArg.workspaceId, ticketId: `release:${task.taskId}`, releaseTaskId: task.taskId, purpose: 'release', branch: task.versionPrBranch, status: 'queued', startedAt: 't' }
      await repo.runs.put(run.runId, run)
      return run
    },
  })
  const result = await manager.request(binding)
  const task = repo.releaseTaskOf(result.task.taskId)
  await repo.releaseTasks.put(task.taskId, { ...task, state: 'cancelled' })
  // A tick over a cancelled task never advances it or starts another Worker.
  await manager.tick(binding)
  assert.equal(started, 1)
})

test('service integration: cancelling a release task cancels its queued version PR Run and the pump skips it', async () => {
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
  const executed = []
  // Hold the Worker Run so it stays queued until the cancel.
  service.runner.execute = async runId => { executed.push(runId); return new Promise(() => {}) }

  const result = await service.releases.request(binding)
  const task = service.repo.releaseTaskOf(result.task.taskId)
  const run = service.repo.runsOfWorkspace('w1').find(item => item.releaseTaskId === task.taskId)
  assert.ok(run)
  const cancelled = await service.releases.cancel(binding, task.taskId)
  assert.equal(cancelled.ok, true)
  // The queued Run is ended (or was already started and later refused by the runner).
  const ended = service.repo.runOf(run.runId)
  assert.equal(ended.status, 'cancelled', 'the queued Worker Run does not run after cancellation')
  // A pump pass never starts a Worker Run for a cancelled task.
  const queuedAgain = { ...run, runId: 'run-later', status: 'queued', endedAt: undefined }
  await service.repo.runs.put('run-later', queuedAgain)
  const before = executed.length
  service.pump('w1')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(service.repo.runOf('run-later').status, 'cancelled')
  assert.equal(executed.length, before, 'the pump skips the cancelled release Run')
})

test('regression 6: a tag-conflict pause is retryable but stays paused; cancel ends it, keeps the error and the existing tag, and releases the lock', async () => {
  const h = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'pass' } })
  const { repo, forge, manager } = h
  const started = await manager.request(binding)
  const taskId = started.task.taskId
  await workerOpensVersionPr(h, taskId)
  await manager.tick(binding)
  forge.state.tags.push({ name: 'v0.38.0', sha: 'other-sha' })
  await mergeVersionPr(forge)
  await manager.tick(binding)
  let task = repo.releaseTaskOf(taskId)
  assert.equal(task.state, 'paused')
  assert.match(task.error, /points at another commit/)

  // A retry still conflicts: the task stays paused and holds the project lock.
  const retried = await manager.retry(binding, taskId)
  assert.equal(retried.ok, true)
  task = repo.releaseTaskOf(taskId)
  assert.equal(task.state, 'paused')
  assert.equal((await manager.request(binding)).reason, 'in-progress')

  // A human ends the unrecoverable task: error kept, tag untouched, lock released.
  const cancelled = await manager.cancel(binding, taskId)
  assert.equal(cancelled.ok, true)
  task = repo.releaseTaskOf(taskId)
  assert.equal(task.state, 'cancelled')
  assert.match(task.error, /points at another commit/, 'the error record is kept')
  assert.equal(forge.state.tags.find(tag => tag.name === 'v0.38.0').sha, 'other-sha')
  assert.equal(forge.calls.tags.length, 0, 'the existing tag is never moved or recreated')
  const next = await manager.request(binding)
  assert.equal(next.ok, true, 'the project lock is released')
})

test('regression 2: a failed or incomplete CI read on the merge commit never tags', async () => {
  const h = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'unknown' } })
  const { repo, forge, manager } = h
  const started = await manager.request(binding)
  const taskId = started.task.taskId
  await workerOpensVersionPr(h, taskId)
  await manager.tick(binding)
  await mergeVersionPr(forge)
  await manager.tick(binding)
  let task = repo.releaseTaskOf(taskId)
  assert.equal(task.state, 'verifying', 'an incomplete read waits for a re-check')
  assert.equal(forge.calls.tags.length, 0)

  // A thrown read also never tags.
  forge.state.ciState = 'pass'
  forge.state.failures = undefined
  const h2 = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'pass', failures: { commitCiState: 'service unavailable' } } })
  const started2 = await h2.manager.request(binding)
  await workerOpensVersionPr(h2, started2.task.taskId)
  await h2.manager.tick(binding)
  await mergeVersionPr(h2.forge)
  await h2.manager.tick(binding)
  task = h2.repo.releaseTaskOf(started2.task.taskId)
  assert.equal(task.state, 'verifying')
  assert.match(task.error, /service unavailable/)
  assert.equal(h2.forge.calls.tags.length, 0)
})


function serviceContext(calls, subprocessOptions = {}) {
  const domain = memoryDomain()
  return {
    domain,
    ctx: {
      get(name) {
        if (name === 'subprocess') return fakeSubprocess(calls, subprocessOptions)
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
    },
  }
}

test('service integration: restart reconciliation never claims a same-name branch PR for a release task', async () => {
  const calls = []
  // A PR exists on the release branch, but it is not the one this Run was
  // creating (its head commit differs from the intent).
  const sameName = [{ number: 41, url: 'u41', state: 'OPEN', headRefName: 'release/v0.38.0', headRefOid: 'someone-else' }]
  const { ctx } = serviceContext(calls, { branchPrs: sameName })
  const service = await createService({
    ctx,
    config: { pollIntervalMs: 0, readinessPollMs: 0, workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github' }] },
    log: () => {}, adapters: new Map(),
  })
  await service.syncBindings()
  await service.repo.releaseTasks.put('release-1', {
    taskId: 'release-1', workspaceId: 'w1', forge: 'github', host: 'github.com', repository: 'o/r',
    baseBranch: 'main', state: 'preparing', currentVersion: '0.37.0', targetVersion: '0.38.0',
    targetTag: 'v0.38.0', versionPrBranch: 'release/v0.38.0', createdAt: 't', updatedAt: 't',
  })
  await service.repo.runs.put('run-release', {
    runId: 'run-release', workspaceId: 'w1', ticketId: 'release:release-1', releaseTaskId: 'release-1',
    purpose: 'release', branch: 'release/v0.38.0', status: 'running', triggerEventIds: [], sessionId: 's-r', startedAt: 't',
  })
  await service.repo.calls.put('pr:run-release:x', {
    callId: 'pr:run-release:x', workspaceId: 'w1', runId: 'run-release', toolName: 'superagent_create_pr',
    argumentsDigest: 'x', status: 'intent', createdAt: 't',
    expectedExternal: { repository: 'o/r', branch: 'release/v0.38.0', base: 'main', headSha: 'our-head', releaseTaskId: 'release-1' },
  })
  const executed = []
  service.runner.execute = async runId => { executed.push(runId); return 'succeeded' }
  await service.start()
  try {
    await new Promise(resolve => setTimeout(resolve, 30))
    const call = service.repo.calls.get('pr:run-release:x')
    assert.notEqual(call.status, 'confirmed', 'a same-name branch PR is not claimed from a branch-only match')
    assert.equal(call.receipt, undefined)
    const task = service.repo.releaseTaskOf('release-1')
    assert.equal(task.state, 'paused')
    assert.match(task.error, /could not be proven to belong to this release task after restart/)
    assert.equal(service.repo.runs.get('run-release')?.purpose, 'release')
    assert.equal(service.repo.runsOfWorkspace('w1').find(r => r.runId === 'run-release').status, 'interrupted')
  } finally {
    await service.stop()
  }
})

test('regression 1b: the version PR must match the creation receipt commit; a PR whose head differs is not adopted', async () => {
  const h = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'pass' } })
  const { repo, forge, manager } = h
  const started = await manager.request(binding)
  await workerOpensVersionPr(h, started.task.taskId)
  // The same PR number now has a different head commit than the receipt.
  forge.state.branchPrs = forge.state.branchPrs.map(pr => pr.number === 41 ? { ...pr, headRefOid: 'rewritten-head' } : pr)
  await manager.tick(binding)
  const task = repo.releaseTaskOf(started.task.taskId)
  assert.equal(task.state, 'paused')
  assert.match(task.error, /not proven to belong to this release task/)
  assert.equal(forge.calls.tags.length, 0)
})

// ---- issue #177 second review: repair, recovery, receipts, tag uncertainty ----

test('regression 2: a failed version PR CI schedules one repair Run on the same task, branch and worktree; a repair push is authorized and an unauthorized head pauses', async () => {
  const h = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'pass' } })
  const { repo, forge, manager, runs } = h
  const started = await manager.request(binding)
  const taskId = started.task.taskId
  await workerOpensVersionPr(h, taskId)
  await manager.tick(binding)
  let task = repo.releaseTaskOf(taskId)
  assert.equal(task.state, 'pr_open')
  assert.equal(runs.length, 1)

  // The creation Run ended once it opened the PR; CI on its head fails.
  await repo.runs.put(runs[0].runId, { ...runs[0], status: 'succeeded', endedAt: 't' })
  forge.state.prViews.set(41, { number: 41, state: 'OPEN', merged: false, headRefName: 'release/v0.38.0', baseRefName: 'main', headRefOid: 'head-41' })
  const event = {
    objectType: 'pr', number: 41, kind: 'pr_check_failed', headSha: 'head-41', headRef: 'release/v0.38.0',
    conclusion: 'failure', providerEventId: 'poll:github:check:41:ci:1:failure:v1',
  }
  const repair = await manager.handlePrEvent(binding, event)
  assert.equal(repair.ok, true)
  assert.equal(repair.reason, 'scheduled')
  assert.equal(runs.length, 2, 'one repair Run is scheduled')
  const repairRun = runs[1]
  assert.equal(repairRun.repair, true)
  assert.equal(repairRun.releaseTaskId, taskId)
  assert.equal(repairRun.branch, 'release/v0.38.0')
  task = repo.releaseTaskOf(taskId)
  assert.equal(task.state, 'pr_open', 'the task is not paused by the failure')

  // The same failure event is never scheduled twice.
  const again = await manager.handlePrEvent(binding, event)
  assert.equal(again.reason, 'duplicate')
  assert.equal(runs.length, 2)

  // The repair Run pushes a fix: the push is authorized for this task.
  forge.state.branchPrs = forge.state.branchPrs.map(pr => pr.number === 41 ? { ...pr, headRefOid: 'head-42' } : pr)
  forge.state.prViews.set(41, { number: 41, state: 'OPEN', merged: false, headRefName: 'release/v0.38.0', baseRefName: 'main', headRefOid: 'head-42' })
  await repo.calls.put('push:run-release-2:x', {
    callId: 'push:run-release-2:x', workspaceId: 'w1', runId: repairRun.runId, toolName: 'superagent_push',
    argumentsDigest: 'x', status: 'confirmed', expectedExternal: { branch: 'release/v0.38.0', headSha: 'head-42' },
    receipt: { branch: 'release/v0.38.0', headSha: 'head-42' }, createdAt: 't',
  })
  task = repo.releaseTaskOf(taskId)
  await repo.releaseTasks.put(taskId, { ...task, versionPrAuthorizedHead: 'head-42' })
  await manager.tick(binding)
  assert.equal(repo.releaseTaskOf(taskId).state, 'pr_open', 'the authorized repair head is accepted')

  // The human merges the repaired PR; CI passes and the release completes.
  await mergeVersionPr(forge, { headRefOid: 'head-42' })
  await manager.tick(binding)
  task = repo.releaseTaskOf(taskId)
  assert.equal(task.state, 'released')
  assert.equal(forge.calls.tags.length, 1)
  assert.deepEqual(forge.calls.tags[0], { name: 'v0.38.0', sha: 'merge-41' })

  // An unauthorized head change (not the creation head and not a task push) pauses.
  const h2 = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'pass' } })
  const started2 = await h2.manager.request(binding)
  await workerOpensVersionPr(h2, started2.task.taskId)
  await h2.manager.tick(binding)
  h2.forge.state.branchPrs = h2.forge.state.branchPrs.map(pr => pr.number === 41 ? { ...pr, headRefOid: 'evil-head' } : pr)
  h2.forge.state.prViews.set(41, { number: 41, state: 'OPEN', merged: false, headRefName: 'release/v0.38.0', baseRefName: 'main', headRefOid: 'evil-head' })
  await h2.manager.tick(binding)
  const paused = h2.repo.releaseTaskOf(started2.task.taskId)
  assert.equal(paused.state, 'paused')
  assert.match(paused.error, /not authorized by this release task/)
  assert.equal(h2.forge.calls.tags.length, 0)
})

test('regression 3: cancelling an untagged merged task does not block a new confirmation of the same version; the previous receipt proves recovery', async () => {
  const h = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'fail' } })
  const { repo, forge, manager, runs } = h
  const first = await manager.request(binding)
  await workerOpensVersionPr(h, first.task.taskId)
  await manager.tick(binding)
  await mergeVersionPr(forge)
  await manager.tick(binding)
  assert.equal(repo.releaseTaskOf(first.task.taskId).state, 'paused')
  assert.equal(forge.calls.tags.length, 0)
  assert.equal((await manager.cancel(binding, first.task.taskId)).ok, true, 'an untagged merged task may be cancelled')

  // A new confirmation of the same version recovers the merged version PR
  // through the previous task's receipt instead of pausing on the branch PR.
  const second = await manager.request(binding)
  assert.equal(second.ok, true)
  assert.equal(second.task.targetVersion, '0.38.0')
  let task = repo.releaseTaskOf(second.task.taskId)
  assert.equal(task.recoveredFromTaskId, first.task.taskId)
  assert.equal(task.versionPrNumber, 41)
  assert.equal(task.state, 'paused', 'the merged PR is verified; the still-failing CI pauses it')
  assert.match(task.error, /CI failed/)
  assert.equal(runs.length, 1, 'no second version PR Worker is started')

  // Once CI passes, the frozen version is tagged for the recovered merge.
  forge.state.ciState = 'pass'
  await manager.retry(binding, second.task.taskId)
  task = repo.releaseTaskOf(second.task.taskId)
  assert.equal(task.state, 'released')
  assert.equal(forge.calls.tags.length, 1)
  assert.deepEqual(forge.calls.tags[0], { name: 'v0.38.0', sha: 'merge-41' })

  // A historical merged PR nobody proved creating is never claimed and does
  // not permanently block a fresh attempt: a new Worker Run starts.
  const h2 = setup({ options: { ciState: 'pass' } })
  const started = await h2.manager.request(binding)
  h2.forge.state.branchPrs.push({ number: 41, state: 'MERGED', merged: true, headRefName: 'release/v0.38.0', baseRefName: 'main', headRefOid: 'stranger' })
  h2.forge.state.prViews.set(41, { number: 41, state: 'MERGED', merged: true, headRefName: 'release/v0.38.0', baseRefName: 'main', headRefOid: 'stranger', mergeCommitSha: 'merge-x' })
  await h2.manager.tick(binding)
  const fresh = h2.repo.releaseTaskOf(started.task.taskId)
  assert.equal(fresh.state, 'preparing', 'an unprovable historical PR does not block or pause the new task')
  assert.equal(fresh.versionPrNumber, undefined, 'the historical PR is not adopted by branch name')
  assert.equal(h2.forge.calls.tags.length, 0)
})

test('regression 4: while the creation call is in flight the task waits; retry and restart reconcile the original Run instead of clearing its id', async () => {
  const h = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'pass' } })
  const { repo, forge, manager, runs } = h
  const started = await manager.request(binding)
  const taskId = started.task.taskId
  const runId = runs[0].runId
  // The platform already shows the PR, but the creation call is still intent.
  forge.state.branchPrs.push({ number: 41, state: 'open', headRefName: 'release/v0.38.0', baseRefName: 'main', headRefOid: 'head-41', merged: false })
  await repo.calls.put('pr:run', {
    callId: 'pr:run', workspaceId: 'w1', runId, toolName: 'superagent_create_pr',
    argumentsDigest: 'd', status: 'intent',
    expectedExternal: { repository: 'o/r', branch: 'release/v0.38.0', base: 'main', headSha: 'head-41', releaseTaskId: taskId },
    createdAt: 't',
  })
  await manager.tick(binding)
  let task = repo.releaseTaskOf(taskId)
  assert.equal(task.state, 'preparing', 'an in-flight creation request is awaited, not judged')
  assert.match(task.error, /waiting for the version PR creation receipt/)
  assert.equal(runs.length, 1, 'no duplicate PR Run is started')
  await manager.tick(binding)
  assert.equal(repo.releaseTaskOf(taskId).state, 'preparing')

  // A retry (for example after a previous pause) first reconciles the original
  // Run: the matching PR restores its receipt and the task becomes pr_open
  // without clearing the Run id or starting a new Worker.
  task = repo.releaseTaskOf(taskId)
  await repo.releaseTasks.put(taskId, { ...task, state: 'paused', resumeState: 'preparing', error: 'paused for test' })
  await manager.retry(binding, taskId)
  task = repo.releaseTaskOf(taskId)
  assert.equal(task.state, 'pr_open', JSON.stringify(task.error))
  assert.equal(task.versionPrRunId, runId, 'the original Run id is kept')
  assert.equal(task.versionPrNumber, 41)
  const call = repo.calls.get('pr:run')
  assert.equal(call.status, 'confirmed')
  assert.equal(call.receipt.prNumber, 41)
  assert.equal(runs.length, 1)

  // The confirmed receipt yields the same pr_open without a duplicate PR.
  await manager.tick(binding)
  assert.equal(repo.releaseTaskOf(taskId).state, 'pr_open')
  assert.equal(runs.length, 1)

  // Only when the original Run ended without creating a PR does a retry start
  // a new Worker.
  const h2 = setup()
  const started2 = await h2.manager.request(binding)
  const runId2 = h2.runs[0].runId
  await h2.repo.calls.put('pr:run2', {
    callId: 'pr:run2', workspaceId: 'w1', runId: runId2, toolName: 'superagent_create_pr',
    argumentsDigest: 'd', status: 'intent',
    expectedExternal: { repository: 'o/r', branch: 'release/v0.38.0', base: 'main', headSha: 'head-41', releaseTaskId: started2.task.taskId },
    createdAt: 't',
  })
  await h2.repo.runs.put(runId2, { ...h2.runs[0], status: 'succeeded', endedAt: 't' })
  await h2.repo.releaseTasks.put(started2.task.taskId, { ...h2.repo.releaseTaskOf(started2.task.taskId), state: 'paused', resumeState: 'preparing', error: 'paused for test' })
  await h2.manager.retry(binding, started2.task.taskId)
  assert.equal(h2.runs.length, 2, 'a new Worker starts only after the original Run is proven not to have created the PR')
  assert.equal(h2.repo.releaseTaskOf(started2.task.taskId).state, 'preparing')
})

test('regression 6: a lost tag-creation response is recovered before cancel, waits when the remote cannot be read, and treats a tag on another commit as a conflict', async () => {
  const lossyTag = (h, mode) => {
    const original = h.forge.createTag
    h.forge.createTag = async (repo, input) => {
      h.forge.calls.tags.push(input)
      if (mode === 'created') h.forge.state.tags.push({ name: input.name, sha: input.sha })
      if (mode === 'other') h.forge.state.tags.push({ name: input.name, sha: 'other-sha' })
      throw new Error('network response lost')
    }
    return original
  }

  // The remote tag points at the verified merge commit: cancel restores
  // tagged and finishes the Release; the tag is never created twice.
  {
    const h = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'pass' } })
    const { repo, forge, manager } = h
    const started = await manager.request(binding)
    const taskId = started.task.taskId
    await workerOpensVersionPr(h, taskId)
    await manager.tick(binding)
    await mergeVersionPr(forge)
    lossyTag(h, 'created')
    await manager.tick(binding)
    let task = repo.releaseTaskOf(taskId)
    assert.equal(task.state, 'verifying', 'the tag outcome is unknown, not tagged yet')
    assert.equal(task.tagCreatePending, true)
    const cancelled = await manager.cancel(binding, taskId)
    assert.equal(cancelled.ok, false)
    assert.equal(cancelled.reason, 'too-late')
    task = repo.releaseTaskOf(taskId)
    assert.equal(task.state, 'released', 'the remote tag at the verified merge SHA is completed')
    assert.equal(forge.calls.releases.length, 1)
    assert.equal(forge.calls.tags.length, 1, 'the tag is not created again')
  }

  // A remote read failure keeps the task pending a check: cancel cannot end it.
  {
    const h = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'pass' } })
    const { repo, forge, manager } = h
    const started = await manager.request(binding)
    const taskId = started.task.taskId
    await workerOpensVersionPr(h, taskId)
    await manager.tick(binding)
    await mergeVersionPr(forge)
    lossyTag(h, 'created')
    await manager.tick(binding)
    forge.listTags = async () => { throw new Error('tag API down') }
    const cancelled = await manager.cancel(binding, taskId)
    assert.equal(cancelled.ok, false)
    assert.equal(cancelled.reason, 'tag-unverified')
    const task = repo.releaseTaskOf(taskId)
    assert.equal(task.state, 'verifying')
    assert.equal(task.tagCreatePending, true)
    assert.match(task.error, /tag API down/)
    assert.equal(forge.calls.releases.length, 0)
  }

  // The remote tag points at another commit: a conflict, never moved or released.
  {
    const h = setup({ options: { mergeShas: { 41: 'merge-41' }, ciState: 'pass' } })
    const { repo, forge, manager } = h
    const started = await manager.request(binding)
    const taskId = started.task.taskId
    await workerOpensVersionPr(h, taskId)
    await manager.tick(binding)
    await mergeVersionPr(forge)
    lossyTag(h, 'other')
    await manager.tick(binding)
    const cancelled = await manager.cancel(binding, taskId)
    assert.equal(cancelled.ok, false)
    assert.equal(cancelled.reason, 'tag-conflict')
    const task = repo.releaseTaskOf(taskId)
    assert.equal(task.state, 'paused')
    assert.match(task.error, /already points at another commit/)
    assert.equal(forge.state.tags.find(tag => tag.name === 'v0.38.0').sha, 'other-sha')
    assert.equal(forge.calls.releases.length, 0)
    assert.equal(forge.calls.tags.length, 1, 'the existing tag is not recreated or moved')
  }
})

test('service integration: a version PR CI failure event is taken over by the release task and schedules one repair Run', async () => {
  const calls = []
  const { ctx } = serviceContext(calls, {
    branchPrs: [{ number: 41, url: 'u41', state: 'OPEN', merged: false, headRefName: 'release/v0.38.0', baseRefName: 'main', headRefOid: 'head-41' }],
    prViews: { 41: { number: 41, state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', headRefName: 'release/v0.38.0', baseRefName: 'main', headRefOid: 'head-41', statusCheckRollup: [] } },
  })
  const service = await createService({
    ctx,
    config: { pollIntervalMs: 0, readinessPollMs: 0, workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github' }] },
    log: () => {}, adapters: new Map(),
  })
  await service.syncBindings()
  await service.repo.releaseTasks.put('release-1', {
    taskId: 'release-1', workspaceId: 'w1', forge: 'github', host: 'github.com', repository: 'o/r',
    baseBranch: 'main', state: 'pr_open', currentVersion: '0.37.0', targetVersion: '0.38.0',
    targetTag: 'v0.38.0', versionPrBranch: 'release/v0.38.0', versionPrNumber: 41,
    versionPrRunId: 'run-release', versionPrHeadSha: 'head-41', createdAt: 't', updatedAt: 't',
  })
  await service.repo.runs.put('run-release', {
    runId: 'run-release', workspaceId: 'w1', ticketId: 'release:release-1', releaseTaskId: 'release-1',
    purpose: 'release', branch: 'release/v0.38.0', status: 'succeeded', triggerEventIds: [], sessionId: 's-r', startedAt: 't', endedAt: 't',
  })
  await service.repo.calls.put('pr:run-release:x', {
    callId: 'pr:run-release:x', workspaceId: 'w1', runId: 'run-release', toolName: 'superagent_create_pr',
    argumentsDigest: 'x', status: 'confirmed', createdAt: 't',
    expectedExternal: { repository: 'o/r', branch: 'release/v0.38.0', base: 'main', headSha: 'head-41', releaseTaskId: 'release-1' },
    receipt: { prNumber: 41, url: 'u41', headSha: 'head-41', repository: 'o/r', branch: 'release/v0.38.0', base: 'main' },
  })
  await service.repo.tickets.put('w1|o/r|pr|41', {
    ticketId: 'w1|o/r|pr|41', workspaceId: 'w1', objectType: 'pr', number: 41, repository: 'o/r',
    state: 'tracking', externalState: 'open', labels: [], links: [], branch: 'release/v0.38.0',
    source: { kind: 'release', runId: 'run-release' }, createdAt: 't', updatedAt: 't',
  })
  const executed = []
  service.runner.execute = async runId => { executed.push(runId); return 'succeeded' }
  const event = {
    providerEventId: 'poll:github:check:41:ci:1:failure:v1', kind: 'pr_check_failed', objectType: 'pr', number: 41,
    repository: 'o/r', headSha: 'head-41', headRef: 'release/v0.38.0', conclusion: 'failure', version: 'v1',
  }
  try {
    await service.ingestById('w1', event)
    const repair = service.repo.runsOfWorkspace('w1').filter(run => run.releaseTaskId === 'release-1' && run.repair === true)
    assert.equal(repair.length, 1, 'one repair Run is scheduled by the release task, not the router')
    assert.equal(repair[0].branch, 'release/v0.38.0')
    assert.equal(service.repo.releaseTaskOf('release-1').state, 'pr_open')
    // The same failure event does not schedule a second Run.
    await service.ingestById('w1', event)
    assert.equal(service.repo.runsOfWorkspace('w1').filter(run => run.releaseTaskId === 'release-1' && run.repair === true).length, 1)
  } finally {
    await service.stop()
  }
})

test('regression 2b: after a closed version PR is retried, a CI failure on the new PR schedules its repair; re-polling the same failed check never schedules twice', async () => {
  const h = setup({ options: { mergeShas: { 42: 'merge-42' }, ciState: 'pass' } })
  const { repo, forge, manager, runs } = h
  const started = await manager.request(binding)
  const taskId = started.task.taskId
  await workerOpensVersionPr(h, taskId)
  await manager.tick(binding)
  forge.state.prViews.set(41, { number: 41, state: 'closed', merged: false, headRefName: 'release/v0.38.0', baseRefName: 'main' })
  forge.state.branchPrs = [{ number: 41, state: 'closed', merged: false, headRefName: 'release/v0.38.0', baseRefName: 'main' }]
  await manager.tick(binding)
  assert.equal(repo.releaseTaskOf(taskId).state, 'paused')
  forge.state.branchPrs = []
  await manager.retry(binding, taskId)
  assert.equal(repo.releaseTaskOf(taskId).state, 'preparing')
  assert.equal(repo.releaseTaskOf(taskId).versionPrNumber, undefined, 'the closed PR number is not kept')

  // The new Run opens PR #42 and ends.
  await workerOpensVersionPr(h, taskId, { number: 42, branch: 'release/v0.38.0' })
  for (const run of runs) await repo.runs.put(run.runId, { ...repo.runs.get(run.runId), status: 'succeeded', endedAt: 't' })
  forge.state.prViews.set(42, { number: 42, state: 'OPEN', merged: false, headRefName: 'release/v0.38.0', baseRefName: 'main', headRefOid: 'head-41' })
  const event = {
    objectType: 'pr', number: 42, kind: 'pr_check_failed', headSha: 'head-41', headRef: 'release/v0.38.0',
    conclusion: 'failure', providerEventId: 'poll:github:check:42:ci:1:failure:t1',
  }
  const first = await manager.handlePrEvent(binding, event)
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.reason, 'scheduled')
  assert.equal(runs.length, 3)
  assert.equal(repo.releaseTaskOf(taskId).versionPrNumber, 42)
  assert.equal(repo.releaseTaskOf(taskId).state, 'pr_open')
  // The poller observes the same failed check again with a newer timestamp.
  const again = await manager.handlePrEvent(binding, { ...event, providerEventId: 'poll:github:check:42:ci:1:failure:t2', version: 't2' })
  assert.equal(again.reason, 'duplicate')
  assert.equal(runs.length, 3)
})
