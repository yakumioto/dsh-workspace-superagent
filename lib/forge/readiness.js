// Platform-neutral classification of CI/mergeability facts reported by each
// ForgePort. Each adapter extracts its platform's fields; this module turns
// them into the shared facts consumed by `isReadyForMerge`.

/** Combine raw check facts into 'pass' | 'fail' | 'pending' | 'none' | 'unknown'. */
export function classifyChecks({ total = 0, pending = 0, failed = 0, passed = 0 } = {}) {
  if (pending > 0) return 'pending'
  if (failed > 0) return 'fail'
  if (total === 0) return 'none'
  if (passed > 0) return 'pass'
  return 'unknown'
}

const FAIL_CONCLUSIONS = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'ERROR'])
const PASS_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED'])
const PASS_STATES = new Set(['SUCCESS'])
const FAIL_STATES = new Set(['FAILURE', 'ERROR'])

/** Count GitHub/Gitee check-run entries (`status`/`conclusion`) into ciState buckets. */
function checkRunCounts(runs) {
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
export function githubCiState(rollup) {
  if (!Array.isArray(rollup)) return 'unknown'
  let total = 0, pending = 0, failed = 0, passed = 0
  const checkRuns = []
  for (const check of rollup) {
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
export function githubHasConflicts(mergeable) {
  const value = String(mergeable ?? '').toUpperCase()
  if (value === 'CONFLICTING') return true
  if (value === 'MERGEABLE') return false
  return null
}

/** GitLab `head_pipeline.status` → ciState. */
export function gitlabCiState(status) {
  const value = String(status ?? '').toLowerCase()
  if (value === '' || value === 'skipped') return 'none'
  if (value === 'success') return 'pass'
  if (value === 'failed') return 'fail'
  if (['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'manual', 'scheduled'].includes(value)) return 'pending'
  if (['canceled', 'cancelled'].includes(value)) return 'fail'
  return 'unknown'
}

/** Gitea `/commits/{sha}/status` combined state → ciState. */
export function giteaCiState(combined) {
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
export function giteeCiState(result) {
  if (!result || !Array.isArray(result.check_runs) || typeof result.total_count !== 'number') return 'unknown'
  if (result.total_count > result.check_runs.length) return 'unknown'
  const counts = checkRunCounts(result.check_runs)
  if (counts.total === 0) return result.total_count === 0 ? 'none' : 'unknown'
  return classifyChecks(counts)
}

/**
 * GitHub commit check-runs + combined status arrays → ciState (same buckets as
 * a PR rollup). Both reads are required: when either response is missing or
 * malformed the state is `unknown` (wait and re-check), never a pass inferred
 * from the other half. Both present but empty legitimately means `none`.
 */
export function githubCommitCiState(checkRuns, combinedStatus) {
  if (!Array.isArray(checkRuns)) return 'unknown'
  if (!combinedStatus || !Array.isArray(combinedStatus.statuses)) return 'unknown'
  const entries = [
    ...checkRuns.map(run => ({
      status: run?.status,
      conclusion: run?.conclusion,
    })),
    ...combinedStatus.statuses.map(status => ({
      context: status?.context,
      state: status?.state,
    })),
  ]
  return githubCiState(entries)
}
