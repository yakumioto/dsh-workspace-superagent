// The collaborators the operator RPC reads.
//
// `createAdmin` is handed the plugin's service, Host registry and updater as
// functions, so the surface always sees their current state rather than a
// startup snapshot. The types below name the part of each collaborator this
// directory uses; everything else is out of scope here.
//
// A member is optional exactly when the surface probes for it before calling:
// the storage accessors the panel added later (`allEpics`, `ticketsOfState`,
// `tickets.get`) may be absent on a repo written by an older plugin, and the
// Ticket actions and grant operations may be absent on a service that has not
// finished starting. Everything else is required, so the unguarded reads stay
// unguarded.
//
// The stored records are the real ones (`../core/records.ts`): a Ticket or an
// Epic the panel renders is the record the storage domain persists, so a schema
// change reaches this surface instead of drifting away from it.
import type { Binding, Epic, Grant, Ticket } from '../core/records.ts'
import type { IlinkQrLogin } from '../im/ilink-qr.ts'

export type { IlinkQrLogin }

/** One workspace's bot, as the service reports its runtime state. */
export interface AdminBotStatus {
  botId: string
  workspaceId: string
  platform: string
  status: string
}

/** The counters and rows `service.status()` reports, as the panel reads them. */
export interface AdminServiceStatus {
  bots?: AdminBotStatus[]
  activeRuns?: number
  queuedRuns?: number
  activeSessions?: number
  inbound?: Record<string, number>
}

/**
 * The lookups of the storage domain the panel calls.
 *
 * `allBindings`, `activeRuns` and `queuedRuns` are required: they are what the
 * panel's overview has always read. The Ticket and Epic accessors are optional
 * because the panel probes them (see `epicRows` and `adminStatus`).
 */
export interface AdminRepoPort {
  allBindings(): Binding[]
  activeRuns(workspaceId: string): unknown[]
  queuedRuns(workspaceId: string): unknown[]
  allEpics?(): Epic[]
  ticketsOfState?(workspaceId: string, state: Ticket['state']): Ticket[]
  tickets?: { get?(key: string): Ticket | undefined }
}

/** What a Ticket action (requeue, review, approve, reject) decided. */
export interface AdminTicketAction {
  admit: boolean
  reason?: string
  ticketId?: string
  runId?: string
  workspaceId?: string
}

/** The reasons a pairing code can be refused. */
export type AdminAuthorizeRefusal = 'invalid' | 'unknown' | 'used' | 'expired' | 'workspace-mismatch'

/** The outcome of redeeming a pairing code. */
export type AdminAuthorizeOutcome =
  | { ok: true; grant: Grant }
  | { ok: false; reason: AdminAuthorizeRefusal; workspaceId?: string }

/** The SuperAgent service, as far as the operator RPC reads it. */
export interface AdminServicePort {
  /**
   * The service's counters and rows. Read directly, not probed: the panel's
   * overview has always read it, and a service that cannot answer yet is
   * reported as a not-ready snapshot by catching its failure.
   */
  status(): AdminServiceStatus
  repo: AdminRepoPort
  /** Grants of one workspace; absent on a service that has not started. */
  grantsOf?(workspaceId: string): Grant[]
  requeueTicket?(ticketId: string): Promise<AdminTicketAction>
  reviewTicket?(ticketId: string): Promise<AdminTicketAction>
  approveTicket?(ticketId: string): Promise<AdminTicketAction>
  rejectTicket?(ticketId: string): Promise<AdminTicketAction>
  authorizeCode?(code: string, options?: { workspaceId?: string }): Promise<AdminAuthorizeOutcome>
  revokeGrant?(grantId: string): Promise<boolean>
}

/** One registered DSH workspace, flattened for the page. */
export interface AdminWorkspaceOption {
  id: unknown
  path: string
  title: string
}

/** One agent preset the page offers. */
export type AdminPresetOption = Record<string, unknown> & { id?: unknown }

/** How one credential reference resolved, as the page reports it. */
export interface AdminCredentialInfo {
  configured?: boolean
  source?: unknown
  [key: string]: unknown
}

/** The plugin's self-update snapshot, as the page shows it. */
export interface AdminUpdateSnapshot {
  supported?: boolean
  available?: boolean
  [key: string]: unknown
}

/** What one update run reported. */
export interface AdminUpdateOutcome {
  updated?: boolean
  reason?: string
  message?: string
  current?: unknown
  latest?: unknown
  reload?: unknown
  [key: string]: unknown
}

/** The plugin updater, as far as the operator RPC drives it. */
export interface AdminUpdaterPort {
  status?(): AdminUpdateSnapshot | undefined
  check?(): Promise<unknown>
  update?(): Promise<AdminUpdateOutcome>
}

/** What `createAdmin` is given. Every collaborator is read at call time. */
export interface AdminOptions {
  /** Resolved config of this plugin instance. */
  config?: unknown
  /** The raw config the profile holds (defaults to `config`). */
  rawConfig?: () => unknown
  /** The raw-config revision shown to the page, or a function reading it. */
  revision?: string | (() => string)
  /** Whether configuration can be saved here (defaults to true). */
  isWritable?: boolean | (() => boolean)
  /** The current SuperAgent service, or undefined before it starts. */
  service?: () => AdminServicePort | undefined
  /** Persist a config change through the Host's config editor. */
  saveConfig?: (change: (current: unknown) => unknown) => Promise<void>
  /** The registered DSH workspaces. */
  workspaces?: () => unknown
  /** The agent presets the page offers. */
  presets?: () => Promise<unknown>
  /** Credential info lookup, for the badge the page shows. */
  credentials?: (ref: string) => Promise<AdminCredentialInfo | undefined>
  /** Whether a configured directory exists on this host. */
  directoryExists?: (path: string) => boolean
  /** The plugin self-update surface, as a getter or a value. */
  updater?: AdminUpdaterPort | (() => AdminUpdaterPort | undefined)
  /** The WeChat iLink QR-code login flow. */
  ilinkQr?: IlinkQrLogin
}
