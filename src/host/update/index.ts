// Entry of the self-update module: one name per module, re-exported so callers
// see the same twenty-odd exports the earlier single-file module offered.
//
// The split follows the question each module answers instead of the order they
// run in — where the install came from (`sources`), what the profile recorded
// (`lockfile`), what the remote says (`git`, `registry`, `describe`) and what
// the updater does about it (`command`, `updater`) — so a change to one side of
// self-update touches one file. `src/host/update.ts` stays as a compatibility
// entry over this module.
export { DEFAULT_NPM_REGISTRY, DEFAULT_NPM_REPOSITORY, DEFAULT_UPDATE_CHECK_INTERVAL_MS, PACKAGE_NAME } from './defaults.ts'
export { parseSource, profileSource } from './sources.ts'
export type { UpdateSource } from './sources.ts'
export { commitFromLock, versionFromLock, versionFromPackageJson } from './lockfile.ts'
export { headFromLsRemote, versionTagsFromList } from './git.ts'
export { describeUpdate } from './describe.ts'
export { emptyUpdateDetails } from './details.ts'
export type { NotesSource, UpdateDetails } from './details.ts'
export { describeNpmUpdate, latestFromRegistry, publishedReleases, registryMetadataUrl } from './registry.ts'
export type { RegistryFetch } from './registry.ts'
export { defaultDshCommand } from './command.ts'
export { createPluginUpdater } from './updater.ts'
export type {
  PendingReload, PluginUpdateResult, PluginUpdater, PluginUpdaterOptions,
  PluginUpdaterSnapshot, PluginUpdaterState, ReloadResult, UpdateReloadOutcome,
} from './updater.ts'
