// The values a fresh updater starts from: how often it checks, which package in
// the profile manifest it watches, and the registry and GitHub repository a
// published version and its Release notes are read from.
//
// They live apart from the modules that use them rather than beside
// `createPluginUpdater`, because `registry.ts` and `describe.ts` need some of
// them too and both are imported by the assembly — a shared leaf keeps that
// graph one-way.

/** How often a started updater re-checks the source it was installed from. */
export const DEFAULT_UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000

/** This plugin's package name in the profile manifest. */
export const PACKAGE_NAME = '@yakumioto/dsh-workspace-superagent'

/** The default npm registry queried for the latest published version. */
export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org'

/** The GitHub repository whose Release notes describe an npm update. */
export const DEFAULT_NPM_REPOSITORY = 'yakumioto/dsh-workspace-superagent'
