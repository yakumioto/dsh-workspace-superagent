// Poll Git platforms for changes instead of accepting inbound webhooks.
//
// Each workspace keeps a durable cursor (last successful poll start) and a
// snapshot of every Issue/PR it has seen. A poll asks the ForgePort for
// objects/comments/reviews/CI updated since the cursor minus an overlap
// window, diffs the object snapshots into normalized events (poll-events.js),
// and ingests them through the same router path the webhook used. Events are
// idempotent by their stable providerEventId, so the overlap window can only
// cause harmless re-reads.
import { buildPollEvents, isTerminalIssue, isTerminalPr, snapshotId } from '../forge/poll-events.js'
import { pollSnapshotKey } from '../store/domain.js'
import { redact } from '../util/redact.js'
import { selfCreatedIssueNumbers } from './provenance.js'
import { numberSetHas } from '../util/number-id.js'

export const POLL_OVERLAP_MS = 120_000
export const MAX_BACKOFF_MS = 15 * 60_000

// `intervalMs` is a number or a getter for the current one: the service passes
// a getter so a saved interval change also moves this workspace's backoff
// ceiling, not only the timer that drives the next tick.
export function createEventPoller({ repo, forgeFor, ingest, log = () => {}, now = () => Date.now(), intervalMs = 60_000 }) {
  const currentIntervalMs = () => {
    const value = Number(typeof intervalMs === 'function' ? intervalMs() : intervalMs)
    // `0` keeps its meaning (the base of a 0 ms backoff); only an unusable value
    // falls back to the constructor default.
    return Number.isFinite(value) && value >= 0 ? value : 60_000
  }
  // One in-flight poll per workspace, keyed by workspaceId. Different
  // workspaces poll in parallel; a slow or failing workspace never blocks
  // another, and a new tick does not overlap a workspace still being polled.
  const running = new Map()

  function snapshotsOf(workspaceId) {
    const map = new Map()
    for (const snapshot of repo.snapshotsOfWorkspace(workspaceId)) {
      map.set(snapshotId(snapshot.objectType, snapshot.number), snapshot)
    }
    return map
  }

  /**
   * Issues this workspace created itself with `superagent_create_issue` that
   * still have no Ticket. Their confirmed CallIntent proves they are not old
   * history, so an `issue_opened` is emitted for them even when their
   * `createdAt` is before the baseline (a first poll that only succeeded after
   * the Issue was created), and also when the baseline already stored their
   * snapshot without an event.
   */
  function selfCreatedIssues(binding) {
    const numbers = selfCreatedIssueNumbers(repo.allCalls(), binding.workspaceId, binding.project.repository)
    for (const number of numbers) {
      if (repo.ticketOf(binding.workspaceId, binding.project.repository, 'issue', number)) numbers.delete(number)
    }
    return numbers
  }

  /**
   * A self-created Issue whose snapshot was recorded by an earlier baseline
   * may not be listed by `pollChanges` again (it has not changed since). Add
   * its stored snapshot to this poll's observations so the open event can be
   * derived from it; the snapshot is replaced by a fresh one when the platform
   * does list it.
   */
  function withSelfCreated(binding, observations, numbers) {
    if (numbers.size === 0) return observations
    const objects = [...(observations.objects ?? [])]
    const seen = new Set(objects.map(o => snapshotId(o.objectType === 'pr' ? 'pr' : 'issue', o.number)))
    for (const snapshot of repo.snapshotsOfWorkspace(binding.workspaceId)) {
      if (snapshot.objectType !== 'issue' || snapshot.state === 'closed') continue
      if (!numberSetHas(numbers, snapshot.number)) continue
      if (seen.has(snapshotId('issue', snapshot.number))) continue
      objects.push(snapshot)
    }
    return { ...observations, objects }
  }

  function trackedFor(binding) {
    const snapshots = snapshotsOf(binding.workspaceId)
    const objects = []
    const prs = []
    for (const ticket of repo.ticketsOfWorkspace(binding.workspaceId)) {
      // Terminal objects are never polled again: a merged/closed PR and a
      // closed Issue can only produce late review/check/comment noise, which
      // the existing terminal semantics ignore. A reopened object reappears
      // through the platform's updated-since list and gets tracked again.
      const terminal = ticket.objectType === 'pr' ? isTerminalPr(ticket) : isTerminalIssue(ticket)
      if (terminal) continue
      objects.push({ objectType: ticket.objectType, number: ticket.number })
      if (ticket.objectType !== 'pr') continue
      const snapshot = snapshots.get(snapshotId('pr', ticket.number))
      prs.push({
        number: ticket.number,
        headSha: ticket.headSha ?? snapshot?.headSha ?? '',
        // Internal development PRs and release version PRs: both need their
        // head-commit CI results polled (a release PR's failure drives CI repair).
        internal: ticket.source?.kind === 'run' || ticket.source?.kind === 'release',
        state: ticket.state,
        externalState: ticket.externalState,
      })
    }
    return { objects, prs }
  }

  async function baseline(binding) {
    const workspaceId = binding.workspaceId
    const forge = forgeFor(binding)
    const stamp = new Date(now()).toISOString()
    const { objects = [] } = await forge.pollOpenObjects(binding.project.repository)
    const selfCreated = selfCreatedIssues(binding)
    const { events, snapshots } = buildPollEvents({
      forge: binding.project.forge,
      repository: binding.project.repository,
      observations: { objects },
      previous: new Map(),
      baselineAt: stamp,
      selfCreatedIssues: selfCreated,
    })
    // A baseline replays nothing: the only object allowed to open here is one
    // the plugin itself created and that still has no Ticket (an object
    // created while the baseline request was in flight is still history).
    for (const event of events) {
      if (event.kind !== 'issue_opened' || !numberSetHas(selfCreated, event.number)) continue
      await ingest(binding, event)
    }
    for (const snapshot of snapshots) {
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
    const selfCreated = selfCreatedIssues(binding)
    const raw = await forge.pollChanges(binding.project.repository, {
      since,
      tracked: trackedFor(binding),
    })
    const observations = withSelfCreated(binding, raw, selfCreated)
    const { events, snapshots } = buildPollEvents({
      forge: binding.project.forge,
      repository: binding.project.repository,
      observations,
      previous,
      baselineAt: state.bootstrappedAt,
      selfCreatedIssues: selfCreated,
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

  async function pollWorkspaceSafely(binding) {
    try {
      await pollWorkspace(binding)
    } catch (error) {
      const state = repo.poll_state.get(binding.workspaceId)
      const failures = (state?.failures ?? 0) + 1
      const delay = Math.min(currentIntervalMs() * 2 ** failures, MAX_BACKOFF_MS)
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

  async function poll() {
    const pending = []
    for (const binding of repo.allBindings()) {
      if (binding.enabled === false) continue
      const workspaceId = binding.workspaceId
      if (running.has(workspaceId)) continue
      const run = pollWorkspaceSafely(binding).finally(() => running.delete(workspaceId))
      running.set(workspaceId, run)
      pending.push(run)
    }
    await Promise.all(pending)
  }

  return { poll }
}
