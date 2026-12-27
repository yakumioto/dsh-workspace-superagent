# ADR 0013 — The top-level `VERSION` file is the only release version source

Date: 2026-12-22 · Status: **superseded and retired** by ADR 0030 (2026-12-27) · Stage: release flow follow-up (issue #54)
Amends: ADR 0010 §2 (version source), ADR 0011 (pre-merge check reads `VERSION`)
Amended: 2026-12-22 (issue #73 — the release window reads each PR's `VERSION` at its merge
commit to derive its bump level; issue #82 — a version sync PR writes the window's combined
version into `VERSION` and, when present, `package.json`/lockfile; the tag commit must declare
the tag version in both files. See ADR 0015)
Amended: 2026-12-22 (issue #88 — a `VERSION` at or below the latest tag is not a bump; the
window targets the highest declared version and closes without release when nothing is above
the latest tag. See ADR 0015)
Amended: 2026-12-23 (issue #100 — the plugin's own update description keeps reading the
remote `VERSION` for a Git install; an npm install has no commit to read, so its current and
latest versions come from the profile lockfile/installed package and the npm registry's
`dist-tags`, and its notes from the GitHub Release notes of the version range)

> **Retired.** Since ADR 0030 (issue #172) the top-level `VERSION` file is removed and the next
> version is derived from Conventional Commits PR titles. Since issue #174 the latest Git tag is the
> version baseline for the release flow and the plugin core reads no version file at all; the
> plugin's own update description still reads the remote `package.json` `version` for a Git install.

## Context

ADR 0010 took the release version from `package.json` `version` at the merge commit.
superagent can manage repositories in any language: a Go, Python, Rust or shell project has no
`package.json`, so every merge would block with an invalid version and the repository could never
release. The Worker prompt, the pre-merge check, the auto-bump request and every blocked comment
all pointed at `package.json`, so the fix has to reach code, prompt, comments and docs together.

## Decision

1. **The managed repository's top-level `VERSION` file is the only version source.** Its content
   is a strict `X.Y.Z` (the v0.0.0 rule, no prerelease or build metadata); surrounding whitespace
   and an optional leading `v` are allowed and normalized to `X.Y.Z` before comparison and tag
   creation. Anything else — missing file, JSON, a range, multiple lines — is `version-invalid`.
2. **No fallback to `package.json`.** A repository that has not added `VERSION` blocks exactly
   like a repository with an invalid version, and the PR comment names `VERSION` so the fix is
   direct. Silently reading `package.json` again would keep the language coupling the issue removes
   and would make the version source ambiguous when both files exist. `package.json` is never a
   bump source; when present it mirrors `VERSION` as build metadata, and the release verifies the
   mirror at the tagged commit (the version sync PR updates both).
3. **Every version read and message uses `VERSION`.** The post-merge release reads
   `VERSION` at the merge commit, the pre-merge readiness check reads `VERSION` at the PR head,
   the version-bump event asks the Worker to edit `VERSION`, the Worker prompt rule says
   `VERSION`, the configuration page hint (zh/en) says `VERSION`, and the plugin's own update
   description reads the remote `VERSION` (falling back to the release tag). An npm install of
   the plugin itself has no remote commit; its update check compares the installed version with
   the npm registry's `dist-tags` instead (see the 2026-12-23 amendment).
4. **This repository switches too.** The top-level `VERSION` file holds the release version;
   `package.json` `version` and the lockfile mirror it as build metadata only. `manifest.test.mjs`
   asserts they stay equal.
5. **Migration.** Existing repositories need a PR that adds a top-level `VERSION` with a version
   above every existing `vX.Y.Z` tag. The first such PR triggers the normal pre-merge check and
   version-bump Run, so the migration is self-announcing on the PR; no implicit compatibility
   layer is kept.

## Consequences

- Language-agnostic repositories release normally after a merge.
- A forgotten `VERSION` is caught by the pre-merge check before the merge; if merged anyway a
  missing or invalid `VERSION` falls back to a patch bump, while a valid version at or below
  the latest tag contributes no bump (ADR 0015).
- Existing managed repositories have one more file to keep in sync until they migrate; their
  blocked release comment now names `VERSION` (not `package.json`).
- The plugin's own `package.json` `version` remains for npm/DSH tooling and must equal `VERSION`;
  the manifest test guards the sync.
