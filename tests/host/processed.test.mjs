import test from 'node:test'
import assert from 'node:assert/strict'
import {
  isReadyForMerge, processedCommentText, processedReplyText, withClosingReference,
  PROCESSED_LABEL,
} from '../../src/host/core/readiness.ts'

test('readiness: a PR is ready only when CI passed (or none) and there is no conflict', () => {
  const base = { state: 'open', merged: false, draft: false, hasConflicts: false, ciState: 'pass' }
  assert.equal(isReadyForMerge(base), true)
  assert.equal(isReadyForMerge({ ...base, ciState: 'none' }), true, 'a repo without CI is still mergeable')
  assert.equal(isReadyForMerge({ ...base, ciState: 'fail' }), false)
  assert.equal(isReadyForMerge({ ...base, ciState: 'pending' }), false)
  assert.equal(isReadyForMerge({ ...base, ciState: 'unknown' }), false)
  assert.equal(isReadyForMerge({ ...base, hasConflicts: true }), false)
  assert.equal(isReadyForMerge({ ...base, hasConflicts: null }), false, 'unknown mergeability is not ready')
  assert.equal(isReadyForMerge({ ...base, draft: true }), false)
  assert.equal(isReadyForMerge({ ...base, state: 'closed' }), false)
  assert.equal(isReadyForMerge({ ...base, merged: true }), false)
  assert.equal(isReadyForMerge(null), false)
})

test('readiness: processed comment and IM reply name the issue/PR and link', () => {
  const issue = { number: 7, title: '导出 PDF' }
  const pr = { number: 9, url: 'https://x.test/o/r/pull/9' }
  assert.match(processedCommentText({ issue, pr }), /PR #9/)
  assert.match(processedCommentText({ issue, pr }), /https:\/\/x\.test\/o\/r\/pull\/9/)
  assert.match(processedCommentText({ issue, pr }), /CI/)
  assert.match(processedCommentText({ issue, pr }), /冲突/)
  assert.match(processedReplyText({ issue, pr }), /导出 PDF/)
  assert.match(processedReplyText({ issue, pr }), /Issue #7/)
  assert.match(processedReplyText({ issue, pr }), /PR #9/)
  assert.equal(PROCESSED_LABEL, '已处理')
})

test('readiness: processed texts carry the PR head short SHA when known so each round reads differently', () => {
  const issue = { number: 7, title: '导出 PDF' }
  const pr = { number: 9, url: 'https://x.test/o/r/pull/9', headSha: 'abcdef1234567890' }
  assert.match(processedCommentText({ issue, pr }), /abcdef1/)
  assert.match(processedReplyText({ issue, pr }), /abcdef1/)
  assert.doesNotMatch(processedCommentText({ issue, pr: { number: 9 } }), /提交/)
})

test('readiness: the PR body gets a closing reference to its Issue exactly once', () => {
  assert.equal(withClosingReference('实现导出', 7), '实现导出\n\nCloses #7')
  assert.equal(withClosingReference('', 7), 'Closes #7')
  // an existing closing keyword for the same issue is kept as-is
  assert.equal(withClosingReference('Fixes #7\n\ndetails', 7), 'Fixes #7\n\ndetails')
  // a different issue is not enough
  assert.equal(withClosingReference('Closes #8', 7), 'Closes #8\n\nCloses #7')
  // plain references do not count as closing
  assert.equal(withClosingReference('references #7', 7), 'references #7\n\nCloses #7')
})

// ---- readiness facts normalized by each ForgePort -------------------------

import { createGithubForge } from '../../src/host/forge/github.ts'
import { createGiteaForge } from '../../src/host/forge/gitea.ts'
import { createGitlabForge } from '../../src/host/forge/gitlab.ts'

function recorder(respond) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET', headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined })
    const result = respond(calls.at(-1))
    return { ok: result.status === undefined || result.status < 400, status: result.status ?? 200, text: async () => JSON.stringify(result.body ?? {}) }
  }
  return { fetchImpl, calls }
}

test('forge readiness: GitLab MR has_conflicts + head_pipeline become hasConflicts/ciState', async () => {
  const { fetchImpl } = recorder(() => ({
    body: {
      iid: 5, title: 't', web_url: 'u', state: 'opened', merged_at: null,
      source_branch: 'agent/issue-1', target_branch: 'main', sha: 'sha-1', description: 'd',
      updated_at: '2026-01-01T00:00:00Z', has_conflicts: false, draft: false,
      head_pipeline: { status: 'success' },
    },
  }))
  const forge = createGitlabForge({ baseUrl: 'http://g/api/v4', token: async () => 't', fetchImpl })
  const pr = await forge.viewPr('g/p', 5)
  assert.equal(pr.hasConflicts, false)
  assert.equal(pr.ciState, 'pass')
  assert.equal(pr.draft, false)
  assert.equal(pr.body, 'd', 'GitLab viewPr exposes the MR description as body')
  const withConflict = createGitlabForge({
    baseUrl: 'http://g/api/v4', token: async () => 't',
    fetchImpl: recorder(() => ({ body: { iid: 5, state: 'opened', has_conflicts: true, head_pipeline: { status: 'running' }, sha: 's' } })).fetchImpl,
  })
  const c = await withConflict.viewPr('g/p', 5)
  assert.equal(c.hasConflicts, true)
  assert.equal(c.ciState, 'pending')
})

test('forge readiness: GitLab baseRefOid is the target branch head, not the merge-base', async () => {
  const { fetchImpl, calls } = recorder((call) => {
    if (call.url.includes('/repository/branches/main')) return { body: { name: 'main', commit: { id: 'base-head' } } }
    return {
      body: {
        iid: 5, title: 't', web_url: 'u', state: 'opened', merged_at: null,
        source_branch: 'agent/issue-1', target_branch: 'main', sha: 'sha-1', description: 'd',
        updated_at: '2026-01-01T00:00:00Z', has_conflicts: true, draft: false,
        diff_refs: { base_sha: 'merge-base', head_sha: 'sha-1', start_sha: 'merge-base' },
      },
    }
  })
  const forge = createGitlabForge({ baseUrl: 'http://g/api/v4', token: async () => 't', fetchImpl })
  const pr = await forge.viewPr('g/p', 5)
  assert.equal(pr.baseRefOid, 'base-head')
  assert.ok(calls.some(c => c.url.includes('/repository/branches/main')))
})

test('forge readiness: Gitea pull mergeable + combined commit status become hasConflicts/ciState', async () => {
  const { fetchImpl, calls } = recorder((call) => {
    if (call.url.includes('/commits/') && call.url.endsWith('/status')) return { body: { state: 'success' } }
    return { body: { number: 6, title: 'p', state: 'open', merged: false, mergeable: true, draft: false, head: { ref: 'b', sha: 'sha-1' }, base: { ref: 'main' }, updated_at: 't', body: 'd' } }
  })
  const forge = createGiteaForge({ baseUrl: 'http://g/api/v1', token: async () => 't', fetchImpl })
  const pr = await forge.viewPr('o/r', 6)
  assert.equal(pr.hasConflicts, false)
  assert.equal(pr.ciState, 'pass')
  assert.equal(pr.body, 'd', 'Gitea viewPr exposes the PR body')
  assert.ok(calls.some(c => c.url.endsWith('/commits/sha-1/status')))
  const failing = createGiteaForge({
    baseUrl: 'http://g/api/v1', token: async () => 't',
    fetchImpl: recorder((call) => {
      if (call.url.endsWith('/status')) return { body: { state: 'failure' } }
      return { body: { number: 6, state: 'open', mergeable: true, head: { sha: 's' }, base: { ref: 'main' } } }
    }).fetchImpl,
  })
  assert.equal((await failing.viewPr('o/r', 6)).ciState, 'fail')
  const noStatus = createGiteaForge({
    baseUrl: 'http://g/api/v1', token: async () => 't',
    fetchImpl: recorder((call) => {
      if (call.url.endsWith('/status')) return { status: 200, body: { state: 'pending', statuses: [] } }
      return { body: { number: 6, state: 'open', mergeable: false, head: { sha: 's' }, base: { ref: 'main' } } }
    }).fetchImpl,
  })
  const p = await noStatus.viewPr('o/r', 6)
  assert.equal(p.hasConflicts, true)
})

test('forge readiness: GitHub viewPr only requests gh pr view fields gh actually supports', async () => {
  // gh 2.101 rejects the obsolete `merged` field, which used to make every
  // readiness read throw and silently blocked the processed marker and
  // conflict detection. Reject unknown fields like the real CLI does.
  const supported = new Set([
    'number', 'title', 'url', 'state', 'mergedAt', 'isDraft', 'mergeable', 'statusCheckRollup',
    'headRefName', 'headRefOid', 'baseRefName', 'baseRefOid', 'body', 'updatedAt',
  ])
  const run = async (argv) => {
    const index = argv.indexOf('--json')
    const fields = String(argv[index + 1] ?? '').split(',')
    const unknown = fields.find(field => !supported.has(field))
    if (unknown) return { code: 1, stderr: `Unknown JSON field: "${unknown}"`, stdout: '' }
    return {
      code: 0, stderr: '',
      stdout: JSON.stringify({
        number: 3, title: 't', url: 'u', state: 'OPEN', mergedAt: '2026-01-02T00:00:00Z', isDraft: false,
        mergeable: 'MERGEABLE', statusCheckRollup: [], headRefName: 'agent/issue-1', headRefOid: 'sha-1',
        baseRefName: 'main', baseRefOid: 'base-1', body: 'd', updatedAt: 't',
      }),
    }
  }
  const forge = createGithubForge(run)
  const pr = await forge.viewPr('o/r', 3)
  assert.equal(pr.merged, true)
  assert.equal(pr.hasConflicts, false)
  assert.equal(pr.ciState, 'none')
  assert.equal(pr.baseRefOid, 'base-1')
  assert.equal(pr.body, 'd', 'GitHub viewPr exposes the PR body')
})

test('forge readiness: GitHub mergeable + statusCheckRollup become hasConflicts/ciState', async () => {
  const run = async (argv) => ({
    code: 0, stderr: '',
    stdout: JSON.stringify({
      number: 3, title: 't', url: 'u', state: 'OPEN', merged: false, isDraft: false,
      mergeable: 'MERGEABLE', statusCheckRollup: [
        { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' },
      ],
      headRefName: 'agent/issue-1', headRefOid: 'sha-1', baseRefName: 'main', body: 'd', updatedAt: 't',
    }),
  })
  const forge = createGithubForge(run)
  const pr = await forge.viewPr('o/r', 3)
  assert.equal(pr.hasConflicts, false)
  assert.equal(pr.ciState, 'pass')
  assert.equal(pr.draft, false)
  const conflicting = createGithubForge(async () => ({
    code: 0, stderr: '', stdout: JSON.stringify({ number: 3, state: 'OPEN', mergeable: 'CONFLICTING', statusCheckRollup: [{ __typename: 'CheckRun', status: 'IN_PROGRESS', conclusion: '' }] }),
  }))
  const c = await conflicting.viewPr('o/r', 3)
  assert.equal(c.hasConflicts, true)
  assert.equal(c.ciState, 'pending')
  const unknown = createGithubForge(async () => ({ code: 0, stderr: '', stdout: JSON.stringify({ number: 3, state: 'OPEN', mergeable: 'UNKNOWN', statusCheckRollup: [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'FAILURE' }] }) }))
  const u = await unknown.viewPr('o/r', 3)
  assert.equal(u.hasConflicts, null)
  assert.equal(u.ciState, 'fail')
})

test('forge readiness: GitHub viewPr reports behindBase from the compare API against the base branch', async () => {
  const calls = []
  const run = async (argv) => {
    calls.push(argv)
    if (argv[1] === 'api' && String(argv[2]).includes('/compare/')) {
      // behind_by > 0 means the PR head lacks commits from the base branch.
      return { code: 0, stderr: '', stdout: JSON.stringify({ behind_by: 3, ahead_by: 1, status: 'behind' }) }
    }
    return {
      code: 0, stderr: '',
      stdout: JSON.stringify({
        number: 3, title: 't', url: 'u', state: 'OPEN', isDraft: false,
        mergeable: 'MERGEABLE', statusCheckRollup: [],
        headRefName: 'agent/issue-1', headRefOid: 'sha-1',
        baseRefName: 'main', baseRefOid: 'recorded-base', body: 'd', updatedAt: 't',
      }),
    }
  }
  const forge = createGithubForge(run)
  const pr = await forge.viewPr('o/r', 3)
  assert.equal(pr.behindBase, true)
  assert.ok(calls.some(argv => String(argv[2]).includes('/compare/main...sha-1')))
  // Up-to-date: behind_by 0; unknown on a failed compare.
  const upToDate = await createGithubForge(async (argv) => {
    if (String(argv[2]).includes('/compare/')) return { code: 0, stderr: '', stdout: JSON.stringify({ behind_by: 0, ahead_by: 2 }) }
    return { code: 0, stderr: '', stdout: JSON.stringify({ number: 3, state: 'OPEN', headRefOid: 'sha-1', baseRefName: 'main', baseRefOid: 'b', mergeable: 'MERGEABLE', statusCheckRollup: [] }) }
  }).viewPr('o/r', 3)
  assert.equal(upToDate.behindBase, false)
  const unknown = await createGithubForge(async (argv) => {
    if (String(argv[2]).includes('/compare/')) return { code: 1, stderr: 'network', stdout: '' }
    return { code: 0, stderr: '', stdout: JSON.stringify({ number: 3, state: 'OPEN', headRefOid: 'sha-1', baseRefName: 'main', baseRefOid: 'b', mergeable: 'MERGEABLE', statusCheckRollup: [] }) }
  }).viewPr('o/r', 3)
  assert.equal(unknown.behindBase, null, 'a failed compare is unknown, never "behind"')
})

test('forge readiness: GitLab diverged_commits_count and Gitea merge_base report behindBase', async () => {
  const gl = recorder((call) => {
    if (call.url.includes('/repository/branches/main')) return { body: { commit: { id: 'base-head' } } }
    return {
      body: {
        iid: 5, state: 'opened', sha: 'sha-1', target_branch: 'main', source_branch: 'agent/issue-1',
        updated_at: 't', has_conflicts: false, diverged_commits_count: 2,
        head_pipeline: { status: 'success' },
      },
    }
  })
  const gitlab = createGitlabForge({ baseUrl: 'http://g/api/v4', token: async () => 't', fetchImpl: gl.fetchImpl })
  const mr = await gitlab.viewPr('g/p', 5)
  assert.equal(mr.behindBase, true)
  assert.ok(gl.calls[0].url.includes('/merge_requests/5?include_diverged_commits_count=true'))
  const gl2 = recorder(() => ({ body: { iid: 5, state: 'opened', sha: 's', target_branch: 'main', updated_at: 't', diverged_commits_count: 0 } }))
  const upToDate = await createGitlabForge({ baseUrl: 'http://g/api/v4', token: async () => 't', fetchImpl: gl2.fetchImpl }).viewPr('g/p', 5)
  assert.equal(upToDate.behindBase, false)
  const gt = recorder((call) => {
    if (call.url.endsWith('/status')) return { body: { state: 'success' } }
    return { body: { number: 6, state: 'open', merged: false, mergeable: true, head: { ref: 'f', sha: 'head' }, base: { ref: 'main', sha: 'base-head' }, merge_base: 'old-base', updated_at: 't', body: 'd' } }
  })
  const gitea = createGiteaForge({ baseUrl: 'http://g/api/v1', token: async () => 't', fetchImpl: gt.fetchImpl })
  assert.equal((await gitea.viewPr('o/r', 6)).behindBase, true)
  const gt2 = recorder((call) => {
    if (call.url.endsWith('/status')) return { body: { state: 'success' } }
    return { body: { number: 6, state: 'open', merged: false, mergeable: true, head: { ref: 'f', sha: 'head' }, base: { ref: 'main', sha: 'base-head' }, merge_base: 'base-head', updated_at: 't', body: 'd' } }
  })
  assert.equal((await createGiteaForge({ baseUrl: 'http://g/api/v1', token: async () => 't', fetchImpl: gt2.fetchImpl }).viewPr('o/r', 6)).behindBase, false)
})

test('forge labels: each platform can add a label to an Issue', async () => {
  const gh = []
  const ghForge = createGithubForge(async (argv) => { gh.push(argv); return { code: 0, stderr: '', stdout: '{}' } })
  await ghForge.addLabel('o/r', 7, '已处理')
  assert.ok(gh.some(a => a[1] === 'api' && a[2].endsWith('/issues/7/labels')))
  const g = recorder((call) => {
    if (call.method === 'GET' && call.url.endsWith('/labels')) return { body: [] }
    if (call.method === 'POST' && call.url.endsWith('/labels')) return { body: { name: '已处理' } }
    return { body: {} }
  })
  const gitea = createGiteaForge({ baseUrl: 'http://g/api/v1', token: async () => 't', fetchImpl: g.fetchImpl })
  await gitea.addLabel('o/r', 7, '已处理')
  assert.ok(g.calls.some(c => c.method === 'POST' && c.url.endsWith('/issues/7/labels')))
  const l = recorder(() => ({ body: {} }))
  const gitlab = createGitlabForge({ baseUrl: 'http://g/api/v4', token: async () => 't', fetchImpl: l.fetchImpl })
  await gitlab.addLabel('g/p', 7, '已处理')
  assert.ok(l.calls.some(c => c.method === 'PUT' && c.url.endsWith('/issues/7') && c.body.add_labels === '已处理'))
})

test('closing reference: a closing keyword for another repository does not count', () => {
  assert.equal(withClosingReference('Closes other/repo#7', 7, 'o/r'), 'Closes other/repo#7\n\nCloses #7')
  assert.equal(withClosingReference('Closes o/r#7', 7, 'o/r'), 'Closes o/r#7')
})
