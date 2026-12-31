// The release task's state: the pure decisions behind a release, with no
// storage, clock or platform. Version parsing, normalization and comparison,
// tag and branch naming, the bump a Conventional Commit asks for, and whether a
// task is in flight, open, or belongs to a project.
//
// The latest `vX.Y.Z` tag is the only released-version source (the plugin reads
// no repository version file), so every function here works from version text
// alone. A bump is major for a `!` or `BREAKING CHANGE`, minor for `feat`, patch
// for `fix`/`perf`, and nothing for every other (or non-conventional) message.
import { commitMessage } from './shared.ts'
import type { CommitLike, ReleaseProjectRef } from './shared.ts'
import type { ReleaseTask } from '../core/records.ts'

/** The v0.0.0 baseline when no `vX.Y.Z` tag exists yet. */
export const NO_TAG_BASELINE = '0.0.0'

/** The strict `major.minor.patch` body shared by the version patterns. */
export const VERSION_BODY = '(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)'
/** A strict `X.Y.Z` version: no leading `v`, prerelease or leading zeros. */
export const VERSION_RE = new RegExp(`^${VERSION_BODY}$`)
/** A version token with an optional leading `v` and surrounding whitespace. */
export const VERSION_LOOSE_RE = new RegExp(`^v?${VERSION_BODY}$`)

/** One parsed `X.Y.Z` version. */
export interface VersionParts {
  major: number
  minor: number
  patch: number
}

/** The bump levels, ordered from none to major. */
export type BumpLevel = 'none' | 'patch' | 'minor' | 'major'

/** A version change one commit message asks for, ranked. */
export const BUMP_LEVEL: Readonly<Record<BumpLevel, number>> = { none: 0, patch: 1, minor: 2, major: 3 }

/** A tag as the version readers accept it: `sha` may be absent. */
export interface TagRef {
  name?: string
  sha?: string
}

/** The highest version tag, with its commit when the platform reported one. */
export interface VersionTag {
  name: string
  version: string
  sha?: string
}

/** One commit message read as a Conventional Commit. */
export interface ConventionalCommit {
  conventional: boolean
  type: string | null
  scope: string | null
  subject: string
  breaking: boolean
}

/** States in which a task still has work to do (it holds the project's release lock). */
export const ACTIVE_STATES: ReadonlySet<string> = new Set(['preparing', 'pr_open', 'verifying', 'tagged'])
/** States that block a new release for the same project (active or waiting for a human). */
export const OPEN_STATES: ReadonlySet<string> = new Set([...ACTIVE_STATES, 'paused'])

/** True while a release task still has external work (version PR, tag or Release) to finish. */
export function isReleaseTaskInFlight(state: string): boolean {
  return ACTIVE_STATES.has(state)
}

/** True while a release task is active or paused waiting for a human decision. */
export function isReleaseTaskOpen(state: string): boolean {
  return OPEN_STATES.has(state)
}

/**
 * True when a release task belongs to the given project identity (forge, host
 * and repository). Tasks written before forge/host were recorded match on the
 * repository alone.
 */
export function sameReleaseProject(task: ReleaseTask | null | undefined, project: ReleaseProjectRef | null | undefined): boolean {
  if (!task || !project || task.repository !== project.repository) return false
  if (task.forge !== undefined && task.forge !== project.forge) return false
  if (task.host !== undefined && task.host !== project.host) return false
  return true
}

/** Parse a strict X.Y.Z version (no leading `v`, prerelease or leading zeros). */
export function parseVersion(text: string | null | undefined): VersionParts | null {
  const match = VERSION_RE.exec(String(text ?? '').trim())
  if (!match) return null
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }
}

/** Normalize a version token (optional leading `v` and whitespace allowed) to strict X.Y.Z, or null. */
export function normalizeVersion(text: string | null | undefined): string | null {
  const match = VERSION_LOOSE_RE.exec(String(text ?? '').trim())
  if (!match) return null
  return `${match[1]}.${match[2]}.${match[3]}`
}

export function isValidVersion(text: string | null | undefined): boolean {
  return parseVersion(text) !== null
}

export function formatTag(version: string | null | undefined): string {
  return `v${String(version).trim()}`
}

/** The fixed branch a version PR for `version` is opened from. */
export function releaseBranchFor(version: string): string {
  return `release/v${String(version).trim()}`
}

/** The `release/vX.Y.Z` branch pattern: the version a project's CI expects there. */
export const RELEASE_BRANCH_RE = /^release\/v(\d+\.\d+\.\d+)$/

/**
 * True for a release version PR branch (`release/vX.Y.Z`). The version the
 * project's CI expects on such a branch is the one in its name.
 */
export function isReleaseVersionBranch(branch: string | null | undefined): boolean {
  return RELEASE_BRANCH_RE.test(String(branch ?? '').trim())
}

/** The X.Y.Z version encoded by a `release/vX.Y.Z` branch, or null. */
export function targetVersionFromReleaseBranch(branch: string | null | undefined): string | null {
  const match = RELEASE_BRANCH_RE.exec(String(branch ?? '').trim())
  return match ? match[1] : null
}

/** Numeric comparison of two X.Y.Z versions: -1, 0 or 1. */
export function compareVersions(a: string | null | undefined, b: string | null | undefined): number {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (!left || !right) return 0
  const parts: readonly (keyof VersionParts)[] = ['major', 'minor', 'patch']
  for (const key of parts) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1
  }
  return 0
}

/** The strict X.Y.Z versions named by `vX.Y.Z` tags. */
export function taggedVersions(tags: readonly TagRef[] = []): string[] {
  const versions: string[] = []
  for (const tag of tags) {
    const name = String(tag?.name ?? '')
    if (!name.startsWith('v')) continue
    const version = name.slice(1)
    if (!isValidVersion(version)) continue
    versions.push(version)
  }
  return versions
}

/** The highest `vX.Y.Z` tag version among the platform tags, or null. */
export function latestTaggedVersion(tags: readonly TagRef[] = []): string | null {
  let latest: string | null = null
  for (const version of taggedVersions(tags)) {
    if (latest === null || compareVersions(version, latest) > 0) latest = version
  }
  return latest
}

/** The highest `vX.Y.Z` tag object `{ name, version, sha? }`, or null. */
export function latestVersionTag(tags: readonly TagRef[] = []): VersionTag | null {
  let best: VersionTag | null = null
  for (const tag of tags) {
    const name = String(tag?.name ?? '')
    if (!name.startsWith('v')) continue
    const version = name.slice(1)
    if (!isValidVersion(version)) continue
    if (best === null || compareVersions(version, best.version) > 0) {
      best = { name, version, ...(tag?.sha ? { sha: String(tag.sha) } : {}) }
    }
  }
  return best
}

/** Apply one bump level to `latestVersion` (null/absent starts at 0.0.0). */
export function bumpVersion(latestVersion: string | null | undefined, bump: BumpLevel = 'patch'): string | null {
  const base = normalizeVersion(latestVersion ?? NO_TAG_BASELINE)
  if (!base) return null
  const parsed = parseVersion(base)
  if (!parsed) return null
  if (bump === 'major') return `${parsed.major + 1}.0.0`
  if (bump === 'minor') return `${parsed.major}.${parsed.minor + 1}.0`
  return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`
}

/**
 * Parse the first line of a commit message as a Conventional Commit
 * (`type(scope): subject`, `!` after the type or scope, or a
 * `BREAKING CHANGE:`/`BREAKING-CHANGE:` footer marks a breaking change).
 */
export function parseConventionalCommit(message: string | null | undefined): ConventionalCommit {
  const text = String(message ?? '').replace(/\r\n/g, '\n')
  const lines = text.split('\n')
  const subjectLine = (lines[0] ?? '').trim()
  const match = /^([A-Za-z]+)(?:\(([^()\r\n]+)\))?(!)?:\s+(.+)$/.exec(subjectLine)
  const footer = lines.slice(1).some(line => /^BREAKING[ -]CHANGE:\s*/.test(line.trim()))
  const type = match ? match[1].toLowerCase() : null
  const subject = match ? match[4].trim() : subjectLine
  return {
    conventional: Boolean(match),
    type,
    scope: match?.[2] ?? null,
    subject,
    breaking: Boolean(match?.[3]) || footer,
  }
}

/**
 * The bump level one commit message asks for: breaking is `major`, `feat` is
 * `minor`, `fix`/`perf` are `patch`, and every other (or non-conventional)
 * message is `none`.
 */
export function bumpFromCommit(message: string | null | undefined): BumpLevel {
  const parsed = parseConventionalCommit(message)
  if (parsed.breaking) return 'major'
  if (parsed.type === 'feat') return 'minor'
  if (parsed.type === 'fix' || parsed.type === 'perf') return 'patch'
  return 'none'
}

/** The highest bump level among the commits' messages (major > minor > patch > none). */
export function bumpFromCommits(commits: readonly CommitLike[] = []): BumpLevel {
  let best: BumpLevel = 'none'
  for (const commit of commits) {
    const bump = bumpFromCommit(commitMessage(commit))
    if (BUMP_LEVEL[bump] > BUMP_LEVEL[best]) best = bump
  }
  return best
}
