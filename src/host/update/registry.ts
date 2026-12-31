// The npm side of self-update: which version a registry publishes for a
// dist-tag, and which GitHub Releases describe the versions being installed.
//
// The metadata read is the only place the updater speaks HTTP itself; the
// Release notes go through `gh api` like the Git side does. Both are best
// effort in the sense that a failure is reported as null data plus a log line
// rather than thrown — except the metadata read, whose failure *is* the check
// error and therefore throws.
import type { CommandRunner } from '../util/command.ts'
import { compareVersions, normalizeVersion } from '../release/release.ts'
import { DEFAULT_NPM_REGISTRY, DEFAULT_NPM_REPOSITORY } from './defaults.ts'
import { boundNotes, emptyUpdateDetails, publishedOf, releaseText } from './details.ts'
import type { UpdateDetails } from './details.ts'
import { ghApi } from './gh.ts'
import { field, parseJson } from './payload.ts'

/** The `fetch` call the registry metadata read makes, narrowed to what it reads. */
export type RegistryFetch = (url: string, init?: {
  headers?: Record<string, string>
  signal?: AbortSignal
}) => Promise<{ ok: boolean, status: number, text(): Promise<string> }>

/** The registry metadata URL for one package name, for a base registry URL. */
export function registryMetadataUrl(registry: unknown, name: unknown): string {
  const base = String(registry ?? DEFAULT_NPM_REGISTRY).replace(/\/+$/, '')
  return `${base}/${String(name).replace(/^\/+/, '')}`
}

/**
 * The strict stable version a registry metadata document publishes for one
 * dist-tag, or null when the document names no stable version for it.
 */
export function latestFromRegistry(body: unknown, tag = 'latest'): string | null {
  const tags = field(parseJson(body), 'dist-tags')
  if (typeof tags !== 'object' || tags === null) return null
  return normalizeVersion(String(field(tags, tag) ?? ''))
}

/** The options one Release list read runs with. */
export interface ReleaseListOptions {
  run: CommandRunner
  repository?: string
  cwd?: string
  ghCommand?: string
  log?: (line: string) => void
}

/** The published GitHub Releases of a repository, or null when the lookup fails. */
export function publishedReleases({
  run, repository, cwd, ghCommand = 'gh', log = () => {},
}: ReleaseListOptions): Promise<unknown[] | null> {
  if (typeof repository !== 'string' || repository === '') return Promise.resolve(null)
  return (async () => {
    const text = await ghApi({ run, cwd, ghCommand, log }, `repos/${repository}/releases?per_page=100`)
    return text === null ? null : publishedOf(parseJson(text))
  })()
}

/** The options one npm update description runs with. */
export interface DescribeNpmUpdateOptions extends ReleaseListOptions {
  current?: string | null
  latest?: string | null
}

/**
 * Read the Release notes of an npm update: every published GitHub Release
 * whose tag is a strict version above the installed one and at most the
 * latest one. Every lookup is best effort; failures leave the notes null.
 */
export async function describeNpmUpdate({
  run, repository = DEFAULT_NPM_REPOSITORY, current, latest, cwd, ghCommand = 'gh', log = () => {},
}: DescribeNpmUpdateOptions): Promise<UpdateDetails> {
  const info = emptyUpdateDetails()
  info.version = latest ?? null
  const releases = await publishedReleases({ run, repository, cwd, ghCommand, log })
  if (releases === null) return info
  const inRange = releases.filter((release) => {
    const version = normalizeVersion(String(field(release, 'tag_name') ?? ''))
    if (!version) return false
    if (latest && compareVersions(version, latest) > 0) return false
    return current ? compareVersions(version, current) > 0 : true
  })
  const parts = inRange.map(releaseText).filter(Boolean)
  if (parts.length > 0) {
    info.notes = boundNotes(parts.join('\n\n'))
    info.notesSource = 'release'
  }
  return info
}
