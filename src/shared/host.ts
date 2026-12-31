// Host values for a workspace project. The operator may write a bare host,
// or include an http(s) scheme, port and subpath (the GitLab instance behind a
// reverse proxy). normalizeHost keeps the scheme when given, lowercases the
// host, drops trailing slashes and rejects shapes that would make URL joining
// ambiguous; default derivation and validation use the same result.
//
// This module is the single source of these rules for both halves: the host
// re-exports it through `src/host/util/host.ts`, and the browser bundle imports
// it directly. It therefore uses pure ES only and imports no Node built-in
// module.
const SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:\/\//i
const HTTP_SCHEME = /^https?:\/\//i
const ANY_SCHEME = /^[a-z][a-z0-9+.-]*:(.*)$/i

// BEGIN host helpers
/**
 * Normalized host, '' for an empty value, or null when the value is not an
 * http(s) host with an optional port and path.
 */
export function normalizeHost(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text === '') return ''
  // A single-slash pseudo scheme (`http:/x`) or a protocol-relative `//x` is
  // not a host: URL would parse it as something else and join a broken URL.
  if (text.startsWith('/') || /\s/.test(text)) return null
  const colon = ANY_SCHEME.exec(text)
  // `host:port` looks like a scheme too; only digits right after the colon
  // make it a port, so a single-slash pseudo scheme (`http:/x`) is rejected.
  if (colon && !SCHEME_PREFIX.test(text) && !/^\d+([/?#]|$)/.test(colon[1])) return null
  const hasScheme = SCHEME_PREFIX.test(text)
  let url: URL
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
// END host helpers

/** The http(s) base of a normalized host: scheme from the host, else https. */
export function hostBaseUrl(host: string): string {
  return hostHasScheme(host) ? host : `https://${host}`
}

/** True when a non-empty value is a valid http(s) URL (apiUrl override). */
export function isHttpUrl(value: unknown): boolean {
  if (typeof value !== 'string' || value.trim() === '') return false
  try {
    const url = new URL(value.trim())
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname !== ''
  } catch {
    return false
  }
}

export function hostHasScheme(host: string): boolean {
  return HTTP_SCHEME.test(host)
}
