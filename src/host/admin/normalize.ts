// Draft normalization: the one save path of the configuration page.
//
// The page edits the whole config as one draft, so `normalizeDraft` validates
// that draft field by field and returns the complete raw config to persist:
// unknown top-level fields survive, default-valued workspace fields are
// omitted (`triggerLabels` is always written), and a field the page does not
// show keeps the value the raw row carried.
//
// The runtime fields of a workspace are projected into the root
// `workspacePolicy` map instead of staying on the row: the map is the one place
// the page writes a workspace's runtime half, and the runtime merges it over the
// row when it reads.
import { isAbsolute } from 'node:path'
import { Config } from '../../config.ts'
import {
  WORKSPACE_POLICY_DEFAULTS,
  WORKSPACE_POLICY_KEYS,
  completeModel,
  pickPolicyField,
} from '../core/runtime-config.ts'
import type { PolicyName } from '../core/runtime-config.ts'
import { PROMPT_KEYS } from '../core/worker-prompt.ts'
import { normalizeProxy } from '../util/proxy.ts'
import type { NormalizedProxy } from '../util/proxy.ts'
import { maskTokenValue } from '../util/token-ref.ts'
import { parseDuration } from '../util/duration.ts'
import { isHttpUrl, normalizeHost } from '../util/host.ts'
import { AdminError, errorMessage, invalid, isObject } from './errors.ts'
import type { AdminIssue } from './errors.ts'

/** A raw plugin config: the schema's fields plus whatever else the profile holds. */
export type RawConfig = Record<string, unknown>

/** A workspace's runtime policy as the page edits it, resolved to concrete values. */
export type PageWorkspacePolicy = Record<string, unknown>

/** The forges a workspace row may name. */
export const FORGES: readonly string[] = ['github', 'gitlab', 'gitea', 'gitee']

/** The IM platforms one workspace's bot may run on. */
export const IM_PLATFORMS: readonly string[] = ['dingtalk', 'ilink']

/** The values a workspace field falls back to when neither the draft nor the row names one. */
interface AdminDefaults {
  forge: string
  ghCommand: string
  triggerLabels: readonly string[]
  baseBranch: string
  worktreeDir: string
}

const DEFAULTS: AdminDefaults = {
  forge: 'github',
  ghCommand: 'gh',
  triggerLabels: [],
  baseBranch: 'main',
  worktreeDir: '.worktrees',
}

/** A provider+model pair as a saved policy records it, effort included. */
interface StoredModel {
  provider: string
  model: string
  reasoningEffort?: string
}

/** A bound IM bot, as a saved row records it. */
interface StoredBot {
  botId: string
  platform: string
  clientId: string
  clientSecret: string
  enabled: boolean
}

/** One workspace row as the page submits it: any field may be missing or mistyped. */
type DraftRow = Record<string, unknown>

/** A stored row known to name its workspace path: the key a draft is matched by. */
type PathNamedRow = DraftRow & { workspacePath: string }

/** Where a row's runtime values came from: its policy entry, its row, or the default. */
interface RowPriorValues {
  currentRow: DraftRow | undefined
  currentPolicy: DraftRow | undefined
}

/**
 * The complete provider+model pair a stored value names, with the effort an
 * earlier save recorded. A non-string effort is no effort.
 */
function storedModel(value: unknown): StoredModel | undefined {
  const model = completeModel(value)
  if (model === undefined) return undefined
  const effort = isObject(value) && typeof value.reasoningEffort === 'string' ? value.reasoningEffort : undefined
  return effort === undefined
    ? { provider: model.provider, model: model.model }
    : { provider: model.provider, model: model.model, reasoningEffort: effort }
}

/** All credential references a config names, in stable order. */
export function credentialRefs(config: unknown): string[] {
  const refs = new Set<string>()
  const add = (ref: unknown): void => { if (typeof ref === 'string' && ref.trim() !== '') refs.add(ref) }
  const rows = isObject(config) && Array.isArray(config.workspaces) ? config.workspaces : []
  for (const row of rows) add(isObject(row) ? row.tokenRef : undefined)
  return [...refs]
}

/**
 * The operator may type a duration (`30s`, `5m`, `1h`, `24h`, `1h30m`) or a
 * plain number of milliseconds; the same rules live in src/shared/duration.ts.
 */
function durationMessage(name: string): string {
  const note = name === 'pollIntervalMs' ? ' (0 disables polling)' : ''
  return `${name} must be a duration such as 30s, 5m, 1h or 24h; a plain number is milliseconds${note}`
}

/** Drop obsolete top-level timeout keys: the Session timeout is per workspace. */
export function dropTopLevelTimeouts(config: RawConfig): RawConfig {
  for (const key of Object.keys(config)) {
    if (key.endsWith('TimeoutMs')) delete config[key]
  }
  return config
}

/** Keep only non-empty string prompt overrides for the known prompt keys. */
export function cleanPromptOverrides(prompts: unknown): Partial<Record<string, string>> {
  const kept: Partial<Record<string, string>> = {}
  for (const role of PROMPT_KEYS) {
    const value = isObject(prompts) ? prompts[role] : undefined
    if (typeof value === 'string' && value.trim() !== '') kept[role] = value
  }
  return kept
}

/** The stored `workspacePolicy` map of a raw config, keyed by workspace path. */
export function currentWorkspacePolicy(config: unknown): Record<string, unknown> {
  const value = isObject(config) ? config.workspacePolicy : undefined
  return isObject(value) ? value : {}
}

/**
 * One workspace's runtime policy as the page edits it: every field resolved to
 * the value that workspace runs with, so the form shows a concrete value
 * instead of a default it would have to know about.
 */
export function pageWorkspacePolicy(row: unknown, entry: unknown): PageWorkspacePolicy {
  const source = isObject(row) ? row : {}
  const overrides = isObject(entry) ? entry : undefined
  const policy: PageWorkspacePolicy = {}
  for (const name of WORKSPACE_POLICY_KEYS) {
    if (name === 'model') continue
    const stored = pickPolicyField(overrides, source, name)
    policy[name] = stored !== undefined ? stored : WORKSPACE_POLICY_DEFAULTS[name]
  }
  const model = completeModel(overrides?.model) ?? completeModel(source.model)
  if (model) policy.model = { ...model }
  return policy
}

/** Validate and normalize one browser draft against the current raw config. */
export interface NormalizeDraftOptions {
  /** Whether a configured directory exists on this host; a missing one is an issue. */
  directoryExists?: (path: string) => boolean
}

/**
 * The complete raw config one draft persists.
 *
 * Throws `AdminError` with the field issues the page marks when anything the
 * draft names is invalid, or when the result does not pass `Config`.
 */
export function normalizeDraft(
  draft: DraftRow,
  current: unknown,
  { directoryExists = () => true }: NormalizeDraftOptions = {},
): RawConfig {
  const issues: AdminIssue[] = []
  const next = dropTopLevelTimeouts({ ...(isObject(current) ? current : {}) })
  // Webhook-era keys are obsolete: an inbound route no longer exists, so a
  // save drops them instead of carrying them forward as unknown fields.
  // Copy the rows first: normalizeDraft must not mutate the caller's config.
  for (const key of ['webhookPath', 'giteaWebhookPath', 'gitlabWebhookPath']) delete next[key]
  if (Array.isArray(next.workspaces)) {
    next.workspaces = next.workspaces.map((row) => {
      if (!isObject(row)) return row
      const copy = { ...row }
      delete copy.webhookSecretRef
      delete copy.webhookSigningTokenRef
      return copy
    })
  }

  if (Object.hasOwn(draft, 'pollIntervalMs')) {
    const value = draft.pollIntervalMs
    const number = parseDuration(value)
    if (number === null) {
      issues.push({ path: 'pollIntervalMs', message: durationMessage('pollIntervalMs') })
    } else {
      next.pollIntervalMs = number
    }
  }

  if (Object.hasOwn(draft, 'autoArchiveSessions')) {
    const value = draft.autoArchiveSessions
    if (typeof value !== 'boolean') {
      issues.push({ path: 'autoArchiveSessions', message: 'autoArchiveSessions must be a boolean' })
    } else if (value) {
      next.autoArchiveSessions = true
    } else {
      delete next.autoArchiveSessions
    }
  }

  if (Object.hasOwn(draft, 'prompts')) {
    const prompts = draft.prompts
    if (prompts === null || typeof prompts !== 'object' || Array.isArray(prompts)) {
      issues.push({ path: 'prompts', message: 'prompts must be an object' })
    } else {
      const out: Partial<Record<string, string>> = {}
      for (const role of PROMPT_KEYS) {
        const value = (prompts as DraftRow)[role]
        if (value === undefined || value === null) continue
        if (typeof value !== 'string') {
          issues.push({ path: `prompts.${role}`, message: `prompts.${role} must be a string` })
          continue
        }
        // An empty/whitespace value means "use the plugin default".
        if (value.trim() !== '') out[role] = value
      }
      if (Object.keys(out).length > 0) next.prompts = out
      else delete next.prompts
    }
  }
  if (isObject(next.prompts)) {
    const kept = cleanPromptOverrides(next.prompts)
    if (Object.keys(kept).length > 0) next.prompts = kept
    else delete next.prompts
  }

  if (!Array.isArray(draft.workspaces)) {
    issues.push({ path: 'workspaces', message: 'workspaces must be a list' })
    throw invalid(issues)
  }

  const seenPaths = new Map<string, string>()
  const seenBots = new Map<string, string>()
  const workspaces: DraftRow[] = []
  const policies: Record<string, Record<string, unknown>> = {}
  const currentRows = isObject(current) && Array.isArray(current.workspaces) ? current.workspaces : []
  const currentByPath = new Map<string, DraftRow>(currentRows
    .filter((row): row is PathNamedRow => isObject(row) && typeof row.workspacePath === 'string')
    .map(row => [row.workspacePath, row]))
  // A runtime field the draft does not name keeps the value the workspace runs
  // with today: its row's (a config written before the policy moved out of the
  // rows), else its `workspacePolicy` entry's. Both survive the migration save.
  const currentPolicy = currentWorkspacePolicy(current)
  // Masked previews let a draft that only moved a row to another workspace
  // keep the stored direct token instead of saving the preview as the token.
  const maskedTokenRefs = new Map<string, string[]>()
  for (const row of currentRows) {
    if (!isObject(row) || typeof row.tokenRef !== 'string' || row.tokenRef.trim() === '') continue
    const raw = row.tokenRef.trim()
    const mask = maskTokenValue(raw)
    const values = maskedTokenRefs.get(mask) ?? []
    if (!values.includes(raw)) values.push(raw)
    maskedTokenRefs.set(mask, values)
  }
  draft.workspaces.forEach((row, index) => {
    if (!isObject(row)) {
      issues.push({ path: `workspaces.${index}`, message: 'a workspace must be an object' })
      return
    }
    const currentRow = typeof row.workspacePath === 'string' ? currentByPath.get(row.workspacePath) : undefined
    const entry = typeof row.workspacePath === 'string' ? currentPolicy[row.workspacePath.trim()] : undefined
    const normalized = normalizeWorkspaceRow(row, index, {
      issues,
      directoryExists,
      seenPaths,
      seenBots,
      currentRow,
      currentRowAt: currentRows[index],
      currentPolicy: isObject(entry) ? entry : undefined,
      maskedTokenRefs,
    })
    workspaces.push(normalized.row)
    // A runtime value equal to its default is not written: the runtime uses the
    // default anyway, and a rewrite must not leave a stale override behind.
    if (Object.keys(normalized.policy).length > 0) policies[normalized.row.workspacePath] = normalized.policy
  })
  next.workspaces = workspaces
  // Rebuild the map from the rows the draft submitted, so a removed workspace
  // does not keep its entry.
  if (Object.keys(policies).length > 0) next.workspacePolicy = policies
  else delete next.workspacePolicy

  if (issues.length > 0) throw invalid(issues)
  try {
    Config(next)
  } catch (error) {
    throw new AdminError('superagent/invalid-config', 'The configuration does not pass validation.', {
      issues: [{ path: '', message: errorMessage(error) }],
    })
  }
  return next
}

/** The caches and lookups one draft's workspace rows are normalized against. */
interface NormalizeRowContext extends RowPriorValues {
  issues: AdminIssue[]
  directoryExists: (path: string) => boolean
  seenPaths: Map<string, string>
  seenBots: Map<string, string>
  /** The row the previous config held for this same workspace path. */
  currentRow: DraftRow | undefined
  /** The row at this same position in the previous config. */
  currentRowAt: unknown
  maskedTokenRefs?: Map<string, string[]>
}

/** One normalized row and the runtime policy overrides it contributes. */
interface NormalizedRow {
  row: DraftRow & { workspacePath: string }
  policy: Record<string, unknown>
}

function normalizeWorkspaceRow(row: DraftRow, index: number, {
  issues,
  directoryExists,
  seenPaths,
  seenBots,
  currentRow,
  currentRowAt,
  currentPolicy,
  maskedTokenRefs = new Map(),
}: NormalizeRowContext): NormalizedRow {
  const base = `workspaces.${index}`
  const field = (name: string): string => `${base}.${name}`
  const push = (name: string, message: string): void => { issues.push({ path: field(name), message }) }

  // The value this workspace runs with today: its row's (a config written
  // before the policy moved out of the rows) or its policy entry's.
  const priorModel = storedModel(currentPolicy?.model) ?? storedModel(currentRow?.model)
  const priorOf = (name: Exclude<PolicyName, 'model'>): unknown => {
    const stored = pickPolicyField(currentPolicy, currentRow, name)
    return stored !== undefined ? stored : WORKSPACE_POLICY_DEFAULTS[name]
  }
  // A runtime field the draft does not carry keeps that value, so a save from a
  // page that does not show the field cannot silently reset it. A field the
  // draft carries is validated as before (a blank numeric input means default).
  const merged: DraftRow = { ...row }
  for (const name of WORKSPACE_POLICY_KEYS) {
    if (Object.hasOwn(merged, name)) continue
    const prior = name === 'model' ? priorModel : priorOf(name)
    if (prior !== undefined) merged[name] = prior
  }

  const required = (name: string): string => {
    const value = row[name]
    if (typeof value !== 'string' || value.trim() === '') {
      push(name, `${name} is required`)
      return ''
    }
    return value.trim()
  }
  const optional = (name: string): string => {
    const value = merged[name]
    if (value === undefined || value === null) return ''
    if (typeof value !== 'string') {
      push(name, `${name} must be a string`)
      return ''
    }
    return value.trim()
  }
  const integer = (name: string, fallback: number, min: number): number => {
    const value = merged[name]
    if (value === undefined || value === null) return fallback
    if (typeof value !== 'number' && typeof value !== 'string') {
      push(name, `${name} must be a whole number`)
      return fallback
    }
    if (typeof value === 'string' && value.trim() === '') {
      push(name, `${name} must be a whole number`)
      return fallback
    }
    const number = typeof value === 'number' ? value : Number(value.trim())
    if (!Number.isInteger(number) || number < min) {
      push(name, `${name} must be a whole number >= ${min}`)
      return fallback
    }
    return number
  }
  const duration = (name: string, fallback: number, min: number): number => {
    const value = merged[name]
    if (value === undefined || value === null) return fallback
    const number = parseDuration(value)
    if (number === null) {
      push(name, durationMessage(name))
      return fallback
    }
    if (number < min) {
      push(name, `${name} must be a duration of at least ${min} ms`)
      return fallback
    }
    return number
  }
  const bool = (name: string, fallback: boolean): boolean => {
    const value = merged[name]
    if (value === undefined || value === null) return fallback
    if (typeof value !== 'boolean') {
      push(name, `${name} must be true or false`)
      return fallback
    }
    return value
  }
  const list = (name: string, fallback: string[]): string[] => {
    const value = row[name]
    if (value === undefined || value === null) return fallback
    if (!Array.isArray(value)) {
      push(name, `${name} must be a list of strings`)
      return fallback
    }
    const items: unknown[] = value
    if (!items.every((item): item is string => typeof item === 'string')) {
      push(name, `${name} must be a list of strings`)
      return fallback
    }
    const out: string[] = []
    for (const item of items) {
      const trimmed = item.trim()
      if (trimmed !== '' && !out.includes(trimmed)) out.push(trimmed)
    }
    return out
  }

  const workspacePath = required('workspacePath')
  if (workspacePath !== '') {
    if (!isAbsolute(workspacePath)) push('workspacePath', 'workspacePath must be an absolute path')
    else if (!directoryExists(workspacePath)) push('workspacePath', `workspacePath is not an existing directory: ${workspacePath}`)
    const seenAt = seenPaths.get(workspacePath)
    if (seenAt !== undefined) push('workspacePath', `workspacePath is also used by ${seenAt}`)
    else seenPaths.set(workspacePath, `workspaces.${index}`)
  }
  const repository = required('repository')
  const forge = optional('forge') || DEFAULTS.forge
  if (!FORGES.includes(forge)) push('forge', 'forge must be github, gitlab, gitea, or gitee')
  const rawHost = optional('host')
  const normalizedHost = normalizeHost(rawHost)
  if (normalizedHost === null) {
    push('host', 'host must be a host[:port][/path] with an optional http:// or https:// scheme')
  }
  const host = normalizedHost ?? ''
  // The runtime defaults github.com and gitlab.com; gitea and gitee have no default host.
  if ((forge === 'gitea' || forge === 'gitee') && rawHost === '') push('host', `host is required for ${forge}`)
  // apiUrl is no longer editable from the page: a draft without the key keeps
  // the stored override (an explicit empty value clears it). Only a value the
  // draft supplies is validated, so a legacy value can still be saved away.
  const currentApiUrl = typeof currentRow?.apiUrl === 'string' ? currentRow.apiUrl.trim() : ''
  const draftApiUrl = Object.hasOwn(row, 'apiUrl') ? optional('apiUrl') : undefined
  const apiUrl = draftApiUrl === undefined ? currentApiUrl : draftApiUrl
  if (draftApiUrl !== undefined && draftApiUrl !== '' && !isHttpUrl(draftApiUrl)) {
    push('apiUrl', 'apiUrl must be an http:// or https:// URL')
  }
  const draftTokenRef = optional('tokenRef')
  const currentTokenRef = typeof currentRow?.tokenRef === 'string' ? currentRow.tokenRef.trim() : ''
  // The page only sees a masked preview of a direct token; submitting that
  // preview unchanged keeps the stored value instead of saving the mask.
  let tokenRef = draftTokenRef
  if (draftTokenRef !== '') {
    if (currentTokenRef !== '' && draftTokenRef === maskTokenValue(currentTokenRef)) {
      tokenRef = currentTokenRef
    } else {
      const candidates = maskedTokenRefs.get(draftTokenRef)
      if (candidates?.length === 1) tokenRef = candidates[0]
      else if (candidates !== undefined) {
        const atIndex = isObject(currentRowAt) && typeof currentRowAt.tokenRef === 'string' ? currentRowAt.tokenRef.trim() : ''
        if (atIndex !== '' && draftTokenRef === maskTokenValue(atIndex)) tokenRef = atIndex
      }
    }
  }
  // A field the page does not show keeps the value the existing raw row
  // carries: `ghCommand` is not part of the form.
  const draftGh = optional('ghCommand')
  const currentGh = typeof currentRow?.ghCommand === 'string' ? currentRow.ghCommand.trim() : ''
  const ghCommand = draftGh || currentGh || DEFAULTS.ghCommand
  const triggerLabels = list('triggerLabels', [...DEFAULTS.triggerLabels])
  const allowedIdentities = list('allowedIdentities', [])
  const baseBranch = optional('baseBranch') || DEFAULTS.baseBranch
  const worktreeDir = optional('worktreeDir') || DEFAULTS.worktreeDir
  let proxy: NormalizedProxy | undefined
  if (row.proxy !== undefined && row.proxy !== null && !(typeof row.proxy === 'string' && row.proxy.trim() === '')) {
    try {
      proxy = normalizeProxy(row.proxy)
    } catch (error) {
      push('proxy', errorMessage(error))
    }
  }

  let model: StoredModel | undefined
  const modelRow: DraftRow = isObject(merged.model) ? merged.model : {}
  const provider = typeof modelRow.provider === 'string' ? modelRow.provider.trim() : ''
  const modelName = typeof modelRow.model === 'string' ? modelRow.model.trim() : ''
  // A draft that names an effort sets it (empty clears it to the model
  // default). A draft without the field keeps an effort already recorded for
  // the same pair, and a different pair drops the stale effort.
  const sameModel = priorModel?.provider === provider && priorModel?.model === modelName
  const draftEffort = typeof modelRow.reasoningEffort === 'string' ? modelRow.reasoningEffort.trim() : ''
  const keptEffort = !Object.hasOwn(modelRow, 'reasoningEffort') && sameModel ? priorModel?.reasoningEffort : undefined
  const reasoningEffort = draftEffort !== ''
    ? draftEffort
    : typeof keptEffort === 'string' ? keptEffort.trim() : ''
  if ((modelRow.provider !== undefined && typeof modelRow.provider !== 'string') || (modelRow.model !== undefined && typeof modelRow.model !== 'string')) {
    push('model', 'model provider and model must be strings')
  } else if (provider !== '' || modelName !== '') {
    if (provider === '' || modelName === '') push('model', 'model requires both provider and model')
    else model = reasoningEffort === '' ? { provider, model: modelName } : { provider, model: modelName, reasoningEffort }
  }

  let bot: StoredBot | undefined
  const botRow: DraftRow = isObject(row.bot) ? row.bot : {}
  const botId = typeof botRow.botId === 'string' ? botRow.botId.trim() : ''
  if (isObject(row.bot) && botId === '') push('bot.botId', 'botId is required when a bot is bound')
  if (botId !== '') {
    const platform = typeof botRow.platform === 'string' && botRow.platform.trim() !== '' ? botRow.platform.trim() : 'dingtalk'
    if (!IM_PLATFORMS.includes(platform)) push('bot.platform', `platform must be one of: ${IM_PLATFORMS.join(', ')}`)
    // Credentials are the actual AppKey/AppSecret values. A draft that still
    // carries the legacy clientIdRef/clientSecretRef names (or a legacy row
    // echoing them) is read as the same values.
    const text = (...values: unknown[]): string => {
      for (const value of values) if (typeof value === 'string' && value.trim() !== '') return value.trim()
      return ''
    }
    const clientId = text(botRow.clientId, botRow.clientIdRef)
    const clientSecret = text(botRow.clientSecret, botRow.clientSecretRef)
    if (clientId === '') push('bot.clientId', 'clientId is required when a bot is bound')
    if (clientSecret === '') push('bot.clientSecret', 'clientSecret is required when a bot is bound')
    const botKey = `${platform}:${botId}`
    const boundAt = seenBots.get(botKey)
    if (boundAt !== undefined) push('bot.botId', `bot ${botId} is also bound to ${boundAt}`)
    else seenBots.set(botKey, base)
    bot = {
      botId,
      platform,
      clientId,
      clientSecret,
      enabled: typeof botRow.enabled === 'boolean' ? botRow.enabled : true,
    }
  }

  // The runtime fields are normalized exactly as before, then written to the
  // root `workspacePolicy` map instead of the row: that map is where a save
  // records a workspace's runtime half, and the runtime merges it over the row.
  const maxConcurrency = integer('maxConcurrency', WORKSPACE_POLICY_DEFAULTS.maxConcurrency, 1)
  const retryLimit = integer('retryLimit', WORKSPACE_POLICY_DEFAULTS.retryLimit, 0)
  const agentPreset = optional('agentPreset') || WORKSPACE_POLICY_DEFAULTS.agentPreset
  const sessionTimeoutMs = duration('sessionTimeoutMs', WORKSPACE_POLICY_DEFAULTS.sessionTimeoutMs, 1)
  const reviewExternalPr = bool('reviewExternalPr', WORKSPACE_POLICY_DEFAULTS.reviewExternalPr)
  const approveExternalIssues = bool('approveExternalIssues', WORKSPACE_POLICY_DEFAULTS.approveExternalIssues)
  const maxAwaitingApproval = integer('maxAwaitingApproval', WORKSPACE_POLICY_DEFAULTS.maxAwaitingApproval, 0)
  const reclaimWorktrees = bool('reclaimWorktrees', WORKSPACE_POLICY_DEFAULTS.reclaimWorktrees)
  const release = bool('release', WORKSPACE_POLICY_DEFAULTS.release)

  const out: DraftRow & { workspacePath: string } = { workspacePath, repository }
  if (forge !== DEFAULTS.forge) out.forge = forge
  if (host !== '' && !(forge === 'github' && host === 'github.com')) out.host = host
  if (apiUrl !== '') out.apiUrl = apiUrl
  if (tokenRef !== '') out.tokenRef = tokenRef
  if (ghCommand !== DEFAULTS.ghCommand) out.ghCommand = ghCommand
  out.triggerLabels = triggerLabels
  if (allowedIdentities.length > 0) out.allowedIdentities = allowedIdentities
  if (baseBranch !== DEFAULTS.baseBranch) out.baseBranch = baseBranch
  if (worktreeDir !== DEFAULTS.worktreeDir) out.worktreeDir = worktreeDir
  if (proxy !== undefined) out.proxy = proxy
  if (bot !== undefined) out.bot = bot

  // Only a value that differs from its default is written: the runtime applies
  // the default anyway, and an unchanged rewrite must not leave a stale
  // override behind.
  const policy: Record<string, unknown> = {}
  if (maxConcurrency !== WORKSPACE_POLICY_DEFAULTS.maxConcurrency) policy.maxConcurrency = maxConcurrency
  if (retryLimit !== WORKSPACE_POLICY_DEFAULTS.retryLimit) policy.retryLimit = retryLimit
  if (agentPreset !== WORKSPACE_POLICY_DEFAULTS.agentPreset) policy.agentPreset = agentPreset
  if (sessionTimeoutMs !== WORKSPACE_POLICY_DEFAULTS.sessionTimeoutMs) policy.sessionTimeoutMs = sessionTimeoutMs
  if (reviewExternalPr !== WORKSPACE_POLICY_DEFAULTS.reviewExternalPr) policy.reviewExternalPr = reviewExternalPr
  if (approveExternalIssues !== WORKSPACE_POLICY_DEFAULTS.approveExternalIssues) policy.approveExternalIssues = approveExternalIssues
  if (maxAwaitingApproval !== WORKSPACE_POLICY_DEFAULTS.maxAwaitingApproval) policy.maxAwaitingApproval = maxAwaitingApproval
  if (reclaimWorktrees !== WORKSPACE_POLICY_DEFAULTS.reclaimWorktrees) policy.reclaimWorktrees = reclaimWorktrees
  if (release !== WORKSPACE_POLICY_DEFAULTS.release) policy.release = release
  if (model !== undefined) policy.model = model
  return { row: out, policy }
}
