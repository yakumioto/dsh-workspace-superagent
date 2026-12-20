// Plugin configuration schema. The workspace rows are the operator's source of
// truth for project, policy and bot bindings; the storage domain keeps the
// mutable state (tickets, runs, trees, sessions).
import Schema from '@deepseek-ai/schemastery'

const modelSchema = Schema.object({
  provider: Schema.string(),
  model: Schema.string(),
})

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
  webhookSecretRef: Schema.string(),
  webhookSigningTokenRef: Schema.string(),
  tokenRef: Schema.string(),
  ghCommand: Schema.string().default('gh'),
  triggerLabels: Schema.array(Schema.string()).default([]),
  allowedIdentities: Schema.array(Schema.string()).default([]),
  maxConcurrency: Schema.natural().min(1).default(2),
  retryLimit: Schema.natural().default(3),
  agentPreset: Schema.string().default('standard'),
  baseBranch: Schema.string().default('main'),
  worktreeDir: Schema.string().default('.worktrees'),
  workerTimeoutMs: Schema.natural().min(1).default(30 * 60 * 1000),
  reviewExternalPr: Schema.boolean().default(true),
  reclaimWorktrees: Schema.boolean().default(true),
  model: modelSchema,
  bot: Schema.object(botSchema.dict).description('Optional IM bot bound to this workspace'),
})

export const Config = Schema.object({
  readinessPollMs: Schema.natural().default(60000),
  webhookPath: Schema.string().default('/superagent/github'),
  giteaWebhookPath: Schema.string().default('/superagent/gitea'),
  gitlabWebhookPath: Schema.string().default('/superagent/gitlab'),
  workspaces: Schema.array(workspaceSchema).default([]),
})

export const DEFAULT_CONFIG = {
  webhookPath: '/superagent/github',
  giteaWebhookPath: '/superagent/gitea',
  gitlabWebhookPath: '/superagent/gitlab',
  workspaces: [],
}

/** Default API base URL for a project when the operator did not configure one. */
export function defaultApiUrl(forge, host) {
  if (forge === 'gitea') return `https://${host}/api/v1`
  if (forge === 'gitlab') return `https://${host}/api/v4`
  return ''
}

export const WORKER_TOOL_NAME = {
  report: 'superagent_report',
  createPr: 'superagent_create_pr',
  comment: 'superagent_comment',
  createIssue: 'superagent_create_issue',
  searchIssues: 'superagent_search_issues',
  getTicket: 'superagent_get_ticket',
  reply: 'superagent_reply',
}

export const MAIN_DENY = ['write', 'edit', 'apply_patch', 'bash']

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
