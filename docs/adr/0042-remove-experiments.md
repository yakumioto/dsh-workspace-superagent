# ADR 0042 — The probe harnesses leave the repository, their conclusions stay

Date: 2026-12-30 · Status: accepted · Stage: repository hygiene (issue #233)

Amends: ADR 0003 (the stage-3 GitLab/Gitea evidence it cites now points at this
record for the harness that produced it)

## Context

`experiments/` held 61 files from the project's first week: the stage 0 probes
that mapped the host (session follow-up, worktree switching, permission and
intent interception, IM ingress), the stage 1 harness that drove the whole
IM → Issue → Run → PR loop against a fake `gh` and a mock LLM, the stage 2
harness for external review and crash recovery, and the stage 3 harnesses that
reached a real local Gitea 1.22.6 and a real local GitLab CE 17.10.0.

They were the right thing to write at the time and they produced findings the
plugin still rests on. But by now they are dead weight in the working tree:

- **Nothing runs them.** They are not tests, they are not in CI, and no script,
  test or build step references them. `git ls-files experiments | wc -l` was 61
  and every one of those files was reachable only if a human remembered to
  `dsh --patch experiments/stage0/stage0.patch.yml`.
- **They cannot simply be re-run.** Each harness assumed a particular DSH
  version (0.3.0-rc.1 for stage 0), a scratch `DSH_HOME` under `/tmp`, a mock
  LLM adapter, and — for stage 3 — a local Docker Gitea and GitLab. Re-running
  one today means reconstructing that environment first; the script alone is
  not reproducible.
- **Their value is already captured.** Every conclusion lives in
  `docs/research/stage0-host-experiments.md`,
  `docs/research/stage3-git-platforms.md` and
  `docs/design/workspace-superagent-design.md`, and the behaviour those probes
  justified is now covered by the unit and integration tests under `tests/`.
- **They cost the reader.** A directory of one-off harnesses next to `lib/`
  suggests an entry point that does not exist, and it is the first place a
  newcomer looks when trying to reproduce a result.

The Epic that reorganizes the sources (#227) lists the removal as an explicit
goal, so the choice is not whether but how: what to keep, and how a future
reader gets a script back when they do need to reproduce a probe.

## Decision

1. **Delete the scripts; keep the conclusions.** `experiments/` is removed from
   the repository in one commit that contains nothing but the deletions, so the
   deletion has a commit that is exactly the directory's last state. The
   research documents keep every finding, number and quoted observation; what
   they lose is the script path.

2. **The deletion commit is the retrieval handle.** The commit that removes
   `experiments/` is the one whose subject is
   `chore: remove the experiments/ probe scripts from the repository`. Its
   parent holds the directory in full, so any single file can be read or
   restored without touching the working tree.

   Look the commit up by content rather than by id — the id is only stable as
   long as history is not rewritten, and this branch is still to be rebased
   onto the rest of the Epic:

   ```bash
   # the deletion commit, whenever it ends up living
   DEL=$(git log --format=%H --diff-filter=D -- experiments | head -1)

   # read one script as it was
   git show "$DEL^:experiments/stage0/verify.mjs"

   # restore the whole directory into a scratch place
   git archive "$DEL^" experiments | tar -x -C /tmp/experiments

   # restore it into the working tree (as newly staged files; unstage with
   # `git restore --staged experiments` if you do not mean to commit them)
   git checkout "$DEL^" -- experiments
   ```

   At the time of writing `DEL` is `c7093d5`, and `git log --diff-filter=D
   -- experiments` resolves to that commit. The documents that used to name a
   script now say the scripts are gone and point here, so this record is the
   single place the retrieval recipe is written down. If a future change ever
   has to resurrect a harness, it does so in a new commit against the current
   tree — this one is history, not a rebase target.

3. **Nothing else is removed or rewritten.** The research documents keep their
   original wording about what was observed and why it mattered; only the
   `experiments/...` paths become descriptions ("the stage-1 harness", "the
   crash probe") plus a pointer to this ADR. Deleting a directory is not a
   reason to re-edit a report's findings.

4. **A new probe goes where a new test would go.** If a question needs a probe
   again, the result belongs in `docs/research/` and the code that answers it
   belongs in a test under `tests/`; a fresh `experiments/` directory is not
   the default home for it.

## Consequences

- The working tree describes the plugin, not the archaeology behind it: every
  directory left is source, test, build, documentation or a build product.
- Reproducing a stage 0–3 probe now takes one extra command, and the recipe is
  in one place instead of being implied by a directory that no longer exists.
- The ADRs and research notes that cited a script still make their argument,
  because the argument was in the findings and the findings are still there.
- Should the retrieval commit ever become unreachable (a rewritten `main`, a
  shallow clone), the `--diff-filter=D` lookup finds nothing and the scripts are
  gone; that is on purpose. Nothing in the plugin's behaviour depends on them.
