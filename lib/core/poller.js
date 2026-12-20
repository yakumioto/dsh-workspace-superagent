// Poll Git platforms for changes instead of accepting inbound webhooks.
//
// Each workspace keeps a durable cursor (last successful poll start) and a
// snapshot of every Issue/PR it has seen. A poll asks the ForgePort for
// objects/comments/reviews/CI updated since the cursor minus an overlap
// window, diffs the object snapshots into normalized events (poll-events.js),
// and ingests them through the same router path the webhook used. Events are
// idempotent by their stable providerEventId, so the overlap window can only
// cause harmless re-reads.
import { buildPollEvents, normalizeSnapshot, snapshotId } from '../forge/poll-events.js'
import { pollSnapshotKey } from '../store/domain.js'
import { redact } from '../util/redact.js'

export const POLL_OVERLAP_MS = 120_000
export const MAX_BACKOFF_MS = 15 * 60_000

export function createEventPoller({ repo, forgeFor, ingest, log = () => {}, now = () => Date.now(), intervalMs = 60_000 }) {
  let running = false

  function snapshotsOf(workspaceId) {
    const map = new Map()
    for (const snapshot of repo.snapshotsOfWorkspace(workspaceId)) {
      map.set(snapshotId(snapshot.objectType, snapshot.number), snapshot)
    }
    return map
  }

  function trackedFor(binding) {
    const snapshots = snapshotsOf(binding.workspaceId)
    const objects = []
    const prs = []
    for (const ticket of repo.ticketsOfWorkspace(binding.workspaceId)) {
      objects.push({ objectType: ticket.objectType, number: ticket.number })
      if (ticket.objectType !== 'pr') continue
      const snapshot = snapshots.get(snapshotId('pr', ticket.number))
      prs.push({
        number: ticket.number,
        headSha: ticket.headSha ?? snapshot?.headSha ?? '',
        internal: ticket.source?.kind === 'run',
      })
    }
    return { objects, prs }
  }

  async function baseline(binding) {
    const workspaceId = binding.workspaceId
    const forge = forgeFor(binding)
    const stamp = new Date(now()).toISOString()
    const { objects = [] } = await forge.pollOpenObjects(binding.project.repository)
    for (const raw of objects) {
      const snapshot = normalizeSnapshot(raw)
      await repo.poll_snapshots.put(
        pollSnapshotKey(workspaceId, snapshot.objectType, snapshot.number),
        { workspaceId, ...snapshot },
      )
    }
    await repo.poll_state.put(workspaceId, {
      workspaceId, since: stamp, bootstrappedAt: stamp, updatedAt: stamp, failures: 0,
    })
    log(`poll: baseline ${objects.length} open object(s) for ${binding.project.repository}`)
  }

  async function pollWorkspace(binding) {
    const workspaceId = binding.workspaceId
    const state = repo.poll_state.get(workspaceId)
    if (state?.skipUntil && Date.parse(state.skipUntil) > now()) return
    if (!state?.since) {
      await baseline(binding)
      return
    }
    const forge = forgeFor(binding)
    const pollStart = new Date(now()).toISOString()
    const since = new Date(Math.max(0, Date.parse(state.since) - POLL_OVERLAP_MS)).toISOString()
    const previous = snapshotsOf(workspaceId)
    const observations = await forge.pollChanges(binding.project.repository, {
      since,
      tracked: trackedFor(binding),
    })
    const { events, snapshots } = buildPollEvents({
      forge: binding.project.forge,
      repository: binding.project.repository,
      observations,
      previous,
      baselineAt: state.bootstrappedAt,
    })
    for (const event of events) await ingest(binding, event)
    for (const snapshot of snapshots) {
      await repo.poll_snapshots.put(
        pollSnapshotKey(workspaceId, snapshot.objectType, snapshot.number),
        { workspaceId, ...snapshot },
      )
    }
    await repo.poll_state.put(workspaceId, {
      ...state,
      since: pollStart,
      updatedAt: new Date(now()).toISOString(),
      failures: 0,
      skipUntil: undefined,
      lastError: undefined,
    })
    if (events.length > 0) log(`poll: ${events.length} event(s) for ${binding.project.repository}`)
  }

  async function poll() {
    if (running) return
    running = true
    try {
      for (const binding of repo.allBindings()) {
        if (binding.enabled === false) continue
        try {
          await pollWorkspace(binding)
        } catch (error) {
          const state = repo.poll_state.get(binding.workspaceId)
          const failures = (state?.failures ?? 0) + 1
          const delay = Math.min(intervalMs * 2 ** failures, MAX_BACKOFF_MS)
          const stamp = new Date(now()).toISOString()
          const message = redact(String(error?.message ?? error))
          await repo.poll_state.put(binding.workspaceId, {
            ...(state ?? { workspaceId: binding.workspaceId }),
            updatedAt: stamp,
            failures,
            skipUntil: new Date(now() + delay).toISOString(),
            lastError: message,
          })
          log(`poll failed for ${binding.project.repository} (retry in ${Math.round(delay / 1000)}s): ${message}`)
        }
      }
    } finally {
      running = false
    }
  }

  return { poll }
}
