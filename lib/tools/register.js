// Plugin tools. Two audiences:
//   * IM-triggered Session: reply, search issue, create issue — never code.
//   * Worker: report result, open the PR. Opening a PR goes through the
//     CallIntent ledger so the PR's internal source is provable (design §4.2).
// Every tool resolves its caller from `exec.agent`; a tool that depends on the
// Run identity rejects a Session that owns no active Run.

import { canonicalNumber } from '../util/number-id.js'

function tool(name, description, properties, required, execute) {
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
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      return await execute(args ?? {}, exec)
    },
  }
}

const str = description => ({ type: 'string', description })

export function registerTools(ctx, deps) {
  const disposers = []
  const register = (definition) => {
    const off = ctx.tools.register(definition)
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
    async (args, exec) => deps.reply(args.replyTargetRef, args.text, exec),
  ))

  register(tool(
    'superagent_search_issues',
    'Search issues and pull requests in this workspace project (read-only) to avoid creating duplicates.',
    { query: str('Search text (title/body).') },
    ['query'],
    async (args, exec) => deps.searchIssues(String(args.query ?? ''), exec),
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
    async (args, exec) => deps.createIssue(args, exec),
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
    async (args, exec) => deps.updateIssue(args, exec),
  ))

  register(tool(
    'superagent_get_ticket',
    'Read one Ticket (issue or pull request) with its runs and reports from this workspace.',
    { objectType: { type: 'string', enum: ['issue', 'pr'] }, number: { oneOf: [{ type: 'string' }, { type: 'number' }], description: 'Ticket number (a positive integer or the platform issue id).' } },
    ['objectType', 'number'],
    async (args, exec) => deps.getTicket(canonicalNumber(args.number) ?? '', String(args.objectType), exec),
  ))

  register(tool(
    'superagent_start_task',
    'Start a one-off task (any kind: documentation change, lookup, operations, or a change in any repository — including one that is not a configured workspace) from this IM conversation. The plugin starts a temporary task Session in this conversation\'s workspace, then delivers its result back to this conversation for you to reply to the user. The task is not limited by project or git repository.',
    {
      repository: str('Optional target repository hint (owner/repo). Only a hint for the task prompt and the result report; it is not validated or required — the task may work on any repository or none.'),
      instruction: str('What the task must accomplish, with any context and constraints (name the repository or project there when the task concerns one).'),
    },
    ['instruction'],
    async (args, exec) => deps.startTask(args, exec),
  ))

  register(tool(
    'superagent_release',
    'Manage the release task of this workspace project from an IM conversation. action="confirm" starts a release after the user confirms a version bump: the plugin computes and freezes the target version from the latest Git tag to the latest base commit, a Worker opens the version PR (release/vX.Y.Z) following the project AGENTS.md, and the plugin creates the tag and Release after a human merges it. action="status" reads the current task, action="cancel" ends an unfinished task that has not created its tag (keeping its error record and stopping its Worker Run; not after the tag exists), action="retry" resumes a paused one. Only an IM conversation Session may call it; one release task per project at a time.',
    {
      action: { type: 'string', enum: ['confirm', 'status', 'cancel', 'retry'], description: 'confirm: start a release; status: read the current release task; cancel: cancel an unfinished task; retry: resume a paused task.' },
      taskId: str('Release task id (optional; defaults to the project\'s open task).'),
    },
    ['action'],
    async (args, exec) => deps.release(args, exec),
  ))

  register(tool(
    'superagent_cancel_task',
    'Cancel a one-off task this IM conversation started (queued or running). Its result message will say it was cancelled.',
    { taskId: str('Task id (optional; defaults to the conversation\'s unfinished task).') },
    [],
    async (args, exec) => deps.cancelTask(args, exec),
  ))

  register(tool(
    'superagent_report',
    'Report the result of this Worker Run. You MUST call this before ending the turn. status: succeeded, failed, waiting, or needs_human.',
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
    async (args, exec) => deps.report(args, exec),
  ))

  register(tool(
    'superagent_push',
    'Push the current Run branch to origin through the plugin (records the push). Never pushes the base branch.',
    {},
    [],
    async (_args, exec) => deps.push(exec),
  ))

  register(tool(
    'superagent_create_pr',
    'Open a pull request from this Run branch to the base branch on GitHub. Push the branch first (git push origin HEAD). The plugin records the creation intent and source.',
    {
      title: str('PR title.'),
      body: str('PR body.'),
      base: str('Target base branch (defaults to the project base branch).'),
    },
    ['title', 'body'],
    async (args, exec) => deps.createPr(args, exec),
  ))

  register(tool(
    'superagent_comment',
    'Post one comment on the pull request or issue of this Run through the plugin (echo-suppressed). Use it for review findings; do not repeat an existing comment.',
    { body: str('Comment body (plain text or markdown).') },
    ['body'],
    async (args, exec) => deps.comment(args, exec),
  ))

  return () => { for (const off of disposers.splice(0)) try { off() } catch {} }
}
