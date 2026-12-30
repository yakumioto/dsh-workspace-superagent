// @ts-nocheck
// Poll Git platforms for changes instead of accepting inbound webhooks.
//
// Each workspace keeps a durable cursor (last successful poll start) and a
// snapshot of every Issue/PR it has seen. A poll asks the ForgePort for
// objects/comments/reviews/CI updated since the cursor minus an overlap
// window, diffs the object snapshots into normalized events (poll-events.js),
// and ingests them through the same router path the webhook used. Events are
// idempotent by their stable providerEventId, so the overlap window can only
// cause harmless re-reads.
import { buildPollEvents, isTerminalIssue, isTerminalPr, snapshotId } from '../forge/poll-events.ts'
import { pollSnapshotKey } from '../store/domain.ts'
import { redact } from '../util/redact.ts'
import { selfCreatedIssueNumbers } from './provenance.ts'
import { numberSetHas } from '../util/number-id.ts'

export const POLL_OVERLAP_MS = 120_000
export const MAX_BACKOFF_MS = 15 * 60_000
// How long stopping waits for an in-flight round before giving up on it. The
// storage domain is closed only after this, so a stuck platform request can
// delay a plugin reload but can never keep the domain open forever.
export const DRAIN_TIMEOUT_MS = 5000
// Returned by readStore when the round cannot read business state: stopping, or
// the domain is gone. The round then abandons without any further work.
const STORE_GONE = Symbol('store gone')

// `intervalMs` is a number or a getter for the current one: the service passes
// a getter so a saved interval change also moves this workspace's backoff
// ceiling, not only the timer that drives the next tick.
export function createEventPoller({
  repo, forgeFor, ingest, log = () => {}, now = () => Date.now(), intervalMs = 60_000,
  drainTimeoutMs = DRAIN_TIMEOUT_MS,
}) {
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
  // Set by stop(): no new round starts and no further business state is read
  // or written, so a round still in flight cannot touch a closed domain.
  let stopping = false

  function domainClosed(error) {
    return error?.code === 'closed'
  }

  /**
   * Read business state, or STORE_GONE when this poller is stopping or the
   * domain is gone. Every read of a round goes through here: a round that
   * cannot see the state it needs abandons instead of guessing from empty
   * collections, which would derive spurious events or replay a baseline. Next
   * start re-polls from the persisted cursor.
   */
  function readStore(read) {
    if (stopping) return STORE_GONE
    try {
      return read()
    } catch (error) {
      if (stopping || domainClosed(error)) return STORE_GONE
      throw error
    }
  }

  /** Write business state unless this poller is stopping or the domain is gone. */
  async function writeStore(write) {
    if (stopping) return false
    try {
      await write()
      return true
    } catch (error) {
      if (stopping || domainClosed(error)) return false
      throw error
    }
  }

  /**
   * Persist one round's result: every snapshot, then the new cursor. Each write
   * is guarded, so a stop in the middle leaves the cursor where it was and the
   * next start re-derives the batch from the persisted cursor. Returns false as
   * soon as a write is no longer possible.
   */
  async function persistRound(workspaceId, snapshots, state) {
    for (const snapshot of snapshots) {
      const written = await writeStore(() => repo.poll_snapshots.put(
        pollSnapshotKey(workspaceId, snapshot.objectType, snapshot.number),
        { workspaceId, ...snapshot },
      ))
      if (!written) return false
    }
    return await writeStore(() => repo.poll_state.put(workspaceId, state))
  }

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
    if (stopping) return
    const selfCreated = readStore(() => selfCreatedIssues(binding))
    if (selfCreated === STORE_GONE) return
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
      if (stopping) return
      if (event.kind !== 'issue_opened' || !numberSetHas(selfCreated, event.number)) continue
      await ingest(binding, event)
    }
    const bootstrapped = await persistRound(workspaceId, snapshots, {
      workspaceId, since: stamp, bootstrappedAt: stamp, updatedAt: stamp, failures: 0,
    })
    if (!bootstrapped) return
    log(`poll: baseline ${objects.length} open object(s) for ${binding.project.repository}`)
  }

  async function pollWorkspace(binding) {
    // A round that was admitted just before stop() began still checks here
    // before touching the store or the platform.
    if (stopping) return
    const workspaceId = binding.workspaceId
    const state = readStore(() => repo.poll_state.get(workspaceId))
    if (state === STORE_GONE) return
    if (state?.skipUntil && Date.parse(state.skipUntil) > now()) return
    if (!state?.since) {
      await baseline(binding)
      return
    }
    const forge = forgeFor(binding)
    const pollStart = new Date(now()).toISOString()
    const since = new Date(Math.max(0, Date.parse(state.since) - POLL_OVERLAP_MS)).toISOString()
    const previous = readStore(() => snapshotsOf(workspaceId))
    const selfCreated = readStore(() => selfCreatedIssues(binding))
    const tracked = readStore(() => trackedFor(binding))
    if (previous === STORE_GONE || selfCreated === STORE_GONE || tracked === STORE_GONE) return
    const raw = await forge.pollChanges(binding.project.repository, {
      since,
      tracked,
    })
    // The platform request is the long await of a round. If stopping began
    // while it was in flight, the observations are dropped instead of being
    // ingested and written against a domain that is about to close.
    if (stopping) return
    const observations = withSelfCreated(binding, raw, selfCreated)
    const { events, snapshots } = buildPollEvents({
      forge: binding.project.forge,
      repository: binding.project.repository,
      observations,
      previous,
      baselineAt: state.bootstrappedAt,
      selfCreatedIssues: selfCreated,
    })
    for (const event of events) {
      if (stopping) return
      await ingest(binding, event)
    }
    const persisted = await persistRound(workspaceId, snapshots, {
      ...state,
      since: pollStart,
      updatedAt: new Date(now()).toISOString(),
      failures: 0,
      skipUntil: undefined,
      lastError: undefined,
    })
    if (!persisted) return
    if (events.length > 0) log(`poll: ${events.length} event(s) for ${binding.project.repository}`)
  }

  /**
   * One workspace's round, never rejecting: a failure is recorded as the
   * workspace's backoff state and logged. Recording it can itself fail — the
   * storage domain may already be closed while the plugin stops — and that
   * second failure is swallowed too, because an escaping rejection here would
   * reach the host's process-level handler and exit the whole DSH process
   * (issue #217). While stopping, no backoff is written at all: the round is
   * abandoned deliberately, no cursor advanced, and the next start re-polls.
   */
  async function pollWorkspaceSafely(binding) {
    try {
      await pollWorkspace(binding)
    } catch (error) {
      const message = redact(String(error?.message ?? error))
      if (stopping) {
        log(`poll failed for ${binding.project.repository} while stopping: ${message}`)
        return
      }
      try {
        const state = repo.poll_state.get(binding.workspaceId)
        const failures = (state?.failures ?? 0) + 1
        const delay = Math.min(currentIntervalMs() * 2 ** failures, MAX_BACKOFF_MS)
        const stamp = new Date(now()).toISOString()
        await repo.poll_state.put(binding.workspaceId, {
          ...(state ?? { workspaceId: binding.workspaceId }),
          updatedAt: stamp,
          failures,
          skipUntil: new Date(now() + delay).toISOString(),
          lastError: message,
        })
        log(`poll failed for ${binding.project.repository} (retry in ${Math.round(delay / 1000)}s): ${message}`)
      } catch (recordError) {
        log(`poll failed for ${binding.project.repository}: ${message} (backoff not recorded: ${redact(String(recordError?.message ?? recordError))})`)
      }
    }
  }

  async function poll() {
    if (stopping) return
    // The binding list is a store read like any other: a domain that is
    // already closed ends the tick instead of rejecting out of the timer.
    const bindings = readStore(() => repo.allBindings())
    if (bindings === STORE_GONE) return
    const pending = []
    for (const binding of bindings) {
      if (stopping) break
      if (binding.enabled === false) continue
      const workspaceId = binding.workspaceId
      if (running.has(workspaceId)) continue
      const run = pollWorkspaceSafely(binding).finally(() => running.delete(workspaceId))
      running.set(workspaceId, run)
      pending.push(run)
    }
    await Promise.all(pending)
  }

  /**
   * Stop polling and wait (bounded) for the rounds in flight. The caller closes
   * the storage domain after this resolves, so nothing here may still be
   * reading or writing business state when it does.
   */
  async function stop() {
    stopping = true
    if (running.size === 0) return
    const drain = Promise.allSettled([...running.values()])
    await Promise.race([drain, new Promise(resolve => setTimeout(resolve, drainTimeoutMs).unref?.())])
  }

  return { poll, stop }
}
