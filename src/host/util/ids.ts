// @ts-nocheck
import { createHash, randomUUID } from 'node:crypto'

export function newId(prefix) {
  return `${prefix}-${randomUUID()}`
}

/** Stable short hash for keys and digests. */
export function shortHash(value, length = 16) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, length)
}
