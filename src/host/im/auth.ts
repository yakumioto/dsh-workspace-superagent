// Pairing-code authorization: an unauthorized IM message gets a short-lived,
// single-use code; an operator enters it on the configuration page to grant
// the sender (direct message) or the conversation (group).
import { randomInt } from 'node:crypto'
import type { AuthCode } from '../core/records.ts'
import type { AuthorizationTarget } from './types.ts'

export const AUTH_CODE_TTL_MS = 10 * 60 * 1000
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

/** Six unambiguous characters (no 0/O/1/I) for reading over chat. */
export function generateAuthCode(length = 6, random: (max: number) => number = max => randomInt(max)): string {
  let out = ''
  for (let i = 0; i < length; i += 1) out += CODE_ALPHABET[random(CODE_ALPHABET.length)]
  return out
}

/** What an operator typed, in the casing and shape the stored code uses. */
export function normalizeAuthCode(value: unknown): string {
  return String(value ?? '').trim().toUpperCase()
}

/** Whether a stored code is past its expiry. */
export function isCodeExpired(code: AuthCode, now = Date.now()): boolean {
  return Date.parse(code.expiresAt) <= now
}

/** An unexpired, unused code already minted for the same target. */
export function reusableCode(
  codes: readonly AuthCode[] | undefined,
  target: Pick<AuthorizationTarget, 'type' | 'targetId'>,
  now = Date.now(),
): AuthCode | null {
  return (codes ?? []).find(c =>
    c.type === target.type &&
    c.targetId === target.targetId &&
    !c.usedAt &&
    !isCodeExpired(c, now)) ?? null
}

/** The reply an unauthorized sender gets, carrying the code to enter. */
export function authPromptText(code: string, minutes = Math.round(AUTH_CODE_TTL_MS / 60000)): string {
  return `你还没有权限，请在 DSH「工作区 SuperAgent」配置页输入授权码 ${code}，${minutes} 分钟内有效。`
}
