# ADR 0027 — Use the DSH client UI primitives and raise the DSH host floor to 0.3.0-rc.1

Date: 2026-12-26 · Status: accepted

> **Update (2026-12-29, issue #193):** the `dsh-compat` matrix now tracks the current `0.4.0` host as `0.4.0-rc.1` instead of `0.4.0-alpha.1`; the host floor in `engines.dsh` is unchanged. The decision below is preserved as recorded.

Amends the research conclusion in `docs/research/dsh-config-page.md` (do not
require the client primitives) and the host floor in `engines.dsh` (was
`>=0.2.2-rc.1`). Related: `docs/research/dsh-config-page.md`.

## Context

The control panel was rebuilt to the user's DSH design prototype (issue #154):
a sticky tab header, an aggregated inbox with filters, a workspace status table
with state dots, `<details>`-grouped workspace forms, and native controls. The
prototype's client uses `@deepseek-ai/dsh-client-ui-primitives` for `Button`,
`StateDot`, `Switch`, `Tag` and its icon set, which replaces the hand-written
`wsa-btn`/checkbox/`▾` markup with the same components DSH's own pages use.

The earlier research (`docs/research/dsh-config-page.md`, 2026-12-19 on
0.3.0-rc.1) advised against requiring the primitives: it is an unstable
internal surface and the DSH-authored plugin template does not use it. It also
recorded the package facts that make it impossible on the old floor:
`@deepseek-ai/dsh-client-ui-primitives` has no `./client` export (and no
`dsh.client` declaration) in the 0.2.2 line; the package became an
`immediately: true` dynamic client package with a `./client` export in
0.2.3-alpha.3.

Maintaining the 0.2.2 floor would therefore mean hand-copying the prototype's
controls, state dots, tags and icons, including their DPR-aware strokes and
tones — differing from every DSH-native page and drifting from the prototype
the user asked for.

## Decision

1. **The client requires the DSH client primitives.** The client sources under
   `src/client/` import `@deepseek-ai/dsh-client-ui-primitives`, so the bundled
   `client.js` requires it for `Button`, `StateDot`,
   `Switch`, `Tag` and icons; `package.json` lists
   `@deepseek-ai/dsh-client-ui-primitives` in `dsh.client.inject` so the
   `immediately: true` row loads before this bundle, per the shared baseline
   rules in `dsh-client-modules` ("immediately rows of ui-slots, ui-primitives
   and ui-dockkit" answer the baseline). Styles stay on the `--dsw-*` semantic
   tokens the primitives use.
2. **The supported DSH host floor rises to `0.3.0-rc.1`** (`engines.dsh`:
   `>=0.3.0-rc.1 <0.5.0-0`). That is the lowest release line whose CI matrix
   and client module baseline are still verified: 0.2.2 has no primitives
   client module, 0.2.3 is an alpha line never in the compat matrix, and 0.3.0
   rc is the first verified line that has the primitives `./client`. The
   `dsh-compat` matrix drops `0.2.2-rc.1` and `0.2.2-rc.5` and keeps
   `0.3.0-rc.1`, `0.3.0-rc.5` and `0.4.0-alpha.1`.
3. **This is a breaking host-floor change.** Hosts older than 0.3.0-rc.1 are
   refused by DSH's `engines.dsh` check at install/load. The guide states the
   new range; the manifest test pins the range against the CI matrix and
   asserts 0.2.2 no longer satisfies it. Following the repository's 0.x
   convention (the previous floor change, 0.22.0 → 0.23.0, was a minor bump),
   the release version rises one minor (0.33.0), not the major that the
   glossary's Version rule names for breaking changes.
4. **The primitives stay an unstable internal surface.** They are not in
   `dependencies` (official `@deepseek-ai/*` packages remain peers or runtime
   answers from the host). A future DSH release that renames or removes an
   exported primitive is a compatibility event: the 0.3.0/0.4.0 matrix jobs
   catch a removed export at load (the plugin bundle would fail to import), and
   the fix is to adapt `src/client/` (and rebuild `client.js`) or raise the floor again.

## Consequences

- The page uses the same controls and icons as DSH's native settings pages,
  and the redesign matches the prototype without a parallel control kit.
- DSH 0.2.2 installs stop working; the compatibility matrix and the guide's
  host range say so. `lib/admin.js` keeps its `connection.register` fallback:
  it is harmless and still covers a Connection without `rpc.handle`.
- The plugin now depends on a package DSH marks pre-stable, so an upstream
  rename is a load-time break caught by `dsh-compat` before release, not a
  runtime surprise inside the settings page.
