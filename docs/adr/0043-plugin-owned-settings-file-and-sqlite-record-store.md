# ADR 0043 — The plugin owns its settings file and its SQLite record store

Date: 2026-12-31 · Status: accepted · Stage: Storage and configuration ownership

Amends ADR 0001 (decision 9: "all business state lives in one storage domain" —
one domain, now the plugin's own SQLite database instead of a Host storage unit)
and ADR 0037 (the store it drains before closing is this database; the stop
order is unchanged).
Supersedes ADR 0039: a save no longer rides the Host's Loader at all, so nothing
is volatile, no save reloads the plugin, and the reply has no `applied` field.

## Context

The plugin kept both its business state and its configuration in the Host.

**Business state** went through `ctx.storageDomain.open(superagentDomain)`, the
Host's `dsh-storage-json` backend: one storage domain, one JSON document per
unit, and — this is the part that stopped working — that backend rewrites the
whole document on every write. The live file was 9.4 MB pretty-printed
(`events` 3.36 MB, `tickets` 0.77 MB, `poll_snapshots` 0.62 MB, `runs` 0.52 MB,
`calls` 0.44 MB), so advancing one poll cursor or marking one inbound message
`done` serialized and wrote all of it. The write rate is the plugin's own: a
poll round touches `poll_state` and `poll_snapshots` per workspace per interval,
an IM message touches `inbound` and possibly `outbox`, and every Run touches
`runs`, `events` and `calls`. The document grows with history the plugin keeps
on purpose (tickets never disappear), so the cost per write grows with the age
of the deployment.

**Configuration** lived in the operator profile's `cordis.patch.yml`, in the
row the plugin is installed with, and was saved through the Host's config
editor. That put the plugin's own business configuration in the Host's
composition file, and it made every save ride the Loader: a changed Config
disposes the plugin entry and starts a new one, which cancels IM turns and turns
in-flight Runs into a planned stop. ADR 0039 bought that back with
`.volatile()` — the Loader commits a volatile field in place — at a price: a
volatile field may only sit on a fixed object path, so per-workspace runtime
values could not live in their `workspaces` row and had to be moved into a
root-level `workspacePolicy` map, the save had to be classified twice (once by
the plugin, once by the Loader) to report `applied: 'runtime' | 'reload'`, and a
binding change still reloaded everything.

Two Host facts decided where the fix can live:

- The Host composes its own storage (`dsh-base/cordis.patch.yml` wires
  `storage` + `storage-json` with `root: dshHomePath('storages')` +
  `storage-domain` with `backend: json`). A plugin cannot add a composition row,
  so it cannot ask the Host for a different backend.
- `@deepseek-ai/dsh-storage-sqlite` exists on npm only from `0.4.0-rc.2`, while
  this plugin's floor is `engines.dsh >=0.3.0-rc.1 <0.5.0-0` and its CI matrix
  pins `0.3.0-rc.1`, `0.3.0-rc.5`, `0.4.0-rc.1` — none of which ships it. Using
  it would mean raising the floor and dropping two supported Hosts, to reach a
  key/value service that is still not this plugin's own file.

Node at the floor already ships `node:sqlite` (`DatabaseSync`), which the tests
exercise, so a database needs no dependency at all — and
`tests/host/manifest.test.mjs` forbids adding a `@deepseek-ai/*` dependency
anyway.

## Decision

1. **The plugin owns both of its files, under one directory in the Harness
   home.** `<Harness home>/storages/workspace_superagent/settings.json` holds the
   operator's configuration and
   `<Harness home>/storages/workspace_superagent/superagent.db` holds the
   business records. The directory is `0700` and both files `0600`: the settings
   file carries the bot credentials an operator typed in, and the database
   carries the whole business record of every workspace. `store/paths.ts` is the
   one place those names exist, and the plugin resolves the Harness home from the
   Host (`profileContext.home`, then `DSH_HOME`) rather than assuming a path.

2. **One SQLite table per record kind, one row per record.** Each of the 18
   tables is `(key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)`, where
   `value` is the record's JSON document and `key` is the natural key the schema
   already defines (`ticketKey`, `epicKey`, `eventKey`, `worktreeKey`,
   `pollSnapshotKey`, and the plain ids the other tables key by). A record update
   is one `INSERT … ON CONFLICT DO UPDATE` of one row, so it no longer rewrites
   its neighbours, and the journal mode is WAL so a write does not rewrite the
   database file either. `synchronous = FULL` is deliberate: the modules act on
   the assumption that a write they awaited is durable.

3. **Reads stay synchronous; the database is mirrored in memory.** Every module
   calls `repo.tickets.get(…)` and expects an answer, so `openDatabase` loads
   each table into a `Map` once and a write goes database-first, mirror-second:
   a write the database refuses never appears in the mirror either, and a read
   is the same lookups over the same shapes the domain offered. The store keeps
   the previous seam — `get`, `entries`, `keys`, `size`, `put`, `delete` — so
   the repo, and every module above it, is unchanged.

4. **The schema is validated on both sides of the disk.** A write parses the
   record with its zod schema before it reaches the database, and the open
   parses every stored document before it reaches the mirror. A stored document
   that no longer matches therefore refuses the open with the table and key
   named, instead of reaching a module as a typed value it is not.

5. **The layout is stamped and checked, never migrated.** The physical layout
   lives in `PRAGMA user_version` (`LAYOUT_VERSION = 1`). A file with another
   version, or with tables but no stamp, refuses the open. The plugin keeps no
   compatibility path (this ADR's own reason for not reading the old JSON), and
   a migration nobody can test against real history is worse than a refusal an
   operator can read.

6. **Configuration is the plugin's own document, written and applied by the
   plugin.** `openSettings(path)` reads one JSON object, validates it against
   the same `Config` schema the plugin always exported, and keeps it as the live
   object the running service reads: a save parses the next document, writes it
   through a sibling temporary file, `fsync` and a rename, and only then replaces
   the live object's fields. The page therefore edits the shape it always
   edited, `settings.json` stays hand-editable, and a refused write leaves both
   the file and the running configuration untouched.

7. **A save is applied in place, always.** There is no Host config editor, no
   Loader reconcile, no plugin reload, no process restart, and no interrupted
   Run or IM turn. `classifyConfigChange(previous, next)` now answers what the
   *plugin* has to bring in line:

   - `retune` — only the fields read at the moment of use changed
     (`readinessPollMs`, `pollIntervalMs`, `autoArchiveSessions`,
     `updateRegistry`, `prompts`, `workspacePolicy`): rewrite each binding's
     policy and re-arm the timers.
   - `rebind` — anything else (a workspace row, its bindings, a bot) re-derives
     the bindings and brings the bot connections in line. An adapter keys its
     connection by `botId` and ignores a start for one it already serves, so a
     bot whose connection actually changed — first appearance, a different
     platform, a rotated `clientId`/`clientSecret`, or `enabled: false` — is
     stopped first, and only then started again when it is still enabled. A bot
     the save left as it was keeps its connection. A rebind cancels nothing:
     no Run and no IM turn is interrupted.

   A save whose file write succeeded is reported as saved even if the in-place
   apply then fails (a Host service refusing a workspace, say): the file is what
   the next start reads, so that failure is logged for the operator instead of
   being reported as a refused save that would contradict the file. A save whose
   write fails changes neither the file nor the live configuration.

   `save` answers `{ saved: true }`; there is no second outcome to report, so
   the `applied` field and the "restarting the plugin" notice are gone.

8. **No field is volatile.** With the plugin owning its file, the marker it used
   to give the Loader describes nothing: `.volatile()` is removed from the
   schema, the `loader/volatile-update` listener is gone, and `apply(ctx)` takes
   no config argument because the Harness row it is installed with carries none.
   The `workspacePolicy` map survives — not because Schemastery needs a fixed
   path, but because the page still writes one form per workspace and the map is
   where a save records the runtime half.

## Consequences

- One record write touches one row. The cost of a poll tick, an IM message or a
  Run no longer depends on how much history the deployment has accumulated.
- The whole process holds every record in memory, as it did before: the previous
  domain answered from memory too, and the mirror is the same order of magnitude
  as the document it replaces. A deployment whose records outgrow memory would
  need a paged read seam, which nothing here provides.
- Two files can now disagree. `settings.json` names workspaces and bots; the
  database holds bindings, tickets and Runs keyed by the workspace id the Host
  registry gave them. Removing a row disables its binding and leaves its tickets
  (the previous behaviour), and nothing enforces the reference across the two
  files.
- There is no compatibility path, by decision: the old
  `workspace_superagent.json` is not read and the profile row's `config` is not
  consulted. A deployment therefore moves its workspace rows into
  `settings.json` and either starts with an empty database or copies the tables
  across once, outside the plugin: the deployment this ADR was written on did the
  latter with a throwaway script that opened the real `openDatabase` and
  `put()` every record, so the plugin's own validation decided what came across
  (3,944 records, none rejected). That script is not shipped, is not a code path,
  and is not kept: a later deployment starts empty unless it repeats the
  exercise.
- Backing up a running deployment means copying `superagent.db` together with
  its `-wal` and `-shm` siblings; a copy of the `.db` alone can be behind. After
  a clean stop the database is a single file.
- A layout change is a hard refusal, so the recovery from a future incompatible
  format is an operator action (delete or export the database), not a code path.
- The `store/` directory is now the plugin's own medium: a reader who wants to
  know what is durable reads `paths.ts`, `settings.ts` and `database.ts`, and no
  longer has to know how the Host composes its storage.
- "No compatibility path" is about the storage medium, not about the settings
  schema: a bot row may still spell its credentials `clientIdRef` /
  `clientSecretRef`, which the normalizer and `syncBindings` read as the same
  values those names held before. That support predates this ADR (the values were
  always plain strings, never resolved through `ctx.credentials`) and is kept.

## Considered Options

- **Stay on `dsh-storage-json`.** The write amplification is the reported
  problem; nothing in the Host's backend can be tuned per unit, and a plugin
  cannot compose a different backend.
- **Depend on `@deepseek-ai/dsh-storage-sqlite`.** Not installable for three of
  the four supported Hosts (and not a declared dependency this repository may
  add), and it would still be the Host's key/value service rather than this
  plugin's file next to its settings.
- **Move only the records to SQLite and keep the config in the profile row.**
  That keeps the Loader in the save path, and therefore keeps ADR 0039's
  volatile split, its double classification and its `workspacePolicy`
  workaround, to solve the smaller half of the problem.
- **One database for settings and records.** A write-heavy record store and the
  operator's configuration have different failure and backup stories; a layout
  refusal or a corrupted record would take the configuration down with the
  history, and the operator could no longer fix the file by hand.
- **No mirror — read from the database on demand.** Every module reads
  synchronously (`repo.tickets.get(…)`), so this would turn the read seam async
  in dozens of places to save memory the previous domain already spent.
- **Ship a converter from the old JSON.** Out of scope for this change: the old
  document is a snapshot of a plugin layout that is changing in the same commit,
  so a converter would encode a format that no longer exists on either side, and
  it would have to live in the tree as dead code the day it was finished. The
  one-off copy described under Consequences is the cheaper way to keep history
  for the deployment that actually has some.
