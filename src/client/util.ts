// @ts-nocheck
/**
 * Small shared helpers for the browser half: element ids, comma-separated list fields, error text and the field-level duration/host checks that wrap the shared validators.
 */

import { parseDuration } from '../shared/duration.ts'
import { normalizeHost } from '../shared/host.ts'

export function makeId(prefix, ...parts) {
  return [prefix, ...parts].map(part => String(part).replace(/[^A-Za-z0-9_-]/g, '-')).join('-')
}

export const listText = (value) => (Array.isArray(value) ? value.join(', ') : '')
export const parseList = (text) => String(text ?? '').split(',').map(item => item.trim()).filter(item => item !== '')

export function durationError(text, min, t) {
  const ms = parseDuration(text)
  if (ms === null) return t('duration.invalid')
  if (ms < min) return t('duration.tooSmall', { min })
  return undefined
}

export function hostError(value, t) {
  return normalizeHost(value) === null ? t('field.hostInvalid') : undefined
}

export function messageOf(error) {
  if (error && typeof error === 'object' && typeof error.message === 'string') return error.message
  return String(error)
}
