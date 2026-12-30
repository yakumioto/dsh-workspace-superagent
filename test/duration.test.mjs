import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { formatDuration, parseDuration } from '../lib/util/duration.js'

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

test('the browser copy in src/client/utils.js parses and formats exactly like lib/util/duration.js', () => {
  const source = readFileSync(new URL('../src/client/utils.js', import.meta.url), 'utf8')
  const block = source.slice(source.indexOf('// BEGIN duration helpers'), source.indexOf('// END duration helpers')).replace(/^export /gm, '')
  assert.ok(block.length > 0, 'src/client/utils.js holds the marked duration helper block')
  const exported = new Function(`${block}\nreturn { parseDuration, formatDuration }`)()
  const values = [
    '0', '0ms', '500ms', '1s', '60s', '1m', '60m', '1h', '24h', '7d', '1h30m', '1d12h',
    '1m30s500ms', '1H', ' 5m ', '60000', 60000, 0, '', '   ', 'abc', '10x', '1.5s', '-1s',
    '1h 30m', 'h', null, undefined, 1.5, -1,
  ]
  for (const value of values) {
    assert.equal(exported.parseDuration(value), parseDuration(value), `parseDuration(${JSON.stringify(value)})`)
  }
  for (const ms of [0, 1, 500, 1000, 61000, 60000, 300000, 3600000, 86400000, 7 * 86400000, 90061001, -1, 1.5]) {
    assert.equal(exported.formatDuration(ms), formatDuration(ms), `formatDuration(${ms})`)
  }
})
