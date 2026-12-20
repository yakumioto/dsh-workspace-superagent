// Pre-execute policy: deny irreversible or out-of-scope shell commands for
// Worker Sessions. Merges, force-pushes to the base branch and raw `git push`
// are outside the Worker's authority: merges belong to a human; push goes
// through `superagent_push`. PR creation is allowed either through the plugin
// tool or the platform CLI: provenance no longer rests on the CallIntent alone,
// a PR whose head matches a work Run's branch is attributed to that Run.
const DENY_RULES = [
  { name: 'git-merge', test: command => /\bgit\b[^;&|]*\smerge\b/.test(command) },
  // Every platform's CLI: GitHub `gh pr merge`, GitLab `glab mr merge`,
  // Gitea `tea pulls merge`.
  { name: 'forge-pr-merge', test: command => /\b(?:gh\s+pr|glab\s+mr|tea\s+(?:pulls|pr))\s+merge\b/.test(command) },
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
        return { kind: 'deny', reason: `superagent-guard: ${rule.name} is not allowed for a Worker. Push with superagent_push, and leave merges to a human.` }
      }
    }
  }
  return null
}
