export function makeId(prefix, ...parts) {
  return [prefix, ...parts].map(part => String(part).replace(/[^A-Za-z0-9_-]/g, '-')).join('-')
}

export const listText = (value) => (Array.isArray(value) ? value.join(', ') : '')
export const parseList = (text) => String(text ?? '').split(',').map(item => item.trim()).filter(item => item !== '')

// Duration fields (poll interval, Session timeout) accept
// `30s`, `5m`, `1h`, `24h`, `1h30m` or a plain number of milliseconds.
// The browser bundle cannot import lib/, so this mirrors
// lib/util/duration.js; test/duration.test.mjs keeps the two in step.
// BEGIN duration helpers
export const DURATION_UNITS = { ms: 1, s: 1000, m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 }
export const DURATION_PARTS = [
  ['h', DURATION_UNITS.h],
  ['m', DURATION_UNITS.m],
  ['s', DURATION_UNITS.s],
  ['ms', DURATION_UNITS.ms],
]
export function parseDuration(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null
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
    const match = /^(\d+)(ms|s|m|h|d)/.exec(rest)
    if (match === null) return null
    const ms = Number(match[1]) * DURATION_UNITS[match[2]]
    if (!Number.isSafeInteger(ms) || !Number.isSafeInteger(total + ms)) return null
    total += ms
    rest = rest.slice(match[0].length)
  }
  return total
}
export function formatDuration(ms) {
  if (!Number.isSafeInteger(ms) || ms < 0) return String(ms)
  if (ms === 0) return '0'
  let rest = ms
  let out = ''
  for (const [unit, size] of DURATION_PARTS) {
    const amount = Math.floor(rest / size)
    if (amount === 0) continue
    out += `${amount}${unit}`
    rest -= amount * size
  }
  return out
}
/** Field-level error text for one duration input, or undefined when valid. */
export function durationError(text, min, t) {
  const ms = parseDuration(text)
  if (ms === null) return t('duration.invalid')
  if (ms < min) return t('duration.tooSmall', { min })
  return undefined
}
// END duration helpers

// The browser bundle cannot import lib/, so this mirrors
// lib/util/host.js; test/host.test.mjs keeps the two in step.
// BEGIN host helpers
export const HOST_SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:\/\//i
export const HOST_ANY_SCHEME = /^[a-z][a-z0-9+.-]*:(.*)$/i
export function normalizeHost(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text === '') return ''
  if (text.startsWith('/') || /\s/.test(text)) return null
  const colon = HOST_ANY_SCHEME.exec(text)
  if (colon && !HOST_SCHEME_PREFIX.test(text) && !/^\d+([/?#]|$)/.test(colon[1])) return null
  const hasScheme = HOST_SCHEME_PREFIX.test(text)
  let url
  try {
    url = new URL(hasScheme ? text : `https://${text}`)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (url.username !== '' || url.password !== '') return null
  if (url.search !== '' || url.hash !== '') return null
  if (url.hostname === '') return null
  const path = url.pathname.replace(/\/+$/, '')
  return hasScheme ? `${url.protocol}//${url.host}${path}` : `${url.host}${path}`
}
export function hostError(value, t) {
  return normalizeHost(value) === null ? t('field.hostInvalid') : undefined
}
// END host helpers

// One option value carries both ids, like the DSH model selector, so a
// provider or model id may contain anything but NUL.
export const MODEL_KEY_SEP = '\u0000'
export const modelKeyOf = (provider, model) => {
  const p = String(provider ?? '').trim()
  const m = String(model ?? '').trim()
  // A partial pair is kept as-is so a save still reports the Host's
  // "model requires both provider and model" instead of dropping it.
  return p === '' && m === '' ? '' : `${p}${MODEL_KEY_SEP}${m}`
}
export const splitModelKey = (key) => {
  const at = String(key).indexOf(MODEL_KEY_SEP)
  return at === -1 ? ['', ''] : [key.slice(0, at), key.slice(at + 1)]
}

/** The catalog entry for one provider/model pair, or undefined when it is stale. */
export function findCatalogModel(catalog, provider, model) {
  for (const group of catalog?.groups ?? []) {
    if (group.id !== provider) continue
    const hit = (group.models ?? []).find(candidate => candidate.id === model)
    if (hit) return { group, model: hit }
  }
  return undefined
}

// Same provider order as DSH's own model selector: the two DeepSeek routes
// first, the rest in catalog order.
export const PROVIDER_ORDER = ['deepseek-account', 'deepseek-official']
export function orderedGroups(catalog) {
  const rank = id => { const at = PROVIDER_ORDER.indexOf(id); return at === -1 ? PROVIDER_ORDER.length : at }
  return [...(catalog?.groups ?? [])].sort((a, b) => rank(a.id) - rank(b.id))
}

export function messageOf(error) {
  if (error && typeof error === 'object' && typeof error.message === 'string') return error.message
  return String(error)
}
