// @ts-nocheck
// Each Run owns a disposable Agent handle. Development follows an open
// internal PR across turns while reports remain scoped to individual Runs.
//
// Two purposes share the same machinery:
//   * work   — an Issue or an internal PR: worktree on the Run branch.
//   * review — an external PR: detached tree pinned to the reviewed commit.
//   * triage — an external Issue: detached snapshot of the base branch, read
//              only, no branch and no worktree; its Session is reused by the
//              work Run once a maintainer approves the Issue.
// Both run with full access and the complete tool set; behaviour is shaped by
// the operator-editable prompt, never by tool restrictions.
import { randomUUID } from 'node:crypto'
import { developmentPr, developmentSessionId } from './development-session.ts'
import { redact } from '../util/redact.ts'
import { shortHash } from '../util/ids.ts'
import { formatSessionTitle, idleHostAgent, isSessionOwnedError, runningDescendantSessions, sessionIsArchived, sessionIsLive, SESSION_SOURCE_KIND } from './session-host.ts'
import { buildWorkerPrompt } from './worker-prompt.ts'
import { DEFAULT_SESSION_TIMEOUT_MS } from './session-lifecycle.ts'
import { withClosingReference, terminalPrState, SYNTHETIC_PR_EVENT_KINDS } from './readiness.ts'
import { reviewCommentText } from './review-comment.ts'
import { triageCommentText } from './triage-comment.ts'
import { withProxyRun } from '../util/proxy.ts'
import { taskTicketFor, taskSummary } from './task.ts'
import { prSourceKindForRun } from './provenance.ts'
import { epicKey } from '../store/domain.ts'
import { CONVENTIONAL_TYPES, validateConventionalCommit } from './conventional-commit.ts'

export function createRunner({
  ctx, repo, host, worktrees, forge, forgeFor = () => forge, run: runCommand,
  log = () => {}, finishRun = null, prompts = () => ({}), sessions, launcher,
}) {
  let shuttingDown = false
  // A triage Run is a short, read-only judgement: it never needs the full
  // work Session timeout (24 hours by default), so it is capped well below it.
  const TRIAGE_TIMEOUT_CAP_MS = 10 * 60 * 1000
  // Base wait of a Run whose Session is held by a busy host Agent or another
  // writer; each deferral doubles it up to the cap. The service starts a
  // deferred Run earlier once the host keeps its Session idle (borrowable).
  const SESSION_DEFER_MS = 15 * 1000
  const SESSION_DEFER_MAX_MS = 5 * 60 * 1000
  const reports = new Map() // runId -> report (received from tool)
  // A refused report leaves the Run with no result; the reason is kept so the
  // Run-end record says why instead of "no report tool call".
  const reportRefusals = new Map() // runId -> refusal reason
  const toolCalls = new Map() // runId -> { calls, turnEnd, errors }
  const proxiedRun = binding => withProxyRun(runCommand, binding?.policy?.proxy)

  /**
   * A release version PR Run has no platform Ticket of its own: its synthetic
   * Ticket gives the Session the fixed release branch and carries the frozen
   * target version in its title/body.
   */
  function releaseTicketFor(run, task, binding) {
    const now = new Date().toISOString()
    return {
      ticketId: run.ticketId,
      workspaceId: run.workspaceId,
      objectType: 'pr',
      number: 0,
      repository: binding.project.repository,
      state: 'tracking',
      title: `Release ${task.targetTag} version PR`,
      body: `Update the project's version declarations to ${task.targetVersion} for release task ${task.taskId} (current release ${task.currentTag ?? task.currentVersion}, target ${task.targetTag}).`,
      labels: [],
      links: [],
      source: { kind: 'release', runId: run.runId },
      branch: run.branch,
      createdAt: now,
      updatedAt: now,
    }
  }

  function runIdOfSession(sessionId, toolName) {
    const runId = sessions?.get?.(sessionId)?.run?.runId
    if (!runId) throw new Error(`${toolName}: no active Run owns this Session`)
    return runId
  }

  /** Tool: the Worker's structured report. Identity is the calling Session. */
  async function receiveReport(sessionId, report) {
    const runId = runIdOfSession(sessionId, 'superagent_report')
    // Self-review before publishing (ADR 0040): a Run that reports success
    // while a subagent it started is still working would hand a human a PR
    // whose review had not finished. The report is refused, so the Worker can
    // wait for the child and report again; a refused report never becomes the
    // Run's result, and the Run-end fallback records the reason. A descendant
    // list the host cannot produce is logged and treated as nothing running.
    if (report?.status === 'succeeded') {
      const running = await runningDescendantSessions(ctx, sessionId, log)
      if (running.length > 0) {
        const refusal = `reported success while ${running.length} subagent(s) it started were still working (${running.join(', ')}); finish their review first`
        reportRefusals.set(runId, refusal)
        throw new Error(`superagent_report: ${refusal}. Wait for them (wait_agent), read and act on their conclusions, fix what they found, then report again. Stop a subagent that cannot finish instead of reporting over it.`)
      }
    }
    reportRefusals.delete(runId)
    reports.set(runId, report)
    return { ok: true, runId }
  }

  /** Tool: create the PR for this Run (intent ledger first; source of truth). */
  async function createPrFromWorker(sessionId, { title, body, base }) {
    const run = repo.runOf(runIdOfSession(sessionId, 'superagent_create_pr'))
    if (!run) throw new Error('superagent_create_pr: run missing')
    const binding = repo.bindingOf(run.workspaceId)
    if (!binding) throw new Error('superagent_create_pr: workspace binding missing')
    const branch = run.branch
    const ticket = repo.tickets.get(run.ticketId)
    const forge = forgeFor(binding)
    // A sub Issue's PR must target its Epic branch: that is what makes "merged
    // into the Epic" a fact the plugin can check instead of a promise the
    // Worker made in a prompt (ADR 0036 §5).
    const subEpic = run.purpose === 'work' ? repo.epicOfSubTicket(run.workspaceId, run.ticketId) : null
    const epicBase = subEpic?.branch
    if (epicBase && base !== undefined && base !== null && String(base) !== epicBase) {
      throw new Error(`superagent_create_pr: a sub Issue of Epic #${subEpic.number} must target the Epic branch ${epicBase}, not ${String(base)}`)
    }
    const targetBase = epicBase ?? base ?? binding.policy.baseBranch
    if (run.purpose === 'release' && run.repair) {
      // A repair Run fixes the existing version PR: never create a second PR.
      const release = releaseTaskOf(run)
      if (!release || release.versionPrNumber === undefined) {
        throw new Error('superagent_create_pr: a repair Run has no existing version PR to update')
      }
      const existing = typeof forge.viewPr === 'function'
        ? await forge.viewPr(binding.project.repository, release.versionPrNumber).catch(() => null)
        : null
      const state = String(existing?.state ?? '').toLowerCase()
      if (!existing || existing.merged === true || !['open', 'opened'].includes(state)) {
        throw new Error(`superagent_create_pr: the version PR #${release.versionPrNumber} is not open`)
      }
      if (existing.headRefName !== undefined && existing.headRefName !== branch) {
        throw new Error(`superagent_create_pr: the version PR #${release.versionPrNumber} is not on ${branch}`)
      }
      return { number: existing.number ?? release.versionPrNumber, url: existing.url ?? null }
    }
    assertReleaseTaskActive(run, 'superagent_create_pr')
    const titleCheck = validateConventionalCommit(title)
    if (!titleCheck.ok) {
      throw new Error(`superagent_create_pr: the PR title must follow Conventional Commits ("type(scope): summary", type one of ${CONVENTIONAL_TYPES.join(', ')}): ${titleCheck.error}`)
    }
    const result = await createPrWithIntent(binding, run, ticket, {
      title, body, base: targetBase, branch, forge, headSha: await headOf(binding, run),
    })
    return { number: result.number, url: result.url }
  }

  function releaseTaskOf(run) {
    return run?.purpose === 'release' && run.releaseTaskId ? repo.releaseTasks.get(run.releaseTaskId) : null
  }

  function assertReleaseTaskActive(run, action) {
    const release = releaseTaskOf(run)
    if (release?.state === 'cancelled') throw new Error(`${action}: the release task was cancelled`)
  }

  async function createPrWithIntent(binding, run, ticket, { title, body, base, branch, forge, headSha }) {
    if (!branch) throw new Error('superagent_create_pr: run has no branch')
    assertReleaseTaskActive(run, 'superagent_create_pr')
    // Intent first: the CallIntent receipt is the plugin tool's provenance
    // record (a PR opened with gh pr create is attributed by its Run branch).
    const callId = `pr:${run.runId}:${shortHash(branch + title)}`
    const existing = repo.calls.get(callId)
    if (existing?.status === 'confirmed' && existing.receipt?.prNumber) {
      // The tool was retried: the ledger already proves this PR. Return the
      // same PR instead of creating a second one.
      return existing.receipt
    }
    const expectedHeadSha = headSha ?? await headOf(binding, run)
    const repository = binding.project.repository
    const intent = {
      callId, workspaceId: run.workspaceId, runId: run.runId, toolName: 'superagent_create_pr',
      argumentsDigest: shortHash(JSON.stringify({ title, body, base })),
      expectedExternal: {
        repository, branch, base, headSha: expectedHeadSha,
        ...(run.purpose === 'release' && run.releaseTaskId ? { releaseTaskId: run.releaseTaskId } : {}),
      },
      status: 'intent', createdAt: new Date().toISOString(),
    }
    await repo.calls.put(callId, intent)
    // A PR found on the branch is only accepted as our own creation when its
    // head commit, base and repository match this Run's intent; a same-named
    // branch PR from elsewhere is never claimed by branch name alone.
    const matchesIntent = (pr) => {
      if (!pr || !pr.number) return false
      if (pr.headRefName !== undefined && pr.headRefName !== branch) return false
      if (pr.baseRefName !== undefined && pr.baseRefName !== base) return false
      if (pr.repository !== undefined && pr.repository !== repository) return false
      if (expectedHeadSha) {
        if (pr.headRefOid === undefined) return run.purpose !== 'release'
        if (pr.headRefOid !== expectedHeadSha) return false
      } else if (run.purpose === 'release') return false
      return true
    }
    let result
    try {
      // Before creating, reconcile: a previous attempt may have created the PR
      // but lost the receipt.
      const found = await forge.findPrForBranch(repository, branch).catch(() => [])
      const candidate = (found ?? []).find(pr => String(pr.state ?? 'open').toLowerCase() === 'open')
      if (candidate && matchesIntent(candidate)) {
        result = { number: candidate.number, url: candidate.url, headSha: candidate.headRefOid }
      } else if (candidate) {
        throw new Error(`an open PR #${candidate.number} on ${branch} does not match this Run's creation intent`)
      } else {
        assertReleaseTaskActive(run, 'superagent_create_pr')
        const push = await proxiedRun(binding)(['git', 'push', 'origin', branch], { cwd: worktreePathFor(binding, run) })
        if (push.code !== 0) throw new Error(`push failed: ${redact(push.stderr.trim()).slice(0, 300)}`)
        assertReleaseTaskActive(run, 'superagent_create_pr')
        // The PR body carries the closing keyword so the platform closes the
        // Issue when a human merges (the plugin never closes it itself).
        const prBody = ticket?.objectType === 'issue' ? withClosingReference(body, ticket.number, binding.project.repository) : body
        result = await forge.createPr(repository, { head: branch, base, title, body: prBody })
        if (result?.headSha && expectedHeadSha && result.headSha !== expectedHeadSha) {
          throw new Error(`the created PR head ${result.headSha} does not match the Run head ${expectedHeadSha}`)
        }
      }
    } catch (error) {
      await repo.calls.put(callId, { ...intent, status: 'unknown', lastError: redact(String(error?.message ?? error)) })
      // Check whether the platform actually created it (receipt lost case).
      const again = (await forge.findPrForBranch(repository, branch).catch(() => [])).find(pr => matchesIntent(pr))
      if (again) {
        result = { number: again.number, url: again.url, headSha: again.headRefOid }
      } else {
        // Neither the response nor the platform shows a PR matching this
        // intent: the outcome is unknown, so a human must check before
        // anything retries (AT-06).
        await markNeedsHuman(binding, ticket, 'PR creation outcome is unknown; check the platform before retrying')
        throw error
      }
    }
    assertReleaseTaskActive(run, 'superagent_create_pr')
    await repo.calls.put(callId, {
      ...intent, status: 'confirmed',
      receipt: { prNumber: result.number, url: result.url, headSha: result.headSha, repository, branch, base },
    })
    const release = releaseTaskOf(run)
    if (release && result.headSha && !release.versionPrHeadSha) {
      await repo.releaseTasks.put(release.taskId, {
        ...release, versionPrHeadSha: result.headSha, updatedAt: new Date().toISOString(),
      })
    }
    await linkPrForRun({ binding, ticket, run, pr: { ...result, title } })
    return result
  }

  /**
   * Whether a work Run's branch has a delivered PR/MR (open or merged). Returns
   * a failure reason when it does not, or undefined when the branch has one.
   * A failed lookup is treated as unverified, never as delivered.
   */
  async function verifyWorkPr(binding, run) {
    const branch = run.branch
    let found
    try {
      found = await forgeFor(binding).findPrForBranch(binding.project.repository, branch)
    } catch (error) {
      return `could not verify PR for branch ${branch}: ${redact(String(error?.message ?? error)).slice(0, 300)}`
    }
    const delivered = (Array.isArray(found) ? found : []).some(pr => {
      if (pr.headRefName && pr.headRefName !== branch) return false
      const state = String(pr.state ?? '').toLowerCase()
      return pr.merged === true || state === 'merged' || state === 'open' || state === 'opened'
    })
    return delivered ? undefined : `no PR was created for branch ${branch}`
  }

  async function markNeedsHuman(binding, ticket, reason) {
    if (!ticket || ticket.source?.kind === 'task') return
    const current = repo.tickets.get(ticket.ticketId) ?? ticket
    await repo.tickets.put(ticket.ticketId, {
      ...current, state: 'needs_human', waitReason: reason, updatedAt: new Date().toISOString(),
    })
    if (current.source?.kind === 'run' && current.branch) {
      for (const t of repo.ticketsOfWorkspace(binding.workspaceId)) {
        if (t.objectType === 'pr' && t.branch === current.branch && t.ticketId !== current.ticketId) {
          await repo.tickets.put(t.ticketId, { ...t, state: 'needs_human', waitReason: reason, updatedAt: new Date().toISOString() })
        }
      }
    }
  }

  function worktreePathFor(binding, run) {
    const tree = repo.worktreeOf(run.worktreeId ?? `${run.workspaceId}|${run.branch}`)
    if (!tree || tree.state === 'reclaimed') {
      // Never fall back to the main project directory: a missing worktree is a
      // lost scene (AT-16), not permission to work in the user's checkout.
      throw new Error('worktree is missing or reclaimed; refusing to fall back to the workspace directory')
    }
    return tree.path
  }

  /**
   * The latest triage Run's Session for an Issue: triage and the approved
   * work Run share one Session ("one Issue, one Session"). Archived or
   * missing Sessions are not reused.
   */
  function latestTriageRun(repo, ticket) {
    const runs = repo.runsOfTicket(ticket.ticketId)
      .filter(r => r.purpose === 'triage' && r.sessionId && r.endedAt)
      .sort((a, b) => String(b.endedAt).localeCompare(String(a.endedAt)))
    return runs[0] ?? null
  }
  function triageSessionId(repo, ticket) {
    return latestTriageRun(repo, ticket)?.sessionId ?? null
  }

  async function headOf(binding, run) {
    try {
      const out = await proxiedRun(binding)(['git', 'rev-parse', 'HEAD'], { cwd: worktreePathFor(binding, run) })
      return out.code === 0 ? out.stdout.trim() : undefined
    } catch { return undefined }
  }

  async function remoteHead(binding, branch) {
    const out = await proxiedRun(binding)(['git', 'ls-remote', '--heads', 'origin', branch], { cwd: binding.workspacePath })
    if (out.code !== 0) return null
    const line = out.stdout.trim().split('\n')[0] ?? ''
    return line.split(/\s+/)[0] || null
  }

  /** Tool: push the Run branch through the plugin (intent recorded). */
  async function pushFromWorker(sessionId) {
    const run = repo.runOf(runIdOfSession(sessionId, 'superagent_push'))
    if (!run) throw new Error('superagent_push: run missing')
    const binding = repo.bindingOf(run.workspaceId)
    const branch = run.branch
    if (!binding || !branch) throw new Error('superagent_push: run has no branch')
    assertReleaseTaskActive(run, 'superagent_push')
    const cwd = worktreePathFor(binding, run)
    const head = await proxiedRun(binding)(['git', 'rev-parse', 'HEAD'], { cwd })
    const headSha = head.code === 0 ? head.stdout.trim() : undefined
    const callId = `push:${run.runId}:${shortHash(branch + (headSha ?? ''))}`
    const intent = {
      callId, workspaceId: run.workspaceId, runId: run.runId, toolName: 'superagent_push',
      argumentsDigest: shortHash(branch), expectedExternal: { branch, headSha },
      status: 'intent', createdAt: new Date().toISOString(),
    }
    await repo.calls.put(callId, intent)
    const push = await proxiedRun(binding)(['git', 'push', 'origin', branch], { cwd })
    if (push.code !== 0) {
      // The push may have reached the remote before the CLI reported a failure.
      const remote = await remoteHead(binding, branch)
      if (headSha && remote === headSha) {
        await repo.calls.put(callId, { ...intent, status: 'confirmed', receipt: { branch, headSha, reconciled: true } })
        await recordReleasePush(run, headSha)
        return { ok: true, branch, headSha }
      }
      await repo.calls.put(callId, { ...intent, status: 'unknown', lastError: redact(push.stderr.trim()).slice(0, 300) })
      throw new Error(`superagent_push failed: ${redact(push.stderr.trim()).slice(0, 300)}`)
    }
    await repo.calls.put(callId, { ...intent, status: 'confirmed', receipt: { branch, headSha } })
    await recordReleasePush(run, headSha)
    return { ok: true, branch, headSha }
  }

  /**
   * A push from a release task's own Run is an authorized version PR commit:
   * remember its head on the task so the ownership check accepts exactly this
   * commit (and keeps the creation receipt for the PR identity).
   */
  async function recordReleasePush(run, headSha) {
    const release = releaseTaskOf(run)
    if (!release || !headSha || release.state === 'cancelled') return
    await repo.releaseTasks.put(release.taskId, {
      ...release, versionPrAuthorizedHead: headSha, updatedAt: new Date().toISOString(),
    })
  }

  /**
   * Tool: post one comment on the Run's PR/Issue through the plugin. The
   * CallIntent is recorded before the call so our own webhook echo is
   * recognised and never re-triggers a Run (design §6.2).
   */
  async function commentFromWorker(sessionId, body) {
    const run = repo.runOf(runIdOfSession(sessionId, 'superagent_comment'))
    if (!run) throw new Error('superagent_comment: run missing')
    if (run.purpose === 'task') throw new Error('superagent_comment: a task Run has no Issue or PR of its own to comment on')
    const binding = repo.bindingOf(run.workspaceId)
    const ticket = repo.tickets.get(run.ticketId)
    if (!binding || !ticket) throw new Error('superagent_comment: binding or ticket missing')
    const text = String(body ?? '').trim()
    if (!text) throw new Error('superagent_comment: body is required')
    const target = ticket.number
    if (target === undefined) throw new Error('superagent_comment: ticket has no number')
    const callId = `comment:${run.runId}:${shortHash(text)}`
    const existing = repo.calls.get(callId)
    if (existing?.status === 'confirmed' && existing.receipt?.commentId) {
      return { ok: true, commentId: existing.receipt.commentId, duplicate: true }
    }
    const intent = {
      callId, workspaceId: run.workspaceId, runId: run.runId, toolName: 'superagent_comment',
      argumentsDigest: shortHash(text), expectedExternal: { number: target, bodyDigest: shortHash(text) },
      status: 'intent', createdAt: new Date().toISOString(),
    }
    await repo.calls.put(callId, intent)
    try {
      const forge = forgeFor(binding)
      const posted = await forge.comment(binding.project.repository, target, text, { objectType: ticket.objectType })
      await repo.calls.put(callId, { ...intent, status: 'confirmed', receipt: { commentId: posted.id, url: posted.url } })
      return { ok: true, commentId: posted.id ?? null, url: posted.url ?? null }
    } catch (error) {
      await repo.calls.put(callId, { ...intent, status: 'unknown', lastError: redact(String(error?.message ?? error)) })
      // A comment whose outcome is unknown cannot be echo-suppressed by id: a
      // human must check it instead of risking a duplicate or a loop.
      await markNeedsHuman(binding, ticket, 'comment outcome is unknown; check the PR before continuing')
      return { ok: false, error: redact(String(error?.message ?? error)) }
    }
  }

  /**
   * Post the review conclusion on the PR. A review Run's result must be
   * visible on the PR itself, so this does not depend on the Worker posting
   * a comment. One CallIntent per (PR, reviewed commit, conclusion text)
   * dedupes repeated reviews and suppresses the poller's echo of our own
   * comment; an unknown outcome is never retried (it could duplicate).
   */
  async function commentReviewConclusion({ binding, ticket, run, report }) {
    const current = repo.tickets.get(ticket.ticketId) ?? ticket
    const reviewedHead = run.reviewedHead ?? current.headSha
    if (!binding || !ticket || ticket.objectType !== 'pr' || !reviewedHead || !report) return null
    const text = reviewCommentText({ reviewedHead, headSha: current.headSha, report })
    // The digest covers the conclusion without the head-moved note, so a
    // repeated review of the same commit and conclusion is the same
    // CallIntent even after the PR head has moved.
    const digest = shortHash(reviewCommentText({ reviewedHead, report }))
    // The key is the PR, the reviewed commit and the conclusion text: a
    // repeated review of the same commit reuses the same CallIntent (and its
    // confirmed receipt), a new commit or changed conclusion is a new one.
    const callId = `review-comment:${ticket.ticketId}:${reviewedHead}:${digest}`
    const existing = repo.calls.get(callId)
    if (existing) return existing.receipt ?? null
    const intent = {
      callId, workspaceId: binding.workspaceId, runId: run.runId, toolName: 'superagent_review_comment',
      argumentsDigest: digest,
      expectedExternal: { number: ticket.number, repository: binding.project.repository, headSha: reviewedHead, bodyDigest: digest },
      status: 'intent', createdAt: new Date().toISOString(),
    }
    await repo.calls.put(callId, intent)
    try {
      const posted = await forgeFor(binding).comment(binding.project.repository, ticket.number, text, { objectType: 'pr' })
      const receipt = { commentId: posted.id ?? null, url: posted.url ?? null }
      await repo.calls.put(callId, { ...intent, status: 'confirmed', receipt })
      return receipt
    } catch (error) {
      await repo.calls.put(callId, { ...intent, status: 'unknown', lastError: redact(String(error?.message ?? error)) })
      log(`run ${run.runId}: review comment failed: ${redact(String(error?.message ?? error))}`)
      // Like a Worker comment with an unknown outcome: a human must check the
      // PR rather than risk posting a duplicate.
      await markNeedsHuman(binding, ticket, 'review conclusion comment outcome is unknown; check the PR before continuing')
      return null
    }
  }

  /**
   * Post the triage conclusion on the external Issue. One CallIntent per
   * (Issue, conclusion text) dedupes a repeated triage and suppresses the
   * poller's echo of our own comment; an unknown outcome is never retried.
   */
  async function commentTriageConclusion({ binding, ticket, run, report }) {
    if (!binding || !ticket || ticket.objectType !== 'issue' || !report) return null
    const text = triageCommentText({ report })
    const digest = shortHash(text)
    const callId = `triage-comment:${ticket.ticketId}:${digest}`
    const existing = repo.calls.get(callId)
    if (existing) {
      if (existing.status === 'confirmed') return existing.receipt ?? null
      return null
    }
    const intent = {
      callId, workspaceId: binding.workspaceId, runId: run.runId, toolName: 'superagent_triage_comment',
      argumentsDigest: digest,
      expectedExternal: { number: ticket.number, repository: binding.project.repository, bodyDigest: digest },
      status: 'intent', createdAt: new Date().toISOString(),
    }
    await repo.calls.put(callId, intent)
    try {
      const posted = await forgeFor(binding).comment(binding.project.repository, ticket.number, text, { objectType: 'issue' })
      const receipt = { commentId: posted.id ?? null, url: posted.url ?? null }
      await repo.calls.put(callId, { ...intent, status: 'confirmed', receipt })
      return receipt
    } catch (error) {
      await repo.calls.put(callId, { ...intent, status: 'unknown', lastError: redact(String(error?.message ?? error)) })
      log(`run ${run.runId}: triage comment failed: ${redact(String(error?.message ?? error))}`)
      return null
    }
  }

  /**
   * Merge the creation receipt into the PR Ticket, whether the PR event
   * arrived before (external ticket) or after (no ticket yet). The receipt is
   * the provenance proof, so an existing external ticket is upgraded here.
   */
  async function linkPrForRun({ binding, ticket, run, pr }) {
    const now = new Date().toISOString()
    const prKey = [binding.workspaceId, binding.project.repository, 'pr', String(pr.number)].join('|')
    // A task Run's PR is a task PR and a release Run's PR is a release PR:
    // both are recorded so they can be shown and reclaimed, but neither is an
    // internal development PR of this workspace (no base sync, conflict repair,
    // review or work triggers).
    const taskPr = run.purpose === 'task' || run.purpose === 'release'
    const sourceKind = prSourceKindForRun(run)
    let prTicket = repo.tickets.get(prKey)
    if (!prTicket) {
      prTicket = {
        ticketId: prKey, workspaceId: binding.workspaceId, objectType: 'pr', number: pr.number,
        repository: binding.project.repository, state: 'tracking', title: pr.title ?? '',
        labels: [], externalState: 'open',
        source: taskPr
          ? { kind: sourceKind, runId: run.runId, actor: ticket?.source?.actor }
          : { kind: 'run', runId: run.runId, actor: ticket?.source?.actor },
        links: ticket && !taskPr ? [{ ticketId: ticket.ticketId, relation: 'implements', originRunId: run.runId }] : [],
        branch: run.branch, worktreeId: run.worktreeId,
        ...(pr.headSha ? { headSha: pr.headSha } : {}),
        // No version yet: the platform's own event (whose updated_at is older
        // than this receipt's local clock) must still be adopted when it lands.
        createdAt: now, updatedAt: now,
      }
    } else if (taskPr) {
      prTicket = {
        ...prTicket, source: { kind: sourceKind, runId: run.runId, actor: prTicket.source?.actor ?? ticket?.source?.actor },
        branch: prTicket.branch ?? run.branch, worktreeId: prTicket.worktreeId ?? run.worktreeId, updatedAt: now,
      }
    } else {
      let links = [...(prTicket.links ?? [])]
      if (ticket) {
        // The PR body's `Closes #n` may have linked the Issue as `references`
        // before this receipt was recorded; the receipt upgrades that link.
        const existing = links.find(l => l.ticketId === ticket.ticketId)
        if (!existing) links.push({ ticketId: ticket.ticketId, relation: 'implements', originRunId: run.runId })
        else if (existing.relation !== 'implements') {
          links = links.map(l => l === existing ? { ...l, relation: 'implements', originRunId: run.runId } : l)
        }
      }
      const source = prTicket.source?.kind === 'run'
        ? prTicket.source
        : { kind: 'run', runId: run.runId, actor: prTicket.source?.actor ?? ticket?.source?.actor }
      prTicket = {
        ...prTicket, links, source,
        branch: prTicket.branch ?? run.branch,
        worktreeId: prTicket.worktreeId ?? run.worktreeId,
        updatedAt: now,
      }
    }
    await repo.tickets.put(prKey, prTicket)
    if (ticket && !taskPr) {
      const links = [...(ticket.links ?? [])]
      if (!links.some(l => l.ticketId === prKey)) links.push({ ticketId: prKey, relation: 'implemented-by', originRunId: run.runId })
      await repo.tickets.put(ticket.ticketId, {
        ...ticket, links,
        branch: ticket.branch ?? run.branch,
        worktreeId: ticket.worktreeId ?? run.worktreeId,
        updatedAt: now,
      })
    }
    return prTicket
  }

  /**
   * The synthetic PR repair kind (base sync or conflict fix) this Run was
   * queued for, or null. Synchronous on purpose: a Run that is not a synthetic
   * repair must reach its worktree and Session without an extra await.
   */
  function syntheticRepairKind(run, ticket) {
    if (run.purpose !== 'work' || ticket.objectType !== 'pr' || ticket.source?.kind !== 'run') return null
    const record = (run.triggerEventIds ?? []).map(id => repo.events.get(id)).find(Boolean)
    const kind = record?.payload?.kind ?? record?.kind
    return SYNTHETIC_PR_EVENT_KINDS.has(kind) ? kind : null
  }

  /**
   * A synthetic PR repair Run was queued while its PR was open; a human may
   * have merged or closed the PR while the Run waited for a slot. Terminal
   * state wins: the platform is asked once, the Ticket is repaired to its
   * terminal state and no worktree or Session is created (issue #219). An
   * unreadable answer is never terminal, so a repair on an open PR still runs.
   * @returns {Promise<{reason: string, kind: string}|null>}
   */
  async function skipTerminalRepair(run, ticket, kind) {
    const binding = repo.bindingOf(run.workspaceId)
    if (!binding) return null
    // A Ticket the poll already repaired to a terminal state needs no read.
    const known = terminalPrState({ state: ticket.externalState })
    if (known) return { kind, reason: `PR #${ticket.number} is ${known}; the ${kind} repair is skipped` }
    let facts
    try {
      facts = await forgeFor(binding).viewPr(binding.project.repository, ticket.number)
    } catch (error) {
      log(`run ${run.runId}: PR #${ticket.number} state is unknown: ${redact(String(error?.message ?? error))}`)
      return null
    }
    const terminal = terminalPrState(facts)
    if (!terminal) return null
    await repo.tickets.put(ticket.ticketId, {
      ...ticket, state: 'closed', externalState: terminal,
      waitReason: undefined, recoveryCondition: undefined, updatedAt: new Date().toISOString(),
    })
    return { kind, reason: `PR #${ticket.number} is ${terminal}; the ${kind} repair is skipped` }
  }

  /** Execute one queued Run to completion. Returns the final run status. */
  async function execute(runId) {
    const run = repo.runOf(runId)
    if (!run) return 'missing'
    const binding = repo.bindingOf(run.workspaceId)
    const release = run.purpose === 'release' && run.releaseTaskId ? repo.releaseTasks.get(run.releaseTaskId) : null
    if (release?.state === 'cancelled') {
      const ended = { ...run, status: 'cancelled', error: 'release task was cancelled', endedAt: new Date().toISOString() }
      await repo.runs.put(runId, ended)
      await worktrees.retain?.(run.worktreeId, 'retained')
      if (finishRun) await finishRun(runId, ended)
      return 'cancelled'
    }
    const task = run.purpose === 'task'
    const taskRecord = task && run.taskId ? repo.taskOf(run.taskId) : null
    const ticket = repo.tickets.get(run.ticketId)
      ?? (release && binding ? releaseTicketFor(run, release, binding) : null)
      ?? (task && binding ? taskTicketFor(run, binding, taskRecord) : null)
    if (!binding || !ticket) {
      await repo.runs.put(runId, { ...run, status: 'failed', error: 'binding or ticket missing', endedAt: new Date().toISOString() })
      if (finishRun) await finishRun(runId, { status: 'failed', error: 'binding or ticket missing' })
      return 'failed'
    }
    // A synthetic PR repair Run (base sync or conflict fix) was queued while
    // the PR was open; a human may have merged or closed it while the Run
    // waited for a slot. Terminal state wins: no worktree, no Session and no
    // wasted Worker turn for a PR that needs no repair (issue #219).
    const repairKind = syntheticRepairKind(run, ticket)
    if (repairKind) {
      const skipped = await skipTerminalRepair(run, ticket, repairKind)
      if (skipped) {
        await repo.runs.put(runId, {
          ...run, status: 'cancelled', error: skipped.reason, endedAt: new Date().toISOString(),
        })
        if (finishRun) await finishRun(runId, { status: 'cancelled', error: skipped.reason })
        log(`run ${runId}: skipped ${skipped.kind}: ${skipped.reason}`)
        return 'cancelled'
      }
    }
    const review = run.purpose === 'review'
    const triage = run.purpose === 'triage'
    // An Epic turn is a Run of the Epic Issue that resumes the Epic's one
    // long-lived Session (ADR 0036 §6); a work Run of a sub Issue is cut from
    // the Epic branch and targets it with its PR (ADR 0036 §4).
    const epicTurn = run.purpose === 'epic'
    const epicRecord = epicTurn ? repo.epicOfTicket(run.workspaceId, run.ticketId) : null
    const subEpic = run.purpose === 'work' && binding ? repo.epicOfSubTicket(run.workspaceId, run.ticketId) : null
    let sessionId = `session-${randomUUID()}`
    const started = new Date().toISOString()
    const branch = review || triage ? undefined : (run.branch
      ?? (epicTurn ? epicRecord?.branch : null)
      ?? (ticket.objectType === 'issue' ? ticket.branch ?? `agent/issue-${ticket.number}` : ticket.branch))
    let worktreePath = null
    let worktreeId = null
    let baseCommit = run.baseCommit
    let baseSync = null
    try {
      if (review) {
        const headSha = run.reviewedHead ?? ticket.headSha
        const tree = await worktrees.ensureReview(binding, ticket, headSha, ticket.headRef)
        worktreePath = tree.path
        worktreeId = tree.worktreeId
        baseCommit = tree.baseCommit
      } else if (triage) {
        // Read-only triage: a detached snapshot of the base branch, never the
        // user's checkout. No branch and no development worktree exist yet;
        // both are created only after the operator approves the Issue.
        const snapshot = await worktrees.ensureBaseSnapshot(binding, { holder: runId })
        if (snapshot.ok && snapshot.path) {
          worktreePath = snapshot.path
          baseCommit = snapshot.commit
          baseSync = {
            ok: true, baseBranch: snapshot.baseBranch, commit: snapshot.commit,
            fetchedAt: snapshot.sync?.fetchedAt, ...(snapshot.relation ? { relation: snapshot.relation } : {}),
          }
        } else {
          worktreePath = binding.workspacePath
          baseSync = {
            ok: false, baseBranch: snapshot.baseBranch, commit: snapshot.commit ?? null,
            error: snapshot.error ?? 'base snapshot unavailable',
            fetchedAt: snapshot.sync?.fetchedAt,
          }
        }
      } else if (ticket.objectType === 'issue' || ticket.source?.kind === 'run' || run.purpose === 'release' || task) {
        // A release version PR is cut from the frozen base commit the target
        // version was computed from; every other new branch starts from the
        // just-fetched origin/<baseBranch> and ensure() resolves an existing
        // branch's own tip instead.
        // A sub Issue's branch is cut from the Epic branch, not the project base
        // branch, so its PR composes onto the Epic's integration branch.
        const tree = await worktrees.ensure(binding, ticket, branch, release?.baseCommit,
          subEpic ? { baseBranch: subEpic.branch } : {})
        worktreePath = tree.path
        worktreeId = tree.worktreeId
        baseCommit = tree.baseCommit
        baseSync = tree.baseSync ?? null
      }
    } catch (error) {
      const errorText = redact(String(error?.message ?? error))
      await repo.runs.put(runId, { ...run, status: 'failed', sessionId, error: errorText, endedAt: new Date().toISOString() })
      if (finishRun) await finishRun(runId, { status: 'failed', error: errorText })
      log(`run ${runId}: worktree failed: ${errorText}`)
      return 'failed'
    }

    const pr = run.purpose === 'work' && ticket.workspaceId === binding.workspaceId && ticket.repository === binding.project.repository
      ? developmentPr(repo, ticket, branch) : null
    let previousId = triage
      ? triageSessionId(repo, ticket)
      : developmentSessionId(repo, pr, worktreeId)
    // The Epic Session is one long-lived Session the Epic stores on its record,
    // so every turn continues the same conversation (ADR 0036 §6).
    if (epicTurn && epicRecord?.sessionId) previousId = epicRecord.sessionId
    let approvedFromTriage = false
    const hadWorkRun = repo.runsOfTicket(ticket.ticketId).some(r => r.runId !== runId && r.purpose === 'work')
    if (!previousId && run.purpose === 'work' && !pr && !hadWorkRun && ticket.approval) {
      // "One Issue, one Session": the first work Run after approval continues
      // the triage Session instead of opening a new one; its cwd moves to the
      // worktree. Later work Runs without an open PR keep the existing rule.
      previousId = triageSessionId(repo, ticket)
      approvedFromTriage = Boolean(previousId)
    }
    // The triage Session is titled "分诊 · …"; when the same Session resumes as
    // the approved work Run, its own previous title is replaced (a human
    // rename stays). Only the plugin's triage title is known to be ours.
    let previousTitle
    if (approvedFromTriage && previousId) {
      const triageRun = latestTriageRun(repo, ticket)
      if (triageRun) {
        previousTitle = formatSessionTitle({
          type: '分诊', object: `#${ticket.number}`, summary: ticket.title ?? '', id: shortHash(triageRun.runId, 4),
        })
      }
    }
    const archived = previousId && sessionIsArchived(ctx, previousId)
    if (previousId && !archived) sessionId = previousId
    else if (archived) previousId = null
    // A Session kept live and idle by the host (for example one opened in the
    // GUI) is borrowed for this turn instead of creating a second writer.
    const adoptedAgent = sessionId === previousId ? idleHostAgent(ctx, sessions, sessionId) : undefined
    const baseRun = { ...run }
    delete baseRun.deferredUntil
    delete baseRun.error
    await repo.runs.put(runId, {
      ...baseRun, status: 'running', sessionId, startedAt: started,
      ...(previousId && pr ? { continuationOf: pr.source.runId } : {}),
      ...(worktreeId ? { worktreeId } : {}), ...(branch ? { branch } : {}), baseCommit,
      ...(baseSync ? { baseSync } : {}),
      ...(review ? { reviewedHead: baseCommit } : {}),
    })
    // The first Epic turn mints the Session; later turns resume it from here.
    if (epicTurn && epicRecord && epicRecord.sessionId !== sessionId) {
      await repo.epics.put(epicKey(epicRecord.workspaceId, epicRecord.ticketId), { ...epicRecord, sessionId, updatedAt: started })
    }

    const priorRuns = repo.runsOfTicket(ticket.ticketId).filter(r => r.runId !== runId && r.endedAt)
    const linkedTickets = (ticket.links ?? [])
      .map(l => repo.tickets.get(l.ticketId)).filter(Boolean)
    const record = (run.triggerEventIds ?? []).map(id => repo.events.get(id)).find(Boolean)
    // The stored Event wraps the normalized event in `payload`; the Worker
    // prompt needs the event's own kind/body/actor fields.
    const event = record ? { ...record, ...(record.payload ?? {}) } : { kind: 'manual', body: '' }
    const prompt = buildWorkerPrompt({
      ticket, linkedTickets, event, run, priorRuns, binding,
      worktreePath: worktreePath ?? binding.workspacePath,
      branch: review ? `detached at ${String(baseCommit ?? '').slice(0, 12)}` : (branch ?? binding.policy.baseBranch),
      review,
      triage,
      approvedFromTriage,
      baseSync,
      worktreeBase: baseCommit,
      release,
      releaseRepair: run.repair === true,
      task,
      taskInstruction: taskRecord?.instruction ?? '',
      taskRepository: taskRecord?.repository ?? '',
      epic: epicTurn ? epicRecord : null,
      epicSub: subEpic ? { epic: subEpic, sub: subEpic.subs.find(item => item.ticketId === ticket.ticketId) } : null,
      prompts: prompts(),
    })
    const sessionTitle = formatSessionTitle({
      type: release ? '版本' : review ? '评审' : triage ? '分诊' : task ? '任务' : epicTurn ? 'Epic' : ticket.objectType === 'issue' ? '问题' : '合并',
      object: release ? release.targetTag : task ? (binding.project?.repository ?? ticket.repository ?? '') : `#${ticket.number}`,
      summary: release ? '发布版本 PR' : task ? taskSummary(taskRecord?.instruction ?? ticket.title ?? '') : ticket.title ?? '',
      id: shortHash(runId, 4),
    })

    const runCounter = { calls: 0, turnEnd: null, errors: [] }
    toolCalls.set(runId, runCounter)
    let releaseGitDir = null
    const timeoutMs = triage
      ? Math.max(60_000, Math.min(binding.policy.sessionTimeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS, TRIAGE_TIMEOUT_CAP_MS))
      : (binding.policy.sessionTimeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS)
    const start = () => launcher.start({
      sessionId, resume: sessionId === previousId,
      ...(adoptedAgent ? { adoptedAgent } : {}),
      binding,
      run: { runId },
      workspacePath: binding.workspacePath,
      preset: binding.policy.agentPreset,
      model: binding.policy.model,
      cwd: worktreePath ?? undefined,
      title: sessionTitle,
      ...(previousTitle ? { previousTitle } : {}),
      setup: async (agentCtx, agent) => {
        // Unattended: no human answers ask_user_question or approvals, so a
        // Worker must never block on either (stage 0 finding: ask hangs when
        // no local answerer exists). Approval policy stays `never`; it is a
        // session knob, not a tool restriction.
        agent.session.append('approval/policy', { policy: 'never' })
        // The host's defaultPreset only seeds a genuinely fresh session.
        // Because the approval policy is pinned above, the host's
        // pinInitialPermission sees a partially initialized session and
        // never applies defaultPreset; write the mode explicitly so a Worker
        // is never silently downgraded to workspace-write.
        agent.session.append('sandbox/mode', { mode: 'danger-full-access' })
        try { ctx.get('permissionPresets')?.set(agent.session, 'danger-full-access') } catch (error) {
          log(`run ${runId}: danger-full-access preset unavailable: ${redact(String(error?.message ?? error))}`)
        }
      },
      prompt,
      source: { kind: SESSION_SOURCE_KIND, fields: { runId, ticketId: ticket.ticketId } },
      timeoutMs,
      abortIf: () => shuttingDown || releaseTaskOf(run)?.state === 'cancelled',
      onEvent: (event) => {
        if (event.type === 'tool/call') runCounter.calls += 1
        if (event.type === 'tool/result' && event.data?.message?.isError) runCounter.errors.push(String(event.data?.message?.toolCallId ?? ''))
        if (event.type === 'turn/end' && runCounter.turnEnd === null) runCounter.turnEnd = event
      },
      onError: (payload) => {
        runCounter.errors.push(`agent/error:${String(payload?.error?.message ?? payload?.error ?? 'unknown').slice(0, 200)}`)
      },
      prepare: async (handle) => {
        // A linked worktree's index/objects/refs live in the repository's
        // shared Git directory, which is outside the Worker's workspace root
        // (the worktree). The host only grants that directory to Sessions of
        // `dsh-experimental-worktree`; a plugin-owned worktree must register
        // it itself or `git add`/`commit` is denied by the sandbox. Review
        // Runs are read-only and never get the grant. Failure only logs: the
        // Run's semantics stay the Worker's report.
        if (review || triage || !worktreePath) return
        try {
          const common = await proxiedRun(binding)(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: worktreePath })
          const directory = common.code === 0 ? common.stdout.trim() : ''
          if (!directory) {
            log(`run ${runId}: git common dir not resolved: ${redact(common.stderr.trim()).slice(0, 200)}`)
          } else {
            const sandboxPolicy = ctx.get('sandboxPolicy')
            if (typeof sandboxPolicy?.registerWritableRoot === 'function') {
              releaseGitDir = sandboxPolicy.registerWritableRoot(handle.agent.session, directory)
            }
          }
        } catch (error) {
          log(`run ${runId}: git common dir grant failed: ${redact(String(error?.message ?? error))}`)
        }
      },
      beforeDispose: async () => {
        try { releaseGitDir?.() } catch (error) { log(`run ${runId}: git common dir release failed: ${redact(String(error?.message ?? error))}`) }
        releaseGitDir = null
      },
    })
    let outcome = await start().done
    // A Session still held by its host Agent (busy) or by another write handle
    // is not a failure of the Run: wait in the queue and retry once the owner
    // releases it, without consuming the retry budget or racing the owner.
    const deferredReason = !outcome.ok && !shuttingDown && (
      outcome.phase === 'busy'
      || (outcome.phase === 'create' && isSessionOwnedError(outcome.error))
    ) ? String(outcome.error ?? 'session is in use') : null
    if (deferredReason) {
      toolCalls.delete(runId)
      reportRefusals.delete(runId)
      if (triage) worktrees.releaseSnapshot(binding.workspaceId, runId)
      const current = repo.runOf(runId) ?? run
      const deferrals = current.deferrals ?? 0
      await repo.runs.put(runId, {
        ...current, status: 'queued', sessionId,
        deferrals: deferrals + 1,
        deferredUntil: new Date(Date.now() + Math.min(SESSION_DEFER_MAX_MS, SESSION_DEFER_MS * 2 ** deferrals)).toISOString(),
        error: redact(deferredReason),
      })
      log(`run ${runId}: session ${sessionId} is in use, deferred: ${redact(deferredReason)}`)
      return 'queued'
    }
    // Only retry a failed open. Once delivery started a retry might duplicate
    // external effects. Never race a live owner of the original Session.
    if (sessionId === previousId && !outcome.ok && outcome.phase === 'create'
      && !shuttingDown && !sessionIsLive(ctx, sessions, previousId)) {
      log(`run ${runId}: could not resume ${previousId}, starting fresh: ${redact(outcome.error)}`)
      sessionId = `session-${randomUUID()}`
      await repo.runs.put(runId, { ...repo.runOf(runId), sessionId })
      outcome = await start().done
    }
    toolCalls.delete(runId)
    if (!outcome.ok && outcome.aborted) {
      const endedAt = new Date().toISOString()
      const interrupted = {
        ...repo.runOf(runId), status: 'interrupted', endedAt, interruptedBy: 'shutdown',
        error: 'host shut down before the worker session started',
      }
      await repo.runs.put(runId, interrupted)
      if (worktreeId) await worktrees.retain(worktreeId, 'retained')
      if (triage) worktrees.releaseSnapshot(binding.workspaceId, runId)
      if (finishRun) await finishRun(runId, interrupted)
      log(`run ${runId}: interrupted (shutdown before start)`)
      return 'interrupted'
    }
    if (!outcome.ok && ['create', 'attach', 'prepare'].includes(outcome.phase)) {
      const errorText = redact(String(outcome.error ?? 'worker session start failed'))
      await repo.runs.put(runId, { ...run, status: 'failed', sessionId, error: errorText, endedAt: new Date().toISOString() })
      if (triage) worktrees.releaseSnapshot(binding.workspaceId, runId)
      if (finishRun) await finishRun(runId, { status: 'failed', error: errorText })
      log(`run ${runId}: worker ${outcome.phase} failed: ${errorText}`)
      return 'failed'
    }
    if (!outcome.ok) log(`run ${runId}: deliver/wait failed: ${redact(String(outcome.error ?? 'unknown'))}`)
    const turnEnd = runCounter.turnEnd
    const timedOut = outcome.timedOut === true
    const report = reports.get(runId)

    let status
    let error
    const turnKind = turnEnd?.data?.reason?.kind
    if (shuttingDown) {
      // Host shutdown is not a business outcome: the Run is interrupted. The
      // cause is recorded so the next start can tell a planned plugin reload
      // (configuration save) from a crash and resume it after verifying that
      // its external actions are settled.
      status = 'interrupted'
      error = 'host shut down while the run was active'
    } else if (timedOut) status = 'cancelled'
    else if (turnKind === 'error' || turnKind === 'blocked') status = 'failed'
    else if (turnKind === 'aborted') status = 'cancelled'
    else if (report) {
      // A needs_human report still closes the Run with no verified success:
      // Run.status stays in its own vocabulary (unverified) and the report
      // drives the Ticket's needs_human state.
      status = report.status === 'succeeded' ? 'succeeded'
        : report.status === 'failed' ? 'failed'
        : 'unverified'
      if (report.status === 'succeeded' && turnKind !== 'completed') {
        // A report without a clean turn end is not verified success (AT-12).
        status = 'unverified'
        error = `turn ended without completion (${turnKind ?? 'unknown'})`
      }
      if (review && report.status === 'succeeded' && run.reviewedHead && ticket.headSha && run.reviewedHead !== ticket.headSha) {
        status = 'unverified'
        error = 'reviewed commit is no longer the PR head'
      }
    } else if (turnKind === 'disposed') {
      status = 'interrupted'
      error = 'worker session was disposed before reporting'
    } else {
      status = 'unverified'
      error = reportRefusals.get(runId) ?? (turnEnd ? 'no report tool call' : 'turn did not end')
    }
    if (status === 'succeeded' && report && (run.purpose ?? 'work') === 'work') {
      // A work Run's deliverable is a PR/MR on its branch: claiming success
      // without one would park the Ticket silently at "waiting for PR review".
      // The PR may have been created with the plugin tool or with the platform
      // CLI, so attribution is by branch, never by CallIntent.
      const closedTicket = ticket && (ticket.state === 'closed' || (ticket.objectType === 'pr' && (ticket.externalState === 'merged' || ticket.externalState === 'closed')))
      if (binding && run.branch && !closedTicket) {
        const check = await verifyWorkPr(binding, run)
        if (check) {
          status = 'unverified'
          error = check
        }
      }
    }
    if (status === 'failed' && turnKind === 'error') error = redact(JSON.stringify(turnEnd.data.reason.error ?? {}).slice(0, 300))
    if (status === 'failed' && runCounter.errors.length > 0 && !error) error = runCounter.errors[0]
    const evidence = { toolCalls: runCounter.calls, turnEnd: turnKind ?? 'none', errors: runCounter.errors.length || undefined }
    const endedAt = new Date().toISOString()
    const finalRun = {
      ...repo.runOf(runId), status, endedAt, report, evidence,
      ...(error ? { error } : {}),
    }
    delete finalRun.deferrals
    delete finalRun.deferredUntil
    if (status === 'interrupted' && shuttingDown) finalRun.interruptedBy = 'shutdown'
    else delete finalRun.interruptedBy
    await repo.runs.put(runId, finalRun)
    if (worktreeId) await worktrees.retain(worktreeId, 'retained')
    if (triage) worktrees.releaseSnapshot(binding.workspaceId, runId)

    // An external PR's review result must be visible on the PR itself, not
    // only in the private Run report: always post the conclusion comment
    // (passed, findings, or waiting) unless the Run was interrupted.
    if (review && report && status !== 'interrupted') {
      await commentReviewConclusion({ binding, ticket, run: finalRun, report })
    }
    if (triage && report && status !== 'interrupted') {
      const receipt = await commentTriageConclusion({ binding, ticket, run: finalRun, report })
      const latest = repo.tickets.get(ticket.ticketId) ?? ticket
      const verdict = report.status === 'succeeded' ? 'actionable'
        : report.status === 'waiting' ? 'needs-info'
          : report.status === 'failed' ? 'not-actionable'
            : report.status === 'needs_human' ? 'needs-human' : 'unknown'
      await repo.tickets.put(ticket.ticketId, {
        ...latest,
        triage: {
          at: endedAt,
          ...(report.summary ? { summary: String(report.summary) } : {}),
          verdict,
          ...(receipt?.commentId !== undefined && receipt?.commentId !== null ? { commentId: receipt.commentId } : {}),
          ...(receipt?.url ? { url: receipt.url } : {}),
        },
        updatedAt: new Date().toISOString(),
      })
    }

    if (status === 'unverified' && error && /^(no PR was created|could not verify PR)/.test(error)) {
      await markNeedsHuman(binding, ticket, error)
    }
    if (finishRun) {
      await finishRun(runId, finalRun)
    }
    log(`run ${runId}: ${status}${report ? '' : ' (no report)'}${error && status === 'unverified' ? ` (${error})` : ''}`)
    reportRefusals.delete(runId)
    return status
  }

  function beginShutdown() { shuttingDown = true }

  return {
    receiveReport, createPrFromWorker, pushFromWorker, commentFromWorker, execute,
    linkPrForRun, remoteHead, beginShutdown,
    hasReport: runId => reports.has(runId),
  }
}
