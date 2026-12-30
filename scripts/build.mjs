// Build the published bundle from `src/` (ADR 0031).
//
// 1. `tsc -p tsconfig.build.json` emits the multi-file host into `lib/`, so a
//    stack trace names a real file next to its neighbours.
// 2. esbuild bundles the browser half into the single file `lib/client.js`,
//    keeping the `window.__ModuleLoader__.load(...)` shape the DSH client
//    loader expects: the modules DSH injects stay external and are read
//    through the loader's `require`.
//
// Both outputs are generated; `lib/` is gitignored and only the npm package
// ships it (`files` in package.json). `prepare` runs this script, so `npm ci`,
// `npm install <dir>`, `npm link`, `npm pack` and `npm publish` always build a
// fresh `lib/` — a source directory used as a `file:` dependency still needs
// its own `npm ci` first, because npm runs `prepare` there without installing
// that directory's devDependencies (ADR 0031).
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

// The browser entry. Issue #206 still ships the single-file JavaScript client
// that carries its own loader call; issue #210 flips this one constant to
// `src/client/index.tsx` when the client becomes loader-free TSX components
// and the loader wrapper moves into this script as banner/footer (ADR 0031).
const CLIENT_ENTRY = 'src/client/index.js'

// The host sources tsc compiles: everything under `src/` except the browser
// half, which esbuild bundles instead.
const HOST_SOURCE_DIRS = ['src/index.js', 'src/config.js', 'src/host']

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const clientFile = join(root, 'lib/client.js')
const hostSources = HOST_SOURCE_DIRS.flatMap((entry) => collectAny(join(root, entry)))

// React, the JSX runtime and every client module the host injects; the host
// page supplies them through the loader's `require`.
const external = ['react', 'react/jsx-runtime', 'react-dom', ...(manifest.dsh?.client?.inject ?? [])]

rmSync(join(root, 'lib'), { recursive: true, force: true })

// `typescript` declares its compiler as a `bin`, and its `exports` map does not
// expose the script path, so resolve the entry from the manifest.
const typescriptRoot = dirname(require.resolve('typescript/package.json'))
const typescriptManifest = JSON.parse(readFileSync(join(typescriptRoot, 'package.json'), 'utf8'))
execFileSync(process.execPath, [join(typescriptRoot, typescriptManifest.bin.tsc), '-p', 'tsconfig.build.json'], {
  cwd: root,
  stdio: 'inherit',
})

// `tsconfig.build.json` selects host sources by whitelist, so a host module
// that nothing reaches never enters the program and would silently have no
// output (ADR 0031). Compare the emit against the source tree instead of
// trusting the exit code: every host source must have exactly one `.js` under
// `lib/`, and `lib/` must carry nothing besides the host emit and the client
// bundle.
const hostOutputs = collect(join(root, 'lib')).filter((file) => file !== clientFile)
// `.ts` sources emit `.js` once issue #207 renames the host; `.js` sources
// emit themselves. `relative` keeps the directory structure.
const expected = hostSources.map((file) =>
  join(root, 'lib', relative(join(root, 'src'), file).replace(/\.(?:ts|tsx)$/, '.js')),
)
const missing = expected.filter((file) => !hostOutputs.includes(file))
const extra = hostOutputs.filter((file) => !expected.includes(file))
if (missing.length > 0 || extra.length > 0) {
  const show = (files) => files.map((file) => relative(root, file)).join('\n  ') || '(none)'
  throw new Error(`the host emit does not match the host sources\n  missing:\n  ${show(missing)}\n  unexpected:\n  ${show(extra)}`)
}

await build({
  absWorkingDir: root,
  entryPoints: [CLIENT_ENTRY],
  outfile: 'lib/client.js',
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  jsxImportSource: 'react',
  legalComments: 'none',
  logLevel: 'warning',
  external,
})

// The loader hands the bundle its module resolver as the factory's argument.
// esbuild renames that binding (`require` is a reserved symbol in its CommonJS
// output, so it becomes `require2`); the shipped file keeps the documented
// `factory(require) { ... }` shape, so the emit is checked and the generated
// name is restored. A generated name esbuild does not derive from `require`
// fails the build instead of silently shipping a different contract.
const generated = readFileSync(clientFile, 'utf8')
const factory = /\.load\(\{[\s\S]*?factory\((\w+)\)/.exec(generated)
if (factory === null) throw new Error('lib/client.js does not register a window.__ModuleLoader__ factory')
const [, parameter] = factory
if (parameter !== 'require') {
  if (!/^require\d+$/.test(parameter)) throw new Error(`unexpected client factory parameter: ${parameter}`)
  writeFileSync(clientFile, generated.replace(new RegExp(`\\b${parameter}\\b`, 'g'), 'require'))
}

const client = readFileSync(clientFile, 'utf8')
for (const [what, pattern] of [
  ['the plugin module id', new RegExp(`id: ["']${manifest.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["']`)],
  ['the loader factory shape', /factory\(require\)\s*\{/],
  ['the module exports return', /return\s*\{[\s\S]*apply/],
]) {
  if (!pattern.test(client)) throw new Error(`lib/client.js lost ${what}`)
}
for (const output of ['lib/index.js', 'lib/host/core/service.js']) {
  if (!existsSync(join(root, output))) throw new Error(`the build did not produce ${output}`)
}

console.log(`built lib/: ${hostOutputs.length} host files and the client bundle`)

// Every regular file under `entry`, following directories recursively.
function collect(entry) {
  if (!existsSync(entry)) return []
  return readdirSync(entry, { withFileTypes: true }).flatMap((item) =>
    item.isDirectory() ? collect(join(entry, item.name)) : [join(entry, item.name)],
  )
}

// `HOST_SOURCE_DIRS` mixes single files with directories.
function collectAny(entry) {
  return statSync(entry).isDirectory() ? collect(entry) : [entry]
}
