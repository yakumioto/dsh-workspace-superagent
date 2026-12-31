// Per-workspace outbound proxy helpers. A workspace may name an optional
// HTTP or SOCKS5 proxy; only that workspace's forge requests and git/gh
// subprocesses use it. Without a proxy every helper is a no-op so the
// process environment and direct connections stay exactly as before.
import { ProxyAgent } from 'undici'

const PROXY_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'socks5:'])

/** One validated workspace proxy. */
export interface NormalizedProxy {
  url: string
  noProxy?: string
}

/** The shape of a `fetch` response the proxy wrapper and forge adapters read. */
export interface FetchResponseLike {
  status: number
  ok: boolean
  headers: Headers
  text(): Promise<string>
}

/** A `RequestInit` that may also carry an undici dispatcher. */
export interface ProxyRequestInit extends RequestInit {
  dispatcher?: unknown
}

/** A fetch implementation, compatible with the global `fetch`. */
export type FetchLike = (url: string, init?: ProxyRequestInit) => Promise<FetchResponseLike>

/**
 * Validate and normalize one workspace `proxy` config value. Accepts either
 * a URL string or `{ url, noProxy? }` and returns `{ url, noProxy? }`, or
 * undefined for an unset/blank value. Throws an Error with a readable message
 * for invalid input (the admin page turns it into a config issue).
 */
export function normalizeProxy(value: unknown): NormalizedProxy | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') {
    const url = value.trim()
    if (url === '') return undefined
    assertProxyUrl(url)
    return { url }
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('proxy must be a URL string or an object with url and optional noProxy')
  }
  const candidate = value as { url?: unknown; noProxy?: unknown }
  if (candidate.url === undefined || candidate.url === null) throw new Error('proxy.url is required')
  if (typeof candidate.url !== 'string') throw new Error('proxy.url must be a string')
  const url = candidate.url.trim()
  if (url === '') throw new Error('proxy.url is required')
  assertProxyUrl(url)
  let noProxy: string | undefined
  if (candidate.noProxy !== undefined && candidate.noProxy !== null) {
    if (typeof candidate.noProxy !== 'string') throw new Error('proxy.noProxy must be a comma-separated string')
    const trimmed = candidate.noProxy.trim()
    if (trimmed !== '') noProxy = trimmed
  }
  return noProxy ? { url, noProxy } : { url }
}

function assertProxyUrl(url: string): void {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('proxy.url is not a valid URL')
  }
  if (!PROXY_PROTOCOLS.has(parsed.protocol)) {
    throw new Error('proxy.url must use http:// or socks5://')
  }
  if (!parsed.hostname) throw new Error('proxy.url must name a host')
}

/** A display form of the proxy URL that never exposes credentials. */
function displayProxyUrl(url: string): string {
  try {
    const parsed = new URL(url)
    parsed.username = ''
    parsed.password = ''
    return parsed.toString().replace(/\/$/, '')
  } catch {
    return '(invalid proxy URL)'
  }
}

/** Environment variables that route a child process through this proxy. */
function proxyEnv(normalized: NormalizedProxy): Record<string, string> {
  const noProxy = normalized.noProxy ?? ''
  return {
    HTTP_PROXY: normalized.url,
    HTTPS_PROXY: normalized.url,
    ALL_PROXY: normalized.url,
    http_proxy: normalized.url,
    https_proxy: normalized.url,
    all_proxy: normalized.url,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
  }
}

/** The slice of a command result the proxy hint reads. */
interface ProxyHintResult {
  code: number
  stderr?: unknown
}

/** The options the proxy wrapper forwards to a command runner. */
export interface ProxyRunOptions {
  cwd?: string
  env?: Record<string, string | undefined>
}

/** The slice of the command runner the proxy wrapper decorates. */
type ProxyHintRun<R extends ProxyHintResult> = (
  argv: readonly string[],
  options?: ProxyRunOptions,
) => Promise<R>

/**
 * Wrap a command runner so every command of one workspace carries the proxy
 * environment. A failed command gets a readable proxy hint on stderr; the
 * credentials (if any) are never printed.
 */
export function withProxyRun<R extends ProxyHintResult>(run: ProxyHintRun<R>, proxy: unknown): ProxyHintRun<R> {
  const normalized = normalizeProxy(proxy)
  if (!normalized) return run
  const env = proxyEnv(normalized)
  const label = displayProxyUrl(normalized.url)
  return async (argv, options = {}) => {
    const result = await run(argv, { ...options, env: { ...(options.env ?? {}), ...env } })
    if (result?.code !== 0 && looksProxyRelated(result?.stderr)) {
      const hint = `[workspace proxy ${label}] command failed; check that the proxy is reachable and allows this host.`
      const stderr = String(result?.stderr ?? '')
      return { ...result, stderr: stderr === '' ? hint : `${stderr.replace(/\s+$/, '')}\n${hint}` }
    }
    return result
  }
}

/** Whether a target URL is excluded from the proxy by a comma-separated noProxy list. */
function bypassesProxy(target: string, noProxy: string | undefined): boolean {
  if (!noProxy) return false
  let url: URL
  try { url = new URL(target) } catch { return false }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const port = url.port || (url.protocol === 'https:' ? '443' : url.protocol === 'http:' ? '80' : '')
  for (const rawEntry of String(noProxy).split(',')) {
    const entry = rawEntry.trim().toLowerCase()
    if (entry === '') continue
    if (entry === '*') return true
    let entryHost = entry
    let entryPort = ''
    if (entry.startsWith('[')) {
      const close = entry.indexOf(']')
      if (close !== -1) {
        entryHost = entry.slice(1, close)
        if (entry.slice(close + 1).startsWith(':')) entryPort = entry.slice(close + 2)
      }
    } else if (entry.includes(':') && entry.indexOf(':') === entry.lastIndexOf(':')) {
      const at = entry.lastIndexOf(':')
      entryHost = entry.slice(0, at)
      entryPort = entry.slice(at + 1)
    }
    if (entryPort !== '' && entryPort !== port) continue
    entryHost = entryHost.replace(/^\*\./, '').replace(/^\./, '')
    if (host === entryHost || host.endsWith(`.${entryHost}`)) return true
  }
  return false
}

/** A failed command mentions the proxy or a connection-level failure. */
function looksProxyRelated(stderr: unknown): boolean {
  return /proxy|connect tunnel|socks|407|unable to access|could not resolve|failed to connect|connection refused|timed out|network is unreachable|fetch failed/i
    .test(String(stderr ?? ''))
}

/**
 * Wrap a fetch implementation so requests to the proxy's target go through
 * the workspace proxy. `noProxy` targets stay direct. The proxy agent is
 * closed after the response body is read; the returned response exposes the
 * same `status`/`ok`/`headers`/`text` surface the forge adapters use.
 */
export function createProxyFetch(proxy: unknown, fetchImpl: FetchLike = fetch): FetchLike {
  const normalized = normalizeProxy(proxy)
  if (!normalized) return fetchImpl
  const label = displayProxyUrl(normalized.url)
  return async (url, init = {}) => {
    if (bypassesProxy(url, normalized.noProxy)) return fetchImpl(url, init)
    // Plain HTTP targets use the proxy's absolute-URI form; HTTPS targets are
    // tunnelled with CONNECT by the same agent.
    const dispatcher = new ProxyAgent({ uri: normalized.url, proxyTunnel: false })
    try {
      const response = await fetchImpl(url, { ...init, dispatcher })
      const text = await response.text()
      return {
        status: response.status,
        ok: response.ok,
        headers: response.headers,
        text: async () => text,
      }
    } catch (error) {
      const message = String((error as { message?: unknown } | null)?.message ?? error)
      throw new Error(`request via workspace proxy ${label} failed: ${message}`, { cause: error })
    } finally {
      try { await dispatcher.close() } catch {}
    }
  }
}
