// The stored-record vocabulary the host's domain modules speak.
//
// Every alias below is derived from the single zod schema in
// `../store/domain.ts`, so a record has exactly one definition: changing a
// field is a schema change and these types follow it. Deriving instead of
// restating keeps a module's types from drifting away from what the storage
// domain actually persists.
//
// This module is types only: it imports nothing at runtime, so a module that
// needs a shape without needing the schema's code can still import it here.

import type { z } from 'zod'
import type { superagentDomain } from '../store/domain.ts'

type Tables = typeof superagentDomain.tables

export type Binding = z.infer<Tables['bindings']['valueSchema']>
export type BotBinding = z.infer<Tables['bots']['valueSchema']>
export type Grant = z.infer<Tables['grants']['valueSchema']>
export type AuthCode = z.infer<Tables['auth_codes']['valueSchema']>
export type Ticket = z.infer<Tables['tickets']['valueSchema']>
export type Run = z.infer<Tables['runs']['valueSchema']>
export type WorkEvent = z.infer<Tables['events']['valueSchema']>
export type Worktree = z.infer<Tables['worktrees']['valueSchema']>
export type OutboxItem = z.infer<Tables['outbox']['valueSchema']>
export type CallIntent = z.infer<Tables['calls']['valueSchema']>
export type InboundMessage = z.infer<Tables['inbound']['valueSchema']>
export type ImConversation = z.infer<Tables['im_conversations']['valueSchema']>
export type ManagedSession = z.infer<Tables['managed_sessions']['valueSchema']>
export type PollState = z.infer<Tables['poll_state']['valueSchema']>
export type PollSnapshot = z.infer<Tables['poll_snapshots']['valueSchema']>
export type ReleaseTask = z.infer<Tables['release_tasks']['valueSchema']>
export type Task = z.infer<Tables['tasks']['valueSchema']>
export type Epic = z.infer<Tables['epics']['valueSchema']>

/** One sub Issue of an Epic plan, as stored on the Epic record. */
export type EpicSub = Epic['subs'][number]
/** A workspace's policy half of its binding. */
export type Policy = Binding['policy']
/** The forge coordinates of a workspace binding. */
export type Project = Binding['project']
/** The report a Worker publishes when its Run ends. */
export type RunReport = NonNullable<Run['report']>
/** An Issue source on a Ticket. */
export type TicketSource = NonNullable<Ticket['source']>
/** The verdict a review Run records on an Epic sub Issue. */
export type EpicSubReview = NonNullable<EpicSub['review']>

/**
 * The `receipt` a CallIntent records once the platform confirmed a write. The
 * storage schema keeps it opaque (`z.unknown()`), because its fields depend on
 * the tool that wrote it; this is the union of the fields this plugin's own
 * tools record, so a module that reads the ledger compares them by name.
 * Everything is optional: a receipt only carries what its tool reported.
 */
export interface CallReceipt {
  /** The PR a `superagent_create_pr` created. */
  prNumber?: string | number
  /** The Issue a `superagent_create_issue` created. */
  issueNumber?: string | number
  /** The comment a write posted, which is also its echo-suppression key. */
  commentId?: string | number
  url?: string
  /** A `superagent_update_issue` that steered the edit into the active Run. */
  steered?: boolean
  /** A `superagent_update_issue` that was recorded as the requesting event. */
  handled?: boolean
}

/**
 * The `expectedExternal` a tool recorded before calling the platform: what the
 * write should look like on the other side. Like `CallReceipt` it is opaque in
 * the schema and named here by the readers that compare it.
 */
export interface LedgerExpectation {
  branch?: string
  base?: string
  headSha?: string
  number?: string | number
  prNumber?: string | number
  repository?: string
  title?: string
  body?: string
  labels?: string[]
}

/**
 * A CallIntent as this plugin's own readers see it: the same stored record with
 * `receipt`/`expectedExternal` named instead of opaque. The plugin is the only
 * writer of both fields, so the reader-side shape is the one its tools record;
 * writes keep using `CallIntent` and let the schema hold the value.
 */
export type LedgerCall = Omit<CallIntent, 'receipt' | 'expectedExternal'> & {
  receipt?: CallReceipt
  expectedExternal?: LedgerExpectation
}

/**
 * The CallIntent ledger as its readers use it: reads answer the named
 * `LedgerCall`, a write still takes the stored `CallIntent`. The store's `calls`
 * table has exactly these three members, and the modules that read the ledger
 * (`router`, `processed`, `recovery`, the runner scope) all declare this one
 * shape instead of repeating it.
 */
export interface LedgerTable {
  get(callId: string): LedgerCall | undefined
  entries(): Iterable<[string, LedgerCall]>
  put(callId: string, value: CallIntent): Promise<void>
}
