// @ts-nocheck
// The handler behind every registered plugin tool: each resolves its caller from the tool
// execution context, and every platform write goes through the CallIntent ledger or a Run.
import { CANCEL_CAUSE } from '../core/cancel-cause.ts'
import { imConversationKey } from '../core/im-conversation.ts'
import { inboundKeyFromEvents } from '../core/inbound-key.ts'
import { taskBranchFor, taskTicketId } from '../core/task.ts'
import { newId, shortHash } from '../util/ids.ts'
import { canonicalNumber, isIssueNumber } from '../util/number-id.ts'
import { redact } from '../util/redact.ts'

/**
 * The label an Issue created with `superagent_create_issue(kind, ...)` gets,
 * matching the labels the repository's Issue templates apply (issue #31).
 */
export const ISSUE_KIND_LABEL = { feature: 'enhancement', bug: 'bug' }

/** What the assembly root hands this module. */
export interface ToolHandlersDeps {
  ctx: any
  epicOrchestrator: any
  forgeFor: any
  log: any
  releases: any
  repo: any
  router: any
  runner: any
  sessions: any
  flags: any
  api: any
}

export function createToolHandlers({ ctx, epicOrchestrator, forgeFor, log, releases, repo, router, runner, sessions, flags, api }: ToolHandlersDeps) {
  // ---- tools callbacks --------------------------------------------------
  async function toolReply(ref, text, exec) {
    const sessionId = String(exec.agent?.id ?? '')
    if (!ctx.agents.get(sessionId)) throw new Error('superagent_reply: no calling agent')
    // A conversation's Session history contains earlier [IM ...] headers and
    // reply refs. Only the current message's ref may be answered (or an Issue
    // attributed), so an old ref copied from history cannot answer it.
    const current = sessions.get(sessionId)?.inboundKey
    if (current !== undefined && ref !== current) {
      throw new Error(`superagent_reply: replyTargetRef must be the current message's ref (${current})`)
    }
    // A message whose turn was superseded by a newer message never succeeds.
    const record = repo.inbound.get(ref)
    if (record?.state === 'interrupted') {
      throw new Error('superagent_reply: this message was interrupted by a newer message')
    }
    return await api.sendReply(ref, text)
  }

  async function toolSearchIssues(query, exec) {
    const ws = api.workspaceOfSession(String(exec.agent?.id ?? ''))
    if (!ws) throw new Error('superagent_search_issues: caller has no workspace binding')
    const items = await forgeFor(ws.binding).searchIssues(ws.binding.project.repository, query)
    return { items }
  }

  async function toolCreateIssue(args, exec) {
    const ws = api.workspaceOfSession(String(exec.agent?.id ?? ''))
    if (!ws) throw new Error('superagent_create_issue: caller has no workspace binding')
    const binding = ws.binding
    const repoName = binding.project.repository
    const title = String(args.title ?? '').trim()
    if (!title) throw new Error('superagent_create_issue: title is required')
    const body = String(args.body ?? '')
    // Idempotency: same titled open issue → return the existing one.
    const forge = forgeFor(binding)
    const existing = await forge.searchIssues(repoName, `in:title ${title}`)
    const same = existing.find(i => i.title?.trim().toLowerCase() === title.toLowerCase() && String(i.state ?? 'open').toUpperCase() !== 'CLOSED')
    if (same) return { number: same.number, url: same.url, duplicate: true }
    const created = await forge.createIssue(repoName, { title, body, labels: [] })
    // Auto-label by kind. Applied after creation through `addLabel`, which
    // owns each platform's create-missing-label rule (GitHub and Gitea refuse
    // an unknown label on issue creation; Gitea's create takes label IDs, not
    // names). A failed label write must not lose the created Issue.
    const label = ISSUE_KIND_LABEL[String(args.kind ?? '')]
    if (label) {
      try { await forge.addLabel(repoName, created.number, label) } catch (error) { log(`issue #${created.number} label ${label} failed: ${redact(String(error?.message ?? error))}`) }
    }
    // Record the intent for echo suppression and source attribution. When the
    // caller was triggered by an IM message, that message key rides along so
    // the Ticket can report back to the same conversation once processed.
    const inboundKey = ws.inboundKey ?? await inboundKeyOf(exec)
    const callId = `issue:${shortHash(ws.binding.workspaceId + '|' + created.number)}`
    await repo.calls.put(callId, {
      callId, workspaceId: binding.workspaceId, runId: ws.run?.runId ?? 'system',
      toolName: 'superagent_create_issue', argumentsDigest: shortHash(title + body),
      expectedExternal: { number: created.number, url: created.url, title, repository: repoName },
      ...(inboundKey ? { inboundKey } : {}),
      status: 'confirmed', receipt: { issueNumber: created.number }, createdAt: new Date().toISOString(),
    })
    log(`issue #${created.number} created via IM: ${redact(title)}`)
    return { number: created.number, url: created.url, duplicate: false }
  }

  /**
   * Update an existing Issue of the workspace repository (title, body and/or
   * labels). The change is routed as an Issue event, so the normal admission
   * rules apply: a change on an Issue whose Run is active is steered into that
   * Run; otherwise it may start the next Run. The CallIntent records the
   * expected platform state so the poller's echo of this update is suppressed.
   */
  async function toolUpdateIssue(args, exec) {
    const ws = api.workspaceOfSession(String(exec.agent?.id ?? ''))
    if (!ws) throw new Error('superagent_update_issue: caller has no workspace binding')
    const binding = ws.binding
    const repoName = binding.project.repository
    // An Issue number is a positive integer on GitHub/GitLab/Gitea, or the
    // platform's opaque id on Gitee (e.g. `IL67YF`).
    const number = canonicalNumber(args.number)
    if (!isIssueNumber(number)) throw new Error('superagent_update_issue: number must be a positive integer or issue id')
    const changes = {}
    if (args.title !== undefined) {
      const title = String(args.title).trim()
      if (!title) throw new Error('superagent_update_issue: title must not be empty')
      changes.title = title
    }
    if (args.body !== undefined) changes.body = String(args.body ?? '')
    if (args.labels !== undefined) {
      if (!Array.isArray(args.labels)) throw new Error('superagent_update_issue: labels must be an array of strings')
      changes.labels = [...new Set(args.labels.map(label => String(label ?? '').trim()).filter(Boolean))]
    }
    if (Object.keys(changes).length === 0) {
      throw new Error('superagent_update_issue: provide at least one of title, body or labels')
    }
    const forge = forgeFor(binding)
    let current
    try {
      current = await forge.getIssue(repoName, number)
    } catch (error) {
      throw new Error(`superagent_update_issue: issue #${number} was not found in ${repoName}: ${redact(String(error?.message ?? error))}`)
    }
    if (!current) throw new Error(`superagent_update_issue: issue #${number} was not found in ${repoName}`)

    const inboundKey = ws.inboundKey ?? await inboundKeyOf(exec)
    const callId = newId('issue-update')
    const intent = {
      callId, workspaceId: binding.workspaceId, runId: ws.run?.runId ?? 'system',
      toolName: 'superagent_update_issue', argumentsDigest: shortHash(JSON.stringify(changes)),
      expectedExternal: { number, repository: repoName, ...changes },
      ...(inboundKey ? { inboundKey } : {}),
      status: 'intent', createdAt: new Date().toISOString(),
    }
    await repo.calls.put(callId, intent)
    let updated
    try {
      updated = await forge.updateIssue(repoName, number, changes)
    } catch (error) {
      const message = redact(String(error?.message ?? error))
      await repo.calls.put(callId, { ...intent, status: 'failed', lastError: message })
      throw new Error(`superagent_update_issue: ${message}`)
    }

    // Read the platform's new timestamp so the record of this update is
    // ordered like the poller's observation of the same change.
    const fresh = await forge.getIssue(repoName, number).catch(() => null)
    const ticket = repo.ticketOf(binding.workspaceId, repoName, 'issue', number)
    const title = changes.title ?? fresh?.title ?? current.title ?? ticket?.title ?? ''
    const body = changes.body ?? fresh?.body ?? current.body ?? ticket?.body ?? ''
    const labels = changes.labels ?? (Array.isArray(ticket?.labels) ? ticket.labels : [])
    const labelDelta = changes.labels === undefined
      ? { added: [], removed: [] }
      : {
        added: changes.labels.filter(label => !(ticket?.labels ?? []).includes(label)),
        removed: (ticket?.labels ?? []).filter(label => !changes.labels.includes(label)),
      }
    const kind = changes.title !== undefined || changes.body !== undefined
      ? 'issue_edited'
      : (labelDelta.added.length === 0 && labelDelta.removed.length > 0 ? 'issue_unlabeled' : 'issue_labeled')
    const event = {
      providerEventId: `update:${callId}`, kind, repository: repoName, objectType: 'issue', number,
      title, body, labels, state: ticket?.externalState ?? fresh?.state ?? 'open',
      version: fresh?.updatedAt ?? new Date().toISOString(),
    }
    let result
    try {
      result = await router.handleEvent(binding, event, { selfLogin: await api.selfLoginFor(binding) })
      if (result?.runId) api.pump(binding.workspaceId)
    } catch (error) {
      log(`issue #${number} update routed failed: ${redact(String(error?.message ?? error))}`)
    }
    await repo.calls.put(callId, {
      ...intent, status: 'confirmed',
      receipt: {
        issueNumber: number,
        url: updated.url ?? fresh?.url ?? current.url,
        steered: result?.reason === 'steered',
        // The change was already delivered to a Run (steered or admitted): the
        // poller's echo of it adds nothing. An update left pending is not
        // "handled" — the poller's newer observation may carry the ticket on.
        handled: result?.reason === 'steered' || Boolean(result?.runId),
      },
    })
    log(`issue #${number} updated via IM: ${redact(title)} (${result?.reason ?? 'not routed'})`)
    return {
      number, url: updated.url ?? fresh?.url ?? current.url, title,
      steered: result?.reason === 'steered',
      ...(result?.runId ? { runId: result.runId } : {}),
      reason: result?.reason,
    }
  }

  /**
   * The inbound IM message the calling Session is currently answering, read
   * from its session log (user messages, or session events when only those
   * are exposed).
   */
  async function inboundKeyOf(exec) {
    try {
      const session = exec.agent?.session
      if (!session) return null
      return inboundKeyFromEvents(await session.readEvents())
    } catch (error) { log(`inboundKeyOf failed: ${redact(String(error?.message ?? error))}`) }
    return null
  }

  async function toolGetTicket(number, objectType, exec) {
    const ws = api.workspaceOfSession(String(exec.agent?.id ?? ''))
    if (!ws) throw new Error('superagent_get_ticket: caller has no workspace binding')
    const ticket = repo.ticketOf(ws.binding.workspaceId, ws.binding.project.repository, objectType, number)
    if (!ticket) return { ticket: null }
    const runs = repo.runsOfTicket(ticket.ticketId).map(r => ({ runId: r.runId, status: r.status, report: r.report ?? null }))
    // An Epic or a sub Issue answers "how far is it" from the same durable
    // record the schedule uses, so an IM conversation sees the truth (ADR 0036 §16).
    const epic = objectType === 'issue'
      ? repo.epicOfTicket(ws.binding.workspaceId, ticket.ticketId) ?? repo.epicOfSubTicket(ws.binding.workspaceId, ticket.ticketId)
      : null
    return { ticket, runs, ...(epic ? { epic: epicView(epic) } : {}) }
  }

  /** The Epic facts worth showing: its state, own PR and one row per sub. */
  function epicView(epic) {
    return {
      epicId: epic.epicId,
      number: epic.number,
      state: epic.state,
      branch: epic.branch,
      baseBranch: epic.baseBranch,
      ...(epic.prNumber !== undefined ? { prNumber: epic.prNumber, prUrl: epic.prUrl ?? '' } : {}),
      subs: epic.subs.map(sub => ({
        key: sub.key,
        title: sub.title,
        state: sub.state,
        dependsOn: sub.dependsOn ?? [],
        attempts: sub.attempts ?? 0,
        ...(sub.number !== undefined ? { number: sub.number } : {}),
        ...(sub.prNumber !== undefined ? { prNumber: sub.prNumber } : {}),
      })),
    }
  }

  async function toolReport(args, exec) {
    const sessionId = String(exec.agent?.id ?? '')
    const result = await runner.receiveReport(sessionId, {
      status: args.status, summary: String(args.summary ?? ''),
      ...(Array.isArray(args.changes) ? { changes: args.changes.map(String) } : {}),
      ...(Array.isArray(args.links) ? { links: args.links.map(String) } : {}),
      ...(args.checks ? { checks: String(args.checks) } : {}),
      ...(args.unverified ? { unverified: String(args.unverified) } : {}),
      ...(args.next ? { next: String(args.next) } : {}),
    })
    return result
  }

  async function toolPush(exec) {
    return await runner.pushFromWorker(String(exec.agent?.id ?? ''))
  }

  async function toolCreatePr(args, exec) {
    const sessionId = String(exec.agent?.id ?? '')
    return await runner.createPrFromWorker(sessionId, {
      title: String(args.title ?? ''), body: String(args.body ?? ''),
      ...(args.base ? { base: String(args.base) } : {}),
    })
  }

  async function toolComment(args, exec) {
    return await runner.commentFromWorker(String(exec.agent?.id ?? ''), args.body)
  }

  /**
   * The Epic tools all need the same three facts: the binding of the calling
   * Session, the Run it owns and the Epic Issue Ticket of that Run. Resolving
   * them here keeps the ownership check in one place.
   */
  function epicCallContext(exec, toolName) {
    const entry = sessions.get(String(exec.agent?.id ?? ''))
    const runId = entry?.run?.runId
    if (!runId) throw new Error(`${toolName}: no active Run owns this Session`)
    const run = repo.runOf(runId)
    if (!run) throw new Error(`${toolName}: run missing`)
    const binding = repo.bindingOf(run.workspaceId)
    if (!binding) throw new Error(`${toolName}: workspace binding missing`)
    const ticket = repo.tickets.get(run.ticketId)
    if (!ticket) throw new Error(`${toolName}: ticket missing`)
    return { entry, run, binding, ticket }
  }

  async function toolEpicPlan(args, exec) {
    const { run, binding, ticket } = epicCallContext(exec, 'superagent_epic_plan')
    if (!Array.isArray(args.subs)) throw new Error('superagent_epic_plan: subs must be an array')
    return await epicOrchestrator.plan({ binding, ticket, run, subs: args.subs })
  }

  async function toolEpicReview(args, exec) {
    const { binding, ticket } = epicCallContext(exec, 'superagent_epic_review')
    return await epicOrchestrator.review({
      binding, ticket,
      key: String(args.key ?? ''), verdict: String(args.verdict ?? ''),
      summary: String(args.summary ?? ''),
    })
  }

  async function toolEpicMerge(args, exec) {
    const { binding, ticket } = epicCallContext(exec, 'superagent_epic_merge')
    return await epicOrchestrator.merge({ binding, ticket, key: String(args.key ?? '') })
  }

  async function toolEpicSub(args, exec) {
    const { binding, ticket } = epicCallContext(exec, 'superagent_epic_sub')
    return await epicOrchestrator.decide({
      binding, ticket,
      key: String(args.key ?? ''), action: String(args.action ?? ''),
      reason: String(args.reason ?? ''),
    })
  }

  /**
   * Release control from an IM conversation: confirm a version bump (compute
   * and freeze the target version, start the version PR Worker Run), cancel
   * an unfinished task, retry a paused one, or read the current task status.
   * Only an IM conversation Session may call it; one release task per project
   * at a time.
   */
  async function toolRelease(args, exec) {
    const sessionId = String(exec.agent?.id ?? '')
    const entry = sessions.get(sessionId)
    const record = entry?.inboundKey ? repo.inbound.get(entry.inboundKey) : null
    if (!entry || !record || entry.run || record.synthetic) {
      throw new Error('superagent_release: only an IM conversation Session can manage releases')
    }
    const binding = repo.bindingOf(record.workspaceId)
    if (!binding) throw new Error('superagent_release: caller has no workspace binding')
    const action = String(args.action ?? '')
    if (action === 'status') {
      const task = releases.status(binding)
      return { ok: true, action, task }
    }
    if (action === 'confirm') {
      const result = await releases.request(binding)
      if (!result.ok) return { ok: false, action, reason: result.reason, ...(result.task ? { task: result.task } : {}), ...(result.error ? { error: result.error } : {}), ...(result.currentVersion ? { currentVersion: result.currentVersion, currentTag: result.currentTag, targetVersion: result.targetVersion, targetTag: result.targetTag } : {}) }
      api.scheduleReleaseTick()
      return { ok: true, action, task: result.task }
    }
    if (action === 'cancel') {
      const result = await releases.cancel(binding, args.taskId ? String(args.taskId) : null)
      if (result.ok) api.scheduleReleaseTick()
      return { ok: result.ok, action, reason: result.reason, task: result.task }
    }
    if (action === 'retry') {
      const result = await releases.retry(binding, args.taskId ? String(args.taskId) : null)
      if (result.ok) api.scheduleReleaseTick()
      return { ok: result.ok, action, reason: result.reason, task: result.task }
    }
    throw new Error('superagent_release: action must be confirm, cancel, retry or status')
  }

  /**
   * Start one-off task from the current IM conversation (the caller is an IM
   * conversation Session, never a Run-owned one). The task Session is created
   * in this conversation's workspace: that is the only placement rule. A task
   * is not limited by project or git repository — it may work on any
   * repository (or none), so the optional `repository` argument is only a
   * hint recorded on the Task and never an authorization check. The Run works
   * on its own branch in this workspace's worktree and its result is
   * delivered back to this conversation as an internal message.
   */
  async function toolStartTask(args, exec) {
    const sessionId = String(exec.agent?.id ?? '')
    const entry = sessions.get(sessionId)
    const record = entry?.inboundKey ? repo.inbound.get(entry.inboundKey) : null
    if (!entry || !record || entry.run || record.synthetic) {
      throw new Error('superagent_start_task: only an IM conversation Session can start a task')
    }
    const instruction = String(args.instruction ?? '').trim()
    if (instruction === '') throw new Error('superagent_start_task: instruction is required')
    // Free-form hint for the task prompt and the result report; it is not
    // validated against the configured workspaces.
    const repository = String(args.repository ?? '').trim()
    if (api.activeTaskRuns(record.workspaceId).length > 0) {
      throw new Error('superagent_start_task: a task is already running in this workspace; wait for it to finish or cancel it')
    }
    const now = new Date().toISOString()
    const taskId = newId('task')
    const runId = newId('run')
    const task = {
      taskId, workspaceId: record.workspaceId, repository,
      sourceWorkspaceId: record.workspaceId, conversationKey: imConversationKey(record),
      platform: record.platform, botId: record.botId,
      conversationId: record.conversationId,
      ...(record.conversationType ? { conversationType: record.conversationType } : {}),
      replyTarget: record.replyTarget, instruction, runId,
      createdAt: now, updatedAt: now,
    }
    await repo.tasks.put(taskId, task)
    await repo.runs.put(runId, {
      runId, workspaceId: record.workspaceId, ticketId: taskTicketId(runId),
      triggerEventIds: [], sessionId: '', branch: taskBranchFor(taskId),
      purpose: 'task', taskId, status: 'queued', startedAt: now,
    })
    log(`scheduled ${runId} for task ${taskId} in workspace ${record.workspaceId}${repository ? ` (${repository})` : ''}`)
    api.pump(record.workspaceId)
    return { ok: true, taskId, runId, repository, branch: taskBranchFor(taskId) }
  }

  /** Cancel one task started by this conversation (queued or running). */
  async function toolCancelTask(args, exec) {
    const sessionId = String(exec.agent?.id ?? '')
    const entry = sessions.get(sessionId)
    const record = entry?.inboundKey ? repo.inbound.get(entry.inboundKey) : null
    if (!entry || !record || entry.run) {
      throw new Error('superagent_cancel_task: only an IM conversation Session can cancel a task')
    }
    const taskId = String(args.taskId ?? '').trim()
    const task = taskId !== ''
      ? repo.taskOf(taskId)
      : repo.allTasks().find(t => t.conversationKey === imConversationKey(record) && !t.resultInboundKey)
    if (!task) throw new Error('superagent_cancel_task: task not found')
    if (task.conversationKey !== imConversationKey(record)) {
      throw new Error('superagent_cancel_task: this task was not started by this conversation')
    }
    if (task.resultInboundKey) return { ok: false, reason: 'already-finished', taskId: task.taskId }
    const run = repo.runOf(task.runId)
    if (!run) return { ok: false, reason: 'run-missing', taskId: task.taskId }
    if (run.status === 'queued') {
      const ended = { ...run, status: 'cancelled', endedAt: new Date().toISOString(), error: 'cancelled before it started' }
      await repo.runs.put(run.runId, ended)
      await repo.tasks.put(task.taskId, { ...task, cancelRequestedAt: new Date().toISOString(), updatedAt: new Date().toISOString() })
      await router.finishRun(run.runId, ended)
      await api.reportTaskRunEnd(run.runId)
      return { ok: true, taskId: task.taskId, status: 'cancelled' }
    }
    if (run.status === 'running') {
      const live = [...sessions.values()].find(item => item.run?.runId === run.runId)
      if (live?.agent) {
        await repo.tasks.put(task.taskId, { ...task, cancelRequestedAt: new Date().toISOString(), updatedAt: new Date().toISOString() })
        try { live.agent.cancel?.(CANCEL_CAUSE.interrupt()) } catch {}
        return { ok: true, taskId: task.taskId, status: 'cancelling' }
      }
      return { ok: false, reason: 'not-live', taskId: task.taskId }
    }
    return { ok: false, reason: 'already-finished', taskId: task.taskId }
  }

  return { epicCallContext, epicView, inboundKeyOf, toolCancelTask, toolComment, toolCreateIssue, toolCreatePr, toolEpicMerge, toolEpicPlan, toolEpicReview, toolEpicSub, toolGetTicket, toolPush, toolRelease, toolReply, toolReport, toolSearchIssues, toolStartTask, toolUpdateIssue }
}
