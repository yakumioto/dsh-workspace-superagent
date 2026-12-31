// The cross-module vocabulary of one assembled service.
//
// `createService` is the only assembly root: it builds one collaborator per
// concern, asks each module factory for its verbs, and hands the resulting bag
// to every module as `api`. A module therefore never imports another module —
// the call it needs from a sibling is named here — and the import graph between
// the host modules stays a tree rooted at `service.ts`.
//
// This file is types only. The members are grouped by the module that provides
// them, and each signature is the one that module's export actually has, so the
// bag and the implementations cannot drift apart unnoticed.
import type { AuthCode, Binding, CallIntent, Epic, Grant, ImConversation, InboundMessage, LedgerCall, OutboxItem, ReleaseTask, Run, Task, Ticket, WorkEvent, Worktree } from './records.ts'
import type { CommentReceipt, ForgeObject, MergeReceipt, PrFacts, ForgeComment, ForgeReview } from './ports.ts'
import type { ForgeIssue } from '../forge/index.ts'
import type { RouterEvent, RouterResult, HandleResult } from './router.ts'
import type { ReplyOutcome } from './processed.ts'
import type { AuthorizationTarget } from '../im/types.ts'
import type { ConversationQueue, ServiceFlags, ServiceState } from './service-state.ts'
import type { ReleaseCommand } from './im-conversation.ts'
import type { ReleaseReply, ReleaseTaskSummary } from '../release/shared.ts'
import type { EpicPlanOutcome, EpicReviewOutcome, EpicMergeOutcome, EpicDecision, ScheduledRun, EndedRun, RunEndOutcome } from './epic-service.ts'
import type { EpicRecord, EpicSubRecord, EpicTurn } from './epic.ts'
import type { SessionOutcome, SessionLifecycle } from './session-lifecycle.ts'
import type { PrCreation, PushOutcome } from './runner/types.ts'
import type { WorkspaceRow } from './runtime-config.ts'
import type { ImCredentials } from '../im/types.ts'

/**
 * What `authorizeCode` decided: the grant it produced, or why the code did not
 * authorize anyone. Every failure names the same reasons the admin page shows.
 */
export type AuthorizeCodeResult =
  | { ok: true, grant: Grant }
  | { ok: false, reason: 'invalid' | 'unknown' | 'used' | 'expired' | 'workspace-mismatch', workspaceId?: string }

/**
 * The one IM message a temporary Session answers, as the modules pass it
 * around: the stored inbound record narrowed to the fields the Session start
 * reads, which is what `repo.inbound` keeps for a pending message.
 */
export type InboundRecord = InboundMessage

/** What starting one inbound Session reports back to the queue. */
export interface InboundSessionStart {
  /**
   * Settles when the turn ended and the Session was disposed. It resolves (it
   * never rejects) once the turn's outcome has been settled on the record.
   */
  finished: Promise<void>
}

/**
 * The CallIntent ledger as its readers see it back: `receipt` and
 * `expectedExternal` named, while a write keeps the stored `CallIntent`.
 *
 * Four modules (`router`, `processed`, `recovery` and the runner scope) each
 * need this same slice, and declaring it once here is what lets the assembly
 * root hand them the concrete store without a per-module narrowing.
 */
export interface LedgerTable {
  get(callId: string): LedgerCall | undefined
  entries(): Iterable<[string, LedgerCall]>
  put(callId: string, value: CallIntent): Promise<void>
}

/** The cross-module surface of one assembled service, grouped by provider. */
export interface AssemblyApi {
  // ---- grants.ts ------------------------------------------------------
  /** Drop every grant and pairing code of a workspace (its bot was removed). */
  purgeAuthorization(workspaceId: string): Promise<void>
  /** Mint (or reuse) the pairing code a given target may authorize itself with. */
  issueAuthCode(
    workspaceId: string,
    target: AuthorizationTarget & { platform?: string },
    now?: number,
  ): Promise<AuthCode>
  /** Turn a pairing code into a durable grant (single use). */
  authorizeCode(
    input: unknown,
    options?: { now?: number, workspaceId?: string },
  ): Promise<AuthorizeCodeResult>
  /** Remove one grant: that user or group is no longer authorized. */
  revokeGrant(grantId: unknown): Promise<boolean>
  /** The grants of one workspace, or all of them when no workspace is named. */
  grantsOf(workspaceId?: string): Grant[]

  // ---- im/commands.ts -------------------------------------------------
  /** `/new`: drop the conversation binding so the next message starts afresh. */
  resetImConversation(record: InboundRecord): Promise<null>
  /** `/release`: drive the release task and answer in the conversation. */
  handleReleaseCommand(
    record: InboundRecord,
    binding: Binding,
    action: ReleaseCommand,
  ): Promise<null>
  /** The reply text for one release command outcome. */
  releaseReplyText(action: ReleaseCommand, result: ReleaseReply | null | undefined): string

  // ---- tools/handlers.ts ----------------------------------------------
  /** The IM reply tool: answer the message this Session is handling. */
  toolReply(ref: unknown, text: unknown, exec: ToolExec): Promise<ReplyOutcome | undefined>
  toolSearchIssues(query: string, exec: ToolExec): Promise<{ items: ForgeIssue[] }>
  toolCreateIssue(args: ToolArgs, exec: ToolExec): Promise<Record<string, unknown>>
  toolUpdateIssue(args: ToolArgs, exec: ToolExec): Promise<Record<string, unknown>>
  toolGetTicket(number: unknown, objectType: unknown, exec: ToolExec): Promise<Record<string, unknown>>
  toolReport(args: ToolArgs, exec: ToolExec): Promise<Record<string, unknown>>
  /** Push the worker branch and answer the commit it reached. */
  toolPush(exec: ToolExec): Promise<PushOutcome>
  /** Open the worker's pull request through the creation ledger. */
  toolCreatePr(args: ToolArgs, exec: ToolExec): Promise<PrCreation>
  toolComment(args: ToolArgs, exec: ToolExec): Promise<CommentReceipt | Record<string, unknown>>
  toolEpicPlan(args: ToolArgs, exec: ToolExec): Promise<EpicPlanOutcome>
  toolEpicReview(args: ToolArgs, exec: ToolExec): Promise<EpicReviewOutcome>
  toolEpicMerge(args: ToolArgs, exec: ToolExec): Promise<EpicMergeOutcome>
  toolEpicSub(args: ToolArgs, exec: ToolExec): Promise<EpicDecision>
  toolRelease(args: ToolArgs, exec: ToolExec): Promise<Record<string, unknown>>
  toolStartTask(args: ToolArgs, exec: ToolExec): Promise<Record<string, unknown>>
  toolCancelTask(args: ToolArgs, exec: ToolExec): Promise<Record<string, unknown>>
  /** The three facts every Epic tool resolves from the calling Session. */
  epicCallContext(exec: ToolExec, toolName: string): EpicCallContext
  /** The Epic facts worth showing to a caller. */
  epicView(epic: Epic): Record<string, unknown>
  /** The inbound key of the message the calling Session is answering. */
  inboundKeyOf(exec: ToolExec): Promise<string | null>

  // ---- core/tasks.ts --------------------------------------------------
  /** The task Runs of one workspace that still occupy it. */
  activeTaskRuns(workspaceId: string): Run[]
  /** A task Run ended: deliver its result to the conversation that started it. */
  reportTaskRunEnd(runId: string): Promise<void>
  /** Deliver the results of tasks whose Run ended without one. */
  deliverFinishedTasks(): Promise<void>
  /** After a planned stop, resume a task Run it interrupted (one retry). */
  resumeTasksAfterShutdown(): Promise<void>
  /** Park the tickets that would have received an unconfirmed side effect. */
  waitForHumanOnUnknownIntent(call: CallIntent, reason: string): Promise<void>

  // ---- core/scheduler.ts ----------------------------------------------
  /** Whether a Run, a turn or a draining conversation queue is active. */
  isBusy(): boolean
  /** Resolve once nothing is active (immediately when idle). */
  waitForIdle(): Promise<void>
  /** Release the idle window's waiters when nothing is active any more. */
  wakeIfIdle(): void
  /** Start every queued Run of a workspace that fits its concurrency policy. */
  pump(workspaceId: string): void
  /** The end state of a queued Run whose release task was cancelled. */
  cancelledReleaseRun(run: Run): Run
  /** Start one queued Run and keep its promise in the in-flight map. */
  startRun(run: Run): void
  requeueTicket(ticketId: unknown): Promise<RouterResult>
  reviewTicket(ticketId: unknown): Promise<RouterResult>
  approveTicket(ticketId: unknown): Promise<RouterResult>
  rejectTicket(ticketId: unknown): Promise<RouterResult>
  /** Re-check the events that could not start a Run when they arrived. */
  reevaluatePending(workspaceId: string): Promise<void>
  /** A stored event as the router reads it, keeping the Ticket's snapshot. */
  eventForReevaluation(record: WorkEvent, ticket: Ticket | null | undefined): RouterEvent
  /** A stored event normalized to the shape the router ingests. */
  normalizeStoredEvent(event: WorkEvent): RouterEvent
  /** Admit one polled event: persist it, update its Ticket, maybe schedule a Run. */
  ingest(binding: Binding, event: RouterEvent): Promise<HandleResult>
  /** Run one round through the tracked background path (failure is logged). */
  runInBackground(
    label: string,
    task: () => unknown,
    options?: { keepWhileStopping?: boolean },
  ): Promise<void>
  /** Wait for the rounds already running, bounded by the drain timeout. */
  drainBackgroundTasks(): Promise<void>

  // ---- release/tick.ts ------------------------------------------------
  /** End every queued or running version PR Run of a cancelled task. */
  cancelReleaseRuns(task: ReleaseTask): Promise<void>
  /** Start the Run that prepares one release task's version PR. */
  scheduleVersionRun(
    binding: Binding,
    task: ReleaseTask,
    options?: { repair?: boolean },
  ): Promise<Run | null>
  /** Advance every open release task, then re-arm the timer. */
  tickReleases(): Promise<void>
  /** Re-arm the release timer from the current release-task state. */
  scheduleReleaseTick(): void
  /** How long the next release tick should wait. */
  releaseTickDelay(): number

  // ---- core/recovery.ts -----------------------------------------------
  /** Startup recovery: interrupt Runs a dead process left running. */
  recoverInterrupted(): Promise<void>
  /** Resume the Runs a planned plugin stop interrupted. */
  resumeInterruptedByShutdown(): Promise<void>
  /** Reconcile one interrupted Run's platform side effects. */
  reconcileRunSideEffects(binding: Binding, run: Run): Promise<string>
  /** Retry the outbox receipts that failed to send. */
  retryOutbox(): Promise<void>
  /** Re-evaluate the worktrees a disposed Session may have released. */
  scheduleReclaim(): void

  // ---- core/bindings.ts -----------------------------------------------
  /** The first non-blank text among the candidates. */
  firstText(...values: unknown[]): string
  /** The policy a binding stores for one config row. */
  policyForRow(row: unknown): Binding['policy']
  /** Config rows to durable bindings, bots and policies. */
  syncBindings(): Promise<void>
  /** Stop one bot through its adapter, ignoring a missing adapter. */
  stopBot(bot: unknown): Promise<void>
  /** Forget one bot's conversation bindings (a removed or renamed bot). */
  forgetBotConversations(bot: unknown): Promise<void>

  // ---- core/lifecycle.ts ----------------------------------------------
  /** Start the service: recover, arm the timers, start the bots. */
  start(): Promise<void>
  /** Stop the service: cancel, drain, then close the domain (ADR 0037). */
  stop(): Promise<void>
  /** Apply a save that changed only volatile fields, without a reload. */
  applyRuntimeConfig(): Promise<void>
  /** Rewrite every binding's policy from the current config. */
  refreshBindingPolicies(): Promise<void>
  /** Recreate the config-driven timers from the current intervals. */
  schedulePollTimers(): { readinessPollMs: number, pollIntervalMs: number, releasePollMs: number }

  // ---- core/inbound/{queue,handle,session}.ts -------------------------
  /** Ordinary authorized messages get a receipt; synthetic ones and commands do not. */
  acknowledgedEligible(record: InboundRecord): boolean
  /** The turn currently running in one conversation (superseded by a newer message). */
  createActive(recordKey: string): NonNullable<ConversationQueue['active']>
  /** Accept one inbound message into its conversation's queue. */
  dispatchInbound(record: InboundRecord, options?: { fresh?: boolean }): Promise<void>
  /** Run one queued message now. */
  dispatchQueued(record: InboundRecord, key: string): Promise<void>
  /** Start the next message of one conversation, if any. */
  drainConversation(key: string): void
  /** Cancel the turn running in a conversation because a newer message arrived. */
  interruptActive(queue: ConversationQueue | null | undefined): Promise<void>
  /** Accept one IM message: authorize it, record it, then dispatch it. */
  handleInbound(message: unknown): Promise<void>
  /** Send the immediate receipt for an authorized message. */
  ackInbound(record: InboundRecord): Promise<void>
  /** Mark an inbound message dead: it is never retried. */
  markInboundDead(record: InboundRecord, reason: string): Promise<void>
  /** Mark an inbound message superseded by a newer one: never retried. */
  markInboundInterrupted(key: string, reason: string): Promise<void>
  /** Return a failed message to pending for a bounded retry. */
  failInbound(record: InboundRecord, reason: string): Promise<void>
  /** Send one reply into the conversation an inbound message came from. */
  sendReply(
    inboundKey: string,
    text: string,
    options?: { scope?: string },
  ): Promise<ReplyOutcome>
  /** Mark the message a reply answered as done. */
  markInboundReplied(inboundKey: string, record: InboundRecord): Promise<void>
  /** Answer one inbound message in its conversation's long-lived Session. */
  startInboundSession(
    record: InboundRecord,
    binding: Binding,
    active?: ConversationQueue['active'],
  ): Promise<InboundSessionStart | null>
  /** Re-deliver the pending inbound messages. */
  replayPendingInbound(): Promise<void>
  /** Recover the inbound messages a dead process left dispatched. */
  recoverOrphanedInbound(): Promise<void>
  /** Record which Session currently represents one IM conversation. */
  bindImConversation(record: InboundRecord, sessionId: string, title?: string | null): Promise<void>

  // ---- the assembly root's own verbs ----------------------------------
  /** Steer an Issue change into the Run already working on it. */
  steerIssueUpdate(args: { ticket: Ticket, event: RouterEvent, activeRun: Run }): Promise<boolean>
  /** Queue one Epic scheduling turn (the pump starts it). */
  scheduleEpicRun(args: { epic: EpicRecord, turn: EpicTurn }): Promise<ScheduledRun | null>
  /** Queue one sub Issue's Run (the pump starts it). */
  scheduleSubRun(args: { epic: EpicRecord, sub: EpicSubRecord }): Promise<ScheduledRun | null>
  /** One Epic scheduling pass over every enabled workspace. */
  tickEpics(): Promise<void>
  /** Resolve one token reference to its value. */
  resolveCredentialRef(ref: string | undefined): Promise<string | undefined>
  /** The authenticated login of one binding's project, used to filter our own echoes. */
  selfLoginFor(binding: Binding): Promise<string | null>
  /** One bot's stored credentials, read as the values they name. */
  loadCredentials(bot: unknown): Promise<ImCredentials>
  /** The binding of one workspace. */
  bindingOfWorkspace(workspaceId: string): Binding | undefined
  /** The plugin Session's entry, as the registry keeps it. */
  workspaceOfSession(sessionId: string): SessionWorkspace | null
}

/** The facts an Epic tool resolves from the calling Session. */
export interface EpicCallContext {
  entry: SessionWorkspace | null
  run: Run
  binding: Binding
  ticket: Ticket
}

/** The Session facts a tool resolves its caller from. */
export interface SessionWorkspace {
  binding?: Binding
  run?: Run
  inboundKey?: string
  agent?: { id: string } | undefined
}

/** What the host hands a tool when it runs one. */
export interface ToolExec {
  agent?: { id?: string, session?: { readEvents?(): Promise<unknown> } } & Record<string, unknown>
}

/** The untyped argument bag a tool's caller supplies. */
export type ToolArgs = Record<string, unknown>

// The types the verbs above are declared over, re-exported so a module that
// only needs this vocabulary imports one file.
export type {
  Binding, CallIntent, Grant, LedgerCall, OutboxItem, ReleaseTask, Run, Task, Ticket, WorkEvent, Worktree,
  ImConversation, InboundMessage, AuthCode,
  CommentReceipt, ForgeComment, ForgeReview, ForgeIssue, ForgeObject, MergeReceipt, PrFacts,
  HandleResult, ReplyOutcome, RouterEvent, RouterResult,
  EndedRun, EpicDecision, EpicMergeOutcome, EpicPlanOutcome, EpicRecord, EpicReviewOutcome,
  EpicSubRecord, EpicTurn, RunEndOutcome,
  PrCreation, PushOutcome,
  ReleaseReply, ReleaseTaskSummary, ServiceFlags, ServiceState, SessionLifecycle, SessionOutcome,
  WorkspaceRow,
}
