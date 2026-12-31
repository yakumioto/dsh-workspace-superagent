/**
 * Approval authorization section: lists grants for one workspace and adds or revokes them through the Host channel.
 */

import { createElement as h, useState, type RefObject } from 'react'
import { Button, IconChevronDownOutlineRegular, IconChevronRightOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'

import { makeId, messageOf } from '../util.ts'
import type { GrantView, RpcCall, Translator } from '../types.ts'

import { textInput } from './field.tsx'

/** The props one authorization section takes. */
export interface AuthorizationSectionProps {
  id: string
  workspaceId: string
  /** The page's current describe state: whether it is writable here. */
  state: { writable?: boolean }
  /** The grants this workspace's binding carries right now. */
  authState: GrantView[]
  call: RpcCall
  t: Translator
  /** Whether the page is still mounted; a late reply is dropped. */
  alive: RefObject<boolean>
  expanded: boolean
  onToggle: () => void
  panelId: string
}

/** The grant list shown, plus the key it was derived from. */
interface LocalGrants {
  key: string
  grants: GrantView[]
}

export function AuthorizationSection({ id, workspaceId, state, authState, call, t, alive, expanded, onToggle, panelId }: AuthorizationSectionProps) {
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const authKey = authState.map(grant => grant.grantId).join('|')
  const [local, setLocal] = useState<LocalGrants>({ key: authKey, grants: authState })
  // Derive from the fresh describe result unless local edits match its key.
  const grants = local.key === authKey ? local.grants : authState
  const update = (next: GrantView[]) => setLocal({ key: authKey, grants: next })

  const add = async () => {
    if (busy || code.trim() === '') return
    setBusy(true); setError(null); setNotice(null)
    try {
      const value = await call('authorize', { code: code.trim(), workspaceId }) as { grant?: GrantView } | undefined
      if (!alive.current) return
      const grant = value?.grant
      if (grant) update([...grants.filter(g => g.grantId !== grant.grantId), grant])
      setCode('')
      setNotice(t('auth.added'))
    } catch (err) {
      if (!alive.current) return
      setError(t('auth.failed', { message: messageOf(err) }))
    } finally {
      if (alive.current) setBusy(false)
    }
  }
  const remove = async (grantId: string) => {
    setError(null); setNotice(null)
    try {
      await call('revokeGrant', { grantId, workspaceId })
      if (!alive.current) return
      update(grants.filter(g => g.grantId !== grantId))
      setNotice(t('auth.removed'))
    } catch (err) {
      if (!alive.current) return
      setError(t('auth.removeFailed', { message: messageOf(err) }))
    }
  }
  const canManage = state.writable === true
  const headingId = makeId(id, 'auth-heading')
  return h('div', { className: 'wsa-section' },
    h('div', { className: 'wsa-rowhead' },
      h('h4', { className: 'wsa-rowname wsa-rowname-toggle' },
        h('button', {
          type: 'button',
          className: 'wsa-rowtoggle',
          'data-toggle': 'auth',
          'aria-expanded': expanded ? 'true' : 'false',
          'aria-controls': panelId,
          onClick: onToggle,
        },
          h(expanded ? IconChevronDownOutlineRegular : IconChevronRightOutlineRegular, { size: 14, className: 'wsa-chevron' }),
          h('span', { id: headingId, className: 'wsa-rowtitle' }, t('auth.title')),
          h('span', { className: 'wsa-sr' }, t(expanded ? 'auth.collapse' : 'auth.expand')),
        ),
      ),
    ),
    h('div', { id: panelId, className: 'wsa-stack', role: 'group', 'aria-labelledby': headingId, hidden: !expanded },
      h('p', { className: 'wsa-hint' }, t('auth.hint')),
      h('div', { className: 'wsa-field' },
        h('label', { className: 'wsa-label', htmlFor: makeId(id, 'auth-code') }, t('auth.code')),
        h('div', { className: 'wsa-auth-row' },
          textInput(makeId(id, 'auth-code'), code, setCode, { placeholder: t('auth.codePlaceholder') }),
          h(Button, { id: makeId(id, 'auth-add'), size: 'sm', variant: 'primary', disabled: !canManage || busy || code.trim() === '', onClick: () => { void add() } },
            busy ? t('auth.adding') : t('auth.add')),
        ),
      ),
      notice ? h('p', { className: 'wsa-notice', role: 'status' }, notice) : null,
      error ? h('p', { className: 'wsa-notice wsa-notice-error', role: 'alert' }, error) : null,
      h('h4', { className: 'wsa-heading' }, t('auth.grants')),
      grants.length === 0
        ? h('p', { className: 'wsa-hint' }, t('auth.noGrants'))
        : grants.map(grant => h('div', { key: grant.grantId, className: 'wsa-rowhead' },
          h('span', { className: 'wsa-rowsub' },
            `${t(grant.type === 'group' ? 'auth.type.group' : 'auth.type.user')} · ${grant.label && grant.label !== grant.targetId ? `${grant.label} (${grant.targetId})` : grant.targetId}`),
          h(Button, { size: 'sm', variant: 'ghost', className: 'wsa-danger', disabled: !canManage, onClick: () => { void remove(grant.grantId) } }, t('auth.remove')),
        )),
    ),
  )
}
