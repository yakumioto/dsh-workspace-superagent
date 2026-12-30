// @ts-nocheck
// One registry for every plugin-owned temporary Session. Tools resolve the
// calling Session here: its Workspace binding, the inbound key of an IM
// message and the active Run of a Session working or reviewing a PR. A tool decides
// from these facts, never from a named Session role or type.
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
