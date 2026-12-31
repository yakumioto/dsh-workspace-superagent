// The shared state one service instance hands to every module it assembles.
//
// `createService` builds exactly one `ServiceState` and one `ServiceFlags` per
// call and passes them to every module factory. Nothing here is module state:
// the object is created per service, so two services in one process never see
// each other's Runs, conversations or timers (issue #217).
import type { AgentHandle } from './ports.ts'
import type { BotBinding, InboundMessage } from './records.ts'
import type { ImAdapter } from '../im/types.ts'

/**
 * The turn currently dispatched or answering in one IM conversation. A newer
 * message supersedes it: `interrupt()` flags the supersession and, once the
 * turn's Agent is known and its turn has not ended, cancels it exactly once
 * with a legal DSH `user` cause (see `inbound/queue.ts`).
 */
export interface ActiveInboundTurn {
  recordKey: string
  agent: AgentHandle | null
  turnEnded: boolean
  superseded: boolean
  cancelSent: boolean
  /** Flag the supersession, and cancel the running turn at most once. */
  interrupt(): void
}

/** One IM conversation's dispatch slot: at most one turn runs at a time. */
export interface ConversationQueue {
  busy: boolean
  /** Messages waiting their turn, oldest first (a fresh message goes to the head). */
  pending: InboundMessage[]
  active: ActiveInboundTurn | null
}

/** What one of this process's Runs needs tracking: its promise. */
export type InFlightRuns = Map<string, Promise<unknown>>

/** A timer handle as this plugin's runtime hands it back. */
export type TimerHandle = ReturnType<typeof setInterval>

/** What one IM bot is running as: its stored record and the adapter serving it. */
export interface RunningBot {
  bot: BotBinding
  adapter: ImAdapter | undefined
}

/**
 * The mutable state shared by every module of one service instance: the maps
 * and sets the modules cooperate through, plus the timer and listener handles
 * `stop()` owns.
 */
export interface ServiceState {
  /** botId -> the bot and the adapter serving it. */
  imByBot: Map<string, RunningBot>
  /** runId -> the promise of the Run this process is executing. */
  inFlight: InFlightRuns
  /** Timer-driven rounds running right now; `stop()` drains them. */
  backgroundTasks: Set<Promise<unknown>>
  /**
   * Waiters for the idle window (a plugin reload waits for them). Each entry
   * only signals: the waiter resolves its own promise, so the set carries the
   * waiters themselves and not a signature one of them would not match.
   */
  idleWaiters: Set<() => void>
  /** forge/host/repository/tokenRef -> the authenticated login. */
  selfLogins: Map<string, string | null>
  /** conversation key -> its dispatch slot. */
  conversationQueues: Map<string, ConversationQueue>
  /**
   * The timer and listener handles `start()` arms and `stop()` releases. They
   * live here rather than in one module's closure because two modules touch
   * them: the lifecycle arms every timer, and the release tick re-arms its own.
   */
  retryTimer: TimerHandle | null
  readinessTimer: TimerHandle | null
  releaseTimer: TimerHandle | null
  pollTimer: TimerHandle | null
  reclaimTimer: TimerHandle | null
  offDisposed: (() => void) | null
  offVolatile: (() => void) | null
  offUnattendedQuestions: (() => void) | null
}

/** The one mutable flag pair `stop()` and `start()` publish to every module. */
export interface ServiceFlags {
  stopping: boolean
  started: boolean
}

/** The shared mutable state of one service instance. */
export function createServiceState(): ServiceState {
  return {
    imByBot: new Map(),
    inFlight: new Map(),
    backgroundTasks: new Set(),
    idleWaiters: new Set(),
    selfLogins: new Map(),
    conversationQueues: new Map(),
    retryTimer: null,
    readinessTimer: null,
    releaseTimer: null,
    pollTimer: null,
    reclaimTimer: null,
    offDisposed: null,
    offVolatile: null,
    offUnattendedQuestions: null,
  }
}

/** The flag pair one service instance publishes to its modules. */
export function createServiceFlags(): ServiceFlags {
  return { stopping: false, started: false }
}
