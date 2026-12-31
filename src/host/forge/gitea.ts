// Gitea ForgePort over the Gitea REST API (v1). The token is resolved at call
// time from a credential ref; it never reaches the model or the ticket store.
import { redact } from '../util/redact.ts'
import { isTerminalPr } from './poll-events.ts'
import { giteaCiState, giteaReleaseCiState } from './readiness.ts'
import { createProxyFetch } from '../util/proxy.ts'
import type { CombinedStatus } from './readiness.ts'
import type { FetchLike, ProxyRequestInit } from '../util/proxy.ts'
import type { ForgeIssue, ForgeOptions, ForgePort, PollChangesResult, PollOpenObjectsResult } from './index.ts'
import type {
  PolledCheck, PolledComment, PolledReview, PolledObjectType, SnapshotFields,
} from './poll-events.ts'
import type { PlatformNumber } from '../util/number-id.ts'

/** One Gitea API object, as far as these methods read it. */
interface GiteaPayload {
  number?: number
  id?: number
  title?: string
  body?: string
  html_url?: string
  url?: string
  state?: string
  login?: string
  labels?: unknown
  user?: { login?: string } | string | null
  merged_by?: { login?: string } | string | null
  created_at?: string
  updated_at?: string
  closed_at?: string
  merged_at?: string
  merged?: boolean
  merge_commit_sha?: string | null
  merge_base?: string
  mergeable?: boolean
  draft?: boolean
  head?: { ref?: string; sha?: string }
  base?: { ref?: string; sha?: string }
  pull_request?: unknown
  permission?: string
  message?: string
  name?: string
  tag_name?: string
  commit?: { sha?: string; id?: string }
  content?: string
  encoding?: string
  sha?: string
  context?: string
  /** A comment's parent: the API only reports it as an Issue URL. */
  issue_url?: string
}

/** One review of a Gitea PR. */
interface GiteaReview {
  id?: number
  state?: string
  body?: string
  submitted_at?: string
  updated_at?: string
  user?: { login?: string } | string | null
}

/** One commit status entry Gitea reports for a commit. */
interface GiteaStatus {
  id?: number
  sha?: string
  state?: string
  context?: string
  created_at?: string
  updated_at?: string
}

/** The tagged error the request helper throws, carrying the HTTP status. */
interface HttpError extends Error {
  status?: number
}

const parseJson = (text: string): GiteaPayload | null => {
  try {
    const data = JSON.parse(text) as unknown
    return data && typeof data === 'object' ? data as GiteaPayload : null
  } catch { return null }
}

// The port's merge methods are the subset of Gitea's `Do` values the plugin
// offers; anything else is a programming error, never a guess.
const MERGE_METHODS: ReadonlySet<string> = new Set(['merge', 'squash', 'rebase'])
// Gitea answers 405 (not mergeable — this includes the window while it is still
// computing `mergeable` asynchronously), 406, 409 and 423 with a refusal rather
// than a server fault.
const NOT_MERGEABLE: ReadonlySet<number> = new Set([405, 406, 409, 423])

function issueToItem(data: GiteaPayload): ForgeIssue {
  return {
    number: data.number, title: data.title, url: data.html_url ?? data.url,
    state: data.state, body: data.body, updatedAt: iso(data.updated_at),
  }
}

export function createGiteaForge({ baseUrl, token, fetchImpl = fetch, proxy }: ForgeOptions): ForgePort {
  const root = String(baseUrl ?? '').replace(/\/+$/, '')
  const requestFetch: FetchLike = createProxyFetch(proxy, fetchImpl)
  const auth = async (): Promise<string> => (token ? `token ${await token()}` : '')
  async function api(
    method: string,
    path: string,
    body?: Record<string, unknown>,
    { optional = false }: { optional?: boolean } = {},
  ): Promise<GiteaPayload | null> {
    if (!root) throw new Error('gitea: apiUrl is not configured')
    const headers: Record<string, string> = { accept: 'application/json' }
    const value = await auth()
    if (value) headers.authorization = value
    if (body !== undefined) headers['content-type'] = 'application/json'
    const init: ProxyRequestInit = {
      method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }
    const response = await requestFetch(`${root}${path}`, init)
    const text = await response.text()
    if (optional && response.status === 404) return null
    const data = parseJson(text)
    if (!response.ok) {
      const error: HttpError = new Error(redact(`gitea ${method} ${path.split('?')[0]} failed (${response.status}): ${String((data as { message?: unknown } | null)?.message ?? text).slice(0, 300)}`))
      error.status = response.status
      throw error
    }
    return data
  }
  async function listAll<T = GiteaPayload>(path: string): Promise<T[]> {
    const items: T[] = []
    const separator = path.includes('?') ? '&' : '?'
    for (let page = 1; page <= 100; page += 1) {
      const data = await api('GET', `${path}${separator}limit=50&page=${page}`)
      if (!Array.isArray(data)) throw new Error(`gitea ${path.split('?')[0]} returned a non-list response`)
      items.push(...data as T[])
      if ((data as unknown[]).length < 50) return items
    }
    throw new Error(`gitea ${path.split('?')[0]} exceeded 100 pages; cursor not advanced`)
  }
  const encoded = (value: unknown): string => encodeURIComponent(String(value ?? ''))
  const loginOf = (user: { login?: string } | string | null | undefined): string =>
    (typeof user === 'string' ? user : user?.login ?? '')

  // A creator is trusted when it is the repository owner or a collaborator
  // with write permission. Any lookup failure is an external creator: an
  // unknown permission never grants direct development.
  const authorTrust = new Map<string, boolean>()
  async function isTrustedCreator(repo: string, login: string): Promise<boolean> {
    if (!login) return false
    if (login === String(repo).split('/')[0]) return true
    const key = `${repo}:${login}`
    const cached = authorTrust.get(key)
    if (cached !== undefined) return cached
    let trusted = false
    try {
      const headers: Record<string, string> = { accept: 'application/json' }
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
  async function withIssueTrust(repo: string, issues: GiteaPayload[]): Promise<Array<SnapshotFields | undefined>> {
    const out: Array<SnapshotFields | undefined> = []
    for (const issue of issues) {
      out.push(issue.pull_request
        ? undefined
        : giteaIssueSnapshot(issue, await isTrustedCreator(repo, loginOfObject(issue.user))))
    }
    return out
  }

  async function objectOf(repo: string, number: PlatformNumber | undefined, byNumber: Map<PlatformNumber | undefined, SnapshotFields>): Promise<SnapshotFields> {
    const known = byNumber.get(number)
    if (known) return known
    const issue = await api('GET', `/repos/${repo}/issues/${number}`)
    const snapshot = issue?.pull_request
      ? giteaPrSnapshot((await api('GET', `/repos/${repo}/pulls/${number}`)) ?? {})
      : giteaIssueSnapshot(issue ?? {}, await isTrustedCreator(repo, loginOfObject(issue?.user)))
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
      let data: GiteaPayload | null = null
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
        } catch {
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
      return (Array.isArray(list) ? list : [])
        .filter(i => !q || String(i.title ?? '').toLowerCase().includes(q.toLowerCase()))
        .map(issueToItem)
    },

    async getIssue(repo, number) {
      const data = await api('GET', `/repos/${repo}/issues/${number}`)
      return data ? issueToItem(data) : null
    },

    async createPr(repo, { head, base, title, body }) {
      const data = await api('POST', `/repos/${repo}/pulls`, { head, base, title, body })
      if (!data?.number) throw new Error('gitea PR create returned no number')
      return { number: data.number, url: data.html_url ?? data.url, headSha: data.head?.sha }
    },

    async findPrForBranch(repo, branch) {
      // Gitea's list endpoint does not reliably filter by `head`, so filter here.
      const list = await api('GET', `/repos/${repo}/pulls?state=all&limit=50`)
      return (Array.isArray(list) ? list : [])
        .filter(p => !branch || p.head?.ref === branch)
        .map(p => ({
          number: p.number, url: p.html_url ?? p.url, state: p.state,
          headRefName: p.head?.ref, headRefOid: p.head?.sha, merged: p.merged,
        }))
    },

    async viewPr(repo, number) {
      const p = await api('GET', `/repos/${repo}/pulls/${number}`)
      if (!p) return null
      // Gitea has no CI status webhook: read the combined status of the head
      // commit explicitly. A failed read stays unknown, never "passed".
      let combined: CombinedStatus | null = null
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
      } catch {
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
        const status = (error as HttpError).status
        if (status !== undefined && NOT_MERGEABLE.has(status)) {
          return { merged: false, message: String((error as Error).message) }
        }
        throw error
      }
      const after = await api('GET', `/repos/${repo}/pulls/${number}`)
      if (after?.merged !== true) {
        throw new Error(redact(`gitea merge of #${number} was accepted but reads back as merged=${JSON.stringify(after?.merged ?? null)}`))
      }
      return { merged: true, ...(after.merge_commit_sha ? { sha: after.merge_commit_sha } : {}) }
    },

    async pollOpenObjects(repo): Promise<PollOpenObjectsResult> {
      const issues = await listAll(`/repos/${repo}/issues?state=open`)
      const objects: SnapshotFields[] = []
      const snapshots = await withIssueTrust(repo, issues)
      for (let i = 0; i < issues.length; i += 1) {
        const issue = issues[i]
        const snapshot = issue.pull_request
          ? giteaPrSnapshot((await api('GET', `/repos/${repo}/pulls/${issue.number}`)) ?? {})
          : snapshots[i]
        if (snapshot) objects.push(snapshot)
      }
      return { objects }
    },

    async pollChanges(repo, { since, tracked = {} } = {}): Promise<PollChangesResult> {
      const objects: SnapshotFields[] = []
      const byNumber = new Map<PlatformNumber | undefined, SnapshotFields>()
      const issues = await listAll(`/repos/${repo}/issues?state=all&since=${encoded(since)}`)
      const trustedByNumber = new Map<PlatformNumber | undefined, boolean>()
      for (const issue of issues) {
        if (!issue.pull_request) {
          trustedByNumber.set(issue.number, await isTrustedCreator(repo, loginOfObject(issue.user)))
        }
      }
      for (const issue of issues) {
        const snapshot = issue.pull_request
          ? giteaPrSnapshot((await api('GET', `/repos/${repo}/pulls/${issue.number}`)) ?? {})
          : giteaIssueSnapshot(issue, trustedByNumber.get(issue.number))
        byNumber.set(issue.number, snapshot)
        objects.push(snapshot)
      }
      for (const trackedObject of tracked.objects ?? []) {
        if (trackedObject.objectType === 'pr') await objectOf(repo, trackedObject.number, byNumber)
      }
      const comments: PolledComment[] = []
      const listedComments = await listAll(`/repos/${repo}/issues/comments?since=${encoded(since)}`)
      for (const comment of listedComments) {
        const number = Number(String(comment.issue_url ?? '').split('/').pop())
        if (!number) continue
        const snapshot = await objectOf(repo, number, byNumber)
        if (!objects.some(object => object.objectType === snapshot.objectType && object.number === number)) {
          objects.push(snapshot)
        }
        comments.push({
          objectType: snapshot.objectType as PolledObjectType, number,
          id: comment.id, body: comment.body ?? '',
          actor: loginOf(comment.user as { login?: string } | string | null),
          version: iso(comment.updated_at ?? comment.created_at),
        })
      }
      const reviews: PolledReview[] = []
      const checks: PolledCheck[] = []
      for (const pr of tracked.prs ?? []) {
        if (!pr.internal) continue
        // A merged/closed PR is terminal: its reviews, checks and statuses can
        // no longer reopen it, so do not spend API calls on it.
        if (isTerminalPr(pr)) continue
        const list = await listAll<GiteaReview>(`/repos/${repo}/pulls/${pr.number}/reviews`)
        for (const review of list) {
          const submitted = iso(review.submitted_at)
          if (since && submitted && submitted < since) continue
          const state = giteaReviewState(review.state)
          if (!state) continue
          reviews.push({
            number: pr.number, reviewId: review.id, reviewState: state,
            body: review.body ?? '',
            actor: loginOf(review.user),
            version: submitted || iso(review.updated_at),
          })
          const reviewComments = await listAll(`/repos/${repo}/pulls/${pr.number}/reviews/${review.id}/comments`)
          for (const comment of reviewComments) {
            // A review comment without `created_at` is dated by its update, so
            // the overlap window still filters it.
            const created = iso(comment.created_at ?? comment.updated_at)
            if (since && created && created < since) continue
            comments.push({
              objectType: 'pr', number: pr.number, review: true,
              id: comment.id, body: comment.body ?? '',
              actor: loginOf(comment.user as { login?: string } | string | null),
              version: iso(comment.updated_at ?? comment.created_at),
            })
          }
        }
        const headSha = pr.headSha
        if (!headSha) continue
        const statuses = await listAll<GiteaStatus>(`/repos/${repo}/commits/${encoded(headSha)}/statuses`)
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

function iso(value: string | undefined): string {
  if (!value) return ''
  const time = new Date(value)
  return Number.isNaN(time.getTime()) ? String(value) : time.toISOString()
}

const labelNames = (list: unknown): string[] => (Array.isArray(list) ? list : [])
  .map((label: unknown) => {
    if (typeof label === 'string') return label
    const entry = label as { name?: string; title?: string } | null
    return entry?.name ?? entry?.title
  })
  .filter((label: string | undefined): label is string => Boolean(label))

function giteaIssueSnapshot(issue: GiteaPayload, trusted: boolean | undefined): SnapshotFields {
  return {
    objectType: 'issue', number: issue.number,
    title: issue.title ?? '', body: issue.body ?? '',
    state: issue.state === 'closed' ? 'closed' : 'open',
    labels: labelNames(issue.labels),
    actor: loginOfObject(issue.user),
    ...(typeof trusted === 'boolean' ? { trusted } : {}),
    createdAt: iso(issue.created_at), updatedAt: iso(issue.updated_at),
    closedAt: iso(issue.closed_at),
  }
}

function giteaPrSnapshot(pr: GiteaPayload): SnapshotFields {
  return {
    objectType: 'pr', number: pr.number,
    title: pr.title ?? '', body: pr.body ?? '',
    state: pr.state === 'closed' ? 'closed' : 'open',
    labels: labelNames(pr.labels),
    actor: loginOfObject(pr.user),
    createdAt: iso(pr.created_at), updatedAt: iso(pr.updated_at),
    closedAt: iso(pr.closed_at), mergedAt: iso(pr.merged_at),
    merged: pr.merged === true,
    mergedBy: loginOf(pr.merged_by),
    headSha: pr.head?.sha ?? '', headRef: pr.head?.ref ?? '', baseRef: pr.base?.ref ?? '',
  }
}

function loginOf(user: { login?: string } | string | null | undefined): string {
  return typeof user === 'string' ? user : user?.login ?? ''
}

/**
 * The login of an Issue or PR author. Gitea always sends an object there, and
 * only an object's `login` counts: the bare-string form is a comment/ review
 * payload shape, and reading it as an author would widen the trust decision
 * that gates external Issues.
 */
function loginOfObject(user: { login?: string } | string | null | undefined): string {
  return typeof user === 'string' ? '' : user?.login ?? ''
}

function giteaReviewState(state: unknown): string | null {
  switch (String(state ?? '').toUpperCase()) {
    case 'APPROVED': return 'approved'
    case 'REQUEST_CHANGES': return 'changes_requested'
    case 'COMMENT': return 'commented'
    case 'DISMISSED': return 'dismissed'
    default: return null
  }
}

function giteaConclusion(state: unknown): string | null {
  switch (String(state ?? '').toLowerCase()) {
    case 'success': return 'success'
    case 'failure': return 'failure'
    case 'error': return 'error'
    case 'warning': return 'neutral'
    default: return null
  }
}
