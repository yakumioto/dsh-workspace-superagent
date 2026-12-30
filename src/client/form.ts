// @ts-nocheck
/**
 * Mapping between one Config value and the editable form state of the configuration page, plus the model-catalog helpers the model selector needs.
 */

import { formatDuration, parseDuration } from '../shared/duration.ts'

import { listText, parseList } from './util.ts'

// One option value carries both ids, like the DSH model selector, so a
// provider or model id may contain anything but NUL.
const MODEL_KEY_SEP = '\u0000'
export const modelKeyOf = (provider, model) => {
  const p = String(provider ?? '').trim()
  const m = String(model ?? '').trim()
  // A partial pair is kept as-is so a save still reports the Host's
  // "model requires both provider and model" instead of dropping it.
  return p === '' && m === '' ? '' : `${p}${MODEL_KEY_SEP}${m}`
}
export const splitModelKey = (key) => {
  const at = String(key).indexOf(MODEL_KEY_SEP)
  return at === -1 ? ['', ''] : [key.slice(0, at), key.slice(at + 1)]
}

/** The catalog entry for one provider/model pair, or undefined when it is stale. */
export function findCatalogModel(catalog, provider, model) {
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
export function orderedGroups(catalog) {
  const rank = id => { const at = PROVIDER_ORDER.indexOf(id); return at === -1 ? PROVIDER_ORDER.length : at }
  return [...(catalog?.groups ?? [])].sort((a, b) => rank(a.id) - rank(b.id))
}

/** One workspace row in the form; every field is a string/bool so input changes are simple. */
// A prompt that is unset or blank is shown with its built-in default so the
// operator can see and edit the effective text. A value equal to the
// default is not persisted as a custom override (see toConfig).
export function fromConfig(config, defaultPrompts) {
  const rows = Array.isArray(config?.workspaces) ? config.workspaces : []
  const promptOf = role => {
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

export function fromWorkspace(row) {
  const bot = row.bot && typeof row.bot === 'object' && row.bot.botId ? row.bot : null
  const proxy = row.proxy
  return {
    workspacePath: row.workspacePath ?? '',
    forge: row.forge ?? 'github',
    host: row.host ?? '',
    proxyUrl: typeof proxy === 'string' ? proxy : (typeof proxy?.url === 'string' ? proxy.url : ''),
    proxyNoProxy: proxy && typeof proxy === 'object' && typeof proxy.noProxy === 'string' ? proxy.noProxy : '',
    repository: row.repository ?? '',
    tokenRef: row.tokenRef ?? '',
    triggerLabels: listText(row.triggerLabels ?? []),
    allowedIdentities: listText(row.allowedIdentities ?? []),
    maxConcurrency: String(row.maxConcurrency ?? 2),
    retryLimit: String(row.retryLimit ?? 3),
    agentPreset: row.agentPreset ?? 'standard',
    baseBranch: row.baseBranch ?? 'main',
    worktreeDir: row.worktreeDir ?? '.worktrees',
    sessionTimeoutMs: formatDuration(Number(row.sessionTimeoutMs ?? 86400000)),
    reviewExternalPr: row.reviewExternalPr !== false,
    approveExternalIssues: row.approveExternalIssues !== false,
    maxAwaitingApproval: String(row.maxAwaitingApproval ?? 20),
    reclaimWorktrees: row.reclaimWorktrees !== false,
    release: row.release !== false,
    modelKey: modelKeyOf(row.model?.provider, row.model?.model),
    modelEffort: typeof row.model?.reasoningEffort === 'string' ? row.model.reasoningEffort : '',
    bot: bot !== null,
    botId: bot?.botId ?? '',
    botPlatform: bot?.platform ?? 'dingtalk',
    clientId: bot?.clientId ?? bot?.clientIdRef ?? '',
    clientSecret: bot?.clientSecret ?? bot?.clientSecretRef ?? '',
    botEnabled: bot?.enabled !== false,
  }
}

export function toConfig(form, defaultPrompts) {
  // A valid duration is saved as its millisecond integer; anything else is
  // passed through unchanged so the Host rejects it with a field error
  // instead of the panel silently storing NaN or a default.
  const durationValue = (text) => {
    const ms = parseDuration(text)
    return ms === null ? String(text ?? '').trim() : ms
  }
  const prompts = {}
  for (const role of ['worker', 'review', 'triage', 'task', 'im', 'release', 'epic']) {
    const value = form.prompts?.[role]
    if (typeof value !== 'string' || value.trim() === '') continue
    // The displayed default is not a custom override; omit it (and a
    // cleared prompt) so the runtime and future plugin versions keep using
    // the built-in default.
    if (value === defaultPrompts?.[role]) continue
    prompts[role] = value
  }
  const out = {
    pollIntervalMs: durationValue(form.pollIntervalMs),
    autoArchiveSessions: form.autoArchiveSessions === true,
    ...(Object.keys(prompts).length > 0 ? { prompts } : {}),
    workspaces: form.workspaces.map(row => {
      const next = {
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
