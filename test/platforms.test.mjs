import test from 'node:test'
import assert from 'node:assert/strict'
import { evaluateAdmission } from '../lib/core/ticket-logic.js'
import { createGiteaForge } from '../lib/forge/gitea.js'
import { createGitlabForge } from '../lib/forge/gitlab.js'
import { createGithubForge } from '../lib/forge/github.js'
import { guardDecision } from '../lib/tools/guards.js'

// ---- ForgePorts: assert the exact REST calls against a recording fetch ----

function recorder(respond) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET', headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined })
    const result = respond(calls.at(-1))
    const headers = new Map(Object.entries(result.headers ?? {}).map(([key, value]) => [key.toLowerCase(), String(value)]))
    return {
      ok: result.status === undefined || result.status < 400,
      status: result.status ?? 200,
      headers: { get: name => headers.get(String(name).toLowerCase()) ?? null },
      text: async () => JSON.stringify(result.body ?? {}),
    }
  }
  return { fetchImpl, calls }
}

test('worker guard denies platform merge CLIs and merge API calls; PR creation and ordinary commands pass', () => {
  for (const command of ['glab mr merge 1', 'tea pulls merge 1', 'curl -X PUT https://git/api/v4/projects/1/merge_requests/2/merge', 'curl -X POST https://gitea/api/v1/repos/o/r/pulls/2/merge']) {
    assert.equal(guardDecision('bash', { command }, 'worker')?.kind, 'deny', command)
  }
  for (const command of ['tea pr create --title x', 'glab mr create --title x', 'gh pr create --title x']) {
    assert.equal(guardDecision('bash', { command }, 'worker'), null, command)
  }
  assert.equal(guardDecision('bash', { command: 'npm test' }, 'worker'), null)
  assert.equal(guardDecision('bash', { command: 'glab mr view 1' }, 'worker'), null)
})

test('gitea forge: whoami reads /user with the token header; gitlab whoami reads /user', async () => {
  const g = recorder(() => ({ body: { login: 'bot' } }))
  const gf = createGiteaForge({ baseUrl: 'http://g/api/v1', token: async () => 'tok', fetchImpl: g.fetchImpl })
  assert.equal(await gf.whoami(), 'bot')
  assert.equal(g.calls[0].url, 'http://g/api/v1/user')
  assert.equal(g.calls[0].headers.authorization, 'token tok')
  const l = recorder(() => ({ body: { username: 'bot' } }))
  const lf = createGitlabForge({ baseUrl: 'http://l/api/v4', token: async () => 'gltok', fetchImpl: l.fetchImpl })
  assert.equal(await lf.whoami(), 'bot')
  assert.equal(l.calls[0].url, 'http://l/api/v4/user')
})

test('gitea forge: issue/PR/comment calls use the REST v1 paths with a token header', async () => {
  const { fetchImpl, calls } = recorder((call) => {
    if (call.url.endsWith('/issues') && call.method === 'POST') return { body: { number: 3, html_url: 'u3' } }
    if (call.url.includes('/issues?')) return { body: [{ number: 1, title: 'Fix cache', html_url: 'u1', state: 'open', body: 'b' }] }
    if (call.url.endsWith('/pulls') && call.method === 'POST') return { body: { number: 5, html_url: 'p5', head: { sha: 'sha' } } }
    if (call.url.includes('/pulls?')) return { body: [{ number: 5, html_url: 'p5', state: 'open', head: { ref: 'agent/issue-1', sha: 'sha' }, merged: false }] }
    if (call.url.endsWith('/comments')) return { body: { id: 9, html_url: 'c9' } }
    return { body: {} }
  })
  const forge = createGiteaForge({ baseUrl: 'http://127.0.0.1:3303/api/v1/', token: async () => 'tok', fetchImpl })
  const created = await forge.createIssue('saadmin/sa3repo', { title: 'T', body: 'B' })
  assert.equal(created.number, 3)
  assert.equal(calls[0].url, 'http://127.0.0.1:3303/api/v1/repos/saadmin/sa3repo/issues')
  assert.equal(calls[0].headers.authorization, 'token tok')
  const found = await forge.searchIssues('saadmin/sa3repo', 'in:title Fix cache')
  assert.equal(found[0].number, 1)
  const pr = await forge.createPr('saadmin/sa3repo', { head: 'agent/issue-1', base: 'main', title: 'T', body: 'B' })
  assert.equal(pr.number, 5)
  assert.equal(pr.headSha, 'sha')
  const branches = await forge.findPrForBranch('saadmin/sa3repo', 'agent/issue-1')
  assert.equal(branches.length, 1)
  assert.equal(branches[0].headRefName, 'agent/issue-1')
  const comment = await forge.comment('saadmin/sa3repo', 5, 'hi')
  assert.equal(comment.id, 9)
})

test('gitlab forge: merge request endpoints use iid and encoded project path', async () => {
  const { fetchImpl, calls } = recorder((call) => {
    if (call.url.endsWith('/notes')) return { body: { id: 4, web_url: 'n4' } }
    if (call.url.endsWith('/merge_requests') && call.method === 'POST') return { body: { iid: 16, web_url: 'mr16', sha: 'sha' } }
    if (call.url.includes('/merge_requests?')) return { body: [{ iid: 16, web_url: 'mr16', state: 'opened', source_branch: 'feature', sha: 'sha', merged_at: null }] }
    if (call.url.endsWith('/issues') && call.method === 'POST') return { body: { iid: 7, web_url: 'i7' } }
    return { body: {} }
  })
  const forge = createGitlabForge({ baseUrl: 'http://git.example/api/v4', token: async () => 'gltok', fetchImpl })
  const pr = await forge.createPr('group/proj', { head: 'feature', base: 'main', title: 'T', body: 'B' })
  assert.equal(pr.number, 16)
  assert.equal(pr.headSha, 'sha')
  assert.equal(calls[0].url, 'http://git.example/api/v4/projects/group%2Fproj/merge_requests')
  assert.equal(calls[0].body.source_branch, 'feature')
  assert.equal(calls[0].body.target_branch, 'main')
  assert.equal(calls[0].headers['private-token'], 'gltok')
  const list = await forge.findPrForBranch('group/proj', 'feature')
  assert.equal(list.length, 1)
  assert.equal(list[0].headRefOid, 'sha')
  const note = await forge.comment('group/proj', 16, 'hi')
  assert.equal(note.id, 4)
  const issue = await forge.createIssue('group/proj', { title: 'T', body: 'B' })
  assert.equal(issue.number, 7)
})

// ---- polling fetchers -----------------------------------------------------

test('gitlab forge poll: updated_after lists, notes since, approvals and pipelines', async () => {
  const { fetchImpl, calls } = recorder((call) => {
    if (call.url.includes('/issues?')) return { body: [{ iid: 3, title: 'i', description: 'b', state: 'opened', labels: ['ready'], author: { username: 'alice' }, created_at: '2026-12-18T00:00:00Z', updated_at: '2026-12-19T00:00:00Z' }] }
    if (call.url.includes('/merge_requests?')) return { body: [{ iid: 5, title: 'mr', description: 'b', state: 'opened', labels: [], author: { username: 'alice' }, created_at: '2026-12-18T00:00:00Z', updated_at: '2026-12-19T00:00:00Z', source_branch: 'f', target_branch: 'main', sha: 'sha-mr' }] }
    if (call.url.includes('/issues/3/notes')) return { body: [{ id: 11, body: 'hi', author: { username: 'bob' }, created_at: '2026-12-19T00:01:00Z' }] }
    if (call.url.includes('/merge_requests/5/notes')) return { body: [{ id: 12, body: 'inline', author: { username: 'bob' }, created_at: '2026-12-19T00:02:00Z', type: 'DiffNote' }, { id: 13, body: 'system', system: true, created_at: '2026-12-19T00:03:00Z' }] }
    if (call.url.endsWith('/merge_requests/5/approvals')) return { body: { approved_by: [{ user: { username: 'carol' } }] } }
    if (call.url.includes('/pipelines?')) return { body: [{ id: 71, sha: 'sha-mr', status: 'success', updated_at: '2026-12-19T00:04:00Z' }, { id: 72, sha: 'sha-mr', status: 'running', updated_at: '2026-12-19T00:05:00Z' }] }
    return { body: [] }
  })
  const forge = createGitlabForge({ baseUrl: 'http://git.example/api/v4', token: async () => 't', fetchImpl })
  const since = '2026-12-19T00:00:00.000Z'
  const result = await forge.pollChanges('g/p', { since, tracked: { prs: [{ number: 5, headSha: 'sha-mr', internal: true }] } })
  assert.ok(calls.some(c => c.url.includes('/issues?') && c.url.includes('updated_after=')))
  assert.ok(calls.some(c => c.url.includes('/merge_requests?') && c.url.includes('updated_after=')))
  assert.ok(calls.some(c => c.url.includes('/merge_requests/5/approvals')))
  assert.ok(calls.some(c => c.url.includes('/pipelines?') && c.url.includes('sha=sha-mr')))
  assert.deepEqual(result.objects.map(o => [o.objectType, o.number]), [['issue', 3], ['pr', 5]])
  assert.equal(result.objects[1].headSha, 'sha-mr')
  assert.deepEqual(result.comments.map(c => [c.id, c.objectType, Boolean(c.review)]), [[11, 'issue', false], [12, 'pr', true]])
  assert.deepEqual(result.approvals, [{ number: 5, approvedBy: ['carol'] }])
  assert.deepEqual(result.checks.map(c => [c.checkId, c.conclusion]), [['71', 'success']])

  const baseline = await forge.pollOpenObjects('g/p')
  assert.deepEqual(baseline.objects.map(o => [o.objectType, o.number]), [['issue', 3], ['pr', 5]])
})

test('gitea forge poll: since lists issues/comments, reviews and commit statuses', async () => {
  const { fetchImpl, calls } = recorder((call) => {
    if (call.url.includes('/issues?')) return { body: [{ number: 4, title: 'i', body: 'b', state: 'open', labels: [{ name: 'ready' }], user: { login: 'alice' }, created_at: '2026-12-18T00:00:00Z', updated_at: '2026-12-19T00:00:00Z' }] }
    if (call.url.includes('/issues/comments?')) return { body: [{ id: 21, body: 'hi', user: { login: 'bob' }, created_at: '2026-12-19T00:01:00Z', updated_at: '2026-12-19T00:01:00Z', issue_url: 'http://g/api/v1/repos/o/r/issues/4' }] }
    if (call.url.includes('/pulls/6/reviews/31/comments')) return { body: [{ id: 22, body: 'inline', user: { login: 'bob' }, created_at: '2026-12-19T00:03:00Z', updated_at: '2026-12-19T00:03:00Z' }] }
    if (call.url.includes('/pulls/6/reviews')) return { body: [{ id: 31, state: 'APPROVED', body: 'lgtm', user: { login: 'carol' }, submitted_at: '2026-12-19T00:02:00Z' }] }
    if (call.url.includes('/pulls/6')) return { body: { number: 6, title: 'pr', body: 'b', state: 'open', head: { sha: 'sha-6', ref: 'f' }, base: { ref: 'main' }, user: { login: 'alice' }, created_at: '2026-12-18T00:00:00Z', updated_at: '2026-12-19T00:00:00Z' } }
    if (call.url.includes('/commits/sha-6/statuses')) return { body: [{ id: 81, state: 'failure', context: 'ci', sha: 'sha-6', created_at: '2026-12-19T00:04:00Z', updated_at: '2026-12-19T00:04:00Z' }, { id: 82, state: 'pending', context: 'ci', sha: 'sha-6', created_at: '2026-12-19T00:05:00Z' }] }
    return { body: [] }
  })
  const forge = createGiteaForge({ baseUrl: 'http://g/api/v1', token: async () => 't', fetchImpl })
  const since = '2026-12-19T00:00:00.000Z'
  const result = await forge.pollChanges('o/r', { since, tracked: { prs: [{ number: 6, headSha: 'sha-6', internal: true }] } })
  assert.ok(calls.some(c => c.url.includes('/issues?') && c.url.includes('since=')))
  assert.ok(calls.some(c => c.url.includes('/issues/comments?') && c.url.includes('since=')))
  assert.deepEqual(result.comments.map(c => [c.id, c.objectType, Boolean(c.review)]), [[21, 'issue', false], [22, 'pr', true]])
  assert.deepEqual(result.reviews.map(r => [r.reviewId, r.reviewState, r.actor]), [[31, 'approved', 'carol']])
  assert.deepEqual(result.checks.map(c => [c.checkId, c.conclusion]), [['81', 'failure']])
})

test('github forge poll: issues+PR snapshots, comments, reviews and checks via gh', async () => {
  const calls = []
  const run = async (argv) => {
    const path = argv[2] ?? ''
    calls.push(argv)
    const respond = body => ({ code: 0, stderr: '', stdout: JSON.stringify(body) })
    if (path.startsWith('repos/o/r/issues?')) return respond([
      { number: 4, title: 'i', body: 'b', state: 'open', labels: [{ name: 'ready' }], user: { login: 'alice' }, created_at: '2026-12-18T00:00:00Z', updated_at: '2026-12-19T00:00:00Z' },
      { number: 6, title: 'pr', state: 'open', pull_request: {}, created_at: '2026-12-18T00:00:00Z', updated_at: '2026-12-19T00:00:00Z' },
    ])
    if (path === 'repos/o/r/pulls/6') return respond({ number: 6, title: 'pr', body: 'b', state: 'open', labels: [], user: { login: 'alice' }, created_at: '2026-12-18T00:00:00Z', updated_at: '2026-12-19T00:00:00Z', head: { sha: 'sha-6', ref: 'f' }, base: { ref: 'main' } })
    if (path.startsWith('repos/o/r/issues/comments?')) return respond([{ id: 11, body: 'hi', user: { login: 'bob' }, updated_at: '2026-12-19T00:01:00Z', issue_url: 'https://api.github.com/repos/o/r/issues/4' }])
    if (path.startsWith('repos/o/r/pulls/comments?')) return respond([{ id: 12, body: 'inline', user: { login: 'bob' }, updated_at: '2026-12-19T00:02:00Z', pull_request_url: 'https://api.github.com/repos/o/r/pulls/6' }])
    if (path.startsWith('repos/o/r/pulls/6/reviews')) return respond([{ id: 31, state: 'APPROVED', body: 'lgtm', user: { login: 'carol' }, submitted_at: '2026-12-19T00:03:00Z' }])
    if (path.startsWith('repos/o/r/commits/sha-6/check-runs')) return respond({ check_runs: [{ id: 71, name: 'ci', status: 'completed', conclusion: 'failure', head_sha: 'sha-6', completed_at: '2026-12-19T00:04:00Z' }] })
    if (path.startsWith('repos/o/r/commits/sha-6/status')) return respond({ statuses: [{ id: 72, context: 'legacy', state: 'success', updated_at: '2026-12-19T00:05:00Z' }] })
    return respond({})
  }
  const forge = createGithubForge(run)
  const since = '2026-12-19T00:00:00.000Z'
  const result = await forge.pollChanges('o/r', { since, tracked: { prs: [{ number: 6, headSha: 'sha-6', internal: true }] } })
  assert.ok(calls.some(argv => argv[2].includes('repos/o/r/issues?')))
  assert.ok(calls.some(argv => argv[2].includes('since=')))
  assert.deepEqual(result.objects.map(o => [o.objectType, o.number]), [['issue', 4], ['pr', 6]])
  assert.equal(result.objects[1].headSha, 'sha-6')
  assert.deepEqual(result.comments.map(c => [c.id, c.objectType, Boolean(c.review)]), [[11, 'issue', false], [12, 'pr', true]])
  assert.deepEqual(result.reviews.map(r => [r.reviewId, r.reviewState]), [[31, 'approved']])
  assert.deepEqual(result.checks.map(c => [c.checkName, c.conclusion]), [['ci', 'failure'], ['legacy', 'success']])
})
