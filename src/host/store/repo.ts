// @ts-nocheck
import { ticketKey, eventKey } from './domain.ts'

// Thin typed access to the storage domain. The domain is the only durable
// state; nothing here keeps business truth in memory beyond the domain's own
// in-memory snapshot.
export function createRepo(domain) {
  const table = name => domain.table(name)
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
    allBindings() { return [...this.bindings.entries()].map(([, v]) => v) },

    /** One bot per (platform, botId). */
    botOf(botId) { return this.bots.get(botId) },
    botsOfWorkspace(workspaceId) {
      return [...this.bots.entries()].map(([, v]) => v).filter(b => b.workspaceId === workspaceId)
    },

    grantsOfWorkspace(workspaceId) {
      return [...this.grants.entries()].map(([, g]) => g).filter(g => g.workspaceId === workspaceId)
    },
    allGrants() { return [...this.grants.entries()].map(([, g]) => g) },
    authCodesOfWorkspace(workspaceId) {
      return [...this.authCodes.entries()].map(([, c]) => c).filter(c => c.workspaceId === workspaceId)
    },

    ticketOf(workspaceId, repository, objectType, number) {
      return this.tickets.get(ticketKey(workspaceId, repository, objectType, number))
    },
    ticketsOfWorkspace(workspaceId) {
      return [...this.tickets.entries()].map(([, v]) => v).filter(t => t.workspaceId === workspaceId)
    },
    ticketsOfState(workspaceId, state) {
      return this.ticketsOfWorkspace(workspaceId).filter(t => t.state === state)
    },

    runsOfTicket(ticketId) {
      return [...this.runs.entries()].map(([, v]) => v).filter(r => r.ticketId === ticketId)
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.runId.localeCompare(b.runId))
    },
    runsOfWorkspace(workspaceId) {
      return [...this.runs.entries()].map(([, v]) => v).filter(r => r.workspaceId === workspaceId)
    },
    /** Any Run on the ticket that still occupies it (queued or running). */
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
      return [...this.events.entries()].map(([, v]) => v).filter(e => e.workspaceId === workspaceId)
    },
    eventOf(workspaceId, providerEventId) { return this.events.get(eventKey(workspaceId, providerEventId)) },
    pendingEventsOf(workspaceId) {
      return [...this.events.entries()].map(([, v]) => v)
        .filter(e => e.workspaceId === workspaceId && e.status === 'pending')
        .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt))
    },

    worktreeOf(key) { return this.worktrees.get(key) },
    activeWorktreeOfBranch(workspaceId, branch) {
      return [...this.worktrees.entries()].map(([, v]) => v)
        .find(w => w.workspaceId === workspaceId && w.branch === branch && w.state !== 'reclaimed')
    },
    worktreesOfWorkspace(workspaceId) {
      return [...this.worktrees.entries()].map(([, v]) => v).filter(w => w.workspaceId === workspaceId)
    },
    snapshotsOfWorkspace(workspaceId) {
      return [...this.poll_snapshots.entries()].map(([, v]) => v).filter(s => s.workspaceId === workspaceId)
    },
    releaseTasksOfWorkspace(workspaceId) {
      return [...this.releaseTasks.entries()].map(([, v]) => v).filter(r => r.workspaceId === workspaceId)
    },
    releaseTasksOfRepository(repository) {
      return [...this.releaseTasks.entries()].map(([, v]) => v).filter(r => r.repository === repository)
    },
    releaseTaskOf(taskId) { return this.releaseTasks.get(taskId) },

    outboxOf(key) { return this.outbox.get(key) },
    pendingOutbox() {
      return [...this.outbox.entries()].map(([, v]) => v).filter(o => o.status === 'pending')
    },
    intentOf(callId) { return this.calls.get(callId) },
    inboundOf(platform, botId, key) { return this.inbound.get(`${platform}|${botId}|${key}`) },
    allInbound() {
      return [...this.inbound.entries()].map(([, v]) => v)
    },
    allManagedSessions() {
      return [...this.managedSessions.entries()].map(([, v]) => v)
    },
    pendingInbound() {
      return this.allInbound().filter(i => i.state === 'pending')
    },
    allImConversations() {
      return [...this.imConversations.entries()].map(([, v]) => v)
    },
    /** The conversation bindings owned by one bot. */
    imConversationsOfBot(workspaceId, platform, botId) {
      const prefix = `${workspaceId}|${platform}|${botId}|`
      return this.allImConversations().filter(item => String(item.conversationKey).startsWith(prefix))
    },
    allCalls() { return [...this.calls.entries()].map(([, v]) => v) },
    allTasks() { return [...this.tasks.entries()].map(([, v]) => v) },
    taskOf(taskId) { return this.tasks.get(taskId) },

    allEpics() { return [...this.epics.entries()].map(([, v]) => v) },
    epicsOfWorkspace(workspaceId) {
      return this.allEpics().filter(e => e.workspaceId === workspaceId)
    },
    /** The Epic whose Epic Issue is this ticket, or null. */
    epicOfTicket(workspaceId, ticketId) {
      return this.allEpics().find(e => e.workspaceId === workspaceId && e.ticketId === ticketId) ?? null
    },
    /** The Epic that owns a sub Issue ticket, or null. */
    epicOfSubTicket(workspaceId, ticketId) {
      return this.allEpics().find(e => e.workspaceId === workspaceId && e.subs.some(s => s.ticketId === ticketId)) ?? null
    },
  }
}
