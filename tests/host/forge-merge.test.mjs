import test from 'node:test'
import assert from 'node:assert/strict'
import { createGithubForge } from '../../src/host/forge/github.ts'
import { createGitlabForge } from '../../src/host/forge/gitlab.ts'
import { createGiteaForge } from '../../src/host/forge/gitea.ts'
import { createGiteeForge } from '../../src/host/forge/gitee.ts'

// ---- mergePr: one port method, four platform APIs --------------------------
// The contract every adapter must honor: a real merge resolves
// `{ merged: true }`, a platform refusal resolves `{ merged: false }`, and
// everything else — a transport failure, an unreadable success, an unknown
// method — throws. Nothing ambiguous is ever reported as merged.

// A recording fetch that keeps the body as text and also decodes it, so both
// JSON bodies (GitLab, Gitea) and form bodies (Gitee) can be asserted.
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

// A recording `gh` stub: `respond` returns the argv it was given and answers
// with a code/stderr/stdout triple, exactly like the real CLI wrapper.
function ghRecorder(respond) {
  const calls = []
  const run = async (argv) => {
    calls.push(argv)
    const result = respond(argv, calls.length) ?? {}
    const stdout = typeof result.stdout === 'string' ? result.stdout : JSON.stringify(result.stdout ?? {})
    return { code: 0, stderr: '', ...result, stdout }
  }
  return { run, calls }
}

// ---- GitHub ---------------------------------------------------------------

test('github mergePr: PUTs the merge endpoint with merge_method and returns the merge sha', async () => {
  const { run, calls } = ghRecorder(() => ({ stdout: { merged: true, sha: 'm1', message: 'Pull Request successfully merged' } }))
  const forge = createGithubForge(run)

  assert.deepEqual(await forge.mergePr('o/r', 9, { method: 'squash' }), {
    merged: true, sha: 'm1', message: 'Pull Request successfully merged',
  })
  assert.deepEqual(calls[0], ['gh', 'api', 'repos/o/r/pulls/9/merge', '-X', 'PUT', '-f', 'merge_method=squash'])
})

test('github mergePr: a 405/409 refusal resolves merged:false, both as an HTTP error and as a body', async () => {
  const refused = ghRecorder(() => ({ code: 1, stderr: 'HTTP 405: Pull Request is not mergeable', stdout: '' }))
  const conflicted = ghRecorder(() => ({ code: 1, stderr: 'HTTP 409: Head branch was modified', stdout: '' }))
  const bodyRefused = ghRecorder(() => ({ stdout: { merged: false, message: 'Pull Request is not mergeable' } }))

  const a = await createGithubForge(refused.run).mergePr('o/r', 9)
  assert.equal(a.merged, false)
  assert.match(a.message, /HTTP 405/)
  assert.equal((await createGithubForge(conflicted.run).mergePr('o/r', 9)).merged, false)

  const b = await createGithubForge(bodyRefused.run).mergePr('o/r', 9)
  assert.deepEqual(b, { merged: false, message: 'Pull Request is not mergeable' })
})

test('github mergePr: a transport failure, an unreadable success and an unknown method all throw', async () => {
  const failed = ghRecorder(() => ({ code: 1, stderr: 'HTTP 401: Bad credentials', stdout: '' }))
  const unreadable = ghRecorder(() => ({ stdout: {} }))

  await assert.rejects(() => createGithubForge(failed.run).mergePr('o/r', 9), /HTTP 401/)
  await assert.rejects(() => createGithubForge(unreadable.run).mergePr('o/r', 9), /unreadable response/)
  await assert.rejects(() => createGithubForge(unreadable.run).mergePr('o/r', 9, { method: 'fast-forward' }), /unsupported merge method/)
})

// ---- GitLab ---------------------------------------------------------------

test('gitlab mergePr: PUTs /merge_requests/N/merge with the squash flag and returns the merge sha', async () => {
  const { fetchImpl, calls } = recorder(() => ({ body: { state: 'merged', merge_commit_sha: 'm1' } }))
  const forge = createGitlabForge({ baseUrl: 'http://git.example/api/v4', token: async () => 't', fetchImpl })

  assert.deepEqual(await forge.mergePr('o/r', 9, { method: 'squash' }), { merged: true, sha: 'm1' })
  assert.equal(calls[0].url, 'http://git.example/api/v4/projects/o%2Fr/merge_requests/9/merge')
  assert.equal(calls[0].method, 'PUT')
  assert.deepEqual(calls[0].body, { squash: true, should_remove_source_branch: false })
  assert.equal(calls[0].headers['private-token'], 't')

  // A plain merge must not ask GitLab to squash.
  const plain = recorder(() => ({ body: { state: 'merged', merge_commit_sha: 'm2' } }))
  await createGitlabForge({ baseUrl: 'http://git.example/api/v4', token: async () => 't', fetchImpl: plain.fetchImpl }).mergePr('o/r', 9)
  assert.equal(plain.calls[0].body.squash, false)
})

test('gitlab mergePr: 405/406/409 resolve merged:false while every other status throws', async () => {
  const refuse = status => recorder(() => ({ status, body: { message: `refused ${status}` } }))
  for (const status of [405, 406, 409]) {
    const { fetchImpl } = refuse(status)
    const result = await createGitlabForge({ baseUrl: 'http://git.example/api/v4', token: async () => 't', fetchImpl }).mergePr('o/r', 9)
    assert.equal(result.merged, false, `status ${status}`)
    assert.match(result.message, /refused/)
  }

  const { fetchImpl } = refuse(500)
  await assert.rejects(() => createGitlabForge({ baseUrl: 'http://git.example/api/v4', token: async () => 't', fetchImpl }).mergePr('o/r', 9), /failed \(500\)/)
})

test('gitlab mergePr: a 2xx that does not read back as merged throws, and an unknown method is rejected', async () => {
  const { fetchImpl } = recorder(() => ({ body: { state: 'opened' } }))
  const forge = createGitlabForge({ baseUrl: 'http://git.example/api/v4', token: async () => 't', fetchImpl })

  await assert.rejects(() => forge.mergePr('o/r', 9), /not treating it as merged/)
  await assert.rejects(() => forge.mergePr('o/r', 9, { method: 'fast-forward' }), /unsupported merge method/)
})

// ---- Gitea ----------------------------------------------------------------

test('gitea mergePr: POSTs the head commit as Do + head_commit_id and confirms the merge by re-reading', async () => {
  let merged = false
  const { fetchImpl, calls } = recorder((call) => {
    if (call.method === 'POST') { merged = true; return { body: undefined } }
    return { body: { head: { sha: 'h1' }, merged, merge_commit_sha: merged ? 'm1' : undefined } }
  })
  const forge = createGiteaForge({ baseUrl: 'http://g/api/v1', token: async () => 'tok', fetchImpl })

  assert.deepEqual(await forge.mergePr('o/r', 9, { method: 'rebase' }), { merged: true, sha: 'm1' })
  assert.equal(calls[1].url, 'http://g/api/v1/repos/o/r/pulls/9/merge')
  assert.equal(calls[1].method, 'POST')
  assert.deepEqual(calls[1].body, { Do: 'rebase', head_commit_id: 'h1' })
  // Gitea's merge answer is empty, so the result is the re-read PR.
  assert.equal(calls.length, 3)
  assert.equal(calls[2].method, 'GET')
})

test('gitea mergePr: 405/406/409/423 resolve merged:false while every other status throws', async () => {
  const refuse = status => recorder(call => (call.method === 'POST' ? { status, body: { message: `refused ${status}` } } : { body: { head: { sha: 'h1' } } }))
  for (const status of [405, 406, 409, 423]) {
    const { fetchImpl } = refuse(status)
    const result = await createGiteaForge({ baseUrl: 'http://g/api/v1', token: async () => 'tok', fetchImpl }).mergePr('o/r', 9)
    assert.equal(result.merged, false, `status ${status}`)
  }

  const { fetchImpl } = refuse(500)
  await assert.rejects(() => createGiteaForge({ baseUrl: 'http://g/api/v1', token: async () => 'tok', fetchImpl }).mergePr('o/r', 9), /failed \(500\)/)
})

test('gitea mergePr: an accepted merge that reads back unmerged throws, and an unknown method is rejected', async () => {
  const { fetchImpl } = recorder(call => (call.method === 'POST' ? { body: undefined } : { body: { head: { sha: 'h1' }, merged: false } }))
  const forge = createGiteaForge({ baseUrl: 'http://g/api/v1', token: async () => 'tok', fetchImpl })

  await assert.rejects(() => forge.mergePr('o/r', 9), /reads back as merged=false/)
  await assert.rejects(() => forge.mergePr('o/r', 9, { method: 'fast-forward' }), /unsupported merge method/)
})

// ---- Gitee ----------------------------------------------------------------

test('gitee mergePr: PUTs the merge endpoint as a form with merge_method and confirms by re-reading', async () => {
  let merged = false
  const { fetchImpl, calls } = recorder((call) => {
    if (call.method === 'PUT') { merged = true; return { body: undefined } }
    return { body: merged ? { state: 'merged', merged_at: '2026-01-01T00:00:00+08:00' } : { state: 'open' } }
  })
  const forge = createGiteeForge({ baseUrl: 'https://gitee.com/api/v5', token: async () => 't', fetchImpl })

  // Gitee's pull response carries no merge_commit_sha, so the port reports no sha.
  assert.deepEqual(await forge.mergePr('o/r', 9, { method: 'squash' }), { merged: true })
  assert.equal(calls[0].url, 'https://gitee.com/api/v5/repos/o/r/pulls/9/merge')
  assert.equal(calls[0].method, 'PUT')
  assert.deepEqual(calls[0].body, { merge_method: 'squash', prune_source_branch: 'false' })
  assert.equal(calls[1].url, 'https://gitee.com/api/v5/repos/o/r/pulls/9')
})

test('gitee mergePr: 405/406/409 resolve merged:false while every other status throws', async () => {
  const refuse = status => recorder(call => (call.method === 'PUT' ? { status, body: { message: `refused ${status}` } } : { body: {} }))
  for (const status of [405, 406, 409]) {
    const { fetchImpl } = refuse(status)
    const result = await createGiteeForge({ baseUrl: 'https://gitee.com/api/v5', token: async () => 't', fetchImpl }).mergePr('o/r', 9)
    assert.equal(result.merged, false, `status ${status}`)
    assert.match(result.message, /refused/)
  }

  const { fetchImpl } = refuse(500)
  await assert.rejects(() => createGiteeForge({ baseUrl: 'https://gitee.com/api/v5', token: async () => 't', fetchImpl }).mergePr('o/r', 9), /failed \(500\)/)
})

test('gitee mergePr: an accepted merge that reads back unmerged throws, and an unknown method is rejected', async () => {
  const { fetchImpl } = recorder(call => (call.method === 'PUT' ? { body: undefined } : { body: { state: 'open' } }))
  const forge = createGiteeForge({ baseUrl: 'https://gitee.com/api/v5', token: async () => 't', fetchImpl })

  await assert.rejects(() => forge.mergePr('o/r', 9), /reads back as state "open"/)
  await assert.rejects(() => forge.mergePr('o/r', 9, { method: 'fast-forward' }), /unsupported merge method/)
})
