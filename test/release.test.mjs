import test from 'node:test'
import assert from 'node:assert/strict'
import { createRepo } from '../lib/store/repo.js'
import {
  parseVersion, normalizeVersion, formatTag, compareVersions, isValidVersion, releaseNotes,
  highestBump, bumpVersion, releaseWindowMsOf, nextAvailableVersion,
  DEFAULT_RELEASE_WINDOW_MS, createReleaseManager, releaseBranchFor, isReleaseBranch,
  parseConventionalTitle, bumpFromTitle, changelogEntry, CHANGELOG_SECTIONS, CONVENTIONAL_TYPES,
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
async function addPr(repo, number, { title = `PR ${number}`, body = `PR ${number}`, issue = null, baseRef = 'main', source = 'run' } = {}) {
  const pr = {
    ticketId: `w1|o/r|pr|${number}`, workspaceId: 'w1', objectType: 'pr', number, repository: 'o/r',
    state: 'closed', title, body, labels: [], source: { kind: source, runId: 'r1' }, links: [],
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

/**
 * A fake platform for the release manager. `files` is a list of version-file
 * reads: the release core must never read one (the latest tag is the version
 * baseline), so any getFile call is recorded and fails the test that asserts
 * it.
 */
function fakeForge({ tags = [], mergeShas = {}, branchPrs = {}, refusedFiles = true } = {}) {
  const calls = { tags: [], releases: [], comments: [], files: [], findPrForBranch: [] }
  const state = {
    tags: tags.map(tag => ({ ...tag })), releases: new Map(),
    branchPrs: new Map(Object.entries(branchPrs).map(([branch, list]) => [branch, list.map(pr => ({ ...pr }))])),
    mergeShas: { ...mergeShas },
    prFacts: new Map(),
    createTagFailure: null,
    createTagPostFailure: false,
    listTagsFailures: 0,
    listTagsFailuresAfterTag: 0,
    listTagsHold: null,
    listTagsEntered: null,
  }
  const forge = {
    calls,
    state,
    async getFile(repo, path, ref) {
      calls.files.push({ repo, path, ref })
      if (refusedFiles) throw new Error(`release core must not read ${path} at ${ref}`)
      return null
    },
    async getMergeCommit(repo, number) {
      return state.mergeShas[number] ?? `merge-${number}`
    },
    async findPrForBranch(repo, branch) {
      calls.findPrForBranch.push(branch)
      return (state.branchPrs.get(branch) ?? []).map(pr => ({ ...pr }))
    },
    async viewPr(repo, number) {
      for (const list of state.branchPrs.values()) {
        const pr = list.find(item => item.number === number)
        if (pr) return { ...pr, ...(state.prFacts.get(number) ?? {}) }
      }
      return null
    },
    async listTags() {
      state.listTagsEntered?.()
      if (state.listTagsHold) await state.listTagsHold
      if (state.listTagsFailures > 0) {
        state.listTagsFailures -= 1
        throw new Error('tag list unavailable')
      }
      return state.tags.map(tag => ({ ...tag }))
    },
    async createTag(repo, input) {
      if (state.createTagFailure) { const error = new Error(state.createTagFailure); state.createTagFailure = null; throw error }
      calls.tags.push(input)
      state.tags.push({ name: input.name, sha: input.sha })
      if (state.createTagPostFailure) {
        state.createTagPostFailure = false
        state.listTagsFailures += state.listTagsFailuresAfterTag
        throw new Error('tag create response lost')
      }
      return { name: input.name, sha: input.sha }
    },
    async createRelease(repo, input) {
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
      return { id: calls.comments.length, url: 'c' }
    },
  }
  return forge
}

function setup(options = {}) {
  const repo = createRepo(memoryDomain())
  const forge = fakeForge(options)
  let nowMs = options.start ?? Date.parse('2026-12-27T10:00:00.000Z')
  const runs = []
  const manager = createReleaseManager({
    repo, forgeFor: () => forge, now: () => nowMs, log: () => {},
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
      return { runId: run.runId }
    },
  })
  return { repo, forge, manager, runs, clock: { set: value => { nowMs = value }, advance: ms => { nowMs += ms }, now: () => nowMs } }
}

/** The newest release record of the workspace. */
function latestRecord(repo) {
  const records = [...repo.releases.entries()].map(([, r]) => r)
  return records.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.releaseId).localeCompare(String(b.releaseId))).at(-1)
}

/** Open the first release PR for the current round, then return the record. */
async function confirmReleasePush(env, runId, headSha, branch = 'release/main') {
  const callId = `push:${runId}:${headSha}`
  if (env.repo.calls.get(callId)) return
  await env.repo.calls.put(callId, {
    callId, workspaceId: binding.workspaceId, runId, toolName: 'superagent_push',
    argumentsDigest: 'x', expectedExternal: { branch, headSha }, status: 'confirmed',
    receipt: { branch, headSha }, createdAt: 't',
  })
}

async function settleReleasePr(env, number, target = binding) {
  const record = latestRecord(env.repo)
  const running = (record.versionPrRunId && env.runs.find(run => run.runId === record.versionPrRunId && run.status === 'queued'))
    ?? env.runs.find(run => run.releaseId === record.releaseId && run.status === 'queued')
  assert.ok(running, 'a release PR worker run was scheduled')
  await env.repo.runs.put(running.runId, { ...running, status: 'succeeded' })
  const branch = record.versionPrBranch ?? releaseBranchFor('main')
  await confirmReleasePush(env, running.runId, `head-${number}`, branch)
  const list = env.forge.state.branchPrs.get(branch) ?? []
  env.forge.state.branchPrs.set(branch, [
    ...list.filter(pr => pr.number !== number),
    { number, state: 'open', url: `https://x.test/o/r/pull/${number}`, headRefName: branch, headRefOid: `head-${number}`, baseRefName: 'main' },
  ])
  await env.manager.tick(target)
  return env.repo.releases.get(record.releaseId)
}

/** Mark the open release PR as merged and deliver its merge event. */
async function mergeReleasePr(env, { record, number, mergeSha, target = binding }) {
  const branch = record.versionPrBranch ?? releaseBranchFor('main')
  await confirmReleasePush(env, record.versionPrRunId, `head-${number}`, branch)
  const list = env.forge.state.branchPrs.get(branch) ?? []
  env.forge.state.branchPrs.set(branch, list.map(pr => pr.number === number ? { ...pr, state: 'merged', merged: true, headRefOid: `head-${number}` } : pr))
  env.forge.state.mergeShas[number] = mergeSha
  await env.manager.onPrMerged(target, merged(number, { headRef: branch, headSha: `head-${number}` }))
  return await env.manager.tick(target)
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
  assert.equal(parseConventionalTitle('feat: change\n\nBREAKING CHANGE: changed').breaking, false,
    'only the title is read; a BREAKING CHANGE footer in the body is not support')
  assert.equal(parseConventionalTitle('add a feature').conventional, false)
  assert.equal(parseConventionalTitle('add a feature').type, null)
  assert.equal(parseConventionalTitle('unknown: a thing').conventional, true)
  assert.equal(parseConventionalTitle('unknown: a thing').type, null, 'only the listed types are recognised')
  assert.deepEqual(CONVENTIONAL_TYPES, ['feat', 'fix', 'docs', 'chore', 'refactor', 'perf', 'test', 'build', 'ci', 'style', 'revert'])
})

test('bump derivation: feat is minor, fix and perf are patch, breaking is major, everything else is none', () => {
  assert.equal(bumpFromTitle('feat: add a feature'), 'minor')
  assert.equal(bumpFromTitle('feat(panel): add a feature'), 'minor')
  assert.equal(bumpFromTitle('fix: a bug'), 'patch')
  assert.equal(bumpFromTitle('perf: speed up'), 'patch')
  assert.equal(bumpFromTitle('docs: update the guide'), 'none')
  assert.equal(bumpFromTitle('chore: tidy up'), 'none')
  assert.equal(bumpFromTitle('refactor: extract a module'), 'none')
  assert.equal(bumpFromTitle('test: add tests'), 'none')
  assert.equal(bumpFromTitle('build: update config'), 'none')
  assert.equal(bumpFromTitle('ci: adjust workflow'), 'none')
  assert.equal(bumpFromTitle('feat!: breaking'), 'major')
  assert.equal(bumpFromTitle('fix!: breaking fix'), 'major')
  assert.equal(bumpFromTitle('feat: change\n\nBREAKING CHANGE: changed'), 'minor',
    'the footer is not read; the title has no ! so the bump is the type default')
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
  assert.equal(bumpVersion('1.2.3', 'patch'), '1.2.4')
  assert.equal(bumpVersion(null, 'patch'), '0.0.1')
  assert.equal(bumpVersion('0.14.0', 'none'), '0.14.1')
  assert.equal(bumpVersion('bad', 'patch'), null)
})

test('nextAvailableVersion skips existing tags and versions reserved by another window', () => {
  assert.equal(nextAvailableVersion('0.15.0', { tags: [], reserved: [] }), '0.15.0')
  assert.equal(nextAvailableVersion('0.15.0', { tags: [{ name: 'v0.15.0' }], reserved: [] }), '0.15.1')
  assert.equal(nextAvailableVersion('0.15.0', { tags: [{ name: 'v0.15.0' }, { name: 'v0.15.1' }], reserved: [] }), '0.15.2')
  assert.equal(nextAvailableVersion('0.15.0', { tags: [], reserved: ['0.15.0'] }), '0.15.1')
  assert.equal(nextAvailableVersion('bad', {}), null)
})

test('CHANGELOG sections follow release-please ordering: breaking first, then features, fixes, performance, reverts, docs; hidden types omitted', () => {
  assert.deepEqual(CHANGELOG_SECTIONS.filter(section => !section.hidden).map(section => section.type), ['feat', 'fix', 'perf', 'revert', 'docs'])
  assert.equal(CHANGELOG_SECTIONS.find(section => section.type === 'perf').section, 'Performance Improvements')
  const entry = changelogEntry({
    version: '0.15.0', date: '2026-12-27',
    items: [
      { number: 1, title: 'feat(panel): a feature' },
      { number: 2, title: 'fix: a bug' },
      { number: 3, title: 'perf: speed up' },
      { number: 4, title: 'docs: update the guide' },
      { number: 5, title: 'chore: tidy up' },
      { number: 6, title: 'feat!: breaking change' },
    ],
  })
  assert.match(entry, /^## 0\.15\.0 \(2026-12-27\)/)
  assert.match(entry, /### ⚠ BREAKING CHANGES\n\n\* breaking change \(#6\)/)
  assert.match(entry, /### Features\n\n\* \*\*panel:\*\* a feature \(#1\)\n\n### Bug Fixes/)
  assert.match(entry, /### Performance Improvements\n\n\* speed up \(#3\)/)
  assert.match(entry, /### Documentation\n\n\* update the guide \(#4\)/)
  assert.doesNotMatch(entry, /tidy up/)
  assert.ok(entry.indexOf('BREAKING CHANGES') < entry.indexOf('### Features'))
  assert.ok(entry.indexOf('### Features') < entry.indexOf('### Bug Fixes'))
})

test('release notes list every PR once in merge order with its linked Issue', () => {
  const notes = releaseNotes({
    tag: 'v0.15.0',
    items: [
      { number: 86, title: 'docs: document the release window', issue: { number: 82, title: '文档' } },
      { number: 89, title: 'fix: treat an unbumped window as no release' },
    ],
  })
  assert.match(notes, /^## v0\.15\.0/)
  assert.match(notes, /- PR #86: docs: document the release window \(Issue #82: 文档\)/)
  assert.match(notes, /- PR #89: fix: treat an unbumped window as no release/)
  assert.ok(notes.indexOf('PR #86') < notes.indexOf('PR #89'))
})

test('release window defaults: 5 minutes, an explicit per-workspace override and 0 for immediate releases', () => {
  assert.equal(DEFAULT_RELEASE_WINDOW_MS, 5 * 60 * 1000)
  assert.equal(releaseWindowMsOf({ policy: {} }), DEFAULT_RELEASE_WINDOW_MS)
  assert.equal(releaseWindowMsOf({ policy: { releaseWindowMs: 0 } }), 0)
  assert.equal(releaseWindowMsOf({ policy: { releaseWindowMs: 60000 } }), 60000)
})

test('release branch: one fixed branch per base branch; the legacy version branch is also a release branch', () => {
  assert.equal(releaseBranchFor('main'), 'release/main')
  assert.equal(releaseBranchFor('develop'), 'release/develop')
  assert.equal(isReleaseBranch('release/main'), true)
  assert.equal(isReleaseBranch('release/v0.15.0'), true)
  assert.equal(isReleaseBranch('agent/issue-1'), false)
  assert.equal(isReleaseBranch('release/'), false)
})

test('release window: a docs-only window closes as no_release without a release PR, tag or Release', async () => {
  const env = setup({ tags: [{ name: 'v0.14.0', sha: 'base' }] })
  const { repo, forge, manager, clock } = env
  await addPr(repo, 1, { title: 'docs: a guide page' })
  await manager.onPrMerged(binding, merged(1))
  clock.advance(5 * 60_000)
  const results = await manager.tick(binding)
  assert.equal(results[0].state, 'no_release')
  assert.equal(forge.calls.tags.length, 0)
  assert.equal(forge.calls.releases.length, 0)
  assert.equal(env.runs.length, 0, 'no Worker Run for a no-release window')
  assert.equal(forge.calls.files.length, 0, 'the release core never reads a version file')
})

test('release window: no package.json project — the latest tag is the baseline and only CHANGELOG + tag are produced', async () => {
  // A Go/Java/Python/Docker style repository without package.json: the fake
  // forge throws if the core tries to read any file. The release must still
  // succeed: compute from the tag, open a release PR, and tag its merge.
  const env = setup({ tags: [{ name: 'v1.4.0', sha: 'base' }] })
  const { repo, forge, manager, clock } = env
  await addPr(repo, 1, { title: 'feat: add a Go command' })
  await manager.onPrMerged(binding, merged(1))
  clock.advance(5 * 60_000)
  const ticked = await manager.tick(binding)
  assert.equal(ticked[0].state, 'version_pr')
  assert.equal(ticked[0].tag, 'v1.5.0')
  const record = latestRecord(repo)
  assert.equal(record.versionPrBranch, 'release/main')
  assert.equal(record.changelog.includes('add a Go command'), true)
  assert.equal(env.runs.length, 1)
  assert.equal(forge.calls.files.length, 0, 'never reads package.json or any version file')

  const settled = await settleReleasePr(env, 501)
  assert.equal(settled.versionPrNumber, 501)
  const final = await mergeReleasePr(env, { record: settled, number: 501, mergeSha: 'release-merge-501' })
  assert.equal(final[0].state, 'released')
  assert.equal(final[0].tag, 'v1.5.0')
  assert.deepEqual(forge.calls.tags[0], { name: 'v1.5.0', sha: 'release-merge-501' })
  assert.equal(forge.calls.releases.length, 1)
  assert.equal(forge.calls.files.length, 0)
})

test('release window: a perf PR bumps the patch and appears in Performance Improvements', async () => {
  const env = setup({ tags: [{ name: 'v0.14.0', sha: 'base' }] })
  const { repo, manager, clock } = env
  await addPr(repo, 1, { title: 'perf: speed up the poller' })
  await manager.onPrMerged(binding, merged(1))
  clock.advance(5 * 60_000)
  await manager.tick(binding)
  const record = latestRecord(repo)
  assert.equal(record.version, '0.14.1')
  assert.match(record.changelog, /### Performance Improvements\n\n\* speed up the poller \(#1\)/)
})

test('release window: the release PR is updated in place (same branch and PR) as later business PRs merge', async () => {
  const env = setup({ tags: [{ name: 'v0.14.0', sha: 'base' }] })
  const { repo, manager, clock, runs } = env
  await addPr(repo, 1, { title: 'feat: a first feature' })
  await manager.onPrMerged(binding, merged(1))
  clock.advance(5 * 60_000)
  await manager.tick(binding)
  let record = latestRecord(repo)
  assert.equal(record.version, '0.15.0')
  assert.equal(record.versionPrBranch, 'release/main')
  assert.equal(runs.length, 1)
  record = await settleReleasePr(env, 700)
  assert.equal(record.versionPrNumber, 700)
  assert.equal(runs.length, 1, 'the current release PR starts no further run')

  // A second business PR merges while the release PR is open: it joins the
  // SAME window and the SAME release branch, never a second window.
  clock.advance(60_000)
  await addPr(repo, 2, { title: 'fix: a later fix' })
  const joined = await manager.onPrMerged(binding, merged(2))
  assert.equal(joined.releaseId, record.releaseId)
  assert.equal(joined.state, 'queued')
  assert.equal([...repo.releases.entries()].length, 1, 'still one release window')

  clock.advance(60_000)
  await manager.tick(binding)
  record = repo.releases.get(record.releaseId)
  assert.equal(record.version, '0.15.0', 'a fix adds no bump but joins the same version')
  assert.equal(record.versionPrBranch, 'release/main', 'the same fixed branch is reused')
  assert.equal(record.versionPrNumber, 700, 'the same open PR is still the round PR')
  assert.equal(runs.length, 2, 'a Worker Run updates the SAME release PR')
  assert.equal(runs[1].branch, 'release/main')
  assert.match(record.changelog, /a later fix \(#2\)/)

  // The Worker updates the PR and it is merged: the tag covers both PRs.
  record = await settleReleasePr(env, 700)
  assert.equal(record.versionPrNumber, 700)
  assert.equal(runs.length, 2, 'no extra run after the Worker updated the PR')
})

test('release window: a continuously updated release PR never exhausts the retry limit', async () => {
  const env = setup({ tags: [{ name: 'v0.14.0', sha: 'base' }] })
  const { repo, manager, clock } = env
  const shortLimit = { ...binding, policy: { ...policy, retryLimit: 2 } }
  await addPr(repo, 1, { title: 'feat: a first feature' })
  await manager.onPrMerged(shortLimit, merged(1))
  clock.advance(5 * 60_000)
  await manager.tick(shortLimit)
  let record = await settleReleasePr(env, 760, shortLimit)
  assert.equal(record.versionPrNumber, 760)

  // More than retryLimit successful refreshes: each one is a new Worker Run
  // on the same PR, and none of them may be counted as a retry.
  for (const number of [2, 3, 4]) {
    clock.advance(60_000)
    await addPr(repo, number, { title: `fix: fix ${number}` })
    await manager.onPrMerged(shortLimit, merged(number))
    await manager.tick(shortLimit)
    const run = env.runs[env.runs.length - 1]
    await repo.runs.put(run.runId, { ...run, status: 'succeeded' })
    await manager.tick(shortLimit)
    record = repo.releases.get(record.releaseId)
    assert.equal(record.state, 'version_pr')
    assert.equal(record.versionPrNumber, 760, 'the same release PR is still the one being updated')
    assert.equal(record.versionPrAttempts, 0, 'a covered release PR starts the next refresh with a clean retry budget')
  }
})

test('release window: a later feat recomputes the target version and updates the same release PR', async () => {
  const env = setup({ tags: [{ name: 'v0.14.0', sha: 'base' }] })
  const { repo, manager, clock, runs } = env
  await addPr(repo, 1, { title: 'fix: a bug' })
  await manager.onPrMerged(binding, merged(1))
  clock.advance(5 * 60_000)
  await manager.tick(binding)
  let record = await settleReleasePr(env, 710)
  assert.equal(record.version, '0.14.1')

  clock.advance(60_000)
  await addPr(repo, 2, { title: 'feat: a later feature' })
  await manager.onPrMerged(binding, merged(2))
  await manager.tick(binding)
  record = repo.releases.get(record.releaseId)
  assert.equal(record.version, '0.15.0', 'the target is recomputed from the latest tag and all pending titles')
  assert.equal(record.versionPrNumber, 710)
  assert.equal(runs.length, 2)

  record = await settleReleasePr(env, 710)
  assert.equal(record.version, '0.15.0')
  assert.match(record.changelog, /^## 0\.15\.0/)
  assert.match(record.changelog, /a later feature \(#2\)/)
  assert.match(record.changelog, /a bug \(#1\)/)
})

test('release window: when a business PR merges after the release PR merged, the plugin refuses to tag a stale PR and opens a corrective one', async () => {
  const env = setup({ tags: [{ name: 'v0.14.0', sha: 'base' }] })
  const { repo, forge, manager, clock, runs } = env
  await addPr(repo, 1, { title: 'feat: a first feature' })
  await manager.onPrMerged(binding, merged(1))
  clock.advance(5 * 60_000)
  await manager.tick(binding)
  let record = await settleReleasePr(env, 720)
  assert.equal(record.version, '0.15.0')

  // A later business PR merges BEFORE the human merges the release PR. The
  // update run was not delivered yet; the release PR snapshot covers only #1.
  await addPr(repo, 2, { title: 'fix: a later fix' })
  await manager.onPrMerged(binding, merged(2))
  assert.equal(forge.calls.tags.length, 0)
  await mergeReleasePr(env, { record, number: 720, mergeSha: 'merge-720' })
  assert.equal(forge.calls.tags.length, 0, 'a release PR that does not cover the pending scope is never tagged')

  record = repo.releases.get(record.releaseId)
  assert.notEqual(record.state, 'released')
  assert.equal(record.versionPrBranch, 'release/main')
  assert.equal(runs.length, 2, 'a corrective Worker Run prepares a new release PR')
  assert.match(record.error, /without covering the pending release scope/)
  assert.equal(forge.calls.comments.length, 1)
  assert.match(forge.calls.comments[0].body, /corrective release PR/)

  // The corrective PR covers both PRs and releases v0.15.0.
  record = await settleReleasePr(env, 721)
  const final = await mergeReleasePr(env, { record, number: 721, mergeSha: 'merge-721' })
  assert.equal(final[0].state, 'released')
  assert.equal(final[0].tag, 'v0.15.0')
  assert.deepEqual(forge.calls.tags[0], { name: 'v0.15.0', sha: 'merge-721' })
  const notes = forge.calls.releases[0].notes
  assert.match(notes, /PR #1/)
  assert.match(notes, /PR #2/)
})

test('release window: release PR close without merging retries on the fixed branch and reuses the same PR number when it reopens', async () => {
  const env = setup({ tags: [{ name: 'v0.14.0', sha: 'base' }] })
  const { repo, forge, manager, clock, runs } = env
  await addPr(repo, 1, { title: 'fix: a bug' })
  await manager.onPrMerged(binding, merged(1))
  clock.advance(5 * 60_000)
  await manager.tick(binding)
  let record = await settleReleasePr(env, 730)
  assert.equal(record.versionPrNumber, 730)

  forge.state.branchPrs.set('release/main', [{ number: 730, state: 'closed', url: 'u730' }])
  clock.advance(30_000)
  await manager.tick(binding)
  record = repo.releases.get(record.releaseId)
  assert.equal(record.state, 'version_pr')
  assert.equal(record.versionPrBranch, 'release/main')
  assert.equal(runs.length, 2, 'a fresh Worker Run retries the fixed branch')
  assert.equal(runs[1].branch, 'release/main')
})

test('release window: a release PR whose version is already below the latest tag is never tagged; a corrective patch is prepared', async () => {
  const env = setup({ tags: [{ name: 'v0.14.0', sha: 'base' }] })
  const { repo, forge, manager, clock, runs } = env
  await addPr(repo, 1, { title: 'fix: a bug' })
  await manager.onPrMerged(binding, merged(1))
  clock.advance(5 * 60_000)
  await manager.tick(binding)
  let record = await settleReleasePr(env, 740)
  assert.equal(record.version, '0.14.1')

  // Another release created v0.14.1 on a different commit in the meantime.
  forge.state.tags.push({ name: 'v0.14.1', sha: 'other-commit' })
  await mergeReleasePr(env, { record, number: 740, mergeSha: 'merge-740' })
  assert.equal(forge.calls.tags.length, 0, 'a tag is never moved or duplicated')
  record = repo.releases.get(record.releaseId)
  assert.equal(record.state, 'version_pr')
  assert.equal(record.version, '0.14.2')
  assert.equal(runs.length, 2)
  assert.match(forge.calls.comments[0].body, /No tag was created; a corrective release PR for v0\.14\.2/)
})

test('release window: after the retry limit the round becomes blocked, names the reason, and can be recovered idempotently', async () => {
  const env = setup({ tags: [{ name: 'v0.14.0', sha: 'base' }] })
  const { repo, forge, manager, clock } = env
  const limited = { ...binding, policy: { ...policy, retryLimit: 1 } }
  await addPr(repo, 1, { title: 'feat: a feature' })
  await manager.onPrMerged(limited, merged(1))
  clock.advance(5 * 60_000)
  await manager.tick(limited)
  let record = latestRecord(repo)
  assert.equal(record.versionPrBranch, 'release/main')
  const opened = await settleReleasePr(env, 750, limited)
  // A business PR merges while the release PR is open and the Worker is sent
  // to refresh the PR; the human merges the old snapshot before it lands, so
  // the merged release PR does not cover #2. The refresh run is the one
  // retry this limit allows.
  await addPr(repo, 2, { title: 'fix: a late fix' })
  await manager.onPrMerged(limited, merged(2))
  await manager.tick(limited)
  await mergeReleasePr(env, { record: repo.releases.get(opened.releaseId), number: 750, mergeSha: 'merge-750', target: limited })
  record = repo.releases.get(record.releaseId)
  // retryLimit: 1 means the first correction is already exhausted.
  assert.equal(record.state, 'blocked')
  assert.match(record.error, /without covering the pending release scope/)
  assert.equal(forge.calls.tags.length, 0)
  const commentsBefore = forge.calls.comments.length
  assert.ok(commentsBefore >= 1)
  // Repeated ticks never add another comment and keep the round blocked.
  await manager.tick(limited)
  await manager.tick(limited)
  assert.equal(forge.calls.comments.length, commentsBefore, 'the same SHA/reason is never commented twice')

  // Operator recovery: idempotent, returns the round to be recomputed.
  const recovered = await manager.recoverRelease(record.releaseId)
  assert.equal(recovered.recovered, true)
  const again = await manager.recoverRelease(record.releaseId)
  assert.equal(again.recovered, false)
  assert.equal(again.reason, 'not-blocked')
  const after = repo.releases.get(record.releaseId)
  assert.equal(after.state, 'pending')
  assert.equal(after.versionPrAttempts, 0)
  assert.equal(after.error, undefined)
})

test('release window: a release with no matching package.json version file still tags from the tag baseline after a correction', async () => {
  const env = setup({ tags: [{ name: 'v2.0.0', sha: 'base' }] })
  const { repo, forge, manager, clock } = env
  await addPr(repo, 1, { title: 'feat!: a breaking change' })
  await manager.onPrMerged(binding, merged(1))
  clock.advance(5 * 60_000)
  await manager.tick(binding)
  let record = latestRecord(repo)
  assert.equal(record.version, '3.0.0')
  record = await settleReleasePr(env, 760)
  const final = await mergeReleasePr(env, { record, number: 760, mergeSha: 'merge-760' })
  assert.equal(final[0].state, 'released')
  assert.equal(final[0].tag, 'v3.0.0')
  assert.match(forge.calls.releases[0].notes, /BREAKING|breaking change/)
})

test('release window: one active release PR at most — two PRs merged in different windows still share the release PR', async () => {
  const env = setup({ tags: [{ name: 'v0.14.0', sha: 'base' }] })
  const { repo, manager, clock, runs } = env
  await addPr(repo, 1, { title: 'feat: a first feature' })
  await manager.onPrMerged(binding, merged(1))
  clock.advance(5 * 60_000)
  await manager.tick(binding)
  assert.equal(runs.length, 1)
  const first = latestRecord(repo)

  // A business PR merges after the window closed but before a human merges
  // the release PR: it joins the same open round, no new window.
  clock.advance(60_000)
  await addPr(repo, 2, { title: 'fix: a second fix' })
  const second = await manager.onPrMerged(binding, merged(2))
  assert.equal(second.releaseId, first.releaseId)
  assert.equal([...repo.releases.entries()].length, 1)
  assert.equal(latestRecord(repo).versionPrBranch, 'release/main')
})

test('release window: a release PR merge ends the round; a later business PR starts a new round from the new tag', async () => {
  const env = setup({ tags: [{ name: 'v0.14.0', sha: 'base' }] })
  const { repo, forge, manager, clock } = env
  await addPr(repo, 1, { title: 'feat: a first feature' })
  await manager.onPrMerged(binding, merged(1))
  clock.advance(5 * 60_000)
  await manager.tick(binding)
  let record = await settleReleasePr(env, 770)
  const final = await mergeReleasePr(env, { record, number: 770, mergeSha: 'merge-770' })
  assert.equal(final[0].state, 'released')
  assert.equal(final[0].tag, 'v0.15.0')
  assert.equal(forge.calls.tags.length, 1)

  // Next round: baseline is now v0.15.0.
  clock.advance(60_000)
  await addPr(repo, 2, { title: 'fix: a later fix' })
  await manager.onPrMerged(binding, merged(2))
  clock.advance(5 * 60_000)
  await manager.tick(binding)
  const next = latestRecord(repo)
  assert.notEqual(next.releaseId, record.releaseId)
  assert.equal(next.version, '0.15.1')
  assert.equal(next.versionPrBranch, 'release/main')
  assert.equal(next.versionPrNumber, undefined, 'a fresh round starts a new release PR')
})

test('release window: a PR merged into another base branch or by an external author is not released', async () => {
  const env = setup({ tags: [{ name: 'v0.14.0', sha: 'base' }] })
  const { repo, manager, clock } = env
  await addPr(repo, 1, { title: 'feat: a feature', baseRef: 'other' })
  const other = await manager.onPrMerged(binding, merged(1, { baseRef: 'other' }))
  assert.equal(other.state, 'skipped')
  await addPr(repo, 2, { title: 'feat: an external feature', source: 'external' })
  const external = await manager.onPrMerged(binding, merged(2))
  assert.equal(external.state, 'skipped')
  clock.advance(5 * 60_000)
  assert.deepEqual(await manager.tick(binding), [])
})

test('release window: re-delivering a merged PR event never releases a PR twice', async () => {
  const env = setup({ tags: [{ name: 'v0.14.0', sha: 'base' }] })
  const { repo, manager, clock } = env
  await addPr(repo, 1, { title: 'feat: a feature' })
  await manager.onPrMerged(binding, merged(1))
  const duplicate = await manager.onPrMerged(binding, merged(1))
  assert.equal(duplicate.state, 'queued')
  assert.equal(duplicate.duplicate, true)
  await manager.tick(binding)
  const record = latestRecord(repo)
  assert.deepEqual(record.items.map(item => item.prNumber), [1])
  clock.advance(5 * 60_000)
})

test('release window: restore after restart resumes from the durable record instead of duplicating the release PR', async () => {
  const env = setup({ tags: [{ name: 'v0.14.0', sha: 'base' }] })
  const { repo, forge, manager, clock, runs } = env
  await addPr(repo, 1, { title: 'fix: a bug' })
  await manager.onPrMerged(binding, merged(1))
  clock.advance(5 * 60_000)
  await manager.tick(binding)
  const record = latestRecord(repo)
  assert.equal(record.state, 'version_pr')
  assert.equal(runs.length, 1)

  // A new process (new manager instance over the same repo) keeps waiting on
  // the queued run and does not start another one.
  const restarted = createReleaseManager({
    repo, forgeFor: () => forge, now: () => clock.now(), log: () => {},
    startVersionRun: async () => { throw new Error('must not start another run') },
  })
  await restarted.tick(binding)
  assert.equal(runs.length, 1)
  assert.equal(repo.releases.get(record.releaseId).versionPrRunId, runs[0].runId)
})

test('release window: a PR whose title is not conventional contributes no bump and a docs-only window closes no_release', async () => {
  const env = setup({ tags: [{ name: 'v0.14.0', sha: 'base' }] })
  const { repo, manager, clock } = env
  await addPr(repo, 1, { title: '修复严重的内存泄漏' })
  await manager.onPrMerged(binding, merged(1))
  clock.advance(5 * 60_000)
  const results = await manager.tick(binding)
  assert.equal(results[0].state, 'no_release')
})

test('release window: notes pick up PRs from an earlier no_release window and never list an already released PR again', async () => {
  const env = setup({ tags: [{ name: 'v0.16.0', sha: 'base' }] })
  const { repo, forge, manager, clock } = env
  await addPr(repo, 89, { title: 'fix: close the window without a release' })
  await addPr(repo, 91, { title: 'docs: a documentation change' })
  await addPr(repo, 92, { title: 'fix: next change' })

  await manager.onPrMerged(binding, merged(89))
  clock.advance(5 * 60_000)
  await manager.tick(binding)
  let record = latestRecord(repo)
  record = await (async () => {
    const run = env.runs.find(item => item.releaseId === record.releaseId && item.status === 'queued')
    await repo.runs.put(run.runId, { ...run, status: 'succeeded' })
    forge.state.branchPrs.set('release/main', [{ number: 780, state: 'open', url: 'u780', headRefName: 'release/main', baseRefName: 'main' }])
    await manager.tick(binding)
    return repo.releases.get(record.releaseId)
  })()
  const firstFinal = await mergeReleasePr(env, { record, number: 780, mergeSha: 'merge-780' })
  assert.equal(firstFinal[0].state, 'released')
  assert.equal(firstFinal[0].tag, 'v0.16.1')

  clock.advance(60_000)
  await manager.onPrMerged(binding, merged(91))
  clock.advance(5 * 60_000)
  assert.equal((await manager.tick(binding))[0].state, 'no_release')

  clock.advance(60_000)
  await manager.onPrMerged(binding, merged(92))
  clock.advance(5 * 60_000)
  await manager.tick(binding)
  record = latestRecord(repo)
  record = await (async () => {
    const run = env.runs.find(item => item.releaseId === record.releaseId && item.status === 'queued')
    await repo.runs.put(run.runId, { ...run, status: 'succeeded' })
    forge.state.branchPrs.set('release/main', [
      { number: 780, state: 'merged', merged: true, url: 'u780', headRefName: 'release/main', baseRefName: 'main' },
      { number: 781, state: 'open', url: 'u781', headRefName: 'release/main', baseRefName: 'main' },
    ])
    await manager.tick(binding)
    return repo.releases.get(record.releaseId)
  })()
  const secondFinal = await mergeReleasePr(env, { record, number: 781, mergeSha: 'merge-781' })
  assert.equal(secondFinal[0].state, 'released')
  assert.equal(secondFinal[0].tag, 'v0.16.2')
  const notes = forge.calls.releases[1].notes
  assert.match(notes, /^## v0\.16\.2/)
  assert.match(notes, /- PR #91: docs: a documentation change/)
  assert.match(notes, /- PR #92: fix: next change/)
  assert.ok(notes.indexOf('PR #91') < notes.indexOf('PR #92'))
  assert.doesNotMatch(notes, /PR #89\b/, 'an already released PR is not listed again')
  assert.equal(notes.match(/PR #91\b/g).length, 1, 'each PR appears once')
})

test('release window: nobody has bumped and a tag exists — version is the next patch from the latest tag, never a reserved tag', async () => {
  const env = setup({ tags: [{ name: 'v0.14.0', sha: 'base' }] })
  const { repo, manager, clock } = env
  await addPr(repo, 1, { title: 'fix: a bug' })
  await manager.onPrMerged(binding, merged(1))
  clock.advance(5 * 60_000)
  const results = await manager.tick(binding)
  assert.equal(results[0].state, 'version_pr')
  assert.equal(results[0].tag, 'v0.14.1')
})

test('release window service seam: the release manager is created with a startVersionRun callback and a tag/release forge', async () => {
  const repo = createRepo(memoryDomain())
  const forge = fakeForge({ tags: [{ name: 'v0.14.0', sha: 'base' }], mergeShas: { 1: 'merge-1' } })
  let starts = 0
  let nowMs = Date.parse('2026-12-27T10:00:00.000Z')
  const manager = createReleaseManager({
    repo, forgeFor: () => forge, log: () => {}, now: () => nowMs,
    startVersionRun: async () => { starts += 1; return { runId: 'r' } },
  })
  await addPr(repo, 1, { title: 'fix: a bug' })
  await manager.onPrMerged(binding, merged(1))
  nowMs += 5 * 60_000
  await manager.tick(binding)
  assert.equal(starts, 1)
})

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

test('release window: the polling path never tags a merged release PR whose refresh Run is still queued', async () => {
  // 10:00 fix merge (target v0.37.1) -> 10:05 release PR -> 10:06 feat! merge
  // (target v1.0.0) -> 10:07 refresh Run queued -> 10:08 the old release PR is
  // merged by a human -> 10:09 the poll finds it merged (no merge event).
  const env = setup({ tags: [{ name: 'v0.37.0', sha: 'base' }] })
  const { repo, forge, manager, clock, runs } = env
  await addPr(repo, 1, { title: 'fix: a bug' })
  await manager.onPrMerged(binding, merged(1))
  clock.advance(5 * 60_000)
  await manager.tick(binding)
  let record = await settleReleasePr(env, 790)
  assert.equal(record.version, '0.37.1')
  assert.equal(runs.length, 1)

  await addPr(repo, 2, { title: 'feat!: break the API' })
  await manager.onPrMerged(binding, merged(2))
  await manager.tick(binding)
  record = repo.releases.get(record.releaseId)
  assert.equal(record.version, '1.0.0')
  assert.equal(runs.length, 2, 'a refresh Run is scheduled for the new target')
  assert.equal(runs[1].status, 'queued')

  // The human merges the OLD release PR snapshot; the poll sees it merged.
  forge.state.branchPrs.set('release/main', [{ number: 790, state: 'merged', merged: true, url: 'u790', headRefName: 'release/main', headRefOid: 'head-790', baseRefName: 'main' }])
  forge.state.mergeShas[790] = 'merge-790'
  await manager.tick(binding)

  assert.equal(forge.calls.tags.length, 0, 'never tag a release PR merged before its refresh Run finished')
  record = repo.releases.get(record.releaseId)
  assert.notEqual(record.state, 'released')
  assert.equal(record.version, '1.0.0')
  assert.match(record.error, /without covering the pending release scope/)
  assert.equal(record.versionPrNumber, undefined, 'a corrective PR is prepared for the same target version')
  assert.equal(runs.length, 3)
})

test('release window: a release PR merged with a different head than the Worker pushed is corrected, not tagged', async () => {
  const env = setup({ tags: [{ name: 'v0.37.0', sha: 'base' }] })
  const { repo, forge, manager, clock, runs } = env
  await addPr(repo, 1, { title: 'fix: a bug' })
  await manager.onPrMerged(binding, merged(1))
  clock.advance(5 * 60_000)
  await manager.tick(binding)
  let record = await settleReleasePr(env, 791)
  const run = runs[0]
  await repo.calls.put(`push:${run.runId}:x`, {
    callId: `push:${run.runId}:x`, workspaceId: 'w1', runId: run.runId, toolName: 'superagent_push',
    argumentsDigest: 'x', expectedExternal: { branch: 'release/main', headSha: 'worker-head' },
    status: 'confirmed', receipt: { branch: 'release/main', headSha: 'worker-head' }, createdAt: 't',
  })
  // The merged PR's head is not the head the Worker's confirmed push left.
  forge.state.branchPrs.set('release/main', [
    { number: 791, state: 'merged', merged: true, url: 'u791', headRefName: 'release/main', headRefOid: 'someone-else', baseRefName: 'main' },
  ])
  await manager.onPrMerged(binding, merged(791, { headRef: 'release/main', headSha: 'someone-else' }))
  await manager.tick(binding)
  assert.equal(forge.calls.tags.length, 0)
  record = repo.releases.get(record.releaseId)
  assert.match(record.error, /not the head the release Worker pushed/)
})

test('release window: a business PR merged while a tick is reading tags joins the window after the tick and is never lost', async () => {
  const env = setup({ tags: [{ name: 'v0.14.0', sha: 'base' }] })
  const { repo, forge, manager, clock } = env
  await addPr(repo, 1, { title: 'feat: a first feature' })
  await manager.onPrMerged(binding, merged(1))
  clock.advance(5 * 60_000)
  const hold = deferred()
  const entered = deferred()
  forge.state.listTagsHold = hold.promise
  forge.state.listTagsEntered = entered.resolve
  const ticking = manager.tick(binding)
  // Once the tick is waiting on the tag listing, deliver a merge event.
  await entered.promise
  forge.state.listTagsEntered = null
  await addPr(repo, 2, { title: 'fix: a later fix' })
  const merging = manager.onPrMerged(binding, merged(2))
  hold.resolve()
  forge.state.listTagsHold = null
  await Promise.all([ticking, merging])
  const record = latestRecord(repo)
  assert.deepEqual(record.items.map(item => item.prNumber), [1, 2], 'the concurrent merge is not overwritten')
  assert.equal(record.version, '0.15.0')
})

test('release window: a tag created before a restart (lost response) is verified and released without bumping again', async () => {
  const env = setup({ tags: [{ name: 'v0.37.0', sha: 'base' }] })
  const { repo, forge, manager, clock, runs } = env
  await addPr(repo, 1, { title: 'fix: a bug' })
  await manager.onPrMerged(binding, merged(1))
  clock.advance(5 * 60_000)
  await manager.tick(binding)
  const record = await settleReleasePr(env, 792)
  // The tag is created on the platform but the response is lost; the tag
  // listing is also unavailable for the rest of this attempt (process stops).
  forge.state.createTagPostFailure = true
  forge.state.listTagsFailuresAfterTag = 1
  await mergeReleasePr(env, { record, number: 792, mergeSha: 'merge-792' })
  assert.equal(forge.state.tags.some(tag => tag.name === 'v0.37.1' && tag.sha === 'merge-792'), true)
  let after = repo.releases.get(record.releaseId)
  assert.notEqual(after.state, 'released')

  // A new process resumes from the durable record and the remote facts.
  const restarted = createReleaseManager({
    repo, forgeFor: () => forge, now: () => clock.now(), log: () => {},
    startVersionRun: async () => { throw new Error('must not start another run') },
  })
  await restarted.tick(binding)
  after = repo.releases.get(record.releaseId)
  assert.equal(after.state, 'released')
  assert.equal(after.tag, 'v0.37.1')
  assert.equal(after.version, '0.37.1', 'the existing tag is not used as the next baseline')
  assert.equal(forge.calls.tags.filter(tag => tag.name === 'v0.37.1').length, 1, 'the tag is created once')
  assert.equal(forge.state.tags.some(tag => tag.name === 'v0.37.2'), false)
  assert.equal(runs.length, 1, 'no new release PR run is started')
  assert.equal(forge.calls.releases.length, 1)
})

test('release window: a blocked window covered by a later release is superseded and can never be recovered to publish again', async () => {
  const env = setup({ tags: [{ name: 'v0.37.0', sha: 'base' }] })
  const { repo, forge, manager, clock } = env
  const limited = { ...binding, policy: { ...policy, retryLimit: 1 } }
  await addPr(repo, 1, { title: 'feat: a first feature' })
  await addPr(repo, 2, { title: 'fix: a second fix' })
  await manager.onPrMerged(limited, merged(1))
  clock.advance(5 * 60_000)
  await manager.tick(limited)
  const first = latestRecord(repo)
  await manager.onPrMerged(limited, merged(2))
  await manager.tick(limited)
  // Merge the release PR before its refresh Run lands: the round blocks.
  await mergeReleasePr(env, { record: repo.releases.get(first.releaseId), number: 793, mergeSha: 'merge-793', target: limited })
  assert.equal(repo.releases.get(first.releaseId).state, 'blocked')

  // A later PR opens a new window that covers #1/#2/#3 and releases.
  clock.advance(60_000)
  await addPr(repo, 3, { title: 'fix: a third fix' })
  await manager.onPrMerged(limited, merged(3))
  clock.advance(5 * 60_000)
  await manager.tick(limited)
  const second = latestRecord(repo)
  let record = await settleReleasePr(env, 794, limited)
  const final = await mergeReleasePr(env, { record, number: 794, mergeSha: 'merge-794', target: limited })
  assert.equal(final[0].state, 'released')
  assert.equal(final[0].tag, 'v0.38.0')
  assert.deepEqual(forge.calls.tags.map(tag => tag.name), ['v0.38.0'])

  // The blocked window is superseded: recovery refuses and no second release happens.
  const old = repo.releases.get(first.releaseId)
  assert.equal(old.state, 'superseded')
  const recovered = await manager.recoverRelease(first.releaseId)
  assert.equal(recovered.recovered, false)
  await manager.tick(limited)
  assert.equal(forge.calls.tags.length, 1, 'the already released PRs are never published again')
  assert.equal(forge.calls.releases.length, 1)
  assert.equal(latestRecord(repo).releaseId, second.releaseId)
})

test('release window: a merged release PR freezes its scope so a later business PR starts the next window', async () => {
  const env = setup({ tags: [{ name: 'v0.14.0', sha: 'base' }] })
  const { repo, manager, clock } = env
  await addPr(repo, 1, { title: 'feat: a first feature' })
  await manager.onPrMerged(binding, merged(1))
  clock.advance(5 * 60_000)
  await manager.tick(binding)
  const first = latestRecord(repo)
  await settleReleasePr(env, 795)
  // The release PR merge event freezes the scope before the next tick.
  const branchList = env.forge.state.branchPrs.get('release/main')
  env.forge.state.branchPrs.set('release/main', branchList.map(pr => pr.number === 795 ? { ...pr, state: 'merged', merged: true } : pr))
  env.forge.state.mergeShas[795] = 'merge-795'
  await manager.onPrMerged(binding, merged(795, { headRef: 'release/main', headSha: 'head-795' }))
  const frozen = repo.releases.get(first.releaseId)
  assert.equal(frozen.versionPrMerged, true)
  assert.equal(frozen.frozenVersion, '0.15.0')
  assert.deepEqual(frozen.frozenItemPrs, [1])
  assert.equal(frozen.versionPrRunId, 'run-release-1', 'the Worker Run id is kept for snapshot verification')

  // A PR merged after the freeze does not join the frozen (already merged) window.
  await addPr(repo, 2, { title: 'fix: a later fix' })
  const joined = await manager.onPrMerged(binding, merged(2))
  assert.notEqual(joined.releaseId, first.releaseId)
  assert.equal(repo.releases.get(first.releaseId).items.length, 1)
  await manager.tick(binding)
  const released = repo.releases.get(first.releaseId)
  assert.equal(released.state, 'released')
  assert.deepEqual(env.forge.calls.tags.map(tag => tag.name), ['v0.15.0'])
})

async function openPatchRelease() {
  const env = setup({ tags: [{ name: 'v0.37.0', sha: 'base' }] })
  await addPr(env.repo, 1, { title: 'fix: initial bug' })
  await env.manager.onPrMerged(binding, merged(1))
  env.clock.advance(DEFAULT_RELEASE_WINDOW_MS)
  await env.manager.tick(binding)
  const record = await settleReleasePr(env, 810)
  assert.equal(record.version, '0.37.1')
  return env
}

async function recordReleasePush(env, runId, headSha) {
  const branch = 'release/main'
  const callId = 'push:' + runId + ':' + headSha
  await env.repo.calls.put(callId, {
    callId, workspaceId: binding.workspaceId, runId, toolName: 'superagent_push',
    argumentsDigest: 'x', expectedExternal: { branch, headSha }, status: 'confirmed',
    receipt: { branch, headSha }, createdAt: 't',
  })
}

async function deliverReleaseMerge(env, number, headSha) {
  const branch = 'release/main'
  const list = env.forge.state.branchPrs.get(branch) ?? []
  env.forge.state.branchPrs.set(branch, [
    ...list.filter(pr => pr.number !== number),
    { number, state: 'merged', merged: true, headRefName: branch, headRefOid: headSha },
  ])
  env.forge.state.mergeShas[number] = 'merge-' + number
  await env.manager.onPrMerged(binding, merged(number, { headRef: branch, headSha }))
  await env.manager.tick(binding)
}

test('release integrity: a failed refresh dispatch cannot certify an old release PR', async () => {
  const env = await openPatchRelease()
  const { repo, forge, clock, runs } = env
  await recordReleasePush(env, runs[0].runId, 'head-810')
  env.manager = createReleaseManager({
    repo, forgeFor: () => forge, now: clock.now,
    startVersionRun: async () => { throw new Error('queue unavailable') },
  })
  await addPr(repo, 2, { title: 'feat!: incompatible API' })
  await env.manager.onPrMerged(binding, merged(2))
  await env.manager.tick(binding)
  assert.match(latestRecord(repo).error, /queue unavailable/)
  await deliverReleaseMerge(env, 810, 'head-810')
  assert.deepEqual(forge.calls.tags, [], 'the only successful run prepared v0.37.1')
})

test('release integrity: a correction includes the breaking PR that arrived before the merge event', async () => {
  const env = await openPatchRelease()
  const { repo, forge, manager, runs } = env
  await recordReleasePush(env, runs[0].runId, 'head-810')
  await addPr(repo, 2, { title: 'feat!: incompatible API' })
  await manager.onPrMerged(binding, merged(2))
  // No tick between the two merge events.
  await deliverReleaseMerge(env, 810, 'head-810')
  assert.equal(forge.calls.tags.length, 0)
  const correction = latestRecord(repo)
  assert.deepEqual(correction.prItemPrs, [1, 2])
  const run = repo.runOf(correction.versionPrRunId)
  await recordReleasePush(env, run.runId, 'head-811')
  await repo.runs.put(run.runId, { ...run, status: 'succeeded' })
  // The human merges the correction before the next timer poll.
  await deliverReleaseMerge(env, 811, 'head-811')
  assert.deepEqual(forge.calls.tags.map(t => t.name), ['v1.0.0'])
})

test('release integrity: a create_pr receipt also pins the head when the tool pushed the branch', async () => {
  const env = await openPatchRelease()
  const { repo, forge, runs } = env
  const runId = runs[0].runId
  const callId = 'pr:' + runId + ':x'
  await repo.calls.put(callId, {
    callId, workspaceId: binding.workspaceId, runId, toolName: 'superagent_create_pr',
    argumentsDigest: 'x', expectedExternal: { branch: 'release/main', base: 'main', headSha: 'head-810' },
    status: 'confirmed', receipt: { prNumber: 810, url: 'u810', headSha: 'head-810' }, createdAt: 't',
  })
  await deliverReleaseMerge(env, 810, 'different-head')
  assert.deepEqual(forge.calls.tags, [], 'the worker prepared a different head')
})

test('release integrity: a moved tag cannot be published after a failed platform Release', async () => {
  const env = await openPatchRelease()
  const { repo, forge, clock, runs } = env
  await recordReleasePush(env, runs[0].runId, 'head-810')
  const original = forge.createRelease
  forge.createRelease = async () => { throw new Error('temporary failure') }
  await deliverReleaseMerge(env, 810, 'head-810')
  assert.equal(latestRecord(repo).state, 'tagged')
  forge.createRelease = original
  forge.state.tags.find(t => t.name === 'v0.37.1').sha = 'different-commit'
  const resumed = createReleaseManager({ repo, forgeFor: () => forge, now: clock.now })
  await resumed.tick(binding)
  assert.deepEqual(forge.calls.releases, [], 'the remote tag no longer identifies the frozen commit')
  assert.notEqual(latestRecord(repo).state, 'released')
})

test('release integrity: a release merged into a different base cannot be tagged for main', async () => {
  const env = await openPatchRelease()
  const { manager, forge, runs } = env
  await recordReleasePush(env, runs[0].runId, 'head-810')
  forge.state.branchPrs.set('release/main', [{
    number: 810, state: 'merged', merged: true, headRefName: 'release/main',
    headRefOid: 'head-810', baseRefName: 'staging',
  }])
  forge.state.mergeShas[810] = 'staging-commit'
  await manager.onPrMerged(binding, merged(810, {
    headRef: 'release/main', headSha: 'head-810', baseRef: 'staging',
  }))
  await manager.tick(binding)
  assert.deepEqual(forge.calls.tags, [], 'no release was merged into main')
})

test('release integrity: a merged release PR without a confirmed Worker push head is never tagged', async () => {
  const env = await openPatchRelease()
  const { repo, forge, runs } = env
  // The Worker pushed with a bare `git push`: there is no receipt that pins
  // the head it prepared.
  for (const call of env.repo.allCalls()) {
    if (call.runId === runs[0].runId) await repo.calls.delete(call.callId)
  }
  await deliverReleaseMerge(env, 810, 'head-810')
  assert.deepEqual(forge.calls.tags, [], 'a head that was never confirmed is not certified')
  assert.match(latestRecord(repo).error, /confirmed head|pending release scope/)
})

test('release integrity: the polling path also refuses a release merged into a different base', async () => {
  const env = await openPatchRelease()
  const { forge, manager, runs } = env
  await recordReleasePush(env, runs[0].runId, 'head-810')
  forge.state.branchPrs.set('release/main', [{
    number: 810, state: 'merged', merged: true, headRefName: 'release/main',
    headRefOid: 'head-810', baseRefName: 'staging',
  }])
  forge.state.mergeShas[810] = 'staging-commit'
  await manager.tick(binding)
  assert.deepEqual(forge.calls.tags, [], 'the polling path refuses a release merged into staging')
})

test('release integrity: a merge event missing its target branch evidence is not tagged', async () => {
  const env = await openPatchRelease()
  const { forge, manager, runs } = env
  await recordReleasePush(env, runs[0].runId, 'head-810')
  forge.state.branchPrs.set('release/main', [{
    number: 810, state: 'merged', merged: true, headRefName: 'release/main',
    headRefOid: 'head-810', baseRefName: 'main',
  }])
  forge.state.mergeShas[810] = 'merge-810'
  // The event carries no base branch at all: fail closed instead of guessing.
  const event = merged(810, { headRef: 'release/main', headSha: 'head-810' })
  delete event.baseRef
  await manager.onPrMerged(binding, event)
  await manager.tick(binding)
  assert.deepEqual(forge.calls.tags, [])
})
