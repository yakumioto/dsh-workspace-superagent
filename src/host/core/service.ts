// The SuperAgent service: the one assembly root of the plugin. It opens the
// storage domain, builds the collaborators every module speaks to (the repo,
// the Session host, the launcher, the worktree manager, the forge registry, the
// router, the runner and the release/epic orchestrators) and hands each module
// exactly what it needs.
//
// The modules are closures over the collaborators they are given:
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
//   - `service-ops.ts`        the small reads that belong to the assembly itself
//   - `service-surface.ts`    the outward status snapshot and the tool surface
//
// Every call *between concerns* goes through the `api` object this root fills in
// once every module exists (each module receives it before its own functions are
// called), so no split module calls a sibling's verbs directly. What a module may
// still import from a sibling is a pure leaf — a constant or a type — never one
// of its verbs: `inbound/handle.ts` takes `MAX_INBOUND_ATTEMPTS` from
// `inbound/session.ts`, and a few modules take a collaborator's interface.
// `assembly.ts` names the `api` object.
import { createCommandRunner } from '../util/command.ts'
import { createRepo } from '../store/repo.ts'
import { createSessionHost } from './session-host.ts'
import { createWorktreeManager } from './worktrees.ts'
import { createRunner } from './runner.ts'
import { createRouter } from './router.ts'
import { createForgeRegistry, reviewHeadRefs } from '../forge/index.ts'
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
import { newId } from '../util/ids.ts'
import { errorText } from './session-host.ts'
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
import { createServiceOps } from './service-ops.ts'
import { serviceStatus, serviceTools } from './service-surface.ts'
import { createServiceFlags, createServiceState } from './service-state.ts'
import type { ServiceHandle } from './service-types.ts'
import type { AssemblyApi } from './assembly.ts'
import type { RecordStore } from '../store/repo.ts'
import type { HostContext } from './ports.ts'
import type { RuntimeConfigInput } from './runtime-config.ts'
import type { Repo } from '../store/repo.ts'
import type { ImAdapter } from '../im/types.ts'
import type { AgentToolRegistry } from '../tools/register.ts'
import type { Binding, Run } from './records.ts'
import type { ProcessedStore } from './processed.ts'
import type { PollStore } from './poller.ts'
import type { RouterStore } from './router.ts'
import type { ReleaseBinding, ReleaseForge } from '../release/shared.ts'
import type { ForgeResolver } from './ports.ts'
import type { LauncherSessionRegistry } from './session-lifecycle.ts'
import type { WorktreeBinding } from './worktrees.ts'

export { ISSUE_KIND_LABEL } from '../tools/handlers.ts'
export type * from './service-types.ts'

/** The Context members the assembly root itself reads. */
interface ServiceContext extends HostContext {
  /** The host's live Agents; every field is read defensively (see `isPathInUse`). */
  agents: { list?(): unknown[] }
  workspaceRegistry?: unknown
}

/**
 * The Context as the root's two extra listeners see it: besides the events
 * `HostContext` declares, the plugin listens to the host's
 * `user-questions/request` (issue #221), and a listener registered first passes
 * `{ prepend: true }`.
 */
interface ListenerContext {
  on(event: string, listener: (...args: unknown[]) => void, options?: { prepend?: boolean }): (() => void) | void
}

/** The Context as this plugin's one event listener (see above) needs it. */
function listenerContextOf(ctx: HostContext): ListenerContext {
  return ctx as unknown as ListenerContext
}

/**
 * One module's narrower view of a collaborator the root built.
 *
 * The root owns one concrete `Repo` and one concrete forge registry; each
 * module declares only the slice it uses, and some of those slices are
 * deliberately *narrower in a way the wider value cannot satisfy structurally*:
 * the CallIntent ledger's `receipt`/`expectedExternal` are opaque in the schema
 * and named in the reader's view, and a `ReleaseBinding` is a projection of a
 * stored `Binding`. The plugin is the only writer of both fields, and every
 * stored binding is handed to the release task whole, so the narrowing is sound
 * and happens here, once, instead of at each module boundary. `runner/scope.ts`
 * narrows the same ledger the same way (`ledgerOf`).
 */
function narrow<T>(value: unknown): T {
  return value as T
}

/**
 * The concrete store as one module's ledger-reading view of it.
 *
 * Four modules (`processed`, `poller`, `router`, `recovery`) read the CallIntent
 * ledger with `receipt`/`expectedExternal` named, because the schema keeps both
 * opaque and the plugin is their only writer (`records.ts` declares that view as
 * `LedgerTable`, which all four share). The concrete table types its value as
 * the stored `CallIntent`, so the named view is a read-side refinement the
 * compiler cannot derive — and every module here reads far more of the store
 * than the ledger, so each declares its own whole-store interface. This names
 * that one refinement instead of leaving it to an anonymous `narrow`, and keeps
 * it in this file: the assembly root is the one place that knows the concrete
 * store and the view each consumer takes.
 */
function ledgerView<T>(repo: Repo): T {
  return repo as unknown as T
}

/** What `createService` accepts. `setIntervalFn`/`clearIntervalFn` are a test seam. */
export interface CreateServiceOptions {
  ctx: ServiceContext
  /**
   * The live configuration. The service reads it on every use, so a save that
   * replaces its fields takes effect on the next decision — neither the plugin
   * nor the process restarts.
   */
  config: RuntimeConfigInput
  /**
   * Open the record store. The caller owns the storage paths (only the entry
   * point knows the Harness home), so opening it is handed in; a restart test
   * opens one store and passes it to the service it builds.
   */
  openStore: () => RecordStore
  log: (message: string) => void
  adapters?: ReadonlyMap<string, ImAdapter>
  agentTools?: AgentToolRegistry | null
  setIntervalFn?: typeof setInterval
  clearIntervalFn?: typeof clearInterval
}

// `setIntervalFn`/`clearIntervalFn` are a test seam: a test that asserts which
// interval a timer runs at injects a fake clock instead of waiting for it.
export async function createService({
  ctx, config, openStore, log, adapters = new Map(), agentTools = null,
  setIntervalFn = setInterval, clearIntervalFn = clearInterval,
}: CreateServiceOptions): Promise<ServiceHandle> {
  const store = openStore()
  const repo = createRepo(store)
  const runCommand = createCommandRunner(ctx, process.cwd())
  const host = createSessionHost(ctx, { log })
  // The live configuration: the settings file replaces its fields in place, so
  // every read goes through this view instead of a startup snapshot.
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
  // The launcher writes the same entries the registry stores, but declares the
  // narrower entry shape it is given (no `binding`, no `runId` beyond `runId`).
  const launcher = createSessionLauncher({
    ctx, host, sessions: narrow<LauncherSessionRegistry>(sessions), log, archive: sessionArchive, agentTools,
  })
  const worktrees = createWorktreeManager({
    run: runCommand, repo, log,
    reviewRefs: (project, number) => reviewHeadRefs(project, number),
    // AT-16: a live Session pointing at a directory forbids reclaiming it —
    // removing it would make that Session fall back to the main project.
    // Subagent Sessions spawned by a Worker (for example a review child) are
    // transient: they may linger after their Run ended, and must not hold
    // the directory forever (issue #51).
    isPathInUse: (path) => {
      const wd = ctx.get?.('workingDirectory') as { get?(session: unknown): string | undefined } | undefined
      if (!wd?.get) return false
      for (const agent of (ctx.agents.list?.() ?? []) as { session?: { header?: { origin?: string } } }[]) {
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
  let resolveCredential = async (_ref: string | undefined): Promise<string | undefined> => undefined
  const forgeFor = createForgeRegistry(runCommand, ref => resolveCredential(ref))
  const forge = forgeFor({ project: { forge: 'github' }, policy: {} })

  const state = createServiceState()
  const flags = createServiceFlags()
  // Filled below, once every module has been built: the modules call into each
  // other through this object instead of importing one another.
  const api = {} as AssemblyApi

  // ---- the assembly's own operations -----------------------------------
  const ops = createServiceOps({ ctx, log, repo, host, sessions, state, forgeFor, api })
  resolveCredential = ops.resolveCredentialRef

  // ---- the collaborators the modules are given ---------------------------
  const marker = createProcessedMarker({
    repo: ledgerView<ProcessedStore>(repo), forgeFor: narrow<ForgeResolver>(forgeFor), log,
    sendReply: (...args) => api.sendReply(...args),
  })
  const readiness = createReadinessWatcher({
    repo: ledgerView<ProcessedStore>(repo), forgeFor: narrow<ForgeResolver>(forgeFor), marker, log,
    ingest: (binding, event) => api.ingest(binding, event),
  })
  const poller = createEventPoller({
    repo: ledgerView<PollStore>(repo), forgeFor: narrow<ForgeResolver>(forgeFor),
    ingest: (binding, event) => api.ingest(binding, event as Parameters<AssemblyApi['ingest']>[1]), log,
    // A getter: a saved interval also moves this workspace's backoff ceiling.
    intervalMs: () => runtime.pollIntervalMs(),
  })
  const releases = createReleaseManager({
    repo, forgeFor: narrow<(binding: ReleaseBinding) => ReleaseForge>(forgeFor), log,
    // The release starter hands a release projection of the binding; every
    // stored binding is that same record whole, so the wider call is the same
    // call (see `narrow`).
    startVersionRun: (binding, task, options) =>
      api.scheduleVersionRun(narrow<Binding>(binding), task, options),
    // A release task reads a workspace binding as its release projection: the
    // same stored record, seen through the four policy fields and the project
    // identity the stages name.
    listCommits: async (binding, options) => {
      const read = await worktrees.commitsSince(narrow<WorktreeBinding>(binding), options)
      if (!read.ok) throw new Error(read.error ?? 'base commit range could not be read')
      // The worktree read reports "no base commit resolved" as null; the release
      // stages test it for truthiness, so absent and null are the same answer.
      return { baseCommit: read.baseCommit ?? undefined, commits: read.commits }
    },
    listMergeCommits: async (binding, options) => await worktrees.mergedBaseCommits(narrow<WorktreeBinding>(binding), options),
    cancelVersionRuns: async (task) => await api.cancelReleaseRuns(task),
  })

  // The Epic orchestrator only creates queued Runs and lets the existing pump
  // start them, so concurrency, the Ticket lock and the branch lock apply
  // unchanged (ADR 0036 §7).
  const epicOrchestrator = createEpicOrchestrator({
    // No narrowing here: the Epic orchestrator declares the plain `RepoPort`,
    // which the concrete store satisfies as it stands.
    repo, log, forgeFor: narrow<Parameters<typeof createEpicOrchestrator>[0]['forgeFor']>(forgeFor), scheduleEpicRun: ops.scheduleEpicRun, scheduleSubRun: ops.scheduleSubRun,
  })

  const router = createRouter({
    repo: ledgerView<RouterStore>(repo), log,
    createRun: async ({ workspaceId, ticket, branch, triggerEventIds, kind, purpose, reviewedHead }) => {
      const run: Run = {
        runId: newId('run'),
        workspaceId, ticketId: ticket.ticketId, triggerEventIds,
        sessionId: '',
        ...(branch ? { branch } : {}),
        ...(purpose ? { purpose: purpose as NonNullable<Run['purpose']> } : {}),
        ...(reviewedHead ? { reviewedHead } : {}),
        status: 'queued', startedAt: new Date().toISOString(),
      }
      await repo.runs.put(run.runId, run)
      log(`scheduled ${run.runId} for ${ticket.ticketId} (${kind})`)
      return run
    },
    steerIssueUpdate: ops.steerIssueUpdate,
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
        log(`epic run end failed: ${redact(errorText(error))}`)
      }
    },
    prompts: () => runtime.prompts(),
  })

  /**
   * One Epic scheduling pass over every enabled workspace. It runs on the same
   * cadence as the readiness poll: an Epic needs no event of its own, because
   * the next pass recomputes what is due from the stored plan (ADR 0036 §7).
   */
  async function tickEpics(): Promise<void> {
    if (flags.stopping) return
    for (const binding of repo.allBindings()) {
      if (binding.enabled === false) continue
      try { await epicOrchestrator.tick(binding) } catch (error) {
        log(`epic tick failed: ${redact(errorText(error))}`)
      }
    }
  }

  // ---- the modules -------------------------------------------------------
  // Every collaborator above only holds late-bound callbacks into `api`, so the
  // modules can be built now and the object filled in afterwards; nothing here
  // runs before `start()`.
  const bindings = createBindings({
    adapters, ctx: narrow<Parameters<typeof createBindings>[0]['ctx']>(ctx),
    forge, log, repo, runtime, state, api,
  })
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
  const releaseTick = createReleaseTick({ log, releases, repo, router, sessions, state, flags, api })
  const handlers = createToolHandlers({
    ctx: narrow<Parameters<typeof createToolHandlers>[0]['ctx']>(ctx), epicOrchestrator, forgeFor, log, releases, repo, router, runner, sessions, flags, api,
  })
  const recovery = createRecovery({
    adapters, ctx, epicOrchestrator, forgeFor, host, log,
    repo: ledgerView<Parameters<typeof createRecovery>[0]['repo']>(repo),
    router, runner, sessions, worktrees, flags, api,
  })
  const lifecycle = createLifecycle({
    adapters, clearIntervalFn, store: narrow<Parameters<typeof createLifecycle>[0]['store']>(store),
    log, poller, readiness, repo, runner, runtime,
    sessionArchive, sessions, setIntervalFn, state, flags, api,
  })

  // Cross-module calls resolve through this one object, which every module was
  // handed before its own verbs were called (the listeners below run only after
  // `start()`). The `satisfies` is the point of this line: `Object.assign` alone
  // would accept a bag missing a verb, and the miss would surface only as an
  // `undefined is not a function` at the call site, hours later. The annotated
  // literal makes the compiler prove the assembled bag is *complete* — a verb
  // `assembly.ts` declares but no module provides fails right here.
  const assembled = {
    ...grants, ...commands, ...inboundQueue, ...inboundHandle, ...inboundSession, ...handlers,
    ...tasks, ...scheduler, ...releaseTick, ...recovery, ...bindings, ...lifecycle, ...ops,
    tickEpics,
  } satisfies AssemblyApi
  Object.assign(api, assembled)

  if (typeof ctx.on === 'function') {
    const listeners = listenerContextOf(ctx)
    state.offDisposed = ctx.on('session/disposed', () => { api.scheduleReclaim(); api.wakeIfIdle() }) ?? null
    // No `loader/volatile-update` listener: the settings file is this plugin's
    // own, so a save is applied by the admin path that wrote it
    // (`applyRuntimeConfig`), never by the Host's Loader.
    // An unattended Run has no user to answer its questions (issue #221): the
    // plugin answers them itself, so a Worker can never block waiting for a
    // human. It is registered first so it answers before any host answerer
    // that would wait for the GUI; an IM conversation is attended and keeps
    // falling through to that answerer (issue #196).
    state.offUnattendedQuestions = listeners.on(
      'user-questions/request',
      createUnattendedAnswerer({ sessions, log }) as (...args: unknown[]) => void,
      { prepend: true },
    ) ?? null
  }

  return {
    repo, store, runner, router, worktrees, forge, host, runCommand, marker, readiness, poller, releases,
    adapters,
    imByBot: state.imByBot,
    loadCredentials: ops.loadCredentials, resolveCredentialRef: ops.resolveCredentialRef,
    handleInbound: api.handleInbound, ingest: api.ingest, ingestById: async (workspaceId: string, event) => {
      const binding = repo.bindingOf(workspaceId)
      if (!binding) throw new Error(`workspace binding missing: ${workspaceId}`)
      return await api.ingest(binding, event as Parameters<AssemblyApi['ingest']>[1])
    },
    start: api.start, stop: api.stop, pump: api.pump,
    retryOutbox: api.retryOutbox, replayPendingInbound: api.replayPendingInbound,
    isBusy: api.isBusy, waitForIdle: api.waitForIdle,
    syncBindings: api.syncBindings, applyRuntimeConfig: api.applyRuntimeConfig,
    authorizeCode: api.authorizeCode, revokeGrant: api.revokeGrant, grantsOf: api.grantsOf, issueAuthCode: api.issueAuthCode,
    bindingOfWorkspace: ops.bindingOfWorkspace, workspaceOfSession: ops.workspaceOfSession,
    normalizeStoredEvent: api.normalizeStoredEvent, requeueTicket: api.requeueTicket,
    reviewTicket: api.reviewTicket, approveTicket: api.approveTicket, rejectTicket: api.rejectTicket,
    status: () => serviceStatus(repo, adapters, sessions),
    tool: serviceTools(api),
    epicOrchestrator, tickEpics,
  }
}
