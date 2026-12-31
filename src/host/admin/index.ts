// The operator configuration surface: `createAdmin` and the channel it runs on.
//
// The workspace rows are the operator's source of truth, and the browser page
// edits them as one complete draft. The surface is transport-free: `handle`
// takes an endpoint name and a payload and answers the Connection RPC result
// shape; `registerAdminChannel` mounts it on an authenticated channel and
// `createAdminRpc` checks the caller's principal.
//
// Each domain has its own module behind this one:
//
// - `errors.ts`   the result/error vocabulary (`AdminError`, `fail`, `invalid`)
// - `revision.ts` the raw-config revision the page echoes back on save
// - `normalize.ts` draft validation, the one save path
// - `status.ts`   the read-only status view the panel renders
// - `describe.ts` the read view the form is built from
// - `update.ts`   the plugin's self-update endpoints
// - `ilink.ts`    the WeChat iLink QR-code login endpoints
// - `mutations.ts` save, the ticket actions and the authorization grants
// - `resolve.ts`  the option bag resolved into call-time getters
//
// The factory owns no module-level state: `createAdmin(options)` builds one
// instance, and the domain modules receive its getters explicitly, so two
// plugin instances in one process never see each other's state.
import { AdminError, errorMessage, fail } from './errors.ts'
import type { AdminResult } from './errors.ts'
import { createReadViews } from './describe.ts'
import type { AdminDescribeView } from './describe.ts'
import { createIlinkViews } from './ilink.ts'
import { createMutations } from './mutations.ts'
import type { AuthorizeValue, RevokeGrantValue, SaveValue } from './mutations.ts'
import { resolveAdminOptions } from './resolve.ts'
import { adminStatus } from './status.ts'
import type { AdminStatusView } from './status.ts'
import { createUpdateViews } from './update.ts'
import type { AdminOptions } from './ports.ts'

// The compatibility surface `src/host/admin.ts` and every caller of it reads:
// exactly the values the single-file module exported, so moving the code into
// this directory changes no import. The helpers the domain modules share stay
// in their own files instead of widening this list.
export { AdminError } from './errors.ts'
export { normalizeDraft } from './normalize.ts'
export { revisionOf } from './revision.ts'
// The types that appear in the exported signatures, so a caller can name them.
export type {
  AdminDetails,
  AdminFailure,
  AdminIssue,
  AdminResult,
  AdminSuccess,
} from './errors.ts'
export type { NormalizeDraftOptions, RawConfig } from './normalize.ts'
export type { AdminStatusView } from './status.ts'
export type { AdminDescribeView } from './describe.ts'
export type {
  AdminAuthorizeOutcome,
  AdminBotStatus,
  AdminCredentialInfo,
  AdminOptions,
  AdminRepoPort,
  AdminServicePort,
  AdminServiceStatus,
  AdminUpdaterPort,
  AdminUpdateSnapshot,
  AdminWorkspaceOption,
  IlinkQrLogin,
} from './ports.ts'

/** The control panel's RPC channel name. */
export const ADMIN_CHANNEL = '/workspace-superagent-admin'

/** The endpoints the surface answers. */
export type AdminEndpoint =
  | 'describe'
  | 'status'
  | 'save'
  | 'requeue'
  | 'review'
  | 'approve'
  | 'reject'
  | 'authorize'
  | 'revokeGrant'
  | 'checkUpdate'
  | 'updatePlugin'
  | 'ilinkQrStart'
  | 'ilinkQrStatus'
  | 'ilinkQrVerify'
  | 'ilinkQrCancel'

/** The operator operations one plugin instance exposes. */
export interface Admin {
  handle(endpoint: string, payload: unknown): Promise<AdminResult<unknown>>
  describe(): Promise<AdminDescribeView>
  status(): AdminStatusView
  save(payload: unknown): Promise<AdminResult<SaveValue>>
  authorize(payload: unknown): Promise<AdminResult<AuthorizeValue>>
  revokeGrant(payload: unknown): Promise<AdminResult<RevokeGrantValue>>
  checkUpdate(): Promise<AdminResult<unknown>>
  updatePlugin(): Promise<AdminResult<unknown>>
}

/**
 * Build the operator operations. Every collaborator is a function so the
 * admin surface sees the plugin's current service and Host state at call time.
 */
export function createAdmin(options: AdminOptions = {}): Admin {
  const { config, rawOf, isWritable, directoryExists, serviceOf, updaterOf, ilinkQrOf } = resolveAdminOptions(options)
  const reads = createReadViews({
    config,
    rawOf,
    isWritable,
    options,
    serviceOf,
    updaterOf,
    updateStatus: () => update.updateStatus(),
  })
  const update = createUpdateViews(updaterOf)
  const ilink = createIlinkViews(ilinkQrOf)
  const mutations = createMutations({ options, isWritable, serviceOf, directoryExists })

  async function handle(endpoint: string, payload: unknown): Promise<AdminResult<unknown>> {
    try {
      if (endpoint === 'describe') return { ok: true, value: await reads.describe() }
      if (endpoint === 'status') return { ok: true, value: adminStatus(serviceOf()) }
      if (endpoint === 'save') return await mutations.save(payload)
      if (endpoint === 'requeue') return await mutations.requeue(payload)
      if (endpoint === 'review') return await mutations.review(payload)
      if (endpoint === 'approve') return await mutations.approve(payload)
      if (endpoint === 'reject') return await mutations.reject(payload)
      if (endpoint === 'authorize') return await mutations.authorize(payload)
      if (endpoint === 'revokeGrant') return await mutations.revokeGrant(payload)
      if (endpoint === 'checkUpdate') return await update.checkUpdate()
      if (endpoint === 'updatePlugin') return await update.updatePlugin()
      if (endpoint === 'ilinkQrStart') return await ilink.ilinkQrStart()
      if (endpoint === 'ilinkQrStatus') return await ilink.ilinkQrStatus(payload)
      if (endpoint === 'ilinkQrVerify') return await ilink.ilinkQrVerify(payload)
      if (endpoint === 'ilinkQrCancel') return await ilink.ilinkQrCancel(payload)
      return fail('superagent/unknown-endpoint', `Unknown endpoint: ${String(endpoint)}`)
    } catch (error) {
      if (error instanceof AdminError) return fail(error.code, error.message, error.details)
      return fail('superagent/internal', errorMessage(error))
    }
  }

  return {
    handle,
    describe: () => reads.describe(),
    status: () => adminStatus(serviceOf()),
    save: payload => mutations.save(payload),
    authorize: payload => mutations.authorize(payload),
    revokeGrant: payload => mutations.revokeGrant(payload),
    checkUpdate: () => update.checkUpdate(),
    updatePlugin: () => update.updatePlugin(),
  }
}

/** The peer a Connection RPC call arrives from, as far as authorization reads it. */
export interface AdminPeer {
  principal?: { kind?: string }
}

/** What one Connection RPC call receives. */
export type AdminRpcHandler = (
  endpoint: string,
  payload: unknown,
  signal?: unknown,
  peer?: AdminPeer,
) => Promise<AdminResult<unknown>>

/** The log line a failing RPC call leaves, when a logger is wired. */
export interface AdminRpcOptions {
  log?: (line: string) => void
}

/**
 * The authenticated Connection RPC handler: only the owner peer may read or
 * change the configuration.
 */
export function createAdminRpc(admin: Admin, { log }: AdminRpcOptions = {}): AdminRpcHandler {
  return async (endpoint, payload, _signal, peer) => {
    if (peer?.principal?.kind !== 'owner') {
      return fail('superagent/forbidden', 'Configuration requires owner access.')
    }
    try {
      return await admin.handle(endpoint, payload)
    } catch (error) {
      if (log) log(`admin ${endpoint} failed: ${errorMessage(error)}`)
      return fail('superagent/internal', errorMessage(error))
    }
  }
}

/**
 * Register the admin RPC channel on the Host Connection.
 *
 * DSH 0.3.x's `connection.rpc.handle` mounts the channel on the WebServer of
 * the Context that reads `rpc`. DSH 0.2.2 resolves `webServer` on the
 * Connection service's own context instead, which does not inject it, and
 * throws `cannot get property "webServer" without inject`;
 * `connection.register(scope, ...)` takes the injected scope explicitly and
 * works on both versions.
 */
export function registerAdminChannel(scope: AdminScope, channel: string, handler: AdminRpcHandler): unknown {
  try {
    return scope.connection.rpc.handle(channel, handler)
  } catch (error) {
    if (typeof scope.connection.register !== 'function') throw error
    return scope.connection.register(scope, channel, handler)
  }
}

/**
 * The part of a DSH Context the admin channel is registered on: the Connection
 * RPC surface, plus the explicit scope registration older hosts need.
 */
export interface AdminScope {
  connection: {
    rpc: { handle(channel: string, handler: AdminRpcHandler): unknown }
    register?(scope: AdminScope, channel: string, handler: AdminRpcHandler): unknown
  }
}
