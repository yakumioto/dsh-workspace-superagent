// The host services the plugin entry point reads through `ctx.get`, written as
// the smallest structural shape each call needs.
//
// These are profile-level services the Loader provides, not part of the
// plugin's own domain, so naming them here keeps `src/index.ts` free of the
// host's generated Context type — the same seam choice core/ports.ts makes for
// the Session host.

/** The profile this plugin instance was installed into. */
export interface ProfileContextPort {
  dir?: string
  name?: string
  home?: string
}

/** The Host's config editor: persist one change against the current entry. */
export interface ConfigEditorPort {
  edit(entry: unknown, change: (current: unknown) => unknown): Promise<void>
}

/** What one `hmr.reconcileProfile()` step answers. */
export interface HmrReconcileResult {
  deferred?: boolean
  restartReason?: unknown
  pending?: unknown[]
}

/** The Loader's HMR service, as the updater's reload step drives it. */
export interface HmrPort {
  runExclusive?<T>(run: () => Promise<T>): Promise<T>
  reconcileProfile?(): Promise<HmrReconcileResult | undefined>
}

/** The credential store the plugin resolves a token reference through. */
export interface CredentialServicePort {
  describe?(ref: string): Promise<unknown>
  resolve?(ref: string): Promise<{ value?: unknown } | undefined>
}
