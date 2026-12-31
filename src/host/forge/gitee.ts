// Gitee ForgePort over the Gitee Open API v5. Gitee numbers PRs with integers
// but Issues with case-sensitive alphanumeric ids (e.g. `IL67YF`), so every
// Issue identifier travels as an opaque string; `number` is only numeric for
// PRs. The token is resolved at call time from a credential ref; it never
// reaches the model or the ticket store.
import { redact } from '../util/redact.ts'
import { isTerminalPr } from './poll-events.ts'
import { giteeCiState, giteeReleaseCiState } from './readiness.ts'
import { createProxyFetch } from '../util/proxy.ts'
import { canonicalNumber } from '../util/number-id.ts'
import type { CiState } from './readiness.ts'
import type { FetchLike, ProxyRequestInit } from '../util/proxy.ts'
import type { PlatformNumber } from '../util/number-id.ts'
import type { ForgeIssue, ForgeOptions, ForgePort, PollChangesResult, PollOpenObjectsResult } from './index.ts'
import type {
  PolledApproval, PolledCheck, PolledComment, PolledObjectType, SnapshotFields,
} from './poll-events.ts'

/** One Gitee API object, as far as these methods read it. */
interface GiteePayload {
  number?: PlatformNumber
  id?: number
  title?: string
  body?: string
  html_url?: string
  url?: string
  state?: string
  labels?: unknown
  user?: { login?: string } | null
  created_at?: string
  updated_at?: string
  closed_at?: string
  merged_at?: string
  mergeable?: boolean
  draft?: boolean
  head?: { ref?: string; sha?: string }
  base?: { ref?: string; sha?: string }
  merge_base_commit?: { sha?: string }
  base_commit?: { sha?: string }
  merged_by?: { login?: string } | null
  permission?: string
  permissions?: { admin?: boolean; push?: boolean }
  message?: string
  messages?: unknown
  name?: string
  tag_name?: string
  target_commitish?: string
  commit?: { sha?: string; id?: string; message?: string } | string
  content?: string
  encoding?: string
  type?: string
  api_reviewers?: unknown[]
  total_count?: unknown
  check_runs?: unknown
  /** The authenticated account's login, and Gitee's `pull_request` marker that
   *  turns an entry of the issues list into a PR. */
  login?: string
  pull_request?: unknown
}

/** One Gitee comment, as the comment feeds return it. */
interface GiteeComment {
  id?: number
  body?: string
  user?: { login?: string } | null
  created_at?: string
  updated_at?: string
  comment_type?: string
  target?: { pull_request?: { number?: PlatformNumber }; issue?: { number?: PlatformNumber } }
}

/** One Gitee check-run entry. */
interface GiteeCheckRun {
  id?: number
  name?: string
  status?: string
  conclusion?: string
  head_sha?: string
  completed_at?: string
  updated_at?: string
}

/** One Gitee branch commit entry, as `getMergeCommit` inspects it. */
interface GiteeCommit {
  sha?: string
  commit?: { message?: string } | string
  message?: string
  parents?: Array<{ sha?: string } | string>
}

/** The tagged error the api helper throws, carrying the HTTP status. */
interface HttpError extends Error {
  status?: number
}

/** The options the api helper accepts. */
interface GiteeRequest {
  query?: Record<string, unknown>
  form?: Record<string, unknown>
  json?: unknown
  optional?: boolean
}

const parseJson = (text: string): GiteePayload | null => {
  try {
    const data = JSON.parse(text) as unknown
    return data && typeof data === 'object' ? data as GiteePayload : null
  } catch { return null }
}

// The port's merge methods are exactly Gitee's `merge_method` values; anything
// else is a programming error, never a request to guess a method.
const MERGE_METHODS: ReadonlySet<string> = new Set(['merge', 'squash', 'rebase'])
// Gitee refuses a merge with 405/406/409 when the PR is not mergeable
// (conflicts, a closed PR, or one that was already merged).
const NOT_MERGEABLE: ReadonlySet<number> = new Set([405, 406, 409])

// Gitee Issues use opaque ids; a purely numeric id still normalizes to a
// number so it compares equal to the other platforms' Issue numbers. Anything
// canonicalization does not claim is passed through unchanged, exactly as the
// untyped original did — an empty string is one such value, and it is both
// storable and readable as a snapshot key, so it is not this function's job to
// drop it. (A raw `null` from an unvalidated reply reaches here too and also
// passes through; the snapshot diff is what refuses to store it.)
const issueId = (value: PlatformNumber | undefined): PlatformNumber | undefined => canonicalNumber(value) ?? value

export function createGiteeForge({ baseUrl, token, fetchImpl = fetch, proxy }: ForgeOptions): ForgePort {
  const root = String(baseUrl ?? '').replace(/\/+$/, '')
  const requestFetch: FetchLike = createProxyFetch(proxy, fetchImpl)
  const encoded = (value: unknown): string => encodeURIComponent(String(value ?? ''))
  const repoPath = (repo: string): string => String(repo ?? '').split('/').map(encoded).join('/')
  const ownerOf = (repo: string): string => String(repo ?? '').split('/')[0] ?? ''
  const repoNames = (repo: string): string[] => String(repo ?? '').split('/')
  const repoSegment = (repo: string): string => repoNames(repo)[1] ?? ''

  async function api(method: string, path: string, { query, form, json, optional = false }: GiteeRequest = {}): Promise<GiteePayload | null> {
    if (!root) throw new Error('gitee: apiUrl is not configured')
    const headers: Record<string, string> = { accept: 'application/json' }
    const value = token ? await token() : undefined
    if (value) headers.authorization = `Bearer ${value}`
    let url = `${root}${path}`
    const search = new URLSearchParams()
    for (const [key, item] of Object.entries(query ?? {})) {
      if (item !== undefined && item !== null && item !== '') search.set(key, String(item))
    }
    const searchText = search.toString()
    if (searchText) url += `?${searchText}`
    let body: string | undefined
    if (json !== undefined) {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(json)
    } else if (form !== undefined) {
      headers['content-type'] = 'application/x-www-form-urlencoded'
      const fields = new URLSearchParams()
      for (const [key, item] of Object.entries(form)) {
        if (item !== undefined && item !== null) fields.set(key, String(item))
      }
      body = fields.toString()
    }
    const init: ProxyRequestInit = { method, headers, ...(body === undefined ? {} : { body }) }
    const response = await requestFetch(url, init)
    const text = await response.text()
    if (response.status === 204) return null
    if (optional && response.status === 404) return null
    const data = parseJson(text)
    if (!response.ok) {
      const error: HttpError = new Error(redact(`gitee ${method} ${path.split('?')[0]} failed (${response.status}): ${String((data as { message?: unknown; messages?: unknown } | null)?.message ?? (data as { messages?: unknown } | null)?.messages ?? text).slice(0, 300)}`))
      error.status = response.status
      throw error
    }
    return data
  }
  async function listAll<T = GiteePayload>(path: string, query: Record<string, unknown> = {}): Promise<T[]> {
    const items: T[] = []
    for (let page = 1; page <= 100; page += 1) {
      const data = await api('GET', path, { query: { ...query, per_page: 100, page } })
      if (!Array.isArray(data)) throw new Error(`gitee ${path.split('?')[0]} returned a non-list response`)
      items.push(...data as T[])
      if ((data as unknown[]).length < 100) return items
    }
    throw new Error(`gitee ${path.split('?')[0]} exceeded 100 pages; cursor not advanced`)
  }

  // Creator trust: the repository owner and collaborators with write access
  // may start work directly; an unknown or failed lookup is an external
  // creator (it goes through triage and approval).
  const authorTrust = new Map<string, boolean>()
  async function isTrustedCreator(repo: string, login: string): Promise<boolean> {
    if (!login) return false
    if (login === ownerOf(repo)) return true
    const key = `${repo}:${login}`
    const cached = authorTrust.get(key)
    if (cached !== undefined) return cached
    let trusted = false
    try {
      const body = await api('GET', `/repos/${repoPath(repo)}/collaborators/${encoded(login)}/permission`, { optional: true })
      const permission = String(body?.permission ?? '').toLowerCase()
      trusted = ['admin', 'write', 'push'].includes(permission)
        || body?.permissions?.admin === true || body?.permissions?.push === true
    } catch {
      trusted = false
    }
    authorTrust.set(key, trusted)
    return trusted
  }
  // Gitee requires every label to exist before it can be attached: create the
  // missing ones, then retry the operation that attaches them once.
  async function withLabels<T>(repo: string, labels: readonly string[], attach: () => Promise<T>): Promise<T> {
    try {
      return await attach()
    } catch {
      for (const label of labels) {
        try { await api('POST', `/repos/${repoPath(repo)}/labels`, { form: { name: label, color: '#6c757d' } }) } catch {}
      }
      return await attach()
    }
  }

  async function withIssueTrust(repo: string, issues: GiteePayload[]): Promise<SnapshotFields[]> {
    const out: SnapshotFields[] = []
    for (const issue of issues) {
      out.push(giteeIssueSnapshot(issue, await isTrustedCreator(repo, issue.user?.login ?? '')))
    }
    return out
  }

  async function objectOf(
    repo: string,
    objectType: PolledObjectType,
    number: PlatformNumber | undefined,
    byKey: Map<string, SnapshotFields>,
  ): Promise<SnapshotFields> {
    const key = `${objectType}:${String(number)}`
    const known = byKey.get(key)
    if (known) return known
    let snapshot: SnapshotFields
    if (objectType === 'pr') {
      snapshot = giteePrSnapshot((await api('GET', `/repos/${repoPath(repo)}/pulls/${encoded(number)}`)) ?? {})
    } else {
      const issue = (await api('GET', `/repos/${repoPath(repo)}/issues/${encoded(number)}`)) ?? {}
      snapshot = giteeIssueSnapshot(issue, await isTrustedCreator(repo, issue.user?.login ?? ''))
    }
    byKey.set(key, snapshot)
    return snapshot
  }

  return {
    async whoami() {
      const data = await api('GET', '/user')
      const login = data?.login
      return typeof login === 'string' ? login : null
    },

    async createIssue(repo, { title, body, labels = [] }) {
      const data = await api('POST', `/repos/${encoded(ownerOf(repo))}/issues`, {
        form: {
          repo: repoSegment(repo), title,
          ...(body !== undefined ? { body } : {}),
          ...(labels.length ? { labels: labels.join(',') } : {}),
        },
      })
      const number = issueId(data?.number)
      if (!number) throw new Error('gitee issue create returned no number')
      return { number, url: data?.html_url ?? data?.url }
    },

    async updateIssue(repo, number, { title, body, labels } = {}) {
      let data: GiteePayload | null = null
      if (title !== undefined || body !== undefined) {
        data = await api('PATCH', `/repos/${encoded(ownerOf(repo))}/issues/${encoded(number)}`, {
          form: {
            repo: repoSegment(repo),
            ...(title !== undefined ? { title } : {}),
            ...(body !== undefined ? { body } : {}),
          },
        })
      }
      if (labels !== undefined) {
        await withLabels(repo, labels, () =>
          api('PUT', `/repos/${repoPath(repo)}/issues/${encoded(number)}/labels`, { json: labels }))
      }
      if (!data) {
        data = await api('GET', `/repos/${repoPath(repo)}/issues/${encoded(number)}`)
      }
      return { number: issueId(data?.number) ?? number, title: data?.title ?? '', url: data?.html_url ?? data?.url }
    },

    async searchIssues(repo, query) {
      const q = String(query ?? '').replace(/^in:title\s+/i, '')
      const list = await api('GET', `/repos/${repoPath(repo)}/issues`, { query: { state: 'all', q, per_page: 50 } })
      const issues = Array.isArray(list) ? list as GiteePayload[] : []
      return issues
        .filter(issue => !q || String(issue.title ?? '').toLowerCase().includes(q.toLowerCase()))
        .map(issueToItem)
    },

    async getIssue(repo, number) {
      const data = await api('GET', `/repos/${repoPath(repo)}/issues/${encoded(number)}`)
      return data ? issueToItem(data) : null
    },

    async createPr(repo, { head, base, title, body }) {
      const data = await api('POST', `/repos/${repoPath(repo)}/pulls`, {
        form: { head, base, title, ...(body !== undefined ? { body } : {}) },
      })
      if (!data?.number) throw new Error('gitee PR create returned no number')
      return { number: data.number, url: data.html_url ?? data.url, headSha: data.head?.sha }
    },

    async findPrForBranch(repo, branch) {
      const list = await api('GET', `/repos/${repoPath(repo)}/pulls`, {
        query: { state: 'all', head: branch, per_page: 50 },
      })
      return (Array.isArray(list) ? list as GiteePayload[] : [])
        .filter(pr => !branch || pr.head?.ref === branch)
        .map(pr => ({
          number: pr.number, url: pr.html_url ?? pr.url, state: pr.state,
          headRefName: pr.head?.ref, headRefOid: pr.head?.sha,
          merged: pr.state === 'merged' || Boolean(pr.merged_at),
        }))
    },

    async viewPr(repo, number) {
      const p = await api('GET', `/repos/${repoPath(repo)}/pulls/${encoded(number)}`)
      if (!p) return null
      const headSha = p.head?.sha
      let checkRuns: GiteePayload | null = null
      if (headSha) {
        try {
          checkRuns = await api('GET', `/repos/${repoPath(repo)}/commits/${encoded(headSha)}/check-runs`, {
            query: { pull_request_id: p.number, filter: 'latest', per_page: 100 },
          })
        } catch { checkRuns = null }
      }
      // The base branch head is what moves when the base makes the PR behind.
      // Gitee's compare reports the base tip and the merge base; a branch tip
      // that is not the merge base means the PR head is behind it.
      let baseRefOid = p.base?.sha ?? ''
      let behindBase: boolean | null = null
      try {
        const compared = await api('GET', `/repos/${repoPath(repo)}/compare/${encoded(p.base?.ref)}...${encoded(headSha)}`)
        const baseCommit = compared?.base_commit?.sha ?? ''
        const mergeBase = compared?.merge_base_commit?.sha ?? ''
        if (baseCommit) baseRefOid = baseCommit
        behindBase = baseCommit && mergeBase ? baseCommit !== mergeBase : null
      } catch { behindBase = null }
      const ciState: CiState = checkRuns ? giteeCiState(checkRuns) : 'unknown'
      return {
        number: p.number, title: p.title, url: p.html_url ?? p.url,
        state: giteePrState(p), merged: p.state === 'merged' || Boolean(p.merged_at),
        draft: p.draft === true,
        hasConflicts: typeof p.mergeable === 'boolean' ? !p.mergeable : null,
        ciState,
        headRefName: p.head?.ref, headRefOid: headSha, baseRefName: p.base?.ref,
        baseRefOid, behindBase,
        body: p.body, updatedAt: p.updated_at,
      }
    },

    async comment(repo, number, body, { objectType = 'pr' } = {}) {
      const kind = objectType === 'issue' ? 'issues' : 'pulls'
      const data = await api('POST', `/repos/${repoPath(repo)}/${kind}/${encoded(number)}/comments`, { form: { body } })
      return { id: data?.id, url: data?.html_url ?? data?.url }
    },

    async addLabel(repo, number, label) {
      // POST adds labels; PUT would replace the issue's whole label set.
      return await withLabels(repo, [label], () =>
        api('POST', `/repos/${repoPath(repo)}/issues/${encoded(number)}/labels`, { json: [label] }))
    },

    // ---- release support: files, tags, releases and merge commits --------
    async getFile(repo, path, ref) {
      const filePath = String(path).split('/').map(encoded).join('/')
      const data = await api('GET', `/repos/${repoPath(repo)}/contents/${filePath}`, {
        query: { ref }, optional: true,
      })
      if (!data || Array.isArray(data) || typeof data.content !== 'string') return null
      if (data.type !== undefined && data.type !== 'file') return null
      return String(data.encoding ?? '').toLowerCase() === 'base64'
        ? Buffer.from(data.content, 'base64').toString('utf8')
        : data.content
    },

    async listTags(repo) {
      const tags = await listAll(`/repos/${repoPath(repo)}/tags`)
      return tags.map(tag => ({
        name: tag.name,
        sha: typeof tag.commit === 'string' ? tag.commit : tag.commit?.sha ?? tag.commit?.id ?? '',
      }))
    },

    async createTag(repo, { name, sha }) {
      const data = await api('POST', `/repos/${repoPath(repo)}/tags`, { form: { tag_name: name, refs: sha } })
      return {
        name: data?.name ?? name,
        sha: typeof data?.commit === 'string' ? data.commit : data?.commit?.sha ?? sha,
      }
    },

    async createRelease(repo, { tag, title, notes, sha }) {
      // Gitee requires `target_commitish`; the tagged commit keeps the
      // release on the commit the plugin verified the target version for.
      const data = await api('POST', `/repos/${repoPath(repo)}/releases`, {
        form: {
          tag_name: tag, name: title || tag, body: notes || '',
          target_commitish: sha || tag,
        },
      })
      return { tag, url: releaseUrl(data) }
    },

    async findRelease(repo, tag) {
      const data = await api('GET', `/repos/${repoPath(repo)}/releases/tags/${encoded(tag)}`, { optional: true })
      if (!data) return null
      return { url: releaseUrl(data), name: data.name, body: data.body }
    },

    async commitCiState(repo, sha) {
      try {
        const result = await api('GET', `/repos/${repoPath(repo)}/commits/${encoded(sha)}/check-runs`, {
          query: { filter: 'latest', per_page: 100 },
        })
        return giteeReleaseCiState(result)
      } catch {
        return 'unknown'
      }
    },

    /**
     * Gitee's pull response has no `merge_commit_sha` (verified on merged PRs:
     * the field is absent). The merge commit is found on the base branch
     * around `merged_at`: a web merge's message carries `!<number>` (first line
     * `!N ...` or `Merge pull request !N ...`) and a merge commit's parents
     * include the PR head; a squash merge's message starts with `!N`.
     */
    async getMergeCommit(repo, number) {
      const pr = await api('GET', `/repos/${repoPath(repo)}/pulls/${encoded(number)}`)
      if (!pr || !(pr.state === 'merged' || pr.merged_at)) return null
      const baseRef = pr.base?.ref
      if (!baseRef) return null
      const headSha = pr.head?.sha ?? ''
      const mergedAt = Date.parse(pr.merged_at ?? '')
      const window = 10 * 60 * 1000
      const query: Record<string, unknown> = { sha: baseRef, per_page: 100 }
      if (Number.isFinite(mergedAt)) {
        query.since = new Date(mergedAt - window).toISOString()
        query.until = new Date(mergedAt + window).toISOString()
      }
      const listed = await api('GET', `/repos/${repoPath(repo)}/commits`, { query })
      const commits = Array.isArray(listed) ? listed as GiteeCommit[] : []
      const found = findMergeCommit(commits, number, headSha)
      if (found) return found
      if (Number.isFinite(mergedAt)) {
        // The recorded merge time may be off the commit's committer time (a
        // re-merge or a clock skew): look at the branch tip history once.
        const recent = await api('GET', `/repos/${repoPath(repo)}/commits`, { query: { sha: baseRef, per_page: 100 } })
        return findMergeCommit(Array.isArray(recent) ? recent as GiteeCommit[] : [], number, headSha)
      }
      return null
    },

    /**
     * Merge a PR. Gitee refuses with 405/406/409 (not mergeable, already merged,
     * or closed) and that is reported as `merged: false`; every other failure
     * throws. The merge response's body is undocumented, so the result is
     * confirmed by re-reading the PR: a 2xx that does not read back as merged
     * throws instead of guessing.
     */
    async mergePr(repo, number, { method = 'merge' } = {}) {
      if (!MERGE_METHODS.has(method)) throw new Error(`gitee: unsupported merge method ${JSON.stringify(method)}`)
      try {
        await api('PUT', `/repos/${repoPath(repo)}/pulls/${encoded(number)}/merge`, {
          form: { merge_method: method, prune_source_branch: false },
        })
      } catch (error) {
        const status = (error as HttpError).status
        if (status !== undefined && NOT_MERGEABLE.has(status)) {
          return { merged: false, message: String((error as Error).message) }
        }
        throw error
      }
      const pr = await api('GET', `/repos/${repoPath(repo)}/pulls/${encoded(number)}`)
      if (!pr || !(pr.state === 'merged' || pr.merged_at)) {
        throw new Error(redact(`gitee merge of #${number} was accepted but reads back as state ${JSON.stringify(pr?.state ?? null)}`))
      }
      // Gitee's pull response has no merge_commit_sha; the merge commit is found
      // on the base branch, which merge()'s caller can do when it needs it.
      return { merged: true }
    },

    async pollOpenObjects(repo): Promise<PollOpenObjectsResult> {
      // Gitee has both `open` and `progressing` Issues; both are open for the
      // plugin (only `closed` and `rejected` are terminal).
      const issues = [
        ...(await listAll(`/repos/${repoPath(repo)}/issues`, { state: 'open' })),
        ...(await listAll(`/repos/${repoPath(repo)}/issues`, { state: 'progressing' })),
      ].filter(issue => !issue.pull_request)
      const pulls = await listAll(`/repos/${repoPath(repo)}/pulls`, { state: 'open' })
      return { objects: [...await withIssueTrust(repo, issues), ...pulls.map(giteePrSnapshot)] }
    },

    async pollChanges(repo, { since, tracked = {} } = {}): Promise<PollChangesResult> {
      const objects: SnapshotFields[] = []
      const byKey = new Map<string, SnapshotFields>()
      const issues = (await listAll(`/repos/${repoPath(repo)}/issues`, {
        state: 'all', since, sort: 'updated', direction: 'asc',
      })).filter(issue => !issue.pull_request)
      const issueSnapshots = await withIssueTrust(repo, issues)
      for (const snapshot of issueSnapshots) {
        objects.push(snapshot)
        byKey.set(`issue:${String(snapshot.number)}`, snapshot)
      }
      const pulls = await listAll(`/repos/${repoPath(repo)}/pulls`, {
        state: 'all', since, sort: 'updated', direction: 'asc',
      })
      for (const pull of pulls) {
        const snapshot = giteePrSnapshot(pull)
        objects.push(snapshot)
        byKey.set(`pr:${String(snapshot.number)}`, snapshot)
      }
      for (const trackedObject of tracked.objects ?? []) {
        const objectType: PolledObjectType = trackedObject.objectType === 'pr' ? 'pr' : 'issue'
        const key = `${objectType}:${String(trackedObject.number)}`
        if (!byKey.has(key)) {
          const snapshot = await objectOf(repo, objectType, trackedObject.number, byKey)
          objects.push(snapshot)
          byKey.set(key, snapshot)
        }
      }

      const comments: PolledComment[] = []
      const issueComments = await listAll<GiteeComment>(`/repos/${repoPath(repo)}/issues/comments`, {
        since, sort: 'updated', direction: 'asc',
      })
      for (const comment of issueComments) {
        const target = comment.target ?? {}
        // A PR comment's target carries the pull request; the issue field may
        // describe the PR's shadow issue, so prefer the PR number.
        const number = issueId(target.pull_request?.number ?? target.issue?.number)
        if (number === undefined) continue
        const objectType: PolledObjectType = target.pull_request ? 'pr' : 'issue'
        const snapshot = await objectOf(repo, objectType, number, byKey)
        if (!objects.includes(snapshot)) objects.push(snapshot)
        comments.push({
          objectType, number, id: comment.id, body: comment.body ?? '',
          actor: comment.user?.login ?? '',
          version: iso(comment.updated_at ?? comment.created_at),
        })
      }

      // Gitee has no repository-wide PR comment feed: read each tracked PR's
      // comments and keep the ones updated inside the cursor window.
      for (const pr of tracked.prs ?? []) {
        if (isTerminalPr(pr)) continue
        const pullComments = await listAll<GiteeComment>(`/repos/${repoPath(repo)}/pulls/${encoded(pr.number)}/comments`)
        for (const comment of pullComments) {
          const version = iso(comment.updated_at ?? comment.created_at)
          if (since && version && version < since) continue
          comments.push({
            objectType: 'pr', number: pr.number, review: comment.comment_type === 'diff_comment',
            id: comment.id, body: comment.body ?? '',
            actor: comment.user?.login ?? '',
            version,
          })
        }
      }

      const approvals: PolledApproval[] = []
      const checks: PolledCheck[] = []
      for (const pr of tracked.prs ?? []) {
        if (!pr.internal) continue
        if (isTerminalPr(pr)) continue
        const detail = await api('GET', `/repos/${repoPath(repo)}/pulls/${encoded(pr.number)}`)
        approvals.push({
          number: pr.number,
          approvedBy: (detail?.api_reviewers ?? [])
            .filter(reviewer => (reviewer as { accept?: boolean } | null)?.accept === true)
            .map(reviewer => (reviewer as { login?: string } | null)?.login)
            .filter((login): login is string => Boolean(login)),
        })
        if (!pr.headSha) continue
        let runs: GiteeCheckRun[] = []
        try {
          const result = await api('GET', `/repos/${repoPath(repo)}/commits/${encoded(pr.headSha)}/check-runs`, {
            query: { pull_request_id: pr.number, filter: 'latest', per_page: 100 },
          })
          runs = Array.isArray(result?.check_runs) ? result.check_runs as GiteeCheckRun[] : []
        } catch { runs = [] }
        for (const run of runs) {
          if (String(run.status ?? '').toLowerCase() && String(run.status).toLowerCase() !== 'completed') continue
          const conclusion = String(run.conclusion ?? '').toLowerCase()
          if (!conclusion) continue
          const version = iso(run.completed_at) || iso(run.updated_at)
          if (since && version && version < since) continue
          checks.push({
            number: pr.number, headSha: run.head_sha ?? pr.headSha,
            checkId: String(run.id), checkName: run.name ?? '', conclusion, version,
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

function labelNames(list: unknown): string[] {
  if (!Array.isArray(list)) return []
  return list
    .map((label: unknown) => {
      if (typeof label === 'string') return label
      const entry = label as { name?: string; title?: string } | null
      return entry?.name ?? entry?.title
    })
    .filter((label: string | undefined): label is string => Boolean(label))
}

function giteeIssueState(state: unknown): string {
  const value = String(state ?? '').toLowerCase()
  return value === 'closed' || value === 'rejected' ? 'closed' : 'open'
}

function giteePrState(pr: GiteePayload): string {
  if (pr.state === 'merged' || pr.merged_at) return 'merged'
  return pr.state === 'closed' ? 'closed' : 'open'
}

function issueToItem(issue: GiteePayload): ForgeIssue {
  return {
    number: issueId(issue.number),
    title: issue.title, url: issue.html_url ?? issue.url,
    state: giteeIssueState(issue.state), body: issue.body,
    updatedAt: iso(issue.updated_at),
  }
}

function giteeIssueSnapshot(issue: GiteePayload, trusted: boolean | undefined): SnapshotFields {
  return {
    objectType: 'issue', number: issueId(issue.number),
    title: issue.title ?? '', body: issue.body ?? '',
    state: giteeIssueState(issue.state),
    labels: labelNames(issue.labels),
    actor: issue.user?.login ?? '',
    ...(typeof trusted === 'boolean' ? { trusted } : {}),
    createdAt: iso(issue.created_at), updatedAt: iso(issue.updated_at),
    closedAt: iso(issue.closed_at),
  }
}

function giteePrSnapshot(pr: GiteePayload): SnapshotFields {
  return {
    objectType: 'pr', number: pr.number,
    title: pr.title ?? '', body: pr.body ?? '',
    // Snapshots use open/closed for every forge; merged is carried separately.
    state: giteePrState(pr) === 'open' ? 'open' : 'closed',
    labels: labelNames(pr.labels),
    actor: pr.user?.login ?? '',
    createdAt: iso(pr.created_at), updatedAt: iso(pr.updated_at),
    closedAt: iso(pr.closed_at), mergedAt: iso(pr.merged_at),
    merged: pr.state === 'merged' || Boolean(pr.merged_at),
    // Gitee's payload carries `merged_by`, but this adapter has never read it
    // and typing it is not allowed to change what a snapshot contains: merge
    // attribution for Gitee stays empty like every earlier version.
    mergedBy: '',
    headSha: pr.head?.sha ?? '', headRef: pr.head?.ref ?? '', baseRef: pr.base?.ref ?? '',
  }
}

function releaseUrl(data: GiteePayload | null): string | null {
  if (data?.html_url) return data.html_url
  if (data?.url && /^https?:\/\//.test(String(data.url))) return data.url
  return null
}

/** The merge commit of PR `number` among base-branch commits, or null. */
function findMergeCommit(commits: readonly GiteeCommit[], number: PlatformNumber, headSha: string): string | null {
  const id = String(number)
  const patterns = [
    new RegExp(`^!${id}(?:\\s|$)`),
    new RegExp(`(?:^|\\s)Merge pull request !${id}(?:\\s|$)`),
  ]
  const candidates: GiteeCommit[] = []
  for (const commit of commits) {
    // The commit list returns `commit` either as an object with `message` (as
    // the API returns in practice) or, per the published schema, a string.
    const message = String(
      typeof commit?.commit === 'string' ? commit.commit : commit?.commit?.message ?? commit?.message ?? '',
    )
    const matchesMessage = message.split('\n')
      .some(line => patterns.some(pattern => pattern.test(line)))
    const parents = Array.isArray(commit?.parents) ? commit.parents : []
    const parentsHead = Boolean(headSha) && parents.some(parent => shaOfParent(parent) === headSha)
    if (matchesMessage || (parentsHead && parents.length > 1)) candidates.push(commit)
  }
  if (candidates.length === 0) return null
  // A merge commit created by the web UI is the one whose parents include the
  // PR head; a squash merge has no such parent, so its message is the signal.
  const mergeWithHead = candidates.find(commit => {
    const parents = Array.isArray(commit?.parents) ? commit.parents : []
    return Boolean(headSha) && parents.some(parent => shaOfParent(parent) === headSha)
  })
  return (mergeWithHead ?? candidates[0])?.sha ?? null
}

function shaOfParent(parent: { sha?: string } | string): string | undefined {
  return typeof parent === 'string' ? parent : parent?.sha
}
