import test from 'node:test'
import assert from 'node:assert/strict'
import { createRepo } from '../lib/store/repo.js'
import { createService } from '../lib/core/service.js'
import {
  parseVersion, parseVersionFile, formatTag, compareVersions, isValidVersion, releaseNotes,
  checkPreMergeVersion, classifyBump, highestBump, bumpVersion, releaseWindowMsOf,
  DEFAULT_RELEASE_WINDOW_MS, createReleaseManager, checkCommitVersion, nextAvailableVersion, releaseBranchFor,
  checkVersionBump, isReleaseVersionBranch, preMergeVersionComment,
  isDocumentationPath, isDocumentationOnly,
} from '../lib/core/release.js'
import { versionFixEvent, VERSION_EVENT_KIND } from '../lib/core/readiness.js'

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

function fakeForge({ tags = [], mergeShas = {}, versions = {}, defaultVersion = '0.14.1', failures = {} } = {}) {
  const calls = { tags: [], releases: [], comments: [], files: [] }
  const state = {
    tags: tags.map(tag => ({ ...tag })), releases: new Map(), branchPrs: new Map(),
    mergeShas: { ...mergeShas }, versions: { ...versions }, defaultVersion,
    packageJsons: {}, defaultPackageJson: null,
  }
  const forge = {
    calls,
    state,
    async getFile(repo, path, ref) {
      calls.files.push({ repo, path, ref })
      if (failures.getFile) throw new Error(failures.getFile)
      if (path === 'package.json') {
        if (ref in state.packageJsons) return state.packageJsons[ref]
        return state.defaultPackageJson
      }
      if (ref in state.versions) return state.versions[ref]
      return state.defaultVersion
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
 * Drive a window through its version sync PR: the fake platform gets the
 * Worker's commit, the open PR, then its merge event, and the manager tags it.
 */
async function mergeVersionPr({ repo, forge, manager, record, nowMs = () => {}, number = 900, version = record.version, packageVersion = version, mergeSha = `release-merge-${number}` } = {}) {
  forge.state.mergeShas[number] = mergeSha
  forge.state.versions[mergeSha] = version
  forge.state.packageJsons[mergeSha] = JSON.stringify({ name: 'x', version: packageVersion })
  forge.state.branchPrs.set(record.versionPrBranch, [
    { number, state: 'open', url: `https://x.test/o/r/pull/${number}`, headRefOid: `head-${number}` },
  ])
  // The Worker Run finished and opened the PR.
  const running = [...repo.runsOfWorkspace('w1')].find(run => run.releaseId === record.releaseId && run.status === 'queued')
  if (running) await repo.runs.put(running.runId, { ...running, status: 'succeeded' })
  nowMs()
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
  nowMs()
  return await manager.tick(binding)
}

test('version helpers: v0.0.0 semver parsing, ordering and tag formatting', () => {
  assert.deepEqual(parseVersion('0.2.1'), { major: 0, minor: 2, patch: 1 })
  assert.equal(parseVersion('v0.2.1'), null)
  assert.equal(parseVersion('1.2'), null)
  assert.equal(parseVersion('1.2.3-beta'), null)
  assert.equal(parseVersion('01.2.3'), null, 'leading zeros are not v0.0.0')
  assert.equal(isValidVersion('0.1.0'), true)
  assert.equal(isValidVersion('0.1'), false)
  assert.equal(formatTag('0.2.0'), 'v0.2.0')
  assert.equal(compareVersions('0.2.0', '0.10.0') < 0, true, 'numeric, not lexical')
  assert.equal(compareVersions('1.0.0', '0.99.99') > 0, true)
  assert.equal(compareVersions('0.2.0', '0.2.0'), 0)
})

test('VERSION file parsing: whitespace and an optional leading v are normalized to X.Y.Z', () => {
  assert.equal(parseVersionFile('0.7.1'), '0.7.1')
  assert.equal(parseVersionFile('v0.7.1'), '0.7.1')
  assert.equal(parseVersionFile('  0.7.1\n'), '0.7.1')
  assert.equal(parseVersionFile('\nv0.7.1 \n'), '0.7.1')
  assert.equal(parseVersionFile('1.2'), null)
  assert.equal(parseVersionFile('v1.2.3-beta'), null)
  assert.equal(parseVersionFile('01.2.3'), null)
  assert.equal(parseVersionFile('{"version":"0.7.1"}'), null)
  assert.equal(parseVersionFile('0.7.1\n0.8.0'), null)
  assert.equal(parseVersionFile(''), null)
  assert.equal(parseVersionFile(null), null)
})

test('pre-merge version check: the version must be higher than the latest vX.Y.Z tag', () => {
  assert.deepEqual(
    checkPreMergeVersion({ version: '0.6.0', tags: [{ name: 'v0.4.0' }, { name: 'v0.5.0' }] }),
    { ok: true, version: '0.6.0', latestTag: 'v0.5.0' },
  )
  assert.deepEqual(
    checkPreMergeVersion({ version: '0.5.0', tags: [{ name: 'v0.5.0' }] }),
    { ok: false, reason: 'version-not-bumped', version: '0.5.0', latestTag: 'v0.5.0' },
  )
  assert.equal(checkPreMergeVersion({ version: '0.4.0', tags: [{ name: 'v0.5.0' }] }).ok, false, 'lower is refused too')
  assert.deepEqual(
    checkPreMergeVersion({ version: '0.5.0', tags: [] }),
    { ok: true, version: '0.5.0', latestTag: null },
    'with no tag yet any valid version passes',
  )
  assert.deepEqual(
    checkPreMergeVersion({ version: '1.2', tags: [] }),
    { ok: false, reason: 'version-invalid', version: '1.2' },
  )
  assert.deepEqual(
    checkPreMergeVersion({ version: ' v0.6.0\n', tags: [{ name: 'v0.5.0' }] }),
    { ok: true, version: '0.6.0', latestTag: 'v0.5.0' },
    'the VERSION file content is normalized before comparison and release',
  )
})

test('pre-merge version check: the PR version must also be strictly higher than the base branch VERSION', () => {
  // main is at 0.17.1 (not yet tagged): a PR still declaring 0.17.1 would not
  // raise the version when merged, even though it is above the latest tag.
  assert.deepEqual(
    checkPreMergeVersion({ version: '0.17.1', tags: [{ name: 'v0.17.0' }], baseVersion: '0.17.1' }),
    { ok: false, reason: 'version-not-above-base', version: '0.17.1', latestTag: 'v0.17.0', baseVersion: '0.17.1' },
  )
  assert.equal(
    checkPreMergeVersion({ version: '0.17.0', tags: [{ name: 'v0.17.0' }], baseVersion: '0.17.1' }).reason,
    'version-not-above-base',
    'below the base wins over below the tag',
  )
  assert.deepEqual(
    checkPreMergeVersion({ version: '0.18.0', tags: [{ name: 'v0.17.0' }], baseVersion: '0.17.1' }),
    { ok: true, version: '0.18.0', latestTag: 'v0.17.0', baseVersion: '0.17.1' },
  )
  // The tag is compared independently: above the base but at/below the tag fails.
  assert.equal(
    checkPreMergeVersion({ version: '0.16.0', tags: [{ name: 'v0.17.0' }], baseVersion: '0.15.0' }).reason,
    'version-not-bumped',
  )
  // Missing/unreadable base VERSION falls back to the tag-only rule.
  assert.equal(checkPreMergeVersion({ version: '0.6.0', tags: [{ name: 'v0.5.0' }], baseVersion: null }).ok, true)
  // The comment names both baselines and the base branch.
  const comment = preMergeVersionComment({
    version: '0.17.1', latestTag: 'v0.17.0', reason: 'version-not-above-base', baseVersion: '0.17.1', baseRef: 'main',
  })
  assert.match(comment, /base branch main is at 0\.17\.1/)
  assert.match(comment, /latest tag v0\.17\.0/)
  assert.match(comment, /Bump `VERSION`/)
})

test('CI version bump check: PR VERSION must be above both the base branch VERSION and the latest tag', () => {
  assert.deepEqual(
    checkVersionBump({ version: '0.18.0', baseVersion: '0.17.1', tags: [{ name: 'v0.17.0' }] }),
    { ok: true, version: '0.18.0', baseVersion: '0.17.1', latestTag: 'v0.17.0', problems: [] },
  )
  const atBase = checkVersionBump({ version: '0.17.1', baseVersion: '0.17.1', tags: [{ name: 'v0.17.0' }] })
  assert.equal(atBase.ok, false)
  assert.match(atBase.problems.join('\n'), /not higher than the base branch VERSION 0\.17\.1/)
  const atTag = checkVersionBump({ version: '0.17.0', baseVersion: '0.16.0', tags: [{ name: 'v0.17.0' }] })
  assert.equal(atTag.ok, false)
  assert.match(atTag.problems.join('\n'), /not higher than the latest tag v0\.17\.0/)
  // No tag yet: the v0.0.0 rule, any valid version above 0.0.0 passes.
  assert.equal(checkVersionBump({ version: '0.1.0', baseVersion: '0.0.0', tags: [] }).ok, true)
  assert.equal(checkVersionBump({ version: '0.0.0', baseVersion: null, tags: [] }).ok, false)
  const invalid = checkVersionBump({ version: '1.2', baseVersion: '1.0.0', tags: [] })
  assert.equal(invalid.ok, false)
  assert.match(invalid.problems.join('\n'), /no valid X\.Y\.Z version/)
  const missingBase = checkVersionBump({ version: '1.2.3', baseVersion: null, tags: [] })
  assert.equal(missingBase.ok, false)
  assert.match(missingBase.problems.join('\n'), /base branch VERSION is missing or invalid/)
  assert.equal(isReleaseVersionBranch('release/v0.18.0'), true)
  assert.equal(isReleaseVersionBranch('release/v0.18.0-rc'), false)
  assert.equal(isReleaseVersionBranch('agent/issue-98'), false)
  assert.equal(isReleaseVersionBranch(undefined), false)
})

test('documentation-only PR rule: only docs, README, GLOSSARY and Issue templates are exempt from a version bump', () => {
  for (const path of ['docs/guide.md', 'docs/adr/0019-pr-base-sync-and-version-gate.md', 'README.md', 'README.en.md', 'GLOSSARY.md', '.github/ISSUE_TEMPLATE/bug_report.md', './docs/guide.md']) {
    assert.equal(isDocumentationPath(path), true, path)
  }
  for (const path of ['lib/core/release.js', 'client.js', 'package.json', 'package-lock.json', 'VERSION', 'cordis.patch.yml', 'locale/en.json', '.github/workflows/ci.yml', '.github/scripts/check-version.mjs', 'test/release.test.mjs', 'scripts/build.mjs', 'README', 'docs', 'docs/', '.github/ISSUE_TEMPLATE/', '../docs/guide.md', '/docs/guide.md', '', 'experiments/stage1/README.md']) {
    assert.equal(isDocumentationPath(path), false, path)
  }
  assert.equal(isDocumentationOnly(['docs/guide.md', 'README.md']), true)
  assert.equal(isDocumentationOnly(['docs/guide.md', 'lib/x.js']), false)
  assert.equal(isDocumentationOnly([]), false, 'an unknown/empty change list still requires the bump')
  assert.equal(isDocumentationOnly(null), false)
})

test('pre-merge version event: bound to the head and the failed version check, asks for a bump', () => {
  const prTicket = { number: 9, title: 'PR', headSha: 'head-1', branch: 'agent/issue-7', lastObservedVersion: 'v1' }
  const facts = { headRefOid: 'head-1', headRefName: 'agent/issue-7', baseRefName: 'main' }
  const check = { ok: false, reason: 'version-not-bumped', version: '0.5.0', latestTag: 'v0.5.0' }
  const event = versionFixEvent({ repository: 'o/r', prTicket, facts, check })
  assert.equal(event.kind, VERSION_EVENT_KIND)
  assert.equal(event.objectType, 'pr')
  assert.equal(event.number, 9)
  assert.equal(event.headSha, 'head-1')
  assert.equal(event.baseRef, 'main')
  assert.match(event.body, /VERSION/)
  const same = versionFixEvent({ repository: 'o/r', prTicket, facts, check })
  assert.equal(event.providerEventId, same.providerEventId)
  const moved = versionFixEvent({ repository: 'o/r', prTicket, facts: { ...facts, headRefOid: 'head-2' }, check })
  assert.notEqual(event.providerEventId, moved.providerEventId)
  const tagged = versionFixEvent({ repository: 'o/r', prTicket, facts, check: { ...check, latestTag: 'v0.5.1' } })
  assert.notEqual(event.providerEventId, tagged.providerEventId)
})

test('bump helpers: classify a declared version, take the highest level and apply it once', () => {
  assert.equal(classifyBump('0.14.1', '0.14.0'), 'patch')
  assert.equal(classifyBump('0.15.0', '0.14.0'), 'minor')
  assert.equal(classifyBump('1.0.0', '0.14.0'), 'major')
  assert.equal(classifyBump('0.14.0', '0.14.0'), 'none', 'not above the latest tag is not a bump')
  assert.equal(classifyBump('0.13.0', '0.14.0'), 'none', 'a stale version is not a bump')
  assert.equal(classifyBump('1.2', '0.14.0'), 'patch', 'invalid falls back to patch')
  assert.equal(classifyBump('0.1.0', null), 'minor')
  assert.equal(classifyBump('1.0.0', null), 'major')
  assert.equal(classifyBump('0.0.1', null), 'patch')
  assert.equal(classifyBump('0.0.0', null), 'none')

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

test('release invariant helpers: a tag version must equal VERSION and package.json at its commit', () => {
  assert.deepEqual(
    checkCommitVersion({ versionText: '0.15.0\n', packageJsonText: JSON.stringify({ name: 'x', version: '0.15.0' }), expected: '0.15.0' }),
    { ok: true, declared: '0.15.0' },
  )
  assert.deepEqual(
    checkCommitVersion({ versionText: '0.15.0', packageJsonText: null }),
    { ok: true, declared: '0.15.0' },
    'a repository without package.json is language-agnostic',
  )
  assert.deepEqual(
    checkCommitVersion({ versionText: '0.14.1', packageJsonText: null, expected: '0.15.0' }),
    { ok: false, reason: 'version-mismatch', declared: '0.14.1' },
  )
  assert.deepEqual(
    checkCommitVersion({ versionText: '0.15.0', packageJsonText: JSON.stringify({ version: '0.14.1' }), expected: '0.15.0' }),
    { ok: false, reason: 'package-json-mismatch', declared: '0.15.0', packageVersion: '0.14.1' },
  )
  assert.equal(
    checkCommitVersion({ versionText: 'not-a-version', packageJsonText: null, expected: '0.15.0' }).reason,
    'version-invalid',
  )
  assert.equal(
    checkCommitVersion({ versionText: '0.15.0', packageJsonText: '{', expected: '0.15.0' }).reason,
    'package-json-invalid',
  )
  assert.equal(
    checkCommitVersion({ versionText: '0.15.0', packageJsonText: JSON.stringify({ name: 'x' }), expected: '0.15.0' }).reason,
    'package-json-invalid',
    'a present package.json must declare a version string',
  )
  assert.equal(
    checkCommitVersion({ versionText: '0.15.0', packageJsonText: '', expected: '0.15.0' }).reason,
    'package-json-invalid',
    'an empty package.json cannot prove the mirror',
  )
})

test('next available version skips existing tags and versions reserved by another window', () => {
  assert.equal(releaseBranchFor('0.15.0'), 'release/v0.15.0')
  assert.equal(nextAvailableVersion('0.15.0', { tags: [{ name: 'v0.14.0' }] }), '0.15.0')
  assert.equal(nextAvailableVersion('0.15.0', { tags: [{ name: 'v0.15.0' }] }), '0.15.1')
  assert.equal(nextAvailableVersion('0.15.0', { tags: [{ name: 'v0.15.0' }, { name: 'v0.15.1' }] }), '0.15.2')
  assert.equal(nextAvailableVersion('0.15.0', { tags: [], reserved: ['0.15.0'] }), '0.15.1')
  assert.equal(nextAvailableVersion(null, { tags: [] }), null)
})

test('release window defaults to 5 minutes and is configurable per workspace', () => {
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

test('release window: mixed bump order opens a version sync PR, then tags its merge commit and one Release', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.14.0', sha: 'base' }],
    mergeShas: { 76: 'merge-76', 77: 'merge-77', 78: 'merge-78' },
    versions: { 'merge-76': '0.14.1', 'merge-77': '0.15.0', 'merge-78': '0.14.1' },
    now: () => nowMs,
  })
  await addPr(repo, 76, { title: 'feat(release): auto-increment release version on collision', issue: { number: 73, title: '发布被版本号冲突阻断' } })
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

  // At 10:05 the window closes. The last merged commit still declares
  // VERSION=0.14.1, so no tag is created yet: a version sync PR is started.
  nowMs = t0 + 5 * 60_000
  const results = await manager.tick(binding)
  assert.equal(results.length, 1)
  assert.equal(results[0].state, 'version_pr')
  assert.equal(results[0].tag, 'v0.15.0')
  assert.equal(forge.calls.tags.length, 0, 'no tag before VERSION is written by a merged version PR')
  assert.equal(forge.calls.releases.length, 0)
  assert.equal(runs.length, 1)
  assert.equal(runs[0].purpose, 'release')
  assert.equal(runs[0].branch, 'release/v0.15.0')

  // A human merges the version sync PR (VERSION=0.15.0): the plugin tags its
  // merge commit, not the last business PR's merge commit.
  const final = await mergeVersionPr({ repo, forge, manager, record: repo.releases.get(first.releaseId), version: '0.15.0', mergeSha: 'release-merge-900', nowMs: () => {} })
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
  assert.doesNotMatch(notes, /PR #900\b/, 'the version sync PR is not listed as a business PR')

  const record = repo.releases.get(first.releaseId)
  assert.equal(record.state, 'released')
  assert.equal(record.version, '0.15.0')
  assert.deepEqual(record.items.map(item => item.bump), ['patch', 'minor', 'patch'])
  assert.equal(record.items[0].declaredVersion, '0.14.1')
  assert.equal(record.items[1].declaredVersion, '0.15.0')
  assert.equal(record.versionPrNumber, 900)
  assert.equal(record.items.some(item => item.prNumber === 900), false, 'the release PR does not join the window')
})

test('release window: the configured window length controls when the release happens', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager } = setup({
    tags: [{ name: 'v0.14.0', sha: 'base' }],
    versions: { 'merge-1': '0.14.1' },
    now: () => nowMs,
  })
  await addPr(repo, 1)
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
    mergeShas: { 1: 'merge-1', 2: 'merge-2', 3: 'merge-3' },
    versions: { 'merge-1': '0.14.1', 'merge-2': '0.14.1', 'merge-3': '0.15.0' },
    now: () => nowMs,
  })
  await addPr(repo, 1)
  await addPr(repo, 2)
  await addPr(repo, 3)
  await manager.onPrMerged(binding, merged(1))
  await manager.onPrMerged(binding, merged(2))
  nowMs = t0 + 5 * 60_000
  await manager.tick(binding)
  assert.equal(forge.calls.tags[0].name, 'v0.14.1', 'two patch PRs do not stack')
  assert.equal(forge.calls.releases[0].tag, 'v0.14.1')

  // A PR merged after the release opens a new window; its declared minor bump
  // applies to the new latest tag v0.14.1.
  nowMs = t0 + 6 * 60_000
  const second = await manager.onPrMerged(binding, merged(3))
  assert.notEqual(second.releaseId, repo.releasesOfWorkspace('w1')[0].releaseId)
  nowMs = t0 + 11 * 60_000
  await manager.tick(binding)
  assert.equal(forge.calls.tags[1].name, 'v0.15.0')
  assert.equal(forge.calls.releases[1].tag, 'v0.15.0')
  assert.doesNotMatch(forge.calls.releases[1].notes, /PR #1\b/, 'the second Release notes cover only its own window')
  assert.match(forge.calls.releases[1].notes, /PR #3/)
})

test('release window: PRs declaring the latest tagged version close without a version PR, tag or Release', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.16.0', sha: 'base' }],
    mergeShas: { 1: 'merge-1', 2: 'merge-2', 3: 'merge-3' },
    versions: { 'merge-1': '0.16.0', 'merge-2': '0.16.0', 'merge-3': '0.16.0' },
    now: () => nowMs,
  })
  for (const sha of ['merge-1', 'merge-2', 'merge-3']) {
    forge.state.packageJsons[sha] = JSON.stringify({ name: 'x', version: '0.16.0' })
  }
  await addPr(repo, 1)
  await addPr(repo, 2)
  await addPr(repo, 3)
  const first = await manager.onPrMerged(binding, merged(1))
  await manager.onPrMerged(binding, merged(2))
  nowMs = t0 + 5 * 60_000
  const results = await manager.tick(binding)
  assert.equal(results[0].state, 'no_release')
  assert.equal(repo.releases.get(first.releaseId).state, 'no_release')
  assert.equal(forge.calls.tags.length, 0, 'an unbumped window is never tagged')
  assert.equal(forge.calls.releases.length, 0)
  assert.equal(runs.length, 0, 'no version sync PR is opened')
  assert.equal(repo.releases.get(first.releaseId).versionPrNumber, undefined)

  // A later unbumped PR opens another window; it does not inherit a pending
  // patch version from the closed window or create a version PR either.
  nowMs = t0 + 6 * 60_000
  await manager.onPrMerged(binding, merged(3))
  nowMs = t0 + 11 * 60_000
  const later = await manager.tick(binding)
  assert.equal(later[0].state, 'no_release')
  assert.equal(forge.calls.tags.length, 0)
  assert.equal(forge.calls.releases.length, 0)
  assert.equal(runs.length, 0)
})

test('release window: release notes include an earlier no_release window merged before the release tag', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager } = setup({
    tags: [{ name: 'v0.16.0', sha: 'base' }],
    mergeShas: { 86: 'merge-86', 89: 'merge-89' },
    versions: { 'merge-86': '0.16.0', 'merge-89': '0.16.1' },
    now: () => nowMs,
  })
  forge.state.packageJsons['merge-86'] = JSON.stringify({ name: 'x', version: '0.16.0' })
  forge.state.packageJsons['merge-89'] = JSON.stringify({ name: 'x', version: '0.16.1' })
  await addPr(repo, 86, { title: 'feat(release): sync window version in a PR before tagging', issue: { number: 82, title: '版本同步 PR' } })
  await addPr(repo, 89, { title: 'fix(release): treat unbumped VERSION as no bump', issue: { number: 88, title: '无升级窗口' } })

  // #86 declares the current tag version: its window closes without a release.
  await manager.onPrMerged(binding, merged(86))
  nowMs = t0 + 5 * 60_000
  const quiet = await manager.tick(binding)
  assert.equal(quiet[0].state, 'no_release')
  assert.equal(forge.calls.releases.length, 0)

  // #89 declares and lands 0.16.1: the tag range covers #86 as well.
  nowMs = t0 + 6 * 60_000
  await manager.onPrMerged(binding, merged(89))
  nowMs = t0 + 11 * 60_000
  const released = await manager.tick(binding)
  assert.equal(released[0].state, 'released')
  assert.equal(released[0].tag, 'v0.16.1')
  const notes = forge.calls.releases[0].notes
  assert.match(notes, /- PR #86: feat\(release\): sync window version in a PR before tagging \(Issue #82: 版本同步 PR\)/)
  assert.match(notes, /- PR #89: fix\(release\): treat unbumped VERSION as no bump \(Issue #88: 无升级窗口\)/)
  assert.ok(notes.indexOf('PR #86') < notes.indexOf('PR #89'), 'PRs are listed in merge order')
  assert.equal(notes.match(/PR #86\b/g).length, 1, 'each PR appears once')
})

test('release window: release notes carry a no_release window into the next release after an earlier tag', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager } = setup({
    tags: [{ name: 'v0.16.0', sha: 'base' }],
    mergeShas: { 89: 'merge-89', 91: 'merge-91', 92: 'merge-92' },
    versions: { 'merge-89': '0.16.1', 'merge-91': '0.16.1', 'merge-92': '0.16.2' },
    now: () => nowMs,
  })
  for (const sha of ['merge-89', 'merge-91', 'merge-92']) {
    forge.state.packageJsons[sha] = JSON.stringify({ name: 'x', version: sha === 'merge-89' ? '0.16.1' : sha === 'merge-91' ? '0.16.1' : '0.16.2' })
  }
  await addPr(repo, 89, { title: 'fix(release): close the window without a release' })
  await addPr(repo, 91, { title: 'fix(release): recover exhausted version PRs' })
  await addPr(repo, 92, { title: 'feat: next change' })

  // #89 releases v0.16.1.
  await manager.onPrMerged(binding, merged(89))
  nowMs = t0 + 5 * 60_000
  assert.equal((await manager.tick(binding))[0].state, 'released')
  assert.equal(forge.calls.releases[0].tag, 'v0.16.1')

  // #91 merges while the latest tag is still v0.16.1: no_release, not in any tag.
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
  assert.match(notes, /- PR #91: fix\(release\): recover exhausted version PRs/)
  assert.match(notes, /- PR #92: feat: next change/)
  assert.ok(notes.indexOf('PR #91') < notes.indexOf('PR #92'), 'PRs are listed in merge order')
  assert.doesNotMatch(notes, /PR #89\b/, 'an already released PR is not listed again')
  assert.equal(notes.match(/PR #91\b/g).length, 1, 'each PR appears once')
})

test('release window: a pending window resolved under the old bump rule closes when its declarations are not above the tag', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.16.0', sha: 'base' }],
    mergeShas: { 1: 'merge-1' },
    versions: { 'merge-1': '0.16.0' },
    now: () => t0 + 5 * 60_000,
  })
  const release = {
    releaseId: 'release:w1:o/r:pr:1', workspaceId: 'w1', repository: 'o/r', state: 'pending',
    openedAt: '2026-12-22T10:00:00.000Z', dueAt: '2026-12-22T10:05:00.000Z',
    items: [{ prNumber: 1, sha: 'merge-1', declaredVersion: '0.16.0', bump: 'patch' }],
    version: '0.16.1', tag: 'v0.16.1', sha: 'merge-1', title: 'Release v0.16.1', notes: 'release notes',
    createdAt: 't', updatedAt: 't',
  }
  await repo.releases.put(release.releaseId, release)
  const results = await manager.tick(binding)
  assert.equal(results[0].state, 'no_release')
  assert.equal(repo.releases.get(release.releaseId).state, 'no_release')
  assert.equal(forge.calls.tags.length, 0)
  assert.equal(forge.calls.releases.length, 0)
  assert.equal(runs.length, 0)
})

test('release window: differing declarations take the highest declared version and open at most one version PR', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.14.0', sha: 'base' }],
    mergeShas: { 1: 'merge-1', 2: 'merge-2', 3: 'merge-3' },
    versions: { 'merge-1': '0.14.2', 'merge-2': '0.14.1', 'merge-3': '0.14.0' },
    now: () => nowMs,
  })
  await addPr(repo, 1)
  await addPr(repo, 2)
  await addPr(repo, 3)
  const queued = await manager.onPrMerged(binding, merged(1))
  await manager.onPrMerged(binding, merged(2))
  await manager.onPrMerged(binding, merged(3))
  nowMs = t0 + 5 * 60_000
  const results = await manager.tick(binding)
  assert.equal(results[0].state, 'version_pr')
  assert.equal(results[0].tag, 'v0.14.2', 'the highest declared version wins over the last merged declaration')
  assert.equal(runs.length, 1, 'one version sync PR is prepared')
  assert.equal(runs[0].branch, 'release/v0.14.2')
  assert.equal(forge.calls.tags.length, 0)

  const record = repo.releases.get(queued.releaseId)
  assert.equal(record.version, '0.14.2')
  assert.deepEqual(record.items.map(item => item.bump), ['patch', 'patch', 'none'])
  assert.equal(record.versionPrNumber, undefined)
  const final = await mergeVersionPr({ repo, forge, manager, record, version: '0.14.2', mergeSha: 'release-merge-904', number: 904 })
  assert.equal(final[0].state, 'released')
  assert.equal(final[0].tag, 'v0.14.2')
  assert.equal(forge.calls.tags.length, 1)
  assert.equal(forge.calls.tags[0].name, 'v0.14.2')
  assert.equal(forge.calls.releases.length, 1)
  assert.equal(repo.releases.get(queued.releaseId).items.some(item => item.prNumber === 904), false)
  assert.equal(repo.releasesOfWorkspace('w1').length, 1, 'the merged version PR does not open a new window')
  assert.equal(runs.length, 1, 'the merged version PR does not start another version PR Run')
})

test('release window: when the last merged commit declares the highest version the window tags it directly', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.14.0', sha: 'base' }],
    mergeShas: { 1: 'merge-1', 2: 'merge-2' },
    versions: { 'merge-1': '0.14.1', 'merge-2': '0.14.2' },
    now: () => nowMs,
  })
  await addPr(repo, 1)
  await addPr(repo, 2)
  await manager.onPrMerged(binding, merged(1))
  const queued = await manager.onPrMerged(binding, merged(2))
  nowMs = t0 + 5 * 60_000
  const results = await manager.tick(binding)
  assert.equal(results[0].state, 'released')
  assert.equal(results[0].tag, 'v0.14.2')
  assert.equal(runs.length, 0, 'no version sync PR when the last commit already declares the highest version')
  assert.deepEqual(forge.calls.tags[0], { name: 'v0.14.2', sha: 'merge-2' })
  assert.equal(repo.releases.get(queued.releaseId).versionPrNumber, undefined)
})

test('release window: a re-delivered merge never adds the PR twice or creates a second release', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager } = setup({ tags: [{ name: 'v0.14.0', sha: 'base' }], now: () => nowMs })
  await addPr(repo, 9)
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
  await addPr(repo, 9)
  assert.equal((await manager.onPrMerged({ ...binding, policy: { ...policy, release: false } }, merged(9))).reason, 'disabled')
  assert.equal((await manager.onPrMerged(binding, merged(9, { baseRef: 'release' }))).reason, 'not-base-branch')
  assert.equal((await manager.onPrMerged(binding, { kind: 'pr_opened', objectType: 'pr', number: 9, repository: 'o/r' })).reason, 'not-merged')
  await addPr(repo, 10)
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
  await addPr(repo, 9)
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
  await addPr(repo, 9)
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

test('release window: a version taken by another commit opens a version sync PR for the next patch and never moves the tag', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.14.0', sha: 'base' }],
    versions: { 'merge-9': '0.15.0' },
    now: () => nowMs,
  })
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
  await addPr(repo, 9)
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

  const final = await mergeVersionPr({ repo, forge, manager, record, version: '0.15.1', mergeSha: 'release-merge-901' })
  assert.equal(final[0].state, 'released')
  assert.equal(final[0].tag, 'v0.15.1')
  assert.equal(forge.calls.tags.length, 1)
  assert.equal(forge.calls.tags[0].name, 'v0.15.1')
  assert.equal(forge.state.tags.find(tag => tag.name === 'v0.15.0').sha, 'other-merge')
})

test('release window: a missing or invalid VERSION counts as a patch bump, comments once and syncs files via a version PR', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.14.0', sha: 'base' }],
    mergeShas: { 9: 'merge-9', 10: 'merge-10' },
    versions: { 'merge-9': '0.15.0', 'merge-10': '1.2' },
    now: () => nowMs,
  })
  await addPr(repo, 9)
  await addPr(repo, 10)
  await manager.onPrMerged(binding, merged(9))
  await manager.onPrMerged(binding, merged(10))
  nowMs = t0 + 5 * 60_000
  const results = await manager.tick(binding)
  assert.equal(results[0].state, 'version_pr')
  assert.equal(results[0].tag, 'v0.15.0', 'the valid minor PR wins over the invalid patch fallback')
  assert.equal(forge.calls.comments.length, 1)
  assert.equal(forge.calls.comments[0].number, 10)
  assert.match(forge.calls.comments[0].body, /VERSION/)
  assert.equal(runs.length, 1)
  assert.equal(runs[0].branch, 'release/v0.15.0')
  const record = repo.releases.get(repo.releasesOfWorkspace('w1')[0].releaseId)
  assert.equal(record.items[1].bump, 'patch')

  const final = await mergeVersionPr({ repo, forge, manager, record, version: '0.15.0', mergeSha: 'release-merge-902' })
  assert.equal(final[0].state, 'released')
  assert.equal(final[0].tag, 'v0.15.0')
  assert.match(forge.calls.releases[0].notes, /PR #10/)

  nowMs += 60_000
  await manager.tick(binding)
  assert.equal(forge.calls.comments.length, 1, 'the comment is not repeated')
})

test('release window: a missing VERSION still releases as a patch after the version PR and names VERSION in the comment', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager } = setup({
    tags: [{ name: 'v0.14.0', sha: 'base' }],
    versions: { 'merge-9': null },
    now: () => nowMs,
  })
  await addPr(repo, 9)
  await manager.onPrMerged(binding, merged(9))
  nowMs = t0 + 5 * 60_000
  const results = await manager.tick(binding)
  assert.equal(results[0].state, 'version_pr')
  assert.equal(results[0].tag, 'v0.14.1')
  assert.equal(forge.calls.comments.length, 1)
  assert.match(forge.calls.comments[0].body, /VERSION/)
  assert.doesNotMatch(forge.calls.comments[0].body, /package\.json/)
  const record = repo.releases.get(repo.releasesOfWorkspace('w1')[0].releaseId)
  const final = await mergeVersionPr({ repo, forge, manager, record, version: '0.14.1', mergeSha: 'release-merge-903' })
  assert.equal(final[0].state, 'released')
  assert.equal(final[0].tag, 'v0.14.1')
})

test('release window: a PR released by the earlier per-PR flow is never released twice', async () => {
  const { repo, forge, manager } = setup({ tags: [{ name: 'v0.14.0', sha: 'base' }] })
  await addPr(repo, 9)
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

test('release window: duplicate declarations of the same version skip the version PR when the last commit already matches', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.14.0', sha: 'base' }],
    mergeShas: { 1: 'merge-1', 2: 'merge-2' },
    versions: { 'merge-1': '0.14.1', 'merge-2': '0.14.1' },
    now: () => nowMs,
  })
  forge.state.packageJsons['merge-2'] = JSON.stringify({ name: 'x', version: '0.14.1' })
  await addPr(repo, 1)
  await addPr(repo, 2)
  await manager.onPrMerged(binding, merged(1))
  await manager.onPrMerged(binding, merged(2))
  nowMs = t0 + 5 * 60_000
  const results = await manager.tick(binding)
  assert.equal(results[0].state, 'released', 'VERSION and package.json already match: tag directly')
  assert.equal(results[0].tag, 'v0.14.1')
  assert.equal(runs.length, 0, 'no version sync PR is opened')
  assert.deepEqual(forge.calls.tags[0], { name: 'v0.14.1', sha: 'merge-2' })
  assert.equal(repo.releases.get(repo.releasesOfWorkspace('w1')[0].releaseId).versionPrNumber, undefined)
})

test('release window: a package.json that disagrees with VERSION forces a version sync PR', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.14.0', sha: 'base' }],
    mergeShas: { 1: 'merge-1' },
    versions: { 'merge-1': '0.14.1' },
    now: () => nowMs,
  })
  forge.state.packageJsons['merge-1'] = JSON.stringify({ name: 'x', version: '0.14.0' })
  await addPr(repo, 1)
  await manager.onPrMerged(binding, merged(1))
  nowMs = t0 + 5 * 60_000
  const results = await manager.tick(binding)
  assert.equal(results[0].state, 'version_pr')
  assert.equal(forge.calls.tags.length, 0)
  assert.equal(runs.length, 1)
  assert.equal(runs[0].branch, 'release/v0.14.1')

  const record = repo.releases.get(repo.releasesOfWorkspace('w1')[0].releaseId)
  const final = await mergeVersionPr({ repo, forge, manager, record, version: '0.14.1', mergeSha: 'release-merge-910', number: 910 })
  assert.equal(final[0].state, 'released')
  assert.equal(forge.calls.tags[0].name, 'v0.14.1')
  assert.equal(forge.calls.tags[0].sha, 'release-merge-910')
  assert.equal(forge.state.packageJsons['release-merge-910'], JSON.stringify({ name: 'x', version: '0.14.1' }))
})

test('release window: an open version PR is reused across ticks and a restart without starting another Run', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.14.0', sha: 'base' }],
    mergeShas: { 1: 'merge-1' },
    versions: { 'merge-1': '0.14.1' },
    now: () => nowMs,
  })
  forge.state.packageJsons['merge-1'] = JSON.stringify({ name: 'x', version: '0.14.0' })
  await addPr(repo, 1)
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
  assert.equal(runs.length, 1, 'the open version PR is reused')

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

  const final = await mergeVersionPr({ repo, forge, manager: restarted, record: repo.releases.get(record.releaseId), version: '0.14.1', mergeSha: 'release-merge-920', number: 920 })
  assert.equal(final[0].state, 'released')
  assert.equal(forge.calls.tags.length, 1)
})

test('release window: a version PR closed without merging retries with a fresh Worker Run', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.14.0', sha: 'base' }],
    mergeShas: { 1: 'merge-1' },
    versions: { 'merge-1': '0.14.1' },
    now: () => nowMs,
  })
  forge.state.packageJsons['merge-1'] = JSON.stringify({ name: 'x', version: '0.14.0' })
  await addPr(repo, 1)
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

  // The human closes the version PR without merging it.
  forge.state.branchPrs.set('release/v0.14.1', [
    { number: 960, state: 'closed', url: 'https://x.test/o/r/pull/960' },
  ])
  nowMs += 30_000
  await manager.tick(binding)
  const retried = repo.releases.get(record.releaseId)
  assert.equal(retried.state, 'version_pr')
  assert.equal(retried.version, '0.14.1')
  assert.equal(retried.versionPrNumber, undefined)
  assert.equal(runs.length, 2, 'a fresh Worker Run opens a replacement version PR')
  assert.equal(runs[1].branch, 'release/v0.14.1')

  // The replacement PR uses the same fixed branch and is tagged after merge.
  forge.state.branchPrs.set('release/v0.14.1', [
    { number: 961, state: 'open', url: 'https://x.test/o/r/pull/961' },
  ])
  await repo.runs.put(runs[1].runId, { ...repo.runOf(runs[1].runId), status: 'succeeded' })
  nowMs += 30_000
  await manager.tick(binding)
  assert.equal(repo.releases.get(record.releaseId).versionPrNumber, 961)
  const final = await mergeVersionPr({ repo, forge, manager, record: repo.releases.get(record.releaseId), version: '0.14.1', mergeSha: 'release-merge-961', number: 961 })
  assert.equal(final[0].state, 'released')
  assert.equal(forge.calls.tags[0].sha, 'release-merge-961')
})

test('release window: a business PR merged while a version PR is open opens a later window that waits and uses the new tag', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.14.0', sha: 'base' }],
    mergeShas: { 1: 'merge-1', 2: 'merge-2', 3: 'merge-3' },
    versions: { 'merge-1': '0.15.0', 'merge-2': '0.14.1', 'merge-3': '0.15.1' },
    now: () => nowMs,
  })
  await addPr(repo, 1)
  await addPr(repo, 2)
  await manager.onPrMerged(binding, merged(1))
  await manager.onPrMerged(binding, merged(2))
  nowMs = t0 + 5 * 60_000
  await manager.tick(binding)
  const first = repo.releasesOfWorkspace('w1')[0]
  assert.equal(first.state, 'version_pr')
  assert.equal(first.tag, 'v0.15.0')
  assert.equal(runs.length, 1)
  assert.equal(runs[0].branch, 'release/v0.15.0')

  // A second business PR merges while the first window's version PR is open.
  nowMs = t0 + 6 * 60_000
  await addPr(repo, 3)
  const secondMerge = await manager.onPrMerged(binding, merged(3))
  assert.notEqual(secondMerge.releaseId, first.releaseId)
  assert.equal(secondMerge.state, 'queued')
  const second = repo.releases.get(secondMerge.releaseId)
  assert.equal(second.state, 'open')
  assert.deepEqual(second.items.map(item => item.prNumber), [3])

  // The later window does not resolve (or create a version PR) before the
  // earlier one has been released.
  nowMs = t0 + 11 * 60_000
  await manager.tick(binding)
  assert.equal(repo.releases.get(first.releaseId).state, 'version_pr')
  assert.equal(repo.releases.get(second.releaseId).state, 'open')
  assert.equal(runs.length, 1)

  const firstFinal = await mergeVersionPr({ repo, forge, manager, record: repo.releases.get(first.releaseId), version: '0.15.0', mergeSha: 'release-merge-930', number: 930 })
  assert.equal(firstFinal[0].state, 'released')
  assert.equal(firstFinal[0].tag, 'v0.15.0')
  const later = repo.releases.get(second.releaseId)
  assert.equal(later.state, 'released', 'the later window releases after the earlier one from the new tag v0.15.0')
  assert.equal(later.tag, 'v0.15.1')
  assert.equal(later.version, '0.15.1')
  assert.equal(later.versionPrBranch, undefined)
  assert.equal(runs.length, 1, 'the later window tags its already-declared version without another version PR')
  assert.equal(forge.calls.tags.length, 2)
})

test('release window: a release PR whose package.json disagrees with VERSION never tags and comments once', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager } = setup({
    tags: [{ name: 'v0.14.0', sha: 'base' }],
    mergeShas: { 1: 'merge-1' },
    versions: { 'merge-1': '0.14.1' },
    now: () => nowMs,
  })
  forge.state.packageJsons['merge-1'] = JSON.stringify({ name: 'x', version: '0.14.0' })
  await addPr(repo, 1)
  await manager.onPrMerged(binding, merged(1))
  nowMs = t0 + 5 * 60_000
  await manager.tick(binding)
  const record = repo.releases.get(repo.releasesOfWorkspace('w1')[0].releaseId)
  assert.equal(record.state, 'version_pr')

  forge.state.mergeShas[940] = 'release-merge-940'
  forge.state.versions['release-merge-940'] = '0.14.1'
  forge.state.packageJsons['release-merge-940'] = JSON.stringify({ name: 'x', version: '0.14.0' })
  forge.state.branchPrs.set(record.versionPrBranch, [
    { number: 940, state: 'open', url: 'https://x.test/o/r/pull/940' },
  ])
  nowMs += 30_000
  await manager.tick(binding)
  assert.equal(repo.releases.get(record.releaseId).versionPrNumber, 940)
  forge.state.branchPrs.set(record.versionPrBranch, [
    { number: 940, state: 'merged', merged: true, url: 'https://x.test/o/r/pull/940' },
  ])
  await addPr(repo, 940, { branch: record.versionPrBranch })
  await manager.onPrMerged(binding, merged(940))
  await manager.tick(binding)
  const stuck = repo.releases.get(record.releaseId)
  assert.equal(stuck.state, 'version_pr')
  assert.match(stuck.error, /package\.json/)
  assert.equal(forge.calls.tags.length, 0, 'never tag a commit whose package.json disagrees with VERSION')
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
    mergeShas: { 1: 'merge-1' },
    versions: { 'merge-1': '0.14.1' },
    now: () => nowMs,
  })
  forge.state.packageJsons['merge-1'] = JSON.stringify({ name: 'x', version: '0.14.0' })
  await addPr(repo, 1)
  await manager.onPrMerged(binding, merged(1))
  nowMs = t0 + 5 * 60_000
  await manager.tick(binding)
  const record = repo.releases.get(repo.releasesOfWorkspace('w1')[0].releaseId)
  assert.equal(record.state, 'version_pr')
  assert.equal(record.tag, 'v0.14.1')

  forge.state.mergeShas[950] = 'release-merge-950'
  forge.state.versions['release-merge-950'] = '0.14.1'
  forge.state.packageJsons['release-merge-950'] = JSON.stringify({ name: 'x', version: '0.14.1' })
  forge.state.branchPrs.set(record.versionPrBranch, [
    { number: 950, state: 'open', url: 'https://x.test/o/r/pull/950' },
  ])
  nowMs += 30_000
  await manager.tick(binding)
  // Another release takes v0.14.1 before this release PR is merged.
  forge.state.tags.push({ name: 'v0.14.1', sha: 'other-merge' })
  forge.state.branchPrs.set(record.versionPrBranch, [
    { number: 950, state: 'merged', merged: true, url: 'https://x.test/o/r/pull/950' },
  ])
  await addPr(repo, 950, { branch: record.versionPrBranch })
  await manager.onPrMerged(binding, merged(950))
  await manager.tick(binding)
  const next = repo.releases.get(record.releaseId)
  assert.equal(next.state, 'version_pr')
  assert.equal(next.version, '0.14.2')
  assert.equal(next.tag, 'v0.14.2')
  assert.equal(next.versionPrBranch, 'release/v0.14.2')
  assert.equal(forge.calls.tags.length, 0)
  assert.equal(runs.length, 2, 'a new version sync PR is prepared for the next patch')
  assert.equal(runs[1].branch, 'release/v0.14.2')
  assert.equal(forge.state.tags.find(tag => tag.name === 'v0.14.1').sha, 'other-merge')
  const replay = await manager.onPrMerged(binding, merged(950))
  assert.equal(replay.ignoredReleasePr, true, 'a replayed merge of the superseded release PR does not advance the new target')
  assert.equal(repo.releases.get(record.releaseId).version, '0.14.2')
})

test('release window: an exhausted version PR re-judged without a bump closes as no_release and no longer blocks the next window', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.16.0', sha: 'base' }],
    mergeShas: { 89: 'merge-89' },
    versions: { 'merge-89': '0.16.1' },
    now: () => nowMs,
  })
  forge.state.packageJsons['merge-89'] = JSON.stringify({ name: 'x', version: '0.16.1' })
  await repo.releases.put('release:w1:o/r:pr:86', {
    releaseId: 'release:w1:o/r:pr:86', workspaceId: 'w1', repository: 'o/r', state: 'version_pr',
    openedAt: '2026-12-22T10:00:00.000Z', dueAt: '2026-12-22T10:05:00.000Z',
    items: [{ prNumber: 86, sha: 'merge-86', declaredVersion: '0.16.0', bump: 'patch' }],
    version: '0.16.1', tag: 'v0.16.1', sha: 'merge-86', title: 'Release v0.16.1', notes: 'release notes',
    versionPrBranch: 'release/v0.16.1', versionPrAttempts: 3,
    error: 'release PR #87 was closed without merging', createdAt: 't', updatedAt: 't',
  })
  await addPr(repo, 89)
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
  assert.equal(runs.length, 0, 'the merged commit already declares the target: no version sync PR')
})

test('release window: an exhausted version PR with a bump becomes blocked, frees its reservation and does not block later windows', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.16.0', sha: 'base' }],
    mergeShas: { 89: 'merge-89' },
    versions: { 'merge-89': '0.16.2' },
    now: () => nowMs,
  })
  forge.state.packageJsons['merge-89'] = JSON.stringify({ name: 'x', version: '0.16.2' })
  forge.state.branchPrs.set('release/v0.16.2', [
    { number: 87, state: 'closed', url: 'https://x.test/o/r/pull/87' },
  ])
  await repo.releases.put('release:w1:o/r:pr:86', {
    releaseId: 'release:w1:o/r:pr:86', workspaceId: 'w1', repository: 'o/r', state: 'version_pr',
    openedAt: '2026-12-22T10:00:00.000Z', dueAt: '2026-12-22T10:05:00.000Z',
    items: [{ prNumber: 86, sha: 'merge-86', declaredVersion: '0.16.1', bump: 'patch' }],
    version: '0.16.2', tag: 'v0.16.2', sha: 'merge-86', title: 'Release v0.16.2', notes: 'release notes',
    versionPrBranch: 'release/v0.16.2', versionPrNumber: 87, versionPrAttempts: 3,
    error: 'release PR #87 was closed without merging', createdAt: 't', updatedAt: 't',
  })
  await addPr(repo, 89)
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
  assert.equal(released.version, '0.16.2')
  assert.equal(forge.calls.tags.length, 1)
  assert.deepEqual(forge.calls.tags[0], { name: 'v0.16.2', sha: 'merge-89' })
  assert.equal(forge.calls.releases.length, 1)
  assert.equal(runs.length, 0)
})

test('release window: a commit that already declares the highest version is released directly even when another window reserved it', async () => {
  const t0 = Date.parse('2026-12-22T10:00:00.000Z')
  let nowMs = t0
  const { repo, forge, manager, runs } = setup({
    tags: [{ name: 'v0.16.0', sha: 'base' }],
    mergeShas: { 89: 'merge-89' },
    versions: { 'merge-89': '0.16.1' },
    now: () => nowMs,
  })
  forge.state.packageJsons['merge-89'] = JSON.stringify({ name: 'x', version: '0.16.1' })
  await addPr(repo, 89)
  nowMs = t0 + 2 * 60_000
  const later = await manager.onPrMerged(binding, merged(89))
  assert.equal(later.state, 'queued')
  // A later record still reserves 0.16.1 in version_pr, but the window's own
  // merged commit already declares 0.16.1 above the latest tag.
  await repo.releases.put('release:w1:o/r:pr:86', {
    releaseId: 'release:w1:o/r:pr:86', workspaceId: 'w1', repository: 'o/r', state: 'version_pr',
    openedAt: '2026-12-22T10:03:00.000Z', dueAt: '2026-12-22T10:08:00.000Z',
    items: [{ prNumber: 86, sha: 'merge-86', declaredVersion: '0.16.0', bump: 'patch' }],
    version: '0.16.1', tag: 'v0.16.1', sha: 'merge-86', title: 'Release v0.16.1', notes: 'release notes',
    versionPrBranch: 'release/v0.16.1', versionPrAttempts: 3,
    error: 'release PR #87 was closed without merging', createdAt: 't', updatedAt: 't',
  })

  nowMs = t0 + 7 * 60_000
  const results = await manager.tick(binding)
  assert.equal(results[0].state, 'released')
  assert.equal(results[0].tag, 'v0.16.1')
  const released = repo.releases.get(later.releaseId)
  assert.equal(released.state, 'released')
  assert.equal(released.version, '0.16.1', 'the reserved version does not bump the declared version')
  assert.equal(forge.calls.tags.length, 1)
  assert.deepEqual(forge.calls.tags[0], { name: 'v0.16.1', sha: 'merge-89' })
  assert.equal(forge.calls.releases.length, 1)
  assert.equal(forge.calls.releases[0].tag, 'v0.16.1')
  assert.equal(runs.length, 0)
  assert.equal(repo.releases.get('release:w1:o/r:pr:86').state, 'no_release')
})

// ---- service integration: a polled pr_merged event queues into the release window ----

function fakeSubprocess(calls, { version = '0.15.0\n', packageVersion = version } = {}) {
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
      else if (command.includes('/contents/VERSION')) out = version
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
    state: 'tracking', title: '导出 PDF 功能', body: '实现导出\n\nCloses #7', labels: [],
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
      if (name === 'subprocess') return fakeSubprocess(calls, { version: '0.14.1\n', packageVersion: '0.14.0\n' })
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
    state: 'tracking', title: '导出 PDF 功能', body: '实现导出\n\nCloses #7', labels: [],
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
  assert.equal(results[0].tag, 'v0.14.1')
  assert.equal(calls.some(argv => argv.join(' ').includes('git/refs')), false, 'no tag before the version PR merges')
  const record = service.repo.releases.get(open.releaseId)
  assert.equal(record.state, 'version_pr')
  assert.equal(record.versionPrBranch, 'release/v0.14.1')
  const releaseRuns = service.repo.runsOfWorkspace('w1').filter(run => run.releaseId === record.releaseId)
  assert.equal(releaseRuns.length, 1)
  assert.equal(releaseRuns[0].purpose, 'release')
  assert.equal(releaseRuns[0].branch, 'release/v0.14.1')
  assert.equal(releaseRuns[0].status, 'queued')
  assert.equal(record.versionPrRunId, releaseRuns[0].runId)
})
