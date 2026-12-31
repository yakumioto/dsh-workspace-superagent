// Which IM message is an IM-triggered Session currently answering?
//
// `dispatchInbound` delivers each inbound IM message as a user message whose
// `source` carries the inbound key. The user message currently being answered
// is the newest user message in the session log: when that one carries an
// inbound key it names the conversation that asked for the work being
// created, so the Issue can report back there. A later request from another
// channel (e.g. the Web GUI) has no inbound key and yields null.

/**
 * The inputs here come from the host's own message log, so they are `unknown`:
 * this module only reads `role` and `source.inboundKey`, and a defensive
 * non-object (or a message without those fields) simply carries no key.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** The inbound key one user message carries, as a string, or null. */
function inboundKeyOf(message: unknown): string | null {
  if (!isRecord(message) || message.role !== 'user') return null
  const source = message.source
  const key = isRecord(source) ? source.inboundKey : null
  return key ? String(key) : null
}

/**
 * The inbound key of the newest user message, or null when the newest user
 * message carries none (including an empty or non-array log).
 * @param {unknown} messages - the Session's message log.
 * @returns {string | null} the inbound key the Session is answering for.
 */
export function latestInboundKey(messages: unknown): string | null {
  const list = Array.isArray(messages) ? messages : []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const message = list[i]
    if (!isRecord(message) || message.role !== 'user') continue
    return inboundKeyOf(message)
  }
  return null
}

/** The newest user message carried by the session's events. */
export function inboundKeyFromEvents(events: unknown): string | null {
  const list = Array.isArray(events) ? events : []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const event = list[i]
    if (!isRecord(event) || event.type !== 'user/message') continue
    return latestInboundKey([event.data])
  }
  return null
}
