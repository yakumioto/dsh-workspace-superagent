// Processed marker for an Issue whose PR has become ready to merge.
//
// "已处理" means: the linked PR passes CI and has no merge conflict. The
// plugin then (a) comments on the Issue, (b) adds the `已处理` label, and
// (c) when the Issue was created through an IM conversation, replies to that
// conversation. The comment and the label go through a CallIntent so a retry
// or a restart never posts twice; the IM reply goes through `sendReply`, whose
// outbox is keyed by inboundKey + text (same text ⇒ same outbox entry).
//
// The Ticket is moved to `processed` before the external writes so the bot's
// own label/comment webhooks can never start another Run; `processed.complete`
// tracks whether all writes finished, and an incomplete record is resumed by
// the next poll/restart.
import { shortHash } from '../util/ids.js'
import { intentMatchesIssue } from './provenance.js'
import { redact } from '../util/redact.js'
import {
  isReadyForMerge, processedCommentText, processedReplyText, PROCESSED_LABEL,
  hasMergeConflict, conflictFixEvent, versionFixEvent, terminalPrState, baseSyncEvent,
  externalPrStaleCommentText,
} from './readiness.js'
import { VERSION_FILE, checkPreMergeVersion, preMergeVersionComment, isReleaseVersionBranch, isDocumentationOnly } from './release.js'

export function createProcessedMarker({ repo, forgeFor, sendReply = null, log = () => {} }) {
  /** The linked Issue ticket of a PR ticket, or null. */
  function linkedIssueOf(prTicket) {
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
  function imInboundKeyOf(issue) {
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
  async function recordCall(callId, workspaceId, { toolName, expectedExternal, retryable = false }, perform, digestSeed) {
    const existing = repo.calls.get(callId)
    if (existing?.receipt) return { ok: true, receipt: existing.receipt }
    // A non-retryable write (a comment) is left `unknown` on failure so this
    // check stops every later attempt; a retryable one (a label) stays
    // `intent` and the next poll tries again.
    if (existing && existing.status !== 'intent') return { ok: false, unknown: true }
    const intent = {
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
        lastError: redact(String(error?.message ?? error)),
      })
      log(`processed: ${toolName} for ${callId} failed: ${redact(String(error?.message ?? error))}`)
      return { ok: false, unknown: !retryable, error: redact(String(error?.message ?? error)) }
    }
  }

  async function mark(binding, issueTicket, prTicket, facts) {
    const issue = repo.tickets.get(issueTicket.ticketId) ?? issueTicket
    if (issue.processed?.complete) return { done: false, reason: 'already-processed' }
    if (issue.processed?.blocked) return { done: false, reason: 'blocked' }
    if (!isReadyForMerge(facts)) return { done: false, reason: 'not-ready' }
    const forge = forgeFor(binding)
    const repository = binding.project.repository
    const pr = { number: facts.number ?? prTicket.number, url: facts.url ?? prTicket.url }
    const at = new Date().toISOString()
    const commentText = processedCommentText({ issue, pr })

    // Park the Issue first: a processed Issue never admits another Run, so the
    // bot's own comment/label webhooks (which race these writes) are inert.
    if (issue.state !== 'processed' || !issue.processed) {
      await repo.tickets.put(issue.ticketId, {
        ...issue,
        state: 'processed',
        waitReason: undefined,
        recoveryCondition: undefined,
        processed: { at, prNumber: pr.number, ...(pr.url ? { prUrl: pr.url } : {}) },
        updatedAt: at,
      })
    }

    // 1) Comment on the Issue (dedupe by CallIntent, like superagent_comment).
    const commentCallId = `processed:comment:${issue.ticketId}`
    // Distinct tool names: startup recovery scans `superagent_comment`/`superagent_create_pr`
    // intents for the run-scoped echo suppression; these are marker-owned writes
    // that carry their own receipt dedupe.
    const comment = await recordCall(commentCallId, binding.workspaceId,
      { toolName: 'superagent_processed_comment', expectedExternal: { number: issue.number, bodyDigest: shortHash(commentText) } },
      async () => {
        const posted = await forge.comment(repository, issue.number, commentText, { objectType: 'issue' })
        return { commentId: posted.id, url: posted.url }
      }, commentText)
    if (!comment.ok) return await stop(binding, issue, comment.unknown ? 'comment-outcome-unknown' : 'comment-failed')

    // 2) Label the Issue `已处理` (the platform closes it on merge via the PR body's Closes #N).
    const labelCallId = `processed:label:${issue.ticketId}:${PROCESSED_LABEL}`
    const label = await recordCall(labelCallId, binding.workspaceId,
      { toolName: 'superagent_add_label', expectedExternal: { number: issue.number, label: PROCESSED_LABEL }, retryable: true },
      async () => ({ label: PROCESSED_LABEL, result: await forge.addLabel(repository, issue.number, PROCESSED_LABEL) }),
      PROCESSED_LABEL)
    if (!label.ok) return await stop(binding, issue, label.unknown ? 'label-outcome-unknown' : 'label-failed')

    // 3) Reply in the IM conversation that asked for the feature (IM-created
    //    Issues only; developer-created Issues just get the comment + label).
    const inboundKey = imInboundKeyOf(issue)
    if (inboundKey && typeof sendReply === 'function') {
      try {
        const sent = await sendReply(inboundKey, processedReplyText({ issue, pr }))
        if (sent && sent.ok === false) {
          log(`processed: IM reply for issue #${issue.number} queued for retry: ${String(sent.error ?? '')}`)
          return { done: false, reason: 'reply-failed' }
        }
        if (sent?.status === 'dead') {
          log(`processed: IM reply for issue #${issue.number} is dead after retries; needs a human`)
          return await stop(binding, issue, 'reply-dead')
        }
        if (sent?.status === 'pending') {
          // The outbox retry loop will deliver it; the next poll re-checks.
          return { done: false, reason: 'reply-pending' }
        }
      } catch (error) {
        log(`processed: IM reply for issue #${issue.number} failed: ${redact(String(error?.message ?? error))}`)
        return { done: false, reason: 'reply-failed' }
      }
    }

    const current = repo.tickets.get(issue.ticketId) ?? issue
    await repo.tickets.put(issue.ticketId, {
      ...current,
      processed: { ...(current.processed ?? { at, prNumber: pr.number, ...(pr.url ? { prUrl: pr.url } : {}) }), complete: true, completedAt: new Date().toISOString() },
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
  async function stop(binding, issueTicket, reason) {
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
      processed: { ...(current.processed ?? {}), ...(needsHuman ? { blocked: reason } : {}) },
      updatedAt: new Date().toISOString(),
    })
    return { done: false, reason }
  }

  return { mark, linkedIssueOf }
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

export function createReadinessWatcher({ repo, forgeFor, marker, ingest = null, log = () => {}, now = () => Date.now(), graceMs = NO_CI_GRACE_MS }) {
  let polling = false

  /**
   * Post one comment on a PR through the CallIntent ledger, at most once per
   * call id. The intent is recorded before the platform call so the bot's own
   * echo is suppressed; a failed call leaves the intent `unknown` and is never
   * retried, because the comment may already be there.
   */
  async function postPrCommentOnce(binding, callId, number, text, toolName) {
    if (repo.calls.get(callId)) return
    const intent = {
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
      await repo.calls.put(callId, { ...intent, status: 'unknown', lastError: redact(String(error?.message ?? error)) })
      log(`readiness: ${toolName} for PR #${number} failed: ${redact(String(error?.message ?? error))}`)
    }
  }

  /**
   * The post-merge release refuses a PR whose `VERSION` file is not higher
   * than the latest `vX.Y.Z` tag. Check that at the PR head before the
   * merge, and report it on the PR once per head/version/tag so the problem is
   * found before merging instead of after. Returns null when the check does
   * not apply or cannot be read (release off, no head, API failure).
   */
  async function preMergeVersionCheck(binding, prTicket, facts, forge) {
    if (binding.policy?.release === false) return null
    if (typeof forge.getFile !== 'function' || typeof forge.listTags !== 'function') return null
    // A release version sync PR declares the target release version on its
    // fixed branch: it is the one PR allowed to sit at (or move) the version
    // of the base branch, so the raise-above-base rule does not apply to it.
    const headRef = facts.headRefName || prTicket.headRef || prTicket.branch
    if (isReleaseVersionBranch(headRef)) return null
    const ref = facts.headRefOid || prTicket.headSha
    if (!ref) return null
    let raw
    try {
      raw = await forge.getFile(binding.project.repository, VERSION_FILE, ref)
    } catch (error) {
      log(`readiness: VERSION read for PR #${prTicket.number} failed: ${redact(String(error?.message ?? error))}`)
      return null
    }
    const version = raw
    // The base branch's own VERSION is the other baseline: a PR whose VERSION
    // equals (or falls below) the base would not raise the version on merge.
    let baseVersion
    const baseBranch = facts.baseRefName || prTicket.baseRef
    const baseRef = baseBranch || facts.baseRefOid
    if (baseRef) {
      try {
        baseVersion = await forge.getFile(binding.project.repository, VERSION_FILE, baseRef)
      } catch (error) {
        log(`readiness: base VERSION read for PR #${prTicket.number} failed: ${redact(String(error?.message ?? error))}`)
      }
    }
    let tags
    try {
      tags = await forge.listTags(binding.project.repository)
    } catch (error) {
      log(`readiness: tag list for PR #${prTicket.number} failed: ${redact(String(error?.message ?? error))}`)
      return null
    }
    const result = checkPreMergeVersion({ version, tags, baseVersion })
    if (!result.ok) {
      // A documentation-only PR changes no code, build, test or configuration:
      // its merge produces no new version and its release window closes as
      // no_release, so it is neither commented on nor given a version-bump Run.
      // Read only when the version would otherwise fail; an unreadable change
      // list (or a port without listPrFiles) keeps the check.
      if (typeof forge.listPrFiles === 'function') {
        let paths = null
        try {
          paths = await forge.listPrFiles(binding.project.repository, prTicket.number)
        } catch (error) {
          log(`readiness: changed files for PR #${prTicket.number} failed: ${redact(String(error?.message ?? error))}`)
        }
        if (isDocumentationOnly(paths)) return null
      }
      const key = `${ref}:${result.version}:${result.latestTag ?? ''}:${result.baseVersion ?? ''}:${result.reason}`
      const callId = `release:premerge:${binding.workspaceId}:${prTicket.number}:${key}`
      const text = preMergeVersionComment({
        version: result.version, latestTag: result.latestTag, reason: result.reason,
        baseVersion: result.baseVersion, baseRef: baseBranch,
      })
      await postPrCommentOnce(binding, callId, prTicket.number, text, 'superagent_version_comment')
    }
    return result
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
  async function notifyExternalPr(binding, prTicket, facts) {
    const conflict = hasMergeConflict(facts)
    if (!conflict && facts.behindBase !== true) return
    const headSha = facts.headRefOid || prTicket.headSha || ''
    const baseRef = facts.baseRefName || prTicket.baseRef || ''
    const callId = `readiness:external-pr:${binding.workspaceId}:${binding.project.repository}:${prTicket.number}:${headSha}`
    const text = externalPrStaleCommentText({ baseRef, conflict })
    await postPrCommentOnce(binding, callId, prTicket.number, text, 'superagent_external_pr_comment')
  }

  async function poll(workspaceId = null) {
    if (polling) return
    polling = true
    try {
      for (const binding of repo.allBindings()) {
        if (binding.enabled === false) continue
        if (workspaceId && binding.workspaceId !== workspaceId) continue
        let forge
        try { forge = forgeFor(binding) } catch { continue }
        const prs = repo.ticketsOfWorkspace(binding.workspaceId).filter(t =>
          t.objectType === 'pr' && (t.source?.kind === 'run' ||
            (t.source?.kind === 'external' && binding.policy?.reviewExternalPr !== false)))
        for (const prTicket of prs) {
          // A merged or closed PR is terminal; repair a ticket left in a
          // waiting state by an older version without asking the platform.
          if (prTicket.externalState === 'closed' || prTicket.externalState === 'merged') {
            if (prTicket.state !== 'closed' || prTicket.waitReason || prTicket.recoveryCondition) {
              await repo.tickets.put(prTicket.ticketId, {
                ...prTicket, state: 'closed', waitReason: undefined, recoveryCondition: undefined,
                updatedAt: new Date().toISOString(),
              })
            }
            continue
          }
          const issue = marker.linkedIssueOf(prTicket)
          let facts
          try { facts = await forge.viewPr(binding.project.repository, prTicket.number) } catch (error) {
            log(`readiness: view PR #${prTicket.number} failed: ${redact(String(error?.message ?? error))}`)
            continue
          }
          if (!facts) continue
          // A merged or closed PR is terminal: repair a stale ticket and never
          // ask for conflict/version work or mark its Issue processed. This
          // must run before the closed-Issue skip: a stale ticket can still say
          // open while its linked Issue was already closed.
          const terminal = terminalPrState(facts)
          if (terminal) {
            if (prTicket.externalState !== terminal || prTicket.state !== 'closed' || prTicket.waitReason || prTicket.recoveryCondition) {
              await repo.tickets.put(prTicket.ticketId, {
                ...prTicket, state: 'closed', externalState: terminal,
                waitReason: undefined, recoveryCondition: undefined, updatedAt: new Date().toISOString(),
              })
            }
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
            if (typeof ingest === 'function') {
              await ingest(binding, conflictFixEvent({
                repository: binding.project.repository, prTicket, facts,
              }))
            }
            continue
          }
          // An open internal PR whose branch is behind the base branch gets the
          // latest base merged in automatically: a synthetic `pr_base_sync`
          // event (id bound to the head and base commits) starts a work Run on
          // the PR branch. The push that follows makes the platform run the
          // PR's CI again; a conflict it leaves behind is picked up by the
          // conflict-repair path on the next poll. Same (head, base) is deduped
          // by the router, a new head or base asks again. Only internal PRs are
          // tracked; release version sync PRs are exempt (their branch is
          // managed by the release window).
          if (facts.behindBase === true) {
            if (facts.draft === true) continue
            const head = facts.headRefOid || prTicket.headSha
            if (head && prTicket.headSha && head !== prTicket.headSha) continue
            const branch = facts.headRefName || prTicket.headRef || prTicket.branch
            if (isReleaseVersionBranch(branch)) continue
            if (typeof ingest === 'function') {
              await ingest(binding, baseSyncEvent({
                repository: binding.project.repository, prTicket, facts,
              }))
            }
            continue
          }
          // A PR that would be blocked by the post-merge release (no raised
          // VERSION file version) is caught here, before the merge: not
          // marked ready, one comment on the PR, and a version-bump Run. It
          // stays active after the Issue was marked processed too: another
          // PR's merge can tag the version this PR already uses.
          const version = facts.draft === true
            ? null
            : await preMergeVersionCheck(binding, prTicket, facts, forge)
          if (version && !version.ok) {
            if (typeof ingest === 'function') {
              const head = facts.headRefOid || prTicket.headSha
              if (!(head && prTicket.headSha && head !== prTicket.headSha)) {
                await ingest(binding, versionFixEvent({
                  repository: binding.project.repository, prTicket, facts, check: version,
                }))
              }
            }
            continue
          }
          if (!issue) continue
          if (issue?.processed?.complete) continue
          if (issueBusy) continue
          if (!isReadyForMerge(facts)) continue
          if (facts.ciState === 'none' && prTicket.createdAt) {
            const age = now() - Date.parse(prTicket.createdAt)
            if (Number.isFinite(age) && age < graceMs) continue
          }
          await marker.mark(binding, issue, prTicket, facts)
        }
      }
    } finally {
      polling = false
    }
  }
  return { poll }
}
