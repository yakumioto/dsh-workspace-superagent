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
export const PACKAGE_NAME = '@local/dsh-workspace-superagent'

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
        state = {
          ...state,
          current,
          latest,
          // An unknown installed commit (no lockfile record) still allows an
          // update to the remote HEAD.
          available: latest !== current,
          checkedAt,
          error: current === null ? 'installed-commit-unknown' : null,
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
      state = { ...state, current, latest: current, available: false, checkedAt: now(), error: null }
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
