// The plugin's self-update endpoints.
//
// A profile installed from a floating Git source or from npm can update itself
// from the configuration page; a linked or commit-pinned install cannot, and
// answers `update-unsupported`. The updater lives in `../update.ts`; this module
// only maps its outcomes onto the RPC result shape, so the page shows one code
// per condition regardless of which source the install came from.
import { errorMessage, fail, isObject } from './errors.ts'
import type { AdminResult } from './errors.ts'
import type { AdminUpdateOutcome, AdminUpdateSnapshot, AdminUpdaterPort } from './ports.ts'

/** The message an install that cannot update itself reports. */
const UPDATE_UNSUPPORTED = 'This install cannot update itself (not a Git source or npm version).'

/** What `updatePlugin` reports when the command ran but changed nothing. */
const UPDATE_UNCHANGED = 'The update command finished but the installed commit or version did not change.'

/** What a successful `updatePlugin` call returns. */
export type UpdatePluginValue =
  | { updated: true; current: unknown; latest: unknown; reload: unknown; status: AdminUpdateSnapshot }
  | { updated: false; reason: string; status: AdminUpdateSnapshot }

/** What a successful `checkUpdate` call returns. */
export type CheckUpdateValue = unknown

/** The self-update half of the operator operations. */
export interface UpdateViews {
  updateStatus(): AdminUpdateSnapshot
  checkUpdate(): Promise<AdminResult<CheckUpdateValue>>
  updatePlugin(): Promise<AdminResult<UpdatePluginValue>>
}

/** Build the self-update operations over an update getter. */
export function createUpdateViews(updaterOf: () => AdminUpdaterPort | undefined): UpdateViews {
  /** The plugin's update snapshot; unsupported when no updater is wired. */
  function updateStatus(): AdminUpdateSnapshot {
    const updater = updaterOf()
    try {
      const value = typeof updater?.status === 'function' ? updater.status() : undefined
      if (isObject(value)) return value
    } catch {}
    return { supported: false, available: false }
  }

  async function checkUpdate(): Promise<AdminResult<CheckUpdateValue>> {
    const updater = updaterOf()
    if (typeof updater?.check !== 'function') return fail('superagent/update-unsupported', UPDATE_UNSUPPORTED)
    try {
      return { ok: true, value: await updater.check() }
    } catch (error) {
      return fail('superagent/update-failed', errorMessage(error))
    }
  }

  async function updatePlugin(): Promise<AdminResult<UpdatePluginValue>> {
    const updater = updaterOf()
    if (typeof updater?.update !== 'function') return fail('superagent/update-unsupported', UPDATE_UNSUPPORTED)
    let result: AdminUpdateOutcome
    try {
      result = await updater.update()
    } catch (error) {
      return fail('superagent/update-failed', errorMessage(error))
    }
    if (result?.updated === true) {
      return { ok: true, value: { updated: true, current: result.current, latest: result.latest, reload: result.reload ?? null, status: updateStatus() } }
    }
    if (result?.reason === 'up-to-date') {
      return { ok: true, value: { updated: false, reason: 'up-to-date', status: updateStatus() } }
    }
    if (result?.reason === 'unsupported') {
      return fail('superagent/update-unsupported', UPDATE_UNSUPPORTED)
    }
    if (result?.reason === 'unchanged') {
      return fail('superagent/update-failed', UPDATE_UNCHANGED, { reason: 'unchanged' })
    }
    return fail('superagent/update-failed', result?.message ?? 'The plugin update failed.', { reason: result?.reason })
  }

  return { updateStatus, checkUpdate, updatePlugin }
}
