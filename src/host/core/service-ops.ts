// The service's own small operations: the verbs that belong to no single module
// because they are about the assembly itself rather than about one concern.
//
// Everything here is a thin read over the collaborators the root already built
// (`repo`, `host`, `sessions`, `state`) plus the two scheduling helpers the Epic
// orchestrator is given. The root stays the only place that decides *which*
// collaborators exist; this module only answers questions about them, which is
// what keeps the root small enough to read as an assembly.
import { ISSUE_UPDATE_SOURCE_KIND } from './session-host.ts'
import { buildIssueUpdateMessage } from './worker-prompt.ts'
import { redact } from '../util/redact.ts'
import { newId } from '../util/ids.ts'
import { resolveTokenValue } from '../util/token-ref.ts'
import { errorText } from './session-host.ts'
import type { HostContext } from './ports.ts'
import type { Repo } from '../store/repo.ts'
import type { SessionHost } from './session-host.ts'
import type { SessionRegistry, PluginSessionEntry } from './session-registry.ts'
import type { ServiceState } from './service-state.ts'
import type { Binding, Run, Ticket } from './records.ts'
import type { RouterEvent } from './router.ts'
import type { ForgePort } from '../forge/index.ts'
import type { EpicRecord, EpicSubRecord, EpicTurn } from './epic.ts'
import type { ScheduledRun } from './epic-service.ts'
import type { ImCredentials } from '../im/types.ts'
import type { AssemblyApi } from './assembly.ts'
import type { CredentialStore } from '../util/token-ref.ts'

/** A Run the Epic schedulers hand back: the Epic only records its id. */
export type { ScheduledRun }

/** A bot as the plugin's own configuration stored it, newer and legacy fields. */
export interface StoredBotCredentials {
  clientId?: unknown
  clientIdRef?: unknown
  clientSecret?: unknown
  clientSecretRef?: unknown
}

/** What the assembly root hands this module. */
export interface ServiceOpsDeps {
  /**
   * The host Context, read for the credential service only. `get` answers
   * `unknown`, so the one read this module makes is narrowed to the shape
   * `resolveTokenValue` declares.
   */
  ctx: HostContext
  log: (message: string) => void
  repo: Repo
  host: SessionHost
  sessions: SessionRegistry
  state: ServiceState
  forgeFor: (binding: Binding | undefined) => ForgePort
  api: Pick<AssemblyApi, 'firstText' | 'pump'>
}

/** The service's own operations, as the root and the modules see them. */
export interface ServiceOps {
  steerIssueUpdate(args: { ticket: Ticket, event: RouterEvent, activeRun: Run }): Promise<boolean>
  resolveCredentialRef(ref: string | undefined): Promise<string | undefined>
  selfLoginFor(binding: Binding): Promise<string | null>
  bindingOfWorkspace(workspaceId: string): Binding | undefined
  workspaceOfSession(sessionId: string): PluginSessionEntry | null
  scheduleEpicRun(args: { epic: EpicRecord, turn: EpicTurn }): Promise<ScheduledRun | null>
  scheduleSubRun(args: { epic: EpicRecord, sub: EpicSubRecord }): Promise<ScheduledRun | null>
  loadCredentials(bot: StoredBotCredentials): Promise<ImCredentials>
}

/** The host's credential service, as token resolution reads it. */
function credentialStoreOf(ctx: HostContext): CredentialStore | undefined {
  const service = ctx.get?.('credentials')
  return typeof service === 'object' && service !== null && !Array.isArray(service)
    && typeof (service as { resolve?: unknown }).resolve === 'function'
    ? service as CredentialStore
    : undefined
}

export function createServiceOps({
  ctx, log, repo, host, sessions, state, forgeFor, api,
}: ServiceOpsDeps): ServiceOps {
  /**
   * Steer an Issue change into the Run that is already working on it. Only a
   * Session owned by this process can be steered; a Run whose Session lives in
   * another host process returns false so the caller keeps the event pending.
   * The message carries `source.kind = 'user'` so the DSH GUI shows it as a
   * steering message instead of a folded context injection; the Run, Ticket
   * and event identity ride along as extra source fields.
   */
  async function steerIssueUpdate({ ticket, event, activeRun }: { ticket: Ticket, event: RouterEvent, activeRun: Run }): Promise<boolean> {
    const entry = activeRun.sessionId ? sessions.get(activeRun.sessionId) : null
    if (!entry?.agent) return false
    const binding = repo.bindingOf(ticket.workspaceId)
    if (!binding) return false
    await host.steer(
      entry.agent,
      buildIssueUpdateMessage({ ticket, event, repository: binding.project.repository }),
      { kind: ISSUE_UPDATE_SOURCE_KIND, fields: { runId: activeRun.runId, ticketId: ticket.ticketId, eventKind: event.kind } },
    )
    log(`steered ${event.kind} on ${ticket.ticketId} into ${activeRun.runId}`)
    return true
  }

  async function resolveCredentialRef(ref: string | undefined): Promise<string | undefined> {
    return await resolveTokenValue(ref, {
      credentials: credentialStoreOf(ctx),
      env: process.env,
      log,
    })
  }

  /** The authenticated platform login, used to filter our own comment echoes. */
  async function selfLoginFor(binding: Binding): Promise<string | null> {
    const project = binding.project ?? {}
    const key = `${project.forge}:${project.host}:${project.repository}:${project.tokenRef ?? ''}`
    if (state.selfLogins.has(key)) return state.selfLogins.get(key) ?? null
    let login: string | null = null
    try { login = await forgeFor(binding).whoami?.() ?? null } catch (error) {
      log(`whoami failed for ${project.repository}: ${redact(errorText(error))}`)
    }
    state.selfLogins.set(key, login)
    return login
  }

  function bindingOfWorkspace(workspaceId: string): Binding | undefined {
    return repo.bindingOf(workspaceId)
  }

  function workspaceOfSession(sessionId: string): PluginSessionEntry | null {
    return sessions.get(sessionId)
  }

  /**
   * Epic scheduling (ADR 0036 §7). Both helpers only create a queued Run and
   * let the existing pump start it, so concurrency, the Ticket lock and the
   * branch lock apply unchanged.
   */
  async function scheduleEpicRun({ epic, turn }: { epic: EpicRecord, turn: EpicTurn }): Promise<ScheduledRun | null> {
    const binding = repo.bindingOf(epic.workspaceId)
    if (!binding) return null
    const ticket = repo.tickets.get(epic.ticketId)
    if (!ticket) return null
    const run: Run = {
      runId: newId('run'),
      workspaceId: epic.workspaceId, ticketId: epic.ticketId,
      triggerEventIds: [], sessionId: '',
      branch: epic.branch, purpose: 'epic',
      status: 'queued', startedAt: new Date().toISOString(),
    }
    await repo.runs.put(run.runId, run)
    log(`epic ${epic.epicId}: scheduled ${turn} turn ${run.runId}`)
    api.pump(epic.workspaceId)
    return { runId: run.runId }
  }

  async function scheduleSubRun({ epic, sub }: { epic: EpicRecord, sub: EpicSubRecord }): Promise<ScheduledRun | null> {
    const binding = repo.bindingOf(epic.workspaceId)
    if (!binding) return null
    const ticket = repo.tickets.get(sub.ticketId ?? '')
    if (!ticket) return null
    const run: Run = {
      runId: newId('run'),
      workspaceId: epic.workspaceId, ticketId: sub.ticketId ?? '',
      triggerEventIds: [], sessionId: '',
      branch: ticket.branch ?? `agent/issue-${ticket.number}`,
      purpose: 'work',
      status: 'queued', startedAt: new Date().toISOString(),
    }
    await repo.runs.put(run.runId, run)
    log(`epic ${epic.epicId}: scheduled sub ${sub.key} as ${run.runId}`)
    api.pump(epic.workspaceId)
    return { runId: run.runId }
  }

  /** Load one Bot's credentials: the values are stored, never resolved. */
  async function loadCredentials(bot: StoredBotCredentials): Promise<ImCredentials> {
    // Bot credentials are stored directly in the config; legacy clientIdRef/
    // clientSecretRef values are read as the actual values too. They are never
    // resolved through ctx.credentials or the environment.
    return {
      clientId: api.firstText(bot.clientId, bot.clientIdRef) || undefined,
      clientSecret: api.firstText(bot.clientSecret, bot.clientSecretRef) || undefined,
    }
  }

  return {
    steerIssueUpdate, resolveCredentialRef, selfLoginFor, bindingOfWorkspace, workspaceOfSession,
    scheduleEpicRun, scheduleSubRun, loadCredentials,
  }
}
