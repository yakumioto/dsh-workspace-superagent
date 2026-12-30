// @ts-nocheck
// Plugin self-update: detect whether the Git or npm registry source this
// plugin was installed from has a newer commit/version, and apply it through
// DSH's own plugin command plus the host's HMR profile reconciliation.
//
// The plugin is installed in a profile either as a floating
// `github:owner/repo` dependency or as an npm version range. DSH's own
// `updateBundle` only updates registry packages and commit-pinned Git copies,
// so this module asks `git ls-remote` / the npm registry for the latest
// commit/version, compares it with the installed commit/version recorded in
// the profile's pnpm lockfile, and updates the dependency with
// `dsh plugin --profile <name>`: Git re-resolves with `update`, while npm
// installs the detected target version with `add <name>@<version> --save-exact`
// so the profile's old version range (including an exact version) cannot pin
// pnpm to the installed version.
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { redact } from './util/redact.ts'
import { compareVersions, normalizeVersion } from './release/release.ts'

export const DEFAULT_UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000

/** This plugin's package name in the profile manifest. */
export const PACKAGE_NAME = '@yakumioto/dsh-workspace-superagent'

/** The default npm registry queried for the latest published version. */
export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org'

/** The GitHub repository whose Release notes describe an npm update. */
export const DEFAULT_NPM_REPOSITORY = 'yakumioto/dsh-workspace-superagent'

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
const NPM_DIST_TAG = /^[A-Za-z][A-Za-z0-9._-]*$/
const NPM_VERSION_TOKEN = /^(?:\^|~|>=|<=|>|<|=)?v?(?:\d+|x|\*)(?:\.(?:\d+|x|\*)){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

const NPM_OPERATOR = /^(?:\^|~|>=|<=|>|<|=)$/

/** The dist-tag an npm specifier names, or null when it is a version range. */
function npmDistTag(value) {
  if (!NPM_DIST_TAG.test(value)) return null
  if (value.includes(' ') || value.includes('||')) return null
  return value
}

/** True for an npm version range (`^0.16.2`, `>= 0.16.2 < 0.17.0`, `0.16.2`). */
function isNpmRange(value) {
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
    const tokens = []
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

/**
 * Parse the profile dependency spec of this plugin into the update source it
 * names. Only a floating Git source or an npm version range is updatable: a
 * `link:`/`file:` install, a commit-pinned `#ref` and anything else return
 * null.
 */
export function parseSource(spec) {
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

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function lockEntryOf(lockText, packageName) {
  if (typeof lockText !== 'string' || typeof packageName !== 'string' || packageName === '') return null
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
export function commitFromLock(lockText, packageName) {
  const entry = lockEntryOf(lockText, packageName)
  if (!entry) return null
  const commit = /([0-9a-f]{40})/.exec(entry)
  return commit ? commit[1] : null
}

/**
 * The strict X.Y.Z version pnpm resolved for one dependency in the profile's
 * lockfile, or null when the lockfile records no npm version for it.
 */
export function versionFromLock(lockText, packageName) {
  const entry = lockEntryOf(lockText, packageName)
  if (!entry) return null
  const line = /^[ \t]+version:[ \t]*(.+?)[ \t]*$/m.exec(entry)
  if (!line) return null
  const raw = line[1].replace(/^['"]|['"]$/g, '')
  const match = /^(\d+\.\d+\.\d+)(?:\(|$)/.exec(raw)
  return match ? normalizeVersion(match[1]) : null
}

/** The commit `git ls-remote <url> HEAD` reports, or null. */
export function headFromLsRemote(stdout) {
  if (typeof stdout !== 'string') return null
  const match = /^([0-9a-f]{40})[ \t]+HEAD\r?$/m.exec(stdout)
  return match ? match[1] : null
}

/** The strict X.Y.Z version recorded in a `package.json` text, or null. */
export function versionFromPackageJson(text) {
  let data
  try { data = JSON.parse(String(text ?? '')) } catch { return null }
  return typeof data?.version === 'string' ? normalizeVersion(data.version) : null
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
 * `package.json` (falling back to the tag), and the official GitHub Release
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

/** The registry metadata URL for one package name, for a base registry URL. */
export function registryMetadataUrl(registry, name) {
  const base = String(registry ?? DEFAULT_NPM_REGISTRY).replace(/\/+$/, '')
  return `${base}/${String(name).replace(/^\/+/, '')}`
}

/**
 * The strict stable version a registry metadata document publishes for one
 * dist-tag, or null when the document names no stable version for it.
 */
export function latestFromRegistry(body, tag = 'latest') {
  const parsed = parseJson(body)
  const tags = parsed?.['dist-tags']
  if (!tags || typeof tags !== 'object') return null
  return normalizeVersion(tags[tag])
}

/** The published GitHub Releases of a repository, or null when the lookup fails. */
export function publishedReleases({
  run, repository, cwd, ghCommand = 'gh', log = () => {},
}) {
  if (typeof repository !== 'string' || repository === '') return Promise.resolve(null)
  return (async () => {
    try {
      const result = await run(
        [ghCommand, 'api', `repos/${repository}/releases?per_page=100`],
        { cwd, timeoutMs: 30000 },
      )
      if (result.code !== 0) throw new Error(tail(result.stderr || result.stdout) || 'gh api failed')
      const releases = parseJson(result.stdout)
      return (Array.isArray(releases) ? releases : []).filter(release => release && release.draft !== true)
    } catch (error) {
      log(`update info: ${redact(tail(String(error?.message ?? error)))}`)
      return null
    }
  })()
}

/**
 * Read the Release notes of an npm update: every published GitHub Release
 * whose tag is a strict version above the installed one and at most the
 * latest one. Every lookup is best effort; failures leave the notes null.
 */
export async function describeNpmUpdate({
  run, repository = DEFAULT_NPM_REPOSITORY, current, latest, cwd, ghCommand = 'gh', log = () => {},
}) {
  const info = emptyUpdateDetails()
  info.version = latest ?? null
  const releases = await publishedReleases({ run, repository, cwd, ghCommand, log })
  if (releases === null) return info
  const inRange = releases.filter(release => {
    const version = normalizeVersion(String(release?.tag_name ?? ''))
    if (!version) return false
    if (latest && compareVersions(version, latest) > 0) return false
    return current ? compareVersions(version, current) > 0 : true
  })
  const parts = inRange.map(releaseText).filter(Boolean)
  if (parts.length > 0) {
    info.notes = parts.join('\n\n')
    if (info.notes.length > MAX_NOTES_LENGTH) info.notes = `${info.notes.slice(0, MAX_NOTES_LENGTH)}…`
    info.notesSource = 'release'
  }
  return info
}

/**
 * The DSH CLI invocation to spawn for a `dsh plugin` command. When this
 * process was started through the DSH entry (`.../lib/bin.js`, `bin` or
 * `dsh`), run that same entry with `process.execPath`: on Windows the Node
 * executable plus an absolute script path is spawnable, while a bare `dsh`
 * would resolve to an npm `.cmd` shim that a direct spawn cannot start.
 */
export function defaultDshCommand(argv = process.argv, platform = process.platform, env = process.env) {
  const entry = argv[1]
  if (typeof entry === 'string' && /(?:^|[\\/])(?:bin\.js|bin|dsh)$/.test(entry)) {
    return [process.execPath, resolve(entry)]
  }
  // DSH Desktop starts its host from .../dsh-desktop-host/lib/index.js inside
  // the application. The installation ships a CLI beside it (lib/cli.js) that
  // is the carrier allowed to manage Desktop's reserved profile and that runs
  // with the bundled package manager; launch it through the Electron
  // executable in Node mode, as Desktop's own `dsh` launcher does.
  if (typeof entry === 'string') {
    const desktopHost = /^(.*[\\/]node_modules[\\/]@deepseek-ai[\\/]dsh-desktop-host[\\/]lib[\\/])(?:index|cli)\.js$/.exec(entry)
    if (desktopHost) return [process.execPath, '--expose-internals', `${desktopHost[1]}cli.js`]
  }
  // On Windows a bare `dsh` is an npm `.cmd` shim that a direct spawn cannot
  // start; let cmd.exe resolve it instead.
  if (platform === 'win32') return [env.ComSpec || 'cmd.exe', '/d', '/s', '/c', 'dsh']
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
 * @param {() => string} [options.readInstalled] reads the installed package manifest
 * @param {() => Promise<object>} [options.reload] reloads the plugin's new files
 * @param {() => boolean} [options.isBusy] whether a Run or Session turn is active
 * @param {() => Promise<void>} [options.waitForIdle] resolves when none is active
 * @param {(line: string) => void} [options.log]
 * @param {number} [options.checkIntervalMs]
 * @param {() => string} [options.now]
 * @param {string} [options.dshHome] DSH home directory, forwarded as DSH_HOME
 * @param {typeof fetch} [options.fetchImpl] fetch implementation for the registry metadata read
 * @param {string | (() => string | undefined)} [options.registry] npm registry base URL, or a getter
 *   for the current one: the setting is volatile, so a saved change applies without a reload (issue #218)
 * @param {string} [options.npmRepository] GitHub repository for npm Release notes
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
    readInstalled = () => {
      try { return readFileSync(join(profileDir, 'node_modules', name, 'package.json'), 'utf8') } catch { return '' }
    },
    reload = async () => ({ reloaded: false, restartRequired: true }),
    isBusy = () => false,
    waitForIdle = async () => {},
    log = () => {},
    checkIntervalMs = DEFAULT_UPDATE_CHECK_INTERVAL_MS,
    now = () => new Date().toISOString(),
    dshHome,
    ghCommand = 'gh',
    fetchImpl = fetch,
    registry = DEFAULT_NPM_REGISTRY,
    npmRepository = DEFAULT_NPM_REPOSITORY,
  } = options
  // The registry may be retuned while the plugin runs, so it is resolved at
  // each metadata read rather than captured once.
  const currentRegistry = () => {
    const value = typeof registry === 'function' ? registry() : registry
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : DEFAULT_NPM_REGISTRY
  }
  const parsed = parseSource(source)
  let state = {
    supported: parsed !== null,
    kind: parsed?.kind ?? null,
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
  // A new version installed while a Run or Session turn was active: the
  // reload waits for the idle window instead of cancelling that work.
  let pendingReload = null
  let pendingToken = 0

  function snapshot() {
    return { ...state, pendingReload: pendingReload === null ? null : { ...pendingReload } }
  }

  /** Wait until nothing is running, then reload once if the pending install is still current. */
  function deferReload(installed) {
    const token = ++pendingToken
    pendingReload = { installed, at: now() }
    log(`plugin update: installed ${installed ?? 'the new version'}, deferring the reload until active Runs and Session turns end`)
    const stale = () => token !== pendingToken || pendingReload === null
    void (async () => {
      try {
        for (;;) {
          while (isBusy()) {
            if (stale()) return
            await waitForIdle()
          }
          if (stale()) return
          const result = await reload()
          if (stale()) return
          // Work started before the reload could run: stay pending and wait
          // for the next idle window instead of reloading into that work.
          if (result?.deferred === true) continue
          pendingReload = null
          if (result?.restartRequired === true) log('plugin update: deferred reload requires a DSH restart')
          return
        }
      } catch (error) {
        if (!stale()) pendingReload = null
        log(`plugin update: deferred reload failed: ${redact(String(error?.message ?? error))}`)
      }
    })()
  }

  /** The installed npm version: lockfile first, then the installed manifest. */
  function installedVersion() {
    const locked = versionFromLock(readLock(), name)
    if (locked !== null) return locked
    const manifest = parseJson(readInstalled())
    return typeof manifest?.version === 'string' ? normalizeVersion(manifest.version) : null
  }

  /** Read the latest published version from the npm registry over HTTP and compare with the installed one. */
  async function checkNpm(checkedAt, current) {
    const url = registryMetadataUrl(currentRegistry(), name)
    let response
    try {
      response = await fetchImpl(url, {
        headers: { accept: 'application/vnd.npm.install-v1+json' },
        signal: AbortSignal.timeout(30000),
      })
    } catch (error) {
      throw new Error(`npm registry request ${url} failed: ${tail(String(error?.message ?? error))}`)
    }
    const body = await response.text().catch(() => '')
    if (!response.ok) {
      throw new Error(`npm registry ${url} answered HTTP ${response.status}${body.trim() === '' ? '' : `: ${tail(body, 200)}`}`)
    }
    const latest = latestFromRegistry(body, parsed.tag)
    if (latest === null) {
      throw new Error(`npm registry returned no stable version for dist-tag ${parsed.tag}: ${tail(body) || 'empty response'}`)
    }
    const available = current === null || compareVersions(latest, current) > 0
    let details = emptyUpdateDetails()
    if (available) {
      details = await describeNpmUpdate({
        run, repository: npmRepository, current, latest, cwd: profileDir, ghCommand, log,
      })
    }
    state = {
      ...state,
      current,
      latest,
      available,
      checkedAt,
      error: current === null ? 'installed-version-unknown' : null,
      ...details,
    }
    log(`update check: current ${current ?? 'unknown'}, latest ${latest}`)
  }

  /** Ask the remote repository for its HEAD and compare with the installed commit. */
  function check() {
    if (!parsed) return Promise.resolve(snapshot())
    if (checkInFlight) return checkInFlight
    checkInFlight = (async () => {
      const checkedAt = now()
      // The installed version/commit is a local fact: report it even when the
      // network check fails.
      let current = null
      let currentKnown = false
      try {
        current = parsed.kind === 'npm' ? installedVersion() : commitFromLock(readLock(), name)
        currentKnown = true
        if (parsed.kind === 'npm') {
          await checkNpm(checkedAt, current)
          return snapshot()
        }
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
        state = {
          ...state,
          ...(currentKnown ? { current } : {}),
          latest: null,
          available: false,
          checkedAt,
          error: redact(tail(String(error?.message ?? error)) || 'update check failed'),
          ...emptyUpdateDetails(),
        }
        log(`update check failed: ${state.error}`)
      }
      return snapshot()
    })().finally(() => { checkInFlight = null })
    return checkInFlight
  }

  /** Install the detected remote commit/version and reload the plugin. */
  function update() {
    if (updateInFlight) return updateInFlight
    updateInFlight = (async () => {
      await check()
      if (!parsed) return { updated: false, reason: 'unsupported' }
      if (state.error !== null && state.error !== 'installed-commit-unknown' && state.error !== 'installed-version-unknown') {
        return { updated: false, reason: 'check-failed', message: state.error }
      }
      if (!state.available) return { updated: false, reason: 'up-to-date' }
      const target = state.latest
      // The dsh CLI resolves its profile from DSH_HOME; pass the home this
      // plugin runs under so the child updates the same profile. Under DSH
      // Desktop the CLI is the Electron executable run as Node, which only
      // takes a script when this flag is set.
      const electronNode = process.versions?.electron !== undefined && dshCommand[0] === process.execPath
      const env = {
        CI: 'true',
        ...(electronNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        ...(typeof dshHome === 'string' && dshHome !== '' ? { DSH_HOME: dshHome } : {}),
      }
      const args = parsed.kind === 'npm'
        ? ['add', `${name}@${target}`, '--save-exact']
        : ['update', name]
      const result = await run(
        [...dshCommand, 'plugin', '--profile', profileName, ...args],
        { cwd: profileDir, timeoutMs: 10 * 60 * 1000, env },
      )
      if (result.code !== 0) {
        const message = redact(tail(result.stderr || result.stdout)) || 'dsh plugin command failed'
        log(`plugin update failed: ${message}`)
        return { updated: false, reason: 'command-failed', message }
      }
      const previous = state.current
      const current = parsed.kind === 'npm' ? installedVersion() : commitFromLock(readLock(), name)
      // The command exited cleanly but the profile still resolves to the
      // installed commit/version (or, for npm, not to the target version): the
      // update did not apply.
      const reached = parsed.kind === 'npm' ? current !== null && current === target : current !== null
      if (!reached || (previous !== null && current === previous)) {
        state = { ...state, checkedAt: now() }
        return { updated: false, reason: 'unchanged' }
      }
      state = {
        ...state,
        current, latest: current, available: false, checkedAt: now(), error: null,
        ...emptyUpdateDetails(),
      }
      let reloadResult
      if (isBusy()) {
        deferReload(current)
        reloadResult = { reloaded: false, pending: true }
      } else {
        // An earlier deferred reload targets an older installed version; this
        // install supersedes it.
        pendingToken += 1
        pendingReload = null
        try {
          reloadResult = await reload()
        } catch (error) {
          reloadResult = { reloaded: false, restartRequired: true, error: String(error?.message ?? error) }
        }
        // Work can start between the busy check and the reload itself; a
        // reload that refused for that reason is deferred, never dropped.
        if (reloadResult?.deferred === true) {
          deferReload(current)
          reloadResult = { reloaded: false, pending: true }
        }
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
    pendingToken += 1
    pendingReload = null
    if (timer === null) return
    clearInterval(timer)
    timer = null
  }

  return { status: snapshot, check, update, start, stop }
}
