/**
 * The operator configuration page: it loads one draft of the plugin Config, edits it in place and saves it through the Host RPC channel.
 */

import { createElement as h, Fragment, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { Button, StateDot, Tag, IconChevronDownOutlineRegular, IconChevronRightOutlineRegular, IconFolderCloseRegular, IconPlusOutlineRegular, IconRefreshOutlineRegular, IconCheckCircleOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TagTone } from '@deepseek-ai/dsh-client-ui-primitives'

import { CHANNEL, FORGES, PLATFORMS } from './constants.ts'

import { makeId, messageOf, durationError, hostError } from './util.ts'
import { fromConfig, fromWorkspace, toConfig, findCatalogModel, orderedGroups, modelKeyOf, splitModelKey, PROMPT_ROLES } from './form.ts'
import type { FormState, Option, PromptRole, WorkspaceForm } from './form.ts'
import type {
  ApprovalTicketView,
  ModelGroup,
  BindingView,
  BotStatus,
  DescribeView,
  EpicSubView,
  EpicView,
  LocalizedText,
  ModelCatalog,
  PageContext,
  PanelProps,
  RpcCall,
  RpcFailure,
  SaveView,
  UpdatePluginView,
  UpdateView,
  WaitingTicketView,
} from './types.ts'

import { Field, textInput, textareaInput, selectInput, switchRow } from './components/field.tsx'
import { CredentialBadge } from './components/credential-badge.tsx'
import { AuthorizationSection } from './components/authorization-section.tsx'
import { IlinkQrLogin } from './components/ilink-qr-login.tsx'

// The check reports these two values when the network check succeeded but
// the local installed record could not be read; they are not failures.
function isCheckFailure(error: unknown): boolean {
  if (error === null || error === undefined || error === '') return false
  return error !== 'installed-commit-unknown' && error !== 'installed-version-unknown'
}

/** The timer handle the deferred-reload poll is scheduled with. */
type PollTimer = ReturnType<typeof setTimeout> & { unref?: () => void }

/** The workspace fields an operator types into: every string-valued key. */
type TextFieldName = {
  [K in keyof WorkspaceForm]: WorkspaceForm[K] extends string ? K : never
}[keyof WorkspaceForm]

/** The workspace fields an operator toggles: every boolean-valued key. */
type SwitchFieldName = {
  [K in keyof WorkspaceForm]: WorkspaceForm[K] extends boolean ? K : never
}[keyof WorkspaceForm]

/**
 * The options one workspace field takes: a hint, a select's choices, a
 * duration floor, or the row field its credential badge reports on.
 */
interface FieldOptions {
  hint?: string
  kind?: 'select' | 'secret'
  options?: Option[]
  placeholder?: string
  wide?: boolean
  durationMin?: number
  credentialKey?: TextFieldName
}

/** What one ticket row carries into the inbox list. */
type InboxKind = 'approval' | 'human' | 'external'

/**
 * One inbox row: an external Issue awaiting a decision, or a ticket waiting for
 * an external event or a human. The kind is what tells the two tickets apart,
 * so the row's own fields narrow with it instead of being read off a union.
 */
type InboxItem =
  | { kind: 'approval'; ticket: ApprovalTicketView }
  | { kind: 'human' | 'external'; ticket: WaitingTicketView }

export function makePage(ctx: PageContext) {
  // Catalog text (badges) is LocalizedText; literal strings pass through.
  const resolveText = (text: LocalizedText | null | undefined): string => (text == null ? '' : ctx.locale.resolveText(text))
  const call: RpcCall = async <T,>(endpoint: string, payload?: Record<string, unknown>): Promise<T> => {
    const result = await ctx.connection.rpc.call(CHANNEL, endpoint, payload ?? {})
    if (!result.ok) throw result.error
    return result.value as T
  }

  return function WorkspaceSuperagentPage(props: PanelProps) {
    const t = props.t
    const uid = useId()
    const [phase, setPhase] = useState<'loading' | 'ready' | 'failed'>('loading')
    const [loadError, setLoadError] = useState<string | null>(null)
    const [state, setState] = useState<DescribeView | null>(null)
    const [form, setForm] = useState<FormState | null>(null)
    const [initial, setInitial] = useState<FormState | null>(null)
    const [saving, setSaving] = useState(false)
    const [saveError, setSaveError] = useState<RpcFailure | null>(null)
    // 'runtime' when the save took effect in place, 'reload' when the
    // plugin restarted, null while there is nothing to report.
    const [saved, setSaved] = useState<'runtime' | 'reload' | null>(null)
    const [requeueError, setRequeueError] = useState<string | null>(null)
    const [requeueing, setRequeueing] = useState<string | null>(null)
    const [approvalError, setApprovalError] = useState<string | null>(null)
    const [approving, setApproving] = useState<string | null>(null)
    const [updating, setUpdating] = useState<'checking' | 'applying' | null>(null)
    const [updateError, setUpdateError] = useState<string | null>(null)
    const [updateNotice, setUpdateNotice] = useState<string | null>(null)
    const [tab, setTab] = useState('overview')
    const [filter, setFilter] = useState<'all' | InboxKind>('all')
    const [refreshing, setRefreshing] = useState(false)
    const [refreshFailed, setRefreshFailed] = useState(false)
    const [rowKeys, setRowKeys] = useState<string[]>([])
    const [expandedRows, setExpandedRows] = useState<Set<string>>(() => new Set())
    const [expandedAuth, setExpandedAuth] = useState<Set<string>>(() => new Set())
    const [expandedPrompts, setExpandedPrompts] = useState<Set<string>>(() => new Set())
    const rowKeySeq = useRef(0)
    const nextRowKey = (): string => {
      rowKeySeq.current += 1
      return `r${rowKeySeq.current}`
    }
    const [catalogPhase, setCatalogPhase] = useState<'loading' | 'ready' | 'failed'>('loading')
    const [catalog, setCatalog] = useState<ModelCatalog | null>(null)
    const [catalogError, setCatalogError] = useState<string | null>(null)
    const alive = useRef(true)
    useEffect(() => () => { alive.current = false }, [])

    const loadCatalog = useCallback(async () => {
      setCatalogPhase('loading')
      setCatalogError(null)
      try {
        const result = await ctx.remote.models.catalog()
        if (!result.ok) throw result.error
        if (!alive.current) return
        setCatalog(result.value ?? { groups: [] })
        setCatalogPhase('ready')
      } catch (error) {
        if (!alive.current) return
        setCatalogError(messageOf(error))
        setCatalogPhase('failed')
      }
    }, [])

    const load = useCallback(async (attempts = 1) => {
      setLoadError(null)
      for (let i = 0; i < attempts; i += 1) {
        try {
          const value = await call<DescribeView>('describe')
          if (!alive.current) return
          const next = fromConfig(value.config, value.defaultPrompts)
          setState(value)
          setForm(next)
          setInitial(next)
          setUpdating(null)
          setRowKeys(next.workspaces.map(() => nextRowKey()))
          setExpandedRows(new Set())
          setExpandedAuth(new Set())
          setExpandedPrompts(new Set())
          setPhase('ready')
          return
        } catch (error) {
          if (i === attempts - 1) {
            if (!alive.current) return
            setLoadError(messageOf(error))
            setPhase('failed')
          } else {
            await new Promise(resolve => setTimeout(resolve, 500))
          }
        }
      }
    }, [])

    useEffect(() => { void load(); void loadCatalog() }, [load, loadCatalog])

    // A deferred reload happens once the active Runs / turns end: poll the
    // update snapshot so the pending notice clears without a manual refresh.
    const pendingReload = state?.update?.pendingReload != null
    useEffect(() => {
      if (!pendingReload) return undefined
      let cancelled = false
      let timer: PollTimer | null = null
      const check = async () => {
        try {
          const value = await call<DescribeView>('describe')
          if (cancelled || !alive.current) return
          setState(current => (current === null ? current : { ...current, update: value?.update ?? current.update }))
          if (value?.update?.pendingReload == null) return
        } catch {}
        if (!cancelled) {
          timer = setTimeout(() => { void check() }, 5000)
          timer.unref?.()
        }
      }
      timer = setTimeout(() => { void check() }, 5000)
      timer.unref?.()
      return () => {
        cancelled = true
        if (timer !== null) clearTimeout(timer)
      }
    }, [pendingReload])

    const dirty = useMemo(() => form !== null && initial !== null && JSON.stringify(form) !== JSON.stringify(initial), [form, initial])

    // A form field is one of the draft's own keys, so a patch may only name
    // one of them and only with that key's own type.
    type FormPatch = Partial<Pick<FormState, 'pollIntervalMs' | 'autoArchiveSessions'>>
    type RowKey = keyof WorkspaceForm
    const updateGlobal = <K extends keyof FormPatch>(field: K, value: FormPatch[K]) => setForm(current => (current === null ? current : { ...current, [field]: value }))
    const updatePrompt = (role: PromptRole, value: string) => setForm(current => (current === null ? current : { ...current, prompts: { ...current.prompts, [role]: value } }))
    const updateRow = <K extends RowKey>(index: number, field: K, value: WorkspaceForm[K]) => setForm(current => (current === null ? current : {
      ...current,
      workspaces: current.workspaces.map((row, i) => (i === index ? { ...row, [field]: value } : row)),
    }))
    const patchRow = (index: number, patch: Partial<WorkspaceForm>) => setForm(current => (current === null ? current : {
      ...current,
      workspaces: current.workspaces.map((row, i) => (i === index ? { ...row, ...patch } : row)),
    }))
    const focusWorkspace = (index: number) => {
      if (typeof window.requestAnimationFrame !== 'function') return
      window.requestAnimationFrame(() => {
        const toggle = document.getElementById(makeId(uid, 'w', index, 'toggle'))
        toggle?.focus({ preventScroll: true })
        // `container` is the panel's own scroll container, a browser option
        // TypeScript's DOM lib does not declare. It is passed through as a
        // ScrollIntoViewOptions extension rather than widening the global type.
        const options: ScrollIntoViewOptions & { container: string } = { block: 'start', container: 'nearest' }
        toggle?.scrollIntoView(options)
      })
    }
    /** Add one set member, or remove it when it is already there. */
    const toggled = (current: Set<string>, key: string): Set<string> => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    }
    const addRow = () => {
      if (form === null) return
      setTab('workspaces')
      focusWorkspace(form.workspaces.length)
      const key = nextRowKey()
      setForm(current => (current === null ? current : {
        ...current,
        workspaces: [...current.workspaces, fromWorkspace({})],
      }))
      setRowKeys(current => [...current, key])
      setExpandedRows(current => new Set(current).add(key))
    }
    const removeRow = (index: number) => {
      const key = rowKeys[index]
      setForm(current => (current === null ? current : {
        ...current,
        workspaces: current.workspaces.filter((_, i) => i !== index),
      }))
      setRowKeys(current => current.filter((_, i) => i !== index))
      setExpandedRows(current => {
        if (key === undefined || !current.has(key)) return current
        const next = new Set(current)
        next.delete(key)
        return next
      })
    }
    const toggleRow = (key: string) => setExpandedRows(current => toggled(current, key))
    const toggleAuth = (key: string) => setExpandedAuth(current => toggled(current, key))
    const togglePrompt = (role: string) => setExpandedPrompts(current => toggled(current, role))

    const discard = () => {
      if (initial === null) return
      setForm(initial)
      setRowKeys(initial.workspaces.map(() => nextRowKey()))
      setExpandedRows(new Set())
      setExpandedAuth(new Set())
      setExpandedPrompts(new Set())
      setSaveError(null)
      setSaved(null)
    }

    // Ticket actions must not reset edits made on another tab or advance
    // the revision that guards those edits against concurrent changes.
    const refreshStatus = async () => {
      try {
        const value = await call<DescribeView>('describe')
        if (!alive.current) return
        setRefreshFailed(false)
        setState(current => (current === null ? current : { ...current, status: value.status, writable: value.writable }))
      } catch {
        if (alive.current) setRefreshFailed(true)
      }
    }

    const requeue = async (ticketId: string) => {
      if (requeueing !== null) return
      setRequeueing(ticketId)
      setRequeueError(null)
      try {
        await call('requeue', { ticketId })
        if (alive.current) await refreshStatus()
      } catch (error) {
        if (alive.current) setRequeueError(messageOf(error))
      } finally {
        if (alive.current) setRequeueing(null)
      }
    }

    const decideApproval = async (ticketId: string, action: 'approve' | 'reject') => {
      if (approving !== null) return
      setApproving(ticketId)
      setApprovalError(null)
      try {
        await call(action, { ticketId })
        if (alive.current) await refreshStatus()
      } catch (error) {
        if (alive.current) setApprovalError(messageOf(error))
      } finally {
        if (alive.current) setApproving(null)
      }
    }

    const updateInfo = state?.update ?? { supported: false, available: false }

    const checkUpdate = async () => {
      if (updating !== null) return
      setUpdating('checking')
      setUpdateError(null)
      setUpdateNotice(null)
      try {
        const value = await call<UpdateView>('checkUpdate')
        if (!alive.current) return
        setState(current => (current === null ? current : { ...current, update: value }))
        setUpdateNotice(t(value?.available ? 'update.available' : 'update.upToDate'))
      } catch (error) {
        if (!alive.current) return
        setUpdateError(t('update.checkFailed', { message: messageOf(error) }))
      } finally {
        if (alive.current) setUpdating(null)
      }
    }

    const applyUpdate = async () => {
      if (updating !== null || dirty) return
      setUpdating('applying')
      setUpdateError(null)
      setUpdateNotice(null)
      const appliedNotice = (reload: UpdatePluginView['reload']): string | null => {
        // A deferred reload is shown by the update snapshot's pendingReload
        // notice, not duplicated in the transient notice.
        if (reload && reload.pending === true) return null
        if (reload && reload.reloaded === false && reload.restartRequired === true) return t('update.restartRequired')
        return t('update.applied')
      }
      try {
        const value = await call<UpdatePluginView>('updatePlugin')
        if (!alive.current) return
        setState(current => (current === null ? current : { ...current, update: value?.status ?? current.update }))
        if (value?.updated === true) {
          setUpdateNotice(appliedNotice(value.reload))
          await load(8)
        } else {
          setUpdateNotice(t('update.upToDate'))
        }
      } catch (error) {
        // The update reloads this plugin, so the response can be lost while
        // the old instance unloads. Confirm against the new instance's commit.
        if (error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string') {
          if (!alive.current) return
          setUpdateError(t('update.failed', { message: messageOf(error) }))
          return
        }
        let confirmed = false
        for (let i = 0; i < 8 && !confirmed; i += 1) {
          try {
            const value = await call<DescribeView>('describe')
            if (value?.update?.current === updateInfo.latest) confirmed = true
            else await new Promise(resolve => setTimeout(resolve, 500))
          } catch {
            await new Promise(resolve => setTimeout(resolve, 500))
          }
        }
        if (!alive.current) return
        if (confirmed) {
          setUpdateNotice(t('update.applied'))
          await load(8)
        } else {
          setUpdateError(t('update.failed', { message: messageOf(error) }))
        }
      } finally {
        if (alive.current) setUpdating(null)
      }
    }

    const save = async () => {
      if (saving || !dirty || form === null || state === null) return
      setSaving(true)
      setSaveError(null)
      setSaved(null)
      const sent = state.revision
      // How the save landed: the server reports whether the change took
      // effect in place or reloads the plugin to apply it.
      let applied: 'runtime' | 'reload' = 'reload'
      try {
        const value = await call<SaveView>('save', { revision: sent, config: toConfig(form, state.defaultPrompts) })
        if (value?.applied === 'runtime') applied = 'runtime'
      } catch (error) {
        // A business refusal (validation, conflict, read-only) is final.
        // Without a code the transport failed: saving restarts the plugin,
        // so the response can be lost while the old instance unloads.
        // Confirm against the new instance's revision before reporting it.
        if (error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string') {
          if (!alive.current) return
          setSaveError(error as RpcFailure)
          setSaving(false)
          return
        }
        let confirmed = false
        for (let i = 0; i < 8 && !confirmed; i += 1) {
          try {
            const value = await call<DescribeView>('describe')
            if (value && value.revision !== sent) confirmed = true
            else await new Promise(resolve => setTimeout(resolve, 500))
          } catch {
            await new Promise(resolve => setTimeout(resolve, 500))
          }
        }
        if (!confirmed) {
          if (!alive.current) return
          setSaveError(error as RpcFailure)
          setSaving(false)
          return
        }
      }
      if (!alive.current) return
      setSaved(applied)
      setSaving(false)
      // A reloading save restarts the plugin, so re-read its state with
      // retries; an in-place save needs only a fresh revision and status.
      await load(applied === 'reload' ? 8 : 1)
    }

    if (phase === 'loading') {
      return h('div', { className: 'wsa-page' }, h('p', { className: 'wsa-hint' }, t('loading')))
    }
    if (phase === 'failed') {
      return h('div', { className: 'wsa-page' },
        h('p', { className: 'wsa-notice wsa-notice-error', role: 'alert' }, t('loadFailed', { message: loadError ?? '' })),
        h(Button, { size: 'sm', variant: 'outline', onClick: () => { setPhase('loading'); void load() } }, t('retry')),
      )
    }
    if (form === null || state === null) return null

    const prefix = makeId(uid)
    const writable = state.writable === true
    const status = state.status ?? { ready: false }
    const statusBindings = Array.isArray(status.bindings) ? status.bindings : []
    // The binding records the config row's workspace path, so the card's
    // row maps to its workspaceId and that workspace's grants.
    const bindingOfPath = (path: unknown): BindingView | undefined => {
      const trimmed = String(path ?? '').trim()
      if (trimmed === '') return undefined
      return statusBindings.find(binding => String(binding.workspacePath ?? '').trim() === trimmed)
    }
    const presetItems = Array.isArray(state.options?.presets) ? state.options.presets : []
    // Every preset the page offers, plus each row's saved one so a value the
    // Host no longer lists still has an option of its own.
    const presetOptions: string[] = [...new Set([
      'standard',
      ...presetItems.map(item => item.id).filter((id): id is string => typeof id === 'string' && id !== ''),
      ...form.workspaces.map(row => row.agentPreset).filter(id => id !== ''),
    ])]
    const workspaceTitleByPath = new Map<string, string>((Array.isArray(state.options?.workspaces) ? state.options.workspaces : [])
      .flatMap(item => (typeof item?.path === 'string' && item.path !== ''
        ? [[item.path, typeof item.title === 'string' && item.title !== '' ? item.title : item.path] as [string, string]]
        : [])))
    const workspaceChoices: Option[] = [...workspaceTitleByPath].map(([value, label]) => ({ value, label }))
    const workspaceTitleOf = (path: unknown): string => {
      const key = String(path ?? '')
      return key === '' ? '' : workspaceTitleByPath.get(key) ?? key
    }
    const credentials = state.credentials ?? {}
    const catalogGroups = orderedGroups(catalog)
    const catalogFailures = Array.isArray(catalog?.failures) ? catalog.failures : []
    const failedProviders = new Set(catalogFailures.map(failure => failure.id))
    const providerName = (group: ModelGroup): string => (group.id === 'deepseek-account' ? t('field.modelProviderAccount') : group.name)
    const providerNameOfId = (id: string): string => (id === 'deepseek-account' ? t('field.modelProviderAccount')
      : catalogGroups.find(group => group.id === id)?.name ?? id)
    // The validation issues one rejected save reports: a message per issue,
    // dropped when the Host sent none.
    const issues: { path?: string; message?: unknown }[] = Array.isArray(saveError?.details?.issues)
      ? (saveError?.details?.issues ?? []) : []
    const issueMessages: string[] = issues
      .map(issue => issue.message)
      .filter((message): message is string => typeof message === 'string' && message !== '')

    const credentialBadge = (ref: unknown) => {
      const trimmed = String(ref ?? '').trim()
      if (trimmed === '') return undefined
      return h(CredentialBadge, { info: credentials[trimmed], t })
    }

    const botStatusKey = (status: string | undefined): string | null => {
      if (status === 'running') return 'status.botRunning'
      if (status === 'starting') return 'status.botStarting'
      if (status === 'failed') return 'status.botFailed'
      if (status === 'stopped' || status === undefined || status === null) return 'status.botStopped'
      return null
    }
    const botLine = (bot: BotStatus): string => {
      const platformLabel = PLATFORMS.includes(bot.platform ?? '')
        ? t(`status.platform.${bot.platform}`)
        : String(bot.platform ?? '')
      const labelKey = botStatusKey(bot.status)
      const label = labelKey ? t(labelKey) : String(bot.status)
      return [bot.botId, platformLabel, label].filter(part => part !== '').join(' · ')
    }
    const enabledBindings = status.ready && Array.isArray(status.bindings)
      ? status.bindings.filter(binding => binding.enabled !== false) : []
    const botsByWorkspace = new Map<string, BotStatus[]>()
    for (const bot of Array.isArray(status.bots) ? status.bots : []) {
      if (typeof bot.workspaceId !== 'string') continue
      const list = botsByWorkspace.get(bot.workspaceId) ?? []
      list.push(bot)
      botsByWorkspace.set(bot.workspaceId, list)
    }
    const botsOf = (workspaceId: string): BotStatus[] => botsByWorkspace.get(workspaceId) ?? []
    const approvals: ApprovalTicketView[] = Array.isArray(status.awaitingApproval) ? status.awaitingApproval : []
    const waiting: WaitingTicketView[] = Array.isArray(status.waitingTickets) ? status.waitingTickets : []
    const tickets: InboxItem[] = [
      ...approvals.map((ticket): InboxItem => ({ ticket, kind: 'approval' })),
      ...waiting.map((ticket): InboxItem => ({ ticket, kind: ticket.state === 'needs_human' ? 'human' : 'external' })),
    ]
    // Every inbox kind, including `all`, so the filter control and the row
    // tags index it with a kind and always find a label.
    const categories: Record<'all' | InboxKind, string> = {
      all: t('inbox.all'), approval: t('inbox.approve'),
      human: t('status.needsHuman'), external: t('inbox.external'),
    }
    const visible = tickets.filter(item => filter === 'all' || item.kind === filter)
    const busy = requeueing !== null || approving !== null || saving || refreshing
    const renderTicket = ({ ticket, kind }: InboxItem) => {
      const approval = kind === 'approval'
      const ref = (ticket.objectType === 'pr' ? 'PR' : 'Issue') + ' #' + ticket.number
      return h('article', { key: ticket.ticketId, className: 'wsa-rowhead' },
        h('div', { className: 'wsa-copy' },
          h('div', { className: 'wsa-line' },
            h('h4', null, ticket.title || ref),
            h(Tag, { tone: kind === 'human' ? 'warning' : approval ? 'neutral' : 'outline' }, categories[kind]),
          ),
          h('p', null, approval ? ticket.triage?.summary || t('status.approvalNoTriage') : ticket.waitReason),
          h('div', { className: 'wsa-meta' },
            h('span', null, ticket.repository),
            approval && ticket.url
              ? h('a', { href: ticket.url, title: t('status.approvalIssue'), target: '_blank', rel: 'noreferrer' }, ref)
              : h('span', null, ref),
            approval && ticket.author ? h('span', null, '@' + ticket.author) : null,
          ),
        ),
        h('div', { className: 'wsa-decisions' },
          approval ? h(Fragment, null,
            h(Button, {
              size: 'sm', variant: 'outline', disabled: busy || refreshFailed,
              onClick: () => {
                if (typeof window.confirm === 'function' && !window.confirm(t('status.rejectConfirm'))) return
                void decideApproval(ticket.ticketId, 'reject')
              },
            }, t('status.reject')),
            h(Button, {
              size: 'sm', variant: 'primary', disabled: busy || refreshFailed,
              onClick: () => { void decideApproval(ticket.ticketId, 'approve') },
            }, t('status.approve')),
          ) : h(Button, {
            size: 'sm', variant: 'outline', disabled: busy || refreshFailed,
            onClick: () => {
              if (kind === 'human' && typeof window.confirm === 'function'
                && !window.confirm(t('status.requeueNeedsHuman'))) return
              void requeue(ticket.ticketId)
            },
          }, t('status.requeue')),
        ),
      )
    }
    const renderWorkspace = (binding: BindingView) => {
      const bots = botsOf(binding.workspaceId)
      const index = form.workspaces.findIndex(row => String(row.workspacePath ?? '').trim() === String(binding.workspacePath ?? '').trim())
      const title = workspaceTitleOf(binding.workspacePath) || binding.repository || t('workspace.unnamed')
      const runs = { active: binding.activeRuns ?? 0, queued: binding.queuedRuns ?? 0 }
      return h('div', { key: binding.workspaceId, className: 'wsa-status-workspace' },
        h('button', {
          type: 'button', disabled: index < 0,
          title: index < 0 ? binding.repository : t('panel.configure', { name: binding.repository }),
          onClick: () => {
            setExpandedRows(new Set([rowKeys[index]]))
            setTab('workspaces')
            focusWorkspace(index)
          },
        },
          h('span', { className: 'wsa-project' },
            h(IconFolderCloseRegular, { size: 18 }),
            h('span', { className: 'wsa-rowsub' }, title),
            h('span', { className: 'wsa-hint' }, binding.repository),
          ),
          h('span', { className: 'wsa-bots' }, bots.length > 0
            ? bots.map(bot => h('span', { key: bot.botId },
                h(StateDot, { state: bot.status === 'running' ? 'done' : bot.status === 'failed' ? 'error'
                  : bot.status === 'starting' ? 'ongoing' : 'idle' }),
                botLine(bot)))
            : t('status.noBot')),
          h('span', { className: 'wsa-sr' }, t('status.workspaceRuns', runs)),
          h('span', { className: 'wsa-count', 'aria-hidden': true, 'data-empty': !runs.active }, runs.active),
          h('span', { className: 'wsa-count', 'aria-hidden': true, 'data-empty': !runs.queued }, runs.queued),
          index < 0 ? null : h(IconChevronRightOutlineRegular, { size: 14, className: 'wsa-chevron' }),
        ),
      )
    }
    // One label per Epic and sub state, in the same shape as the IM-bot
    // statuses: a known state gets its dictionary label, an unknown one is
    // shown verbatim rather than dropped.
    const EPIC_STATES: Record<string, string> = {
      planning: 'epic.state.planning', running: 'epic.state.running', pr_open: 'epic.state.pr_open',
      done: 'epic.state.done', needs_human: 'epic.state.needs_human', cancelled: 'epic.state.cancelled',
      pending: 'epic.state.pending', awaiting_review: 'epic.state.awaiting_review', rework: 'epic.state.rework',
      merged: 'epic.state.merged', abandoned: 'epic.state.abandoned', blocked: 'epic.state.blocked',
    }
    const stateLabel = (state: unknown): string => {
      const labelKey = EPIC_STATES[String(state ?? '')]
      return labelKey ? t(labelKey) : String(state ?? '')
    }
    const stateTone = (state: unknown): TagTone => {
      if (state === 'done' || state === 'merged') return 'success'
      if (state === 'needs_human' || state === 'blocked') return 'warning'
      if (state === 'cancelled' || state === 'abandoned') return 'danger'
      if (state === 'running' || state === 'awaiting_review' || state === 'rework' || state === 'pr_open') return 'info'
      return 'outline'
    }
    // The Epic section is only rendered when the workspace has one: an empty
    // list says nothing an operator can act on.
    const epics: EpicView[] = Array.isArray(status.epics) ? status.epics : []
    const renderSub = (sub: EpicSubView) => {
      const deps = Array.isArray(sub.dependsOn) && sub.dependsOn.length > 0
        ? sub.dependsOn.join(', ') : t('epic.sub.none')
      return h('li', { key: sub.key, className: 'wsa-sub' },
        h('span', { className: 'wsa-sub-key' }, String(sub.key ?? '')),
        h('span', { className: 'wsa-sub-title' }, sub.title ?? ''),
        h(Tag, { tone: stateTone(sub.state) }, stateLabel(sub.state)),
        h('span', null, `${t('epic.sub.deps')}: ${deps}`),
        h('span', null, `${t('epic.sub.attempts')}: ${sub.attempts ?? 0}`),
        sub.prUrl
          ? h('a', { href: sub.prUrl, title: `${t('epic.pr')} #${sub.prNumber ?? ''}`, target: '_blank', rel: 'noreferrer' },
              `#${sub.prNumber ?? ''}`)
          : null,
      )
    }
    const renderEpic = (epic: EpicView) => {
      const ref = (epic.number === undefined || epic.number === null ? '' : ` #${epic.number}`)
      return h('article', { key: epic.epicId, className: 'wsa-rowhead wsa-epic' },
        h('div', { className: 'wsa-copy' },
          h('div', { className: 'wsa-line' },
            h('h4', null, epic.title || `${t('epic.issue')}${ref}`),
            h(Tag, { tone: stateTone(epic.state) }, stateLabel(epic.state)),
          ),
          h('div', { className: 'wsa-meta' },
            h('span', null, epic.repository),
            epic.url
              ? h('a', { href: epic.url, title: t('epic.issue'), target: '_blank', rel: 'noreferrer' },
                  `${t('epic.issue')}${ref}`)
              : h('span', null, `${t('epic.issue')}${ref}`),
            epic.branch ? h('span', null, String(epic.branch)) : null,
            epic.prUrl
              ? h('a', { href: epic.prUrl, title: t('epic.pr'), target: '_blank', rel: 'noreferrer' },
                  `${t('epic.pr')} #${epic.prNumber ?? ''}`)
              : null,
          ),
          h('ul', { className: 'wsa-subs', 'aria-label': t('epic.sub.heading') },
            (Array.isArray(epic.subs) ? epic.subs : []).map(renderSub)),
        ),
      )
    }
    const statusSection = !status.ready
      ? h('p', { className: 'wsa-notice', role: 'status' }, t('status.notReady'))
      : h('section', { className: 'wsa-dashboard', 'aria-label': t('status.title') },
        h('div', { className: 'wsa-summary' },
          h('div', { className: 'wsa-health' }, h(StateDot, { state: 'done' }), h('span', null, t('status.ready'))),
          ([
            ['status.activeRuns', status.activeRuns ?? 0],
            ['status.queuedRuns', status.queuedRuns ?? 0],
            ['inbox.title', tickets.length],
            ['status.bindings', enabledBindings.length],
          ] as [string, number][]).map(([label, count]) => h('span', { key: label }, t(label), h('strong', null, count))),
        ),
        h('section', { className: 'wsa-section wsa-inbox' },
          h('div', { className: 'wsa-cap' },
            h('h3', null, t('inbox.heading'), h('span', null, visible.length)),
            h('label', { className: 'wsa-filter' },
              categories[filter], h(IconChevronDownOutlineRegular, { size: 14 }),
              h('select', { 'aria-label': t('inbox.filter'), value: filter, onChange: (e: { currentTarget: { value: string } }) => setFilter(e.currentTarget.value as 'all' | InboxKind) },
                Object.entries(categories).map(([value, label]) => h('option', { key: value, value }, label))),
            ),
          ),
          requeueError ? h('p', { className: 'wsa-error', role: 'alert' }, t('status.requeueFailed', { message: requeueError })) : null,
          approvalError ? h('p', { className: 'wsa-error', role: 'alert' }, t('status.approvalFailed', { message: approvalError })) : null,
          h('div', { className: 'wsa-list' }, visible.length ? visible.map(renderTicket)
            : h('div', { className: 'wsa-empty', role: 'status' },
                h(IconCheckCircleOutlineRegular, { size: 16 }), t(tickets.length ? 'inbox.filtered' : 'inbox.empty'))),
        ),
        h('section', { className: 'wsa-section wsa-projects' },
          h('div', { className: 'wsa-cap' },
            h('h3', null, t('panel.projects')),
            h('span', { className: 'wsa-hint wsa-bot-label' }, t('panel.bot')),
            h('span', { className: 'wsa-columns' }, t('status.activeRuns')),
            h('span', { className: 'wsa-columns' }, t('status.queuedRuns')),
          ),
          h('div', { className: 'wsa-list' }, enabledBindings.length ? enabledBindings.map(renderWorkspace)
            : h('p', { className: 'wsa-empty' }, t('workspaces.empty'))),
        ),
        epics.length > 0
          ? h('section', { className: 'wsa-section wsa-epics' },
            h('div', { className: 'wsa-cap' },
              h('h3', null, t('epic.title'), h('span', null, epics.length)),
            ),
            h('div', { className: 'wsa-list' }, epics.map(renderEpic)),
          )
          : null,
      )
    const pollSection = (
      h('section', { className: 'wsa-section wsa-poll' },
        h('h3', { className: 'wsa-heading' }, t('poll.title')),
        h('p', { className: 'wsa-hint' }, t('poll.hint')),
        h('div', { className: 'wsa-card' }, h('div', { className: 'wsa-grid' },
          (() => {
            const id = makeId(prefix, 'pollIntervalMs')
            const value = form.pollIntervalMs
            const error = durationError(value, 0, t)
            const invalid = error !== undefined
            return h(Field, { id, label: t('poll.interval'), error },
              textInput(id, value, v => updateGlobal('pollIntervalMs', v), { invalid }),
            )
          })(),
        )),
      ))
    const autoArchiveSection = (
      h('section', { className: 'wsa-section' },
        h('h3', { className: 'wsa-heading' }, t('autoArchive.title')),
        h('p', { className: 'wsa-hint' }, t('autoArchive.hint')),
        h('div', { className: 'wsa-card' },
          h('div', { className: 'wsa-field wsa-field-wide' },
            switchRow(makeId(prefix, 'autoArchiveSessions'), form.autoArchiveSessions, v => updateGlobal('autoArchiveSessions', v), t('autoArchive.enable')))),
      ))
    const updateSection = (
      h('section', { className: 'wsa-section' },
        h('h3', { className: 'wsa-heading' }, t('update.title')),
        h('p', { className: 'wsa-hint' }, t('update.hint')),
        h('div', { className: 'wsa-card' },
          !updateInfo.supported
            ? h('p', { className: 'wsa-hint' }, t('update.unsupported'))
            : h(Fragment, null,
              h('div', { className: 'wsa-rowsub' },
                updateInfo.kind === 'npm'
                  ? `${t('update.currentVersion')}: ${updateInfo.current ?? '—'}`
                    + (updateInfo.latest ? ` · ${t('update.latestVersion')}: ${updateInfo.latest}` : '')
                  : `${t('update.current')}: ${updateInfo.current ? updateInfo.current.slice(0, 12) : '—'}`
                    + (updateInfo.latest ? ` · ${t('update.latest')}: ${updateInfo.latest.slice(0, 12)}` : '')),
              h('p', { className: 'wsa-hint' }, updateInfo.error
                ? t(updateInfo.error === 'installed-commit-unknown'
                  ? 'update.currentUnknown'
                  : updateInfo.error === 'installed-version-unknown'
                    ? 'update.currentVersionUnknown'
                    : 'update.checkFailed', { message: updateInfo.error })
                : updateInfo.available
                  ? t('update.available')
                  : updateInfo.checkedAt
                    ? t('update.upToDate')
                    : t('update.unknown')),
              isCheckFailure(updateInfo.error)
                ? h('p', { className: 'wsa-hint' }, t(updateInfo.kind === 'npm' ? 'update.checkFailedHint' : 'update.checkFailedHintGit'))
                : null,
              updateInfo.available && (updateInfo.tag || updateInfo.version || updateInfo.notes)
                ? h('div', { className: 'wsa-update-info' },
                    updateInfo.tag || updateInfo.version
                      ? h('p', { className: 'wsa-rowsub' }, `${t('update.newVersion')}: ${updateInfo.kind === 'npm' ? updateInfo.version : updateInfo.tag || `v${updateInfo.version}`}`)
                      : null,
                    updateInfo.notes
                      ? h(Fragment, null,
                          h('p', { className: 'wsa-label' }, t(updateInfo.notesSource === 'commits' ? 'update.commitSummary' : 'update.notes')),
                          h('div', { className: 'wsa-update-notes' }, updateInfo.notes))
                      : null)
                : null,
              updateInfo.pendingReload
                ? h('p', { className: 'wsa-notice', role: 'status' }, t('update.pendingReload', {
                    version: updateInfo.pendingReload.installed
                      ? (updateInfo.kind === 'npm' ? updateInfo.pendingReload.installed : updateInfo.pendingReload.installed.slice(0, 12))
                      : t('update.newVersion'),
                  }))
                : null,
              updateInfo.checkedAt
                ? h('p', { className: 'wsa-hint' }, t('update.checkedAt', { time: updateInfo.checkedAt }))
                : null,
              h('div', { className: 'wsa-rowhead' },
                h(Button, {
                  size: 'sm', variant: 'outline', disabled: updating !== null,
                  onClick: () => { void checkUpdate() },
                }, updating === 'checking' ? t('update.checking') : t('update.check')),
                h(Button, {
                  size: 'sm', variant: 'primary',
                  disabled: updating !== null || !updateInfo.available || dirty,
                  title: dirty ? t('update.dirty') : undefined,
                  onClick: () => { void applyUpdate() },
                }, updating === 'applying' ? t('update.applying') : t('update.apply')),
              ),
            ),
          updateNotice ? h('p', { className: 'wsa-notice', role: 'status' }, updateNotice) : null,
          updateError ? h('p', { className: 'wsa-notice wsa-notice-error', role: 'alert' }, updateError) : null,
        ),
      ))
    const promptsSection = (
      h('section', { className: 'wsa-section' },
        h('h3', { className: 'wsa-heading' }, t('prompts.title')),
        h('p', { className: 'wsa-hint' }, t('prompts.hint')),
        h('div', { className: 'wsa-card' }, PROMPT_ROLES.map(role => {
          const id = makeId(prefix, 'prompt', role)
          const panelId = makeId(prefix, 'prompt', role, 'panel')
          const defaultText = typeof state.defaultPrompts?.[role] === 'string' ? state.defaultPrompts[role] : ''
          const value = form.prompts[role] ?? ''
          const expanded = expandedPrompts.has(role)
          return h('div', { key: role, className: 'wsa-field wsa-field-wide' },
            h('div', { className: 'wsa-rowhead' },
              h('h4', { className: 'wsa-rowname wsa-rowname-toggle' },
                h('button', {
                  type: 'button',
                  className: 'wsa-rowtoggle',
                  'aria-expanded': expanded ? 'true' : 'false',
                  'aria-controls': panelId,
                  onClick: () => togglePrompt(role),
                },
                  h(expanded ? IconChevronDownOutlineRegular : IconChevronRightOutlineRegular, { size: 14, className: 'wsa-chevron' }),
                  h('span', { className: 'wsa-rowtitle' }, t(`prompts.${role}`)),
                  h('span', { className: 'wsa-sr' }, t(expanded ? 'prompts.collapse' : 'prompts.expand')),
                ),
              ),
            ),
            h('div', { id: panelId, className: 'wsa-stack', hidden: !expanded },
              h('div', { className: 'wsa-prompt-tools' },
                h(Button, {
                  id: `${id}-reset`, size: 'sm', variant: 'outline',
                  disabled: !writable || defaultText === '' || value === defaultText,
                  onClick: () => updatePrompt(role, defaultText),
                }, t('prompts.reset')),
              ),
              textareaInput(id, value, v => updatePrompt(role, v), {
                placeholder: t('prompts.placeholder'), rows: 5, ariaLabel: t(`prompts.${role}`),
              }),
              h('p', { className: 'wsa-hint' }, t(`prompts.${role}Hint`)),
              h('p', { className: 'wsa-hint' }, t('prompts.variables'),
                ' · {repository} {baseBranch} {worktreePath} {branch} {runId} {ticketId} {ticketNumber} {ticketTitle} {eventKind}',
                role === 'im' ? ' {platform} {conversationType} {conversationId} {sender} {replyTargetRef} {text}' : null,
                role === 'release' ? ' {targetVersion} {targetTag} {currentVersion} {currentTag} {compareUrl}' : null),
            ),
          )
        })),
      ))
    const workspacesSection = (
      h('section', { className: 'wsa-section wsa-config' },
        h('h3', { className: 'wsa-heading' }, t('workspaces.title')),
        h('p', { className: 'wsa-hint' }, t('general.pathHint')),
        catalogPhase === 'loading' ? h('p', { className: 'wsa-hint' }, t('field.modelCatalogLoading')) : null,
        catalogPhase === 'failed' ? h('p', { className: 'wsa-error', role: 'alert' }, t('field.modelCatalogFailed', { message: catalogError ?? '' })) : null,
        catalogPhase === 'ready' && catalogGroups.length === 0 && catalogFailures.length === 0
          ? h('p', { className: 'wsa-hint' }, t('field.modelCatalogEmpty')) : null,
        ...catalogFailures.map(failure => h('p', { key: failure.id, className: 'wsa-error', role: 'status' },
          t('field.modelGroupFailed', { name: providerNameOfId(failure.id), message: failure.message ?? '' }))),
        form.workspaces.length === 0 ? h('p', { className: 'wsa-hint' }, t('workspaces.empty')) : null,
        form.workspaces.map((row, index) => {
          const rowPrefix = makeId(prefix, 'w', index)
          const field = (name: TextFieldName, label: string, opts: FieldOptions = {}) => {
            const id = makeId(rowPrefix, name)
            const value = row[name]
            const hint = opts.hint
            const error = opts.durationMin !== undefined ? durationError(value, opts.durationMin, t)
              : name === 'host' ? hostError(value, t)
                : undefined
            const credential = opts.credentialKey ? credentialBadge(row[opts.credentialKey]) : undefined
            if (opts.kind === 'select') {
              return h(Field, { key: name, id, label, hint, error, wide: opts.wide, credential },
                selectInput(id, value, opts.options ?? [], v => updateRow(index, name, v)))
            }
            return h(Field, { key: name, id, label, hint, error, wide: opts.wide, credential },
              textInput(id, value, v => updateRow(index, name, v), { placeholder: opts.placeholder, invalid: error !== undefined, type: opts.kind === 'secret' ? 'password' : undefined }))
          }
          const presetChoices = presetOptions.includes(row.agentPreset) ? presetOptions : [...presetOptions, row.agentPreset]

          const [modelProvider, modelName] = splitModelKey(row.modelKey)
          const catalogReady = catalogPhase === 'ready'
          const hit = catalogReady && row.modelKey !== '' ? findCatalogModel(catalog, modelProvider, modelName) : undefined
          // A provider whose group lookup failed is absent from groups, so
          // its saved model is unknown rather than stale.
          const stale = catalogReady && row.modelKey !== '' && hit === undefined && !failedProviders.has(modelProvider)
          const efforts = hit?.model?.reasoning?.efforts ?? []
          const modelId = makeId(rowPrefix, 'model')
          const effortId = makeId(rowPrefix, 'modelEffort')
          const modelOptions: Option[] = [{ value: '', label: t('field.modelFollow') }]
          const savedLabel = `${providerNameOfId(modelProvider)} · ${modelName}`
          if (stale) {
            modelOptions.push({ value: row.modelKey, label: t('field.modelStale', { model: savedLabel }) })
          } else if (row.modelKey !== '' && (stale || hit === undefined)) {
            // The catalog is still loading, failed, or lacks this provider:
            // show the saved value as-is so the dropdown never clears it.
            modelOptions.push({ value: row.modelKey, label: savedLabel })
          }
          for (const group of catalogGroups) {
            modelOptions.push({
              key: group.id,
              label: providerName(group),
              options: (group.models ?? []).map(model => ({
                value: modelKeyOf(group.id, model.id),
                label: model.name + (model.badge === undefined ? '' : ` · ${resolveText(model.badge.text)}`),
              })),
            })
          }
          const effortOptions = [{ value: '', label: t('field.modelEffortDefault') }, ...efforts.map(effort => ({ value: effort.id, label: effort.name }))]
          if (row.modelEffort !== '' && !efforts.some(effort => effort.id === row.modelEffort)) {
            effortOptions.push({ value: row.modelEffort, label: row.modelEffort })
          }
          const modelHint = stale ? t('field.modelStaleHint') : t('field.modelHint')
          const modelFields = h('div', { className: 'wsa-grid' },
            h(Field, { id: modelId, label: t('field.model'), hint: modelHint },
              selectInput(modelId, row.modelKey, modelOptions, (value) => {
                if (value === '') {
                  patchRow(index, { modelKey: '', modelEffort: '' })
                  return
                }
                const [provider, model] = splitModelKey(value)
                const chosen = findCatalogModel(catalog, provider, model)
                patchRow(index, { modelKey: value, modelEffort: chosen?.model?.reasoning?.defaultEffort ?? '' })
              }),
            ),
            efforts.length === 0 ? null : h(Field, { id: effortId, label: t('field.modelEffort') },
              selectInput(effortId, row.modelEffort, effortOptions, value => updateRow(index, 'modelEffort', value)),
            ),
          )
          const key = rowKeys[index]
          const expanded = key !== undefined && expandedRows.has(key)
          const authExpanded = key !== undefined && expandedAuth.has(key)
          const panelId = makeId(rowPrefix, 'panel')
          const authPanelId = makeId(rowPrefix, 'auth-panel')
          const binding = bindingOfPath(row.workspacePath)
          const workspaceId = typeof binding?.workspaceId === 'string' ? binding.workspaceId : ''
          const authGrants = Array.isArray(binding?.grants) ? binding.grants : []
          const workspaceLabel = row.workspacePath === '' ? '' : workspaceTitleOf(row.workspacePath)
          const title = row.repository || row.workspacePath ? `${row.repository || t('workspace.unnamed')} — ${workspaceLabel || t('workspace.unnamed')}` : t('workspace.name', { n: index + 1 })
          const detailsGroup = (label: string, children: ReactNode) => h('details', null,
            h('summary', null, h(IconChevronRightOutlineRegular, { size: 14, className: 'wsa-chevron' }), label),
            h('div', { className: 'wsa-grid' }, children))
          const switchField = (name: SwitchFieldName, label: string) => h('div', { className: 'wsa-field' },
            switchRow(makeId(rowPrefix, name), row[name], v => updateRow(index, name, v), label))
          const pathChoices = [{ value: '', label: t('field.workspacePathPlaceholder') }, ...workspaceChoices]
          if (row.workspacePath !== '' && !workspaceTitleByPath.has(row.workspacePath)) {
            pathChoices.push({ value: row.workspacePath, label: t('field.workspacePathMissing', { path: row.workspacePath }) })
          }
          return h('div', { key, className: 'wsa-card' },
            h('div', { className: 'wsa-rowhead' },
              h('h4', { className: 'wsa-rowname wsa-rowname-toggle' },
                h('button', {
                  type: 'button',
                  className: 'wsa-rowtoggle',
                  'aria-expanded': expanded ? 'true' : 'false',
                  'aria-controls': panelId,
                  id: makeId(rowPrefix, 'toggle'),
                  onClick: () => toggleRow(key),
                },
                  h(expanded ? IconChevronDownOutlineRegular : IconChevronRightOutlineRegular, { size: 14, className: 'wsa-chevron' }),
                  h('span', { className: 'wsa-rowtitle' }, title),
                  h('span', { className: 'wsa-sr' }, t(expanded ? 'workspaces.collapse' : 'workspaces.expand')),
                ),
              ),
              h(Button, { size: 'sm', variant: 'ghost', className: 'wsa-danger', disabled: !writable, onClick: () => removeRow(index) }, t('workspaces.remove')),
            ),
            h('div', { id: panelId, className: 'wsa-stack', hidden: !expanded },
            h('div', { className: 'wsa-grid' },
              field('workspacePath', t('field.workspacePath'), { wide: true, hint: t('field.workspacePathHint'), kind: 'select', options: pathChoices }),
              field('repository', t('field.repository'), { hint: t('field.repositoryHint'), placeholder: 'owner/name' }),
              field('forge', t('field.forge'), { kind: 'select', options: FORGES.map(forge => ({ value: forge, label: forge })) }),
              field('baseBranch', t('field.baseBranch'), {}),
              field('host', t('field.host'), { hint: t('field.hostHint'), placeholder: 'git.example.com' }),
            ),
            detailsGroup(t('panel.network'), [
              field('tokenRef', t('field.tokenRef'), { hint: t('field.tokenRefHint'), credentialKey: 'tokenRef', kind: 'secret' }),
              field('proxyUrl', t('field.proxy'), { hint: t('field.proxyHint'), placeholder: t('field.proxyPlaceholder') }),
              field('proxyNoProxy', t('field.proxyNoProxy'), { hint: t('field.proxyNoProxyHint'), placeholder: t('field.proxyNoProxyPlaceholder') }),
            ]),
            detailsGroup(t('panel.rules'), [
              field('triggerLabels', t('field.triggerLabels'), { hint: t('field.triggerLabelsHint') }),
              field('allowedIdentities', t('field.allowedIdentities'), { hint: t('field.allowedIdentitiesHint') }),
              switchField('reviewExternalPr', t('field.reviewExternalPr')),
              switchField('approveExternalIssues', t('field.approveExternalIssues')),
              field('maxAwaitingApproval', t('field.maxAwaitingApproval'), { hint: t('field.maxAwaitingApprovalHint') }),
              h('p', { className: 'wsa-hint', style: { gridColumn: '1 / -1' } }, t('field.approveExternalIssuesHint')),
            ]),
            detailsGroup(t('panel.execution'), [
              field('maxConcurrency', t('field.maxConcurrency'), {}),
              field('retryLimit', t('field.retryLimit'), {}),
              field('agentPreset', t('field.agentPreset'), { kind: 'select', options: presetChoices.map(id => ({ value: id, label: id })) }),
              field('sessionTimeoutMs', t('field.sessionTimeoutMs'), { hint: t('field.sessionTimeoutMsHint'), durationMin: 1 }),
              field('worktreeDir', t('field.worktreeDir'), {}),
              h('div', { className: 'wsa-field-wide' }, modelFields),
            ]),
            detailsGroup(t('panel.release'), [
              switchField('reclaimWorktrees', t('field.reclaimWorktrees')),
              switchField('release', t('field.release')),
              h('p', { className: 'wsa-hint', style: { gridColumn: '1 / -1' } }, t('field.releaseHint')),
            ]),
            h('div', { className: 'wsa-section' },
              h('div', { className: 'wsa-rowhead' },
                h('div', { style: { flex: '1 1 auto' } }, switchRow(makeId(rowPrefix, 'bot'), row.bot, v => updateRow(index, 'bot', v), t('bot.enable'))),
                row.bot ? h(Button, { size: 'sm', variant: 'ghost', className: 'wsa-danger', disabled: !writable, onClick: () => updateRow(index, 'bot', false) }, t('field.botRemove')) : null,
              ),
              h('p', { className: 'wsa-hint' }, t('bot.hint')),
              row.bot ? h('div', { className: 'wsa-grid' },
                field('botId', t('field.botId'), { placeholder: 'my-dingtalk-bot' }),
                field('botPlatform', t('field.botPlatform'), { kind: 'select', options: PLATFORMS.map(p => ({ value: p, label: p })) }),
                field('clientId', t(row.botPlatform === 'ilink' ? 'field.clientIdIlink' : 'field.clientId'), { hint: t(`field.platformHint.${row.botPlatform === 'ilink' ? 'ilink' : 'dingtalk'}`) }),
                field('clientSecret', t(row.botPlatform === 'ilink' ? 'field.clientSecretIlink' : 'field.clientSecret'), { kind: 'secret' }),
                h('div', { className: 'wsa-field wsa-field-wide' }, switchRow(makeId(rowPrefix, 'botEnabled'), row.botEnabled, v => updateRow(index, 'botEnabled', v), t('field.botEnabled'))),
                row.botPlatform === 'ilink'
                  ? h(IlinkQrLogin, {
                    id: rowPrefix, call, t, alive,
                    onConfirmed: ({ ilinkBotId, botToken }) => patchRow(index, { clientId: ilinkBotId, clientSecret: botToken }),
                  })
                  : null,
              ) : null,
            ),
            workspaceId !== ''
              ? h(AuthorizationSection, {
                id: rowPrefix, workspaceId, state, authState: authGrants, call, t, alive,
                expanded: authExpanded, panelId: authPanelId,
                onToggle: () => { if (key !== undefined) toggleAuth(key) },
              })
              : h('p', { className: 'wsa-hint' }, t(status.ready === true ? 'auth.saveFirst' : 'auth.notReady')),
            ),
          )
        }),
      ))

    const tabBar = h('div', { className: 'wsa-tabs', role: 'tablist', 'aria-label': t('title') },
      ['overview', 'workspaces', 'settings'].map(key => h('button', {
        key,
        type: 'button',
        role: 'tab',
        className: 'wsa-tab',
        'aria-selected': tab === key ? 'true' : 'false',
        'data-tab': key,
        onClick: event => {
          setTab(key)
          const main = event?.currentTarget?.closest('.wsa-main')
          if (main) main.scrollTop = 0
        },
      }, t(`tab.${key}`))))

    // Refresh only reads status when the draft is dirty or on Overview, so
    // edits and the revision guarding them survive; a clean form is
    // reloaded together with the model catalog.
    const refresh = async () => {
      setRefreshing(true)
      setRefreshFailed(false)
      try {
        if (dirty || tab === 'overview') await refreshStatus()
        else { await load(); await loadCatalog() }
      } finally {
        if (alive.current) setRefreshing(false)
      }
    }
    const page = h('div', { className: 'wsa-page' },
      h('header', { className: 'wsa-header' },
        h('h2', { className: 'wsa-sr' }, t('title')),
        tabBar,
        h('div', { className: 'wsa-toolbar' },
          h(Button, { variant: 'ghost', className: 'wsa-refresh', disabled: busy, onClick: refresh,
            title: t('refresh'), 'aria-label': t('refresh'), 'aria-busy': refreshing },
            h(IconRefreshOutlineRegular, { size: 18 })),
          tab !== 'settings' ? h(Button, { variant: 'outline', className: 'wsa-add',
            title: t('workspaces.add'), 'aria-label': t('workspaces.add'), onClick: addRow, disabled: !writable || busy },
            h(IconPlusOutlineRegular, { size: 16 }), h('span', { className: 'wsa-add-label' }, t('workspaces.add'))) : null,
        ),
      ),
      refreshFailed ? h('p', { className: 'wsa-error', role: 'alert' }, t('panel.refreshError')) : null,
      !writable ? h('p', { className: 'wsa-notice', role: 'status' }, t('readOnly')) : null,
      saved ? h('p', { className: 'wsa-notice', role: 'status' }, saved === 'runtime' ? t('save.savedLive') : t('save.saved')) : null,
      saveError ? h('div', { className: 'wsa-notice wsa-notice-error', role: 'alert' },
        h('p', { style: { margin: 0 } }, saveError.code === 'superagent/invalid-config' ? t('save.invalid') : t('save.failed', { message: messageOf(saveError) })),
        issueMessages.length > 0 ? h('ul', { className: 'wsa-issues' }, issueMessages.map((message, i) => h('li', { key: i }, message))) : null,
        saveError.code === 'superagent/config-conflict'
          ? h(Button, { size: 'sm', variant: 'outline', style: { marginTop: 8 }, onClick: () => { setPhase('loading'); void load() } }, t('save.reload'))
          : null,
      ) : null,
      tab === 'overview' ? statusSection : null,
      tab === 'workspaces' ? workspacesSection : null,
      tab === 'settings'
        ? h('div', { className: 'wsa-preferences' }, pollSection, autoArchiveSection, promptsSection, updateSection) : null,
      h('div', { className: 'wsa-savebar', hidden: !dirty && !saving },
        h('p', { className: 'wsa-hint', role: 'status' }, dirty ? t('save.dirty') : t('save.clean')),
        h(Button, { size: 'sm', variant: 'outline', disabled: !dirty || saving, onClick: discard }, t('save.discard')),
        h(Button, { size: 'sm', variant: 'primary', disabled: !writable || !dirty || busy, onClick: () => { void save() } },
          saving ? t('save.saving') : t('save.save')),
      ),
    )

    return page
  }
}
