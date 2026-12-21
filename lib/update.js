// Plugin self-update: detect whether the Git source this plugin was installed
// from has a newer commit, and apply it through DSH's own plugin command plus
// the host's HMR profile reconciliation.
//
// The plugin is installed in a profile as a floating `github:owner/repo`
// dependency. DSH's own `updateBundle` only updates registry packages and
// commit-pinned Git copies, so this module asks `git ls-remote` for the remote
// HEAD, compares it with the commit recorded in the profile's pnpm lockfile,
// and re-resolves the dependency with `dsh plugin --profile <name> update`.
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { redact } from './util/redact.js'

export const DEFAULT_UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000

/** This plugin's package name in the profile manifest. */
export const PACKAGE_NAME = '@yakumioto/dsh-workspace-superagent'

/** The dependency spec the profile manifest records for one package. */
export function profileSource(profileDir, name) {
  try {
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    const value = manifest?.dependencies?.[name]
    return typeof value === 'string' ? value : null
  } catch {
    return null
  }
}

const SHORTHAND = /^github:([^/\s#]+)\/([^/\s#]+)$/
const HTTPS_SOURCE = /^(?:git\+)?(https:\/\/[^/\s#]+)\/([^/\s#]+)\/([^/\s#]+?)(?:\.git)?\/?$/

/**
 * Parse the profile dependency spec of this plugin into the Git repository it
 * names. Only a floating source is updatable: a `link:`/`file:` install, a
 * commit-pinned `#ref` and anything else return null.
 */
export function parseSource(spec) {
  if (typeof spec !== 'string') return null
  const value = spec.trim()
  if (value === '' || value.includes('#')) return null
  const shorthand = SHORTHAND.exec(value)
  if (shorthand) {
    const [, owner, repo] = shorthand
    return { label: `${owner}/${repo}`, url: `https://github.com/${owner}/${repo.replace(/\.git$/, '')}.git` }
  }
  const https = HTTPS_SOURCE.exec(value)
  if (https) {
    const [, host, owner, repo] = https
    return { label: `${owner}/${repo}`, url: `${host}/${owner}/${repo}.git` }
  }
  return null
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * The commit pnpm resolved for one dependency in the profile's lockfile, or
 * null when the lockfile records no Git resolution for it.
 */
export function commitFromLock(lockText, packageName) {
  if (typeof lockText !== 'string' || typeof packageName !== 'string' || packageName === '') return null
  const entry = new RegExp(
    `^[ \\t]*['"]?${escapeRegExp(packageName)}['"]?:[ \\t]*\\n(?:[ \\t]+(?:specifier|version):[^\\n]*\\n?)+`,
    'm',
  ).exec(lockText)
  if (!entry) return null
  const commit = /([0-9a-f]{40})/.exec(entry[0])
  return commit ? commit[1] : null
}

/** The commit `git ls-remote <url> HEAD` reports, or null. */
export function headFromLsRemote(stdout) {
  if (typeof stdout !== 'string') return null
  const match = /^([0-9a-f]{40})[ \t]+HEAD$/m.exec(stdout)
  return match ? match[1] : null
}

/** The version recorded in a package.json text, or null. */
export function versionFromPackageJson(text) {
  const version = parseJson(text)?.version
  return typeof version === 'string' && version.trim() !== '' ? version.trim() : null
}

/** Map strict `vX.Y.Z` tag names to their commit SHA from the GitHub tags list. */
export function versionTagsFromList(tags) {
  const map = new Map()
  for (const tag of Array.isArray(tags) ? tags : []) {
    const name = String(tag?.name ?? '')
    const sha = String(tag?.commit?.sha ?? '')
    if (/^v\d+\.\d+\.\d+$/.test(name) && /^[0-9a-f]{40}$/.test(sha)) map.set(name, sha)
  }
  return map
}

function parseJson(text) {
  try { return JSON.parse(text ?? '') } catch { return null }
}

/** The update details fields for a snapshot whose remote update is unknown. */
export function emptyUpdateDetails() {
  return { version: null, tag: null, notes: null, notesSource: null }
}

function firstLineOf(text) {
  return String(text ?? '').split('\n').map(line => line.trim()).find(Boolean) ?? ''
}

const MAX_NOTES_LENGTH = 6000

function releaseText(release) {
  const body = String(release?.body ?? '').trim()
  if (body !== '') return body
  const name = String(release?.name ?? '').trim()
  if (name !== '') return name
  return String(release?.tag_name ?? '').trim()
}

/**
 * Read what the remote update changes: the new version from the remote
 * package.json (falling back to the tag), and the official GitHub Release
 * notes between the installed and remote commit (falling back to commit
 * summaries). Every lookup is best effort; failures leave the field null and
 * never fail the update check.
 */
export async function describeUpdate({
  run, repository, current, latest, cwd, ghCommand = 'gh', log = () => {},
}) {
  const info = emptyUpdateDetails()
  if (typeof repository !== 'string' || repository === '') return info

  const ghText = async (path, headers = []) => {
    try {
      const argv = [ghCommand, 'api', path, ...headers.flatMap(header => ['-H', header])]
      const result = await run(argv, { cwd, timeoutMs: 30000 })
      if (result.code !== 0) throw new Error(tail(result.stderr || result.stdout) || 'gh api failed')
      return result.stdout
    } catch (error) {
      log(`update info: ${redact(tail(String(error?.message ?? error)))}`)
      return null
    }
  }

  const hasCompare = typeof current === 'string' && current !== '' && current !== latest
  const [packageText, tagsText, releasesText, compareText] = await Promise.all([
    ghText(`repos/${repository}/contents/package.json?ref=${latest}`, ['Accept: application/vnd.github.raw']),
    ghText(`repos/${repository}/tags?per_page=100`),
    ghText(`repos/${repository}/releases?per_page=100`),
    hasCompare ? ghText(`repos/${repository}/compare/${current}...${latest}`) : Promise.resolve(null),
  ])
  let version = versionFromPackageJson(packageText)

  const tags = versionTagsFromList(parseJson(tagsText))
  const releasesRaw = parseJson(releasesText)
  const releases = (Array.isArray(releasesRaw) ? releasesRaw : [])
    .filter(release => release && release.draft !== true)

  let commitEntries = null
  const range = new Set([latest])
  if (compareText !== null) {
    const compare = parseJson(compareText)
    if (Array.isArray(compare?.commits)) {
      commitEntries = []
      for (const item of compare.commits) {
        const sha = typeof item?.sha === 'string' ? item.sha : null
        if (sha) range.add(sha)
        const line = firstLineOf(item?.commit?.message)
        if (line) commitEntries.push({ sha, line })
      }
    }
  }

  let tagAtLatest = null
  for (const [name, sha] of tags) if (sha === latest) tagAtLatest = name

  if (!version && tagAtLatest) version = tagAtLatest.replace(/^v/, '')
  if (version) version = version.replace(/^v/, '')
  const expectedTag = version ? `v${version}` : null

  const inRange = []
  for (const release of releases) {
    const name = String(release?.tag_name ?? '')
    if (name === '') continue
    const sha = tags.get(name)
    const included = sha ? range.has(sha) : (expectedTag !== null && name === expectedTag)
    if (included) inRange.push(release)
  }

  if (!version && inRange.length > 0) {
    const tag = String(inRange[0].tag_name ?? '')
    version = tag.replace(/^v/, '')
  }
  let tag = null
  if (version) {
    const expectedTag = `v${version}`
    if (tags.has(expectedTag) || inRange.some(release => String(release.tag_name) === expectedTag)) tag = expectedTag
  }

  // Commits merged after the newest Release in range have no release notes
  // yet; list their subjects after the Release notes instead of dropping them.
  let trailing = []
  if (inRange.length > 0 && commitEntries !== null) {
    const newestSha = tags.get(String(inRange[0].tag_name))
    if (newestSha && newestSha !== latest) {
      const index = commitEntries.findIndex(entry => entry.sha === newestSha)
      if (index >= 0) trailing = commitEntries.slice(index + 1).map(entry => entry.line)
    }
  }

  let notes = null
  let notesSource = null
  if (inRange.length > 0) {
    const parts = inRange.map(releaseText).filter(Boolean)
    if (parts.length > 0) {
      notes = parts.join('\n\n') + (trailing.length > 0 ? `\n\n${trailing.map(line => `- ${line}`).join('\n')}` : '')
      notesSource = 'release'
    }
  }
  if (!notes) {
    let lines = commitEntries === null ? null : commitEntries.map(entry => entry.line)
    if (lines === null) {
      const commit = parseJson(await ghText(`repos/${repository}/commits/${latest}`))
      const line = firstLineOf(commit?.commit?.message)
      lines = line ? [line] : []
    }
    if (lines.length > 0) {
      notes = lines.map(line => `- ${line}`).join('\n')
      notesSource = 'commits'
    }
  }
  if (notes !== null && notes.length > MAX_NOTES_LENGTH) notes = `${notes.slice(0, MAX_NOTES_LENGTH)}…`

  return { version, tag, notes, notesSource }
}

/** The DSH CLI invocation to spawn for a `dsh plugin` command. */
export function defaultDshCommand() {
  const entry = process.argv[1]
  if (typeof entry === 'string' && /(?:^|[\\/])(?:bin\.js|bin|dsh)$/.test(entry)) {
    return [process.execPath, resolve(entry)]
  }
  return ['dsh']
}

function tail(text, limit = 800) {
  const trimmed = String(text ?? '').trim()
  return trimmed.length > limit ? trimmed.slice(-limit) : trimmed
}

/**
 * Build the plugin updater.
 *
 * @param {object} options
 * @param {string} options.name installed package name
 * @param {string} options.source profile dependency spec of the package
 * @param {string} options.profileDir profile directory
 * @param {string} options.profileName profile name for `dsh plugin --profile`
 * @param {string[]} [options.dshCommand] CLI argv prefix for `dsh plugin`
 * @param {(argv: string[], options?: object) => Promise<{code: number, stdout?: string, stderr?: string}>} options.run command runner
 * @param {() => string} [options.readLock] reads the profile pnpm-lock.yaml
 * @param {() => Promise<object>} [options.reload] reloads the plugin's new files
 * @param {(line: string) => void} [options.log]
 * @param {number} [options.checkIntervalMs]
 * @param {() => string} [options.now]
 * @param {string} [options.dshHome] DSH home directory, forwarded as DSH_HOME
 */
export function createPluginUpdater(options) {
  const {
    name,
    source,
    profileDir,
    profileName,
    dshCommand = defaultDshCommand(),
    run,
    readLock = () => {
      try { return readFileSync(join(profileDir, 'pnpm-lock.yaml'), 'utf8') } catch { return '' }
    },
    reload = async () => ({ reloaded: false, restartRequired: true }),
    log = () => {},
    checkIntervalMs = DEFAULT_UPDATE_CHECK_INTERVAL_MS,
    now = () => new Date().toISOString(),
    dshHome,
    ghCommand = 'gh',
  } = options
  const parsed = parseSource(source)
  let state = {
    supported: parsed !== null,
    repository: parsed?.label ?? '',
    current: null,
    latest: null,
    available: false,
    checkedAt: null,
    error: null,
    ...emptyUpdateDetails(),
  }
  let checkInFlight = null
  let updateInFlight = null
  let timer = null

  function snapshot() {
    return { ...state }
  }

  /** Ask the remote repository for its HEAD and compare with the installed commit. */
  function check() {
    if (!parsed) return Promise.resolve(snapshot())
    if (checkInFlight) return checkInFlight
    checkInFlight = (async () => {
      const checkedAt = now()
      try {
        const current = commitFromLock(readLock(), name)
        const result = await run(['git', 'ls-remote', parsed.url, 'HEAD'], { cwd: profileDir, timeoutMs: 30000 })
        const latest = result.code === 0 ? headFromLsRemote(result.stdout) : null
        if (result.code !== 0 || latest === null) {
          throw new Error(tail(result.stderr || result.stdout) || 'git ls-remote failed')
        }
        const available = latest !== current
        let details = emptyUpdateDetails()
        if (available && parsed.url.startsWith('https://github.com/')) {
          details = await describeUpdate({
            run, repository: parsed.label, current, latest, cwd: profileDir, ghCommand, log,
          })
        }
        state = {
          ...state,
          current,
          latest,
          // An unknown installed commit (no lockfile record) still allows an
          // update to the remote HEAD.
          available,
          checkedAt,
          error: current === null ? 'installed-commit-unknown' : null,
          ...details,
        }
        log(`update check: current ${current ?? 'unknown'}, latest ${latest}`)
      } catch (error) {
        state = { ...state, checkedAt, error: redact(tail(String(error?.message ?? error)) || 'update check failed') }
        log(`update check failed: ${state.error}`)
      }
      return snapshot()
    })().finally(() => { checkInFlight = null })
    return checkInFlight
  }

  /** Re-resolve the dependency to the newest remote commit and reload the plugin. */
  function update() {
    if (updateInFlight) return updateInFlight
    updateInFlight = (async () => {
      await check()
      if (!parsed) return { updated: false, reason: 'unsupported' }
      if (state.error !== null && state.error !== 'installed-commit-unknown') {
        return { updated: false, reason: 'check-failed', message: state.error }
      }
      if (!state.available) return { updated: false, reason: 'up-to-date' }
      const target = state.latest
      // The dsh CLI resolves its profile from DSH_HOME; pass the home this
      // plugin runs under so the child updates the same profile.
      const env = { CI: 'true', ...(typeof dshHome === 'string' && dshHome !== '' ? { DSH_HOME: dshHome } : {}) }
      const result = await run(
        [...dshCommand, 'plugin', '--profile', profileName, 'update', name],
        { cwd: profileDir, timeoutMs: 10 * 60 * 1000, env },
      )
      if (result.code !== 0) {
        const message = redact(tail(result.stderr || result.stdout)) || 'dsh plugin update failed'
        log(`plugin update failed: ${message}`)
        return { updated: false, reason: 'command-failed', message }
      }
      const previous = state.current
      const current = commitFromLock(readLock(), name)
      if (current === null || (previous !== null && current === previous)) {
        // The command exited cleanly but the profile still resolves to the
        // installed commit: the update did not apply.
        state = { ...state, checkedAt: now() }
        return { updated: false, reason: 'unchanged' }
      }
      state = {
        ...state,
        current, latest: current, available: false, checkedAt: now(), error: null,
        ...emptyUpdateDetails(),
      }
      let reloadResult
      try {
        reloadResult = await reload()
      } catch (error) {
        reloadResult = { reloaded: false, restartRequired: true, error: String(error?.message ?? error) }
      }
      log(`plugin update: now ${current}`)
      return { updated: true, current, latest: target, reload: reloadResult ?? { reloaded: false, restartRequired: true } }
    })().finally(() => { updateInFlight = null })
    return updateInFlight
  }

  /** Begin the periodic check; the first check runs immediately. */
  function start() {
    if (timer !== null || !parsed) return
    const interval = Number(checkIntervalMs)
    if (!(interval > 0)) return
    void check()
    timer = setInterval(() => { void check() }, interval)
    timer.unref?.()
  }

  function stop() {
    if (timer === null) return
    clearInterval(timer)
    timer = null
  }

  return { status: snapshot, check, update, start, stop }
}
