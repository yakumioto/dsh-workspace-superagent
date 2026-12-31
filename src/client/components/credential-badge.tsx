/**
 * Credential reference badge: whether a token/secret reference resolves, and where it comes from.
 */

import { createElement as h } from 'react'

import type { CredentialView, Translator } from '../types.ts'

/** The props one badge takes: the credential's view, and the page translator. */
export interface CredentialBadgeProps {
  info?: CredentialView
  t: Translator
}

export function CredentialBadge({ info, t }: CredentialBadgeProps) {
  if (!info) return null
  const ok = info.configured === true
  return h('span', { className: 'wsa-cref', title: info.source ? t('credential.source', { source: info.source }) : undefined },
    h('span', { className: `wsa-dot ${ok ? 'wsa-dot-ok' : 'wsa-dot-missing'}` }),
    ok ? t('credential.configured') : t('credential.missing'))
}
