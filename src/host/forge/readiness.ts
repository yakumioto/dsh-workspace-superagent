// Platform-neutral classification of CI/mergeability facts reported by each
// ForgePort. Each adapter extracts its platform's fields; this module turns
// them into the shared facts consumed by `isReadyForMerge`.

/**
 * The normalized CI verdict of one PR head or one commit. `none` means the
 * platform reported nothing to check, `unknown` means the read itself was
 * incomplete — neither is ever treated as a pass.
 */
export type CiState = 'pass' | 'fail' | 'pending' | 'none' | 'unknown'

/** Raw counts one platform reported, before classification. */
export interface CheckCounts {
  total?: number
  pending?: number
  failed?: number
  passed?: number
}

/** Strict counts for release verification; `unknown` counts unreadable results. */
export interface ReleaseCheckCounts extends CheckCounts {
  unknown?: number
}

/** One GitHub/Gitee check-run entry. */
export interface CheckRunEntry {
  status?: unknown
  conclusion?: unknown
}

/** One GitHub `statusCheckRollup` entry: a CheckRun or a StatusContext. */
export interface RollupEntry {
  __typename?: unknown
  context?: unknown
  state?: unknown
  status?: unknown
  conclusion?: unknown
}

/** A commit's combined commit status, as Gitea and GitHub report it. */
export interface CombinedStatus {
  state?: unknown
  statuses?: unknown
  total_count?: unknown
}

/** Gitee's `{ total_count, check_runs }` envelope. */
export interface CheckRunsEnvelope {
  total_count?: unknown
  check_runs?: unknown
}

/** One GitLab pipeline job. */
export interface PipelineJob {
  status?: unknown
}

/** Combine raw check facts into 'pass' | 'fail' | 'pending' | 'none' | 'unknown'. */
export function classifyChecks({ total = 0, pending = 0, failed = 0, passed = 0 }: CheckCounts = {}): CiState {
  if (pending > 0) return 'pending'
  if (failed > 0) return 'fail'
  if (total === 0) return 'none'
  if (passed > 0) return 'pass'
  return 'unknown'
}

const FAIL_CONCLUSIONS: ReadonlySet<string> = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'ERROR'])
const PASS_CONCLUSIONS: ReadonlySet<string> = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED'])
const PASS_STATES: ReadonlySet<string> = new Set(['SUCCESS'])
const FAIL_STATES: ReadonlySet<string> = new Set(['FAILURE', 'ERROR'])

/** Count GitHub/Gitee check-run entries (`status`/`conclusion`) into ciState buckets. */
function checkRunCounts(runs: readonly CheckRunEntry[]): Required<CheckCounts> {
  let total = 0, pending = 0, failed = 0, passed = 0
  for (const check of runs) {
    total += 1
    const status = String(check?.status ?? '').toUpperCase()
    const conclusion = String(check?.conclusion ?? '').toUpperCase()
    if (status && status !== 'COMPLETED') pending += 1
    else if (FAIL_CONCLUSIONS.has(conclusion)) failed += 1
    else if (PASS_CONCLUSIONS.has(conclusion)) passed += 1
  }
  return { total, pending, failed, passed }
}

/** GitHub `statusCheckRollup` entries (CheckRun and StatusContext) → ciState. */
export function githubCiState(rollup: unknown): CiState {
  if (!Array.isArray(rollup)) return 'unknown'
  let total = 0, pending = 0, failed = 0, passed = 0
  const checkRuns: CheckRunEntry[] = []
  for (const check of rollup as RollupEntry[]) {
    if (check?.__typename === 'StatusContext' || check?.context !== undefined) {
      total += 1
      const state = String(check?.state ?? '').toUpperCase()
      if (state === 'EXPECTED' || state === 'PENDING') pending += 1
      else if (FAIL_STATES.has(state)) failed += 1
      else if (PASS_STATES.has(state)) passed += 1
    } else {
      checkRuns.push(check)
    }
  }
  const runs = checkRunCounts(checkRuns)
  return classifyChecks({
    total: total + runs.total, pending: pending + runs.pending,
    failed: failed + runs.failed, passed: passed + runs.passed,
  })
}

/** GitHub `mergeable` field: MERGEABLE | CONFLICTING | UNKNOWN → hasConflicts. */
export function githubHasConflicts(mergeable: unknown): boolean | null {
  const value = String(mergeable ?? '').toUpperCase()
  if (value === 'CONFLICTING') return true
  if (value === 'MERGEABLE') return false
  return null
}

/** GitLab `head_pipeline.status` → ciState. */
export function gitlabCiState(status: unknown): CiState {
  const value = String(status ?? '').toLowerCase()
  if (value === '' || value === 'skipped') return 'none'
  if (value === 'success') return 'pass'
  if (value === 'failed') return 'fail'
  if (['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'manual', 'scheduled'].includes(value)) return 'pending'
  if (['canceled', 'cancelled'].includes(value)) return 'fail'
  return 'unknown'
}

/** Gitea `/commits/{sha}/status` combined state → ciState. */
export function giteaCiState(combined: CombinedStatus | null | undefined): CiState {
  const state = String(combined?.state ?? '').toLowerCase()
  if (!combined || state === '') return 'unknown'
  const statuses = Array.isArray(combined.statuses) ? combined.statuses : null
  if (statuses !== null && statuses.length === 0 && (combined.total_count ?? 0) === 0) {
    // Gitea reports state 'pending' when a commit has no status at all.
    return 'none'
  }
  if (state === 'success') return 'pass'
  if (state === 'failure' || state === 'error') return 'fail'
  if (state === 'pending') return 'pending'
  return 'unknown'
}

/** Gitee `/commits/{ref}/check-runs` `{ total_count, check_runs }` → ciState. */
export function giteeCiState(result: CheckRunsEnvelope | null | undefined): CiState {
  if (!result || !Array.isArray(result.check_runs) || typeof result.total_count !== 'number') return 'unknown'
  if (result.total_count > result.check_runs.length) return 'unknown'
  const counts = checkRunCounts(result.check_runs as CheckRunEntry[])
  if (counts.total === 0) return result.total_count === 0 ? 'none' : 'unknown'
  return classifyChecks(counts)
}

// ---- release verification: stricter than PR readiness --------------------
//
// Official releases require at least one check to have explicitly succeeded,
// with every required result readable. All-skipped (or all neutral) results
// never pass; a completed check without a recognized conclusion is `unknown`
// and waits for a re-check. Optional checks may skip/neutral alongside a
// success. Normal PR readiness keeps the lenient classifiers above.

const RELEASE_SKIP_CONCLUSIONS: ReadonlySet<string> = new Set(['SKIPPED', 'NEUTRAL'])

/** One normalized release-verification entry: a check-run or a commit status. */
interface ReleaseEntry {
  kind: 'check' | 'status'
  status?: unknown
  conclusion?: unknown
  state?: unknown
}

/**
 * Strict classification for a release's verification result:
 * 'fail' > 'pending' > 'unknown' > 'pass' (at least one explicit SUCCESS and
 * no unrecognized result) > 'none' (nothing checked, or only skipped/neutral).
 */
export function classifyReleaseChecks({ total = 0, pending = 0, failed = 0, unknown = 0, passed = 0 }: ReleaseCheckCounts = {}): CiState {
  if (failed > 0) return 'fail'
  if (pending > 0) return 'pending'
  if (unknown > 0) return 'unknown'
  if (passed > 0) return 'pass'
  return 'none'
}

function releaseCounts(entries: readonly ReleaseEntry[]): Required<ReleaseCheckCounts> {
  let total = 0, pending = 0, failed = 0, unknown = 0, passed = 0
  for (const entry of entries) {
    total += 1
    if (entry.kind === 'check') {
      const status = String(entry.status ?? '').toUpperCase()
      const conclusion = String(entry.conclusion ?? '').toUpperCase()
      if (status && status !== 'COMPLETED') pending += 1
      else if (FAIL_CONCLUSIONS.has(conclusion)) failed += 1
      else if (conclusion === 'SUCCESS') passed += 1
      else if (RELEASE_SKIP_CONCLUSIONS.has(conclusion)) { /* skipped/neutral: allowed next to a success */ }
      else unknown += 1
    } else {
      const state = String(entry.state ?? '').toUpperCase()
      if (state === 'PENDING' || state === 'EXPECTED') pending += 1
      else if (FAIL_STATES.has(state)) failed += 1
      else if (state === 'SUCCESS') passed += 1
      else if (state === 'SKIPPED' || state === 'NEUTRAL') { /* optional: skipped/neutral alongside a success */ }
      else unknown += 1
    }
  }
  return { total, pending, failed, unknown, passed }
}

/** Strict GitHub commit check-runs + status contexts → release ciState. */
export function githubReleaseCommitCiState(checkRuns: readonly CheckRunEntry[] | null, combinedStatus: CombinedStatus | null): CiState {
  if (!Array.isArray(checkRuns)) return 'unknown'
  if (!combinedStatus || !Array.isArray(combinedStatus.statuses)) return 'unknown'
  const entries: ReleaseEntry[] = [
    ...checkRuns.map(run => ({ kind: 'check' as const, status: run?.status, conclusion: run?.conclusion })),
    ...(combinedStatus.statuses as { state?: unknown }[]).map(status => ({ kind: 'status' as const, state: status?.state })),
  ]
  return classifyReleaseChecks(releaseCounts(entries))
}

/** Strict Gitee `/commits/{ref}/check-runs` → release ciState. */
export function giteeReleaseCiState(result: CheckRunsEnvelope | null | undefined): CiState {
  if (!result || !Array.isArray(result.check_runs) || typeof result.total_count !== 'number') return 'unknown'
  if (result.total_count > result.check_runs.length) return 'unknown'
  return classifyReleaseChecks(releaseCounts((result.check_runs as CheckRunEntry[])
    .map(run => ({ kind: 'check' as const, status: run?.status, conclusion: run?.conclusion }))))
}

/**
 * Strict GitLab pipeline jobs → release ciState. A pipeline whose jobs were
 * all skipped/manual is no valid CI; at least one successful job is required.
 */
export function gitlabReleaseJobsState(jobs: PipelineJob[] | null | undefined): CiState {
  if (!Array.isArray(jobs)) return 'unknown'
  const entries: ReleaseEntry[] = jobs.map(job => {
    const status = String(job?.status ?? '').toLowerCase()
    const conclusion = status === 'success' ? 'SUCCESS'
      : status === 'failed' || status === 'canceled' || status === 'cancelled' ? 'FAILURE'
        : status === 'skipped' || status === 'manual' ? 'SKIPPED'
          : ['created', 'pending', 'running', 'preparing', 'waiting_for_resource', 'scheduled'].includes(status) ? null
            : 'UNKNOWN'
    return { kind: 'check', status: conclusion === null ? 'PENDING' : 'COMPLETED', conclusion: conclusion ?? null }
  })
  return classifyReleaseChecks(releaseCounts(entries))
}

/** Strict Gitea combined status → release ciState (needs the individual statuses). */
export function giteaReleaseCiState(combined: CombinedStatus | null | undefined): CiState {
  if (!combined || !Array.isArray(combined.statuses)) return 'unknown'
  if (typeof combined.total_count === 'number' && combined.total_count > combined.statuses.length) return 'unknown'
  if (combined.statuses.length === 0 && (combined.total_count ?? 0) === 0) return 'none'
  const entries: ReleaseEntry[] = (combined.statuses as { state?: unknown }[]).map(status => {
    const state = String(status?.state ?? '').toLowerCase()
    return { kind: 'status', state: state === 'failure' || state === 'error' ? 'FAILURE' : state === 'pending' ? 'PENDING' : state === 'success' ? 'SUCCESS' : state === 'skipped' ? 'SKIPPED' : state }
  })
  return classifyReleaseChecks(releaseCounts(entries))
}
