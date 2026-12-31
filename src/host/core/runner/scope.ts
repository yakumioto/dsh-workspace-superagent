// The leaf helpers every `./runner/` module shares: the git reads, the worktree
// a Run owns, the Release task it belongs to and the Session identity a tool
// call resolves.
//
// Nothing here decides anything, so the modules above may all import it: being
// at the bottom of the import graph is what keeps `execute.ts`, `report.ts` and
// `intent.ts` free of import cycles.
import { withProxyRun } from '../../util/proxy.ts'
import type { CommandRunner } from '../../util/command.ts'
import type { WorktreeBinding } from '../worktrees.ts'
import type { CallIntent, LedgerCall, ReleaseTask, Run, Ticket } from '../records.ts'
import type { Repo } from '../../store/repo.ts'
import type { RunnerScope } from './types.ts'

/**
 * The CallIntent ledger as this module set reads it back: `receipt` and
 * `expectedExternal` named (`LedgerCall`), while a write keeps the stored
 * `CallIntent` and lets the schema hold the value. `router.ts` and
 * `processed.ts` declare the same view for the same reason.
 */
export interface LedgerStore {
  get(callId: string): LedgerCall | undefined
  put(callId: string, value: CallIntent): Promise<void>
}

export function ledgerOf(repo: Repo): LedgerStore {
  return repo.calls as unknown as LedgerStore
}

/** A command in one workspace: `withProxyRun` adds the configured proxy env. */
export function proxiedRun(
  scope: RunnerScope,
  binding: WorktreeBinding | null | undefined,
): CommandRunner {
  return withProxyRun(scope.run, binding?.policy?.proxy)
}

/**
 * The worktree this Run owns. A missing one is a lost scene (AT-16), never
 * permission to work in the user's own checkout.
 */
export function worktreePathFor(
  scope: RunnerScope,
  run: Pick<Run, 'workspaceId' | 'branch' | 'worktreeId'>,
): string {
  const tree = scope.repo.worktreeOf(run.worktreeId ?? `${run.workspaceId}|${run.branch}`)
  if (!tree || tree.state === 'reclaimed') {
    // Never fall back to the main project directory: a missing worktree is a
    // lost scene (AT-16), not permission to work in the user's checkout.
    throw new Error('worktree is missing or reclaimed; refusing to fall back to the workspace directory')
  }
  return tree.path
}

/** The Run worktree's HEAD, or undefined when it cannot be read. */
export async function headOf(
  scope: RunnerScope,
  binding: WorktreeBinding,
  run: Run,
): Promise<string | undefined> {
  try {
    const out = await proxiedRun(scope, binding)(['git', 'rev-parse', 'HEAD'], { cwd: worktreePathFor(scope, run) })
    return out.code === 0 ? out.stdout.trim() : undefined
  } catch { return undefined }
}

/** The remote branch head, or null when the branch has none. */
export async function remoteHead(
  scope: RunnerScope,
  binding: WorktreeBinding,
  branch: string,
): Promise<string | null> {
  const out = await proxiedRun(scope, binding)(['git', 'ls-remote', '--heads', 'origin', branch], { cwd: binding.workspacePath })
  if (out.code !== 0) return null
  const line = out.stdout.trim().split('\n')[0] ?? ''
  return line.split(/\s+/)[0] || null
}

/**
 * The Run a tool call belongs to. Identity is the calling Session, so a tool
 * invoked outside any Run is refused with that tool's own name.
 */
export function runIdOfSession(scope: RunnerScope, sessionId: string, toolName: string): string {
  const runId = scope.sessions.get(sessionId)?.run?.runId
  if (!runId) throw new Error(`${toolName}: no active Run owns this Session`)
  return runId
}

/**
 * The latest triage Run's Session for an Issue: triage and the approved work
 * Run share one Session ("one Issue, one Session"). Archived or missing
 * Sessions are not reused.
 */
export function latestTriageRun(repo: Repo, ticket: Ticket): Run | null {
  const runs = repo.runsOfTicket(ticket.ticketId)
    .filter(r => r.purpose === 'triage' && r.sessionId && r.endedAt)
    .sort((a, b) => String(b.endedAt).localeCompare(String(a.endedAt)))
  return runs[0] ?? null
}

/** The triage Session an Issue already has, or null. */
export function triageSessionId(repo: Repo, ticket: Ticket): string | null {
  return latestTriageRun(repo, ticket)?.sessionId ?? null
}

/** The Release task a release Run works on, or null. */
export function releaseTaskOf(
  repo: Repo,
  run: Pick<Run, 'purpose' | 'releaseTaskId'> | null | undefined,
): ReleaseTask | null {
  if (run?.purpose !== 'release' || !run.releaseTaskId) return null
  return repo.releaseTasks.get(run.releaseTaskId) ?? null
}

/** Refuse the action once a human cancelled the Release task it belongs to. */
export function assertReleaseTaskActive(
  repo: Repo,
  run: Pick<Run, 'purpose' | 'releaseTaskId'>,
  action: string,
): void {
  const release = releaseTaskOf(repo, run)
  if (release?.state === 'cancelled') throw new Error(`${action}: the release task was cancelled`)
}
