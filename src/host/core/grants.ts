// @ts-nocheck
// Grants: the pairing codes an operator hands out and the durable authorization grants
// they become, plus revoking a grant.
import { AUTH_CODE_TTL_MS, generateAuthCode, normalizeAuthCode, reusableCode } from '../im/auth.ts'
import { shortHash } from '../util/ids.ts'

/** What the assembly root hands this module. */
export interface GrantsDeps {
  repo: any
}

export function createGrants({ repo }: GrantsDeps) {
  async function purgeAuthorization(workspaceId) {
    for (const grant of repo.grantsOfWorkspace(workspaceId)) await repo.grants.delete(grant.grantId)
    for (const code of repo.authCodesOfWorkspace(workspaceId)) await repo.authCodes.delete(code.code)
  }

  // ---- IM inbound -> temporary Session ----------------------------------
  async function issueAuthCode(workspaceId, target, now = Date.now()) {
    for (const old of repo.authCodesOfWorkspace(workspaceId)) {
      if (Date.parse(old.expiresAt) <= now) await repo.authCodes.delete(old.code)
    }
    const reused = reusableCode(repo.authCodesOfWorkspace(workspaceId), target, now)
    if (reused) return reused
    let code = generateAuthCode()
    while (repo.authCodes.get(code)) code = generateAuthCode()
    const record = {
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
  async function authorizeCode(input, { now = Date.now(), workspaceId } = {}) {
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
    const grant = existing ?? {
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
  async function revokeGrant(grantId) {
    if (typeof grantId !== 'string' || grantId.trim() === '') return false
    return await repo.grants.delete(grantId.trim())
  }

  /** Grants of one workspace (or all), newest first is not required; stable order. */
  function grantsOf(workspaceId) {
    return workspaceId === undefined ? repo.allGrants() : repo.grantsOfWorkspace(workspaceId)
  }

  return { authorizeCode, grantsOf, issueAuthCode, purgeAuthorization, revokeGrant }
}
