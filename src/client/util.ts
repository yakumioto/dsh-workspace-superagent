/**
 * Small shared helpers for the browser half: element ids, comma-separated list fields, error text and the field-level duration/host checks that wrap the shared validators.
 */

import { parseDuration } from '../shared/duration.ts'
import { normalizeHost } from '../shared/host.ts'
import type { Translator } from './types.ts'

export function makeId(prefix: string, ...parts: unknown[]): string {
  return [prefix, ...parts].map(part => String(part).replace(/[^A-Za-z0-9_-]/g, '-')).join('-')
}

export const listText = (value: unknown): string => (Array.isArray(value) ? value.join(', ') : '')
export const parseList = (text: unknown): string[] => String(text ?? '').split(',').map(item => item.trim()).filter(item => item !== '')

export function durationError(text: unknown, min: number, t: Translator): string | undefined {
  const ms = parseDuration(text)
  if (ms === null) return t('duration.invalid')
  if (ms < min) return t('duration.tooSmall', { min })
  return undefined
}

export function hostError(value: unknown, t: Translator): string | undefined {
  return normalizeHost(value) === null ? t('field.hostInvalid') : undefined
}

export function messageOf(error: unknown): string {
  if (error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message
  }
  return String(error)
}
