/**
 * The vocabulary the browser half shares: what it reads off the page context,
 * the shape of one Host RPC answer, and the read views the page consumes.
 *
 * The page is a consumer of the operator RPC, and the read views here are the
 * part of each answer it actually reads — not a restatement of the Host's own
 * types. The two stay in step because the page reads defensively (every list
 * and every optional field is checked before use), which is also why a field
 * the Host adds later does not break this file: an unread field is not listed.
 */

/** The page's translator: one dictionary key, plus the values it interpolates. */
export type Translator = (key: string, params?: Record<string, unknown>) => string

/** The failure half of an RPC answer: a code the page branches on, and its text. */
export interface RpcFailure {
  code?: string
  message?: string
  details?: { issues?: { path?: string; message?: unknown }[] } | Record<string, unknown>
}

/** One RPC answer, in the shape the Connection channel returns it. */
export type RpcResult<T> = { ok: true; value: T } | { ok: false; error: RpcFailure }

/**
 * One call on the admin channel, already unwrapped: the page's own `call`
 * throws the failure and resolves the value, so a caller never sees `ok`. The
 * answer type is the caller's: each endpoint names the part of its value the
 * page reads (see the `*View` types below), not a restatement of the Host's.
 */
export type RpcCall = <T = unknown>(endpoint: string, payload?: Record<string, unknown>) => Promise<T>

/** Catalog text is `LocalizedText`: either a literal string or a per-language map. */
export type LocalizedText = string | Record<string, string>

/** One model in the DSH model catalog. */
export interface ModelEntry {
  id: string
  name: string
  badge?: { text?: LocalizedText; tone?: string }
  reasoning?: { efforts?: { id: string; name: string }[]; defaultEffort?: string }
}

/** One provider group in the model catalog. */
export interface ModelGroup {
  id: string
  name: string
  models?: ModelEntry[]
}

/** A provider whose catalog lookup failed: named, with why it failed. */
export interface ModelCatalogFailure {
  id: string
  name?: string
  message?: string
}

/** What `remote.models.catalog()` answers: the groups, plus the failed lookups. */
export interface ModelCatalog {
  default?: { provider?: string; model?: string; reasoningEffort?: string }
  groups?: ModelGroup[]
  failures?: ModelCatalogFailure[]
}

/** One workspace the Host offers the operator to bind. */
export interface WorkspaceOption {
  id?: unknown
  path?: unknown
  title?: unknown
}

/** One agent preset the Host offers. */
export interface PresetOption {
  id?: unknown
}

/** How one credential reference resolved, as the page's badge shows it. */
export interface CredentialView {
  configured?: boolean
  source?: string
}

/** One IM bot's runtime state. */
export interface BotStatus {
  botId: string
  workspaceId: string
  platform?: string
  status?: string
}

/** One approval grant on a workspace. */
export interface GrantView {
  grantId: string
  workspaceId?: string
  type?: string
  targetId?: string
  label?: string
}

/** One workspace binding, as the status view reports it. */
export interface BindingView {
  workspaceId: string
  workspacePath?: string
  repository?: string
  enabled?: boolean
  activeRuns?: number
  queuedRuns?: number
  grants?: GrantView[]
}

/** One `waiting_external` / `needs_human` ticket the operator can requeue. */
export interface WaitingTicketView {
  ticketId: string
  objectType?: string
  number?: number | string
  repository?: string
  title?: string
  state?: string
  waitReason?: string
}

/** One external Issue still waiting for a maintainer's decision. */
export interface ApprovalTicketView extends WaitingTicketView {
  author?: string
  url?: string
  triage?: { verdict?: string; summary?: string; at?: string; commentUrl?: string }
}

/** One sub Issue of an Epic. */
export interface EpicSubView {
  key?: string
  title?: string
  state?: string
  dependsOn?: string[]
  attempts?: number
  prNumber?: number | null
  prUrl?: string
}

/** One Epic in flight. */
export interface EpicView {
  epicId?: string
  number?: number | null
  title?: string
  state?: string
  repository?: string
  branch?: string
  url?: string
  prNumber?: number | null
  prUrl?: string
  subs?: EpicSubView[]
}

/** The status snapshot the overview and the workspace cards read. */
export interface StatusView {
  ready?: boolean
  error?: string
  activeRuns?: number
  queuedRuns?: number
  bindings?: BindingView[]
  bots?: BotStatus[]
  epics?: EpicView[]
  waitingTickets?: WaitingTicketView[]
  awaitingApproval?: ApprovalTicketView[]
}

/** The pending reload one update check reports. */
export interface PendingReloadView {
  installed?: string | null
  at?: string
  pending?: boolean
}

/** The plugin's self-update snapshot. */
export interface UpdateView {
  supported?: boolean
  available?: boolean
  kind?: string
  current?: string | null
  latest?: string | null
  checkedAt?: string | null
  error?: string | null
  notes?: string | null
  notesSource?: string | null
  tag?: string | null
  version?: string | null
  pendingReload?: PendingReloadView | null
}

/** What one Config row carries, as far as the form reads it. */
export interface ConfigRow {
  workspacePath?: unknown
  forge?: unknown
  host?: unknown
  proxy?: unknown
  repository?: unknown
  tokenRef?: unknown
  triggerLabels?: unknown
  allowedIdentities?: unknown
  maxConcurrency?: unknown
  retryLimit?: unknown
  agentPreset?: unknown
  baseBranch?: unknown
  worktreeDir?: unknown
  sessionTimeoutMs?: unknown
  reviewExternalPr?: unknown
  approveExternalIssues?: unknown
  maxAwaitingApproval?: unknown
  reclaimWorktrees?: unknown
  release?: unknown
  model?: { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
  bot?: { botId?: unknown; platform?: unknown; clientId?: unknown; clientIdRef?: unknown; clientSecret?: unknown; clientSecretRef?: unknown; enabled?: unknown }
}

/** The `describe` config, as far as the page reads it. */
export interface ConfigInput {
  pollIntervalMs?: unknown
  autoArchiveSessions?: unknown
  prompts?: Record<string, unknown>
  workspaces?: ConfigRow[]
}

/** What one `describe` answers: everything the page renders before an edit. */
export interface DescribeView {
  config?: ConfigInput
  revision?: string
  options?: { workspaces?: WorkspaceOption[]; presets?: PresetOption[] }
  credentials?: Record<string, CredentialView>
  status?: StatusView
  defaultPrompts?: Record<string, string>
  update?: UpdateView
}

/**
 * What one `save` answers: whether the draft is persisted and in effect. A save
 * always applies in place, so there is no restart to wait for.
 */
export interface SaveView {
  saved?: boolean
}

/** What one `updatePlugin` answers. */
export interface UpdatePluginView {
  updated?: boolean
  status?: UpdateView
  reload?: { pending?: boolean; reloaded?: boolean; restartRequired?: boolean }
}

/** What one `authorize` answers. */
export interface AuthorizeView {
  grant?: GrantView
}

/** One iLink QR-login snapshot. */
export interface IlinkQrView {
  sessionId?: string
  status?: string
  image?: string
  qrcodeUrl?: string
  ilinkBotId?: string
  botToken?: string
  error?: string
}

/** The Connection RPC endpoint the page calls. */
export interface RpcChannel {
  call(channel: string, endpoint: string, payload: unknown): Promise<RpcResult<unknown>>
}

/** The page's slice of the plugin Context. */
export interface PageContext {
  locale: { resolveText(text: unknown): string }
  connection: { rpc: RpcChannel }
  remote: { models: { catalog(): Promise<RpcResult<ModelCatalog>> } }
}

/** The slots service, as far as the entry module registers into it. */
export interface SlotsService {
  inject(name: string, register: () => unknown): void
  register(definition: Record<string, unknown>, component: unknown): unknown
}

/** The locale service, as far as the entry module uses it. */
export interface LocaleService {
  register(namespace: string, dictionaries: { zh: Record<string, string>; en: Record<string, string> }): () => void
  bind(namespace: string): Translator
}

/**
 * The plugin Context the browser half is applied with: the services it declares
 * in `inject`, each narrowed to the members it actually calls. Everything else
 * a Context carries stays out of this file, so the page cannot start depending
 * on a service it never declared.
 */
export interface ClientContext extends PageContext {
  effect(effect: () => unknown, label?: string): void
  slots: SlotsService
  locale: LocaleService & PageContext['locale']
}

/** The props every panel component receives from the host page shell. */
export interface PanelProps {
  t: Translator
}
