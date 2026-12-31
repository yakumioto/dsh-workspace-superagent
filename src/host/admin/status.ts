// The panel's read-only status view.
//
// `status()` answers what the control panel renders between saves: the Epics
// in flight, one row per workspace binding, the tickets waiting for an external
// event or an operator decision, and the counters the service reports. Nothing
// here mutates anything.
//
// The binding lookups are read directly — a service always has them — while the
// newer Ticket and Epic accessors are probed first, because a stored record set
// written by an older plugin may predate them. A failure anywhere in the view
// is reported as a not-ready snapshot instead of escaping to the caller.
import { hostBaseUrl, normalizeHost } from '../util/host.ts'
import type { PlatformNumber } from '../util/number-id.ts'
import type { Binding, Epic, Ticket } from '../core/records.ts'
import { errorMessage } from './errors.ts'
import type { AdminBotStatus, AdminRepoPort, AdminServicePort, AdminServiceStatus } from './ports.ts'

/** The coordinates an Issue link is built from; a binding's project. */
export interface IssueProject {
  forge?: string
  host?: string
  repository?: string
}

/** One `waiting_external`/`needs_human` ticket the operator can requeue. */
export interface AdminWaitingTicket {
  ticketId: string
  workspaceId: string
  state: Ticket['state']
  objectType: Ticket['objectType']
  number: PlatformNumber
  repository: string
  title: string
  waitReason: string
}

/** The triage conclusion an external Issue carries when it awaits approval. */
export interface AdminApprovalTriage {
  verdict: string
  summary: string
  at: string
  commentUrl: string
}

/** One external Issue a maintainer still has to approve or reject. */
export interface AdminApprovalTicket {
  ticketId: string
  workspaceId: string
  state: Ticket['state']
  objectType: Ticket['objectType']
  number: PlatformNumber
  repository: string
  title: string
  author: string
  url: string
  triage: AdminApprovalTriage
}

/** One sub Issue of an Epic, as the panel's Epic table shows it. */
export interface AdminEpicSubRow {
  key: string
  title: string
  state: string
  dependsOn: string[]
  attempts: number
  number: number | null
  prNumber: number | null
  prUrl: string
}

/** One Epic row: the stored plan plus the facts the panel fills in. */
export interface AdminEpicRow {
  epicId: string
  workspaceId: string
  ticketId: string
  number: number
  repository: string
  title: string
  state: string
  branch: string
  baseBranch: string
  prNumber: number | null
  prUrl: string
  url: string
  subs: AdminEpicSubRow[]
}

/** One workspace binding row. */
export interface AdminBindingRow {
  workspaceId: string
  enabled: boolean
  workspacePath: string
  repository: string
  forge: string
  host: string
  activeRuns: number
  queuedRuns: number
  grants: unknown[]
}

/** The panel's status answer; `ready` is false before the service starts and after it throws. */
export interface AdminStatusView {
  ready: boolean
  error?: string
  epics?: AdminEpicRow[]
  bindings?: AdminBindingRow[]
  bots?: AdminBotStatus[]
  activeRuns?: number
  queuedRuns?: number
  activeSessions?: number
  inbound?: Record<string, number>
  waitingTickets?: AdminWaitingTicket[]
  awaitingApproval?: AdminApprovalTicket[]
}

/** The Issue number and repository a link is built from. */
interface LinkableTicket {
  number: PlatformNumber
  repository?: string
}

/** The human-facing Issue URL for the approval panel; empty when unknown. */
export function issueUrl(project: IssueProject | undefined, ticket: LinkableTicket): string {
  const normalized = normalizeHost(String(project?.host ?? '').trim())
  const repository = String(project?.repository ?? ticket.repository ?? '').trim()
  if (!normalized || !repository) return ''
  const base = `${hostBaseUrl(normalized)}/${repository}`
  return project?.forge === 'gitlab' ? `${base}/-/issues/${ticket.number}` : `${base}/issues/${ticket.number}`
}

/**
 * The Epic rows the panel renders: the stored plan plus the facts it does not
 * carry (the Epic Issue title and its link). A settled Epic sorts last so the
 * ones still moving stay on top; nothing here throws on a missing Epic table,
 * a missing binding or a Ticket that predates the plan.
 */
export function epicRows(repo: AdminRepoPort): AdminEpicRow[] {
  // Every call below goes through `repo`: the storage repo's lookups are
  // methods that read the tables off `this`, so detaching one into a local
  // before calling it would lose the receiver.
  if (typeof repo.allEpics !== 'function') return []
  const bindings: readonly Binding[] = typeof repo.allBindings === 'function' ? repo.allBindings() : []
  const bindingsById = new Map<string, Binding>(bindings.map(binding => [binding.workspaceId, binding]))
  // A settled Epic keeps no work in flight, so it sorts below the live ones;
  // sort is stable, so each group keeps the repo's own order.
  const settled = (epic: Epic): boolean => epic.state === 'done' || epic.state === 'cancelled'
  return [...repo.allEpics()]
    .sort((a, b) => Number(settled(a)) - Number(settled(b)))
    .map((epic) => {
      const ticket = typeof repo.tickets?.get === 'function' ? repo.tickets.get(epic.ticketId) : undefined
      return {
        epicId: epic.epicId,
        workspaceId: epic.workspaceId,
        ticketId: epic.ticketId,
        number: epic.number,
        repository: epic.repository,
        title: ticket?.title ?? '',
        state: epic.state,
        branch: epic.branch,
        baseBranch: epic.baseBranch,
        prNumber: epic.prNumber ?? null,
        prUrl: epic.prUrl ?? '',
        url: ticket ? issueUrl(bindingsById.get(epic.workspaceId)?.project, ticket) : '',
        subs: (Array.isArray(epic.subs) ? epic.subs : []).map(sub => ({
          key: sub.key,
          title: sub.title ?? '',
          state: sub.state,
          dependsOn: Array.isArray(sub.dependsOn) ? [...sub.dependsOn] : [],
          attempts: sub.attempts ?? 0,
          number: sub.number ?? null,
          prNumber: sub.prNumber ?? null,
          prUrl: sub.prUrl ?? '',
        })),
      }
    })
}

/** The panel's whole status answer: the service snapshot or why there is none. */
export function adminStatus(service: AdminServicePort | undefined): AdminStatusView {
  if (!service) return { ready: false }
  try {
    const summary: AdminServiceStatus = service.status()
    const repo = service.repo
    const bindings = repo.allBindings()
    // waiting_external waits for an external event; needs_human waits for an
    // operator decision (a failed or interrupted Run, an unknown outcome).
    // Both are listed so the operator can requeue them after checking the
    // side effects on the platform.
    const requeueableStates: readonly Ticket['state'][] = ['waiting_external', 'needs_human']
    // The lookups are called through `repo`, never through a detached local:
    // they are methods that read the storage tables off `this`.
    const waitingTickets: AdminWaitingTicket[] = (typeof repo.ticketsOfState === 'function'
      ? bindings.flatMap(binding => requeueableStates.flatMap(state =>
        repo.ticketsOfState?.(binding.workspaceId, state) ?? []))
      : [])
      .filter(ticket => ticket.objectType === 'issue' || ticket.source?.kind === 'run')
      .map(ticket => ({
        ticketId: ticket.ticketId,
        workspaceId: ticket.workspaceId,
        state: ticket.state,
        objectType: ticket.objectType,
        number: ticket.number,
        repository: ticket.repository,
        title: ticket.title ?? '',
        waitReason: ticket.waitReason ?? '',
      }))
    // External Issues a maintainer still has to approve: the triage
    // conclusion is already on the Issue, the work Run waits for the
    // operator's decision in the panel.
    const bindingsById = new Map<string, Binding>(bindings.map(binding => [binding.workspaceId, binding] as const))
    const awaitingApproval: AdminApprovalTicket[] = (typeof repo.ticketsOfState === 'function'
      ? bindings.flatMap(binding => repo.ticketsOfState?.(binding.workspaceId, 'awaiting_approval') ?? [])
      : [])
      .filter(ticket => ticket.objectType === 'issue')
      .map((ticket) => {
        const binding = bindingsById.get(ticket.workspaceId)
        return {
          ticketId: ticket.ticketId,
          workspaceId: ticket.workspaceId,
          state: ticket.state,
          objectType: ticket.objectType,
          number: ticket.number,
          repository: ticket.repository,
          title: ticket.title ?? '',
          author: ticket.source?.actor ?? '',
          url: issueUrl(binding?.project, ticket),
          triage: {
            verdict: ticket.triage?.verdict ?? '',
            summary: ticket.triage?.summary ?? (ticket.waitReason ?? ''),
            at: ticket.triage?.at ?? '',
            commentUrl: ticket.triage?.url ?? '',
          },
        }
      })
    return {
      ready: true,
      epics: epicRows(repo),
      bindings: bindings.map(binding => ({
        workspaceId: binding.workspaceId,
        enabled: binding.enabled !== false,
        workspacePath: binding.workspacePath,
        repository: binding.project?.repository ?? '',
        forge: binding.project?.forge ?? 'github',
        host: binding.project?.host ?? '',
        activeRuns: repo.activeRuns(binding.workspaceId).length,
        queuedRuns: repo.queuedRuns(binding.workspaceId).length,
        grants: typeof service.grantsOf === 'function' ? service.grantsOf(binding.workspaceId) : [],
      })),
      bots: summary.bots ?? [],
      activeRuns: summary.activeRuns ?? 0,
      queuedRuns: summary.queuedRuns ?? 0,
      activeSessions: summary.activeSessions ?? 0,
      inbound: summary.inbound ?? { pending: 0, dispatched: 0, interrupted: 0, dead: 0 },
      waitingTickets,
      awaitingApproval,
    }
  } catch (error) {
    return { ready: false, error: errorMessage(error) }
  }
}
