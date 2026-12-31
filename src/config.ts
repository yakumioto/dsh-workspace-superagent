// Plugin configuration schema. The workspace rows are the operator's source of
// truth for project and bot bindings; the storage domain keeps the mutable
// state (tickets, runs, trees, sessions).
//
// A field is `.volatile()` when a saved change must take effect in place
// instead of reloading the plugin (ADR 0039): the runtime fields an operator
// retunes while work is in flight, and nothing that decides which workspace,
// project or credential a Run uses. A reload drops in-flight Runs into their
// recovery path and interrupts IM turns, so binding fields keep it and runtime
// fields do not.
//
// Schemastery allows a volatile field only on a fixed object path, never under
// an array or another volatile field, so a per-workspace runtime value cannot
// be a field of its `workspaces` row. It lives in the root-level
// `workspacePolicy` map instead, keyed by `workspacePath`, and the runtime
// merges it over the row (see core/runtime-config.js).
import Schema from '@deepseek-ai/schemastery'
import { hostBaseUrl, normalizeHost } from './host/util/host.ts'

const modelSchema = Schema.object({
  provider: Schema.string(),
  model: Schema.string(),
})

// A workspace proxy is either the URL itself or `{ url, noProxy? }`. The
// URL shape (http:// or socks5://) is validated at runtime by normalizeProxy;
// a regex Schema would make the composed config schema partial in DSH.
const proxyUrlSchema = Schema.string()
const proxySchema = Schema.union([
  proxyUrlSchema,
  Schema.object({
    url: proxyUrlSchema.required(),
    noProxy: Schema.string(),
  }),
]).description('Optional outbound proxy (http:// or socks5://) for this workspace')

// The fields of one IM bot, also the property map of the single bound bot.
const botFields = {
  botId: Schema.string().default(''),
  platform: Schema.string().default('dingtalk'),
  // DingTalk AppKey / AppSecret, stored as the actual values. The legacy
  // clientIdRef/clientSecretRef names are accepted on read (see service).
  clientId: Schema.string().default(''),
  clientSecret: Schema.string().default(''),
  enabled: Schema.boolean().default(true),
}

const workspaceSchema = Schema.object({
  workspacePath: Schema.string().required(),
  forge: Schema.string().default('github'),
  host: Schema.string(),
  apiUrl: Schema.string(),
  repository: Schema.string().required(),
  // A credential reference/environment variable name or a direct platform
  // token value (see util/token-ref.js).
  tokenRef: Schema.string(),
  ghCommand: Schema.string().default('gh'),
  triggerLabels: Schema.array(Schema.string()).default([]),
  allowedIdentities: Schema.array(Schema.string()).default([]),
  baseBranch: Schema.string().default('main'),
  worktreeDir: Schema.string().default('.worktrees'),
  proxy: proxySchema,
  // Runtime-only fields stay readable in a row an older config still carries
  // them in (they are merged over by `workspacePolicy`, see runtime-config.js);
  // the configuration page writes them there instead.
  maxConcurrency: Schema.natural().min(1),
  retryLimit: Schema.natural(),
  agentPreset: Schema.string(),
  sessionTimeoutMs: Schema.natural().min(1),
  reviewExternalPr: Schema.boolean(),
  approveExternalIssues: Schema.boolean(),
  maxAwaitingApproval: Schema.natural(),
  reclaimWorktrees: Schema.boolean(),
  release: Schema.boolean(),
  model: modelSchema,
  bot: Schema.object(botFields).description('Optional IM bot bound to this workspace'),
})

const promptsSchema = Schema.object({
  worker: Schema.string(),
  review: Schema.string(),
  triage: Schema.string(),
  im: Schema.string(),
  task: Schema.string(),
  release: Schema.string(),
  epic: Schema.string(),
}).description('Operator-editable instructions for what this Session does; an empty value falls back to the plugin default.')

// One workspace's runtime policy, as the root-level `workspacePolicy` map
// stores it. The runtime merges it over the workspace row, so an absent field
// keeps whatever the row carries (or the default).
export const workspacePolicySchema = Schema.object({
  maxConcurrency: Schema.natural().min(1),
  retryLimit: Schema.natural(),
  agentPreset: Schema.string(),
  sessionTimeoutMs: Schema.natural().min(1),
  reviewExternalPr: Schema.boolean(),
  approveExternalIssues: Schema.boolean(),
  maxAwaitingApproval: Schema.natural(),
  reclaimWorktrees: Schema.boolean(),
  release: Schema.boolean(),
  model: modelSchema,
})

export const Config = Schema.object({
  // Runtime fields: a save commits them in place (ADR 0039).
  readinessPollMs: Schema.natural().default(60000).volatile(),
  pollIntervalMs: Schema.natural().default(60000).volatile(),
  // Hourly archive of plugin Sessions idle for more than 24 hours; off by default.
  autoArchiveSessions: Schema.boolean().default(false).volatile(),
  // npm registry queried for the plugin's own update; empty uses the default.
  updateRegistry: Schema.string().volatile(),
  prompts: promptsSchema.volatile(),
  // Per-workspace runtime policy, keyed by `workspacePath`. Volatile as a whole
  // because Schemastery admits no volatile field under a map's value.
  workspacePolicy: Schema.dict(workspacePolicySchema).default({}).volatile(),
  // Binding fields: a change here reloads the plugin.
  workspaces: Schema.array(workspaceSchema).default([]),
})

export const DEFAULT_CONFIG = {
  pollIntervalMs: 60000,
  autoArchiveSessions: false,
  prompts: {},
  workspacePolicy: {},
  workspaces: [],
}

const API_PATH: ReadonlyMap<string, string> = new Map([['gitea', '/api/v1'], ['gitlab', '/api/v4'], ['gitee', '/api/v5']])

/**
 * Default API base URL for a project when the operator did not configure one.
 * The scheme comes from the host when given (http/https), else https; ports
 * and subpaths are kept, so `http://x/gitlab/` yields `http://x/gitlab/api/v4`.
 */
export function defaultApiUrl(forge: unknown, host: unknown): string {
  const path = API_PATH.get(String(forge))
  if (!path) return ''
  const normalized = normalizeHost(host)
  if (!normalized) return ''
  return `${hostBaseUrl(normalized)}${path}`
}

export const WORKER_TOOL_NAME = {
  report: 'superagent_report',
  createPr: 'superagent_create_pr',
  comment: 'superagent_comment',
  createIssue: 'superagent_create_issue',
  updateIssue: 'superagent_update_issue',
  searchIssues: 'superagent_search_issues',
  getTicket: 'superagent_get_ticket',
  reply: 'superagent_reply',
}

export const REPORT_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['succeeded', 'failed', 'waiting', 'needs_human'] },
    summary: { type: 'string' },
    changes: { type: 'array', items: { type: 'string' } },
    links: { type: 'array', items: { type: 'string' } },
    checks: { type: 'string' },
    unverified: { type: 'string' },
    next: { type: 'string' },
  },
  required: ['status', 'summary'],
  additionalProperties: false,
}
