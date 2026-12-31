// The outward surface of one assembled service: the status snapshot an operator
// reads, the tool entries one Session is granted, and the snapshot the programmatic
// surface reports.
//
// `createService` stays the only assembly root; these are the pieces it hands out
// that have no collaborators of their own beyond the store and the adapters, so
// they live here instead of growing the root past what it takes to read it.
import type { Repo } from '../store/repo.ts'
import type { SessionRegistry } from './session-registry.ts'
import type { AssemblyApi } from './assembly.ts'
import type { ImAdapter } from '../im/types.ts'

/**
 * The status snapshot the configuration page and the operator tests read: the
 * counts and rows that describe what this process is doing right now.
 */
export interface ServiceStatus {
  bindings: number
  tasks: {
    taskId: string
    workspaceId: string
    repository: string
    sourceWorkspaceId: string
    conversationKey: string
    runId?: string
    resultDeliveredAt: string | null
  }[]
  bots: { botId: string, workspaceId: string, platform: string, status: string }[]
  activeRuns: number
  queuedRuns: number
  activeSessions: number
  inbound: Record<string, number>
  worktrees: { worktreeId: string, state: string, path: string, branch: string }[]
}

/** The inbound states the snapshot counts, in the order it reports them. */
const INBOUND_STATES = ['pending', 'dispatched', 'interrupted', 'dead'] as const

/** Build the status snapshot: what this process currently holds and runs. */
export function serviceStatus(
  repo: Repo,
  adapters: ReadonlyMap<string, ImAdapter | undefined>,
  sessions: SessionRegistry,
): ServiceStatus {
  return {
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
    inbound: Object.fromEntries(INBOUND_STATES.map(inboundState =>
      [inboundState, repo.allInbound().filter(i => i.state === inboundState).length])),
    worktrees: repo.allBindings().flatMap(b => repo.worktreesOfWorkspace(b.workspaceId).map(w => ({
      worktreeId: w.worktreeId, state: w.state, path: w.path, branch: w.branch,
    }))),
  }
}

/**
 * The tool entries the plugin registers, handed to `registerTools`. Each one is
 * the same function the assembly filled into `api`, so a tool call and an
 * internal call take the identical path.
 */
export interface ServiceToolSurface {
  reply: AssemblyApi['toolReply']
  searchIssues: AssemblyApi['toolSearchIssues']
  createIssue: AssemblyApi['toolCreateIssue']
  updateIssue: AssemblyApi['toolUpdateIssue']
  getTicket: AssemblyApi['toolGetTicket']
  report: AssemblyApi['toolReport']
  push: AssemblyApi['toolPush']
  createPr: AssemblyApi['toolCreatePr']
  comment: AssemblyApi['toolComment']
  startTask: AssemblyApi['toolStartTask']
  cancelTask: AssemblyApi['toolCancelTask']
  release: AssemblyApi['toolRelease']
  epicPlan: AssemblyApi['toolEpicPlan']
  epicReview: AssemblyApi['toolEpicReview']
  epicMerge: AssemblyApi['toolEpicMerge']
  epicSub: AssemblyApi['toolEpicSub']
}

/** The tool surface, read off the assembled modules. */
export function serviceTools(api: AssemblyApi): ServiceToolSurface {
  return {
    reply: api.toolReply, searchIssues: api.toolSearchIssues, createIssue: api.toolCreateIssue, updateIssue: api.toolUpdateIssue,
    getTicket: api.toolGetTicket, report: api.toolReport, push: api.toolPush, createPr: api.toolCreatePr, comment: api.toolComment,
    startTask: api.toolStartTask, cancelTask: api.toolCancelTask, release: api.toolRelease,
    epicPlan: api.toolEpicPlan, epicReview: api.toolEpicReview, epicMerge: api.toolEpicMerge, epicSub: api.toolEpicSub,
  }
}
