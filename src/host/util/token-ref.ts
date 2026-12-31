// Platform API tokens may be configured as a direct token value or as a
// credential reference (an environment variable name / credential-store key).
// A reference-shaped value resolves through the credential store and the
// environment; any other non-empty value is the direct token. Pages only ever
// see a masked form of a direct token, never its plaintext.
import { redact } from './redact.ts'

const REFERENCE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const MASK = '••••••••'

/** The credential store as far as token resolution uses it. */
export interface CredentialStore {
  resolve(ref: string): Promise<{ value?: string } | undefined>
}

/** Options one token resolution runs with. */
export interface ResolveTokenOptions {
  credentials?: CredentialStore
  env?: Record<string, string | undefined>
  log?: (line: string) => void
}

/** Whether a value can name a credential reference (an env-var-shaped name). */
export function isCredentialRefName(value: unknown): boolean {
  return typeof value === 'string' && REFERENCE_NAME.test(value)
}

/** Whether a configured tokenRef should be treated as a credential reference. */
export function isCredentialReference(value: unknown): boolean {
  return isCredentialRefName(value) && redact(value) === value
}

/** A display form of a direct token value that never contains its plaintext. */
export function maskTokenValue(value: unknown): string {
  const text = typeof value === 'string' ? value : ''
  if (text === '') return ''
  const redacted = redact(text)
  return redacted === text ? MASK : redacted
}

/**
 * Resolve one configured platform token. A reference resolves through the
 * credential store and then the environment (undefined while unresolved);
 * every other non-empty value is the direct token itself.
 */
export async function resolveTokenValue(ref: unknown, { credentials, env = process.env, log }: ResolveTokenOptions = {}): Promise<string | undefined> {
  if (typeof ref !== 'string') return undefined
  const value = ref.trim()
  if (value === '') return undefined
  if (!isCredentialReference(value)) return value
  if (credentials?.resolve) {
    try {
      const hit = await credentials.resolve(value)
      if (typeof hit?.value === 'string' && hit.value !== '') return hit.value
    } catch (error) {
      log?.(`credential ${redact(value)}: ${redact(String((error as { message?: unknown } | null)?.message ?? error))}`)
    }
  }
  const ambient = env?.[value]
  if (typeof ambient === 'string' && ambient !== '') return ambient
  return undefined
}
