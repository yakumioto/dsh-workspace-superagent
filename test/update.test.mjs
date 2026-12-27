import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import {
  headFromLsRemote, commitFromLock, versionFromLock, parseSource, createPluginUpdater,
  versionFromPackageJson, versionTagsFromList, latestFromRegistry, registryMetadataUrl,
  defaultDshCommand,
} from '../lib/update.js'

const LOCK = `
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      '@yakumioto/dsh-workspace-superagent':
        specifier: github:yakumioto/dsh-workspace-superagent
        version: https://codeload.github.com/yakumioto/dsh-workspace-superagent/tar.gz/c60b24b75554cafb0c64d1f2c80e51af4455025e
      other-pkg:
        specifier: 1.0.0
        version: 1.0.0
`
const OLD = 'c60b24b75554cafb0c64d1f2c80e51af4455025e'
const NEW = '5aa34bad5cbf096e64f681bc67ce024cdb500601'
const LSR = `${NEW}\tHEAD\n`

test('parseSource accepts a floating GitHub source and refuses link/pinned installs', () => {
  assert.deepEqual(parseSource('github:yakumioto/dsh-workspace-superagent'), {
    kind: 'git',
    label: 'yakumioto/dsh-workspace-superagent',
    url: 'https://github.com/yakumioto/dsh-workspace-superagent.git',
  })
  assert.equal(parseSource('https://github.com/yakumioto/dsh-workspace-superagent').url, 'https://github.com/yakumioto/dsh-workspace-superagent.git')
  assert.equal(parseSource('github:yakumioto/dsh-workspace-superagent#5aa34bad5cbf096e64f681bc67ce024cdb500601'), null)
  assert.equal(parseSource('link:/home/mioto/workspace/me/dsh-workspace-superagent'), null)
  assert.equal(parseSource(undefined), null)
})

test('parseSource recognizes npm version ranges and dist-tags as the npm source', () => {
  for (const spec of ['^0.16.2', '0.16.2', '~0.16.2', '>=0.16.2 <0.17.0', '>= 0.16.2', '^ 0.16.2', '*']) {
    assert.deepEqual(parseSource(spec), { kind: 'npm', tag: 'latest' }, spec)
  }
  assert.deepEqual(parseSource('next'), { kind: 'npm', tag: 'next' })
  for (const spec of ['link:/home/mioto/workspace', 'file:../superagent', 'workspace:*', 'npm:other@1.0.0', 'https://example.com/pkg.tgz', 'github:o/r#abcdef']) {
    assert.equal(parseSource(spec), null, spec)
  }
})

const NPM_LOCK = `
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      '@yakumioto/dsh-workspace-superagent':
        specifier: ^0.16.2
        version: 0.16.2
      other-pkg:
        specifier: 1.0.0
        version: 1.0.0
`

test('versionFromLock reads the npm version for the named dependency only', () => {
  assert.equal(versionFromLock(NPM_LOCK, '@yakumioto/dsh-workspace-superagent'), '0.16.2')
  assert.equal(versionFromLock(LOCK, '@yakumioto/dsh-workspace-superagent'), null)
  assert.equal(versionFromLock(NPM_LOCK, 'other-pkg'), '1.0.0')
  assert.equal(versionFromLock(NPM_LOCK, 'absent'), null)
})

test('lockfile parsing accepts CRLF line endings produced on Windows', () => {
  const crlf = text => text.replace(/\n/g, '\r\n')
  assert.equal(versionFromLock(crlf(NPM_LOCK), '@yakumioto/dsh-workspace-superagent'), '0.16.2')
  assert.equal(versionFromLock(crlf(NPM_LOCK), 'other-pkg'), '1.0.0')
  assert.equal(commitFromLock(crlf(LOCK), '@yakumioto/dsh-workspace-superagent'), OLD)
  assert.equal(commitFromLock(crlf(LOCK), 'other-pkg'), null)
  assert.equal(versionFromLock(crlf(NPM_LOCK), 'absent'), null)
})

test('registry metadata reads the named dist-tag from an npm registry document', () => {
  const body = JSON.stringify({ name: 'p', 'dist-tags': { latest: '0.17.0', next: '0.18.0-rc.1' } })
  assert.equal(latestFromRegistry(body), '0.17.0')
  assert.equal(latestFromRegistry(body, 'latest'), '0.17.0')
  assert.equal(latestFromRegistry(body, 'next'), null, 'prerelease is not a stable version')
  assert.equal(latestFromRegistry(body, 'absent'), null)
  assert.equal(latestFromRegistry('not json'), null)
  assert.equal(latestFromRegistry(''), null)
  assert.equal(registryMetadataUrl('https://registry.npmjs.org/', '@yakumioto/dsh-workspace-superagent'),
    'https://registry.npmjs.org/@yakumioto/dsh-workspace-superagent')
  assert.equal(registryMetadataUrl('https://r.example/base', 'pkg'), 'https://r.example/base/pkg')
})

function registryDocument(tags) {
  return { ok: true, status: 200, text: async () => JSON.stringify({ 'dist-tags': tags }) }
}

function makeNpmUpdater(overrides = {}) {
  const {
    latest = '0.17.0',
    specifier = '^0.16.2',
    initialVersion = '0.16.2',
  } = overrides
  const tag = parseSource(specifier)?.tag ?? 'latest'
  const calls = []
  const requests = []
  let lock = NPM_LOCK
    .replace('specifier: ^0.16.2', `specifier: ${specifier}`)
    .replace('version: 0.16.2', `version: ${initialVersion}`)
  let installed = ''
  let reloads = 0
  const updater = createPluginUpdater({
    name: '@yakumioto/dsh-workspace-superagent',
    source: specifier,
    profileDir: '/home/mioto/.dsh/profiles/web',
    profileName: 'web',
    dshCommand: ['node', '/opt/dsh/lib/bin.js'],
    readLock: () => lock,
    readInstalled: () => installed,
    fetchImpl: async (url, init) => {
      requests.push({ url, init })
      return registryDocument({ [tag]: latest })
    },
    run: async (argv, options) => {
      calls.push({ argv, options })
      if (argv[0] === 'gh') return { code: 0, stdout: JSON.stringify([
        { tag_name: 'v0.17.0', name: 'v0.17.0', body: '## v0.17.0\n\n- npm support' },
      ]), stderr: '' }
      if (argv.includes('add')) {
        lock = lock.replace(/version: [^\n]+/, `version: ${latest}`)
        installed = JSON.stringify({ version: latest })
        return { code: 0, stdout: 'done', stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
    reload: async () => { reloads += 1; return { reloaded: true } },
    ...overrides,
  })
  return { updater, calls, requests, lock: () => lock, installed: () => installed, reloads: () => reloads }
}

test('npm source: check asks the registry for the latest version and reports an available update', async () => {
  const { updater, calls, requests } = makeNpmUpdater()
  assert.equal(updater.status().supported, true)
  assert.equal(updater.status().kind, 'npm')
  const status = await updater.check()
  assert.equal(status.current, '0.16.2')
  assert.equal(status.latest, '0.17.0')
  assert.equal(status.available, true)
  assert.equal(status.error, null)
  assert.equal(status.version, '0.17.0')
  assert.equal(status.notesSource, 'release')
  assert.match(status.notes, /npm support/)
  assert.equal(calls.filter(call => call.argv[0] === 'npm').length, 0, 'no npm executable is spawned')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, 'https://registry.npmjs.org/@yakumioto/dsh-workspace-superagent')
  assert.equal(requests[0].init.headers.accept, 'application/vnd.npm.install-v1+json')
})

test('npm source: a dist-tag dependency reads that dist-tag over HTTP, and a prerelease is a check error', async () => {
  const seen = []
  const { updater } = makeNpmUpdater({
    source: 'next',
    fetchImpl: async (url) => {
      seen.push(url)
      return registryDocument({ latest: '0.17.0', next: '0.18.0-rc.1' })
    },
  })
  const status = await updater.check()
  assert.equal(seen.length, 1)
  assert.equal(status.available, false)
  assert.match(status.error, /no stable version/)
  assert.match(status.error, /dist-tag next/)
})

test('npm source: update reports unchanged when the version moves but not to the target', async () => {
  let lock = NPM_LOCK
  const { updater, reloads } = makeNpmUpdater({
    run: async (argv) => {
      if (argv.includes('add')) {
        lock = NPM_LOCK.replace('version: 0.16.2', 'version: 0.18.0')
        return { code: 0, stdout: 'done', stderr: '' }
      }
      return { code: 0, stdout: '[]', stderr: '' }
    },
    readLock: () => lock,
  })
  const result = await updater.update()
  assert.equal(result.reason, 'unchanged')
  assert.equal(reloads(), 0)
})

test('npm source: check falls back to the installed manifest version when the lockfile has none', async () => {
  const { updater } = makeNpmUpdater({
    readLock: () => '',
    readInstalled: () => JSON.stringify({ version: '0.16.2' }),
  })
  const status = await updater.check()
  assert.equal(status.current, '0.16.2')
  assert.equal(status.available, true)
  assert.equal(status.error, null)
})

test('npm source: check reports up to date when the installed version is the latest', async () => {
  const { updater, calls } = makeNpmUpdater({ readLock: () => NPM_LOCK.replace('version: 0.16.2', 'version: 0.17.0') })
  const status = await updater.check()
  assert.equal(status.available, false)
  assert.equal(status.current, '0.17.0')
  assert.equal(status.latest, '0.17.0')
  assert.equal(status.notes, null)
  assert.equal(calls.filter(call => call.argv[0] === 'gh').length, 0)
})

test('npm source: a registry failure keeps the installed version and update keeps the check-error path', async () => {
  let fetches = 0
  const { updater } = makeNpmUpdater({
    fetchImpl: async () => {
      fetches += 1
      return { ok: false, status: 404, text: async () => '{"error":"Not found"}' }
    },
  })
  const status = await updater.check()
  assert.equal(status.current, '0.16.2', 'the installed version is still reported when the check fails')
  assert.equal(status.available, false)
  assert.match(status.error, /404/)
  const result = await updater.update()
  assert.equal(result.reason, 'check-failed')
  assert.equal(fetches, 2)
})

test('npm source: a failed re-check clears the stale latest version so the update button cannot be clicked', async () => {
  let fail = false
  const { updater } = makeNpmUpdater({
    fetchImpl: async () => (fail
      ? { ok: false, status: 503, text: async () => 'unavailable' }
      : registryDocument({ latest: '0.17.0' })),
  })
  const before = await updater.check()
  assert.equal(before.available, true)
  assert.equal(before.latest, '0.17.0')
  fail = true
  const after = await updater.check()
  assert.equal(after.available, false)
  assert.equal(after.latest, null)
  assert.equal(after.version, null)
  assert.equal(after.current, '0.16.2')
  assert.match(after.error, /503/)
})

test('npm source: an unreachable registry reports the network error but keeps the installed version', async () => {
  const { updater } = makeNpmUpdater({
    fetchImpl: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:443') },
  })
  const status = await updater.check()
  assert.equal(status.current, '0.16.2')
  assert.equal(status.available, false)
  assert.match(status.error, /ECONNREFUSED/)
})

test('npm source: update installs the target version with the exact spec and reloads', async () => {
  const { updater, calls, lock, reloads } = makeNpmUpdater()
  const result = await updater.update()
  assert.equal(result.updated, true)
  assert.equal(result.current, '0.17.0')
  assert.equal(reloads(), 1)
  assert.equal(lock(), NPM_LOCK.replace('version: 0.16.2', 'version: 0.17.0'))
  const command = calls.find(call => call.argv[0] === 'node')
  assert.deepEqual(command.argv, [
    'node', '/opt/dsh/lib/bin.js', 'plugin', '--profile', 'web',
    'add', '@yakumioto/dsh-workspace-superagent@0.17.0', '--save-exact',
  ])
  assert.equal(command.options.env.CI, 'true')
  const status = updater.status()
  assert.equal(status.available, false)
  assert.equal(status.current, '0.17.0')
})

test('npm source: update installs the target version across a version range that cannot reach it', async () => {
  for (const specifier of ['0.20.0', '^0.20.0']) {
    const { updater, calls, lock } = makeNpmUpdater({ specifier, initialVersion: '0.20.0', latest: '0.21.0' })
    const result = await updater.update()
    assert.equal(result.updated, true, specifier)
    assert.equal(result.current, '0.21.0', specifier)
    assert.match(lock(), /version: 0\.21\.0/)
    const command = calls.find(call => call.argv[0] === 'node')
    assert.deepEqual(command.argv, [
      'node', '/opt/dsh/lib/bin.js', 'plugin', '--profile', 'web',
      'add', '@yakumioto/dsh-workspace-superagent@0.21.0', '--save-exact',
    ], specifier)
  }
})

test('npm source: update reports unchanged when the installed version stays the same', async () => {
  const { updater, reloads } = makeNpmUpdater({
    run: async () => ({ code: 0, stdout: 'Already up to date', stderr: '' }),
  })
  const result = await updater.update()
  assert.equal(result.reason, 'unchanged')
  assert.equal(reloads(), 0)
})

test('npm source: update reports a failed plugin command and does not reload', async () => {
  const { updater, reloads } = makeNpmUpdater({
    run: async () => ({ code: 1, stdout: '', stderr: 'ERR_PNPM_FETCH_404' }),
  })
  const result = await updater.update()
  assert.equal(result.reason, 'command-failed')
  assert.match(result.message, /ERR_PNPM_FETCH_404/)
  assert.equal(reloads(), 0)
})

test('npm source: start checks immediately on the interval and stops', async () => {
  let runs = 0
  const { updater } = makeNpmUpdater({
    checkIntervalMs: 20,
    fetchImpl: async () => {
      runs += 1
      return registryDocument({ latest: '0.17.0' })
    },
    run: async () => ({ code: 0, stdout: '[]', stderr: '' }),
  })
  updater.start()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(runs, 1)
  await new Promise(resolve => setTimeout(resolve, 55))
  assert.ok(runs >= 2, 'repeats on the interval')
  const stopped = runs
  updater.stop()
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(runs, stopped, 'no checks after stop')
})

test('defaultDshCommand runs the DSH entry through Node, and wraps a bare dsh in cmd.exe on Windows', () => {
  assert.deepEqual(
    defaultDshCommand(['node', '/opt/dsh/lib/bin.js', 'web'], 'linux', {}),
    [process.execPath, resolve('/opt/dsh/lib/bin.js')],
  )
  const windowsEntry = 'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js'
  const windows = defaultDshCommand(['node', windowsEntry, 'web'], 'win32', {})
  assert.equal(windows[0], process.execPath)
  assert.match(windows[1], /npm[\\/]node_modules[\\/]@deepseek-ai[\\/]dsh[\\/]lib[\\/]bin\.js$/)
  assert.deepEqual(defaultDshCommand(['node', '/some/other.js'], 'linux', {}), ['dsh'])
  assert.deepEqual(
    defaultDshCommand(['node', '/some/other.js'], 'win32', { ComSpec: 'C:\\Windows\\System32\\cmd.exe' }),
    ['C:\\Windows\\System32\\cmd.exe', '/d', '/s', '/c', 'dsh'],
  )
})

test('defaultDshCommand runs the bundled CLI when started as the DSH Desktop host', () => {
  const posixEntry = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js'
  assert.deepEqual(
    defaultDshCommand(['node', posixEntry, '/runtime', '/profile'], 'darwin', {}),
    [
      process.execPath,
      '--expose-internals',
      resolve('/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js'),
    ],
  )
  const windowsEntry = 'C:\\Users\\me\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\index.js'
  const windows = defaultDshCommand(['DeepSeek Harness.exe', windowsEntry, 'runtime', 'profile'], 'win32', {})
  assert.equal(windows[0], process.execPath)
  assert.deepEqual(windows.slice(1), [
    '--expose-internals',
    'C:\\Users\\me\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js',
  ])
})

test('commitFromLock reads the commit for the named dependency only', () => {
  assert.equal(commitFromLock(LOCK, '@yakumioto/dsh-workspace-superagent'), OLD)
  assert.equal(commitFromLock(LOCK, 'other-pkg'), null)
  assert.equal(commitFromLock(LOCK, 'absent'), null)
})

test('headFromLsRemote reads the HEAD commit', () => {
  assert.equal(headFromLsRemote(LSR), NEW)
  assert.equal(headFromLsRemote(LSR.replace('\n', '\r\n')), NEW)
  assert.equal(headFromLsRemote('not a ref'), null)
  assert.equal(headFromLsRemote(''), null)
})

function makeUpdater(overrides = {}) {
  const calls = []
  let lock = LOCK
  let reloads = 0
  const updater = createPluginUpdater({
    name: '@yakumioto/dsh-workspace-superagent',
    source: 'github:yakumioto/dsh-workspace-superagent',
    profileDir: '/home/mioto/.dsh/profiles/web',
    profileName: 'web',
    dshCommand: ['node', '/opt/dsh/lib/bin.js'],
    readLock: () => lock,
    run: async (argv, options) => {
      calls.push({ argv, options })
      if (argv[0] === 'git') return { code: 0, stdout: LSR, stderr: '' }
      if (argv.includes('update')) {
        lock = LOCK.replace(OLD, NEW)
        return { code: 0, stdout: 'done', stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
    reload: async () => { reloads += 1; return { reloaded: true } },
    ...overrides,
  })
  return { updater, calls, lock: () => lock, reloads: () => reloads }
}

test('check compares the installed lock commit with the remote HEAD', async () => {
  const { updater, calls } = makeUpdater()
  const status = await updater.check()
  assert.equal(status.supported, true)
  assert.equal(status.current, OLD)
  assert.equal(status.latest, NEW)
  assert.equal(status.available, true)
  assert.equal(status.error, null)
  assert.ok(status.checkedAt)
  assert.deepEqual(calls[0].argv, ['git', 'ls-remote', 'https://github.com/yakumioto/dsh-workspace-superagent.git', 'HEAD'])
})

test('check reports up to date when commits match', async () => {
  const current = LOCK.replace(OLD, NEW)
  const { updater } = makeUpdater({ readLock: () => current })
  const status = await updater.check()
  assert.equal(status.available, false)
  assert.equal(status.current, NEW)
})

test('check reports a failure without throwing', async () => {
  const { updater } = makeUpdater({ run: async () => ({ code: 128, stdout: '', stderr: 'fatal: repository not found' }) })
  const status = await updater.check()
  assert.equal(status.available, false)
  assert.match(status.error, /repository not found/)
})

test('check reports a lockfile read failure instead of throwing', async () => {
  const { updater } = makeUpdater({
    readLock: () => { throw new Error('EACCES: pnpm-lock.yaml') },
    run: async () => ({ code: 0, stdout: LSR, stderr: '' }),
  })
  const status = await updater.check()
  assert.equal(status.available, false)
  assert.match(status.error, /EACCES/)
})

test('update re-resolves the dependency through dsh plugin and reloads', async () => {
  const { updater, calls, lock, reloads } = makeUpdater()
  const result = await updater.update()
  assert.equal(result.updated, true)
  assert.equal(result.current, NEW)
  assert.equal(result.reload.reloaded, true)
  assert.equal(reloads(), 1)
  assert.equal(lock(), LOCK.replace(OLD, NEW))
  const command = calls.find(call => call.argv[0] === 'node')
  assert.deepEqual(command.argv, ['node', '/opt/dsh/lib/bin.js', 'plugin', '--profile', 'web', 'update', '@yakumioto/dsh-workspace-superagent'])
  assert.equal(command.options.env.CI, 'true')
  const status = updater.status()
  assert.equal(status.available, false)
  assert.equal(status.current, NEW)
})

test('update does nothing when up to date', async () => {
  const current = LOCK.replace(OLD, NEW)
  const { updater, calls, reloads } = makeUpdater({ readLock: () => current })
  const result = await updater.update()
  assert.equal(result.updated, false)
  assert.equal(result.reason, 'up-to-date')
  assert.equal(calls.filter(call => call.argv[0] !== 'git').length, 0)
  assert.equal(reloads(), 0)
})

test('update reports a failed plugin command and does not reload', async () => {
  const { updater, reloads } = makeUpdater({
    run: async (argv) => (argv[0] === 'git'
      ? { code: 0, stdout: LSR, stderr: '' }
      : { code: 1, stdout: '', stderr: 'ERR_PNPM_FETCH_404' }),
  })
  const result = await updater.update()
  assert.equal(result.updated, false)
  assert.equal(result.reason, 'command-failed')
  assert.match(result.message, /ERR_PNPM_FETCH_404/)
  assert.equal(reloads(), 0)
})

test('a linked install is unsupported and runs no command', async () => {
  const { updater, calls } = makeUpdater({ source: 'link:/home/mioto/workspace/me/dsh-workspace-superagent' })
  assert.equal(updater.status().supported, false)
  assert.equal((await updater.check()).supported, false)
  const result = await updater.update()
  assert.equal(result.updated, false)
  assert.equal(result.reason, 'unsupported')
  assert.equal(calls.length, 0)
})

test('start checks immediately, repeats on the interval and stops', async () => {
  let runs = 0
  const { updater } = makeUpdater({
    checkIntervalMs: 20,
    run: async (argv) => {
      if (argv[0] === 'git') runs += 1
      return { code: 0, stdout: LSR, stderr: '' }
    },
  })
  updater.start()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(runs, 1)
  await new Promise(resolve => setTimeout(resolve, 55))
  assert.ok(runs >= 2, 'repeats on the interval')
  const stopped = runs
  updater.stop()
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(runs, stopped, 'no checks after stop')
})

test('update refuses to run the plugin command when the check itself failed', async () => {
  const { updater, calls } = makeUpdater({ run: async () => ({ code: 128, stdout: '', stderr: 'fatal: could not read from remote' }) })
  const result = await updater.update()
  assert.equal(result.updated, false)
  assert.equal(result.reason, 'check-failed')
  assert.match(result.message, /could not read from remote/)
  assert.equal(calls.filter(call => call.argv[0] !== 'git').length, 0)
})

test('update passes DSH_HOME and CI to the dsh plugin command when the home is known', async () => {
  const { updater, calls } = makeUpdater({ dshHome: '/home/mioto/.dsh' })
  await updater.update()
  const command = calls.find(call => call.argv[0] === 'node')
  assert.equal(command.options.env.DSH_HOME, '/home/mioto/.dsh')
  assert.equal(command.options.env.CI, 'true')
})

test('update runs the Electron executable in Node mode when the host is Electron', async () => {
  const { updater, calls } = makeUpdater({ dshCommand: [process.execPath, '/opt/cli.js'] })
  const previous = process.versions.electron
  process.versions.electron = previous ?? '0.3.0-rc.5'
  try {
    await updater.update()
  } finally {
    if (previous === undefined) delete process.versions.electron
    else process.versions.electron = previous
  }
  const command = calls.find(call => call.argv[0] === process.execPath)
  assert.equal(command.options.env.ELECTRON_RUN_AS_NODE, '1')
})

test('update reports unchanged when the command exits 0 but the lock commit stays the same', async () => {
  const { updater, reloads } = makeUpdater({
    run: async (argv) => (argv[0] === 'git' ? { code: 0, stdout: LSR, stderr: '' } : { code: 0, stdout: 'Already up to date', stderr: '' }),
  })
  const result = await updater.update()
  assert.equal(result.updated, false)
  assert.equal(result.reason, 'unchanged')
  assert.equal(reloads(), 0)
})

const NEW_TAG = { name: 'v0.3.0', commit: { sha: NEW } }
const OLD_TAG = { name: 'v0.2.0', commit: { sha: OLD } }

function ghRoute(options = {}) {
  const {
    version = '0.3.0',
    tags = [NEW_TAG],
    releases = [],
    commits = [{ sha: NEW, commit: { message: 'feat: add update notes\n\ndetail' } }],
    fail = false,
    calls = [],
  } = options
  return async (argv) => {
    calls.push(argv)
    if (fail) return { code: 1, stdout: '', stderr: 'HTTP 403: API rate limit exceeded' }
    const path = argv[2] ?? ''
    if (path.includes('/contents/package.json')) return { code: 0, stdout: JSON.stringify({ name: 'x', version }), stderr: '' }
    if (path.includes('/tags?')) return { code: 0, stdout: JSON.stringify(tags), stderr: '' }
    if (path.includes('/releases?')) return { code: 0, stdout: JSON.stringify(releases), stderr: '' }
    if (path.includes('/compare/')) return { code: 0, stdout: JSON.stringify({ commits }), stderr: '' }
    if (path.includes('/commits/')) return { code: 0, stdout: JSON.stringify(commits[0] ?? {}), stderr: '' }
    return { code: 1, stdout: '', stderr: `unexpected gh call ${path}` }
  }
}

test('versionFromPackageJson reads package.json version and tolerates invalid input', () => {
  assert.equal(versionFromPackageJson('{"name":"x","version":"0.3.0"}'), '0.3.0')
  assert.equal(versionFromPackageJson('{"version":"v0.3.0"}'), '0.3.0')
  assert.equal(versionFromPackageJson('{"version":"1.2"}'), null)
  assert.equal(versionFromPackageJson('{"name":"x"}'), null)
  assert.equal(versionFromPackageJson('not json'), null)
  assert.equal(versionFromPackageJson(''), null)
  assert.equal(versionFromPackageJson(null), null)
})

test('versionTagsFromList keeps strict version tags only', () => {
  const map = versionTagsFromList([
    NEW_TAG,
    { name: 'v0.2.0-beta', commit: { sha: OLD } },
    { name: 'v0.2', commit: { sha: OLD } },
    { name: 'nightly', commit: { sha: OLD } },
  ])
  assert.deepEqual([...map.entries()], [['v0.3.0', NEW]])
})

test('check reports the new version and official Release notes between the commits', async () => {
  const ghCalls = []
  const route = ghRoute({
    calls: ghCalls,
    tags: [NEW_TAG, OLD_TAG],
    releases: [
      { tag_name: 'v0.3.0', name: 'Release v0.3.0', body: '## v0.3.0\n\n- Issue #7: Add update notes\n- PR #8: feat(update)' },
      { tag_name: 'v0.2.0', name: 'Release v0.2.0', body: '## v0.2.0\n\n- old release' },
    ],
  })
  const { updater } = makeUpdater({
    ghCommand: '/opt/gh',
    run: async (argv) => (argv[0] === 'git' ? { code: 0, stdout: LSR, stderr: '' } : route(argv)),
  })
  const status = await updater.check()
  assert.equal(status.available, true)
  assert.equal(status.version, '0.3.0')
  assert.equal(status.tag, 'v0.3.0')
  assert.equal(status.notesSource, 'release')
  assert.match(status.notes, /Issue #7: Add update notes/)
  assert.doesNotMatch(status.notes, /old release/, 'older releases outside the range are excluded')
  assert.ok(ghCalls.length > 0)
  assert.ok(ghCalls.every(argv => argv[0] === '/opt/gh'), 'uses the configured gh command')
  assert.ok(ghCalls.some(argv => argv.includes('repos/yakumioto/dsh-workspace-superagent/releases?per_page=100')))
  assert.ok(ghCalls.some(argv => argv.some(arg => arg.includes('compare/' + OLD + '...' + NEW))))
})

test('check appends commit summaries for commits newer than the latest Release', async () => {
  const newer = '2222222222222222222222222222222222222222'
  const route = ghRoute({
    version: '0.4.0',
    tags: [NEW_TAG],
    releases: [{ tag_name: 'v0.3.0', name: 'Release v0.3.0', body: '## v0.3.0\n\n- PR #8: released change' }],
    commits: [
      { sha: NEW, commit: { message: 'feat: released change' } },
      { sha: newer, commit: { message: 'fix: unreleased change\n\nbody' } },
    ],
  })
  const { updater } = makeUpdater({
    run: async (argv) => (argv[0] === 'git' ? { code: 0, stdout: `${newer}\tHEAD\n`, stderr: '' } : route(argv)),
  })
  const status = await updater.check()
  assert.equal(status.version, '0.4.0')
  assert.equal(status.tag, null, 'no tag exists for the untagged remote version')
  assert.equal(status.notesSource, 'release')
  assert.match(status.notes, /PR #8: released change/)
  assert.match(status.notes, /- fix: unreleased change/)
})

test('check falls back to commit summaries when the new version has no Release', async () => {
  const route = ghRoute({
    releases: [],
    tags: [NEW_TAG],
    commits: [
      { sha: NEW, commit: { message: 'feat(update): show notes\n\nbody' } },
      { sha: '1111111111111111111111111111111111111111', commit: { message: 'fix(update): correct version' } },
    ],
  })
  const { updater } = makeUpdater({
    run: async (argv) => (argv[0] === 'git' ? { code: 0, stdout: LSR, stderr: '' } : route(argv)),
  })
  const status = await updater.check()
  assert.equal(status.version, '0.3.0')
  assert.equal(status.tag, 'v0.3.0')
  assert.equal(status.notesSource, 'commits')
  assert.equal(status.notes, '- feat(update): show notes\n- fix(update): correct version')
})

test('check falls back to the tag version when package.json cannot be read', async () => {
  const route = async (argv) => {
    if ((argv[2] ?? '').includes('/contents/package.json')) return { code: 1, stdout: '', stderr: 'not found' }
    return ghRoute({ tags: [NEW_TAG], releases: [] })(argv)
  }
  const { updater } = makeUpdater({
    run: async (argv) => (argv[0] === 'git' ? { code: 0, stdout: LSR, stderr: '' } : route(argv)),
  })
  const status = await updater.check()
  assert.equal(status.version, '0.3.0')
  assert.equal(status.tag, 'v0.3.0')
  assert.equal(status.notesSource, 'commits')
})

test('check keeps the update available when GitHub metadata lookups fail', async () => {
  const route = ghRoute({ fail: true })
  const { updater } = makeUpdater({
    run: async (argv) => (argv[0] === 'git' ? { code: 0, stdout: LSR, stderr: '' } : route(argv)),
  })
  const status = await updater.check()
  assert.equal(status.available, true)
  assert.equal(status.error, null)
  assert.equal(status.version, null)
  assert.equal(status.tag, null)
  assert.equal(status.notes, null)
  assert.equal(status.notesSource, null)
})

test('check clears the update details when the installed commit is up to date', async () => {
  let lockText = LOCK
  const ghCalls = []
  const route = ghRoute({ calls: ghCalls, releases: [{ tag_name: 'v0.3.0', name: 'Release v0.3.0', body: '## v0.3.0' }] })
  const { updater } = makeUpdater({
    readLock: () => lockText,
    run: async (argv) => {
      if (argv[0] === 'git') return { code: 0, stdout: LSR, stderr: '' }
      if (argv[0] === 'gh') return route(argv)
      if (argv.includes('update')) {
        lockText = LOCK.replace(OLD, NEW)
        return { code: 0, stdout: 'done', stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  const before = await updater.check()
  assert.equal(before.version, '0.3.0')
  assert.ok(ghCalls.length > 0)

  const result = await updater.update()
  assert.equal(result.updated, true)
  const status = updater.status()
  assert.equal(status.available, false)
  assert.equal(status.version, null)
  assert.equal(status.tag, null)
  assert.equal(status.notes, null)
  assert.equal(status.notesSource, null)
})

test('a busy plugin defers the reload until the idle window, then reloads once', async () => {
  let busy = true
  let idleResolve
  const idleWait = new Promise(resolve => { idleResolve = resolve })
  let idleWaits = 0
  const { updater, reloads } = makeUpdater({
    isBusy: () => busy,
    waitForIdle: async () => { idleWaits += 1; await idleWait },
  })
  const result = await updater.update()
  assert.equal(result.updated, true)
  assert.equal(result.current, NEW)
  assert.equal(result.reload.pending, true)
  assert.equal(result.reload.reloaded, false)
  assert.equal(reloads(), 0, 'no reload while a Run or Session turn is active')
  assert.equal(updater.status().pendingReload.installed, NEW)
  assert.equal(idleWaits, 1)

  busy = false
  idleResolve()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(reloads(), 1, 'reloaded once when the plugin became idle')
  assert.equal(updater.status().pendingReload, null)
  updater.stop()
})

test('an idle plugin reloads immediately after the update installs', async () => {
  let idleWaits = 0
  const { updater, reloads } = makeUpdater({
    isBusy: () => false,
    waitForIdle: async () => { idleWaits += 1 },
  })
  const result = await updater.update()
  assert.equal(result.updated, true)
  assert.equal(result.reload.reloaded, true)
  assert.equal(result.reload.pending, undefined)
  assert.equal(reloads(), 1)
  assert.equal(idleWaits, 0)
  assert.equal(updater.status().pendingReload, null)
})

test('stopping the updater drops a deferred reload', async () => {
  let idleResolve
  const idleWait = new Promise(resolve => { idleResolve = resolve })
  const { updater, reloads } = makeUpdater({
    isBusy: () => true,
    waitForIdle: () => idleWait,
  })
  await updater.update()
  assert.equal(updater.status().pendingReload.installed, NEW)
  updater.stop()
  idleResolve()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(reloads(), 0)
})

test('a reload refused because work started meanwhile is deferred instead of dropped', async () => {
  let busy = false
  let idleResolve
  const idleWait = new Promise(resolve => { idleResolve = resolve })
  let reloads = 0
  const { updater } = makeUpdater({
    isBusy: () => busy,
    waitForIdle: () => idleWait,
    reload: async () => {
      reloads += 1
      if (reloads === 1) {
        busy = true
        return { deferred: true }
      }
      return { reloaded: true }
    },
  })
  const result = await updater.update()
  assert.equal(result.updated, true)
  assert.equal(result.reload.pending, true)
  assert.equal(updater.status().pendingReload.installed, NEW)
  assert.equal(reloads, 1)
  busy = false
  idleResolve()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(reloads, 2)
  assert.equal(updater.status().pendingReload, null)
})

test('a deferred reload that finds new work waits for the next idle window', async () => {
  let busy = true
  const idles = []
  let reloads = 0
  const { updater } = makeUpdater({
    isBusy: () => busy,
    waitForIdle: () => new Promise(resolve => { idles.push(resolve) }),
    reload: async () => {
      reloads += 1
      if (reloads === 1) {
        // Work started between the busy check and the reload itself.
        busy = true
        return { deferred: true }
      }
      return { reloaded: true }
    },
  })
  await updater.update()
  assert.equal(idles.length, 1)
  busy = false
  idles[0]()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(reloads, 1)
  assert.equal(updater.status().pendingReload.installed, NEW, 'the refused reload stays pending')
  assert.equal(idles.length, 2)

  busy = false
  idles[1]()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(reloads, 2)
  assert.equal(updater.status().pendingReload, null)
})
