// Where this plugin was installed from, as far as self-update can act on it.
//
// The profile manifest records one dependency spec: a floating Git source
// (`github:owner/repo`, `https://host/owner/repo`), an npm version range or
// dist-tag, or something this module cannot update (`link:`, `file:`,
// `workspace:`, a commit-pinned `#ref`). `profileSource` reads the spec and
// `parseSource` classifies it; every read is defensive because the manifest is
// a file the operator (or pnpm) may rewrite at any time.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { field, parseJson } from './payload.ts'

/** One updatable install source: a floating Git remote or an npm dist-tag. */
export type UpdateSource =
  | { kind: 'git'; label: string; url: string }
  | { kind: 'npm'; tag: string }

const SHORTHAND = /^github:([^/\s#]+)\/([^/\s#]+)$/
const HTTPS_SOURCE = /^(?:git\+)?(https:\/\/[^/\s#]+)\/([^/\s#]+)\/([^/\s#]+?)(?:\.git)?\/?$/
const NPM_DIST_TAG = /^[A-Za-z][A-Za-z0-9._-]*$/
const NPM_VERSION_TOKEN = /^(?:\^|~|>=|<=|>|<|=)?v?(?:\d+|x|\*)(?:\.(?:\d+|x|\*)){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

const NPM_OPERATOR = /^(?:\^|~|>=|<=|>|<|=)$/

/** The dist-tag an npm specifier names, or null when it is a version range. */
function npmDistTag(value: string): string | null {
  if (!NPM_DIST_TAG.test(value)) return null
  if (value.includes(' ') || value.includes('||')) return null
  return value
}

/** True for an npm version range (`^0.16.2`, `>= 0.16.2 < 0.17.0`, `0.16.2`). */
function isNpmRange(value: string): boolean {
  if (npmDistTag(value) !== null) return true
  if (/[:/\\#]/.test(value)) return false
  if (value.startsWith('.') || value.startsWith('/')) return false
  for (const group of value.split('||')) {
    const raw = group.trim().split(/\s+/).filter(Boolean)
    if (raw.length === 0) return false
    if (raw.length === 3 && raw[1] === '-') {
      if (!NPM_VERSION_TOKEN.test(raw[0]) || !NPM_VERSION_TOKEN.test(raw[2])) return false
      continue
    }
    // A comparison operator may be separated from its version by a space.
    const tokens: string[] = []
    for (let i = 0; i < raw.length; i += 1) {
      if (NPM_OPERATOR.test(raw[i]) && i + 1 < raw.length) {
        tokens.push(raw[i] + raw[i + 1])
        i += 1
      } else {
        tokens.push(raw[i])
      }
    }
    if (!tokens.every(token => NPM_VERSION_TOKEN.test(token))) return false
  }
  return true
}

/** The dependency spec the profile manifest records for one package. */
export function profileSource(profileDir: string, name: string): string | null {
  try {
    const manifest = parseJson(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    const value = field(field(manifest, 'dependencies'), name)
    return typeof value === 'string' ? value : null
  } catch {
    return null
  }
}

/**
 * Parse the profile dependency spec of this plugin into the update source it
 * names. Only a floating Git source or an npm version range is updatable: a
 * `link:`/`file:` install, a commit-pinned `#ref` and anything else return
 * null.
 */
export function parseSource(spec: unknown): UpdateSource | null {
  if (typeof spec !== 'string') return null
  const value = spec.trim()
  if (value === '') return null
  // Plain npm ranges and dist-tags contain no colon, slash or `#`.
  if (!/[#:/\\]/.test(value) && isNpmRange(value)) {
    return { kind: 'npm', tag: npmDistTag(value) ?? 'latest' }
  }
  if (value.includes('#')) return null
  const shorthand = SHORTHAND.exec(value)
  if (shorthand) {
    const [, owner, repo] = shorthand
    return { kind: 'git', label: `${owner}/${repo}`, url: `https://github.com/${owner}/${repo.replace(/\.git$/, '')}.git` }
  }
  const https = HTTPS_SOURCE.exec(value)
  if (https) {
    const [, host, owner, repo] = https
    return { kind: 'git', label: `${owner}/${repo}`, url: `${host}/${owner}/${repo}.git` }
  }
  return null
}
