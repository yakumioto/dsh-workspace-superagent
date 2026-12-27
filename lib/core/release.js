// Post-merge release window: a human merges internal PRs into the base
// branch; the plugin collects every merged internal PR in a configurable
// window (default 5 minutes) and then creates ONE `vX.Y.Z` tag and ONE
// platform Release for the whole window.
//
// Each merged PR declares its concrete version in the top-level `VERSION`
// file at its merge commit (the v0.0.0 rule: strict `X.Y.Z`, an optional
// leading `v` and surrounding whitespace are normalized). A version at or below
// the latest `vX.Y.Z` tag is not a bump and contributes nothing; the window's
// target is the highest declared version above the latest tag. A window with
// no such declaration closes as `no_release` without a tag or Release.
//
// The window's computed version must be written into the repository before a
// human merges the window's last business PR: if the last merged commit's
// `VERSION` (and `package.json`, when present) does not already declare that
// version, the plugin opens a **version sync PR** through a Worker Run on a
// fixed `release/vX.Y.Z` branch. The Worker edits `VERSION` and the
// repository's other version files (for example `package.json` and its
// lockfile). A human merges that PR; the plugin then tags its merge commit
// with the version declared by `VERSION` at that commit (never a recomputed
// version). Release notes list every original PR and its linked Issue merged
// since the previous released window, so PRs whose own window closed as
// `no_release` still appear in the next Release that covers them.
//
// A version sync PR is marked as a release PR and never joins a new release
// window. Every external write is guarded by a durable release-window record
// (open -> pending -> version_pr -> tagged -> released), so a retry or a
// restart resumes instead of duplicating a tag, a Release or a version PR.
import { ticketKey } from '../store/domain.js'
import { redact } from '../util/redact.js'
import { shortHash } from '../util/ids.js'

/** The top-level repository file that holds the release version. */
export const VERSION_FILE = 'VERSION'

/** The Node package manifest that mirrors VERSION when present. */
export const PACKAGE_FILE = 'package.json'

/** How long merged PRs are collected before a release is created (5 minutes). */
export const DEFAULT_RELEASE_WINDOW_MS = 5 * 60 * 1000

const VERSION_BODY = '(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)'
const VERSION_RE = new RegExp(`^${VERSION_BODY}$`)
const VERSION_FILE_RE = new RegExp(`^v?${VERSION_BODY}$`)

/** The v0.0.0 rule's baseline: a version must be above this when no tag exists. */
export const NO_TAG_BASELINE = '0.0.0'

const BUMP_LEVEL = { none: 0, patch: 1, minor: 2, major: 3 }

const RELEASE_IN_FLIGHT_STATES = new Set(['pending', 'version_pr', 'tagged'])
const RELEASE_DONE_STATES = new Set(['released', 'no_release', 'blocked'])
const VERSION_PR_RESET = {
  versionPrNumber: undefined,
  versionPrRunId: undefined,
  versionPrMerged: false,
  versionPrMergeSha: undefined,
  versionPrAttempts: 0,
}

/** True while a release window still has external work (version PR, tag or Release) to finish. */
export function isReleaseInFlightState(state) {
  return RELEASE_IN_FLIGHT_STATES.has(state)
}

/** Parse a strict X.Y.Z version (no leading `v`, prerelease or leading zeros). */
export function parseVersion(text) {
  const match = VERSION_RE.exec(String(text ?? '').trim())
  if (!match) return null
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }
}

/**
 * Parse the content of a `VERSION` file into a normalized strict `X.Y.Z`.
 * Surrounding whitespace and an optional leading `v` are allowed; anything
 * else (prerelease, missing component, JSON, multiple lines) returns null.
 */
export function parseVersionFile(text) {
  const match = VERSION_FILE_RE.exec(String(text ?? '').trim())
  if (!match) return null
  return `${match[1]}.${match[2]}.${match[3]}`
}

export function isValidVersion(text) {
  return parseVersion(text) !== null
}

export function formatTag(version) {
  return `v${String(version).trim()}`
}

/** The fixed branch a version sync PR for `version` is opened from. */
export function releaseBranchFor(version) {
  return `release/v${String(version).trim()}`
}

const RELEASE_BRANCH_RE = /^release\/v\d+\.\d+\.\d+$/

/**
 * True for a release version sync PR branch (`release/vX.Y.Z`). Those PRs
 * declare the release window's target version and are exempt from the
 * pre-merge version gate and the CI version-bump check (see ADR 0019).
 */
export function isReleaseVersionBranch(branch) {
  return RELEASE_BRANCH_RE.test(String(branch ?? '').trim())
}

// Documentation-only PRs are exempt from the version-bump requirement (ADR
// 0019 §5 amendment): they change no code, build, test or configuration, so a
// merge does not need a new version and its release window stays no_release.
// Every other path — code, tests, workflows, scripts, manifest and lockfile,
// VERSION, itself, locale, patch file — keeps the default "must bump" rule.
const DOCUMENTATION_FILES = new Set(['README.md', 'README.en.md', 'GLOSSARY.md'])
const DOCUMENTATION_DIRS = ['docs/', '.github/ISSUE_TEMPLATE/']

/** True when `path` is a pure documentation file (see DOCUMENTATION_* above). */
export function isDocumentationPath(path) {
  const normalized = String(path ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (!normalized || normalized.startsWith('/') || normalized.split('/').includes('..')) return false
  if (DOCUMENTATION_FILES.has(normalized)) return true
  return DOCUMENTATION_DIRS.some(dir => normalized.startsWith(dir) && normalized.length > dir.length)
}

/**
 * True when every changed path is a pure documentation file and at least one
 * file changed. An empty or unknown list is not documentation-only, so the
 * bump check still runs when the changed files cannot be determined.
 */
export function isDocumentationOnly(paths) {
  const list = Array.isArray(paths) ? paths : []
  return list.length > 0 && list.every(isDocumentationPath)
}

/** Numeric comparison of two X.Y.Z versions: -1, 0 or 1. */
export function compareVersions(a, b) {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (!left || !right) return 0
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1
  }
  return 0
}

/** The strict X.Y.Z versions named by `vX.Y.Z` tags. */
function taggedVersions(tags = []) {
  const versions = []
  for (const tag of tags) {
    const name = String(tag?.name ?? '')
    if (!name.startsWith('v')) continue
    const version = name.slice(1)
    if (!isValidVersion(version)) continue
    versions.push(version)
  }
  return versions
}

/** The highest `vX.Y.Z` tag version among the platform tags, or null. */
export function latestTaggedVersion(tags = []) {
  let latest = null
  for (const version of taggedVersions(tags)) {
    if (latest === null || compareVersions(version, latest) > 0) latest = version
  }
  return latest
}

/** The bump level a declared version represents over the latest tag. */
export function classifyBump(declaredVersion, latestVersion = null) {
  const declaredText = parseVersionFile(declaredVersion)
  if (!declaredText) return 'patch'
  const declared = parseVersion(declaredText)
  const latestText = parseVersionFile(latestVersion ?? '0.0.0') ?? '0.0.0'
  const baseParts = parseVersion(latestText)
  if (!declared || !baseParts) return 'patch'
  if (compareVersions(declaredText, latestText) <= 0) return 'none'
  if (declared.major > baseParts.major) return 'major'
  if (declared.major === baseParts.major && declared.minor > baseParts.minor) return 'minor'
  return 'patch'
}

/** The highest bump level among `bumps` (major > minor > patch > none); none when empty. */
export function highestBump(bumps = []) {
  let best = 'none'
  for (const bump of bumps) {
    if ((BUMP_LEVEL[bump] ?? 0) > BUMP_LEVEL[best]) best = bump
  }
  return best
}

/** Apply one bump level to `latestVersion` (null/absent starts at 0.0.0). */
export function bumpVersion(latestVersion, bump = 'patch') {
  const base = parseVersionFile(latestVersion ?? '0.0.0')
  if (!base) return null
  const parsed = parseVersion(base)
  if (bump === 'major') return `${parsed.major + 1}.0.0`
  if (bump === 'minor') return `${parsed.major}.${parsed.minor + 1}.0`
  return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`
}

/**
 * The first version at or above `version` that is neither an existing tag nor
 * reserved by another open release window (the fixed version-sync branch of
 * another window also reserves its version).
 */
export function nextAvailableVersion(version, { tags = [], reserved = [] } = {}) {
  let candidate = parseVersionFile(version)
  if (!candidate) return null
  const taken = new Set([...taggedVersions(tags), ...reserved.map(value => parseVersionFile(value)).filter(Boolean)])
  while (taken.has(candidate)) candidate = bumpVersion(candidate, 'patch')
  return candidate
}

/**
 * Check that the top-level `VERSION` file and (when present) `package.json` at
 * a commit declare the expected version. The invariant for every release: the
 * tag version equals `VERSION` at the tagged commit, and `package.json` (if the
 * repository has one) mirrors it.
 * Returns `{ ok: true, declared }` or `{ ok: false, reason, declared? }`.
 */
export function checkCommitVersion({ versionText, packageJsonText, expected }) {
  const declared = parseVersionFile(versionText)
  if (!declared) return { ok: false, reason: 'version-invalid' }
  if (expected !== undefined && expected !== null && declared !== expected) {
    return { ok: false, reason: 'version-mismatch', declared }
  }
  if (packageJsonText !== null && packageJsonText !== undefined) {
    let data
    try { data = JSON.parse(String(packageJsonText)) } catch {
      return { ok: false, reason: 'package-json-invalid', declared }
    }
    if (!data || typeof data !== 'object' || typeof data.version !== 'string') {
      return { ok: false, reason: 'package-json-invalid', declared }
    }
    const packageVersion = parseVersionFile(data.version)
    if (packageVersion !== declared) {
      return { ok: false, reason: 'package-json-mismatch', declared, packageVersion: packageVersion ?? data.version }
    }
  }
  return { ok: true, declared }
}

/** How long merged PRs of one workspace are batched (default 5 minutes). */
export function releaseWindowMsOf(binding) {
  const value = Number(binding?.policy?.releaseWindowMs)
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_RELEASE_WINDOW_MS
}

/**
 * Pre-merge version check: the version in the `VERSION` file at the PR head
 * must normalize to a strict X.Y.Z and be higher than every existing `vX.Y.Z`
 * tag so the release window can use its intended bump level. Readiness
 * refuses to mark the Issue ready and reports it on the PR instead. A merged
 * PR that fails with a valid but unbumped version contributes no bump (a
 * window without any bump closes without a release); a missing or invalid
 * version falls back to a patch bump and the version sync PR fixes the files.
 * `version` is the raw `VERSION` file content (or null when the file is missing).
 */
/**
 * The shared bump rule: `current` must be strictly above the base branch
 * version (when known) and above the latest tag (the v0.0.0 baseline when no
 * tag exists). The two checks differ only in how unreadable values degrade:
 * readiness skips the base comparison, CI fails it.
 */
function bumpViolations({ current, base, latest }) {
  return {
    belowBase: base !== null && compareVersions(current, base) <= 0,
    belowTag: compareVersions(current, latest ?? NO_TAG_BASELINE) <= 0,
  }
}

export function checkPreMergeVersion({ version, tags = [], baseVersion }) {
  const raw = String(version ?? '').trim()
  const normalized = parseVersionFile(raw)
  if (!normalized) return { ok: false, reason: 'version-invalid', version: raw }
  const latest = latestTaggedVersion(tags)
  const latestTag = latest === null ? null : formatTag(latest)
  const baseRaw = baseVersion === undefined || baseVersion === null ? null : String(baseVersion).trim()
  const base = baseRaw === null || baseRaw === '' ? null : parseVersionFile(baseRaw)
  const baseField = base !== null ? { baseVersion: base } : {}
  const { belowBase, belowTag } = bumpViolations({ current: normalized, base, latest })
  if (belowBase || belowTag) {
    return {
      ok: false,
      reason: belowBase ? 'version-not-above-base' : 'version-not-bumped',
      version: normalized,
      latestTag,
      ...baseField,
    }
  }
  return { ok: true, version: normalized, latestTag, ...baseField }
}

/** Release notes for one window: the tag heading and every merged PR in it. */
export function releaseNotes({ tag, items = [] }) {
  const lines = [`## ${tag}`, '']
  for (const item of items) {
    if (item?.number === undefined) continue
    const title = item.title ? `: ${item.title}` : ''
    const issue = item.issue && item.issue.number !== undefined
      ? ` (Issue #${item.issue.number}${item.issue.title ? `: ${item.issue.title}` : ''})`
      : ''
    lines.push(`- PR #${item.number}${title}${issue}`)
  }
  return lines.join('\n').trim() + '\n'
}

/** Remove platform closing keywords (`Closes #7`, `Fixes owner/repo#7`) from PR text. */
export function stripClosingReferences(text) {
  return String(text ?? '')
    .split('\n')
    .filter(line => !/^\s*(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+(?:[\w.-]+\/[\w.-]+)?#[A-Za-z0-9][A-Za-z0-9_-]*\s*$/i.test(line))
    .join('\n')
    .trim()
}

/** Comment posted on a PR whose version check failed before merging. */
export function preMergeVersionComment({ version, latestTag, reason, baseVersion, baseRef }) {
  if (reason === 'version-invalid') {
    return `Version check failed: \`VERSION\` at the PR head has no valid version (expected X.Y.Z, with an optional leading v, for the v0.0.0 rule). The top-level \`VERSION\` file is the only version source; add or fix it before merging, otherwise the release window counts this PR as a patch bump.`
  }
  const base = baseRef ? `base branch ${baseRef}` : 'the base branch'
  if (reason === 'version-not-above-base') {
    const tag = latestTag ? `latest tag ${latestTag}` : 'latest tag: none (v0.0.0 baseline)'
    return `Version check failed: \`VERSION\` version is ${version} but ${base} is at ${baseVersion} (${tag}). A PR must raise \`VERSION\` strictly above both the base branch version and the latest \`vX.Y.Z\` tag; otherwise merging it cannot raise the version on the base branch. Bump \`VERSION\` before merging so the release window carries the intended version; a window without any higher declared version closes without a release.`
  }
  const baseNote = baseVersion ? ` The ${base} is at ${baseVersion}.` : ''
  return `Version check failed: \`VERSION\` version is ${version} but the latest tag is ${latestTag ?? '(none)'}.${baseNote} A merged PR should raise the version (v0.0.0 rule) above the latest tag and the base branch version so its release window carries the intended version. Bump \`VERSION\` before merging; otherwise this PR contributes no bump and a window without any higher declared version closes without a release.`
}

/**
 * CI version bump check: a PR's declared version must be strictly higher than
 * both the base branch's VERSION and the latest `vX.Y.Z` tag (the v0.0.0
 * baseline when no tag exists). `version` is the normalized PR head version,
 * `baseVersion` the raw `VERSION` file at the base branch, `tags` the platform
 * or git tag names. Returns `{ ok, version, baseVersion, latestTag, problems }`
 * where `problems` are actionable full sentences naming the values.
 */
export function checkVersionBump({ version, baseVersion = null, tags = [] }) {
  const current = parseVersionFile(version)
  const base = parseVersionFile(baseVersion)
  const latest = latestTaggedVersion(tags)
  const latestTag = latest === null ? null : formatTag(latest)
  const latestLabel = latestTag ?? 'v0.0.0 (no vX.Y.Z tag)'
  const problems = []
  if (!current) {
    problems.push(`VERSION at the PR head has no valid X.Y.Z version (got ${JSON.stringify(String(version ?? '').trim())})`)
  }
  if (base === null && String(baseVersion ?? '').trim() !== '') {
    problems.push(`the base branch VERSION is invalid (got ${JSON.stringify(String(baseVersion).trim())})`)
  }
  const { belowBase, belowTag } = current ? bumpViolations({ current, base, latest }) : { belowBase: false, belowTag: false }
  if (current && base === null) {
    problems.push('the base branch VERSION is missing or invalid; cannot prove the PR raises the version')
  } else if (belowBase) {
    problems.push(`VERSION ${current} is not higher than the base branch VERSION ${base}`)
  }
  if (belowTag) {
    problems.push(`VERSION ${current} is not higher than the latest tag ${latestLabel}`)
  }
  return { ok: problems.length === 0, version: current ?? String(version ?? '').trim(), baseVersion: base, latestTag, problems }
}

/**
 * @param {object} input
 * @param {object} input.repo storage repo (tickets, releases, calls, runs)
 * @param {(binding: object) => object} input.forgeFor ForgePort for a binding
 * @param {() => number} [input.now] current time in ms (tests inject a clock)
 * @param {(binding: object, record: object) => Promise<{runId: string}>} [input.startVersionRun]
 *   schedules the Worker Run that prepares the version sync PR
 */
export function createReleaseManager({ repo, forgeFor, now = () => Date.now(), log = () => {}, startVersionRun = null }) {
  const stamp = () => new Date(now()).toISOString()
  const releaseIdOf = (workspaceId, repository, prNumber) => `release:${workspaceId}:${repository}:pr:${prNumber}`

  /** Release-window records of one workspace/repository, oldest first. */
  function batchesOf(binding) {
    const repository = binding.project.repository
    return repo.releasesOfWorkspace(binding.workspaceId)
      .filter(record => record.repository === repository && Array.isArray(record.items))
      .sort((a, b) => String(a.openedAt ?? '').localeCompare(String(b.openedAt ?? '')) || String(a.releaseId).localeCompare(String(b.releaseId)))
  }

  function recordWithPr(binding, prNumber) {
    return batchesOf(binding).find(record => (record.items ?? []).some(item => item.prNumber === prNumber)) ?? null
  }

  function releasePrNumbersOf(record) {
    return [...new Set([
      ...(Array.isArray(record.versionPrNumbers) ? record.versionPrNumbers : []),
      ...(record.versionPrNumber ? [record.versionPrNumber] : []),
    ])]
  }

  /** Versions reserved by other unfinished windows of the same repository. */
  function reservedVersionsOf(binding, excludeReleaseId) {
    return batchesOf(binding)
      .filter(record => record.releaseId !== excludeReleaseId && record.version && isReleaseInFlightState(record.state))
      .map(record => record.version)
  }

  async function save(record, patch) {
    const next = { ...record, ...patch, updatedAt: stamp() }
    await repo.releases.put(next.releaseId, next)
    return next
  }

  function issueOf(binding, ticket) {
    const link = (ticket?.links ?? []).find(item =>
      item.relation === 'implements' && repo.tickets.get(item.ticketId)?.objectType === 'issue')
    return link ? repo.tickets.get(link.ticketId) ?? null : null
  }

  /**
   * Items of every window in the tag range: all windows after the latest
   * released one up to and including `record`, in merge order, once per PR.
   * A `no_release` window's PRs landed in the base branch without a tag, so
   * the next release that covers them must list them too.
   */
  function notesItemsOf(binding, record) {
    const records = batchesOf(binding).map(item => item.releaseId === record.releaseId ? record : item)
    let index = records.findIndex(item => item.releaseId === record.releaseId)
    if (index === -1) {
      records.push(record)
      index = records.length - 1
    }
    let start = 0
    for (let i = index - 1; i >= 0; i -= 1) {
      if (records[i].state === 'released' && records[i].tag) {
        start = i + 1
        break
      }
    }
    const seen = new Set()
    const items = []
    for (const windowRecord of records.slice(start, index + 1)) {
      for (const item of windowRecord.items ?? []) {
        if (seen.has(item.prNumber)) continue
        seen.add(item.prNumber)
        items.push(item)
      }
    }
    return items
  }

  function notesOf(binding, record, tag) {
    return releaseNotes({
      tag,
      items: notesItemsOf(binding, record).map(item => ({
        number: item.prNumber,
        title: item.title,
        ...(item.issueNumber !== undefined
          ? { issue: { number: item.issueNumber, ...(item.issueTitle ? { title: item.issueTitle } : {}) } }
          : {}),
      })),
    })
  }

  /** Post one comment on a PR through the CallIntent ledger, at most once per call id. */
  async function postCommentOnce(binding, record, callId, target, text) {
    if (target === undefined || target === null) return
    if (repo.calls.get(callId)) return
    const intent = {
      callId, workspaceId: binding.workspaceId, runId: 'system',
      toolName: 'superagent_release_comment', argumentsDigest: shortHash(text),
      expectedExternal: { number: target, bodyDigest: shortHash(text) },
      status: 'intent', createdAt: stamp(),
    }
    await repo.calls.put(callId, intent)
    try {
      const forge = forgeFor(binding)
      const posted = typeof forge.comment === 'function'
        ? await forge.comment(binding.project.repository, target, text, { objectType: 'pr' })
        : null
      await repo.calls.put(callId, { ...intent, status: 'confirmed', receipt: { commentId: posted?.id ?? null, url: posted?.url ?? null } })
    } catch (error) {
      // Never retried: a lost response could mean the comment is already
      // there, and a second identical comment is worse than none.
      await repo.calls.put(callId, { ...intent, status: 'unknown', lastError: redact(String(error?.message ?? error)) })
      log(`release ${record.releaseId}: comment failed: ${redact(String(error?.message ?? error))}`)
    }
  }

  async function commentOnce(binding, record, key, target, text) {
    const callId = `release:comment:${binding.workspaceId}:${record.repository}:${record.releaseId}:${shortHash(key)}`
    await postCommentOnce(binding, record, callId, target, text)
  }

  /**
   * Report a missing or invalid `VERSION` at one PR's merge commit on that PR
   * once. Guarded by the CallIntent ledger keyed by (PR, merge commit), so a
   * retry or a restart never posts the same comment twice.
   */
  async function reportInvalidVersion(binding, record, item) {
    const callId = `release:invalid-version:${binding.workspaceId}:${record.repository}:${item.prNumber}:${item.sha}`
    const text = `Release window: \`VERSION\` at the merge commit of PR #${item.prNumber} has no valid version (expected strict X.Y.Z, with an optional leading v, for the v0.0.0 rule). The top-level \`VERSION\` file is the only version source; this PR counts as a patch bump in its release window. Fix \`VERSION\` in a follow-up PR.`
    await postCommentOnce(binding, record, callId, item.prNumber, text)
  }

  /** Read and verify `VERSION`/`package.json` at one commit. */
  async function readCommitVersion(forge, repository, sha, expected) {
    let versionText
    let packageText = null
    try {
      versionText = await forge.getFile(repository, VERSION_FILE, sha)
      packageText = await forge.getFile(repository, PACKAGE_FILE, sha)
    } catch (error) {
      return { ok: false, readError: redact(String(error?.message ?? error)) }
    }
    return checkCommitVersion({ versionText, packageJsonText: packageText, expected })
  }

  /**
   * Resolve every item of a window to its merge commit and declared version,
   * then compute the window's single release version (the highest declared
   * version above the latest tag), tag and notes. A window whose items declare
   * nothing above the latest tag closes as `no_release`. Returns the saved
   * record (still pending) or the record with an error when a platform read
   * failed and a later retry must continue.
   */
  async function resolveRecord(binding, record) {
    const forge = forgeFor(binding)
    const repository = binding.project.repository
    if (!Array.isArray(record.items) || record.items.length === 0) {
      return await save(record, { state: 'pending', error: 'release window has no merged PRs' })
    }
    const resolved = []
    for (const item of record.items ?? []) {
      let sha = item.sha
      if (!sha) {
        try {
          sha = await forge.getMergeCommit(repository, item.prNumber)
        } catch (error) {
          log(`release ${record.releaseId}: merge commit lookup failed: ${redact(String(error?.message ?? error))}`)
          return await save(record, { state: 'pending', error: redact(String(error?.message ?? error)) })
        }
        if (!sha) return await save(record, { state: 'pending', error: 'merge commit is not available yet' })
      }
      if (!item.declaredVersion && !item.invalidVersion) {
        let raw = null
        try {
          raw = await forge.getFile(repository, VERSION_FILE, sha)
        } catch (error) {
          log(`release ${record.releaseId}: VERSION read failed: ${redact(String(error?.message ?? error))}`)
          return await save(record, { state: 'pending', error: redact(String(error?.message ?? error)) })
        }
        const declared = parseVersionFile(raw)
        if (!declared) {
          resolved.push({ ...item, sha, invalidVersion: true })
          continue
        }
        resolved.push({ ...item, sha, declaredVersion: declared })
        continue
      }
      resolved.push({ ...item, sha })
    }

    let tags
    try {
      tags = await forge.listTags(repository)
    } catch (error) {
      log(`release ${record.releaseId}: tag list failed: ${redact(String(error?.message ?? error))}`)
      return await save(record, { state: 'pending', error: redact(String(error?.message ?? error)) })
    }
    const latest = latestTaggedVersion(tags)
    const items = resolved.map(item => ({
      ...item,
      bump: item.invalidVersion ? 'patch' : classifyBump(item.declaredVersion, latest),
    }))
    for (const item of items) {
      if (item.invalidVersion) await reportInvalidVersion(binding, record, item)
    }
    const bump = highestBump(items.map(item => item.bump))
    const sha = items[items.length - 1].sha
    if (bump === 'none') {
      return await save(record, {
        items, sha, state: 'no_release',
        version: undefined, tag: undefined, title: undefined, notes: undefined,
        versionPrBranch: undefined, error: undefined,
      })
    }
    const declared = highestDeclaredVersion(items)
    const base = declared ?? bumpVersion(latest, bump)
    if (!base) return await save(record, { state: 'pending', error: 'release version could not be resolved' })
    let version = nextAvailableVersion(base, { tags, reserved: reservedVersionsOf(binding, record.releaseId) })
    if (declared && version !== base) {
      // The reserved version is the window's own highest declared version and
      // its last merged commit may already declare it. Never bump a version the
      // merge commit already declares: tag that commit directly instead.
      const check = await readCommitVersion(forge, repository, sha, base)
      if (check.readError) return await save(record, { state: 'pending', error: check.readError })
      if (check.ok && check.declared === base) version = base
    }
    const tag = formatTag(version)
    return await save(record, {
      items, version, tag, sha,
      title: `Release ${tag}`,
      notes: notesOf(binding, record, tag),
      state: 'pending',
      error: undefined,
    })
  }

  /**
   * The version PR's target changed (another release took the version). Keep
   * the existing tag untouched and prepare the next available patch version
   * through a fresh version sync PR.
   */
  async function restartVersionPr(binding, record, baseVersion, tags, reason) {
    const reserved = reservedVersionsOf(binding, record.releaseId)
    const next = nextAvailableVersion(bumpVersion(baseVersion, 'patch'), { tags, reserved })
    const tag = formatTag(next)
    return await save(record, {
      version: next, tag, title: `Release ${tag}`,
      notes: notesOf(binding, record, tag),
      state: 'version_pr',
      versionPrBranch: releaseBranchFor(next),
      ...VERSION_PR_RESET,
      error: reason,
    })
  }

  async function restartAndContinue(binding, record, baseVersion, tags, reason) {
    const restarted = await restartVersionPr(binding, record, baseVersion, tags, reason)
    return await processVersionPr(binding, restarted)
  }

  /**
   * A window whose version sync PR could not be created after its retry
   * limit is spent. Re-judge its declarations against the latest tag: a
   * window that no longer contributes a bump closes as `no_release`;
   * otherwise it stops in the terminal `blocked` state, retaining the
   * failure and releasing its reserved version.
   */
  async function exhaustVersionPr(binding, record, reason) {
    const resolved = await resolveRecord(binding, record)
    if (resolved.state === 'pending' && resolved.error) {
      // Resolution did not complete (for example a platform read failed):
      // keep the record retryable without consuming another Worker Run.
      return await save(resolved, { state: 'version_pr', error: resolved.error })
    }
    if (resolved.state === 'no_release') return resolved
    return await save(resolved, {
      state: 'blocked',
      error: reason ?? record.error ?? 'release version sync PR could not be created',
    })
  }

  /**
   * Tag and release a record whose commit (already) declares `record.version`.
   * Creating a tag whose name differs from `VERSION` at the target commit is
   * forbidden: a mismatch transitions back into the version sync flow instead.
   */
  async function tagAndRelease(binding, record) {
    const forge = forgeFor(binding)
    const repository = binding.project.repository
    let current = record
    if (current.state === 'released') return current

    // Step 1: the tag. `listTags` is the source of truth across restarts.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let tags
      try {
        tags = await forge.listTags(repository)
      } catch (error) {
        log(`release ${current.releaseId}: tag list failed: ${redact(String(error?.message ?? error))}`)
        return await save(current, { state: current.state === 'tagged' ? 'tagged' : 'pending', error: redact(String(error?.message ?? error)) })
      }
      const existing = tags.find(tag => tag.name === current.tag)
      if (existing) {
        if (existing.sha && current.sha && existing.sha !== current.sha) {
          // Another release took this version between resolving it and
          // creating the tag: never move the existing tag, prepare the next
          // available version through a new version sync PR.
          return await restartAndContinue(binding, current, current.version, tags,
            `tag ${current.tag} already points at another commit; preparing the next patch version`)
        }
        if (current.state === 'pending' || current.state === 'version_pr') {
          current = await save(current, { state: 'tagged', error: undefined })
        }
        break
      }
      // Never create a tag that disagrees with VERSION/package.json at its commit.
      const check = await readCommitVersion(forge, repository, current.sha, current.version)
      if (check.readError) return await save(current, { error: check.readError })
      if (!check.ok) {
        const reason = `tag ${current.tag} cannot be created: ${check.reason === 'version-mismatch'
          ? `VERSION at ${String(current.sha).slice(0, 12)} is ${check.declared}`
          : check.reason}`
        const next = await save(current, {
          state: 'version_pr',
          versionPrBranch: current.versionPrBranch ?? releaseBranchFor(current.version),
          ...VERSION_PR_RESET,
          error: reason,
        })
        await commentMismatch(binding, next, undefined, reason)
        return await processVersionPr(binding, next)
      }
      try {
        await forge.createTag(repository, { name: current.tag, sha: current.sha })
        current = await save(current, { state: 'tagged', error: undefined })
        break
      } catch (error) {
        log(`release ${current.releaseId}: tag failed: ${redact(String(error?.message ?? error))}`)
        current = await save(current, { state: current.state === 'tagged' ? 'tagged' : 'pending', error: redact(String(error?.message ?? error)) })
      }
    }
    if (current.state !== 'tagged' && current.state !== 'released') return current
    return await finishRelease(binding, current)
  }

  async function commentMismatch(binding, record, target, reason) {
    const number = target ?? record.versionPrNumber ?? record.items?.[(record.items?.length ?? 1) - 1]?.prNumber
    await commentOnce(binding, record, `mismatch:${record.tag}:${record.sha}:${reason}`, number,
      `Release window: ${reason}. No tag was created; the window stays pending until the repository's version files are fixed.`)
    return record
  }

  /** Create the platform Release for a tagged record (idempotent). */
  async function finishRelease(binding, record) {
    const forge = forgeFor(binding)
    const repository = binding.project.repository
    let current = record
    if (current.state === 'released') return current
    // The notes cover the tag range, so a record resumed after a restart
    // (including one resolved before this range rule) is refreshed here.
    const notes = notesOf(binding, current, current.tag)
    if (notes !== current.notes) current = await save(current, { notes })

    let release = null
    try {
      release = await forge.findRelease(repository, current.tag)
    } catch (error) {
      log(`release ${current.releaseId}: release lookup failed: ${redact(String(error?.message ?? error))}`)
    }
    if (!release) {
      try {
        release = await forge.createRelease(repository, {
          tag: current.tag, title: current.title, notes: current.notes, sha: current.sha,
        })
      } catch (error) {
        // The release may have been created by an earlier attempt whose
        // receipt was lost (or by the lookup failing): look once more before
        // recording a retryable failure.
        try { release = await forge.findRelease(repository, current.tag) } catch { release = null }
        if (!release) {
          log(`release ${current.releaseId}: release failed: ${redact(String(error?.message ?? error))}`)
          return await save(current, { state: 'tagged', error: redact(String(error?.message ?? error)) })
        }
      }
    }
    return await save(current, { state: 'released', url: release?.url ?? current.url ?? null, error: undefined })
  }

  /**
   * The version sync PR was merged: tag its merge commit with the version its
   * `VERSION` file declares. After that merge the version is never recomputed.
   */
  async function finishVersionPr(binding, record) {
    const forge = forgeFor(binding)
    const repository = binding.project.repository
    let sha = record.versionPrMergeSha
    if (!sha && record.versionPrNumber) {
      try {
        sha = await forge.getMergeCommit(repository, record.versionPrNumber)
      } catch (error) {
        log(`release ${record.releaseId}: release PR merge commit lookup failed: ${redact(String(error?.message ?? error))}`)
        return await save(record, { error: redact(String(error?.message ?? error)) })
      }
    }
    if (!sha) return await save(record, { error: 'release PR merge commit is not available yet' })

    const check = await readCommitVersion(forge, repository, sha)
    if (check.readError) return await save(record, { error: check.readError })
    const fail = async (reason) => {
      const saved = await save(record, { error: reason, sha, versionPrMergeSha: sha })
      return await commentMismatch(binding, saved, record.versionPrNumber, reason)
    }
    if (!check.ok) {
      if (check.reason === 'version-invalid') return await fail(`VERSION at the release PR merge commit ${String(sha).slice(0, 12)} is not a strict X.Y.Z version`)
      if (check.reason === 'package-json-invalid') return await fail('package.json at the release PR merge commit is not valid JSON')
      if (check.reason === 'package-json-mismatch') return await fail(`package.json version ${check.packageVersion} does not match VERSION ${check.declared}`)
      return await fail(`release PR merge commit version check failed (${check.reason})`)
    }
    const declared = check.declared

    let tags
    try {
      tags = await forge.listTags(repository)
    } catch (error) {
      log(`release ${record.releaseId}: tag list failed: ${redact(String(error?.message ?? error))}`)
      return await save(record, { error: redact(String(error?.message ?? error)) })
    }
    const tag = formatTag(declared)
    const existing = tags.find(item => item.name === tag)
    if (existing && existing.sha && existing.sha !== sha) {
      // The version was taken by another commit: take the next available one
      // (a new version sync PR), never move the existing tag.
      return await restartAndContinue(binding, record, declared, tags,
        `tag ${tag} already points at another commit; preparing the next patch version`)
    }
    const latest = latestTaggedVersion(tags)
    if (!existing && latest !== null && compareVersions(declared, latest) <= 0) {
      return await restartAndContinue(binding, record, latest, tags,
        `VERSION ${declared} is not above the latest tag ${formatTag(latest)}; preparing the next patch version`)
    }
    record = await save(record, {
      version: declared, tag, title: `Release ${tag}`,
      notes: notesOf(binding, record, tag),
      sha, versionPrMergeSha: sha, state: existing ? 'tagged' : 'pending', error: undefined,
    })
    return await tagAndRelease(binding, record)
  }

  /**
   * State `version_pr`: obtain the version sync PR (reuse an open one; start a
   * Worker Run when none exists) and wait for a human to merge it.
   */
  async function processVersionPr(binding, record) {
    const forge = forgeFor(binding)
    const repository = binding.project.repository
    const retryLimit = Math.max(1, binding.policy?.retryLimit ?? 3)
    let current = record
    if (current.versionPrMerged) return await finishVersionPr(binding, current)
    const activeRun = current.versionPrRunId ? repo.runOf(current.versionPrRunId) : null
    const runActive = activeRun && (activeRun.status === 'queued' || activeRun.status === 'running')

    if (typeof forge.findPrForBranch === 'function') {
      let prs
      try {
        prs = await forge.findPrForBranch(repository, current.versionPrBranch)
      } catch (error) {
        log(`release ${current.releaseId}: release PR lookup failed: ${redact(String(error?.message ?? error))}`)
        return await save(current, { error: redact(String(error?.message ?? error)) })
      }
      const list = Array.isArray(prs) ? prs : []
      const active = list.filter(item => item.merged === true ||
        ['open', 'opened', 'merged'].includes(String(item.state ?? '').toLowerCase()))
      const pr = active.find(item => item.number === current.versionPrNumber) ?? active[0]
      if (pr) {
        const state = String(pr.state ?? '').toLowerCase()
        const merged = pr.merged === true || state === 'merged'
        if (merged) {
          current = await save(current, {
            versionPrNumber: pr.number, versionPrNumbers: releasePrNumbersOf({ ...current, versionPrNumber: pr.number }),
            versionPrMerged: true, error: undefined,
          })
          return await finishVersionPr(binding, current)
        }
        if (current.versionPrNumber !== pr.number || current.error) {
          current = await save(current, {
            versionPrNumber: pr.number, versionPrNumbers: releasePrNumbersOf({ ...current, versionPrNumber: pr.number }),
            error: undefined,
          })
        }
        return current
      }
      const closed = list.find(item => String(item.state ?? '').toLowerCase() === 'closed')
      if (closed) {
        if (runActive) return current
        // A human closed the version PR without merging: retry with a fresh
        // Worker Run on the fixed branch (bounded by the retry limit).
        if (current.versionPrNumber !== undefined || !current.error) {
          current = await save(current, {
            ...VERSION_PR_RESET,
            versionPrAttempts: current.versionPrAttempts ?? 0,
            versionPrNumbers: releasePrNumbersOf({ ...current, versionPrNumber: current.versionPrNumber }),
            error: `release PR #${closed.number} was closed without merging`,
          })
        }
      } else if (current.versionPrNumber && (current.versionPrAttempts ?? 0) < retryLimit) {
        // The PR number is already known (it was found on an earlier tick):
        // keep waiting for its merge event instead of starting a duplicate Run.
        return current
      }
    }

    if (runActive) return current
    const attempts = current.versionPrAttempts ?? 0
    if (attempts >= retryLimit) {
      return await exhaustVersionPr(binding, current,
        current.error ?? `release PR was not created after ${attempts} worker run(s)`)
    }
    if (typeof startVersionRun !== 'function') {
      return await save(current, { error: 'release PR worker run is unavailable' })
    }
    try {
      const started = await startVersionRun(binding, current)
      return await save(current, { versionPrRunId: started?.runId, versionPrAttempts: attempts + 1, error: undefined })
    } catch (error) {
      log(`release ${current.releaseId}: version PR run failed to start: ${redact(String(error?.message ?? error))}`)
      return await save(current, { error: redact(String(error?.message ?? error)), versionPrAttempts: attempts + 1 })
    }
  }

  function summary(record) {
    return {
      releaseId: record.releaseId,
      state: record.state,
      ...(record.tag ? { tag: record.tag } : {}),
      ...(record.versionPrNumber ? { versionPrNumber: record.versionPrNumber } : {}),
      ...(record.state === 'released' ? { url: record.url ?? null } : {}),
      ...(record.error ? { error: record.error } : {}),
    }
  }

  /**
   * Advance a record from whatever step was last confirmed to a finished
   * release: resolve (merge commits, declared bumps, version, notes), then
   * either tag directly (the last commit already declares the version) or
   * prepare a version sync PR, then the tag, then the Release.
   */
  async function process(binding, record) {
    let current = record
    if (current.state === 'released' || current.state === 'no_release' || current.state === 'blocked') return current
    if (current.state === 'tagged') return await finishRelease(binding, current)
    if (current.state === 'version_pr') return await processVersionPr(binding, current)
    if (current.state === 'pending' && current.version && Array.isArray(current.items)) {
      // A record resolved before the highest-declared-version rule may carry a
      // bump-derived target (for example 0.16.1 for PRs that declared 0.16.0).
      // Re-resolve it so an unbumped window closes instead of opening a PR.
      const highest = highestDeclaredVersion(current.items)
      if (highest && compareVersions(highest, current.version) < 0) {
        current = await resolveRecord(binding, current)
        if (current.state === 'no_release' || !current.version || !current.tag || !current.sha) return current
      }
    }
    if (!current.version || !current.tag || !current.sha || !Array.isArray(current.items)) {
      current = await resolveRecord(binding, current)
      if (!current.version || !current.tag || !current.sha) return current
    }
    if (current.state === 'version_pr') return await processVersionPr(binding, current)

    // A commit whose VERSION/package.json already equals the window version can
    // be tagged directly; otherwise a Worker Run writes the version first.
    const forge = forgeFor(binding)
    const check = await readCommitVersion(forge, binding.project.repository, current.sha, current.version)
    if (check.readError) return await save(current, { error: check.readError })
    if (!check.ok) {
      const next = await save(current, {
        state: 'version_pr',
        versionPrBranch: releaseBranchFor(current.version),
        ...VERSION_PR_RESET,
        error: undefined,
      })
      return await processVersionPr(binding, next)
    }
    const after = await tagAndRelease(binding, current)
    if (after.state === 'version_pr') return await processVersionPr(binding, after)
    return after
  }

  /**
   * Handle one merged-PR event by adding it to the workspace's open release
   * window (or starting one). The window closes `releaseWindowMs` after its
   * first merge; a re-delivered merge never adds the PR twice. A release
   * version sync PR is recognised and advances its window instead of joining
   * a new window.
   */
  async function onPrMerged(binding, event) {
    if (event?.kind !== 'pr_merged' || event.objectType !== 'pr') return { state: 'skipped', reason: 'not-merged' }
    if (binding.policy?.release === false) return { state: 'skipped', reason: 'disabled' }
    const repository = binding.project.repository
    const ticket = repo.tickets.get(ticketKey(binding.workspaceId, repository, 'pr', event.number))
    const branch = ticket?.branch ?? event.headRef ?? ''

    // A release version sync PR never joins a new window. Its merge advances
    // the window that created it.
    const isCurrentReleasePr = (record) => record.versionPrNumber === event.number ||
      (['pending', 'version_pr'].includes(record.state) && record.versionPrBranch &&
        ((branch && record.versionPrBranch === branch) || (event.headRef && record.versionPrBranch === event.headRef)))
    const releasePrRecord = batchesOf(binding).find(record =>
      releasePrNumbersOf(record).includes(event.number) || isCurrentReleasePr(record))
    if (releasePrRecord) {
      if (!isCurrentReleasePr(releasePrRecord)) {
        // A re-delivered merge of an earlier release PR (for example after the
        // window moved to a newer version sync PR): never advance the new one.
        return { state: releasePrRecord.state, releaseId: releasePrRecord.releaseId, ignoredReleasePr: true }
      }
      if (releasePrRecord.state === 'released') {
        return { state: 'released', releaseId: releasePrRecord.releaseId, ...(releasePrRecord.tag ? { tag: releasePrRecord.tag } : {}), url: releasePrRecord.url ?? null }
      }
      if (releasePrRecord.state === 'tagged') {
        return { state: 'tagged', releaseId: releasePrRecord.releaseId, ...(releasePrRecord.tag ? { tag: releasePrRecord.tag } : {}) }
      }
      if (releasePrRecord.state === 'blocked') {
        return { state: 'blocked', releaseId: releasePrRecord.releaseId, ...(releasePrRecord.tag ? { tag: releasePrRecord.tag } : {}), ignoredReleasePr: true }
      }
      if (releasePrRecord.versionPrMerged && releasePrRecord.versionPrNumber === event.number) {
        return { state: 'version-pr', releaseId: releasePrRecord.releaseId, duplicate: true }
      }
      const saved = await save(releasePrRecord, {
        versionPrNumber: event.number,
        versionPrNumbers: releasePrNumbersOf({ ...releasePrRecord, versionPrNumber: event.number }),
        versionPrMerged: true, error: undefined,
      })
      return { state: 'version-pr', releaseId: saved.releaseId, ...(saved.tag ? { tag: saved.tag } : {}) }
    }

    if (!ticket) return { state: 'skipped', reason: 'ticket-missing' }
    if (ticket.source?.kind !== 'run') return { state: 'skipped', reason: 'not-internal' }
    const base = binding.policy.baseBranch ?? 'main'
    const target = event.baseRef ?? ticket.baseRef ?? ''
    if (target !== base) return { state: 'skipped', reason: 'not-base-branch' }

    // A PR already handled by the earlier per-PR release flow (records
    // without window items) is never released a second time.
    const legacy = repo.releasesOfWorkspace(binding.workspaceId)
      .find(record => record.repository === repository && !Array.isArray(record.items) && record.prNumber === ticket.number)
    if (legacy) {
      if (legacy.state === 'released') {
        return { state: 'released', releaseId: legacy.releaseId, ...(legacy.tag ? { tag: legacy.tag } : {}), url: legacy.url ?? null }
      }
      return { state: 'skipped', reason: `legacy-${legacy.state}`, releaseId: legacy.releaseId }
    }

    const existing = recordWithPr(binding, ticket.number)
    if (existing) {
      if (existing.state === 'released') {
        return { state: 'released', releaseId: existing.releaseId, ...(existing.tag ? { tag: existing.tag } : {}), url: existing.url ?? null }
      }
      if (existing.state === 'no_release') {
        return { state: 'no_release', releaseId: existing.releaseId, duplicate: true }
      }
      if (existing.state === 'blocked') {
        return { state: 'blocked', releaseId: existing.releaseId, duplicate: true }
      }
      return { state: 'queued', releaseId: existing.releaseId, dueAt: existing.dueAt, duplicate: true }
    }

    const at = stamp()
    const issue = issueOf(binding, ticket)
    const item = {
      prNumber: ticket.number,
      ...(ticket.title ? { title: ticket.title } : {}),
      mergedAt: at,
      ...(issue ? { issueNumber: issue.number, ...(issue.title ? { issueTitle: issue.title } : {}) } : {}),
    }
    const open = batchesOf(binding).find(record => record.state === 'open')
    if (open) {
      const next = await save(open, { items: [...open.items, item] })
      return { state: 'queued', releaseId: next.releaseId, dueAt: next.dueAt }
    }
    const record = {
      releaseId: releaseIdOf(binding.workspaceId, repository, ticket.number),
      workspaceId: binding.workspaceId,
      repository,
      state: 'open',
      openedAt: at,
      dueAt: new Date(now() + releaseWindowMsOf(binding)).toISOString(),
      items: [item],
      createdAt: at,
      updatedAt: at,
    }
    await repo.releases.put(record.releaseId, record)
    return { state: 'queued', releaseId: record.releaseId, dueAt: record.dueAt }
  }

  /**
   * Close every window whose due time has passed and finish pending releases.
   * Called by the service timer and after each merge; returns a summary per
   * touched record.
   */
  async function tick(binding) {
    if (binding.policy?.release === false) return []
    const out = []
    // Windows are released in order: a later window waits until the earlier
    // unfinished window has been tagged and released, so its version is
    // computed from the tag that window produced.
    let earlierActive = false
    for (const record of batchesOf(binding)) {
      if (record.state === 'released' || record.state === 'blocked' || record.state === 'no_release') continue
      if (earlierActive) continue
      if (record.state === 'open') {
        const due = Date.parse(record.dueAt)
        if (Number.isFinite(due) && now() < due) continue
        const closed = await save(record, { state: 'pending', error: undefined })
        const result = await process(binding, closed)
        out.push(summary(result))
        if (!RELEASE_DONE_STATES.has(result.state)) earlierActive = true
        continue
      }
      if (record.state === 'pending' || record.state === 'version_pr' || record.state === 'tagged') {
        const result = await process(binding, record)
        out.push(summary(result))
        if (!RELEASE_DONE_STATES.has(result.state)) earlierActive = true
      }
    }
    return out
  }

  return { onPrMerged, tick }
}

/** The highest declared version among resolved items that declares a bump. */
function highestDeclaredVersion(items = []) {
  let best = null
  for (const item of items) {
    const version = item?.declaredVersion
    if (!version || item.bump === 'none' || item.invalidVersion) continue
    if (best === null || compareVersions(version, best) > 0) best = version
  }
  return best
}
