// The collaborators and the in-memory state of one Run pump.
//
// `createRunner` owns exactly one of each: the collaborators arrive from the
// service, and the four pieces of closure state (`shuttingDown`, `reports`,
// `reportRefusals` and `toolCalls`) stay inside that one call, carried to every
// module of `./runner/` as a `RunnerScope`. Nothing here is a module-level
// singleton, so the service and a unit test in the same process each keep their
// own state.
//
// Types only (plus the state factory): importing this module costs nothing at
// runtime.
import type { Run, RunReport, Ticket } from '../records.ts'
import type { HostContext } from '../ports.ts'
import type { ForgePort } from '../../forge/index.ts'
import type { Repo } from '../../store/repo.ts'
import type { WorktreeBinding, WorktreeManager } from '../worktrees.ts'
import type { SessionHost } from '../session-host.ts'
import type { SessionRegistry } from '../session-registry.ts'
import type { CommandRunner } from '../../util/command.ts'
import type { Prompts } from '../worker-prompt.ts'
import type { PlatformNumber } from '../../util/number-id.ts'
import type { SessionLifecycle, StartSessionOptions, TurnEndEvent } from '../session-lifecycle.ts'

/** A log sink; `createRunner` defaults it to silence. */
export type LogFn = (message: string) => void

/** The service's Run-end hook: the router owns the Ticket state a Run end moves. */
export type RunFinisher = (runId: string, outcome: Partial<Run>) => Promise<void> | void

/**
 * The one launcher verb a Run uses. `createSessionLauncher` hands back
 * `{ start }`, which satisfies this, and so does the service's launcher after a
 * test wrapper replaces its `start`.
 */
export interface SessionLauncher {
  start(options: StartSessionOptions): SessionLifecycle
}

/** One Run's live turn accounting, read when the Run ends. */
export interface RunCounter {
  calls: number
  turnEnd: TurnEndEvent | null
  errors: string[]
}

/**
 * The base-branch facts a Run's worktree cut returned, as the Run row keeps
 * them beside its `baseCommit`: the fetch outcome, the commit it resolved and
 * how the workspace HEAD related to it. The prompt header reads the first five
 * fields; `relation` is stored for the panel. The storage schema names no such
 * field, so this is the pump's own view of the row it wrote, the same kind of
 * view `worktrees.ts` keeps on a worktree row.
 */
export interface RunBaseSync {
  ok?: boolean
  baseBranch?: string
  commit?: string | null
  fetchedAt?: string
  error?: string
  relation?: { ahead: number, behind: number }
}

/**
 * A Run row as this module set writes it, beside the stored `Run`: a worktree
 * cut that resolved no commit records `baseCommit: null` rather than leaving the
 * field absent, and the cut's fetch outcome travels with the row as `baseSync`.
 * The storage schema names neither, so the row is shaped here and narrowed to
 * `Run` at the write, the way `router.ts` writes the fields a Run outcome
 * carries.
 */
export type RunnerRunRow = Omit<Run, 'baseCommit' | 'reviewedHead'> & {
  baseCommit?: string | null
  reviewedHead?: string | null
  baseSync?: RunBaseSync | null
}

/**
 * The `commentId`/`url` pair a comment CallIntent keeps as its receipt, as the
 * conclusion posters read it back: the ledger stores the receipt opaque, and a
 * tool that posted no id records null rather than leaving the field out.
 */
export interface CommentReceipt {
  commentId?: string | number | null
  url?: string | null
}

/**
 * The PR a tool or the plugin created. `number` is the platform's own id, which
 * Gitee may give as an opaque string (ADR 0029). It is absent when the answer is
 * a receipt replayed from the CallIntent ledger, whose identity field is
 * `prNumber` instead.
 */
export interface PrCreation {
  number?: PlatformNumber
  /** A receipt replayed from the ledger names the PR this way. */
  prNumber?: PlatformNumber
  url?: string | null
  headSha?: string
  /** The PR title, carried by the link that records the PR Ticket. */
  title?: string
}

/** What `superagent_comment` answers, or why it could not be posted. */
export type CommentOutcome =
  | { ok: true, commentId: string | number | null, url?: string | null, duplicate?: boolean }
  | { ok: false, error: string }

/** The status a Run ends with, as `execute` reports it. */
export type RunStatus =
  | 'missing'
  | 'failed'
  | 'cancelled'
  | 'queued'
  | 'interrupted'
  | 'succeeded'
  | 'unverified'

/** A push that reached the remote; `headSha` is absent when HEAD was unreadable. */
export interface PushOutcome {
  ok: true
  branch: string
  headSha: string | undefined
}

/**
 * The workspace binding, as every Run module names it: the stored record with a
 * policy whose proxy (written by the admin path, not the schema) the git calls
 * carry. `WorktreeBinding` is that shape, and a stored `Binding` satisfies it.
 */
export type RunnerBinding = WorktreeBinding

/**
 * The platform seam as the Run pump uses it: `ForgePort` as the adapters
 * implement it in `forge/index.ts`, which is what `createForgeRegistry` returns.
 * `ports.ForgePort` is the narrower shape the storage-agnostic domain modules
 * speak; the pump opens pull requests, so it needs `createPr`.
 */
export type RunnerForge = ForgePort

/** Resolve the `RunnerForge` for one workspace's binding. */
export type RunnerForgeResolver = (binding: RunnerBinding) => RunnerForge

/** What `linkPrForRun` merges into the PR Ticket. */
export interface RunnerPrLink {
  binding: RunnerBinding
  ticket: Ticket | null | undefined
  run: Run
  pr: PrCreation & { number: PlatformNumber }
}

/** The Runner the service keeps: the Worker tool entries plus the Run pump. */
export interface Runner {
  receiveReport(sessionId: string, report: RunReport): Promise<{ ok: true, runId: string }>
  createPrFromWorker(
    sessionId: string,
    input: { title: string, body: string, base?: string },
  ): Promise<PrCreation>
  pushFromWorker(sessionId: string): Promise<PushOutcome>
  commentFromWorker(sessionId: string, body: unknown): Promise<CommentOutcome>
  execute(runId: string): Promise<RunStatus>
  linkPrForRun(input: RunnerPrLink): Promise<Ticket>
  remoteHead(binding: RunnerBinding, branch: string): Promise<string | null>
  beginShutdown(): void
  hasReport(runId: string): boolean
}

/** The closure state one `createRunner` call owns. */
export interface RunnerState {
  /** Set by `beginShutdown`: every active and queued Run ends interrupted. */
  shuttingDown: boolean
  /** runId -> the report the Worker published through its tool. */
  reports: Map<string, RunReport>
  /**
   * runId -> why the last report was refused. A refused report leaves the Run
   * with no result; the reason is kept so the Run-end record says why instead
   * of "no report tool call".
   */
  reportRefusals: Map<string, string>
  /** runId -> the turn accounting of the Run that is running right now. */
  toolCalls: Map<string, RunCounter>
}

/** Everything `createRunner` accepts from the service; these names are its contract. */
export interface RunnerOptions {
  ctx: HostContext
  repo: Repo
  /**
   * The Session host. Part of the assembly contract: the pump reaches every
   * host service it uses through `ctx`, the way the Session modules do.
   */
  host: SessionHost
  worktrees: WorktreeManager
  forge: RunnerForge
  /** Resolve the ForgePort for one workspace; it defaults to the single `forge`. */
  forgeFor?: RunnerForgeResolver
  run: CommandRunner
  log?: LogFn
  finishRun?: RunFinisher | null
  prompts?: () => Prompts
  sessions: SessionRegistry
  launcher: SessionLauncher
}

/** The collaborators plus the state of the Run pump they belong to. */
export interface RunnerScope {
  ctx: HostContext
  repo: Repo
  worktrees: WorktreeManager
  forge: RunnerForge
  forgeFor: RunnerForgeResolver
  run: CommandRunner
  log: LogFn
  finishRun: RunFinisher | null
  prompts: () => Prompts
  sessions: SessionRegistry
  launcher: SessionLauncher
  state: RunnerState
}

/** The empty state one `createRunner` call starts from. */
export function createRunnerState(): RunnerState {
  return {
    shuttingDown: false,
    reports: new Map(),
    reportRefusals: new Map(),
    toolCalls: new Map(),
  }
}

/** `error?.message` for a thrown value of unknown shape, the way the code read it. */
export function messageOf(error: unknown): string {
  if (error === null || error === undefined) return String(error)
  const message = typeof error === 'object' && 'message' in error
    ? (error as { message?: unknown }).message
    : undefined
  return String(message ?? error)
}
