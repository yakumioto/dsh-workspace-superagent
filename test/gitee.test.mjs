import test from 'node:test'
import assert from 'node:assert/strict'
import { createGiteeForge } from '../lib/forge/gitee.js'
import { giteeCiState } from '../lib/forge/readiness.js'
import { defaultApiUrl } from '../lib/config.js'
import { reviewHeadRefs } from '../lib/forge/index.js'
import { canonicalNumber, isIssueNumber, numberKey, sameNumber } from '../lib/util/number-id.js'
import { buildPollEvents, normalizeSnapshot, snapshotId } from '../lib/forge/poll-events.js'
import { createRepo } from '../lib/store/repo.js'
import { createRouter } from '../lib/core/router.js'
import { issueIntentNumber, intentMatchesIssue, issueRefsInPr, closesIssueIn } from '../lib/core/provenance.js'

// A recording fetch that keeps the Gitee request body as text (form or JSON).
function recorder(respond) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const headers = init.headers ?? {}
    const bodyText = init.body === undefined ? undefined : String(init.body)
    let body
    if (bodyText !== undefined) {
      body = String(headers['content-type'] ?? '').includes('json') ? JSON.parse(bodyText) : Object.fromEntries(new URLSearchParams(bodyText))
    }
    calls.push({ url: String(url), method: init.method ?? 'GET', headers, body, bodyText })
    const result = respond(calls.at(-1))
    return {
      ok: result.status === undefined || result.status < 400,
      status: result.status ?? 200,
      headers: { get: () => null },
      text: async () => JSON.stringify(result.body ?? null),
    }
  }
  return { fetchImpl, calls }
}

const base = 'https://gitee.com/api/v5'

test('gitee config: default API URL, PR head refs and identifiers', () => {
  assert.equal(defaultApiUrl('gitee', 'gitee.com'), 'https://gitee.com/api/v5')
  assert.deepEqual(reviewHeadRefs({ forge: 'gitee' }, 14), ['refs/pull/14/head'])
  assert.equal(canonicalNumber('IL67YF'), 'IL67YF')
  assert.equal(canonicalNumber('123'), 123)
  assert.equal(canonicalNumber(' 7 '), 7)
  assert.equal(canonicalNumber(''), undefined)
  assert.equal(numberKey(7), '7')
  assert.equal(numberKey('IL67YF'), 'IL67YF')
  assert.equal(sameNumber('7', 7), true)
  assert.equal(sameNumber('IL67YF', 'il67yf'), false, 'Gitee ids are case-sensitive')
  assert.equal(isIssueNumber('IL67YF'), true)
  assert.equal(isIssueNumber(0), false)
  assert.equal(isIssueNumber(''), false)
})

test('gitee forge: whoami sends a Bearer token and reads /user', async () => {
  const { fetchImpl, calls } = recorder(() => ({ body: { login: 'bot' } }))
  const forge = createGiteeForge({ baseUrl: base, token: async () => 'gtok', fetchImpl })
  assert.equal(await forge.whoami(), 'bot')
  assert.equal(calls[0].url, `${base}/user`)
  assert.equal(calls[0].headers.authorization, 'Bearer gtok')
})

test('gitee forge: Issue CRUD uses owner-scoped paths, form bodies and opaque ids', async () => {
  const { fetchImpl, calls } = recorder((call) => {
    if (call.url.endsWith('/repos/o/issues') && call.method === 'POST') return { status: 201, body: { number: 'IL67YF', html_url: 'https://gitee.com/o/r/issues/IL67YF' } }
    if (call.url.includes('/repos/o/issues/IL67YF') && call.method === 'PATCH') return { body: { number: 'IL67YF', title: 'New', html_url: 'https://gitee.com/o/r/issues/IL67YF' } }
    if (call.url.endsWith('/repos/o/r/issues/IL67YF/labels') && call.method === 'PUT') return { body: [{ name: 'bug' }] }
    if (call.url.includes('/repos/o/r/issues?')) return { body: [{ number: 'IL67YF', title: 'Crash', html_url: 'https://gitee.com/o/r/issues/IL67YF', state: 'open', body: 'b', updated_at: '2026-12-26T10:00:00+08:00' }] }
    if (call.url.endsWith('/repos/o/r/issues/IL67YF')) return { body: { number: 'IL67YF', title: 'Crash', html_url: 'https://gitee.com/o/r/issues/IL67YF', state: 'open', body: 'b', updated_at: '2026-12-26T10:00:00+08:00' } }
    return { body: null }
  })
  const forge = createGiteeForge({ baseUrl: base, token: async () => 't', fetchImpl })
  const created = await forge.createIssue('o/r', { title: 'Crash', body: 'b' })
  assert.equal(created.number, 'IL67YF')
  assert.equal(calls[0].url, `${base}/repos/o/issues`)
  assert.equal(calls[0].body.repo, 'r')
  assert.equal(calls[0].body.title, 'Crash')
  const updated = await forge.updateIssue('o/r', 'IL67YF', { title: 'New', labels: ['bug'] })
  assert.equal(updated.title, 'New')
  const patch = calls.find(call => call.method === 'PATCH')
  assert.equal(patch.url, `${base}/repos/o/issues/IL67YF`)
  assert.equal(patch.body.repo, 'r')
  const labelPut = calls.find(call => call.method === 'PUT' && call.url.endsWith('/labels'))
  assert.deepEqual(labelPut.body, ['bug'])
  assert.equal(labelPut.headers['content-type'], 'application/json')
  const found = await forge.searchIssues('o/r', 'in:title Crash')
  assert.equal(found[0].number, 'IL67YF')
  const got = await forge.getIssue('o/r', 'IL67YF')
  assert.equal(got.number, 'IL67YF')
  assert.equal(got.state, 'open')
})

test('gitee forge: addLabel adds (never replaces) labels and creates a missing label once', async () => {
  let attempts = 0
  const { fetchImpl, calls } = recorder((call) => {
    if (call.url.endsWith('/issues/IL67YF/labels')) {
      attempts += 1
      return attempts === 1 ? { status: 422, body: { message: 'label not exist' } } : { body: [] }
    }
    if (call.url.endsWith('/repos/o/r/labels') && call.method === 'POST') return { status: 201, body: { name: '已处理' } }
    return { body: null }
  })
  const forge = createGiteeForge({ baseUrl: base, token: async () => 't', fetchImpl })
  await forge.addLabel('o/r', 'IL67YF', '已处理')
  assert.ok(calls.some(call => call.url.endsWith('/repos/o/r/labels') && call.method === 'POST' && call.body.name === '已处理'))
  const labelCalls = calls.filter(call => call.url.endsWith('/issues/IL67YF/labels'))
  assert.equal(labelCalls.length, 2)
  // POST appends the label; PUT would replace the issue's whole label set.
  assert.ok(labelCalls.every(call => call.method === 'POST'))
  assert.deepEqual(labelCalls[1].body, ['已处理'])
})

test('gitee forge: a merged PR poll snapshot is closed with merged=true and emits pr_merged', async () => {
  const { fetchImpl } = recorder((call) => {
    if (call.url.includes('/issues?')) return { body: [] }
    if (call.url.includes('/pulls?')) {
      return { body: [{
        number: 9, title: 'merged pr', state: 'merged', merged_at: '2026-12-26T10:00:00Z',
        labels: [], user: { login: 'alice' }, created_at: '2026-12-26T09:00:00Z', updated_at: '2026-12-26T10:00:00Z',
        head: { sha: 'h9', ref: 'agent/issue-IL67YF' }, base: { ref: 'main' },
      }] }
    }
    return { body: null }
  })
  const forge = createGiteeForge({ baseUrl: base, token: async () => 't', fetchImpl })
  const result = await forge.pollOpenObjects('o/r')
  assert.equal(result.objects[0].state, 'closed')
  assert.equal(result.objects[0].merged, true)
  const { events } = buildPollEvents({
    forge: 'gitee', repository: 'o/r',
    observations: { objects: result.objects },
    previous: new Map([['pr:9', {
      objectType: 'pr', number: 9, state: 'open', merged: false, labels: [], updatedAt: '2026-12-26T09:00:00Z',
    }]]),
  })
  assert.deepEqual(events.map(event => event.kind), ['pr_merged'])
  assert.equal(events[0].externalState, undefined)
})

test('gitee forge poll: a PR comment target uses the pull request number', async () => {
  const { fetchImpl } = recorder((call) => {
    if (call.url.includes('/issues?')) return { body: [] }
    if (call.url.includes('/pulls?')) return { body: [] }
    if (call.url.includes('/issues/comments?')) {
      return { body: [{
        id: 21, body: 'pr note', user: { login: 'bob' }, updated_at: '2026-12-19T00:01:00Z',
        target: { pull_request: { number: 12 }, issue: { number: 'I-shadow' } },
      }] }
    }
    if (call.url.endsWith('/pulls/12')) return { body: { number: 12, title: 'p', state: 'open', labels: [], user: { login: 'alice' }, head: { sha: 'h12', ref: 'f' }, base: { ref: 'main' } } }
    if (call.url.endsWith('/pulls/12/comments')) return { body: [] }
    return { body: null }
  })
  const forge = createGiteeForge({ baseUrl: base, token: async () => 't', fetchImpl })
  const result = await forge.pollChanges('o/r', { since: '2026-12-19T00:00:00.000Z', tracked: {} })
  assert.deepEqual(result.comments.map(comment => [comment.objectType, comment.number]), [['pr', 12]])
  assert.ok(result.objects.some(object => object.objectType === 'pr' && object.number === 12))
})

test('gitee forge: PR calls use pull number paths and read object head/base fields', async () => {
  const pr = {
    number: 14, state: 'open', title: 'PR', body: 'B', html_url: 'u14',
    head: { ref: 'agent/issue-IL67YF', sha: 'headsha' }, base: { ref: 'main', sha: 'basesha' },
    merged_at: null, user: { login: 'bot' }, labels: [], update_at: '2026-12-26T10:00:00+08:00',
    created_at: '2026-12-26T09:00:00+08:00', updated_at: '2026-12-26T10:00:00+08:00',
  }
  const { fetchImpl, calls } = recorder((call) => {
    if (call.url.endsWith('/pulls') && call.method === 'POST') return { status: 201, body: { ...pr, number: 15, html_url: 'u15' } }
    if (call.url.includes('/pulls?')) {
      if (call.url.includes('head=agent')) return { body: [pr] }
      return { body: [pr] }
    }
    if (call.url.includes('/pulls/14/comments') && call.method === 'POST') return { status: 201, body: { id: 99, html_url: 'c99' } }
    if (call.url.endsWith('/pulls/14')) return { body: pr }
    if (call.url.includes('/commits/headsha/check-runs')) return { body: { total_count: 1, check_runs: [{ id: 5, name: 'ci', status: 'completed', conclusion: 'success', head_sha: 'headsha' }] } }
    if (call.url.includes('/compare/')) return { body: { base_commit: { sha: 'basesha' }, merge_base_commit: { sha: 'basesha' }, commits: [] } }
    return { body: null }
  })
  const forge = createGiteeForge({ baseUrl: base, token: async () => 't', fetchImpl })
  const created = await forge.createPr('o/r', { head: 'agent/issue-IL67YF', base: 'main', title: 'T', body: 'B' })
  assert.equal(created.number, 15)
  assert.equal(created.headSha, 'headsha')
  assert.equal(calls[0].url, `${base}/repos/o/r/pulls`)
  assert.equal(calls[0].body.head, 'agent/issue-IL67YF')
  const branches = await forge.findPrForBranch('o/r', 'agent/issue-IL67YF')
  assert.equal(branches[0].number, 14)
  assert.equal(branches[0].headRefName, 'agent/issue-IL67YF')
  assert.equal(branches[0].headRefOid, 'headsha')
  const view = await forge.viewPr('o/r', 14)
  assert.equal(view.ciState, 'pass')
  assert.equal(view.draft, false)
  assert.equal(view.hasConflicts, null)
  assert.equal(view.behindBase, false)
  assert.equal(view.headRefName, 'agent/issue-IL67YF')
  const commented = await forge.comment('o/r', 14, 'hi', { objectType: 'pr' })
  assert.equal(commented.id, 99)
  assert.ok(calls.some(call => call.url === `${base}/repos/o/r/pulls/14/comments` && call.method === 'POST'))
  await forge.comment('o/r', 'IL67YF', 'hi', { objectType: 'issue' })
  assert.ok(calls.some(call => call.url === `${base}/repos/o/r/issues/IL67YF/comments`))
})

test('gitee forge: PR state maps merged/closed/open and mergeable to conflicts', async () => {
  const { fetchImpl } = recorder((call) => {
    if (call.url.endsWith('/pulls/14')) return { body: { number: 14, state: 'merged', merged_at: '2026-12-26T10:00:00Z', mergeable: true, html_url: 'u', head: { sha: 'h', ref: 'f' }, base: { ref: 'main', sha: 'b' } } }
    if (call.url.endsWith('/pulls/15')) return { body: { number: 15, state: 'closed', merged_at: null, mergeable: false, html_url: 'u', head: { sha: 'h', ref: 'f' }, base: { ref: 'main', sha: 'b' } } }
    if (call.url.includes('/commits/h/check-runs')) return { body: { total_count: 0, check_runs: [] } }
    if (call.url.includes('/compare/')) return { status: 404, body: { message: 'Not Found' } }
    return { body: {} }
  })
  const forge = createGiteeForge({ baseUrl: base, token: async () => 't', fetchImpl })
  const merged = await forge.viewPr('o/r', 14)
  assert.equal(merged.merged, true)
  assert.equal(merged.state, 'merged')
  assert.equal(merged.hasConflicts, false)
  assert.equal(merged.ciState, 'none')
  const closed = await forge.viewPr('o/r', 15)
  assert.equal(closed.merged, false)
  assert.equal(closed.state, 'closed')
  assert.equal(closed.hasConflicts, true)
})

test('gitee forge: trusted creators are the owner and write-level collaborators; failed lookups are external', async () => {
  const { fetchImpl, calls } = recorder((call) => {
    if (call.url.includes('/issues?')) {
      if (call.url.includes('state=progressing')) return { body: [] }
      return { body: [
        { number: 'I1', title: 'owner', state: 'open', user: { login: 'o' }, labels: [], created_at: '2026-12-26T00:00:00Z', updated_at: '2026-12-26T00:00:00Z' },
        { number: 'I2', title: 'writer', state: 'open', user: { login: 'writer' }, labels: [], created_at: '2026-12-26T00:00:00Z', updated_at: '2026-12-26T00:00:00Z' },
        { number: 'I3', title: 'reader', state: 'open', user: { login: 'reader' }, labels: [], created_at: '2026-12-26T00:00:00Z', updated_at: '2026-12-26T00:00:00Z' },
        { number: 'I4', title: 'stranger', state: 'open', user: { login: 'stranger' }, labels: [], created_at: '2026-12-26T00:00:00Z', updated_at: '2026-12-26T00:00:00Z' },
      ] }
    }
    if (call.url.includes('/pulls?')) return { body: [] }
    if (call.url.includes('/collaborators/writer/permission')) return { body: { permission: 'write' } }
    if (call.url.includes('/collaborators/reader/permission')) return { body: { permission: 'read' } }
    if (call.url.includes('/collaborators/stranger/permission')) return { status: 404, body: { message: 'Not Found' } }
    return { body: null }
  })
  const forge = createGiteeForge({ baseUrl: base, token: async () => 't', fetchImpl })
  const result = await forge.pollOpenObjects('o/r')
  assert.deepEqual(result.objects.map(item => [item.number, item.trusted]), [
    ['I1', true], ['I2', true], ['I3', false], ['I4', false],
  ])
  assert.equal(calls.filter(call => call.url.includes('/permission')).length, 3, 'owner is trusted without a lookup')
  assert.ok(calls.some(call => call.url.includes('/issues?') && call.url.includes('state=progressing')))
})

test('gitee forge poll: issue since list, repository comment feed, tracked PR comments and check-runs', async () => {
  const { fetchImpl, calls } = recorder((call) => {
    if (call.url.includes('/issues?')) {
      return { body: [{ number: 'IL67YF', title: 'i', body: 'b', state: 'open', labels: [], user: { login: 'alice' }, created_at: '2026-12-18T00:00:00Z', updated_at: '2026-12-19T00:00:00Z' }] }
    }
    if (call.url.includes('/pulls?')) {
      return { body: [{ number: 5, title: 'pr', body: 'b', state: 'open', labels: [], user: { login: 'alice' }, created_at: '2026-12-18T00:00:00Z', updated_at: '2026-12-19T00:00:00Z', head: { sha: 'sha-5', ref: 'f' }, base: { ref: 'main' }, api_reviewers: [{ login: 'carol', accept: true }, { login: 'dave', accept: false }] }] }
    }
    if (call.url.includes('/issues/comments?')) {
      return { body: [{ id: 11, body: 'hi', user: { login: 'bob' }, updated_at: '2026-12-19T00:01:00Z', created_at: '2026-12-19T00:01:00Z', target: { issue: { number: 'IL67YF' } } }] }
    }
    if (call.url.includes('/pulls/5/comments?')) {
      return { body: [
        { id: 12, body: 'inline', comment_type: 'diff_comment', user: { login: 'bob' }, updated_at: '2026-12-19T00:02:00Z', created_at: '2026-12-19T00:02:00Z' },
        { id: 13, body: 'old', comment_type: 'pr_comment', user: { login: 'bob' }, updated_at: '2026-12-18T00:00:00Z', created_at: '2026-12-18T00:00:00Z' },
      ] }
    }
    if (call.url.endsWith('/pulls/5')) return { body: { number: 5, api_reviewers: [{ login: 'carol', accept: true }, { login: 'dave', accept: false }] } }
    if (call.url.includes('/commits/sha-5/check-runs?')) {
      return { body: { total_count: 2, check_runs: [
        { id: 71, name: 'ci', status: 'completed', conclusion: 'failure', head_sha: 'sha-5', completed_at: '2026-12-19T00:03:00Z' },
        { id: 72, name: 'lint', status: 'in_progress', conclusion: null, head_sha: 'sha-5' },
      ] } }
    }
    if (call.url.includes('/collaborators/')) return { body: { permission: 'read' } }
    return { body: null }
  })
  const forge = createGiteeForge({ baseUrl: base, token: async () => 't', fetchImpl })
  const since = '2026-12-19T00:00:00.000Z'
  const result = await forge.pollChanges('o/r', { since, tracked: { prs: [{ number: 5, headSha: 'sha-5', internal: true }] } })
  assert.ok(calls.some(call => call.url.includes('/issues?') && call.url.includes('since=')))
  assert.ok(calls.some(call => call.url.includes('/pulls?') && call.url.includes('since=')))
  assert.ok(calls.some(call => call.url.includes('/issues/comments?') && call.url.includes('since=')))
  assert.deepEqual(result.objects.filter(o => o.objectType === 'issue').map(o => [o.number, o.trusted]), [['IL67YF', false]])
  assert.deepEqual(result.comments.map(c => [c.id, c.objectType, Boolean(c.review)]), [[11, 'issue', false], [12, 'pr', true]])
  assert.deepEqual(result.approvals, [{ number: 5, approvedBy: ['carol'] }])
  assert.deepEqual(result.checks.map(c => [c.checkName, c.conclusion]), [['ci', 'failure']])
  assert.equal(result.objects[0].number, 'IL67YF')
})

test('gitee forge release support: files, tags (string commit), releases and merge commit discovery', async () => {
  const { fetchImpl, calls } = recorder((call) => {
    if (call.url.includes('/repos/o/r/contents/package.json')) return { body: { type: 'file', encoding: 'base64', content: Buffer.from('{"version":"0.2.0"}').toString('base64') } }
    if (call.url.includes('/repos/o/r/tags?') && call.method === 'GET') return { body: [{ name: 'v0.1.0', commit: 's1' }] }
    if (call.url.endsWith('/repos/o/r/tags') && call.method === 'POST') return { status: 201, body: { name: 'v0.2.0', commit: 's2' } }
    if (call.url.endsWith('/repos/o/r/releases') && call.method === 'POST') return { status: 201, body: { id: 1, tag_name: 'v0.2.0', html_url: 'https://gitee.com/o/r/releases/tag/v0.2.0' } }
    if (call.url.includes('/releases/tags/v0.2.0')) return { status: 404, body: { message: 'Not Found' } }
    if (call.url.endsWith('/repos/o/r/pulls/9')) return { body: { number: 9, state: 'merged', merged_at: '2026-12-26T10:00:00Z', head: { sha: 'headsha' }, base: { ref: 'main' } } }
    if (call.url.includes('/repos/o/r/commits?')) return { body: [
      { sha: 'other-sha', parents: [{ sha: 'p1' }], commit: { message: 'feat: other' } },
      { sha: 'merge-sha', parents: [{ sha: 'b1' }, { sha: 'headsha' }], commit: { message: '!9 title\n\nMerge pull request !9 from fork/branch' } },
    ] }
    return { body: null }
  })
  const forge = createGiteeForge({ baseUrl: base, token: async () => 't', fetchImpl })
  assert.equal(await forge.getFile('o/r', 'package.json', 'merge-sha'), '{"version":"0.2.0"}')
  assert.deepEqual(await forge.listTags('o/r'), [{ name: 'v0.1.0', sha: 's1' }])
  assert.deepEqual(await forge.createTag('o/r', { name: 'v0.2.0', sha: 's2' }), { name: 'v0.2.0', sha: 's2' })
  const created = await forge.createRelease('o/r', { tag: 'v0.2.0', title: 'Release v0.2.0', notes: 'n', sha: 's2' })
  assert.equal(created.url, 'https://gitee.com/o/r/releases/tag/v0.2.0')
  const releasePost = calls.find(call => call.url.endsWith('/releases') && call.method === 'POST')
  assert.equal(releasePost.body.tag_name, 'v0.2.0')
  assert.equal(releasePost.body.target_commitish, 's2')
  assert.equal(releasePost.body.name, 'Release v0.2.0')
  assert.equal(releasePost.body.body, 'n')
  assert.equal(await forge.findRelease('o/r', 'v0.2.0'), null)
  assert.equal(await forge.getMergeCommit('o/r', 9), 'merge-sha')
  const commitsCall = calls.find(call => call.url.includes('/repos/o/r/commits?'))
  assert.ok(commitsCall.url.includes('sha=main'))
  assert.ok(commitsCall.url.includes('since='))
})

test('gitee forge: listPrFiles reads the PR files endpoint and keeps both sides of a rename', async () => {
  const { fetchImpl, calls } = recorder((call) => {
    if (call.url.includes('/repos/o/r/pulls/5/files')) return { body: [
      { filename: 'docs/guide.md' },
      { filename: 'lib/new.js', previous_filename: 'lib/old.js' },
    ] }
    return { body: null }
  })
  const forge = createGiteeForge({ baseUrl: base, token: async () => 't', fetchImpl })
  assert.deepEqual(await forge.listPrFiles('o/r', 5), ['docs/guide.md', 'lib/new.js', 'lib/old.js'])
  assert.ok(calls.some(call => call.url.includes('/repos/o/r/pulls/5/files') && call.url.includes('per_page=100') && call.url.includes('page=1')))
})

test('gitee forge: a PR merged by squash is found by its !N message without a head parent', async () => {
  const { fetchImpl } = recorder((call) => {
    if (call.url.endsWith('/repos/o/r/pulls/12')) return { body: { number: 12, state: 'merged', merged_at: '2026-12-26T10:00:00Z', head: { sha: 'headsha' }, base: { ref: 'main' } } }
    if (call.url.includes('/repos/o/r/commits?')) return { body: [
      { sha: 'squash-sha', parents: [{ sha: 'b1' }], commit: { message: '!12 fix: squash\n\n* fix' } },
    ] }
    return { body: null }
  })
  const forge = createGiteeForge({ baseUrl: base, token: async () => 't', fetchImpl })
  assert.equal(await forge.getMergeCommit('o/r', 12), 'squash-sha')
})

test('gitee forge: an unmerged PR has no merge commit', async () => {
  const { fetchImpl } = recorder(() => ({ body: { number: 12, state: 'open', merged_at: null, head: { sha: 'h' }, base: { ref: 'main' } } }))
  const forge = createGiteeForge({ baseUrl: base, token: async () => 't', fetchImpl })
  assert.equal(await forge.getMergeCommit('o/r', 12), null)
})

test('gitee CI state: no check runs is none, pending/failure/success map to ciState', () => {
  assert.equal(giteeCiState({ total_count: 0, check_runs: [] }), 'none')
  assert.equal(giteeCiState({ total_count: 1, check_runs: [{ status: 'in_progress' }] }), 'pending')
  assert.equal(giteeCiState({ total_count: 1, check_runs: [{ status: 'completed', conclusion: 'failure' }] }), 'fail')
  assert.equal(giteeCiState({ total_count: 1, check_runs: [{ status: 'completed', conclusion: 'success' }] }), 'pass')
  assert.equal(giteeCiState({ total_count: 1, check_runs: [{ status: 'completed', conclusion: 'neutral' }] }), 'pass')
  assert.equal(giteeCiState(null), 'unknown')
})

// ---- string Issue numbers across poll-events / router / provenance ----------

test('string issue numbers: snapshot, event ids and branch names keep the opaque id', async () => {
  const snapshot = normalizeSnapshot({
    objectType: 'issue', number: 'IL67YF', title: 't', body: 'b', state: 'open', labels: [], actor: 'alice',
    createdAt: '2026-12-26T00:00:00.000Z', updatedAt: '2026-12-26T01:00:00.000Z',
  })
  assert.equal(snapshot.number, 'IL67YF')
  assert.equal(snapshotId('issue', 'IL67YF'), 'issue:IL67YF')
  const { events } = buildPollEvents({
    forge: 'gitee', repository: 'o/r',
    observations: { objects: [snapshot] },
    previous: new Map([[snapshotId('issue', 'IL67YF'), { ...snapshot, title: 'old' }]]),
    baselineAt: '2026-12-26T00:00:00.000Z',
  })
  assert.equal(events[0].kind, 'issue_edited')
  assert.equal(events[0].number, 'IL67YF')
  assert.equal(events[0].providerEventId, 'poll:gitee:issue:IL67YF:issue_edited:2026-12-26T01:00:00.000Z')

  const repo = createRepo({ table: (() => { const tables = new Map(); return name => { if (!tables.has(name)) tables.set(name, new Map()); const m = tables.get(name); return { get: k => m.get(k), entries: () => m.entries(), keys: () => m.keys(), async put(k, v) { m.set(k, v) }, async delete(k) { return m.delete(k) } } } })() })
  const binding = { workspaceId: 'w1', workspacePath: '/tmp/w1', project: { forge: 'gitee', host: 'gitee.com', repository: 'o/r' }, enabled: true, policy: { triggerLabels: [], allowedIdentities: [], maxConcurrency: 2, retryLimit: 3 } }
  await repo.bindings.put('w1', binding)
  const runs = []
  const router = createRouter({ repo, createRun: async args => { runs.push(args); return { runId: 'run-1', ...args } } })
  const result = await router.handleEvent(binding, {
    providerEventId: 'd1', repository: 'o/r', objectType: 'issue', number: 'IL67YF', kind: 'issue_opened',
    actor: 'alice', version: '2026-12-26T00:00:00.000Z', title: 'Fix', state: 'open', labels: [], trusted: true,
  })
  assert.equal(result.admit, true)
  assert.equal(runs[0].branch, 'agent/issue-IL67YF')
  assert.equal(repo.ticketOf('w1', 'o/r', 'issue', 'IL67YF').number, 'IL67YF')
  assert.equal(repo.ticketOf('w1', 'o/r', 'issue', 'IL67YF').ticketId, 'w1|o/r|issue|IL67YF')
})

test('string issue numbers: provenance and closing references accept Gitee ids', () => {
  const call = { workspaceId: 'w1', toolName: 'superagent_create_issue', status: 'confirmed', receipt: { issueNumber: 'IL67YF' }, expectedExternal: { number: 'IL67YF', repository: 'o/r' } }
  assert.equal(issueIntentNumber(call), 'IL67YF')
  assert.equal(intentMatchesIssue(call, 'w1', 'o/r', 'IL67YF'), true)
  assert.equal(intentMatchesIssue(call, 'w1', 'o/r', 7), false)
  assert.deepEqual(issueRefsInPr('closes #IL67YF and references #12'), ['IL67YF', 12])
  assert.equal(closesIssueIn('Closes #IL67YF', 'IL67YF', 'o/r'), true)
  assert.equal(closesIssueIn('Closes #IL67YF', 'il67yf', 'o/r'), false)
})

test('gitee forge registry: resolves tokenRef, uses the default apiUrl and routes through fetch', async () => {
  const { createForgeRegistry } = await import('../lib/forge/index.js')
  const calls = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers ?? {} })
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ login: 'gitee-bot' }) }
  }
  try {
    const forgeFor = createForgeRegistry(async () => ({ code: 1, stdout: '', stderr: '' }), async ref => (ref === 'GITEE_TOKEN' ? 'tok' : undefined))
    const forge = forgeFor({ project: { forge: 'gitee', host: 'gitee.com', repository: 'o/r', tokenRef: 'GITEE_TOKEN' } })
    assert.equal(await forge.whoami(), 'gitee-bot')
    assert.equal(calls[0].url, 'https://gitee.com/api/v5/user')
    assert.equal(calls[0].headers.authorization, 'Bearer tok')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('superagent_update_issue accepts a Gitee string Issue id through the service', async () => {
  const { createService } = await import('../lib/core/service.js')
  const calls = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url)
    calls.push({ url: u, method: init.method ?? 'GET', body: init.body === undefined ? undefined : String(init.body) })
    let body = {}
    if (u.endsWith('/repos/o/r/issues/IL67YF') && (init.method ?? 'GET') === 'GET') {
      body = { number: 'IL67YF', title: 'Old', body: 'b', state: 'open', html_url: 'https://gitee.com/o/r/issues/IL67YF', updated_at: '2026-12-26T10:00:00Z' }
    } else if (u.endsWith('/repos/o/r/issues/IL67YF') && init.method === 'PATCH') {
      body = { number: 'IL67YF', title: 'New', html_url: 'https://gitee.com/o/r/issues/IL67YF' }
    } else if (u.endsWith('/user')) {
      body = { login: 'bot' }
    }
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) }
  }
  try {
    const tables = new Map()
    const domain = { name: 'test', table: (name) => {
      if (!tables.has(name)) tables.set(name, new Map())
      const m = tables.get(name)
      return { get: k => m.get(k), entries: () => m.entries(), keys: () => m.keys(), async put(k, v) { m.set(k, v) }, async delete(k) { return m.delete(k) } }
    }, close: async () => {} }
    const live = new Map()
    const services = {
      agents: {
        get: id => live.get(id), list: () => [...live.values()],
        create: async ({ sessionId }) => {
          const agent = { id: sessionId ?? 's1', session: { id: sessionId ?? 's1' }, model: { select() {} }, followup() {}, cancel() {}, steer() {} }
          live.set(agent.id, agent)
          return { agent, dispose: async () => live.delete(agent.id) }
        },
        resume: async ({ resumeSessionId }) => {
          const agent = { id: resumeSessionId, session: { id: resumeSessionId }, model: { select() {} }, followup() {}, cancel() {}, steer() {} }
          live.set(agent.id, agent)
          return { agent, dispose: async () => live.delete(agent.id) }
        },
      },
      sessionController: { create: async () => ({ sessionId: 'main-1' }), resolveAgent: async () => ({ agent: {} }) },
      workingDirectory: { get: () => undefined, set: async () => {} },
      agentPresets: { list: async () => [], mount: async () => {} },
      workspaceRegistry: { create: async () => ({ id: 'w1' }) },
    }
    const ctx = {
      ...services,
      get(name) {
        if (name === 'subprocess') return { spawn: () => ({ done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } }) }
        return services[name]
      },
      on: () => () => {},
      logger: { info() {} },
      storageDomain: { open: async () => domain },
    }
    const config = {
      pollIntervalMs: 0, readinessPollMs: 0,
      workspaces: [{
        workspacePath: '/tmp/w1', repository: 'o/r', forge: 'gitee', host: 'gitee.com',
        bot: { botId: 'b1', platform: 'dingtalk', clientId: 'APPKEY', clientSecret: 'APPSECRET', enabled: true },
      }],
    }
    const adapter = { platform: 'dingtalk', async send() { return { messageId: 'm' } }, status: () => 'running' }
    const service = await createService({ ctx, config, log: () => {}, adapters: new Map([['dingtalk', adapter]]) })
    await service.syncBindings()
    await service.repo.grants.put('grant:u1', { grantId: 'grant:u1', workspaceId: 'w1', type: 'user', targetId: 'u1', createdAt: new Date().toISOString() })
    await service.handleInbound({
      key: 'm1', platform: 'dingtalk', botId: 'b1', conversation: { id: 'dm-c1', type: 'dm' },
      sender: { platformUserId: 'u1' }, text: 'hi', replyTarget: { kind: 'dingtalk' }, receivedAt: new Date().toISOString(),
    })
    const sessionId = [...live.keys()][0]
    await service.repo.tickets.put('w1|o/r|issue|IL67YF', {
      ticketId: 'w1|o/r|issue|IL67YF', workspaceId: 'w1', objectType: 'issue', number: 'IL67YF', repository: 'o/r',
      state: 'tracking', externalState: 'open', labels: [], title: 'Old', body: 'b', links: [], createdAt: 't', updatedAt: 't',
    })
    const updated = await service.tool.updateIssue({ number: 'IL67YF', title: 'New' }, { agent: { id: sessionId } })
    assert.equal(updated.number, 'IL67YF')
    assert.equal(updated.title, 'New')
    // Gitee's update endpoint is owner-scoped with the repo in the form body.
    assert.ok(calls.some(call => call.method === 'PATCH' && call.url.endsWith('/repos/o/issues/IL67YF') && call.body.includes('repo=r')))
    const intent = service.repo.allCalls().find(call => call.toolName === 'superagent_update_issue')
    assert.equal(intent.expectedExternal.number, 'IL67YF')
    assert.equal(intent.receipt.issueNumber, 'IL67YF')
    assert.equal(service.repo.ticketOf('w1', 'o/r', 'issue', 'IL67YF').title, 'New')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('poller: a self-created Gitee Issue with a string id opens through the baseline', async () => {
  const { createEventPoller } = await import('../lib/core/poller.js')
  const { createRepo } = await import('../lib/store/repo.js')
  const tables = new Map()
  const domain = { name: 'test', table: (name) => {
    if (!tables.has(name)) tables.set(name, new Map())
    const m = tables.get(name)
    return { get: k => m.get(k), entries: () => m.entries(), keys: () => m.keys(), async put(k, v) { m.set(k, v) }, async delete(k) { return m.delete(k) } }
  }, close: async () => {} }
  const binding = {
    workspaceId: 'w1', enabled: true, project: { forge: 'gitee', host: 'gitee.com', repository: 'o/r' },
    policy: { triggerLabels: [], allowedIdentities: [], maxConcurrency: 2, retryLimit: 3 },
  }
  const repo = createRepo(domain)
  await repo.bindings.put('w1', binding)
  await repo.calls.put('issue:c1', {
    callId: 'issue:c1', workspaceId: 'w1', runId: 'run-im', toolName: 'superagent_create_issue',
    status: 'confirmed', receipt: { issueNumber: 'IL67YF' },
    expectedExternal: { number: 'IL67YF', repository: 'o/r' },
  })
  const created = {
    objectType: 'issue', number: 'IL67YF', title: 'Gitee issue', body: 'b', state: 'open',
    labels: [], actor: 'alice', createdAt: '2026-12-18T00:00:00.000Z', updatedAt: '2026-12-18T01:00:00.000Z',
  }
  const forge = {
    async pollOpenObjects() { return { objects: [created] } },
    async pollChanges() { return { objects: [], comments: [], reviews: [], checks: [] } },
  }
  const runs = []
  const router = createRouter({ repo, createRun: async args => { runs.push(args); return { runId: `run-${runs.length}` } } })
  const poller = createEventPoller({
    repo, forgeFor: () => forge, ingest: (b, event) => router.handleEvent(b, event),
    now: () => Date.parse('2026-12-19T00:05:00.000Z'),
  })
  await poller.poll()
  assert.equal(repo.ticketOf('w1', 'o/r', 'issue', 'IL67YF')?.state, 'pending')
  assert.equal(runs.length, 1)
  assert.equal(runs[0].branch, 'agent/issue-IL67YF')
  assert.equal(repo.eventsOfWorkspace('w1').length, 1)
  await poller.poll()
  assert.equal(runs.length, 1)
})

test('gitee forge: HTTP errors report the request and message; a non-list breaks pagination', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => ({
    ok: false, status: 401,
    headers: { get: () => null },
    text: async () => JSON.stringify({ message: 'bad token gtp_secret_token_value' }),
  })
  try {
    const forge = createGiteeForge({ baseUrl: base, token: async () => 'gtp_secret_token_value' })
    await assert.rejects(() => forge.whoami(), (error) => {
      assert.match(error.message, /gitee GET \/user failed \(401\)/)
      assert.match(error.message, /bad token/)
      return true
    })
  } finally {
    globalThis.fetch = originalFetch
  }
  const { fetchImpl } = recorder(() => ({ body: { message: 'not a list' } }))
  const forge = createGiteeForge({ baseUrl: base, token: async () => 't', fetchImpl })
  await assert.rejects(() => forge.listTags('o/r'), /non-list response/)
})

test('gitee forge: findMergeCommit reads a string commit field as well as commit.message', async () => {
  const { fetchImpl } = recorder((call) => {
    if (call.url.endsWith('/pulls/31')) return { body: { number: 31, state: 'merged', merged_at: '2026-12-26T10:00:00Z', head: { sha: 'h31' }, base: { ref: 'main' } } }
    if (call.url.includes('/commits?')) {
      return { body: [{ sha: 'm31', commit: '!31 squash merged', parents: ['p1'] }] }
    }
    return { body: null }
  })
  const forge = createGiteeForge({ baseUrl: base, token: async () => 't', fetchImpl })
  assert.equal(await forge.getMergeCommit('o/r', 31), 'm31')
})
