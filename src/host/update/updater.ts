// The updater itself: one periodic check of the source this plugin was
// installed from, and one command that installs the detected commit or version
// through the DSH CLI plus a reload of the plugin.
//
// The module is assembled, never global: `createPluginUpdater` captures every
// effect it needs (the command runner, the clock, the profile paths, the
// reload) so a test builds a complete updater from literals and two updaters
// in one process never share state.
//
// Two behaviours are worth naming because they are easy to lose in a refactor.
// A new version installed while a Run or Session turn is active is *deferred*,
// not dropped: the reload waits for the idle window, and a reload the host
// refuses because work started meanwhile is deferred again rather than
// abandoned. And the registry setting is read at each metadata read instead of
// being captured once, so a saved change applies without a reload.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { compareVersions, normalizeVersion } from '../release/release.ts'
import { redact } from '../util/redact.ts'
import type { CommandOptions, CommandResult } from '../util/command.ts'
import { defaultDshCommand } from './command.ts'
import { DEFAULT_NPM_REGISTRY, DEFAULT_NPM_REPOSITORY, DEFAULT_UPDATE_CHECK_INTERVAL_MS } from './defaults.ts'
import { describeUpdate } from './describe.ts'
import { emptyUpdateDetails } from './details.ts'
import type { UpdateDetails } from './details.ts'
import { headFromLsRemote } from './git.ts'
import { commitFromLock, versionFromLock } from './lockfile.ts'
import { errorText, field, parseJson, tail } from './payload.ts'
import { describeNpmUpdate, latestFromRegistry, registryMetadataUrl } from './registry.ts'
import type { RegistryFetch } from './registry.ts'
import { parseSource } from './sources.ts'

/** The status one check reports, before the pending reload is added. */
export interface PluginUpdaterState extends UpdateDetails {
  /** True when the profile spec names a source this updater can update. */
  supported: boolean
  kind: 'git' | 'npm' | null
  /** `owner/repo` for a Git source, an empty string otherwise. */
  repository: string
  /** The installed commit (Git) or version (npm), when it is known. */
  current: string | null
  /** The remote commit or published version, when the check reached it. */
  latest: string | null
  available: boolean
  checkedAt: string | null
  error: string | null
}

/** A version installed while the plugin was busy, whose reload still has to run. */
export interface PendingReload {
  installed: string | null
  at: string
}

/** The status the configuration page reads. */
export interface PluginUpdaterSnapshot extends PluginUpdaterState {
  pendingReload: PendingReload | null
}

/** What a reload attempt itself reports back to the updater. */
export interface ReloadResult {
  reloaded?: boolean
  restartRequired?: boolean
  /** True when the host refused because a Run or Session turn had started. */
  deferred?: boolean
  error?: string
}

/**
 * The reload outcome one update attempt reports: what the reload said, plus
 * `pending` when the updater deferred it to the next idle window instead.
 */
export interface UpdateReloadOutcome extends ReloadResult {
  pending?: boolean
}

/** What one update attempt reports, in the shape the admin RPC passes through. */
export interface PluginUpdateResult {
  updated: boolean
  reason?: 'unsupported' | 'check-failed' | 'up-to-date' | 'command-failed' | 'unchanged'
  message?: string
  current?: string | null
  latest?: string | null
  reload?: UpdateReloadOutcome
}

/** The updater the plugin entry holds and the configuration page calls. */
export interface PluginUpdater {
  status(): PluginUpdaterSnapshot
  check(): Promise<PluginUpdaterSnapshot>
  update(): Promise<PluginUpdateResult>
  start(): void
  stop(): void
}

/** Every effect the updater runs with, so nothing is read from the process implicitly. */
export interface PluginUpdaterOptions {
  /** Installed package name. */
  name: string
  /** Profile dependency spec of the package. */
  source?: string | null
  /** Profile directory. */
  profileDir: string
  /** Profile name for `dsh plugin --profile`. */
  profileName: string
  /** CLI argv prefix for `dsh plugin`. */
  dshCommand?: readonly string[]
  /** Command runner. */
  run: (argv: readonly string[], options?: CommandOptions) => Promise<CommandResult>
  /** Reads the profile pnpm-lock.yaml. */
  readLock?: () => string
  /** Reads the installed package manifest. */
  readInstalled?: () => string
  /** Reloads the plugin's new files. */
  reload?: () => Promise<ReloadResult>
  /** Whether a Run or Session turn is active. */
  isBusy?: () => boolean
  /** Resolves when none is active. */
  waitForIdle?: () => Promise<void>
  log?: (line: string) => void
  checkIntervalMs?: number
  now?: () => string
  /** DSH home directory, forwarded as DSH_HOME. */
  dshHome?: string
  /** The `gh` executable the Release lookups run. */
  ghCommand?: string
  /** Fetch implementation for the registry metadata read. */
  fetchImpl?: RegistryFetch
  /**
   * npm registry base URL, or a getter for the current one: a getter keeps the
   * value live, so a saved change applies without a reload (issue #218).
   */
  registry?: string | (() => string | undefined)
  /** GitHub repository for npm Release notes. */
  npmRepository?: string
}

/** The timer handle a started updater holds. */
type TimerHandle = ReturnType<typeof setInterval>

/**
 * Build the plugin updater.
 */
export function createPluginUpdater(options: PluginUpdaterOptions): PluginUpdater {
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
    reload = async (): Promise<ReloadResult> => ({ reloaded: false, restartRequired: true }),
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
  const currentRegistry = (): string => {
    const value = typeof registry === 'function' ? registry() : registry
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : DEFAULT_NPM_REGISTRY
  }
  const parsed = parseSource(source)
  let state: PluginUpdaterState = {
    supported: parsed !== null,
    kind: parsed?.kind ?? null,
    repository: parsed?.kind === 'git' ? parsed.label : '',
    current: null,
    latest: null,
    available: false,
    checkedAt: null,
    error: null,
    ...emptyUpdateDetails(),
  }
  let checkInFlight: Promise<PluginUpdaterSnapshot> | null = null
  let updateInFlight: Promise<PluginUpdateResult> | null = null
  let timer: TimerHandle | null = null
  // A new version installed while a Run or Session turn was active: the
  // reload waits for the idle window instead of cancelling that work.
  let pendingReload: PendingReload | null = null
  let pendingToken = 0

  function snapshot(): PluginUpdaterSnapshot {
    return { ...state, pendingReload: pendingReload === null ? null : { ...pendingReload } }
  }

  /** Wait until nothing is running, then reload once if the pending install is still current. */
  function deferReload(installed: string | null): void {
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
        log(`plugin update: deferred reload failed: ${redact(errorText(error))}`)
      }
    })()
  }

  /** The installed npm version: lockfile first, then the installed manifest. */
  function installedVersion(): string | null {
    const locked = versionFromLock(readLock(), name)
    if (locked !== null) return locked
    const version = field(parseJson(readInstalled()), 'version')
    return typeof version === 'string' ? normalizeVersion(version) : null
  }

  /** Read the latest published version from the npm registry over HTTP and compare with the installed one. */
  async function checkNpm(checkedAt: string, current: string | null, tag: string): Promise<void> {
    const url = registryMetadataUrl(currentRegistry(), name)
    let response: Awaited<ReturnType<RegistryFetch>>
    try {
      response = await fetchImpl(url, {
        headers: { accept: 'application/vnd.npm.install-v1+json' },
        signal: AbortSignal.timeout(30000),
      })
    } catch (error) {
      throw new Error(`npm registry request ${url} failed: ${tail(errorText(error))}`)
    }
    const body = await response.text().catch(() => '')
    if (!response.ok) {
      throw new Error(`npm registry ${url} answered HTTP ${response.status}${body.trim() === '' ? '' : `: ${tail(body, 200)}`}`)
    }
    const latest = latestFromRegistry(body, tag)
    if (latest === null) {
      throw new Error(`npm registry returned no stable version for dist-tag ${tag}: ${tail(body) || 'empty response'}`)
    }
    const available = current === null || compareVersions(latest, current) > 0
    let details: UpdateDetails = emptyUpdateDetails()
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
  function check(): Promise<PluginUpdaterSnapshot> {
    if (!parsed) return Promise.resolve(snapshot())
    if (checkInFlight) return checkInFlight
    const target = parsed
    checkInFlight = (async () => {
      const checkedAt = now()
      // The installed version/commit is a local fact: report it even when the
      // network check fails.
      let current: string | null = null
      let currentKnown = false
      try {
        current = target.kind === 'npm' ? installedVersion() : commitFromLock(readLock(), name)
        currentKnown = true
        if (target.kind === 'npm') {
          await checkNpm(checkedAt, current, target.tag)
          return snapshot()
        }
        const result = await run(['git', 'ls-remote', target.url, 'HEAD'], { cwd: profileDir, timeoutMs: 30000 })
        const latest = result.code === 0 ? headFromLsRemote(result.stdout) : null
        if (result.code !== 0 || latest === null) {
          throw new Error(tail(result.stderr || result.stdout) || 'git ls-remote failed')
        }
        const available = latest !== current
        let details: UpdateDetails = emptyUpdateDetails()
        if (available && target.url.startsWith('https://github.com/')) {
          details = await describeUpdate({
            run, repository: target.label, current, latest, cwd: profileDir, ghCommand, log,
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
          error: redact(tail(errorText(error)) || 'update check failed'),
          ...emptyUpdateDetails(),
        }
        log(`update check failed: ${state.error}`)
      }
      return snapshot()
    })().finally(() => { checkInFlight = null })
    return checkInFlight
  }

  /** Install the detected remote commit/version and reload the plugin. */
  function update(): Promise<PluginUpdateResult> {
    if (updateInFlight) return updateInFlight
    updateInFlight = (async (): Promise<PluginUpdateResult> => {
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
      const electronNode = process.versions.electron !== undefined && dshCommand[0] === process.execPath
      const env: Record<string, string> = {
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
      let reloadResult: UpdateReloadOutcome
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
          reloadResult = { reloaded: false, restartRequired: true, error: errorText(error) }
        }
        // Work can start between the busy check and the reload itself; a
        // reload that refused for that reason is deferred, never dropped.
        if (reloadResult?.deferred === true) {
          deferReload(current)
          reloadResult = { reloaded: false, pending: true }
        }
      }
      log(`plugin update: now ${current}`)
      return { updated: true, current, latest: target, reload: reloadResult }
    })().finally(() => { updateInFlight = null })
    return updateInFlight
  }

  /** Begin the periodic check; the first check runs immediately. */
  function start(): void {
    if (timer !== null || !parsed) return
    const interval = Number(checkIntervalMs)
    if (!(interval > 0)) return
    void check()
    timer = setInterval(() => { void check() }, interval)
    timer.unref?.()
  }

  function stop(): void {
    pendingToken += 1
    pendingReload = null
    if (timer === null) return
    clearInterval(timer)
    timer = null
  }

  return { status: snapshot, check, update, start, stop }
}
