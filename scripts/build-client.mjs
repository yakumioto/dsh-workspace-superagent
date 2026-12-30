// Bundles the browser sources under src/client/ into the single DSH client
// entry client.js (window.__ModuleLoader__.load({ id, factory(require) })).
// Run with --check to verify the committed client.js matches the sources.
import { build } from 'esbuild'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const outFile = join(root, 'client.js')
const check = process.argv.includes('--check')

const result = await build({
  absWorkingDir: root,
  entryPoints: [join(root, 'src/client/index.js')],
  bundle: true,
  write: false,
  format: 'iife',
  globalName: '__wsaClient',
  platform: 'browser',
  target: 'es2022',
  external: ['react', '@deepseek-ai/dsh-client-ui-primitives'],
  loader: { '.css': 'text' },
  minifyWhitespace: true,
  legalComments: 'none',
})

const body = result.outputFiles[0].text
const output = `window.__ModuleLoader__.load({
  id: '@yakumioto/dsh-workspace-superagent',
  factory(require) {
${body.split('\n').map(line => (line === '' ? '' : '    ' + line)).join('\n').trimEnd()}
    return __wsaClient
  },
})
`
if (check) {
  let current = ''
  try { current = readFileSync(outFile, 'utf8') } catch {}
  if (current !== output) {
    console.error('client.js is out of date; run npm run build:client')
    process.exit(1)
  }
  console.log('client.js is up to date')
} else {
  writeFileSync(outFile, output)
  console.log(`wrote client.js (${output.length} bytes)`)
}
