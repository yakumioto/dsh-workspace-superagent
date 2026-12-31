// What a Git-sourced update changes, for the operator deciding whether to
// install it: the new version from the remote `package.json` (or its tag), and
// the Release notes between the installed and the remote commit — falling back
// to the commit subjects when no Release covers that range.
//
// Every lookup is best effort: a failed `gh api` call leaves its field null and
// never fails the update check itself, because an update without notes is still
// an update worth offering.
import type { CommandRunner } from '../util/command.ts'
import { boundNotes, emptyUpdateDetails, publishedOf, releaseTagName, releaseText } from './details.ts'
import type { NotesSource, UpdateDetails } from './details.ts'
import { ghApi } from './gh.ts'
import { versionTagsFromList } from './git.ts'
import { versionFromPackageJson } from './lockfile.ts'
import { field, parseJson } from './payload.ts'

/** The first non-blank line of a message, trimmed. */
function firstLineOf(text: unknown): string {
  return String(text ?? '').split('\n').map(line => line.trim()).find(Boolean) ?? ''
}

/** One commit a `compare` reply lists, reduced to the facts the notes keep. */
interface CommitEntry {
  sha: string | null
  line: string
}

/** The options one GitHub read for the update description runs with. */
export interface DescribeUpdateOptions {
  run: CommandRunner
  repository?: string
  current?: string | null
  latest: string
  cwd?: string
  ghCommand?: string
  log?: (line: string) => void
}

/**
 * Read what the remote update changes: the new version from the remote
 * `package.json` (falling back to the tag), and the official GitHub Release
 * notes between the installed and remote commit (falling back to commit
 * summaries). Every lookup is best effort; failures leave the field null and
 * never fail the update check.
 */
export async function describeUpdate({
  run, repository, current, latest, cwd, ghCommand = 'gh', log = () => {},
}: DescribeUpdateOptions): Promise<UpdateDetails> {
  const info = emptyUpdateDetails()
  if (typeof repository !== 'string' || repository === '') return info

  const read = (path: string, headers: readonly string[] = []): Promise<string | null> =>
    ghApi({ run, cwd, ghCommand, log }, path, headers)

  const hasCompare = typeof current === 'string' && current !== '' && current !== latest
  const [packageText, tagsText, releasesText, compareText] = await Promise.all([
    read(`repos/${repository}/contents/package.json?ref=${latest}`, ['Accept: application/vnd.github.raw']),
    read(`repos/${repository}/tags?per_page=100`),
    read(`repos/${repository}/releases?per_page=100`),
    hasCompare ? read(`repos/${repository}/compare/${current}...${latest}`) : Promise.resolve(null),
  ])
  let version = versionFromPackageJson(packageText)

  const tags = versionTagsFromList(parseJson(tagsText))
  const releases = publishedOf(parseJson(releasesText))

  let commitEntries: CommitEntry[] | null = null
  const range = new Set<string>([latest])
  if (compareText !== null) {
    const commits = field(parseJson(compareText), 'commits')
    if (Array.isArray(commits)) {
      commitEntries = []
      for (const item of commits) {
        const itemSha = field(item, 'sha')
        const sha = typeof itemSha === 'string' ? itemSha : null
        if (sha) range.add(sha)
        const line = firstLineOf(field(field(item, 'commit'), 'message'))
        if (line) commitEntries.push({ sha, line })
      }
    }
  }

  let tagAtLatest: string | null = null
  for (const [name, sha] of tags) if (sha === latest) tagAtLatest = name

  if (!version && tagAtLatest) version = tagAtLatest.replace(/^v/, '')
  if (version) version = version.replace(/^v/, '')
  const expectedTag = version ? `v${version}` : null

  const inRange: unknown[] = []
  for (const release of releases) {
    const name = releaseTagName(release)
    if (name === '') continue
    const sha = tags.get(name)
    const included = sha ? range.has(sha) : (expectedTag !== null && name === expectedTag)
    if (included) inRange.push(release)
  }

  if (!version && inRange.length > 0) {
    version = releaseTagName(inRange[0]).replace(/^v/, '')
  }
  let tag: string | null = null
  if (version) {
    const wanted = `v${version}`
    if (tags.has(wanted) || inRange.some(release => releaseTagName(release) === wanted)) tag = wanted
  }

  // Commits merged after the newest Release in range have no release notes
  // yet; list their subjects after the Release notes instead of dropping them.
  let trailing: string[] = []
  if (inRange.length > 0 && commitEntries !== null) {
    const newestSha = tags.get(releaseTagName(inRange[0]))
    if (newestSha && newestSha !== latest) {
      const index = commitEntries.findIndex(entry => entry.sha === newestSha)
      if (index >= 0) trailing = commitEntries.slice(index + 1).map(entry => entry.line)
    }
  }

  let notes: string | null = null
  let notesSource: NotesSource | null = null
  if (inRange.length > 0) {
    const parts = inRange.map(releaseText).filter(Boolean)
    if (parts.length > 0) {
      notes = parts.join('\n\n') + (trailing.length > 0 ? `\n\n${trailing.map(line => `- ${line}`).join('\n')}` : '')
      notesSource = 'release'
    }
  }
  if (!notes) {
    let lines: string[] | null = commitEntries === null ? null : commitEntries.map(entry => entry.line)
    if (lines === null) {
      const commit = parseJson(await read(`repos/${repository}/commits/${latest}`))
      const line = firstLineOf(field(field(commit, 'commit'), 'message'))
      lines = line ? [line] : []
    }
    if (lines.length > 0) {
      notes = lines.map(line => `- ${line}`).join('\n')
      notesSource = 'commits'
    }
  }

  return { ...info, version, tag, notes: notes === null ? null : boundNotes(notes), notesSource }
}
