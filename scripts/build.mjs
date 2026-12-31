// Build the plugin: emit the host sources with `tsc` and bundle the browser
// client with esbuild.
//
// The host is emitted file-per-file into `lib/` so `main` and `exports["."]`
// keep pointing at `lib/index.js` and the DSH host keeps loading the same
// entry. The client is one browser bundle, `lib/client.js`, addressed by
// `exports["./client"]`: the DSH web client executes it through its module
// loader, so the emitted file has to keep the
// `window.__ModuleLoader__.load({ id, factory(require) })` shape and use the
// loader's `require` for every module the host page provides.
//
// `--client` builds only the bundle; `npm test` runs it through `pretest` so a
// clean checkout can run the client tests without a manual build first.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = join(root, 'lib')
const clientEntry = join(root, 'src', 'client', 'index.tsx')
const clientOutfile = join(outDir, 'client.js')
const clientOnly = process.argv.includes('--client')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

// The modules the host page owns and the loader resolves through `require`:
// React (with its automatic JSX runtime) and every client module the package
// declares in `dsh.client.inject`.
const externals = ['react', 'react/jsx-runtime', ...(manifest.dsh?.client?.inject ?? [])]

// What the DSH web client hands the browser bundle: a CommonJS factory that
// receives the loader's `require` and returns the module exports. The host
// never provides `module` or `exports`, and the bundle must not leak either,
// so the factory declares them itself and returns the exports it produced.
const wrap = (id, code) => `window.__ModuleLoader__.load({
  id: ${JSON.stringify(id)},
  factory(require) {
    var module = { exports: {} }
    var exports = module.exports
${code.split('\n').map((line) => (line === '' ? '' : `    ${line}`)).join('\n')}
    return module.exports
  },
})
`

async function buildClient() {
  console.log('build: client (esbuild -> lib/client.js)')
  const esbuild = await import('esbuild')
  const result = await esbuild.build({
    entryPoints: [clientEntry],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    target: 'es2024',
    jsx: 'automatic',
    // Keep the bundle readable: it is the operator-facing half of the plugin
    // and is small enough that minifying only makes reviews harder.
    minify: false,
    external: externals,
    logLevel: 'warning',
  })
  // One entry, no code splitting: the host loads exactly one file. Fail loudly
  // rather than silently emit the first of several once that stops holding.
  if (result.outputFiles.length !== 1) {
    throw new Error(`expected one client bundle, esbuild produced ${result.outputFiles.length}`)
  }
  const code = result.outputFiles[0].text
  mkdirSync(outDir, { recursive: true })
  writeFileSync(clientOutfile, wrap(manifest.name, code), 'utf8')
}

if (!clientOnly) {
  // The build output is not versioned, so a clean emit is free and keeps stale
  // modules from an earlier layout out of the published tarball.
  rmSync(outDir, { recursive: true, force: true })

  console.log('build: host (tsc -p tsconfig.build.json)')
  execFileSync(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.build.json'], {
    cwd: root,
    stdio: 'inherit',
  })
}

await buildClient()
