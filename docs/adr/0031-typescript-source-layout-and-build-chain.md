# ADR 0031 — TypeScript source layout and build chain (tsc host + esbuild client, artifacts out of the repository)

Date: 2026-12-30 · Status: accepted

Related: epic #205, issues #206–#211.

Records the toolchain, source-layout and build decisions of epic #205;
issues #206–#211 carry them out in that order, serially except issue #210,
which touches only `src/client` and the client half of `scripts/build.mjs`
(branches that rewrite the same files only queue behind the workspace
`maxConcurrency` and manufacture merge conflicts). Supersedes the implicit
practice that `lib/` and `client.js` are tracked sources — both become build
output, so `lib/*.js` and `client.js` quoted in ADR 0005, 0025 and 0027 name
the pre-rewrite source locations and, from #206 on, `lib/` is generated and
never edited by hand. Runtime behaviour, the Config schema, the storage
domains and the package's public `exports` keys are unchanged. The
measurements behind every number and every verified claim below are in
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

   The client entry is `src/client/index.tsx` only once issue #210 lands; #206
   bundles the still-JavaScript `src/client/index.js`, which still carries its
   own `window.__ModuleLoader__.load({ id, factory(require) { … } })` call. At
   this stage `scripts/build.mjs` bundles that file directly — wrapping it in a
   banner/footer loader call would register the module twice, and the outer
   factory would export an empty object — and keeps the entry in one named
   constant that #210 flips instead of rewriting the script twice.

   The bundle has to keep the loader shape
   `window.__ModuleLoader__.load({ id, factory(require) })`. The build uses
   `format: 'cjs'`, `platform: 'browser'`, `jsx: 'automatic'`,
   `jsxImportSource: 'react'` and externals `react`, `react/jsx-runtime`,
   `react-dom` plus every package named in the manifest's `dsh.client.inject`
   (`@deepseek-ai/dsh-client-*`, `@deepseek-ai/dsh-api-remotes`). At #206 the
   loader call is the one already in the source. esbuild renames the CJS
   factory parameter from `require` to `require2`, so `scripts/build.mjs`
   checks the parameter name and restores `require` in the emitted file; a
   generated name other than `require<number>` fails the build instead of
   silently shipping a different contract.

   From #210 the client entry is loader-free TSX, and the loader call is
   supplied as `banner`/`footer` around the bundle body:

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

   The wrapper is load-bearing at that point, not cosmetic: esbuild leaves an
   external import as a `require('react')` call, and only inside the factory
   body does that call resolve against the loader's `require` parameter instead
   of a top-level scope where the browser has none. The `module`/`exports` shim
   in the banner keeps the footer from depending on a generated identifier
   name.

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
       index.tsx  page.tsx  styles.ts
       model.ts  types.ts     # RPC and draft types, request wrapper (#210)
       components/  i18n/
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
   DSH's `file:` install sees it; the dead `client.js` entry leaves `files`
   once `./client` resolves into `lib/` (today `files` lists both).
   `main`/`exports` values point into `lib/`; the `exports` keys (`.`,
   `./client`, `./package.json`, `./locale/*.json`) stay as they are.

   Verified on npm 11.19.1: `prepare` runs on `npm pack`, `npm install <dir>`,
   `npm link`, and on a root `npm install` / `npm ci`. So the feared "a local
   `link:` install needs a manual `npm run build` first" does not happen —
   npm builds it. The catch verified alongside it: a `file:`/pack install runs
   `prepare` in the source directory but does **not** install that directory's
   devDependencies, so a `prepare` that shells out to `tsc`/`esbuild` fails with
   `npm error code 127` unless dependencies were installed there first. What
   remains, and must be documented, is that a checkout that never ran an
   install has no `lib/`, and that a stale `lib/` is silently stale (it is no
   longer reviewable in diffs, which is the point).

5. **The compiler settings are the contract, not preferences**, because they
   exist to keep two guarantees: `node` can run the sources untouched, and the
   emitted host code is readable. `tsconfig.json` sets `strict`, `module`/
   `moduleResolution: nodenext`, `rewriteRelativeImportExtensions`,
   `erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowJs` (transitional — it
   goes away once every file is `.ts`), and the React JSX settings
   (`jsx: react-jsx`, `jsxImportSource: react`) so the client half typechecks
   once #210 turns it into `.tsx`. Concretely:
   - `rewriteRelativeImportExtensions` lets sources import `./config.ts` (which
     is what `node` needs to resolve them) while the emitted `lib/*.js` imports
     `./config.js`.
   - `erasableSyntaxOnly` refuses `enum`, `namespace`, parameter properties and
     other syntax that stripping cannot erase, which is exactly the set Node
     refuses to run. It turns "works under `tsc`, explodes under `node --test`"
     into a compile error.
   - `tsconfig.build.json` selects host sources by an **include whitelist**
     (`src/index.ts` plus `src/host/**/*.ts`) rather than by excluding
     `src/client`: an exclude list silently admits whatever directory is added
     next. Its acceptance check is concrete — the emitted `lib/**/*.js` set must
     equal the 51 files that exist today, because a host module nothing imports
     never enters the program and would simply have no output.
   - Dev dependencies: `typescript` (7.1.2 verified against every setting above
     and against host emit) and `esbuild` (0.28.2) are new; `oxlint` (1.98.0)
   and `@deepseek-ai/schemastery` are already devDependencies (oxlint already
   lints `.ts`/`.tsx`); `@types/node`, `@types/react` and
   `@types/react-dom` are newly required. Every package named in
   `dsh.client.inject` — the `@deepseek-ai/dsh-client-*` packages and
   `@deepseek-ai/dsh-api-remotes` — is added as a dev-only copy so its shipped
   declarations (`lib/types/client/index.d.ts`) resolve during typecheck; the
   host still supplies them at runtime, so the "no new runtime dependency" rule
   holds and no ambient shim is needed.
   - Choosing the 7.1.2 line for `typescript` has a cost that is recorded, not
     hidden: it is the native compiler, with no `dependencies` and 21
     `optionalDependencies` platform packages (`@typescript/typescript-*`; the
     Linux x64 binary alone is 30 MB unpacked). `npm ci --omit=optional`, or a
     registry mirror missing a platform package, breaks the build outright,
     whereas the 5.9 line is one pure-JS package. The 7.1.2 line is chosen
     because it executes every required setting and was checked against host
     emit; if a setting or emit detail regresses, moving to 5.9 changes this
     decision rather than being a workaround inside #206.

6. **Tests run the sources, so they are `.ts` — never `.tsx`.** `node --test
   'tests/**/*.test.ts'` executes the TypeScript directly; no bundler sits
   under the test command. Node refuses the `.tsx` extension outright, so a test
   that needs JSX tests a pure function extracted from the component or runs the
   built bundle, never a `.tsx` file the runner loads. Until issue #211 creates
   `tests/`, `npm test` stays `node --test test/*.test.mjs`; only the file
   extension and the directory change with the migration, never the runner.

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
  (`files`) and `main`/`exports` resolve into it.
- The `dsh-compat` job needs `npm ci` in the checkout **before** its `dsh
  plugin --profile web add file:$src` step, and an explicit `npm run build`
  keeps a build failure distinguishable from a compatibility failure. Its
  `file:` install runs `prepare`, `prepare` runs the build, and the source
  directory has no `node_modules` of its own: without `npm ci` the job dies
  with `npm error code 127` (`tsc: not found`) instead of reporting anything
  about compatibility.
- CI grows a `typecheck` step (`tsc -p tsconfig.json`) and `oxlint` covers
  `src scripts test` while #206–#210 are in flight, switching to `tests` once
  #211 creates it. The path list keeps the existing `test/` directory until
  then, because a multi-path `oxlint` invocation silently drops a path that
  does not exist (exit 0, no warning): `oxlint src scripts tests` before #211
  would quietly stop linting all 37 test files. `node --check` disappears with
  the generated files it used to check.
- Two build outputs means two ways to be stale: `lib/` after a source edit, and
  `lib/client.js` after a client edit. `npm run build` is the single command
  that refreshes both, and the guide/README have to say so (issue #206).
- The `experiments/` directory and `test/*.test.mjs` are deliberately untouched
  here; their removal and migration belong to issue #211, which also rewrites
  `docs/design/workspace-superagent-design.md` §8 to this layout. Renumbering
  the duplicate ADR files (`0010` and `0030` each appear twice) is #211's
  business and is recorded in the research document, not here.
- Unverified: the recipe above was proven on a probe project (host emit, loader
  wrapper, externals, `prepare` lifecycle), not on this repository's full
  16,799 lines, and it was verified on the machine's npm 11.19.1 — a different
  npm major may run `prepare` on a different set of commands.
