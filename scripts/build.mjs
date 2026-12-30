// Build the plugin: emit the host sources with `tsc` and bundle the browser
// client with esbuild.
//
// The host is emitted file-per-file into `lib/` so `main` and `exports["."]`
// keep pointing at `lib/index.js` and the DSH host keeps loading the same
// entry. The client is a single browser bundle; while `src/client/` does not
// exist yet the step is skipped so the build stays usable.
import { execFileSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = join(root, 'lib')
const clientEntry = join(root, 'src', 'client', 'index.tsx')
const clientOutfile = join(outDir, 'client.js')

// The build output is not versioned, so a clean emit is free and keeps stale
// modules from an earlier layout out of the published tarball.
rmSync(outDir, { recursive: true, force: true })

console.log('build: host (tsc -p tsconfig.build.json)')
execFileSync(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.build.json'], {
  cwd: root,
  stdio: 'inherit',
})

if (!existsSync(clientEntry)) {
  console.log('build: client skipped — src/client/index.tsx does not exist yet; client.js stays the tracked browser bundle')
} else {
  console.log('build: client (esbuild -> lib/client.js)')
  const esbuild = await import('esbuild')
  await esbuild.build({
    entryPoints: [clientEntry],
    outfile: clientOutfile,
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: 'es2024',
    jsx: 'automatic',
    // The DSH client runtime is provided by the host page, never bundled.
    external: ['react', 'react-dom', '@deepseek-ai/*'],
    logLevel: 'info',
  })
}
