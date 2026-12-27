// Plugin configuration schema. The workspace rows are the operator's source of
// truth for project, policy and bot bindings; the storage domain keeps the
// mutable state (tickets, runs, trees, sessions).
import Schema from '@deepseek-ai/schemastery'
import { DEFAULT_SESSION_TIMEOUT_MS } from './core/session-lifecycle.js'
import { hostBaseUrl, normalizeHost } from './util/host.js'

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

const botSchema = Schema.object({
  botId: Schema.string().default(''),
  platform: Schema.string().default('dingtalk'),
  // DingTalk AppKey / AppSecret, stored as the actual values. The legacy
  // clientIdRef/clientSecretRef names are accepted on read (see service).
  clientId: Schema.string().default(''),
  clientSecret: Schema.string().default(''),
  enabled: Schema.boolean().default(true),
})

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
  maxConcurrency: Schema.natural().min(1).default(2),
  retryLimit: Schema.natural().default(3),
  agentPreset: Schema.string().default('standard'),
  baseBranch: Schema.string().default('main'),
  worktreeDir: Schema.string().default('.worktrees'),
  sessionTimeoutMs: Schema.natural().min(1).default(DEFAULT_SESSION_TIMEOUT_MS),
  reviewExternalPr: Schema.boolean().default(true),
  approveExternalIssues: Schema.boolean().default(true),
  maxAwaitingApproval: Schema.natural().default(20),
  reclaimWorktrees: Schema.boolean().default(true),
  release: Schema.boolean().default(true),
  releaseWindowMs: Schema.natural().default(5 * 60 * 1000),
  proxy: proxySchema,
  model: modelSchema,
  bot: Schema.object(botSchema.dict).description('Optional IM bot bound to this workspace'),
})

const promptsSchema = Schema.object({
  worker: Schema.string(),
  review: Schema.string(),
  triage: Schema.string(),
  release: Schema.string(),
  im: Schema.string(),
  task: Schema.string(),
}).description('Operator-editable instructions for what this Session does; an empty value falls back to the plugin default.')

export const Config = Schema.object({
  readinessPollMs: Schema.natural().default(60000),
  pollIntervalMs: Schema.natural().default(60000),
  // Hourly archive of plugin Sessions idle for more than 24 hours; off by default.
  autoArchiveSessions: Schema.boolean().default(false),
  // npm registry queried for the plugin's own update; empty uses the default.
  updateRegistry: Schema.string(),
  prompts: promptsSchema,
  workspaces: Schema.array(workspaceSchema).default([]),
})

export const DEFAULT_CONFIG = {
  pollIntervalMs: 60000,
  autoArchiveSessions: false,
  prompts: {},
  workspaces: [],
}

const API_PATH = new Map([['gitea', '/api/v1'], ['gitlab', '/api/v4'], ['gitee', '/api/v5']])

/**
 * Default API base URL for a project when the operator did not configure one.
 * The scheme comes from the host when given (http/https), else https; ports
 * and subpaths are kept, so `http://x/gitlab/` yields `http://x/gitlab/api/v4`.
 */
export function defaultApiUrl(forge, host) {
  const path = API_PATH.get(forge)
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
