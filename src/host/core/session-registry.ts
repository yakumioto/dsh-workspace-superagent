// One registry for every plugin-owned temporary Session. Tools resolve the
// calling Session here: its Workspace binding, the inbound key of an IM
// message and the active Run of a Session working or reviewing a PR. A tool decides
// from these facts, never from a named Session role or type.
import type { AgentHandle, SessionEntry } from './ports.ts'
import type { Binding, Run } from './records.ts'

/**
 * What one Session is registered with. This is the read port (`SessionEntry`)
 * plus the fields `session-lifecycle.ts` stores, so a caller reading `agent`,
 * `binding` or `done` gets a type instead of the port's index signature.
 */
export interface PluginSessionEntry extends SessionEntry {
  binding?: Binding
  run?: Run
  inboundKey?: string
  agent?: AgentHandle
  /** Resolves once the Session's turn is settled and the Session is disposed. */
  done?: Promise<unknown>
}

/** The registry facade the Session modules pass around. */
export interface SessionRegistry {
  add(sessionId: string, entry: PluginSessionEntry): PluginSessionEntry
  remove(sessionId: string): boolean
  get(sessionId: string): PluginSessionEntry | null
  values(): PluginSessionEntry[]
  readonly size: number
}

export function createSessionRegistry(): SessionRegistry {
  const entries = new Map<string, PluginSessionEntry>()
  return {
    add(sessionId, entry) {
      entries.set(String(sessionId), entry)
      return entry
    },
    remove(sessionId) {
      return entries.delete(String(sessionId))
    },
    get(sessionId) {
      return entries.get(String(sessionId)) ?? null
    },
    values() {
      return [...entries.values()]
    },
    get size() { return entries.size },
  }
}
