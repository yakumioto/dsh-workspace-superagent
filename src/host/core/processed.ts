// Processed marker for an Issue whose PR has become ready to merge.
//
// "已处理" means: the linked PR passes CI and has no merge conflict. The
// plugin then (a) comments on the Issue, (b) adds the `已处理` label, and
// (c) when the Issue was created through an IM conversation, replies to that
// conversation. The comment and the label go through a CallIntent so a retry
// or a restart never posts twice; the IM reply goes through `sendReply`, whose
// outbox is keyed by inboundKey + text (same text ⇒ same outbox entry). A
// round (the latest work Run on the Issue) scopes the comment and the IM
// reply: a revived Issue that finishes new work in a later Run notifies the
// conversation and comments again, while the label is added only once.
//
// The Ticket is moved to `processed` before the external writes so the bot's
// own label/comment webhooks can never start another Run; `processed.complete`
// tracks whether all writes finished, and an incomplete record is resumed by
// the next poll/restart.
import { shortHash } from '../util/ids.ts'
import { intentMatchesIssue } from './provenance.ts'
import { redact } from '../util/redact.ts'
import { errorText } from './session-host.ts'
import {
  isReadyForMerge, processedCommentText, processedReplyText, PROCESSED_LABEL,
  hasMergeConflict, conflictFixEvent, terminalPrState, baseSyncEvent,
  externalPrStaleCommentText,
} from './readiness.ts'
import type { SyntheticPrEvent } from './readiness.ts'
import { isReleaseVersionBranch } from '../release/release.ts'
// One bound for every drain: both loops are stopped by the same service.stop().
import { DRAIN_TIMEOUT_MS } from './poller.ts'
import type { Binding, Ticket, CallIntent, LedgerCall } from './records.ts'
import type { ForgeResolver, PrFacts, RepoPort } from './ports.ts'

/** What an IM reply reports back: only its outcome is read here. */
export interface ReplyOutcome {
  ok?: boolean
  status?: string
  duplicate?: boolean
  error?: unknown
  messageId?: string | null
}

/** Send one reply into the IM conversation an Issue came from (see `service.ts`). */
export type SendReply = (
  inboundKey: string,
  text: string,
  options?: { scope?: string },
) => Promise<ReplyOutcome | undefined>

/**
 * The storage this module reads and writes. `RepoPort` is the whole facade,
 * except the CallIntent ledger: the schema keeps `receipt`/`expectedExternal`
 * opaque, while the marker compares their fields, so the ledger's read side is
 * declared with those fields named (`LedgerCall`) and its write side keeps the
 * stored record.
 */
export interface ProcessedStore extends Omit<RepoPort, 'calls'> {
  calls: {
    get(callId: string): LedgerCall | undefined
    entries(): Iterable<[string, LedgerCall]>
    put(callId: string, value: CallIntent): Promise<void>
  }
}

/** Everything `createProcessedMarker` accepts. */
export interface ProcessedMarkerOptions {
  repo: ProcessedStore
  forgeFor: ForgeResolver
  sendReply?: SendReply | null
  log?: (message: string) => void
}

/** What one marker write decided. */
export type MarkOutcome =
  | { done: true, label: string, prNumber: string | number }
  | { done: false, reason: string }

/** One guarded platform write: confirmed with its receipt, or not written at all. */
export type CallOutcome =
  | { ok: true, receipt: unknown }
  | { ok: false, unknown: boolean, error?: string }

/**
 * One write guarded by a CallIntent: its tool name, what the platform should
 * see afterwards, and whether an unknown outcome may be retried.
 */
export interface CallGuard {
  toolName: string
  expectedExternal: Record<string, unknown>
  retryable?: boolean
}

/**
 * The `processed` marker after one write. Parking the Ticket records a marker
 * before any external write, so the schema's required `at` is already present;
 * spreading a missing marker is the same as spreading nothing at runtime, which
 * keeps an absent marker absent exactly as before.
 */
function processedAfter(
  current: Ticket,
  patch: Partial<NonNullable<Ticket['processed']>>,
): NonNullable<Ticket['processed']> {
  return { ...(current.processed ?? {}), ...patch } as NonNullable<Ticket['processed']>
}

/** Whether property reads are meaningful on a value (a thrown value may be a function). */
function isObject(value: unknown): value is Record<PropertyKey, unknown> {
  return (typeof value === 'object' && value !== null) || typeof value === 'function'
}

/** The processed marker: what the readiness watcher calls, plus its own queries. */
export interface ProcessedMarker {
  mark(binding: Binding, issueTicket: Ticket, prTicket: Ticket, facts: PrFacts): Promise<MarkOutcome>
  linkedIssueOf(prTicket: Ticket): Ticket | null
  roundOf(issue: Ticket, prTicket?: Ticket | null): string
  notified(issue: Ticket, prTicket?: Ticket | null): boolean
}

export function createProcessedMarker({
  repo, forgeFor, sendReply = null, log = () => {},
}: ProcessedMarkerOptions): ProcessedMarker {
  /** The linked Issue ticket of a PR ticket, or null. */
  function linkedIssueOf(prTicket: Ticket): Ticket | null {
    // Only the PR that implements an Issue counts. A PR body merely
    // referencing an Issue (`references`) must never get it marked processed.
    for (const link of prTicket.links ?? []) {
      if (link.relation !== 'implements') continue
      const ticket = repo.tickets.get(link.ticketId)
      if (ticket?.objectType === 'issue') return ticket
    }
    return null
  }

  /**
   * The IM conversation that asked for an Issue. Usually the Ticket source
   * carries it; when the platform's `issue_opened` webhook reached the router
   * before `superagent_create_issue` recorded its CallIntent, the Ticket is
   * still `external`, so fall back to the CallIntent ledger at mark time.
   */
  function imInboundKeyOf(issue: Ticket): string | null {
    if (issue.source?.kind === 'im' && issue.source.inboundKey) return issue.source.inboundKey
    const call = [...repo.calls.entries()].map(([, c]) => c).find(c =>
      intentMatchesIssue(c, issue.workspaceId, issue.repository, issue.number) && c.inboundKey)
    return call?.inboundKey ?? null
  }

  /**
   * One external write guarded by a CallIntent. A confirmed receipt is reused
   * (never posted twice). An earlier intent whose outcome is unknown (the
   * platform may have accepted it while the response was lost) is NOT retried:
   * like a Worker comment, it waits for a human instead of risking a duplicate.
   */
  async function recordCall(
    callId: string,
    workspaceId: string,
    { toolName, expectedExternal, retryable = false }: CallGuard,
    perform: () => Promise<unknown>,
    digestSeed: string,
  ): Promise<CallOutcome> {
    const existing = repo.calls.get(callId)
    if (existing?.receipt) return { ok: true, receipt: existing.receipt }
    // A non-retryable write (a comment) is left `unknown` on failure so this
    // check stops every later attempt; a retryable one (a label) stays
    // `intent` and the next poll tries again.
    if (existing && existing.status !== 'intent') return { ok: false, unknown: true }
    const intent: CallIntent = {
      callId, workspaceId, runId: existing?.runId ?? 'system',
      toolName, argumentsDigest: shortHash(digestSeed), expectedExternal,
      status: 'intent', createdAt: new Date().toISOString(),
    }
    await repo.calls.put(callId, { ...(existing ?? {}), ...intent })
    try {
      const receipt = await perform()
      await repo.calls.put(callId, { ...intent, status: 'confirmed', receipt })
      return { ok: true, receipt }
    } catch (error) {
      await repo.calls.put(callId, {
        ...intent, status: retryable ? 'intent' : 'unknown',
        lastError: redact(errorText(error)),
      })
      log(`processed: ${toolName} for ${callId} failed: ${redact(errorText(error))}`)
      return { ok: false, unknown: !retryable, error: redact(errorText(error)) }
    }
  }

  /**
   * The round an Issue is currently finishing: the latest work Run on the
   * Issue. A revived Issue starts a new Run, so the same Issue+PR notified
   * again in that Run is a new round. Without a Run (unit-level callers or a
   * restored record) the round is kept from the processed marker or falls back
   * to the PR head.
   */
  function roundOf(issue: Ticket, prTicket?: Ticket | null): string {
    const workRuns = repo.runsOfTicket(issue.ticketId).filter(run => (run.purpose ?? 'work') === 'work')
    const latest = workRuns[workRuns.length - 1]
    if (latest) return latest.runId
    return issue.processed?.round ?? (prTicket?.source?.runId ? `pr:${prTicket.source.runId}` : 'initial')
  }

  /** Has this round already been notified (or is it a legacy un-rounded marker)? */
  function notified(issue: Ticket, prTicket?: Ticket | null): boolean {
    if (!issue.processed?.complete) return false
    return !issue.processed.round || issue.processed.round === roundOf(issue, prTicket)
  }

  async function mark(binding: Binding, issueTicket: Ticket, prTicket: Ticket, facts: PrFacts): Promise<MarkOutcome> {
    const issue = repo.tickets.get(issueTicket.ticketId) ?? issueTicket
    const round = roundOf(issue, prTicket)
    // A marker written before rounds were tracked has no `round`: it belongs
    // to the round that was completed, so it is not notified again.
    if (notified(issue, prTicket)) return { done: false, reason: 'already-processed' }
    if (issue.processed?.blocked) return { done: false, reason: 'blocked' }
    if (!isReadyForMerge(facts)) return { done: false, reason: 'not-ready' }
    const forge = forgeFor(binding)
    const repository = binding.project.repository
    const headSha = facts.headRefOid || prTicket.headSha
    // A stored Ticket has no `url` field (the marker records `prUrl` inside
    // `processed`), so the PR URL comes from the platform facts alone.
    const pr = { number: facts.number ?? prTicket.number, url: facts.url, ...(headSha ? { headSha } : {}) }
    const at = new Date().toISOString()
    const commentText = processedCommentText({ issue, pr })

    // Park the Issue first: a processed Issue never admits another Run, so the
    // bot's own comment/label webhooks (which race these writes) are inert.
    if (issue.state !== 'processed' || !issue.processed || issue.processed.round !== round) {
      await repo.tickets.put(issue.ticketId, {
        ...issue,
        state: 'processed',
        waitReason: undefined,
        recoveryCondition: undefined,
        // The marker's `prNumber` is an int in the schema (a PR number is an
        // int on every platform), while a ticket number may be opaque.
        processed: { at, prNumber: Number(pr.number), round, ...(pr.url ? { prUrl: pr.url } : {}) },
        updatedAt: at,
      })
    }

    // 1) Comment on the Issue (dedupe by CallIntent per round, like superagent_comment).
    const commentCallId = `processed:comment:${issue.ticketId}:${round}`
    // Distinct tool names: startup recovery scans `superagent_comment`/`superagent_create_pr`
    // intents for the run-scoped echo suppression; these are marker-owned writes
    // that carry their own receipt dedupe.
    const comment = await recordCall(commentCallId, binding.workspaceId,
      { toolName: 'superagent_processed_comment', expectedExternal: { number: issue.number, bodyDigest: shortHash(commentText) } },
      async () => {
        const posted = await forge.comment(repository, issue.number, commentText, { objectType: 'issue' })
        return { commentId: posted.id, url: posted.url }
      }, commentText)
    if (!comment.ok) return await stopBinding(binding, issue, comment.unknown ? 'comment-outcome-unknown' : 'comment-failed')

    // 2) Label the Issue `已处理` (the platform closes it on merge via the PR body's Closes #N).
    const labelCallId = `processed:label:${issue.ticketId}:${PROCESSED_LABEL}`
    const label = await recordCall(labelCallId, binding.workspaceId,
      { toolName: 'superagent_add_label', expectedExternal: { number: issue.number, label: PROCESSED_LABEL }, retryable: true },
      async () => ({ label: PROCESSED_LABEL, result: await forge.addLabel(repository, issue.number, PROCESSED_LABEL) }),
      PROCESSED_LABEL)
    if (!label.ok) return await stopBinding(binding, issue, label.unknown ? 'label-outcome-unknown' : 'label-failed')

    // 3) Reply in the IM conversation that asked for the feature (IM-created
    //    Issues only; developer-created Issues just get the comment + label).
    const inboundKey = imInboundKeyOf(issue)
    if (inboundKey && typeof sendReply === 'function') {
      try {
        const sent = await sendReply(inboundKey, processedReplyText({ issue, pr }), { scope: `processed:${issue.ticketId}:${round}` })
        if (sent && sent.ok === false) {
          log(`processed: IM reply for issue #${issue.number} queued for retry: ${String(sent.error ?? '')}`)
          return { done: false, reason: 'reply-failed' }
        }
        if (sent?.status === 'dead') {
          log(`processed: IM reply for issue #${issue.number} is dead after retries; needs a human`)
          return await stopBinding(binding, issue, 'reply-dead')
        }
        if (sent?.status === 'pending') {
          // The outbox retry loop will deliver it; the next poll re-checks.
          return { done: false, reason: 'reply-pending' }
        }
      } catch (error) {
        log(`processed: IM reply for issue #${issue.number} failed: ${redact(errorText(error))}`)
        return { done: false, reason: 'reply-failed' }
      }
    }

    const current = repo.tickets.get(issue.ticketId) ?? issue
    await repo.tickets.put(issue.ticketId, {
      ...current,
      processed: processedAfter(current, { round, complete: true, completedAt: new Date().toISOString() }),
      updatedAt: new Date().toISOString(),
    })
    return { done: true, label: PROCESSED_LABEL, prNumber: pr.number }
  }

  /**
   * An external write failed. A plain failure is retried by the next poll
   * (the receipt is still missing, the ledger entry is still `intent`); an
   * unknown outcome stops the marker for this Issue and asks a human to check,
   * because retrying could duplicate the comment/label.
   */
  async function stopBinding(binding: Binding, issueTicket: Ticket, reason: string): Promise<MarkOutcome> {
    const current = repo.tickets.get(issueTicket.ticketId) ?? issueTicket
    const needsHuman = reason.endsWith('outcome-unknown') || reason === 'reply-dead'
    await repo.tickets.put(issueTicket.ticketId, {
      ...current,
      ...(needsHuman
        ? {
          state: 'needs_human',
          waitReason: `已处理标记未完成：${reason}；请确认平台上是否已写入后再处理`,
        }
        : {}),
      processed: processedAfter(current, needsHuman ? { blocked: reason } : {}),
      updatedAt: new Date().toISOString(),
    })
    return { done: false, reason }
  }

  return { mark, linkedIssueOf, roundOf, notified }
}

/**
 * Poll internal PRs until their linked Issue is processed. Gitea's mergeability
 * and CI state are asynchronous and have no reliable webhook, and GitHub's
 * `mergeable` is computed asynchronously, so this stays a plain poll.
 */
/**
 * A PR with no CI results yet is ambiguous: the CI may simply not have
 * registered its first check (GitHub returns an empty rollup, GitLab a null
 * pipeline). "No CI at all" is only accepted once the PR has been open for
 * this grace period, so a brand-new PR is never marked processed before its
 * CI has had a chance to start.
 */
export const NO_CI_GRACE_MS = 60_000

/** Feed one derived event into the router; only the fact that it was handled matters. */
export type IngestEvent = (binding: Binding, event: SyntheticPrEvent) => Promise<unknown> | unknown

/** Everything `createReadinessWatcher` accepts. */
export interface ReadinessWatcherOptions {
  repo: ProcessedStore
  forgeFor: ForgeResolver
  marker: ProcessedMarker
  ingest?: IngestEvent | null
  log?: (message: string) => void
  now?: () => number
  graceMs?: number
  drainTimeoutMs?: number
}

/** The readiness poll the service keeps: one pass, and a bounded stop. */
export interface ReadinessWatcher {
  poll(workspaceId?: string | null): Promise<void>
  stop(): Promise<void>
}

export function createReadinessWatcher({
  repo, forgeFor, marker, ingest = null, log = () => {}, now = () => Date.now(), graceMs = NO_CI_GRACE_MS,
  drainTimeoutMs = DRAIN_TIMEOUT_MS,
}: ReadinessWatcherOptions): ReadinessWatcher {
  let polling = false
  // Set by stop(): no new poll starts and no further business state is read or
  // written, so a poll still in flight cannot reach a closed storage domain.
  let stopping = false
  let inFlight: Promise<void> | null = null

  function stoppedBecause(error: unknown): boolean {
    return stopping || (isObject(error) && error.code === 'closed')
  }

  /**
   * Post one comment on a PR through the CallIntent ledger, at most once per
   * call id. The intent is recorded before the platform call so the bot's own
   * echo is suppressed; a failed call leaves the intent `unknown` and is never
   * retried, because the comment may already be there.
   */
  async function postPrCommentOnce(
    binding: Binding, callId: string, number: string | number, text: string, toolName: string,
  ): Promise<void> {
    if (repo.calls.get(callId)) return
    const intent: CallIntent = {
      callId, workspaceId: binding.workspaceId, runId: 'system',
      toolName, argumentsDigest: shortHash(text),
      expectedExternal: { number, bodyDigest: shortHash(text) },
      status: 'intent', createdAt: new Date().toISOString(),
    }
    await repo.calls.put(callId, intent)
    try {
      const forge = forgeFor(binding)
      const posted = await forge.comment(binding.project.repository, number, text, { objectType: 'pr' })
      await repo.calls.put(callId, { ...intent, status: 'confirmed', receipt: { commentId: posted?.id ?? null, url: posted?.url ?? null } })
    } catch (error) {
      await repo.calls.put(callId, { ...intent, status: 'unknown', lastError: redact(errorText(error)) })
      log(`readiness: ${toolName} for PR #${number} failed: ${redact(errorText(error))}`)
    }
  }

  /**
   * Tell an external PR's author that the PR conflicts with or is behind its
   * base branch. External PRs are read-only: the plugin never pushes to their
   * branch, so this only comments. The comment goes through the CallIntent
   * ledger keyed by (PR, head) only: a base branch that moves on while the PR
   * head stays the same must not repeat the same notice, and a conflict
   * turning into a behind state on the same head is not worth a second one.
   * A new head (the author pushed) reports again if it is still stale. A lost
   * comment response is left unknown (never retried) like every other
   * marker-owned comment.
   */
  async function notifyExternalPr(binding: Binding, prTicket: Ticket, facts: PrFacts): Promise<void> {
    const conflict = hasMergeConflict(facts)
    if (!conflict && facts.behindBase !== true) return
    const headSha = facts.headRefOid || prTicket.headSha || ''
    const baseRef = facts.baseRefName || prTicket.baseRef || ''
    const callId = `readiness:external-pr:${binding.workspaceId}:${binding.project.repository}:${prTicket.number}:${headSha}`
    const text = externalPrStaleCommentText({ baseRef, conflict })
    await postPrCommentOnce(binding, callId, prTicket.number, text, 'superagent_external_pr_comment')
  }

  /**
   * Move a PR Ticket to the terminal state the platform reports (`merged` or
   * `closed`) and clear any wait markers. The same repair runs when the poll
   * reads a terminal PR and when a repair dispatch discovers one.
   */
  async function closeTerminalPr(prTicket: Ticket, terminal: 'merged' | 'closed'): Promise<void> {
    if (prTicket.externalState === terminal && prTicket.state === 'closed'
      && !prTicket.waitReason && !prTicket.recoveryCondition) return
    await repo.tickets.put(prTicket.ticketId, {
      ...prTicket, state: 'closed', externalState: terminal,
      waitReason: undefined, recoveryCondition: undefined, updatedAt: new Date().toISOString(),
    })
  }

  /**
   * Dispatch one synthetic PR repair event (base sync or conflict fix). The
   * facts were read at the top of the poll, so the PR may have been merged or
   * closed since then: terminal state wins, and no repair work is requested for
   * it (issue #219). A PR whose facts were already terminal never reaches this
   * function — the poll repairs its Ticket and logs the skip. Otherwise one
   * fresh `viewPr` confirms the PR is still open before the event is
   * dispatched, which closes the window between the facts read and the
   * dispatch. An open PR is dispatched exactly as before, and a failed
   * confirmation read never blocks a repair the facts support.
   *
   * The confirmation read only happens for an event that is actually about to
   * be dispatched: a repeated poll of the same `(head, base)` finds the
   * recorded event and costs no extra platform read.
   * @returns whether an event was dispatched.
   */
  async function dispatchRepair(
    binding: Binding,
    prTicket: Ticket,
    facts: PrFacts,
    build: (facts: PrFacts) => SyntheticPrEvent | null,
    label: string,
  ): Promise<boolean> {
    if (typeof ingest !== 'function') return false
    const event = build(facts)
    // No event is built for a PR whose facts are terminal.
    if (!event) return false
    const recorded = repo.eventOf(binding.workspaceId, event.providerEventId)
    if (recorded && recorded.status !== 'pending') return false
    let fresh: PrFacts | null = null
    try {
      fresh = await forgeFor(binding).viewPr(binding.project.repository, prTicket.number)
    } catch (error) {
      log(`readiness: confirm the state of PR #${prTicket.number} failed: ${redact(errorText(error))}`)
    }
    // The confirmation read is the pass's long await: if stopping began while
    // it was in flight, abandon instead of writing against a closing domain
    // (issue #217).
    if (stopping) return false
    const confirmed = terminalPrState(fresh)
    if (confirmed) {
      await closeTerminalPr(prTicket, confirmed)
      log(`readiness: skip ${label} for ${confirmed} PR #${prTicket.number}`)
      return false
    }
    await ingest(binding, event)
    return true
  }

  async function pollOnce(workspaceId: string | null): Promise<void> {
    const run = (async () => {
      for (const binding of repo.allBindings()) {
        if (stopping) return
        if (binding.enabled === false) continue
        if (workspaceId && binding.workspaceId !== workspaceId) continue
        let forge
        try { forge = forgeFor(binding) } catch { continue }
        const prs = repo.ticketsOfWorkspace(binding.workspaceId).filter(t =>
          t.objectType === 'pr' && (t.source?.kind === 'run' ||
            (t.source?.kind === 'external' && binding.policy?.reviewExternalPr !== false)))
        for (const prTicket of prs) {
          if (stopping) return
          // A merged or closed PR is terminal; repair a ticket left in a
          // waiting state by an older version without asking the platform.
          if (prTicket.externalState === 'closed' || prTicket.externalState === 'merged') {
            await closeTerminalPr(prTicket, prTicket.externalState)
            continue
          }
          const issue = marker.linkedIssueOf(prTicket)
          let facts
          try { facts = await forge.viewPr(binding.project.repository, prTicket.number) } catch (error) {
            log(`readiness: view PR #${prTicket.number} failed: ${redact(errorText(error))}`)
            continue
          }
          // Reading the platform is the long await of a pass: if stopping
          // began while it was in flight, drop the facts instead of writing
          // them against a domain that is about to close.
          if (stopping) return
          if (!facts) continue
          // A merged or closed PR is terminal: repair a stale ticket and never
          // ask for conflict/version work or mark its Issue processed. This
          // must run before the closed-Issue skip: a stale ticket can still say
          // open while its linked Issue was already closed.
          const terminal = terminalPrState(facts)
          if (terminal) {
            await closeTerminalPr(prTicket, terminal)
            log(`readiness: skip repair for ${terminal} PR #${prTicket.number}`)
            continue
          }
          if (prTicket.source?.kind !== 'run') {
            // External PR: read-only review. Never dispatch a repair Run or
            // mark a linked Issue; only tell the author when the PR conflicts
            // with or is behind its base branch.
            if (facts.draft !== true) await notifyExternalPr(binding, prTicket, facts)
            continue
          }
          if (issue && (issue.externalState === 'closed' || issue.state === 'closed')) continue
          // A revived Issue has a fresh Run in flight: do not mark it processed
          // again from the previous PR state before that work lands.
          const issueBusy = Boolean(issue && (repo.activeRunOfTicket(issue.ticketId) || repo.activeRunOfTicket(prTicket.ticketId)))
          // An incomplete processed marker (for example a failed label write)
          // is retried before anything else; do not let a conflict delay it.
          if (issue && issue.processed && !issue.processed.complete && !issue.processed.blocked) {
            if (!issueBusy) await marker.mark(binding, issue, prTicket, facts)
            continue
          }
          if (issue?.processed?.blocked) continue
          // A conflicting PR is not waiting for a human: ask a Worker to merge
          // the base branch and resolve the conflict. This stays active after
          // the Issue was marked processed: a base-branch move can make a
          // previously mergeable PR conflict again. The event id is bound to
          // the head and base commits, so repeated polls are deduped by the
          // router and a new head or base asks again.
          if (hasMergeConflict(facts)) {
            if (facts.draft === true) continue
            // A newer head already appeared: the poller will refresh the
            // Ticket and the conflict fact for that head, so never dispatch a
            // repair Run for the superseded commit.
            const head = facts.headRefOid || prTicket.headSha
            if (head && prTicket.headSha && head !== prTicket.headSha) continue
            await dispatchRepair(binding, prTicket, facts,
              current => conflictFixEvent({ repository: binding.project.repository, prTicket, facts: current }),
              'conflict repair')
            continue
          }
          // An open internal PR whose branch is behind the base branch gets the
          // latest base merged in automatically: a synthetic `pr_base_sync`
          // event (id bound to the head and base commits) starts a work Run on
          // the PR branch. The push that follows makes the platform run the
          // PR's CI again; a conflict it leaves behind is picked up by the
          // conflict-repair path on the next poll. Same (head, base) is deduped
          // by the router, a new head or base asks again. Only internal PRs are
          // tracked; release version PRs are exempt (their branch is
          // managed by the release flow).
          if (facts.behindBase === true) {
            if (facts.draft === true) continue
            const head = facts.headRefOid || prTicket.headSha
            if (head && prTicket.headSha && head !== prTicket.headSha) continue
            const branch = facts.headRefName || prTicket.headRef || prTicket.branch
            if (isReleaseVersionBranch(branch)) continue
            await dispatchRepair(binding, prTicket, facts,
              current => baseSyncEvent({ repository: binding.project.repository, prTicket, facts: current }),
              'base-sync')
            continue
          }
          if (!issue) continue
          if (marker.notified(issue, prTicket)) continue
          if (issueBusy) continue
          if (!isReadyForMerge(facts)) continue
          if (facts.ciState === 'none' && prTicket.createdAt) {
            const age = now() - Date.parse(prTicket.createdAt)
            if (Number.isFinite(age) && age < graceMs) continue
          }
          await marker.mark(binding, issue, prTicket, facts)
        }
      }
    })()
    return run
  }

  /**
   * One readiness pass. It never rejects: a pass that already started keeps
   * its own promise so `stop()` can wait for it, and anything it throws after
   * stopping began (most likely a closed storage domain) is logged instead of
   * escaping — an escaping rejection reaches the host's process-level handler
   * and exits the whole DSH process (issue #217).
   */
  async function poll(workspaceId: string | null = null): Promise<void> {
    if (stopping || polling) return
    polling = true
    let run: Promise<void> | undefined
    try {
      run = pollOnce(workspaceId)
      inFlight = run
      await run
    } catch (error) {
      log(`readiness poll failed${stoppedBecause(error) ? ' while stopping' : ''}: ${redact(errorText(error))}`)
    } finally {
      if (inFlight === run) inFlight = null
      polling = false
    }
  }

  /**
   * Stop polling and wait (bounded) for the pass in flight. The caller closes
   * the storage domain after this resolves.
   */
  async function stop(): Promise<void> {
    stopping = true
    const run = inFlight
    if (!run) return
    await Promise.race([
      run.catch(() => {}),
      new Promise(resolve => setTimeout(resolve, drainTimeoutMs).unref?.()),
    ])
  }

  return { poll, stop }
}
