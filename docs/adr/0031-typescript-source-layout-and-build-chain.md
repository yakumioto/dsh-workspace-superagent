# ADR 0031 — TypeScript source layout and build chain (tsc host + esbuild client, artifacts out of the repository)

Date: 2026-12-30 · Status: accepted

Records the toolchain, source-layout and build decisions of epic #205;
issues #206–#211 carry them out in that order. Supersedes the implicit
practice that `lib/` and `client.js` are tracked sources — both become build
output. Runtime behaviour, the Config schema, the storage domains and the
package's public `exports` keys are unchanged. The measurements behind every
number and every verified claim below are in
`docs/research/typescript-build-chain.md`.

## Context

The repository is plain JavaScript: 16,799 lines across `lib/` (51 files) and
`client.js`, with the mass concentrated in `lib/core/service.js` (2,159 lines),
`client.js` (2,157), `lib/core/release.js` (1,215), `lib/admin.js` (955),
`lib/core/runner.js` (924), `lib/core/worktrees.js` (817), `lib/update.js`
(715) and `lib/core/router.js` (623). Nothing is typed; module boundaries are
kept by convention and written down only in
`docs/design/workspace-superagent-design.md` §8, which had drifted from the
code.

Two properties make a TypeScript rewrite affordable instead of a migration
project of its own:

- **Node runs `.ts` directly.** On the supported floor (Node 24.22, `engines`
  already `>=24.22.3`) type stripping is on: `process.features.typescript` is
  `'strip'`. Tests need no bundler and no transform step.
- **The browser half already takes its dependencies from the host.** `client.js`
  is one CJS factory whose `react` and `@deepseek-ai/dsh-client-*` requirements
  arrive through the loader's `require` parameter, so a bundler only has to
  leave exactly those imports external.

## Decision

1. **Toolchain: Node, `tsc` and `esbuild`. No Bun, no second bundler, no test
   framework.** The existing chain (CI `setup-node` + npm, `node --test`,
   `oxlint`) keeps working; the only new dev dependencies are the compiler, the
   bundler and type packages. Choosing Bun elsewhere (a reference repository
   did) is not a reason to change CI, script and test idioms here.

2. **Host and client are built separately and stay separate.**
   - Host: `tsc -p tsconfig.build.json` emits `lib/`, one file per module, so
     stack traces name real files and `--inspect` breakpoints land where the
     source is.
   - Client: `esbuild` bundles `src/client/index.tsx` into one `lib/client.js`.
   - Two configs: `tsconfig.json` typechecks everything (DOM and React types
     included) with `noEmit`; `tsconfig.build.json` extends it, emits into
     `lib/` and includes only host entry points, so `src/client` never reaches
     `tsc` output.

   The bundle has to keep the loader shape
   `window.__ModuleLoader__.load({ id, factory(require) })`. Verified recipe:
   `format: 'cjs'`, `platform: 'browser'`, `jsx: 'automatic'`,
   `jsxImportSource: 'react'`, externals `react`, `react/jsx-runtime`,
   `react-dom`, `@deepseek-ai/dsh-client-*`, and the loader call supplied as
   `banner`/`footer` around the bundle body:

   ```js
   window.__ModuleLoader__.load({
     id: '@yakumioto/dsh-workspace-superagent',
     factory(require) {
       const module = { exports: {} }, exports = module.exports
       /* … esbuild bundle body … */
       return module.exports
     },
   })
   ```

   The wrapper is load-bearing, not cosmetic: esbuild leaves an external import
   as a `require('react')` call, and only inside the factory body does that call
   resolve against the loader's `require` parameter instead of a top-level scope
   where the browser has none. The `module`/`exports` shim in the banner keeps
   the footer from depending on a generated identifier name.

3. **Sources live in `src/`, output in `lib/`.** Target layout (the split of the
   giant modules is issue #209's subject; the boundaries are fixed here so the
   earlier issues move files once, not twice):

   ```
   src/
     index.ts              config.ts
     shared/               # types and constants shared by host and browser
     host/
       core/  forge/  im/  release/  store/  tools/  util/
       admin.ts  update.ts
     client/
       index.tsx  page.tsx  model.ts  styles.ts
       components/  i18n/  types.ts
   tests/
     host/  client/  shared/
   scripts/build.mjs       # tsc (host) + esbuild (client)
   ```

   `lib/core/service.js` is split into `core/inbound/`, `core/grants.ts`,
   `im/commands.ts`, `tools/handlers.ts`, `core/tasks.ts`, `core/scheduler.ts`,
   `core/recovery.ts` and `release/tick.ts`, with `createService` keeping the
   assembly and every other module taking `ctx`/`repo`/`launcher`/`log`/`config`
   as explicit parameters — no module-level mutable singletons, no new God
   object.

4. **Build artifacts are not tracked.** `lib/` goes into `.gitignore`,
   `prepare` runs the build, and `files` keeps `lib` so npm publishes it and
   DSH's `file:` install sees it. `main`/`exports` values point into `lib/`;
   the `exports` keys (`.`, `./client`, `./package.json`, `./locale/*.json`)
   stay as they are.

   Verified on npm 11.19.1: `prepare` runs on `npm pack`, `npm install <dir>`,
   `npm link`, and on a root `npm install` / `npm ci`. So the feared "a local
   `link:` install needs a manual `npm run build` first" does not happen —
   npm builds it. What remains, and must be documented, is that a checkout that
   never ran an install has no `lib/`, and that a stale `lib/` is silently
   stale (it is no longer reviewable in diffs, which is the point).

5. **The compiler settings are the contract, not preferences**, because they
   exist to keep two guarantees: `node` can run the sources untouched, and the
   emitted host code is readable. `tsconfig.json` sets `strict`, `module`/
   `moduleResolution: nodenext`, `rewriteRelativeImportExtensions`,
   `erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowJs` (transitional — it
   goes away once every file is `.ts`). Concretely:
   - `rewriteRelativeImportExtensions` lets sources import `./config.ts` (which
     is what `node` needs to resolve them) while the emitted `lib/*.js` imports
     `./config.js`.
   - `erasableSyntaxOnly` refuses `enum`, `namespace`, parameter properties and
     other syntax that stripping cannot erase, which is exactly the set Node
     refuses to run. It turns "works under `tsc`, explodes under `node --test`"
     into a compile error.
   - Dev dependencies: `typescript` (7.1.2 verified against every setting above
     and against host emit), `esbuild` (0.28.2), `oxlint` (lints `.ts`/`.tsx`),
     plus `@types/node`, `@types/react`, `@types/react-dom` and the
     `@deepseek-ai/dsh-client-*` / `@deepseek-ai/schemastery` packages that
     supply declarations for typechecking. All of them are dev-only, so the
     "no new runtime dependency" rule holds; the DSH packages ship their own
     `.d.ts` (`lib/types/client/index.d.ts`), so no ambient shim is needed.

6. **Tests run the sources, so they are `.ts` — never `.tsx`.** `node --test
   'tests/**/*.test.ts'` executes the TypeScript directly; no bundler sits
   under the test command. Node refuses the `.tsx` extension outright, so a test
   that needs JSX tests a pure function extracted from the component or runs the
   built bundle, never a `.tsx` file the runner loads.

7. **Out of scope for the rewrite** (every child issue keeps these): no change
   to behaviour, to the Config schema, to storage domain names/versions or field
   semantics, to the public `exports` keys, to the client's visuals and
   interactions; no new runtime dependency. Ordinary development still does not
   bump the version.

## Consequences

- `lib/` (51 files) and `client.js` leave the index. Every later PR's diff is
  source only; the 16,799 lines of generated JavaScript stop being reviewable
  noise. The cost is that reviewing "what actually ships" now requires a build.
- npm consumers and DSH hosts are unaffected: the tarball still carries `lib/`
  (`files`), `main`/`exports` resolve into it, and `dsh plugin --profile web add
  file:$src` (what the `dsh-compat` job runs) triggers `prepare`, so the
  compatibility matrix exercises the real built artifacts without an extra CI
  step. Adding an explicit `npm run build` before the matrix anyway keeps a
  build failure distinguishable from a compatibility failure.
- CI grows a `typecheck` step (`tsc -p tsconfig.json`) and `oxlint` moves from
  `lib client.js test` to `src scripts tests`. `node --check` disappears with
  the generated files it used to check.
- Two build outputs means two ways to be stale: `lib/` after a source edit, and
  `lib/client.js` after a client edit. `npm run build` is the single command
  that refreshes both, and the guide/README have to say so (issue #206).
- The `experiments/` directory and `test/*.test.mjs` are deliberately untouched
  here; their removal and migration belong to issue #211, which also rewrites
  `docs/design/workspace-superagent-design.md` §8 to this layout and renumbers
  the duplicate ADR files (0010 and 0030 currently appear twice, so 0031 is
  taken by this record and the duplicates renumber from 0032 on).
- Unverified: the recipe above was proven on a probe project (host emit, loader
  wrapper, externals, `prepare` lifecycle), not on this repository's full
  16,799 lines. TypeScript 7.1.2 is the current `latest` and was chosen over the
  5.9 line because it accepts every required setting and its host emit was
  checked; if a later setting or emit detail regresses, pinning the 5.9 line is
  a change to this decision, not a workaround inside issue #206.
