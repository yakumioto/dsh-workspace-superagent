import test from 'node:test'
import assert from 'node:assert/strict'
import { headFromLsRemote, commitFromLock, parseSource, createPluginUpdater } from '../lib/update.js'

const LOCK = `
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      '@local/dsh-workspace-superagent':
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
    label: 'yakumioto/dsh-workspace-superagent',
    url: 'https://github.com/yakumioto/dsh-workspace-superagent.git',
  })
  assert.equal(parseSource('https://github.com/yakumioto/dsh-workspace-superagent').url, 'https://github.com/yakumioto/dsh-workspace-superagent.git')
  assert.equal(parseSource('github:yakumioto/dsh-workspace-superagent#5aa34bad5cbf096e64f681bc67ce024cdb500601'), null)
  assert.equal(parseSource('link:/home/mioto/workspace/me/dsh-workspace-superagent'), null)
  assert.equal(parseSource(undefined), null)
})

test('commitFromLock reads the commit for the named dependency only', () => {
  assert.equal(commitFromLock(LOCK, '@local/dsh-workspace-superagent'), OLD)
  assert.equal(commitFromLock(LOCK, 'other-pkg'), null)
  assert.equal(commitFromLock(LOCK, 'absent'), null)
})

test('headFromLsRemote reads the HEAD commit', () => {
  assert.equal(headFromLsRemote(LSR), NEW)
  assert.equal(headFromLsRemote('not a ref'), null)
  assert.equal(headFromLsRemote(''), null)
})

function makeUpdater(overrides = {}) {
  const calls = []
  let lock = LOCK
  let reloads = 0
  const updater = createPluginUpdater({
    name: '@local/dsh-workspace-superagent',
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

test('update re-resolves the dependency through dsh plugin and reloads', async () => {
  const { updater, calls, lock, reloads } = makeUpdater()
  const result = await updater.update()
  assert.equal(result.updated, true)
  assert.equal(result.current, NEW)
  assert.equal(result.reload.reloaded, true)
  assert.equal(reloads(), 1)
  assert.equal(lock(), LOCK.replace(OLD, NEW))
  const command = calls.find(call => call.argv[0] === 'node')
  assert.deepEqual(command.argv, ['node', '/opt/dsh/lib/bin.js', 'plugin', '--profile', 'web', 'update', '@local/dsh-workspace-superagent'])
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

test('update reports unchanged when the command exits 0 but the lock commit stays the same', async () => {
  const { updater, reloads } = makeUpdater({
    run: async (argv) => (argv[0] === 'git' ? { code: 0, stdout: LSR, stderr: '' } : { code: 0, stdout: 'Already up to date', stderr: '' }),
  })
  const result = await updater.update()
  assert.equal(result.updated, false)
  assert.equal(result.reason, 'unchanged')
  assert.equal(reloads(), 0)
})
