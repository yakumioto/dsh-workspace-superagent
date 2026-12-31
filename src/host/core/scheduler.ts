// The Run pump and the event path: admission of a polled event, the per-workspace queue,
// the idle window a plugin reload waits for, and the background-round drain (ADR 0037).
import { DRAIN_TIMEOUT_MS } from './poller.ts'
import { SYNTHETIC_PR_EVENT_KINDS } from './readiness.ts'
import { errorText, idleHostAgent } from './session-host.ts'
import { isOlderVersion } from './ticket-logic.ts'
import { redact } from '../util/redact.ts'
import type { ReleaseManager } from '../release/manager.ts'
import type { AssemblyApi } from './assembly.ts'
import type { ReadinessWatcher } from './processed.ts'
import type { HostContext } from './ports.ts'
import type { Binding, ReleaseTask, Run, Ticket, TicketSource, WorkEvent } from './records.ts'
import type { HandleResult, Router, RouterEvent, RouterResult } from './router.ts'
import type { Runner, RunStatus } from './runner/types.ts'
import type { SessionRegistry } from './session-registry.ts'
import type { ServiceFlags, ServiceState } from './service-state.ts'

/** What the assembly root hands this module. */
export interface SchedulerDeps {
  ctx: HostContext
  log: (message: string) => void
  readiness: Pick<ReadinessWatcher, 'poll'>
  releases: Pick<ReleaseManager, 'handlePrEvent' | 'tick'>
  repo: SchedulerStore
  router: Pick<Router, 'approveTicket' | 'finishRun' | 'handleEvent' | 'rejectTicket' | 'requeueTicket' | 'reviewTicket'>
  runner: Pick<Runner, 'execute'>
  sessions: SessionRegistry
  worktrees: SchedulerWorktrees
  state: Pick<ServiceState, 'backgroundTasks' | 'conversationQueues' | 'idleWaiters' | 'inFlight'>
  flags: Pick<ServiceFlags, 'stopping'>
  api: Pick<AssemblyApi, 'scheduleReleaseTick' | 'selfLoginFor' | 'tickEpics'>
}

/**
 * The storage this module touches: the Runs the pump starts and ends, the
 * Tickets and release tasks that decide which of them may start, the pending
 * events it re-evaluates and the bindings that name each workspace.
 *
 * The workspace id admits `undefined` because an operator action answers the
 * workspace it acted on only when it acted (`RouterResult.workspaceId` is
 * optional) and a lookup by no workspace simply finds no binding, which is
 * what the pump already did before it looked anything up.
 */
export interface SchedulerStore {
  releaseTasks: {
    get(key: string): ReleaseTask | undefined
  }
  events: {
    get(key: string): WorkEvent | undefined
    put(key: string, value: WorkEvent): Promise<void>
  }
  runs: {
    put(key: string, value: Run): Promise<void>
  }
  tickets: {
    get(key: string): Ticket | undefined
  }
  bindingOf(workspaceId: string | undefined): Binding | undefined
  activeRuns(workspaceId: string | undefined): Run[]
  queuedRuns(workspaceId: string | undefined): Run[]
  pendingEventsOf(workspaceId: string | undefined): WorkEvent[]
  runOf(runId: string): Run | undefined
  ticketOf(
    workspaceId: string | undefined,
    repository: string,
    objectType: WorkEvent['objectType'],
    number: WorkEvent['number'],
  ): Ticket | undefined
}

/**
 * The worktree verb the pump and the event path call. Its argument admits no
 * binding: a Run can end after its workspace binding was removed, and the pump
 * still calls through so the failure is logged and swallowed like any other
 * reclaim failure. A `WorktreeManager` satisfies this (method parameters are
 * compared bivariantly), so the root hands its manager over unchanged.
 */
export interface SchedulerWorktrees {
  reclaimWorkspace(binding: Binding | undefined): Promise<unknown>
}

/** The Run-pump and event verbs the service exposes to the assembly root. */
export interface Scheduler {
  isBusy(): boolean
  waitForIdle(): Promise<void>
  wakeIfIdle(): void
  pump(workspaceId: string | undefined): void
  cancelledReleaseRun(run: Run): Run
  startRun(run: Run): void
  requeueTicket(ticketId: unknown): Promise<RouterResult>
  reviewTicket(ticketId: unknown): Promise<RouterResult>
  approveTicket(ticketId: unknown): Promise<RouterResult>
  rejectTicket(ticketId: unknown): Promise<RouterResult>
  reevaluatePending(workspaceId: string | undefined): Promise<void>
  eventForReevaluation(record: WorkEvent, ticket: Ticket | null | undefined): RouterEvent
  normalizeStoredEvent(event: WorkEvent): RouterEvent
  ingest(binding: Binding, event: RouterEvent): Promise<HandleResult>
  runInBackground(
    label: string,
    task: () => void,
    options?: { keepWhileStopping?: boolean },
  ): Promise<void>
  drainBackgroundTasks(): Promise<void>
}

/**
 * The `payload` a stored event carries: the normalized event the router
 * persisted beside the record's identity (`persistEvent` writes the
 * `RouterEvent` it admitted). The schema keeps it opaque, so this is the shape
 * this module reads back, named the way `records.ts` names the ledger's opaque
 * fields.
 */
interface StoredEventPayload {
  repository?: string
  labels?: string[]
  title?: string
  body?: string
  state?: string
  commentId?: string | number
  headSha?: string
  headRef?: string
  baseRef?: string
  reviewId?: string | number
  reviewState?: string
  checkId?: string | number
  checkName?: string
  conclusion?: string
  stateReason?: string
  merged?: boolean
  mergedBy?: string
  _source?: TicketSource
}

/**
 * A stored event normalized to the router's shape, plus the `payload` fields
 * `RouterEvent` does not name. They ride along exactly as the record carries
 * them; a caller that needs only the router's fields reads this as a
 * `RouterEvent`.
 */
interface NormalizedStoredEvent extends RouterEvent {
  reviewId?: string | number
  reviewState?: string
  checkId?: string | number
  checkName?: string
  conclusion?: string
  stateReason?: string
  mergedBy?: string
}

/** `error?.stack` for a thrown value of unknown shape (the value may be a function). */
function stackOf(error: unknown): unknown {
  return (typeof error === 'object' && error !== null) || typeof error === 'function'
    ? (error as { stack?: unknown }).stack
    : undefined
}

export function createScheduler({
  ctx, log, readiness, releases, repo, router, runner, sessions, worktrees, state, flags, api,
}: SchedulerDeps): Scheduler {
  /**
   * Whether a Run is executing, a Session turn is in flight, or a conversation
   * queue still has work to dispatch. A queued Run alone is not busy: it has
   * not started and can wait for the reload.
   */
  function isBusy(): boolean {
    if (state.inFlight.size > 0 || sessions.size > 0) return true
    // A conversation queue that is still draining may start its next message
    // before that message's Session is registered; keep the window closed
    // until the queue really has nothing left to run.
    for (const queue of state.conversationQueues.values()) {
      if (queue.busy) return true
    }
    return false
  }

  /** Resolve once no Run or Session turn is active (immediately when idle). */
  function waitForIdle(): Promise<void> {
    if (!isBusy()) return Promise.resolve()
    return new Promise<void>(resolve => { state.idleWaiters.add(resolve) })
  }

  function wakeIfIdle(): void {
    if (isBusy()) return
    for (const resolve of [...state.idleWaiters]) {
      state.idleWaiters.delete(resolve)
      resolve()
    }
  }

  // ---- Run pump ---------------------------------------------------------
  // Concurrency is per workspace (policy.maxConcurrency); the Ticket and
  // branch locks keep two writers off the same ticket/branch at once. A run
  // waiting for a slot stays queued; nothing is denied for concurrency.
  function pump(workspaceId: string | undefined): void {
    if (flags.stopping) return
    const binding = repo.bindingOf(workspaceId)
    if (!binding) return
    const max = Math.max(1, binding.policy.maxConcurrency ?? 1)
    const running = repo.activeRuns(workspaceId)
    let free = max - running.length
    if (free <= 0) return
    const runningTickets = new Set<string>(running.map(r => r.ticketId))
    // Review Runs have no branch, so they never hold a branch lock.
    const busyBranches = new Set<string>(running.filter(r => r.branch).map(r => `${r.workspaceId}|${r.branch}`))
    const queued = repo.queuedRuns(workspaceId)
      .filter(r => !state.inFlight.has(r.runId))
      .sort((a: Run, b: Run) => a.startedAt.localeCompare(b.startedAt) || a.runId.localeCompare(b.runId))
    for (const next of queued) {
      if (free <= 0) break
      if (runningTickets.has(next.ticketId)) continue
      // A release task cancelled while its Worker Run was queued never runs.
      if (next.purpose === 'release' && next.releaseTaskId
        && repo.releaseTasks.get(next.releaseTaskId)?.state === 'cancelled') {
        const ended = cancelledReleaseRun(next)
        void repo.runs.put(next.runId, ended).then(() => router.finishRun(next.runId, ended)).catch(() => {})
        continue
      }
      // An interrupted or failed-limit ticket waits for a human: a queued Run
      // on it must not become the second writer (AT-13/AT-14).
      if (repo.tickets.get(next.ticketId)?.state === 'needs_human') continue
      // A Run deferred because its Session was held does not spin: it waits
      // for its retry time, or starts early once its Session is no longer held
      // (the host keeps it idle and it can be borrowed).
      if (next.deferredUntil) {
        const idle = next.sessionId ? idleHostAgent(ctx, sessions, next.sessionId) : undefined
        const until = Date.parse(next.deferredUntil)
        if (!idle && Number.isFinite(until) && until > Date.now()) continue
      }
      // Branch lock: an Issue Run and its PR Run on the same branch serialize.
      const key = next.branch ? `${workspaceId}|${next.branch}` : null
      if (key && busyBranches.has(key)) continue
      if (key) busyBranches.add(key)
      runningTickets.add(next.ticketId)
      free -= 1
      startRun(next)
    }
  }

  /**
   * End every queued or running version PR Worker Run of a cancelled release
   * task: queued Runs become cancelled, running Workers are interrupted with
   * the host's legal cancel cause (the runner re-checks the task state before
   * every external write).
   */
  function cancelledReleaseRun(run: Run): Run {
    return { ...run, status: 'cancelled', endedAt: new Date().toISOString(), error: 'release task was cancelled' }
  }

  function startRun(run: Run): void {
    // The promise is registered before execute's first await: another pump
    // pass cannot start the same Run twice.
    const promise: Promise<RunStatus> = runner.execute(run.runId)
      .catch((error: unknown): RunStatus => {
        log(`run ${run.runId} failed: ${redact(String(stackOf(error) ?? error))}`)
        return 'failed'
      })
      .finally(async () => {
        const binding = repo.bindingOf(run.workspaceId)
        try { await reevaluatePending(run.workspaceId) } catch (error) { log(`reevaluate failed: ${redact(errorText(error))}`) }
        try { await readiness.poll() } catch (error) { log(`readiness poll failed: ${redact(errorText(error))}`) }
        if (binding?.policy?.reclaimWorktrees !== false) {
          try { await worktrees.reclaimWorkspace(binding) } catch (error) { log(`reclaim failed: ${redact(errorText(error))}`) }
        }
        // A finished release Worker Run may have opened the version PR: advance
        // the release task immediately so the next stage (pr_open) is recorded
        // without waiting for the timer.
        if (run.purpose === 'release' && binding) {
          try {
            await releases.tick(binding)
            api.scheduleReleaseTick()
          } catch (error) { log(`release tick failed: ${redact(errorText(error))}`) }
        }
        state.inFlight.delete(run.runId)
        pump(run.workspaceId)
        // An Epic or sub Run just changed what is due; schedule it now instead
        // of waiting for the next timer pass.
        try { await api.tickEpics() } catch (error) { log(`epic tick failed: ${redact(errorText(error))}`) }
        wakeIfIdle()
      })
    state.inFlight.set(run.runId, promise)
  }

  /** Explicit operator recovery: requeue a `waiting_external` ticket. */
  async function requeueTicket(ticketId: unknown): Promise<RouterResult> {
    const result = await router.requeueTicket(String(ticketId ?? ''))
    if (result.admit) {
      log(`requeued ${ticketId} as ${result.runId}`)
      pump(result.workspaceId)
    }
    return result
  }

  /** Explicit operator review: start a read-only review Run for an external PR. */
  async function reviewTicket(ticketId: unknown): Promise<RouterResult> {
    const result = await router.reviewTicket(String(ticketId ?? ''))
    if (result.admit) {
      log(`scheduled review for ${ticketId} as ${result.runId}`)
      pump(result.workspaceId)
    }
    return result
  }

  /** Operator approval: start the work Run held back for a triaged external Issue. */
  async function approveTicket(ticketId: unknown): Promise<RouterResult> {
    const result = await router.approveTicket(String(ticketId ?? ''))
    if (result.admit) {
      log(`approved ${ticketId} as ${result.runId}`)
      pump(result.workspaceId)
      // An approval frees an awaiting-approval slot: events held back by the
      // cap may now start their triage Run.
      await reevaluatePending(result.workspaceId)
    }
    return result
  }

  /** Operator rejection: stop a triaged external Issue from starting work. */
  async function rejectTicket(ticketId: unknown): Promise<RouterResult> {
    const result = await router.rejectTicket(String(ticketId ?? ''))
    if (result.admit) {
      log(`rejected ${ticketId}`)
      await reevaluatePending(result.workspaceId)
    }
    return result
  }

  /**
   * Re-check events that could not start a Run when they arrived (ticket or
   * branch busy). Events that are still not actionable are left pending only
   * when a lock may clear; otherwise they are marked ignored.
   */
  async function reevaluatePending(workspaceId: string | undefined): Promise<void> {
    const binding = repo.bindingOf(workspaceId)
    if (!binding) return
    const pending = repo.pendingEventsOf(workspaceId)
    // Events that queued up during a Run are merged into ONE next Run per
    // ticket (requirement §3.1): the new Worker sees the latest state and the
    // run records every event id that contributed to it.
    const groups = new Map<string, WorkEvent[]>()
    for (const event of pending) {
      const key = `${event.objectType}|${event.number}`
      const group = groups.get(key)
      if (group) group.push(event)
      else groups.set(key, [event])
    }
    for (const events of groups.values()) {
      events.sort((a: WorkEvent, b: WorkEvent) => String(a.receivedAt).localeCompare(String(b.receivedAt)))
      // The latest event carries the freshest snapshot; if it is not a
      // trigger, fall back to the latest event that is one, so every tracked
      // event still gets its chance (AT-10).
      const latestEvent = events[events.length - 1]
      const triggerKinds: Set<string> = latestEvent.objectType === 'issue'
        ? new Set(['issue_opened', 'issue_labeled', 'issue_unlabeled', 'issue_reopened', 'issue_commented', 'issue_edited'])
        : new Set(['pr_review_submitted', 'pr_comment', 'pr_review_comment', 'pr_check_failed', ...SYNTHETIC_PR_EVENT_KINDS, 'pr_opened', 'pr_synchronized', 'pr_reopened'])
      const ordered = [...events].reverse()
      let chosen = ordered.find(e => triggerKinds.has(e.kind) || e.kind === 'manual') ?? latestEvent
      const ticket = repo.ticketOf(workspaceId, binding.project.repository, chosen.objectType, chosen.number)
      if (!ticket) continue
      const attempted = new Set<string>()
      let result: HandleResult
      for (;;) {
        attempted.add(chosen.eventId)
        const current = repo.ticketOf(workspaceId, binding.project.repository, chosen.objectType, chosen.number)
        result = await router.handleEvent(binding, eventForReevaluation(chosen, current), { selfLogin: await api.selfLoginFor(binding) })
        if (result.runId || !(['ticket-not-pending', 'self-event', 'stale-version'] as (string | undefined)[]).includes(result.reason)) break
        // A newer trigger (for example a label) may no longer admit a
        // processed/waiting Issue, and a bot comment echo must not hide a
        // human comment in the same batch: try the latest comment, reopen or
        // edit that can revive the Issue.
        if (current?.objectType !== 'issue') break
        const revival = ordered.find(e => !attempted.has(e.eventId)
          && (e.kind === 'issue_commented' || e.kind === 'issue_reopened' || e.kind === 'issue_edited'))
        if (!revival) break
        chosen = revival
      }
      if (result.runId) {
        const run = repo.runOf(result.runId)
        if (run) {
          const ids = [...new Set<string>([...(run.triggerEventIds ?? []), ...events.map(e => e.eventId)])]
          await repo.runs.put(run.runId, { ...run, triggerEventIds: ids })
        }
        for (const e of events) await repo.events.put(e.eventId, { ...(repo.events.get(e.eventId) ?? e), status: 'handled', summary: 'scheduled' })
      } else if (!(['ticket-busy', 'branch-busy', 'provenance-unknown', 'approval-limit', 'duplicate'] as (string | undefined)[]).includes(result.reason)) {
        // The latest state no longer asks for work (e.g. a newer event was
        // already processed, or the ticket is closed): stop re-checking it.
        for (const e of events) {
          const latestRecord = repo.events.get(e.eventId) ?? e
          await repo.events.put(e.eventId, { ...latestRecord, status: 'ignored', summary: result.reason })
        }
      }
    }
    pump(workspaceId)
  }

  /**
   * A pending comment/reopen was already observed before a newer snapshot
   * advanced the Ticket version. Re-evaluating it must keep the Ticket's
   * current snapshot fields instead of treating the comment as a stale
   * snapshot and dropping it.
   */
  function eventForReevaluation(record: WorkEvent, ticket: Ticket | null | undefined): RouterEvent {
    const event = normalizeStoredEvent(record)
    if (!ticket || ticket.objectType !== 'issue') return event
    if (event.kind !== 'issue_commented' && event.kind !== 'issue_reopened') return event
    if (!ticket.lastObservedVersion || !isOlderVersion(event.version, ticket.lastObservedVersion)) return event
    return {
      ...event,
      version: ticket.lastObservedVersion,
      title: ticket.title,
      labels: ticket.labels ?? event.labels,
      state: ticket.externalState ?? event.state,
    }
  }

  function normalizeStoredEvent(event: WorkEvent): RouterEvent {
    const payload = (event.payload ?? {}) as StoredEventPayload
    // The schema keeps an event's `objectType` and `number` optional while the
    // router is the only writer of an event row, and it always writes both
    // (`persistEvent`). Reading them back names what that writer guarantees.
    const normalized: NormalizedStoredEvent = {
      providerEventId: event.providerEventId, kind: event.kind,
      objectType: event.objectType as RouterEvent['objectType'],
      number: event.number as RouterEvent['number'],
      actor: event.actor, version: event.version, repository: payload.repository ?? '',
      labels: payload.labels, title: payload.title, body: payload.body, state: payload.state,
      commentId: payload.commentId, headSha: payload.headSha, headRef: payload.headRef, baseRef: payload.baseRef,
      reviewId: payload.reviewId, reviewState: payload.reviewState,
      checkId: payload.checkId, checkName: payload.checkName, conclusion: payload.conclusion,
      stateReason: payload.stateReason, merged: payload.merged, mergedBy: payload.mergedBy,
      _source: payload._source,
    }
    return normalized
  }

  // ---- ingest (events from polling) --------------------------------------
  async function ingest(binding: Binding, event: RouterEvent): Promise<HandleResult> {
    const workspaceId = binding.workspaceId
    const result = await router.handleEvent(binding, { ...event, repository: event.repository || binding.project.repository }, { selfLogin: await api.selfLoginFor(binding) })
    if (result.runId) pump(workspaceId)
    // A merged PR can finish a release task's verification (its version PR
    // merged, or CI facts moved): advance open release tasks promptly.
    if (event.objectType === 'pr' && event.kind === 'pr_check_failed') {
      try {
        const repair = await releases.handlePrEvent(binding, event)
        if (repair?.runId) pump(workspaceId)
      } catch (error) {
        log(`release repair scheduling failed for ${binding.project.repository}: ${redact(errorText(error))}`)
      }
    }
    if (event.objectType === 'pr' && ['pr_merged', 'pr_check_completed', 'pr_check_failed', 'pr_synchronized'].includes(event.kind)) {
      try {
        const results = await releases.tick(binding)
        for (const result of results) {
          if (result.state === 'released') log(`release ${result.targetTag ?? ''} for ${binding.project.repository}: ${result.url ?? 'created'}`)
        }
        api.scheduleReleaseTick()
      } catch (error) {
        log(`release tick failed for ${binding.project.repository}: ${redact(errorText(error))}`)
      }
    }
    // A PR's CI/mergeability changes arrive as events (push, review, check):
    // evaluate readiness now instead of waiting for the next poll tick.
    if (event.objectType === 'pr') {
      // Fire-and-forget: event intake must not wait for platform API reads;
      // the next poll or the periodic timer picks up anything missed.
      void readiness.poll(workspaceId).catch((error: unknown) => log(`readiness poll failed: ${redact(errorText(error))}`))
    }
    // Merge/close may have made a worktree reclaimable (requirement §6.1).
    if (['pr_merged', 'pr_closed', 'issue_closed'].includes(event.kind) && binding.policy.reclaimWorktrees !== false) {
      try { await worktrees.reclaimWorkspace(binding) } catch (error) { log(`reclaim failed: ${redact(errorText(error))}`) }
    }
    return result
  }

  /**
   * Run one periodic background task. Every timer callback goes through here so
   * a failure is logged and never becomes an unhandled rejection: the host
   * turns an unhandled rejection into a fatal process exit, so a background
   * tick failing (for example against a storage domain that a plugin reload
   * already closed) must never take the whole DSH process down (issue #217).
   */
  function runInBackground(
    label: string,
    task: () => void,
    { keepWhileStopping = false }: { keepWhileStopping?: boolean } = {},
  ): Promise<void> {
    // A timer tick is abandoned once stop() begins: the next process repeats
    // it from the store. An inbound message is different — the platform has
    // already acknowledged it to the sender and will not redeliver it — so it
    // must still be stored and left pending for the next start.
    if (flags.stopping && !keepWhileStopping) return Promise.resolve()
    const running = Promise.resolve()
      .then(task)
      .catch((error: unknown) => log(`${label} failed: ${redact(errorText(error))}`))
      .finally(() => { state.backgroundTasks.delete(running) })
    // A task may already be running when stop() begins; it is tracked so the
    // drain below can wait for it instead of letting it write to a closed store.
    state.backgroundTasks.add(running)
    return running
  }

  /**
   * Wait for the rounds already running when stop() began, bounded like the
   * other drains: a platform request that never answers delays the reload no
   * longer than `DRAIN_TIMEOUT_MS` (ADR 0037).
   */
  async function drainBackgroundTasks(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | null = null
    const deadline = new Promise<boolean>(resolve => {
      timer = setTimeout(() => resolve(false), DRAIN_TIMEOUT_MS)
      timer.unref?.()
    })
    try {
      // A round may schedule one more task while it unwinds; the loop sees it.
      while (state.backgroundTasks.size > 0) {
        const settled = await Promise.race([Promise.allSettled([...state.backgroundTasks]), deadline])
        if (settled === false) return
      }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  return { approveTicket, cancelledReleaseRun, drainBackgroundTasks, eventForReevaluation, ingest, isBusy, normalizeStoredEvent, pump, reevaluatePending, rejectTicket, requeueTicket, reviewTicket, runInBackground, startRun, waitForIdle, wakeIfIdle }
}
