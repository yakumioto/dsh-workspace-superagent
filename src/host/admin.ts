// @ts-nocheck
// Operator configuration operations: the workspace rows are the operator's
// source of truth, and the browser page edits them as one complete draft.
//
// The module is transport-free: `handle(endpoint, payload)` returns the
// Connection RPC result shape; the plugin entry registers it on an
// authenticated channel and checks the caller's principal. Saving goes through
// `configEditor.edit`, so the normal Loader validation and plugin restart apply
// and a rejected configuration leaves the profile file untouched.
import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { Config } from '../config.ts'
import {
  WORKSPACE_POLICY_DEFAULTS,
  WORKSPACE_POLICY_KEYS,
  classifyConfigChange,
  completeModel,
  createRuntimeConfig,
  pickPolicyField,
} from './core/runtime-config.ts'
import { DEFAULT_PROMPTS, PROMPT_KEYS } from './core/worker-prompt.ts'
import { normalizeProxy } from './util/proxy.ts'
import { isCredentialReference, maskTokenValue } from './util/token-ref.ts'
import { parseDuration } from './util/duration.ts'
import { hostBaseUrl, isHttpUrl, normalizeHost } from './util/host.ts'

export const ADMIN_CHANNEL = '/workspace-superagent-admin'

const FORGES = ['github', 'gitlab', 'gitea', 'gitee']
const IM_PLATFORMS = ['dingtalk', 'ilink']

const DEFAULTS = {
  forge: 'github',
  ghCommand: 'gh',
  triggerLabels: [],
  baseBranch: 'main',
  worktreeDir: '.worktrees',
}

export class AdminError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'AdminError'
    this.code = code
    this.details = details
  }
}

/** Comparable revision of one raw plugin config (the UI's concurrency guard). */
export function revisionOf(value) {
  return createHash('sha256').update(JSON.stringify(value ?? {})).digest('hex').slice(0, 24)
}

const UPDATE_UNSUPPORTED = 'This install cannot update itself (not a Git source or npm version).'

function fail(code, message, details = {}) {
  return { ok: false, error: { code, message, details } }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function invalid(issues) {
  return new AdminError('superagent/invalid-config', 'The configuration has errors that need to be fixed.', { issues })
}

/** All credential references a config names, in stable order. */
function credentialRefs(config) {
  const refs = new Set()
  const add = ref => { if (typeof ref === 'string' && ref.trim() !== '') refs.add(ref) }
  for (const row of config.workspaces ?? []) {
    add(row.tokenRef)
  }
  return [...refs]
}

/**
 * The operator may type a duration (`30s`, `5m`, `1h`, `24h`, `1h30m`) or a
 * plain number of milliseconds; the same rules live in src/shared/duration.ts.
 */
function durationMessage(name) {
  const note = name === 'pollIntervalMs' ? ' (0 disables polling)' : ''
  return `${name} must be a duration such as 30s, 5m, 1h or 24h; a plain number is milliseconds${note}`
}

/**
 * Validate and normalize one browser draft against the current raw config.
 * The result is the complete raw config to persist: unknown top-level fields
 * survive, default-valued workspace fields are omitted (triggerLabels is
 * always written), and a field the page does not show keeps the value the raw
 * row carried.
 */
/** Drop obsolete top-level timeout keys: the Session timeout is per workspace. */
function dropTopLevelTimeouts(config) {
  for (const key of Object.keys(config)) {
    if (key.endsWith('TimeoutMs')) delete config[key]
  }
  return config
}

/** Keep only non-empty string prompt overrides for the known prompt keys. */
function cleanPromptOverrides(prompts) {
  const kept = {}
  for (const role of PROMPT_KEYS) {
    const value = prompts?.[role]
    if (typeof value === 'string' && value.trim() !== '') kept[role] = value
  }
  return kept
}

export function normalizeDraft(draft, current, { directoryExists = () => true } = {}) {
  const issues = []
  const next = dropTopLevelTimeouts({ ...(isObject(current) ? current : {}) })
  // Webhook-era keys are obsolete: an inbound route no longer exists, so a
  // save drops them instead of carrying them forward as unknown fields.
  // Copy the rows first: normalizeDraft must not mutate the caller's config.
  for (const key of ['webhookPath', 'giteaWebhookPath', 'gitlabWebhookPath']) delete next[key]
  if (Array.isArray(next.workspaces)) {
    next.workspaces = next.workspaces.map(row => {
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
      const out = {}
      for (const role of PROMPT_KEYS) {
        const value = prompts[role]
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

  const seenPaths = new Map()
  const seenBots = new Map()
  const workspaces = []
  const policies = {}
  const currentRows = Array.isArray(current?.workspaces) ? current.workspaces : []
  const currentByPath = new Map(currentRows
    .filter(row => isObject(row) && typeof row.workspacePath === 'string')
    .map(row => [row.workspacePath, row]))
  // A runtime field the draft does not name keeps the value the workspace runs
  // with today: its row's (a config written before the policy moved out of the
  // rows), else its `workspacePolicy` entry's. Both survive the migration save.
  const currentPolicy = currentWorkspacePolicy(current)
  // Masked previews let a draft that only moved a row to another workspace
  // keep the stored direct token instead of saving the preview as the token.
  const maskedTokenRefs = new Map()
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
    const currentRow = isObject(row) && typeof row.workspacePath === 'string' ? currentByPath.get(row.workspacePath) : undefined
    const entry = typeof row.workspacePath === 'string' ? currentPolicy[row.workspacePath.trim()] : undefined
    const normalized = normalizeWorkspaceRow(row, index, {
      issues, directoryExists, seenPaths, seenBots, currentRow,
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
      issues: [{ path: '', message: String(error?.message ?? error) }],
    })
  }
  return next
}

/** The stored `workspacePolicy` map of a raw config, keyed by workspace path. */
function currentWorkspacePolicy(config) {
  const value = config?.workspacePolicy
  return isObject(value) ? value : {}
}

/**
 * One workspace's runtime policy as the page edits it: every field resolved to
 * the value that workspace runs with, so the form shows a concrete value
 * instead of a default it would have to know about.
 */
function pageWorkspacePolicy(row, entry) {
  const policy = {}
  for (const name of WORKSPACE_POLICY_KEYS) {
    if (name === 'model') continue
    const stored = pickPolicyField(entry, row, name)
    policy[name] = stored !== undefined ? stored : WORKSPACE_POLICY_DEFAULTS[name]
  }
  const model = completeModel(entry?.model) ?? completeModel(row?.model)
  if (model) policy.model = { ...model }
  return policy
}

function normalizeWorkspaceRow(row, index, {
  issues, directoryExists, seenPaths, seenBots, currentRow, currentRowAt, currentPolicy, maskedTokenRefs = new Map(),
}) {
  const base = `workspaces.${index}`
  const field = name => `${base}.${name}`
  const push = (name, message) => issues.push({ path: field(name), message })

  // The value this workspace runs with today: its row's (a config written
  // before the policy moved out of the rows) or its policy entry's.
  const priorModel = completeModel(currentPolicy?.model) ?? completeModel(currentRow?.model)
  const priorOf = (name) => {
    const stored = pickPolicyField(currentPolicy, currentRow, name)
    return stored !== undefined ? stored : WORKSPACE_POLICY_DEFAULTS[name]
  }
  // A runtime field the draft does not carry keeps that value, so a save from a
  // page that does not show the field cannot silently reset it. A field the
  // draft carries is validated as before (a blank numeric input means default).
  const merged = { ...row }
  for (const name of WORKSPACE_POLICY_KEYS) {
    if (Object.hasOwn(merged, name)) continue
    const prior = name === 'model' ? priorModel : priorOf(name)
    if (prior !== undefined) merged[name] = prior
  }

  const required = (name) => {
    const value = row[name]
    if (typeof value !== 'string' || value.trim() === '') {
      push(name, `${name} is required`)
      return ''
    }
    return value.trim()
  }
  const optional = (name) => {
    const value = merged[name]
    if (value === undefined || value === null) return ''
    if (typeof value !== 'string') {
      push(name, `${name} must be a string`)
      return ''
    }
    return value.trim()
  }
  const integer = (name, fallback, min) => {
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
  const duration = (name, fallback, min) => {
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
  const bool = (name, fallback) => {
    const value = merged[name]
    if (value === undefined || value === null) return fallback
    if (typeof value !== 'boolean') {
      push(name, `${name} must be true or false`)
      return fallback
    }
    return value
  }
  const list = (name, fallback) => {
    const value = row[name]
    if (value === undefined || value === null) return fallback
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
      push(name, `${name} must be a list of strings`)
      return fallback
    }
    const out = []
    for (const item of value) {
      const trimmed = item.trim()
      if (trimmed !== '' && !out.includes(trimmed)) out.push(trimmed)
    }
    return out
  }

  const workspacePath = required('workspacePath')
  if (workspacePath !== '') {
    if (!isAbsolute(workspacePath)) push('workspacePath', 'workspacePath must be an absolute path')
    else if (!directoryExists(workspacePath)) push('workspacePath', `workspacePath is not an existing directory: ${workspacePath}`)
    if (seenPaths.has(workspacePath)) push('workspacePath', `workspacePath is also used by ${seenPaths.get(workspacePath)}`)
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
        const atIndex = typeof currentRowAt?.tokenRef === 'string' ? currentRowAt.tokenRef.trim() : ''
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
  let proxy
  if (row.proxy !== undefined && row.proxy !== null && !(typeof row.proxy === 'string' && row.proxy.trim() === '')) {
    try {
      proxy = normalizeProxy(row.proxy)
    } catch (error) {
      push('proxy', String(error?.message ?? error))
    }
  }

  let model
  const modelRow = isObject(merged.model) ? merged.model : {}
  const provider = typeof modelRow.provider === 'string' ? modelRow.provider.trim() : ''
  const modelName = typeof modelRow.model === 'string' ? modelRow.model.trim() : ''
  // A draft that names an effort sets it (empty clears it to the model
  // default). A draft without the field keeps an effort already recorded for
  // the same pair, and a different pair drops the stale effort.
  const sameModel = priorModel?.provider === provider && priorModel?.model === modelName
  const draftEffort = typeof modelRow.reasoningEffort === 'string' ? modelRow.reasoningEffort.trim() : ''
  const keepsCurrentEffort = !Object.hasOwn(modelRow, 'reasoningEffort')
    && sameModel && typeof priorModel?.reasoningEffort === 'string'
  const reasoningEffort = draftEffort !== ''
    ? draftEffort
    : keepsCurrentEffort ? priorModel.reasoningEffort.trim() : ''
  if ((modelRow.provider !== undefined && typeof modelRow.provider !== 'string') || (modelRow.model !== undefined && typeof modelRow.model !== 'string')) {
    push('model', 'model provider and model must be strings')
  } else if (provider !== '' || modelName !== '') {
    if (provider === '' || modelName === '') push('model', 'model requires both provider and model')
    else model = reasoningEffort === '' ? { provider, model: modelName } : { provider, model: modelName, reasoningEffort }
  }

  let bot
  const botRow = isObject(row.bot) ? row.bot : {}
  const botId = typeof botRow.botId === 'string' ? botRow.botId.trim() : ''
  if (isObject(row.bot) && botId === '') push('bot.botId', 'botId is required when a bot is bound')
  if (botId !== '') {
    const platform = typeof botRow.platform === 'string' && botRow.platform.trim() !== '' ? botRow.platform.trim() : 'dingtalk'
    if (!IM_PLATFORMS.includes(platform)) push('bot.platform', `platform must be one of: ${IM_PLATFORMS.join(', ')}`)
    // Credentials are the actual AppKey/AppSecret values. A draft that still
    // carries the legacy clientIdRef/clientSecretRef names (or a legacy row
    // echoing them) is read as the same values.
    const text = (...values) => {
      for (const value of values) if (typeof value === 'string' && value.trim() !== '') return value.trim()
      return ''
    }
    const clientId = text(botRow.clientId, botRow.clientIdRef)
    const clientSecret = text(botRow.clientSecret, botRow.clientSecretRef)
    if (clientId === '') push('bot.clientId', 'clientId is required when a bot is bound')
    if (clientSecret === '') push('bot.clientSecret', 'clientSecret is required when a bot is bound')
    const botKey = `${platform}:${botId}`
    if (seenBots.has(botKey)) push('bot.botId', `bot ${botId} is also bound to ${seenBots.get(botKey)}`)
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
  // root `workspacePolicy` map instead of the row: the schema admits a volatile
  // field only on a fixed path, never inside an array.
  const maxConcurrency = integer('maxConcurrency', WORKSPACE_POLICY_DEFAULTS.maxConcurrency, 1)
  const retryLimit = integer('retryLimit', WORKSPACE_POLICY_DEFAULTS.retryLimit, 0)
  const agentPreset = optional('agentPreset') || WORKSPACE_POLICY_DEFAULTS.agentPreset
  const sessionTimeoutMs = duration('sessionTimeoutMs', WORKSPACE_POLICY_DEFAULTS.sessionTimeoutMs, 1)
  const reviewExternalPr = bool('reviewExternalPr', WORKSPACE_POLICY_DEFAULTS.reviewExternalPr)
  const approveExternalIssues = bool('approveExternalIssues', WORKSPACE_POLICY_DEFAULTS.approveExternalIssues)
  const maxAwaitingApproval = integer('maxAwaitingApproval', WORKSPACE_POLICY_DEFAULTS.maxAwaitingApproval, 0)
  const reclaimWorktrees = bool('reclaimWorktrees', WORKSPACE_POLICY_DEFAULTS.reclaimWorktrees)
  const release = bool('release', WORKSPACE_POLICY_DEFAULTS.release)

  const out = { workspacePath, repository }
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
  const policy = {}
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

/**
 * Build the operator operations. Every collaborator is a function so the
 * admin surface sees the plugin's current service and Host state at call time.
 *
 * @param {object} options
 * @param {object} [options.config] resolved config of this plugin instance
 * @param {() => object} [options.rawConfig] the raw config the profile holds
 * @param {string | (() => string)} options.revision raw-config revision shown to the page
 * @param {() => boolean} [options.isWritable] whether configuration can be saved here
 * @param {() => object | undefined} [options.service] current SuperAgent service
 * @param {(change: (current: object) => object) => Promise<void>} [options.saveConfig]
 * @param {() => object[]} [options.workspaces] registered DSH workspaces
 * @param {() => Promise<object[]>} [options.presets] available agent presets
 * @param {(ref: string) => Promise<object | undefined>} [options.credentials] credential info lookup
 * @param {(path: string) => boolean} [options.directoryExists]
 * @param {object} [options.updater] plugin self-update status/check/apply
 */
export function createAdmin(options = {}) {
  const config = options.config ?? {}
  const rawOf = () => (typeof options.rawConfig === 'function' ? options.rawConfig() : config)
  const isWritable = () => (typeof options.isWritable === 'function' ? options.isWritable() === true : options.isWritable !== false)
  const directoryExists = options.directoryExists ?? ((path) => {
    try { return statSync(path).isDirectory() } catch { return false }
  })
  const serviceOf = () => {
    try { return options.service?.() } catch { return undefined }
  }
  const updaterOf = () => {
    try { return options.updater?.() ?? options.updater } catch { return undefined }
  }

  const ilinkQrOf = () => {
    try { return options.ilinkQr } catch { return undefined }
  }

  /** Start a WeChat iLink QR-code login: returns the QR image and a session id. */
  async function ilinkQrStart() {
    const login = ilinkQrOf()
    if (typeof login?.start !== 'function') return fail('superagent/not-ready', 'iLink QR login is not available.')
    try {
      const value = await login.start()
      return { ok: true, value }
    } catch (error) {
      return fail('superagent/ilink-qr-failed', `Could not get an iLink QR code: ${String(error?.message ?? error)}`)
    }
  }

  function ilinkSession(payload) {
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId.trim() : ''
    if (sessionId === '') return { error: fail('superagent/invalid-request', 'The request is missing its sessionId.') }
    const login = ilinkQrOf()
    if (typeof login?.status !== 'function') return { error: fail('superagent/not-ready', 'iLink QR login is not available.') }
    const value = login.status(sessionId)
    if (!value) return { error: fail('superagent/ilink-qr-unknown', 'This QR login session does not exist or has ended.') }
    return { login, sessionId, value }
  }

  async function ilinkQrStatus(payload) {
    const hit = ilinkSession(payload)
    if (hit.error) return hit.error
    return { ok: true, value: hit.value }
  }

  async function ilinkQrVerify(payload) {
    const hit = ilinkSession(payload)
    if (hit.error) return hit.error
    const code = typeof payload?.code === 'string' ? payload.code.trim() : ''
    if (code === '') return fail('superagent/invalid-request', 'The request is missing the verify code.')
    if (typeof hit.login.verify !== 'function') return fail('superagent/not-ready', 'iLink QR login is not available.')
    return { ok: true, value: hit.login.verify(hit.sessionId, code) }
  }

  async function ilinkQrCancel(payload) {
    const hit = ilinkSession(payload)
    if (hit.error) return hit.error
    if (typeof hit.login.cancel === 'function') hit.login.cancel(hit.sessionId)
    return { ok: true, value: { cancelled: true } }
  }

  /** The plugin's update snapshot; unsupported when no updater is wired. */
  function updateStatus() {
    const updater = updaterOf()
    try {
      const value = typeof updater?.status === 'function' ? updater.status() : undefined
      if (isObject(value)) return value
    } catch {}
    return { supported: false, available: false }
  }

  async function checkUpdate() {
    const updater = updaterOf()
    if (typeof updater?.check !== 'function') return fail('superagent/update-unsupported', UPDATE_UNSUPPORTED)
    try {
      return { ok: true, value: await updater.check() }
    } catch (error) {
      return fail('superagent/update-failed', String(error?.message ?? error))
    }
  }

  async function updatePlugin() {
    const updater = updaterOf()
    if (typeof updater?.update !== 'function') return fail('superagent/update-unsupported', UPDATE_UNSUPPORTED)
    let result
    try {
      result = await updater.update()
    } catch (error) {
      return fail('superagent/update-failed', String(error?.message ?? error))
    }
    if (result?.updated === true) {
      return { ok: true, value: { updated: true, current: result.current, latest: result.latest, reload: result.reload ?? null, status: updateStatus() } }
    }
    if (result?.reason === 'up-to-date') {
      return { ok: true, value: { updated: false, reason: 'up-to-date', status: updateStatus() } }
    }
    if (result?.reason === 'unsupported') {
      return fail('superagent/update-unsupported', UPDATE_UNSUPPORTED)
    }
    if (result?.reason === 'unchanged') {
      return fail('superagent/update-failed', 'The update command finished but the installed commit or version did not change.', { reason: 'unchanged' })
    }
    return fail('superagent/update-failed', result?.message ?? 'The plugin update failed.', { reason: result?.reason })
  }

  function status() {
    const service = serviceOf()
    if (!service) return { ready: false }
    try {
      const summary = service.status()
      // waiting_external waits for an external event; needs_human waits for an
      // operator decision (a failed or interrupted Run, an unknown outcome).
      // Both are listed so the operator can requeue them after checking the
      // side effects on the platform.
      const waitingTickets = typeof service.repo.ticketsOfState === 'function'
        ? service.repo.allBindings().flatMap(binding => ['waiting_external', 'needs_human'].flatMap(state =>
          service.repo.ticketsOfState(binding.workspaceId, state)))
          .filter(ticket => ticket.objectType === 'issue' || ticket.source?.kind === 'run')
          .map(ticket => ({
            ticketId: ticket.ticketId,
            workspaceId: ticket.workspaceId,
            state: ticket.state,
            objectType: ticket.objectType,
            number: ticket.number,
            repository: ticket.repository,
            title: ticket.title ?? '',
            waitReason: ticket.waitReason ?? '',
          }))
        : []
      // External Issues a maintainer still has to approve: the triage
      // conclusion is already on the Issue, the work Run waits for the
      // operator's decision in the panel.
      const bindingsById = new Map(service.repo.allBindings().map(binding => [binding.workspaceId, binding]))
      const awaitingApproval = typeof service.repo.ticketsOfState === 'function'
        ? service.repo.allBindings().flatMap(binding =>
          service.repo.ticketsOfState(binding.workspaceId, 'awaiting_approval'))
          .filter(ticket => ticket.objectType === 'issue')
          .map(ticket => {
            const binding = bindingsById.get(ticket.workspaceId)
            return {
              ticketId: ticket.ticketId,
              workspaceId: ticket.workspaceId,
              state: ticket.state,
              objectType: ticket.objectType,
              number: ticket.number,
              repository: ticket.repository,
              title: ticket.title ?? '',
              author: ticket.source?.actor ?? '',
              url: issueUrl(binding?.project, ticket),
              triage: {
                verdict: ticket.triage?.verdict ?? '',
                summary: ticket.triage?.summary ?? (ticket.waitReason ?? ''),
                at: ticket.triage?.at ?? '',
                commentUrl: ticket.triage?.url ?? '',
              },
            }
          })
        : []
      return {
        ready: true,
        epics: epicRows(service.repo),
        bindings: service.repo.allBindings().map(binding => ({
          workspaceId: binding.workspaceId,
          enabled: binding.enabled !== false,
          workspacePath: binding.workspacePath,
          repository: binding.project?.repository ?? '',
          forge: binding.project?.forge ?? 'github',
          host: binding.project?.host ?? '',
          activeRuns: service.repo.activeRuns(binding.workspaceId).length,
          queuedRuns: service.repo.queuedRuns(binding.workspaceId).length,
          grants: service.grantsOf ? service.grantsOf(binding.workspaceId) : [],
        })),
        bots: summary.bots ?? [],
        activeRuns: summary.activeRuns ?? 0,
        queuedRuns: summary.queuedRuns ?? 0,
        activeSessions: summary.activeSessions ?? 0,
        inbound: summary.inbound ?? { pending: 0, dispatched: 0, interrupted: 0, dead: 0 },
        waitingTickets,
        awaitingApproval,
      }
    } catch (error) {
      return { ready: false, error: String(error?.message ?? error) }
    }
  }

  /**
   * The Epic rows the panel renders: the stored plan plus the facts it does not
   * carry (the Epic Issue title and its link). A settled Epic sorts last so the
   * ones still moving stay on top; nothing here throws on a missing Epic table,
   * a missing binding or a Ticket that predates the plan.
   */
  function epicRows(repo) {
    if (typeof repo.allEpics !== 'function') return []
    const bindingsById = new Map((typeof repo.allBindings === 'function' ? repo.allBindings() : [])
      .map(binding => [binding.workspaceId, binding]))
    // A settled Epic keeps no work in flight, so it sorts below the live ones;
    // sort is stable, so each group keeps the repo's own order.
    const settled = epic => epic.state === 'done' || epic.state === 'cancelled'
    return [...repo.allEpics()]
      .sort((a, b) => Number(settled(a)) - Number(settled(b)))
      .map((epic) => {
        const ticket = typeof repo.tickets?.get === 'function' ? repo.tickets.get(epic.ticketId) : undefined
        return {
          epicId: epic.epicId,
          workspaceId: epic.workspaceId,
          ticketId: epic.ticketId,
          number: epic.number,
          repository: epic.repository,
          title: ticket?.title ?? '',
          state: epic.state,
          branch: epic.branch,
          baseBranch: epic.baseBranch,
          prNumber: epic.prNumber ?? null,
          prUrl: epic.prUrl ?? '',
          url: ticket ? issueUrl(bindingsById.get(epic.workspaceId)?.project, ticket) : '',
          subs: (Array.isArray(epic.subs) ? epic.subs : []).map(sub => ({
            key: sub.key,
            title: sub.title ?? '',
            state: sub.state,
            dependsOn: Array.isArray(sub.dependsOn) ? [...sub.dependsOn] : [],
            attempts: sub.attempts ?? 0,
            number: sub.number ?? null,
            prNumber: sub.prNumber ?? null,
            prUrl: sub.prUrl ?? '',
          })),
        }
      })
  }

  /** The human-facing Issue URL for the approval panel; empty when unknown. */
  function issueUrl(project, ticket) {
    const normalized = normalizeHost(String(project?.host ?? '').trim())
    const repository = String(project?.repository ?? ticket.repository ?? '').trim()
    if (!normalized || !repository) return ''
    const base = `${hostBaseUrl(normalized)}/${repository}`
    return project?.forge === 'gitlab' ? `${base}/-/issues/${ticket.number}` : `${base}/issues/${ticket.number}`
  }

  async function readOptions() {
    let workspaces = []
    let presets = []
    try {
      // Registry entities expose path/title as prototype getters, so copy the
      // plain fields the page needs before the RPC serializes the response.
      const list = (await options.workspaces?.()) ?? []
      workspaces = (Array.isArray(list) ? list : [])
        .filter(item => typeof item?.path === 'string' && item.path !== '')
        .map(item => ({
          id: item.id,
          path: item.path,
          title: typeof item.title === 'string' ? item.title : '',
        }))
    } catch { workspaces = [] }
    try { presets = (await options.presets?.()) ?? [] } catch { presets = [] }
    return { workspaces, presets }
  }

  /**
   * How each configured tokenRef is shown and reported to the page. A
   * credential reference stays readable and reports its resolution state; a
   * direct token counts as configured and only a masked preview is returned.
   */
  async function tokenRefViews() {
    const views = new Map()
    let credentials
    try { credentials = options.credentials } catch { credentials = undefined }
    for (const ref of credentialRefs(config)) {
      const value = ref.trim()
      if (isCredentialReference(value)) {
        let info
        try { info = await credentials?.(value) } catch { info = undefined }
        if (!info) {
          views.set(ref, { display: ref })
          continue
        }
        views.set(ref, {
          display: ref,
          credential: {
            configured: info.configured === true,
            ...(info.source === undefined ? {} : { source: String(info.source) }),
          },
        })
      } else {
        views.set(ref, {
          display: maskTokenValue(value),
          credential: { configured: true },
        })
      }
    }
    return views
  }

  function credentialsFor(views) {
    const out = {}
    for (const view of views.values()) {
      if (view.credential !== undefined) out[view.display] = { ...view.credential }
    }
    return out
  }

  async function describe() {
    const raw = rawOf()
    const views = await tokenRefViews()
    return {
      config: configForPage(views),
      revision: typeof options.revision === 'function' ? options.revision() : (options.revision ?? revisionOf(raw)),
      writable: isWritable(),
      options: await readOptions(),
      credentials: credentialsFor(views),
      status: status(),
      defaultPrompts: { ...DEFAULT_PROMPTS },
      update: updateStatus(),
    }
  }

  /** The config the page edits, without obsolete timeout/prompt keys. */
  function configForPage(views) {
    // The resolved config holds volatile fields as references, which do not
    // serialize: read their current values out before copying.
    const runtime = createRuntimeConfig(config)
    const copy = JSON.parse(JSON.stringify(runtime.snapshot()))
    if (!isObject(copy)) return copy
    dropTopLevelTimeouts(copy)
    if (isObject(copy.prompts)) copy.prompts = cleanPromptOverrides(copy.prompts)
    const storedPolicy = currentWorkspacePolicy(copy)
    if (Array.isArray(copy.workspaces)) {
      for (const row of copy.workspaces) {
        if (!isObject(row)) continue
        if (typeof row.tokenRef === 'string' && views.has(row.tokenRef)) {
          row.tokenRef = views.get(row.tokenRef).display
        }
        // The form reads a workspace's runtime fields off its row, but the
        // schema only admits them in the root `workspacePolicy` map (a volatile
        // field cannot sit inside an array). Present each workspace's resolved
        // policy in its row — where the form edits it — and leave the map out of
        // this view so there is exactly one place the page reads a value from.
        // `normalizeDraft` projects them back into the map on save.
        const path = typeof row.workspacePath === 'string' ? row.workspacePath : ''
        Object.assign(row, pageWorkspacePolicy(row, storedPolicy[path.trim()]))
      }
    }
    delete copy.workspacePolicy
    return copy
  }

  async function save(payload) {
    if (!isWritable()) return fail('superagent/not-writable', 'Configuration cannot be saved in this profile.')
    if (!isObject(payload)) return fail('superagent/invalid-request', 'The request must be a JSON object.')
    const { revision, config: draft } = payload
    if (typeof revision !== 'string' || revision === '') {
      return fail('superagent/invalid-request', 'The request is missing its configuration revision.')
    }
    if (!isObject(draft)) return fail('superagent/invalid-request', 'The request is missing the configuration.')
    if (typeof options.saveConfig !== 'function') {
      return fail('superagent/not-writable', 'Configuration cannot be saved in this profile.')
    }
    try {
      // What the save wrote, and what the Loader will do with it: a change
      // confined to volatile fields is committed in place, anything else
      // reloads the plugin.
      let applied
      await options.saveConfig((current) => {
        if (revisionOf(current) !== revision) {
          throw new AdminError('superagent/config-conflict', 'The configuration changed in another place. Reload the page and apply this edit again.')
        }
        const next = normalizeDraft(draft, current, { directoryExists })
        applied = classifyConfigChange(current, next)
        return next
      })
      return { ok: true, value: { saved: true, applied: applied ?? 'reload' } }
    } catch (error) {
      if (error instanceof AdminError) return fail(error.code, error.message, error.details)
      return fail('superagent/save-failed', String(error?.message ?? error))
    }
  }

  async function requeue(payload) {
    if (!isObject(payload) || typeof payload.ticketId !== 'string' || payload.ticketId === '') {
      return fail('superagent/invalid-request', 'The request is missing its ticketId.')
    }
    const service = serviceOf()
    if (!service || typeof service.requeueTicket !== 'function') {
      return fail('superagent/not-ready', 'The SuperAgent service is not running.')
    }
    const result = await service.requeueTicket(payload.ticketId)
    if (!result?.admit) {
      const code = result?.reason === 'ticket-missing' ? 'superagent/ticket-missing' : 'superagent/requeue-refused'
      return fail(code, `Cannot requeue this ticket: ${String(result?.reason ?? 'unknown')}`, { reason: result?.reason })
    }
    return { ok: true, value: { requeued: true, ticketId: result.ticketId, runId: result.runId } }
  }

  async function review(payload) {
    if (!isObject(payload) || typeof payload.ticketId !== 'string' || payload.ticketId === '') {
      return fail('superagent/invalid-request', 'The request is missing its ticketId.')
    }
    const service = serviceOf()
    if (!service || typeof service.reviewTicket !== 'function') {
      return fail('superagent/not-ready', 'The SuperAgent service is not running.')
    }
    const result = await service.reviewTicket(payload.ticketId)
    if (!result?.admit) {
      const code = result?.reason === 'ticket-missing' ? 'superagent/ticket-missing' : 'superagent/review-refused'
      return fail(code, `Cannot start a review for this ticket: ${String(result?.reason ?? 'unknown')}`, { reason: result?.reason })
    }
    return { ok: true, value: { reviewed: true, ticketId: result.ticketId, runId: result.runId } }
  }

  async function approve(payload) {
    if (!isObject(payload) || typeof payload.ticketId !== 'string' || payload.ticketId === '') {
      return fail('superagent/invalid-request', 'The request is missing its ticketId.')
    }
    const service = serviceOf()
    if (!service || typeof service.approveTicket !== 'function') {
      return fail('superagent/not-ready', 'The SuperAgent service is not running.')
    }
    const result = await service.approveTicket(payload.ticketId)
    if (!result?.admit) {
      const code = result?.reason === 'ticket-missing' ? 'superagent/ticket-missing' : 'superagent/approve-refused'
      return fail(code, `Cannot approve this ticket: ${String(result?.reason ?? 'unknown')}`, { reason: result?.reason })
    }
    return { ok: true, value: { approved: true, ticketId: result.ticketId, runId: result.runId } }
  }

  async function reject(payload) {
    if (!isObject(payload) || typeof payload.ticketId !== 'string' || payload.ticketId === '') {
      return fail('superagent/invalid-request', 'The request is missing its ticketId.')
    }
    const service = serviceOf()
    if (!service || typeof service.rejectTicket !== 'function') {
      return fail('superagent/not-ready', 'The SuperAgent service is not running.')
    }
    const result = await service.rejectTicket(payload.ticketId)
    if (!result?.admit) {
      const code = result?.reason === 'ticket-missing' ? 'superagent/ticket-missing' : 'superagent/reject-refused'
      return fail(code, `Cannot reject this ticket: ${String(result?.reason ?? 'unknown')}`, { reason: result?.reason })
    }
    return { ok: true, value: { rejected: true, ticketId: result.ticketId } }
  }

  /** Add a grant from a pairing code shown in chat (owner-only admin RPC). */
  async function authorize(payload) {
    if (!isObject(payload)) return fail('superagent/invalid-request', 'The request must be a JSON object.')
    const code = typeof payload.code === 'string' ? payload.code.trim() : ''
    if (code === '') return fail('superagent/invalid-request', 'The request is missing the authorization code.')
    const workspaceId = typeof payload.workspaceId === 'string' ? payload.workspaceId.trim() : ''
    if (payload.workspaceId !== undefined && workspaceId === '') {
      return fail('superagent/invalid-request', 'The request is missing its workspaceId.')
    }
    const service = serviceOf()
    if (!service?.authorizeCode) return fail('superagent/not-ready', 'The SuperAgent service is not running.')
    const result = await service.authorizeCode(code, workspaceId === '' ? undefined : { workspaceId })
    if (!result.ok) {
      const messages = {
        invalid: 'The authorization code is invalid.',
        unknown: 'The authorization code is unknown.',
        used: 'The authorization code has already been used.',
        expired: 'The authorization code has expired. Send the bot another message to get a new code.',
        'workspace-mismatch': 'The authorization code belongs to another workspace.',
      }
      return fail(`superagent/code-${result.reason}`, messages[result.reason] ?? 'The authorization code was rejected.')
    }
    return { ok: true, value: { grant: result.grant } }
  }

  /** Remove one grant by id. */
  async function revokeGrant(payload) {
    if (!isObject(payload)) return fail('superagent/invalid-request', 'The request must be a JSON object.')
    const grantId = typeof payload.grantId === 'string' ? payload.grantId.trim() : ''
    if (grantId === '') return fail('superagent/invalid-request', 'The request is missing its grantId.')
    const workspaceId = typeof payload.workspaceId === 'string' ? payload.workspaceId.trim() : ''
    if (payload.workspaceId !== undefined && workspaceId === '') {
      return fail('superagent/invalid-request', 'The request is missing its workspaceId.')
    }
    const service = serviceOf()
    if (!service?.revokeGrant) return fail('superagent/not-ready', 'The SuperAgent service is not running.')
    if (workspaceId !== '') {
      const inWorkspace = typeof service.grantsOf === 'function'
        && service.grantsOf(workspaceId).some(grant => grant.grantId === grantId)
      if (!inWorkspace) return fail('superagent/unknown-grant', 'No such grant.')
    }
    const removed = await service.revokeGrant(grantId)
    if (!removed) return fail('superagent/unknown-grant', 'No such grant.')
    return { ok: true, value: { removed: true } }
  }

  async function handle(endpoint, payload) {
    try {
      if (endpoint === 'describe') return { ok: true, value: await describe() }
      if (endpoint === 'status') return { ok: true, value: status() }
      if (endpoint === 'save') return await save(payload)
      if (endpoint === 'requeue') return await requeue(payload)
      if (endpoint === 'review') return await review(payload)
      if (endpoint === 'approve') return await approve(payload)
      if (endpoint === 'reject') return await reject(payload)
      if (endpoint === 'authorize') return await authorize(payload)
      if (endpoint === 'revokeGrant') return await revokeGrant(payload)
      if (endpoint === 'checkUpdate') return await checkUpdate()
      if (endpoint === 'updatePlugin') return await updatePlugin()
      if (endpoint === 'ilinkQrStart') return await ilinkQrStart()
      if (endpoint === 'ilinkQrStatus') return await ilinkQrStatus(payload)
      if (endpoint === 'ilinkQrVerify') return await ilinkQrVerify(payload)
      if (endpoint === 'ilinkQrCancel') return await ilinkQrCancel(payload)
      return fail('superagent/unknown-endpoint', `Unknown endpoint: ${String(endpoint)}`)
    } catch (error) {
      if (error instanceof AdminError) return fail(error.code, error.message, error.details)
      return fail('superagent/internal', String(error?.message ?? error))
    }
  }

  return { handle, describe, status, save, authorize, revokeGrant, checkUpdate, updatePlugin }
}

/**
 * The authenticated Connection RPC handler: only the owner peer may read or
 * change the configuration.
 */
export function createAdminRpc(admin, { log } = {}) {
  return async (endpoint, payload, _signal, peer) => {
    if (peer?.principal?.kind !== 'owner') {
      return fail('superagent/forbidden', 'Configuration requires owner access.')
    }
    try {
      return await admin.handle(endpoint, payload)
    } catch (error) {
      if (log) log(`admin ${endpoint} failed: ${String(error?.message ?? error)}`)
      return fail('superagent/internal', String(error?.message ?? error))
    }
  }
}

/**
 * Register the admin RPC channel on the Host Connection.
 *
 * DSH 0.3.x's `connection.rpc.handle` mounts the channel on the WebServer of
 * the Context that reads `rpc`. DSH 0.2.2 resolves `webServer` on the
 * Connection service's own context instead, which does not inject it, and
 * throws `cannot get property "webServer" without inject`;
 * `connection.register(scope, ...)` takes the injected scope explicitly and
 * works on both versions.
 */
export function registerAdminChannel(scope, channel, handler) {
  try {
    return scope.connection.rpc.handle(channel, handler)
  } catch (error) {
    if (typeof scope.connection.register !== 'function') throw error
    return scope.connection.register(scope, channel, handler)
  }
}
