import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { normalizeGiteaEvent, verifyGiteaSignature } from '../lib/forge/gitea-events.js'
import { normalizeGitlabEvent, gitlabVersion, verifyGitlabToken, verifyGitlabSignature } from '../lib/forge/gitlab-events.js'
import { parseWebhook, webhookRepository } from '../lib/forge/webhooks.js'
import { evaluateAdmission } from '../lib/core/ticket-logic.js'
import { createGiteaForge } from '../lib/forge/gitea.js'
import { createGitlabForge } from '../lib/forge/gitlab.js'
import { guardDecision } from '../lib/tools/guards.js'

// Gitea payload fixtures follow the shapes captured on the local Gitea 1.22.6
// instance (docs/research/stage3-git-platforms.md).
const giteaRepo = { full_name: 'saadmin/sa3repo' }
const giteaPr = (extra = {}) => ({
  number: 6, title: 'pr two', body: 'body', state: 'open', merged: false,
  head: { ref: 'feature-y', sha: 'sha-y' }, base: { ref: 'main' },
  updated_at: '2026-12-19T06:34:01Z', labels: [], ...extra,
})
const giteaIssue = (extra = {}) => ({
  number: 4, title: 'gitea issue 3', body: 'body', state: 'open', labels: [{ id: 1, name: 'ready-for-agent' }],
  updated_at: '2026-12-19T06:32:47Z', ...extra,
})

test('gitea signature: X-Gitea-Signature is hex HMAC-SHA256 without prefix; GitHub header also accepted', () => {
  const raw = '{"a":1}'
  const hex = createHmac('sha256', 's').update(raw).digest('hex')
  assert.equal(verifyGiteaSignature('s', raw, hex), true)
  assert.equal(verifyGiteaSignature('s', raw, `sha256=${hex}`), true)
  assert.equal(verifyGiteaSignature('s', raw, 'deadbeef'), false)
  assert.equal(verifyGiteaSignature('', raw, hex), false)
})

test('gitea events: issue opened / label_updated / closed / reopened / edited', () => {
  const opened = normalizeGiteaEvent('issues', 'issues', { action: 'opened', number: 4, issue: giteaIssue(), repository: giteaRepo, sender: { login: 'saadmin' } }, 'd1')
  assert.equal(opened.kind, 'issue_opened')
  assert.equal(opened.number, 4)
  assert.deepEqual(opened.labels, ['ready-for-agent'])
  assert.equal(opened.repository, 'saadmin/sa3repo')
  assert.equal(opened.state, 'open')
  const labeled = normalizeGiteaEvent('issues', 'issue_label', { action: 'label_updated', number: 4, issue: giteaIssue(), repository: giteaRepo, sender: { login: 'u' } }, 'd2')
  assert.equal(labeled.kind, 'issue_labeled')
  const closed = normalizeGiteaEvent('issues', 'issues', { action: 'closed', issue: giteaIssue({ state: 'closed' }), repository: giteaRepo }, 'd3')
  assert.equal(closed.kind, 'issue_closed')
  assert.equal(closed.state, 'closed')
  const reopened = normalizeGiteaEvent('issues', 'issues', { action: 'reopened', issue: giteaIssue(), repository: giteaRepo }, 'd4')
  assert.equal(reopened.kind, 'issue_reopened')
})

test('gitea events: issue_comment on a PR is pr_comment only when is_pull is set', () => {
  const comment = { id: 11, body: 'comment on pr 6', user: { login: 'saadmin' }, updated_at: 't' }
  const pr = normalizeGiteaEvent('issue_comment', 'issue_comment', {
    action: 'created', is_pull: true, issue: { number: 6, title: 'pr two', state: 'open', labels: [], pull_request: { merged: false } },
    comment, repository: giteaRepo, sender: { login: 'saadmin' },
  }, 'd')
  assert.equal(pr.kind, 'pr_comment')
  assert.equal(pr.objectType, 'pr')
  assert.equal(pr.commentId, 11)
  const issue = normalizeGiteaEvent('issue_comment', 'issue_comment', {
    action: 'created', is_pull: false, issue: { number: 4, title: 'i', state: 'open', labels: [], pull_request: null },
    comment, repository: giteaRepo, sender: { login: 'saadmin' },
  }, 'd')
  assert.equal(issue.kind, 'issue_commented')
  assert.equal(issue.objectType, 'issue')
})

test('gitea events: PR opened/synchronized/closed(merged|not) and review deliveries', () => {
  const opened = normalizeGiteaEvent('pull_request', 'pull_request', { action: 'opened', number: 6, pull_request: giteaPr(), repository: giteaRepo, sender: { login: 'saadmin' } }, 'd')
  assert.equal(opened.kind, 'pr_opened')
  assert.equal(opened.headRef, 'feature-y')
  assert.equal(opened.headSha, 'sha-y')
  assert.equal(opened.baseRef, 'main')
  const sync = normalizeGiteaEvent('pull_request', 'pull_request_sync', { action: 'synchronized', pull_request: giteaPr(), repository: giteaRepo }, 'd')
  assert.equal(sync.kind, 'pr_synchronized')
  const merged = normalizeGiteaEvent('pull_request', 'pull_request', { action: 'closed', pull_request: giteaPr({ state: 'closed', merged: true, merged_by: 'saadmin' }), repository: giteaRepo }, 'd')
  assert.equal(merged.kind, 'pr_merged')
  assert.equal(merged.merged, true)
  assert.equal(merged.mergedBy, 'saadmin')
  const closed = normalizeGiteaEvent('pull_request', 'pull_request', { action: 'closed', pull_request: giteaPr({ state: 'closed' }), repository: giteaRepo }, 'd')
  assert.equal(closed.kind, 'pr_closed')
  const rejected = normalizeGiteaEvent('pull_request_rejected', 'pull_request_review_rejected', {
    action: 'reviewed', pull_request: giteaPr(), repository: giteaRepo, sender: { login: 'sarev' },
    review: { type: 'pull_request_review_rejected', content: 'review body' },
  }, 'd')
  assert.equal(rejected.kind, 'pr_review_submitted')
  assert.equal(rejected.reviewState, 'changes_requested')
  assert.equal(rejected.body, 'review body')
  const inline = normalizeGiteaEvent('pull_request_comment', 'pull_request_review_comment', {
    action: 'reviewed', pull_request: giteaPr(), repository: giteaRepo, sender: { login: 'sarev' },
    review: { type: 'pull_request_review_comment', content: 'inline comment' },
  }, 'd')
  assert.equal(inline.kind, 'pr_review_comment')
  const approved = normalizeGiteaEvent('pull_request_approved', 'pull_request_review_approved', {
    action: 'reviewed', pull_request: giteaPr(), repository: giteaRepo, sender: { login: 'sarev' },
    review: { type: 'pull_request_review_approved', content: 'lgtm' },
  }, 'd')
  assert.equal(approved.reviewState, 'approved')
  assert.equal(normalizeGiteaEvent('pull_request', 'pull_request', { action: 'edited', pull_request: giteaPr(), repository: giteaRepo }, 'd'), null)
})

test('gitlab events: merge request open/update(oldrev)/merge/close/reopen/approval', () => {
  const project = { path_with_namespace: 'saadmin/sa3repo' }
  const mr = (a = {}) => ({
    object_kind: 'merge_request', event_type: 'merge_request', user: { username: 'agarcia' }, project,
    object_attributes: {
      iid: 16, title: 'MR', description: 'd', state: 'opened', action: 'open', source_branch: 'feature',
      target_branch: 'main', updated_at: '2026-01-16T05:56:25.000Z', last_commit: { id: 'sha-1' },
      labels: [{ title: 'ready' }], merged_at: null, ...a,
    },
  })
  const opened = normalizeGitlabEvent('Merge Request Hook', mr(), 'd1')
  assert.equal(opened.kind, 'pr_opened')
  assert.equal(opened.number, 16)
  assert.equal(opened.headRef, 'feature')
  assert.equal(opened.baseRef, 'main')
  assert.equal(opened.headSha, 'sha-1')
  assert.deepEqual(opened.labels, ['ready'])
  assert.equal(opened.repository, 'saadmin/sa3repo')
  const updNoRev = normalizeGitlabEvent('Merge Request Hook', mr({ action: 'update' }), 'd2')
  assert.equal(updNoRev, null)
  const sync = normalizeGitlabEvent('Merge Request Hook', mr({ action: 'update', oldrev: 'sha-0' }), 'd3')
  assert.equal(sync.kind, 'pr_synchronized')
  const merged = normalizeGitlabEvent('Merge Request Hook', mr({ action: 'merge', state: 'merged', merged_at: 't' }), 'd4')
  assert.equal(merged.kind, 'pr_merged')
  assert.equal(merged.merged, true)
  const closed = normalizeGitlabEvent('Merge Request Hook', mr({ action: 'close', state: 'closed' }), 'd5')
  assert.equal(closed.kind, 'pr_closed')
  const approved = normalizeGitlabEvent('Merge Request Hook', mr({ action: 'approved' }), 'd6')
  assert.equal(approved.kind, 'pr_review_submitted')
  assert.equal(approved.reviewState, 'approved')
  assert.equal(normalizeGitlabEvent('Merge Request Hook', mr({ action: 'unapproved' }), 'd7'), null)
})

test('gitlab events: issue open/close/reopen and label update only', () => {
  const project = { path_with_namespace: 'g/p' }
  const issue = (a = {}, changes = {}) => ({
    object_kind: 'issue', event_type: 'issue', user: { username: 'u' }, project, changes,
    object_attributes: { iid: 23, title: 'I', description: 'd', state: 'opened', action: 'open', updated_at: 't', labels: [], ...a },
  })
  assert.equal(normalizeGitlabEvent('Issue Hook', issue(), 'd1').kind, 'issue_opened')
  assert.equal(normalizeGitlabEvent('Issue Hook', issue({ action: 'close', state: 'closed' }), 'd2').kind, 'issue_closed')
  assert.equal(normalizeGitlabEvent('Issue Hook', issue({ action: 'reopen' }), 'd3').kind, 'issue_reopened')
  assert.equal(normalizeGitlabEvent('Issue Hook', issue({ action: 'update', labels: [{ title: 'ready' }] }, { labels: {} }), 'd4').kind, 'issue_labeled')
  assert.equal(normalizeGitlabEvent('Issue Hook', issue({ action: 'update' }, { description: {} }), 'd5'), null)
})

test('gitlab events: notes on MR/issue and pipelines for an MR', () => {
  const project = { path_with_namespace: 'g/p' }
  const note = (target, extra = {}) => ({
    object_kind: 'note', event_type: 'note', user: { username: 'bob' }, project,
    object_attributes: { id: 99, note: 'hi', action: 'create', system: false, updated_at: 't', ...extra },
    ...target,
  })
  const mrNote = normalizeGitlabEvent('Note Hook', note({ merge_request: { iid: 5, title: 'MR', state: 'opened', source_branch: 'f', target_branch: 'main', last_commit: { id: 'sha' } } }), 'd1')
  assert.equal(mrNote.kind, 'pr_comment')
  assert.equal(mrNote.number, 5)
  assert.equal(mrNote.commentId, 99)
  assert.equal(mrNote.headSha, 'sha')
  const issueNote = normalizeGitlabEvent('Note Hook', note({ issue: { iid: 7, title: 'I', state: 'opened' } }), 'd2')
  assert.equal(issueNote.kind, 'issue_commented')
  assert.equal(issueNote.number, 7)
  assert.equal(normalizeGitlabEvent('Note Hook', note({ issue: { iid: 7 } }, { system: true }), 'd3'), null)
  const failed = normalizeGitlabEvent('Pipeline Hook', {
    object_kind: 'pipeline', user: { username: 'ci' }, project,
    object_attributes: { id: 31, name: 'Pipeline', status: 'failed', sha: 'sha', finished_at: 't' },
    merge_request: { iid: 5, title: 'MR', state: 'opened', source_branch: 'f', target_branch: 'main' },
  }, 'd4')
  assert.equal(failed.kind, 'pr_check_failed')
  assert.equal(failed.headSha, 'sha')
  assert.equal(failed.number, 5)
})

test('gitlab versions: "YYYY-MM-DD HH:MM:SS UTC" normalizes to ISO so ordering works', () => {
  assert.equal(gitlabVersion('2026-12-19 07:33:46 UTC'), '2026-12-19T07:33:46Z')
  assert.equal(gitlabVersion('2026-12-19T07:33:46.000Z'), '2026-12-19T07:33:46.000Z')
  const project = { path_with_namespace: 'g/p' }
  const ev = normalizeGitlabEvent('Merge Request Hook', {
    object_kind: 'merge_request', user: { username: 'u' }, project,
    object_attributes: { iid: 1, title: 't', state: 'closed', action: 'close', updated_at: '2026-12-19 07:33:46 UTC', labels: [] },
  }, 'd')
  assert.equal(ev.version, '2026-12-19T07:33:46Z')
  assert.equal(ev.kind, 'pr_closed')
})

test('gitlab external MR: a merge_request open admits a read-only review; review events do not', () => {
  const project = { path_with_namespace: 'g/p' }
  const ev = normalizeGitlabEvent('Merge Request Hook', {
    object_kind: 'merge_request', event_type: 'merge_request', user: { username: 'eve' }, project,
    object_attributes: { iid: 9, title: 'ext', description: '', state: 'opened', action: 'open', source_branch: 'eve/feat', target_branch: 'main', updated_at: 't', last_commit: { id: 'sha' }, labels: [] },
  }, 'd1')
  const ticket = { ticketId: 'g/p|pr|9', objectType: 'pr', number: 9, repository: 'g/p', state: 'tracking', source: { kind: 'external' }, labels: [] }
  const policy = { triggerLabels: [], allowedIdentities: [], maxConcurrency: 2, retryLimit: 3, reviewExternalPr: true }
  assert.equal(evaluateAdmission({ ticket, event: ev, policy }).admit, true)
  const review = normalizeGitlabEvent('Merge Request Hook', {
    object_kind: 'merge_request', event_type: 'merge_request', user: { username: 'bob' }, project,
    object_attributes: { iid: 9, title: 'ext', state: 'opened', action: 'update', source_branch: 'eve/feat', target_branch: 'main', updated_at: 't2', last_commit: { id: 'sha' }, labels: [] },
  }, 'd2')
  assert.equal(review, null) // a plain update is not a synchronize
  const merged = normalizeGitlabEvent('Merge Request Hook', {
    object_kind: 'merge_request', event_type: 'merge_request', user: { username: 'owner' }, project,
    object_attributes: { iid: 9, title: 'ext', state: 'merged', action: 'merge', merged_at: 't', updated_at: 't3', last_commit: { id: 'sha' }, labels: [] },
  }, 'd3')
  assert.equal(merged.kind, 'pr_merged')
  assert.equal(merged.externalState, undefined)
})

test('gitlab token verification: legacy plain token and Standard Webhooks signing token', () => {
  assert.equal(verifyGitlabToken('secret', 'secret'), true)
  assert.equal(verifyGitlabToken('secret', 'other'), false)
  const key = Buffer.from('0123456789abcdef')
  const token = 'whsec_' + key.toString('base64')
  const id = 'msg-1', ts = '1744578123', body = '{"a":1}'
  const sig = 'v1,' + createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest('base64')
  assert.equal(verifyGitlabSignature(token, { id, timestamp: ts, body, signature: sig }), true)
  assert.equal(verifyGitlabSignature(token, { id, timestamp: ts, body, signature: 'v1,bad' }), false)
})

test('webhook parser: a bad signature is rejected before the body is trusted', () => {
  const raw = JSON.stringify({ repository: { full_name: 'o/r' } })
  const res = parseWebhook('gitea', { headers: { 'x-gitea-event': 'issues', 'x-gitea-delivery': 'd', 'x-gitea-signature': 'bad' }, raw }, { secret: 's' })
  assert.equal(res.ok, false)
  assert.equal(res.status, 401)
  // a malformed body with a valid signature does not throw
  const badJson = 'not json'
  const sig = createHmac('sha256', 's').update(badJson).digest('hex')
  const parsed = parseWebhook('gitea', { headers: { 'x-gitea-event': 'issues', 'x-gitea-delivery': 'd', 'x-gitea-signature': sig }, raw: badJson }, { secret: 's' })
  assert.equal(parsed.ok, true)
  assert.equal(parsed.normalized, null)
})

test('forge registry: one ForgePort per project identity, host included in the key', async () => {
  const { createForgeRegistry, reviewHeadRefs } = await import('../lib/forge/index.js')
  const forgeFor = createForgeRegistry(async () => ({ code: 1 }), async () => 'tok')
  const a = forgeFor({ project: { forge: 'gitea', host: 'h1.example', repository: 'o/r' }, policy: {} })
  const b = forgeFor({ project: { forge: 'gitea', host: 'h2.example', repository: 'o/r' }, policy: {} })
  assert.notEqual(a, b)
  assert.equal(forgeFor({ project: { forge: 'gitea', host: 'h1.example', repository: 'o/r' }, policy: {} }), a)
  assert.deepEqual(reviewHeadRefs({ forge: 'gitlab' }, 7), ['refs/merge-requests/7/head'])
  assert.deepEqual(reviewHeadRefs({ forge: 'gitea' }, 7), ['refs/pull/7/head'])
  assert.deepEqual(reviewHeadRefs({ forge: 'github' }, 7), ['refs/pull/7/head'])
})

test('webhook parser: per-forge headers, signatures and repository identity', () => {
  const ghRaw = JSON.stringify({ repository: { full_name: 'o/r' }, action: 'opened' })
  const ghSig = 'sha256=' + createHmac('sha256', 's').update(ghRaw).digest('hex')
  const gh = parseWebhook('github', { headers: { 'x-github-event': 'ping', 'x-github-delivery': 'd1', 'x-hub-signature-256': ghSig }, raw: ghRaw }, { secret: 's' })
  assert.equal(gh.ok, true)
  assert.equal(gh.repository, 'o/r')
  assert.equal(parseWebhook('github', { headers: { 'x-github-event': 'ping', 'x-github-delivery': 'd1', 'x-hub-signature-256': 'sha256=00' }, raw: ghRaw }, { secret: 's' }).status, 401)

  const giteaRaw = JSON.stringify({ repository: { full_name: 'g/r' }, action: 'opened', issue: { number: 1 } })
  const giteaSig = createHmac('sha256', 's').update(giteaRaw).digest('hex')
  const gitea = parseWebhook('gitea', { headers: { 'x-gitea-event': 'issues', 'x-gitea-event-type': 'issues', 'x-gitea-delivery': 'd2', 'x-gitea-signature': giteaSig }, raw: giteaRaw }, { secret: 's' })
  assert.equal(gitea.ok, true)
  assert.equal(gitea.repository, 'g/r')
  assert.equal(gitea.normalized.kind, 'issue_opened')

  const glRaw = JSON.stringify({ project: { path_with_namespace: 'g/p' }, object_kind: 'issue', object_attributes: { iid: 3, action: 'open' } })
  const gl = parseWebhook('gitlab', { headers: { 'x-gitlab-event': 'Issue Hook', 'webhook-id': 'w1', 'x-gitlab-token': 'tok' }, raw: glRaw }, { secret: 'tok' })
  assert.equal(gl.ok, true)
  assert.equal(gl.repository, 'g/p')
  assert.equal(gl.normalized.number, 3)
  assert.equal(parseWebhook('gitlab', { headers: { 'x-gitlab-event': 'Issue Hook', 'webhook-id': 'w1', 'x-gitlab-token': 'bad' }, raw: glRaw }, { secret: 'tok' }).status, 401)
  assert.equal(webhookRepository('gitlab', { project: { path_with_namespace: 'g/p' } }), 'g/p')
})

// ---- ForgePorts: assert the exact REST calls against a recording fetch ----

function recorder(respond) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET', headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined })
    const result = respond(calls.at(-1))
    return { ok: result.status === undefined || result.status < 400, status: result.status ?? 200, text: async () => JSON.stringify(result.body ?? {}) }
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
