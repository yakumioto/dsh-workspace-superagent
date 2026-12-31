// GitLab ForgePort over the GitLab REST API (v4). Works with gitlab.com and
// self-managed instances; the project is addressed by its URL-encoded path.
import { redact } from '../util/redact.ts'
import { isTerminalPr } from './poll-events.ts'
import { gitlabCiState, gitlabReleaseJobsState } from './readiness.ts'
import type { PipelineJob } from './readiness.ts'
import { createProxyFetch } from '../util/proxy.ts'
import type { FetchLike, ProxyRequestInit } from '../util/proxy.ts'
import type { ForgeOptions, ForgePort, PollChangesResult, PollOpenObjectsResult } from './index.ts'
import type { PolledApproval, PolledCheck, PolledComment, SnapshotFields } from './poll-events.ts'

/** One GitLab API object, as far as these methods read it. */
interface GitlabPayload {
  iid?: number
  id?: number
  username?: string
  status?: string
  title?: string
  description?: string
  web_url?: string
  url?: string
  state?: string
  labels?: unknown
  author?: { id?: number; username?: string; name?: string }
  created_at?: string
  updated_at?: string
  closed_at?: string
  merged_at?: string
  merge_user?: { username?: string }
  merged_by?: { username?: string }
  sha?: string
  diff_refs?: { head_sha?: string; base_sha?: string }
  source_branch?: string
  target_branch?: string
  draft?: boolean
  work_in_progress?: boolean
  has_conflicts?: boolean | null
  merge_status?: string
  head_pipeline?: { status?: string } | null
  pipeline?: { status?: string } | null
  diverged_commits_count?: number | null
  merge_commit_sha?: string | null
  squash_commit_sha?: string | null
  message?: string
  access_level?: number
  commit?: { id?: string }
  name?: string
  _links?: { self?: string }
  approved_by?: unknown[]
}

/** One note, as the notes endpoints return it. */
interface GitlabNote {
  id?: number
  body?: string
  system?: boolean
  type?: string
  created_at?: string
  updated_at?: string
  author?: { username?: string; name?: string }
}

/** The tagged error the request helper throws, carrying the HTTP status. */
interface HttpError extends Error {
  status?: number
}

/** One `request()` result: the parsed body, the response, and the raw text. */
interface RequestResult {
  data: GitlabPayload | null
  response: Awaited<ReturnType<FetchLike>>
  text: string
  missing?: boolean
}

const parseJson = (text: string): GitlabPayload | null => {
  try {
    const data = JSON.parse(text) as unknown
    return data && typeof data === 'object' ? data as GitlabPayload : null
  } catch { return null }
}

// The port's merge methods are exactly GitLab's equivalents; anything else is a
// programming error, never a request to guess a method.
const MERGE_METHODS: ReadonlySet<string> = new Set(['merge', 'squash', 'rebase'])
// GitLab refuses a merge with 405/406 when the MR is not mergeable (conflicts,
// a draft, a pipeline still running, or a merge that already happened) and with
// 409 when the source branch moved during the request.
const NOT_MERGEABLE: ReadonlySet<number> = new Set([405, 406, 409])

export function createGitlabForge({ baseUrl, token, fetchImpl = fetch, proxy }: ForgeOptions): ForgePort {
  const root = String(baseUrl ?? '').replace(/\/+$/, '')
  const requestFetch: FetchLike = createProxyFetch(proxy, fetchImpl)
  async function request(
    method: string,
    path: string,
    body?: Record<string, unknown>,
    { optional = false }: { optional?: boolean } = {},
  ): Promise<RequestResult> {
    if (!root) throw new Error('gitlab: apiUrl is not configured')
    const headers: Record<string, string> = { accept: 'application/json' }
    // `fetch` stringifies an undefined header value, so an unresolvable token
    // reaches the wire as the literal string `undefined` — that is what the
    // untyped original sent, and this step is a pure refactor. `String()`
    // reproduces those bytes under a `string`-valued header map; the wart
    // itself (a missing token should mean no header at all) is its own ticket.
    if (token) headers['private-token'] = String(await token())
    if (body !== undefined) headers['content-type'] = 'application/json'
    const init: ProxyRequestInit = {
      method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }
    const response = await requestFetch(`${root}${path}`, init)
    const text = await response.text()
    if (optional && response.status === 404) return { data: null, response, text, missing: true }
    const data = parseJson(text)
    if (!response.ok) {
      const error: HttpError = new Error(redact(`gitlab ${method} ${path.split('?')[0]} failed (${response.status}): ${String((data as { message?: unknown } | null)?.message ?? text).slice(0, 300)}`))
      error.status = response.status
      throw error
    }
    return { data, response, text }
  }
  async function api(method: string, path: string, body?: Record<string, unknown>): Promise<GitlabPayload | null> {
    return (await request(method, path, body)).data
  }
  /** The next page GitLab's `x-next-page` header reports, or 0 at the end. */
  function nextPageOf(response: RequestResult['response']): number {
    const header = response?.headers?.get?.('x-next-page')
    const nextPage = header === undefined || header === null || header === '' ? 0 : Number(header)
    return Number.isFinite(nextPage) ? nextPage : 0
  }
  async function listAll<T = GitlabPayload>(path: string): Promise<T[]> {
    const items: T[] = []
    const separator = path.includes('?') ? '&' : '?'
    for (let page = 1; page <= 100; page += 1) {
      const { data, response } = await request('GET', `${path}${separator}per_page=100&page=${page}`)
      if (!Array.isArray(data)) throw new Error(`gitlab ${path.split('?')[0]} returned a non-list response`)
      items.push(...data as T[])
      const nextPage = nextPageOf(response)
      if (!nextPage) return items
      page = nextPage - 1
    }
    throw new Error(`gitlab ${path.split('?')[0]} exceeded 100 pages; cursor not advanced`)
  }
  /**
   * Notes newer than `since`, newest first. GitLab has no `since` filter on
   * notes, so pages stop at the first note older than the cursor window.
   */
  async function notesSince(path: string, since?: string): Promise<GitlabNote[]> {
    const items: GitlabNote[] = []
    const separator = path.includes('?') ? '&' : '?'
    for (let page = 1; page <= 100; page += 1) {
      const { data, response } = await request('GET', `${path}${separator}sort=desc&order_by=created_at&per_page=100&page=${page}`)
      if (!Array.isArray(data)) throw new Error(`gitlab ${path.split('?')[0]} returned a non-list response`)
      let reachedOld = false
      for (const note of data as GitlabNote[]) {
        const created = iso(note.created_at)
        if (since && created && created < since) reachedOld = true
        else items.push(note)
      }
      if (reachedOld) return items
      const nextPage = nextPageOf(response)
      if (!nextPage) return items
      page = nextPage - 1
    }
    throw new Error(`gitlab ${path.split('?')[0]} exceeded 100 pages; cursor not advanced`)
  }
  const project = (repo: string): string => encodeURIComponent(String(repo ?? ''))
  // Trust of an Issue creator is the project role the member endpoint
  // reports: Developer (30) and above can write to the repository, which is
  // the same bar as GitHub's MEMBER/COLLABORATOR. An unknown or failed lookup
  // is never trusted.
  const memberTrust = new Map<string, boolean>()
  async function isTrustedMember(repo: string, userId: unknown): Promise<boolean> {
    const key = `${repo}:${userId}`
    const cached = memberTrust.get(key)
    if (cached !== undefined) return cached
    let trusted = false
    try {
      const { data } = await request('GET', `/projects/${project(repo)}/members/all/${encodeURIComponent(String(userId))}`, undefined, { optional: true })
      trusted = Number(data?.access_level) >= 30
    } catch {
      trusted = false
    }
    memberTrust.set(key, trusted)
    return trusted
  }
  async function withIssueTrust(repo: string, issues: GitlabPayload[]): Promise<SnapshotFields[]> {
    const byIid = new Map<number | undefined, boolean | undefined>()
    for (const issue of issues) {
      const id = issue.author?.id
      byIid.set(issue.iid, id === undefined || id === null ? undefined : await isTrustedMember(repo, id))
    }
    return issues.map(issue => gitlabIssueSnapshot(issue, byIid.get(issue.iid)))
  }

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

    async updateIssue(repo, number, { title, body, labels } = {}) {
      const data = await api('PUT', `/projects/${project(repo)}/issues/${number}`, {
        ...(title !== undefined ? { title } : {}),
        ...(body !== undefined ? { description: body } : {}),
        ...(labels !== undefined ? { labels: labels.join(',') } : {}),
      })
      return { number: data?.iid ?? number, title: data?.title ?? '', url: data?.web_url }
    },

    async searchIssues(repo, query) {
      const q = String(query ?? '').replace(/^in:title\s+/i, '')
      const list = await api('GET', `/projects/${project(repo)}/issues?state=all&per_page=50&search=${encodeURIComponent(q)}`)
      return (Array.isArray(list) ? list : []).map(i => ({
        number: i.iid, title: i.title, url: i.web_url,
        state: String(i.state).toUpperCase(),
        ...(i.description !== undefined ? { body: i.description } : {}),
      }))
    },

    async getIssue(repo, number) {
      const i = await api('GET', `/projects/${project(repo)}/issues/${number}`)
      if (!i) return null
      return {
        number: i.iid, title: i.title, url: i.web_url,
        state: String(i.state).toUpperCase(),
        body: i.description, updatedAt: iso(i.updated_at),
      }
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
      return (Array.isArray(list) ? list : [])
        .filter(p => p.source_branch === branch)
        .map(p => ({
          number: p.iid, url: p.web_url,
          state: p.state === 'opened' ? 'open' : p.state,
          headRefName: p.source_branch, headRefOid: p.sha, merged: Boolean(p.merged_at),
        }))
    },

    async viewPr(repo, number) {
      // include_diverged_commits_count reports how many commits the source
      // branch is behind the target branch; without it the MR is never
      // recognized as out of date (GitLab has no `behind` merge_status).
      let p: GitlabPayload | null
      try {
        p = await api('GET', `/projects/${project(repo)}/merge_requests/${number}?include_diverged_commits_count=true`)
      } catch {
        p = await api('GET', `/projects/${project(repo)}/merge_requests/${number}`)
      }
      if (!p) return null
      // diff_refs.base_sha is the merge-base, not the target branch head; the
      // branch head is what moves when the base branch makes the MR conflict.
      let baseRefOid = ''
      if (p.target_branch) {
        try {
          const branch = await api('GET', `/projects/${project(repo)}/repository/branches/${encodeURIComponent(p.target_branch)}`)
          baseRefOid = branch?.commit?.id ?? ''
        } catch { baseRefOid = p.diff_refs?.base_sha ?? '' }
      }
      const diverged = p.diverged_commits_count
      return {
        number: p.iid, title: p.title, url: p.web_url, state: p.state,
        merged: Boolean(p.merged_at), headRefName: p.source_branch, headRefOid: p.sha,
        baseRefName: p.target_branch, baseRefOid,
        behindBase: diverged !== undefined && diverged !== null && Number.isFinite(Number(diverged))
          ? Number(diverged) > 0
          : null,
        body: p.description, updatedAt: p.updated_at,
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

    // ---- release support: files, tags, releases and merge commits --------
    async getFile(repo, path, ref) {
      const { text, missing } = await request('GET',
        `/projects/${project(repo)}/repository/files/${encodeURIComponent(path)}/raw?ref=${encodeURIComponent(ref)}`,
        undefined, { optional: true })
      return missing ? null : text
    },

    async listTags(repo) {
      const tags = await listAll(`/projects/${project(repo)}/repository/tags`)
      return tags.map(tag => ({ name: tag.name, sha: tag.commit?.id ?? '' }))
    },

    async createTag(repo, { name, sha }) {
      const data = await api('POST', `/projects/${project(repo)}/repository/tags`, {
        tag_name: name, ref: sha,
      })
      return { name: data?.name ?? name, sha: data?.commit?.id ?? sha }
    },

    async createRelease(repo, { tag, title, notes }) {
      const data = await api('POST', `/projects/${project(repo)}/releases`, {
        name: title || tag, tag_name: tag, description: notes || '',
      })
      return { tag, url: data?._links?.self ?? data?.url ?? null }
    },

    async findRelease(repo, tag) {
      const { data } = await request('GET', `/projects/${project(repo)}/releases/${encodeURIComponent(tag)}`, undefined, { optional: true })
      if (!data) return null
      return { url: data._links?.self ?? data.url ?? null, name: data.name, body: data.description }
    },

    async commitCiState(repo, sha) {
      try {
        const list = await listAll(`/projects/${project(repo)}/pipelines?sha=${encodeURIComponent(sha)}&per_page=1&order_by=id&sort=desc`)
        const pipeline = (list ?? [])[0]
        if (pipeline === undefined) return 'none'
        // A pipeline status of `success` can cover a pipeline whose jobs were
        // all skipped or manual: the release rule reads the jobs themselves
        // and requires at least one explicit successful job.
        const jobs = await listAll<PipelineJob>(`/projects/${project(repo)}/pipelines/${pipeline.id}/jobs`)
        return gitlabReleaseJobsState(jobs)
      } catch {
        return 'unknown'
      }
    },

    async getMergeCommit(repo, number) {
      const mr = await api('GET', `/projects/${project(repo)}/merge_requests/${number}`)
      // Never fall back to the MR head sha: that is the source branch, not
      // the commit that landed on the base branch.
      return mr?.merge_commit_sha ?? mr?.squash_commit_sha ?? null
    },

    /**
     * Merge an MR. A 405/406/409 is GitLab refusing (conflicts, a draft, a
     * running pipeline), which the caller must see as `merged: false`; every
     * other failure throws. GitLab answers a successful merge with the updated
     * MR whose `state` is `merged` — a 2xx without that state is unreadable and
     * throws rather than claiming a merge.
     */
    async mergePr(repo, number, { method = 'merge' } = {}) {
      if (!MERGE_METHODS.has(method)) throw new Error(`gitlab: unsupported merge method ${JSON.stringify(method)}`)
      let data: GitlabPayload | null
      try {
        data = await api('PUT', `/projects/${project(repo)}/merge_requests/${number}/merge`, {
          squash: method === 'squash', should_remove_source_branch: false,
        })
      } catch (error) {
        const status = (error as HttpError).status
        if (status !== undefined && NOT_MERGEABLE.has(status)) {
          return { merged: false, message: String((error as Error).message) }
        }
        throw error
      }
      if (data?.state !== 'merged') {
        throw new Error(redact(`gitlab merge of !${number} returned state ${JSON.stringify(data?.state ?? null)}; not treating it as merged`))
      }
      const sha = data.merge_commit_sha ?? data.squash_commit_sha
      return { merged: true, ...(sha ? { sha } : {}), ...(data.message ? { message: data.message } : {}) }
    },

    async pollOpenObjects(repo): Promise<PollOpenObjectsResult> {
      const p = project(repo)
      const issues = await listAll(`/projects/${p}/issues?state=opened&order_by=updated_at&sort=asc`)
      const mrs = await listAll(`/projects/${p}/merge_requests?state=opened&order_by=updated_at&sort=asc`)
      return { objects: [...await withIssueTrust(repo, issues), ...mrs.map(gitlabMrSnapshot)] }
    },

    async pollChanges(repo, { since, tracked = {} } = {}): Promise<PollChangesResult> {
      const p = project(repo)
      const issues = await listAll(`/projects/${p}/issues?state=all&updated_after=${encodeURIComponent(String(since))}&order_by=updated_at&sort=asc`)
      const mrs = await listAll(`/projects/${p}/merge_requests?state=all&updated_after=${encodeURIComponent(String(since))}&order_by=updated_at&sort=asc`)
      const objects: SnapshotFields[] = [...await withIssueTrust(repo, issues), ...mrs.map(gitlabMrSnapshot)]
      const targets = new Map<string, SnapshotFields>()
      for (const object of objects) targets.set(`${object.objectType}:${object.number}`, object)
      for (const trackedObject of tracked.objects ?? []) {
        const key = `${trackedObject.objectType}:${trackedObject.number}`
        if (!targets.has(key)) targets.set(key, trackedObject)
      }
      const comments: PolledComment[] = []
      for (const target of targets.values()) {
        const base = target.objectType === 'issue'
          ? `/projects/${p}/issues/${target.number}/notes`
          : `/projects/${p}/merge_requests/${target.number}/notes`
        const notes = await notesSince(base, since)
        for (const note of notes) {
          if (note.system) continue
          comments.push({
            objectType: target.objectType, number: target.number,
            id: note.id, body: note.body ?? '', actor: note.author?.username ?? note.author?.name ?? '',
            version: iso(note.updated_at ?? note.created_at),
            review: note.type === 'DiffNote',
          })
        }
      }
      const approvals: PolledApproval[] = []
      const checks: PolledCheck[] = []
      for (const pr of tracked.prs ?? []) {
        if (!pr.internal) continue
        // A merged/closed PR is terminal: its reviews, checks and statuses can
        // no longer reopen it, so do not spend API calls on it.
        if (isTerminalPr(pr)) continue
        const data = await api('GET', `/projects/${p}/merge_requests/${pr.number}/approvals`)
        approvals.push({
          number: pr.number,
          approvedBy: (data?.approved_by ?? []).map((entry: unknown) => {
            const user = entry as { user?: { username?: string }; username?: string } | null
            return user?.user?.username ?? user?.username
          }).filter(Boolean) as string[],
        })
        if (!pr.headSha) continue
        const pipelines = await listAll(`/projects/${p}/pipelines?sha=${encodeURIComponent(pr.headSha)}&updated_after=${encodeURIComponent(String(since))}&order_by=updated_at&sort=asc`)
        for (const pipeline of pipelines) {
          const conclusion = gitlabConclusion(pipeline.status)
          if (!conclusion) continue
          checks.push({
            number: pr.number, headSha: pipeline.sha ?? pr.headSha,
            checkId: String(pipeline.id), checkName: 'pipeline', conclusion,
            version: iso(pipeline.updated_at ?? pipeline.created_at),
          })
        }
      }
      return { objects, comments, reviews: [], checks, approvals }
    },
  }
}

function iso(value: string | undefined): string {
  if (!value) return ''
  const time = new Date(value)
  return Number.isNaN(time.getTime()) ? String(value) : time.toISOString()
}

const labelNames = (list: unknown): string[] => (Array.isArray(list) ? list : [])
  .map((label: unknown) => {
    if (typeof label === 'string') return label
    const entry = label as { title?: string; name?: string } | null
    return entry?.title ?? entry?.name
  })
  .filter((label: string | undefined): label is string => Boolean(label))

function gitlabIssueSnapshot(issue: GitlabPayload, trusted: boolean | undefined): SnapshotFields {
  return {
    objectType: 'issue', number: issue.iid,
    title: issue.title ?? '', body: issue.description ?? '',
    state: issue.state === 'opened' ? 'open' : issue.state === 'closed' ? 'closed' : String(issue.state ?? ''),
    labels: labelNames(issue.labels),
    actor: issue.author?.username ?? issue.author?.name ?? '',
    ...(typeof trusted === 'boolean' ? { trusted } : {}),
    createdAt: iso(issue.created_at), updatedAt: iso(issue.updated_at),
    closedAt: iso(issue.closed_at),
  }
}

function gitlabMrSnapshot(mr: GitlabPayload): SnapshotFields {
  return {
    objectType: 'pr', number: mr.iid,
    title: mr.title ?? '', body: mr.description ?? '',
    state: mr.state === 'opened' ? 'open' : 'closed',
    labels: labelNames(mr.labels),
    actor: mr.author?.username ?? mr.author?.name ?? '',
    createdAt: iso(mr.created_at), updatedAt: iso(mr.updated_at),
    closedAt: iso(mr.closed_at), mergedAt: iso(mr.merged_at),
    merged: Boolean(mr.merged_at),
    mergedBy: mr.merge_user?.username ?? mr.merged_by?.username ?? '',
    headSha: mr.sha ?? mr.diff_refs?.head_sha ?? '',
    headRef: mr.source_branch ?? '', baseRef: mr.target_branch ?? '',
  }
}

/** Terminal pipeline status → the normalized conclusion vocabulary. */
function gitlabConclusion(status: unknown): string | null {
  switch (String(status ?? '').toLowerCase()) {
    case 'success': return 'success'
    case 'failed': return 'failure'
    case 'canceled':
    case 'cancelled': return 'cancelled'
    case 'skipped': return 'skipped'
    default: return null
  }
}
