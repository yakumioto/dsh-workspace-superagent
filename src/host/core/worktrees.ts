// Plugin-managed git worktrees under `<project>/.worktrees/<slug>`. The plugin
// creates/removes trees itself (design §3, §6.1): never via the experimental
// worktree runtime, never creating a tree inside another tree.
import { stat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join, resolve as resolvePath } from 'node:path'
import { withProxyRun } from '../util/proxy.ts'
import { redact } from '../util/redact.ts'
import { errorText } from './session-host.ts'
import { isReleaseTaskInFlight } from '../release/release.ts'
import { isIssueNumber } from '../util/number-id.ts'
import { isTaskBranch } from './task.ts'
import type { Binding, Policy, Project, Ticket, Worktree } from './records.ts'
import type { RepoPort, Table } from './ports.ts'

/** One command invocation's outcome, as `createCommandRunner` reports it. */
export interface CommandOutput {
  code: number
  stdout: string
  stderr: string
}

/**
 * Run one command in a directory; `withProxyRun` adds the workspace proxy.
 * Spelled with the same parameter types as the util's `CommandRunner` so a real
 * runner is assignable here: `withProxyRun` hands back `readonly` argv and may
 * omit the options.
 */
export type CommandRunner = (argv: readonly string[], options?: { cwd?: string }) => Promise<CommandOutput>

/** The workspace proxy an admin normalization may add to the policy record. */
export interface WorkspaceProxy {
  url: string
  noProxy?: string
}

/**
 * The binding this module reads: the stored one plus the policy's `proxy`,
 * which `admin.ts` normalization writes and the schema does not name.
 */
export type WorktreeBinding = Omit<Binding, 'policy'> & {
  policy: Policy & { proxy?: WorkspaceProxy }
}

/** One commit in a range, with its full message. */
export interface CommitInfo {
  sha: string
  message: string
}

/** The result of a commit-range query; a failure says why, never a guess. */
export interface CommitRange {
  ok: boolean
  commits: CommitInfo[]
  error?: string
}

/** A range measured from the latest base tip, which the caller needs reported. */
export interface BaseCommitRange extends CommitRange {
  baseCommit: string | null
}

/** The result of one base-branch fetch: the commit a Run starts from. */
export interface BaseSyncResult {
  ok: boolean
  baseBranch: string
  commit: string | null
  source: 'origin' | 'local-head' | 'none'
  fetchedAt: string
  error?: string
}

/** The workspace HEAD and how it relates to the freshly fetched base branch. */
export interface WorkspaceHeadInfo {
  localHead: string | null
  relation: { ahead: number, behind: number } | null
}

/** A read-only base checkout for an IM-triggered Session. */
export interface BaseSnapshotResult extends WorkspaceHeadInfo {
  ok: boolean
  baseBranch: string
  commit: string | null
  path: string | null
  created: boolean
  error?: string
  sync: BaseSyncResult
}

/** What `createWorktreeManager` hands back for a branch or a review copy. */
export interface WorktreeHandle {
  worktreeId: string
  path: string
  branch: string | undefined
  baseCommit: string | undefined
  created: boolean
  baseSync?: BaseSyncResult
}

/** Whether a tree still exists, and its uncommitted state when it does. */
export interface WorktreeInspection {
  exists: boolean
  clean?: boolean
  head?: string | null
}

/** The verdict of one reclaim evaluation. */
export interface ReclaimVerdict {
  state: Worktree['state']
  reason: string
}

/**
 * A worktree record as this module writes it: the stored record plus the
 * `baseSync`/`baseSnapshot` fields the manager records on it. The schema names
 * only the stored shape, so these stay a manager-side view of the same row.
 */
export type WorktreeRecord = Worktree & {
  baseSync?: BaseSyncResult
  baseSnapshot?: boolean
}

/**
 * The storage this module reads. `RepoPort` covers it, except the worktree
 * rows, which this module also annotates with `baseSync`/`baseSnapshot` (see
 * `WorktreeRecord`), so its worktree side is declared with that view.
 */
export interface WorktreeStore extends Omit<
  RepoPort,
  'worktrees' | 'worktreeOf' | 'activeWorktreeOfBranch' | 'worktreesOfWorkspace'
> {
  worktrees: Table<WorktreeRecord>
  worktreeOf(key: string): WorktreeRecord | undefined
  activeWorktreeOfBranch(workspaceId: string, branch: string): WorktreeRecord | undefined
  worktreesOfWorkspace(workspaceId: string): WorktreeRecord[]
}

/** Everything `createWorktreeManager` accepts. */
export interface WorktreeManagerOptions {
  run: CommandRunner
  repo: WorktreeStore
  log?: (message: string) => void
  isPathInUse?: (path: string) => boolean
  reviewRefs?: (project: Project, number: string | number | undefined) => string[]
}

/** The worktree manager the service keeps. */
export interface WorktreeManager {
  ensure(
    binding: WorktreeBinding,
    ticket: Ticket | null,
    branch: string,
    baseCommit: string | null | undefined,
    options?: { baseBranch?: string },
  ): Promise<WorktreeHandle>
  ensureReview(
    binding: WorktreeBinding,
    ticket: Ticket,
    headSha: string | undefined,
    headRef: string | undefined,
  ): Promise<WorktreeHandle>
  ensureBaseSnapshot(
    binding: WorktreeBinding,
    options?: { throttleMs?: number, holder?: string | null },
  ): Promise<BaseSnapshotResult>
  syncBase(binding: WorktreeBinding, options?: { throttleMs?: number }): Promise<BaseSyncResult>
  commitsSince(
    binding: WorktreeBinding,
    options?: { sinceSha?: string | null, sinceTag?: string | null },
  ): Promise<BaseCommitRange>
  commitsBetween(
    binding: WorktreeBinding,
    options: { from?: string | null, to?: string | null },
  ): Promise<CommitRange>
  mergedBaseCommits(
    binding: WorktreeBinding,
    options?: { base?: string | null, merge?: string | null, head?: string | null },
  ): Promise<CommitRange>
  inspect(worktree: WorktreeRecord, binding: WorktreeBinding): Promise<WorktreeInspection>
  retain(worktreeId: string, state?: Worktree['state']): Promise<void>
  evaluateReclaim(binding: WorktreeBinding, worktree: WorktreeRecord): Promise<ReclaimVerdict>
  reclaimWorkspace(binding: WorktreeBinding): Promise<Record<string, ReclaimVerdict>>
  releaseSnapshot(workspaceId: string, holder: string | null | undefined): void
}

/** The Ticket fields a branch's lifecycle is decided from. */
type LifecyclePr = Pick<Ticket, 'externalState' | 'state'> & { updatedAt?: string }

function slugFor(branch: string): string {
  return branch.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'work'
}

// How long an IM Session may reuse the last base-branch fetch result before
// fetching again. Work Runs always fetch (concurrent ones share the fetch).
const BASE_SYNC_TTL_MS = 60 * 1000

// How long a failed or unpublished branch worktree keeps its scene for a
// possible retry or inspection before the periodic sweep reclaims it. The
// branch ref itself is never deleted, so committed work survives either way;
// only an uncommitted tree is protected indefinitely by the clean check.
export const WORKTREE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

const SNAPSHOT_DIR_RE = /^base-[0-9a-f]{7,40}$/
// Issue slugs may be integers or platform ids (Gitee `issue-IL67YF`).
const PLUGIN_DIR_RE = /^(?:issue-[A-Za-z0-9][A-Za-z0-9_-]*|pr-\d+|release-v\d+\.\d+\.\d+|base-[0-9a-f]{7,40}|task-[0-9a-f]{8})$/

/** A base snapshot record, including legacy `base-*` records without the flag. */
function isSnapshotRecord(worktree: WorktreeRecord): boolean {
  if (worktree.baseSnapshot === true) return true
  return worktree.detached === true && !worktree.review && SNAPSHOT_DIR_RE.test(basename(String(worktree.path ?? '')))
}

/** One workspace's shared base fetch: the promise in flight and the last result. */
interface FetchState {
  inflight: Promise<BaseSyncResult> | null
  last: { at: number, baseBranch: string, result: BaseSyncResult } | null
}

export function createWorktreeManager({
  run, repo, log = () => {}, isPathInUse = () => false, reviewRefs = (project, number) => number ? [`refs/pull/${number}/head`] : [],
}: WorktreeManagerOptions): WorktreeManager {
  async function git(
    binding: WorktreeBinding | null | undefined,
    args: string[],
    cwd: string,
  ): Promise<CommandOutput> {
    return withProxyRun(run, binding?.policy?.proxy)(['git', ...args], { cwd })
  }

  async function headCommit(binding: WorktreeBinding, cwd: string): Promise<string | null> {
    try {
      const head = await git(binding, ['rev-parse', 'HEAD'], cwd)
      return head.code === 0 ? head.stdout.trim() || null : null
    } catch {
      return null
    }
  }

  async function isLinkedTree(projectRoot: string, binding: WorktreeBinding): Promise<boolean> {
    const gitDir = await git(binding, ['rev-parse', '--absolute-git-dir'], projectRoot)
    const common = await git(binding, ['rev-parse', '--path-format=absolute', '--git-common-dir'], projectRoot)
    if (gitDir.code !== 0 || common.code !== 0) return false
    return resolvePath(gitDir.stdout.trim()) !== resolvePath(common.stdout.trim())
  }

  async function ensureExcluded(projectRoot: string, dirName: string): Promise<void> {
    // Prefer the local exclude file (.git/info/exclude) so the tracked
    // .gitignore is untouched and the main tree stays clean.
    try {
      const excludePath = join(projectRoot, '.git', 'info', 'exclude')
      let text = ''
      try { text = await readFile(excludePath, 'utf8') } catch {}
      const entry = `${dirName.replace(/\/+$/, '')}/`
      const lines = text.split('\n')
      if (!lines.includes(entry)) {
        await mkdir(join(projectRoot, '.git', 'info'), { recursive: true })
        await writeFile(excludePath, `${text.trimEnd()}\n${entry}\n`)
      }
    } catch (error) {
      log(`worktree: exclude update failed: ${errorText(error)}`)
    }
  }

  // ---- base branch sync ------------------------------------------------
  // The plugin never pulls/checkouts/resets the user's checkout. It fetches
  // `origin/<baseBranch>` through the workspace proxy so a work Run starts
  // from the latest base commit and an IM Session can read it. Fetches for
  // one workspace share one in-flight promise, so concurrent Runs and IM
  // Sessions do not race on the shared `.git`.
  const fetchStates = new Map<string, FetchState>() // workspaceId -> { inflight, last }
  const snapshotQueues = new Map<string, Promise<unknown>>() // workspaceId -> promise chain
  // IM Sessions currently reading a base snapshot: `${workspaceId}|${holder}`
  // -> { workspaceId, path }. The snapshot is only reclaimed once the last
  // holder releases it (the Session is disposed), because the Session cwd is
  // the workspace path and cannot be detected through workingDirectory alone.
  const snapshotHolds = new Map<string, { workspaceId: string, path: string }>()

  function holdSnapshot(workspaceId: string, holder: string | null | undefined, path: string): void {
    if (!holder) return
    snapshotHolds.set(`${workspaceId}|${holder}`, { workspaceId, path })
  }

  /** Release a holder's snapshot reference (Session disposed or never started). */
  function releaseSnapshot(workspaceId: string, holder: string | null | undefined): void {
    snapshotHolds.delete(`${workspaceId}|${holder}`)
  }

  function snapshotIsHeld(workspaceId: string, path: string): boolean {
    for (const hold of snapshotHolds.values()) {
      if (hold.workspaceId === workspaceId && hold.path === path) return true
    }
    return false
  }

  function fetchState(workspaceId: string): FetchState {
    let state = fetchStates.get(workspaceId)
    if (!state) {
      state = { inflight: null, last: null }
      fetchStates.set(workspaceId, state)
    }
    return state
  }

  async function fallbackBase(
    binding: WorktreeBinding,
    fetchedAt: string,
    error: string,
  ): Promise<BaseSyncResult> {
    const baseBranch = binding.policy.baseBranch
    const localHead = await headCommit(binding, binding.workspacePath)
    const result: BaseSyncResult = {
      ok: false, baseBranch, commit: localHead, source: localHead ? 'local-head' : 'none',
      fetchedAt, error,
    }
    log(`base sync: ${error} in ${binding.workspacePath}; ${localHead ? `falling back to local HEAD ${localHead}` : 'local HEAD is unresolvable'}`)
    return result
  }

  async function runBaseFetch(binding: WorktreeBinding): Promise<BaseSyncResult> {
    const baseBranch = binding.policy.baseBranch
    const projectRoot = binding.workspacePath
    const fetchedAt = new Date().toISOString()
    try {
      const fetched = await git(binding, ['fetch', 'origin', baseBranch], projectRoot)
      if (fetched.code !== 0) {
        const detail = redact(fetched.stderr.trim()).slice(0, 300)
        const reason = detail === '' ? `git fetch exited with code ${fetched.code}` : detail
        return await fallbackBase(binding, fetchedAt, `git fetch origin ${baseBranch} failed: ${reason}`)
      }
      const resolved = await git(binding, ['rev-parse', '--verify', `refs/remotes/origin/${baseBranch}`], projectRoot)
      const commit = resolved.code === 0 ? resolved.stdout.trim() : ''
      if (commit) return { ok: true, baseBranch, commit, source: 'origin', fetchedAt }
      const detail = redact(resolved.stderr.trim()).slice(0, 200)
      return await fallbackBase(binding, fetchedAt, `origin/${baseBranch} is not resolvable after fetch${detail ? `: ${detail}` : ''}`)
    } catch (error) {
      return await fallbackBase(binding, fetchedAt, `git fetch origin ${baseBranch} failed: ${redact(errorText(error))}`)
    }
  }

  /**
   * The commits from the latest base branch tip back to `sinceSha` (exclusive),
   * oldest first, with their full messages. The base branch is fetched first;
   * a tag SHA that is not present locally is fetched with its tag.
   */
  async function commitsSince(
    binding: WorktreeBinding,
    { sinceSha = null, sinceTag = null }: { sinceSha?: string | null, sinceTag?: string | null } = {},
  ): Promise<BaseCommitRange> {
    const projectRoot = binding.workspacePath
    const sync = await syncBase(binding)
    if (!sync.ok || !sync.commit) {
      return { ok: false, baseCommit: sync.commit ?? null, commits: [], error: sync.error ?? 'base sync failed' }
    }
    const baseCommit = sync.commit
    const resolve = async (ref: string) => ref ? (await git(binding, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], projectRoot)).code === 0 : false
    let since: string | null = null
    if (sinceSha && await resolve(sinceSha)) since = sinceSha
    else if (sinceTag && await resolve(`refs/tags/${sinceTag}`)) since = `refs/tags/${sinceTag}`
    if ((sinceSha || sinceTag) && !since) {
      await git(binding, ['fetch', '--tags', '--force', 'origin'], projectRoot)
      if (sinceSha && await resolve(sinceSha)) since = sinceSha
      else if (sinceTag && await resolve(`refs/tags/${sinceTag}`)) since = `refs/tags/${sinceTag}`
    }
    // A tag exists but cannot be resolved (for example it was not fetched):
    // the whole history back to the first commit cannot be classified
    // reliably, so report a failure instead of guessing a bump.
    if ((sinceSha || sinceTag) && !since) {
      return { ok: false, baseCommit, commits: [], error: `cannot resolve the latest release tag ${sinceTag ?? sinceSha} locally` }
    }
    const range = since ? [`${since}..${baseCommit}`] : [baseCommit]
    const log = await git(binding, ['log', '--format=%H%x00%B%x1e', ...range], projectRoot)
    if (log.code !== 0) {
      return { ok: false, baseCommit, commits: [], error: log.stderr.trim().slice(0, 300) || `git log exited with code ${log.code}` }
    }
    const commits = log.stdout.split('\x1e').map(entry => entry.trim()).filter(Boolean).map(entry => {
      const [sha, ...rest] = entry.split('\x00')
      return { sha: sha.trim(), message: rest.join('\x00').trim() }
    })
    return { ok: true, baseCommit, commits }
  }

  /**
   * Commits that are outside the confirmed release range. The version PR
   * must land on top of the frozen base commit `base` unchanged:
   * - the base tip the merge landed on is its first parent (for a normal
   *   merge commit, a squash commit, a rebased commit or a fast-forward):
   *   every commit reachable from that first parent and not from `base`
   *   landed after the confirmation and is out of range, whichever merge
   *   style produced it. Merge commits are included: a business branch
   *   merged into the base branch after the confirmation is an unconfirmed
   *   change even when its individual commits are reachable only through it;
   * - for a single-parent merge on an unchanged base (squash, rebase or
   *   fast-forward), the merged tree must equal the authorized PR head tree
   *   `head` when it is known: a rebase rewrites commits, so the tree proves
   *   the merged content is exactly the reviewed PR content.
   * Any commit here — whatever its message — is a change the frozen version
   * and notes did not cover; a non-empty `commits` list or `ok: false` means
   * the merged range cannot be proven to be within the confirmed range.
   */
  async function mergedBaseCommits(
    binding: WorktreeBinding,
    { base, merge, head }: { base?: string | null, merge?: string | null, head?: string | null } = {},
  ): Promise<CommitRange> {
    const projectRoot = binding.workspacePath
    const resolve = async (ref: string) => (await git(binding, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], projectRoot)).code === 0
    if (!base || !merge) return { ok: false, commits: [], error: 'both range ends are required' }
    if (!(await resolve(merge))) {
      await git(binding, ['fetch', 'origin', binding.policy.baseBranch], projectRoot)
      if (!(await resolve(merge))) await git(binding, ['fetch', 'origin', merge], projectRoot)
    }
    if (!(await resolve(base)) || !(await resolve(merge))) {
      return { ok: false, commits: [], error: `cannot resolve the commit range ${base}..${merge}` }
    }
    const ancestor = await git(binding, ['merge-base', '--is-ancestor', base, merge], projectRoot)
    if (ancestor.code !== 0) {
      return { ok: false, commits: [], error: `base commit ${base} is not an ancestor of ${merge}` }
    }
    const parents = (await git(binding, ['rev-list', '--parents', '-n', '1', merge], projectRoot)).stdout.trim().split(/\s+/).filter(Boolean).slice(1)
    if (parents.length === 0) return { ok: false, commits: [], error: `cannot resolve the parent of ${merge}` }
    const firstParent = parents[0]
    if (firstParent === base) {
      // The base did not move. For a single-parent merge (squash/rebase/
      // fast-forward) the parent alone cannot show which commits were the PR's
      // (a rebase rewrites them, and a squash creates one), so the merged tree
      // must equal the authorized PR head tree. Without that head the range
      // cannot be proven and the caller pauses.
      if (parents.length === 1) {
        if (!head) {
          return { ok: false, commits: [], error: `the single-parent merge ${merge.slice(0, 12)} cannot be proven to contain only the version PR: the PR head commit is unknown` }
        }
        if (!(await resolve(head))) await git(binding, ['fetch', 'origin', head], projectRoot)
        if (!(await resolve(head))) {
          return { ok: false, commits: [], error: `cannot resolve the PR head commit ${String(head).slice(0, 12)} to verify the merged range` }
        }
        const mergedTree = (await git(binding, ['rev-parse', '--verify', '--quiet', `${merge}^{tree}`], projectRoot)).stdout.trim()
        const headTree = (await git(binding, ['rev-parse', '--verify', '--quiet', `${head}^{tree}`], projectRoot)).stdout.trim()
        if (!mergedTree || !headTree) return { ok: false, commits: [], error: 'the merged commit tree or the PR head tree could not be read' }
        if (mergedTree !== headTree) {
          return { ok: true, commits: [{ sha: merge, message: `merged tree differs from the authorized PR head ${String(head).slice(0, 12)}` }] }
        }
      }
      return { ok: true, commits: [] }
    }
    const same = await git(binding, ['merge-base', '--is-ancestor', base, firstParent], projectRoot)
    if (same.code !== 0) {
      return { ok: false, commits: [], error: `the merged commit ${merge.slice(0, 12)} is based on ${firstParent.slice(0, 12)}, not the confirmed base ${base.slice(0, 12)}` }
    }
    const log = await git(binding, ['log', '--format=%H%x00%B%x1e', `${base}..${firstParent}`], projectRoot)
    if (log.code !== 0) {
      return { ok: false, commits: [], error: log.stderr.trim().slice(0, 300) || `git log exited with code ${log.code}` }
    }
    const commits = log.stdout.split('\x1e').map(entry => entry.trim()).filter(Boolean).map(entry => {
      const [sha, ...rest] = entry.split('\x00')
      return { sha: sha.trim(), message: rest.join('\x00').trim() }
    })
    return { ok: true, commits }
  }

  /**
   * The commits in `from..to` (both must be commit SHAs known locally or
   * fetchable from origin). Used by release verification to compare the
   * merged version PR's actual commit range with the range the target version
   * was frozen from.
   */
  async function commitsBetween(
    binding: WorktreeBinding,
    { from, to }: { from?: string | null, to?: string | null } = {},
  ): Promise<CommitRange> {
    const projectRoot = binding.workspacePath
    const resolve = async (ref: string) => (await git(binding, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], projectRoot)).code === 0
    if (!from || !to) return { ok: false, commits: [], error: 'both range ends are required' }
    if (!(await resolve(to))) {
      const baseBranch = binding.policy.baseBranch
      await git(binding, ['fetch', 'origin', baseBranch], projectRoot)
      if (!(await resolve(to))) await git(binding, ['fetch', 'origin', to], projectRoot)
    }
    if (!(await resolve(from)) || !(await resolve(to))) {
      return { ok: false, commits: [], error: `cannot resolve the commit range ${from}..${to}` }
    }
    const ancestor = await git(binding, ['merge-base', '--is-ancestor', from, to], projectRoot)
    if (ancestor.code !== 0) {
      return { ok: false, commits: [], error: `base commit ${from} is not an ancestor of ${to}` }
    }
    const log = await git(binding, ['log', '--format=%H%x00%B%x1e', `${from}..${to}`], projectRoot)
    if (log.code !== 0) {
      return { ok: false, commits: [], error: log.stderr.trim().slice(0, 300) || `git log exited with code ${log.code}` }
    }
    const commits = log.stdout.split('\x1e').map(entry => entry.trim()).filter(Boolean).map(entry => {
      const [sha, ...rest] = entry.split('\x00')
      return { sha: sha.trim(), message: rest.join('\x00').trim() }
    })
    return { ok: true, commits }
  }

  /** Fetch `origin/<baseBranch>`, sharing one in-flight fetch and optionally a throttle window per workspace. */
  function syncBase(binding: WorktreeBinding, { throttleMs = 0 }: { throttleMs?: number } = {}): Promise<BaseSyncResult> {
    const state = fetchState(binding.workspaceId)
    if (state.inflight) return state.inflight
    const baseBranch = binding.policy.baseBranch
    if (throttleMs > 0 && state.last && state.last.baseBranch === baseBranch && Date.now() - state.last.at < throttleMs) {
      return Promise.resolve(state.last.result)
    }
    const promise = runBaseFetch(binding).then((result) => {
      state.last = { at: Date.now(), baseBranch, result }
      return result
    })
    state.inflight = promise
    promise.then(
      () => { if (state.inflight === promise) state.inflight = null },
      () => { if (state.inflight === promise) state.inflight = null },
    )
    return promise
  }

  async function workspaceHeadInfo(binding: WorktreeBinding, sync: BaseSyncResult): Promise<WorkspaceHeadInfo> {
    const baseBranch = binding.policy.baseBranch
    const localHead = await headCommit(binding, binding.workspacePath)
    let relation: WorkspaceHeadInfo['relation'] = null
    if (sync.ok && localHead) {
      try {
        const count = await git(binding, ['rev-list', '--left-right', '--count', `HEAD...refs/remotes/origin/${baseBranch}`], binding.workspacePath)
        if (count.code === 0) {
          const [ahead, behind] = count.stdout.trim().split(/\s+/).map(Number)
          if (Number.isFinite(ahead) && Number.isFinite(behind)) relation = { ahead, behind }
        }
      } catch {}
    }
    return { localHead, relation }
  }

  function withSnapshotLock<T>(workspaceId: string, task: () => Promise<T>): Promise<T> {
    const prior = snapshotQueues.get(workspaceId) ?? Promise.resolve()
    const next = prior.then(task)
    snapshotQueues.set(workspaceId, next.catch(() => {}))
    return next
  }

  /**
   * Read-only checkout of `origin/<baseBranch>` for an IM-triggered Session.
   * The Session keeps the user's workspace as its cwd (Workspace membership
   * rules depend on it); the prompt points the Session at this detached tree.
   * Snapshot paths are content-addressed by commit, so refreshing to a newer
   * base never mutates a tree a live Session may be reading.
   */
  async function ensureBaseSnapshot(
    binding: WorktreeBinding,
    { throttleMs = BASE_SYNC_TTL_MS, holder = null }: { throttleMs?: number, holder?: string | null } = {},
  ): Promise<BaseSnapshotResult> {
    return await withSnapshotLock(binding.workspaceId, async () => {
      const baseBranch = binding.policy.baseBranch
      const projectRoot = binding.workspacePath
      const worktreeDir = binding.policy.worktreeDir || '.worktrees'
      const sync = await syncBase(binding, { throttleMs })
      const headInfo = await workspaceHeadInfo(binding, sync)
      const failure = (error: string): BaseSnapshotResult => ({
        ok: false, baseBranch, commit: sync.commit ?? null, path: null, created: false,
        error, ...headInfo, sync,
      })
      if (!sync.ok || !sync.commit) return failure(sync.error ?? `origin/${baseBranch} is not resolvable`)
      const commit = sync.commit
      const id = `${binding.workspaceId}|base@${commit}`
      const existing = repo.worktrees.get(id)
      if (existing && existing.state !== 'reclaimed') {
        // Hold before checking so a concurrent sweep cannot remove the path
        // between this check and the holder being visible.
        holdSnapshot(binding.workspaceId, holder, existing.path)
        try {
          await stat(existing.path)
          return { ok: true, baseBranch, commit, path: existing.path, created: false, ...headInfo, sync }
        } catch {
          releaseSnapshot(binding.workspaceId, holder)
          await repo.worktrees.put(id, { ...existing, state: 'unknown', updatedAt: new Date().toISOString() })
        }
      }
      if (await isLinkedTree(projectRoot, binding)) {
        return failure(`refusing to create a snapshot inside another worktree (${projectRoot})`)
      }
      await git(binding, ['worktree', 'prune'], projectRoot)
      await ensureExcluded(projectRoot, worktreeDir)
      const path = join(projectRoot, worktreeDir, `base-${commit.slice(0, 12)}`)
      holdSnapshot(binding.workspaceId, holder, path)
      let pathExists = false
      try { await stat(path); pathExists = true } catch {}
      let created = false
      if (pathExists) {
        if (await headCommit(binding, path) !== commit) {
          releaseSnapshot(binding.workspaceId, holder)
          return failure(`snapshot path exists at another commit: ${path}`)
        }
      } else {
        const add = await git(binding, ['worktree', 'add', '--detach', path, commit], projectRoot)
        if (add.code !== 0) {
          releaseSnapshot(binding.workspaceId, holder)
          return failure(`git worktree add --detach failed: ${redact(add.stderr.trim()).slice(0, 300)}`)
        }
        created = true
      }
      const now = new Date().toISOString()
      await repo.worktrees.put(id, {
        worktreeId: id, workspaceId: binding.workspaceId, repository: binding.project.repository,
        path, branch: `detached@${commit.slice(0, 12)}`, baseCommit: commit, headSha: commit,
        detached: true, baseSnapshot: true, state: 'active', createdAt: now, updatedAt: now,
      })
      return { ok: true, baseBranch, commit, path, created, ...headInfo, sync }
    })
  }

  /**
   * Resolve a branch tip from origin, fetching that branch first. A sub Issue's
   * branch is cut from its Epic branch rather than the project base, so the
   * base commit is not the one `syncBase` already fetched (ADR 0036).
   */
  async function resolveOriginBranch(binding: WorktreeBinding, branch: string): Promise<string> {
    const fetched = await git(binding, ['fetch', 'origin', branch], binding.workspacePath)
    if (fetched.code !== 0) {
      const detail = redact(fetched.stderr.trim()).slice(0, 300)
      throw new Error(`git fetch origin ${branch} failed: ${detail === '' ? `code ${fetched.code}` : detail}`)
    }
    const resolved = await git(binding, ['rev-parse', '--verify', `refs/remotes/origin/${branch}`], binding.workspacePath)
    const commit = resolved.code === 0 ? resolved.stdout.trim() : ''
    if (!commit) throw new Error(`origin/${branch} is not resolvable after fetch`)
    return commit
  }

  /** Create (or reuse) the worktree for a branch. Returns its path and base commit. */
  async function ensure(
    binding: WorktreeBinding,
    ticket: Ticket | null,
    branch: string,
    baseCommit: string | null | undefined,
    { baseBranch }: { baseBranch?: string } = {},
  ): Promise<WorktreeHandle> {
    const workspaceId = binding.workspaceId
    const projectRoot = binding.workspacePath
    const worktreeDir = binding.policy.worktreeDir || '.worktrees'
    // A synthetic release Ticket has no platform number: key its worktree by
    // the fixed release branch instead.
    const slug = ticket && ticket.source?.kind !== 'release' && isIssueNumber(ticket.number)
      ? `${ticket.objectType}-${ticket.number}`
      : slugFor(branch)
    const path = join(projectRoot, worktreeDir, slug)

    // Fetch the latest base before preparing the tree, including when an
    // existing branch worktree is reused so the Worker can merge the new base.
    const baseSync = await syncBase(binding)

    const existing = repo.activeWorktreeOfBranch(workspaceId, branch)
    if (existing) {
      try {
        await stat(existing.path)
        await repo.worktrees.put(existing.worktreeId, { ...existing, baseSync, updatedAt: new Date().toISOString() })
        return { worktreeId: existing.worktreeId, path: existing.path, branch, baseCommit: existing.baseCommit, created: false, baseSync }
      } catch {
        const now = new Date().toISOString()
        const updated: WorktreeRecord = { ...existing, state: 'unknown', updatedAt: now }
        await repo.worktrees.put(existing.worktreeId, updated)
        throw new Error(`worktree path missing for branch ${branch}; marked unknown`)
      }
    }

    // Never create a tree inside another tree (requirement §6.1): a workspace
    // path that is itself a linked worktree would nest `.worktrees/` inside it.
    if (await isLinkedTree(projectRoot, binding)) {
      throw new Error(`refusing to create a worktree inside another worktree (${projectRoot} is a linked worktree)`)
    }
    // Drop stale registrations (a deleted directory) before reusing the branch:
    // `git worktree add` refuses a branch another (stale) worktree claims.
    await git(binding, ['worktree', 'prune'], projectRoot)
    // Verify the branch or create it from the base commit.
    const check = await git(binding, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], projectRoot)
    let base: string | null | undefined = baseCommit
    let created = false
    if (check.code === 0) {
      // The branch already exists: its tip is the worktree's actual base.
      const tip = await git(binding, ['rev-parse', `refs/heads/${branch}`], projectRoot)
      if (tip.code !== 0) throw new Error(`cannot resolve branch ${branch}: ${tip.stderr.trim()}`)
      base = tip.stdout.trim()
      const add = await git(binding, ['worktree', 'add', path, branch], projectRoot)
      if (add.code !== 0) throw new Error(`git worktree add failed: ${add.stderr.trim().slice(0, 300)}`)
      created = true
    } else {
      // A sub Issue's branch is cut from the Epic branch, which is not the
      // branch `syncBase` fetched: resolve (and fetch) that base explicitly.
      if (!base && baseBranch && baseBranch !== binding.policy.baseBranch) {
        base = await resolveOriginBranch(binding, baseBranch)
      }
      if (!base) base = baseSync.commit
      if (!base) {
        const head = await git(binding, ['rev-parse', 'HEAD'], projectRoot)
        if (head.code !== 0) throw new Error(`cannot resolve HEAD in ${projectRoot}: ${head.stderr.trim()}`)
        base = head.stdout.trim()
      }
      await ensureExcluded(projectRoot, worktreeDir)
      const add = await git(binding, ['worktree', 'add', '-b', branch, path, base], projectRoot)
      if (add.code !== 0) throw new Error(`git worktree add -b failed: ${add.stderr.trim().slice(0, 300)}`)
      created = true
    }
    await ensureExcluded(projectRoot, worktreeDir)
    const now = new Date().toISOString()
    const id = `${workspaceId}|${branch}`
    const record: WorktreeRecord = {
      worktreeId: id, workspaceId, repository: binding.project.repository,
      ticketId: ticket?.ticketId, path, branch,
      baseCommit: base, baseSync, state: 'active', createdAt: now, updatedAt: now,
    }
    await repo.worktrees.put(id, record)
    return { worktreeId: id, path, branch, baseCommit: base, created, baseSync }
  }

  /** Resolve a commit for review, fetching the PR head when it is not local. */
  async function resolveReviewCommit(
    binding: WorktreeBinding,
    ticket: Ticket | null,
    headSha: string | undefined,
    headRef: string | undefined,
  ): Promise<string> {
    const projectRoot = binding.workspacePath
    const probe = async () => (await git(binding, ['cat-file', '-t', String(headSha)], projectRoot)).code === 0
    if (headSha && await probe()) return headSha
    // The platform's PR-head ref (GitHub/Gitea refs/pull/<n>/head, GitLab
    // refs/merge-requests/<n>/head) is supplied by the forge registry.
    const fetches: string[][] = []
    for (const ref of reviewRefs(binding.project, ticket?.number)) fetches.push(['fetch', 'origin', ref])
    if (headRef) fetches.push(['fetch', 'origin', headRef])
    if (headSha) fetches.push(['fetch', 'origin', headSha])
    for (const args of fetches) {
      await git(binding, args, projectRoot)
      if (headSha && await probe()) return headSha
      // `FETCH_HEAD` covers repositories that do not expose refs/pull.
      const fetched = await git(binding, ['rev-parse', 'FETCH_HEAD'], projectRoot)
      if (fetched.code === 0 && fetched.stdout.trim() === headSha) return headSha
    }
    throw new Error(`review commit ${headSha ?? '(none)'} is not available locally`)
  }

  /** Create (or reuse) a detached read-only review worktree pinned to `headSha`. */
  async function ensureReview(
    binding: WorktreeBinding,
    ticket: Ticket,
    headSha: string | undefined,
    headRef: string | undefined,
  ): Promise<WorktreeHandle> {
    const workspaceId = binding.workspaceId
    const projectRoot = binding.workspacePath
    const worktreeDir = binding.policy.worktreeDir || '.worktrees'
    const path = join(projectRoot, worktreeDir, `pr-${ticket.number}`)
    const id = `${workspaceId}|pr-${ticket.number}@${headSha}`
    const commit = await resolveReviewCommit(binding, ticket, headSha, headRef)

    const existing = repo.worktrees.get(id)
    if (existing && existing.state !== 'reclaimed') {
      try {
        await stat(existing.path)
        return { worktreeId: existing.worktreeId, path: existing.path, branch: undefined, baseCommit: commit, created: false }
      } catch {
        await repo.worktrees.put(id, { ...existing, state: 'unknown', updatedAt: new Date().toISOString() })
        throw new Error(`review worktree path missing for PR #${ticket.number}; marked unknown`)
      }
    }
    await git(binding, ['worktree', 'prune'], projectRoot)
    await ensureExcluded(projectRoot, worktreeDir)
    // A previous review may have pinned a different commit at the same path.
    // Replace it only when it is clean and no Session holds it; otherwise keep
    // the scene and refuse (never --force).
    const prior = repo.worktreesOfWorkspace(workspaceId).find(w => w.path === path && w.state !== 'reclaimed')
    if (prior) {
      const state = await inspect(prior, binding)
      if (!state.exists) {
        await git(binding, ['worktree', 'prune'], projectRoot)
      } else if (!state.clean || isPathInUse(prior.path)) {
        throw new Error(`review worktree ${path} is held by an earlier review (${prior.worktreeId}) and is not clean`)
      } else {
        const removed = await git(binding, ['worktree', 'remove', prior.path], projectRoot)
        if (removed.code !== 0) throw new Error(`cannot replace earlier review worktree: ${removed.stderr.trim().slice(0, 200)}`)
        await repo.worktrees.put(prior.worktreeId, { ...prior, state: 'reclaimed', reclaimReason: 'superseded by a newer review commit', updatedAt: new Date().toISOString() })
      }
    }
    const add = await git(binding, ['worktree', 'add', '--detach', path, commit], projectRoot)
    if (add.code !== 0) throw new Error(`git worktree add --detach failed: ${add.stderr.trim().slice(0, 300)}`)
    const now = new Date().toISOString()
    const record: WorktreeRecord = {
      worktreeId: id, workspaceId, repository: binding.project.repository,
      ticketId: ticket.ticketId, path, branch: `detached@${commit.slice(0, 12)}`,
      baseCommit: commit, headSha: commit, detached: true, review: true,
      state: 'active', createdAt: now, updatedAt: now,
    }
    await repo.worktrees.put(id, record)
    return { worktreeId: id, path, branch: undefined, baseCommit: commit, created: true }
  }

  /** Check whether the tree still exists and is clean; used before promising a resumable现场. */
  async function inspect(worktree: WorktreeRecord, binding: WorktreeBinding): Promise<WorktreeInspection> {
    try { await stat(worktree.path) } catch { return { exists: false } }
    const status = await git(binding, ['status', '--porcelain'], worktree.path)
    const head = await git(binding, ['rev-parse', 'HEAD'], worktree.path)
    return { exists: true, clean: status.stdout.trim() === '', head: head.code === 0 ? head.stdout.trim() : null }
  }

  /** Retain a tree after a run; reclaim only when explicitly asked and safe. */
  async function retain(worktreeId: string, state: Worktree['state'] = 'retained'): Promise<void> {
    const record = repo.worktreeOf(worktreeId)
    if (!record) return
    await repo.worktrees.put(worktreeId, { ...record, state, updatedAt: new Date().toISOString() })
  }

  /**
   * Reclaim a worktree only when it is safe (requirement §6.1, AT-16):
   *   - its lifecycle has a definite end: the branch is delivered (a merged
   *     PR), its PR was closed unmerged, its issue was closed without a PR,
   *     a failed/unpublished branch outlived the retry retention window, a
   *     review tree whose PR closed/merged, a release tree whose release is
   *     finished or whose version PR closed, or an unreferenced base snapshot;
   *   - no queued/running Run is writing the branch or the tree;
   *   - no live Session points at the directory;
   *   - no uncommitted changes (never `--force`);
   *   - no other open ticket still depends on the branch.
   * A dirty tree is always kept: committed work lives on the branch ref and
   * survives reclaiming the directory, uncommitted work does not.
   */
  async function evaluateReclaim(binding: WorktreeBinding, worktree: WorktreeRecord): Promise<ReclaimVerdict> {
    const now = new Date().toISOString()
    const setState = async (state: Worktree['state'], reason: string): Promise<ReclaimVerdict> => {
      await repo.worktrees.put(worktree.worktreeId, { ...worktree, state, reclaimReason: reason, updatedAt: now })
      return { state, reason }
    }
    // Re-read the durable row: another reclaim pass may have finished it.
    const current = repo.worktreeOf(worktree.worktreeId) ?? worktree
    if (current.state === 'reclaimed') return { state: 'reclaimed', reason: 'already reclaimed' }
    worktree = current
    const workspaceId = binding.workspaceId
    const runs = repo.runsOfWorkspace(workspaceId)
    const branch = worktree.branch
    const inFlight = runs.find(r => (r.status === 'queued' || r.status === 'running') &&
      (r.worktreeId === worktree.worktreeId || (branch && r.branch === branch)))
    if (inFlight) return setState('active', 'run in flight')
    if (isPathInUse(worktree.path)) return setState('unknown', 'a live Session still points at this directory')
    if (snapshotIsHeld(workspaceId, worktree.path)) {
      return setState('unknown', 'a live IM Session is reading this base snapshot')
    }

    const check = await inspect(worktree, binding)
    if (!check.exists) {
      // Drop the stale registration; the directory is already gone.
      await git(binding, ['worktree', 'prune'], binding.workspacePath)
      return setState('reclaimed', 'worktree directory is missing')
    }
    if (!check.clean) return setState('retained', 'uncommitted changes present')

    const tickets = [...repo.tickets.entries()].map(([, t]) => t)
      .filter(t => t.workspaceId === undefined || t.workspaceId === workspaceId)
    if (isSnapshotRecord(worktree)) {
      // Base snapshots are content-addressed, read-only scratch trees: a
      // future IM Session simply recreates the checkout on demand.
    } else if (worktree.review) {
      // A review copy is only a snapshot: reclaim after the reviewed PR is
      // merged or closed.
      const pr = tickets.find(t => t.ticketId === worktree.ticketId)
      const terminal = pr && (pr.externalState === 'merged' || isClosedTicket(pr))
      if (!terminal) return setState('retained', 'reviewed PR is still open')
    } else if (isTaskBranch(branch)) {
      // A task worktree is a one-off task's scene in its originating
      // workspace: reclaim it once a task PR on its branch is merged or
      // closed, or (without a PR) after the retention window.
      const branchPrs = tickets.filter(t => t.objectType === 'pr' && (t.branch === branch || t.headRef === branch))
      const pr = pickPr(branchPrs)
      if (pr && isOpenPr(pr)) return setState('retained', 'task PR is still open')
      if (!pr) {
        const lastEnded = runs
          .filter(r => r.worktreeId === worktree.worktreeId || (branch && r.branch === branch))
          .map(r => Date.parse(r.endedAt ?? ''))
          .filter(Number.isFinite)
          .reduce((max, at) => Math.max(max, at), 0)
        const retainedSince = lastEnded || Date.parse(worktree.createdAt ?? '') || Date.now()
        if (Date.now() - retainedSince < WORKTREE_RETENTION_MS) {
          return setState('retained', 'task has no PR yet; kept until the retention window ends')
        }
      }
    } else if (isReleaseBranch(branch)) {
      const branchPrs = tickets.filter(t => t.objectType === 'pr' && (t.branch === branch || t.headRef === branch))
      const pr = pickPr(branchPrs)
      // A release version PR still open means the release is waiting on a
      // human; a closed PR ends the attempt (a retry starts a fresh Run on the
      // same branch and recreates the tree), and a finished release ends it.
      if (pr && isOpenPr(pr)) return setState('retained', 'release PR is still open')
      const releaseInFlight = repo.releaseTasksOfWorkspace(workspaceId)
        .some(task => task.versionPrBranch === branch && isReleaseTaskInFlight(task.state))
      // A closed version PR ends the attempt even while its release record is
      // still in flight: the retry tick starts a fresh Run that recreates the
      // tree on the fixed branch.
      if (releaseInFlight && !(pr && isClosedPr(pr))) return setState('retained', 'release is still in flight')
    } else {
      const branchPrs = tickets.filter(t => t.objectType === 'pr' && (t.branch === branch || t.headRef === branch))
      const mergedPr = branchPrs.find(t => t.externalState === 'merged')
      const pr = pickPr(branchPrs)
      if (!mergedPr) {
        if (pr && isOpenPr(pr)) return setState('retained', 'PR is still open')
        const prClosed = Boolean(pr && isClosedPr(pr))
        const ownTicket = tickets.find(t => t.ticketId === worktree.ticketId)
          ?? tickets.find(t => t.workspaceId === workspaceId && (t.branch === branch || t.worktreeId === worktree.worktreeId))
        const ownClosed = Boolean(ownTicket && isClosedTicket(ownTicket))
        if (!prClosed && !ownClosed) {
          const lastEnded = runs
            .filter(r => r.worktreeId === worktree.worktreeId || (branch && r.branch === branch))
            .map(r => Date.parse(r.endedAt ?? ''))
            .filter(Number.isFinite)
            .reduce((max, at) => Math.max(max, at), 0)
          const retainedSince = lastEnded || Date.parse(worktree.createdAt ?? '') || Date.now()
          if (Date.now() - retainedSince < WORKTREE_RETENTION_MS) {
            return setState('retained', 'branch is not delivered (no merged PR); kept for retry until the retention window ends')
          }
        }
      }
    }
    if (!isSnapshotRecord(worktree) && !worktree.review && branch) {
      const ownIds = new Set<string>()
      if (worktree.ticketId) ownIds.add(worktree.ticketId)
      for (const pr of tickets.filter(t => t.objectType === 'pr' && (t.branch === branch || t.headRef === branch))) ownIds.add(pr.ticketId)
      const dependent = tickets.find(t => !ownIds.has(t.ticketId) &&
        (t.branch === branch || t.worktreeId === worktree.worktreeId) &&
        t.state !== 'closed' && t.state !== 'processed')
      if (dependent) return setState('retained', `another open ticket depends on this branch (${dependent.ticketId})`)
    }
    // `git worktree remove` without --force refuses a dirty tree as a second guard.
    const remove = await git(binding, ['worktree', 'remove', worktree.path], binding.workspacePath)
    if (remove.code !== 0) {
      return setState('unknown', `git worktree remove refused: ${remove.stderr.trim().slice(0, 200)}`)
    }
    await git(binding, ['worktree', 'prune'], binding.workspacePath)
    return setState('reclaimed', 'lifecycle ended and clean')
  }

  const reclaimQueues = new Map<string, Promise<unknown>>() // workspaceId -> promise chain

  /** Evaluate every live worktree of a workspace; returns outcomes by id. */
  function reclaimWorkspace(binding: WorktreeBinding): Promise<Record<string, ReclaimVerdict>> {
    // Reclaiming touches git and the durable row; serialize per workspace so
    // two passes never both `worktree remove` the same directory.
    const prior = reclaimQueues.get(binding.workspaceId) ?? Promise.resolve()
    const next = prior.then(() => reclaimWorkspaceNow(binding))
    reclaimQueues.set(binding.workspaceId, next.catch(() => {}))
    return next
  }

  async function reclaimWorkspaceNow(binding: WorktreeBinding): Promise<Record<string, ReclaimVerdict>> {
    const out: Record<string, ReclaimVerdict> = {}
    // First drop registrations whose directory disappeared outside the plugin
    // (they would otherwise accumulate in `git worktree list`).
    try { await git(binding, ['worktree', 'prune'], binding.workspacePath) } catch {}
    await adoptOrphans(binding)
    for (const worktree of repo.worktreesOfWorkspace(binding.workspaceId)) {
      if (worktree.state === 'reclaimed') continue
      try {
        out[worktree.worktreeId] = await evaluateReclaim(binding, worktree)
        if (out[worktree.worktreeId].state === 'reclaimed') log(`worktree ${worktree.worktreeId}: reclaimed`)
      } catch (error) {
        out[worktree.worktreeId] = { state: worktree.state, reason: errorText(error) }
      }
    }
    return out
  }

  /**
   * Give a durable record to plugin directories that have none (a crash between
   * `git worktree add` and the record, or a format from before base snapshots
   * were flagged): without a record the sweep would never see them.
   */
  async function adoptOrphans(binding: WorktreeBinding): Promise<void> {
    const projectRoot = binding.workspacePath
    const worktreeRoot = resolvePath(join(projectRoot, binding.policy.worktreeDir || '.worktrees'))
    const listed = await git(binding, ['worktree', 'list', '--porcelain'], projectRoot)
    if (listed.code !== 0) return
    const known = new Set(repo.worktreesOfWorkspace(binding.workspaceId)
      .filter(w => w.state !== 'reclaimed')
      .map(w => resolvePath(w.path)))
    const blocks = listed.stdout.split(/\n\n+/)
    for (const block of blocks) {
      const lines = block.split('\n').filter(Boolean)
      const path = lines.find(line => line.startsWith('worktree '))?.slice('worktree '.length).trim()
      if (!path) continue
      const resolved = resolvePath(path)
      if (resolved === resolvePath(projectRoot) || !resolved.startsWith(`${worktreeRoot}/`)) continue
      if (known.has(resolved)) continue
      const head = lines.find(line => line.startsWith('HEAD '))?.slice('HEAD '.length).trim() ?? null
      const ref = lines.find(line => line.startsWith('branch '))?.slice('branch '.length).trim() ?? null
      const branch = ref ? ref.replace(/^refs\/heads\//, '') : `detached@${String(head ?? '').slice(0, 12)}`
      const detached = !ref
      const name = basename(resolved)
      // Only adopt names this plugin creates (`issue-<n>`, `pr-<n>`,
      // `release-vX.Y.Z`, `base-<sha>`): a directory the user made under the
      // worktree root is not plugin-managed and must not be swept.
      if (!PLUGIN_DIR_RE.test(name)) continue
      const reviewNumber = /^pr-(\d+)$/.exec(name)?.[1]
      const reviewTicket = reviewNumber
        ? repo.ticketOf(binding.workspaceId, binding.project.repository, 'pr', Number(reviewNumber))
        : null
      // A detached `pr-<n>` checkout can only be a review tree; a work
      // worktree on an internal PR checks out its branch and is not detached.
      const review = Boolean(detached && reviewNumber)
      const baseSnapshot = detached && !review && SNAPSHOT_DIR_RE.test(name)
      const id = baseSnapshot
        ? `${binding.workspaceId}|base@${head}`
        : review
          ? `${binding.workspaceId}|pr-${reviewNumber}@${head}`
          : `${binding.workspaceId}|${branch}`
      const prior = repo.worktreeOf(id)
      if (prior && prior.state !== 'reclaimed') continue
      const now = new Date().toISOString()
      // The directory mtime stands in for when the worktree was created, so a
      // long-abandoned directory can end its retry retention window at once.
      let createdAt = now
      try { createdAt = new Date((await stat(resolved)).mtimeMs).toISOString() } catch {}
      // `git worktree list --porcelain` reports HEAD for a live tree; keeping
      // the listing's value verbatim (rather than normalizing it) leaves the
      // stored row exactly as this function has always written it.
      const record = {
        worktreeId: id, workspaceId: binding.workspaceId, repository: binding.project.repository,
        ...(reviewTicket ? { ticketId: reviewTicket.ticketId } : {}),
        path, branch, baseCommit: head, headSha: head,
        ...(detached ? { detached: true } : {}),
        ...(baseSnapshot ? { baseSnapshot: true } : {}),
        ...(review ? { review: true } : {}),
        state: 'retained', reclaimReason: 'adopted from an existing directory with no record',
        createdAt, updatedAt: now,
      }
      await repo.worktrees.put(id, record as WorktreeRecord)
      known.add(resolved)
      log(`worktree ${id}: adopted existing directory ${path}`)
    }
  }

  return {
    ensure, ensureReview, ensureBaseSnapshot, syncBase, commitsSince, commitsBetween, mergedBaseCommits, inspect, retain, evaluateReclaim, reclaimWorkspace,
    releaseSnapshot,
  }
}

function isReleaseBranch(branch: string | undefined): boolean {
  return /^release\/v\d+\.\d+\.\d+$/.test(String(branch ?? ''))
}

/** The PR that currently decides a branch's lifecycle: an open one first,
 *  otherwise the most recently updated (a closed one ends the branch). */
function pickPr(prs: LifecyclePr[]): LifecyclePr | undefined {
  if (prs.length === 0) return undefined
  const open = prs.find(isOpenPr)
  if (open) return open
  return [...prs].sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))[0]
}

function isOpenPr(pr: LifecyclePr): boolean {
  return pr.externalState === 'open' || (pr.externalState === undefined && pr.state !== 'closed')
}

function isClosedPr(pr: LifecyclePr): boolean {
  return pr.externalState === 'closed' || pr.externalState === 'merged' || pr.state === 'closed'
}

function isClosedTicket(ticket: Pick<Ticket, 'state' | 'externalState'>): boolean {
  return ticket.state === 'closed' || ticket.externalState === 'closed' || ticket.externalState === 'merged'
}
