// Release notes: the generated notes for one release, the block a version-PR
// Worker writes into the PR description, and the merge of the two.
//
// The Worker writes the user-facing notes between two HTML comment markers in
// the version PR description; a human merges that PR and the plugin uses the
// block verbatim as the GitHub Release notes. When the block is missing or
// blank the generated commit-title notes are kept and the fallback is recorded,
// never blocking the release.
import { parseConventionalCommit } from './state.ts'
import { commitMessage } from './shared.ts'
import type { CommitLike, LogFn, ReleaseTaskPatch } from './shared.ts'
import type { ReleaseTask } from '../core/records.ts'

/** The HTML comment markers delimiting the release-notes block in a version PR description. */
export const RELEASE_NOTES_START_MARKER = '<!-- superagent:release-notes:start -->'
export const RELEASE_NOTES_END_MARKER = '<!-- superagent:release-notes:end -->'

/** Release notes for one release: the tag heading and every commit subject since the previous tag. */
export function releaseNotes({ tag, commits = [] }: { tag: string; commits?: readonly CommitLike[] }): string {
  const lines = [`## ${tag}`, '']
  for (const commit of commits) {
    const message = commitMessage(commit)
    const subject = parseConventionalCommit(message).subject || String(message).split('\n')[0].trim()
    if (subject) lines.push(`- ${subject}`)
  }
  return lines.join('\n').trim() + '\n'
}

/**
 * The release-notes block a version-PR Worker writes between the start and end
 * markers, trimmed; `null` when the markers are missing, unclosed or the block
 * is blank. Only the first complete block counts.
 */
export function extractReleaseNotes(body: string | null | undefined): string | null {
  const text = String(body ?? '')
  const start = text.indexOf(RELEASE_NOTES_START_MARKER)
  if (start === -1) return null
  const end = text.indexOf(RELEASE_NOTES_END_MARKER, start + RELEASE_NOTES_START_MARKER.length)
  if (end === -1) return null
  const block = text.slice(start + RELEASE_NOTES_START_MARKER.length, end).trim()
  return block === '' ? null : block
}

/**
 * Merge the version PR's description into the task's release notes: a block
 * between the markers wins (`notesSource: 'pr'`); when it is missing or blank
 * the generated commit-title notes (`generatedNotes`) are kept and the
 * fallback is recorded, never blocking the release.
 */
export function applyPrNotes(task: ReleaseTask, prBody: string | null | undefined, log: LogFn): ReleaseTaskPatch {
  const block = extractReleaseNotes(prBody)
  if (block) {
    if (task.notes === block && task.notesSource === 'pr' && task.notesFallback !== true) return {}
    return { notes: block, notesSource: 'pr', notesFallback: undefined }
  }
  const fallback = task.generatedNotes ?? task.notes
  const firstFallback = task.notesFallback !== true
  const patch: ReleaseTaskPatch = {
    ...(fallback !== undefined && task.notes !== fallback ? { notes: fallback } : {}),
    ...(task.notesSource !== 'commits' ? { notesSource: 'commits' } : {}),
    ...(firstFallback ? { notesFallback: true } : {}),
  }
  if (firstFallback) {
    log(`release ${task.taskId}: version PR description has no release-notes block; using generated notes`)
  }
  return patch
}
