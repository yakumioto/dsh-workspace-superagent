// @ts-nocheck
/**
 * Credential reference badge: whether a token/secret reference resolves, and where it comes from.
 */

import { createElement as h } from 'react'

export function CredentialBadge({ info, t }) {
  if (!info) return null
  const ok = info.configured === true
  return h('span', { className: 'wsa-cref', title: info.source ? t('credential.source', { source: info.source }) : undefined },
    h('span', { className: `wsa-dot ${ok ? 'wsa-dot-ok' : 'wsa-dot-missing'}` }),
    ok ? t('credential.configured') : t('credential.missing'))
}
