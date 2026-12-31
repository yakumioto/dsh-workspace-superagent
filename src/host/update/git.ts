// The two Git-side facts the updater reads: the remote `HEAD` commit that
// `git ls-remote` reports, and the `vX.Y.Z` tag → commit map from the GitHub
// tags API (used to tell which Releases belong to the commits being installed).
import { field } from './payload.ts'

/** The commit `git ls-remote <url> HEAD` reports, or null. */
export function headFromLsRemote(stdout: unknown): string | null {
  if (typeof stdout !== 'string') return null
  const match = /^([0-9a-f]{40})[ \t]+HEAD\r?$/m.exec(stdout)
  return match ? match[1] : null
}

/** Map strict `vX.Y.Z` tag names to their commit SHA from the GitHub tags list. */
export function versionTagsFromList(tags: unknown): Map<string, string> {
  const map = new Map<string, string>()
  for (const tag of Array.isArray(tags) ? tags : []) {
    const name = String(field(tag, 'name') ?? '')
    const sha = String(field(field(tag, 'commit'), 'sha') ?? '')
    if (/^v\d+\.\d+\.\d+$/.test(name) && /^[0-9a-f]{40}$/.test(sha)) map.set(name, sha)
  }
  return map
}
