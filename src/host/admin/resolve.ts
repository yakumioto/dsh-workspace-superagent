// Resolving the operator RPC's collaborators from the option bag.
//
// `createAdmin` receives every collaborator as a plain value or as a function,
// because the plugin's service, updater and Host state are created after the
// admin surface is: a value captured at construction time would be the state of
// the first moment forever. The resolvers here turn each option into a getter
// that reads the current state, so the endpoint modules never see a snapshot.
//
// The service and updater getters swallow a throwing option: a Host generation
// whose service accessor throws while the plugin restarts must make the panel
// report "not ready", not fail the whole RPC.
import { statSync } from 'node:fs'
import type { AdminOptions, AdminServicePort, AdminUpdaterPort } from './ports.ts'

/** The current state every endpoint of `./admin/` reads. */
export interface ResolvedAdmin {
  /** The resolved config of this plugin instance. */
  config: unknown
  /** The raw config the profile holds. */
  rawOf: () => unknown
  /** Whether configuration can be saved here. */
  isWritable: () => boolean
  /** Whether a configured directory exists on this host. */
  directoryExists: (path: string) => boolean
  /** The current SuperAgent service, or undefined. */
  serviceOf: () => AdminServicePort | undefined
  /** The plugin updater, or undefined when this install cannot update itself. */
  updaterOf: () => AdminUpdaterPort | undefined
  /** The WeChat iLink QR login flow, or undefined when it is not wired. */
  ilinkQrOf: () => AdminOptions['ilinkQr']
}

/** Whether a path is an existing directory, on a host that can be asked. */
function defaultDirectoryExists(path: string): boolean {
  try { return statSync(path).isDirectory() } catch { return false }
}

/** Resolve the state `createAdmin` closes over into call-time getters. */
export function resolveAdminOptions(options: AdminOptions): ResolvedAdmin {
  const config = options.config ?? {}
  const rawOf = (): unknown => (typeof options.rawConfig === 'function' ? options.rawConfig() : config)
  // A missing `isWritable` means writable: a profile that wires no predicate is
  // the ordinary case, and `save` still refuses when no editor is available.
  const isWritable = (): boolean => (typeof options.isWritable === 'function'
    ? options.isWritable() === true
    : options.isWritable !== false)
  const directoryExists = options.directoryExists ?? defaultDirectoryExists
  const serviceOf = (): AdminServicePort | undefined => {
    const read = options.service
    if (typeof read !== 'function') return undefined
    try { return read() } catch { return undefined }
  }
  // The updater is wired as a getter in the plugin (it is created after this
  // surface) but as a plain value in a test that only needs the endpoints. A
  // getter that answers nothing falls back to the option itself, which every
  // reader then probes for `.status`/`.check`/`.update`; a function without
  // those members answers "no updater" the same way, so the fallback costs
  // nothing and keeps the two shapes interchangeable.
  const updaterOf = (): AdminUpdaterPort | undefined => {
    try {
      const wired = options.updater
      const read = typeof wired === 'function' ? wired() ?? wired : wired
      return typeof read === 'function' ? undefined : read
    } catch { return undefined }
  }
  const ilinkQrOf = (): AdminOptions['ilinkQr'] => {
    try { return options.ilinkQr } catch { return undefined }
  }
  return { config, rawOf, isWritable, directoryExists, serviceOf, updaterOf, ilinkQrOf }
}
