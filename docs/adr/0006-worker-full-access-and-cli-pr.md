# ADR 0006 — Full access for all Sessions, no tool restrictions, prompts as configuration

Date: 2026-12-20 · Status: accepted

## Context

The plugin used to enforce behaviour with code:

1. A work Run's new Session ended up in the `workspace-write` sandbox even
   though the web profile sets `permission.defaultPreset: danger-full-access`.
   The runner's `setup` appends `approval/policy = never` before the host
   `agent/created` hook runs `permissionPresets.pinInitialPermission`. The host
   only applies `defaultPreset` to a genuinely fresh session; seeing the approval
   already set, it derives `custom` and fills only the missing `sandbox/mode`
   from the deployment default. The Work Run then could not write the shared git
   dir or caches outside /tmp.
2. A `tools/pre-execute` guard denied Worker `git merge`, `git push`, `git rebase`
   and forge merge/create commands; Sessions for an IM message and a review had tools removed
   by `tools.restrict`; review Runs were `read-only` and had their
   `agent-instructions` rewritten; plugin tools refused to push/open a PR from the
   base branch.
3. The instructions a Worker follows were fixed strings in the plugin.

The operator's position: the plugin is an assistant running on the operator's own
machine with the operator's own authority. Behaviour belongs in configurable
prompt text, not in hard tool blocks the operator cannot see or adjust.

## Decisions

1. **Every Session runs with full access.** In `setup`, before the host's
   default-preset hook, a Worker (work or review) writes
   `sandbox/mode = danger-full-access` and, when `permissionPresets` is
   available, calls `permissionPresets.set(session, 'danger-full-access')`.
   `approval/policy = never` stays so an unattended Run never blocks; it is a
   session knob, not a tool restriction. Sessions for an IM message are created without
   any sandbox pin.
2. **No technical restrictions on any Session (work, review or IM message).**
   - The `tools/pre-execute` guard (`lib/tools/guards.js`) and its listener are
     removed: `git commit`, `git push`, `git merge`, `git rebase`, `gh`/`glab`/`tea`
     and raw API calls all run.
   - `tools.restrict` is no longer called anywhere: review does not remove
     `bash`/write/plugin tools, IM-message Sessions are not reduced to read-only tools, and
     `ask_user_question` is not denied.
   - Review no longer replaces `agent-instructions` with the base-branch text and
     is no longer `read-only`; the reviewed checkout is still a detached tree.
   - `superagent_push` / `superagent_create_pr` no longer refuse the base branch.
   - Merging is left to a human by convention (and by the prompts), not by code.
3. **Prompts are configuration.** `Config.prompts = { worker, review, im }`
   holds the instruction text for what the Session is asked to do (updated by
   ADR 0016; the IM prompt is `prompts.im`, and issue #107 removed the legacy
   prompt/timeout keys). `buildWorkerPrompt` /
   `buildImPrompt` render `{name}` placeholders from the Run's durable context
   and fall back to the built-in default when a prompt is empty. The config page
   edits the three prompts; `normalizeDraft` validates them and drops empty ones.
   The default `worker` prompt points at the plugin tools but names no forbidden
   command.
4. **PR provenance keeps a branch rule.** A PR is internal when a confirmed
   `superagent_create_pr` CallIntent matches, or when its `headRef` equals the
   `branch` of a work Run in the same workspace (`gh pr create` from a Worker).
   The PR Ticket then carries `source: { kind: 'run', runId }`,
   `branch`/`worktreeId` and `implements` links to the Run's Issue; an existing
   external Ticket is upgraded on a later event. An unconfirmed creation intent
   on that branch still yields `provenance-unknown`. Author and PR body text
   never prove provenance.

## Consequences

- A work Run, a review Run and an IM message Session can run any command and use
  every tool; what they should do is stated by the prompts the operator edits in
  the config page.
- A PR opened from a branch no work Run owns stays external and gets a review Run.
- The provenance rule reads the Runs table in addition to the CallIntent ledger;
  `lib/core/provenance.js` stays pure, the branch lookup lives in the router.
- `lib/tools/guards.js`, `lib/core/review-guard.js`, `REVIEW_DENY` and
  `MAIN_DENY` no longer exist; tests that asserted denials are gone.
