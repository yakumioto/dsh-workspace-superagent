// The release tick: waking the release manager while a task still has external work
// (version PR, merge verification, tag or Release) to finish.
import { CANCEL_CAUSE } from '../core/cancel-cause.ts'
// The two pure predicates live in `./state.ts`; importing them through the
// `./release.ts` entry would make this module depend on the whole release set.
import { isReleaseTaskInFlight, sameReleaseProject } from './state.ts'
import { newId } from '../util/ids.ts'
import { redact } from '../util/redact.ts'
import { errorText } from '../core/session-host.ts'
import type { Run, ReleaseTask, Binding } from '../core/records.ts'
import type { Router } from '../core/router.ts'
import type { ReleaseManager } from './manager.ts'
import type { SessionRegistry } from '../core/session-registry.ts'
import type { ServiceFlags, ServiceState } from '../core/service-state.ts'
import type { AssemblyApi } from '../core/assembly.ts'

/** What the assembly root hands this module. */
export interface ReleaseTickDeps {
  log: (message: string) => void
  releases: Pick<ReleaseManager, 'tick'>
  repo: ReleaseTickStore
  router: Pick<Router, 'finishRun'>
  /** The plugin's own Sessions: a live one answers whether a Run is still executing. */
  sessions: SessionRegistry
  state: Pick<ServiceState, 'releaseTimer'>
  flags: Pick<ServiceFlags, 'stopping'>
  api: Pick<AssemblyApi, 'cancelledReleaseRun' | 'pump' | 'runInBackground'>
}

/** The options one version-PR Run is scheduled with. */
export interface ReleaseTickOptions {
  /** A Run that repairs a failed CI check on the version PR branch. */
  repair?: boolean
}

/**
 * The storage this module touches: the Runs a release task scheduled, the
 * bindings whose projects may still have a task in flight, and that task list.
 */
export interface ReleaseTickStore {
  runs: {
    put(key: string, value: Run): Promise<void>
  }
  allBindings(): Binding[]
  runsOfWorkspace(workspaceId: string): Run[]
  releaseTasksOfWorkspace(workspaceId: string): ReleaseTask[]
}

/** The release-tick verbs the service exposes to the root and the release manager. */
export interface ReleaseTick {
  cancelReleaseRuns(task: ReleaseTask): Promise<void>
  releaseTickDelay(): number
  scheduleReleaseTick(): void
  scheduleVersionRun(binding: Binding, task: ReleaseTask, options?: ReleaseTickOptions): Promise<Run | null>
  tickReleases(): Promise<void>
}

export function createReleaseTick({
  log, releases, repo, router, sessions, state, flags, api,
}: ReleaseTickDeps): ReleaseTick {
  async function cancelReleaseRuns(task: ReleaseTask): Promise<void> {
    for (const run of repo.runsOfWorkspace(task.workspaceId)) {
      if (run.releaseTaskId !== task.taskId) continue
      if (run.status === 'queued') {
        const ended = api.cancelledReleaseRun(run)
        await repo.runs.put(run.runId, ended)
        try { await router.finishRun(run.runId, ended) } catch {}
        continue
      }
      if (run.status === 'running') {
        const live = [...sessions.values()].find(item => item.run?.runId === run.runId)
        try { live?.agent?.cancel?.(CANCEL_CAUSE.interrupt()) } catch {}
      }
    }
    api.pump(task.workspaceId)
  }

  /**
   * Schedule the Worker Run that prepares one release task's version PR. The
   * Run has purpose `release`, works on the fixed `release/vX.Y.Z` branch and
   * has no platform Ticket of its own (the Worker opens the PR).
   */
  async function scheduleVersionRun(binding: Binding, task: ReleaseTask, options: ReleaseTickOptions = {}): Promise<Run | null> {
    if (task.state === 'cancelled') return null
    const active = repo.runsOfWorkspace(binding.workspaceId)
      .find(run => run.releaseTaskId === task.taskId && (run.status === 'queued' || run.status === 'running'))
    if (active) return active
    const run: Run = {
      runId: newId('run'),
      workspaceId: binding.workspaceId,
      ticketId: `release:${task.taskId}`,
      triggerEventIds: [],
      sessionId: '',
      branch: task.versionPrBranch,
      purpose: 'release',
      releaseTaskId: task.taskId,
      ...(options.repair ? { repair: true } : {}),
      status: 'queued',
      startedAt: new Date().toISOString(),
    }
    await repo.runs.put(run.runId, run)
    log(`scheduled ${run.runId} for release ${task.taskId} (${options.repair ? 'CI repair of the version PR' : 'version PR'} on ${task.versionPrBranch})`)
    api.pump(binding.workspaceId)
    return run
  }

  async function tickReleases(): Promise<void> {
    for (const binding of repo.allBindings()) {
      if (binding.enabled === false) continue
      try {
        const results = await releases.tick(binding)
        for (const result of results) {
          if (result.state === 'released') log(`release ${result.targetTag ?? ''} for ${binding.project.repository}: ${result.url ?? 'created'}`)
        }
      } catch (error) { log(`release tick failed: ${redact(errorText(error))}`) }
    }
    scheduleReleaseTick()
  }

  // Wake up periodically while a release task still has work (version PR,
  // merge verification, tag or Release) so it does not wait for a readiness
  // poll cycle.
  function releaseTickDelay(): number {
    let delay = 60000
    for (const binding of repo.allBindings()) {
      if (binding.enabled === false || binding.policy?.release === false) continue
      if (repo.releaseTasksOfWorkspace(binding.workspaceId)
        .some(task => sameReleaseProject(task, binding.project) && isReleaseTaskInFlight(task.state))) {
        delay = Math.min(delay, 15000)
      }
    }
    return Math.max(50, delay)
  }

  function scheduleReleaseTick(): void {
    if (flags.stopping) return
    if (state.releaseTimer) { clearTimeout(state.releaseTimer); state.releaseTimer = null }
    state.releaseTimer = setTimeout(() => { state.releaseTimer = null; api.runInBackground('release tick', tickReleases) }, releaseTickDelay())
    state.releaseTimer.unref?.()
  }

  return { cancelReleaseRuns, releaseTickDelay, scheduleReleaseTick, scheduleVersionRun, tickReleases }
}
