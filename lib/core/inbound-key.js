// Which IM message is an IM-triggered Session currently answering?
//
// `dispatchInbound` delivers each inbound IM message as a user message whose
// `source` carries `kind: 'superagent-im'` and the inbound key. The user
// message currently being answered is the newest user message in the session
// log: when that one came from IM it names the conversation that asked for the
// work being created, so the Issue can report back there. A later request from
// another channel (e.g. the Web GUI) is not IM and yields null.
export function latestInboundKey(messages) {
  const list = Array.isArray(messages) ? messages : []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const message = list[i]
    if (message?.role !== 'user') continue
    if (message.source?.kind === 'superagent-im' && message.source.inboundKey) return String(message.source.inboundKey)
    return null
  }
  return null
}

/** The newest user message carried by the session's events. */
export function inboundKeyFromEvents(events) {
  const list = Array.isArray(events) ? events : []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const event = list[i]
    if (event?.type === 'user/message') return latestInboundKey([event.data])
  }
  return null
}
