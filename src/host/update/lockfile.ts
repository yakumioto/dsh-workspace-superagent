// What pnpm recorded for this plugin in the profile's lockfile, and what a
// `package.json` text says about its own version.
//
// The lockfile is read as text, not as YAML: the only facts needed are the
// `specifier`/`version` lines of one dependency, and pnpm writes one entry per
// importer package. A Git install records the resolved commit in the version
// URL, an npm install records the resolved version.
import { normalizeVersion } from '../release/release.ts'
import { field, parseJson } from './payload.ts'

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function lockEntryOf(lockText: string, packageName: string): string | null {
  if (packageName === '') return null
  // A Windows checkout or pnpm-workspace run can write CRLF lockfiles.
  const text = lockText.replace(/\r\n/g, '\n')
  const entry = new RegExp(
    `^[ \\t]*['"]?${escapeRegExp(packageName)}['"]?:[ \\t]*\\n(?:[ \\t]+(?:specifier|version):[^\\n]*\\n?)+`,
    'm',
  ).exec(text)
  return entry ? entry[0] : null
}

/**
 * The commit pnpm resolved for one dependency in the profile's lockfile, or
 * null when the lockfile records no Git resolution for it.
 */
export function commitFromLock(lockText: string, packageName: string): string | null {
  const entry = lockEntryOf(lockText, packageName)
  if (!entry) return null
  const commit = /([0-9a-f]{40})/.exec(entry)
  return commit ? commit[1] : null
}

/**
 * The strict X.Y.Z version pnpm resolved for one dependency in the profile's
 * lockfile, or null when the lockfile records no npm version for it.
 */
export function versionFromLock(lockText: string, packageName: string): string | null {
  const entry = lockEntryOf(lockText, packageName)
  if (!entry) return null
  const line = /^[ \t]+version:[ \t]*(.+?)[ \t]*$/m.exec(entry)
  if (!line) return null
  const raw = line[1].replace(/^['"]|['"]$/g, '')
  const match = /^(\d+\.\d+\.\d+)(?:\(|$)/.exec(raw)
  return match ? normalizeVersion(match[1]) : null
}

/** The strict X.Y.Z version recorded in a `package.json` text, or null. */
export function versionFromPackageJson(text: unknown): string | null {
  const version = field(parseJson(String(text ?? '')), 'version')
  return typeof version === 'string' ? normalizeVersion(version) : null
}
