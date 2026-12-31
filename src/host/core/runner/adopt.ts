// The borrowed host Agent: whether the Session a Run would resume is archived,
// whether the host keeps an idle Agent for it that this Run may borrow for one
// turn, and whether somebody else still holds it.
//
// A Session opened in the GUI stays live in the host while the plugin owns
// none. Its mere presence is therefore not another owner: an idle one accepts
// the next message and is borrowed instead of creating a second writer, and a
// running one is busy (the Run waits in the queue) rather than failed.
import { idleHostAgent, sessionIsArchived, sessionIsLive } from '../session-host.ts'
import type { AgentHandle } from '../ports.ts'
import type { RunnerScope } from './types.ts'

/**
 * Whether the host archived this Session. An archived Session is never
 * resumed: the Run starts a fresh one instead.
 */
export function isArchivedSession(scope: RunnerScope, sessionId: string): boolean {
  return sessionIsArchived(scope.ctx, sessionId)
}

/**
 * The live Agent the host keeps for this Session while the plugin owns none,
 * to be borrowed for one turn. Undefined when no Agent answers or it is running.
 */
export function adoptableHostAgent(scope: RunnerScope, sessionId: string): AgentHandle | undefined {
  return idleHostAgent(scope.ctx, scope.sessions, sessionId)
}

/**
 * Whether a live owner still holds the Session: a plugin-owned Agent, a running
 * host Agent, or a write handle another process holds. A failed open is only
 * retried when nobody holds it, so a retry never races the owner.
 */
export function sessionIsHeld(scope: RunnerScope, sessionId: string): boolean {
  return sessionIsLive(scope.ctx, scope.sessions, sessionId)
}
