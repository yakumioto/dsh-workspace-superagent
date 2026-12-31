import { ticketKey, eventKey } from './domain.ts'
import type {
  AuthCode,
  BotBinding,
  CallIntent,
  Epic,
  Event,
  Grant,
  ImConversation,
  Inbound,
  ManagedSession,
  ObjectType,
  OutboxItem,
  PlatformNumber,
  PollSnapshot,
  PollState,
  ReleaseTask,
  Run,
  StorageRecords,
  TableName,
  Task,
  Ticket,
  Worktree,
  WorkspaceBinding,
} from './domain.ts'

/**
 * The storage-domain table this accessor reads. Structurally equal to the
 * `KvTable` the host's domain hands out; declared here because the plugin does
 * not depend on the host's storage package at type level.
 */
export interface StorageTable<K extends string, V> {
  get(key: K): V | undefined
  entries(): IterableIterator<[K, V]>
  keys(): IterableIterator<K>
  readonly size: number
  put(key: K, value: V): Promise<void>
  delete(key: K): Promise<boolean>
}

/** The open storage domain this accessor reads tables from. */
export interface StorageDomain {
  readonly name: string
  table<N extends TableName>(name: N): StorageTable<string, StorageRecords[N]>
}

/** Typed access to every table of the domain, plus the lookups the service uses. */
export interface Repo {
  domain: StorageDomain
  bindings: StorageTable<string, WorkspaceBinding>
  bots: StorageTable<string, BotBinding>
  grants: StorageTable<string, Grant>
  authCodes: StorageTable<string, AuthCode>
  tickets: StorageTable<string, Ticket>
  runs: StorageTable<string, Run>
  events: StorageTable<string, Event>
  worktrees: StorageTable<string, Worktree>
  outbox: StorageTable<string, OutboxItem>
  calls: StorageTable<string, CallIntent>
  inbound: StorageTable<string, Inbound>
  imConversations: StorageTable<string, ImConversation>
  managedSessions: StorageTable<string, ManagedSession>
  poll_state: StorageTable<string, PollState>
  poll_snapshots: StorageTable<string, PollSnapshot>
  releaseTasks: StorageTable<string, ReleaseTask>
  tasks: StorageTable<string, Task>
  epics: StorageTable<string, Epic>

  bindingOf(workspaceId: string): WorkspaceBinding | undefined
  allBindings(): WorkspaceBinding[]

  /** One bot per (platform, botId). */
  botOf(botId: string): BotBinding | undefined
  botsOfWorkspace(workspaceId: string): BotBinding[]

  grantsOfWorkspace(workspaceId: string): Grant[]
  allGrants(): Grant[]
  authCodesOfWorkspace(workspaceId: string): AuthCode[]

  ticketOf(workspaceId: string, repository: string, objectType: ObjectType, number: PlatformNumber): Ticket | undefined
  ticketsOfWorkspace(workspaceId: string): Ticket[]
  ticketsOfState(workspaceId: string, state: Ticket['state']): Ticket[]

  runsOfTicket(ticketId: string): Run[]
  runsOfWorkspace(workspaceId: string): Run[]
  /** Any Run on the ticket that still occupies it (queued or running). */
  activeRunOfTicket(ticketId: string): Run | undefined
  activeRuns(workspaceId: string): Run[]
  queuedRuns(workspaceId: string): Run[]
  runOf(runId: string): Run | undefined

  eventsOfWorkspace(workspaceId: string): Event[]
  eventOf(workspaceId: string, providerEventId: string): Event | undefined
  pendingEventsOf(workspaceId: string): Event[]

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
  inboundOf(platform: string, botId: string, key: string): Inbound | undefined
  allInbound(): Inbound[]
  allManagedSessions(): ManagedSession[]
  pendingInbound(): Inbound[]
  allImConversations(): ImConversation[]
  /** The conversation bindings owned by one bot. */
  imConversationsOfBot(workspaceId: string, platform: string, botId: string): ImConversation[]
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

/** Every record of one table, in the table's own key order. */
function valuesOf<V>(table: StorageTable<string, V>): V[] {
  return [...table.entries()].map(([, value]) => value)
}

// Thin typed access to the storage domain. The domain is the only durable
// state; nothing here keeps business truth in memory beyond the domain's own
// in-memory snapshot.
export function createRepo(domain: StorageDomain): Repo {
  const table = <N extends TableName>(name: N): StorageTable<string, StorageRecords[N]> => domain.table(name)
  return {
    domain,
    bindings: table('bindings'),
    bots: table('bots'),
    grants: table('grants'),
    authCodes: table('auth_codes'),
    tickets: table('tickets'),
    runs: table('runs'),
    events: table('events'),
    worktrees: table('worktrees'),
    outbox: table('outbox'),
    calls: table('calls'),
    inbound: table('inbound'),
    imConversations: table('im_conversations'),
    managedSessions: table('managed_sessions'),
    poll_state: table('poll_state'),
    poll_snapshots: table('poll_snapshots'),
    releaseTasks: table('release_tasks'),
    tasks: table('tasks'),
    epics: table('epics'),

    bindingOf(workspaceId) { return this.bindings.get(workspaceId) },
    allBindings() { return valuesOf(this.bindings) },

    botOf(botId) { return this.bots.get(botId) },
    botsOfWorkspace(workspaceId) {
      return valuesOf(this.bots).filter(b => b.workspaceId === workspaceId)
    },

    grantsOfWorkspace(workspaceId) {
      return valuesOf(this.grants).filter(g => g.workspaceId === workspaceId)
    },
    allGrants() { return valuesOf(this.grants) },
    authCodesOfWorkspace(workspaceId) {
      return valuesOf(this.authCodes).filter(c => c.workspaceId === workspaceId)
    },

    ticketOf(workspaceId, repository, objectType, number) {
      return this.tickets.get(ticketKey(workspaceId, repository, objectType, number))
    },
    ticketsOfWorkspace(workspaceId) {
      return valuesOf(this.tickets).filter(t => t.workspaceId === workspaceId)
    },
    ticketsOfState(workspaceId, state) {
      return this.ticketsOfWorkspace(workspaceId).filter(t => t.state === state)
    },

    runsOfTicket(ticketId) {
      return valuesOf(this.runs).filter(r => r.ticketId === ticketId)
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.runId.localeCompare(b.runId))
    },
    runsOfWorkspace(workspaceId) {
      return valuesOf(this.runs).filter(r => r.workspaceId === workspaceId)
    },
    activeRunOfTicket(ticketId) {
      return this.runsOfTicket(ticketId).find(r => r.status === 'running' || r.status === 'queued')
    },
    activeRuns(workspaceId) {
      return this.runsOfWorkspace(workspaceId).filter(r => r.status === 'running')
    },
    queuedRuns(workspaceId) {
      return this.runsOfWorkspace(workspaceId).filter(r => r.status === 'queued')
    },
    runOf(runId) { return this.runs.get(runId) },

    eventsOfWorkspace(workspaceId) {
      return valuesOf(this.events).filter(e => e.workspaceId === workspaceId)
    },
    eventOf(workspaceId, providerEventId) { return this.events.get(eventKey(workspaceId, providerEventId)) },
    pendingEventsOf(workspaceId) {
      return valuesOf(this.events)
        .filter(e => e.workspaceId === workspaceId && e.status === 'pending')
        .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt))
    },

    worktreeOf(key) { return this.worktrees.get(key) },
    activeWorktreeOfBranch(workspaceId, branch) {
      return valuesOf(this.worktrees)
        .find(w => w.workspaceId === workspaceId && w.branch === branch && w.state !== 'reclaimed')
    },
    worktreesOfWorkspace(workspaceId) {
      return valuesOf(this.worktrees).filter(w => w.workspaceId === workspaceId)
    },
    snapshotsOfWorkspace(workspaceId) {
      return valuesOf(this.poll_snapshots).filter(s => s.workspaceId === workspaceId)
    },
    releaseTasksOfWorkspace(workspaceId) {
      return valuesOf(this.releaseTasks).filter(r => r.workspaceId === workspaceId)
    },
    releaseTasksOfRepository(repository) {
      return valuesOf(this.releaseTasks).filter(r => r.repository === repository)
    },
    releaseTaskOf(taskId) { return this.releaseTasks.get(taskId) },

    outboxOf(key) { return this.outbox.get(key) },
    pendingOutbox() {
      return valuesOf(this.outbox).filter(o => o.status === 'pending')
    },
    intentOf(callId) { return this.calls.get(callId) },
    inboundOf(platform, botId, key) { return this.inbound.get(`${platform}|${botId}|${key}`) },
    allInbound() {
      return valuesOf(this.inbound)
    },
    allManagedSessions() {
      return valuesOf(this.managedSessions)
    },
    pendingInbound() {
      return this.allInbound().filter(i => i.state === 'pending')
    },
    allImConversations() {
      return valuesOf(this.imConversations)
    },
    imConversationsOfBot(workspaceId, platform, botId) {
      const prefix = `${workspaceId}|${platform}|${botId}|`
      return this.allImConversations().filter(item => String(item.conversationKey).startsWith(prefix))
    },
    allCalls() { return valuesOf(this.calls) },
    allTasks() { return valuesOf(this.tasks) },
    taskOf(taskId) { return this.tasks.get(taskId) },

    allEpics() { return valuesOf(this.epics) },
    epicsOfWorkspace(workspaceId) {
      return this.allEpics().filter(e => e.workspaceId === workspaceId)
    },
    epicOfTicket(workspaceId, ticketId) {
      return this.allEpics().find(e => e.workspaceId === workspaceId && e.ticketId === ticketId) ?? null
    },
    epicOfSubTicket(workspaceId, ticketId) {
      return this.allEpics().find(e => e.workspaceId === workspaceId && e.subs.some(s => s.ticketId === ticketId)) ?? null
    },
  }
}
