// Storage domain for all SuperAgent business state: bindings, tickets, runs,
// events, worktrees, outbox and call intents. Everything that decides what a
// Worker may do or what already happened lives here, independent of the
// Session log (Session logs are not a business record; see docs/design §4).
import { z } from 'zod'

const policy = z.object({
  triggerLabels: z.array(z.string()),
  allowedIdentities: z.array(z.string()),
  maxConcurrency: z.number().int().min(1),
  retryLimit: z.number().int().min(0),
  agentPreset: z.string(),
  worktreeDir: z.string(),
  baseBranch: z.string(),
  sessionTimeoutMs: z.number().int().positive().optional(),
  reviewExternalPr: z.boolean().optional(),
  approveExternalIssues: z.boolean().optional(),
  maxAwaitingApproval: z.number().int().nonnegative().optional(),
  reclaimWorktrees: z.boolean().optional(),
  release: z.boolean().optional(),
  releaseWindowMs: z.number().int().nonnegative().optional(),
  ghCommand: z.string().optional(),
  model: z.object({ provider: z.string(), model: z.string(), reasoningEffort: z.string().optional() }).optional(),
})

const project = z.object({
  forge: z.enum(['github', 'gitlab', 'gitea', 'gitee']),
  host: z.string(),
  repository: z.string(),
  apiUrl: z.string().optional(),
  tokenRef: z.string().optional(),
})

const workspaceBinding = z.object({
  workspaceId: z.string(),
  workspacePath: z.string(),
  project,
  enabled: z.boolean(),
  policy,
  createdAt: z.string(),
})

const botBinding = z.object({
  botId: z.string(),
  platform: z.string(),
  workspaceId: z.string(),
  clientId: z.string().optional(),
  clientSecret: z.string().optional(),
  clientIdRef: z.string().optional(),
  clientSecretRef: z.string().optional(),
  enabled: z.boolean(),
})

// An authorized IM target: one DingTalk user (direct message) or one group.
// Grants belong to a workspace, not to a bot id, so renaming a bot keeps them.
const grant = z.object({
  grantId: z.string(),
  workspaceId: z.string(),
  type: z.enum(['user', 'group']),
  targetId: z.string(),
  label: z.string().optional(),
  platform: z.string().optional(),
  createdAt: z.string(),
})

// A short-lived, single-use pairing code. Keyed by the code itself; the same
// target reuses an unexpired code until it is used or expires.
const authCode = z.object({
  code: z.string(),
  workspaceId: z.string(),
  type: z.enum(['user', 'group']),
  targetId: z.string(),
  label: z.string().optional(),
  platform: z.string().optional(),
  createdAt: z.string(),
  expiresAt: z.string(),
  usedAt: z.string().optional(),
})

const ticketLinks = z.array(z.object({
  ticketId: z.string(),
  relation: z.string(),
  originRunId: z.string().optional(),
}))

const ticket = z.object({
  ticketId: z.string(),
  workspaceId: z.string(),
  objectType: z.enum(['issue', 'pr']),
  // A positive integer on GitHub/GitLab/Gitea (and for every PR), or the
  // platform's opaque Issue id on Gitee (e.g. `IL67YF`).
  number: z.union([z.string(), z.number().int()]),
  repository: z.string(),
  state: z.enum(['pending', 'tracking', 'waiting_external', 'needs_human', 'awaiting_approval', 'rejected', 'closed', 'processed']),
  title: z.string().optional(),
  body: z.string().optional(),
  source: z.object({
    kind: z.string(), runId: z.string().optional(), actor: z.string().optional(), callId: z.string().optional(), inboundKey: z.string().optional(),
    // The Issue creator is the repository owner/maintainer (an untrusted
    // external Issue needs an approval before work).
    trusted: z.boolean().optional(),
  }).optional(),
  processed: z.object({ at: z.string(), prNumber: z.number().int().optional(), prUrl: z.string().optional(), complete: z.boolean().optional(), completedAt: z.string().optional(), blocked: z.string().optional() }).optional(),
  triage: z.object({
    at: z.string(),
    summary: z.string().optional(),
    verdict: z.string().optional(),
    commentId: z.union([z.string(), z.number()]).optional(),
    url: z.string().optional(),
  }).optional(),
  approval: z.object({ at: z.string() }).optional(),
  links: ticketLinks,
  comments: z.array(z.object({
    key: z.string().optional(),
    actor: z.string().optional(),
    body: z.string(),
    version: z.string().optional(),
  })).optional(),
  waitReason: z.string().optional(),
  recoveryCondition: z.string().optional(),
  lastObservedVersion: z.string().optional(),
  branch: z.string().optional(),
  headRef: z.string().optional(),
  baseRef: z.string().optional(),
  worktreeId: z.string().optional(),
  labels: z.array(z.string()).optional(),
  externalState: z.string().optional(),
  headSha: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

const report = z.object({
  status: z.enum(['succeeded', 'failed', 'needs_human', 'waiting']),
  summary: z.string(),
  changes: z.array(z.string()).optional(),
  links: z.array(z.string()).optional(),
  checks: z.string().optional(),
  unverified: z.string().optional(),
  next: z.string().optional(),
})

const run = z.object({
  runId: z.string(),
  workspaceId: z.string(),
  ticketId: z.string(),
  triggerEventIds: z.array(z.string()),
  sessionId: z.string(),
  worktreeId: z.string().optional(),
  branch: z.string().optional(),
  baseCommit: z.string().optional(),
  status: z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled', 'interrupted', 'unverified']),
  purpose: z.enum(['work', 'review', 'release', 'triage', 'task']).optional(),
  releaseId: z.string().optional(),
  taskId: z.string().optional(),
  reviewedHead: z.string().optional(),
  startedAt: z.string(),
  endedAt: z.string().optional(),
  report: report.optional(),
  evidence: z.object({
    toolCalls: z.number().int().optional(),
    turnEnd: z.string().optional(),
    errors: z.number().int().optional(),
  }).optional(),
  error: z.string().optional(),
  interruptedBy: z.enum(['shutdown']).optional(), // planned plugin stop, not a crash
  attemptOf: z.string().optional(),
  continuationOf: z.string().optional(), // Run that opened the internal PR
})

const event = z.object({
  eventId: z.string(),
  workspaceId: z.string(),
  providerEventId: z.string(),
  kind: z.string(),
  objectType: z.enum(['issue', 'pr']).optional(),
  number: z.union([z.string(), z.number().int()]).optional(),
  actor: z.string().optional(),
  version: z.string().optional(),
  payloadHash: z.string(),
  receivedAt: z.string(),
  status: z.enum(['pending', 'handled', 'ignored']),
  summary: z.string().optional(),
  payload: z.unknown().optional(),
})

const worktree = z.object({
  worktreeId: z.string(),
  workspaceId: z.string(),
  repository: z.string(),
  ticketId: z.string().optional(),
  path: z.string(),
  branch: z.string(),
  baseCommit: z.string().optional(),
  state: z.enum(['active', 'retained', 'reclaimable', 'reclaimed', 'unknown']),
  detached: z.boolean().optional(),
  headSha: z.string().optional(),
  review: z.boolean().optional(),
  reclaimReason: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

const outboxItem = z.object({
  outboxId: z.string(),
  kind: z.string(),
  idempotencyKey: z.string(),
  payload: z.unknown(),
  status: z.enum(['pending', 'sent', 'failed', 'dead']),
  attempts: z.number().int(),
  createdAt: z.string(),
  lastError: z.string().optional(),
})

const callIntent = z.object({
  callId: z.string(),
  inboundKey: z.string().optional(),
  workspaceId: z.string(),
  runId: z.string(),
  toolName: z.string(),
  argumentsDigest: z.string(),
  expectedExternal: z.unknown().optional(),
  status: z.enum(['intent', 'confirmed', 'failed', 'unknown']),
  receipt: z.unknown().optional(),
  lastError: z.string().optional(),
  createdAt: z.string(),
})

const inbound = z.object({
  key: z.string(),
  platform: z.string(),
  botId: z.string(),
  workspaceId: z.string(),
  conversationId: z.string(),
  conversationType: z.enum(['dm', 'group']).optional(),
  senderId: z.string(),
  senderDisplayName: z.string().optional(),
  text: z.string(),
  replyTarget: z.unknown(),
  receivedAt: z.string(),
  state: z.enum(['pending', 'dispatched', 'done', 'dead', 'interrupted', 'unauthorized']),
  attempts: z.number().int().optional(),
  lastError: z.string().optional(),
  // A plugin-internal message (a task result delivered back to the conversation).
  synthetic: z.boolean().optional(),
})

// One IM conversation's current Session binding: the plugin reuses this
// Session for every message of the same Workspace x Bot x Conversation.
// `title` is the topic title the plugin last applied, so a later turn only
// replaces the plugin's own title and never a human rename.
const imConversation = z.object({
  conversationKey: z.string(),
  sessionId: z.string(),
  title: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

// Every Session the plugin creates. The optional auto-archive check reads
// this table, so human Sessions outside it are never considered. `archivedAt`
// records that the plugin archived it; a later manual unarchive is respected
// and not reversed by another tick.
const managedSession = z.object({
  sessionId: z.string(),
  createdAt: z.string(),
  lastActivityAt: z.string().optional(),
  archivedAt: z.string().optional(),
})

const pollState = z.object({
  workspaceId: z.string(),
  since: z.string().optional(),
  bootstrappedAt: z.string().optional(),
  updatedAt: z.string(),
  failures: z.number().int().optional(),
  skipUntil: z.string().optional(),
  lastError: z.string().optional(),
})

const pollSnapshot = z.object({
  workspaceId: z.string(),
  objectType: z.enum(['issue', 'pr']),
  number: z.union([z.string(), z.number().int()]),
  title: z.string().optional(),
  body: z.string().optional(),
  state: z.string().optional(),
  stateReason: z.string().optional(),
  labels: z.array(z.string()).optional(),
  actor: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  closedAt: z.string().optional(),
  mergedAt: z.string().optional(),
  merged: z.boolean().optional(),
  mergedBy: z.string().optional(),
  headSha: z.string().optional(),
  headRef: z.string().optional(),
  baseRef: z.string().optional(),
  approvedBy: z.array(z.string()).optional(),
})

const releaseItem = z.object({
  prNumber: z.number().int(),
  title: z.string().optional(),
  mergedAt: z.string().optional(),
  issueNumber: z.union([z.string(), z.number().int()]).optional(),
  issueTitle: z.string().optional(),
  sha: z.string().optional(),
  declaredVersion: z.string().optional(),
  bump: z.enum(['major', 'minor', 'patch', 'none']).optional(),
  invalidVersion: z.boolean().optional(),
})

// One release window per (workspace, repository): merged internal PRs are
// collected while `open`, then turned into one tag and platform Release. The
// legacy fields (tag/version/declaredVersion/reason/existingTag and the item
// fields declaredVersion/invalidVersion) stay optional so records written by
// the earlier declared-version release flow still load; since issue #172 the
// version is derived from the PR titles and a release PR writes package.json
// plus the `changelog` entry.
const release = z.object({
  releaseId: z.string(),
  workspaceId: z.string(),
  repository: z.string(),
  state: z.enum(['open', 'pending', 'version_pr', 'tagged', 'released', 'blocked', 'no_release', 'superseded']),
  openedAt: z.string().optional(),
  dueAt: z.string().optional(),
  items: z.array(releaseItem).optional(),
  tag: z.string().optional(),
  version: z.string().optional(),
  declaredVersion: z.string().optional(),
  releaseDate: z.string().optional(),
  changelog: z.string().optional(),
  prNumber: z.number().int().optional(),
  sha: z.string().optional(),
  title: z.string().optional(),
  notes: z.string().optional(),
  reason: z.string().optional(),
  existingTag: z.string().optional(),
  url: z.string().nullable().optional(),
  error: z.string().optional(),
  baseBranch: z.string().optional(),
  versionPrBranch: z.string().optional(),
  versionPrNumber: z.number().int().optional(),
  versionPrNumbers: z.array(z.number().int()).optional(),
  versionPrRunId: z.string().optional(),
  versionPrMerged: z.boolean().optional(),
  versionPrMergeSha: z.string().optional(),
  versionPrAttempts: z.number().int().optional(),
  // What the current release PR snapshot was prepared for: the target version
  // and the pending business PR numbers it covered. A merged PR whose snapshot
  // no longer covers the pending scope is corrected through a new release PR.
  prVersion: z.string().optional(),
  prItemPrs: z.array(z.number().int()).optional(),
  prBaseSha: z.string().optional(),
  // The head SHA the release Worker's confirmed push left on the release PR
  // branch for the current snapshot (matched against the merged PR head).
  prHeadSha: z.string().optional(),
  // Frozen at the moment the release PR merge is confirmed: the target
  // version/tag, the pending PR set and the actual merged PR head. A restart
  // or retry verifies remote facts against these instead of recomputing.
  frozenVersion: z.string().optional(),
  frozenTag: z.string().optional(),
  frozenItemPrs: z.array(z.number().int()).optional(),
  mergedHeadSha: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

// One one-off task started from an IM conversation. The task is durable on
// its own (instruction, workspace, originating conversation) so a restart can
// deliver its result and, for a planned stop, resume it. The task Session is
// created in the workspace that started it; `repository` is an optional hint
// from the instruction, never an authorization check.
const task = z.object({
  taskId: z.string(),
  workspaceId: z.string(), // workspace the task Session is created in
  repository: z.string(), // optional target repository hint (may be empty)
  sourceWorkspaceId: z.string(), // workspace whose IM conversation started it
  conversationKey: z.string(),
  platform: z.string(),
  botId: z.string(),
  conversationId: z.string(),
  conversationType: z.enum(['dm', 'group']).optional(),
  replyTarget: z.unknown(),
  instruction: z.string(),
  runId: z.string().optional(),
  attempts: z.number().int().optional(),
  resultInboundKey: z.string().optional(),
  resultDeliveredAt: z.string().optional(),
  cancelRequestedAt: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export const superagentDomain = {
  name: 'workspace_superagent',
  version: 1,
  tables: {
    bindings: { valueSchema: workspaceBinding },
    bots: { valueSchema: botBinding },
    grants: { valueSchema: grant },
    auth_codes: { valueSchema: authCode },
    tickets: { valueSchema: ticket },
    runs: { valueSchema: run },
    events: { valueSchema: event },
    worktrees: { valueSchema: worktree },
    outbox: { valueSchema: outboxItem },
    calls: { valueSchema: callIntent },
    inbound: { valueSchema: inbound },
    im_conversations: { valueSchema: imConversation },
    managed_sessions: { valueSchema: managedSession },
    poll_state: { valueSchema: pollState },
    poll_snapshots: { valueSchema: pollSnapshot },
    releases: { valueSchema: release },
    tasks: { valueSchema: task },
  },
}

export const ticketKey = (workspaceId, repository, objectType, number) =>
  [workspaceId, repository, objectType, String(number)].join('|')

export const eventKey = (workspaceId, providerEventId) => `${workspaceId}|${providerEventId}`
export const worktreeKey = (workspaceId, branch) => `${workspaceId}|${branch}`
export const pollSnapshotKey = (workspaceId, objectType, number) => `${workspaceId}|${objectType}:${number}`
