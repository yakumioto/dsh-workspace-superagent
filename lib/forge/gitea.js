// Gitea ForgePort over the Gitea REST API (v1). The token is resolved at call
// time from a credential ref; it never reaches the model or the ticket store.
import { redact } from '../util/redact.js'
import { giteaCiState } from './readiness.js'

function parseJson(text) {
  try { return JSON.parse(text) } catch { return null }
}

function issueToItem(data) {
  return { number: data.number, title: data.title, url: data.html_url ?? data.url, state: data.state, body: data.body }
}

export function createGiteaForge({ baseUrl, token, fetchImpl = fetch }) {
  const root = String(baseUrl ?? '').replace(/\/+$/, '')
  const auth = async () => (token ? `token ${await token()}` : '')
  async function api(method, path, body) {
    if (!root) throw new Error('gitea: apiUrl is not configured')
    const headers = { accept: 'application/json' }
    const value = await auth()
    if (value) headers.authorization = value
    if (body !== undefined) headers['content-type'] = 'application/json'
    const response = await fetchImpl(`${root}${path}`, {
      method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    const data = parseJson(text)
    if (!response.ok) {
      throw new Error(redact(`gitea ${method} ${path.split('?')[0]} failed (${response.status}): ${String(data?.message ?? text).slice(0, 300)}`))
    }
    return data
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
      return {
        number: p.number, title: p.title, url: p.html_url ?? p.url,
        state: p.state, merged: p.merged,
        draft: p.draft === true,
        hasConflicts: typeof p.mergeable === 'boolean' ? !p.mergeable : null,
        ciState: combined ? giteaCiState(combined) : 'unknown',
        headRefName: p.head?.ref, headRefOid: p.head?.sha, baseRefName: p.base?.ref,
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
  }
}
