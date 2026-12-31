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
//
// Compatibility entry: the self-update logic lives in ./update/ now.
export * from './update/index.ts'
