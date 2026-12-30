// @ts-nocheck
// The SuperAgent service: owns the storage domain, the bindings, the plugin
// Sessions and the Run pump. The plugin entry (index.js) only wires host
// services into it.
import { createCommandRunner } from '../util/command.ts'
import { createRepo } from '../store/repo.ts'
import { superagentDomain } from '../store/domain.ts'
import { createSessionHost, idleHostAgent, sessionInUse, ISSUE_UPDATE_SOURCE_KIND, sessionIsArchived, sessionIsLive, SESSION_SOURCE_KIND } from './session-host.ts'
import { createWorktreeManager } from './worktrees.ts'
import { createRunner } from './runner.ts'
import { createRouter } from './router.ts'
import { createForgeRegistry, reviewHeadRefs } from '../forge/index.ts'
import { buildImPrompt, buildIssueUpdateMessage } from './worker-prompt.ts'
import { createUnattendedAnswerer } from './unattended.ts'
import { createProcessedMarker, createReadinessWatcher } from './processed.ts'
import { SYNTHETIC_PR_EVENT_KINDS } from './readiness.ts'
import { createEventPoller, DRAIN_TIMEOUT_MS } from './poller.ts'
import { createReleaseManager, isReleaseTaskInFlight, sameReleaseProject } from '../release/release.ts'
import { createEpicOrchestrator } from './epic-service.ts'
import { inboundKeyFromEvents } from './inbound-key.ts'
import { createSessionRegistry } from './session-registry.ts'
import { createSessionLauncher, DEFAULT_SESSION_TIMEOUT_MS } from './session-lifecycle.ts'
import { createSessionArchive } from './session-archive.ts'
import { createRuntimeConfig, sameValue } from './runtime-config.ts'
import { CANCEL_CAUSE } from './cancel-cause.ts'
import { imConversationKey, imSessionTitle, isImCommand, isImReset, parseReleaseCommand } from './im-conversation.ts'
import { taskBranchFor, taskReportText, taskTicketId } from './task.ts'
import { isOlderVersion } from './ticket-logic.ts'
import { prSourceKindForRun } from './provenance.ts'
import { redact } from '../util/redact.ts'
import { canonicalNumber, isIssueNumber } from '../util/number-id.ts'
import { resolveTokenValue } from '../util/token-ref.ts'
import { shortHash, newId } from '../util/ids.ts'
import { authorizationTarget, isAuthorizedByGrants } from '../im/types.ts'
import { AUTH_CODE_TTL_MS, authPromptText, generateAuthCode, normalizeAuthCode, reusableCode } from '../im/auth.ts'
import { normalizeProxy } from '../util/proxy.ts'
import { normalizeHost } from '../util/host.ts'
import { workspaceDirectory } from '../util/workspace-path.ts'

// The label an Issue created with `superagent_create_issue(kind, ...)` gets,
// matching the labels the repository's Issue templates apply (issue #31).
export const ISSUE_KIND_LABEL = { feature: 'enhancement', bug: 'bug' }

// CallIntent tools that post a comment; an unconfirmed intent must never be
// retried blindly (it could duplicate the comment).
const COMMENT_TOOLS = new Set(['superagent_comment', 'superagent_review_comment', 'superagent_triage_comment'])

// `setIntervalFn`/`clearIntervalFn` are a test seam: a test that asserts which
// interval a timer runs at injects a fake clock instead of waiting for it.
export async function createService({
  ctx, config, log, adapters = new Map(), agentTools = null,
  setIntervalFn = setInterval, clearIntervalFn = clearInterval,
}) {
  const domain = await ctx.storageDomain.open(superagentDomain)
  const repo = createRepo(domain)
  const runCommand = createCommandRunner(ctx, process.cwd())
  const host = createSessionHost(ctx, { log })
  // The live configuration: a volatile field arrives as a reference the Loader
  // commits in place, so every runtime read goes through this view instead of a
  // startup snapshot (issue #218).
  const runtime = createRuntimeConfig(config)
  // Every plugin-owned temporary Session (IM message, worker Run or review
  // Run) is registered here with what started it, and created/disposed through
  // the shared launcher.
  const sessions = createSessionRegistry()
  // Optional hourly archive of plugin Sessions idle for more than 24 hours.
  // Every plugin Session is recorded so enabling the option later also covers
  // Sessions created while it was off; no timer exists unless it is on.
  const sessionArchive = createSessionArchive({
    ctx, repo, log,
    enabled: () => runtime.autoArchiveSessions(),
    setIntervalFn,
    clearIntervalFn,
  })
  const launcher = createSessionLauncher({ ctx, host, sessions, log, archive: sessionArchive, agentTools })
  const worktrees = createWorktreeManager({
    run: runCommand, repo, log,
    reviewRefs: (project, number) => reviewHeadRefs(project, number),
    // AT-16: a live Session pointing at a directory forbids reclaiming it —
    // removing it would make that Session fall back to the main project.
    // Subagent Sessions spawned by a Worker (for example a review child) are
    // transient: they may linger after their Run ended, and must not hold
    // the directory forever (issue #51).
    isPathInUse: (path) => {
      const wd = ctx.get('workingDirectory')
      if (!wd?.get) return false
      for (const agent of ctx.agents.list?.() ?? []) {
        try {
          if (agent?.session?.header?.origin === 'subagent') continue
          if (wd.get(agent.session) === path) return true
        } catch {}
      }
      return false
    },
  })
  // The ForgePort per project lives behind the forge registry; core never
  // imports a platform adapter (design §8).
  let resolveCredential = async () => undefined
  const forgeFor = createForgeRegistry(runCommand, ref => resolveCredential(ref))
  const forge = forgeFor({ project: { forge: 'github' }, policy: {} })
  const imByBot = new Map() // botId -> { bot, adapter }
  const inFlight = new Map() // runId -> promise
  let stopping = false
  let started = false
  // Timer-driven rounds that are running right now. stop() drains them before
  // the storage domain closes (issue #217).
  const backgroundTasks = new Set()
  // Waiters for the idle window: a plugin reload after an update waits until
  // no Run and no Session turn is active instead of cancelling that work.
  const idleWaiters = new Set()

  const marker = createProcessedMarker({
    repo, forgeFor, log,
    sendReply,
  })
  const readiness = createReadinessWatcher({ repo, forgeFor, marker, log, ingest })
  const poller = createEventPoller({
    repo, forgeFor, ingest: (binding, event) => ingest(binding, event), log,
    // A getter: a saved interval also moves this workspace's backoff ceiling.
    intervalMs: () => runtime.pollIntervalMs(),
  })
  const releases = createReleaseManager({
    repo, forgeFor, log, startVersionRun: scheduleVersionRun,
    listCommits: async (binding, options) => {
      const read = await worktrees.commitsSince(binding, options)
      if (!read.ok) throw new Error(read.error ?? 'base commit range could not be read')
      return { baseCommit: read.baseCommit, commits: read.commits }
    },
    listMergeCommits: async (binding, options) => await worktrees.mergedBaseCommits(binding, options),
    cancelVersionRuns: async (task) => await cancelReleaseRuns(task),
  })
  const runner = createRunner({
    ctx, repo, host, worktrees, forge, forgeFor, run: runCommand, log, sessions, launcher,
    // The router owns Ticket state transitions on Run end; a task Run also
    // delivers its result back to the IM conversation that started it.
    finishRun: async (runId, outcome) => {
      await router.finishRun(runId, outcome)
      await reportTaskRunEnd(runId)
      // An Epic or a sub Issue needs its record folded back in before the next
      // scheduling pass reads it: the outcome is stored, not remembered.
      try { await epicOrchestrator.onRunEnd(repo.runOf(runId) ?? {}, outcome) } catch (error) {
        log(`epic run end failed: ${redact(String(error?.message ?? error))}`)
      }
    },
    prompts: () => runtime.prompts(),
  })
  /**
   * Steer an Issue change into the Run that is already working on it. Only a
   * Session owned by this process can be steered; a Run whose Session lives in
   * another host process returns false so the caller keeps the event pending.
   * The message carries `source.kind = 'user'` so the DSH GUI shows it as a
   * steering message instead of a folded context injection; the Run, Ticket
   * and event identity ride along as extra source fields.
   */
  async function steerIssueUpdate({ ticket, event, activeRun }) {
    const entry = activeRun.sessionId ? sessions.get(activeRun.sessionId) : null
    if (!entry?.agent) return false
    const binding = repo.bindingOf(ticket.workspaceId)
    if (!binding) return false
    await host.steer(
      entry.agent,
      buildIssueUpdateMessage({ ticket, event, repository: binding.project.repository }),
      { kind: ISSUE_UPDATE_SOURCE_KIND, fields: { runId: activeRun.runId, ticketId: ticket.ticketId, eventKind: event.kind } },
    )
    log(`steered ${event.kind} on ${ticket.ticketId} into ${activeRun.runId}`)
    return true
  }
  const router = createRouter({
    repo, log,
    createRun: async ({ workspaceId, ticket, branch, triggerEventIds, kind, purpose, reviewedHead, event }) => {
      const run = {
        runId: newId('run'),
        workspaceId, ticketId: ticket.ticketId, triggerEventIds,
        sessionId: '',
        ...(branch ? { branch } : {}),
        ...(purpose ? { purpose } : {}),
        ...(reviewedHead ? { reviewedHead } : {}),
        status: 'queued', startedAt: new Date().toISOString(),
      }
      await repo.runs.put(run.runId, run)
      log(`scheduled ${run.runId} for ${ticket.ticketId} (${kind})`)
      return run
    },
    steerIssueUpdate,
  })

  /**
   * Epic scheduling (ADR 0036 §7). Both helpers only create a queued Run and
   * let the existing pump start it, so concurrency, the Ticket lock and the
   * branch lock apply unchanged. `epicOrchestrator` is declared after the
   * router but only used from Run ends and ticks, which run later.
   */
  async function scheduleEpicRun({ epic, turn }) {
    const binding = repo.bindingOf(epic.workspaceId)
    if (!binding) return null
    const ticket = repo.tickets.get(epic.ticketId)
    if (!ticket) return null
    const run = {
      runId: newId('run'),
      workspaceId: epic.workspaceId, ticketId: epic.ticketId,
      triggerEventIds: [], sessionId: '',
      branch: epic.branch, purpose: 'epic',
      status: 'queued', startedAt: new Date().toISOString(),
    }
    await repo.runs.put(run.runId, run)
    log(`epic ${epic.epicId}: scheduled ${turn} turn ${run.runId}`)
    pump(epic.workspaceId)
    return run
  }

  async function scheduleSubRun({ epic, sub }) {
    const binding = repo.bindingOf(epic.workspaceId)
    if (!binding) return null
    const ticket = repo.tickets.get(sub.ticketId)
    if (!ticket) return null
    const run = {
      runId: newId('run'),
      workspaceId: epic.workspaceId, ticketId: sub.ticketId,
      triggerEventIds: [], sessionId: '',
      branch: ticket.branch ?? `agent/issue-${ticket.number}`,
      purpose: 'work',
      status: 'queued', startedAt: new Date().toISOString(),
    }
    await repo.runs.put(run.runId, run)
    log(`epic ${epic.epicId}: scheduled sub ${sub.key} as ${run.runId}`)
    pump(epic.workspaceId)
    return run
  }

  const epicOrchestrator = createEpicOrchestrator({
    repo, log, forgeFor, scheduleEpicRun, scheduleSubRun,
  })

  /**
   * One Epic scheduling pass over every enabled workspace. It runs on the same
   * cadence as the readiness poll: an Epic needs no event of its own, because
   * the next pass recomputes what is due from the stored plan (ADR 0036 §7).
   */
  async function tickEpics() {
    if (stopping) return
    for (const binding of repo.allBindings()) {
      if (binding.enabled === false) continue
      try { await epicOrchestrator.tick(binding) } catch (error) {
        log(`epic tick failed: ${redact(String(error?.message ?? error))}`)
      }
    }
  }

  const firstText = (...values) => {
    for (const value of values) {
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
    }
    return ''
  }

  async function purgeAuthorization(workspaceId) {
    for (const grant of repo.grantsOfWorkspace(workspaceId)) await repo.grants.delete(grant.grantId)
    for (const code of repo.authCodesOfWorkspace(workspaceId)) await repo.authCodes.delete(code.code)
  }

  // ---- config -> durable bindings ---------------------------------------
  /**
   * The policy a binding stores: the operator's runtime parameters for this
   * workspace, plus the row's binding fields that the runtime reads from the
   * policy (`worktreeDir`, `baseBranch`, `ghCommand`, `proxy`).
   */
  function policyForRow(row) {
    let proxy
    try {
      proxy = normalizeProxy(row.proxy)
    } catch (error) {
      log(`workspace ${row.workspacePath}: ignoring invalid proxy: ${redact(String(error?.message ?? error))}`)
    }
    return {
      triggerLabels: row.triggerLabels ?? [],
      allowedIdentities: row.allowedIdentities ?? [],
      ...runtime.policyFor(row),
      worktreeDir: row.worktreeDir ?? '.worktrees',
      baseBranch: row.baseBranch ?? 'main',
      ...(row.ghCommand && row.ghCommand !== 'gh' ? { ghCommand: row.ghCommand } : {}),
      ...(proxy ? { proxy } : {}),
    }
  }

  async function syncBindings() {
    // The config rows are the operator's source of truth: a binding that is
    // no longer configured is disabled (kept for its tickets and history,
    // never dispatched, never started). A bot that is no longer configured is
    // deleted, together with its workspace's authorization grants and codes;
    // a renamed bot replaces the old record and keeps them.
    const configuredWorkspaces = new Set()
    const wantedBots = new Map() // workspaceId -> bot
    const seenBotKeys = new Map() // platform|botId -> workspaceId
    for (const row of runtime.workspaces()) {
      const ws = await ctx.workspaceRegistry.create(row.workspacePath)
      const workspaceId = String(ws.id)
      const existing = repo.bindingOf(workspaceId)
      const policy = policyForRow(row)
      const forgeName = row.forge ?? 'github'
      const rawHost = row.host || (forgeName === 'github' ? 'github.com' : forgeName === 'gitlab' ? 'gitlab.com' : '')
      const host = normalizeHost(rawHost)
      if (host === null) throw new Error(`workspace ${row.workspacePath}: invalid host "${rawHost}" (use host[:port][/path] with an optional http:// or https:// scheme)`)
      if (!host) throw new Error(`workspace ${row.workspacePath}: forge "${forgeName}" requires a host (e.g. git.example.com)`)
      const project = {
        forge: forgeName,
        host,
        repository: row.repository,
        ...(row.apiUrl ? { apiUrl: row.apiUrl } : {}),
        ...(row.tokenRef ? { tokenRef: row.tokenRef } : {}),
      }
      const binding = {
        workspaceId,
        workspacePath: row.workspacePath,
        project,
        enabled: true,
        policy,
        createdAt: existing?.createdAt ?? new Date().toISOString(),
      }
      await repo.bindings.put(workspaceId, binding)
      configuredWorkspaces.add(workspaceId)
      if (row.bot && row.bot.botId) {
        const bot = {
          botId: row.bot.botId,
          platform: row.bot.platform ?? 'dingtalk',
          workspaceId,
          // Direct credential values. Legacy configs stored the same values
          // under clientIdRef/clientSecretRef; read them as clientId/clientSecret.
          clientId: firstText(row.bot.clientId, row.bot.clientIdRef),
          clientSecret: firstText(row.bot.clientSecret, row.bot.clientSecretRef),
          enabled: row.bot.enabled !== false,
        }
        // A Bot serves exactly one Workspace: reject a duplicate binding.
        const botKey = `${bot.platform}|${bot.botId}`
        const boundElsewhere = [...repo.bots.entries()]
          .map(([, b]) => b)
          .find(b => b.botId === bot.botId && b.platform === bot.platform && b.workspaceId !== workspaceId)
        if (boundElsewhere || seenBotKeys.has(botKey)) {
          log(`bot ${bot.botId}: already bound to workspace ${boundElsewhere?.workspaceId ?? seenBotKeys.get(botKey)}; refusing duplicate binding`)
          continue
        }
        seenBotKeys.set(botKey, workspaceId)
        wantedBots.set(workspaceId, bot)
      }
    }
    for (const binding of repo.allBindings()) {
      if (binding.enabled && !configuredWorkspaces.has(binding.workspaceId)) {
        await repo.bindings.put(binding.workspaceId, { ...binding, enabled: false })
        log(`workspace ${binding.workspacePath}: no longer configured; binding disabled`)
      }
    }
    imByBot.clear()
    const botWorkspaces = new Set([...repo.bots.entries()].map(([, b]) => b.workspaceId))
    for (const workspaceId of new Set([...botWorkspaces, ...wantedBots.keys()])) {
      const wanted = wantedBots.get(workspaceId)
      const existing = repo.botsOfWorkspace(workspaceId)
      if (!wanted) {
        for (const bot of existing) {
          await stopBot(bot)
          await forgetBotConversations(bot)
          await repo.bots.delete(bot.botId)
          log(`bot ${bot.botId}: no longer configured; removed`)
        }
        await purgeAuthorization(workspaceId)
        continue
      }
      for (const bot of existing) {
        if (bot.botId !== wanted.botId || bot.platform !== wanted.platform) {
          await stopBot(bot)
          await forgetBotConversations(bot)
          await repo.bots.delete(bot.botId)
          log(`bot ${bot.botId}: renamed to ${wanted.botId}; authorization kept`)
        }
      }
      await repo.bots.put(wanted.botId, wanted)
      imByBot.set(wanted.botId, { bot: wanted, adapter: adapters.get(wanted.platform) })
    }
  }

  async function stopBot(bot) {
    try { await adapters.get(bot.platform)?.stop(bot.botId) } catch {}
  }

  /** A removed or renamed bot no longer protects its old conversation Sessions from auto-archive. */
  async function forgetBotConversations(bot) {
    for (const item of repo.imConversationsOfBot(bot.workspaceId, bot.platform, bot.botId)) {
      await repo.imConversations.delete(item.conversationKey)
    }
  }

  // ---- credentials ------------------------------------------------------
  resolveCredential = resolveCredentialRef
  async function resolveCredentialRef(ref) {
    return await resolveTokenValue(ref, {
      credentials: ctx.get('credentials'),
      env: process.env,
      log,
    })
  }

  /** The authenticated platform login, used to filter our own comment echoes. */
  const selfLogins = new Map()
  async function selfLoginFor(binding) {
    const project = binding.project ?? {}
    const key = `${project.forge}:${project.host}:${project.repository}:${project.tokenRef ?? ''}`
    if (selfLogins.has(key)) return selfLogins.get(key)
    let login = null
    try { login = await forgeFor(binding).whoami?.() ?? null } catch (error) {
      log(`whoami failed for ${project.repository}: ${redact(String(error?.message ?? error))}`)
    }
    selfLogins.set(key, login)
    return login
  }

  async function loadCredentials(bot) {
    // Bot credentials are stored directly in the config; legacy clientIdRef/
    // clientSecretRef values are read as the actual values too. They are never
    // resolved through ctx.credentials or the environment.
    return {
      clientId: firstText(bot.clientId, bot.clientIdRef) || undefined,
      clientSecret: firstText(bot.clientSecret, bot.clientSecretRef) || undefined,
    }
  }

  // ---- Sessions ----------------------------------------------------------
  // Every plugin-owned Session (an IM conversation, a work Run or a review Run)
  // is created and disposed by the shared launcher. One IM conversation
  // (Workspace x Bot x Conversation) keeps one long-lived Session: each message
  // resumes it, delivers only that message, then disposes the Agent while the
  // Session log stays the conversation history (ADR 0023).
  const MAX_INBOUND_ATTEMPTS = 3
  // conversation key -> { busy, pending: [record], active }
  // `pending` holds not-yet-started messages in dispatch order (a fresh
  // arrival goes to the head). `active` is the message currently being
  // dispatched or answered: its turn is cancelled when a fresh message of the
  // same conversation arrives (issue #142).
  const conversationQueues = new Map()
  const SUPERSEDED_REASON = 'superseded by a newer message'

  /** The reset command's reply; the next message starts a fresh Session. */
  const IM_RESET_REPLY = '已开启新对话，下一条消息将在一个全新的会话中处理。'

  /** The immediate receipt sent on receiving an authorized IM message (issue #191). */
  const IM_RECEIVED_ACK = '已收到，正在交由会话处理中。'

  function bindingOfWorkspace(workspaceId) { return repo.bindingOf(workspaceId) }

  function workspaceOfSession(sessionId) {
    return sessions.get(sessionId)
  }

  /** Persist which Session currently represents one IM conversation. */
  async function bindImConversation(record, sessionId, title) {
    const conversationKey = imConversationKey(record)
    const existing = repo.imConversations.get(conversationKey)
    if (existing && existing.sessionId === sessionId && existing.title === title) return
    const now = new Date().toISOString()
    await repo.imConversations.put(conversationKey, {
      conversationKey,
      sessionId,
      ...(title ? { title } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    })
  }


  /** `/new`: drop the conversation binding and reply; the next message starts fresh. */
  async function resetImConversation(record) {
    const current = repo.inbound.get(record.key)
    if (!current || current.state !== 'pending') return null
    const dispatched = { ...current, state: 'dispatched', attempts: (current.attempts ?? 0) + 1 }
    await repo.inbound.put(record.key, dispatched)
    try {
      const result = await sendReply(record.key, IM_RESET_REPLY)
      if (!result.ok || (result.duplicate && result.status !== 'sent')) {
        // Only a confirmed reply drops the old binding: a failed confirmation
        // is retried (sendReply is idempotent per inboundKey), not lost.
        await failInbound(dispatched, `reset reply failed: ${result.error ?? result.status ?? 'unknown error'}`)
        return null
      }
    } catch (error) {
      await failInbound(dispatched, `reset reply failed: ${String(error?.message ?? error)}`)
      return null
    }
    const conversationKey = imConversationKey(record)
    if (repo.imConversations.get(conversationKey)) await repo.imConversations.delete(conversationKey)
    return null
  }

  /** The reply text for one release command outcome. */
  function releaseReplyText(action, result) {
    if (action === 'status') {
      const task = result?.task
      if (!task) return '当前没有发布任务。'
      const lines = [`发布任务 ${task.taskId}：状态 ${task.state}，当前版本 ${task.currentVersion}，目标版本 ${task.targetVersion}（tag ${task.targetTag}）`]
      if (task.versionPrNumber !== undefined) lines.push(`版本 PR：#${task.versionPrNumber}`)
      if (task.error) lines.push(`失败原因：${task.error}`)
      return lines.join('\n')
    }
    if (!result?.ok) {
      if (result?.reason === 'in-progress') return `已有进行中的发布任务：目标 ${result.task?.targetTag}（状态 ${result.task?.state}）。同一项目同时只允许一个发布任务。`
      if (result?.reason === 'disabled') return '该工作区已关闭发布功能（release: false）。'
      if (result?.reason === 'no-changes') return `最新 tag ${result.currentTag ?? '（无）'} 之后没有新提交，没有可发布的变更。`
      if (result?.reason === 'no-bump') return `最新 tag ${result.currentTag ?? '（无）'} 之后没有 feat/fix/breaking 提交，无需提升版本。`
      if (result?.reason === 'tag-taken') return `目标 tag ${result.targetTag} 已被占用，无法发布。`
      if (result?.reason === 'too-late') return `发布任务 ${result.task?.taskId} 已创建 tag，不能取消。`
      if (result?.reason === 'tag-unverified') return `发布任务 ${result.task?.taskId} 的 tag 创建结果未知且无法读取远端，暂不能取消：${result.task?.error ?? '稍后重试'}`
      if (result?.reason === 'tag-conflict') return `发布任务 ${result.task?.taskId} 的目标 tag 已指向其他提交，任务已暂停为冲突，不能取消。`
      if (result?.reason === 'not-paused') return `发布任务 ${result.task?.taskId} 当前状态为 ${result.task?.state}，无需重试。`
      if (result?.reason === 'not-found') return '没有找到对应的发布任务。'
      if (result?.reason === 'not-open') return `发布任务 ${result.task?.taskId} 已结束（${result.task?.state}）。`
      if (result?.error) return `发布操作失败：${result.error}`
      return '发布操作未完成。'
    }
    const task = result.task ?? result.record ?? {}
    if (action === 'confirm') return `已确认发布 ${task.targetTag}（从 ${task.currentVersion} 计算为 ${task.targetVersion}），正在准备版本 PR（分支 ${task.versionPrBranch}）。人工合并版本 PR 且校验通过后由插件打 tag 并创建 Release。`
    if (action === 'cancel') return `已取消发布任务 ${task.taskId}。`
    if (action === 'retry') return task.state === 'paused'
      ? `已重试发布任务 ${task.taskId}，但仍暂停：${task.error ?? '等待再次校验'}。`
      : `已重试发布任务 ${task.taskId}，当前状态 ${task.state}。`
    return '发布操作已完成。'
  }

  /**
   * Handle `/release` in an IM conversation: confirm a release (compute and
   * freeze the target version and start the version PR Worker Run), or read,
   * cancel or retry the project's release task. Handled by the plugin itself
   * and answered directly; the conversation Session is not involved.
   */
  async function handleReleaseCommand(record, binding, action) {
    const current = repo.inbound.get(record.key)
    if (!current || current.state !== 'pending') return null
    const dispatched = { ...current, state: 'dispatched', attempts: (current.attempts ?? 0) + 1 }
    await repo.inbound.put(record.key, dispatched)
    let result
    try {
      if (action === 'confirm') result = await releases.request(binding)
      else if (action === 'status') result = { ok: true, task: releases.status(binding) }
      else if (action === 'cancel') result = await releases.cancel(binding)
      else result = await releases.retry(binding)
      if (result?.ok && action !== 'status') scheduleReleaseTick()
    } catch (error) {
      log(`release command ${action} failed: ${redact(String(error?.message ?? error))}`)
      result = { ok: false, error: redact(String(error?.message ?? error)) }
    }
    try {
      const reply = await sendReply(record.key, releaseReplyText(action, result))
      if (!reply.ok || (reply.duplicate && reply.status !== 'sent')) {
        await failInbound(dispatched, `release reply failed: ${reply.error ?? reply.status ?? 'unknown error'}`)
        return null
      }
    } catch (error) {
      await failInbound(dispatched, `release reply failed: ${String(error?.message ?? error)}`)
      return null
    }
    return null
  }

  // ---- IM inbound -> temporary Session ----------------------------------
  async function issueAuthCode(workspaceId, target, now = Date.now()) {
    for (const old of repo.authCodesOfWorkspace(workspaceId)) {
      if (Date.parse(old.expiresAt) <= now) await repo.authCodes.delete(old.code)
    }
    const reused = reusableCode(repo.authCodesOfWorkspace(workspaceId), target, now)
    if (reused) return reused
    let code = generateAuthCode()
    while (repo.authCodes.get(code)) code = generateAuthCode()
    const record = {
      code,
      workspaceId,
      type: target.type,
      targetId: target.targetId,
      ...(target.label ? { label: target.label } : {}),
      ...(target.platform ? { platform: target.platform } : {}),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + AUTH_CODE_TTL_MS).toISOString(),
    }
    await repo.authCodes.put(code, record)
    return record
  }

  /** Add a grant for the target a pairing code was issued to (single use). */
  async function authorizeCode(input, { now = Date.now(), workspaceId } = {}) {
    const code = normalizeAuthCode(input)
    if (code === '') return { ok: false, reason: 'invalid' }
    const record = repo.authCodes.get(code)
    if (!record) return { ok: false, reason: 'unknown' }
    if (record.usedAt) return { ok: false, reason: 'used' }
    if (Date.parse(record.expiresAt) <= now) return { ok: false, reason: 'expired' }
    if (workspaceId !== undefined && record.workspaceId !== workspaceId) {
      return { ok: false, reason: 'workspace-mismatch', workspaceId: record.workspaceId }
    }
    if (!repo.bindingOf(record.workspaceId)) return { ok: false, reason: 'unknown' }
    const existing = repo.grantsOfWorkspace(record.workspaceId)
      .find(g => g.type === record.type && g.targetId === record.targetId)
    const grant = existing ?? {
      grantId: `grant:${shortHash(`${record.workspaceId}|${record.type}|${record.targetId}`)}`,
      workspaceId: record.workspaceId,
      type: record.type,
      targetId: record.targetId,
      ...(record.label ? { label: record.label } : {}),
      ...(record.platform ? { platform: record.platform } : {}),
      createdAt: new Date(now).toISOString(),
    }
    if (!existing) await repo.grants.put(grant.grantId, grant)
    await repo.authCodes.put(code, { ...record, usedAt: new Date(now).toISOString() })
    return { ok: true, grant }
  }

  /** Remove one grant: that user or group is no longer authorized. */
  async function revokeGrant(grantId) {
    if (typeof grantId !== 'string' || grantId.trim() === '') return false
    return await repo.grants.delete(grantId.trim())
  }

  /** Grants of one workspace (or all), newest first is not required; stable order. */
  function grantsOf(workspaceId) {
    return workspaceId === undefined ? repo.allGrants() : repo.grantsOfWorkspace(workspaceId)
  }

  async function handleInbound(message) {
    const bot = repo.botOf(message.botId)
    if (!bot || !bot.enabled) { log(`inbound: unknown or disabled bot ${message.botId}`); return }
    const key = `${message.platform}|${message.botId}|${message.key}`
    const prior = repo.inbound.get(key)
    if (prior && prior.state !== 'pending') return
    if (prior) return await dispatchInbound(prior)
    const target = authorizationTarget(message)
    const authorized = target.targetId !== '' && isAuthorizedByGrants(repo.grantsOfWorkspace(bot.workspaceId), message)
    const record = {
      key, platform: message.platform, botId: message.botId, workspaceId: bot.workspaceId,
      conversationId: message.conversation.id,
      conversationType: message.conversation.type,
      senderId: message.sender.platformUserId,
      ...(message.sender.displayName ? { senderDisplayName: message.sender.displayName } : {}),
      text: message.text, replyTarget: message.replyTarget,
      receivedAt: message.receivedAt, state: authorized ? 'pending' : 'unauthorized',
    }
    await repo.inbound.put(key, record)
    if (!authorized) {
      if (target.targetId === '') {
        log(`inbound rejected: message from bot ${message.botId} has no authorizable target`)
        return
      }
      log(`inbound unauthorized: ${target.type} ${target.targetId} has no grant for workspace ${bot.workspaceId}`)
      const code = await issueAuthCode(bot.workspaceId, { ...target, platform: message.platform })
      await sendReply(key, authPromptText(code.code))
      return
    }
    const binding = repo.bindingOf(bot.workspaceId)
    if (!binding) return
    // A plugin-internal message (a task result) and a command the plugin
    // handles itself (/new, /release) are answered directly; only an ordinary
    // authorized message gets the immediate receipt before dispatch.
    if (acknowledgedEligible(record)) {
      await ackInbound(record)
    }
    await dispatchInbound(record, { fresh: true })
  }

  /** Ordinary authorized messages get a receipt; synthetic messages and plugin commands do not. */
  function acknowledgedEligible(record) {
    return !record.synthetic && !isImCommand(record.text)
  }

  /**
   * Tell the user their message was received while the conversation Session is
   * resumed and its turn runs. Keyed by inbound message in the outbox so a
   * retry, replay or restart never sends a second receipt; it never marks the
   * inbound message done (the Session's superagent_reply does that).
   */
  async function ackInbound(record) {
    const outboxId = `ack:${record.key}`
    const existing = repo.outbox.get(outboxId)
    if (existing && (existing.status === 'sent' || existing.status === 'dead')) return
    if (!existing) {
      await repo.outbox.put(outboxId, {
        outboxId, kind: 'im-ack', idempotencyKey: outboxId,
        payload: { inboundKey: record.key, text: IM_RECEIVED_ACK }, status: 'pending', attempts: 0, createdAt: new Date().toISOString(),
      })
    }
    const bot = repo.botOf(record.botId)
    const adapter = adapters.get(bot?.platform)
    if (!bot || !adapter) return
    const item = repo.outbox.get(outboxId)
    try {
      await adapter.send(bot, record.replyTarget, IM_RECEIVED_ACK)
      await repo.outbox.put(outboxId, { ...item, status: 'sent', attempts: (item.attempts ?? 0) + 1 })
    } catch (error) {
      await repo.outbox.put(outboxId, {
        ...item, status: 'pending', attempts: (item.attempts ?? 0) + 1,
        lastError: redact(String(error?.message ?? error)),
      })
    }
  }

  async function markInboundDead(record, reason) {
    const current = repo.inbound.get(record.key) ?? record
    if (current.state === 'done' || current.state === 'unauthorized' || current.state === 'dead' || current.state === 'interrupted') return
    await repo.inbound.put(record.key, { ...current, state: 'dead', lastError: redact(reason) })
    log(`inbound ${record.key} marked dead: ${redact(reason)}`)
  }

  /** A newer message of the conversation superseded this one: never retried. */
  async function markInboundInterrupted(key, reason) {
    const current = repo.inbound.get(key)
    if (!current || (current.state !== 'dispatched' && current.state !== 'pending')) return
    await repo.inbound.put(key, { ...current, state: 'interrupted', lastError: redact(reason) })
    log(`inbound ${key} interrupted: ${redact(reason)}`)
  }

  /** A failed or timed-out turn is retried a bounded number of times. */
  async function failInbound(record, reason) {
    const current = repo.inbound.get(record.key) ?? record
    if (current.state !== 'dispatched' && current.state !== 'pending') return
    const attempts = current.attempts ?? 0
    if (attempts >= MAX_INBOUND_ATTEMPTS) return await markInboundDead(current, reason)
    await repo.inbound.put(record.key, { ...current, state: 'pending', lastError: redact(reason) })
    log(`inbound ${record.key} failed (attempt ${attempts}/${MAX_INBOUND_ATTEMPTS}): ${redact(reason)}`)
  }

  function drainConversation(key) {
    const queue = conversationQueues.get(key)
    if (!queue) return
    if (stopping) { conversationQueues.delete(key); return }
    const next = queue.pending.shift()
    if (!next) { queue.busy = false; conversationQueues.delete(key); return }
    // The dispatch runs outside any awaited chain: its failure is logged here
    // so it can never reach the host's process-level rejection handler.
    runInBackground('inbound dispatch', async () => await dispatchQueued(next, key))
  }

  async function dispatchQueued(record, key) {
    let finished = null
    const active = createActive(record.key)
    const queue = conversationQueues.get(key)
    if (queue) queue.active = active
    try {
      const binding = repo.bindingOf(record.workspaceId)
      if (binding) finished = (await startInboundSession(record, binding, active))?.finished ?? null
    } catch (error) {
      log(`inbound dispatch failed: ${redact(String(error?.message ?? error))}`)
      await failInbound(record, String(error?.message ?? error))
    }
    if (finished) {
      void finished.catch(error => log(`inbound session turn failed: ${redact(String(error?.message ?? error))}`))
        .finally(() => {
          const current = conversationQueues.get(key)
          if (current && current.active === active) current.active = null
          drainConversation(key)
          wakeIfIdle()
        })
        // The bookkeeping above runs store through the queue: a failure there
        // must be logged, never left as an unhandled rejection.
        .catch(error => log(`inbound queue drain failed: ${redact(String(error?.message ?? error))}`))
    } else {
      if (queue && queue.active === active) queue.active = null
      drainConversation(key)
      wakeIfIdle()
    }
  }

  /**
   * Cancel the turn currently running for a conversation, because a newer
   * message arrived. The superseded message is marked `interrupted` (never
   * retried); the caller queues the new message to run as soon as the host
   * ends the cancelled turn and the old Agent is disposed.
   */
  async function interruptActive(queue) {
    const active = queue?.active
    if (!active || active.turnEnded) return
    active.interrupt()
    if (active.recordKey) await markInboundInterrupted(active.recordKey, SUPERSEDED_REASON)
  }

  /**
   * The message currently dispatched or answered in one conversation. A newer
   * message supersedes it: `interrupt()` flags the supersession and, once its
   * Agent is known and its turn has not ended, cancels that turn with a legal
   * DSH `user` cause exactly once.
   */
  function createActive(recordKey) {
    return {
      recordKey, agent: null, turnEnded: false, superseded: false, cancelSent: false,
      interrupt() {
        this.superseded = true
        if (this.agent && !this.cancelSent && !this.turnEnded) {
          this.cancelSent = true
          try { this.agent.cancel?.(CANCEL_CAUSE.interrupt()) } catch {}
        }
      },
    }
  }

  /**
   * Accept one inbound message. A fresh message arriving while the
   * conversation is already answering cancels that turn and goes to the head
   * of the queue, so it runs next in the same Session; a re-delivery (retry
   * tick or replay) of an older message never interrupts a turn and waits its
   * turn behind the others.
   */
  async function dispatchInbound(record, { fresh = false } = {}) {
    if (stopping) return
    const key = imConversationKey(record)
    let queue = conversationQueues.get(key)
    if (!queue) { queue = { busy: false, pending: [], active: null }; conversationQueues.set(key, queue) }
    if (queue.busy) {
      // A re-delivery of the message already waiting or answering is not a new
      // arrival.
      if (queue.pending.some(item => item.key === record.key)) return
      if (queue.active?.recordKey === record.key) return
      if (fresh) {
        // The newest message runs next; older pending messages keep their
        // place behind it and are still answered, never silently dropped.
        queue.pending.unshift(record)
        await interruptActive(queue)
      } else {
        queue.pending.push(record)
      }
      return
    }
    queue.busy = true
    await dispatchQueued(record, key)
  }

  /**
   * Answer one inbound message in its conversation's long-lived Session
   * through the shared launcher: resume the bound Session (creating one on the
   * first message or when it is gone/archived/unusable), deliver only this
   * message, then dispose the Agent after the turn. Returns `{ finished }`, a
   * promise that settles when the turn ends and the Session is disposed.
   */
  async function startInboundSession(record, binding, active = null) {
    if (stopping) return null
    const current = repo.inbound.get(record.key)
    if (!current || current.state !== 'pending') return null
    const attempts = (current.attempts ?? 0) + 1
    if (attempts > MAX_INBOUND_ATTEMPTS) {
      await markInboundDead(current, current.lastError ?? 'inbound retry limit reached')
      return null
    }
    if (isImReset(current.text)) return await resetImConversation(current)
    const releaseAction = parseReleaseCommand(current.text)
    if (releaseAction !== null) return await handleReleaseCommand(current, binding, releaseAction)
    const conversationKey = imConversationKey(record)
    const bound = repo.imConversations.get(conversationKey)
    const archived = bound ? sessionIsArchived(ctx, bound.sessionId) : false
    // A Session still live in the host may be either busy (a running Agent or
    // one owned by another process) or merely kept idle by the GUI. An idle
    // host Agent accepts the next message; a busy one is never replaced, and
    // its message stays pending without spending an attempt.
    const adoptedAgent = bound && !archived ? idleHostAgent(ctx, sessions, bound.sessionId) : undefined
    if (bound && !archived && sessionInUse(ctx, sessions, bound.sessionId)) {
      log(`inbound ${record.key}: conversation session ${bound.sessionId} is still in use`)
      return null
    }
    if (active?.superseded) return null
    const dispatched = { ...current, state: 'dispatched', attempts }
    await repo.inbound.put(record.key, dispatched)
    if (active?.superseded) {
      // A newer message arrived while this one was being marked dispatched:
      // keep it interrupted instead of starting a turn nobody waits for.
      await markInboundInterrupted(record.key, SUPERSEDED_REASON)
      return null
    }
    let sessionId = bound && !archived ? bound.sessionId : null
    let resuming = Boolean(sessionId)
    if (archived) log(`inbound ${record.key}: conversation session ${bound.sessionId} is archived; starting a new one`)
    const workspacePath = workspaceDirectory(ctx.get('workspaceRegistry'), ctx.get('workspaceRegistry')?.get?.(binding.workspaceId)) ?? binding.workspacePath
    const holder = record.key
    let prompt
    try {
      // A plugin-internal task result reads no code: it needs no base snapshot.
      let base = null
      if (!record.synthetic) {
        try {
          base = { ...(await worktrees.ensureBaseSnapshot(binding, { holder })), workspacePath }
        } catch (error) {
          const message = redact(String(error?.message ?? error))
          log(`inbound ${record.key}: base sync failed: ${message}`)
          base = { ok: false, baseBranch: binding.policy.baseBranch, error: message, workspacePath }
        }
      }
      prompt = buildImPrompt({
        platform: record.platform,
        conversation: { id: record.conversationId, type: record.conversationType ?? 'dm' },
        sender: { platformUserId: record.senderId, displayName: record.senderDisplayName },
        text: record.text, ref: record.key,
      }, runtime.prompts(), {
        base,
      })
    } catch (error) {
      worktrees.releaseSnapshot(binding.workspaceId, holder)
      await failInbound(dispatched, `deliver failed: ${String(error?.message ?? error)}`)
      return null
    }
    const previousTitle = bound?.title ?? null
    // A plugin-internal task result keeps the conversation's topic title.
    const title = record.synthetic ? (previousTitle ?? '问答') : (imSessionTitle(record.text, previousTitle) ?? previousTitle ?? '问答')
    if (active?.superseded) {
      // A newer message arrived while this one was being prepared: do not
      // start its turn; the newest message runs next.
      worktrees.releaseSnapshot(binding.workspaceId, holder)
      return null
    }
    const launch = (id, resume) => launcher.start({
      sessionId: id,
      resume,
      adoptedAgent: id === adoptedAgent?.id ? adoptedAgent : undefined,
      binding,
      inboundKey: record.key,
      workspacePath,
      preset: binding.policy.agentPreset,
      model: binding.policy.model,
      title,
      ...(resuming ? { previousTitle } : {}),
      prompt,
      source: { kind: SESSION_SOURCE_KIND, fields: { inboundKey: record.key } },
      timeoutMs: binding.policy.sessionTimeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS,
      abortIf: () => stopping,
      onEvent: (event) => { if (event?.type === 'turn/end' && active) active.turnEnded = true },
      afterTurn: async ({ turnEnd, timedOut }) => {
        try {
          // On host shutdown the message stays dispatched; the next start's
          // orphan recovery returns it to pending (issue #71).
          if (stopping) return
          const latest = repo.inbound.get(record.key) ?? dispatched
          if (latest.state === 'done' || latest.state === 'interrupted') return
          const kind = turnEnd?.data?.reason?.kind
          if (timedOut) await failInbound(latest, 'turn timed out')
          else if (kind === 'error' || kind === 'blocked' || kind === 'aborted') await failInbound(latest, `turn ended (${kind})`)
          else if (kind === 'disposed') await failInbound(latest, 'session disposed before a reply')
          else await markInboundDead(latest, 'turn ended without superagent_reply')
        } catch (error) {
          log(`inbound ${record.key}: settle failed: ${redact(String(error?.message ?? error))}`)
        }
      },
    })
    if (!sessionId) sessionId = newId('session')
    let lifecycle = launch(sessionId, resuming)
    let started = await lifecycle.ready
    if (!started.ok && resuming && started.phase === 'create' && !stopping
      && !sessionIsLive(ctx, sessions, sessionId)) {
      // The bound Session cannot be resumed (deleted or unreadable): start a
      // fresh one and rebind. A live Session is never replaced.
      log(`inbound ${record.key}: cannot resume conversation session ${sessionId}, starting a fresh one: ${started.error}`)
      sessionId = newId('session')
      resuming = false
      lifecycle = launch(sessionId, false)
      started = await lifecycle.ready
    }
    if (!started.ok) {
      worktrees.releaseSnapshot(binding.workspaceId, holder)
      if (started.aborted) return null
      if (started.phase === 'busy') {
        // The host Agent began its own turn meanwhile: leave the message
        // pending for the retry tick without spending an attempt — unless a
        // newer message superseded it while it was being started.
        const latest = repo.inbound.get(record.key) ?? current
        if (latest.state !== 'interrupted') await repo.inbound.put(record.key, { ...latest, state: 'pending' })
        return null
      }
      const label = started.phase === 'create' ? 'session create' : started.phase
      await failInbound(dispatched, `${label} failed: ${started.error}`)
      return null
    }
    // Record the title actually applied: a human rename leaves the binding's
    // previous title intact so the next turn does not mistake it for the plugin's.
    await bindImConversation(record, sessionId, started.titleApplied ? title : previousTitle)
    if (active) active.agent = sessions.get(sessionId)?.agent ?? null
    // A newer message that arrived while this Session was still being resumed
    // cancels the turn just delivered instead of letting it run.
    if (active?.superseded) active.interrupt()
    const finished = lifecycle.done.then(async (outcome) => {
      // The Session is disposed: release its hold on the base snapshot and
      // re-evaluate so the snapshot is reclaimed (if clean and unread by any
      // other IM Session) without waiting for the periodic sweep.
      worktrees.releaseSnapshot(binding.workspaceId, holder)
      scheduleReclaim()
      if (outcome.ok || outcome.aborted) return
      await failInbound(repo.inbound.get(record.key) ?? dispatched, `${outcome.phase} failed: ${outcome.error}`)
    })
    return { finished }
  }

  /** Re-deliver pending inbound messages (new arrival, retry timer or restart). */
  async function replayPendingInbound() {
    for (const record of repo.pendingInbound()) {
      // Stopping abandons the replay: these messages are still pending in the
      // store, so the next process delivers them instead of this one writing
      // a receipt against a domain that is already closing.
      if (stopping) return
      // A message that crashed between storing and acknowledging, or one left
      // pending by an earlier process, still gets its receipt once (the
      // outbox key makes it idempotent for a message already acknowledged).
      if (acknowledgedEligible(record)) await ackInbound(record)
      await dispatchInbound(record)
    }
  }

  /**
   * Startup recovery: a message left dispatched by a previous process has no
   * live temporary Session, so return it to pending for a bounded retry or
   * mark it dead when its attempts are spent.
   */
  async function recoverOrphanedInbound() {
    const activeKeys = new Set(sessions.values()
      .filter(entry => entry.inboundKey)
      .map(entry => entry.inboundKey))
    for (const record of repo.allInbound()) {
      if (record.state !== 'dispatched' || activeKeys.has(record.key)) continue
      const attempts = record.attempts ?? 0
      if (attempts >= MAX_INBOUND_ATTEMPTS) {
        await repo.inbound.put(record.key, { ...record, state: 'dead', lastError: 'host restarted before a reply; retry limit reached' })
        log(`inbound ${record.key}: orphaned dispatched message marked dead`)
      } else {
        await repo.inbound.put(record.key, { ...record, state: 'pending' })
        log(`inbound ${record.key}: orphaned dispatched message restored to pending`)
      }
    }
  }

  async function sendReply(inboundKey, text, options = {}) {
    const record = repo.inbound.get(inboundKey)
    if (!record) throw new Error('superagent_reply: unknown replyTargetRef')
    const bot = repo.botOf(record.botId)
    const adapter = adapters.get(bot?.platform)
    if (!bot || !adapter) throw new Error('superagent_reply: bot adapter unavailable')
    // `options.scope` names the round a system message belongs to (a processed
    // notice): the same text in a later round is a different outbox entry.
    const scope = options?.scope ? `${options.scope}|` : ''
    const outboxId = `reply:${shortHash(inboundKey + '|' + scope + text)}`
    const existing = repo.outbox.get(outboxId)
    if (existing) {
      if (existing.status === 'sent') await markInboundReplied(inboundKey, record)
      return { ok: true, duplicate: true, status: existing.status }
    }
    await repo.outbox.put(outboxId, {
      outboxId, kind: 'im-reply', idempotencyKey: outboxId,
      payload: { inboundKey, text: text.slice(0, 4000) }, status: 'pending', attempts: 0, createdAt: new Date().toISOString(),
    })
    try {
      const sent = await adapter.send(bot, record.replyTarget, text.slice(0, 4000))
      await repo.outbox.put(outboxId, { ...repo.outbox.get(outboxId), status: 'sent', attempts: 1 })
      await markInboundReplied(inboundKey, record)
      return { ok: true, messageId: sent?.messageId ?? null }
    } catch (error) {
      const item = repo.outbox.get(outboxId)
      await repo.outbox.put(outboxId, { ...item, status: 'pending', attempts: (item.attempts ?? 0) + 1, lastError: redact(String(error?.message ?? error)) })
      return { ok: false, error: redact(String(error?.message ?? error)) }
    }
  }

  /**
   * A successfully sent reply marks its inbound message `done`, except a
   * message already superseded by a newer message: `interrupted` is terminal
   * and its late reply (for example an Issue-processed notice) does not make
   * it a successful answer.
   */
  async function markInboundReplied(inboundKey, record) {
    const latest = repo.inbound.get(inboundKey) ?? record
    if (latest.state === 'interrupted') return
    await repo.inbound.put(inboundKey, { ...latest, state: 'done' })
  }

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
    return await sendReply(ref, text)
  }

  async function toolSearchIssues(query, exec) {
    const ws = workspaceOfSession(String(exec.agent?.id ?? ''))
    if (!ws) throw new Error('superagent_search_issues: caller has no workspace binding')
    const items = await forgeFor(ws.binding).searchIssues(ws.binding.project.repository, query)
    return { items }
  }

  async function toolCreateIssue(args, exec) {
    const ws = workspaceOfSession(String(exec.agent?.id ?? ''))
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
    const ws = workspaceOfSession(String(exec.agent?.id ?? ''))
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
      result = await router.handleEvent(binding, event, { selfLogin: await selfLoginFor(binding) })
      if (result?.runId) pump(binding.workspaceId)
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
    const ws = workspaceOfSession(String(exec.agent?.id ?? ''))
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
      scheduleReleaseTick()
      return { ok: true, action, task: result.task }
    }
    if (action === 'cancel') {
      const result = await releases.cancel(binding, args.taskId ? String(args.taskId) : null)
      if (result.ok) scheduleReleaseTick()
      return { ok: result.ok, action, reason: result.reason, task: result.task }
    }
    if (action === 'retry') {
      const result = await releases.retry(binding, args.taskId ? String(args.taskId) : null)
      if (result.ok) scheduleReleaseTick()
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
    if (activeTaskRuns(record.workspaceId).length > 0) {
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
    pump(record.workspaceId)
    return { ok: true, taskId, runId, repository, branch: taskBranchFor(taskId) }
  }

  function activeTaskRuns(workspaceId) {
    return repo.runsOfWorkspace(workspaceId)
      .filter(r => r.purpose === 'task' && (r.status === 'queued' || r.status === 'running'))
  }

  /**
   * A task Run ended: deliver its result to the IM conversation that started
   * it as a new internal message of that conversation's long-lived Session.
   * The IM Session then writes the user-facing reply in its own words. A
   * planned plugin stop is not reported: the next start resumes the task.
   */
  async function reportTaskRunEnd(runId) {
    const run = repo.runOf(runId)
    if (!run || run.purpose !== 'task' || !run.taskId) return
    if (run.status === 'queued' || run.status === 'running') return
    if (run.status === 'interrupted' && run.interruptedBy === 'shutdown') return
    const task = repo.taskOf(run.taskId)
    if (!task) return
    if (task.resultInboundKey && repo.inbound.get(task.resultInboundKey)) return
    await deliverTaskResult(task, run)
  }

  async function deliverTaskResult(task, run) {
    const latest = repo.taskOf(task.taskId) ?? task
    const key = `task-result|${task.taskId}`
    if (latest.resultInboundKey && repo.inbound.get(key)) return
    const now = new Date().toISOString()
    const cancelled = run.status === 'cancelled' && latest.cancelRequestedAt
    const effectiveRun = cancelled && !run.error
      ? { ...run, error: `cancelled by the operator (${latest.cancelRequestedAt})` }
      : run
    const record = {
      key, platform: task.platform, botId: task.botId, workspaceId: task.sourceWorkspaceId,
      conversationId: task.conversationId,
      ...(task.conversationType ? { conversationType: task.conversationType } : {}),
      senderId: 'superagent', senderDisplayName: 'SuperAgent',
      text: taskReportText({ run: effectiveRun, repository: task.repository }),
      replyTarget: task.replyTarget, receivedAt: now, state: 'pending', synthetic: true,
    }
    // Claim first, then create the inbound message (fixed key, so a second
    // caller or a crash between the two writes cannot create a second
    // message): the startup scan delivers a claimed task whose message is
    // missing, and the normal inbound retry path delivers a pending one.
    await repo.tasks.put(task.taskId, {
      ...latest, resultInboundKey: key, resultDeliveredAt: now, updatedAt: now,
    })
    await repo.inbound.put(key, record)
    log(`task ${task.taskId}: result delivered to ${task.conversationKey}`)
    await dispatchInbound(record)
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
      await reportTaskRunEnd(run.runId)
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

  /**
   * Deliver the results of tasks whose Run already ended without a delivered
   * result (for example a Run interrupted by a crash before the process
   * could report it). Runs during startup after the adapters are available.
   */
  async function deliverFinishedTasks() {
    for (const task of repo.allTasks()) {
      if (task.resultInboundKey && repo.inbound.get(task.resultInboundKey)) continue
      const run = repo.runOf(task.runId)
      if (!run || run.status === 'queued' || run.status === 'running') continue
      if (run.status === 'interrupted' && run.interruptedBy === 'shutdown' && (task.attempts ?? 0) < 1) continue
      await deliverTaskResult(task, run)
    }
  }

  /**
   * After a planned plugin stop, a task Run interrupted by it resumes as a new
   * Run of the same task (same branch, one retry) so the user still gets the
   * result; a task whose retry is spent reports its interruption instead.
   */
  async function resumeTasksAfterShutdown() {
    for (const task of repo.allTasks()) {
      if (task.resultInboundKey && repo.inbound.get(task.resultInboundKey)) continue
      const run = repo.runOf(task.runId)
      if (!run || run.purpose !== 'task' || run.status !== 'interrupted' || run.interruptedBy !== 'shutdown') continue
      const attempts = task.attempts ?? 0
      const target = repo.bindingOf(task.workspaceId)
      // No further retry (or the task's workspace is gone): the startup scan
      // after the adapters are up reports the interrupted Run instead.
      if (attempts >= 1 || !target || target.enabled === false) continue
      const runId = newId('run')
      const now = new Date().toISOString()
      await repo.runs.put(runId, {
        runId, workspaceId: task.workspaceId, ticketId: taskTicketId(runId),
        triggerEventIds: [], sessionId: '', branch: taskBranchFor(task.taskId),
        purpose: 'task', taskId: task.taskId, status: 'queued', startedAt: now,
      })
      await repo.tasks.put(task.taskId, { ...task, runId, attempts: attempts + 1, updatedAt: now })
      log(`task ${task.taskId}: resumed as ${runId} after a planned plugin stop`)
    }
  }

  /**
   * Whether a Run is executing, a Session turn is in flight, or a conversation
   * queue still has work to dispatch. A queued Run alone is not busy: it has
   * not started and can wait for the reload.
   */
  function isBusy() {
    if (inFlight.size > 0 || sessions.size > 0) return true
    // A conversation queue that is still draining may start its next message
    // before that message's Session is registered; keep the window closed
    // until the queue really has nothing left to run.
    for (const queue of conversationQueues.values()) {
      if (queue.busy) return true
    }
    return false
  }

  /** Resolve once no Run or Session turn is active (immediately when idle). */
  function waitForIdle() {
    if (!isBusy()) return Promise.resolve()
    return new Promise(resolve => { idleWaiters.add(resolve) })
  }

  function wakeIfIdle() {
    if (isBusy()) return
    for (const resolve of [...idleWaiters]) {
      idleWaiters.delete(resolve)
      resolve()
    }
  }

  // ---- Run pump ---------------------------------------------------------
  // Concurrency is per workspace (policy.maxConcurrency); the Ticket and
  // branch locks keep two writers off the same ticket/branch at once. A run
  // waiting for a slot stays queued; nothing is denied for concurrency.
  function pump(workspaceId) {
    if (stopping) return
    const binding = repo.bindingOf(workspaceId)
    if (!binding) return
    const max = Math.max(1, binding.policy.maxConcurrency ?? 1)
    const running = repo.activeRuns(workspaceId)
    let free = max - running.length
    if (free <= 0) return
    const runningTickets = new Set(running.map(r => r.ticketId))
    // Review Runs have no branch, so they never hold a branch lock.
    const busyBranches = new Set(running.filter(r => r.branch).map(r => `${r.workspaceId}|${r.branch}`))
    const queued = repo.queuedRuns(workspaceId)
      .filter(r => !inFlight.has(r.runId))
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.runId.localeCompare(b.runId))
    for (const next of queued) {
      if (free <= 0) break
      if (runningTickets.has(next.ticketId)) continue
      // A release task cancelled while its Worker Run was queued never runs.
      if (next.purpose === 'release' && next.releaseTaskId
        && repo.releaseTasks.get(next.releaseTaskId)?.state === 'cancelled') {
        const ended = cancelledReleaseRun(next)
        void repo.runs.put(next.runId, ended).then(() => router.finishRun(next.runId, ended)).catch(() => {})
        continue
      }
      // An interrupted or failed-limit ticket waits for a human: a queued Run
      // on it must not become the second writer (AT-13/AT-14).
      if (repo.tickets.get(next.ticketId)?.state === 'needs_human') continue
      // A Run deferred because its Session was held does not spin: it waits
      // for its retry time, or starts early once its Session is no longer held
      // (the host keeps it idle and it can be borrowed).
      if (next.deferredUntil) {
        const idle = next.sessionId ? idleHostAgent(ctx, sessions, next.sessionId) : undefined
        const until = Date.parse(next.deferredUntil)
        if (!idle && Number.isFinite(until) && until > Date.now()) continue
      }
      // Branch lock: an Issue Run and its PR Run on the same branch serialize.
      const key = next.branch ? `${workspaceId}|${next.branch}` : null
      if (key && busyBranches.has(key)) continue
      if (key) busyBranches.add(key)
      runningTickets.add(next.ticketId)
      free -= 1
      startRun(next)
    }
  }

  /**
   * End every queued or running version PR Worker Run of a cancelled release
   * task: queued Runs become cancelled, running Workers are interrupted with
   * the host's legal cancel cause (the runner re-checks the task state before
   * every external write).
   */
  function cancelledReleaseRun(run) {
    return { ...run, status: 'cancelled', endedAt: new Date().toISOString(), error: 'release task was cancelled' }
  }

  async function cancelReleaseRuns(task) {
    for (const run of repo.runsOfWorkspace(task.workspaceId)) {
      if (run.releaseTaskId !== task.taskId) continue
      if (run.status === 'queued') {
        const ended = cancelledReleaseRun(run)
        await repo.runs.put(run.runId, ended)
        try { await router.finishRun(run.runId, ended) } catch {}
        continue
      }
      if (run.status === 'running') {
        const live = [...sessions.values()].find(item => item.run?.runId === run.runId)
        try { live?.agent?.cancel?.(CANCEL_CAUSE.interrupt()) } catch {}
      }
    }
    pump(task.workspaceId)
  }

  /**
   * Schedule the Worker Run that prepares one release task's version PR. The
   * Run has purpose `release`, works on the fixed `release/vX.Y.Z` branch and
   * has no platform Ticket of its own (the Worker opens the PR).
   */
  async function scheduleVersionRun(binding, task, options = {}) {
    if (task.state === 'cancelled') return null
    const active = repo.runsOfWorkspace(binding.workspaceId)
      .find(run => run.releaseTaskId === task.taskId && (run.status === 'queued' || run.status === 'running'))
    if (active) return active
    const run = {
      runId: newId('run'),
      workspaceId: binding.workspaceId,
      ticketId: `release:${task.taskId}`,
      triggerEventIds: [],
      sessionId: '',
      branch: task.versionPrBranch,
      purpose: 'release',
      releaseTaskId: task.taskId,
      ...(options.repair ? { repair: true } : {}),
      status: 'queued',
      startedAt: new Date().toISOString(),
    }
    await repo.runs.put(run.runId, run)
    log(`scheduled ${run.runId} for release ${task.taskId} (${options.repair ? 'CI repair of the version PR' : 'version PR'} on ${task.versionPrBranch})`)
    pump(binding.workspaceId)
    return run
  }

  function startRun(run) {
    // The promise is registered before execute's first await: another pump
    // pass cannot start the same Run twice.
    const promise = runner.execute(run.runId)
      .catch(error => {
        log(`run ${run.runId} failed: ${redact(String(error?.stack ?? error))}`)
        return 'failed'
      })
      .finally(async () => {
        const binding = repo.bindingOf(run.workspaceId)
        try { await reevaluatePending(run.workspaceId) } catch (error) { log(`reevaluate failed: ${redact(String(error?.message ?? error))}`) }
        try { await readiness.poll() } catch (error) { log(`readiness poll failed: ${redact(String(error?.message ?? error))}`) }
        if (binding?.policy?.reclaimWorktrees !== false) {
          try { await worktrees.reclaimWorkspace(binding) } catch (error) { log(`reclaim failed: ${redact(String(error?.message ?? error))}`) }
        }
        // A finished release Worker Run may have opened the version PR: advance
        // the release task immediately so the next stage (pr_open) is recorded
        // without waiting for the timer.
        if (run.purpose === 'release' && binding) {
          try {
            await releases.tick(binding)
            scheduleReleaseTick()
          } catch (error) { log(`release tick failed: ${redact(String(error?.message ?? error))}`) }
        }
        inFlight.delete(run.runId)
        pump(run.workspaceId)
        // An Epic or sub Run just changed what is due; schedule it now instead
        // of waiting for the next timer pass.
        try { await tickEpics() } catch (error) { log(`epic tick failed: ${redact(String(error?.message ?? error))}`) }
        wakeIfIdle()
      })
    inFlight.set(run.runId, promise)
  }

  /** Explicit operator recovery: requeue a `waiting_external` ticket. */
  async function requeueTicket(ticketId) {
    const result = await router.requeueTicket(String(ticketId ?? ''))
    if (result.admit) {
      log(`requeued ${ticketId} as ${result.runId}`)
      pump(result.workspaceId)
    }
    return result
  }

  /** Explicit operator review: start a read-only review Run for an external PR. */
  async function reviewTicket(ticketId) {
    const result = await router.reviewTicket(String(ticketId ?? ''))
    if (result.admit) {
      log(`scheduled review for ${ticketId} as ${result.runId}`)
      pump(result.workspaceId)
    }
    return result
  }

  /** Operator approval: start the work Run held back for a triaged external Issue. */
  async function approveTicket(ticketId) {
    const result = await router.approveTicket(String(ticketId ?? ''))
    if (result.admit) {
      log(`approved ${ticketId} as ${result.runId}`)
      pump(result.workspaceId)
      // An approval frees an awaiting-approval slot: events held back by the
      // cap may now start their triage Run.
      await reevaluatePending(result.workspaceId)
    }
    return result
  }

  /** Operator rejection: stop a triaged external Issue from starting work. */
  async function rejectTicket(ticketId) {
    const result = await router.rejectTicket(String(ticketId ?? ''))
    if (result.admit) {
      log(`rejected ${ticketId}`)
      await reevaluatePending(result.workspaceId)
    }
    return result
  }

  /**
   * Re-check events that could not start a Run when they arrived (ticket or
   * branch busy). Events that are still not actionable are left pending only
   * when a lock may clear; otherwise they are marked ignored.
   */
  async function reevaluatePending(workspaceId) {
    const binding = repo.bindingOf(workspaceId)
    if (!binding) return
    const pending = repo.pendingEventsOf(workspaceId)
    // Events that queued up during a Run are merged into ONE next Run per
    // ticket (requirement §3.1): the new Worker sees the latest state and the
    // run records every event id that contributed to it.
    const groups = new Map()
    for (const event of pending) {
      const key = `${event.objectType}|${event.number}`
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(event)
    }
    for (const events of groups.values()) {
      events.sort((a, b) => String(a.receivedAt).localeCompare(String(b.receivedAt)))
      // The latest event carries the freshest snapshot; if it is not a
      // trigger, fall back to the latest event that is one, so every tracked
      // event still gets its chance (AT-10).
      const latestEvent = events[events.length - 1]
      const triggerKinds = latestEvent.objectType === 'issue'
        ? new Set(['issue_opened', 'issue_labeled', 'issue_unlabeled', 'issue_reopened', 'issue_commented', 'issue_edited'])
        : new Set(['pr_review_submitted', 'pr_comment', 'pr_review_comment', 'pr_check_failed', ...SYNTHETIC_PR_EVENT_KINDS, 'pr_opened', 'pr_synchronized', 'pr_reopened'])
      const ordered = [...events].reverse()
      let chosen = ordered.find(e => triggerKinds.has(e.kind) || e.kind === 'manual') ?? latestEvent
      const ticket = repo.ticketOf(workspaceId, binding.project.repository, chosen.objectType, chosen.number)
      if (!ticket) continue
      const attempted = new Set()
      let result
      for (;;) {
        attempted.add(chosen.eventId)
        const current = repo.ticketOf(workspaceId, binding.project.repository, chosen.objectType, chosen.number)
        result = await router.handleEvent(binding, eventForReevaluation(chosen, current), { selfLogin: await selfLoginFor(binding) })
        if (result.runId || !['ticket-not-pending', 'self-event', 'stale-version'].includes(result.reason)) break
        // A newer trigger (for example a label) may no longer admit a
        // processed/waiting Issue, and a bot comment echo must not hide a
        // human comment in the same batch: try the latest comment, reopen or
        // edit that can revive the Issue.
        if (current?.objectType !== 'issue') break
        const revival = ordered.find(e => !attempted.has(e.eventId)
          && (e.kind === 'issue_commented' || e.kind === 'issue_reopened' || e.kind === 'issue_edited'))
        if (!revival) break
        chosen = revival
      }
      if (result.runId) {
        const run = repo.runOf(result.runId)
        if (run) {
          const ids = [...new Set([...(run.triggerEventIds ?? []), ...events.map(e => e.eventId)])]
          await repo.runs.put(run.runId, { ...run, triggerEventIds: ids })
        }
        for (const e of events) await repo.events.put(e.eventId, { ...(repo.events.get(e.eventId) ?? e), status: 'handled', summary: 'scheduled' })
      } else if (!['ticket-busy', 'branch-busy', 'provenance-unknown', 'approval-limit', 'duplicate'].includes(result.reason)) {
        // The latest state no longer asks for work (e.g. a newer event was
        // already processed, or the ticket is closed): stop re-checking it.
        for (const e of events) {
          const latestRecord = repo.events.get(e.eventId) ?? e
          await repo.events.put(e.eventId, { ...latestRecord, status: 'ignored', summary: result.reason })
        }
      }
    }
    pump(workspaceId)
  }

  /**
   * A pending comment/reopen was already observed before a newer snapshot
   * advanced the Ticket version. Re-evaluating it must keep the Ticket's
   * current snapshot fields instead of treating the comment as a stale
   * snapshot and dropping it.
   */
  function eventForReevaluation(record, ticket) {
    const event = normalizeStoredEvent(record)
    if (!ticket || ticket.objectType !== 'issue') return event
    if (event.kind !== 'issue_commented' && event.kind !== 'issue_reopened') return event
    if (!ticket.lastObservedVersion || !isOlderVersion(event.version, ticket.lastObservedVersion)) return event
    return {
      ...event,
      version: ticket.lastObservedVersion,
      title: ticket.title,
      labels: ticket.labels ?? event.labels,
      state: ticket.externalState ?? event.state,
    }
  }

  function normalizeStoredEvent(event) {
    const payload = event.payload ?? {}
    return {
      providerEventId: event.providerEventId, kind: event.kind, objectType: event.objectType,
      number: event.number, actor: event.actor, version: event.version, repository: payload.repository ?? '',
      labels: payload.labels, title: payload.title, body: payload.body, state: payload.state,
      commentId: payload.commentId, headSha: payload.headSha, headRef: payload.headRef, baseRef: payload.baseRef,
      reviewId: payload.reviewId, reviewState: payload.reviewState,
      checkId: payload.checkId, checkName: payload.checkName, conclusion: payload.conclusion,
      stateReason: payload.stateReason, merged: payload.merged, mergedBy: payload.mergedBy,
      _source: payload._source,
    }
  }

  // ---- ingest (events from polling) --------------------------------------
  async function ingest(binding, event) {
    const workspaceId = binding.workspaceId
    const result = await router.handleEvent(binding, { ...event, repository: event.repository || binding.project.repository }, { selfLogin: await selfLoginFor(binding) })
    if (result.runId) pump(workspaceId)
    // A merged PR can finish a release task's verification (its version PR
    // merged, or CI facts moved): advance open release tasks promptly.
    if (event.objectType === 'pr' && event.kind === 'pr_check_failed') {
      try {
        const repair = await releases.handlePrEvent(binding, event)
        if (repair?.runId) pump(workspaceId)
      } catch (error) {
        log(`release repair scheduling failed for ${binding.project.repository}: ${redact(String(error?.message ?? error))}`)
      }
    }
    if (event.objectType === 'pr' && ['pr_merged', 'pr_check_completed', 'pr_check_failed', 'pr_synchronized'].includes(event.kind)) {
      try {
        const results = await releases.tick(binding)
        for (const result of results) {
          if (result.state === 'released') log(`release ${result.targetTag ?? ''} for ${binding.project.repository}: ${result.url ?? 'created'}`)
        }
        scheduleReleaseTick()
      } catch (error) {
        log(`release tick failed for ${binding.project.repository}: ${redact(String(error?.message ?? error))}`)
      }
    }
    // A PR's CI/mergeability changes arrive as events (push, review, check):
    // evaluate readiness now instead of waiting for the next poll tick.
    if (event.objectType === 'pr') {
      // Fire-and-forget: event intake must not wait for platform API reads;
      // the next poll or the periodic timer picks up anything missed.
      void readiness.poll(workspaceId).catch(error => log(`readiness poll failed: ${redact(String(error?.message ?? error))}`))
    }
    // Merge/close may have made a worktree reclaimable (requirement §6.1).
    if (['pr_merged', 'pr_closed', 'issue_closed'].includes(event.kind) && binding.policy.reclaimWorktrees !== false) {
      try { await worktrees.reclaimWorkspace(binding) } catch (error) { log(`reclaim failed: ${redact(String(error?.message ?? error))}`) }
    }
    return result
  }

  let retryTimer = null
  let readinessTimer = null
  let releaseTimer = null
  let pollTimer = null
  let reclaimTimer = null
  let offDisposed = null
  let offVolatile = null

  /**
   * Recreate the three config-driven timers from the current intervals.
   *
   * One helper serves both `start()` and a live config save, so a changed
   * interval is in force immediately instead of after the old timer fires. The
   * fixed-rate retry timer and the release timer are not config-driven and stay
   * untouched.
   */
  function schedulePollTimers() {
    const readinessPollMs = runtime.readinessPollMs()
    if (readinessTimer) { clearIntervalFn(readinessTimer); readinessTimer = null }
    if (readinessPollMs > 0) {
      readinessTimer = setIntervalFn(() => {
        runInBackground('readiness poll', () => readiness.poll())
        runInBackground('epic tick', tickEpics)
      }, readinessPollMs)
      readinessTimer?.unref?.()
    }
    const releasePollMs = readinessPollMs > 0 ? readinessPollMs : runtime.pollIntervalMs()
    const pollIntervalMs = runtime.pollIntervalMs()
    if (pollTimer) { clearIntervalFn(pollTimer); pollTimer = null }
    if (pollIntervalMs > 0) {
      pollTimer = setIntervalFn(() => { runInBackground('poll', () => poller.poll()) }, pollIntervalMs)
      pollTimer?.unref?.()
    }
    if (reclaimTimer) { clearIntervalFn(reclaimTimer); reclaimTimer = null }
    if (releasePollMs > 0) {
      reclaimTimer = setIntervalFn(() => { scheduleReclaim() }, releasePollMs)
      reclaimTimer?.unref?.()
    }
    return { readinessPollMs, pollIntervalMs, releasePollMs }
  }

  /**
   * Rewrite every binding's policy from the current config, leaving the
   * project, the bot and the authorization grants alone: only the runtime
   * parameters changed, so nothing needs rebinding.
   *
   * Running code reads `binding.policy.X` on its next use, so an in-flight Run
   * is never interrupted and the new value applies to the next decision.
   */
  async function refreshBindingPolicies() {
    const rows = new Map()
    for (const row of runtime.workspaces()) {
      if (typeof row?.workspacePath === 'string') rows.set(row.workspacePath, row)
    }
    for (const binding of repo.allBindings()) {
      const row = rows.get(binding.workspacePath)
      if (!row) continue
      const policy = policyForRow(row)
      if (sameValue(policy, binding.policy)) continue
      // `createdAt` is part of the identity of the binding; a retune keeps it.
      await repo.bindings.put(binding.workspaceId, { ...binding, policy })
    }
  }

  /**
   * Apply a save that changed only volatile fields, in place: rebind nothing,
   * reload nothing, interrupt nothing. The Loader calls this through
   * `loader/volatile-update` when it committed such a save.
   */
  async function applyRuntimeConfig() {
    await refreshBindingPolicies()
    // Timers only exist once the service started; before that `start()` is what
    // arms them, from the same current values.
    if (!started) return
    schedulePollTimers()
    sessionArchive.sync()
    // A raised concurrency cap frees a slot nobody else is waiting on, so wake
    // the queue now instead of leaving it to the next unrelated event.
    for (const binding of repo.allBindings()) {
      if (binding.enabled === false) continue
      pump(binding.workspaceId)
    }
  }

  let offUnattendedQuestions = null
  /**
   * Run one periodic background task. Every timer callback goes through here so
   * a failure is logged and never becomes an unhandled rejection: the host
   * turns an unhandled rejection into a fatal process exit, so a background
   * tick failing (for example against a storage domain that a plugin reload
   * already closed) must never take the whole DSH process down (issue #217).
   */
  function runInBackground(label, task, { keepWhileStopping = false } = {}) {
    // A timer tick is abandoned once stop() begins: the next process repeats
    // it from the store. An inbound message is different — the platform has
    // already acknowledged it to the sender and will not redeliver it — so it
    // must still be stored and left pending for the next start.
    if (stopping && !keepWhileStopping) return
    const running = Promise.resolve()
      .then(task)
      .catch(error => log(`${label} failed: ${redact(String(error?.message ?? error))}`))
      .finally(() => { backgroundTasks.delete(running) })
    // A task may already be running when stop() begins; it is tracked so the
    // drain below can wait for it instead of letting it write to a closed store.
    backgroundTasks.add(running)
    return running
  }

  /**
   * Wait for the rounds already running when stop() began, bounded like the
   * other drains: a platform request that never answers delays the reload no
   * longer than `DRAIN_TIMEOUT_MS` (ADR 0037).
   */
  async function drainBackgroundTasks() {
    let timer = null
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => resolve(false), DRAIN_TIMEOUT_MS)
      timer.unref?.()
    })
    try {
      // A round may schedule one more task while it unwinds; the loop sees it.
      while (backgroundTasks.size > 0) {
        const settled = await Promise.race([Promise.allSettled([...backgroundTasks]), deadline])
        if (settled === false) return
      }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  async function tickReleases() {
    for (const binding of repo.allBindings()) {
      if (binding.enabled === false) continue
      try {
        const results = await releases.tick(binding)
        for (const result of results) {
          if (result.state === 'released') log(`release ${result.targetTag ?? ''} for ${binding.project.repository}: ${result.url ?? 'created'}`)
        }
      } catch (error) { log(`release tick failed: ${redact(String(error?.message ?? error))}`) }
    }
    scheduleReleaseTick()
  }

  // Wake up periodically while a release task still has work (version PR,
  // merge verification, tag or Release) so it does not wait for a readiness
  // poll cycle.
  function releaseTickDelay() {
    let delay = 60000
    for (const binding of repo.allBindings()) {
      if (binding.enabled === false || binding.policy?.release === false) continue
      if (repo.releaseTasksOfWorkspace(binding.workspaceId)
        .some(task => sameReleaseProject(task, binding.project) && isReleaseTaskInFlight(task.state))) {
        delay = Math.min(delay, 15000)
      }
    }
    return Math.max(50, delay)
  }

  function scheduleReleaseTick() {
    if (stopping) return
    if (releaseTimer) { clearTimeout(releaseTimer); releaseTimer = null }
    releaseTimer = setTimeout(() => { releaseTimer = null; runInBackground('release tick', tickReleases) }, releaseTickDelay())
    releaseTimer.unref?.()
  }
  async function retryOutbox() {
    for (const item of repo.pendingOutbox()) {
      // Stopping abandons the remaining receipts instead of writing them after
      // the domain closes; they stay pending for the next process.
      if (stopping) return
      if (item.kind !== 'im-reply' && item.kind !== 'im-ack') continue
      const { inboundKey, text } = item.payload ?? {}
      const record = repo.inbound.get(inboundKey)
      if (!record) continue
      // A failed receipt for a message already answered, superseded or dead is
      // stale: never let it arrive after the real reply.
      if (item.kind === 'im-ack' && (record.state === 'done' || record.state === 'interrupted' || record.state === 'dead' || record.state === 'unauthorized')) {
        await repo.outbox.put(item.outboxId, { ...item, status: 'dead', lastError: `stale ack: message is ${record.state}` })
        continue
      }
      const bot = repo.botOf(record.botId)
      const adapter = bot ? adapters.get(bot.platform) : undefined
      if (!bot || !adapter) continue
      try {
        await adapter.send(bot, record.replyTarget, text)
        await repo.outbox.put(item.outboxId, { ...item, status: 'sent', attempts: (item.attempts ?? 0) + 1 })
        if (item.kind === 'im-reply') await markInboundReplied(inboundKey, record)
      } catch (error) {
        const attempts = (item.attempts ?? 0) + 1
        await repo.outbox.put(item.outboxId, {
          ...item, attempts, status: attempts >= 5 ? 'dead' : 'pending',
          lastError: redact(String(error?.message ?? error)),
        })
      }
    }
  }

  /**
   * Startup recovery (requirement §7.2, AT-13):
   *   1. A Run left `running` by a previous process is interrupted — never
   *      assumed complete or restarted blindly. Its remote side effects are
   *      reconciled first: a PR-creation intent without a receipt is checked
   *      against the platform; a confirmed PR is linked, an unconfirmed one
   *      stays `unknown` and the ticket waits for a human.
   *   2. A `queued` Run never started a Worker and stays queued for the pump.
   *   3. Inbound IM messages orphaned by the previous process are returned to
   *      pending (or marked dead after their retry limit); pending messages
   *      are then redelivered into their conversation's Session.
   */
  async function recoverInterrupted() {
    for (const binding of repo.allBindings()) {
      for (const run of repo.activeRuns(binding.workspaceId)) {
        const live = ctx.agents.get(run.sessionId)
        if (live && ctx.get('sessions')?.get?.(run.sessionId)) {
          // Another host process still holds this Session: do not start a
          // second writer while it may still be writing.
          log(`run ${run.runId}: Session ${run.sessionId} is still live; leaving it running`)
          continue
        }
        let sideEffects = 'none confirmed'
        try {
          sideEffects = await reconcileRunSideEffects(binding, run)
        } catch (error) {
          log(`run ${run.runId}: side-effect reconciliation failed: ${redact(String(error?.message ?? error))}`)
        }
        const reason = run.interruptedBy === 'shutdown'
          ? `plugin stopped while the run was active (planned reload); side effects: ${sideEffects}`
          : `host restarted while the run was active; verify remote side effects before retrying (${sideEffects})`
        const ended = { ...run, status: 'interrupted', endedAt: new Date().toISOString(), error: reason }
        await repo.runs.put(run.runId, ended)
        await router.finishRun(run.runId, ended)
        // An Epic or a sub Issue is driven by the stored record, so the record
        // has to see the interruption here as well: otherwise the Epic would
        // keep a Run that no longer exists as its active turn.
        try { await epicOrchestrator.onRunEnd(ended, ended) } catch (error) {
          log(`epic run end failed: ${redact(String(error?.message ?? error))}`)
        }
        log(`run ${run.runId}: marked interrupted after restart (${sideEffects})`)
      }
    }
    // Unconfirmed external intents block their PR ticket's write-side runs.
    // A creation intent that can no longer be confirmed waits for a human.
    for (const call of [...repo.calls.entries()].map(([, c]) => c)) {
      if (call.toolName === 'superagent_create_pr' && call.status === 'intent') {
        const unknown = { ...call, status: 'unknown', lastError: 'host restarted before the receipt was recorded' }
        await repo.calls.put(call.callId, unknown)
        await waitForHumanOnUnknownIntent(call, 'PR creation could not be confirmed after restart')
        log(`call ${call.callId}: creation intent left unconfirmed after restart`)
      } else if ((call.toolName === 'superagent_comment' || call.toolName === 'superagent_review_comment'
        || call.toolName === 'superagent_triage_comment') && call.status === 'intent') {
        await repo.calls.put(call.callId, { ...call, status: 'unknown', lastError: 'host restarted before the comment receipt was recorded' })
        await waitForHumanOnUnknownIntent(call, 'comment could not be confirmed after restart')
      }
    }
    await recoverOrphanedInbound()
  }

  /**
   * A planned plugin stop (a configuration save reloads the plugin) is not a
   * crash: a Run it interrupted is resumed once the next start has verified
   * that the Run left no unconfirmed external action. An unresolved
   * CallIntent of the interrupted Run keeps the ticket in needs_human for a
   * human; earlier Runs' outcomes were already handed to the operator.
   */
  async function resumeInterruptedByShutdown() {
    for (const binding of repo.allBindings()) {
      if (binding.enabled === false) continue
      for (const ticket of repo.ticketsOfWorkspace(binding.workspaceId)) {
        if (ticket.state !== 'needs_human') continue
        const runs = repo.runsOfTicket(ticket.ticketId)
        const latest = runs.reduce((newest, run) => {
          const at = String(run.endedAt ?? run.startedAt ?? '')
          const newestAt = newest ? String(newest.endedAt ?? newest.startedAt ?? '') : ''
          return !newest || at >= newestAt ? run : newest
        }, null)
        if (!latest || latest.status !== 'interrupted' || latest.interruptedBy !== 'shutdown') continue
        // Only the interrupted Run's own actions matter: an older unknown
        // outcome was already handed to the operator before this Run started.
        const unresolved = repo.allCalls()
          .some(c => c.runId === latest.runId && (c.status === 'intent' || c.status === 'unknown'))
        if (unresolved) continue
        const result = await router.requeueTicket(ticket.ticketId)
        if (result.admit) log(`resumed ${ticket.ticketId} after a planned plugin stop as ${result.runId}`)
      }
    }
  }

  async function waitForHumanOnUnknownIntent(call, reason) {
    const run = repo.runOf(call.runId)
    if (!run) return
    const ticket = repo.tickets.get(run.ticketId)
    if (!ticket) return
    // Only the ticket that would have received the side effect needs a human:
    // for a PR creation that is either the Issue ticket or an existing PR
    // ticket on the same branch.
    const branch = call.expectedExternal?.branch
    for (const t of repo.ticketsOfWorkspace(run.workspaceId)) {
      if (t.ticketId === ticket.ticketId || (branch && t.objectType === 'pr' && t.branch === branch)) {
        await repo.tickets.put(t.ticketId, { ...t, state: 'needs_human', waitReason: reason, updatedAt: new Date().toISOString() })
      }
    }
  }

  async function reconcileRunSideEffects(binding, run) {
    const calls = [...repo.calls.entries()].map(([, c]) => c).filter(c => c.runId === run.runId)
    const notes = []
    for (const call of calls) {
      if (call.toolName === 'superagent_create_pr' && call.status !== 'confirmed' && call.status !== 'failed') {
        const branch = call.expectedExternal?.branch ?? run.branch
        const expected = call.expectedExternal ?? {}
        const found = await forgeFor(binding).findPrForBranch(binding.project.repository, branch).catch(() => [])
        // A PR is claimed only when its branch, base, head commit and
        // repository match the recorded creation intent; a same-named branch PR
        // (or a branch-only match) is never accepted as this Run's creation.
        const pr = (found ?? []).find(item => item?.number !== undefined
          && (item.headRefName === undefined || item.headRefName === branch)
          && (expected.base === undefined || item.baseRefName === undefined || item.baseRefName === expected.base)
          && (!expected.headSha || !item.headRefOid || item.headRefOid === expected.headSha)
          && (expected.repository === undefined || item.repository === undefined || item.repository === expected.repository)
          && (run.purpose !== 'release' ? true
            : Boolean(expected.repository && expected.headSha && expected.base && item.headRefOid === expected.headSha)))
        if (pr) {
          await repo.calls.put(call.callId, { ...call, status: 'confirmed', receipt: { prNumber: pr.number, url: pr.url, headSha: pr.headRefOid, repository: binding.project.repository, branch, base: expected.base } })
          const ticket = repo.tickets.get(run.ticketId)
          const prKey = [binding.workspaceId, binding.project.repository, 'pr', String(pr.number)].join('|')
          if (!repo.tickets.get(prKey)) {
            await repo.tickets.put(prKey, {
              ticketId: prKey, workspaceId: binding.workspaceId, objectType: 'pr', number: pr.number,
              repository: binding.project.repository, state: 'tracking', title: '',
              labels: [], externalState: 'open',
              source: { kind: prSourceKindForRun(run), runId: run.runId, actor: ticket?.source?.actor },
              links: ticket ? [{ ticketId: ticket.ticketId, relation: 'implements', originRunId: run.runId }] : [],
              branch, worktreeId: run.worktreeId,
              createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
            })
          }
          notes.push(`PR #${pr.number} confirmed`)
        } else {
          await repo.calls.put(call.callId, { ...call, status: 'unknown', lastError: 'host restarted; no matching PR found on the platform' })
          notes.push('PR creation unconfirmed')
          if (run.purpose === 'release' && run.releaseTaskId) {
            const task = repo.releaseTasks.get(run.releaseTaskId)
            if (task && (found?.length > 0) && found.some(item => String(item.state ?? '').toLowerCase() === 'open')) {
              // An open PR on the branch cannot be claimed by branch name:
              // pause for a human check, never tag by branch. A historical
              // merged PR is not claimed either but does not block a fresh
              // attempt (the release manager starts a new Worker Run).
              await repo.releaseTasks.put(task.taskId, {
                ...task, state: 'paused', resumeState: task.state === 'preparing' ? 'preparing' : task.state,
                error: redact(`version PR(s) ${found.filter(item => String(item.state ?? '').toLowerCase() !== 'merged').map(item => `#${item.number}`).join(', ')} on ${branch} could not be proven to belong to this release task after restart`),
                updatedAt: new Date().toISOString(),
              })
            }
          }
        }
      }
      if (call.toolName === 'superagent_push' && call.status !== 'confirmed') {
        const branch = call.expectedExternal?.branch ?? run.branch
        const expected = call.expectedExternal?.headSha
        const remote = branch ? await runner.remoteHead(binding, branch).catch(() => null) : null
        if (remote && expected && remote === expected) {
          await repo.calls.put(call.callId, { ...call, status: 'confirmed', receipt: { branch, headSha: remote } })
          notes.push(`push ${branch} confirmed`)
        } else if (remote && !expected) {
          notes.push(`push ${branch} remote head ${remote}`)
        } else {
          await repo.calls.put(call.callId, { ...call, status: 'unknown', lastError: 'host restarted before the push receipt was recorded' })
          notes.push('push unconfirmed')
        }
      }
      if (COMMENT_TOOLS.has(call.toolName) && call.status !== 'confirmed') {
        // A comment cannot be looked up reliably by content; keep it unknown
        // and let a human check rather than posting twice.
        await repo.calls.put(call.callId, { ...call, status: 'unknown', lastError: 'host restarted before the comment receipt was recorded' })
        notes.push('comment unconfirmed')
      }
    }
    return notes.length ? notes.join('; ') : 'no external action pending'
  }

  // A Session that held a worktree may be disposed after the worktree was
  // marked `unknown` (for example after its Run ended). Re-evaluate then
  // instead of waiting for the next Run end or event (issue #51).
  function scheduleReclaim() {
    if (stopping) return
    for (const binding of repo.allBindings()) {
      if (binding.enabled === false || binding.policy?.reclaimWorktrees === false) continue
      void worktrees.reclaimWorkspace(binding).catch(error => log(`reclaim failed: ${redact(String(error?.message ?? error))}`))
    }
  }

  if (typeof ctx.on === 'function') {
    offDisposed = ctx.on('session/disposed', () => { scheduleReclaim(); wakeIfIdle() })
    // A save that changed only volatile fields is committed in place by the
    // Loader: no reload happens, so the plugin applies it here (ADR 0039).
    offVolatile = ctx.on('loader/volatile-update', () => {
      void applyRuntimeConfig().catch(error => log(`applying a saved config failed: ${redact(String(error?.message ?? error))}`))
    })
    // An unattended Run has no user to answer its questions (issue #221): the
    // plugin answers them itself, so a Worker can never block waiting for a
    // human. It is registered first so it answers before any host answerer
    // that would wait for the GUI; an IM conversation is attended and keeps
    // falling through to that answerer (issue #196).
    offUnattendedQuestions = ctx.on('user-questions/request', createUnattendedAnswerer({ sessions, log }), { prepend: true })
  }

  async function start() {
    await syncBindings()
    await recoverInterrupted()
    await resumeInterruptedByShutdown()
    await resumeTasksAfterShutdown()
    try { await readiness.poll() } catch (error) { log(`readiness poll failed: ${redact(String(error?.message ?? error))}`) }
    retryTimer = setIntervalFn(() => {
      runInBackground('outbox retry', retryOutbox)
      runInBackground('inbound replay', replayPendingInbound)
      // Retry Runs deferred because their Session was held.
      runInBackground('deferred run retry', async () => {
        for (const binding of repo.allBindings()) {
          if (binding.enabled === false) continue
          if (repo.queuedRuns(binding.workspaceId).some(run => run.deferredUntil)) pump(binding.workspaceId)
        }
      })
    }, 15000)
    retryTimer.unref?.()
    await tickReleases()
    await tickEpics()
    // From here on a live save may reschedule the timers.
    started = true
    const { pollIntervalMs } = schedulePollTimers()
    if (pollIntervalMs > 0) runInBackground('poll', () => poller.poll())
    // Idempotent, and the same call a live save makes when the switch flips.
    sessionArchive.sync()
    // start IM adapters for enabled bots
    for (const bot of [...repo.bots.entries()].map(([, v]) => v)) {
      if (!bot.enabled) continue
      const adapter = adapters.get(bot.platform)
      if (!adapter) continue
      imByBot.set(bot.botId, { bot, adapter })
      // The adapter does not await its inbound callback: run it through the
      // tracked background path so stop() drains it before the domain closes.
      await adapter.start(bot, msg => runInBackground('inbound handling', async () => await handleInbound(msg), { keepWhileStopping: true }))
    }
    // Tasks whose Run ended without reporting (a crash before the result was
    // delivered) tell their conversation now; then messages received before
    // shutdown, orphaned by a restart or waiting for a retry are dispatched
    // into their conversation's Session.
    await deliverFinishedTasks()
    await replayPendingInbound()
    for (const binding of repo.allBindings()) {
      if (!binding.enabled) continue
      pump(binding.workspaceId)
    }
  }

  async function stop() {
    stopping = true
    started = false
    // No further reload should wait on this stopping instance's idle window.
    for (const resolve of [...idleWaiters]) {
      idleWaiters.delete(resolve)
      resolve()
    }
    sessionArchive.stop()
    if (retryTimer) { clearIntervalFn(retryTimer); retryTimer = null }
    if (readinessTimer) { clearIntervalFn(readinessTimer); readinessTimer = null }
    if (releaseTimer) { clearTimeout(releaseTimer); releaseTimer = null }
    if (pollTimer) { clearIntervalFn(pollTimer); pollTimer = null }
    if (reclaimTimer) { clearIntervalFn(reclaimTimer); reclaimTimer = null }
    // Cancel and drain the background loops before the storage domain closes:
    // a round still in flight here would otherwise fail against a closed
    // domain and its rejection would reach the host's process-level handler,
    // exiting the whole DSH process on a mere configuration save (issue #217).
    // Both drains are bounded, so a stuck platform request delays the reload
    // instead of hanging it.
    await Promise.allSettled([poller.stop(), readiness.stop()])
    try { offDisposed?.() } catch {}
    offDisposed = null
    try { offVolatile?.() } catch {}
    offVolatile = null
    try { offUnattendedQuestions?.() } catch {}
    offUnattendedQuestions = null
    for (const [id] of imByBot) {
      const adapter = adapters.get(repo.botOf(id)?.platform)
      try { await adapter?.stop(id) } catch {}
    }
    // Stop every active temporary Session: cancel its turn and wait for the
    // shared lifecycle to settle it. The runner records the Run as
    // interruptedBy=shutdown; the Runs this process is executing are also
    // marked here so one that does not settle before the timeout still
    // resumes after the planned reload instead of being treated as a crash.
    // Another process's Run is not ours to mark.
    runner.beginShutdown()
    for (const runId of inFlight.keys()) {
      const run = repo.runOf(runId)
      if (run?.status === 'running' && run.interruptedBy !== 'shutdown') {
        await repo.runs.put(run.runId, { ...run, interruptedBy: 'shutdown' })
      }
    }
    const sessionDones = []
    for (const entry of sessions.values()) {
      if (entry.done) sessionDones.push(entry.done)
      try { entry.agent?.cancel?.(CANCEL_CAUSE.shutdown()) } catch {}
    }
    if (inFlight.size > 0 || sessionDones.length > 0) {
      await Promise.race([
        Promise.allSettled([...inFlight.values(), ...sessionDones]),
        new Promise(r => setTimeout(r, 5000)),
      ])
    }
    // Session turns end by abandoning, but a round they started can still be
    // awaiting a platform reply (an IM receipt, a release tick). Wait for those
    // too: a write they make after `domain.close()` would be lost, and a lost
    // receipt is replayed as a second reply to the user (issue #217 review).
    await drainBackgroundTasks()
    await domain.close()
  }

  return {
    repo, runner, router, worktrees, forge, host, runCommand, marker, readiness, poller, releases,
    adapters, imByBot, loadCredentials, resolveCredentialRef, handleInbound, ingest, start, stop, pump,
    retryOutbox, replayPendingInbound,
    isBusy, waitForIdle,
    syncBindings, applyRuntimeConfig, authorizeCode, revokeGrant, grantsOf, issueAuthCode,
    bindingOfWorkspace, workspaceOfSession, normalizeStoredEvent, requeueTicket, reviewTicket, approveTicket, rejectTicket,
    status: () => ({
      bindings: repo.allBindings().length,
      tasks: repo.allTasks().map(task => ({
        taskId: task.taskId, workspaceId: task.workspaceId, repository: task.repository,
        sourceWorkspaceId: task.sourceWorkspaceId, conversationKey: task.conversationKey,
        runId: task.runId, resultDeliveredAt: task.resultDeliveredAt ?? null,
      })),
      bots: [...repo.bots.entries()].map(([id, b]) => ({
        botId: id,
        workspaceId: b.workspaceId,
        platform: b.platform,
        status: adapters.get(b.platform)?.status(id) ?? 'stopped',
      })),
      activeRuns: repo.allBindings().flatMap(b => repo.activeRuns(b.workspaceId)).length,
      queuedRuns: repo.allBindings().flatMap(b => repo.queuedRuns(b.workspaceId)).length,
      activeSessions: sessions.size,
      inbound: Object.fromEntries(['pending', 'dispatched', 'interrupted', 'dead'].map(state =>
        [state, repo.allInbound().filter(i => i.state === state).length])),
      worktrees: repo.allBindings().flatMap(b => repo.worktreesOfWorkspace(b.workspaceId).map(w => ({ worktreeId: w.worktreeId, state: w.state, path: w.path, branch: w.branch }))),
    }),
    ingestById: async (workspaceId, event) => {
      const binding = repo.bindingOf(workspaceId)
      if (!binding) throw new Error(`workspace binding missing: ${workspaceId}`)
      return await ingest(binding, event)
    },
    tool: {
      reply: toolReply, searchIssues: toolSearchIssues, createIssue: toolCreateIssue, updateIssue: toolUpdateIssue,
      getTicket: toolGetTicket, report: toolReport, push: toolPush, createPr: toolCreatePr, comment: toolComment,
      startTask: toolStartTask, cancelTask: toolCancelTask, release: toolRelease,
      epicPlan: toolEpicPlan, epicReview: toolEpicReview, epicMerge: toolEpicMerge, epicSub: toolEpicSub,
    },
    epicOrchestrator, tickEpics,
  }
}
