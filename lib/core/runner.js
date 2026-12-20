// Run execution: every Run gets a brand-new Worker Session created through
// `ctx.agents.create` (the only path that yields an AgentHandle with
// dispose()), a plugin-managed worktree, and the Worker's own report tool as
// the business-success signal. turn/end only says the turn closed; without a
// report the Run is `unverified` (design §0-5).
//
// Two purposes share the same machinery:
//   * work   — an Issue or an internal PR: workspace-write worktree on the
//              Run branch; Worker pushes and opens the PR through plugin tools.
//   * review — an external PR: detached tree pinned to the reviewed commit,
//              read-only sandbox + no shell/write tools, trusted base-branch
//              AGENTS.md instead of the PR's own (design §5.4).
import { randomUUID } from 'node:crypto'
import { redact } from '../util/redact.js'
import { shortHash } from '../util/ids.js'
import { buildWorkerPrompt } from './worker-prompt.js'
import { withClosingReference } from './readiness.js'
import { REVIEW_DENY, rewriteAgentInstructions } from './review-guard.js'

export function createRunner({
  ctx, repo, host, worktrees, forge, forgeFor = () => forge, run: runCommand,
  log = () => {}, finishRun = null,
}) {
  const running = new Map() // runId -> { handle, sessionId, promise, abort }
  let shuttingDown = false
  const reports = new Map() // runId -> report (received from tool)
  const toolCalls = new Map() // runId -> { calls, turnEnd, errors }

  function runOfSession(sessionId) {
    for (const [runId, info] of running) if (info.sessionId === sessionId) return { runId, ...info }
    return null
  }

  /** Tool: the Worker's structured report. Identity is the calling Session. */
  async function receiveReport(sessionId, report) {
    const entry = runOfSession(sessionId)
    if (!entry) throw new Error('superagent_report: no active Run owns this Session')
    reports.set(entry.runId, report)
    return { ok: true, runId: entry.runId }
  }

  /** Tool: create the PR for this Run (intent ledger first; source of truth). */
  async function createPrFromWorker(sessionId, { title, body, base }) {
    const entry = runOfSession(sessionId)
    if (!entry) throw new Error('superagent_create_pr: no active Run owns this Session')
    const run = repo.runOf(entry.runId)
    if (!run) throw new Error('superagent_create_pr: run missing')
    if (run.purpose === 'review') throw new Error('superagent_create_pr: a review Run cannot open PRs')
    const binding = repo.bindingOf(run.workspaceId)
    if (!binding) throw new Error('superagent_create_pr: workspace binding missing')
    const branch = run.branch
    const ticket = repo.tickets.get(run.ticketId)
    const forge = forgeFor(binding)
    const targetBase = base ?? binding.policy.baseBranch
    const result = await createPrWithIntent(binding, run, ticket, { title, body, base: targetBase, branch, forge })
    return { number: result.number, url: result.url }
  }

  async function createPrWithIntent(binding, run, ticket, { title, body, base, branch, forge }) {
    if (!branch) throw new Error('superagent_create_pr: run has no branch')
    if (branch === binding.policy.baseBranch) throw new Error('superagent_create_pr: refusing to open a PR from the base branch')
    // Intent first: CallIntent is the only evidence that a PR is internal.
    const callId = `pr:${run.runId}:${shortHash(branch + title)}`
    const existing = repo.calls.get(callId)
    if (existing?.status === 'confirmed' && existing.receipt?.prNumber) {
      // The tool was retried: the ledger already proves this PR. Return the
      // same PR instead of creating a second one.
      return existing.receipt
    }
    const intent = {
      callId, workspaceId: run.workspaceId, runId: run.runId, toolName: 'superagent_create_pr',
      argumentsDigest: shortHash(JSON.stringify({ title, body, base })),
      expectedExternal: { branch, base, headSha: await headOf(binding, run) },
      status: 'intent', createdAt: new Date().toISOString(),
    }
    await repo.calls.put(callId, intent)
    let result
    try {
      // Before creating, reconcile: a previous attempt may have created the PR
      // but lost the receipt.
      const found = await forge.findPrForBranch(binding.project.repository, branch).catch(() => [])
      if (found?.length > 0 && String(found[0].state ?? 'open').toLowerCase() === 'open') {
        result = { number: found[0].number, url: found[0].url, headSha: found[0].headRefOid }
      } else {
        const push = await runCommand(['git', 'push', 'origin', branch], { cwd: worktreePathFor(binding, run) })
        if (push.code !== 0) throw new Error(`push failed: ${redact(push.stderr.trim()).slice(0, 300)}`)
        // The PR body carries the closing keyword so the platform closes the
        // Issue when a human merges (the plugin never closes it itself).
        const prBody = ticket?.objectType === 'issue' ? withClosingReference(body, ticket.number, binding.project.repository) : body
        result = await forge.createPr(binding.project.repository, { head: branch, base, title, body: prBody })
      }
    } catch (error) {
      await repo.calls.put(callId, { ...intent, status: 'unknown', lastError: redact(String(error?.message ?? error)) })
      // Check whether the platform actually created it (receipt lost case).
      const again = await forge.findPrForBranch(binding.project.repository, branch).catch(() => [])
      if (again?.length > 0) {
        result = { number: again[0].number, url: again[0].url, headSha: again[0].headRefOid }
      } else {
        // Neither the response nor the platform shows the PR: the outcome is
        // unknown, so a human must check before anything retries (AT-06).
        await markNeedsHuman(binding, ticket, 'PR creation outcome is unknown; check the platform before retrying')
        throw error
      }
    }
    await repo.calls.put(callId, { ...intent, status: 'confirmed', receipt: { prNumber: result.number, url: result.url, headSha: result.headSha } })
    await linkPrForRun({ binding, ticket, run, pr: { ...result, title } })
    return result
  }

  async function markNeedsHuman(binding, ticket, reason) {
    if (!ticket) return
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

  async function headOf(binding, run) {
    try {
      const out = await runCommand(['git', 'rev-parse', 'HEAD'], { cwd: worktreePathFor(binding, run) })
      return out.code === 0 ? out.stdout.trim() : undefined
    } catch { return undefined }
  }

  async function remoteHead(binding, branch) {
    const out = await runCommand(['git', 'ls-remote', '--heads', 'origin', branch], { cwd: binding.workspacePath })
    if (out.code !== 0) return null
    const line = out.stdout.trim().split('\n')[0] ?? ''
    return line.split(/\s+/)[0] || null
  }

  /** Tool: push the Run branch through the plugin (intent recorded). */
  async function pushFromWorker(sessionId) {
    const entry = runOfSession(sessionId)
    if (!entry) throw new Error('superagent_push: no active Run owns this Session')
    const run = repo.runOf(entry.runId)
    if (!run) throw new Error('superagent_push: run missing')
    if (run.purpose === 'review') throw new Error('superagent_push: a review Run cannot push')
    const binding = repo.bindingOf(run.workspaceId)
    const branch = run.branch
    if (!binding || !branch) throw new Error('superagent_push: run has no branch')
    if (branch === binding.policy.baseBranch) throw new Error('superagent_push: refusing to push the base branch')
    const cwd = worktreePathFor(binding, run)
    const head = await runCommand(['git', 'rev-parse', 'HEAD'], { cwd })
    const headSha = head.code === 0 ? head.stdout.trim() : undefined
    const callId = `push:${run.runId}:${shortHash(branch + (headSha ?? ''))}`
    const intent = {
      callId, workspaceId: run.workspaceId, runId: run.runId, toolName: 'superagent_push',
      argumentsDigest: shortHash(branch), expectedExternal: { branch, headSha },
      status: 'intent', createdAt: new Date().toISOString(),
    }
    await repo.calls.put(callId, intent)
    const push = await runCommand(['git', 'push', 'origin', branch], { cwd })
    if (push.code !== 0) {
      // The push may have reached the remote before the CLI reported a failure.
      const remote = await remoteHead(binding, branch)
      if (headSha && remote === headSha) {
        await repo.calls.put(callId, { ...intent, status: 'confirmed', receipt: { branch, headSha, reconciled: true } })
        return { ok: true, branch, headSha }
      }
      await repo.calls.put(callId, { ...intent, status: 'unknown', lastError: redact(push.stderr.trim()).slice(0, 300) })
      throw new Error(`superagent_push failed: ${redact(push.stderr.trim()).slice(0, 300)}`)
    }
    await repo.calls.put(callId, { ...intent, status: 'confirmed', receipt: { branch, headSha } })
    return { ok: true, branch, headSha }
  }

  /**
   * Tool: post one comment on the Run's PR/Issue through the plugin. The
   * CallIntent is recorded before the call so our own webhook echo is
   * recognised and never re-triggers a Run (design §6.2).
   */
  async function commentFromWorker(sessionId, body) {
    const entry = runOfSession(sessionId)
    if (!entry) throw new Error('superagent_comment: no active Run owns this Session')
    const run = repo.runOf(entry.runId)
    if (!run) throw new Error('superagent_comment: run missing')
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
   * Merge the creation receipt into the PR Ticket, whether the PR event
   * arrived before (external ticket) or after (no ticket yet). The receipt is
   * the provenance proof, so an existing external ticket is upgraded here.
   */
  async function linkPrForRun({ binding, ticket, run, pr }) {
    const now = new Date().toISOString()
    const prKey = [binding.workspaceId, binding.project.repository, 'pr', String(pr.number)].join('|')
    let prTicket = repo.tickets.get(prKey)
    if (!prTicket) {
      prTicket = {
        ticketId: prKey, workspaceId: binding.workspaceId, objectType: 'pr', number: pr.number,
        repository: binding.project.repository, state: 'tracking', title: pr.title ?? '',
        labels: [], externalState: 'open',
        source: { kind: 'run', runId: run.runId, actor: ticket?.source?.actor },
        links: ticket ? [{ ticketId: ticket.ticketId, relation: 'implements', originRunId: run.runId }] : [],
        branch: run.branch, worktreeId: run.worktreeId,
        ...(pr.headSha ? { headSha: pr.headSha } : {}),
        // No version yet: the platform's own event (whose updated_at is older
        // than this receipt's local clock) must still be adopted when it lands.
        createdAt: now, updatedAt: now,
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
    if (ticket) {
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

  /** Execute one queued Run to completion. Returns the final run status. */
  async function execute(runId) {
    const run = repo.runOf(runId)
    if (!run) return 'missing'
    const binding = repo.bindingOf(run.workspaceId)
    const ticket = repo.tickets.get(run.ticketId)
    if (!binding || !ticket) {
      await repo.runs.put(runId, { ...run, status: 'failed', error: 'binding or ticket missing', endedAt: new Date().toISOString() })
      if (finishRun) await finishRun(runId, { status: 'failed', error: 'binding or ticket missing' })
      return 'failed'
    }
    const review = run.purpose === 'review'
    const sessionId = `session-${randomUUID()}`
    const started = new Date().toISOString()
    let branch = review ? undefined : (run.branch ?? (ticket.objectType === 'issue' ? ticket.branch ?? `agent/issue-${ticket.number}` : ticket.branch))
    let worktreePath = null
    let worktreeId = null
    let baseCommit = run.baseCommit
    try {
      if (review) {
        const headSha = run.reviewedHead ?? ticket.headSha
        const tree = await worktrees.ensureReview(binding, ticket, headSha, ticket.headRef)
        worktreePath = tree.path
        worktreeId = tree.worktreeId
        baseCommit = tree.baseCommit
      } else if (ticket.objectType === 'issue' || ticket.source?.kind === 'run') {
        const tree = await worktrees.ensure(binding, ticket, branch, baseCommit)
        worktreePath = tree.path
        worktreeId = tree.worktreeId
        baseCommit = tree.baseCommit
      }
    } catch (error) {
      const errorText = redact(String(error?.message ?? error))
      await repo.runs.put(runId, { ...run, status: 'failed', sessionId, error: errorText, endedAt: new Date().toISOString() })
      if (finishRun) await finishRun(runId, { status: 'failed', error: errorText })
      log(`run ${runId}: worktree failed: ${errorText}`)
      return 'failed'
    }

    await repo.runs.put(runId, {
      ...run, status: 'running', sessionId, startedAt: started,
      ...(worktreeId ? { worktreeId } : {}), ...(branch ? { branch } : {}), baseCommit,
      ...(review ? { reviewedHead: baseCommit } : {}),
    })

    const priorRuns = repo.runsOfTicket(ticket.ticketId).filter(r => r.runId !== runId && r.endedAt)
    const linkedTickets = (ticket.links ?? [])
      .map(l => repo.tickets.get(l.ticketId)).filter(Boolean)
    const event = (run.triggerEventIds ?? []).map(id => repo.events.get(id)).find(Boolean) ?? {
      kind: 'manual', body: '',
    }
    const prompt = buildWorkerPrompt({
      ticket, linkedTickets, event, run, priorRuns, binding,
      worktreePath: worktreePath ?? binding.workspacePath,
      branch: review ? `detached at ${String(baseCommit ?? '').slice(0, 12)}` : (branch ?? binding.policy.baseBranch),
      review,
      tools: { canCreatePr: !review, canComment: true, canPush: !review },
    })

    // Review stance: no shell/write tools, no approvals, read-only sandbox and
    // a trusted AGENTS.md instead of the PR branch's own (design §5.4).
    const trustedInstructions = review ? await readTrustedInstructions(binding) : null

    let handle
    let releaseGitDir = null
    const runCounter = { calls: 0, turnEnd: null, errors: [] }
    toolCalls.set(runId, runCounter)
    const onEvent = (session, ev) => {
      if (String(session.id) !== sessionId) return
      if (ev.type === 'tool/call') runCounter.calls += 1
      if (ev.type === 'tool/result' && ev.data?.message?.isError) runCounter.errors.push(String(ev.data?.message?.toolCallId ?? ''))
      if (ev.type === 'turn/end' && runCounter.turnEnd === null) runCounter.turnEnd = ev
    }
    const onAgentError = (payload) => {
      if (String(payload?.agent?.id ?? '') === sessionId) runCounter.errors.push(`agent/error:${String(payload?.error?.message ?? payload?.error ?? 'unknown').slice(0, 200)}`)
    }
    const off = ctx.on('session/event', onEvent)
    const offError = ctx.on('agent/error', onAgentError)
    let timedOut = false
    const timeoutMs = binding.policy.workerTimeoutMs ?? 30 * 60 * 1000
    let timer
    try {
      handle = await host.createWorker({
        sessionId,
        workspacePath: binding.workspacePath,
        preset: binding.policy.agentPreset,
        model: binding.policy.model,
        cwd: worktreePath ?? undefined,
        setup: async (agentCtx, agent) => {
          // Unattended: no human answers ask_user_question or approvals, so a
          // Worker must never block on either (stage 0 finding: ask hangs when
          // no local answerer exists). The tool set also has no merge ability.
          agent.session.append('approval/policy', { policy: 'never' })
          try { agentCtx.tools.restrict({ deny: ['ask_user_question'] }) } catch {}
          if (review) {
            try { ctx.get('permissionPresets')?.set(agent.session, 'read-only') } catch (error) {
              log(`run ${runId}: read-only preset unavailable: ${redact(String(error?.message ?? error))}`)
            }
            try { agentCtx.tools.restrict({ deny: REVIEW_DENY }) } catch (error) {
              log(`run ${runId}: review tool restriction failed: ${redact(String(error?.message ?? error))}`)
              throw error
            }
            if (typeof agentCtx.on === 'function') {
              agentCtx.on('agent/pre-step', async (payload, next) => {
                const decision = await next()
                if (decision.kind !== 'enter') return decision
                const rewritten = rewriteAgentInstructions(decision.messages, trustedInstructions ?? '')
                return { ...decision, messages: rewritten.messages }
              }, { prepend: true })
            }
          }
        },
      })
    } catch (error) {
      off()
      offError()
      toolCalls.delete(runId)
      const errorText = redact(String(error?.message ?? error))
      await repo.runs.put(runId, { ...run, status: 'failed', sessionId, error: errorText, endedAt: new Date().toISOString() })
      if (finishRun) await finishRun(runId, { status: 'failed', error: errorText })
      log(`run ${runId}: worker create failed: ${errorText}`)
      return 'failed'
    }
    running.set(runId, { handle, sessionId, branch, worktreePath, worktreeId, review })

    // A linked worktree's index/objects/refs live in the repository's shared
    // Git directory, which is outside the Worker's workspace root (the
    // worktree). The host only grants that directory to Sessions of
    // `dsh-experimental-worktree`; a plugin-owned worktree must register it
    // itself or `git add`/`commit` is denied by the sandbox. Review Runs are
    // read-only and never get the grant. Failure only logs: the Run's
    // semantics stay the Worker's report.
    if (!review && worktreePath) {
      try {
        const common = await runCommand(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: worktreePath })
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
    }

    let resolveTurn
    const done = new Promise((resolve) => { resolveTurn = resolve })
    const off2 = ctx.on('session/event', (session, ev) => {
      if (String(session.id) === sessionId && ev.type === 'turn/end') resolveTurn(ev)
    })
    const off3 = ctx.on('session/disposed', (session) => {
      if (String(session?.id ?? '') === sessionId) resolveTurn({ data: { reason: { kind: 'disposed' } } })
    })
    if (runCounter.turnEnd) resolveTurn(runCounter.turnEnd)
    timer = setTimeout(async () => {
      timedOut = true
      try { handle.agent.cancel({ kind: 'timeout' }) } catch {}
    }, timeoutMs)
    timer.unref?.()
    try {
      host.deliver(handle.agent, prompt, { kind: 'superagent-worker', fields: { runId, ticketId: ticket.ticketId } })
      await done
    } catch (error) {
      log(`run ${runId}: deliver/wait failed: ${redact(String(error?.message ?? error))}`)
    } finally {
      clearTimeout(timer)
    }

    const turnEnd = runCounter.turnEnd
    const report = reports.get(runId)
    running.delete(runId)
    toolCalls.delete(runId)
    off()
    offError()
    off2()
    off3()
    try { releaseGitDir?.() } catch (error) { log(`run ${runId}: git common dir release failed: ${redact(String(error?.message ?? error))}`) }
    releaseGitDir = null
    try { await handle.dispose() } catch (error) { log(`run ${runId}: dispose failed: ${redact(String(error?.message ?? error))}`) }

    let status
    let error
    const turnKind = runCounter.turnEnd?.data?.reason?.kind
    if (shuttingDown) {
      // Host shutdown is not a business outcome: the Run is interrupted and
      // the next start will reconcile its side effects before any retry.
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
      error = turnEnd ? 'no report tool call' : 'turn did not end'
    }
    if (status === 'failed' && turnKind === 'error') error = redact(JSON.stringify(turnEnd.data.reason.error ?? {}).slice(0, 300))
    if (status === 'failed' && runCounter.errors.length > 0 && !error) error = runCounter.errors[0]
    const evidence = { toolCalls: runCounter.calls, turnEnd: turnKind ?? 'none', errors: runCounter.errors.length || undefined }
    const endedAt = new Date().toISOString()
    const finalRun = {
      ...repo.runOf(runId), status, endedAt, report, evidence, ...(error ? { error } : {}),
    }
    await repo.runs.put(runId, finalRun)
    if (worktreeId) await worktrees.retain(worktreeId, 'retained')

    if (finishRun) {
      await finishRun(runId, finalRun)
    }
    log(`run ${runId}: ${status}${report ? '' : ' (no report)'}`)
    return status
  }

  async function readTrustedInstructions(binding) {
    try {
      // Trusted project rules come from the base branch only — never from the
      // reviewed PR head, whose AGENTS.md is untrusted content (§7.3).
      const base = binding.policy.baseBranch
      const show = await runCommand(['git', 'show', `${base}:AGENTS.md`], { cwd: binding.workspacePath })
      return show.code === 0 ? show.stdout : ''
    } catch { return '' }
  }

  function beginShutdown() { shuttingDown = true }

  return {
    receiveReport, createPrFromWorker, pushFromWorker, commentFromWorker, execute, runOfSession,
    linkPrForRun, remoteHead, beginShutdown,
    hasReport: runId => reports.has(runId),
  }
}
