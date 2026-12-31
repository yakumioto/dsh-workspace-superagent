// GitHub ForgePort over the `gh` CLI. The CLI owns authentication (its stored
// login, never the model's context); every method returns plain data or throws
// with a redacted message.
import { redact } from '../util/redact.ts'
import { isTerminalPr } from './poll-events.ts'
import { githubCiState, githubReleaseCommitCiState, githubHasConflicts } from './readiness.ts'
import { withProxyRun } from '../util/proxy.ts'
import type { ProxyRunOptions } from '../util/proxy.ts'
import type { CommandResult } from '../util/command.ts'
import type { PlatformNumber } from '../util/number-id.ts'
import type { ForgeIssue, ForgeLabel, ForgePort, GhForgeOptions, PollChangesResult, PollOpenObjectsResult } from './index.ts'
import type { PolledCheck, PolledComment, PolledReview, SnapshotFields } from './poll-events.ts'

/** One `gh api` / `gh … --json` reply, as far as these methods read it. */
interface GhPayload {
  // ---- one Issue or pull request -----------------------------------------
  id?: number | string
  number?: number
  title?: string
  body?: string | null
  url?: string
  html_url?: string
  state?: string
  state_reason?: string | null
  labels?: unknown
  user?: { login?: string } | null
  author_association?: string
  created_at?: string
  updated_at?: string
  closed_at?: string | null
  merged_at?: string | null
  merged?: boolean
  merged_by?: { login?: string } | null
  merge_commit_sha?: string | null
  pull_request?: unknown
  head?: { sha?: string; ref?: string } | null
  base?: { ref?: string; sha?: string } | null

  // ---- what `gh issue view` / `gh pr view` report for the same facts -----
  // The CLI prints these in camelCase, the REST replies above in snake_case;
  // an adapter may be handed either shape, so both are declared.
  mergedAt?: string | null
  isDraft?: boolean | null
  mergeable?: string | null
  statusCheckRollup?: readonly unknown[] | null
  headRefName?: string
  headRefOid?: string
  baseRefName?: string
  baseRefOid?: string
  closedAt?: string | null
  updatedAt?: string

  // ---- a tag, a release, a merge answer, a label -------------------------
  /** A tag entry: the name and the commit it points at. */
  name?: string
  commit?: { sha?: string } | null
  sha?: string
  merged_commit_sha?: string
  message?: string
  tag_name?: string

  // ---- a list envelope and the `compare/{a}...{b}` reply -----------------
  total_count?: number
  check_runs?: readonly unknown[]
  statuses?: readonly unknown[]
  behind_by?: number
  base_commit?: { sha?: string } | null

  /** A bare author login, where a reply reports one instead of a `user`. */
  login?: string
}

/** One entry of an `issues/{n}/comments` reply. */
interface GhCommentPayload {
  id?: number
  body?: string
  user?: { login?: string } | null
  updated_at?: string
  created_at?: string
  issue_url?: string
  pull_request_url?: string
}

/** One entry of a `pulls/{n}/reviews` reply. */
interface GhReviewPayload {
  id?: number
  state?: string
  body?: string
  user?: { login?: string } | null
  submitted_at?: string
  updated_at?: string
}

/** One entry of a commit's `check-runs` reply. */
interface GhCheckRunPayload {
  id?: number
  name?: string
  status?: string
  conclusion?: string | null
  head_sha?: string
  completed_at?: string
  updated_at?: string
}

/** One entry of a commit's combined `status` reply. */
interface GhStatusPayload {
  id?: number
  context?: string
  state?: string
  updated_at?: string
}

const parseJson = (text: string): GhPayload | null => {
  try { return JSON.parse(text) as GhPayload } catch { return null }
}

const parseJsonList = (text: string): GhPayload[] | null => {
  try {
    const data = JSON.parse(text) as unknown
    return Array.isArray(data) ? data as GhPayload[] : null
  } catch { return null }
}

// The port's merge methods are exactly GitHub's `merge_method` values; anything
// else is a programming error, never a request to guess a method.
const MERGE_METHODS: ReadonlySet<string> = new Set(['merge', 'squash', 'rebase'])
// GitHub refuses a merge with 405/406 when the PR is not mergeable (conflicts,
// a draft, failing required checks, already merged) and with 409 when the head
// branch moved during the request. `gh` reports the status only in its error
// text, so the refusal is recognised there.
const NOT_MERGEABLE = /HTTP (?:405|406|409)\b/

function labelsOf(list: unknown): string[] {
  return (Array.isArray(list) ? list : []).map(l => (typeof l === 'string' ? l : l?.name)).filter(Boolean)
}

// GitHub's own statement of the author's relationship to the repository.
// `MEMBER` is a member of the owning organization and `COLLABORATOR` has
// write access, so both count as trusted creators alongside the owner; every
// other association (contributor, first-time contributor, none) is external.
const TRUSTED_ASSOCIATIONS: ReadonlySet<string> = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])

function issueSnapshot(issue: GhPayload): SnapshotFields {
  return {
    objectType: issue.pull_request ? 'pr' : 'issue',
    number: issue.number,
    title: issue.title ?? '',
    body: issue.body ?? '',
    state: issue.state === 'closed' ? 'closed' : 'open',
    stateReason: issue.state_reason ?? '',
    labels: labelsOf(issue.labels),
    actor: issue.user?.login ?? '',
    ...(issue.author_association ? { trusted: TRUSTED_ASSOCIATIONS.has(String(issue.author_association).toUpperCase()) } : {}),
    createdAt: issue.created_at ?? '',
    updatedAt: issue.updated_at ?? '',
    closedAt: issue.closed_at ?? '',
  }
}

function prSnapshot(pr: GhPayload): SnapshotFields {
  return {
    objectType: 'pr',
    number: pr.number,
    title: pr.title ?? '',
    body: pr.body ?? '',
    state: pr.merged || pr.state === 'closed' ? 'closed' : 'open',
    labels: labelsOf(pr.labels),
    actor: pr.user?.login ?? '',
    createdAt: pr.created_at ?? '',
    updatedAt: pr.updated_at ?? '',
    closedAt: pr.closed_at ?? '',
    mergedAt: pr.merged_at ?? '',
    merged: pr.merged === true || Boolean(pr.merged_at),
    mergedBy: pr.merged_by?.login ?? '',
    headSha: pr.head?.sha ?? '',
    headRef: pr.head?.ref ?? '',
    baseRef: pr.base?.ref ?? '',
  }
}

export function createGithubForge(run: (argv: readonly string[], options?: ProxyRunOptions) => Promise<CommandResult>, { command = 'gh', proxy }: GhForgeOptions = {}): ForgePort {
  const runWithProxy = withProxyRun(run, proxy)
  async function gh(args: readonly string[], options: ProxyRunOptions = {}): Promise<string> {
    const result = await runWithProxy([command, ...args], options)
    if (result.code !== 0) {
      throw new Error(redact(`gh ${args[0]} failed (${result.code}): ${(result.stderr || result.stdout || '').trim().slice(0, 400)}`))
    }
    return result.stdout
  }

  /** Like gh, but a 404/not-found is `null` instead of an error. */
  async function ghOptional(args: readonly string[]): Promise<string | null> {
    const result = await runWithProxy([command, ...args])
    if (result.code === 0) return result.stdout
    const message = `${result.stderr || ''} ${result.stdout || ''}`.trim()
    if (/HTTP 404|release not found/i.test(message)) return null
    throw new Error(redact(`gh ${args[0]} failed (${result.code}): ${message.slice(0, 400)}`))
  }

  const query = (params: Record<string, unknown>): string => Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
    .join('&')

  // Paginated list endpoint. Page drift while paging is tolerated by the
  // poller's overlap window and stable event ids; a hard page cap keeps a
  // misbehaving endpoint from looping forever (the poll then fails and keeps
  // its old cursor).
  async function listAll(path: string, params: Record<string, unknown>): Promise<GhPayload[]> {
    const items: GhPayload[] = []
    for (let page = 1; page <= 100; page += 1) {
      const search = query({ ...params, per_page: 100, page })
      const data = parseJsonList(await gh(['api', `${path}?${search}`]))
      if (!Array.isArray(data)) throw new Error(`gh api ${path} returned a non-list response`)
      items.push(...data)
      if (data.length < 100) return items
    }
    throw new Error(`gh api ${path} exceeded 100 pages; cursor not advanced`)
  }

  async function single(path: string): Promise<GhPayload | null> {
    return parseJson(await gh(['api', path]))
  }

  /**
   * Compare the PR head with its base branch. GitHub's mergeStateStatus=BEHIND
   * only appears under a strict branch-protection ruleset, and baseRefOid is
   * the PR's recorded base, not the branch tip, so compare explicitly to
   * learn whether the head is behind the branch and what the base head is.
   * Returns `{ behind: boolean|null, baseSha: string|null }`; a failed read is
   * unknown, never behind.
   */
  async function compareWithBase(repo: string, { baseRefName, headRefOid }: { baseRefName?: string; headRefOid?: string } = {}): Promise<{ behind: boolean | null; baseSha: string | null }> {
    if (!baseRefName || !headRefOid) return { behind: null, baseSha: null }
    try {
      const compare = parseJson(await gh(['api', `repos/${repo}/compare/${encodeURIComponent(baseRefName)}...${headRefOid}`]))
      const behindBy = compare?.behind_by
      const behind = compare && typeof behindBy === 'number' && Number.isFinite(behindBy) ? behindBy > 0 : null
      const baseCommit = compare?.base_commit
      const baseSha = baseCommit && typeof baseCommit === 'object' ? (baseCommit as { sha?: string }).sha ?? null : null
      return { behind, baseSha }
    } catch { return { behind: null, baseSha: null } }
  }

  async function snapshotOfIssue(repo: string, issue: GhPayload): Promise<SnapshotFields> {
    // The issues list carries PRs only as issue summaries; the PR detail has
    // the head SHA, refs and merged facts the sync/merge events need.
    return issue.pull_request ? prSnapshot((await single(`repos/${repo}/pulls/${issue.number}`)) ?? {}) : issueSnapshot(issue)
  }

  return {
    async whoami() {
      const data = parseJson(await gh(['api', 'user']))
      return data?.login ?? null
    },

    async createIssue(repo, { title, body, labels = [] }) {
      const args = ['api', `repos/${repo}/issues`, '-X', 'POST', '-f', `title=${title}`, '-f', `body=${body}`]
      for (const label of labels) args.push('-f', `labels[]=${label}`)
      const data = parseJson(await gh(args))
      if (!data?.number) throw new Error('GitHub issue create returned no number')
      return { number: data.number, url: data.html_url ?? data.url }
    },

    async updateIssue(repo, number, { title, body, labels } = {}) {
      let data: GhPayload | null = null
      if (title !== undefined || body !== undefined) {
        const args = ['api', `repos/${repo}/issues/${number}`, '-X', 'PATCH']
        if (title !== undefined) args.push('-f', `title=${title}`)
        if (body !== undefined) args.push('-f', `body=${body}`)
        data = parseJson(await gh(args))
      }
      if (labels !== undefined) {
        if (labels.length === 0) {
          await gh(['api', `repos/${repo}/issues/${number}/labels`, '-X', 'DELETE'])
        } else {
          const fields = labels.flatMap(label => ['-f', `labels[]=${label}`])
          const replace = () => gh(['api', `repos/${repo}/issues/${number}/labels`, '-X', 'PUT', ...fields])
          try {
            await replace()
          } catch {
            // GitHub does not create a missing label on the replace call: create
            // it first, then retry once (same rule as addLabel).
            for (const label of labels) await gh(['label', 'create', label, '--repo', repo, '--force'])
            await replace()
          }
        }
      }
      if (!data) {
        const out = await gh(['issue', 'view', String(number), '--repo', repo, '--json', 'number,title,url,state,body,labels,updatedAt,closedAt'])
        const issue = parseJson(out)
        return { number: issue?.number ?? number, title: issue?.title ?? '', url: issue?.url }
      }
      return { number: data.number ?? number, title: data.title ?? '', url: data.html_url ?? data.url }
    },

    async searchIssues(repo, query) {
      const out = await gh(['issue', 'list', '--repo', repo, '--state', 'all', '--search', query, '--json', 'number,title,url,state,body', '--limit', '20'])
      return tokenizeIssues(parseJsonList(out) ?? [])
    },

    async getIssue(repo, number) {
      const out = await gh(['issue', 'view', String(number), '--repo', repo, '--json', 'number,title,url,state,body,labels,updatedAt,closedAt'])
      const issue = parseJson(out)
      return issue === null ? null : tokenizeIssue(issue)
    },

    async createPr(repo, { head, base, title, body }) {
      const data = parseJson(await gh(['api', `repos/${repo}/pulls`, '-X', 'POST', '-f', `head=${head}`, '-f', `base=${base}`, '-f', `title=${title}`, '-f', `body=${body}`]))
      if (!data?.number) throw new Error('GitHub PR create returned no number')
      return { number: data.number, url: data.html_url ?? data.url, headSha: data.head?.sha }
    },

    async findPrForBranch(repo, branch) {
      const out = await gh(['pr', 'list', '--repo', repo, '--head', branch, '--state', 'all', '--json', 'number,url,state,headRefName,headRefOid', '--limit', '5'])
      return (parseJsonList(out) ?? []).map(pr => ({
        number: pr.number,
        url: pr.url,
        state: pr.state,
        headRefName: typeof pr.headRefName === 'string' ? pr.headRefName : undefined,
        headRefOid: typeof pr.headRefOid === 'string' ? pr.headRefOid : undefined,
      }))
    },

    async viewPr(repo, number) {
      // `gh pr view --json` has no `merged` field (it rejects the unknown
      // field); merged state comes from `state`/`mergedAt`.
      const out = await gh(['pr', 'view', String(number), '--repo', repo, '--json', 'number,title,url,state,mergedAt,isDraft,mergeable,statusCheckRollup,headRefName,headRefOid,baseRefName,baseRefOid,body,updatedAt'])
      const p = parseJson(out)
      if (!p) return p
      const { behind: behindBase, baseSha } = await compareWithBase(repo, {
        baseRefName: typeof p.baseRefName === 'string' ? p.baseRefName : undefined,
        headRefOid: typeof p.headRefOid === 'string' ? p.headRefOid : undefined,
      })
      const baseRefOid = baseSha ?? (typeof p.baseRefOid === 'string' ? p.baseRefOid : '')
      // The payload is spread first so every field `gh` was asked for survives
      // as the platform reported it; the keys below then add the normalized
      // readings on top.
      return {
        ...p,
        merged: String(p.state ?? '').toUpperCase() === 'MERGED' || Boolean(p.mergedAt),
        draft: p.isDraft === true,
        hasConflicts: githubHasConflicts(p.mergeable),
        ciState: githubCiState(p.statusCheckRollup),
        headRefName: typeof p.headRefName === 'string' ? p.headRefName : undefined,
        headRefOid: typeof p.headRefOid === 'string' ? p.headRefOid : undefined,
        baseRefName: typeof p.baseRefName === 'string' ? p.baseRefName : undefined,
        baseRefOid,
        updatedAt: typeof p.updatedAt === 'string' ? p.updatedAt : undefined,
        behindBase,
      }
    },

    async comment(repo, number, body) {
      const data = parseJson(await gh(['api', `repos/${repo}/issues/${number}/comments`, '-X', 'POST', '-f', `body=${body}`]))
      return { id: data?.id, url: data?.html_url }
    },

    async addLabel(repo, number, label) {
      try {
        const data = parseJson(await gh(['api', `repos/${repo}/issues/${number}/labels`, '-X', 'POST', '-f', `labels[]=${label}`]))
        return data
      } catch {
        // GitHub does not create a missing label on the labelling call: create
        // it first, then retry once.
        await gh(['label', 'create', label, '--repo', repo, '--force'])
        return parseJson(await gh(['api', `repos/${repo}/issues/${number}/labels`, '-X', 'POST', '-f', `labels[]=${label}`]))
      }
    },

    // ---- release support: files, tags, releases and branch heads ---------
    async getFile(repo, path, ref) {
      const text = await ghOptional(['api', `repos/${repo}/contents/${path}?${query({ ref })}`, '-H', 'Accept: application/vnd.github.raw'])
      return text ?? null
    },


    async listTags(repo) {
      const list = await listAll(`repos/${repo}/tags`, {})
      return list.map(tag => ({ name: tag.name, sha: commitShaOf(tag.commit) ?? '' }))
    },

    async createTag(repo, { name, sha }) {
      await gh(['api', `repos/${repo}/git/refs`, '-X', 'POST', '-f', `ref=refs/tags/${name}`, '-f', `sha=${sha}`])
      return { name, sha }
    },

    async createRelease(repo, { tag, title, notes }) {
      const args = ['release', 'create', tag, '--repo', repo]
      args.push('--title', title || tag, '--notes', notes || '')
      const out = await gh(args)
      const url = out.trim().split('\n').filter(Boolean).pop() ?? null
      return { tag, url }
    },

    async findRelease(repo, tag) {
      const out = await ghOptional(['release', 'view', tag, '--repo', repo, '--json', 'url,name,body'])
      const data = parseJson(out ?? '')
      return data?.url ? { url: typeof data.url === 'string' ? data.url : null, name: typeof data.name === 'string' ? data.name : undefined, body: typeof data.body === 'string' ? data.body : undefined } : null
    },

    /**
     * CI state of one commit: check-runs plus the combined commit status. A
     * failed read is `unknown`, never "passed".
     */
    async commitCiState(repo, sha) {
      // Both endpoints are required and must be read completely: a page cap
      // leaves the state unknown rather than guessing from a partial list.
      const readAll = async (path: string, key: 'check_runs' | 'statuses'): Promise<unknown[] | null> => {
        const items: unknown[] = []
        for (let page = 1; page <= 10; page += 1) {
          const data = parseJson(await gh(['api', `${path}?${query({ per_page: 100, page })}`]))
          const list = data?.[key]
          if (!data || !Array.isArray(list)) return null
          items.push(...list)
          const total = Number(data.total_count)
          if (Number.isFinite(total) && items.length >= total) return items
          if (list.length < 100) {
            // A short page that does not account for the reported total is an
            // incomplete read, never a truncated success.
            return Number.isFinite(total) && items.length < total ? null : items
          }
        }
        return null
      }
      let checkRuns: unknown[] | null = null
      let statuses: unknown[] | null = null
      try {
        checkRuns = await readAll(`repos/${repo}/commits/${sha}/check-runs`, 'check_runs')
      } catch { checkRuns = null }
      try {
        statuses = await readAll(`repos/${repo}/commits/${sha}/status`, 'statuses')
      } catch { statuses = null }
      return githubReleaseCommitCiState(checkRuns as GhCheckRunPayload[] | null, statuses === null ? null : { statuses })
    },

    async getMergeCommit(repo, number) {
      const data = parseJson(await gh(['api', `repos/${repo}/pulls/${number}`]))
      return data?.merge_commit_sha ?? null
    },

    /**
     * Merge a PR. GitHub answers 405/406/409 when it refuses (conflicts, a
     * draft, failing required checks, or a head branch that moved during the
     * request), which is a decision the caller must see as `merged: false`;
     * every other failure throws. A reply that cannot be read as success also
     * throws: an unreadable answer is never "merged".
     */
    async mergePr(repo, number, { method = 'merge' } = {}) {
      if (!MERGE_METHODS.has(method)) throw new Error(`github: unsupported merge method ${JSON.stringify(method)}`)
      let raw: string
      try {
        raw = await gh(['api', `repos/${repo}/pulls/${number}/merge`, '-X', 'PUT', '-f', `merge_method=${method}`])
      } catch (error) {
        if (NOT_MERGEABLE.test(messageOf(error))) return { merged: false, message: messageOf(error) }
        throw error
      }
      const data = parseJson(raw)
      const message = typeof data?.message === 'string' && data.message ? { message: data.message } : {}
      if (data?.merged === true) {
        return { merged: true, ...(typeof data.sha === 'string' && data.sha ? { sha: data.sha } : {}), ...message }
      }
      if (data?.merged === false) return { merged: false, message: typeof data.message === 'string' && data.message ? data.message : 'GitHub refused the merge' }
      throw new Error(redact(`gh api repos/${repo}/pulls/${number}/merge returned an unreadable response`))
    },

    /**
     * Baseline: every currently open Issue and PR, as snapshots. No event is
     * emitted for these; they only let a later label/state change be diffed.
     */
    async pollOpenObjects(repo): Promise<PollOpenObjectsResult> {
      const list = await listAll(`repos/${repo}/issues`, { state: 'open', sort: 'updated', direction: 'asc' })
      const objects: SnapshotFields[] = []
      for (const issue of list) objects.push(await snapshotOfIssue(repo, issue))
      return { objects }
    },

    /**
     * Changes since `since`: Issue/PR snapshots, comments, reviews of tracked
     * internal PRs, and CI results for their head commits.
     */
    async pollChanges(repo, { since, tracked = {} } = {}): Promise<PollChangesResult> {
      const objects: SnapshotFields[] = []
      const byNumber = new Map<PlatformNumber | undefined, SnapshotFields>()
      const issues = await listAll(`repos/${repo}/issues`, { state: 'all', since, sort: 'updated', direction: 'asc' })
      for (const issue of issues) {
        const snapshot = await snapshotOfIssue(repo, issue)
        objects.push(snapshot)
        byNumber.set(snapshot.number, snapshot)
      }
      const objectOf = async (number: PlatformNumber | undefined): Promise<SnapshotFields> => {
        const known = byNumber.get(number)
        if (known) return known
        const issue = (await single(`repos/${repo}/issues/${number}`)) ?? {}
        const snapshot = issue.pull_request ? prSnapshot((await single(`repos/${repo}/pulls/${number}`)) ?? {}) : issueSnapshot(issue)
        byNumber.set(number, snapshot)
        objects.push(snapshot)
        return snapshot
      }
      const comments: PolledComment[] = []
      const issueComments = await listAll(`repos/${repo}/issues/comments`, { since, sort: 'updated', direction: 'asc' })
      for (const comment of issueComments as GhCommentPayload[]) {
        const number = Number(String(comment.issue_url ?? '').split('/').pop())
        if (!number) continue
        const snapshot = await objectOf(number)
        comments.push({
          objectType: snapshot.objectType, number,
          id: comment.id, body: comment.body ?? '', actor: comment.user?.login ?? '',
          version: comment.updated_at ?? comment.created_at ?? '',
        })
      }
      const reviewComments = await listAll(`repos/${repo}/pulls/comments`, { since, sort: 'updated', direction: 'asc' })
      for (const comment of reviewComments as GhCommentPayload[]) {
        const number = Number(String(comment.pull_request_url ?? '').split('/').pop())
        if (!number) continue
        await objectOf(number)
        comments.push({
          objectType: 'pr', number, review: true,
          id: comment.id, body: comment.body ?? '', actor: comment.user?.login ?? '',
          version: comment.updated_at ?? comment.created_at ?? '',
        })
      }
      const reviews: PolledReview[] = []
      const checks: PolledCheck[] = []
      for (const pr of tracked.prs ?? []) {
        if (!pr.internal) continue
        // A merged/closed PR is terminal: its reviews, checks and statuses can
        // no longer reopen it, so do not spend API calls on it.
        if (isTerminalPr(pr)) continue
        const list = await listAll(`repos/${repo}/pulls/${pr.number}/reviews`, {})
        for (const review of list as GhReviewPayload[]) {
          const submitted = review.submitted_at ?? ''
          if (submitted && since && submitted < since) continue
          reviews.push({
            number: pr.number, reviewId: review.id,
            reviewState: String(review.state ?? '').toLowerCase(),
            body: review.body ?? '', actor: review.user?.login ?? '',
            version: submitted || review.updated_at || '',
          })
        }
        const headSha = pr.headSha
        if (!headSha) continue
        const runs = parseJson(await gh(['api', `repos/${repo}/commits/${headSha}/check-runs?${query({ filter: 'latest', per_page: 100 })}`]))
        const runList = Array.isArray(runs?.check_runs) ? runs.check_runs as GhCheckRunPayload[] : []
        for (const run of runList) {
          if (run.status !== 'completed') continue
          const version = run.completed_at ?? run.updated_at ?? ''
          if (since && version && version < since) continue
          checks.push({
            number: pr.number, headSha: run.head_sha ?? headSha,
            checkId: String(run.id), checkName: run.name ?? '', conclusion: run.conclusion ?? '',
            version,
          })
        }
        const combined = parseJson(await gh(['api', `repos/${repo}/commits/${headSha}/status?${query({ per_page: 100 })}`]))
        const statusList = Array.isArray(combined?.statuses) ? combined.statuses as GhStatusPayload[] : []
        for (const status of statusList) {
          const version = status.updated_at ?? ''
          if (since && version && version < since) continue
          checks.push({
            number: pr.number, headSha,
            checkId: String(status.id ?? `${status.context}:${version}`),
            checkName: status.context ?? '', conclusion: status.state ?? '', version,
          })
        }
      }
      return { objects, comments, reviews, checks }
    },
  }
}

/**
 * One Issue as the plugin's callers read it. The number, title, address and
 * state are defaulted so a thin payload still yields a usable record; the rest
 * is what the payload reported, kept as it arrived (`--json` objects for
 * `labels`, `null` for an unclosed `closedAt`) because callers compare those
 * values against the platform's own statements.
 */
function tokenizeIssue(issue: GhPayload): ForgeIssue {
  return {
    number: issue.number,
    title: issue.title,
    url: issue.url,
    state: issue.state,
    ...(issue.body !== undefined ? { body: issue.body } : {}),
    ...(Array.isArray(issue.labels) ? { labels: issue.labels as readonly ForgeLabel[] } : {}),
    ...(typeof issue.updatedAt === 'string' ? { updatedAt: issue.updatedAt } : {}),
    ...(issue.closedAt !== undefined ? { closedAt: issue.closedAt === null ? null : String(issue.closedAt) } : {}),
  }
}

function tokenizeIssues(issues: readonly GhPayload[]): ForgeIssue[] {
  return issues.map(tokenizeIssue)
}

/**
 * The commit one tag points at. GitHub's `tags` list reports `{ sha }` as a
 * hex string, so a non-string there is not a commit id and reads as unknown.
 * (The untyped original passed such a value through and the caller turned a
 * missing one into `''`; a numeric sha is unreachable from this API, and every
 * consumer treats the value as an opaque commit id.)
 */
function commitShaOf(commit: GhPayload['commit']): string | undefined {
  return typeof commit?.sha === 'string' ? commit.sha : undefined
}

function messageOf(error: unknown): string {
  return String((error as { message?: unknown } | null)?.message ?? error)
}
