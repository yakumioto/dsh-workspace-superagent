// Pre-execute policy: deny irreversible or out-of-scope shell commands for
// Worker Sessions. Consolidating merges, force-pushes to the base branch and
// direct PR creation through git/gh are all outside the Worker's authority:
// merges belong to a human; PR creation belongs to the plugin tool so its
// CallIntent ledger records the PR's provenance (design §7).
const DENY_RULES = [
  { name: 'git-merge', test: command => /\bgit\b[^;&|]*\smerge\b/.test(command) },
  // Every platform's CLI: GitHub `gh pr merge`, GitLab `glab mr merge`,
  // Gitea `tea pulls merge`; and direct PR/MR creation outside the plugin tool.
  { name: 'forge-pr-merge', test: command => /\b(?:gh\s+pr|glab\s+mr|tea\s+(?:pulls|pr))\s+merge\b/.test(command) },
  { name: 'forge-pr-create', test: command => /\b(?:gh\s+pr|glab\s+mr|tea\s+(?:pulls|pr))\s+(?:create|new)\b/.test(command) },
  // Merge API calls through curl (GitHub/GitLab/Gitea all expose .../merge).
  { name: 'forge-merge-api', test: command => /\bmerge_requests\/\d+\/merge\b|\/pulls\/\d+\/merge\b/.test(command) },
  { name: 'git-rebase', test: command => /\bgit\b[^;&|]*\srebase\b/.test(command) },
  { name: 'git-push', test: command => /\bgit\b[^;&|]*\bpush\b/.test(command) },
]

export function guardDecision(toolName, args, role) {
  if (role !== 'worker') return null
  if (toolName === 'bash' || toolName === 'shell') {
    const command = String(args?.command ?? '')
    for (const rule of DENY_RULES) {
      if (rule.test(command)) {
        return { kind: 'deny', reason: `superagent-guard: ${rule.name} is not allowed for a Worker. Push with superagent_push, open PRs with superagent_create_pr, and leave merges to a human.` }
      }
    }
  }
  return null
}
