/**
 * Mapping between one Config value and the editable form state of the configuration page, plus the model-catalog helpers the model selector needs.
 */

import { formatDuration, parseDuration } from '../shared/duration.ts'
import type { ConfigInput, ConfigRow, ModelCatalog, ModelGroup, ModelEntry } from './types.ts'

import { listText, parseList } from './util.ts'

/** The prompt roles the page edits, in the order the settings tab shows them. */
export const PROMPT_ROLES = ['worker', 'review', 'triage', 'task', 'im', 'release', 'epic'] as const

/** One editable prompt role. */
export type PromptRole = (typeof PROMPT_ROLES)[number]

/** The prompts of one draft: every role, so a cleared one is an empty string. */
export type PromptForm = Record<PromptRole, string>

/**
 * One workspace row in the form. Every editable value is a string or a
 * boolean, because that is what an input carries; `fromWorkspace` fills it in
 * and `toConfig` turns it back into a Config row.
 */
export interface WorkspaceForm {
  workspacePath: string
  forge: string
  host: string
  proxyUrl: string
  proxyNoProxy: string
  repository: string
  tokenRef: string
  triggerLabels: string
  allowedIdentities: string
  maxConcurrency: string
  retryLimit: string
  agentPreset: string
  baseBranch: string
  worktreeDir: string
  sessionTimeoutMs: string
  reviewExternalPr: boolean
  approveExternalIssues: boolean
  maxAwaitingApproval: string
  reclaimWorktrees: boolean
  release: boolean
  modelKey: string
  modelEffort: string
  bot: boolean
  botId: string
  botPlatform: string
  clientId: string
  clientSecret: string
  botEnabled: boolean
}

/** The whole draft the page edits and one save submits. */
export interface FormState {
  pollIntervalMs: string
  autoArchiveSessions: boolean
  prompts: PromptForm
  workspaces: WorkspaceForm[]
}

/** One option of a `<select>`: a value with its label. */
export interface OptionEntry {
  value: string
  label: string
}

/**
 * One optgroup of a `<select>`: a named set of entries. It has no value of its
 * own, which is what tells it apart from a single entry when rendering.
 */
export interface OptionGroup {
  /** The group's identity in the option list; its label stands in when absent. */
  key?: string
  label: string
  options: OptionEntry[]
}

/** A select's choices, in render order: single entries and grouped ones. */
export type Option = OptionEntry | OptionGroup

// One option value carries both ids, like the DSH model selector, so a
// provider or model id may contain anything but NUL.
const MODEL_KEY_SEP = '\u0000'
export const modelKeyOf = (provider: unknown, model: unknown): string => {
  const p = String(provider ?? '').trim()
  const m = String(model ?? '').trim()
  // A partial pair is kept as-is so a save still reports the Host's
  // "model requires both provider and model" instead of dropping it.
  return p === '' && m === '' ? '' : `${p}${MODEL_KEY_SEP}${m}`
}
export const splitModelKey = (key: unknown): [string, string] => {
  const text = String(key)
  const at = text.indexOf(MODEL_KEY_SEP)
  return at === -1 ? ['', ''] : [text.slice(0, at), text.slice(at + 1)]
}

/** The catalog entry for one provider/model pair, or undefined when it is stale. */
export function findCatalogModel(catalog: ModelCatalog | null | undefined, provider: string, model: string): { group: ModelGroup; model: ModelEntry } | undefined {
  for (const group of catalog?.groups ?? []) {
    if (group.id !== provider) continue
    const hit = (group.models ?? []).find(candidate => candidate.id === model)
    if (hit) return { group, model: hit }
  }
  return undefined
}

// Same provider order as DSH's own model selector: the two DeepSeek routes
// first, the rest in catalog order.
const PROVIDER_ORDER = ['deepseek-account', 'deepseek-official']
export function orderedGroups(catalog: ModelCatalog | null | undefined): ModelGroup[] {
  const rank = (id: string): number => { const at = PROVIDER_ORDER.indexOf(id); return at === -1 ? PROVIDER_ORDER.length : at }
  return [...(catalog?.groups ?? [])].sort((a, b) => rank(a.id) - rank(b.id))
}

/** One workspace row in the form; every field is a string/bool so input changes are simple. */
// A prompt that is unset or blank is shown with its built-in default so the
// operator can see and edit the effective text. A value equal to the
// default is not persisted as a custom override (see toConfig).
export function fromConfig(config: ConfigInput | null | undefined, defaultPrompts: Record<string, string> | undefined): FormState {
  const rows: ConfigRow[] = Array.isArray(config?.workspaces) ? config.workspaces as ConfigRow[] : []
  const promptOf = (role: PromptRole): string => {
    const value = config?.prompts?.[role]
    if (typeof value === 'string' && value.trim() !== '') return value
    return typeof defaultPrompts?.[role] === 'string' ? defaultPrompts[role] : ''
  }
  return {
    pollIntervalMs: formatDuration(Number(config?.pollIntervalMs ?? 60000)),
    autoArchiveSessions: config?.autoArchiveSessions === true,
    prompts: {
      worker: promptOf('worker'),
      review: promptOf('review'),
      triage: promptOf('triage'),
      task: promptOf('task'),
      im: promptOf('im'),
      release: promptOf('release'),
      epic: promptOf('epic'),
    },
    workspaces: rows.map(row => fromWorkspace(row)),
  }
}

export function fromWorkspace(row: ConfigRow): WorkspaceForm {
  const bot = row.bot && typeof row.bot === 'object' && row.bot.botId ? row.bot : null
  const proxy = row.proxy
  const proxyObject = proxy && typeof proxy === 'object' ? proxy as { url?: unknown; noProxy?: unknown } : null
  // A stored value is used as-is when it is a string (an empty one included),
  // and the fallback stands in when it is absent or of another shape: the raw
  // config is whatever the profile holds, not a value the schema has cleaned.
  const text = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback)
  // A renamed field reads the new name first and the old one second, so a row
  // written before the rename still fills the form.
  const firstText = (...values: unknown[]): string => values.find((value): value is string => typeof value === 'string') ?? ''
  const model = row.model && typeof row.model === 'object' ? row.model : null
  return {
    workspacePath: text(row.workspacePath),
    forge: text(row.forge, 'github'),
    host: text(row.host),
    proxyUrl: typeof proxy === 'string' ? proxy : text(proxyObject?.url),
    proxyNoProxy: text(proxyObject?.noProxy),
    repository: text(row.repository),
    tokenRef: text(row.tokenRef),
    triggerLabels: listText(row.triggerLabels ?? []),
    allowedIdentities: listText(row.allowedIdentities ?? []),
    maxConcurrency: String(row.maxConcurrency ?? 2),
    retryLimit: String(row.retryLimit ?? 3),
    agentPreset: text(row.agentPreset, 'standard'),
    baseBranch: text(row.baseBranch, 'main'),
    worktreeDir: text(row.worktreeDir, '.worktrees'),
    sessionTimeoutMs: formatDuration(Number(row.sessionTimeoutMs ?? 86400000)),
    reviewExternalPr: row.reviewExternalPr !== false,
    approveExternalIssues: row.approveExternalIssues !== false,
    maxAwaitingApproval: String(row.maxAwaitingApproval ?? 20),
    reclaimWorktrees: row.reclaimWorktrees !== false,
    release: row.release !== false,
    modelKey: modelKeyOf(model?.provider, model?.model),
    modelEffort: text(model?.reasoningEffort),
    bot: bot !== null,
    botId: text(bot?.botId),
    botPlatform: text(bot?.platform, 'dingtalk'),
    // A row written before the direct-credential rename carries the reference
    // names; the direct value wins, and the reference stands in when the
    // direct one is absent.
    clientId: firstText(bot?.clientId, bot?.clientIdRef),
    clientSecret: firstText(bot?.clientSecret, bot?.clientSecretRef),
    botEnabled: bot?.enabled !== false,
  }
}

/** One workspace row of the Config a save submits; absent fields stay absent. */
interface ConfigOutRow {
  workspacePath: string
  forge: string
  host: string
  repository: string
  tokenRef: string
  triggerLabels: string[]
  allowedIdentities: string[]
  maxConcurrency: string | undefined
  retryLimit: string | undefined
  agentPreset: string
  baseBranch: string
  worktreeDir: string
  sessionTimeoutMs: string | number
  reviewExternalPr: boolean
  approveExternalIssues: boolean
  maxAwaitingApproval: string | undefined
  reclaimWorktrees: boolean
  release: boolean
  proxy?: { url: string; noProxy?: string }
  model?: { provider: string; model: string; reasoningEffort: string }
  bot?: { botId: string; platform: string; clientId: string; clientSecret: string; enabled: boolean }
}

/** The Config draft one save submits. */
export interface ConfigDraft {
  pollIntervalMs: string | number
  autoArchiveSessions: boolean
  prompts?: Partial<Record<PromptRole, string>>
  workspaces: ConfigOutRow[]
}

export function toConfig(form: FormState, defaultPrompts: Record<string, string> | undefined): ConfigDraft {
  // A valid duration is saved as its millisecond integer; anything else is
  // passed through unchanged so the Host rejects it with a field error
  // instead of the panel silently storing NaN or a default.
  const durationValue = (text: string): string | number => {
    const ms = parseDuration(text)
    return ms === null ? String(text ?? '').trim() : ms
  }
  const prompts: Partial<Record<PromptRole, string>> = {}
  for (const role of PROMPT_ROLES) {
    const value = form.prompts?.[role]
    if (typeof value !== 'string' || value.trim() === '') continue
    // The displayed default is not a custom override; omit it (and a
    // cleared prompt) so the runtime and future plugin versions keep using
    // the built-in default.
    if (value === defaultPrompts?.[role]) continue
    prompts[role] = value
  }
  const out: ConfigDraft = {
    pollIntervalMs: durationValue(form.pollIntervalMs),
    autoArchiveSessions: form.autoArchiveSessions === true,
    ...(Object.keys(prompts).length > 0 ? { prompts } : {}),
    workspaces: form.workspaces.map(row => {
      const next: ConfigOutRow = {
        workspacePath: row.workspacePath.trim(),
        forge: row.forge,
        host: row.host.trim(),
        repository: row.repository.trim(),
        tokenRef: row.tokenRef.trim(),
        triggerLabels: parseList(row.triggerLabels),
        allowedIdentities: parseList(row.allowedIdentities),
        maxConcurrency: row.maxConcurrency.trim() === '' ? undefined : row.maxConcurrency.trim(),
        retryLimit: row.retryLimit.trim() === '' ? undefined : row.retryLimit.trim(),
        agentPreset: row.agentPreset.trim(),
        baseBranch: row.baseBranch.trim(),
        worktreeDir: row.worktreeDir.trim(),
        sessionTimeoutMs: durationValue(row.sessionTimeoutMs),
        reviewExternalPr: row.reviewExternalPr,
        approveExternalIssues: row.approveExternalIssues,
        maxAwaitingApproval: row.maxAwaitingApproval.trim() === '' ? undefined : row.maxAwaitingApproval.trim(),
        reclaimWorktrees: row.reclaimWorktrees,
        release: row.release,
      }
      if (row.proxyUrl.trim() !== '') {
        next.proxy = {
          url: row.proxyUrl.trim(),
          ...(row.proxyNoProxy.trim() !== '' ? { noProxy: row.proxyNoProxy.trim() } : {}),
        }
      }
      if (row.modelKey !== '') {
        const [provider, model] = splitModelKey(row.modelKey)
        // The effort field is always sent: an empty value means the
        // model's default, which must clear a previously saved effort.
        next.model = { provider, model, reasoningEffort: row.modelEffort.trim() }
      }
      if (row.bot) {
        next.bot = {
          botId: row.botId.trim(),
          platform: row.botPlatform,
          clientId: row.clientId.trim(),
          clientSecret: row.clientSecret.trim(),
          enabled: row.botEnabled,
        }
      }
      return next
    }),
  }
  return out
}
