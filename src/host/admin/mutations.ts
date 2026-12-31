// The operator's write actions: save, ticket actions and authorization grants.
//
// Every endpoint here changes state, and each one validates its payload before
// touching the service, so a malformed request is refused with a specific code
// instead of reaching the domain. `save` is the only one that persists
// configuration: it goes through the Host's config editor, so the normal Loader
// validation and plugin restart apply and a rejected configuration leaves the
// profile file untouched.
import { classifyConfigChange } from '../core/runtime-config.ts'
import { AdminError, errorMessage, fail, isObject } from './errors.ts'
import type { AdminResult } from './errors.ts'
import { normalizeDraft } from './normalize.ts'
import { revisionOf } from './revision.ts'
import type { AdminAuthorizeRefusal, AdminOptions, AdminServicePort } from './ports.ts'

/** The value `save` reports once the config editor committed the draft. */
export interface SaveValue {
  saved: true
  applied: 'runtime' | 'reload'
}

/** What a ticket action reports once it admitted a Run. */
export interface TicketActionValue {
  /**
   * The ticket the action acted on. The router's admission carries it for
   * every action that admits, but its contract marks it optional, so the
   * surface forwards whatever it answered instead of asserting a value.
   */
  ticketId: string | undefined
  runId?: string
}

/** What `requeue` reports. */
export type RequeueValue = TicketActionValue & { requeued: true }

/** What `review` reports. */
export type ReviewValue = TicketActionValue & { reviewed: true }

/** What `approve` reports. */
export type ApproveValue = TicketActionValue & { approved: true }

/** What `reject` reports; a refusal starts no Run, so it carries no run id. */
export interface RejectValue {
  rejected: true
  ticketId: string | undefined
}

/** What `authorize` reports. */
export interface AuthorizeValue {
  grant: unknown
}

/** What `revokeGrant` reports. */
export interface RevokeGrantValue {
  removed: true
}

/** The message a pairing code's refusal is explained with, by reason. */
const AUTHORIZE_MESSAGES: Record<AdminAuthorizeRefusal, string> = {
  invalid: 'The authorization code is invalid.',
  unknown: 'The authorization code is unknown.',
  used: 'The authorization code has already been used.',
  expired: 'The authorization code has expired. Send the bot another message to get a new code.',
  'workspace-mismatch': 'The authorization code belongs to another workspace.',
}

/** The message a missing service reports. */
const NOT_RUNNING = 'The SuperAgent service is not running.'

/** The collaborators and state the write actions need. */
export interface MutationDeps {
  /** The whole option bag, for `saveConfig`. */
  options: AdminOptions
  /** Whether configuration can be saved here. */
  isWritable: () => boolean
  /** The current service, or undefined before it starts. */
  serviceOf: () => AdminServicePort | undefined
  /** Whether a configured directory exists on this host. */
  directoryExists: (path: string) => boolean
}

/** The write half of the operator operations. */
export interface Mutations {
  save(payload: unknown): Promise<AdminResult<SaveValue>>
  requeue(payload: unknown): Promise<AdminResult<RequeueValue>>
  review(payload: unknown): Promise<AdminResult<ReviewValue>>
  approve(payload: unknown): Promise<AdminResult<ApproveValue>>
  reject(payload: unknown): Promise<AdminResult<RejectValue>>
  authorize(payload: unknown): Promise<AdminResult<AuthorizeValue>>
  revokeGrant(payload: unknown): Promise<AdminResult<RevokeGrantValue>>
}

/** The service member a ticket action calls. */
type TicketActionName = 'requeueTicket' | 'reviewTicket' | 'approveTicket' | 'rejectTicket'

/** What one ticket action's admission reports: the ticket it acted on. */
interface Admitted {
  ticketId: string | undefined
  runId?: string
}

/** The failure code and sentence one ticket action reports a refusal with. */
interface TicketActionSpec {
  member: TicketActionName
  /** The code a refusal is reported with when the ticket exists but cannot start. */
  refused: string
  /** The sentence a refusal is prefixed with. */
  cannot: string
}

/** The refusal code and sentence of each ticket action. */
const TICKET_ACTIONS = {
  requeue: { member: 'requeueTicket', refused: 'superagent/requeue-refused', cannot: 'Cannot requeue this ticket' },
  review: { member: 'reviewTicket', refused: 'superagent/review-refused', cannot: 'Cannot start a review for this ticket' },
  approve: { member: 'approveTicket', refused: 'superagent/approve-refused', cannot: 'Cannot approve this ticket' },
  reject: { member: 'rejectTicket', refused: 'superagent/reject-refused', cannot: 'Cannot reject this ticket' },
} satisfies Record<string, TicketActionSpec>

/** A payload's string field, trimmed; an absent one is the empty string. */
function trimmedField(payload: Record<string, unknown>, name: string): string {
  const value = payload[name]
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Run one ticket action: validate the payload, probe the service for its member
 * and map the admission onto a result.
 *
 * The four actions differ only in the member they call, the sentence a refusal
 * reads with and the flag they report, so they share this one path; the
 * `ticketId` is forwarded exactly as the request carried it, because it is the
 * storage key and a caller may pass one that is already canonical.
 */
async function ticketAction(
  serviceOf: () => AdminServicePort | undefined,
  spec: TicketActionSpec,
  payload: unknown,
): Promise<AdminResult<Admitted>> {
  if (!isObject(payload) || typeof payload.ticketId !== 'string' || payload.ticketId === '') {
    return fail('superagent/invalid-request', 'The request is missing its ticketId.')
  }
  const service = serviceOf()
  const member = service?.[spec.member]
  if (typeof member !== 'function') return fail('superagent/not-ready', NOT_RUNNING)
  const result = await member.call(service, payload.ticketId)
  if (!result?.admit) {
    const code = result?.reason === 'ticket-missing' ? 'superagent/ticket-missing' : spec.refused
    return fail(code, `${spec.cannot}: ${String(result?.reason ?? 'unknown')}`, { reason: result?.reason })
  }
  return { ok: true, value: { ticketId: result.ticketId, runId: result.runId } }
}

/** Build the write operations of the operator RPC. */
export function createMutations(deps: MutationDeps): Mutations {
  const { options, isWritable, serviceOf, directoryExists } = deps

  async function save(payload: unknown): Promise<AdminResult<SaveValue>> {
    if (!isWritable()) return fail('superagent/not-writable', 'Configuration cannot be saved in this profile.')
    if (!isObject(payload)) return fail('superagent/invalid-request', 'The request must be a JSON object.')
    const { revision, config: draft } = payload
    if (typeof revision !== 'string' || revision === '') {
      return fail('superagent/invalid-request', 'The request is missing its configuration revision.')
    }
    if (!isObject(draft)) return fail('superagent/invalid-request', 'The request is missing the configuration.')
    const saveConfig = options.saveConfig
    if (typeof saveConfig !== 'function') {
      return fail('superagent/not-writable', 'Configuration cannot be saved in this profile.')
    }
    try {
      // What the save wrote, and what the Loader will do with it: a change
      // confined to volatile fields is committed in place, anything else
      // reloads the plugin.
      let applied: 'runtime' | 'reload' | undefined
      await saveConfig((current) => {
        if (revisionOf(current) !== revision) {
          throw new AdminError('superagent/config-conflict', 'The configuration changed in another place. Reload the page and apply this edit again.')
        }
        const next = normalizeDraft(draft, current, { directoryExists })
        applied = classifyConfigChange(current, next)
        return next
      })
      return { ok: true, value: { saved: true, applied: applied ?? 'reload' } }
    } catch (error) {
      if (error instanceof AdminError) return fail(error.code, error.message, error.details)
      return fail('superagent/save-failed', errorMessage(error))
    }
  }

  async function requeue(payload: unknown): Promise<AdminResult<RequeueValue>> {
    const result = await ticketAction(serviceOf, TICKET_ACTIONS.requeue, payload)
    if (!result.ok) return result
    return { ok: true, value: { requeued: true, ticketId: result.value.ticketId, runId: result.value.runId } }
  }

  async function review(payload: unknown): Promise<AdminResult<ReviewValue>> {
    const result = await ticketAction(serviceOf, TICKET_ACTIONS.review, payload)
    if (!result.ok) return result
    return { ok: true, value: { reviewed: true, ticketId: result.value.ticketId, runId: result.value.runId } }
  }

  async function approve(payload: unknown): Promise<AdminResult<ApproveValue>> {
    const result = await ticketAction(serviceOf, TICKET_ACTIONS.approve, payload)
    if (!result.ok) return result
    return { ok: true, value: { approved: true, ticketId: result.value.ticketId, runId: result.value.runId } }
  }

  async function reject(payload: unknown): Promise<AdminResult<RejectValue>> {
    const result = await ticketAction(serviceOf, TICKET_ACTIONS.reject, payload)
    if (!result.ok) return result
    return { ok: true, value: { rejected: true, ticketId: result.value.ticketId } }
  }

  /** Add a grant from a pairing code shown in chat (owner-only admin RPC). */
  async function authorize(payload: unknown): Promise<AdminResult<AuthorizeValue>> {
    if (!isObject(payload)) return fail('superagent/invalid-request', 'The request must be a JSON object.')
    const code = trimmedField(payload, 'code')
    if (code === '') return fail('superagent/invalid-request', 'The request is missing the authorization code.')
    const workspaceId = trimmedField(payload, 'workspaceId')
    if (payload.workspaceId !== undefined && workspaceId === '') {
      return fail('superagent/invalid-request', 'The request is missing its workspaceId.')
    }
    const service = serviceOf()
    if (typeof service?.authorizeCode !== 'function') return fail('superagent/not-ready', NOT_RUNNING)
    const result = await service.authorizeCode(code, workspaceId === '' ? undefined : { workspaceId })
    if (!result.ok) {
      return fail(`superagent/code-${result.reason}`, AUTHORIZE_MESSAGES[result.reason] ?? 'The authorization code was rejected.')
    }
    return { ok: true, value: { grant: result.grant } }
  }

  /** Remove one grant by id. */
  async function revokeGrant(payload: unknown): Promise<AdminResult<RevokeGrantValue>> {
    if (!isObject(payload)) return fail('superagent/invalid-request', 'The request must be a JSON object.')
    const grantId = trimmedField(payload, 'grantId')
    if (grantId === '') return fail('superagent/invalid-request', 'The request is missing its grantId.')
    const workspaceId = trimmedField(payload, 'workspaceId')
    if (payload.workspaceId !== undefined && workspaceId === '') {
      return fail('superagent/invalid-request', 'The request is missing its workspaceId.')
    }
    const service = serviceOf()
    if (typeof service?.revokeGrant !== 'function') return fail('superagent/not-ready', NOT_RUNNING)
    if (workspaceId !== '') {
      const inWorkspace = typeof service.grantsOf === 'function'
        && service.grantsOf(workspaceId).some(grant => grant.grantId === grantId)
      if (!inWorkspace) return fail('superagent/unknown-grant', 'No such grant.')
    }
    const removed = await service.revokeGrant(grantId)
    if (!removed) return fail('superagent/unknown-grant', 'No such grant.')
    return { ok: true, value: { removed: true } }
  }

  return { save, requeue, review, approve, reject, authorize, revokeGrant }
}
