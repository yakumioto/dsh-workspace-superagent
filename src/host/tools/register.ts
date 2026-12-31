// Plugin tools. Two audiences:
//   * IM-triggered Session: reply, search issue, create issue — never code.
//   * Worker: report result, open the PR. Opening a PR goes through the
//     CallIntent ledger so the PR's internal source is provable (design §4.2).
// Every tool resolves its caller from `exec.agent`; a tool that depends on the
// Run identity rejects a Session that owns no active Run.

import { canonicalNumber } from '../util/number-id.ts'
import type { ToolArgs, ToolExec } from '../core/assembly.ts'
import type { PlatformNumber } from '../util/number-id.ts'

/** One JSON Schema node of a tool's parameter list. */
type JsonSchemaNode = Record<string, unknown>

/**
 * One registered tool: the schema the model sees plus the execution the registry
 * runs. Written structurally instead of importing DSH's own tool types, which
 * this plugin does not depend on.
 */
export interface PluginToolDefinition {
  name: string
  description: string
  parameters: {
    type: 'object'
    properties: Record<string, JsonSchemaNode>
    required?: string[]
    additionalProperties: false
  }
  output: {
    schema: { type: 'object', additionalProperties: true }
    render(args: unknown, value: unknown): { type: 'text', text: string }[]
  }
  execute(args: ToolArgs | null | undefined, exec: ToolExec): Promise<unknown>
}

function tool(
  name: string,
  description: string,
  properties: Record<string, JsonSchemaNode>,
  required: string[],
  execute: (args: ToolArgs, exec: ToolExec) => unknown,
): PluginToolDefinition {
  return {
    name,
    description,
    parameters: {
      type: 'object',
      properties,
      ...(required.length ? { required } : {}),
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args: ToolArgs | null | undefined, exec: ToolExec): Promise<unknown> {
      return await execute(args ?? {}, exec)
    },
  }
}

const str = (description: string): JsonSchemaNode => ({ type: 'string', description })

/**
 * A tool source shaped like DSH's `AgentToolRegistry`: included once through
 * `ctx.tools.include()`, it lists its tools only for Agents granted here
 * (the unscoped view lists all, so the inclusion can name and conflict-check
 * them). Grants are keyed by the exact Agent object, so disposing an Agent or
 * a resolved Session drops its grant with the object.
 */
export interface AgentToolRegistry {
  /** Add one tool; the second registration of a name is a load-time failure. */
  register(definition: PluginToolDefinition): () => void
  /** The tool one Agent sees, or `undefined` when it was not granted or has no such name. */
  get(name: string, scope?: object): PluginToolDefinition | undefined
  /** Every tool an Agent sees; without an Agent, every registered tool. */
  getAll(scope?: object): readonly PluginToolDefinition[]
  /** Grant every tool this registry holds to one Agent. */
  grant(agent: object): void
  /** Remove every tool grant from one Agent (a borrowed host Agent returns clean). */
  revoke(agent: object): void
}

export function createAgentToolRegistry(): AgentToolRegistry {
  const definitions = new Map<string, PluginToolDefinition>()
  const granted = new WeakSet<object>()
  const all = (): PluginToolDefinition[] => [...definitions.values()]
  return {
    register(definition: PluginToolDefinition): () => void {
      if (definitions.has(definition.name)) throw new Error(`tool "${definition.name}" is already registered`)
      definitions.set(definition.name, definition)
      return () => { definitions.delete(definition.name) }
    },
    get(name: string, scope?: object): PluginToolDefinition | undefined {
      if (scope !== undefined && !granted.has(scope)) return undefined
      return definitions.get(name)
    },
    getAll(scope?: object): readonly PluginToolDefinition[] {
      if (scope === undefined) return all()
      return granted.has(scope) ? all() : []
    },
    /** Grant every tool this registry holds to one Agent. */
    grant(agent: object): void {
      granted.add(agent)
    },
    /** Remove every tool grant from one Agent (a borrowed host Agent returns clean). */
    revoke(agent: object): void {
      granted.delete(agent)
    },
  }
}

/**
 * The DSH tools service, as this module includes its registry into it: an
 * inclusion is answered with the disposer that removes it.
 */
export interface PluginToolsService {
  include(registry: Pick<AgentToolRegistry, 'get' | 'getAll'>): (() => void) | undefined
}

/** What `registerTools` needs of the host Context: the tools service only. */
export interface ToolsContext {
  tools: PluginToolsService
}

/**
 * The tool entries `registerTools` registers, one per tool: the same functions
 * the assembly filled into its cross-module object, so a tool call and an
 * internal call take the identical path. A tool answers whatever its handler
 * answers, which the registry serializes for the model.
 */
export interface ToolRegistryDeps {
  reply(ref: unknown, text: unknown, exec: ToolExec): Promise<unknown> | unknown
  searchIssues(query: string, exec: ToolExec): Promise<unknown> | unknown
  createIssue(args: ToolArgs, exec: ToolExec): Promise<unknown> | unknown
  updateIssue(args: ToolArgs, exec: ToolExec): Promise<unknown> | unknown
  getTicket(number: PlatformNumber | '', objectType: string, exec: ToolExec): Promise<unknown> | unknown
  startTask(args: ToolArgs, exec: ToolExec): Promise<unknown> | unknown
  release(args: ToolArgs, exec: ToolExec): Promise<unknown> | unknown
  cancelTask(args: ToolArgs, exec: ToolExec): Promise<unknown> | unknown
  report(args: ToolArgs, exec: ToolExec): Promise<unknown> | unknown
  push(exec: ToolExec): Promise<unknown> | unknown
  createPr(args: ToolArgs, exec: ToolExec): Promise<unknown> | unknown
  comment(args: ToolArgs, exec: ToolExec): Promise<unknown> | unknown
  epicPlan(args: ToolArgs, exec: ToolExec): Promise<unknown> | unknown
  epicReview(args: ToolArgs, exec: ToolExec): Promise<unknown> | unknown
  epicMerge(args: ToolArgs, exec: ToolExec): Promise<unknown> | unknown
  epicSub(args: ToolArgs, exec: ToolExec): Promise<unknown> | unknown
}

/**
 * Register the plugin tools with a per-Agent registry and include it in the
 * DSH tools service. Nothing is registered globally: `ctx.tools.getAll(agent)`
 * lists these tools only after the Agent was granted them, and a GUI Session
 * never is. Returns the disposer that drops the inclusion and all tools.
 */
export function registerTools(ctx: ToolsContext, deps: ToolRegistryDeps, registry: AgentToolRegistry): () => void {
  const disposers: (() => void)[] = []
  const register = (definition: PluginToolDefinition): void => {
    const off = registry.register(definition)
    if (typeof off === 'function') disposers.push(off)
  }

  register(tool(
    'superagent_reply',
    'Send a text reply from the Session started by an IM message to the conversation that asked. Use the replyTargetRef given in the [IM ...] message header.',
    {
      replyTargetRef: str('The conversation/ref token from the incoming message.'),
      text: str('Plain text reply for the user.'),
    },
    ['replyTargetRef', 'text'],
    async (args: ToolArgs, exec: ToolExec) => deps.reply(args.replyTargetRef, args.text, exec),
  ))

  register(tool(
    'superagent_search_issues',
    'Search issues and pull requests in this workspace project (read-only) to avoid creating duplicates.',
    { query: str('Search text (title/body).') },
    ['query'],
    async (args: ToolArgs, exec: ToolExec) => deps.searchIssues(String(args.query ?? ''), exec),
  ))

  register(tool(
    'superagent_create_issue',
    'Create an issue (feature or bug) in this workspace project. A feature gets the enhancement label, a bug gets the bug label. Returns the real issue number and URL. Repeated requests with the same title return the existing issue instead of creating a duplicate.',
    {
      kind: { type: 'string', enum: ['feature', 'bug'] },
      title: str('Concise issue title.'),
      body: str('Issue body: goal, scope, acceptance for features; reproduction, actual, expected, environment for bugs.'),
    },
    ['kind', 'title', 'body'],
    async (args: ToolArgs, exec: ToolExec) => deps.createIssue(args, exec),
  ))

  register(tool(
    'superagent_update_issue',
    'Update an existing issue of this workspace project: its title, body and/or labels. Only issues of this workspace repository can be updated. When the issue is being worked on right now, the change is steered into the active Worker Session instead of queuing a new Run.',
    {
      number: { oneOf: [{ type: 'string' }, { type: 'number' }], description: 'Issue number to update (a positive integer or the platform issue id, e.g. IL67YF).' },
      title: str('New issue title (optional).'),
      body: str('New issue body, replacing the current one (optional).'),
      labels: { type: 'array', items: { type: 'string' }, description: 'Complete replacement label set (optional).' },
    },
    ['number'],
    async (args: ToolArgs, exec: ToolExec) => deps.updateIssue(args, exec),
  ))

  register(tool(
    'superagent_get_ticket',
    'Read one Ticket (issue or pull request) with its runs and reports from this workspace.',
    { objectType: { type: 'string', enum: ['issue', 'pr'] }, number: { oneOf: [{ type: 'string' }, { type: 'number' }], description: 'Ticket number (a positive integer or the platform issue id).' } },
    ['objectType', 'number'],
    async (args: ToolArgs, exec: ToolExec) => deps.getTicket(canonicalNumber(args.number) ?? '', String(args.objectType), exec),
  ))

  register(tool(
    'superagent_start_task',
    'Start a one-off task (any kind: documentation change, lookup, operations, or a change in any repository — including one that is not a configured workspace) from this IM conversation. The plugin starts a temporary task Session in this conversation\'s workspace, then delivers its result back to this conversation for you to reply to the user. The task is not limited by project or git repository.',
    {
      repository: str('Optional target repository hint (owner/repo). Only a hint for the task prompt and the result report; it is not validated or required — the task may work on any repository or none.'),
      instruction: str('What the task must accomplish, with any context and constraints (name the repository or project there when the task concerns one).'),
    },
    ['instruction'],
    async (args: ToolArgs, exec: ToolExec) => deps.startTask(args, exec),
  ))

  register(tool(
    'superagent_release',
    'Manage the release task of this workspace project from an IM conversation. action="confirm" starts a release after the user confirms a version bump: the plugin computes and freezes the target version from the latest Git tag to the latest base commit, a Worker opens the version PR (release/vX.Y.Z) following the project AGENTS.md, and the plugin creates the tag and Release after a human merges it. action="status" reads the current task, action="cancel" ends an unfinished task that has not created its tag (keeping its error record and stopping its Worker Run; not after the tag exists), action="retry" resumes a paused one. Only an IM conversation Session may call it; one release task per project at a time.',
    {
      action: { type: 'string', enum: ['confirm', 'status', 'cancel', 'retry'], description: 'confirm: start a release; status: read the current release task; cancel: cancel an unfinished task; retry: resume a paused task.' },
      taskId: str('Release task id (optional; defaults to the project\'s open task).'),
    },
    ['action'],
    async (args: ToolArgs, exec: ToolExec) => deps.release(args, exec),
  ))

  register(tool(
    'superagent_cancel_task',
    'Cancel a one-off task this IM conversation started (queued or running). Its result message will say it was cancelled.',
    { taskId: str('Task id (optional; defaults to the conversation\'s unfinished task).') },
    [],
    async (args: ToolArgs, exec: ToolExec) => deps.cancelTask(args, exec),
  ))

  register(tool(
    'superagent_report',
    'Report the result of this Worker Run. You MUST call this before ending the turn. status: succeeded, failed, waiting, or needs_human. A work Run may report succeeded only after its branch has an open or merged pull request/MR (create it before reporting; the plugin verifies this at Run end) and only after it has reviewed its own change; reporting succeeded while a subagent you started is still working is refused, so wait for it and handle its conclusion first.',
    {
      status: { type: 'string', enum: ['succeeded', 'failed', 'waiting', 'needs_human'] },
      summary: str('What you did / what happened.'),
      changes: { type: 'array', items: { type: 'string' } },
      links: { type: 'array', items: { type: 'string' } },
      checks: str('Commands/checks run and their results.'),
      unverified: str('What you could not verify.'),
      next: str('What should happen next.'),
    },
    ['status', 'summary'],
    async (args: ToolArgs, exec: ToolExec) => deps.report(args, exec),
  ))

  register(tool(
    'superagent_push',
    'Push the current Run branch to origin through the plugin (records the push). Never pushes the base branch.',
    {},
    [],
    async (_args: ToolArgs, exec: ToolExec) => deps.push(exec),
  ))

  register(tool(
    'superagent_create_pr',
    'Open a pull request from this Run branch to the base branch on GitHub. Push the branch first (git push origin HEAD). The title must follow Conventional Commits: "type(scope): summary" with type feat, fix, docs, chore, refactor, perf, test, build, ci, style or revert, marking a breaking change with "!" or a BREAKING CHANGE: footer. The plugin records the creation intent and source. A work Run must end with a PR/MR on its branch; call this (or the platform CLI) before reporting succeeded.',
    {
      title: str('PR title.'),
      body: str('PR body.'),
      base: str('Target base branch (defaults to the project base branch).'),
    },
    ['title', 'body'],
    async (args: ToolArgs, exec: ToolExec) => deps.createPr(args, exec),
  ))

  register(tool(
    'superagent_comment',
    'Post one comment on the pull request or issue of this Run through the plugin (echo-suppressed). Use it for review findings; do not repeat an existing comment.',
    { body: str('Comment body (plain text or markdown).') },
    ['body'],
    async (args: ToolArgs, exec: ToolExec) => deps.comment(args, exec),
  ))

  // ---- Epic orchestration (ADR 0036) --------------------------------------
  // These four are the whole surface of an Epic turn: declare the plan, review
  // a sub PR, merge a passing one, and decide about a failed one.

  register(tool(
    'superagent_epic_plan',
    'Declare (or replace) the plan of the Epic Issue this Run belongs to: one entry per sub Issue with a short key, a title, an optional body and optional dependency keys. The plugin creates one ordinary Issue per entry and schedules them by dependency. Re-planning is refused once a sub has started to be dropped or the Epic already has its own pull request.',
    {
      subs: {
        type: 'array',
        description: 'The sub Issues, in reading order.',
        items: {
          type: 'object',
          properties: {
            key: str('Short label for this sub ("01", "02"); it also names dependency edges.'),
            title: str('Sub Issue title.'),
            body: str('Sub Issue body: what to build and its acceptance (optional).'),
            dependsOn: { type: 'array', items: { type: 'string' }, description: 'Plan keys this sub must wait for (optional).' },
          },
          required: ['key', 'title'],
          additionalProperties: false,
        },
      },
    },
    ['subs'],
    async (args: ToolArgs, exec: ToolExec) => deps.epicPlan(args, exec),
  ))

  register(tool(
    'superagent_epic_review',
    'Record exactly one review verdict on a sub issue pull request of this Epic and post it as a comment on that pull request. The verdict is bound to the reviewed commit: a later push invalidates it.',
    {
      key: str('Plan key of the sub ("01").'),
      verdict: { type: 'string', enum: ['passed', 'changes_requested'], description: 'passed to allow the merge, changes_requested to rework the sub.' },
      summary: str('The review conclusion: findings and next steps.'),
    },
    ['key', 'verdict', 'summary'],
    async (args: ToolArgs, exec: ToolExec) => deps.epicReview(args, exec),
  ))

  register(tool(
    'superagent_epic_merge',
    'Merge a sub issue pull request of this Epic into the Epic branch. Only allowed when the sub passed its review for its current commit and the platform reports the pull request ready (open, not a draft, no conflict, checks passed). This never merges the Epic branch into the project base branch.',
    { key: str('Plan key of the sub ("01").') },
    ['key'],
    async (args: ToolArgs, exec: ToolExec) => deps.epicMerge(args, exec),
  ))

  register(tool(
    'superagent_epic_sub',
    'Decide about a sub issue of this Epic that failed or whose review requested changes: "rework" retries it on the same branch and pull request, "abandon" gives up on it and blocks the subs that depend on it. A sub that reaches the rework limit blocks the Epic until a human steps in.',
    {
      key: str('Plan key of the sub ("01").'),
      action: { type: 'string', enum: ['rework', 'abandon'] },
      reason: str('Why: what went wrong and what the retry should do differently.'),
    },
    ['key', 'action'],
    async (args: ToolArgs, exec: ToolExec) => deps.epicSub(args, exec),
  ))

  // Registering after the definitions exist also makes a name conflict fail
  // plugin load instead of silently offering an ambiguous tool.
  const includeOff = ctx.tools.include(registry)
  return () => {
    try { if (typeof includeOff === 'function') includeOff() } catch {}
    for (const off of disposers.splice(0)) try { off() } catch {}
  }
}
