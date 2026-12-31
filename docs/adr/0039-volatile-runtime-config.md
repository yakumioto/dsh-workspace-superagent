# ADR 0039 — Volatile runtime configuration

Date: 2026-12-30 · Status: accepted · Stage: Configuration without interrupting work (issue #218)

Superseded by ADR 0043 (2026-12-31): the plugin owns its settings file and
applies every save in place, so no field is volatile, nothing is committed by the
Host's Loader, and `save` no longer reports `applied`. What survives is recorded
in the Update note at the end of this ADR.

Amends ADR 0025 (its "a configuration save keeps the planned-stop path" decision
now applies only to a binding change: a runtime change no longer reloads the
plugin at all) and ADR 0020 (the `autoArchiveSessions` timer follows a save in
place instead of a restart). Related: ADR 0016 on the unified temporary Session
lifecycle, whose turn timeout is one of the fields this makes runtime.

## Context

Every configuration save restarted the plugin. DSH's Loader reloads a plugin
entry when the resolved Config differs from the running one, and the plugin's
disposer calls `service.stop()`: active Session turns are cancelled and every
Run in flight is marked `interruptedBy: shutdown`, then resumed on the next
start once its side effects are verified (ADR 0025 records the same cost for a
plugin update).

That reload is right for a change that alters what the plugin *is*: a
different workspace, a different repository, a different credential or
worktree layout cannot be honoured by a running instance, because those
values were consumed when the bindings were built. It is the wrong price for a
change that only retunes behaviour the plugin reads on each use — the
concurrency limit, a timeout, a prompt, the poll interval. An operator who
turns `maxConcurrency` from 2 to 3 during a busy afternoon interrupts the very
Workers whose queueing they were trying to adjust, and an IM user who sends a
message in the same moment loses the turn.

DSH has a mechanism for exactly this: a Schemastery field marked `.volatile()`
is committed by the Loader in place, without disposing the plugin entry. The
Loader's `config/entry.ts` computes the diff between the running and the
saved Config; `_commitVolatile()` writes each volatile field's new value into
the live reference and emits `loader/volatile-update` with the changed paths,
and a reload happens only when the diff is not volatile-only.

The mechanism has one hard shape constraint: a volatile field must sit on a
fixed object path, with no array and no other volatile field between it and
the root. Schemastery rejects anything else with
`volatile fields require a fixed object path without an enclosing volatile
field`, and DSH's config projector mirrors that rule. So a per-workspace
runtime value cannot be a field of its `workspaces` row: `workspaces` is an
array.

That constraint leaves three shapes for the change, and issue #218 names all
three. **(1) Only root fields become volatile, per-workspace values keep the
reload.** Rejected: the fields operators actually retune are the per-workspace
ones — concurrency, retry limit, the Session timeout — so this leaves the
reported pain exactly where it was and only stops a poll-interval save from
interrupting work. **(2) A root-level runtime-defaults block that the rows
still override.** Rejected: it puts the same value in two places, and the row
override is inside the array, so overriding still reloads. An operator would
set `maxConcurrency` in a place that either reloads or does nothing depending
on which one wins, and reading the effective value means reading two sources.
**(3) A root-level runtime map keyed by workspace path** — one volatile object
whose keys are paths, not an array — is the shape taken below.

One further variant was rejected outright: marking the whole `workspaces` array
volatile. It satisfies the schema, but then every binding change is committed in
place too, and a running plugin keeps using a repository, a token or a worktree
path the operator has just replaced — the failure this decision exists to
prevent, traded for the one it exists to fix.

## Decision

1. **A field is volatile when the plugin reads it at use time.** The volatile
   fields are the root `readinessPollMs`, `pollIntervalMs`,
   `autoArchiveSessions`, `updateRegistry` and `prompts`, plus the
   per-workspace runtime policy described in decision 3. Every one of them is
   read when the work needs it (a timer tick, a Run being scheduled, a prompt
   being built), never consumed while the bindings are built.

2. **Everything that decides what a Run is talking to keeps the reload.**
   Adding or removing a workspace row, and the row's `workspacePath`, `forge`,
   `host`, `apiUrl`, `repository`, `tokenRef`, `ghCommand`, `triggerLabels`,
   `allowedIdentities`, `baseBranch`, `worktreeDir`, `proxy` and `bot` bindings
   stay non-volatile. The plugin
   derives a workspace's bindings, forge adapter, credential resolution and
   worktree root once at start; committing a new value in place would leave
   the running instance on the old project while the operator sees the new one
   on the page. A reload is the only honest answer, and it is also the rare
   change: an operator binds a workspace once and then retunes it.

3. **Per-workspace runtime values live in a root-level `workspacePolicy` map.**
   Because no volatile field may sit under an array, the runtime half of a
   workspace row moves to `workspacePolicy`, keyed by `workspacePath`:

   ```yaml
   workspacePolicy:
     /path/to/project:
       maxConcurrency: 3
       retryLimit: 5
   ```

   It is `Schema.dict(workspacePolicySchema).volatile()`: the map is volatile as
   a whole, not field by field, so one entry replaces the whole map in place and
   saving two workspaces' runtime fields is one commit. The runtime merges it
   over the row (`mergeWorkspacePolicy`), with the row's own value as the
   fallback and the documented default last, so a config written before this
   change — runtime fields still inside the rows — keeps working unchanged. The
   row itself keeps those fields readable for the same reason: an old config is
   valid input, not an error.

4. **The page keeps presenting one form per workspace and writes the two halves
   apart.** The configuration page shows the runtime and binding fields of a
   workspace together, because to an operator they are one workspace. On save
   it projects each row's runtime fields into `workspacePolicy` and leaves the
   row carrying only its binding fields. The page therefore never asks the
   operator to know which half a field belongs to.

5. **The runtime reads live values, and a `loader/volatile-update` listener
   re-derives what was already computed.** `createRuntimeConfig(config)` exposes
   every volatile field as an accessor that reads the current value on each
   call (a plain config reads back unchanged, so the same accessors serve tests
   and old profiles). Nothing snapshots the config at start. On
   `loader/volatile-update` the service re-derives each binding's `policy` from
   the new map, reschedules the poll, readiness and reclaim timers to the new
   interval, and starts or stops the session-archive timer. There is no second
   source of truth: the live Config is the only one, and the derived binding
   policy is a cached projection that is rebuilt on the event.

6. **The save reply says which happened, by the Loader's own rule.** `save`
   returns `{ saved: true, applied: 'runtime' | 'reload' }`, decided by
   `classifyConfigChange`, which compares the two configs with only the
   volatile root keys removed (`readinessPollMs`, `pollIntervalMs`,
   `autoArchiveSessions`, `updateRegistry`, `prompts`, `workspacePolicy`).
   That is deliberately the same rule the Loader applies, so the reply tracks
   what actually happens: any non-volatile difference is a reload, and a
   workspace row is entirely non-volatile. A save that only rewrites
   `workspacePolicy` (and/or the other root volatile fields) is `'runtime'`;
   any change to a `workspaces` row — including the one-time migration save —
   is `'reload'`. The comparison is structural, not textual: it ignores key
   order and treats an absent key as equal to one set to `undefined`, which is
   what the Loader's strict `deepEqual` does, because a profile file can be
   hand-edited and a text comparison would then promise a restart that does not
   happen. The Loader descends a schema only for object fields, so every root
   field outside the volatile list — the `workspaces` array above all — is
   compared as strict raw data, and this comparison is that same rule rather
   than an approximation of it.
   The page shows "took effect immediately" or "restarting the plugin"
   accordingly, so an operator can tell whether their save interrupted
   anything.

## Consequences

- Retuning concurrency, retry limit, the Session timeout, a prompt, the poll
  interval, the archive switch or the update registry during active work takes
  effect immediately and interrupts nothing. This is the whole point.
- A binding change still reloads, and still costs what ADR 0025 describes: Runs
  in flight become a planned stop and resume after the next start verifies
  their side effects, and an IM turn in flight is cancelled. The page says so
  before the save shows as done.
- The first save of a config written before this change reloads once even when
  the operator only changed a runtime value: that save moves the runtime fields
  out of the rows into `workspacePolicy`, which is a row change. Every later
  runtime save is in place. The migration is not silent — the page reports the
  reload for that save.
- The config has two halves that a new field must be assigned to deliberately.
  A new runtime field that is added to the schema but not to
  `workspacePolicy` and the runtime accessors silently needs a reload again,
  and a new binding field that is mistakenly marked volatile leaves the running
  plugin on the old value. Both mistakes are invisible at start and only show
  up on the next save, so the field lists in `lib/config.js`,
  `lib/core/runtime-config.js` and this ADR must move together.
- `maxAwaitingApproval` is always present in a derived policy, unlike the other
  optional flags: admission compares it numerically (`> 0`), so an absent value
  would disable the awaiting-approval limit instead of applying the documented
  default of 20. The other flags are tested against `false`, so omitting them
  still means their default.
- Schemastery materializes an absent nested object inside a `workspacePolicy`
  entry as `{}`, so a resolved policy entry can carry `model: {}` even though
  the operator configured no model. `createRuntimeConfig().policyOf(path)`
  therefore drops any `model` without a complete `provider` + `model` pair, and
  `mergeWorkspacePolicy` treats only a complete pair as a model override. The
  page filters it the same way. A reader who sees `model: {}` in a resolved
  config or in the stored file must not read it as "a model was selected".
- A running plugin must not snapshot its config at start. Any code that reads
  `config.x` once and keeps the value is a bug after this decision, which is
  why every volatile read goes through the accessors rather than being read
  from the parameter.
- The whole `workspacePolicy` map is one volatile value, so saving two
  workspaces' runtime fields is one commit. A concurrent save from a second
  browser tab still loses the same way it always did — last write wins through
  the revision check on the page, not through a per-workspace merge.
- A `.volatile()` field is a DSH host feature, so this raises the host floor
  requirement implicitly rather than explicitly: the floor is unchanged at
  `>=0.3.0-rc.1` (ADR 0027), and that host already pins
  `cordis-plugin-loader` `~1.2.0`, which carries `_commitVolatile` and
  `loader/volatile-update`. A host below the floor would commit nothing and
  reload on every save, which is the old behaviour, not a broken one.

## Update 2026-12-31 — superseded by ADR 0043

The goal this ADR bought — retuning during active work interrupts nothing — is
no longer bought with a Host mechanism. The plugin reads its own
`<Harness home>/storages/workspace_superagent/settings.json` and applies a save
itself, so every save is an in-place change and no reload path exists to avoid:
`.volatile()` is gone from `src/config.ts`, `VOLATILE_CONFIG_KEYS` /
`isVolatileRef` / `readLive` are gone from `core/runtime-config.ts`, and the
`loader/volatile-update` listener is gone from the service.

What still holds:

- **Read-at-use-time accessors.** `createRuntimeConfig(config)` still exposes
  every runtime value as a call, never as a startup snapshot, and the running
  service still reads one live object for its whole life — a save replaces that
  object's fields.
- **The `workspacePolicy` map** as the per-workspace runtime half, still keyed
  by `workspacePath`, still merged over the row by `mergeWorkspacePolicy`, still
  what the page writes. Its justification changed: it is no longer the
  Schemastery fixed-path rule, only the place a save records fields that belong
  to a workspace.
- **Retune versus rebind**, now decided by the plugin alone
  (`classifyConfigChange` answers `retune` or `rebind`) because only the plugin
  knows what it has to bring in line. A rebind re-derives the bindings and
  restarts the enabled bots in place; it interrupts nothing either, so the
  distinction no longer implies a reload — it only decides how much is rebuilt.
- **The consequences worth remembering**: no config value may be snapshotted at
  start, and a new field must be classified as retunable deliberately, which is
  why `RETUNABLE_CONFIG_KEYS` is asserted by a test against the documented list.

What is gone: the `applied: 'runtime' | 'reload'` reply and its page notice, the
volatile marker and its fixed-path constraint, and the assumption that a
binding-field save costs a planned stop.
