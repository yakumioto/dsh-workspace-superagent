import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { formatDuration, parseDuration } from '../../src/host/util/duration.ts'

const clientSourceTree = () => {
  const dir = fileURLToPath(new URL('../../src/client/', import.meta.url))
  return readdirSync(dir, { recursive: true })
    .filter((name) => /\.tsx?$/.test(name))
    .map((name) => readFileSync(join(dir, name), 'utf8'))
    .join('\n')
}

test('parseDuration accepts each supported unit and a plain millisecond number', () => {
  assert.equal(parseDuration('500ms'), 500)
  assert.equal(parseDuration('1s'), 1000)
  assert.equal(parseDuration('60s'), 60000)
  assert.equal(parseDuration('1m'), 60000)
  assert.equal(parseDuration('60m'), 3600000)
  assert.equal(parseDuration('1h'), 3600000)
  assert.equal(parseDuration('24h'), 86400000)
  assert.equal(parseDuration('7d'), 7 * 24 * 60 * 60 * 1000)
  assert.equal(parseDuration('0'), 0)
  assert.equal(parseDuration('0ms'), 0)
  assert.equal(parseDuration('0s'), 0)
  assert.equal(parseDuration('60000'), 60000)
  assert.equal(parseDuration(60000), 60000)
  assert.equal(parseDuration(0), 0)
})

test('parseDuration accepts combined durations, casing and surrounding whitespace', () => {
  assert.equal(parseDuration('1h30m'), 90 * 60 * 1000)
  assert.equal(parseDuration('1d12h'), 36 * 60 * 60 * 1000)
  assert.equal(parseDuration('1m30s500ms'), 90500)
  assert.equal(parseDuration('1H'), 3600000)
  assert.equal(parseDuration('2M'), 120000)
  assert.equal(parseDuration(' 5m '), 300000)
})

test('parseDuration rejects empty, negative, decimal, unknown units and non-strings', () => {
  for (const value of ['', '   ', 'abc', '10x', '1.5s', '-1', '-1s', '1h-30m', '1h 30m', 'h', undefined, null]) {
    assert.equal(parseDuration(value), null, JSON.stringify(value))
  }
  assert.equal(parseDuration(1.5), null)
  assert.equal(parseDuration(-1), null)
  assert.equal(parseDuration(Number.NaN), null)
  assert.equal(parseDuration(Number.POSITIVE_INFINITY), null)
  assert.equal(parseDuration(null), null)
  assert.equal(parseDuration({}), null)
  assert.equal(parseDuration('99999999999999999999d'), null)
})

test('formatDuration renders compact human-readable durations and round-trips', () => {
  assert.equal(formatDuration(0), '0')
  assert.equal(formatDuration(500), '500ms')
  assert.equal(formatDuration(1000), '1s')
  assert.equal(formatDuration(60000), '1m')
  assert.equal(formatDuration(300000), '5m')
  assert.equal(formatDuration(3600000), '1h')
  assert.equal(formatDuration(86400000), '24h')
  assert.equal(formatDuration(90500), '1m30s500ms')
  for (const ms of [0, 1, 500, 1000, 61000, 60000, 300000, 3600000, 86400000, 7 * 86400000, 90061001]) {
    assert.equal(parseDuration(formatDuration(ms)), ms, `round trip ${ms}`)
  }
})

test('formatDuration does not mangle values that are not non-negative safe integers', () => {
  assert.equal(formatDuration(-1), '-1')
  assert.equal(formatDuration(1.5), '1.5')
  assert.equal(formatDuration(Number.NaN), 'NaN')
})

test('the duration helpers have one implementation, shared by both halves', () => {
  const shared = readFileSync(new URL('../../src/shared/duration.ts', import.meta.url), 'utf8')
  assert.match(shared, /export function parseDuration\(/, 'the shared module owns parseDuration')
  assert.match(shared, /export function formatDuration\(/, 'the shared module owns formatDuration')

  // The browser half only imports the shared module: it no longer carries the
  // inline copy the bundle used to hold, so the two halves cannot drift apart.
  const client = clientSourceTree()
  assert.doesNotMatch(client, /(?:const|let|var|function)\s+parseDuration\b/, 'src/client must not define parseDuration')
  assert.doesNotMatch(client, /(?:const|let|var|function)\s+formatDuration\b/, 'src/client must not define formatDuration')
  assert.match(client, /from '\.\.\/shared\/duration\.ts'/, 'src/client imports the shared duration module')

  // The host keeps its established import path as a re-export of that module.
  const host = readFileSync(new URL('../../src/host/util/duration.ts', import.meta.url), 'utf8')
  assert.match(host, /export \* from '\.\.\/\.\.\/shared\/duration\.ts'/, 'the host entry point re-exports the shared module')
})
