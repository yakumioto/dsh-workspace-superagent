// @ts-nocheck
// Pairing-code authorization: an unauthorized IM message gets a short-lived,
// single-use code; an operator enters it on the configuration page to grant
// the sender (direct message) or the conversation (group).
import { randomInt } from 'node:crypto'

export const AUTH_CODE_TTL_MS = 10 * 60 * 1000
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

/** Six unambiguous characters (no 0/O/1/I) for reading over chat. */
export function generateAuthCode(length = 6, random = (max) => randomInt(max)) {
  let out = ''
  for (let i = 0; i < length; i += 1) out += CODE_ALPHABET[random(CODE_ALPHABET.length)]
  return out
}

export function normalizeAuthCode(value) {
  return String(value ?? '').trim().toUpperCase()
}

export function isCodeExpired(code, now = Date.now()) {
  return Date.parse(code.expiresAt) <= now
}

/** An unexpired, unused code already minted for the same target. */
export function reusableCode(codes, target, now = Date.now()) {
  return (codes ?? []).find(c =>
    c.type === target.type &&
    c.targetId === target.targetId &&
    !c.usedAt &&
    !isCodeExpired(c, now)) ?? null
}

export function authPromptText(code, minutes = Math.round(AUTH_CODE_TTL_MS / 60000)) {
  return `你还没有权限，请在 DSH「工作区 SuperAgent」配置页输入授权码 ${code}，${minutes} 分钟内有效。`
}
