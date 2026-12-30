// @ts-nocheck
// The plugin's live configuration.
//
// DSH's Loader keeps the fields a Config marks `.volatile()` as stable
// references and commits a new value in place when a save changes nothing
// else, so a volatile-only save needs no plugin reload. `apply` therefore
// receives those fields as references, not as values: every runtime read goes
// through this module instead of a startup snapshot, so a saved change takes
// effect immediately (issue #218).
//
// A plain config (tests, older profiles) reads back unchanged, so the same
// accessors serve both shapes.
import { DEFAULT_SESSION_TIMEOUT_MS } from './session-lifecycle.ts'

// cosmokit tags its references with this registered symbol (cosmokit's
// `isVolatile`), which identifies them across ESM/CJS copies of the library
// without depending on it here.
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

/** Whether a resolved config value is a live reference rather than a value. */
export function isVolatileRef(value) {
  return typeof value === 'object' && value !== null && typeof value[VOLATILE_WRITE] === 'function'
}

/** The current value of a config field, reference or plain value alike. */
export function readLive(value) {
  if (!isVolatileRef(value)) return value
  try {
    return value.get()
  } catch {
    return undefined
  }
}

/** The per-workspace fields an operator can change without rebinding the workspace. */
export const WORKSPACE_POLICY_KEYS = [
  'maxConcurrency',
  'retryLimit',
  'agentPreset',
  'sessionTimeoutMs',
  'reviewExternalPr',
  'approveExternalIssues',
  'maxAwaitingApproval',
  'reclaimWorktrees',
  'release',
  'model',
]

/** The root-level fields a save can change without reloading the plugin. */
export const VOLATILE_CONFIG_KEYS = [
  'readinessPollMs',
  'pollIntervalMs',
  'autoArchiveSessions',
  'updateRegistry',
  'prompts',
  'workspacePolicy',
]

export const WORKSPACE_POLICY_DEFAULTS = {
  maxConcurrency: 2,
  retryLimit: 3,
  agentPreset: 'standard',
  sessionTimeoutMs: DEFAULT_SESSION_TIMEOUT_MS,
  reviewExternalPr: true,
  approveExternalIssues: true,
  maxAwaitingApproval: 20,
  reclaimWorktrees: true,
  release: true,
}

/** A runtime field's value: the policy entry's when set, else the row's. */
export function pickPolicyField(overrides, row, name) {
  return overrides?.[name] !== undefined ? overrides[name] : row?.[name]
}

/**
 * The runtime policy one workspace runs with: its `workspacePolicy` entry when
 * it has one, else the value its config row still carries (a config written
 * before the policy moved out of the rows), else the default.
 *
 * The result is exactly the stored `policy` shape: required fields are always
 * present and an unset optional flag is omitted (the runtime treats an absent
 * flag as its default), so a rewritten policy never keeps a stale override.
 * `maxAwaitingApproval` is the exception: admission compares it numerically
 * with `> 0`, so it is always written with its default when unset.
 */
export function mergeWorkspacePolicy(row, overrides) {
  const source = overrides && typeof overrides === 'object' ? overrides : {}
  const pick = name => pickPolicyField(source, row, name)
  const reviewExternalPr = pick('reviewExternalPr')
  const approveExternalIssues = pick('approveExternalIssues')
  // An unset cap must still be a number: admission compares it with `> 0`, so
  // an absent value would silently disable the awaiting-approval limit instead
  // of applying the documented default.
  const maxAwaitingApproval = pick('maxAwaitingApproval') ?? WORKSPACE_POLICY_DEFAULTS.maxAwaitingApproval
  const reclaimWorktrees = pick('reclaimWorktrees')
  const release = pick('release')
  // Only a complete pair selects a model, so a half-filled override is not a
  // model at all and the row's own pair (or none) still applies.
  const model = completeModel(source.model) ?? completeModel(row?.model)
  return {
    maxConcurrency: pick('maxConcurrency') ?? WORKSPACE_POLICY_DEFAULTS.maxConcurrency,
    retryLimit: pick('retryLimit') ?? WORKSPACE_POLICY_DEFAULTS.retryLimit,
    agentPreset: pick('agentPreset') ?? WORKSPACE_POLICY_DEFAULTS.agentPreset,
    sessionTimeoutMs: pick('sessionTimeoutMs') ?? WORKSPACE_POLICY_DEFAULTS.sessionTimeoutMs,
    ...(reviewExternalPr === false ? { reviewExternalPr: false } : {}),
    ...(approveExternalIssues === false ? { approveExternalIssues: false } : {}),
    maxAwaitingApproval,
    ...(reclaimWorktrees === false ? { reclaimWorktrees: false } : {}),
    ...(release === false ? { release: false } : {}),
    ...(model ? { model } : {}),
  }
}

/** A complete provider+model pair; a half-filled or empty one is not a model. */
export function completeModel(model) {
  return model !== null && typeof model === 'object'
    && typeof model.provider === 'string' && model.provider !== ''
    && typeof model.model === 'string' && model.model !== ''
    ? model
    : undefined
}

/** A duration field: a non-negative number of milliseconds, else its default. */
function milliseconds(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : fallback
}

/** A config without its volatile fields: everything a reload is needed for. */
function bindingPart(config) {
  if (config === null || typeof config !== 'object') return config
  const out = { ...config }
  for (const key of VOLATILE_CONFIG_KEYS) delete out[key]
  return out
}

/**
 * Structural equality of two config values, ignoring key order.
 *
 * This is the comparison the Loader makes (`cosmokit`'s strict `deepEqual`): an
 * absent key and a key set to `undefined` are the same, a `null` is not, and two
 * objects are equal whatever order their keys were written in. Key order matters
 * here because a profile file can be hand-edited, and a text comparison would
 * then report a restart the Loader will not perform.
 */
export function sameValue(a, b) {
  if (a === b) return true
  if (typeof a !== typeof b || typeof a !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((item, index) => sameValue(item, b[index]))
  }
  const keys = Object.keys({ ...a, ...b })
  return keys.every(key => sameValue(a[key], b[key]))
}

/**
 * What a save of `next` over `previous` costs: `'runtime'` when the two differ
 * only in volatile fields (the Loader commits them in place, no reload, no
 * interrupted work), else `'reload'`.
 *
 * The comparison mirrors the Loader, which reloads on any non-volatile
 * difference. A workspace row is entirely non-volatile, so rewriting a row —
 * including the one save that moves a row's runtime fields into
 * `workspacePolicy` — is a reload, and the page must say so.
 */
export function classifyConfigChange(previous, next) {
  return sameValue(bindingPart(previous), bindingPart(next)) ? 'runtime' : 'reload'
}

/**
 * A live view of one plugin instance's configuration.
 *
 * The accessors read the current value on every call, so a value the Loader
 * committed in place is used by the next operation that needs it. Nothing here
 * caches a value across calls: that is the whole point.
 */
export function createRuntimeConfig(config) {
  const read = key => readLive(config?.[key])
  const workspaces = () => (Array.isArray(config?.workspaces) ? config.workspaces : [])
  const workspacePolicy = () => {
    const value = read('workspacePolicy')
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
  }
  /**
   * The runtime policy overrides configured for one workspace path, with the
   * fields that mean nothing left out: Schemastery materializes an absent
   * nested object as `{}`, so a half-filled `model` is not a model and must not
   * shadow the row's own pair.
   */
  const policyOf = path => {
    const all = workspacePolicy()
    const entry = typeof path === 'string' ? all[path.trim()] : undefined
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return {}
    const out = {}
    for (const key of WORKSPACE_POLICY_KEYS) {
      const value = entry[key]
      if (value === undefined || value === null) continue
      if (key === 'model') {
        const model = completeModel(value)
        if (model) out.model = model
        continue
      }
      out[key] = value
    }
    return out
  }
  return {
    /** Every config row, in configured order (binding fields only). */
    workspaces,
    /** The raw `workspacePolicy` map, keyed by workspace path. */
    workspacePolicy,
    /** The policy overrides of one workspace path. */
    policyOf,
    /** The stored policy of one config row. */
    policyFor: row => mergeWorkspacePolicy(row, policyOf(row?.workspacePath)),
    /** Prompt overrides; an empty map means every prompt uses its default. */
    prompts: () => {
      const value = read('prompts')
      return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
    },
    /** How often the Git platform is polled; `0` disables polling. */
    pollIntervalMs: () => milliseconds(read('pollIntervalMs'), 60000),
    /** How often readiness and Epics are checked; `0` disables that timer (the reclaim timer then follows the poll interval). */
    readinessPollMs: () => milliseconds(read('readinessPollMs'), 60000),
    /** Whether idle plugin Sessions are archived hourly. */
    autoArchiveSessions: () => read('autoArchiveSessions') === true,
    /** The npm registry queried for the plugin's own update, if one is set. */
    updateRegistry: () => {
      const value = read('updateRegistry')
      return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
    },
    /**
     * A plain snapshot of the whole config, with every reference resolved: what
     * a consumer that is not the running plugin (the configuration page) reads.
     */
    snapshot: () => {
      const plain = { ...(config ?? {}) }
      for (const key of VOLATILE_CONFIG_KEYS) plain[key] = read(key)
      return plain
    },
  }
}
