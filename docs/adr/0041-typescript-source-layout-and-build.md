# ADR 0041 — TypeScript source layout and build

Date: 2026-12-30 · Status: accepted · Stage: TypeScript migration, step 01 (issue #228, Epic #227)

Amends: nothing. This is the first recorded decision on where the plugin's
sources live and how they become loadable code; until it, `lib/` and the root
`client.js` were simultaneously the sources and the shipped artifacts.

Related: ADR 0027 set the `engines.dsh` host floor — the language change does
not move it, and `engines.node` stays `>=24.22.3`.

## Context

The plugin is a Node package the DSH host loads as a bundle: `main` and
`exports["."]` point at `lib/index.js`, and the browser half is the root
`client.js` declared as `dsh.client`. All of it is plain, untyped JavaScript,
committed as both the source and the artifact that ships.

Two things follow. Nothing type-checks the code, so a refactor's mistakes are
found by tests or by a Worker at runtime; and tracking `lib/` means a build
artifact is reviewed as source, with the usual consequence that generated
output and its original can drift inside one diff.

Epic #227 splits the move to TypeScript into six steps so that no single review
is both a rename and a type-annotation effort: step 01 (this ticket, issue
#228) introduces the toolchain and moves the files, steps 02–05 remove the
suppression per directory and add real types, and step 06 verifies that none is
left.

## Decision

1. **Toolchain: Node + `tsc` + `esbuild`, explicitly not Bun.** The plugin is a
   Node package loaded by a Node host, so its module graph has to stay plain
   Node ESM; `tsc` emits exactly that, file for file, and preserves the module
   graph the plugin already has. `esbuild` produces the single browser bundle
   the client entry needs. Neither tool becomes a runtime dependency: the
   toolchain is `devDependencies` only (`typescript`, `esbuild`, `@types/node`,
   `@types/react`, `@types/ws`, `@types/semver`), and no dependency is added to
   the shipped package. Bun was rejected because it would add a second runtime
   and a second way to build a package that runs on Node.

2. **The host is emitted file-per-file into `lib/`; the client stays one
   bundle.** `tsconfig.build.json` extends the typecheck config with
   `noEmit: false`, `outDir: "lib"`, `rootDir: "src"`, `declaration: false`,
   `include: ["src"]` and `exclude: ["src/client"]`, so `src/host/**` and
   `src/index|config.ts` land in `lib/` mirroring their source paths and
   `main` / `exports["."]` keep pointing at `lib/index.js` unchanged. The
   browser half is bundled separately by esbuild, because a browser entry is
   one file with externals rather than a module graph.

3. **Build output is not versioned.** `.gitignore` gains `/lib/`, the old
   `lib/` leaves the index (`git rm -r --cached lib`, keeping the working
   directory), and `prepare` runs `npm run build`. An npm tarball therefore
   still ships `lib/` — `files` still lists it — while a source install has to
   build before the plugin can be loaded.

4. **This step moves files; it does not type them.** Every migrated file starts
   with `// @ts-nocheck`, and steps 02–05 remove that line per directory as
   they add types. The directive suppresses the whole type layer for a file —
   not just annotations: a `@ts-nocheck` file that imports a nonexistent module
   reports neither TS2307 nor an `erasableSyntaxOnly` violation, and only
   syntax errors still surface. So during this step `tsc` guarantees syntax
   only; the import graph is held by the tests, which import the `src/**/*.ts`
   files directly, and by `dsh-compat`, which loads the built `lib/index.js`.
   Typing the whole tree inside the move was rejected: it would make a
   mechanical rename unreviewable and leave `npm run check` red for the whole
   duration of the migration instead of green at every step.

5. **Relative imports always carry the explicit `.ts` / `.tsx` extension, and
   never an alias.** Node 24's built-in type stripping needs the real filename,
   and `rewriteRelativeImportExtensions` rewrites it to `.js` on emit, so the
   emitted graph is plain relative ESM with no path mapping for the host to
   resolve at runtime. Aliases were rejected because they would put a resolver
   configuration between the package and Node.

6. **`src/shared/` holds the helpers both halves use, and it may not import a
   Node built-in.** `duration` and `host` are needed by the host and by the
   browser bundle; they live in `src/shared/`, and `src/host/util/duration.ts`
   and `src/host/util/host.ts` are re-export shims over them in this step so
   that host imports stay where they were.

7. **Two tsconfigs and one build script.** `tsconfig.json` is the full
   typecheck configuration and is configured for the client too
   (`target: es2024`, `lib: ["ES2024", "DOM", "DOM.Iterable"]`,
   `module`/`moduleResolution`: `nodenext`, `jsx: react-jsx`, `strict`, `noEmit`, `verbatimModuleSyntax`,
   `erasableSyntaxOnly`, `rewriteRelativeImportExtensions`, `skipLibCheck`,
   `include: ["src"]`). `scripts/build.mjs` is the one build entry: the host
   step is `tsc -p tsconfig.build.json`, the client step bundles
   `src/client/index.tsx` into `lib/client.js` with esbuild and prints a notice
   instead while `src/client/` does not exist yet, so `npm run build` works
   before step 05 lands. `scripts/` itself stays plain, untyped `.mjs` and is
   deliberately outside `include`. Package scripts become `build` (`node
   scripts/build.mjs`), `typecheck` (`tsc -p tsconfig.json --noEmit`), `prepare`
   (`npm run build`), `check` (`typecheck && build && version:check && test &&
   lint`) and `lint` (`oxlint src test scripts client.js`; step 05 narrows
   that to `oxlint src test scripts`, see item 9); `test`,
   `version:check`, `commits:check`, `main`, `exports` and `files` are
   unchanged.

8. **CI builds a checkout before installing it.** The test job runs
   `typecheck → build → version:check → test → lint` after `npm ci`, and the
   `dsh-compat` job's script runs `npm ci` (skipped when the checkout already
   has `node_modules`) and `npm run build`, asserts `lib/index.js` exists, and
   only then does `dsh plugin add file:$checkout` — a `file:` install may be a
   symlink, so the host reads the checkout's own `lib/`.

9. **The browser half now lands in `src/client/` (step 05, Issue #232).** The
   legacy root `client.js` is split by responsibility into `src/client/index.tsx`
   (module entry exporting `apply`, `inject` and `name`, and registering both
   the `main` and `sidebar.panellist` slots), `page.tsx` (the panel),
   `components/{field,credential-badge,authorization-section,ilink-qr-login,nav-icon}.tsx`,
   `i18n/{zh,en}.ts`, `styles.ts`, and three modules carved out of the former
   single closure (`constants.ts`, `util.ts`, `form.ts`). Two details worth
   pinning:
   - The `window.__ModuleLoader__.load({ id, factory(require) {...} })` shell
     cannot be written in an ES module that also has static imports — the host
     `require` only exists inside the factory — so `scripts/build.mjs` emits the
     shell around the esbuild CJS bundle (`bundle: true, write: false,
     format: 'cjs', jsx: 'automatic'`), with `react`, `react/jsx-runtime` and
     every id in `dsh.client.inject` marked external. That list is deliberately
     explicit instead of step 01's `react-dom` / `@deepseek-ai/*` wildcards: an
     import that is not listed now fails the build instead of emitting a
     `require` the host page cannot resolve, and `react-dom` has no baseline
     entry of its own to resolve against. A `--client` flag rebuilds only this
     half and backs the `pretest` script, so `npm test` always evaluates the
     artifact the host would load.
   - The render trees keep `React.createElement` (`import { createElement as h,
     … } from 'react'`) in this step. The ticket's contract is byte-identical
     behavior and visuals, and rewriting ~640 lines of render tree built with
     `h(...)` (202 calls) — much of it inside a 1,000-line hook factory — would trade that contract for a
     diff nobody can review. `jsx: react-jsx` and the `react/jsx-runtime`
     external stay configured for the typing step, and every `src/client/` file
     carries `// @ts-nocheck` exactly like step 01's host files.

   The browser half also stops carrying its own copies of the duration and host
   helpers: it imports `parseDuration`/`formatDuration` from
   `src/shared/duration.ts` and `normalizeHost` from `src/shared/host.ts`. The
   `t`-dependent `durationError`/`hostError` stay in `src/client/util.ts`
   because the shared modules deliberately hold pure validators only.
   `exports["./client"]` now points at `./lib/client.js`, `files` drops
   `client.js`, `.gitignore` gains `/client.js`, and `lint` becomes
   `oxlint src test scripts`.

## Consequences

- `@ts-nocheck` hides real type errors until the typing steps remove it — steps
  02–05 from the host files, step 06 from `src/client/` too (item 9) — and it hides
  more than types: with the directive in place the compiler proves syntax only,
  not the import graph. The typecheck is green in a sense that is honest only
  until step 06.
- The repository now needs a build step before the plugin can be loaded from a
  checkout. Installing from npm is unaffected (the tarball carries `lib/`), but
  a `link:` / `file:` / git-source install, and every local development
  checkout, must run `npm ci && npm run build` first, and a `link:` install must
  rebuild after a source change or the host keeps running the previous `lib/`.
- Step 01 left the browser bundle at the legacy root `client.js`: the esbuild
  path existed but skipped until step 05 rewrote it into `src/client/`, so the
  client source sat outside `src/`, hence outside `include`, and
  `tsconfig.json` was configured for the client (DOM libs, `react-jsx`) without
  type-checking it. Step 05 closed that gap for the build but not for the
  types: the sources are inside `src/` now while `// @ts-nocheck` keeps the
  compiler at syntax level until the typing step.
- The source tree moved, so every external reference to a `lib/...` path — an
  issue, a bookmark, a stale comment in an older document — is stale. Paths of
  build output (`lib/index.js` in `main`, `exports` and `files`) deliberately
  keep their old spelling.
- Two configs and a suppression list are maintenance surface: a file may only
  drop `// @ts-nocheck` in the step that types it, and adding a new source
  directory means deciding whether it is host, client or shared.
