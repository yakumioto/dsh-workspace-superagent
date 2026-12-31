// The shared state one service instance hands to every module it assembles.
//
// `createService` builds exactly one `ServiceState` and one `ServiceFlags` per
// call and passes them to every module factory. Nothing here is module state:
// the object is created per service, so two services in one process never see
// each other's Runs, conversations or timers (issue #217).
/** One IM conversation's dispatch slot. */
export interface ConversationQueue {
  busy: boolean
  pending: unknown[]
  active: unknown | null
}

/** What one of this process's Runs needs tracking: its promise. */
export type InFlightRuns = Map<string, Promise<unknown>>

/** A timer handle as this plugin's runtime hands it back. */
export type TimerHandle = ReturnType<typeof setInterval>

/** What one IM bot is running as. */
export interface RunningBot {
  bot: unknown
  adapter: unknown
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
  /** Waiters for the idle window (a plugin reload waits for them). */
  idleWaiters: Set<() => void>
  /** forge/host/repository/tokenRef -> the authenticated login. */
  selfLogins: Map<string, string | null>
  /** conversation key -> its dispatch slot. */
  conversationQueues: Map<string, ConversationQueue>
  /** Timer and listener handles the lifecycle owns. */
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
