// @ts-nocheck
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

export const SESSION_ARCHIVE_INTERVAL_MS = 60 * 60 * 1000
export const SESSION_ARCHIVE_IDLE_MS = 24 * 60 * 60 * 1000

const iso = ms => new Date(ms).toISOString()
const toMillis = value => {
  const ms = typeof value === 'number' ? value : Date.parse(value)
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
}) {
  let timer = null
  let ticking = null

  const enabled = () => (typeof enabledFn === 'function' ? enabledFn() === true : config?.autoArchiveSessions === true)

  /** Remember one plugin-created Session so it can be archived later. */
  async function record({ sessionId }) {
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
  async function touch(sessionId, at = now()) {
    const id = String(sessionId ?? '')
    const record = repo.managedSessions.get(id)
    if (!record) return
    const millis = toMillis(at) || now()
    if (millis <= toMillis(record.lastActivityAt ?? record.createdAt)) return
    await repo.managedSessions.put(id, { ...record, lastActivityAt: iso(millis) })
  }

  function lastEventTime(snapshot) {
    const header = snapshot?.session ?? snapshot?.header
    let last = toMillis(header?.createdAt)
    for (const event of snapshot?.events ?? []) {
      const time = toMillis(event?.time)
      if (time > last) last = time
    }
    return last > 0 ? last : null
  }

  /** The host's persisted Session header and events, when the host can read them. */
  async function hostLastActivity(sessionId) {
    const query = ctx?.get?.('sessionQuery')
    if (typeof query?.readSession === 'function') {
      try {
        const last = lastEventTime(await query.readSession(sessionId))
        if (last !== null) return last
      } catch {}
    }
    const live = ctx?.get?.('sessions')?.get?.(sessionId)
    const created = toMillis(live?.header?.createdAt)
    return created > 0 ? created : null
  }

  /** Last activity in ms: the host's Session record, falling back to plugin records. */
  async function lastActivityOf(record) {
    const host = await hostLastActivity(record.sessionId)
    if (host !== null) return host
    return Math.max(toMillis(record.lastActivityAt), toMillis(record.createdAt))
  }

  function isActive(sessionId) {
    try {
      return ctx?.get?.('agents')?.get?.(sessionId)?.status === 'running'
    } catch {
      return false
    }
  }

  /** Check every managed Session now; returns the Session ids archived by this tick. */
  async function tick() {
    if (!enabled()) return []
    if (ticking) return ticking
    ticking = (async () => {
      const registry = ctx?.get?.('workspaceRegistry')
      if (typeof registry?.archiveSession !== 'function') return []
      const archivedIds = new Set(registry.archivedSessionIds ?? [])
      const protectedIds = new Set()
      const continuations = latestContinuations(repo)
      for (const [, pr] of repo.tickets.entries()) {
        if (isOpenDevelopmentPr(pr)) protectedIds.add(developmentSessionId(repo, pr, pr.worktreeId, continuations))
      }
      // IM conversation Sessions stay resumable for their conversation.
      for (const binding of repo.allImConversations()) protectedIds.add(binding.sessionId)
      const archived = []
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
          if (error?.name === 'WorkspaceUnknownSessionError') {
            await repo.managedSessions.delete(record.sessionId)
            continue
          }
          // The host also rejects Sessions that still have other activity
          // (jobs, subagents, schedule); skip them until a later tick.
          if (error?.name === 'WorkspaceActiveSessionError') continue
          log(`auto-archive session ${record.sessionId} failed: ${redact(String(error?.message ?? error))}`)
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
      void tick().catch(error => log(`auto-archive tick failed: ${redact(String(error?.message ?? error))}`))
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
