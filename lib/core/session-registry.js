// One registry for every plugin-owned temporary Session, whatever triggered it.
// Tools resolve the calling Session here: its Workspace binding, the trigger
// (`im`, `worker` or `review`), the inbound key of an IM message and the active
// Run of a worker or review Session. A tool decides from these facts, never
// from a named Session role.
export function createSessionRegistry() {
  const entries = new Map()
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
