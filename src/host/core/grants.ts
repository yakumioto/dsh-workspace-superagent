// Grants: the pairing codes an operator hands out and the durable authorization grants
// they become, plus revoking a grant.
import { AUTH_CODE_TTL_MS, generateAuthCode, normalizeAuthCode, reusableCode } from '../im/auth.ts'
import { shortHash } from '../util/ids.ts'
import type { AuthorizationTarget } from '../im/types.ts'
import type { AuthCode, Grant } from './records.ts'

/** What the assembly root hands this module. */
export interface GrantsDeps {
  repo: GrantStore
}

/**
 * The storage this module touches: the durable grants and the pairing codes.
 * Declared as the two tables plus the two lookups, so a unit test can hand in
 * only what these verbs read instead of the whole store.
 */
export interface GrantStore {
  grants: {
    put(key: string, value: Grant): Promise<void>
    delete(key: string): Promise<boolean>
  }
  authCodes: {
    put(key: string, value: AuthCode): Promise<void>
    delete(key: string): Promise<boolean>
    get(key: string): AuthCode | undefined
  }
  bindingOf(workspaceId: string): { workspaceId: string } | undefined
  grantsOfWorkspace(workspaceId: string): Grant[]
  allGrants(): Grant[]
  authCodesOfWorkspace(workspaceId: string): AuthCode[]
}

/** What `authorizeCode` decided, as the admin page and the commands read it. */
export type AuthorizeCodeResult =
  | { ok: true, grant: Grant }
  | { ok: false, reason: 'invalid' | 'unknown' | 'used' | 'expired' | 'workspace-mismatch', workspaceId?: string }

/** The grant verbs the service exposes to the admin path and the IM commands. */
export interface Grants {
  purgeAuthorization(workspaceId: string): Promise<void>
  issueAuthCode(
    workspaceId: string,
    target: AuthorizationTarget & { platform?: string },
    now?: number,
  ): Promise<AuthCode>
  authorizeCode(input: unknown, options?: { now?: number, workspaceId?: string }): Promise<AuthorizeCodeResult>
  revokeGrant(grantId: unknown): Promise<boolean>
  grantsOf(workspaceId?: string): Grant[]
}

export function createGrants({ repo }: GrantsDeps): Grants {
  async function purgeAuthorization(workspaceId: string): Promise<void> {
    for (const grant of repo.grantsOfWorkspace(workspaceId)) await repo.grants.delete(grant.grantId)
    for (const code of repo.authCodesOfWorkspace(workspaceId)) await repo.authCodes.delete(code.code)
  }

  // ---- IM inbound -> temporary Session ----------------------------------
  async function issueAuthCode(
    workspaceId: string,
    target: AuthorizationTarget & { platform?: string },
    now = Date.now(),
  ): Promise<AuthCode> {
    for (const old of repo.authCodesOfWorkspace(workspaceId)) {
      if (Date.parse(old.expiresAt) <= now) await repo.authCodes.delete(old.code)
    }
    const reused = reusableCode(repo.authCodesOfWorkspace(workspaceId), target, now)
    if (reused) return reused
    let code = generateAuthCode()
    while (repo.authCodes.get(code)) code = generateAuthCode()
    const record: AuthCode = {
      code,
      workspaceId,
      type: target.type,
      targetId: target.targetId,
      ...(target.label ? { label: target.label } : {}),
      ...(target.platform ? { platform: target.platform } : {}),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + AUTH_CODE_TTL_MS).toISOString(),
    }
    await repo.authCodes.put(code, record)
    return record
  }

  /** Add a grant for the target a pairing code was issued to (single use). */
  async function authorizeCode(
    input: unknown,
    { now = Date.now(), workspaceId }: { now?: number, workspaceId?: string } = {},
  ): Promise<AuthorizeCodeResult> {
    const code = normalizeAuthCode(input)
    if (code === '') return { ok: false, reason: 'invalid' }
    const record = repo.authCodes.get(code)
    if (!record) return { ok: false, reason: 'unknown' }
    if (record.usedAt) return { ok: false, reason: 'used' }
    if (Date.parse(record.expiresAt) <= now) return { ok: false, reason: 'expired' }
    if (workspaceId !== undefined && record.workspaceId !== workspaceId) {
      return { ok: false, reason: 'workspace-mismatch', workspaceId: record.workspaceId }
    }
    if (!repo.bindingOf(record.workspaceId)) return { ok: false, reason: 'unknown' }
    const existing = repo.grantsOfWorkspace(record.workspaceId)
      .find(g => g.type === record.type && g.targetId === record.targetId)
    const grant: Grant = existing ?? {
      grantId: `grant:${shortHash(`${record.workspaceId}|${record.type}|${record.targetId}`)}`,
      workspaceId: record.workspaceId,
      type: record.type,
      targetId: record.targetId,
      ...(record.label ? { label: record.label } : {}),
      ...(record.platform ? { platform: record.platform } : {}),
      createdAt: new Date(now).toISOString(),
    }
    if (!existing) await repo.grants.put(grant.grantId, grant)
    await repo.authCodes.put(code, { ...record, usedAt: new Date(now).toISOString() })
    return { ok: true, grant }
  }

  /** Remove one grant: that user or group is no longer authorized. */
  async function revokeGrant(grantId: unknown): Promise<boolean> {
    if (typeof grantId !== 'string' || grantId.trim() === '') return false
    return await repo.grants.delete(grantId.trim())
  }

  /** Grants of one workspace (or all), newest first is not required; stable order. */
  function grantsOf(workspaceId?: string): Grant[] {
    return workspaceId === undefined ? repo.allGrants() : repo.grantsOfWorkspace(workspaceId)
  }

  return { authorizeCode, grantsOf, issueAuthCode, purgeAuthorization, revokeGrant }
}
