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
const VOLATILE_WRITE: unique symbol = Symbol.for('cosmokit.volatile.write')

/** A config field the Loader keeps as a stable reference and commits in place. */
export interface VolatileRef<T = unknown> {
  [VOLATILE_WRITE]: (value: T) => void
  get(): T
}

/** A provider + model pair, as configured. */
export interface ModelConfig {
  provider: string
  model: string
}

/** The policy field names an operator can change without rebinding the workspace. */
export type PolicyName =
  | 'maxConcurrency'
  | 'retryLimit'
  | 'agentPreset'
  | 'sessionTimeoutMs'
  | 'reviewExternalPr'
  | 'approveExternalIssues'
  | 'maxAwaitingApproval'
  | 'reclaimWorktrees'
  | 'release'
  | 'model'

/**
 * A policy override map, or a legacy workspace row still carrying runtime
 * fields: any subset of the policy fields. Other binding fields of a row may
 * sit alongside them and are ignored by the policy merge.
 */
export interface PolicyOverride {
  maxConcurrency?: number
  retryLimit?: number
  agentPreset?: string
  sessionTimeoutMs?: number
  reviewExternalPr?: boolean
  approveExternalIssues?: boolean
  maxAwaitingApproval?: number
  reclaimWorktrees?: boolean
  release?: boolean
  model?: Partial<ModelConfig>
  workspacePath?: string
  repository?: string
  [key: string]: unknown
}

/** One configured workspace row: its binding fields plus legacy runtime fields. */
export interface WorkspaceRow extends PolicyOverride {
  workspacePath?: string
  repository?: string
}

/** One workspace's runtime policy, resolved: required fields present, unset flags omitted. */
export interface WorkspacePolicy {
  maxConcurrency: number
  retryLimit: number
  agentPreset: string
  sessionTimeoutMs: number
  reviewExternalPr?: boolean
  approveExternalIssues?: boolean
  maxAwaitingApproval: number
  reclaimWorktrees?: boolean
  release?: boolean
  model?: ModelConfig
}

/** Every policy field that is always present, with its default. */
export type WorkspacePolicyDefaults = Required<Omit<WorkspacePolicy, 'model'>>

/**
 * The plugin config as the runtime reads it. Values may be plain or volatile
 * references (that is what `readLive` resolves), so each field is `unknown`.
 */
export interface RuntimeConfigInput {
  workspaces?: readonly WorkspaceRow[]
  workspacePolicy?: unknown
  prompts?: unknown
  pollIntervalMs?: unknown
  readinessPollMs?: unknown
  autoArchiveSessions?: unknown
  updateRegistry?: unknown
  [key: string]: unknown
}

/** The live view of one plugin instance's configuration. */
export interface RuntimeConfig {
  /** Every config row, in configured order (binding fields only). */
  workspaces(): readonly WorkspaceRow[]
  /** The raw `workspacePolicy` map, keyed by workspace path. */
  workspacePolicy(): Record<string, unknown>
  /** The policy overrides of one workspace path. */
  policyOf(path: unknown): PolicyOverride
  /** The stored policy of one config row. */
  policyFor(row: PolicyOverride | null | undefined): WorkspacePolicy
  /** Prompt overrides; an empty map means every prompt uses its default. */
  prompts(): Record<string, unknown>
  /** How often the Git platform is polled; `0` disables polling. */
  pollIntervalMs(): number
  /** How often readiness and Epics are checked; `0` disables that timer (the reclaim timer then follows the poll interval). */
  readinessPollMs(): number
  /** Whether idle plugin Sessions are archived hourly. */
  autoArchiveSessions(): boolean
  /** The npm registry queried for the plugin's own update, if one is set. */
  updateRegistry(): string | undefined
  /**
   * A plain snapshot of the whole config, with every reference resolved: what
   * a consumer that is not the running plugin (the configuration page) reads.
   */
  snapshot(): Record<string, unknown>
}

/** Whether property reads are meaningful on a value: any non-null object, never an array. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a value is an object of any kind (an array included). */
function isObject(value: unknown): value is Record<PropertyKey, unknown> {
  return typeof value === 'object' && value !== null
}

/** Whether a resolved config value is a live reference rather than a value. */
export function isVolatileRef(value: unknown): value is VolatileRef {
  return isObject(value) && typeof value[VOLATILE_WRITE] === 'function'
}

/** The current value of a config field, reference or plain value alike. */
export function readLive(value: unknown): unknown {
  if (!isVolatileRef(value)) return value
  try {
    return value.get()
  } catch {
    return undefined
  }
}

/** The per-workspace fields an operator can change without rebinding the workspace. */
export const WORKSPACE_POLICY_KEYS: readonly PolicyName[] = [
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
export const VOLATILE_CONFIG_KEYS: readonly string[] = [
  'readinessPollMs',
  'pollIntervalMs',
  'autoArchiveSessions',
  'updateRegistry',
  'prompts',
  'workspacePolicy',
]

export const WORKSPACE_POLICY_DEFAULTS: WorkspacePolicyDefaults = {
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
export function pickPolicyField<K extends PolicyName>(
  overrides: PolicyOverride | null | undefined,
  row: PolicyOverride | null | undefined,
  name: K,
): PolicyOverride[K] | undefined {
  const override = overrides?.[name]
  return override !== undefined ? override : row?.[name]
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
export function mergeWorkspacePolicy(
  row: PolicyOverride | null | undefined,
  overrides: PolicyOverride | null | undefined,
): WorkspacePolicy {
  // An override map must be an object: a null/primitive is no override at all.
  const source: PolicyOverride = overrides && typeof overrides === 'object' ? overrides : {}
  const pick = <K extends PolicyName>(name: K) => pickPolicyField(source, row, name)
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

/** Whether a value is a complete provider+model pair. */
function isModel(model: unknown): model is ModelConfig {
  if (!isRecord(model)) return false
  return typeof model.provider === 'string' && model.provider !== ''
    && typeof model.model === 'string' && model.model !== ''
}

/** A complete provider+model pair; a half-filled or empty one is not a model. */
export function completeModel(model: unknown): ModelConfig | undefined {
  return isModel(model) ? model : undefined
}

/** A duration field: a non-negative number of milliseconds, else its default. */
function milliseconds(value: unknown, fallback: number): number {
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : fallback
}

/** A config without its volatile fields: everything a reload is needed for. */
function bindingPart(config: unknown): unknown {
  if (config === null || typeof config !== 'object') return config
  const out: Record<string, unknown> = { ...config }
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
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== typeof b || typeof a !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((item, index) => sameValue(item, b[index]))
  }
  if (!isRecord(a) || !isRecord(b)) return false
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
export function classifyConfigChange(previous: unknown, next: unknown): 'runtime' | 'reload' {
  return sameValue(bindingPart(previous), bindingPart(next)) ? 'runtime' : 'reload'
}

/**
 * A live view of one plugin instance's configuration.
 *
 * The accessors read the current value on every call, so a value the Loader
 * committed in place is used by the next operation that needs it. Nothing here
 * caches a value across calls: that is the whole point.
 */
export function createRuntimeConfig(config?: RuntimeConfigInput | null): RuntimeConfig {
  const read = (key: string): unknown => readLive(config?.[key])
  const workspaces = (): readonly WorkspaceRow[] => (Array.isArray(config?.workspaces) ? config.workspaces : [])
  const workspacePolicy = (): Record<string, unknown> => {
    const value = read('workspacePolicy')
    return isRecord(value) ? value : {}
  }
  /**
   * The runtime policy overrides configured for one workspace path, with the
   * fields that mean nothing left out: Schemastery materializes an absent
   * nested object as `{}`, so a half-filled `model` is not a model and must not
   * shadow the row's own pair.
   */
  const policyOf = (path: unknown): PolicyOverride => {
    const all = workspacePolicy()
    const entry = typeof path === 'string' ? all[path.trim()] : undefined
    if (!isRecord(entry)) return {}
    const out: PolicyOverride = {}
    // The loop reads one key from a union, so a direct assignment would have to
    // be assignable to every policy field at once; each name was already checked
    // by the config schema, so it is written through the record view.
    const target: Record<string, unknown> = out
    for (const key of WORKSPACE_POLICY_KEYS) {
      const value = entry[key]
      if (value === undefined || value === null) continue
      if (key === 'model') {
        const model = completeModel(value)
        if (model) out.model = model
        continue
      }
      target[key] = value
    }
    return out
  }
  return {
    workspaces,
    workspacePolicy,
    policyOf,
    policyFor: row => mergeWorkspacePolicy(row, policyOf(row?.workspacePath)),
    prompts: () => {
      const value = read('prompts')
      return isRecord(value) ? value : {}
    },
    pollIntervalMs: () => milliseconds(read('pollIntervalMs'), 60000),
    readinessPollMs: () => milliseconds(read('readinessPollMs'), 60000),
    autoArchiveSessions: () => read('autoArchiveSessions') === true,
    updateRegistry: () => {
      const value = read('updateRegistry')
      return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
    },
    snapshot: () => {
      const plain: Record<string, unknown> = { ...(config ?? {}) }
      for (const key of VOLATILE_CONFIG_KEYS) plain[key] = read(key)
      return plain
    },
  }
}
