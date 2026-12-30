// @ts-nocheck
// Gitea ForgePort over the Gitea REST API (v1). The token is resolved at call
// time from a credential ref; it never reaches the model or the ticket store.
import { redact } from '../util/redact.ts'
import { isTerminalPr } from './poll-events.ts'
import { giteaCiState, giteaReleaseCiState } from './readiness.ts'
import { createProxyFetch } from '../util/proxy.ts'

function parseJson(text) {
  try { return JSON.parse(text) } catch { return null }
}

// The port's merge methods are the subset of Gitea's `Do` values the plugin
// offers; anything else is a programming error, never a guess.
const MERGE_METHODS = new Set(['merge', 'squash', 'rebase'])
// Gitea answers 405 (not mergeable — this includes the window while it is still
// computing `mergeable` asynchronously), 406, 409 and 423 with a refusal rather
// than a server fault.
const NOT_MERGEABLE = new Set([405, 406, 409, 423])

function issueToItem(data) {
  return { number: data.number, title: data.title, url: data.html_url ?? data.url, state: data.state, body: data.body, updatedAt: iso(data.updated_at) }
}

export function createGiteaForge({ baseUrl, token, fetchImpl = fetch, proxy }) {
  const root = String(baseUrl ?? '').replace(/\/+$/, '')
  const requestFetch = createProxyFetch(proxy, fetchImpl)
  const auth = async () => (token ? `token ${await token()}` : '')
  async function api(method, path, body, { optional = false } = {}) {
    if (!root) throw new Error('gitea: apiUrl is not configured')
    const headers = { accept: 'application/json' }
    const value = await auth()
    if (value) headers.authorization = value
    if (body !== undefined) headers['content-type'] = 'application/json'
    const response = await requestFetch(`${root}${path}`, {
      method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    if (optional && response.status === 404) return null
    const data = parseJson(text)
    if (!response.ok) {
      const error = new Error(redact(`gitea ${method} ${path.split('?')[0]} failed (${response.status}): ${String(data?.message ?? text).slice(0, 300)}`))
      error.status = response.status
      throw error
    }
    return data
  }
  async function listAll(path) {
    const items = []
    const separator = path.includes('?') ? '&' : '?'
    for (let page = 1; page <= 100; page += 1) {
      const data = await api('GET', `${path}${separator}limit=50&page=${page}`)
      if (!Array.isArray(data)) throw new Error(`gitea ${path.split('?')[0]} returned a non-list response`)
      items.push(...data)
      if (data.length < 50) return items
    }
    throw new Error(`gitea ${path.split('?')[0]} exceeded 100 pages; cursor not advanced`)
  }
  const encoded = value => encodeURIComponent(String(value ?? ''))

  // A creator is trusted when it is the repository owner or a collaborator
  // with write permission. Any lookup failure is an external creator: an
  // unknown permission never grants direct development.
  const authorTrust = new Map()
  async function isTrustedCreator(repo, login) {
    if (!login) return false
    if (login === String(repo).split('/')[0]) return true
    const key = `${repo}:${login}`
    if (authorTrust.has(key)) return authorTrust.get(key)
    let trusted = false
    try {
      const headers = { accept: 'application/json' }
      const value = await auth()
      if (value) headers.authorization = value
      const response = await requestFetch(`${root}/repos/${repo}/collaborators/${encoded(login)}/permission`, { method: 'GET', headers })
      const body = parseJson(await response.text())
      trusted = response.ok && ['admin', 'write'].includes(String(body?.permission ?? '').toLowerCase())
    } catch {
      trusted = false
    }
    authorTrust.set(key, trusted)
    return trusted
  }
  async function withIssueTrust(repo, issues) {
    const out = []
    for (const issue of issues) {
      out.push(issue.pull_request
        ? undefined
        : giteaIssueSnapshot(issue, await isTrustedCreator(repo, issue.user?.login ?? '')))
    }
    return out
  }

  async function objectOf(repo, number, byNumber) {
    if (byNumber.has(number)) return byNumber.get(number)
    const issue = await api('GET', `/repos/${repo}/issues/${number}`)
    const snapshot = issue?.pull_request
      ? giteaPrSnapshot(await api('GET', `/repos/${repo}/pulls/${number}`))
      : giteaIssueSnapshot(issue, await isTrustedCreator(repo, issue?.user?.login ?? ''))
    byNumber.set(number, snapshot)
    return snapshot
  }

  return {
    async whoami() {
      const data = await api('GET', '/user')
      return data?.login ?? null
    },

    async createIssue(repo, { title, body, labels = [] }) {
      const data = await api('POST', `/repos/${repo}/issues`, { title, body, ...(labels.length ? { labels } : {}) })
      if (!data?.number) throw new Error('gitea issue create returned no number')
      return { number: data.number, url: data.html_url ?? data.url }
    },

    async updateIssue(repo, number, { title, body, labels } = {}) {
      let data = null
      if (title !== undefined || body !== undefined) {
        // Gitea's PATCH ignores labels: they are replaced separately below.
        data = await api('PATCH', `/repos/${repo}/issues/${number}`, {
          ...(title !== undefined ? { title } : {}),
          ...(body !== undefined ? { body } : {}),
        })
      }
      if (labels !== undefined) {
        const replace = () => api('PUT', `/repos/${repo}/issues/${number}/labels`, { labels })
        try {
          await replace()
        } catch (error) {
          // Gitea requires a label to exist: create it, then retry once.
          for (const label of labels) {
            try { await api('POST', `/repos/${repo}/labels`, { name: label, color: '#6c757d' }) } catch {}
          }
          await replace()
        }
      }
      if (!data) {
        const issue = await api('GET', `/repos/${repo}/issues/${number}`)
        return { number: issue?.number ?? number, title: issue?.title ?? '', url: issue?.html_url ?? issue?.url }
      }
      return { number: data.number ?? number, title: data.title ?? '', url: data.html_url ?? data.url }
    },

    async searchIssues(repo, query) {
      // Gitea's `q` is a text query over title/body; title matching is refined
      // locally so the idempotency check behaves like GitHub's `in:title`.
      const q = String(query ?? '').replace(/^in:title\s+/i, '')
      const list = await api('GET', `/repos/${repo}/issues?state=all&limit=50&q=${encodeURIComponent(q)}`)
      return (list ?? []).filter(i => !q || String(i.title ?? '').toLowerCase().includes(q.toLowerCase())).map(issueToItem)
    },

    async getIssue(repo, number) {
      return issueToItem(await api('GET', `/repos/${repo}/issues/${number}`))
    },

    async createPr(repo, { head, base, title, body }) {
      const data = await api('POST', `/repos/${repo}/pulls`, { head, base, title, body })
      if (!data?.number) throw new Error('gitea PR create returned no number')
      return { number: data.number, url: data.html_url ?? data.url, headSha: data.head?.sha }
    },

    async findPrForBranch(repo, branch) {
      // Gitea's list endpoint does not reliably filter by `head`, so filter here.
      const list = await api('GET', `/repos/${repo}/pulls?state=all&limit=50`)
      return (list ?? []).filter(p => !branch || p.head?.ref === branch).map(p => ({
        number: p.number, url: p.html_url ?? p.url, state: p.state,
        headRefName: p.head?.ref, headRefOid: p.head?.sha, merged: p.merged,
      }))
    },

    async viewPr(repo, number) {
      const p = await api('GET', `/repos/${repo}/pulls/${number}`)
      // Gitea has no CI status webhook: read the combined status of the head
      // commit explicitly. A failed read stays unknown, never "passed".
      let combined = null
      const sha = p.head?.sha
      if (sha) {
        try { combined = await api('GET', `/repos/${repo}/commits/${sha}/status`) } catch { combined = null }
      }
      // Gitea reports the PR's merge base and the base branch head: the head
      // branch is behind the base when the base head is not the merge base.
      const baseSha = p.base?.sha ?? ''
      const mergeBase = p.merge_base ?? ''
      const behindBase = mergeBase && baseSha ? mergeBase !== baseSha : null
      return {
        number: p.number, title: p.title, url: p.html_url ?? p.url,
        state: p.state, merged: p.merged,
        draft: p.draft === true,
        hasConflicts: typeof p.mergeable === 'boolean' ? !p.mergeable : null,
        ciState: combined ? giteaCiState(combined) : 'unknown',
        headRefName: p.head?.ref, headRefOid: p.head?.sha, baseRefName: p.base?.ref,
        baseRefOid: baseSha,
        behindBase,
        body: p.body, updatedAt: p.updated_at,
      }
    },

    async comment(repo, number, body) {
      const data = await api('POST', `/repos/${repo}/issues/${number}/comments`, { body })
      return { id: data?.id, url: data?.html_url ?? data?.url }
    },

    async addLabel(repo, number, label) {
      try {
        return await api('POST', `/repos/${repo}/issues/${number}/labels`, { labels: [label] })
      } catch (error) {
        // Gitea requires the label to exist: create it, then retry once.
        try { await api('POST', `/repos/${repo}/labels`, { name: label, color: '#6c757d' }) } catch {}
        return await api('POST', `/repos/${repo}/issues/${number}/labels`, { labels: [label] })
      }
    },

    // ---- release support: files, tags, releases and merge commits --------
    async getFile(repo, path, ref) {
      const filePath = String(path).split('/').map(encodeURIComponent).join('/')
      const data = await api('GET', `/repos/${repo}/contents/${filePath}?ref=${encoded(ref)}`, undefined, { optional: true })
      if (!data) return null
      if (typeof data.content !== 'string') return null
      return data.encoding === 'base64' ? Buffer.from(data.content, 'base64').toString('utf8') : data.content
    },

    async listTags(repo) {
      const tags = await listAll(`/repos/${repo}/tags`)
      return tags.map(tag => ({ name: tag.name, sha: tag.commit?.sha ?? tag.commit?.id ?? '' }))
    },

    async createTag(repo, { name, sha }) {
      const data = await api('POST', `/repos/${repo}/tags`, {
        tag_name: name, target: sha,
      })
      return { name: data?.name ?? name, sha: data?.commit?.sha ?? data?.commit?.id ?? sha }
    },

    async createRelease(repo, { tag, title, notes }) {
      const data = await api('POST', `/repos/${repo}/releases`, {
        tag_name: tag, name: title || tag, body: notes || '',
      })
      return { tag, url: data?.html_url ?? data?.url ?? null }
    },

    async findRelease(repo, tag) {
      // Gitea has no GET by tag; list releases and filter on tag_name.
      const list = await listAll(`/repos/${repo}/releases`)
      const data = list.find(release => release.tag_name === tag) ?? null
      if (!data) return null
      return { url: data.html_url ?? data.url ?? null, name: data.name, body: data.body }
    },

    async commitCiState(repo, sha) {
      try {
        const combined = await api('GET', `/repos/${repo}/commits/${sha}/status`)
        return giteaReleaseCiState(combined)
      } catch {
        return 'unknown'
      }
    },

    async getMergeCommit(repo, number) {
      const pr = await api('GET', `/repos/${repo}/pulls/${number}`)
      return pr?.merge_commit_sha ?? null
    },

    /**
     * Merge a PR. Gitea refuses with 405/406/409/423 (not mergeable, which
     * includes the window where `mergeable` is still being computed) and that
     * is reported as `merged: false`; every other failure throws. Gitea answers
     * a successful merge with an empty 200, so the result is confirmed by
     * re-reading the PR: a 2xx that does not read back as merged throws instead
     * of guessing.
     */
    async mergePr(repo, number, { method = 'merge' } = {}) {
      if (!MERGE_METHODS.has(method)) throw new Error(`gitea: unsupported merge method ${JSON.stringify(method)}`)
      // Gitea requires the head commit it is being asked to merge; a PR without
      // a readable head is not something to merge blind.
      const before = await api('GET', `/repos/${repo}/pulls/${number}`)
      const headSha = before?.head?.sha
      if (!headSha) throw new Error(`gitea: pull request ${number} has no readable head commit`)
      try {
        await api('POST', `/repos/${repo}/pulls/${number}/merge`, { Do: method, head_commit_id: headSha })
      } catch (error) {
        if (NOT_MERGEABLE.has(error.status)) return { merged: false, message: error.message }
        throw error
      }
      const after = await api('GET', `/repos/${repo}/pulls/${number}`)
      if (after?.merged !== true) {
        throw new Error(redact(`gitea merge of #${number} was accepted but reads back as merged=${JSON.stringify(after?.merged ?? null)}`))
      }
      return { merged: true, ...(after.merge_commit_sha ? { sha: after.merge_commit_sha } : {}) }
    },

    async pollOpenObjects(repo) {
      const issues = await listAll(`/repos/${repo}/issues?state=open`)
      const objects = []
      const byNumber = new Map()
      const snapshots = await withIssueTrust(repo, issues)
      for (let i = 0; i < issues.length; i += 1) {
        const issue = issues[i]
        const snapshot = issue.pull_request
          ? giteaPrSnapshot(await api('GET', `/repos/${repo}/pulls/${issue.number}`))
          : snapshots[i]
        byNumber.set(issue.number, snapshot)
        objects.push(snapshot)
      }
      return { objects }
    },

    async pollChanges(repo, { since, tracked = {} } = {}) {
      const objects = []
      const byNumber = new Map()
      const issues = await listAll(`/repos/${repo}/issues?state=all&since=${encoded(since)}`)
      const trustedByNumber = new Map()
      for (const issue of issues) {
        if (!issue.pull_request) trustedByNumber.set(issue.number, await isTrustedCreator(repo, issue.user?.login ?? ''))
      }
      for (const issue of issues) {
        const snapshot = issue.pull_request
          ? giteaPrSnapshot(await api('GET', `/repos/${repo}/pulls/${issue.number}`))
          : giteaIssueSnapshot(issue, trustedByNumber.get(issue.number))
        byNumber.set(issue.number, snapshot)
        objects.push(snapshot)
      }
      for (const trackedObject of tracked.objects ?? []) {
        if (trackedObject.objectType === 'pr') await objectOf(repo, trackedObject.number, byNumber)
      }
      const comments = []
      const listedComments = await listAll(`/repos/${repo}/issues/comments?since=${encoded(since)}`)
      for (const comment of listedComments) {
        const number = Number(String(comment.issue_url ?? '').split('/').pop())
        if (!number) continue
        const snapshot = await objectOf(repo, number, byNumber)
        if (!objects.some(object => object.objectType === snapshot.objectType && object.number === number)) {
          objects.push(snapshot)
        }
        comments.push({
          objectType: snapshot.objectType, number,
          id: comment.id, body: comment.body ?? '',
          actor: typeof comment.user === 'string' ? comment.user : comment.user?.login ?? '',
          version: iso(comment.updated_at ?? comment.created_at),
        })
      }
      const reviews = []
      const checks = []
      for (const pr of tracked.prs ?? []) {
        if (!pr.internal) continue
        // A merged/closed PR is terminal: its reviews, checks and statuses can
        // no longer reopen it, so do not spend API calls on it.
        if (isTerminalPr(pr)) continue
        const list = await listAll(`/repos/${repo}/pulls/${pr.number}/reviews`)
        for (const review of list) {
          const submitted = iso(review.submitted_at)
          if (since && submitted && submitted < since) continue
          const state = giteaReviewState(review.state)
          if (!state) continue
          reviews.push({
            number: pr.number, reviewId: review.id, reviewState: state,
            body: review.body ?? '',
            actor: typeof review.user === 'string' ? review.user : review.user?.login ?? '',
            version: submitted || iso(review.updated_at),
          })
          const reviewComments = await listAll(`/repos/${repo}/pulls/${pr.number}/reviews/${review.id}/comments`)
          for (const comment of reviewComments) {
            const created = iso(comment.created_at ?? comment.updated_at)
            if (since && created && created < since) continue
            comments.push({
              objectType: 'pr', number: pr.number, review: true,
              id: comment.id, body: comment.body ?? '',
              actor: typeof comment.user === 'string' ? comment.user : comment.user?.login ?? '',
              version: iso(comment.updated_at ?? comment.created_at),
            })
          }
        }
        const headSha = pr.headSha
        if (!headSha) continue
        const statuses = await listAll(`/repos/${repo}/commits/${encoded(headSha)}/statuses`)
        for (const status of statuses) {
          const conclusion = giteaConclusion(status.state)
          if (!conclusion) continue
          const version = iso(status.updated_at ?? status.created_at)
          if (since && version && version < since) continue
          checks.push({
            number: pr.number, headSha: status.sha ?? headSha,
            checkId: String(status.id ?? `${status.context}:${version}`),
            checkName: status.context ?? '', conclusion, version,
          })
        }
      }
      return { objects, comments, reviews, checks }
    },
  }
}

function iso(value) {
  if (!value) return ''
  const time = new Date(value)
  return Number.isNaN(time.getTime()) ? String(value) : time.toISOString()
}

const labelNames = list => (Array.isArray(list) ? list : [])
  .map(label => (typeof label === 'string' ? label : label?.name ?? label?.title))
  .filter(Boolean)

function giteaIssueSnapshot(issue, trusted) {
  return {
    objectType: 'issue', number: issue.number,
    title: issue.title ?? '', body: issue.body ?? '',
    state: issue.state === 'closed' ? 'closed' : 'open',
    labels: labelNames(issue.labels),
    actor: issue.user?.login ?? '',
    ...(typeof trusted === 'boolean' ? { trusted } : {}),
    createdAt: iso(issue.created_at), updatedAt: iso(issue.updated_at),
    closedAt: iso(issue.closed_at),
  }
}

function giteaPrSnapshot(pr) {
  return {
    objectType: 'pr', number: pr.number,
    title: pr.title ?? '', body: pr.body ?? '',
    state: pr.state === 'closed' ? 'closed' : 'open',
    labels: labelNames(pr.labels),
    actor: pr.user?.login ?? '',
    createdAt: iso(pr.created_at), updatedAt: iso(pr.updated_at),
    closedAt: iso(pr.closed_at), mergedAt: iso(pr.merged_at),
    merged: pr.merged === true,
    mergedBy: typeof pr.merged_by === 'string' ? pr.merged_by : pr.merged_by?.login ?? '',
    headSha: pr.head?.sha ?? '', headRef: pr.head?.ref ?? '', baseRef: pr.base?.ref ?? '',
  }
}

function giteaReviewState(state) {
  switch (String(state ?? '').toUpperCase()) {
    case 'APPROVED': return 'approved'
    case 'REQUEST_CHANGES': return 'changes_requested'
    case 'COMMENT': return 'commented'
    case 'DISMISSED': return 'dismissed'
    default: return null
  }
}

function giteaConclusion(state) {
  switch (String(state ?? '').toLowerCase()) {
    case 'success': return 'success'
    case 'failure': return 'failure'
    case 'error': return 'error'
    case 'warning': return 'neutral'
    default: return null
  }
}
