// @ts-nocheck
// The SuperAgent service: the one assembly root of the plugin. It opens the
// storage domain, builds the collaborators every module speaks to (the repo,
// the Session host, the launcher, the worktree manager, the forge registry, the
// router, the runner and the release/epic orchestrators) and hands each module
// exactly what it needs.
//
// The modules are disjoint closures over the collaborators they are given:
//   - `grants.ts`             pairing codes and the durable authorization grants
//   - `im/commands.ts`        the `/new` and `/release` replies the plugin owns
//   - `inbound/{queue,handle,session}.ts`  the inbound record, its queue and the
//                             temporary Session that answers one message
//   - `tools/handlers.ts`     the handler behind every registered plugin tool
//   - `tasks.ts`              one-off IM tasks and their result delivery
//   - `scheduler.ts`          the Run pump, admission and background rounds
//   - `release/tick.ts`       the release tick
//   - `recovery.ts`           startup recovery and Run side effects
//   - `bindings.ts`           config rows to durable bindings
//   - `lifecycle.ts`          start, stop and the config-driven timers
//
// Cross-module calls go through the `api` object this root fills in once every
// module exists (each module receives it before its own functions are called),
// so no module imports another and the import graph stays a tree.
import { createCommandRunner } from '../util/command.ts'
import { createRepo } from '../store/repo.ts'
import { superagentDomain } from '../store/domain.ts'
import { createSessionHost, ISSUE_UPDATE_SOURCE_KIND } from './session-host.ts'
import { createWorktreeManager } from './worktrees.ts'
import { createRunner } from './runner.ts'
import { createRouter } from './router.ts'
import { createForgeRegistry, reviewHeadRefs } from '../forge/index.ts'
import { buildIssueUpdateMessage } from './worker-prompt.ts'
import { createUnattendedAnswerer } from './unattended.ts'
import { createProcessedMarker, createReadinessWatcher } from './processed.ts'
import { createEventPoller } from './poller.ts'
import { createReleaseManager } from '../release/release.ts'
import { createEpicOrchestrator } from './epic-service.ts'
import { createSessionRegistry } from './session-registry.ts'
import { createSessionLauncher } from './session-lifecycle.ts'
import { createSessionArchive } from './session-archive.ts'
import { createRuntimeConfig } from './runtime-config.ts'
import { redact } from '../util/redact.ts'
import { resolveTokenValue } from '../util/token-ref.ts'
import { newId } from '../util/ids.ts'
import { createBindings } from './bindings.ts'
import { createGrants } from './grants.ts'
import { createImCommands } from '../im/commands.ts'
import { createInboundQueue } from './inbound/queue.ts'
import { createInboundHandle } from './inbound/handle.ts'
import { createInboundSession } from './inbound/session.ts'
import { createToolHandlers } from '../tools/handlers.ts'
import { createTasks } from './tasks.ts'
import { createScheduler } from './scheduler.ts'
import { createReleaseTick } from '../release/tick.ts'
import { createRecovery } from './recovery.ts'
import { createLifecycle } from './lifecycle.ts'

export { ISSUE_KIND_LABEL } from '../tools/handlers.ts'

/**
 * The shared mutable state of one service instance: the maps and sets the
 * modules cooperate through, plus the timer and listener handles `stop()` owns.
 * One object per `createService` call — never module state.
 */
function createServiceState() {
  return {
    // botId -> { bot, adapter } for every started IM bot
    imByBot: new Map(),
    // runId -> the promise of the Run this process is executing
    inFlight: new Map(),
    // Timer-driven rounds running right now (drained before the domain closes)
    backgroundTasks: new Set(),
    // Waiters for the idle window (a plugin reload waits for them)
    idleWaiters: new Set(),
    // forge/host/repository/tokenRef -> the authenticated login
    selfLogins: new Map(),
    // conversation key -> { busy, pending: [...], active }
    conversationQueues: new Map(),
    // Timer and listener handles the lifecycle owns
    retryTimer: null,
    readinessTimer: null,
    releaseTimer: null,
    pollTimer: null,
    reclaimTimer: null,
    offDisposed: null,
    offVolatile: null,
    offUnattendedQuestions: null,
  }
}

/** The one mutable flag pair `stop()` and `start()` publish to every module. */
function createServiceFlags() {
  return { stopping: false, started: false }
}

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

  const state = createServiceState()
  const flags = createServiceFlags()
  // Filled below, once every module has been built: the modules call into each
  // other through this object instead of importing one another.
  const api = {}

  // ---- the service's own small operations -------------------------------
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

  async function resolveCredentialRef(ref) {
    return await resolveTokenValue(ref, {
      credentials: ctx.get('credentials'),
      env: process.env,
      log,
    })
  }

  /** The authenticated platform login, used to filter our own comment echoes. */
  async function selfLoginFor(binding) {
    const project = binding.project ?? {}
    const key = `${project.forge}:${project.host}:${project.repository}:${project.tokenRef ?? ''}`
    if (state.selfLogins.has(key)) return state.selfLogins.get(key)
    let login = null
    try { login = await forgeFor(binding).whoami?.() ?? null } catch (error) {
      log(`whoami failed for ${project.repository}: ${redact(String(error?.message ?? error))}`)
    }
    state.selfLogins.set(key, login)
    return login
  }

  function bindingOfWorkspace(workspaceId) { return repo.bindingOf(workspaceId) }

  function workspaceOfSession(sessionId) {
    return sessions.get(sessionId)
  }

  // ---- the collaborators the modules are given ---------------------------
  const marker = createProcessedMarker({
    repo, forgeFor, log,
    sendReply: (...args) => api.sendReply(...args),
  })
  const readiness = createReadinessWatcher({
    repo, forgeFor, marker, log,
    ingest: (binding, event) => api.ingest(binding, event),
  })
  const poller = createEventPoller({
    repo, forgeFor, ingest: (binding, event) => api.ingest(binding, event), log,
    // A getter: a saved interval also moves this workspace's backoff ceiling.
    intervalMs: () => runtime.pollIntervalMs(),
  })
  const releases = createReleaseManager({
    repo, forgeFor, log, startVersionRun: (...args) => api.scheduleVersionRun(...args),
    listCommits: async (binding, options) => {
      const read = await worktrees.commitsSince(binding, options)
      if (!read.ok) throw new Error(read.error ?? 'base commit range could not be read')
      return { baseCommit: read.baseCommit, commits: read.commits }
    },
    listMergeCommits: async (binding, options) => await worktrees.mergedBaseCommits(binding, options),
    cancelVersionRuns: async (task) => await api.cancelReleaseRuns(task),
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
    api.pump(epic.workspaceId)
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
    api.pump(epic.workspaceId)
    return run
  }

  const epicOrchestrator = createEpicOrchestrator({
    repo, log, forgeFor, scheduleEpicRun, scheduleSubRun,
  })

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

  const runner = createRunner({
    ctx, repo, host, worktrees, forge, forgeFor, run: runCommand, log, sessions, launcher,
    // The router owns Ticket state transitions on Run end; a task Run also
    // delivers its result back to the IM conversation that started it.
    finishRun: async (runId, outcome) => {
      await router.finishRun(runId, outcome)
      await api.reportTaskRunEnd(runId)
      // An Epic or a sub Issue needs its record folded back in before the next
      // scheduling pass reads it: the outcome is stored, not remembered.
      try { await epicOrchestrator.onRunEnd(repo.runOf(runId) ?? {}, outcome) } catch (error) {
        log(`epic run end failed: ${redact(String(error?.message ?? error))}`)
      }
    },
    prompts: () => runtime.prompts(),
  })

  /**
   * One Epic scheduling pass over every enabled workspace. It runs on the same
   * cadence as the readiness poll: an Epic needs no event of its own, because
   * the next pass recomputes what is due from the stored plan (ADR 0036 §7).
   */
  async function tickEpics() {
    if (flags.stopping) return
    for (const binding of repo.allBindings()) {
      if (binding.enabled === false) continue
      try { await epicOrchestrator.tick(binding) } catch (error) {
        log(`epic tick failed: ${redact(String(error?.message ?? error))}`)
      }
    }
  }

  /** Load one Bot's credentials: the values are stored, never resolved. */
  async function loadCredentials(bot) {
    // Bot credentials are stored directly in the config; legacy clientIdRef/
    // clientSecretRef values are read as the actual values too. They are never
    // resolved through ctx.credentials or the environment.
    return {
      clientId: api.firstText(bot.clientId, bot.clientIdRef) || undefined,
      clientSecret: api.firstText(bot.clientSecret, bot.clientSecretRef) || undefined,
    }
  }

  resolveCredential = resolveCredentialRef

  // ---- the modules -------------------------------------------------------
  // Every collaborator above only holds late-bound callbacks into `api`, so the
  // modules can be built now and the object filled in afterwards; nothing here
  // runs before `start()`.
  const bindings = createBindings({ adapters, ctx, forge, log, repo, runtime, state, api })
  const grants = createGrants({ repo })
  const commands = createImCommands({ log, releases, repo, api })
  const inboundQueue = createInboundQueue({ log, repo, state, flags, api })
  const inboundHandle = createInboundHandle({ adapters, log, repo, api })
  const inboundSession = createInboundSession({
    ctx, host, launcher, log, repo, runtime, sessions, worktrees, flags, api,
  })
  const tasks = createTasks({ log, repo, api })
  const scheduler = createScheduler({
    ctx, log, readiness, releases, repo, router, runner, sessions, worktrees, state, flags, api,
  })
  const releaseTick = createReleaseTick({ log, releases, repo, router, state, flags, api })
  const handlers = createToolHandlers({
    ctx, epicOrchestrator, forgeFor, log, releases, repo, router, runner, sessions, flags, api,
  })
  const recovery = createRecovery({
    adapters, ctx, epicOrchestrator, forgeFor, host, log, repo, router, runner, sessions, worktrees, flags, api,
  })
  const lifecycle = createLifecycle({
    adapters, clearIntervalFn, domain, log, poller, readiness, repo, runner, runtime,
    sessionArchive, sessions, setIntervalFn, state, flags, api,
  })

  // Cross-module calls resolve through this object; fill it before anything
  // can call into a module (the listeners below run only after `start()`).
  Object.assign(api, grants, commands, inboundQueue, inboundHandle, inboundSession, handlers,
    tasks, scheduler, releaseTick, recovery, bindings, lifecycle, {
      steerIssueUpdate, scheduleEpicRun, scheduleSubRun, tickEpics,
      resolveCredentialRef, selfLoginFor, loadCredentials, bindingOfWorkspace, workspaceOfSession,
    })

  if (typeof ctx.on === 'function') {
    state.offDisposed = ctx.on('session/disposed', () => { api.scheduleReclaim(); api.wakeIfIdle() })
    // A save that changed only volatile fields is committed in place by the
    // Loader: no reload happens, so the plugin applies it here (ADR 0039).
    state.offVolatile = ctx.on('loader/volatile-update', () => {
      void api.applyRuntimeConfig().catch(error => log(`applying a saved config failed: ${redact(String(error?.message ?? error))}`))
    })
    // An unattended Run has no user to answer its questions (issue #221): the
    // plugin answers them itself, so a Worker can never block waiting for a
    // human. It is registered first so it answers before any host answerer
    // that would wait for the GUI; an IM conversation is attended and keeps
    // falling through to that answerer (issue #196).
    state.offUnattendedQuestions = ctx.on('user-questions/request', createUnattendedAnswerer({ sessions, log }), { prepend: true })
  }

  return {
    repo, runner, router, worktrees, forge, host, runCommand, marker, readiness, poller, releases,
    adapters,
    imByBot: state.imByBot,
    loadCredentials, resolveCredentialRef, handleInbound: api.handleInbound, ingest: api.ingest,
    start: api.start, stop: api.stop, pump: api.pump,
    retryOutbox: api.retryOutbox, replayPendingInbound: api.replayPendingInbound,
    isBusy: api.isBusy, waitForIdle: api.waitForIdle,
    syncBindings: api.syncBindings, applyRuntimeConfig: api.applyRuntimeConfig,
    authorizeCode: api.authorizeCode, revokeGrant: api.revokeGrant, grantsOf: api.grantsOf, issueAuthCode: api.issueAuthCode,
    bindingOfWorkspace, workspaceOfSession,
    normalizeStoredEvent: api.normalizeStoredEvent, requeueTicket: api.requeueTicket,
    reviewTicket: api.reviewTicket, approveTicket: api.approveTicket, rejectTicket: api.rejectTicket,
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
      inbound: Object.fromEntries(['pending', 'dispatched', 'interrupted', 'dead'].map(inboundState =>
        [inboundState, repo.allInbound().filter(i => i.state === inboundState).length])),
      worktrees: repo.allBindings().flatMap(b => repo.worktreesOfWorkspace(b.workspaceId).map(w => ({ worktreeId: w.worktreeId, state: w.state, path: w.path, branch: w.branch }))),
    }),
    ingestById: async (workspaceId, event) => {
      const binding = repo.bindingOf(workspaceId)
      if (!binding) throw new Error(`workspace binding missing: ${workspaceId}`)
      return await api.ingest(binding, event)
    },
    tool: {
      reply: api.toolReply, searchIssues: api.toolSearchIssues, createIssue: api.toolCreateIssue, updateIssue: api.toolUpdateIssue,
      getTicket: api.toolGetTicket, report: api.toolReport, push: api.toolPush, createPr: api.toolCreatePr, comment: api.toolComment,
      startTask: api.toolStartTask, cancelTask: api.toolCancelTask, release: api.toolRelease,
      epicPlan: api.toolEpicPlan, epicReview: api.toolEpicReview, epicMerge: api.toolEpicMerge, epicSub: api.toolEpicSub,
    },
    epicOrchestrator, tickEpics,
  }
}
