// Human-readable duration strings for operator-configured timeouts.
//
// The control panel edits `pollIntervalMs`, `sessionTimeoutMs` and
// `pollIntervalMs` as readable durations such as `30s`, `5m`, `1h`, `24h`,
// `7d` or a combination (`1h30m`). A plain number is milliseconds, which stays
// compatible with existing configs.
//
// This module is the single source of these rules for both halves: the host
// re-exports it through `src/host/util/duration.ts`, and the browser bundle
// imports it directly. It therefore uses pure ES only and imports no Node
// built-in module.

/** The duration units an operator may write, smallest first in the parse regex. */
export type DurationUnit = 'ms' | 's' | 'm' | 'h' | 'd'

// BEGIN duration helpers
/** Milliseconds in one of each unit. */
const UNIT_MS: Record<DurationUnit, number> = {
  ms: 1,
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
}

// Largest display unit is the hour: 86400000 is shown as `24h`, not `1d`.
const FORMAT_UNITS: ReadonlyArray<readonly [DurationUnit, number]> = [
  ['h', UNIT_MS.h],
  ['m', UNIT_MS.m],
  ['s', UNIT_MS.s],
  ['ms', UNIT_MS.ms],
]

const PART = /^(\d+)(ms|s|m|h|d)/

/**
 * Parse a duration to whole milliseconds.
 *
 * Accepts a non-negative integer number (already milliseconds), a plain digit
 * string (milliseconds), or a duration string with `ms`/`s`/`m`/`h`/`d`
 * units, case-insensitive and combinable (`1h30m`). Returns `null` for
 * anything else: empty, negative, decimal, unknown unit, or unsafe integer.
 */
export function parseDuration(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null
  }
  if (typeof value !== 'string') return null
  const text = value.trim().toLowerCase()
  if (text === '') return null
  if (/^\d+$/.test(text)) {
    const ms = Number(text)
    return Number.isSafeInteger(ms) ? ms : null
  }
  let total = 0
  let rest = text
  while (rest !== '') {
    const match = PART.exec(rest)
    if (match === null) return null
    const ms = Number(match[1]) * UNIT_MS[match[2] as DurationUnit]
    if (!Number.isSafeInteger(ms) || !Number.isSafeInteger(total + ms)) return null
    total += ms
    rest = rest.slice(match[0].length)
  }
  return total
}

/**
 * Render whole milliseconds as a compact duration string (`1m`, `24h`,
 * `1m30s`, `0`). A value that is not a non-negative safe integer is returned
 * as text so callers never show a silently mangled number.
 */
export function formatDuration(ms: number): string {
  if (!Number.isSafeInteger(ms) || ms < 0) return String(ms)
  if (ms === 0) return '0'
  let rest = ms
  let out = ''
  for (const [unit, size] of FORMAT_UNITS) {
    const amount = Math.floor(rest / size)
    if (amount === 0) continue
    out += `${amount}${unit}`
    rest -= amount * size
  }
  return out
}
// END duration helpers
