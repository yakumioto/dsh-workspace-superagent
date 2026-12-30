// @ts-nocheck
// DSH's `AgentCancelCause` is a closed union: `user`, `parent`, `hook` (with
// a reason) or `disposed`. An unknown kind (e.g. `timeout`) makes the agent
// loop throw before it can record `turn/end`, leaving a persisted event with
// `reason: null` that breaks the Session history projection (issue #102).
// Plugin-side reasons (a timeout, a host shutdown, a newer IM message
// interrupting the turn) stay in plugin state; DSH
// only receives one of its legal causes. Each call returns a fresh object
// because the host may attach an error stack to the live abort reason.
export const CANCEL_CAUSE = {
  timeout: () => ({ kind: 'user' }),
  interrupt: () => ({ kind: 'user' }),
  shutdown: () => ({ kind: 'disposed' }),
}
