## Agent skills

### Issue tracker

Local Markdown under `.scratch/<feature-slug>/`.
See `docs/agents/issue-tracker.md`.

### Triage labels

`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`,
`wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout with `GLOSSARY.md` and `docs/adr/`.
See `docs/agents/domain.md`.

## Autonomous development

Make routine decisions using project conventions and available evidence.
Ask only for required confirmations or when ambiguity materially affects
correctness, business requirements, or an irreversible decision.

Use specs and tickets only for persistent tracking or decomposition.
For well-defined tasks, work directly from the request. Reserve
`/implement` for explicit user invocation.

Use the `skill` tool for the triggers below. If a required skill or
capability is unavailable, perform the equivalent work directly where
possible and report the limitation.

### Simplicity first

Follow KISS and YAGNI. Make the smallest correct change. Prefer idiomatic
code, existing patterns, reuse, and standard libraries. Avoid speculative
abstractions, unnecessary dependencies, configuration, compatibility
layers, unrelated refactoring, and scope expansion. Preserve contracts,
security, reliability, and testability.

### Research and design

- Reuse existing research. Invoke `research` when asked to investigate
  or when a material uncertainty requires primary-source verification.
  Keep temporary notes uncommitted in `.scratch/research/`. Save lasting
  findings in `docs/research/` with sources, dates, and relevant versions.
- Invoke `codebase-design` when designing or revising module interfaces,
  responsibilities, or test seams.
- Consult the glossary and relevant ADRs before related changes.
  Invoke `domain-modeling` when resolving domain terminology, changing
  the domain model, or writing glossary entries or ADRs.

### Implementation and review

- Before editing, note the starting commit (if any) and pre-existing
  changes, including untracked files. Preserve unrelated work.
- For every feature or bug fix, invoke `tdd` before implementation.
  State which public interfaces will be tested and what they cover.
  Existing test seams and interfaces explicitly specified in the request
  are pre-approved. Confirm any other seam before writing tests.
  Verify one failing test, then make the smallest change that passes it.
  Repeat one behavior at a time.
- For every task that changes code, invoke `code-review` after implementation.
  Unless the user specifies another baseline, use the starting commit
  or, if none exists, the initial working tree. Review only changes
  made for this task, including new files. Check them against
  project standards, the user's request and clarifications, and any
  applicable spec or ticket. Without a formal spec, supply the request
  as the review spec.
  Fix confirmed issues in scope and recheck the resulting diff.

### Documentation

- Update `GLOSSARY.md` as soon as a term is resolved or changes.
  Keep entries concise, consistent, and free of implementation details.
- Automatically record an established decision in `docs/adr/` only if
  it is costly to reverse, surprising without context, and involves a
  genuine trade-off. Follow the skill formats, preserve history, and
  never invent rationale or make decisions beyond your authority.

### Definition of done

Verify requirements, run relevant tests and project quality checks, and
repeat affected checks after fixes. Check the final diff for correctness,
scope, simplicity, and consistency with the glossary and ADRs. Update
docs alongside code only when warranted. Report verification results,
skipped checks, and remaining limitations.


## Release

- Do not change the project version during ordinary development. Update versions only when preparing a release.
- Use the exact target version supplied by the release task (from the release branch `release/vX.Y.Z`); never calculate or change it.
- Run `npm version <version> --no-git-tag-version` to update `package.json` and `package-lock.json` to that version, keeping both consistent.
- Run `npm run check` before submitting the release PR.
- Never create Git tags or publish packages manually; SuperAgent creates the tag and Release after the release PR is merged.
