// @ts-nocheck
// Only an open, internally created PR joins two Ticket histories. A branch
// name alone is reusable, and a PR that merely references an Issue is unrelated.
export function isOpenDevelopmentPr(ticket) {
  return ticket?.objectType === 'pr' && ticket.source?.kind === 'run'
    && ticket.state !== 'closed' && ticket.externalState === 'open'
}

export function developmentPr(repo, ticket, branch) {
  if (!branch) return null
  if (ticket.objectType === 'pr') return isOpenDevelopmentPr(ticket) && ticket.branch === branch ? ticket : null
  for (const link of ticket.links ?? []) {
    if (link.relation !== 'implemented-by') continue
    const pr = repo.tickets.get(link.ticketId)
    if (isOpenDevelopmentPr(pr) && pr.branch === branch && pr.workspaceId === ticket.workspaceId
      && pr.repository === ticket.repository) return pr
  }
  return null
}

// Older releases started a separate Session for each repair. Only explicit
// continuations can replace the PR creator, never those standalone repairs.
export function latestContinuations(repo) {
  const latest = new Map()
  for (const [, run] of repo.runs.entries()) {
    if (!run.continuationOf || run.purpose !== 'work' || !run.sessionId
      || !run.endedAt || run.evidence?.turnEnd !== 'completed') continue
    const previous = latest.get(run.continuationOf)
    if (!previous || run.startedAt >= previous.startedAt) latest.set(run.continuationOf, run)
  }
  return latest
}

export function developmentSessionId(repo, pr, worktreeId, continuations) {
  if (!pr || !worktreeId || pr.worktreeId !== worktreeId) return null
  const origin = repo.runOf(pr.source.runId)
  const matches = run => run?.purpose === 'work' && run.workspaceId === pr.workspaceId
    && run.branch === pr.branch && run.worktreeId === worktreeId
  if (!matches(origin)) return null
  const owner = repo.tickets.get(origin.ticketId)
  if (owner?.workspaceId !== pr.workspaceId || owner.repository !== pr.repository) return null
  const latest = (continuations ?? latestContinuations(repo)).get(origin.runId)
  return matches(latest) ? latest.sessionId : origin.sessionId || null
}
