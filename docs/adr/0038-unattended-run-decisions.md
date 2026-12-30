# ADR 0038 — An unattended Run decides for itself and never waits for a user

Date: 2026-12-30 · Status: accepted · Stage: Worker autonomy (issue #221)

Amends: ADR 0006 — its "no tool restrictions" survives untouched:
`ask_user_question` stays available, and the plugin answers it instead of
denying it. Decision 3 ("prompts are configuration") gains a floor that an
operator cannot edit away.

See ADR 0023 on the long-lived IM conversation Session — its
restate-and-confirm flow is the attended case that must keep waiting for the
user — and ADR 0026 on approval of external Issues: an approval only a human may
give stays with the operator.

## Context

A Run is a temporary Session driven by the plugin for a Ticket: the user who
triggered it may be asleep, may have closed the GUI, or may never open it at
all. Nothing in the plugin said so. The default Worker prompt carried a blanket
rule — "If information is missing, call `superagent_report` with status
`waiting` and describe what you are waiting for" — and the tool set is complete
by design (ADR 0006), including `ask_user_question`. Under those two facts a
Worker asked the user how it should place a configuration value (issue #218) and
the turn sat on a question with no human at the other end.

Two failures compound here. The prompt invited stopping for information the
Worker could have read itself — project conventions, an ADR, a library's own
source — and, even without an invitation, nothing stopped the question from
blocking. A fix has to cover both, because the plugin can only rely on the
second: operators edit the prompts (Decision 3 of ADR 0006), so any default
wording can be replaced by a wording that asks again.

The rules the repository already states must not be weakened. "Merging is left
to a human", "no technical restrictions", and the plugin never deciding a
business question all stay. The plugin also may not invent a permission: a fixed
answer that said "yes" to an approval, or picked an option, would be the plugin
choosing for the user.

## Decision

1. **The default Worker prompt says the Run is unattended.** `prompts.worker`
   states that no user is present, that nobody answers a question, approves an
   action or picks between options, that the Worker never waits for one and never
   hands an implementation trade-off to a user; that it decides such trade-offs
   itself from the project `AGENTS.md`, `GLOSSARY.md`, `docs/adr/`, the existing
   code and its conventions, and primary sources; and that at a trade-off it
   takes the smallest change that fits the existing model and is easiest to
   revert, recording the reason in the commit message, the pull request
   description or an ADR. The `review`, `task`, `release` and `epic` defaults
   keep their own scope, but their former blanket stopping rule is narrowed the
   same way.
2. **The stopping rule names what only the user can supply.** A Run stops only
   for a business requirement, an external credential or account, an
   irreversible operation, or a permission grant. Those are reported with
   `superagent_report` as `needs_human` (or `waiting` when the answer unblocks
   it) together with the options, the recommendation and the consequences. An
   implementation choice is never a reason to stop.
3. **The fixed rules are appended, not configured.** `buildWorkerPrompt`
   appends a `## Rules the plugin always appends` section, whose text says the
   rules are not configuration (`prompts.<key>` replaces the instructions above
   them, never this section), to every Run prompt: work,
   review, triage, task, release, epic. It lands after the operator-editable
   instructions, so editing a prompt in the config page replaces its instructions
   and cannot remove that section. It is the one append layer
   (`appendedRulesFor` in `lib/core/worker-prompt.js`); ADR 0040 adds the
   worker's self-review rule to the same section. The IM prompt is built by
   `buildImPrompt` and never receives it: an IM conversation is attended.
4. **The plugin answers a Run's question itself.** A `user-questions/request`
   listener (registered with `prepend`, so it answers before any host answerer
   that would wait for the GUI) claims a request when the calling Agent is a
   Session the plugin registered with an active `run`, and returns one answer per
   question immediately: `selected: []` plus the fixed reply. That reply reuses
   the two decision sentences of the fixed section, so the prompt and the reply
   state one policy in one place. It selects no option and approves nothing, so
   an approval-intent question reads as "not approved" instead of as consent the
   user never gave; it tells the Worker to decide by the project's own rules, or
   to escalate a genuinely user-only decision through `superagent_report`. Each
   intervention is logged with the Session and Run id, so an operator can see
   that a Worker tried to ask. This is chosen over failing the question: a
   failing tool call turns a decision the Worker should take itself into a
   finished Run and a `needs_human` Ticket for the operator — the outcome issue
   #221 removes — while the fixed reply keeps the turn moving and grants nothing.
5. **Everything else stays as it was.** No tool is removed or denied
   (ADR 0006), `approval` policy stays `never`, and no code path makes a business
   decision for the user. A Session whose registry entry has no `run` — an IM
   conversation, registered with its inbound key — falls through to the next
   answerer, so the restate-and-confirm flow of ADR 0023 still waits for the
   user. A question that carries no Agent, or comes from a Session the plugin
   does not own (a GUI Session), is left to the host answerers.
   A Run's Session is answered this way even while someone is watching it in the
   GUI: the Run is unattended by definition, so the answerer claims it before the
   GUI answerer would start waiting.

## Consequences

- A Run's own Session can no longer end a turn waiting for a user: whether the
  prompt sends it to `superagent_report` or it reaches for `ask_user_question`,
  the turn continues and the decision lands in the commit, the pull request
  description or an ADR. Only the Run is covered by this: subagents cannot ask at
  all, and a Session the plugin does not own is left to the host answerers, which
  may still wait for the GUI.
- A user-only decision is still the user's: the mechanisms only redirect the
  Worker to the report, which the operator (or the IM conversation) answers.
- The rule is stated twice for the default case — once in the editable default,
  once in the fixed section. That is deliberate: the operator owns the wording it
  can see and edit, the plugin guarantees the behaviour it cannot switch off.
  Only the two decision sentences are shared between them and with the fixed
  reply, so the three statements cannot drift apart.
- An operator can no longer make a Run ask a question through `prompts.worker`;
  the fixed section and the answerer are the floor, and a Run that needs a human
  answer reports it instead.
- The IM restate-and-confirm flow keeps its behaviour, and a regression test
  asserts that its questions still reach the human answerer.
