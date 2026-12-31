// Who owns the version PR: the evidence a release task keeps about the PR it
// created, and the reconciliation that restores that evidence after a crash.
//
// A branch name, a PR ticket attributed by branch or a ticket link never proves
// ownership on its own: only a confirmed `superagent_create_pr` CallIntent of
// one of the task's own Runs, whose repository, target branch and head commit
// match, does. A later commit is accepted only when one of the task's own Runs
// was authorized to push it. Everything here reads the ledger and the platform
// and saves through the manager's helpers; nothing decides a state transition.
import { sameReleaseProject } from './state.ts'
import { definedValues, ledgerCalls, redactedError } from './shared.ts'
import type { PrRef, ReleaseBinding, ReleaseCall, ReleaseContext, ReleaseTaskPatch } from './shared.ts'
import type { ReleaseTask } from '../core/records.ts'

/** How a release task is proven to have opened the version PR it is looking at. */
export interface ClaimedPr {
  /** The earlier task of this project whose creation receipt proves the PR. */
  previous: ReleaseTask
  /** That task's confirmed creation call. */
  call: ReleaseCall
}

/**
 * The effective creation state of the original version PR Run.
 * `intent` and `unknown` mean the receipt may still arrive; `unconfirmed` means
 * the Run ended with its call unconfirmed; `none` means no creation was tried.
 */
export type CreationState = 'none' | 'intent' | 'unknown' | 'unconfirmed' | 'confirmed'

/**
 * The PR number a release task records. `versionPrNumber` is an integer in the
 * stored record and every platform numbers pull/merge requests with an integer:
 * the shared `PlatformNumber` alias also covers Gitee's alphanumeric Issue ids,
 * which a version PR never carries.
 */
export function prNumberOf(pr: PrRef): number | undefined {
  return pr.number as number | undefined
}

export function isMergedPr(pr: PrRef | null | undefined): boolean {
  return pr?.merged === true || String(pr?.state ?? '').toLowerCase() === 'merged'
}

export function isOpenPr(pr: PrRef | null | undefined): boolean {
  const state = String(pr?.state ?? '').toLowerCase()
  return !isMergedPr(pr) && ['open', 'opened', ''].includes(state)
}

export function isClosedPr(pr: PrRef | null | undefined): boolean {
  return !isMergedPr(pr) && String(pr?.state ?? '').toLowerCase() === 'closed'
}

/** The PR head/base fields saved on the release task. */
export function prHeadFields(pr: PrRef | null | undefined): ReleaseTaskPatch {
  return {
    ...(pr?.headRefOid ? { versionPrHeadSha: pr.headRefOid } : {}),
    ...(pr?.headRefName ? { versionPrHead: pr.headRefName } : {}),
    ...(pr?.baseRefName ? { versionPrBase: pr.baseRefName } : {}),
  }
}

/**
 * The PRs on the task's version PR branch, or `undefined` when the platform
 * could not be read (the stage then waits instead of deciding).
 */
export async function findBranchPr(
  ctx: ReleaseContext,
  binding: ReleaseBinding,
  task: ReleaseTask,
): Promise<readonly PrRef[] | null | undefined> {
  const forge = ctx.forgeFor(binding)
  if (typeof forge.findPrForBranch !== 'function') return null
  let prs: readonly PrRef[]
  try {
    prs = await forge.findPrForBranch(binding.project.repository, task.versionPrBranch)
  } catch (error) {
    ctx.log(`release ${task.taskId}: version PR lookup failed: ${redactedError(error)}`)
    return undefined
  }
  return Array.isArray(prs) ? prs : []
}

/** The task's version PR as the platform reports it, or `undefined` when it could not be read. */
export async function viewTaskPr(
  ctx: ReleaseContext,
  binding: ReleaseBinding,
  task: ReleaseTask,
): Promise<PrRef | null | undefined> {
  const forge = ctx.forgeFor(binding)
  const number = task.versionPrNumber
  if (number === undefined) return null
  if (typeof forge.viewPr !== 'function') return null
  try {
    return await forge.viewPr(binding.project.repository, number)
  } catch (error) {
    ctx.log(`release ${task.taskId}: version PR view failed: ${redactedError(error)}`)
    return undefined
  }
}

/**
 * Heads this task's own Worker Runs were authorized to push to its version PR
 * branch, besides the creation head. Recorded on the task when a push
 * succeeds and also derived from this task's confirmed push CallIntents, so
 * a crash between the two writes still recovers the authorization.
 */
export function authorizedHeads(ctx: ReleaseContext, task: ReleaseTask): Set<string> {
  const heads = new Set(pushHeads(ctx, task))
  if (task.versionPrAuthorizedHead) heads.add(task.versionPrAuthorizedHead)
  for (const call of ledgerCalls(ctx.repo)) {
    if (call.status !== 'confirmed' || call.toolName !== 'superagent_create_pr') continue
    if (task.versionPrNumber === undefined || call.receipt?.prNumber !== task.versionPrNumber) continue
    const run = call.runId ? ctx.repo.runOf(call.runId) : null
    if (!run || run.releaseTaskId !== task.taskId) continue
    if (call.expectedExternal?.branch !== task.versionPrBranch) continue
    const head = call.receipt?.headSha ?? call.expectedExternal?.headSha
    if (head) heads.add(head)
  }
  return heads
}

/** Confirmed push heads of this task's own Runs on its version PR branch. */
function pushHeads(ctx: ReleaseContext, task: ReleaseTask): string[] {
  const heads: string[] = []
  for (const call of ledgerCalls(ctx.repo)) {
    if (call.toolName !== 'superagent_push' || call.status !== 'confirmed') continue
    if (call.expectedExternal?.branch !== task.versionPrBranch) continue
    const run = call.runId ? ctx.repo.runOf(call.runId) : null
    if (!run || run.releaseTaskId !== task.taskId) continue
    const head = call.receipt?.headSha ?? call.expectedExternal?.headSha
    if (head) heads.push(head)
  }
  return heads
}

/** True when a task-owned push of this head has not yet recorded its receipt. */
export function headPushPending(ctx: ReleaseContext, task: ReleaseTask, head: string | null | undefined): boolean {
  if (!head) return false
  return ledgerCalls(ctx.repo).some(call => {
    if (call.toolName !== 'superagent_push' || call.status !== 'intent') return false
    if (call.expectedExternal?.branch !== task.versionPrBranch) return false
    const expected = call.expectedExternal?.headSha
    if (!expected || expected !== head) return false
    const run = call.runId ? ctx.repo.runOf(call.runId) : null
    if (!run) return false
    return run.releaseTaskId === task.taskId && (run.status === 'queued' || run.status === 'running')
  })
}

/**
 * True only when a confirmed `superagent_create_pr` CallIntent of this
 * task's version PR Run names the PR with the same repository and target
 * branch. The creation receipt keeps proving the PR identity; the PR head
 * may be the creation commit or a commit this task's own repair Run was
 * authorized to push. A branch name, a PR ticket attributed by branch or a
 * ticket link never proves ownership on its own.
 */
export function ownsVersionPr(
  ctx: ReleaseContext,
  task: ReleaseTask,
  pr: PrRef,
  binding: ReleaseBinding,
): boolean {
  const runId = task.versionPrRunId
  if (!runId) return false
  const call = ledgerCalls(ctx.repo).find(item => item.toolName === 'superagent_create_pr'
    && item.runId === runId && item.status === 'confirmed'
    && item.receipt?.prNumber === pr.number)
  if (!call) return false
  const expected = call.expectedExternal ?? {}
  const repository = binding?.project?.repository ?? task.repository
  if (expected.repository !== repository || call.receipt?.repository !== repository) return false
  if (expected.branch !== task.versionPrBranch) return false
  if (expected.base !== task.baseBranch) return false
  // A missing commit fails closed rather than adopting a PR by branch name.
  const receiptHead = call.receipt?.headSha
  if (!expected.headSha || !receiptHead || expected.headSha !== receiptHead) return false
  if (pr.headRefOid === receiptHead) return true
  if (!pr.headRefOid) return false
  if (task.versionPrHeadSha && pr.headRefOid === task.versionPrHeadSha) return true
  return authorizedHeads(ctx, task).has(pr.headRefOid)
}

/**
 * A PR on the same branch and target that a previous task of this project
 * proved it created (through that task's creation receipt), and that an
 * explicit new confirmation of the same version may recover: the old
 * merged or open PR is never adopted by branch name alone.
 */
export function previousOwnerFor(
  ctx: ReleaseContext,
  binding: ReleaseBinding,
  task: ReleaseTask,
  pr: PrRef,
): ClaimedPr | null {
  const repository = binding?.project?.repository ?? task.repository
  const candidates = ctx.repo.releaseTasksOfRepository(repository)
    .filter(item => item.taskId !== task.taskId && sameReleaseProject(item, binding.project)
      && item.targetTag === task.targetTag && item.versionPrBranch === task.versionPrBranch
      && item.versionPrRunId && item.state !== 'released')
    .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
  for (const previous of candidates) {
    const call = ledgerCalls(ctx.repo).find(item => item.toolName === 'superagent_create_pr'
      && item.runId === previous.versionPrRunId && item.status === 'confirmed'
      && item.receipt?.prNumber === pr.number)
    if (!call) continue
    const expected = call.expectedExternal ?? {}
    if (expected.repository !== repository || call.receipt?.repository !== repository) continue
    if (expected.branch !== task.versionPrBranch || expected.base !== task.baseBranch) continue
    const receiptHead = call.receipt?.headSha
    if (!receiptHead) continue
    const heads = new Set(definedValues([receiptHead, previous.versionPrHeadSha, previous.versionPrAuthorizedHead, ...pushHeads(ctx, previous)]))
    if (pr.headRefOid && heads.has(pr.headRefOid)) return { previous, call }
  }
  return null
}

/** Adopt a previous task's proven PR onto this task, keeping its Run and heads. */
export async function recoverFromPrevious(
  ctx: ReleaseContext,
  task: ReleaseTask,
  pr: PrRef,
  { previous, call }: ClaimedPr,
): Promise<ReleaseTask> {
  const receiptHead = call.receipt?.headSha
  const currentHead = pr.headRefOid ?? previous.versionPrHeadSha ?? previous.versionPrAuthorizedHead ?? receiptHead
  return await ctx.save(task, {
    versionPrRunId: previous.versionPrRunId,
    versionPrHeadSha: currentHead,
    ...(currentHead && currentHead !== receiptHead ? { versionPrAuthorizedHead: currentHead } : {}),
    versionPrNumber: prNumberOf(pr),
    ...(pr.headRefName ? { versionPrHead: pr.headRefName } : {}),
    ...(pr.baseRefName ? { versionPrBase: pr.baseRefName } : {}),
    recoveredFromTaskId: previous.taskId,
    ...(previous.baseCommit ? { baseCommit: previous.baseCommit } : {}),
    error: undefined,
  })
}

/**
 * Reconcile the original version PR Run's creation call against the
 * platform. A confirmed call is the receipt; an in-flight call whose PR is
 * visible gets its receipt restored only when repository, branch, base and
 * head commit all match. Returns the effective creation state.
 */
export async function reconcileCreation(
  ctx: ReleaseContext,
  binding: ReleaseBinding,
  task: ReleaseTask,
  { adopt = false }: { adopt?: boolean } = {},
): Promise<CreationState> {
  const runId = task.versionPrRunId
  if (!runId) return 'none'
  const calls = ledgerCalls(ctx.repo).filter(call => call.toolName === 'superagent_create_pr' && call.runId === runId)
  if (calls.length === 0) return 'none'
  const confirmed = calls.find(call => call.status === 'confirmed')
  if (confirmed) return 'confirmed'
  const call = calls.find(item => item.status === 'intent') ?? calls[0]
  const expected = call.expectedExternal ?? {}
  const repository = binding?.project?.repository ?? task.repository
  const run = ctx.repo.runOf(runId)
  const runActive = Boolean(run && (run.status === 'queued' || run.status === 'running'))
  // The creation request is still in flight: wait for its own receipt
  // instead of judging ownership from the platform list before it is written.
  // A human retry may adopt a PR that matches the recorded intent exactly.
  if (runActive && !adopt) return call.status === 'intent' ? 'intent' : 'unknown'
  const prs = await findBranchPr(ctx, binding, task)
  if (prs === undefined) return 'unknown'
  // The Run ended (for example after a restart) with its creation call still
  // unconfirmed: a PR whose repository, branch, base and head commit all
  // match the recorded intent restores the receipt, never a duplicate PR.
  const match = (prs ?? []).find(pr => pr.number !== undefined
    && (pr.headRefName === undefined || pr.headRefName === task.versionPrBranch)
    && (pr.baseRefName === undefined || pr.baseRefName === task.baseBranch)
    && (pr.repository === undefined || pr.repository === repository)
    && Boolean(expected.headSha) && pr.headRefOid === expected.headSha)
  if (match) {
    await ctx.repo.calls.put(call.callId, {
      ...call, status: 'confirmed',
      receipt: {
        prNumber: match.number, url: match.url, headSha: match.headRefOid, repository,
        branch: expected.branch ?? task.versionPrBranch, base: expected.base ?? task.baseBranch,
      },
    })
    return 'confirmed'
  }
  if (call.status === 'intent') return 'unconfirmed'
  return 'none'
}
