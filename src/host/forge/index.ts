// Forge registry: chooses the ForgePort implementation for a workspace project
// so the core never imports a platform adapter (design §8 module boundary).
//
// `ForgePort` is the one contract every adapter implements. Its methods return
// the named structures below — the facts the core reads, spelled the same way
// on every forge — rather than a platform's own payload. Where a platform
// cannot report something, the field is optional rather than absent from the
// type; where an adapter additionally hands back the platform's own fields
// (GitHub's `viewPr`), they are declared beside the normalized facts.
import { createGithubForge } from './github.ts'
import { createGiteaForge } from './gitea.ts'
import { createGitlabForge } from './gitlab.ts'
import { createGiteeForge } from './gitee.ts'
import { defaultApiUrl } from '../../config.ts'
import type { CiState } from './readiness.ts'
import type { CommandRunner } from '../util/command.ts'
import type { FetchLike } from '../util/proxy.ts'
import type { PlatformNumber } from '../util/number-id.ts'
import type { PollObservations, PollResult, PolledObjectType, SnapshotFields } from './poll-events.ts'

/** A poll round's synthesized result, re-exported for the callers of the port. */
export type { PollResult }

/**
 * One Issue as the forge lists or returns it, normalized across platforms so a
 * later `getIssue`/`searchIssues` result compares the same way everywhere.
 * `state` is upper case for GitHub/GitLab and lower case for Gitea/Gitee, as
 * each platform reports it; callers compare case-insensitively.
 */
export interface ForgeIssue {
  /** Every field here is passed through from the platform payload: absent when
   *  the platform did not report it, never filled with an empty default. */
  number?: PlatformNumber
  title?: string
  url?: string
  state?: string
  /** `null` is what GitHub sends for an Issue with no description. */
  body?: string | null
  /** The label payload as the platform reported it: GitHub's CLI sends
   *  `{ name }` objects, so callers that want names normalize it themselves. */
  labels?: readonly ForgeLabel[]
  updatedAt?: string
  /** `null` when the platform reported the Issue as unclosed, absent when the
   *  read did not ask for it. */
  closedAt?: string | null
}

/** One label on an Issue payload, in whichever shape the platform sends it. */
export type ForgeLabel = string | { name?: string }

/** An Issue created or updated by the plugin: the number and its web address. */
export interface IssueWriteResult {
  number: PlatformNumber
  title?: string
  url?: string
}

/** A pull/merge request created by the plugin. `headSha` is the pushed commit. */
export interface PrCreateResult {
  number: PlatformNumber
  url?: string
  headSha?: string
}

/**
 * One pull/merge request as `findPrForBranch` lists it: only the fields the
 * caller may compare against its creation intent are guaranteed.
 */
export interface PrSummary {
  /** Passed through from the platform list, which may omit it. */
  number?: PlatformNumber
  url?: string
  state?: string
  headRefName?: string
  headRefOid?: string
  baseRefName?: string
  merged?: boolean
  /** No adapter reports it today; declared because the create-PR intent check
   *  compares it when a platform does, and the core reads it defensively. */
  repository?: string
}

/**
 * The platform-neutral facts about one pull/merge request, as `viewPr` returns
 * them. `ciState` and `hasConflicts` are already normalized: `unknown` and
 * `null` mean the platform did not say, never "fine". `behindBase` is `null`
 * when the relationship to the base branch could not be read.
 */
export interface PrFacts {
  /** The identity fields below are passed through from the platform payload,
   *  not defaulted: a field the platform did not report stays absent, and
   *  `merged` stays null/undefined rather than becoming a definite `false`. */
  number?: PlatformNumber
  title?: string
  url?: string
  state?: string
  merged?: boolean | null
  headRefName?: string
  headRefOid?: string
  baseRefName?: string
  baseRefOid?: string
  behindBase?: boolean | null
  /** `null` is what GitHub sends for a pull request with no description. */
  body?: string | null
  updatedAt?: string
  draft?: boolean
  hasConflicts?: boolean | null
  ciState?: CiState
  mergeCommitSha?: string | null
  /** GitHub's `viewPr` returns the whole `gh pr view` payload, so the raw
   *  fields it was asked for arrive beside the normalized facts above; the
   *  other forges report none of them. `draft`/`hasConflicts`/`ciState` are
   *  the normalized reads of `isDraft`/`mergeable`/`statusCheckRollup`. */
  mergedAt?: string | null
  isDraft?: boolean | null
  mergeable?: string | null
  statusCheckRollup?: readonly unknown[] | null
}

/** The comment the plugin posted: its platform id and address, for the receipt. */
export interface CommentResult {
  /** The comment's platform id, when the platform's answer carried one. */
  id?: PlatformNumber
  url?: string
}

/** One tag on the remote, with the commit it points at. */
export interface TagResult {
  /** Passed through from the platform's list: absent when it reported none. */
  name?: string
  /** The commit the tag points at; `''` when the platform reported none. */
  sha: string
}

/** A platform Release. `url` is null when the platform reported none. */
export interface ReleaseResult {
  tag?: string
  url?: string | null
  name?: string
  body?: string
}

/** The outcome of a merge attempt: `merged: false` is the platform refusing. */
export interface MergeResult {
  merged: boolean
  message?: string
  sha?: string
}

/** What a poll round observed: everything the diff in `buildPollEvents` needs. */
export type PollChangesResult = PollObservations

/** The open objects a baseline round found. */
export interface PollOpenObjectsResult {
  objects: SnapshotFields[]
}

/** The arguments every adapter takes; only the token source and transport differ. */
export interface ForgeOptions {
  baseUrl?: string
  token?: () => Promise<string | undefined>
  fetchImpl?: FetchLike
  proxy?: unknown
}

/** The arguments of the `gh`-CLI-backed adapter. */
export interface GhForgeOptions {
  command?: string
  proxy?: unknown
}

/**
 * One platform's Git API, as the core uses it. Every method takes the
 * repository in `owner/name` form. A method throws a redacted Error when the
 * platform failed; a "not found" answer to an optional read is `null` instead.
 */
export interface ForgePort {
  /** The authenticated account, or null when the platform reported none. */
  whoami(): Promise<string | null>

  createIssue(repository: string, issue: { title: string; body: string; labels?: readonly string[] }): Promise<IssueWriteResult>
  updateIssue(repository: string, number: PlatformNumber, changes: { title?: string; body?: string; labels?: string[] }): Promise<IssueWriteResult>
  searchIssues(repository: string, query: string): Promise<ForgeIssue[]>
  getIssue(repository: string, number: PlatformNumber): Promise<ForgeIssue | null>

  createPr(repository: string, pr: { head: string; base: string; title: string; body: string }): Promise<PrCreateResult>
  findPrForBranch(repository: string, branch: string): Promise<PrSummary[]>
  viewPr(repository: string, number: PlatformNumber): Promise<PrFacts | null>

  comment(
    repository: string,
    number: PlatformNumber,
    body: string,
    options?: { objectType?: PolledObjectType },
  ): Promise<CommentResult>
  addLabel(repository: string, number: PlatformNumber, label: string): Promise<unknown>

  // ---- release support: files, tags, releases and branch heads -----------
  getFile(repository: string, path: string, ref: string): Promise<string | null>
  listTags(repository: string): Promise<TagResult[]>
  createTag(repository: string, tag: { name: string; sha: string }): Promise<TagResult>
  createRelease(repository: string, release: { tag: string; title: string; notes: string; sha?: string }): Promise<ReleaseResult>
  findRelease(repository: string, tag: string): Promise<ReleaseResult | null>
  /** CI state of one commit; an unreadable answer is `unknown`, never a pass. */
  commitCiState(repository: string, sha: string): Promise<CiState>
  getMergeCommit(repository: string, number: PlatformNumber): Promise<string | null>
  mergePr(repository: string, number: PlatformNumber, options?: { method?: string }): Promise<MergeResult>

  // ---- polling -----------------------------------------------------------
  pollOpenObjects(repository: string): Promise<PollOpenObjectsResult>
  pollChanges(
    repository: string,
    options?: {
      since?: string
      tracked?: { objects?: readonly SnapshotFields[]; prs?: readonly TrackedPr[] }
    },
  ): Promise<PollChangesResult>
}

/** A PR the poller tracks for reviews and CI results. */
export interface TrackedPr {
  number: PlatformNumber
  headSha?: string
  internal?: boolean
  state?: string
  externalState?: string
}

/** The binding a forge is resolved for: only the project and its policy matter. */
export interface ForgeProjectRef {
  forge?: string
  host?: string
  repository?: string
  apiUrl?: string
  tokenRef?: string
}

/** The binding policy fields the forge registry reads. */
export interface ForgePolicyRef {
  ghCommand?: string
  proxy?: unknown
}

/** A workspace binding, as the forge registry sees it. */
export interface ForgeBinding {
  project?: ForgeProjectRef
  policy?: ForgePolicyRef
}

/** The platform-specific equality check: a `gh` runner and a credential resolver. */
export type CredentialResolver = (ref: string) => Promise<string | undefined>

/**
 * Build the registry: `forgeFor(binding)` returns the cached ForgePort for that
 * project, created on first use.
 */
export function createForgeRegistry(
  runCommand: CommandRunner,
  resolveCredential: CredentialResolver,
): (binding: ForgeBinding | undefined) => ForgePort {
  const cache = new Map<string, ForgePort>()
  return function forgeFor(binding: ForgeBinding | undefined): ForgePort {
    const project = binding?.project ?? { forge: 'github' }
    const command = binding?.policy?.ghCommand || 'gh'
    const proxy = binding?.policy?.proxy
    const key = `${project.forge}:${project.host}:${project.apiUrl ?? ''}:${project.tokenRef ?? ''}:${command}:${proxy ? JSON.stringify(proxy) : ''}`
    const cached = cache.get(key)
    if (cached) return cached
    let forge: ForgePort
    if (project.forge === 'gitea') {
      forge = createGiteaForge({
        baseUrl: project.apiUrl || defaultApiUrl('gitea', project.host),
        token: () => resolveCredential(String(project.tokenRef)),
        proxy,
      })
    } else if (project.forge === 'gitlab') {
      forge = createGitlabForge({
        baseUrl: project.apiUrl || defaultApiUrl('gitlab', project.host),
        token: () => resolveCredential(String(project.tokenRef)),
        proxy,
      })
    } else if (project.forge === 'gitee') {
      forge = createGiteeForge({
        baseUrl: project.apiUrl || defaultApiUrl('gitee', project.host),
        token: () => resolveCredential(String(project.tokenRef)),
        proxy,
      })
    } else {
      forge = createGithubForge(runCommand, { command, proxy })
    }
    cache.set(key, forge)
    return forge
  }
}

/** Refs that hold a PR/MR head commit, per platform, in fetch order. */
export function reviewHeadRefs(project: ForgeProjectRef | undefined, number: PlatformNumber | undefined): string[] {
  if (!number) return []
  if (project?.forge === 'gitlab') return [`refs/merge-requests/${number}/head`]
  // GitHub, Gitea and Gitee all expose refs/pull/<n>/head (Gitee verified by
  // ls-remote).
  return [`refs/pull/${number}/head`]
}
