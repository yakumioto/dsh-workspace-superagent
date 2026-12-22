// Plugin-managed git worktrees under `<project>/.worktrees/<slug>`. The plugin
// creates/removes trees itself (design §3, §6.1): never via the experimental
// worktree runtime, never creating a tree inside another tree.
import { stat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve as resolvePath } from 'node:path'
import { withProxyRun } from '../util/proxy.js'

function slugFor(branch) {
  return branch.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'work'
}

export function createWorktreeManager({ run, repo, log = () => {}, isPathInUse = () => false, reviewRefs = (project, number) => number ? [`refs/pull/${number}/head`] : [] }) {
  async function git(binding, args, cwd) {
    return withProxyRun(run, binding?.policy?.proxy)(['git', ...args], { cwd })
  }

  async function isLinkedTree(projectRoot, binding) {
    const gitDir = await git(binding, ['rev-parse', '--absolute-git-dir'], projectRoot)
    const common = await git(binding, ['rev-parse', '--path-format=absolute', '--git-common-dir'], projectRoot)
    if (gitDir.code !== 0 || common.code !== 0) return false
    return resolvePath(gitDir.stdout.trim()) !== resolvePath(common.stdout.trim())
  }

  async function ensureExcluded(projectRoot, dirName) {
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
      log(`worktree: exclude update failed: ${String(error?.message ?? error)}`)
    }
  }

  /** Create (or reuse) the worktree for a branch. Returns its path and base commit. */
  async function ensure(binding, ticket, branch, baseCommit) {
    const workspaceId = binding.workspaceId
    const projectRoot = binding.workspacePath
    const worktreeDir = binding.policy.worktreeDir || '.worktrees'
    const slug = ticket ? `${ticket.objectType}-${ticket.number}` : slugFor(branch)
    const path = join(projectRoot, worktreeDir, slug)

    const existing = repo.activeWorktreeOfBranch(workspaceId, branch)
    if (existing) {
      try {
        await stat(existing.path)
        return { worktreeId: existing.worktreeId, path: existing.path, branch, baseCommit: existing.baseCommit, created: false }
      } catch {
        const now = new Date().toISOString()
        const updated = { ...existing, state: 'unknown', updatedAt: now }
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
    let base = baseCommit
    if (!base) {
      const head = await git(binding, ['rev-parse', 'HEAD'], projectRoot)
      if (head.code !== 0) throw new Error(`cannot resolve HEAD in ${projectRoot}: ${head.stderr.trim()}`)
      base = head.stdout.trim()
    }
    let created = false
    if (check.code === 0) {
      const add = await git(binding, ['worktree', 'add', path, branch], projectRoot)
      if (add.code !== 0) throw new Error(`git worktree add failed: ${add.stderr.trim().slice(0, 300)}`)
      created = true
    } else {
      await ensureExcluded(projectRoot, worktreeDir)
      const add = await git(binding, ['worktree', 'add', '-b', branch, path, base], projectRoot)
      if (add.code !== 0) throw new Error(`git worktree add -b failed: ${add.stderr.trim().slice(0, 300)}`)
      created = true
    }
    await ensureExcluded(projectRoot, worktreeDir)
    const now = new Date().toISOString()
    const id = `${workspaceId}|${branch}`
    const record = {
      worktreeId: id, workspaceId, repository: binding.project.repository,
      ticketId: ticket?.ticketId, path, branch,
      baseCommit: base, state: 'active', createdAt: now, updatedAt: now,
    }
    await repo.worktrees.put(id, record)
    return { worktreeId: id, path, branch, baseCommit: base, created }
  }

  /** Resolve a commit for review, fetching the PR head when it is not local. */
  async function resolveReviewCommit(binding, ticket, headSha, headRef) {
    const projectRoot = binding.workspacePath
    const probe = async () => (await git(binding, ['cat-file', '-t', headSha], projectRoot)).code === 0
    if (headSha && await probe()) return headSha
    // The platform's PR-head ref (GitHub/Gitea refs/pull/<n>/head, GitLab
    // refs/merge-requests/<n>/head) is supplied by the forge registry.
    const fetches = []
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
  async function ensureReview(binding, ticket, headSha, headRef) {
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
    const record = {
      worktreeId: id, workspaceId, repository: binding.project.repository,
      ticketId: ticket.ticketId, path, branch: `detached@${commit.slice(0, 12)}`,
      baseCommit: commit, headSha: commit, detached: true, review: true,
      state: 'active', createdAt: now, updatedAt: now,
    }
    await repo.worktrees.put(id, record)
    return { worktreeId: id, path, branch: undefined, baseCommit: commit, created: true }
  }

  /** Check whether the tree still exists and is clean; used before promising a resumable现场. */
  async function inspect(worktree, binding) {
    try { await stat(worktree.path) } catch { return { exists: false } }
    const status = await git(binding, ['status', '--porcelain'], worktree.path)
    const head = await git(binding, ['rev-parse', 'HEAD'], worktree.path)
    return { exists: true, clean: status.stdout.trim() === '', head: head.code === 0 ? head.stdout.trim() : null }
  }

  /** Retain a tree after a run; reclaim only when explicitly asked and safe. */
  async function retain(worktreeId, state = 'retained') {
    const record = repo.worktreeOf(worktreeId)
    if (!record) return
    await repo.worktrees.put(worktreeId, { ...record, state, updatedAt: new Date().toISOString() })
  }

  /**
   * Reclaim a worktree only when it is safe (requirement §6.1, AT-16):
   *   - the branch is delivered (a merged PR on that branch), or a detached
   *     review tree whose PR was closed/merged;
   *   - no queued/running Run is writing the branch or the tree;
   *   - no live Session points at the directory;
   *   - no uncommitted changes (never `--force`);
   *   - no other open ticket still depends on the branch.
   * Everything else is retained with a reason; failure/cancel/unmerged close
   * always keeps the scene.
   * @returns {{state: string, reason: string}}
   */
  async function evaluateReclaim(binding, worktree) {
    const now = new Date().toISOString()
    const setState = async (state, reason) => {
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

    const check = await inspect(worktree, binding)
    if (!check.exists) return setState('unknown', 'worktree directory is missing')
    if (!check.clean) return setState('retained', 'uncommitted changes present')

    const tickets = [...repo.tickets.entries()].map(([, t]) => t)
    if (worktree.review) {
      // A review copy is only a snapshot: reclaim after the reviewed PR is
      // merged. Unmerged close keeps the scene (requirement §6.1).
      const pr = tickets.find(t => t.ticketId === worktree.ticketId)
      if (!pr || pr.externalState !== 'merged') return setState('retained', 'reviewed PR is not merged')
    } else {
      const mergedPr = tickets.find(t => t.objectType === 'pr' && t.branch === branch && t.externalState === 'merged')
      if (!mergedPr) return setState('retained', 'branch is not delivered (no merged PR)')
      const dependent = tickets.find(t => t.ticketId !== mergedPr.ticketId &&
        t.ticketId !== worktree.ticketId &&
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
    return setState('reclaimed', 'delivered and clean')
  }

  const reclaimQueues = new Map() // workspaceId -> promise chain

  /** Evaluate every live worktree of a workspace; returns outcomes by id. */
  function reclaimWorkspace(binding) {
    // Reclaiming touches git and the durable row; serialize per workspace so
    // two passes never both `worktree remove` the same directory.
    const prior = reclaimQueues.get(binding.workspaceId) ?? Promise.resolve()
    const next = prior.then(() => reclaimWorkspaceNow(binding))
    reclaimQueues.set(binding.workspaceId, next.catch(() => {}))
    return next
  }

  async function reclaimWorkspaceNow(binding) {
    const out = {}
    for (const worktree of repo.worktreesOfWorkspace(binding.workspaceId)) {
      if (worktree.state === 'reclaimed') continue
      try {
        out[worktree.worktreeId] = await evaluateReclaim(binding, worktree)
        if (out[worktree.worktreeId].state === 'reclaimed') log(`worktree ${worktree.worktreeId}: reclaimed`)
      } catch (error) {
        out[worktree.worktreeId] = { state: worktree.state, reason: String(error?.message ?? error) }
      }
    }
    return out
  }

  return { ensure, ensureReview, inspect, retain, evaluateReclaim, reclaimWorkspace }
}
