// The comparable revision of one raw plugin config.
//
// The configuration page reads a revision with `describe` and sends it back
// with `save`: a save whose revision no longer matches the config the profile
// holds is refused, so two pages cannot silently overwrite each other. The
// value is a hash, not a version, because the raw config is the only state
// both sides have.
//
// It lives here, below `describe.ts`, `mutations.ts` and `index.ts` (which
// re-exports it), because all three need it and none may import another.
import { createHash } from 'node:crypto'

/** Comparable revision of one raw plugin config (the UI's concurrency guard). */
export function revisionOf(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value ?? {})).digest('hex').slice(0, 24)
}
