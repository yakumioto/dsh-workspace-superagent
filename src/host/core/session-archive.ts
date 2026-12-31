// Optional automatic archiving of plugin-created Sessions. Every temporary
// Session is recorded durably (managed_sessions) when it starts and touched
// when it ends. When the operator opts in, one hourly tick archives managed
// Sessions whose last activity is more than 24 hours old through the host's
// `workspaceRegistry.archiveSession` (archive set only; logs and messages stay).
// With the option off no timer exists and no archive call is made. A Session
// bound to a live IM conversation and the current development Session of an
// open internal PR are never archived (ADR 0020, ADR 0023).
import { developmentSessionId, isOpenDevelopmentPr, latestContinuations } from './development-session.ts'
import { redact } from '../util/redact.ts'
import { errorName, errorText, hostService } from './session-host.ts'
import type { ImConversation, ManagedSession, Run, Ticket } from './records.ts'
import type { HostContext, WorkspaceRegistryPort } from './ports.ts'

export const SESSION_ARCHIVE_INTERVAL_MS = 60 * 60 * 1000
export const SESSION_ARCHIVE_IDLE_MS = 24 * 60 * 60 * 1000

/** The slice of the plugin config the archive switch is read from. */
export interface SessionArchiveConfig {
  autoArchiveSessions?: boolean | null
}

/** The host's `sessionQuery` service: the persisted Session log for one Session. */
export interface SessionQueryService {
  readSession?(sessionId: string): Promise<{ session?: { createdAt?: unknown }, header?: { createdAt?: unknown }, events?: { time?: unknown }[] } | null | undefined>
}

/** The host's `sessions` service: live Sessions with their header. */
export interface LiveSessionService {
  get?(sessionId: string): { header?: { createdAt?: unknown } } | null | undefined
}

/**
 * The storage the archive reads: `repo` in the service is the full store, but
 * a test passes only the tables below, so the archive names exactly what it
 * touches (the ticket and run tables, the IM conversation list and the managed
 * Session table).
 */
export interface SessionArchiveRepo {
  tickets: { get(key: string): Ticket | undefined, entries(): Iterable<[string, Ticket]> }
  runs: { get(key: string): Run | undefined, entries(): Iterable<[string, Run]> }
  runOf(runId: string): Run | undefined
  allImConversations(): ImConversation[]
  managedSessions: {
    get(key: string): ManagedSession | undefined
    put(key: string, value: ManagedSession): Promise<void>
    delete(key: string): Promise<boolean>
  }
  allManagedSessions(): ManagedSession[]
}

/** A timer handle as the archive uses it: Node's own interval timer (a test may inject its own double in place of it). */
export type ArchiveTimer = ReturnType<typeof setInterval>

/** The interval functions a test may inject in place of the real clock. */
export type SetIntervalFn = (callback: () => void, ms: number) => ArchiveTimer
export type ClearIntervalFn = (handle: ArchiveTimer) => void

/** Everything `createSessionArchive` accepts. */
export interface SessionArchiveOptions {
  ctx?: HostContext
  repo: SessionArchiveRepo
  config?: SessionArchiveConfig | null
  log?: (message: string) => void
  now?: () => number
  intervalMs?: number
  idleMs?: number
  setIntervalFn?: SetIntervalFn
  clearIntervalFn?: ClearIntervalFn
  enabled?: (() => boolean) | null
}

/** What `createSessionArchive` returns. */
export interface SessionArchive {
  record(input: { sessionId?: unknown, workspaceId?: unknown }): Promise<void>
  touch(sessionId: unknown, at?: unknown): Promise<void>
  tick(): Promise<string[]>
  schedule(): boolean
  sync(): boolean
  stop(): void
  enabled(): boolean
}

const iso = (ms: number) => new Date(ms).toISOString()
const toMillis = (value: unknown): number => {
  const ms = typeof value === 'number' ? value : Date.parse(String(value))
  return Number.isFinite(ms) ? ms : 0
}
export function createSessionArchive({
  ctx, repo, config, log = () => {},
  now = () => Date.now(),
  intervalMs = SESSION_ARCHIVE_INTERVAL_MS,
  idleMs = SESSION_ARCHIVE_IDLE_MS,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  // A getter for the current switch, for a service whose config can be
  // committed in place while it runs (issue #218); without one, the config
  // object it was constructed with is read.
  enabled: enabledFn = null,
}: SessionArchiveOptions): SessionArchive {
  let timer: ArchiveTimer | null = null
  let ticking: Promise<string[]> | null = null

  const enabled = () => (typeof enabledFn === 'function' ? enabledFn() === true : config?.autoArchiveSessions === true)

  /** Remember one plugin-created Session so it can be archived later. */
  async function record({ sessionId }: { sessionId?: unknown, workspaceId?: unknown }) {
    const id = String(sessionId ?? '')
    if (id === '') return
    if (repo.managedSessions.get(id)) return touch(id)
    const at = iso(now())
    await repo.managedSessions.put(id, {
      sessionId: id,
      createdAt: at,
      lastActivityAt: at,
    })
  }

  /** Refresh the plugin-side last-activity fallback. */
  async function touch(sessionId: unknown, at: unknown = now()) {
    const id = String(sessionId ?? '')
    const record = repo.managedSessions.get(id)
    if (!record) return
    const millis = toMillis(at) || now()
    if (millis <= toMillis(record.lastActivityAt ?? record.createdAt)) return
    await repo.managedSessions.put(id, { ...record, lastActivityAt: iso(millis) })
  }

  function lastEventTime(snapshot: Awaited<ReturnType<NonNullable<SessionQueryService['readSession']>>>) {
    const header = snapshot?.session ?? snapshot?.header
    let last = toMillis(header?.createdAt)
    for (const event of snapshot?.events ?? []) {
      const time = toMillis(event?.time)
      if (time > last) last = time
    }
    return last > 0 ? last : null
  }

  /** The host's persisted Session header and events, when the host can read them. */
  async function hostLastActivity(sessionId: string): Promise<number | null> {
    const query = hostService<SessionQueryService>(ctx ?? {}, 'sessionQuery')
    if (typeof query?.readSession === 'function') {
      try {
        const last = lastEventTime(await query.readSession(sessionId))
        if (last !== null) return last
      } catch {}
    }
    const live = hostService<LiveSessionService>(ctx ?? {}, 'sessions')?.get?.(sessionId)
    const created = toMillis(live?.header?.createdAt)
    return created > 0 ? created : null
  }

  /** Last activity in ms: the host's Session record, falling back to plugin records. */
  async function lastActivityOf(record: ManagedSession) {
    const host = await hostLastActivity(record.sessionId)
    if (host !== null) return host
    return Math.max(toMillis(record.lastActivityAt), toMillis(record.createdAt))
  }

  function isActive(sessionId: string): boolean {
    try {
      return hostService<{ get?(sessionId: string): { status?: string } | undefined }>(ctx ?? {}, 'agents')
        ?.get?.(sessionId)?.status === 'running'
    } catch {
      return false
    }
  }

  /** Check every managed Session now; returns the Session ids archived by this tick. */
  async function tick(): Promise<string[]> {
    if (!enabled()) return []
    if (ticking) return ticking
    ticking = (async () => {
      const registry = hostService<WorkspaceRegistryPort>(ctx ?? {}, 'workspaceRegistry')
      if (typeof registry?.archiveSession !== 'function') return []
      const archivedIds = new Set(registry.archivedSessionIds ?? [])
      const protectedIds = new Set<string>()
      const continuations = latestContinuations(repo)
      for (const [, pr] of repo.tickets.entries()) {
        if (isOpenDevelopmentPr(pr)) {
          const id = developmentSessionId(repo, pr, pr.worktreeId, continuations)
          if (id) protectedIds.add(id)
        }
      }
      // IM conversation Sessions stay resumable for their conversation.
      for (const binding of repo.allImConversations()) protectedIds.add(binding.sessionId)
      const archived: string[] = []
      for (const record of repo.allManagedSessions()) {
        if (record.archivedAt || protectedIds.has(record.sessionId)) continue
        if (archivedIds.has(record.sessionId)) continue
        if (isActive(record.sessionId)) continue
        const last = await lastActivityOf(record)
        if (now() - last <= idleMs) continue
        try {
          await registry.archiveSession(record.sessionId)
          const at = iso(now())
          await repo.managedSessions.put(record.sessionId, { ...record, archivedAt: at })
          archivedIds.add(record.sessionId)
          archived.push(record.sessionId)
        } catch (error) {
          if (errorName(error) === 'WorkspaceUnknownSessionError') {
            await repo.managedSessions.delete(record.sessionId)
            continue
          }
          // The host also rejects Sessions that still have other activity
          // (jobs, subagents, schedule); skip them until a later tick.
          if (errorName(error) === 'WorkspaceActiveSessionError') continue
          log(`auto-archive session ${record.sessionId} failed: ${redact(errorText(error))}`)
        }
      }
      return archived
    })()
    try {
      return await ticking
    } finally {
      ticking = null
    }
  }

  /** Start the hourly timer (only when the option is enabled). */
  function schedule() {
    if (!enabled() || timer) return false
    timer = setIntervalFn(() => {
      void tick().catch(error => log(`auto-archive tick failed: ${redact(errorText(error))}`))
    }, intervalMs)
    timer?.unref?.()
    return true
  }

  function stop() {
    if (!timer) return
    clearIntervalFn(timer)
    timer = null
  }

  /**
   * Make the timer match the current switch: running when it is on, cleared
   * when it is off. Called on start and again when a save may have flipped it,
   * so the option is never stale in either direction.
   */
  function sync() {
    if (!enabled()) {
      stop()
      return false
    }
    schedule()
    return true
  }

  return { record, touch, tick, schedule, sync, stop, enabled }
}
