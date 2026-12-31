import { createHash, randomUUID } from 'node:crypto'

export function newId(prefix: string): string {
  return `${prefix}-${randomUUID()}`
}

/** Stable short hash for keys and digests. */
export function shortHash(value: unknown, length = 16): string {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, length)
}
