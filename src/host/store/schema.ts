// The record schema of the SuperAgent store: bindings, tickets, Runs, events,
// worktrees, outbox and call intents. Everything that decides what a Worker may
// do or what already happened is defined here, independent of the Session log
// (Session logs are not a business record; see docs/design §4).
//
// The schema is the one definition of a record: `store/database.ts` validates
// every write against it and validates every stored document on open, so a value
// the schema refuses can neither reach the database nor come back out of it.
import { z } from 'zod'
import type { PlatformNumber } from '../util/number-id.ts'

export type { PlatformNumber }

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
  processed: z.object({ at: z.string(), prNumber: z.number().int().optional(), prUrl: z.string().optional(), round: z.string().optional(), complete: z.boolean().optional(), completedAt: z.string().optional(), blocked: z.string().optional() }).optional(),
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
  purpose: z.enum(['work', 'review', 'release', 'triage', 'task', 'epic']).optional(),
  releaseTaskId: z.string().optional(),
  // A release Run that repairs a failed version PR CI on the same branch.
  repair: z.boolean().optional(),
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
  deferredUntil: z.string().optional(), // a Run waiting for a held Session retries after this time
  deferrals: z.number().int().optional(), // consecutive deferrals, for the retry backoff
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

// One release task started by an IM confirmation: the target version/tag
// computed from the latest Git tag and the latest base commit is frozen here
// and survives restarts. The version PR and the verified merge commit are
// recorded so the tag and platform Release are created only for this task.
const releaseTask = z.object({
  taskId: z.string(),
  workspaceId: z.string(),
  forge: z.string().optional(),
  host: z.string().optional(),
  repository: z.string(),
  baseBranch: z.string(),
  state: z.enum(['preparing', 'pr_open', 'verifying', 'tagged', 'released', 'paused', 'cancelled']),
  resumeState: z.string().optional(),
  currentVersion: z.string(),
  currentTag: z.string().optional(),
  targetVersion: z.string(),
  targetTag: z.string(),
  bump: z.enum(['major', 'minor', 'patch']).optional(),
  notes: z.string().optional(),
  // The commit-title notes generated at confirm time, kept as the fallback
  // when the version PR description carries no release-notes block.
  generatedNotes: z.string().optional(),
  // Where `notes` came from: generated commit titles or the version PR block.
  notesSource: z.enum(['commits', 'pr']).optional(),
  // True while the task uses the generated fallback because the version PR
  // description had no release-notes block (recorded, never blocking).
  notesFallback: z.boolean().optional(),
  baseCommit: z.string().optional(),
  versionPrBranch: z.string(),
  versionPrRunId: z.string().optional(),
  versionPrAttempts: z.number().int().optional(),
  versionPrNumber: z.number().int().optional(),
  versionPrHead: z.string().optional(),
  versionPrBase: z.string().optional(),
  // The PR head commit bound by the creation receipt, and the latest commit
  // this task's own Worker Runs were authorized to push to the version PR
  // branch (a CI repair). The creation receipt keeps proving the PR identity;
  // the authorized head lets a task-owned repair push be accepted.
  versionPrHeadSha: z.string().optional(),
  versionPrAuthorizedHead: z.string().optional(),
  // A previous task of the same project whose merged version PR is recovered
  // after an explicit new confirmation (never by branch name alone).
  recoveredFromTaskId: z.string().optional(),
  // The platform event id of the CI failure that already scheduled a repair,
  // so the same failure event is never scheduled twice.
  lastRepairEventId: z.string().optional(),
  // Tag creation was attempted but its outcome is unknown (for example a lost
  // network response); cancel and recovery must check the remote tag first.
  tagCreatePending: z.boolean().optional(),
  mergeSha: z.string().optional(),
  tagSha: z.string().optional(),
  ciState: z.string().optional(),
  releaseUrl: z.string().nullable().optional(),
  error: z.string().optional(),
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

// One Epic Issue and the sub Issues its Worker planned for it. The plan is the
// schedule: every dependency edge, reviewed head and retry count lives here, so
// a restart recomputes what is due instead of resuming from memory. `sessionId`
// is the long-lived Epic Session every Epic turn resumes (ADR 0036).
const epicSub = z.object({
  subId: z.string(),
  key: z.string(),
  ticketId: z.string().optional(),
  number: z.number().int().optional(),
  title: z.string(),
  body: z.string(),
  dependsOn: z.array(z.string()),
  state: z.enum(['pending', 'running', 'awaiting_review', 'rework', 'merged', 'abandoned', 'blocked']),
  attempts: z.number().int(),
  runId: z.string().optional(),
  prNumber: z.number().int().optional(),
  prUrl: z.string().optional(),
  headSha: z.string().optional(),
  review: z.object({
    verdict: z.enum(['passed', 'changes_requested']),
    headSha: z.string().optional(),
    summary: z.string().optional(),
    at: z.string(),
  }).optional(),
  error: z.string().optional(),
  note: z.string().optional(),
})

const epic = z.object({
  epicId: z.string(),
  workspaceId: z.string(),
  ticketId: z.string(),
  number: z.number().int(),
  repository: z.string(),
  branch: z.string(),
  baseBranch: z.string(),
  state: z.enum(['planning', 'running', 'pr_open', 'done', 'needs_human', 'cancelled']),
  sessionId: z.string(),
  prNumber: z.number().int().optional(),
  prUrl: z.string().optional(),
  subs: z.array(epicSub),
  error: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

/**
 * Record types of every table, inferred from the zod schemas above: the same
 * schema validates a stored record and types it, so a record and its schema
 * can never drift apart.
 */
export type WorkspaceBinding = z.infer<typeof workspaceBinding>
export type BotBinding = z.infer<typeof botBinding>
export type Grant = z.infer<typeof grant>
export type AuthCode = z.infer<typeof authCode>
export type Ticket = z.infer<typeof ticket>
export type TicketLink = Ticket['links'][number]
export type Run = z.infer<typeof run>
export type RunReport = z.infer<typeof report>
export type Event = z.infer<typeof event>
export type Worktree = z.infer<typeof worktree>
export type OutboxItem = z.infer<typeof outboxItem>
export type CallIntent = z.infer<typeof callIntent>
export type Inbound = z.infer<typeof inbound>
export type ImConversation = z.infer<typeof imConversation>
export type ManagedSession = z.infer<typeof managedSession>
export type PollState = z.infer<typeof pollState>
export type PollSnapshot = z.infer<typeof pollSnapshot>
export type ReleaseTask = z.infer<typeof releaseTask>
export type Task = z.infer<typeof task>
export type Epic = z.infer<typeof epic>
export type EpicSub = Epic['subs'][number]

/** One Issue or PR is either of these; see `Ticket['objectType']`. */
export type ObjectType = Ticket['objectType']

/** Every table of the domain, by table name. */
export interface StorageRecords {
  bindings: WorkspaceBinding
  bots: BotBinding
  grants: Grant
  auth_codes: AuthCode
  tickets: Ticket
  runs: Run
  events: Event
  worktrees: Worktree
  outbox: OutboxItem
  calls: CallIntent
  inbound: Inbound
  im_conversations: ImConversation
  managed_sessions: ManagedSession
  poll_state: PollState
  poll_snapshots: PollSnapshot
  release_tasks: ReleaseTask
  tasks: Task
  epics: Epic
}

/** A declared table name. */
export type TableName = keyof StorageRecords

export const recordSchema = {
  // The logical name the records belong to (it names the store in a log line);
  // the physical layout is stamped by `database.ts`'s LAYOUT_VERSION, so there is
  // deliberately no second version number here to keep in step.
  name: 'workspace_superagent',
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
    release_tasks: { valueSchema: releaseTask },
    tasks: { valueSchema: task },
    epics: { valueSchema: epic },
  },
} satisfies {
  name: string
  tables: { [N in TableName]: { valueSchema: { parse(input: unknown): StorageRecords[N] } } }
}

/** The natural key of one Issue or PR ticket. */
export const ticketKey = (workspaceId: string, repository: string, objectType: ObjectType, number: PlatformNumber): string =>
  [workspaceId, repository, objectType, String(number)].join('|')

/** One Epic per Epic Issue ticket, so the ticket is the natural key. */
export const epicKey = (workspaceId: string, ticketId: string): string => `${workspaceId}|${ticketId}`

export const eventKey = (workspaceId: string, providerEventId: string): string => `${workspaceId}|${providerEventId}`
export const worktreeKey = (workspaceId: string, branch: string): string => `${workspaceId}|${branch}`
export const pollSnapshotKey = (workspaceId: string, objectType: ObjectType, number: PlatformNumber): string => `${workspaceId}|${objectType}:${number}`
