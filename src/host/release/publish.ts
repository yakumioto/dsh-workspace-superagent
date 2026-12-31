// Publishing: the stages after the version PR is merged. `verifying` proves the
// merge commit, the target version and the CI result before anything is
// written; `tagged` creates the platform Release for a tag that already exists.
//
// Every external write is guarded by the task's durable record: the version PR
// must belong to this task, be merged into the task's base branch, have a known
// merge SHA whose CI explicitly passed, the base branch must not have advanced
// past the confirmed base commit, and the target tag must be unused (or already
// point at this merge commit, after a retry). Missing facts fail closed.
import { applyPrNotes } from './notes.ts'
import { headPushPending, ownsVersionPr, viewTaskPr } from './pr-identity.ts'
import { compareVersions, formatTag, latestTaggedVersion } from './state.ts'
import { redactedError } from './shared.ts'
import type { CiState } from '../forge/readiness.ts'
import type { ReleaseResult, TagResult } from '../forge/index.ts'
import type { ReleaseBinding, ReleaseContext, ReleaseMergeRangeRead } from './shared.ts'
import type { ReleaseTask } from '../core/records.ts'

/** The ownership facts a merged version PR was proven to have. */
export type VersionPrProof =
  | { ok: true; head: string; base: string }
  | { ok: false; fetchFailed?: boolean; reason: string }

/** The CI gate's answer: the saved task when the stage must stop, else its state. */
type CiOutcome = { task: ReleaseTask } | { state: CiState }

/** The merge commit read: the task it left behind, with the SHA when one was found. */
type MergeShaRead = { task: ReleaseTask; mergeSha: string } | { task: ReleaseTask }

/**
 * Prove that the merged version PR belongs to this task: its head branch is
 * the task's `release/vX.Y.Z` and its base is the task's base branch. Facts
 * recorded when the merge was seen are preferred; otherwise the PR is read
 * back. Missing facts fail closed: a PR that cannot be proven never tags.
 */
async function proveVersionPr(ctx: ReleaseContext, binding: ReleaseBinding, task: ReleaseTask): Promise<VersionPrProof> {
  let head = task.versionPrHead
  let base = task.versionPrBase
  if (head === undefined || base === undefined) {
    const pr = await viewTaskPr(ctx, binding, task)
    if (pr === undefined) return { ok: false, fetchFailed: true, reason: 'version PR view failed' }
    if (pr) {
      head = pr.headRefName ?? head
      base = pr.baseRefName ?? base
    }
  }
  if (!head || !base) return { ok: false, reason: 'the merged version PR head/base could not be verified' }
  if (head !== task.versionPrBranch) {
    return { ok: false, reason: `version PR #${task.versionPrNumber} was merged from ${head}, not ${task.versionPrBranch}` }
  }
  if (base !== task.baseBranch) {
    return { ok: false, reason: `version PR #${task.versionPrNumber} was merged into ${base}, not ${task.baseBranch}` }
  }
  return { ok: true, head, base }
}

/**
 * The merge commit of the version PR, read once and frozen on the task. A read
 * that finds no commit yet returns the task unchanged (the next tick retries);
 * a read that fails saves its error.
 */
async function readMergeSha(ctx: ReleaseContext, binding: ReleaseBinding, task: ReleaseTask): Promise<MergeShaRead> {
  if (task.mergeSha) return { task, mergeSha: task.mergeSha }
  const forge = ctx.forgeFor(binding)
  if (typeof forge.getMergeCommit !== 'function' || task.versionPrNumber === undefined) {
    return { task: await ctx.pause(task, 'version PR merge commit is unknown', 'verifying') }
  }
  try {
    const sha = await forge.getMergeCommit(binding.project.repository, task.versionPrNumber)
    if (!sha) return { task }
    return { task: await ctx.save(task, { mergeSha: sha }), mergeSha: sha }
  } catch (error) {
    return { task: await ctx.save(task, { error: redactedError(error) }) }
  }
}

/**
 * CI state of the merge commit, read fresh. Any failure is the saved task
 * with its error; 'unknown' (a partial or unparseable read) is never a pass.
 */
async function checkCommitCi(ctx: ReleaseContext, binding: ReleaseBinding, task: ReleaseTask, sha: string | undefined): Promise<CiOutcome> {
  const forge = ctx.forgeFor(binding)
  if (typeof forge.commitCiState !== 'function') {
    return { task: await ctx.pause(task, 'the platform cannot report CI state for a commit', 'verifying') }
  }
  try {
    const state = await forge.commitCiState(binding.project.repository, sha)
    if (!['pass', 'fail', 'pending', 'none', 'unknown'].includes(state)) return { state: 'unknown' }
    return { state }
  } catch (error) {
    ctx.log(`release ${task.taskId}: commit CI read failed: ${redactedError(error)}`)
    return { task: await ctx.save(task, { error: redactedError(error) }) }
  }
}

/**
 * Read the merge commit's CI state and apply the release rule: only an
 * explicit `pass` continues; `fail`/`none` pause the task, `pending` waits
 * and an incomplete read (`unknown`) waits for a re-check. Returns the saved
 * task as `{ task }` when the stage must stop, otherwise the CI state.
 */
async function applyCiState(
  ctx: ReleaseContext,
  binding: ReleaseBinding,
  task: ReleaseTask,
  resumeState: string,
): Promise<CiOutcome> {
  const sha = task.mergeSha
  const ci = await checkCommitCi(ctx, binding, task, sha)
  if ('task' in ci) return ci
  if (ci.state === 'fail') {
    return { task: await ctx.pause(task, `CI failed on the version PR merge commit ${String(sha).slice(0, 12)}`, resumeState) }
  }
  if (ci.state === 'none') {
    return { task: await ctx.pause(task, 'no CI result exists for the version PR merge commit; a release requires an explicit passing CI check', resumeState) }
  }
  if (ci.state !== 'pass') {
    return {
      task: await ctx.save(task, {
        ciState: ci.state,
        error: ci.state === 'unknown' ? 'the CI state of the version PR merge commit could not be read completely' : undefined,
      }),
    }
  }
  return ci
}

/**
 * The commits the merged version PR adds on top of the frozen base commit.
 * New Conventional-Commit business changes after the human confirmed the
 * target would be published under the frozen version without being reviewed
 * in the notes: pause instead of guessing. Returns the saved task on error.
 */
async function checkMergeRange(
  ctx: ReleaseContext,
  binding: ReleaseBinding,
  task: ReleaseTask,
  resumeState: string,
): Promise<ReleaseTask | null> {
  const listMergeCommits = ctx.listMergeCommits
  if (!task.baseCommit || typeof listMergeCommits !== 'function') return null
  let read: ReleaseMergeRangeRead
  try {
    read = await listMergeCommits(binding, { base: task.baseCommit, merge: task.mergeSha, head: task.versionPrHeadSha })
  } catch (error) {
    ctx.log(`release ${task.taskId}: merge range read failed: ${redactedError(error)}`)
    return await ctx.save(task, { error: redactedError(error) })
  }
  if (!read?.ok) {
    return await ctx.pause(task, `the merged commit range could not be verified: ${read?.error ?? 'unknown error'}`, resumeState)
  }
  const extra = read.commits ?? []
  if (extra.length > 0) {
    const sample = extra.slice(0, 3).map(commit => String(commit.message ?? '').split('\n')[0].trim()).join('; ')
    return await ctx.pause(task,
      `the base branch advanced after the confirmed base ${String(task.baseCommit).slice(0, 12)} (${sample}); confirm a new release`, resumeState)
  }
  return null
}

/**
 * State `verifying`: prove the merge commit and target before the tag is created.
 */
export async function advanceVerifying(ctx: ReleaseContext, binding: ReleaseBinding, task: ReleaseTask): Promise<ReleaseTask> {
  const forge = ctx.forgeFor(binding)
  const repository = binding.project.repository
  if (binding.policy?.release === false) {
    return await ctx.pause(task, 'release is disabled for this workspace', 'verifying')
  }
  let current = task
  // Re-prove ownership on every path (including a retry that resumes this
  // stage directly): the merged PR must still match the creation receipt's
  // repository, target branch and head commit.
  const mergedPr = await viewTaskPr(ctx, binding, current)
  if (mergedPr === undefined) return await ctx.save(current, { error: 'version PR view failed' })
  if (!mergedPr || !ownsVersionPr(ctx, current, mergedPr, binding)) {
    if (mergedPr && headPushPending(ctx, current, mergedPr.headRefOid)) {
      return await ctx.save(current, { error: 'waiting for the repair push receipt' })
    }
    return await ctx.pause(current,
      `version PR #${current.versionPrNumber} is not proven to belong to this release task`, 'verifying')
  }
  if (mergedPr.headRefOid) current = await ctx.save(current, { versionPrHeadSha: mergedPr.headRefOid })
  const ownership = await proveVersionPr(ctx, binding, current)
  if (!ownership.ok) {
    if (ownership.fetchFailed) return await ctx.save(current, { error: ownership.reason })
    return await ctx.pause(current, ownership.reason, 'verifying')
  }
  // Read the merged version PR's current description for the release-notes
  // block (after ownership is proven, before any tag or Release write).
  const notesPatch = applyPrNotes(current, mergedPr.body, ctx.log)
  if (Object.keys(notesPatch).length > 0) current = await ctx.save(current, notesPatch)
  if (!current.versionPrHead || !current.versionPrBase) {
    current = await ctx.save(current, {
      ...(current.versionPrHead ? {} : { versionPrHead: ownership.head }),
      ...(current.versionPrBase ? {} : { versionPrBase: ownership.base }),
    })
  }
  const read = await readMergeSha(ctx, binding, current)
  current = read.task
  if (!('mergeSha' in read)) return current
  const mergeSha = read.mergeSha
  let tags: readonly TagResult[]
  try {
    tags = await forge.listTags(repository)
  } catch (error) {
    return await ctx.save(current, { error: redactedError(error) })
  }
  const existing = tags.find(tag => tag.name === current.targetTag)
  // The release validation for the merged commit must explicitly pass before
  // a tag or Release is created. Missing CI (`none`) is never inferred to be
  // a pass after a timeout, and a partial or failed read is `unknown` and
  // waits for a re-check; both never tag.
  const ci = await applyCiState(ctx, binding, current, 'verifying')
  if ('task' in ci) return ci.task
  const scope = await checkMergeRange(ctx, binding, current, 'verifying')
  if (scope) return scope
  if (existing) {
    if (!existing.sha) {
      return await ctx.pause(current, `tag ${current.targetTag} already exists and its commit cannot be read`, 'verifying')
    }
    if (existing.sha !== mergeSha) {
      return await ctx.pause(current, `tag ${current.targetTag} already points at another commit`, 'verifying')
    }
    const tagged = await ctx.save(current, {
      state: 'tagged', tagSha: mergeSha, ciState: ci.state, error: undefined, tagCreatePending: undefined,
    })
    return await finishRelease(ctx, binding, tagged)
  }
  const latest = latestTaggedVersion(tags)
  if (latest !== null && compareVersions(current.targetVersion, latest) <= 0) {
    return await ctx.pause(current, `target version ${current.targetVersion} is not above the latest tag ${formatTag(latest)}`, 'verifying')
  }
  try {
    await forge.createTag(repository, { name: current.targetTag, sha: mergeSha })
  } catch (error) {
    // The tag may have been created on the remote even though the response
    // was lost. Keep the task pending a remote check: the next tick or a
    // cancel must read the remote tag before deciding.
    return await ctx.save(current, { error: redactedError(error), tagCreatePending: true })
  }
  const tagged = await ctx.save(current, {
    state: 'tagged', tagSha: mergeSha, ciState: ci.state, error: undefined, tagCreatePending: undefined,
  })
  return await finishRelease(ctx, binding, tagged)
}

/**
 * State `tagged`: create the platform Release for the tagged commit
 * (idempotent). The remote tag is re-read before every Release write: a moved
 * or missing tag pauses the task and is never recreated, moved or released.
 */
export async function finishRelease(ctx: ReleaseContext, binding: ReleaseBinding, task: ReleaseTask): Promise<ReleaseTask> {
  const forge = ctx.forgeFor(binding)
  const repository = binding.project.repository
  const current = task
  if (current.state === 'released') return current
  if (binding.policy?.release === false) {
    return await ctx.pause(current, 'release is disabled for this workspace', 'tagged')
  }
  let tags: readonly TagResult[]
  try {
    tags = await forge.listTags(repository)
  } catch (error) {
    return await ctx.save(current, { error: redactedError(error) })
  }
  const remote = (tags ?? []).find(tag => tag.name === current.targetTag)
  if (!remote) {
    return await ctx.pause(current, `tag ${current.targetTag} no longer exists on the remote`, 'tagged')
  }
  if (!remote.sha) {
    return await ctx.pause(current, `tag ${current.targetTag} exists and its commit cannot be read`, 'tagged')
  }
  if (remote.sha !== (current.tagSha ?? current.mergeSha)) {
    return await ctx.pause(current, `tag ${current.targetTag} points at another commit`, 'tagged')
  }
  const ci = await applyCiState(ctx, binding, current, 'tagged')
  if ('task' in ci) return ci.task
  const scope = await checkMergeRange(ctx, binding, current, 'tagged')
  if (scope) return scope
  let release: ReleaseResult | null = null
  try {
    release = await forge.findRelease(repository, current.targetTag)
  } catch (error) {
    ctx.log(`release ${current.taskId}: release lookup failed: ${redactedError(error)}`)
  }
  if (!release) {
    try {
      release = await forge.createRelease(repository, {
        tag: current.targetTag, title: `Release ${current.targetTag}`, notes: current.notes ?? '', sha: current.mergeSha,
      })
    } catch (error) {
      try { release = await forge.findRelease(repository, current.targetTag) } catch { release = null }
      if (!release) {
        ctx.log(`release ${current.taskId}: release failed: ${redactedError(error)}`)
        return await ctx.save(current, { state: 'tagged', error: redactedError(error) })
      }
    }
  }
  return await ctx.save(current, { state: 'released', releaseUrl: release?.url ?? current.releaseUrl ?? null, error: undefined })
}
