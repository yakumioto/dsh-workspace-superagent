// GitLab ForgePort over the GitLab REST API (v4). Works with gitlab.com and
// self-managed instances; the project is addressed by its URL-encoded path.
import { redact } from '../util/redact.js'
import { gitlabCiState } from './readiness.js'

function parseJson(text) {
  try { return JSON.parse(text) } catch { return null }
}

export function createGitlabForge({ baseUrl, token, fetchImpl = fetch }) {
  const root = String(baseUrl ?? '').replace(/\/+$/, '')
  async function api(method, path, body) {
    if (!root) throw new Error('gitlab: apiUrl is not configured')
    const headers = { accept: 'application/json' }
    if (token) headers['private-token'] = await token()
    if (body !== undefined) headers['content-type'] = 'application/json'
    const response = await fetchImpl(`${root}${path}`, {
      method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    const data = parseJson(text)
    if (!response.ok) {
      throw new Error(redact(`gitlab ${method} ${path.split('?')[0]} failed (${response.status}): ${String(data?.message ?? text).slice(0, 300)}`))
    }
    return data
  }
  const project = repo => encodeURIComponent(String(repo ?? ''))

  return {
    async whoami() {
      const data = await api('GET', '/user')
      return data?.username ?? null
    },

    async createIssue(repo, { title, body, labels = [] }) {
      const data = await api('POST', `/projects/${project(repo)}/issues`, {
        title, description: body, ...(labels.length ? { labels: labels.join(',') } : {}),
      })
      if (!data?.iid) throw new Error('gitlab issue create returned no iid')
      return { number: data.iid, url: data.web_url }
    },

    async searchIssues(repo, query) {
      const q = String(query ?? '').replace(/^in:title\s+/i, '')
      const list = await api('GET', `/projects/${project(repo)}/issues?state=all&per_page=50&search=${encodeURIComponent(q)}`)
      return (list ?? []).map(i => ({ number: i.iid, title: i.title, url: i.web_url, state: String(i.state).toUpperCase(), body: i.description }))
    },

    async getIssue(repo, number) {
      const i = await api('GET', `/projects/${project(repo)}/issues/${number}`)
      return { number: i.iid, title: i.title, url: i.web_url, state: String(i.state).toUpperCase(), body: i.description }
    },

    async createPr(repo, { head, base, title, body }) {
      const data = await api('POST', `/projects/${project(repo)}/merge_requests`, {
        source_branch: head, target_branch: base, title, description: body,
      })
      if (!data?.iid) throw new Error('gitlab merge request create returned no iid')
      return { number: data.iid, url: data.web_url, headSha: data.sha }
    },

    async findPrForBranch(repo, branch) {
      const list = await api('GET', `/projects/${project(repo)}/merge_requests?state=all&per_page=50&source_branch=${encodeURIComponent(branch)}`)
      return (list ?? []).filter(p => p.source_branch === branch).map(p => ({
        number: p.iid, url: p.web_url, state: p.state === 'opened' ? 'open' : p.state,
        headRefName: p.source_branch, headRefOid: p.sha, merged: Boolean(p.merged_at),
      }))
    },

    async viewPr(repo, number) {
      const p = await api('GET', `/projects/${project(repo)}/merge_requests/${number}`)
      return {
        number: p.iid, title: p.title, url: p.web_url, state: p.state,
        merged: Boolean(p.merged_at), headRefName: p.source_branch, headRefOid: p.sha,
        baseRefName: p.target_branch, body: p.description, updatedAt: p.updated_at,
        draft: p.draft === true || p.work_in_progress === true,
        hasConflicts: p.has_conflicts === true || p.merge_status === 'cannot_be_merged' ? true
          : (p.has_conflicts === false || p.merge_status === 'can_be_merged') ? false : null,
        ciState: gitlabCiState(p.head_pipeline?.status ?? p.pipeline?.status),
      }
    },

    async comment(repo, number, body, { objectType = 'pr' } = {}) {
      const kind = objectType === 'issue' ? 'issues' : 'merge_requests'
      const data = await api('POST', `/projects/${project(repo)}/${kind}/${number}/notes`, { body })
      return { id: data?.id, url: data?.web_url }
    },

    async addLabel(repo, number, label) {
      // GitLab creates a missing project label automatically for add_labels.
      return await api('PUT', `/projects/${project(repo)}/issues/${number}`, { add_labels: label })
    },
  }
}
