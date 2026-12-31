// The injected collaborators the host's I/O modules speak to.
//
// The domain modules of this plugin never reach the world directly: a storage
// handle, a ForgePort and the host context are all passed in, which is what
// lets `epic.ts` stay pure and what lets every orchestrator be unit-tested
// without git, a platform or a Session. These are the *consumer-side* shapes
// of those collaborators, written as the smallest structural description each
// module actually uses:
//
//  - the storage side is a `RepoPort` over the record vocabulary in
//    `records.ts`, so a store that gains a field only has to satisfy the same
//    structural shape;
//  - the platform side is `ForgePort`, spelled from the calls this plugin
//    makes (its adapters have richer surfaces than the plugin uses);
//  - the host side is `HostContext` plus the small service and Agent handles
//    the Session modules touch, described structurally instead of importing
//    DSH's internal types.
//
// Everything here is a type, so importing this module costs nothing at
// runtime.

import type {
  AuthCode, Binding, BotBinding, CallIntent, Epic, Grant, ImConversation, InboundMessage,
  ManagedSession, OutboxItem, PollSnapshot, PollState, ReleaseTask, Run, Task, Ticket, WorkEvent, Worktree,
} from './records.ts'

/** The subset of one storage table the domain modules read and write. */
export interface Table<T> {
  get(key: string): T | undefined
  put(key: string, value: T): Promise<void>
  delete(key: string): Promise<boolean>
  entries(): Iterable<[string, T]>
}

/**
 * The storage facade every I/O module is given. The real store exposes more
 * (per-workspace listings and one-record lookups), but only the members below
 * are part of this plugin's contract with it.
 */
export interface RepoPort {
  bindings: Table<Binding>
  bots: Table<BotBinding>
  grants: Table<Grant>
  authCodes: Table<AuthCode>
  tickets: Table<Ticket>
  runs: Table<Run>
  events: Table<WorkEvent>
  worktrees: Table<Worktree>
  outbox: Table<OutboxItem>
  calls: Table<CallIntent>
  inbound: Table<InboundMessage>
  imConversations: Table<ImConversation>
  managedSessions: Table<ManagedSession>
  poll_state: Table<PollState>
  poll_snapshots: Table<PollSnapshot>
  releaseTasks: Table<ReleaseTask>
  tasks: Table<Task>
  epics: Table<Epic>

  bindingOf(workspaceId: string): Binding | undefined
  allBindings(): Binding[]
  botOf(botId: string): BotBinding | undefined
  botsOfWorkspace(workspaceId: string): BotBinding[]
  grantsOfWorkspace(workspaceId: string): Grant[]
  allGrants(): Grant[]
  authCodesOfWorkspace(workspaceId: string): AuthCode[]

  ticketOf(workspaceId: string, repository: string, objectType: 'issue' | 'pr', number: string | number): Ticket | undefined
  ticketsOfWorkspace(workspaceId: string): Ticket[]
  ticketsOfState(workspaceId: string, state: string): Ticket[]

  runsOfTicket(ticketId: string): Run[]
  runsOfWorkspace(workspaceId: string): Run[]
  /** Any Run on the ticket that still occupies it (queued or running). */
  activeRunOfTicket(ticketId: string): Run | undefined
  activeRuns(workspaceId: string): Run[]
  queuedRuns(workspaceId: string): Run[]
  runOf(runId: string): Run | undefined

  eventsOfWorkspace(workspaceId: string): WorkEvent[]
  eventOf(workspaceId: string, providerEventId: string): WorkEvent | undefined
  pendingEventsOf(workspaceId: string): WorkEvent[]

  worktreeOf(key: string): Worktree | undefined
  activeWorktreeOfBranch(workspaceId: string, branch: string): Worktree | undefined
  worktreesOfWorkspace(workspaceId: string): Worktree[]

  snapshotsOfWorkspace(workspaceId: string): PollSnapshot[]

  releaseTasksOfWorkspace(workspaceId: string): ReleaseTask[]
  releaseTasksOfRepository(repository: string): ReleaseTask[]
  releaseTaskOf(taskId: string): ReleaseTask | undefined

  outboxOf(key: string): OutboxItem | undefined
  pendingOutbox(): OutboxItem[]
  intentOf(callId: string): CallIntent | undefined
  inboundOf(platform: string, botId: string, key: string): InboundMessage | undefined
  allInbound(): InboundMessage[]
  pendingInbound(): InboundMessage[]
  allImConversations(): ImConversation[]
  /** The conversation bindings owned by one bot. */
  imConversationsOfBot(workspaceId: string, platform: string, botId: string): ImConversation[]
  allManagedSessions(): ManagedSession[]

  allCalls(): CallIntent[]
  allTasks(): Task[]
  taskOf(taskId: string): Task | undefined

  allEpics(): Epic[]
  epicsOfWorkspace(workspaceId: string): Epic[]
  /** The Epic whose Epic Issue is this ticket, or null. */
  epicOfTicket(workspaceId: string, ticketId: string): Epic | null
  /** The Epic that owns a sub Issue ticket, or null. */
  epicOfSubTicket(workspaceId: string, ticketId: string): Epic | null
}

/** One Issue or PR as a ForgePort reports it (`snapshotOfIssue`/`prSnapshot`). */
export interface ForgeObject {
  objectType: 'issue' | 'pr'
  /**
   * Passed through from the platform payload, as `SnapshotFields` declares it:
   * a snapshot whose source carried no identifier leaves it absent rather than
   * inventing one. A caller that needs the number checks it is there.
   */
  number?: string | number
  title?: string
  body?: string
  state?: string
  url?: string
  labels?: string[]
  updatedAt?: string
  headSha?: string
  headRef?: string
  baseRef?: string
  branch?: string
  merged?: boolean
  ciState?: CiState
}

/**
 * Normalized CI outcome. Every adapter translates its own platform's fields
 * into these five values so the merge-ready decision is shared (see
 * `readiness.ts`).
 */
export type CiState = 'pass' | 'fail' | 'pending' | 'none' | 'unknown'

/**
 * The mergeability facts `viewPr` normalizes. A `null` mergeability means the
 * platform has not computed it yet, which is not a conflict.
 */
export interface PrFacts extends ForgeObject {
  draft?: boolean
  hasConflicts?: boolean | null
  behindBase?: boolean
  headRefOid?: string
  headRefName?: string
  baseRefOid?: string
  baseRefName?: string
}

/** One comment a poll observed. */
export interface ForgeComment {
  objectType: 'issue' | 'pr'
  number: string | number
  id?: string | number
  body?: string
  actor?: string
  createdAt?: string
}

/** One review a poll observed on a tracked PR. */
export interface ForgeReview {
  number: string | number
  id?: string | number
  state?: string
  body?: string
  actor?: string
  submittedAt?: string
  commitId?: string
}

/** One CI observation for a tracked PR's head commit. */
export interface ForgeCi {
  number: string | number
  headSha?: string
  state?: CiState
}

/** The batch a polling round reads from the platform. */
export interface ForgePollChanges {
  objects?: ForgeObject[]
  comments?: ForgeComment[]
  prs?: ForgeObject[]
  reviews?: ForgeReview[]
  ci?: ForgeCi[]
}

/** What one poll of the open objects returns. */
export interface ForgeOpenObjects {
  objects?: ForgeObject[]
  prs?: ForgeObject[]
}

/**
 * What every adapter's `mergePr` answers: whether the platform merged the pull
 * request, the merge commit when the platform reports one (Gitee does not, so
 * the caller looks it up on the base branch), and the platform's refusal text.
 */
export interface MergeReceipt {
  merged?: boolean
  sha?: string
  message?: string
}

/** What every adapter's `comment` answers: the posted comment's id and URL. */
export interface CommentReceipt {
  id?: string | number
  url?: string
}

/**
 * The platform seam. Only the methods this plugin calls are named here; each
 * adapter additionally implements release support, which the release module
 * asks for directly.
 */
export interface ForgePort {
  pollOpenObjects(repository: string): Promise<ForgeOpenObjects>
  pollChanges(repository: string, options: { since: string, tracked?: unknown }): Promise<ForgePollChanges>
  viewPr(repository: string, number: string | number): Promise<PrFacts | null>
  findPrForBranch(repository: string, branch: string): Promise<PrFacts[]>
  createIssue(repository: string, input: { title: string, body: string, labels?: string[] }): Promise<{ number: string | number, url?: string }>
  comment(repository: string, number: string | number, body: string, options?: { objectType?: 'issue' | 'pr' }): Promise<CommentReceipt>
  addLabel(repository: string, number: string | number, label: string): Promise<unknown>
  mergePr(repository: string, number: string | number, options?: { method?: 'merge' | 'squash' | 'rebase' }): Promise<MergeReceipt>
}

/** Resolve the ForgePort for one workspace's binding. */
export type ForgeResolver = (binding: Binding) => ForgePort

/** A registry of the plugin's own temporary Sessions (see `session-registry.ts`). */
export interface SessionEntry {
  run?: Run
  inboundKey?: string
  [key: string]: unknown
}

/** The Session registry as the modules that read it see it. */
export interface SessionRegistryPort {
  get(sessionId: string): SessionEntry | null
  values(): SessionEntry[]
}

/**
 * A live Agent the host holds for one Session. Only these members are used:
 * identity, the persisted session id, its run status, and the four delivery
 * verbs. `cancel` takes the plugin's own cause object, which the host only
 * observes as a legal `AgentCancelCause`.
 */
export interface AgentHandle {
  id: string
  session?: string
  status?: string
  followup(message: MessageLike): void
  steer(message: MessageLike): void
  cancel(cause: CancelCause): void
}

/** A message in the shape the host's delivery verbs accept. */
export interface MessageLike {
  id: string
  role: 'user'
  content: { type: 'text', text: string }[]
  source: MessageSource
}

/** Where a delivered message came from. */
export interface MessageSource {
  kind: string
  [field: string]: unknown
}

/** A legal host cancel cause (see `cancel-cause.ts`). */
export interface CancelCause {
  kind: 'user' | 'parent' | 'hook' | 'disposed'
  [field: string]: unknown
}

/** A disposable plugin-owned Session handle. */
export interface OwnedSessionHandle {
  agent: AgentHandle
  dispose(): Promise<void>
}

/** The title service: read the current title and set one. */
export interface SessionTitleService {
  get?(sessionId: string): { title?: string, source?: { kind?: string } } | undefined
  rename?(sessionId: string, title: string): void
}

/** A Workspace as the Session modules use it: membership and archiving. */
export interface WorkspaceRef {
  attachSession?(sessionId: string): Promise<void> | void
  detachSession?(sessionId: string): Promise<void> | void
}

/** The workspace registry, read through `HostContext.get('workspaceRegistry')`. */
export interface WorkspaceRegistryPort {
  get?(workspaceId: string): WorkspaceRef | undefined
  archivedSessionIds?: Iterable<string>
  archiveSession?(sessionId: string): Promise<void> | void
}

/** The Agent registry: live Agents keyed by Session id, and descendant reads. */
export interface AgentRegistryPort {
  get?(sessionId: string): AgentHandle | undefined
  list?(): AgentHandle[]
}

/** The plugin's Agent factory: create or resume one Session, optionally set up. */
export interface AgentServicePort {
  create(options: CreateSessionOptions): Promise<OwnedSessionHandle>
  resume(options: CreateSessionOptions & { resumeSessionId: string }): Promise<OwnedSessionHandle>
}

/** Options one create/resume call carries. */
export interface CreateSessionOptions {
  sessionId?: string
  meta?: { cwd?: string, agentPreset?: string }
  agentOptions?: { provider: string, model: string, reasoningEffort?: string }
  setup?: (agentCtx: HostContext, agent: AgentHandle) => Promise<void> | void
}

/** The agent-preset service: mount one preset onto a Session's context. */
export interface AgentPresetService {
  mount?(agentCtx: HostContext, preset: string): Promise<void> | void
}

/** The working-directory service: set the cwd of a live Session. */
export interface WorkingDirectoryService {
  set(agent: AgentHandle, path: string): Promise<void> | void
}

/** The subagent service: list a Session's descendants. */
export interface SubagentService {
  listDescendants?(sessionId: string): Promise<{ id: string, kind?: string, activity?: string }[]>
}

/** The host's subprocess seam; `command.ts` falls back to node:child_process. */
export interface SubprocessPort {
  spawn?(options: SpawnOptions): { done: Promise<{ exitCode?: number | null }>, collected: { stdout?: ReadLike, stderr?: ReadLike } }
}

/** One spawn request. */
export interface SpawnOptions {
  argv: string[]
  cwd?: string
  stdio?: unknown
  graceMs?: number
  signal?: AbortSignal
  env?: Record<string, string>
}

/** A bounded output buffer the subprocess seam exposes. */
export interface ReadLike {
  readFrom(offset: number): { text?: string } | undefined
}

/** A Session as the host's event bus identifies it. */
export interface SessionRef {
  id?: string
}

/** One entry of a Session's event log, as the host emits it. */
export interface SessionEvent {
  type?: string
  time?: number
  data?: { reason?: { kind?: string }, [field: string]: unknown }
}

/** An `agent/error` payload, which names the Agent that failed. */
export interface AgentErrorPayload {
  agent?: SessionRef
  error?: unknown
  [field: string]: unknown
}

/**
 * The host events this plugin listens to, with the arguments each carries.
 * Declaring the map keeps a listener's parameters typed without importing the
 * host's own event declarations.
 */
export interface HostEventMap {
  'session/event': [session: SessionRef, event: SessionEvent]
  'session/disposed': [session: SessionRef]
  'agent/error': [payload: AgentErrorPayload]
}

/**
 * The host context. A Cordis `Context` satisfies this structurally; the
 * optional method shapes let a unit test pass a plain stub.
 */
export interface HostContext {
  get?(service: string): unknown
  on?<K extends keyof HostEventMap>(
    event: K,
    listener: (...args: HostEventMap[K]) => void,
  ): (() => void) | void
  effect?(setup: () => (() => void) | Promise<() => void>, label?: string): unknown
}
