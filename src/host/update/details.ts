// The shape one update check reports about the remote side, plus the reading of
// a GitHub Release payload it is built from.
//
// Both descriptions — the Git-commit one and the npm one — report the same four
// fields and read the same Release objects, so the shape and that reading live
// together here rather than inside either description. The client page depends
// on the four fields being the same on both paths.
import { field } from './payload.ts'

/** Where a set of notes came from: GitHub Releases or bare commit subjects. */
export type NotesSource = 'release' | 'commits'

/** The version/tag/notes one update check reports. */
export interface UpdateDetails {
  version: string | null
  tag: string | null
  notes: string | null
  notesSource: NotesSource | null
}

/** The longest notes text reported; anything past it is cut with an ellipsis. */
const MAX_NOTES_LENGTH = 6000

/** The update details fields for a snapshot whose remote update is unknown. */
export function emptyUpdateDetails(): UpdateDetails {
  return { version: null, tag: null, notes: null, notesSource: null }
}

/** Trim one notes text to the reported length, marking the cut. */
export function boundNotes(notes: string): string {
  return notes.length > MAX_NOTES_LENGTH ? `${notes.slice(0, MAX_NOTES_LENGTH)}…` : notes
}

/** The readable text of one GitHub Release: its body, then its name, then its tag. */
export function releaseText(release: unknown): string {
  const body = String(field(release, 'body') ?? '').trim()
  if (body !== '') return body
  const name = String(field(release, 'name') ?? '').trim()
  if (name !== '') return name
  return releaseTagName(release).trim()
}

/** The `tag_name` of one GitHub Release, or an empty string. */
export function releaseTagName(release: unknown): string {
  return String(field(release, 'tag_name') ?? '')
}

/** The published (non-draft) Releases of one parsed `gh api` reply. */
export function publishedOf(parsed: unknown): unknown[] {
  return (Array.isArray(parsed) ? parsed : []).filter(release => Boolean(release) && field(release, 'draft') !== true)
}
