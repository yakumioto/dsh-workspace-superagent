import test from 'node:test'
import assert from 'node:assert/strict'
import { createRepo } from '../lib/store/repo.js'
import { createService } from '../lib/core/service.js'
import {
  parseVersion, parseVersionFile, formatTag, compareVersions, isValidVersion, releaseNotes,
  checkPreMergeVersion, createReleaseManager,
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

function seed(repo) {
  const issue = { ticketId: 'w1|o/r|issue|7', workspaceId: 'w1', objectType: 'issue', number: 7, repository: 'o/r', state: 'processed', title: '导出 PDF', labels: [], links: [{ ticketId: 'w1|o/r|pr|9', relation: 'implemented-by' }], createdAt: 't', updatedAt: 't' }
  const pr = { ticketId: 'w1|o/r|pr|9', workspaceId: 'w1', objectType: 'pr', number: 9, repository: 'o/r', state: 'closed', title: '导出 PDF 功能', body: '实现导出\n\nCloses #7', labels: [], source: { kind: 'run', runId: 'r1' }, links: [{ ticketId: 'w1|o/r|issue|7', relation: 'implements' }], externalState: 'merged', baseRef: 'main', branch: 'agent/issue-7', createdAt: 't', updatedAt: 't' }
  return { issue, pr }
}

function fakeForge({ tags = [], version = '0.2.0', release = null, mergeSha = 'merge-sha', missingFile = false } = {}) {
  const calls = { tags: [], releases: [], comments: [] }
  const state = { tags: [...tags], releases: new Map(release ? [[release.tag, release]] : []) }
  const forge = {
    calls,
    state,
    async getFile(repo, path, ref) {
      calls.file = { repo, path, ref }
      if (missingFile) return null
      return version
    },
    async getMergeCommit(repo, number) { return mergeSha },
    async listTags(repo) { return [...state.tags] },
    async createTag(repo, input) { calls.tags.push(input); state.tags.push({ name: input.name, sha: input.sha }); return { name: input.name, sha: input.sha } },
    async createRelease(repo, input) {
      calls.releases.push(input)
      const created = { tag: input.tag, url: `https://x.test/o/r/releases/${input.tag}` }
      state.releases.set(input.tag, created)
      return created
    },
    async findRelease(repo, tag) { return state.releases.get(tag) ?? null },
    async comment(repo, number, body) { calls.comments.push({ number, body }); return { id: 1, url: 'c' } },
  }
  return forge
}

test('version helpers: v0.0.0 semver parsing, ordering and tag formatting', () => {
  assert.deepEqual(parseVersion('0.2.1'), { major: 0, minor: 2, patch: 1 })
  assert.equal(parseVersion('v0.2.1'), null)
  assert.equal(parseVersion('1.2'), null)
  assert.equal(parseVersion('1.2.3-beta'), null)
  assert.equal(parseVersion('01.2.3'), null, 'leading zeros are not v0.0.0')
  assert.equal(parseVersion('1.02.3'), null)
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
  assert.deepEqual(
    checkPreMergeVersion({ version: 'v0.5.0', tags: [{ name: 'v0.5.0' }] }),
    { ok: false, reason: 'version-not-bumped', version: '0.5.0', latestTag: 'v0.5.0' },
  )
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
  assert.match(event.body, /0\.5\.0/)
  assert.match(event.body, /v0\.5\.0/)
  assert.match(event.body, /VERSION/)
  assert.doesNotMatch(event.body, /package\.json/)
  const same = versionFixEvent({ repository: 'o/r', prTicket, facts, check })
  assert.equal(event.providerEventId, same.providerEventId)
  const moved = versionFixEvent({ repository: 'o/r', prTicket, facts: { ...facts, headRefOid: 'head-2' }, check })
  assert.notEqual(event.providerEventId, moved.providerEventId)
  const tagged = versionFixEvent({
    repository: 'o/r', prTicket, facts,
    check: { ...check, latestTag: 'v0.5.1' },
  })
  assert.notEqual(event.providerEventId, tagged.providerEventId)
})

test('release notes name the merged PR, linked issue and PR body without closing keywords', () => {
  const notes = releaseNotes({
    tag: 'v0.2.0',
    pr: { number: 9, title: '导出 PDF 功能', body: '实现导出\n\nCloses #7' },
    issue: { number: 7, title: '导出 PDF' },
  })
  assert.match(notes, /v0\.2\.0/)
  assert.match(notes, /导出 PDF 功能/)
  assert.match(notes, /#9/)
  assert.match(notes, /Issue #7: 导出 PDF/)
  assert.match(notes, /实现导出/)
  assert.doesNotMatch(notes, /Closes #7/)
  // No issue and empty body still produce a usable release note.
  const bare = releaseNotes({ tag: 'v0.1.0', pr: { number: 3, title: 'fix' }, issue: null })
  assert.match(bare, /v0\.1\.0/)
  assert.match(bare, /fix/)
})

test('release: a merged PR with a bumped version gets a tag and a release once', async () => {
  const repo = createRepo(memoryDomain())
  const { issue, pr } = seed(repo)
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const forge = fakeForge({ tags: [{ name: 'v0.1.0', sha: 'old' }], version: '0.2.0' })
  const manager = createReleaseManager({ repo, forgeFor: () => forge, log: () => {} })

  const event = { kind: 'pr_merged', objectType: 'pr', number: 9, repository: 'o/r', baseRef: 'main', mergedBy: 'owner' }
  const first = await manager.onPrMerged(binding, event)
  assert.equal(first.state, 'released')
  assert.equal(forge.calls.file.path, 'VERSION')
  assert.equal(forge.calls.tags.length, 1)
  assert.equal(forge.calls.tags[0].name, 'v0.2.0')
  assert.equal(forge.calls.tags[0].sha, 'merge-sha')
  assert.equal(forge.calls.releases.length, 1)
  assert.equal(forge.calls.releases[0].tag, 'v0.2.0')
  assert.match(forge.calls.releases[0].notes, /导出 PDF 功能/)
  const record = repo.releases.get('release:w1:pr:9')
  assert.equal(record.state, 'released')
  assert.match(record.url, /releases\/v0\.2\.0/)
  assert.equal(record.prNumber, 9)

  // A poll re-delivery of the same merge does not create another tag/release.
  const second = await manager.onPrMerged(binding, event)
  assert.equal(second.state, 'released')
  assert.equal(forge.calls.tags.length, 1)
  assert.equal(forge.calls.releases.length, 1)
})

test('release: a merge that does not raise the version is refused and reported on the PR', async () => {
  const repo = createRepo(memoryDomain())
  const { issue, pr } = seed(repo)
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const forge = fakeForge({ tags: [{ name: 'v0.3.0', sha: 'old' }], version: '0.2.0' })
  const manager = createReleaseManager({ repo, forgeFor: () => forge, log: () => {} })

  const result = await manager.onPrMerged(binding, { kind: 'pr_merged', objectType: 'pr', number: 9, repository: 'o/r', baseRef: 'main' })
  assert.equal(result.state, 'blocked')
  assert.equal(result.reason, 'version-not-bumped')
  assert.equal(forge.calls.tags.length, 0)
  assert.equal(forge.calls.releases.length, 0)
  assert.equal(forge.calls.comments.length, 1)
  assert.match(forge.calls.comments[0].body, /0\.2\.0/)
  assert.match(forge.calls.comments[0].body, /v0\.3\.0/)
  assert.match(forge.calls.comments[0].body, /VERSION/)
  assert.doesNotMatch(forge.calls.comments[0].body, /package\.json/)
  assert.equal(repo.releases.get('release:w1:pr:9').state, 'blocked')
  assert.equal(repo.releases.get('release:w1:pr:9').tag, 'v0.2.0')

  // Re-evaluating the same blocked merge does not comment again.
  await manager.onPrMerged(binding, { kind: 'pr_merged', objectType: 'pr', number: 9, repository: 'o/r', baseRef: 'main' })
  assert.equal(forge.calls.comments.length, 1)
  assert.equal(forge.calls.tags.length, 0)
})

test('release: an existing tag from an earlier merge is blocked, not overwritten', async () => {
  const repo = createRepo(memoryDomain())
  const { issue, pr } = seed(repo)
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const forge = fakeForge({ tags: [{ name: 'v0.3.0', sha: 'other-sha' }], version: '0.3.0' })
  const manager = createReleaseManager({ repo, forgeFor: () => forge, log: () => {} })
  const result = await manager.onPrMerged(binding, { kind: 'pr_merged', objectType: 'pr', number: 9, repository: 'o/r', baseRef: 'main' })
  assert.equal(result.state, 'blocked')
  assert.equal(result.reason, 'version-already-released')
  assert.equal(forge.calls.tags.length, 0)
  assert.equal(forge.calls.releases.length, 0)
})

test('release: a platform read failure before the tag is persisted and retried later', async () => {
  const repo = createRepo(memoryDomain())
  const { issue, pr } = seed(repo)
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const forge = fakeForge({ version: '0.2.0', tags: [{ name: 'v0.1.0', sha: 'old' }] })
  const realListTags = forge.listTags
  let fail = true
  forge.listTags = async (...args) => {
    if (fail) { fail = false; throw new Error('tags API down') }
    return await realListTags(...args)
  }
  const manager = createReleaseManager({ repo, forgeFor: () => forge, log: () => {} })
  const event = { kind: 'pr_merged', objectType: 'pr', number: 9, repository: 'o/r', baseRef: 'main' }
  const first = await manager.onPrMerged(binding, event)
  assert.equal(first.state, 'pending')
  assert.equal(repo.releases.get('release:w1:pr:9').state, 'pending')
  assert.equal(forge.calls.tags.length, 0)
  // The next retry pass resolves and completes the release.
  const retried = await manager.retryPending(binding)
  assert.deepEqual(retried, [{ releaseId: 'release:w1:pr:9', state: 'released' }])
  assert.equal(forge.calls.tags.length, 1)
  assert.equal(forge.calls.releases.length, 1)
})

test('release: invalid or missing VERSION file is refused and points to VERSION', async () => {
  for (const options of [{ version: '1.2' }, { missingFile: true }]) {
    const repo = createRepo(memoryDomain())
    const { issue, pr } = seed(repo)
    await repo.tickets.put(issue.ticketId, issue)
    await repo.tickets.put(pr.ticketId, pr)
    const forge = fakeForge(options)
    const manager = createReleaseManager({ repo, forgeFor: () => forge, log: () => {} })
    const result = await manager.onPrMerged(binding, { kind: 'pr_merged', objectType: 'pr', number: 9, repository: 'o/r', baseRef: 'main' })
    assert.equal(result.state, 'blocked')
    assert.equal(result.reason, 'version-invalid')
    assert.equal(forge.calls.tags.length, 0)
    assert.equal(forge.calls.releases.length, 0)
    assert.equal(forge.calls.file.path, 'VERSION')
    assert.equal(forge.calls.comments.length, 1)
    assert.match(forge.calls.comments[0].body, /VERSION/)
    assert.doesNotMatch(forge.calls.comments[0].body, /package\.json/)
  }
})

test('release: a VERSION file with an optional v prefix and whitespace releases the normalized tag', async () => {
  const repo = createRepo(memoryDomain())
  const { issue, pr } = seed(repo)
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const forge = fakeForge({ version: '  v0.2.0\n', tags: [{ name: 'v0.1.0', sha: 'old' }] })
  const manager = createReleaseManager({ repo, forgeFor: () => forge, log: () => {} })
  const result = await manager.onPrMerged(binding, { kind: 'pr_merged', objectType: 'pr', number: 9, repository: 'o/r', baseRef: 'main' })
  assert.equal(result.state, 'released')
  assert.equal(forge.calls.tags[0].name, 'v0.2.0')
  assert.equal(repo.releases.get('release:w1:pr:9').version, '0.2.0')
})

test('release: works for a repository without package.json', async () => {
  const repo = createRepo(memoryDomain())
  const { issue, pr } = seed(repo)
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const forge = fakeForge({ version: '0.2.0' })
  const manager = createReleaseManager({ repo, forgeFor: () => forge, log: () => {} })
  const result = await manager.onPrMerged(binding, { kind: 'pr_merged', objectType: 'pr', number: 9, repository: 'o/r', baseRef: 'main' })
  assert.equal(result.state, 'released')
  assert.equal(forge.calls.file.path, 'VERSION', 'package.json is never read')
})

test('release: it applies only to merged internal PRs into the base branch and can be disabled', async () => {
  const repo = createRepo(memoryDomain())
  const { issue, pr } = seed(repo)
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const forge = fakeForge({ version: '0.2.0' })
  const manager = createReleaseManager({ repo, forgeFor: () => forge, log: () => {} })

  assert.equal((await manager.onPrMerged({ ...binding, policy: { ...policy, release: false } }, { kind: 'pr_merged', objectType: 'pr', number: 9, repository: 'o/r', baseRef: 'main' })).reason, 'disabled')
  assert.equal((await manager.onPrMerged(binding, { kind: 'pr_merged', objectType: 'pr', number: 9, repository: 'o/r', baseRef: 'release' })).reason, 'not-base-branch')
  // An external PR never produces a release.
  await repo.tickets.put(pr.ticketId, { ...pr, source: { kind: 'external' } })
  assert.equal((await manager.onPrMerged(binding, { kind: 'pr_merged', objectType: 'pr', number: 9, repository: 'o/r', baseRef: 'main' })).reason, 'not-internal')
  assert.equal((await manager.onPrMerged(binding, { kind: 'pr_opened', objectType: 'pr', number: 9, repository: 'o/r' })).reason, 'not-merged')
  assert.equal(forge.calls.tags.length, 0)
})

test('release: an interrupted release resumes without duplicating the tag or the release', async () => {
  const repo = createRepo(memoryDomain())
  const { issue, pr } = seed(repo)
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const forge = fakeForge({ version: '0.2.0' })
  const realCreateRelease = forge.createRelease
  let failOnce = true
  forge.createRelease = async (...args) => {
    if (failOnce) { failOnce = false; throw new Error('release API down') }
    return await realCreateRelease(...args)
  }
  const manager = createReleaseManager({ repo, forgeFor: () => forge, log: () => {} })
  const event = { kind: 'pr_merged', objectType: 'pr', number: 9, repository: 'o/r', baseRef: 'main' }

  const first = await manager.onPrMerged(binding, event)
  assert.equal(first.state, 'tagged')
  assert.equal(forge.calls.tags.length, 1)
  assert.equal(repo.releases.get('release:w1:pr:9').state, 'tagged')
  assert.equal(repo.releases.get('release:w1:pr:9').error, 'release API down')

  // The retry pass creates only the missing release, not a second tag.
  const retried = await manager.retryPending(binding)
  assert.equal(retried.length, 1)
  assert.equal(forge.calls.tags.length, 1)
  assert.equal(forge.calls.releases.length, 1, 'only the successful release call was recorded')
  assert.equal(repo.releases.get('release:w1:pr:9').state, 'released')
})

test('release: a missing release for an existing tag is created without recreating the tag', async () => {
  const repo = createRepo(memoryDomain())
  const { issue, pr } = seed(repo)
  await repo.tickets.put(issue.ticketId, issue)
  await repo.tickets.put(pr.ticketId, pr)
  const forge = fakeForge({ version: '0.2.0' })
  const manager = createReleaseManager({ repo, forgeFor: () => forge, log: () => {} })
  const event = { kind: 'pr_merged', objectType: 'pr', number: 9, repository: 'o/r', baseRef: 'main' }
  // Simulate a crash right after the platform accepted the tag but before the
  // ledger was updated: the tag is already there, no record exists yet, and
  // it points at this merge's commit, so the release is completed without
  // creating the tag again.
  forge.state.tags.push({ name: 'v0.2.0', sha: 'merge-sha' })
  const adopted = await manager.onPrMerged(binding, event)
  assert.equal(adopted.state, 'released')
  assert.equal(forge.calls.tags.length, 0)
  assert.equal(forge.calls.releases.length, 1)

  // A tag at another commit is a real conflict: never move someone's tag.
  const repo2 = createRepo(memoryDomain())
  const seed2 = seed(repo2)
  await repo2.tickets.put(seed2.issue.ticketId, seed2.issue)
  await repo2.tickets.put(seed2.pr.ticketId, seed2.pr)
  const forge2 = fakeForge({ version: '0.2.0', tags: [{ name: 'v0.2.0', sha: 'other-sha' }] })
  const manager2 = createReleaseManager({ repo: repo2, forgeFor: () => forge2, log: () => {} })
  const refused = await manager2.onPrMerged(binding, event)
  assert.equal(refused.state, 'blocked')
  assert.equal(refused.reason, 'version-already-released')
  assert.equal(forge2.calls.tags.length, 0)
  assert.equal(forge2.calls.releases.length, 0)
})

test('release: it needs a linked issue only for notes, not to release', async () => {
  const repo = createRepo(memoryDomain())
  const { pr } = seed(repo)
  await repo.tickets.put(pr.ticketId, { ...pr, links: [] })
  const forge = fakeForge({ version: '0.5.0' })
  const manager = createReleaseManager({ repo, forgeFor: () => forge, log: () => {} })
  const result = await manager.onPrMerged(binding, { kind: 'pr_merged', objectType: 'pr', number: 9, repository: 'o/r', baseRef: 'main' })
  assert.equal(result.state, 'released')
  assert.match(forge.calls.releases[0].notes, /导出 PDF 功能/)
})

// ---- service integration: a polled pr_merged event triggers the release ----

function fakeSubprocess(calls) {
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
      else if (command.includes('/contents/VERSION')) out = '0.2.0\n'
      else if (command.includes('/tags?')) out = JSON.stringify([{ name: 'v0.1.0', commit: { sha: 'old' } }])
      else if (command.includes('git/refs')) out = '{}'
      else if (command.includes('release create')) out = 'https://x.test/o/r/releases/v0.2.0\n'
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

test('service integration: a polled pr_merged event creates the vX.Y.Z tag and Release', async () => {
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
  // A PR ticket for the internal PR; the merged event arrives via the poller.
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
  const record = service.repo.releases.get('release:w1:pr:9')
  assert.equal(record.state, 'released')
  assert.equal(record.prNumber, 9)
  assert.ok(calls.some(argv => argv.join(' ').includes('git/refs')), 'tag created through gh api')
  assert.ok(calls.some(argv => argv.join(' ').includes('release create v0.2.0')))
})
