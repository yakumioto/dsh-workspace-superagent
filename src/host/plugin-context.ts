// The Cordis plugin Context, as the plugin entry point uses it.
//
// `src/index.ts` is the only module that receives the host Context itself: every
// other module is handed the narrow ports it needs (see core/ports.ts and
// admin/ports.ts). A Cordis Context is a large generated shape, so this file
// names only the members the entry point actually calls; the rest stays behind
// `unknown` reads, which is the same structural approach the rest of the host
// seam takes.
import type { HostContext } from './core/ports.ts'
import type { WorkspaceRegistry } from './util/workspace-path.ts'
import type { StorageDomain } from './store/repo.ts'
import type { ConfigEditorPort, CredentialServicePort, HmrPort, ProfileContextPort } from './plugin-services.ts'
import type { PluginToolsService } from './tools/register.ts'

/** The storage-domain service the plugin opens its domain from. */
export interface StorageDomainService {
  open(spec: unknown): Promise<StorageDomain>
}

/** The agent-Preset service the entry point lists presets through. */
export interface AgentPresetListService {
  list?(): Promise<unknown[]>
}

/** The plugin entry's fiber: the Loader entry that holds the raw config. */
export interface PluginFiber {
  entry?: { options?: { config?: unknown } }
}

/**
 * The Context the plugin is applied to. `inject` names the host services the
 * plugin reads; the typed getters below are the ones the entry point calls in
 * typed form, and every other read goes through `get` with a narrow port.
 */
export interface PluginContext extends HostContext {
  logger?: { info?(line: string): void }
  fiber?: PluginFiber
  storageDomain: StorageDomainService
  agents: { list?(): unknown[] }
  workspaceRegistry?: WorkspaceRegistry
  agentPresets: AgentPresetListService
  /**
   * The host's tool registry service, as `registerTools` reads it: it includes
   * one tool source and hands back the disposer that drops it. A Cordis Context
   * always has it, so it is required here; only a unit-test stub omits it, and
   * no test applies this entry point.
   */
  tools: PluginToolsService
  /**
   * The members below are required, not optional as in `HostContext`: a Cordis
   * Context always has them, and only a unit-test stub can omit them.
   */
  get(service: 'profileContext'): ProfileContextPort | undefined
  get(service: 'configEditor'): ConfigEditorPort | undefined
  get(service: 'hmr'): HmrPort | undefined
  get(service: 'credentials'): CredentialServicePort | undefined
  connection: { rpc: { handle(channel: string, handler: unknown): unknown } }
  get(service: string): unknown
  provide(name: string, value: unknown): (() => void) | void
  /** The scoped child Context an `inject` callback receives. */
  inject(names: string[], scope: (ctx: PluginContext) => void): void
  effect(setup: () => (() => void) | Promise<() => void>, label?: string): unknown
}
