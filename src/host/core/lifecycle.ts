// The service lifecycle: start, stop and the config-driven timers, including the drain that
// must finish before the storage domain closes (ADR 0037).
import { CANCEL_CAUSE } from './cancel-cause.ts'
import { sameValue } from './runtime-config.ts'
import { redact } from '../util/redact.ts'
import { errorText } from './session-host.ts'
import type { AssemblyApi } from './assembly.ts'
import type { AdapterLookup } from './bindings.ts'
import type { EventPoller } from './poller.ts'
import type { ReadinessWatcher } from './processed.ts'
import type { Binding, BotBinding, Run } from './records.ts'
import type { RuntimeConfig, WorkspaceRow } from './runtime-config.ts'
import type { Runner } from './runner/types.ts'
import type { SessionArchive } from './session-archive.ts'
import type { SessionRegistry } from './session-registry.ts'
import type { ServiceFlags, ServiceState, TimerHandle } from './service-state.ts'
import type { StorageDomain } from '../store/repo.ts'

/** What the assembly root hands this module. */
export interface LifecycleDeps {
  /** The IM adapters of this process, keyed by platform. */
  adapters: AdapterLookup
  clearIntervalFn: ServiceClearInterval
  /** The opened storage domain `stop()` closes last, after every drain. */
  domain: ClosableStorageDomain
  log: (message: string) => void
  poller: Pick<EventPoller, 'poll' | 'stop'>
  readiness: Pick<ReadinessWatcher, 'poll' | 'stop'>
  repo: LifecycleStore
  runner: Pick<Runner, 'beginShutdown'>
  runtime: Pick<RuntimeConfig, 'pollIntervalMs' | 'readinessPollMs' | 'workspaces'>
  sessionArchive: Pick<SessionArchive, 'stop' | 'sync'>
  sessions: SessionRegistry
  setIntervalFn: ServiceSetInterval
  state: ServiceState
  flags: ServiceFlags
  api: Pick<
    AssemblyApi,
    | 'deliverFinishedTasks'
    | 'drainBackgroundTasks'
    | 'handleInbound'
    | 'policyForRow'
    | 'pump'
    | 'recoverInterrupted'
    | 'replayPendingInbound'
    | 'resumeInterruptedByShutdown'
    | 'resumeTasksAfterShutdown'
    | 'retryOutbox'
    | 'runInBackground'
    | 'scheduleReclaim'
    | 'syncBindings'
    | 'tickEpics'
    | 'tickReleases'
  >
}

/** The clock seam a test injects in place of `setInterval`/`clearInterval`. */
export type ServiceSetInterval = (callback: () => void, ms: number) => TimerHandle
export type ServiceClearInterval = (handle: TimerHandle) => void

/**
 * The storage this module touches: the bindings and bots the timers walk, and
 * the Runs `stop()` marks as interrupted by the planned stop.
 */
export interface LifecycleStore {
  bindings: {
    put(key: string, value: Binding): Promise<void>
  }
  runs: {
    put(key: string, value: Run): Promise<void>
  }
  bots: {
    entries(): IterableIterator<[string, BotBinding]>
  }
  allBindings(): Binding[]
  botOf(botId: string): BotBinding | undefined
  queuedRuns(workspaceId: string): Run[]
  runOf(runId: string): Run | undefined
}

/** The lifecycle verbs the service exposes to the root and the event listeners. */
export interface Lifecycle {
  applyRuntimeConfig(): Promise<void>
  refreshBindingPolicies(): Promise<void>
  schedulePollTimers(): { readinessPollMs: number, pollIntervalMs: number, releasePollMs: number }
  start(): Promise<void>
  stop(): Promise<void>
}

/**
 * The storage domain as this module releases it. `StorageDomain` in
 * `store/repo.ts` names only the tables a reader opens, while the host's opened
 * domain also closes; `stop()` is the one place that close happens, so the verb
 * is declared here instead of widening that read-only view for every reader.
 */
export type ClosableStorageDomain = StorageDomain & { close(): Promise<void> }

export function createLifecycle({
  adapters, clearIntervalFn, domain, log, poller, readiness, repo, runner, runtime,
  sessionArchive, sessions, setIntervalFn, state, flags, api,
}: LifecycleDeps): Lifecycle {
  /**
   * Recreate the three config-driven timers from the current intervals.
   *
   * One helper serves both `start()` and a live config save, so a changed
   * interval is in force immediately instead of after the old timer fires. The
   * fixed-rate retry timer and the release timer are not config-driven and stay
   * untouched.
   */
  function schedulePollTimers(): { readinessPollMs: number, pollIntervalMs: number, releasePollMs: number } {
    const readinessPollMs = runtime.readinessPollMs()
    if (state.readinessTimer) { clearIntervalFn(state.readinessTimer); state.readinessTimer = null }
    if (readinessPollMs > 0) {
      state.readinessTimer = setIntervalFn(() => {
        api.runInBackground('readiness poll', () => readiness.poll())
        api.runInBackground('epic tick', api.tickEpics)
      }, readinessPollMs)
      state.readinessTimer?.unref?.()
    }
    const releasePollMs = readinessPollMs > 0 ? readinessPollMs : runtime.pollIntervalMs()
    const pollIntervalMs = runtime.pollIntervalMs()
    if (state.pollTimer) { clearIntervalFn(state.pollTimer); state.pollTimer = null }
    if (pollIntervalMs > 0) {
      state.pollTimer = setIntervalFn(() => { api.runInBackground('poll', () => poller.poll()) }, pollIntervalMs)
      state.pollTimer?.unref?.()
    }
    if (state.reclaimTimer) { clearIntervalFn(state.reclaimTimer); state.reclaimTimer = null }
    if (releasePollMs > 0) {
      state.reclaimTimer = setIntervalFn(() => { api.scheduleReclaim() }, releasePollMs)
      state.reclaimTimer?.unref?.()
    }
    return { readinessPollMs, pollIntervalMs, releasePollMs }
  }

  /**
   * Rewrite every binding's policy from the current config, leaving the
   * project, the bot and the authorization grants alone: only the runtime
   * parameters changed, so nothing needs rebinding.
   *
   * Running code reads `binding.policy.X` on its next use, so an in-flight Run
   * is never interrupted and the new value applies to the next decision.
   */
  async function refreshBindingPolicies(): Promise<void> {
    const rows = new Map<string, WorkspaceRow>()
    for (const row of runtime.workspaces()) {
      if (typeof row?.workspacePath === 'string') rows.set(row.workspacePath, row)
    }
    for (const binding of repo.allBindings()) {
      const row = rows.get(binding.workspacePath)
      if (!row) continue
      const policy = api.policyForRow(row)
      if (sameValue(policy, binding.policy)) continue
      // `createdAt` is part of the identity of the binding; a retune keeps it.
      await repo.bindings.put(binding.workspaceId, { ...binding, policy })
    }
  }

  /**
   * Apply a save that changed only volatile fields, in place: rebind nothing,
   * reload nothing, interrupt nothing. The Loader calls this through
   * `loader/volatile-update` when it committed such a save.
   */
  async function applyRuntimeConfig(): Promise<void> {
    await refreshBindingPolicies()
    // Timers only exist once the service started; before that `start()` is what
    // arms them, from the same current values.
    if (!flags.started) return
    schedulePollTimers()
    sessionArchive.sync()
    // A raised concurrency cap frees a slot nobody else is waiting on, so wake
    // the queue now instead of leaving it to the next unrelated event.
    for (const binding of repo.allBindings()) {
      if (binding.enabled === false) continue
      api.pump(binding.workspaceId)
    }
  }

  async function start(): Promise<void> {
    await api.syncBindings()
    await api.recoverInterrupted()
    await api.resumeInterruptedByShutdown()
    await api.resumeTasksAfterShutdown()
    try { await readiness.poll() } catch (error) { log(`readiness poll failed: ${redact(errorText(error))}`) }
    state.retryTimer = setIntervalFn(() => {
      api.runInBackground('outbox retry', api.retryOutbox)
      api.runInBackground('inbound replay', api.replayPendingInbound)
      // Retry Runs deferred because their Session was held.
      api.runInBackground('deferred run retry', async () => {
        for (const binding of repo.allBindings()) {
          if (binding.enabled === false) continue
          if (repo.queuedRuns(binding.workspaceId).some(run => run.deferredUntil)) api.pump(binding.workspaceId)
        }
      })
    }, 15000)
    state.retryTimer.unref?.()
    await api.tickReleases()
    await api.tickEpics()
    // From here on a live save may reschedule the timers.
    flags.started = true
    const { pollIntervalMs } = schedulePollTimers()
    if (pollIntervalMs > 0) api.runInBackground('poll', () => poller.poll())
    // Idempotent, and the same call a live save makes when the switch flips.
    sessionArchive.sync()
    // start IM adapters for enabled bots
    for (const bot of [...repo.bots.entries()].map(([, v]) => v)) {
      if (!bot.enabled) continue
      const adapter = adapters.get(bot.platform)
      if (!adapter) continue
      state.imByBot.set(bot.botId, { bot, adapter })
      // The adapter does not await its inbound callback: run it through the
      // tracked background path so stop() drains it before the domain closes.
      await adapter.start(bot, msg => api.runInBackground('inbound handling', async () => await api.handleInbound(msg), { keepWhileStopping: true }))
    }
    // Tasks whose Run ended without reporting (a crash before the result was
    // delivered) tell their conversation now; then messages received before
    // shutdown, orphaned by a restart or waiting for a retry are dispatched
    // into their conversation's Session.
    await api.deliverFinishedTasks()
    await api.replayPendingInbound()
    for (const binding of repo.allBindings()) {
      if (!binding.enabled) continue
      api.pump(binding.workspaceId)
    }
  }

  async function stop(): Promise<void> {
    flags.stopping = true
    flags.started = false
    // No further reload should wait on this stopping instance's idle window.
    for (const resolve of [...state.idleWaiters]) {
      state.idleWaiters.delete(resolve)
      resolve()
    }
    sessionArchive.stop()
    if (state.retryTimer) { clearIntervalFn(state.retryTimer); state.retryTimer = null }
    if (state.readinessTimer) { clearIntervalFn(state.readinessTimer); state.readinessTimer = null }
    if (state.releaseTimer) { clearTimeout(state.releaseTimer); state.releaseTimer = null }
    if (state.pollTimer) { clearIntervalFn(state.pollTimer); state.pollTimer = null }
    if (state.reclaimTimer) { clearIntervalFn(state.reclaimTimer); state.reclaimTimer = null }
    // Cancel and drain the background loops before the storage domain closes:
    // a round still in flight here would otherwise fail against a closed
    // domain and its rejection would reach the host's process-level handler,
    // exiting the whole DSH process on a mere configuration save (issue #217).
    // Both drains are bounded, so a stuck platform request delays the reload
    // instead of hanging it.
    await Promise.allSettled([poller.stop(), readiness.stop()])
    try { state.offDisposed?.() } catch {}
    state.offDisposed = null
    try { state.offVolatile?.() } catch {}
    state.offVolatile = null
    try { state.offUnattendedQuestions?.() } catch {}
    state.offUnattendedQuestions = null
    for (const [id] of state.imByBot) {
      const adapter = adapters.get(repo.botOf(id)?.platform)
      try { await adapter?.stop(id) } catch {}
    }
    // Stop every active temporary Session: cancel its turn and wait for the
    // shared lifecycle to settle it. The runner records the Run as
    // interruptedBy=shutdown; the Runs this process is executing are also
    // marked here so one that does not settle before the timeout still
    // resumes after the planned reload instead of being treated as a crash.
    // Another process's Run is not ours to mark.
    runner.beginShutdown()
    for (const runId of state.inFlight.keys()) {
      const run = repo.runOf(runId)
      if (run?.status === 'running' && run.interruptedBy !== 'shutdown') {
        await repo.runs.put(run.runId, { ...run, interruptedBy: 'shutdown' })
      }
    }
    const sessionDones: Promise<unknown>[] = []
    for (const entry of sessions.values()) {
      if (entry.done) sessionDones.push(entry.done)
      try { entry.agent?.cancel?.(CANCEL_CAUSE.shutdown()) } catch {}
    }
    if (state.inFlight.size > 0 || sessionDones.length > 0) {
      await Promise.race([
        Promise.allSettled([...state.inFlight.values(), ...sessionDones]),
        new Promise(resolve => setTimeout(resolve, 5000)),
      ])
    }
    // Session turns end by abandoning, but a round they started can still be
    // awaiting a platform reply (an IM receipt, a release tick). Wait for those
    // too: a write they make after `domain.close()` would be lost, and a lost
    // receipt is replayed as a second reply to the user (issue #217 review).
    await api.drainBackgroundTasks()
    await domain.close()
  }

  return { applyRuntimeConfig, refreshBindingPolicies, schedulePollTimers, start, stop }
}
