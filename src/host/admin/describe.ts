// The panel's read view: what the configuration page needs to render a form.
//
// `describe()` is one round trip that answers everything the page shows before
// the operator edits anything: the config it edits (with masked tokens and each
// workspace's resolved policy shown in its own row), the revision a save must
// echo, whether saving is possible here, the Host's workspaces and presets, how
// each credential reference resolved, the status snapshot, the default prompts
// and the self-update state.
import { createRuntimeConfig } from '../core/runtime-config.ts'
import { DEFAULT_PROMPTS } from '../core/worker-prompt.ts'
import { isCredentialReference, maskTokenValue } from '../util/token-ref.ts'
import { isObject } from './errors.ts'
import {
  cleanPromptOverrides,
  credentialRefs,
  currentWorkspacePolicy,
  dropTopLevelTimeouts,
  pageWorkspacePolicy,
} from './normalize.ts'
import type { RawConfig } from './normalize.ts'
import { revisionOf } from './revision.ts'
import { adminStatus } from './status.ts'
import type { AdminStatusView } from './status.ts'
import type {
  AdminCredentialInfo,
  AdminOptions,
  AdminUpdateSnapshot,
  AdminUpdaterPort,
  AdminServicePort,
  AdminWorkspaceOption,
} from './ports.ts'

/** How one configured tokenRef is shown and reported to the page. */
export interface TokenRefView {
  /** What the form shows: the reference itself, or a masked direct token. */
  display: string
  /** Whether the credential resolved; absent for a direct token with no lookup. */
  credential?: { configured: boolean; source?: string }
}

/** The credential presence map the page merges into its badges. */
export type CredentialViews = Record<string, { configured: boolean; source?: string }>

/** The workspaces and presets the Host offers. */
export interface AdminReadOptions {
  workspaces: AdminWorkspaceOption[]
  /**
   * Whatever the Host's preset service answered, forwarded as-is: the page
   * narrows it with `Array.isArray` and reads an `id` off each entry, so the
   * entry shape stays the preset service's (`@deepseek-ai/dsh-agent-presets`)
   * instead of being restated — and constrained — here.
   */
  presets: unknown
}

/** Everything `describe` returns to the page. */
export interface AdminDescribeView {
  config: RawConfig
  revision: string
  writable: boolean
  options: AdminReadOptions
  credentials: CredentialViews
  status: AdminStatusView
  defaultPrompts: Record<string, string>
  update: AdminUpdateSnapshot
}

/** The collaborators `createReadViews` closes over. */
export interface ReadViewDeps {
  /** The resolved config of this plugin instance. */
  config: unknown
  /** The raw config the profile holds. */
  rawOf: () => unknown
  /** Whether configuration can be saved here. */
  isWritable: () => boolean
  /** The whole option bag, read at call time. */
  options: AdminOptions
  /** The current service, or undefined before it starts. */
  serviceOf: () => AdminServicePort | undefined
  /** The plugin updater, or undefined when this install cannot update itself. */
  updaterOf: () => AdminUpdaterPort | undefined
  /** The self-update snapshot, already tolerant of a missing updater. */
  updateStatus: () => AdminUpdateSnapshot
}

/** The read half of the operator operations. */
export interface ReadViews {
  readOptions(): Promise<AdminReadOptions>
  tokenRefViews(): Promise<Map<string, TokenRefView>>
  credentialsFor(views: Map<string, TokenRefView>): CredentialViews
  describe(): Promise<AdminDescribeView>
  configForPage(views: Map<string, TokenRefView>): RawConfig
  status(): AdminStatusView
}

/** Build the read-only operations of the operator RPC. */
export function createReadViews(deps: ReadViewDeps): ReadViews {
  const { config, rawOf, isWritable, options, serviceOf, updateStatus } = deps

  async function readOptions(): Promise<AdminReadOptions> {
    let workspaces: AdminWorkspaceOption[] = []
    let presets: unknown = []
    try {
      // Registry entities expose path/title as prototype getters, so copy the
      // plain fields the page needs before the RPC serializes the response.
      const list = (await options.workspaces?.()) ?? []
      workspaces = (Array.isArray(list) ? list : [])
        .filter((item): item is Record<string, unknown> & { path: string } =>
          isObject(item) && typeof item.path === 'string' && item.path !== '')
        .map(item => ({
          id: item.id,
          path: item.path,
          title: typeof item.title === 'string' ? item.title : '',
        }))
    } catch { workspaces = [] }
    try {
      const listed = (await options.presets?.()) ?? []
      presets = listed
    } catch { presets = [] }
    return { workspaces, presets }
  }

  /**
   * How each configured tokenRef is shown and reported to the page. A
   * credential reference stays readable and reports its resolution state; a
   * direct token counts as configured and only a masked preview is returned.
   */
  async function tokenRefViews(): Promise<Map<string, TokenRefView>> {
    const views = new Map<string, TokenRefView>()
    let credentials: AdminOptions['credentials']
    try { credentials = options.credentials } catch { credentials = undefined }
    for (const ref of credentialRefs(config)) {
      const value = ref.trim()
      if (isCredentialReference(value)) {
        let info: AdminCredentialInfo | undefined
        try { info = await credentials?.(value) } catch { info = undefined }
        if (!info) {
          views.set(ref, { display: ref })
          continue
        }
        views.set(ref, {
          display: ref,
          credential: {
            configured: info.configured === true,
            ...(info.source === undefined ? {} : { source: String(info.source) }),
          },
        })
      } else {
        views.set(ref, {
          display: maskTokenValue(value),
          credential: { configured: true },
        })
      }
    }
    return views
  }

  function credentialsFor(views: Map<string, TokenRefView>): CredentialViews {
    const out: CredentialViews = {}
    for (const view of views.values()) {
      if (view.credential !== undefined) out[view.display] = { ...view.credential }
    }
    return out
  }

  async function describe(): Promise<AdminDescribeView> {
    const raw = rawOf()
    const views = await tokenRefViews()
    return {
      config: configForPage(views),
      revision: typeof options.revision === 'function' ? options.revision() : (options.revision ?? revisionOf(raw)),
      writable: isWritable(),
      options: await readOptions(),
      credentials: credentialsFor(views),
      status: adminStatus(serviceOf()),
      defaultPrompts: { ...DEFAULT_PROMPTS },
      update: updateStatus(),
    }
  }

  /** The config the page edits, without obsolete timeout/prompt keys. */
  function configForPage(views: Map<string, TokenRefView>): RawConfig {
    // The resolved config holds volatile fields as references, which do not
    // serialize: read their current values out before copying. The JSON round
    // trip is what detaches those references from the live config; a shallow
    // copy would keep the very references that cannot be serialized. It parses
    // back to the object `snapshot()` serialized, which is a `RawConfig`.
    const runtime = createRuntimeConfig(isObject(config) ? config : {})
    const copy: RawConfig = JSON.parse(JSON.stringify(runtime.snapshot()))
    dropTopLevelTimeouts(copy)
    if (isObject(copy.prompts)) copy.prompts = cleanPromptOverrides(copy.prompts)
    const storedPolicy = currentWorkspacePolicy(copy)
    if (Array.isArray(copy.workspaces)) {
      for (const row of copy.workspaces) {
        if (!isObject(row)) continue
        if (typeof row.tokenRef === 'string') {
          const view = views.get(row.tokenRef)
          if (view !== undefined) row.tokenRef = view.display
        }
        // The form reads a workspace's runtime fields off its row, but the
        // schema only admits them in the root `workspacePolicy` map (a volatile
        // field cannot sit inside an array). Present each workspace's resolved
        // policy in its row — where the form edits it — and leave the map out of
        // this view so there is exactly one place the page reads a value from.
        // `normalizeDraft` projects them back into the map on save.
        const path = typeof row.workspacePath === 'string' ? row.workspacePath : ''
        Object.assign(row, pageWorkspacePolicy(row, storedPolicy[path.trim()]))
      }
    }
    delete copy.workspacePolicy
    return copy
  }

  return {
    readOptions,
    tokenRefViews,
    credentialsFor,
    describe,
    configForPage,
    status: () => adminStatus(serviceOf()),
  }
}
