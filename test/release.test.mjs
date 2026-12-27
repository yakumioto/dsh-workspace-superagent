import test from 'node:test'
import assert from 'node:assert/strict'
import { createRepo } from '../lib/store/repo.js'
import { createService } from '../lib/core/service.js'
import {
  parseVersion, normalizeVersion, formatTag, compareVersions, isValidVersion, releaseNotes,
  highestBump, bumpVersion, releaseWindowMsOf,
  DEFAULT_RELEASE_WINDOW_MS, createReleaseManager, checkPackageVersion, nextAvailableVersion, releaseBranchFor,
  isReleaseVersionBranch, parseConventionalTitle, bumpFromTitle,
  changelogEntry, CONVENTIONAL_TYPES,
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

/** Add an internal PR ticket (and its linked Issue) to the repo. */
async function addPr(repo, number, { title = `PR ${number}`, body = `PR ${number}`, issue = null, baseRef = 'main' } = {}) {
  const pr = {
    ticketId: `w1|o/r|pr|${number}`, workspaceId: 'w1', objectType: 'pr', number, repository: 'o/r',
    state: 'closed', title, body, labels: [], source: { kind: 'run', runId: 'r1' }, links: [],
    externalState: 'merged', baseRef, branch: `agent/issue-${number}`, createdAt: 't', updatedAt: 't',
  }
  if (issue) {
    const issueTicket = {
      ticketId: `w1|o/r|issue|${issue.number}`, workspaceId: 'w1', objectType: 'issue', number: issue.number,
      repository: 'o/r', state: 'processed', title: issue.title ?? `Issue ${issue.number}`, labels: [],
      links: [{ ticketId: pr.ticketId, relation: 'implemented-by' }], createdAt: 't', updatedAt: 't',
    }
    pr.links = [{ ticketId: issueTicket.ticketId, relation: 'implements' }]
    await repo.tickets.put(issueTicket.ticketId, issueTicket)
  }
  await repo.tickets.put(pr.ticketId, pr)
  return pr
}

function merged(number, overrides = {}) {
  return { kind: 'pr_merged', objectType: 'pr', number, repository: 'o/r', baseRef: 'main', mergedBy: 'owner', ...overrides }
}

/** A package.json text at a commit with `version`. */
const pkg = version => JSON.stringify({ name: 'x', version })

function fakeForge({ tags = [], mergeShas = {}, packageJsons = {}, defaultPackageVersion = '0.14.0', failures = {} } = {}) {
  const calls = { tags: [], releases: [], comments: [], files: [] }
  const state = {
    tags: tags.map(tag => ({ ...tag })), releases: new Map(), branchPrs: new Map(),
    mergeShas: { ...mergeShas }, packageJsons: { ...packageJsons }, defaultPackageVersion,
  }
  const forge = {
    calls,
    state,
    async getFile(repo, path, ref) {
      calls.files.push({ repo, path, ref })
      if (failures.getFile) throw new Error(failures.getFile)
      if (path !== 'package.json') return null
      if (ref in state.packageJsons) return state.packageJsons[ref]
      return pkg(state.defaultPackageVersion)
    },
    async getMergeCommit(repo, number) {
      if (failures.getMergeCommit) throw new Error(failures.getMergeCommit)
      return state.mergeShas[number] ?? `merge-${number}`
    },
    async findPrForBranch(repo, branch) {
      if (failures.findPrForBranch) throw new Error(failures.findPrForBranch)
      return (state.branchPrs.get(branch) ?? []).map(pr => ({ ...pr }))
    },
    async listTags() {
      if (failures.listTags) { const error = new Error(failures.listTags); failures.listTags = null; throw error }
      return state.tags.map(tag => ({ ...tag }))
    },
    async createTag(repo, input) {
      if (failures.createTag) { const error = new Error(failures.createTag); failures.createTag = null; throw error }
      calls.tags.push(input)
      state.tags.push({ name: input.name, sha: input.sha })
      return { name: input.name, sha: input.sha }
    },
    async createRelease(repo, input) {
      if (failures.createRelease) { const error = new Error(failures.createRelease); failures.createRelease = null; throw error }
      calls.releases.push(input)
      const created = { tag: input.tag, url: `https://x.test/o/r/releases/${input.tag}` }
      state.releases.set(input.tag, created)
      return created
    },
    async findRelease(repo, tag) {
      return state.releases.get(tag) ?? null
    },
    async comment(repo, number, body) {
      calls.comments.push({ number, body })
      return { id: 1, url: 'c' }
    },
  }
  return forge
}

function setup(options = {}) {
  const repo = createRepo(memoryDomain())
  const forge = fakeForge(options)
  const runs = []
  const started = []
  const manager = createReleaseManager({
    repo, forgeFor: () => forge, now: options.now ?? (() => Date.now()), log: () => {},
    startVersionRun: async (bindingArg, record) => {
      const run = {
        runId: `run-release-${runs.length + 1}`,
        workspaceId: bindingArg.workspaceId,
        ticketId: `release:${record.releaseId}`,
        triggerEventIds: [],
        sessionId: '',
        branch: record.versionPrBranch,
        purpose: 'release',
        releaseId: record.releaseId,
        status: 'queued',
        startedAt: 't',
      }
      await repo.runs.put(run.runId, run)
      runs.push(run)
      started.push(record.releaseId)
      return { runId: run.runId }
    },
  })
  return { repo, forge, manager, runs, started }
}

/**
 * Drive a window through its release PR: the fake platform gets the Worker's
 * commit, the open PR, then its merge event, and the manager tags it.
 */
async function mergeVersionPr({ repo, forge, manager, record, number = 900, version = record.version, packageVersion = version, mergeSha = `release-merge-${number}` } = {}) {
  forge.state.mergeShas[number] = mergeSha
  forge.state.packageJsons[mergeSha] = pkg(packageVersion)
  forge.state.branchPrs.set(record.versionPrBranch, [
    { number, state: 'open', url: `https://x.test/o/r/pull/${number}`, headRefOid: `head-${number}` },
  ])
  // The Worker Run finished and opened the PR.
  const running = [...repo.runsOfWorkspace('w1')].find(run => run.releaseId === record.releaseId && run.status === 'queued')
  if (running) await repo.runs.put(running.runId, { ...running, status: 'succeeded' })
  await manager.tick(binding)
  const open = repo.releases.get(record.releaseId)
  assert.equal(open.versionPrNumber, number)
  await addPr(repo, number, { branch: record.versionPrBranch, title: `chore(release): ${record.tag}` })
  // Mark the open PR as merged on the fake platform and deliver the merge event.
  forge.state.branchPrs.set(record.versionPrBranch, [
    { number, state: 'merged', merged: true, url: `https://x.test/o/r/pull/${number}`, headRefOid: `head-${number}` },
  ])
  const result = await manager.onPrMerged(binding, merged(number))
  assert.equal(result.state, 'version-pr')
  return await manager.tick(binding)
}

test('version helpers: strict semver parsing, ordering and tag formatting', () => {
  assert.deepEqual(parseVersion('0.2.1'), { major: 0, minor: 2, patch: 1 })
  assert.equal(parseVersion('v0.2.1'), null)
  assert.equal(parseVersion('1.2'), null)
  assert.equal(parseVersion('1.2.3-beta'), null)
  assert.equal(parseVersion('01.2.3'), null, 'leading zeros are not allowed')
  assert.equal(isValidVersion('0.1.0'), true)
  assert.equal(isValidVersion('0.1'), false)
  assert.equal(formatTag('0.2.0'), 'v0.2.0')
  assert.equal(compareVersions('0.2.0', '0.10.0') < 0, true, 'numeric, not lexical')
  assert.equal(compareVersions('1.0.0', '0.99.99') > 0, true)
  assert.equal(compareVersions('0.2.0', '0.2.0'), 0)
})

test('version normalization: whitespace and an optional leading v are normalized to X.Y.Z', () => {
  assert.equal(normalizeVersion('0.7.1'), '0.7.1')
  assert.equal(normalizeVersion('v0.7.1'), '0.7.1')
  assert.equal(normalizeVersion('  0.7.1\n'), '0.7.1')
  assert.equal(normalizeVersion('\nv0.7.1 \n'), '0.7.1')
  assert.equal(normalizeVersion('1.2'), null)
  assert.equal(normalizeVersion('v1.2.3-beta'), null)
  assert.equal(normalizeVersion('01.2.3'), null)
  assert.equal(normalizeVersion('{"version":"0.7.1"}'), null)
  assert.equal(normalizeVersion(''), null)
  assert.equal(normalizeVersion(null), null)
})

test('Conventional Commits titles: type, scope, breaking marker and non-conventional titles', () => {
  assert.deepEqual(parseConventionalTitle('feat(panel): add a feature'), {
    conventional: true, type: 'feat', scope: 'panel', subject: 'add a feature', breaking: false,
  })
  assert.deepEqual(parseConventionalTitle('fix: a bug'), {
    conventional: true, type: 'fix', scope: null, subject: 'a bug', breaking: false,
  })
  assert.equal(parseConventionalTitle('feat!: breaking change').breaking, true)
  assert.equal(parseConventionalTitle('feat(core)!: breaking change').breaking, true)
  assert.equal(parseConventionalTitle('feat: change\n\nBREAKING CHANGE: changed').breaking, true)
  assert.equal(parseConventionalTitle('add a feature').conventional, false)
  assert.equal(parseConventionalTitle('add a feature').type, null)
  assert.equal(parseConventionalTitle('unknown: a thing').conventional, true)
  assert.equal(parseConventionalTitle('unknown: a thing').type, null, 'only the listed types are recognised')
  assert.deepEqual(CONVENTIONAL_TYPES, ['feat', 'fix', 'docs', 'chore', 'refactor', 'perf', 'test', 'build', 'ci', 'style', 'revert'])
})

test('bump derivation: feat is minor, fix is patch, breaking is major, everything else is none', () => {
  assert.equal(bumpFromTitle('feat: add a feature'), 'minor')
  assert.equal(bumpFromTitle('feat(panel): add a feature'), 'minor')
  assert.equal(bumpFromTitle('fix: a bug'), 'patch')
  assert.equal(bumpFromTitle('docs: update the guide'), 'none')
  assert.equal(bumpFromTitle('chore: tidy up'), 'none')
  assert.equal(bumpFromTitle('refactor: extract a module'), 'none')
  assert.equal(bumpFromTitle('perf: speed up'), 'none')
  assert.equal(bumpFromTitle('test: add tests'), 'none')
  assert.equal(bumpFromTitle('build: update config'), 'none')
  assert.equal(bumpFromTitle('ci: adjust workflow'), 'none')
  assert.equal(bumpFromTitle('feat!: breaking'), 'major')
  assert.equal(bumpFromTitle('fix!: breaking fix'), 'major')
  assert.equal(bumpFromTitle('feat: change\n\nBREAKING CHANGE: changed'), 'major')
  assert.equal(bumpFromTitle('chore: drop support\n\nBREAKING CHANGE: dropped'), 'major')
  assert.equal(bumpFromTitle('non conventional title'), 'none')
})

test('highest bump and bumpVersion apply one level to the latest tag', () => {
  assert.equal(highestBump(['patch', 'minor', 'patch']), 'minor')
  assert.equal(highestBump(['minor', 'major', 'patch']), 'major')
  assert.equal(highestBump(['patch', 'patch']), 'patch')
  assert.equal(highestBump(['patch', 'none']), 'patch')
  assert.equal(highestBump(['none', 'none']), 'none')
  assert.equal(highestBump([]), 'none')

  assert.equal(bumpVersion('0.14.0', 'patch'), '0.14.1')
  assert.equal(bumpVersion('0.14.0', 'minor'), '0.15.0')
  assert.equal(bumpVersion('0.14.0', 'major'), '1.0.0')
  assert.equal(bumpVersion(null, 'patch'), '0.0.1')
  assert.equal(bumpVersion(null, 'minor'), '0.1.0')
  assert.equal(bumpVersion(null, 'major'), '1.0.0')
})

test('release invariant helpers: a tag version must equal package.json at its commit', () => {
  assert.deepEqual(
    checkPackageVersion({ packageJsonText: pkg('0.15.0'), expected: '0.15.0' }),
    { ok: true, version: '0.15.0' },
  )
  assert.deepEqual(
    checkPackageVersion({ packageJsonText: pkg('0.14.1'), expected: '0.15.0' }),
    { ok: false, reason: 'version-mismatch', version: '0.14.1' },
  )
  assert.equal(checkPackageVersion({ packageJsonText: null, expected: '0.15.0' }).reason, 'package-json-missing')
  assert.equal(checkPackageVersion({ packageJsonText: '{', expected: '0.15.0' }).reason, 'package-json-invalid')
  assert.equal(checkPackageVersion({ packageJsonText: JSON.stringify({ name: 'x' }), expected: '0.15.0' }).reason, 'package-json-invalid')
  assert.equal(checkPackageVersion({ packageJsonText: pkg('1.2'), expected: '0.15.0' }).reason, 'package-json-invalid')
})

test('next available version skips existing tags and versions reserved by another window', () => {
  assert.equal(releaseBranchFor('0.15.0'), 'release/v0.15.0')
  assert.equal(nextAvailableVersion('0.15.0', { tags: [{ name: 'v0.14.0' }] }), '0.15.0')
  assert.equal(nextAvailableVersion('0.15.0', { tags: [{ name: 'v0.15.0' }] }), '0.15.1')
  assert.equal(nextAvailableVersion('0.15.0', { tags: [{ name: 'v0.15.0' }, { name: 'v0.15.1' }] }), '0.15.2')
  assert.equal(nextAvailableVersion('0.15.0', { tags: [], reserved: ['0.15.0'] }), '0.15.1')
  assert.equal(nextAvailableVersion(null, { tags: [] }), null)
})

test('release branch detection and window defaults', () => {
  assert.equal(isReleaseVersionBranch('release/v0.18.0'), true)
  assert.equal(isReleaseVersionBranch('release/v0.18.0-rc'), false)
  assert.equal(isReleaseVersionBranch('agent/issue-98'), false)
  assert.equal(isReleaseVersionBranch(undefined), false)
  assert.equal(DEFAULT_RELEASE_WINDOW_MS, 5 * 60 * 1000)
  assert.equal(releaseWindowMsOf({ policy: {} }), 5 * 60 * 1000)
  assert.equal(releaseWindowMsOf({ policy: { releaseWindowMs: 60000 } }), 60000)
  assert.equal(releaseWindowMsOf({ policy: { releaseWindowMs: 0 } }), 0)
  assert.equal(releaseWindowMsOf({}), 5 * 60 * 1000)
})

test('release notes list every merged PR and its linked Issue', () => {
  const notes = releaseNotes({
    tag: 'v0.15.0',
    items: [
      { number: 76, title: 'feat(release): auto-increment', issue: { number: 73, title: '版本冲突' } },
      { number: 77, title: 'feat: another', issue: { number: 74 } },
      { number: 78, title: 'fix: bug' },
    ],
  })
  assert.match(notes, /^## v0\.15\.0/)
  assert.match(notes, /- PR #76: feat\(release\): auto-increment \(Issue #73: 版本冲突\)/)
  assert.match(notes, /- PR #77: feat: another \(Issue #74\)/)
  assert.match(notes, /- PR #78: fix: bug/)
  assert.doesNotMatch(notes, /Closes #73/)
})

test('CHANGELOG entry: release-please sections group PRs by type, breaking changes first', () => {
  const entry = changelogEntry({
    version: '0.15.0',
    date: '2026-12-27',
    items: [
      { number: 76, title: 'feat(release): auto-increment' },
      { number: 77, title: 'fix: a bug' },
      { number: 78, title: 'chore: tidy up' },
      { number: 79, title: 'docs: update the guide' },
      { number: 80, title: 'feat!: drop the old config' },
    ],
  })
  assert.match(entry, /^## 0\.15\.0 \(2026-12-27\)/)
  assert.match(entry, /### ⚠ BREAKING CHANGES\n\n\* drop the old config \(#80\)/)
  assert.match(entry, /### Features\n\n\* \*\*release:\*\* auto-increment \(#76\)\n\* drop the old config \(#80\)/)
  assert.match(entry, /### Bug Fixes\n\n\* a bug \(#77\)/)
  assert.match(entry, /### Documentation\n\n\* update the guide \(#79\)/)
  assert.doesNotMatch(entry, /tidy up/, 'chore is hidden by default')
  assert.ok(entry.indexOf('BREAKING CHANGES') < entry.indexOf('### Features'), 'breaking changes come first')
  assert.ok(entry.indexOf('### Features') < entry.indexOf('### Bug Fixes'), 'sections keep the release-please order')
})

test('CHANGELOG entry: a breaking change is listed under BREAKING CHANGES and under its type section', () => {
  const entry = changelogEntry({
    version: '1.0.0',
    date: '2026-12-27',
    items: [{ number: 80, title: 'feat!: drop the old config' }],
  })
  assert.match(entry, /### ⚠ BREAKING CHANGES\n\n\* drop the old config \(#80\)/)
  assert.match(entry, /### Features\n\n\* drop the old config \(#80\)/)
  assert.equal((entry.match(/drop the old config \(#80\)/g) ?? []).length, 2)
})

test('release window: titles derive a minor bump, a release PR writes package.json and CHANGELOG, then the merge commit is tagged', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.14.0', sha: 'base' }],
    mergeShas: { 76: 'merge-76', 77: 'merge-77', 78: 'merge-78' },
    now: () => nowMs,
  })
  await addPr(repo, 76, { title: 'feat(release): auto-increment release version', issue: { number: 73, title: '发布被版本号冲突阻断' } })
  await addPr(repo, 77, { title: 'feat: next feature', issue: { number: 74, title: '下一个功能' } })
  await addPr(repo, 78, { title: 'fix: a bug', issue: { number: 75, title: '修复缺陷' } })

  const first = await manager.onPrMerged(binding, merged(76))
  assert.equal(first.state, 'queued')
  assert.equal(first.dueAt, '2026-12-22T10:05:00.000Z')
  nowMs = t0 + 60_000
  assert.equal((await manager.onPrMerged(binding, merged(77))).dueAt, first.dueAt, 'the window stays anchored at the first merge')
  nowMs = t0 + 3 * 60_000
  await manager.onPrMerged(binding, merged(78))

  // Before the window closes nothing is tagged or released.
  assert.deepEqual(await manager.tick(binding), [])
  assert.equal(forge.calls.tags.length, 0)
  assert.equal(forge.calls.releases.length, 0)
  nowMs = t0 + 5 * 60_000 - 1
  assert.deepEqual(await manager.tick(binding), [])
  assert.equal(forge.calls.tags.length, 0)

  // At 10:05 the window closes: feat + fix bumps the minor, and the last
  // merged commit's package.json (0.14.0) is not the target, so a release PR
  // is prepared.
  nowMs = t0 + 5 * 60_000
  const results = await manager.tick(binding)
  assert.equal(results.length, 1)
  assert.equal(results[0].state, 'version_pr')
  assert.equal(results[0].tag, 'v0.15.0')
  assert.equal(forge.calls.tags.length, 0, 'no tag before the release PR merges')
  assert.equal(forge.calls.releases.length, 0)
  assert.equal(runs.length, 1)
  assert.equal(runs[0].purpose, 'release')
  assert.equal(runs[0].branch, 'release/v0.15.0')

  // A human merges the release PR (package.json=0.15.0): the plugin tags its
  // merge commit, not the last business PR's merge commit.
  const record = repo.releases.get(first.releaseId)
  assert.match(record.changelog, /### Features\n\n\* \*\*release:\*\* auto-increment release version \(#76\)/)
  assert.match(record.changelog, /### Bug Fixes\n\n\* a bug \(#78\)/)
  const final = await mergeVersionPr({ repo, forge, manager, record, number: 900, mergeSha: 'release-merge-900' })
  assert.equal(final[0].state, 'released')
  assert.equal(final[0].tag, 'v0.15.0')
  assert.equal(forge.calls.tags.length, 1)
  assert.deepEqual(forge.calls.tags[0], { name: 'v0.15.0', sha: 'release-merge-900' })
  assert.equal(forge.calls.releases.length, 1)
  assert.equal(forge.calls.releases[0].tag, 'v0.15.0')
  assert.equal(forge.calls.releases[0].title, 'Release v0.15.0')
  const notes = forge.calls.releases[0].notes
  assert.match(notes, /PR #76/)
  assert.match(notes, /PR #77/)
  assert.match(notes, /PR #78/)
  assert.match(notes, /Issue #73/)
  assert.match(notes, /Issue #75/)
  assert.doesNotMatch(notes, /PR #900\b/, 'the release PR is not listed as a business PR')

  const released = repo.releases.get(first.releaseId)
  assert.equal(released.state, 'released')
  assert.equal(released.version, '0.15.0')
  assert.deepEqual(released.items.map(item => item.bump), ['minor', 'minor', 'patch'])
  assert.equal(released.versionPrNumber, 900)
  assert.equal(released.changelog.includes('### Bug Fixes'), true)
  assert.equal(released.items.some(item => item.prNumber === 900), false, 'the release PR does not join the window')
})

test('release window: a window whose PR titles bump nothing closes as no_release', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.16.0', sha: 'base' }],
    now: () => nowMs,
  })
  await addPr(repo, 1, { title: 'docs: update the guide' })
  await addPr(repo, 2, { title: 'chore: tidy up' })
  await addPr(repo, 3, { title: 'refactor: extract a module' })
  const first = await manager.onPrMerged(binding, merged(1))
  await manager.onPrMerged(binding, merged(2))
  nowMs = t0 + 5 * 60_000
  const results = await manager.tick(binding)
  assert.equal(results[0].state, 'no_release')
  assert.equal(repo.releases.get(first.releaseId).state, 'no_release')
  assert.equal(forge.calls.tags.length, 0, 'a no-bump window is never tagged')
  assert.equal(forge.calls.releases.length, 0)
  assert.equal(runs.length, 0, 'no release PR is opened')
  assert.equal(repo.releases.get(first.releaseId).version, undefined)

  // A later docs-only PR opens another window; it does not inherit a pending
  // version from the closed window or create a release PR either.
  nowMs = t0 + 6 * 60_000
  await manager.onPrMerged(binding, merged(3))
  nowMs = t0 + 11 * 60_000
  const later = await manager.tick(binding)
  assert.equal(later[0].state, 'no_release')
  assert.equal(forge.calls.tags.length, 0)
  assert.equal(forge.calls.releases.length, 0)
  assert.equal(runs.length, 0)
})

test('release window: the configured window length controls when the release happens', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager } = setup({ tags: [{ name: 'v0.14.0', sha: 'base' }], now: () => nowMs })
  await addPr(repo, 1, { title: 'fix: a bug' })
  forge.state.packageJsons['merge-1'] = pkg('0.14.1')
  const custom = { ...binding, policy: { ...policy, releaseWindowMs: 10 * 60 * 1000 } }
  const first = await manager.onPrMerged(custom, merged(1))
  assert.equal(first.dueAt, '2026-12-22T10:10:00.000Z')
  nowMs = t0 + 5 * 60_000
  assert.deepEqual(await manager.tick(custom), [], 'still open at the default 5 minutes')
  nowMs = t0 + 10 * 60_000
  const results = await manager.tick(custom)
  assert.equal(results[0].state, 'released')
  assert.equal(results[0].tag, 'v0.14.1')
  assert.equal(forge.calls.tags.length, 1)
})

test('release window: several patch PRs apply one patch bump, and a later window starts from the new tag', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager } = setup({
    tags: [{ name: 'v0.14.0', sha: 'base' }],
    now: () => nowMs,
  })
  await addPr(repo, 1, { title: 'fix: first bug' })
  await addPr(repo, 2, { title: 'fix: second bug' })
  await addPr(repo, 3, { title: 'feat: a feature' })
  // #2's merge commit already has the bump target (0.14.1): tag directly.
  forge.state.packageJsons['merge-2'] = pkg('0.14.1')
  await manager.onPrMerged(binding, merged(1))
  await manager.onPrMerged(binding, merged(2))
  nowMs = t0 + 5 * 60_000
  await manager.tick(binding)
  assert.equal(forge.calls.tags[0].name, 'v0.14.1', 'two patch PRs do not stack')
  assert.equal(forge.calls.releases[0].tag, 'v0.14.1')

  // A PR merged after the release opens a new window; its feat bump applies to
  // the new latest tag v0.14.1 (and the release PR is opened since its merge
  // commit still has 0.14.0... no, this fixture never sets #3's package.json).
  nowMs = t0 + 6 * 60_000
  const second = await manager.onPrMerged(binding, merged(3))
  assert.notEqual(second.releaseId, repo.releasesOfWorkspace('w1')[0].releaseId)
  nowMs = t0 + 11 * 60_000
  const results = await manager.tick(binding)
  assert.equal(results[0].state, 'version_pr')
  assert.equal(results[0].tag, 'v0.15.0')
  const record = repo.releases.get(second.releaseId)
  const final = await mergeVersionPr({ repo, forge, manager, record, number: 901, mergeSha: 'release-merge-901' })
  assert.equal(final[0].state, 'released')
  assert.equal(forge.calls.releases[1].tag, 'v0.15.0')
  assert.doesNotMatch(forge.calls.releases[1].notes, /PR #1\b/, 'the second Release notes cover only its own window')
  assert.match(forge.calls.releases[1].notes, /PR #3/)
})

test('release window: release notes include an earlier no_release window merged before the release tag', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager } = setup({
    tags: [{ name: 'v0.16.0', sha: 'base' }],
    now: () => nowMs,
  })
  await addPr(repo, 86, { title: 'docs: document the release window', issue: { number: 82, title: '文档' } })
  await addPr(repo, 89, { title: 'fix: treat an unbumped window as no release', issue: { number: 88, title: '无升级窗口' } })
  forge.state.packageJsons['merge-89'] = pkg('0.16.1')

  // #86 is docs-only: its window closes without a release.
  await manager.onPrMerged(binding, merged(86))
  nowMs = t0 + 5 * 60_000
  const quiet = await manager.tick(binding)
  assert.equal(quiet[0].state, 'no_release')
  assert.equal(forge.calls.releases.length, 0)

  // #89 is a fix and lands 0.16.1: the tag range covers #86 as well.
  nowMs = t0 + 6 * 60_000
  await manager.onPrMerged(binding, merged(89))
  nowMs = t0 + 11 * 60_000
  const released = await manager.tick(binding)
  assert.equal(released[0].state, 'released')
  assert.equal(released[0].tag, 'v0.16.1')
  const notes = forge.calls.releases[0].notes
  assert.match(notes, /- PR #86: docs: document the release window \(Issue #82: 文档\)/)
  assert.match(notes, /- PR #89: fix: treat an unbumped window as no release \(Issue #88: 无升级窗口\)/)
  assert.ok(notes.indexOf('PR #86') < notes.indexOf('PR #89'), 'PRs are listed in merge order')
  assert.equal(notes.match(/PR #86\b/g).length, 1, 'each PR appears once')
})

test('release window: release notes carry a no_release window into the next release after an earlier tag', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager } = setup({
    tags: [{ name: 'v0.16.0', sha: 'base' }],
    now: () => nowMs,
  })
  forge.state.packageJsons['merge-89'] = pkg('0.16.1')
  forge.state.packageJsons['merge-92'] = pkg('0.16.2')
  await addPr(repo, 89, { title: 'fix: close the window without a release' })
  await addPr(repo, 91, { title: 'docs: a documentation change' })
  await addPr(repo, 92, { title: 'fix: next change' })

  // #89 releases v0.16.1.
  await manager.onPrMerged(binding, merged(89))
  nowMs = t0 + 5 * 60_000
  assert.equal((await manager.tick(binding))[0].state, 'released')
  assert.equal(forge.calls.releases[0].tag, 'v0.16.1')

  // #91 is docs-only: no_release, not in any tag.
  nowMs = t0 + 6 * 60_000
  await manager.onPrMerged(binding, merged(91))
  nowMs = t0 + 11 * 60_000
  assert.equal((await manager.tick(binding))[0].state, 'no_release')

  // #92 releases v0.16.2: its notes pick up the awaiting #91, but not the
  // already released v0.16.1 PR #89.
  nowMs = t0 + 12 * 60_000
  await manager.onPrMerged(binding, merged(92))
  nowMs = t0 + 17 * 60_000
  const released = await manager.tick(binding)
  assert.equal(released[0].state, 'released')
  assert.equal(released[0].tag, 'v0.16.2')
  const notes = forge.calls.releases[1].notes
  assert.match(notes, /^## v0\.16\.2/)
  assert.match(notes, /- PR #91: docs: a documentation change/)
  assert.match(notes, /- PR #92: fix: next change/)
  assert.ok(notes.indexOf('PR #91') < notes.indexOf('PR #92'), 'PRs are listed in merge order')
  assert.doesNotMatch(notes, /PR #89\b/, 'an already released PR is not listed again')
  assert.equal(notes.match(/PR #91\b/g).length, 1, 'each PR appears once')
})

test('release window: mixed feature and docs PRs bump once and the changelog lists only the visible sections', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, manager } = setup({
    tags: [{ name: 'v0.14.0', sha: 'base' }],
    now: () => nowMs,
  })
  await addPr(repo, 1, { title: 'feat(panel): a feature' })
  await addPr(repo, 2, { title: 'docs: a guide page' })
  await addPr(repo, 3, { title: 'chore: bump a dev dependency' })
  await manager.onPrMerged(binding, merged(1))
  await manager.onPrMerged(binding, merged(2))
  await manager.onPrMerged(binding, merged(3))
  nowMs = t0 + 5 * 60_000
  const results = await manager.tick(binding)
  assert.equal(results[0].tag, 'v0.15.0', 'one feature bumps the minor once')
  const record = repo.releases.get(repo.releasesOfWorkspace('w1')[0].releaseId)
  assert.match(record.changelog, /### Features\n\n\* \*\*panel:\*\* a feature \(#1\)/)
  assert.match(record.changelog, /### Documentation\n\n\* a guide page \(#2\)/)
  assert.doesNotMatch(record.changelog, /bump a dev dependency/)
})

test('release window: methods not bumped by titles do not open a release PR', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.14.0', sha: 'base' }],
    now: () => nowMs,
  })
  await addPr(repo, 1, { title: 'perf: speed up' })
  await addPr(repo, 2, { title: 'test: add coverage' })
  await addPr(repo, 3, { title: 'build: update config' })
  await addPr(repo, 4, { title: 'ci: adjust the workflow' })
  for (const number of [1, 2, 3, 4]) await manager.onPrMerged(binding, merged(number))
  nowMs = t0 + 5 * 60_000
  const results = await manager.tick(binding)
  assert.equal(results[0].state, 'no_release')
  assert.equal(runs.length, 0)
  assert.equal(forge.calls.tags.length, 0)
})

test('release window: a pending record from the declared-version flow re-derives its version from the PR titles', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  const { repo, forge, manager } = setup({
    tags: [{ name: 'v0.16.0', sha: 'base' }],
    now: () => t0 + 5 * 60_000,
  })
  forge.state.packageJsons['merge-1'] = pkg('0.16.1')
  await addPr(repo, 1, { title: 'fix: a bug' })
  // A record resolved before the title-derived rule: its version came from a
  // PR declaration and there is no changelog yet.
  await repo.releases.put('release:w1:o/r:pr:1', {
    releaseId: 'release:w1:o/r:pr:1', workspaceId: 'w1', repository: 'o/r', state: 'pending',
    openedAt: '2026-12-22T10:00:00.000Z', dueAt: '2026-12-22T10:05:00.000Z',
    items: [{ prNumber: 1, sha: 'merge-1', title: 'fix: a bug', declaredVersion: '0.17.0', bump: 'patch' }],
    version: '0.17.0', tag: 'v0.17.0', sha: 'merge-1', title: 'Release v0.17.0', notes: 'release notes',
    createdAt: 't', updatedAt: 't',
  })
  const results = await manager.tick(binding)
  assert.equal(results[0].state, 'released')
  assert.equal(results[0].tag, 'v0.16.1', 'the version is re-derived from the fix title, not the old declaration')
  assert.equal(forge.calls.tags[0].name, 'v0.16.1')
  const record = repo.releases.get('release:w1:o/r:pr:1')
  assert.equal(record.version, '0.16.1')
  assert.match(record.changelog, /### Bug Fixes\n\n\* a bug \(#1\)/)
})

test('release window: a re-delivered merge never adds the PR twice or creates a second release', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager } = setup({ tags: [{ name: 'v0.14.0', sha: 'base' }], now: () => nowMs })
  forge.state.packageJsons['merge-9'] = pkg('0.14.1')
  await addPr(repo, 9, { title: 'fix: a bug' })
  const first = await manager.onPrMerged(binding, merged(9))
  const again = await manager.onPrMerged(binding, merged(9))
  assert.equal(again.releaseId, first.releaseId)
  assert.equal(again.duplicate, true)
  assert.equal(repo.releases.get(first.releaseId).items.length, 1)

  nowMs = t0 + 5 * 60_000
  await manager.tick(binding)
  assert.equal(forge.calls.tags.length, 1)
  assert.equal(forge.calls.releases.length, 1)
  const after = await manager.onPrMerged(binding, merged(9))
  assert.equal(after.state, 'released')
  assert.equal(after.tag, 'v0.14.1')
  nowMs = t0 + 10 * 60_000
  assert.deepEqual(await manager.tick(binding), [])
  assert.equal(forge.calls.tags.length, 1)
  assert.equal(forge.calls.releases.length, 1)
})

test('release window: it applies only to merged internal PRs into the base branch and can be disabled', async () => {
  const { repo, forge, manager } = setup({ tags: [{ name: 'v0.14.0', sha: 'base' }] })
  await addPr(repo, 9, { title: 'fix: a bug' })
  assert.equal((await manager.onPrMerged({ ...binding, policy: { ...policy, release: false } }, merged(9))).reason, 'disabled')
  assert.equal((await manager.onPrMerged(binding, merged(9, { baseRef: 'release' }))).reason, 'not-base-branch')
  assert.equal((await manager.onPrMerged(binding, { kind: 'pr_opened', objectType: 'pr', number: 9, repository: 'o/r' })).reason, 'not-merged')
  await addPr(repo, 10, { title: 'fix: another bug' })
  await repo.tickets.put('w1|o/r|pr|10', { ...repo.tickets.get('w1|o/r|pr|10'), source: { kind: 'external' } })
  assert.equal((await manager.onPrMerged(binding, merged(10))).reason, 'not-internal')
  await manager.tick(binding)
  assert.equal(forge.calls.tags.length, 0)
  assert.equal(forge.calls.releases.length, 0)
})

test('release window: a platform read failure keeps the window pending and a later tick resumes', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager } = setup({
    tags: [{ name: 'v0.14.0', sha: 'base' }],
    now: () => nowMs,
    failures: { listTags: 'tags API down' },
  })
  forge.state.packageJsons['merge-9'] = pkg('0.14.1')
  await addPr(repo, 9, { title: 'fix: a bug' })
  const queued = await manager.onPrMerged(binding, merged(9))
  nowMs = t0 + 5 * 60_000
  const first = await manager.tick(binding)
  assert.equal(first[0].state, 'pending')
  assert.equal(forge.calls.tags.length, 0)
  assert.equal(repo.releases.get(queued.releaseId).state, 'pending')

  nowMs += 60_000
  const second = await manager.tick(binding)
  assert.equal(second[0].state, 'released')
  assert.equal(second[0].tag, 'v0.14.1')
  assert.equal(forge.calls.tags.length, 1)
  assert.equal(forge.calls.releases.length, 1)
})

test('release window: an interrupted Release resumes without duplicating the tag', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager } = setup({
    tags: [{ name: 'v0.14.0', sha: 'base' }],
    now: () => nowMs,
    failures: { createRelease: 'release API down' },
  })
  forge.state.packageJsons['merge-9'] = pkg('0.14.1')
  await addPr(repo, 9, { title: 'fix: a bug' })
  const queued = await manager.onPrMerged(binding, merged(9))
  nowMs = t0 + 5 * 60_000
  const first = await manager.tick(binding)
  assert.equal(first[0].state, 'tagged')
  assert.equal(forge.calls.tags.length, 1)
  assert.equal(repo.releases.get(queued.releaseId).state, 'tagged')
  assert.equal(repo.releases.get(queued.releaseId).error, 'release API down')

  nowMs += 60_000
  const second = await manager.tick(binding)
  assert.equal(second[0].state, 'released')
  assert.equal(forge.calls.tags.length, 1, 'the tag is not created twice')
  assert.equal(forge.calls.releases.length, 1)
})

test('release window: a tagged record resumed with notes from the old window-only rule gets the tag-range notes', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  const { repo, forge, manager } = setup({
    tags: [{ name: 'v0.16.0', sha: 'base' }, { name: 'v0.16.1', sha: 'merge-89' }],
    now: () => t0 + 10 * 60_000,
  })
  await repo.releases.put('release:w1:o/r:pr:86', {
    releaseId: 'release:w1:o/r:pr:86', workspaceId: 'w1', repository: 'o/r', state: 'no_release',
    openedAt: '2026-12-22T09:00:00.000Z', dueAt: '2026-12-22T09:05:00.000Z',
    items: [{ prNumber: 86, title: 'feat(release): sync window version', issueNumber: 82, issueTitle: '版本同步 PR' }],
    createdAt: 't', updatedAt: 't',
  })
  await repo.releases.put('release:w1:o/r:pr:89', {
    releaseId: 'release:w1:o/r:pr:89', workspaceId: 'w1', repository: 'o/r', state: 'tagged',
    openedAt: '2026-12-22T09:10:00.000Z', dueAt: '2026-12-22T09:15:00.000Z',
    items: [{ prNumber: 89, title: 'fix(release): close the window without a release' }],
    version: '0.16.1', tag: 'v0.16.1', sha: 'merge-89', title: 'Release v0.16.1',
    notes: '## v0.16.1\n\n- PR #89: fix(release): close the window without a release\n',
    createdAt: 't', updatedAt: 't',
  })
  const results = await manager.tick(binding)
  assert.equal(results[0].state, 'released')
  const notes = forge.calls.releases[0].notes
  assert.match(notes, /- PR #86: feat\(release\): sync window version \(Issue #82: 版本同步 PR\)/)
  assert.match(notes, /- PR #89: fix\(release\): close the window without a release/)
  assert.equal(repo.releases.get('release:w1:o/r:pr:89').notes, notes)
})

test('release window: a version taken by another commit opens a release PR for the next patch and never moves the tag', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.14.0', sha: 'base' }],
    now: () => nowMs,
  })
  await addPr(repo, 9, { title: 'feat: a feature' })
  forge.state.packageJsons['merge-9'] = pkg('0.15.0')
  const listed = forge.listTags
  let calls = 0
  forge.listTags = async () => {
    calls += 1
    const tags = await listed()
    // Another release takes v0.15.0 after this window resolved its version.
    if (calls === 2) {
      forge.state.tags.push({ name: 'v0.15.0', sha: 'other-merge' })
      return [...tags, { name: 'v0.15.0', sha: 'other-merge' }]
    }
    return tags
  }
  await manager.onPrMerged(binding, merged(9))
  nowMs = t0 + 5 * 60_000
  const results = await manager.tick(binding)
  assert.equal(results[0].state, 'version_pr')
  assert.equal(results[0].tag, 'v0.15.1')
  assert.equal(forge.calls.tags.length, 0, 'no tag is created for the taken version')
  assert.equal(runs.length, 1)
  assert.equal(runs[0].branch, 'release/v0.15.1')
  const record = repo.releases.get(repo.releasesOfWorkspace('w1')[0].releaseId)
  assert.equal(record.version, '0.15.1')
  assert.equal(record.versionPrBranch, 'release/v0.15.1')
  assert.equal(forge.state.tags.find(tag => tag.name === 'v0.15.0').sha, 'other-merge')

  const final = await mergeVersionPr({ repo, forge, manager, record, number: 901, mergeSha: 'release-merge-901', version: '0.15.1' })
  assert.equal(final[0].state, 'released')
  assert.equal(final[0].tag, 'v0.15.1')
  assert.equal(forge.calls.tags.length, 1)
  assert.equal(forge.calls.tags[0].name, 'v0.15.1')
  assert.equal(forge.state.tags.find(tag => tag.name === 'v0.15.0').sha, 'other-merge')
})

test('release window: a PR released by the earlier per-PR flow is never released twice', async () => {
  const { repo, forge, manager } = setup({ tags: [{ name: 'v0.14.0', sha: 'base' }] })
  await addPr(repo, 9, { title: 'fix: a bug' })
  await repo.releases.put('release:w1:pr:9', {
    releaseId: 'release:w1:pr:9', workspaceId: 'w1', repository: 'o/r',
    tag: 'v0.14.0', version: '0.14.0', prNumber: 9, state: 'released',
    url: 'https://x.test/old', createdAt: 't', updatedAt: 't',
  })
  const result = await manager.onPrMerged(binding, merged(9))
  assert.equal(result.state, 'released')
  assert.equal(result.tag, 'v0.14.0')
  assert.equal(forge.calls.tags.length, 0)
  assert.equal(repo.releasesOfWorkspace('w1').length, 1, 'no new window record is created')
})

test('release window: a last merge whose package.json already has the target version is tagged directly', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.14.0', sha: 'base' }],
    now: () => nowMs,
  })
  forge.state.packageJsons['merge-2'] = pkg('0.14.1')
  await addPr(repo, 1, { title: 'fix: first bug' })
  await addPr(repo, 2, { title: 'fix: second bug' })
  await manager.onPrMerged(binding, merged(1))
  await manager.onPrMerged(binding, merged(2))
  nowMs = t0 + 5 * 60_000
  const results = await manager.tick(binding)
  assert.equal(results[0].state, 'released', 'package.json already matches: tag directly')
  assert.equal(results[0].tag, 'v0.14.1')
  assert.equal(runs.length, 0, 'no release PR is opened')
  assert.deepEqual(forge.calls.tags[0], { name: 'v0.14.1', sha: 'merge-2' })
  assert.equal(repo.releases.get(repo.releasesOfWorkspace('w1')[0].releaseId).versionPrNumber, undefined)
})

test('release window: a stale package.json forces a release PR', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.14.0', sha: 'base' }],
    now: () => nowMs,
  })
  forge.state.packageJsons['merge-1'] = pkg('0.14.0')
  await addPr(repo, 1, { title: 'fix: a bug' })
  await manager.onPrMerged(binding, merged(1))
  nowMs = t0 + 5 * 60_000
  const results = await manager.tick(binding)
  assert.equal(results[0].state, 'version_pr')
  assert.equal(forge.calls.tags.length, 0)
  assert.equal(runs.length, 1)
  assert.equal(runs[0].branch, 'release/v0.14.1')

  const record = repo.releases.get(repo.releasesOfWorkspace('w1')[0].releaseId)
  const final = await mergeVersionPr({ repo, forge, manager, record, number: 910, mergeSha: 'release-merge-910', version: '0.14.1' })
  assert.equal(final[0].state, 'released')
  assert.equal(forge.calls.tags[0].name, 'v0.14.1')
  assert.equal(forge.calls.tags[0].sha, 'release-merge-910')
})

test('release window: an open release PR is reused across ticks and a restart without starting another Run', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.14.0', sha: 'base' }],
    now: () => nowMs,
  })
  await addPr(repo, 1, { title: 'fix: a bug' })
  await manager.onPrMerged(binding, merged(1))
  nowMs = t0 + 5 * 60_000
  await manager.tick(binding)
  const record = repo.releases.get(repo.releasesOfWorkspace('w1')[0].releaseId)
  assert.equal(record.state, 'version_pr')
  assert.equal(runs.length, 1)

  forge.state.branchPrs.set('release/v0.14.1', [
    { number: 920, state: 'open', url: 'https://x.test/o/r/pull/920' },
  ])
  nowMs += 30_000
  await manager.tick(binding)
  assert.equal(repo.releases.get(record.releaseId).versionPrNumber, 920)
  assert.equal(runs.length, 1, 'the open release PR is reused')

  // A restart builds a fresh manager: the durable record and the open PR are
  // still found, so no second Worker Run is started.
  let restartedStarts = 0
  const restarted = createReleaseManager({
    repo, forgeFor: () => forge, now: () => nowMs, log: () => {},
    startVersionRun: async () => { restartedStarts += 1; throw new Error('must not start another run') },
  })
  await restarted.tick(binding)
  assert.equal(restartedStarts, 0)
  assert.equal(runs.length, 1)
  assert.equal(repo.releases.get(record.releaseId).versionPrNumber, 920)

  const final = await mergeVersionPr({ repo, forge, manager: restarted, record: repo.releases.get(record.releaseId), number: 920, mergeSha: 'release-merge-920' })
  assert.equal(final[0].state, 'released')
  assert.equal(forge.calls.tags.length, 1)
})

test('release window: a release PR closed without merging retries with a fresh Worker Run', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.14.0', sha: 'base' }],
    now: () => nowMs,
  })
  await addPr(repo, 1, { title: 'fix: a bug' })
  await manager.onPrMerged(binding, merged(1))
  nowMs = t0 + 5 * 60_000
  await manager.tick(binding)
  const record = repo.releases.get(repo.releasesOfWorkspace('w1')[0].releaseId)
  assert.equal(record.state, 'version_pr')
  assert.equal(runs.length, 1)

  forge.state.branchPrs.set('release/v0.14.1', [
    { number: 960, state: 'open', url: 'https://x.test/o/r/pull/960' },
  ])
  await repo.runs.put(runs[0].runId, { ...repo.runOf(runs[0].runId), status: 'succeeded' })
  nowMs += 30_000
  await manager.tick(binding)
  assert.equal(repo.releases.get(record.releaseId).versionPrNumber, 960)

  // The human closes the release PR without merging it.
  forge.state.branchPrs.set('release/v0.14.1', [
    { number: 960, state: 'closed', url: 'https://x.test/o/r/pull/960' },
  ])
  nowMs += 30_000
  await manager.tick(binding)
  const retried = repo.releases.get(record.releaseId)
  assert.equal(retried.state, 'version_pr')
  assert.equal(retried.version, '0.14.1')
  assert.equal(retried.versionPrNumber, undefined)
  assert.equal(runs.length, 2, 'a fresh Worker Run opens a replacement release PR')
  assert.equal(runs[1].branch, 'release/v0.14.1')

  // The replacement PR uses the same fixed branch and is tagged after merge.
  forge.state.branchPrs.set('release/v0.14.1', [
    { number: 961, state: 'open', url: 'https://x.test/o/r/pull/961' },
  ])
  await repo.runs.put(runs[1].runId, { ...repo.runOf(runs[1].runId), status: 'succeeded' })
  nowMs += 30_000
  await manager.tick(binding)
  assert.equal(repo.releases.get(record.releaseId).versionPrNumber, 961)
  const final = await mergeVersionPr({ repo, forge, manager, record: repo.releases.get(record.releaseId), number: 961, mergeSha: 'release-merge-961' })
  assert.equal(final[0].state, 'released')
  assert.equal(forge.calls.tags[0].sha, 'release-merge-961')
})

test('release window: a business PR merged while a release PR is open opens a later window that waits and uses the new tag', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.14.0', sha: 'base' }],
    mergeShas: { 1: 'merge-1', 2: 'merge-2', 3: 'merge-3' },
    now: () => nowMs,
  })
  forge.state.packageJsons['merge-3'] = pkg('0.15.1')
  await addPr(repo, 1, { title: 'feat: a first feature' })
  await addPr(repo, 2, { title: 'fix: a bug' })
  await addPr(repo, 3, { title: 'fix: another bug' })
  await manager.onPrMerged(binding, merged(1))
  await manager.onPrMerged(binding, merged(2))
  nowMs = t0 + 5 * 60_000
  await manager.tick(binding)
  const first = repo.releasesOfWorkspace('w1')[0]
  assert.equal(first.state, 'version_pr')
  assert.equal(first.tag, 'v0.15.0')
  assert.equal(runs.length, 1)
  assert.equal(runs[0].branch, 'release/v0.15.0')

  // A second business PR merges while the first window's release PR is open.
  nowMs = t0 + 6 * 60_000
  const secondMerge = await manager.onPrMerged(binding, merged(3))
  assert.notEqual(secondMerge.releaseId, first.releaseId)
  assert.equal(secondMerge.state, 'queued')
  const second = repo.releases.get(secondMerge.releaseId)
  assert.equal(second.state, 'open')
  assert.deepEqual(second.items.map(item => item.prNumber), [3])

  // The later window does not resolve (or create a release PR) before the
  // earlier one has been released.
  nowMs = t0 + 11 * 60_000
  await manager.tick(binding)
  assert.equal(repo.releases.get(first.releaseId).state, 'version_pr')
  assert.equal(repo.releases.get(second.releaseId).state, 'open')
  assert.equal(runs.length, 1)

  const firstFinal = await mergeVersionPr({ repo, forge, manager, record: repo.releases.get(first.releaseId), number: 930, mergeSha: 'release-merge-930', version: '0.15.0' })
  assert.equal(firstFinal[0].state, 'released')
  assert.equal(firstFinal[0].tag, 'v0.15.0')
  const later = repo.releases.get(second.releaseId)
  assert.equal(later.state, 'released', 'the later window releases after the earlier one from the new tag v0.15.0')
  assert.equal(later.tag, 'v0.15.1')
  assert.equal(later.version, '0.15.1')
  assert.equal(later.versionPrBranch, undefined)
  assert.equal(runs.length, 1, 'the later window tags its already-matching package.json without another release PR')
  assert.equal(forge.calls.tags.length, 2)
})

test('release window: a release PR whose package.json does not have the target version never tags and comments once', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager } = setup({
    tags: [{ name: 'v0.14.0', sha: 'base' }],
    now: () => nowMs,
  })
  await addPr(repo, 1, { title: 'fix: a bug' })
  await manager.onPrMerged(binding, merged(1))
  nowMs = t0 + 5 * 60_000
  await manager.tick(binding)
  const record = repo.releases.get(repo.releasesOfWorkspace('w1')[0].releaseId)
  assert.equal(record.state, 'version_pr')

  forge.state.mergeShas[940] = 'release-merge-940'
  forge.state.packageJsons['release-merge-940'] = pkg('0.14.0')
  forge.state.branchPrs.set(record.versionPrBranch, [
    { number: 940, state: 'open', url: 'https://x.test/o/r/pull/940' },
  ])
  await manager.tick(binding)
  assert.equal(repo.releases.get(record.releaseId).versionPrNumber, 940)
  forge.state.mergeShas[940] = 'release-merge-940'
  forge.state.branchPrs.set(record.versionPrBranch, [
    { number: 940, state: 'merged', merged: true, url: 'https://x.test/o/r/pull/940' },
  ])
  await addPr(repo, 940, { branch: record.versionPrBranch, title: 'chore(release): v0.14.1' })
  await manager.onPrMerged(binding, merged(940))
  await manager.tick(binding)
  const stuck = repo.releases.get(record.releaseId)
  assert.equal(stuck.state, 'version_pr')
  assert.match(stuck.error, /package\.json/)
  assert.equal(forge.calls.tags.length, 0, 'never tag a commit whose package.json is not the release version')
  assert.equal(forge.calls.comments.length, 1)
  assert.match(forge.calls.comments[0].body, /package\.json/)
  await manager.tick(binding)
  assert.equal(forge.calls.comments.length, 1, 'the mismatch comment is not repeated')
  assert.equal(forge.calls.tags.length, 0)
})

test('release window: a version taken before the release PR merges restarts via the next available version', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.14.0', sha: 'base' }],
    now: () => nowMs,
  })
  await addPr(repo, 1, { title: 'fix: a bug' })
  await manager.onPrMerged(binding, merged(1))
  nowMs = t0 + 5 * 60_000
  await manager.tick(binding)
  const record = repo.releases.get(repo.releasesOfWorkspace('w1')[0].releaseId)
  assert.equal(record.state, 'version_pr')
  assert.equal(record.tag, 'v0.14.1')

  forge.state.mergeShas[950] = 'release-merge-950'
  forge.state.packageJsons['release-merge-950'] = pkg('0.14.1')
  forge.state.branchPrs.set(record.versionPrBranch, [
    { number: 950, state: 'open', url: 'https://x.test/o/r/pull/950' },
  ])
  await manager.tick(binding)
  // Another release takes v0.14.1 before this release PR is merged.
  forge.state.tags.push({ name: 'v0.14.1', sha: 'other-merge' })
  forge.state.branchPrs.set(record.versionPrBranch, [
    { number: 950, state: 'merged', merged: true, url: 'https://x.test/o/r/pull/950' },
  ])
  await addPr(repo, 950, { branch: record.versionPrBranch, title: 'chore(release): v0.14.1' })
  await manager.onPrMerged(binding, merged(950))
  await manager.tick(binding)
  const next = repo.releases.get(record.releaseId)
  assert.equal(next.state, 'version_pr')
  assert.equal(next.version, '0.14.2')
  assert.equal(next.tag, 'v0.14.2')
  assert.equal(next.versionPrBranch, 'release/v0.14.2')
  assert.equal(forge.calls.tags.length, 0)
  assert.equal(runs.length, 2, 'a new release PR is prepared for the next patch')
  assert.equal(runs[1].branch, 'release/v0.14.2')
  assert.equal(forge.state.tags.find(tag => tag.name === 'v0.14.1').sha, 'other-merge')
  const replay = await manager.onPrMerged(binding, merged(950))
  assert.equal(replay.ignoredReleasePr, true, 'a replayed merge of the superseded release PR does not advance the new target')
  assert.equal(repo.releases.get(record.releaseId).version, '0.14.2')
})

test('release window: an exhausted release PR for a no-bump window closes as no_release and no longer blocks the next window', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.16.0', sha: 'base' }],
    now: () => nowMs,
  })
  forge.state.packageJsons['merge-89'] = pkg('0.16.1')
  await repo.releases.put('release:w1:o/r:pr:86', {
    releaseId: 'release:w1:o/r:pr:86', workspaceId: 'w1', repository: 'o/r', state: 'version_pr',
    openedAt: '2026-12-22T10:00:00.000Z', dueAt: '2026-12-22T10:05:00.000Z',
    items: [{ prNumber: 86, sha: 'merge-86', title: 'docs: a doc', bump: 'none' }],
    version: '0.16.1', tag: 'v0.16.1', sha: 'merge-86', title: 'Release v0.16.1', notes: 'release notes',
    versionPrBranch: 'release/v0.16.1', versionPrAttempts: 3,
    error: 'release PR #87 was closed without merging', createdAt: 't', updatedAt: 't',
  })
  await addPr(repo, 89, { title: 'fix: a bug' })
  nowMs = t0 + 2 * 60_000
  const later = await manager.onPrMerged(binding, merged(89))
  assert.equal(later.state, 'queued')

  nowMs = t0 + 7 * 60_000
  const results = await manager.tick(binding)
  const dead = repo.releases.get('release:w1:o/r:pr:86')
  assert.equal(dead.state, 'no_release')
  assert.equal(results[0].state, 'no_release')
  const released = repo.releases.get(later.releaseId)
  assert.equal(released.state, 'released')
  assert.equal(released.version, '0.16.1')
  assert.equal(forge.calls.tags.length, 1)
  assert.deepEqual(forge.calls.tags[0], { name: 'v0.16.1', sha: 'merge-89' })
  assert.equal(forge.calls.releases.length, 1)
  assert.equal(forge.calls.releases[0].tag, 'v0.16.1')
  assert.equal(runs.length, 0, 'the merged commit already has the target: no release PR')
})

test('release window: an exhausted release PR for a bump becomes blocked, frees its reservation and does not block later windows', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.16.0', sha: 'base' }],
    now: () => nowMs,
  })
  forge.state.packageJsons['merge-89'] = pkg('0.16.1')
  forge.state.branchPrs.set('release/v0.16.2', [
    { number: 87, state: 'closed', url: 'https://x.test/o/r/pull/87' },
  ])
  await repo.releases.put('release:w1:o/r:pr:86', {
    releaseId: 'release:w1:o/r:pr:86', workspaceId: 'w1', repository: 'o/r', state: 'version_pr',
    openedAt: '2026-12-22T10:00:00.000Z', dueAt: '2026-12-22T10:05:00.000Z',
    items: [{ prNumber: 86, sha: 'merge-86', title: 'fix: a bug', bump: 'patch' }],
    version: '0.16.2', tag: 'v0.16.2', sha: 'merge-86', title: 'Release v0.16.2', notes: 'release notes',
    versionPrBranch: 'release/v0.16.2', versionPrNumber: 87, versionPrAttempts: 3,
    error: 'release PR #87 was closed without merging', createdAt: 't', updatedAt: 't',
  })
  await addPr(repo, 89, { title: 'fix: another bug' })
  nowMs = t0 + 2 * 60_000
  const later = await manager.onPrMerged(binding, merged(89))
  assert.equal(later.state, 'queued')

  nowMs = t0 + 7 * 60_000
  const results = await manager.tick(binding)
  const dead = repo.releases.get('release:w1:o/r:pr:86')
  assert.equal(dead.state, 'blocked')
  assert.equal(dead.error, 'release PR #87 was closed without merging')
  assert.equal(results[0].state, 'blocked')
  const released = repo.releases.get(later.releaseId)
  assert.equal(released.state, 'released')
  assert.equal(released.version, '0.16.1')
  assert.equal(forge.calls.tags.length, 1)
  assert.deepEqual(forge.calls.tags[0], { name: 'v0.16.1', sha: 'merge-89' })
  assert.equal(forge.calls.releases.length, 1)
  assert.equal(runs.length, 0)
})

test('release window: a blocked window frees its reservation so the next window releases the derived version directly', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.16.0', sha: 'base' }],
    now: () => nowMs,
  })
  forge.state.packageJsons['merge-89'] = pkg('0.16.1')
  await addPr(repo, 89, { title: 'fix: a bug' })
  nowMs = t0 + 2 * 60_000
  const later = await manager.onPrMerged(binding, merged(89))
  assert.equal(later.state, 'queued')
  // A later record still reserves 0.16.1 in version_pr, so this window's
  // derived 0.16.1 cannot be taken: it targets the next available patch.
  await repo.releases.put('release:w1:o/r:pr:86', {
    releaseId: 'release:w1:o/r:pr:86', workspaceId: 'w1', repository: 'o/r', state: 'version_pr',
    openedAt: '2026-12-22T10:00:00.000Z', dueAt: '2026-12-22T10:05:00.000Z',
    items: [{ prNumber: 86, sha: 'merge-86', title: 'fix: a bug', bump: 'patch' }],
    version: '0.16.1', tag: 'v0.16.1', sha: 'merge-86', title: 'Release v0.16.1', notes: 'release notes',
    versionPrBranch: 'release/v0.16.1', versionPrAttempts: 3,
    error: 'release PR #87 was closed without merging', createdAt: 't', updatedAt: 't',
  })

  nowMs = t0 + 7 * 60_000
  const results = await manager.tick(binding)
  assert.equal(results[0].state, 'blocked', 'the earlier exhausted record blocks first')
  const blocked = repo.releases.get('release:w1:o/r:pr:86')
  assert.equal(blocked.state, 'blocked')
  const laterRecord = repo.releases.get(later.releaseId)
  assert.equal(laterRecord.state, 'released', 'blocked frees 0.16.1 for the later window')
  assert.equal(laterRecord.version, '0.16.1')
  assert.equal(laterRecord.versionPrBranch, undefined)
  assert.equal(forge.calls.tags.length, 1)
  assert.deepEqual(forge.calls.tags[0], { name: 'v0.16.1', sha: 'merge-89' })
  assert.equal(runs.length, 0)
})

// ---- service integration: a polled pr_merged event queues into the release window ----

function fakeSubprocess(calls, { packageVersion = '0.15.0' } = {}) {
  return {
    spawn({ argv }) {
      calls.push(argv)
      const command = argv.join(' ')
      let out = ''
      if (command.includes('api user')) out = JSON.stringify({ login: 'bot' })
      else if (command.includes(`issues?state=open`)) out = '[]'
      else if (command.includes('/issues?state=all')) out = '[]'
      else if (command.includes('/issues/comments')) out = '[]'
      else if (command.includes('/pulls/comments')) out = '[]'
      else if (command.includes('/pulls/9/reviews')) out = '[]'
      else if (command.includes('/contents/package.json')) out = JSON.stringify({ name: 'x', version: packageVersion.trim() })
      else if (command.includes('/tags?')) out = JSON.stringify([{ name: 'v0.14.0', commit: { sha: 'old' } }])
      else if (command.includes('git/refs')) out = '{}'
      else if (command.includes('release create')) out = 'https://x.test/o/r/releases/v0.15.0\n'
      else if (command.includes('release view')) return { done: Promise.resolve({ exitCode: 1 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: 'HTTP 404' }) } } }
      else if (command.includes('/pulls/9')) out = JSON.stringify({ merge_commit_sha: 'merge-sha' })
      else if (command.includes('/issues/9')) out = JSON.stringify({ number: 9, title: 'p', state: 'closed', body: '' })
      const handle = {
        done: Promise.resolve({ exitCode: 0 }),
        collected: { stdout: { readFrom: () => ({ text: out }) }, stderr: { readFrom: () => ({ text: '' }) } },
      }
      return handle
    },
  }
}

test('service integration: a polled pr_merged event queues in the release window and ticks into one tag and Release', async () => {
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
  const config = { pollIntervalMs: 0, readinessPollMs: 0, workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github', releaseWindowMs: 60000 }] }
  const service = await createService({ ctx, config, log: () => {}, adapters: new Map() })
  await service.syncBindings()
  const binding = service.repo.bindingOf('w1')
  assert.equal(binding.policy.release, undefined, 'release defaults to on when not configured')
  assert.equal(binding.policy.releaseWindowMs, 60000)

  const prTicket = {
    ticketId: 'w1|o/r|pr|9', workspaceId: 'w1', objectType: 'pr', number: 9, repository: 'o/r',
    state: 'tracking', title: 'feat: 导出 PDF 功能', body: '实现导出\n\nCloses #7', labels: [],
    source: { kind: 'run', runId: 'r1' }, links: [], externalState: 'open', baseRef: 'main',
    headRef: 'agent/issue-7', branch: 'agent/issue-7', createdAt: 't', updatedAt: 't',
  }
  await service.repo.tickets.put(prTicket.ticketId, prTicket)
  await service.ingest(binding, {
    kind: 'pr_merged', objectType: 'pr', number: 9, repository: 'o/r',
    merged: true, mergedBy: 'owner', baseRef: 'main', state: 'closed',
    version: '2026-12-21T00:00:00Z', providerEventId: 'poll:github:pr:9:pr_merged:v',
    labels: [], title: prTicket.title, body: prTicket.body,
  })
  const open = service.repo.releasesOfWorkspace('w1').find(record => Array.isArray(record.items))
  assert.equal(open.state, 'open')
  assert.equal(open.items.length, 1)
  assert.equal(open.items[0].prNumber, 9)
  assert.equal(calls.some(argv => argv.join(' ').includes('git/refs')), false, 'no tag before the window closes')

  // Force the window due and let the manager tick it.
  await service.repo.releases.put(open.releaseId, { ...open, dueAt: new Date(Date.now() - 1000).toISOString() })
  const results = await service.releases.tick(binding)
  assert.equal(results[0].state, 'released')
  assert.equal(results[0].tag, 'v0.15.0')
  const record = service.repo.releases.get(open.releaseId)
  assert.equal(record.state, 'released')
  assert.ok(calls.some(argv => argv.join(' ').includes('git/refs')), 'tag created through gh api')
  assert.ok(calls.some(argv => argv.join(' ').includes('release create v0.15.0')))
})

test('service integration: a mismatched window schedules a release Worker Run instead of tagging', async () => {
  const calls = []
  const domain = memoryDomain()
  const ctx = {
    get(name) {
      if (name === 'subprocess') return fakeSubprocess(calls, { packageVersion: '0.14.0' })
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
  const config = { pollIntervalMs: 0, readinessPollMs: 0, workspaces: [{ workspacePath: '/tmp/w1', repository: 'o/r', forge: 'github', releaseWindowMs: 60000, maxConcurrency: 1 }] }
  const service = await createService({ ctx, config, log: () => {}, adapters: new Map() })
  await service.syncBindings()
  const binding = service.repo.bindingOf('w1')
  await service.repo.runs.put('run-occupied', {
    runId: 'run-occupied', workspaceId: 'w1', ticketId: 'w1|o/r|issue|1', triggerEventIds: [],
    sessionId: '', status: 'running', purpose: 'work', branch: 'agent/issue-1', startedAt: 't',
  })
  const prTicket = {
    ticketId: 'w1|o/r|pr|9', workspaceId: 'w1', objectType: 'pr', number: 9, repository: 'o/r',
    state: 'tracking', title: 'feat: 导出 PDF 功能', body: '实现导出\n\nCloses #7', labels: [],
    source: { kind: 'run', runId: 'r1' }, links: [], externalState: 'open', baseRef: 'main',
    headRef: 'agent/issue-7', branch: 'agent/issue-7', createdAt: 't', updatedAt: 't',
  }
  await service.repo.tickets.put(prTicket.ticketId, prTicket)
  await service.ingest(binding, {
    kind: 'pr_merged', objectType: 'pr', number: 9, repository: 'o/r',
    merged: true, mergedBy: 'owner', baseRef: 'main', state: 'closed',
    version: '2026-12-21T00:00:00Z', providerEventId: 'poll:github:pr:9:pr_merged:v2',
    labels: [], title: prTicket.title, body: prTicket.body,
  })
  const open = service.repo.releasesOfWorkspace('w1').find(record => Array.isArray(record.items))
  await service.repo.releases.put(open.releaseId, { ...open, dueAt: new Date(Date.now() - 1000).toISOString() })
  const results = await service.releases.tick(binding)
  assert.equal(results[0].state, 'version_pr')
  assert.equal(results[0].tag, 'v0.15.0')
  assert.equal(calls.some(argv => argv.join(' ').includes('git/refs')), false, 'no tag before the release PR merges')
  const record = service.repo.releases.get(open.releaseId)
  assert.equal(record.state, 'version_pr')
  assert.equal(record.versionPrBranch, 'release/v0.15.0')
  const releaseRuns = service.repo.runsOfWorkspace('w1').filter(run => run.releaseId === record.releaseId)
  assert.equal(releaseRuns.length, 1)
  assert.equal(releaseRuns[0].purpose, 'release')
  assert.equal(releaseRuns[0].branch, 'release/v0.15.0')
  assert.equal(releaseRuns[0].status, 'queued')
  assert.equal(record.versionPrRunId, releaseRuns[0].runId)
})
