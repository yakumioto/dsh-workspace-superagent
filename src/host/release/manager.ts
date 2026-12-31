// The release manager: one assembly point for the release task's durable state
// machine. It owns the per-project serialization queue, the task record writes
// and the command surface (confirm, tick, retry, cancel, status); the stage
// decisions live in the modules beside it.
//
// A task's durable record (preparing -> pr_open -> verifying -> tagged ->
// released, or paused/cancelled) guards every external write so a retry or a
// restart never recomputes the target version, never moves an existing tag and
// never tags a commit that failed verification.
import { newId } from '../util/ids.ts'
import { redact } from '../util/redact.ts'
import { releaseNotes } from './notes.ts'
import { reconcileCreation } from './pr-identity.ts'
import { advanceVerifying, finishRelease } from './publish.ts'
import {
  NO_TAG_BASELINE, bumpFromCommits, bumpVersion, compareVersions, formatTag, isReleaseTaskInFlight,
  isReleaseTaskOpen, latestVersionTag, releaseBranchFor, sameReleaseProject,
} from './state.ts'
import { errorMessage, redactedError, storedTaskState } from './shared.ts'
import { advancePreparing, advancePrOpen, handlePrEvent } from './version-pr.ts'
import type { PolledEvent } from '../forge/poll-events.ts'
import type { TagResult } from '../forge/index.ts'
import type { ReleaseTask } from '../core/records.ts'
import type {
  ReleaseBinding, ReleaseContext, ReleaseDeps, ReleaseProjectRef, ReleaseReply, ReleaseTaskPatch,
  ReleaseTaskSummary,
} from './shared.ts'

/** The release task's command surface, as the core and the IM commands use it. */
export interface ReleaseManager {
  /** Ask to release: compute and freeze the target version, then start the version PR Run. */
  request(binding: ReleaseBinding): Promise<ReleaseReply>
  /** Advance every open task of the workspace's repository (called by the service timer). */
  tick(binding: ReleaseBinding): Promise<ReleaseTaskSummary[]>
  /** Resume a paused task at the stage it paused at. */
  retry(binding: ReleaseBinding, taskId?: string | null): Promise<ReleaseReply>
  /** Cancel an unfinished task whose tag does not exist yet. */
  cancel(binding: ReleaseBinding, taskId?: string | null): Promise<ReleaseReply>
  /** The task shown for a project on status. */
  status(binding: ReleaseBinding): ReleaseTaskSummary | null
  /** The task the status panel shows: the open one, else the most recent. */
  displayedTask(binding: ReleaseBinding): ReleaseTask | null
  /** The task holding the project's release lock, if any. */
  blockingTask(binding: ReleaseBinding): ReleaseTask | null
  /** Take over a version PR CI failure by scheduling one repair Run. */
  handlePrEvent(binding: ReleaseBinding, event: PolledEvent): Promise<ReleaseReply>
}

/**
 * Create the release manager for one plugin instance. The per-project queue and
 * the task helpers are this manager's own closure state: two managers never
 * share them, and the storage record stays the only durable truth.
 */
export function createReleaseManager({
  repo, forgeFor, now = () => Date.now(), log = () => {}, startVersionRun = null, listCommits = null,
  listMergeCommits = null, cancelVersionRuns = null,
}: ReleaseDeps): ReleaseManager {
  // One release-state mutation at a time per project (forge, host and
  // repository): two workspaces bound to the same project share the lock, so
  // concurrent confirms, ticks and retries serialize on the same identity the
  // "one task per project" check uses.
  const queues = new Map<string, Promise<unknown>>()
  function projectKey(project: ReleaseProjectRef | undefined): string {
    return [project?.forge ?? '', project?.host ?? '', project?.repository ?? ''].join(':')
  }
  function serialize<T>(binding: ReleaseBinding, work: () => Promise<T>): Promise<T> {
    const key = projectKey(binding.project)
    const prior = queues.get(key) ?? Promise.resolve()
    const next = prior.then(work)
    queues.set(key, next.catch(() => {}))
    return next
  }
  function stamp(): string {
    return new Date(now()).toISOString()
  }

  /** Release tasks of one workspace and project, oldest first. */
  function tasksOf(binding: ReleaseBinding): ReleaseTask[] {
    return repo.releaseTasksOfWorkspace(binding.workspaceId)
      .filter(task => sameReleaseProject(task, binding.project))
      .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) || String(a.taskId).localeCompare(String(b.taskId)))
  }

  /**
   * The task that currently holds the project's release lock, if any. The
   * lock is per project (repository), not per workspace: two workspaces bound
   * to the same repository share the one in-progress release task.
   */
  function blockingTask(binding: ReleaseBinding): ReleaseTask | null {
    return repo.releaseTasksOfRepository(binding.project.repository)
      .filter(task => sameReleaseProject(task, binding.project))
      .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')))
      .find(task => isReleaseTaskOpen(task.state)) ?? null
  }

  /**
   * The task shown for a project on status: the open task if any, otherwise
   * the most recently created task (history).
   */
  function displayedTask(binding: ReleaseBinding): ReleaseTask | null {
    const blocking = blockingTask(binding)
    if (blocking) return blocking
    return tasksOf(binding).at(-1) ?? null
  }

  async function save(task: ReleaseTask, patch: ReleaseTaskPatch): Promise<ReleaseTask> {
    const current = repo.releaseTasks.get(task.taskId) ?? task
    const next: ReleaseTask = { ...current, ...patch, updatedAt: stamp() }
    await repo.releaseTasks.put(next.taskId, next)
    return next
  }

  async function pause(task: ReleaseTask, reason: string, resumeState?: string): Promise<ReleaseTask> {
    return await save(task, {
      state: 'paused', resumeState: resumeState ?? task.state, error: redact(String(reason ?? 'release paused')),
    })
  }

  function summary(task: ReleaseTask): ReleaseTaskSummary {
    return {
      taskId: task.taskId,
      state: task.state,
      currentVersion: task.currentVersion ?? NO_TAG_BASELINE,
      ...(task.currentTag ? { currentTag: task.currentTag } : {}),
      targetVersion: task.targetVersion,
      targetTag: task.targetTag,
      ...(task.bump ? { bump: task.bump } : {}),
      ...(task.versionPrBranch ? { versionPrBranch: task.versionPrBranch } : {}),
      ...(task.versionPrNumber !== undefined ? { versionPrNumber: task.versionPrNumber } : {}),
      ...(task.mergeSha ? { mergeSha: task.mergeSha } : {}),
      ...(task.releaseUrl ? { url: task.releaseUrl } : {}),
      ...(task.error ? { error: task.error } : {}),
    }
  }

  const ctx: ReleaseContext = {
    repo, forgeFor, now, log, startVersionRun, listCommits, listMergeCommits, cancelVersionRuns,
    save, pause, summary, tasksOf, blockingTask, serialize,
  }

  /** Ask to release: everything is serialized per project, like every other write. */
  function request(binding: ReleaseBinding): Promise<ReleaseReply> {
    return serialize(binding, () => requestNow(ctx, binding))
  }

  /**
   * Advance every open release task of the workspace's repository. Called by
   * the service timer; returns a summary per touched task.
   */
  function tick(binding: ReleaseBinding): Promise<ReleaseTaskSummary[]> {
    if (binding.policy?.release === false) return Promise.resolve([])
    return serialize(binding, async () => {
      const out: ReleaseTaskSummary[] = []
      for (const task of tasksOf(binding)) {
        if (!isReleaseTaskInFlight(task.state)) continue
        let result: ReleaseTask
        try {
          result = await advanceTask(ctx, binding, task)
        } catch (error) {
          log(`release ${task.taskId}: tick failed: ${redactedError(error)}`)
          result = await save(task, { error: redactedError(error) })
        }
        out.push(summary(result))
      }
      return out
    })
  }

  /**
   * Resume a `paused` task. The frozen target version never changes: a
   * paused task resumes the exact stage it paused at. A human retry resets the
   * Worker retry budget for the version PR stage.
   */
  function retry(binding: ReleaseBinding, taskId: string | null = null): Promise<ReleaseReply> {
    return serialize(binding, () => retryNow(ctx, binding, taskId))
  }

  /**
   * Cancel an unfinished task. A task whose tag already exists cannot be
   * cancelled: that would leave a release half done and invite a second tag.
   */
  function cancel(binding: ReleaseBinding, taskId: string | null = null): Promise<ReleaseReply> {
    return serialize(binding, () => cancelNow(ctx, binding, taskId))
  }

  function status(binding: ReleaseBinding): ReleaseTaskSummary | null {
    const task = displayedTask(binding)
    return task ? summary(task) : null
  }

  return {
    request, tick, retry, cancel, status, displayedTask, blockingTask,
    handlePrEvent: (binding, event) => handlePrEvent(ctx, binding, event),
  }
}

/** Ask to release: compute and freeze the target version, then start the version PR Run. */
async function requestNow(ctx: ReleaseContext, binding: ReleaseBinding): Promise<ReleaseReply> {
  if (binding.policy?.release === false) return { ok: false, reason: 'disabled' }
  const blocking = ctx.blockingTask(binding)
  if (blocking) return { ok: false, reason: 'in-progress', task: ctx.summary(blocking) }
  const listCommits = ctx.listCommits
  if (typeof listCommits !== 'function') return { ok: false, reason: 'unavailable' }
  const forge = ctx.forgeFor(binding)
  const repository = binding.project.repository
  let tags: readonly TagResult[]
  try {
    tags = await forge.listTags(repository)
  } catch (error) {
    ctx.log(`release: tag list failed: ${redactedError(error)}`)
    return { ok: false, reason: 'error', error: redactedError(error) }
  }
  const latestTag = latestVersionTag(tags)
  const latestVersion = latestTag?.version ?? NO_TAG_BASELINE
  let read
  try {
    read = await listCommits(binding, { sinceSha: latestTag?.sha ?? null, sinceTag: latestTag?.name ?? null })
  } catch (error) {
    ctx.log(`release: commit read failed: ${redactedError(error)}`)
    return { ok: false, reason: 'error', error: redactedError(error) }
  }
  const commits = Array.isArray(read?.commits) ? read.commits : []
  const base = { currentVersion: latestVersion, ...(latestTag ? { currentTag: latestTag.name } : {}) }
  if (commits.length === 0) return { ok: false, reason: 'no-changes', ...base }
  const bump = bumpFromCommits(commits)
  if (bump === 'none') return { ok: false, reason: 'no-bump', ...base }
  const targetVersion = bumpVersion(latestVersion, bump)
  const targetTag = formatTag(targetVersion)
  if (!targetVersion || compareVersions(targetVersion, latestVersion) <= 0) {
    return { ok: false, reason: 'invalid-target', targetVersion, targetTag, ...base }
  }
  if (tags.some(tag => tag.name === targetTag)) {
    return { ok: false, reason: 'tag-taken', targetVersion, targetTag, ...base }
  }
  const at = new Date(ctx.now()).toISOString()
  const generatedNotes = releaseNotes({ tag: targetTag, commits })
  const task: ReleaseTask = {
    taskId: newId('release'),
    workspaceId: binding.workspaceId,
    forge: binding.project.forge,
    host: binding.project.host,
    repository,
    baseBranch: binding.policy?.baseBranch ?? 'main',
    state: 'preparing',
    currentVersion: latestVersion,
    ...(latestTag ? { currentTag: latestTag.name } : {}),
    targetVersion,
    targetTag,
    bump,
    notes: generatedNotes,
    generatedNotes,
    notesSource: 'commits',
    ...(read.baseCommit ? { baseCommit: read.baseCommit } : {}),
    versionPrBranch: releaseBranchFor(targetVersion),
    createdAt: at,
    updatedAt: at,
  }
  await ctx.repo.releaseTasks.put(task.taskId, task)
  ctx.log(`release ${task.taskId}: target ${targetTag} (${bump}) from ${latestTag?.name ?? 'no tag'}`)
  const advanced = await advanceTask(ctx, binding, task)
  return { ok: true, task: ctx.summary(advanced), record: advanced }
}

/** One advance of the task through its state machine, dispatching on the stored state. */
function advanceTask(ctx: ReleaseContext, binding: ReleaseBinding, task: ReleaseTask): Promise<ReleaseTask> {
  if (task.state === 'preparing') return advancePreparing(ctx, binding, task)
  if (task.state === 'pr_open') return advancePrOpen(ctx, binding, task)
  if (task.state === 'verifying') return advanceVerifying(ctx, binding, task)
  if (task.state === 'tagged') return finishRelease(ctx, binding, task)
  return Promise.resolve(task)
}

async function retryNow(ctx: ReleaseContext, binding: ReleaseBinding, taskId: string | null): Promise<ReleaseReply> {
  if (binding.policy?.release === false) return { ok: false, reason: 'disabled' }
  const task = taskId
    ? ctx.repo.releaseTasks.get(String(taskId))
    : ctx.tasksOf(binding).find(item => item.state === 'paused')
  if (!task || task.workspaceId !== binding.workspaceId || !sameReleaseProject(task, binding.project)) {
    return { ok: false, reason: 'not-found' }
  }
  if (task.state === 'tagged') {
    // A tag whose Release creation failed may be retried directly; the
    // remote tag and CI are re-checked before the Release is created.
    const current = await finishRelease(ctx, binding, task)
    return { ok: true, task: ctx.summary(current), record: current }
  }
  if (task.state !== 'paused') return { ok: false, reason: 'not-paused', task: ctx.summary(task) }
  const resumeState = storedTaskState(task.resumeState ?? 'verifying')
  const patch: ReleaseTaskPatch = { state: resumeState, resumeState: undefined, error: undefined }
  if (resumeState === 'preparing') {
    // Never clear the original Run id here: the retry first reconciles that
    // Run's creation intent/receipt so a late receipt is still associated
    // with this task. Only after the original Run is proven not to have
    // created the PR does a new Worker Run start.
    patch.versionPrAttempts = 0
    // A retry keeps the original Run id (so a late receipt can still be
    // associated) but drops the stale PR facts of a closed or unproven PR;
    // the next advance re-adopts the proven PR or records the new one.
    patch.versionPrNumber = undefined
    patch.versionPrHead = undefined
    patch.versionPrBase = undefined
    patch.versionPrHeadSha = undefined
    patch.versionPrAuthorizedHead = undefined
    patch.tagCreatePending = undefined
    await reconcileCreation(ctx, binding, task, { adopt: true })
  }
  let current = await ctx.save(task, patch)
  current = await advanceTask(ctx, binding, current)
  return { ok: true, task: ctx.summary(current), record: current }
}

async function cancelNow(ctx: ReleaseContext, binding: ReleaseBinding, taskId: string | null): Promise<ReleaseReply> {
  let task = taskId
    ? ctx.repo.releaseTasks.get(String(taskId))
    : ctx.blockingTask(binding)
  if (!task || task.workspaceId !== binding.workspaceId || !sameReleaseProject(task, binding.project)) {
    return { ok: false, reason: 'not-found' }
  }
  if (task.state === 'released' || task.state === 'cancelled') {
    return { ok: false, reason: 'not-open', task: ctx.summary(task) }
  }
  // A task that has not created its own tag may be ended by a human at any
  // stage (including a merged version PR whose verification is stuck, for
  // example CI that never finishes). The existing tag and the error record
  // stay untouched; only a task that created its own tag is too late.
  const tagged = task.state === 'tagged' || Boolean(task.tagSha)
  if (tagged) return { ok: false, reason: 'too-late', task: ctx.summary(task) }
  if (task.tagCreatePending) {
    // The tag creation result was unknown: check the remote tag before
    // ending the task. A tag pointing at the verified merge commit means
    // the release must be completed, never cancelled or duplicated.
    const forge = ctx.forgeFor(binding)
    const current = task
    let tags: readonly TagResult[]
    try {
      tags = await forge.listTags(binding.project.repository)
    } catch (error) {
      const pending = await ctx.save(current, {
        error: redact(`tag ${task.targetTag} creation outcome is unknown and the remote tag could not be read: ${errorMessage(error)}`),
      })
      return { ok: false, reason: 'tag-unverified', task: ctx.summary(pending) }
    }
    const remote = (tags ?? []).find(tag => tag.name === current.targetTag)
    if (remote?.sha && task.mergeSha && remote.sha === task.mergeSha) {
      const restored = await ctx.save(task, {
        state: 'tagged', tagSha: task.mergeSha, tagCreatePending: undefined, error: undefined,
      })
      const finished = await finishRelease(ctx, binding, restored)
      return { ok: false, reason: 'too-late', task: ctx.summary(finished), record: finished }
    }
    if (remote) {
      const conflict = await ctx.save(task, {
        state: 'paused', resumeState: task.state === 'paused' ? (task.resumeState ?? 'verifying') : 'verifying',
        tagCreatePending: undefined,
        error: redact(`tag ${task.targetTag} already points at another commit`),
      })
      return { ok: false, reason: 'tag-conflict', task: ctx.summary(conflict), record: conflict }
    }
    // The remote has no such tag: the creation did not happen and the task
    // can be cancelled safely.
    task = await ctx.save(task, { tagCreatePending: undefined })
  }
  const saved = await ctx.save(task, { state: 'cancelled', resumeState: undefined })
  const cancelVersionRuns = ctx.cancelVersionRuns
  if (typeof cancelVersionRuns === 'function') {
    try {
      await cancelVersionRuns(task)
    } catch (error) {
      ctx.log(`release ${task.taskId}: cancelling the version PR run failed: ${redactedError(error)}`)
    }
  }
  return { ok: true, task: ctx.summary(saved), record: saved }
}
