/**
 * WeChat iLink QR-code login: shows the QR, waits for the phone PIN and reports the confirmed bot credentials.
 */

import { createElement as h, useEffect, useRef, useState, type RefObject } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'

import { makeId, messageOf } from '../util.ts'
import type { IlinkQrView, RpcCall, Translator } from '../types.ts'

import { textInput } from './field.tsx'

/** The credentials a confirmed login reports to the page. */
export interface IlinkCredentials {
  ilinkBotId: string
  botToken: string
}

/** The props the QR-login block takes. */
export interface IlinkQrLoginProps {
  id: string
  call: RpcCall
  t: Translator
  /** Whether the page is still mounted; a late reply is dropped. */
  alive: RefObject<boolean>
  onConfirmed: (credentials: IlinkCredentials) => void
}

/** The timer handle a poll is scheduled with; the host may not offer `unref`. */
type PollTimer = ReturnType<typeof setTimeout> & { unref?: () => void }

export function IlinkQrLogin({ id, call, t, alive, onConfirmed }: IlinkQrLoginProps) {
  const [session, setSession] = useState<IlinkQrView | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [code, setCode] = useState('')
  const timer = useRef<PollTimer | null>(null)
  const activeSession = useRef<string | null>(null)

  const stopTimer = () => {
    if (timer.current !== null) { clearTimeout(timer.current); timer.current = null }
  }
  // Unmounting the component (platform switch, page reload) ends the Host's polling loop.
  useEffect(() => () => {
    stopTimer()
    const id = activeSession.current
    activeSession.current = null
    if (id) { call('ilinkQrCancel', { sessionId: id }).catch(() => {}) }
  }, [])
  const apply = (value: IlinkQrView | null | undefined) => {
    if (!alive.current || !value) return
    activeSession.current = value.sessionId ?? null
    setSession(value)
    if (value.status === 'confirmed' && value.ilinkBotId) {
      stopTimer()
      activeSession.current = null
      onConfirmed({ ilinkBotId: value.ilinkBotId, botToken: value.botToken ?? '' })
      return
    }
    if (value.status === 'wait' || value.status === 'scaned') {
      stopTimer()
      const handle: PollTimer = setTimeout(() => { void refresh(value.sessionId ?? '') }, 1500)
      timer.current = handle
      handle.unref?.()
    }
    if (value.status !== 'wait' && value.status !== 'scaned' && value.status !== 'need_verifycode') {
      activeSession.current = null
    }
  }
  const refresh = async (sessionId: string) => {
    try {
      const value = await call('ilinkQrStatus', { sessionId }) as IlinkQrView | undefined
      apply(value)
    } catch (err) {
      if (!alive.current) return
      stopTimer()
      setError(t('ilink.qrFailed', { message: messageOf(err) }))
    }
  }
  const start = async () => {
    if (busy) return
    setBusy(true); setError(null)
    const previous = session
    stopTimer()
    if (previous) {
      setSession(null)
      try { await call('ilinkQrCancel', { sessionId: previous.sessionId }) } catch {}
    }
    try {
      const value = await call('ilinkQrStart') as IlinkQrView | undefined
      if (!alive.current) return
      setCode('')
      apply(value)
      if (value?.sessionId) await refresh(value.sessionId)
    } catch (err) {
      if (!alive.current) return
      setError(t('ilink.qrFailed', { message: messageOf(err) }))
    } finally {
      if (alive.current) setBusy(false)
    }
  }
  const verify = async () => {
    if (busy || !session || code.trim() === '') return
    setBusy(true); setError(null)
    try {
      await call('ilinkQrVerify', { sessionId: session.sessionId, code: code.trim() })
      if (!alive.current) return
      setCode('')
      await refresh(session.sessionId ?? '')
    } catch (err) {
      if (!alive.current) return
      setError(t('ilink.qrFailed', { message: messageOf(err) }))
    } finally {
      if (alive.current) setBusy(false)
    }
  }
  const cancel = async () => {
    const current = session
    stopTimer()
    activeSession.current = null
    setSession(null); setCode(''); setError(null)
    if (!current) return
    try { await call('ilinkQrCancel', { sessionId: current.sessionId }) } catch {}
  }

  const status = session?.status
  return h('div', { className: 'wsa-field wsa-field-wide wsa-ilink-qr' },
    h('div', { className: 'wsa-rowhead' },
      h(Button, {
        id: makeId(id, 'ilinkQrStart'), size: 'sm', variant: 'primary',
        disabled: busy, onClick: () => { void start() },
      }, t('ilink.qrStart')),
      session && status !== 'confirmed'
        ? h(Button, { id: makeId(id, 'ilinkQrCancel'), size: 'sm', variant: 'outline', onClick: () => { void cancel() } }, t('ilink.qrCancel'))
        : null,
    ),
    h('p', { className: 'wsa-hint' }, t('ilink.qrHint')),
    session?.image
      ? h('img', { className: 'wsa-ilink-qr-image', src: session.image, alt: t('ilink.qrScan'), width: 220, height: 220 })
      : null,
    session?.qrcodeUrl
      ? h('p', { className: 'wsa-rowsub wsa-ilink-qr-link' }, h('a', { href: session.qrcodeUrl, target: '_blank', rel: 'noreferrer' }, t('ilink.qrOpen')))
      : null,
    status === 'wait' || status === 'scaned'
      ? h('p', { className: 'wsa-hint', role: 'status' }, t(status === 'scaned' ? 'ilink.qrScanned' : 'ilink.qrScan'))
      : null,
    status === 'need_verifycode'
      ? h('div', { className: 'wsa-auth-row' },
        textInput(makeId(id, 'ilinkQrCode'), code, setCode, { placeholder: t('ilink.qrCodePlaceholder') }),
        h(Button, {
          id: makeId(id, 'ilinkQrVerify'), size: 'sm', variant: 'primary',
          disabled: busy || code.trim() === '', onClick: () => { void verify() },
        }, t('ilink.qrVerify')),
      )
      : null,
    status === 'need_verifycode' ? h('p', { className: 'wsa-hint' }, t('ilink.qrVerifyHint')) : null,
    status === 'confirmed'
      ? h('p', { className: 'wsa-notice', role: 'status' }, t('ilink.qrConfirmed', { botId: session?.ilinkBotId }))
      : null,
    ['expired', 'verify_code_blocked', 'binded_redirect'].includes(status ?? '')
      ? h('p', { className: 'wsa-notice wsa-notice-error', role: 'alert' }, t(`ilink.qrStatus.${status}`))
      : status === 'failed'
        ? h('p', { className: 'wsa-notice wsa-notice-error', role: 'alert' }, t('ilink.qrStatus.failed'))
        : null,
    error ? h('p', { className: 'wsa-error', role: 'alert' }, error) : null,
  )
}
