// The vocabulary the release modules share: the narrow view of a workspace
// binding and its forge that the stages read, the dependencies the manager
// takes from the core, the record patch every stage persists, and the shape of
// the outcome it reports back.
//
// The types are structural and deliberately narrower than the core's records:
// the release task needs a workspace id, a project identity, four policy
// fields and a handful of forge capabilities, so `Binding` and `ForgePort`
// satisfy them without the release module knowing the rest.
import { redact } from '../util/redact.ts'
import type { Repo } from '../store/repo.ts'
import type { CiState } from '../forge/readiness.ts'
import type { PolledEvent } from '../forge/poll-events.ts'
import type { ReleaseResult, TagResult } from '../forge/index.ts'
import type { PlatformNumber } from '../util/number-id.ts'
import type { CallIntent, CallReceipt, LedgerCall, ReleaseTask } from '../core/records.ts'

/** One line to the plugin's log. */
export type LogFn = (line: string) => void

/** The stored state of a release task. */
export type ReleaseTaskState = ReleaseTask['state']

/**
 * A stored state string as the task state union: the record is written only by
 * this plugin, and the schema keeps `resumeState` a free string because it
 * names the stage a task paused at.
 */
export function storedTaskState(state: string | undefined): ReleaseTaskState {
  return state as ReleaseTaskState
}

/** The `policy` fields the release task reads off a workspace binding. */
export interface ReleasePolicy {
  /** `false` disables releasing in this workspace. */
  release?: boolean
  /** The branch a version PR targets (and the tag is created on). */
  baseBranch?: string
  /** How many Worker Runs may prepare the version PR before the task pauses. */
  retryLimit?: number
}

/**
 * The project identity a release task is scoped to. `forge` and `host` are
 * optional because a task written before they were recorded matches on the
 * repository alone.
 */
export interface ReleaseProjectRef {
  forge?: string
  host?: string
  repository: string
}

/** A workspace binding, as the release task sees it. */
export interface ReleaseBinding {
  workspaceId: string
  project: ReleaseProjectRef
  policy?: ReleasePolicy
}

/**
 * One pull/merge request as the release stages read it. The branch listing
 * (`findPrForBranch`) and the single-PR view (`viewPr`) report different
 * subsets of this; every stage reads only these fields, and a fact the platform
 * did not report stays absent instead of being defaulted.
 */
export interface PrRef {
  number?: PlatformNumber
  url?: string
  state?: string
  merged?: boolean | null
  headRefName?: string
  headRefOid?: string
  baseRefName?: string
  repository?: string
  /** `null` is what GitHub sends for a PR with no description. */
  body?: string | null
  mergeCommitSha?: string | null
}

/**
 * The platform capabilities the release task uses. The tag and Release writes
 * are required — the task cannot finish without them — while the PR and CI
 * reads are optional: a forge that cannot report them never tags, so a stage
 * checks the capability before trusting an answer.
 */
export interface ReleaseForge {
  listTags(repository: string): Promise<readonly TagResult[]>
  createTag(repository: string, tag: { name: string; sha: string }): Promise<TagResult>
  createRelease(repository: string, release: { tag: string; title: string; notes: string; sha?: string }): Promise<ReleaseResult>
  findRelease(repository: string, tag: string): Promise<ReleaseResult | null>
  findPrForBranch?(repository: string, branch: string): Promise<readonly PrRef[]>
  viewPr?(repository: string, number: PlatformNumber): Promise<PrRef | null>
  getMergeCommit?(repository: string, number: PlatformNumber): Promise<string | null>
  /**
   * CI state of a commit; `sha` is the task's `mergeSha`, which a stored task
   * may lack. An unreadable commit is `unknown`, never a pass.
   */
  commitCiState?(repository: string, sha: string | undefined): Promise<CiState>
}

/**
 * The `receipt` a `superagent_create_pr` or `superagent_push` records: the
 * named `CallReceipt` fields plus the commit and branch the creation intent
 * pinned, which the ownership checks compare against the platform's answer.
 */
export interface ReleaseCallReceipt extends CallReceipt {
  /** The head commit the write reported (pinned by the intent before it ran). */
  headSha?: string
  repository?: string
  branch?: string
  base?: string
}

/** A CallIntent as the release stages read it: `LedgerCall` with its receipt named. */
export type ReleaseCall = Omit<LedgerCall, 'receipt'> & { receipt?: ReleaseCallReceipt }

/**
 * A stored CallIntent, seen through its reader side. The plugin is the only
 * writer of `receipt`/`expectedExternal`, so the shape compared here is the one
 * its own tools record; the schema keeps both fields opaque, so the narrowing
 * happens in one place instead of at every comparison (see `LedgerCall`).
 */
export function ledgerCall(call: CallIntent): ReleaseCall {
  return call as ReleaseCall
}

/** The CallIntent ledger as these modules read it, in the table's key order. */
export function ledgerCalls(repo: Repo): ReleaseCall[] {
  return repo.allCalls().map(ledgerCall)
}

/** One commit, as the readers here accept it: a raw message or a record. */
export interface CommitRef {
  sha?: string
  message?: string | null
  subject?: string | null
}

/** A commit or its message, wherever a commit list is read. */
export type CommitLike = string | CommitRef | null | undefined

/** The message one commit carries, whichever shape the reader was handed. */
export function commitMessage(commit: CommitLike): string {
  return typeof commit === 'string' ? commit : commit?.message ?? commit?.subject ?? ''
}

/** The stored release task fields one stage may rewrite. */
export type ReleaseTaskPatch = Partial<ReleaseTask>

/** What one release command or tick reports about a task. */
export interface ReleaseTaskSummary {
  taskId: string
  state: ReleaseTaskState
  currentVersion: string
  currentTag?: string
  targetVersion: string
  targetTag: string
  bump?: ReleaseTask['bump']
  versionPrBranch?: string
  versionPrNumber?: number
  mergeSha?: string
  url?: string
  error?: string
}

/**
 * What one release command answers: whether it acted, why not, and the task
 * facts the reply text quotes back to the human.
 */
export interface ReleaseReply {
  ok: boolean
  reason?: string
  task?: ReleaseTaskSummary
  record?: ReleaseTask
  currentVersion?: string
  currentTag?: string
  targetVersion?: string | null
  targetTag?: string
  error?: string
  runId?: string
}

/** The options a version PR Worker Run is scheduled with. */
export interface ReleaseRunOptions {
  /** A Run that repairs a failed CI check on the version PR branch. */
  repair?: boolean
  /** The platform event that asked for the repair. */
  event?: PolledEvent
}

/** Schedules the Worker Run that prepares (or repairs) the version PR. */
export type ReleaseRunStarter = (
  binding: ReleaseBinding,
  task: ReleaseTask,
  options?: ReleaseRunOptions,
) => Promise<{ runId: string } | null | undefined>

/** The commits after `sinceSha` up to the latest base commit. */
export interface ReleaseCommitRead {
  baseCommit?: string
  commits: readonly CommitRef[]
}

/** Reads the commits of the base branch since a tag or commit. */
export type ReleaseCommitReader = (
  binding: ReleaseBinding,
  options: { sinceSha?: string | null; sinceTag?: string | null },
) => Promise<ReleaseCommitRead>

/** The commits a merged version PR added on top of the frozen base commit. */
export interface ReleaseMergeRangeRead {
  ok?: boolean
  error?: string
  commits?: readonly CommitRef[]
}

/** Reads the commit range a merge would publish. */
export type ReleaseMergeRangeReader = (
  binding: ReleaseBinding,
  options: { base: string; merge?: string; head?: string },
) => Promise<ReleaseMergeRangeRead>

/** Everything the release manager takes from the core. */
export interface ReleaseDeps {
  /** Storage: the release tasks, the call ledger and the Worker Runs. */
  repo: Repo
  /** The ForgePort of a binding (see `../forge/index.ts`). */
  forgeFor: (binding: ReleaseBinding) => ReleaseForge
  /** Current time in ms (tests inject a clock). */
  now?: () => number
  log?: LogFn
  /** Schedules the Worker Run that prepares the version PR. */
  startVersionRun?: ReleaseRunStarter | null
  /** Reads the commits after the latest tag. */
  listCommits?: ReleaseCommitReader | null
  /** Reads the commits a merge would add on top of the frozen base commit. */
  listMergeCommits?: ReleaseMergeRangeReader | null
  /** Ends the version PR Worker Runs of a cancelled task. */
  cancelVersionRuns?: ((task: ReleaseTask) => Promise<void>) | null
}

/**
 * The state one manager shares with its stage modules: the narrowed
 * dependencies plus the persistence helpers every stage uses, so the per-project
 * serialization queue and the task record stay in one place.
 */
export interface ReleaseContext {
  readonly repo: Repo
  readonly forgeFor: (binding: ReleaseBinding) => ReleaseForge
  /** Current time in ms, for the `updatedAt`/`createdAt` stamps. */
  readonly now: () => number
  readonly log: LogFn
  readonly startVersionRun: ReleaseRunStarter | null
  readonly listCommits: ReleaseCommitReader | null
  readonly listMergeCommits: ReleaseMergeRangeReader | null
  readonly cancelVersionRuns: ((task: ReleaseTask) => Promise<void>) | null
  /** The task record with `patch` applied and `updatedAt` stamped. */
  save(task: ReleaseTask, patch: ReleaseTaskPatch): Promise<ReleaseTask>
  /** Park a task on a human decision, remembering the stage it paused at. */
  pause(task: ReleaseTask, reason: string, resumeState?: string): Promise<ReleaseTask>
  /** What one task reports to the panel and the IM reply. */
  summary(task: ReleaseTask): ReleaseTaskSummary
  /** The release tasks of one workspace's project, oldest first. */
  tasksOf(binding: ReleaseBinding): ReleaseTask[]
  /** The task holding the project's release lock, if any. */
  blockingTask(binding: ReleaseBinding): ReleaseTask | null
  /** Run `work` after every earlier mutation of the same project finished. */
  serialize<T>(binding: ReleaseBinding, work: () => Promise<T>): Promise<T>
}

/** The message of a caught error, in the shape the log and saved errors quote. */
export function errorMessage(error: unknown): string {
  return String((error as { message?: unknown } | null | undefined)?.message ?? error)
}

/** The same message with the plugin's secrets redacted before it is stored. */
export function redactedError(error: unknown): string {
  return redact(errorMessage(error))
}

/** The defined values of a list of optional facts, for the Sets built from them. */
export function definedValues(values: readonly (string | undefined | null)[]): string[] {
  return values.filter((value): value is string => Boolean(value))
}
