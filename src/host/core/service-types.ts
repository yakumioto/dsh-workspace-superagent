// The outward contract of one assembled service: what `createService` returns.
//
// The assembly root hands back the collaborators it built plus the verbs the
// entry point, the tests and the operator surface call. Naming the result here
// instead of writing an inline object type keeps the root readable as an
// assembly (it is the largest thing in the module set) and lets a caller depend
// on the surface without depending on the root's internals.
import type { Repo } from '../store/repo.ts'
import type { Runner } from './runner.ts'
import type { Router } from './router.ts'
import type { WorktreeManager } from './worktrees.ts'
import type { SessionHost } from './session-host.ts'
import type { ForgePort } from '../forge/index.ts'
import type { CommandRunner } from '../util/command.ts'
import type { ProcessedMarker, ReadinessWatcher } from './processed.ts'
import type { EventPoller } from './poller.ts'
import type { ReleaseManager } from '../release/manager.ts'
import type { createEpicOrchestrator } from './epic-service.ts'
/** The Epic orchestrator one `createEpicOrchestrator` call builds. */
export type EpicOrchestrator = ReturnType<typeof createEpicOrchestrator>
import type { ImAdapter, ImCredentials } from '../im/types.ts'
import type { RunningBot } from './service-state.ts'
import type { ServiceStatus, ServiceToolSurface } from './service-surface.ts'
import type { Binding, Grant, AuthCode } from './records.ts'
import type { RouterResult } from './router.ts'
import type { ReplyOutcome } from './processed.ts'
import type { AuthorizeCodeResult } from './assembly.ts'
import type { PluginSessionEntry } from './session-registry.ts'
import type { RuntimeConfig } from './runtime-config.ts'
import type { SessionArchive } from './session-archive.ts'
import type { ServiceState } from './service-state.ts'
import type { ScheduledRun } from './epic-service.ts'
import type { RuntimeConfigInput } from './runtime-config.ts'
import type { HostContext } from './ports.ts'
import type { ConfigApplyKind } from './lifecycle.ts'
import type { RecordStore } from '../store/repo.ts'
import type { AgentToolRegistry } from '../tools/register.ts'

/**
 * The service one `createService` call builds. Every member is either a
 * collaborator the modules were given or a verb that delegates to one of them,
 * so a caller never reaches past this list into a module closure.
 */
export interface ServiceHandle {
  // ---- the collaborators, for tests and the operator surface -------------
  repo: Repo
  /** The open record store; `stop()` closes it after every drain (ADR 0037). */
  store: RecordStore
  runner: Runner
  router: Router
  worktrees: WorktreeManager
  forge: ForgePort
  host: SessionHost
  runCommand: CommandRunner
  marker: ProcessedMarker
  readiness: ReadinessWatcher
  poller: EventPoller
  releases: ReleaseManager
  adapters: ReadonlyMap<string, ImAdapter>
  epicOrchestrator: EpicOrchestrator
  /** botId -> the bot and the adapter serving it. */
  imByBot: Map<string, RunningBot>

  // ---- lifecycle --------------------------------------------------------
  start(): Promise<void>
  stop(): Promise<void>
  pump(workspaceId: string): void
  isBusy(): boolean
  waitForIdle(): Promise<void>
  retryOutbox(): Promise<void>
  replayPendingInbound(): Promise<void>
  syncBindings(): Promise<void>
  applyRuntimeConfig(kind?: ConfigApplyKind): Promise<void>

  // ---- IM -----------------------------------------------------------------
  loadCredentials(bot: unknown): Promise<ImCredentials>
  resolveCredentialRef(ref: string | undefined): Promise<string | undefined>
  handleInbound(message: unknown): Promise<void>

  // ---- operator surface ---------------------------------------------------
  authorizeCode(input: unknown, options?: { now?: number, workspaceId?: string }): Promise<AuthorizeCodeResult>
  revokeGrant(grantId: unknown): Promise<boolean>
  grantsOf(workspaceId?: string): Grant[]
  issueAuthCode(workspaceId: string, target: unknown, now?: number): Promise<AuthCode>
  bindingOfWorkspace(workspaceId: string): Binding | undefined
  workspaceOfSession(sessionId: string): PluginSessionEntry | null
  normalizeStoredEvent(event: unknown): unknown
  requeueTicket(ticketId: unknown): Promise<RouterResult>
  reviewTicket(ticketId: unknown): Promise<RouterResult>
  approveTicket(ticketId: unknown): Promise<RouterResult>
  rejectTicket(ticketId: unknown): Promise<RouterResult>
  status(): ServiceStatus
  /** Admit one event for one workspace's binding (the operator/test surface). */
  ingest(binding: Binding, event: unknown): Promise<unknown>
  ingestById(workspaceId: string, event: unknown): Promise<unknown>

  // ---- tool surface -------------------------------------------------------
  tool: ServiceToolSurface

  // ---- Epic scheduling ----------------------------------------------------
  tickEpics(): Promise<void>
}

/** The names the entry point imports from the root, spelled once. */
export type { RuntimeConfig, RuntimeConfigInput, ServiceState, SessionArchive, ScheduledRun, RecordStore, HostContext, AgentToolRegistry, ServiceStatus, ReplyOutcome }
