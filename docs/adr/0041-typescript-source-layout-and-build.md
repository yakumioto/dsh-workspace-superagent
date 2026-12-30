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
   lint`) and `lint` (`oxlint src test scripts client.js`); `test`,
   `version:check`, `commits:check`, `main`, `exports` and `files` are
   unchanged.

8. **CI builds a checkout before installing it.** The test job runs
   `typecheck → build → version:check → test → lint` after `npm ci`, and the
   `dsh-compat` job's script runs `npm ci` (skipped when the checkout already
   has `node_modules`) and `npm run build`, asserts `lib/index.js` exists, and
   only then does `dsh plugin add file:$checkout` — a `file:` install may be a
   symlink, so the host reads the checkout's own `lib/`.

## Consequences

- `@ts-nocheck` hides real type errors until steps 02–05 remove it, and it hides
  more than types: with the directive in place the compiler proves syntax only,
  not the import graph. The typecheck is green in a sense that is honest only
  until step 06.
- The repository now needs a build step before the plugin can be loaded from a
  checkout. Installing from npm is unaffected (the tarball carries `lib/`), but
  a `link:` / `file:` / git-source install, and every local development
  checkout, must run `npm ci && npm run build` first, and a `link:` install must
  rebuild after a source change or the host keeps running the previous `lib/`.
- The browser bundle is still the legacy root `client.js` in this step: the
  esbuild path exists but skips until step 05 rewrites it into `src/client/`.
  Until then the client source sits outside `src/`, hence outside `include`,
  so `tsconfig.json` is configured for the client (DOM libs, `react-jsx`)
  without actually type-checking it yet.
- The source tree moved, so every external reference to a `lib/...` path — an
  issue, a bookmark, a stale comment in an older document — is stale. Paths of
  build output (`lib/index.js` in `main`, `exports` and `files`) deliberately
  keep their old spelling.
- Two configs and a suppression list are maintenance surface: a file may only
  drop `// @ts-nocheck` in the step that types it, and adding a new source
  directory means deciding whether it is host, client or shared.
