import test from 'node:test'
import assert from 'node:assert/strict'
import { createGiteaForge } from '../../src/host/forge/gitea.ts'
import { createGitlabForge } from '../../src/host/forge/gitlab.ts'
import { createGithubForge } from '../../src/host/forge/github.ts'
import { createGiteeForge } from '../../src/host/forge/gitee.ts'
import { resolveTokenValue } from '../../src/host/util/token-ref.ts'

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

test('platform token resolution prefers a credential reference or environment variable, then the direct value', async () => {
  const credentials = {
    resolve: async ref => (ref === 'STORED_TOKEN' ? { value: 'stored-token' } : undefined),
  }
  const env = { GIT_TOKEN: 'env-token' }
  assert.equal(await resolveTokenValue('STORED_TOKEN', { credentials, env }), 'stored-token')
  assert.equal(await resolveTokenValue('GIT_TOKEN', { credentials, env }), 'env-token')
  assert.equal(await resolveTokenValue('GIT_TOKEN', { env }), 'env-token')
  assert.equal(await resolveTokenValue('glpat-direct-token-123456', { credentials, env }), 'glpat-direct-token-123456')
  assert.equal(await resolveTokenValue('MISSING_TOKEN', { credentials, env }), undefined)
  assert.equal(await resolveTokenValue('', { credentials, env }), undefined)
  assert.equal(await resolveTokenValue('   ', { credentials, env }), undefined)

  // A failing credential lookup must not block a direct token or env fallback.
  const broken = { resolve: async () => { throw new Error('credential store unavailable') } }
  assert.equal(await resolveTokenValue('glpat-direct-token-123456', { credentials: broken, env }), 'glpat-direct-token-123456')
  assert.equal(await resolveTokenValue('GIT_TOKEN', { credentials: broken, env }), 'env-token')
})

test('GitLab and Gitea headers use a direct token or the value resolved from its reference', async () => {
  const credentials = {
    resolve: async ref => (ref === 'STORED_TOKEN' ? { value: 'stored-token' } : undefined),
  }
  const env = { GIT_TOKEN: 'env-token' }
  const tokenFor = ref => () => resolveTokenValue(ref, { credentials, env })

  const gitlabDirect = recorder(() => ({ body: { username: 'bot' } }))
  await createGitlabForge({ baseUrl: 'http://git.example/api/v4', token: tokenFor('glpat-direct-token-123456'), fetchImpl: gitlabDirect.fetchImpl }).whoami()
  assert.equal(gitlabDirect.calls[0].headers['private-token'], 'glpat-direct-token-123456')

  const gitlabRef = recorder(() => ({ body: { username: 'bot' } }))
  await createGitlabForge({ baseUrl: 'http://git.example/api/v4', token: tokenFor('STORED_TOKEN'), fetchImpl: gitlabRef.fetchImpl }).whoami()
  assert.equal(gitlabRef.calls[0].headers['private-token'], 'stored-token')

  const giteaDirect = recorder(() => ({ body: { login: 'bot' } }))
  await createGiteaForge({ baseUrl: 'http://gitea.example/api/v1', token: tokenFor('gitea-direct-token'), fetchImpl: giteaDirect.fetchImpl }).whoami()
  assert.equal(giteaDirect.calls[0].headers.authorization, 'token gitea-direct-token')

  const giteaEnv = recorder(() => ({ body: { login: 'bot' } }))
  await createGiteaForge({ baseUrl: 'http://gitea.example/api/v1', token: tokenFor('GIT_TOKEN'), fetchImpl: giteaEnv.fetchImpl }).whoami()
  assert.equal(giteaEnv.calls[0].headers.authorization, 'token env-token')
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

test('github forge poll: a terminal internal PR is not asked for reviews/check-runs/status', async () => {
  const calls = []
  const run = async (argv) => {
    const path = argv[2] ?? ''
    calls.push(path)
    const respond = body => ({ code: 0, stderr: '', stdout: JSON.stringify(body) })
    if (path.startsWith('repos/o/r/issues?')) return respond([])
    if (path.startsWith('repos/o/r/issues/comments?')) return respond([])
    if (path.startsWith('repos/o/r/pulls/comments?')) return respond([])
    if (path.startsWith('repos/o/r/pulls/7/reviews')) return respond([{ id: 31, state: 'APPROVED', body: 'lgtm', user: { login: 'carol' }, submitted_at: '2026-12-19T00:03:00Z' }])
    if (path.startsWith('repos/o/r/commits/sha-7/check-runs')) return respond({ check_runs: [{ id: 71, name: 'ci', status: 'completed', conclusion: 'failure', head_sha: 'sha-7', completed_at: '2026-12-19T00:04:00Z' }] })
    if (path.startsWith('repos/o/r/commits/sha-7/status')) return respond({ statuses: [{ id: 72, context: 'legacy', state: 'success', updated_at: '2026-12-19T00:05:00Z' }] })
    return respond({})
  }
  const forge = createGithubForge(run)
  const since = '2026-12-19T00:00:00.000Z'
  const result = await forge.pollChanges('o/r', {
    since,
    tracked: {
      prs: [
        { number: 5, headSha: 'sha-5', internal: true, state: 'closed', externalState: 'merged' },
        { number: 6, headSha: 'sha-6', internal: true, state: 'closed', externalState: 'closed' },
        { number: 7, headSha: 'sha-7', internal: true, state: 'waiting_external', externalState: 'open' },
      ],
    },
  })
  assert.ok(!calls.some(path => path.includes('/pulls/5/') || path.includes('/pulls/6/') || path.includes('sha-5') || path.includes('sha-6')))
  assert.ok(calls.some(path => path.startsWith('repos/o/r/pulls/7/reviews')))
  assert.ok(calls.some(path => path.startsWith('repos/o/r/commits/sha-7/check-runs')))
  assert.ok(calls.some(path => path.startsWith('repos/o/r/commits/sha-7/status')))
  assert.deepEqual(result.reviews.map(r => r.reviewId), [31])
  assert.deepEqual(result.checks.map(c => c.checkId), ['71', '72'])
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

// ---- release support on the three ForgePorts ------------------------------

test('gitea forge release support: file raw content, tags, release and merge commit', async () => {
  const { fetchImpl, calls } = recorder((call) => {
    if (call.url.includes('/contents/package.json')) return { body: { content: Buffer.from('{"version":"0.2.0"}').toString('base64'), encoding: 'base64' } }
    if (call.url.includes('/tags') && call.method === 'GET') return { body: [{ name: 'v0.1.0', commit: { sha: 's1' } }] }
    if (call.url.endsWith('/tags') && call.method === 'POST') return { body: { name: 'v0.2.0', commit: { sha: 's2' } } }
    if (call.url.includes('/releases') && call.method === 'GET') return { body: [] }
    if (call.url.includes('/releases') && call.method === 'POST') return { body: { html_url: 'u-release', tag_name: 'v0.2.0', name: 'Release v0.2.0', body: 'n' } }
    if (call.url.includes('/pulls/9')) return { body: { merge_commit_sha: 'merge-sha' } }
    return { body: {} }
  })
  const forge = createGiteaForge({ baseUrl: 'http://g/api/v1', token: async () => 't', fetchImpl })
  assert.equal(await forge.getFile('o/r', 'package.json', 'merge-sha'), '{"version":"0.2.0"}')
  assert.deepEqual(await forge.listTags('o/r'), [{ name: 'v0.1.0', sha: 's1' }])
  const tag = await forge.createTag('o/r', { name: 'v0.2.0', sha: 's2', message: 'Release v0.2.0' })
  assert.equal(tag.name, 'v0.2.0')
  const created = await forge.createRelease('o/r', { tag: 'v0.2.0', title: 'Release v0.2.0', notes: 'n' })
  assert.equal(created.url, 'u-release')
  assert.equal(await forge.findRelease('o/r', 'v0.2.0'), null, 'missing release is null, not an error')
  assert.equal(await forge.getMergeCommit('o/r', 9), 'merge-sha')
  assert.ok(calls.some(c => c.url.includes('/contents/package.json') && c.url.includes('ref=merge-sha')))
})

test('gitlab forge release support: files, tags, release and merge commit', async () => {
  const { fetchImpl, calls } = recorder((call) => {
    if (call.url.includes('/repository/files/package.json/raw')) return { body: undefined, raw: '{"version":"0.2.0"}' }
    if (call.url.includes('/repository/tags') && call.method === 'GET') return { body: [{ name: 'v0.1.0', commit: { id: 's1' } }] }
    if (call.url.includes('/repository/tags') && call.method === 'POST') return { body: { name: 'v0.2.0', commit: { id: 's2' } } }
    if (call.url.includes('/releases/') && call.method === 'GET') return { status: 404, body: { message: '404 Release Not Found' } }
    if (call.url.includes('/releases') && call.method === 'POST') return { body: { tag_name: 'v0.2.0', name: 'Release v0.2.0', description: 'n', _links: { self: 'u-release' } } }
    if (call.url.includes('/merge_requests/9')) return { body: { merge_commit_sha: 'merge-sha', sha: 'head' } }
    return { body: {} }
  })
  // recorder JSON-encodes the body; patch it to return raw text for the file endpoint.
  const rawFetch = async (url, init) => {
    if (String(url).includes('/repository/files/package.json/raw')) {
      calls.push({ url, method: init?.method ?? 'GET' })
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => '{"version":"0.2.0"}' }
    }
    return fetchImpl(url, init)
  }
  const forge = createGitlabForge({ baseUrl: 'http://g/api/v4', token: async () => 't', fetchImpl: rawFetch })
  assert.equal(await forge.getFile('g/p', 'package.json', 'merge-sha'), '{"version":"0.2.0"}')
  assert.deepEqual(await forge.listTags('g/p'), [{ name: 'v0.1.0', sha: 's1' }])
  assert.equal((await forge.createTag('g/p', { name: 'v0.2.0', sha: 's2', message: 'm' })).sha, 's2')
  assert.equal((await forge.createRelease('g/p', { tag: 'v0.2.0', title: 'Release v0.2.0', notes: 'n' })).url, 'u-release')
  assert.equal(await forge.findRelease('g/p', 'v0.2.0'), null)
  assert.equal(await forge.getMergeCommit('g/p', 9), 'merge-sha')
  assert.ok(calls.some(c => c.url.includes('/repository/files/package.json/raw') && c.url.includes('ref=merge-sha')))
  assert.ok(calls.some(c => c.url.includes('/repository/tags') && c.method === 'POST' && c.body.tag_name === 'v0.2.0' && c.body.ref === 's2'))
  assert.ok(calls.some(c => c.url.endsWith('/releases') && c.method === 'POST' && c.body.tag_name === 'v0.2.0'))
})

test('github forge release support: file raw, branches, tags, tag ref, release and merge commit', async () => {
  const calls = []
  const run = async (argv) => {
    calls.push(argv)
    const joined = argv.join(' ')
    const ok = body => ({ code: 0, stderr: '', stdout: typeof body === 'string' ? body : JSON.stringify(body) })
    if (joined.includes('/contents/package.json')) return ok('{"version":"0.2.0"}')
    if (joined.includes('/tags?')) return ok([{ name: 'v0.1.0', commit: { sha: 's1' } }])
    if (joined.includes('/git/refs')) return ok({})
    if (joined.includes('release create v0.2.0')) return ok('https://x/o/r/releases/v0.2.0\n')
    if (joined.includes('release view v0.2.0')) return { code: 1, stderr: 'release not found', stdout: '' }
    if (joined.includes('/pulls/9')) return ok({ merge_commit_sha: 'merge-sha' })
    return ok({})
  }
  const forge = createGithubForge(run)
  assert.equal(await forge.getFile('o/r', 'package.json', 'merge-sha'), '{"version":"0.2.0"}')
  assert.deepEqual(await forge.listTags('o/r'), [{ name: 'v0.1.0', sha: 's1' }])
  assert.equal((await forge.createTag('o/r', { name: 'v0.2.0', sha: 's2', message: 'm' })).name, 'v0.2.0')
  assert.equal((await forge.createRelease('o/r', { tag: 'v0.2.0', title: 'Release v0.2.0', notes: 'n' })).url, 'https://x/o/r/releases/v0.2.0')
  assert.equal(await forge.findRelease('o/r', 'v0.2.0'), null)
  assert.equal(await forge.getMergeCommit('o/r', 9), 'merge-sha')
  assert.ok(calls.some(argv => argv.join(' ').includes('git/refs') && argv.includes('ref=refs/tags/v0.2.0')))
})

// ---- updateIssue: one port method, three platform APIs ---------------------

test('forge updateIssue: GitLab updates title/description/labels via PUT and returns the issue', async () => {
  const { fetchImpl, calls } = recorder(() => ({
    body: { iid: 7, title: 'New title', description: 'new body', web_url: 'http://gitlab/i/7' },
  }))
  const forge = createGitlabForge({ baseUrl: 'http://git.example/api/v4', token: async () => 't', fetchImpl })
  const updated = await forge.updateIssue('g/p', 7, { title: 'New title', body: 'new body', labels: ['ready-for-agent', 'bug'] })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].method, 'PUT')
  assert.equal(calls[0].url, 'http://git.example/api/v4/projects/g%2Fp/issues/7')
  assert.deepEqual(calls[0].body, { title: 'New title', description: 'new body', labels: 'ready-for-agent,bug' })
  assert.deepEqual(updated, { number: 7, title: 'New title', url: 'http://gitlab/i/7' })
})

test('forge updateIssue: Gitea PATCHes title/body and replaces labels separately; missing labels are created then retried', async () => {
  const { fetchImpl, calls } = recorder((call) => {
    if (call.url.endsWith('/labels') && call.method === 'PUT' && calls.filter(c => c.url.endsWith('/labels') && c.method === 'PUT').length === 1) {
      return { status: 422, body: { message: 'label does not exist' } }
    }
    if (call.url.endsWith('/labels') && call.method === 'POST') return { body: { id: 1, name: 'new-label' } }
    if (call.url.endsWith('/issues/4') && call.method === 'PATCH') {
      return { body: { number: 4, title: 'New title', html_url: 'http://gitea/i/4' } }
    }
    return { body: {} }
  })
  const forge = createGiteaForge({ baseUrl: 'http://g/api/v1', token: async () => 't', fetchImpl })
  const updated = await forge.updateIssue('o/r', 4, { title: 'New title', body: 'new body', labels: ['new-label'] })
  const patch = calls.find(c => c.method === 'PATCH' && c.url.endsWith('/issues/4'))
  assert.deepEqual(patch.body, { title: 'New title', body: 'new body' })
  const puts = calls.filter(c => c.method === 'PUT' && c.url.endsWith('/issues/4/labels'))
  assert.equal(puts.length, 2)
  assert.deepEqual(puts[0].body, { labels: ['new-label'] })
  assert.ok(calls.some(c => c.method === 'POST' && c.url.endsWith('/labels') && c.body.name === 'new-label'))
  assert.deepEqual(updated, { number: 4, title: 'New title', url: 'http://gitea/i/4' })
})

test('forge updateIssue: Gitea label-only update reads the issue back for the receipt', async () => {
  const { fetchImpl, calls } = recorder((call) => {
    if (call.method === 'PUT' && call.url.endsWith('/issues/4/labels')) return { body: {} }
    if (call.method === 'GET' && call.url.endsWith('/issues/4')) {
      return { body: { number: 4, title: 'Kept title', html_url: 'http://gitea/i/4', body: 'b', state: 'open', updated_at: '2026-12-24T00:00:00Z' } }
    }
    return { body: {} }
  })
  const forge = createGiteaForge({ baseUrl: 'http://g/api/v1', token: async () => 't', fetchImpl })
  const updated = await forge.updateIssue('o/r', 4, { labels: [] })
  assert.equal(updated.title, 'Kept title')
  const put = calls.find(c => c.method === 'PUT')
  assert.deepEqual(put.body, { labels: [] })
  assert.ok(calls.some(c => c.method === 'GET'))
})

test('forge updateIssue: GitHub PATCHes title/body and PUTs the label set via gh api; missing labels are created then retried', async () => {
  const argvList = []
  let labelAttempts = 0
  const forge = createGithubForge(async (argv) => {
    argvList.push(argv)
    if (argv[1] === 'label') return { code: 0, stderr: '', stdout: '{}' }
    if (argv[2] === 'repos/o/r/issues/3' && argv.includes('PATCH')) {
      return { code: 0, stderr: '', stdout: JSON.stringify({ number: 3, title: 'New title', html_url: 'https://github/i/3' }) }
    }
    if (argv[2] === 'repos/o/r/issues/3/labels' && argv.includes('PUT')) {
      labelAttempts += 1
      if (labelAttempts === 1) return { code: 1, stderr: 'label does not exist', stdout: '' }
      return { code: 0, stderr: '', stdout: '[]' }
    }
    return { code: 0, stderr: '', stdout: '{}' }
  })
  const updated = await forge.updateIssue('o/r', 3, { title: 'New title', body: 'new body', labels: ['enhancement'] })
  const patch = argvList.find(argv => argv[2] === 'repos/o/r/issues/3' && argv.includes('PATCH'))
  assert.deepEqual(patch, ['gh', 'api', 'repos/o/r/issues/3', '-X', 'PATCH', '-f', 'title=New title', '-f', 'body=new body'])
  const puts = argvList.filter(argv => argv[2] === 'repos/o/r/issues/3/labels' && argv.includes('PUT'))
  assert.equal(puts.length, 2)
  assert.deepEqual(puts[0], ['gh', 'api', 'repos/o/r/issues/3/labels', '-X', 'PUT', '-f', 'labels[]=enhancement'])
  assert.ok(argvList.some(argv => argv[1] === 'label' && argv[2] === 'create' && argv[3] === 'enhancement'))
  assert.deepEqual(updated, { number: 3, title: 'New title', url: 'https://github/i/3' })
})

test('forge updateIssue: GitHub clears labels with DELETE and reads the issue back for a label-only update', async () => {
  const argvList = []
  const forge = createGithubForge(async (argv) => {
    argvList.push(argv)
    if (argv[1] === 'issue' && argv[2] === 'view') {
      return { code: 0, stderr: '', stdout: JSON.stringify({ number: 3, title: 'Kept', url: 'https://github/i/3', body: 'b', state: 'OPEN', labels: [], updatedAt: '2026-12-24T00:00:00Z' }) }
    }
    return { code: 0, stderr: '', stdout: '{}' }
  })
  const updated = await forge.updateIssue('o/r', 3, { labels: [] })
  assert.deepEqual(argvList[0], ['gh', 'api', 'repos/o/r/issues/3/labels', '-X', 'DELETE'])
  assert.equal(updated.title, 'Kept')
})

test('review conclusion comment: all three forges post one PR comment with the conclusion text', async () => {
  const { reviewCommentText } = await import('../../src/host/core/review-comment.ts')
  const body = reviewCommentText({ reviewedHead: 'abc123', report: { status: 'succeeded', summary: 'No issues found.' } })
  assert.match(body, /Review passed for commit `abc123`/)

  // GitLab: MR notes endpoint with the objectType pr default.
  const gl = recorder((call) => (call.url.endsWith('/notes') ? { body: { id: 4, web_url: 'n4' } } : { body: {} }))
  const gitlab = createGitlabForge({ baseUrl: 'http://git.example/api/v4', token: async () => 't', fetchImpl: gl.fetchImpl })
  const note = await gitlab.comment('group/proj', 16, body, { objectType: 'pr' })
  assert.equal(note.id, 4)
  assert.ok(gl.calls[0].url.endsWith('/projects/group%2Fproj/merge_requests/16/notes'))
  assert.equal(gl.calls[0].body.body, body)

  // Gitea: issue comment endpoint that serves PRs as well.
  const gt = recorder((call) => (call.url.endsWith('/comments') ? { body: { id: 9, html_url: 'c9' } } : { body: {} }))
  const gitea = createGiteaForge({ baseUrl: 'http://g/api/v1', token: async () => 't', fetchImpl: gt.fetchImpl })
  const gc = await gitea.comment('o/r', 5, body, { objectType: 'pr' })
  assert.equal(gc.id, 9)
  assert.ok(gt.calls[0].url.endsWith('/repos/o/r/issues/5/comments'))
  assert.equal(gt.calls[0].body.body, body)

  // GitHub: gh api issues/{n}/comments (covers PRs).
  const ghCalls = []
  const github = createGithubForge(async (argv) => {
    ghCalls.push(argv)
    return { code: 0, stderr: '', stdout: JSON.stringify({ id: 7, html_url: 'c7' }) }
  })
  const ghComment = await github.comment('o/r', 5, body, { objectType: 'pr' })
  assert.equal(ghComment.id, 7)
  assert.ok(ghCalls[0].includes('repos/o/r/issues/5/comments'))
  assert.ok(ghCalls[0].includes(`body=${body}`))
})

// ---- Issue creator trust (owner/maintainer) --------------------------------

test('github forge: author_association decides creator trust in issue snapshots', async () => {
  const run = async (argv) => {
    const path = argv[2] ?? ''
    const respond = body => ({ code: 0, stderr: '', stdout: JSON.stringify(body) })
    if (path.startsWith('repos/o/r/issues?')) return respond([
      { number: 1, title: 'owner', state: 'open', user: { login: 'alice' }, author_association: 'OWNER', created_at: '2026-12-19T00:00:00Z', updated_at: '2026-12-19T00:00:00Z' },
      { number: 2, title: 'member', state: 'open', user: { login: 'bob' }, author_association: 'MEMBER', created_at: '2026-12-19T00:00:00Z', updated_at: '2026-12-19T00:00:00Z' },
      { number: 3, title: 'collab', state: 'open', user: { login: 'carol' }, author_association: 'COLLABORATOR', created_at: '2026-12-19T00:00:00Z', updated_at: '2026-12-19T00:00:00Z' },
      { number: 4, title: 'contrib', state: 'open', user: { login: 'dave' }, author_association: 'CONTRIBUTOR', created_at: '2026-12-19T00:00:00Z', updated_at: '2026-12-19T00:00:00Z' },
      { number: 5, title: 'none', state: 'open', user: { login: 'eve' }, author_association: 'NONE', created_at: '2026-12-19T00:00:00Z', updated_at: '2026-12-19T00:00:00Z' },
    ])
    return respond({})
  }
  const forge = createGithubForge(run)
  const result = await forge.pollOpenObjects('o/r')
  assert.deepEqual(result.objects.map(o => [o.number, o.trusted]), [
    [1, true], [2, true], [3, true], [4, false], [5, false],
  ])
})

test('gitlab forge: an Issue author is trusted only as a project member with Developer access or above', async () => {
  const members = new Map([[101, 50], [102, 30], [103, 20]])
  const { fetchImpl, calls } = recorder((call) => {
    if (call.url.includes('/issues?')) return { body: [
      { iid: 1, title: 'a', state: 'opened', author: { id: 101, username: 'owner' }, created_at: '2026-12-19T00:00:00Z', updated_at: '2026-12-19T00:00:00Z' },
      { iid: 2, title: 'b', state: 'opened', author: { id: 102, username: 'dev' }, created_at: '2026-12-19T00:00:00Z', updated_at: '2026-12-19T00:00:00Z' },
      { iid: 3, title: 'c', state: 'opened', author: { id: 103, username: 'guest' }, created_at: '2026-12-19T00:00:00Z', updated_at: '2026-12-19T00:00:00Z' },
      { iid: 4, title: 'd', state: 'opened', author: { id: 104, username: 'stranger' }, created_at: '2026-12-19T00:00:00Z', updated_at: '2026-12-19T00:00:00Z' },
    ] }
    if (call.url.includes('/merge_requests?')) return { body: [] }
    const match = call.url.match(/\/members\/all\/(\d+)/)
    if (match) {
      const id = Number(match[1])
      return members.has(id) ? { body: { id, access_level: members.get(id) } } : { status: 404, body: { message: '404 Not Found' } }
    }
    return { body: [] }
  })
  const forge = createGitlabForge({ baseUrl: 'http://git.example/api/v4', token: async () => 't', fetchImpl })
  const result = await forge.pollOpenObjects('g/p')
  assert.deepEqual(result.objects.map(o => [o.number, o.trusted]), [
    [1, true], [2, true], [3, false], [4, false],
  ])
  // A failed lookup (or a 404) is external, never trusted.
  assert.ok(calls.some(c => c.url.includes('/projects/g%2Fp/members/all/101')))
  // The member lookup is cached per author across polls.
  const before = calls.length
  await forge.pollOpenObjects('g/p')
  assert.equal(calls.filter(c => c.url.includes('/members/all/')).length, 4)
  assert.ok(calls.length > before)
})

test('gitea forge: an Issue author is trusted as repo owner or a collaborator with write permission; lookup failure is external', async () => {
  const { fetchImpl } = recorder((call) => {
    if (call.url.includes('/issues?')) return { body: [
      { number: 1, title: 'a', state: 'open', user: { login: 'o' }, created_at: '2026-12-19T00:00:00Z', updated_at: '2026-12-19T00:00:00Z' },
      { number: 2, title: 'b', state: 'open', user: { login: 'writer' }, created_at: '2026-12-19T00:00:00Z', updated_at: '2026-12-19T00:00:00Z' },
      { number: 3, title: 'c', state: 'open', user: { login: 'reader' }, created_at: '2026-12-19T00:00:00Z', updated_at: '2026-12-19T00:00:00Z' },
      { number: 4, title: 'd', state: 'open', user: { login: 'stranger' }, created_at: '2026-12-19T00:00:00Z', updated_at: '2026-12-19T00:00:00Z' },
    ] }
    if (call.url.includes('/collaborators/writer/permission')) return { body: { permission: 'write' } }
    if (call.url.includes('/collaborators/reader/permission')) return { body: { permission: 'read' } }
    if (call.url.includes('/collaborators/stranger/permission')) return { status: 404, body: { message: 'not found' } }
    return { body: [] }
  })
  const forge = createGiteaForge({ baseUrl: 'http://g/api/v1', token: async () => 't', fetchImpl })
  const result = await forge.pollOpenObjects('o/r')
  assert.deepEqual(result.objects.map(o => [o.number, o.trusted]), [
    [1, true], [2, true], [3, false], [4, false],
  ])
})

// ---- issue #177 review: a partial or failed commit CI read is never a pass ----

test('github forge: a failed or partial commit CI read is unknown, never inferred from the other endpoint', async () => {
  const respond = (calls) => (argv) => {
    calls.push(argv)
    const command = argv.join(' ')
    if (command.includes('/check-runs')) return { code: 1, stderr: 'HTTP 503: service unavailable', stdout: '' }
    if (command.includes('/status')) return { code: 0, stderr: '', stdout: JSON.stringify({ state: 'success', total_count: 1, statuses: [{ context: 'docs', state: 'success' }] }) }
    return { code: 0, stderr: '', stdout: '{}' }
  }
  const calls = []
  const forge = createGithubForge(async argv => respond(calls)(argv))
  assert.equal(await forge.commitCiState('o/r', 'sha-1'), 'unknown', 'check-runs 503 is not rescued by a passing status')

  // The check-runs endpoint parses to an incomplete payload (total_count > returned items).
  const partial = createGithubForge(async argv => {
    if (argv.join(' ').includes('/check-runs')) return { code: 0, stderr: '', stdout: JSON.stringify({ total_count: 2, check_runs: [{ status: 'completed', conclusion: 'success' }] }) }
    return { code: 0, stderr: '', stdout: JSON.stringify({ state: 'success', total_count: 0, statuses: [] }) }
  })
  assert.equal(await partial.commitCiState('o/r', 'sha-1'), 'unknown')

  // Both endpoints succeed with empty results: legitimately no CI.
  const empty = createGithubForge(async argv => {
    if (argv.join(' ').includes('/check-runs')) return { code: 0, stderr: '', stdout: JSON.stringify({ total_count: 0, check_runs: [] }) }
    return { code: 0, stderr: '', stdout: JSON.stringify({ state: 'pending', total_count: 0, statuses: [] }) }
  })
  assert.equal(await empty.commitCiState('o/r', 'sha-1'), 'none')
})

test('gitlab, gitea and gitee forges: commitCiState returns unknown on a failed or malformed read', async () => {
  const gl = recorder(() => ({ status: 503, body: { message: 'down' } }))
  const gitlab = createGitlabForge({ baseUrl: 'http://l/api/v4', token: async () => 't', fetchImpl: gl.fetchImpl })
  assert.equal(await gitlab.commitCiState('g/p', 'sha-1'), 'unknown')

  const gt = recorder(() => ({ status: 503, body: { message: 'down' } }))
  const gitea = createGiteaForge({ baseUrl: 'http://g/api/v1', token: async () => 't', fetchImpl: gt.fetchImpl })
  assert.equal(await gitea.commitCiState('o/r', 'sha-1'), 'unknown')

  const ge = recorder(() => ({ status: 503, body: { message: 'down' } }))
  const gitee = createGiteeForge({ baseUrl: 'http://e/api/v5', token: async () => 't', fetchImpl: ge.fetchImpl })
  assert.equal(await gitee.commitCiState('o/r', 'sha-1'), 'unknown')

  // A 200 response without the required check list is incomplete.
  const malformed = recorder(() => ({ body: { total_count: 0 } }))
  const giteeMalformed = createGiteeForge({ baseUrl: 'http://e/api/v5', token: async () => 't', fetchImpl: malformed.fetchImpl })
  assert.equal(await giteeMalformed.commitCiState('o/r', 'sha-1'), 'unknown')
})

// ---- issue #177 review (round 2): release CI requires an explicit success ----

test('release CI classification: all-skipped is none, an unrecognized result is unknown, and skipped/neutral may accompany a success', async () => {
  const { githubReleaseCommitCiState, giteeReleaseCiState, giteaReleaseCiState } = await import('../../src/host/forge/readiness.ts')
  const { gitlabCiState } = await import('../../src/host/forge/readiness.ts')
  const runs = (...items) => ({ total_count: items.length, check_runs: items })
  const check = (status, conclusion) => ({ status, conclusion })

  // GitHub: all skipped is none, a completed check with no recognized
  // conclusion stays unknown, and optional skips/neutral next to a success pass.
  assert.equal(githubReleaseCommitCiState([check('completed', 'skipped')], { statuses: [] }), 'none')
  assert.equal(githubReleaseCommitCiState([check('completed', 'success'), check('completed', null)], { statuses: [] }), 'unknown')
  assert.equal(githubReleaseCommitCiState([check('completed', 'success'), check('completed', 'skipped'), check('completed', 'neutral')], { statuses: [] }), 'pass')
  assert.equal(githubReleaseCommitCiState([check('completed', 'success')], { statuses: [{ context: 'docs', state: 'pending' }] }), 'pending')
  assert.equal(githubReleaseCommitCiState([check('completed', 'success')], { statuses: [{ context: 'docs', state: 'failure' }] }), 'fail')
  assert.equal(githubReleaseCommitCiState([check('completed', 'success')], null), 'unknown', 'both endpoints are required')

  // Gitee: all skipped is none; one success cannot mask an unrecognized result.
  assert.equal(giteeReleaseCiState(runs(check('completed', 'skipped'), check('completed', 'skipped'))), 'none')
  assert.equal(giteeReleaseCiState(runs(check('completed', 'success'), check('completed', null))), 'unknown')
  assert.equal(giteeReleaseCiState(runs(check('completed', 'success'), check('completed', 'skipped'))), 'pass')
  assert.equal(giteeReleaseCiState(runs(check('completed', 'success'), check('in_progress', null))), 'pending')
  assert.equal(giteeReleaseCiState({ total_count: 2, check_runs: [check('completed', 'success')] }), 'unknown', 'incomplete check list')

  // Gitea: the individual statuses decide; all skipped is none.
  assert.equal(giteaReleaseCiState({ state: 'success', total_count: 1, statuses: [{ state: 'skipped' }] }), 'none')
  assert.equal(giteaReleaseCiState({ state: 'success', total_count: 1, statuses: [{ state: 'success' }] }), 'pass')
  assert.equal(giteaReleaseCiState({ state: 'success', total_count: 2, statuses: [{ state: 'success' }, { state: 'skipped' }] }), 'pass')
  assert.equal(giteaReleaseCiState({ state: 'success', total_count: 1, statuses: [{ state: 'mystery' }] }), 'unknown')
  assert.equal(giteaReleaseCiState({ state: 'success', total_count: 1 }), 'unknown', 'individual statuses are required')
  assert.equal(giteaReleaseCiState({ state: 'success', total_count: 0, statuses: [] }), 'none', 'no CI at all')

  // GitLab: a skipped pipeline is none, never a pass.
  assert.equal(gitlabCiState('skipped'), 'none', 'a skipped GitLab pipeline is never a pass')
  assert.equal(gitlabCiState('success'), 'pass')
  assert.equal(gitlabCiState('unknown-state'), 'unknown')
})

test('gitlab forge: release commitCiState reads the pipeline jobs; an all-skipped pipeline is none', async () => {
  const make = (jobs, status = 'success') => {
    const { fetchImpl } = recorder((call) => {
      if (call.url.includes('/pipelines?')) return { body: [{ id: 71, sha: 'sha-1', status }] }
      if (call.url.includes('/pipelines/71/jobs')) return { body: jobs }
      return { body: [] }
    })
    return createGitlabForge({ baseUrl: 'http://l/api/v4', token: async () => 't', fetchImpl })
  }
  assert.equal(await make([{ name: 'lint', status: 'skipped' }, { name: 'publish', status: 'manual' }]).commitCiState('g/p', 'sha-1'), 'none')
  assert.equal(await make([{ name: 'test', status: 'success' }, { name: 'docs', status: 'skipped' }]).commitCiState('g/p', 'sha-1'), 'pass')
  assert.equal(await make([{ name: 'test', status: 'success' }, { name: 'lint', status: 'running' }]).commitCiState('g/p', 'sha-1'), 'pending')
  assert.equal(await make([{ name: 'test', status: 'failed' }]).commitCiState('g/p', 'sha-1'), 'fail')
  assert.equal(await make([{ name: 'test', status: 'weird' }]).commitCiState('g/p', 'sha-1'), 'unknown')
  const noJobs = make([])
  assert.equal(await noJobs.commitCiState('g/p', 'sha-1'), 'none', 'a pipeline with no jobs has no valid CI')
})

test('gitlab forge: the private-token header carries exactly what the token resolves to', async () => {
  // A pure refactor must not change the bytes on the wire. `fetch` stringifies
  // a header value, so an unresolvable token has always gone out as the literal
  // string `undefined` — pinned here so a later "tidy-up" cannot quietly turn
  // it into an empty header or drop it without deciding to.
  const withToken = recorder(() => ({ body: { username: 'bot' } }))
  await createGitlabForge({ baseUrl: 'http://l/api/v4', token: async () => 'gltok', fetchImpl: withToken.fetchImpl }).whoami()
  assert.equal(withToken.calls[0].headers['private-token'], 'gltok')

  const noToken = recorder(() => ({ body: { username: 'bot' } }))
  await createGitlabForge({ baseUrl: 'http://l/api/v4', token: async () => undefined, fetchImpl: noToken.fetchImpl }).whoami()
  assert.equal(noToken.calls[0].headers['private-token'], 'undefined', 'an unresolvable token stringifies, as before the types')

  // No token resolver at all is the one case that sends no header.
  const noResolver = recorder(() => ({ body: { username: 'bot' } }))
  await createGitlabForge({ baseUrl: 'http://l/api/v4', fetchImpl: noResolver.fetchImpl }).whoami()
  assert.equal('private-token' in noResolver.calls[0].headers, false)
})
