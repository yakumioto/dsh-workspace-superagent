// The version PR stages: `preparing` obtains this task's version PR through one
// of its own Worker Runs, `pr_open` waits for a human to merge it, and a CI
// failure on its current head may schedule one repair Run.
//
// A PR is never adopted by branch name: the task must prove it created the PR
// (its creation receipt) or recover a previous task's proven PR after an
// explicit new confirmation. An unprovable PR pauses the task instead.
import {
  authorizedHeads, findBranchPr, headPushPending, isClosedPr, isMergedPr, isOpenPr,
  ownsVersionPr, prHeadFields, prNumberOf, previousOwnerFor, recoverFromPrevious,
  reconcileCreation, viewTaskPr,
} from './pr-identity.ts'
import { advanceVerifying } from './publish.ts'
import { definedValues, redactedError } from './shared.ts'
import type { PolledEvent } from '../forge/poll-events.ts'
import type { ReleaseBinding, ReleaseContext, ReleaseReply } from './shared.ts'
import type { ReleaseTask } from '../core/records.ts'

/**
 * State `preparing`: find or obtain this task's version PR through a Worker Run.
 */
export async function advancePreparing(ctx: ReleaseContext, binding: ReleaseBinding, task: ReleaseTask): Promise<ReleaseTask> {
  let current = task
  // First check the original Run's creation intent/receipt: a receipt that
  // arrived late must be associated with the task, never discarded by a retry.
  const creation = await reconcileCreation(ctx, binding, current)
  const prs = await findBranchPr(ctx, binding, current)
  if (prs === undefined) return await ctx.save(current, { error: 'version PR lookup failed' })
  const open = (prs ?? []).find(pr => isOpenPr(pr))
  if (open) {
    if (ownsVersionPr(ctx, current, open, binding)) {
      current = await ctx.save(current, {
        ...prHeadFields(open), versionPrNumber: prNumberOf(open), error: undefined, state: 'pr_open',
      })
      return await advancePrOpen(ctx, binding, current)
    }
    // The creation request is in flight: the PR may already be visible but
    // its receipt has not been recorded yet. Wait instead of pausing.
    if (creation === 'intent' || creation === 'unknown') {
      return await ctx.save(current, { error: 'waiting for the version PR creation receipt' })
    }
    // A previous task of this project created this PR and a new confirmation
    // of the same version is recovering it: proven by that task's receipt.
    const previous = previousOwnerFor(ctx, binding, current, open)
    if (previous) {
      current = await recoverFromPrevious(ctx, current, open, previous)
      current = await ctx.save(current, { state: 'pr_open', error: undefined })
      return await advancePrOpen(ctx, binding, current)
    }
    // A PR on the branch that this task cannot prove it created (for
    // example a leftover open PR) is never adopted: its merge must not
    // certify this task's tag.
    return await ctx.pause(current,
      `version PR #${open.number} on ${current.versionPrBranch} is not proven to belong to this release task`, 'preparing')
  }
  // Only merged PRs on the branch. This task's own PR (for example after a
  // restart) or a previous task's merged PR explicitly recovered by this new
  // confirmation are adopted; an unprovable historical merged PR is never
  // claimed by branch name and does not block a fresh attempt.
  const merged = (prs ?? []).filter(pr => isMergedPr(pr))
  const own = merged.find(pr => ownsVersionPr(ctx, current, pr, binding))
  if (own) {
    current = await ctx.save(current, {
      ...prHeadFields(own), versionPrNumber: prNumberOf(own), error: undefined, state: 'pr_open',
    })
    return await advancePrOpen(ctx, binding, current)
  }
  for (const pr of merged) {
    const previous = previousOwnerFor(ctx, binding, current, pr)
    if (!previous) continue
    current = await recoverFromPrevious(ctx, current, pr, previous)
    current = await ctx.save(current, { state: 'pr_open', error: undefined })
    return await advancePrOpen(ctx, binding, current)
  }
  if (creation === 'intent' || creation === 'unknown') {
    return await ctx.save(current, { error: 'waiting for the version PR creation receipt' })
  }
  const activeRun = current.versionPrRunId ? ctx.repo.runOf(current.versionPrRunId) : null
  const runActive = activeRun && (activeRun.status === 'queued' || activeRun.status === 'running')
  if (runActive && creation !== 'confirmed') return current
  const retryLimit = Math.max(1, binding.policy?.retryLimit ?? 3)
  const attempts = current.versionPrAttempts ?? 0
  if (attempts >= retryLimit) {
    return await ctx.pause(current, current.error ?? `version PR was not created after ${attempts} worker run(s)`, 'preparing')
  }
  const startVersionRun = ctx.startVersionRun
  if (typeof startVersionRun !== 'function') {
    return await ctx.pause(current, 'release worker run is unavailable', 'preparing')
  }
  try {
    const started = await startVersionRun(binding, current)
    return await ctx.save(current, { versionPrRunId: started?.runId, versionPrAttempts: attempts + 1, error: undefined })
  } catch (error) {
    ctx.log(`release ${current.taskId}: version PR run failed to start: ${redactedError(error)}`)
    return await ctx.save(current, { error: redactedError(error), versionPrAttempts: attempts + 1 })
  }
}

/** State `pr_open`: wait for the human to merge the version PR, then freeze its merge SHA. */
export async function advancePrOpen(ctx: ReleaseContext, binding: ReleaseBinding, task: ReleaseTask): Promise<ReleaseTask> {
  const forge = ctx.forgeFor(binding)
  const repository = binding.project.repository
  const pr = await viewTaskPr(ctx, binding, task)
  if (pr === undefined) return await ctx.save(task, { error: 'version PR view failed' })
  if (!pr) return task
  if (isMergedPr(pr)) {
    if (!ownsVersionPr(ctx, task, pr, binding)) {
      if (headPushPending(ctx, task, pr.headRefOid)) return await ctx.save(task, { error: 'waiting for the repair push receipt' })
      return await ctx.pause(task,
        `version PR #${pr.number} on ${task.versionPrBranch} is not proven to belong to this release task`, 'verifying')
    }
    const headName = String(pr.headRefName ?? '')
    const baseName = String(pr.baseRefName ?? '')
    let sha = pr.mergeCommitSha ?? null
    const number = prNumberOf(pr) ?? task.versionPrNumber
    if (!sha && typeof forge.getMergeCommit === 'function' && number !== undefined) {
      try {
        sha = await forge.getMergeCommit(repository, number)
      } catch (error) {
        return await ctx.save(task, { error: redactedError(error) })
      }
    }
    const merged = await ctx.save(task, {
      ...(headName ? { versionPrHead: headName } : {}),
      ...(baseName ? { versionPrBase: baseName } : {}),
      ...(pr.headRefOid ? { versionPrHeadSha: pr.headRefOid } : {}),
      ...(sha ? { mergeSha: sha } : {}),
      state: 'verifying', error: undefined,
    })
    if (!sha) return await ctx.save(merged, { state: 'pr_open', error: 'version PR merge commit is not available yet' })
    return await advanceVerifying(ctx, binding, merged)
  }
  if (isClosedPr(pr)) {
    return await ctx.pause(task, `version PR #${pr.number} was closed without merging`, 'preparing')
  }
  // The PR is still open: its head must be the creation commit or a commit
  // this task's own Runs were authorized to push. An unauthorized head
  // change pauses; a task-owned push whose receipt is still being written
  // waits for that receipt.
  if (pr.headRefOid && !ownsVersionPr(ctx, task, pr, binding)) {
    if (headPushPending(ctx, task, pr.headRefOid)) return await ctx.save(task, { error: 'waiting for the repair push receipt' })
    return await ctx.pause(task,
      `version PR #${pr.number} head ${String(pr.headRefOid).slice(0, 12)} is not authorized by this release task`, 'pr_open')
  }
  if (pr.headRefOid && pr.headRefOid !== task.versionPrHeadSha) {
    return await ctx.save(task, { versionPrHeadSha: pr.headRefOid, error: undefined })
  }
  return task
}

/**
 * Take over a version PR CI failure: schedule one repair Run on the same
 * task, branch and worktree. The same failure event never schedules a
 * second Run; a failure for a head that is not the PR's authorized head is
 * left to the ownership check, which pauses the task.
 */
export function handlePrEvent(ctx: ReleaseContext, binding: ReleaseBinding, event: PolledEvent): Promise<ReleaseReply> {
  if (binding.policy?.release === false) return Promise.resolve({ ok: false, reason: 'disabled' })
  return ctx.serialize(binding, async () => {
    if (event?.objectType !== 'pr' || event.kind !== 'pr_check_failed') return { ok: false, reason: 'ignored' }
    const number = Number(event.number)
    if (!Number.isFinite(number)) return { ok: false, reason: 'ignored' }
    const task = ctx.tasksOf(binding).find(item => (item.state === 'pr_open' || item.state === 'preparing')
      && (item.versionPrNumber === number || (item.state === 'preparing' && event.headRef === item.versionPrBranch)))
    if (!task) return { ok: false, reason: 'no-task' }
    if (task.versionPrNumber !== number && event.headRef === task.versionPrBranch) {
      // A failure that arrives before the task has adopted this PR (or while
      // a stale PR number from a closed attempt is still on the task). Adopt
      // it first when this task owns it; otherwise leave it to the tick.
      const prs = await findBranchPr(ctx, binding, task)
      const open = (prs ?? []).find(pr => pr?.number === number && isOpenPr(pr))
      if (!open || !ownsVersionPr(ctx, task, open, binding)) return { ok: false, reason: 'no-task' }
      await ctx.save(task, { ...prHeadFields(open), versionPrNumber: prNumberOf(open), state: 'pr_open', error: undefined })
    }
    const current = ctx.repo.releaseTasks.get(task.taskId) ?? task
    const pr = await viewTaskPr(ctx, binding, current)
    if (pr === undefined) return { ok: false, reason: 'pr-unreadable', task: ctx.summary(task) }
    if (!pr || pr.merged === true || String(pr.state ?? '').toLowerCase() === 'closed') {
      return { ok: false, reason: 'pr-not-open', task: ctx.summary(task) }
    }
    // Only a failure of the PR's current head asks for a repair. A failed
    // check on an older commit is recorded and ignored.
    const currentHead = pr.headRefOid ?? current.versionPrAuthorizedHead ?? current.versionPrHeadSha
    if (event.headSha && currentHead && event.headSha !== currentHead) {
      return { ok: false, reason: 'stale-head', task: ctx.summary(current) }
    }
    const heads = new Set(definedValues([current.versionPrHeadSha, current.versionPrAuthorizedHead, ...authorizedHeads(ctx, current)]))
    if (heads.size > 0 && currentHead && !heads.has(currentHead)) {
      return { ok: false, reason: 'unauthorized-head', task: ctx.summary(current) }
    }
    // The same failed check re-observed by a later poll (a new updated_at
    // changes its providerEventId) is still the same failure; a new commit
    // (new headSha) or another check is a different one.
    const key = `${event.headSha ?? ''}:${event.checkId ?? event.checkName ?? ''}:${event.conclusion ?? ''}`
    if (current.lastRepairEventId === key) return { ok: true, reason: 'duplicate', task: ctx.summary(current) }
    const active = ctx.repo.runsOfWorkspace(binding.workspaceId)
      .find(run => run.releaseTaskId === current.taskId && (run.status === 'queued' || run.status === 'running'))
    if (active) {
      const busy = await ctx.save(current, { lastRepairEventId: key })
      return { ok: true, reason: 'busy', task: ctx.summary(busy), runId: active.runId }
    }
    const startVersionRun = ctx.startVersionRun
    if (typeof startVersionRun !== 'function') return { ok: false, reason: 'unavailable', task: ctx.summary(current) }
    const noted = await ctx.save(current, { lastRepairEventId: key, error: undefined })
    try {
      const started = await startVersionRun(binding, noted, { repair: true, event })
      ctx.log(`release ${task.taskId}: CI failed on version PR #${number}; scheduled repair ${started?.runId ?? ''}`)
      return { ok: true, reason: 'scheduled', runId: started?.runId, task: ctx.summary(noted) }
    } catch (error) {
      ctx.log(`release ${task.taskId}: repair run failed to start: ${redactedError(error)}`)
      await ctx.save(noted, { error: redactedError(error) })
      return { ok: false, reason: 'error', task: ctx.summary(noted) }
    }
  })
}
