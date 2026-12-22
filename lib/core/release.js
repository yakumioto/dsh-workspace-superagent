// Post-merge release: a human merges an internal PR into the base branch and
// the plugin creates the `vX.Y.Z` tag and the platform Release for the version
// recorded in the top-level `VERSION` file at the merge commit.
//
// Strong validation, never a guess: the version file must hold a strict
// `X.Y.Z` (an optional leading `v` and surrounding whitespace are allowed and
// normalized; the project's v0.0.0 rule) and it must be greater than every
// `vX.Y.Z` tag that already exists. A merge that does not raise the version is blocked
// (no tag, no release) and reported on the PR. The same check runs before
// the merge in readiness: a PR whose version is not raised is not marked
// ready, is commented on, and gets a version-bump Run. Every external write is
// guarded by a durable per-PR release record, so a retry or a restart resumes
// (resolve → tag → release) instead of duplicating a tag or a release.
import { ticketKey } from '../store/domain.js'
import { redact } from '../util/redact.js'
import { shortHash } from '../util/ids.js'

/** The top-level repository file that holds the release version. */
export const VERSION_FILE = 'VERSION'

const VERSION_BODY = '(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)'
const VERSION_RE = new RegExp(`^${VERSION_BODY}$`)
const VERSION_FILE_RE = new RegExp(`^v?${VERSION_BODY}$`)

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

/** The highest `vX.Y.Z` tag version among the platform tags, or null. */
export function latestTaggedVersion(tags = []) {
  let latest = null
  for (const tag of tags) {
    const name = String(tag?.name ?? '')
    if (!name.startsWith('v')) continue
    const version = name.slice(1)
    if (!isValidVersion(version)) continue
    if (latest === null || compareVersions(version, latest) > 0) latest = version
  }
  return latest
}

/**
 * Pre-merge version check: the version in the `VERSION` file at the PR head
 * must normalize to a strict X.Y.Z and be higher than every existing `vX.Y.Z`
 * tag. Without it a merge would be blocked post-merge (strong validation), so
 * readiness refuses to mark the Issue ready and reports it on the PR instead.
 * `version` is the raw `VERSION` file content (or null when the file is missing).
 */
export function checkPreMergeVersion({ version, tags = [] }) {
  const raw = String(version ?? '').trim()
  const normalized = parseVersionFile(raw)
  if (!normalized) return { ok: false, reason: 'version-invalid', version: raw }
  const latest = latestTaggedVersion(tags)
  if (latest !== null && compareVersions(normalized, latest) <= 0) {
    return { ok: false, reason: 'version-not-bumped', version: normalized, latestTag: formatTag(latest) }
  }
  return { ok: true, version: normalized, latestTag: latest === null ? null : formatTag(latest) }
}

/** Release notes from the merged PR and its linked Issue. */
export function releaseNotes({ tag, pr = {}, issue = null }) {
  const lines = []
  lines.push(`## ${tag}`)
  lines.push('')
  if (issue && issue.number !== undefined) {
    lines.push(`- Issue #${issue.number}${issue.title ? `: ${issue.title}` : ''}`)
  }
  if (pr?.number !== undefined) {
    lines.push(`- PR #${pr.number}${pr.title ? `: ${pr.title}` : ''}`)
  }
  const body = stripClosingReferences(pr?.body ?? '')
  if (body !== '') {
    lines.push('')
    lines.push('### Notes')
    lines.push('')
    lines.push(body)
  }
  return lines.join('\n').trim() + '\n'
}

/** Remove platform closing keywords (`Closes #7`, `Fixes owner/repo#7`) from PR text. */
export function stripClosingReferences(text) {
  return String(text ?? '')
    .split('\n')
    .filter(line => !/^\s*(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+(?:[\w.-]+\/[\w.-]+)?#\d+\s*$/i.test(line))
    .join('\n')
    .trim()
}

function blockedCommentText({ version, existingTag, reason }) {
  if (reason === 'version-invalid') {
    return `Release blocked: \`VERSION\` at the merge commit has no valid version (expected X.Y.Z, with an optional leading v, for the v0.0.0 rule). The top-level \`VERSION\` file is the only version source; add or fix it in a follow-up PR and merge it. No tag or release was created.`
  }
  if (reason === 'version-already-released') {
    return `Release blocked: tag \`${formatTag(version)}\` already exists at another commit. No tag or release was changed; raise the version in \`VERSION\` in a follow-up PR and merge it.`
  }
  return `Release blocked: \`VERSION\` version is ${version} but the latest tag is ${existingTag ?? '(none)'}. A merged PR must raise the version (v0.0.0 rule). Bump \`VERSION\` in a follow-up PR and merge it; no tag or release was created.`
}

/** Comment posted on a PR whose version check failed before merging. */
export function preMergeVersionComment({ version, latestTag, reason }) {
  if (reason === 'version-invalid') {
    return `Version check failed: \`VERSION\` at the PR head has no valid version (expected X.Y.Z, with an optional leading v, for the v0.0.0 rule). The top-level \`VERSION\` file is the only version source; add or fix it before merging; otherwise the post-merge release is blocked.`
  }
  return `Version check failed: \`VERSION\` version is ${version} but the latest tag is ${latestTag ?? '(none)'}. A merged PR must raise the version (v0.0.0 rule). Bump \`VERSION\` before merging; otherwise the post-merge release is blocked.`
}

/**
 * @param {object} input
 * @param {object} input.repo storage repo (tickets, releases, calls)
 * @param {(binding: object) => object} input.forgeFor ForgePort for a binding
 */
export function createReleaseManager({ repo, forgeFor, log = () => {} }) {
  const releaseIdOf = (workspaceId, prNumber) => `release:${workspaceId}:pr:${prNumber}`

  function recordOf(workspaceId, prNumber) {
    return repo.releases.get(releaseIdOf(workspaceId, prNumber))
  }

  async function save(record, patch) {
    const next = { ...record, ...patch, updatedAt: new Date().toISOString() }
    await repo.releases.put(next.releaseId, next)
    return next
  }

  /**
   * Report a blocked merge on the PR once. The comment is guarded by the
   * CallIntent ledger keyed by (PR, tag, reason), so a re-delivered merge or
   * a restart never posts it twice.
   */
  async function reportBlocked(binding, record, { pr, version, existingTag, reason }) {
    const key = `${record.tag ?? 'invalid'}:${reason}`
    const callId = `release:comment:${binding.workspaceId}:${pr?.number}:${key}`
    const existing = repo.calls.get(callId)
    if (!existing) {
      const text = blockedCommentText({ version, existingTag, reason })
      const intent = {
        callId, workspaceId: binding.workspaceId, runId: 'main',
        toolName: 'superagent_release_comment', argumentsDigest: shortHash(text),
        expectedExternal: { number: pr?.number, bodyDigest: shortHash(text) },
        status: 'intent', createdAt: new Date().toISOString(),
      }
      await repo.calls.put(callId, intent)
      try {
        const forge = forgeFor(binding)
        const posted = typeof forge.comment === 'function' && pr?.number !== undefined
          ? await forge.comment(binding.project.repository, pr.number, text, { objectType: 'pr' })
          : null
        await repo.calls.put(callId, { ...intent, status: 'confirmed', receipt: { commentId: posted?.id ?? null, url: posted?.url ?? null } })
      } catch (error) {
        // Never retried: a lost response could mean the comment is already
        // there, and a second identical comment is worse than none.
        await repo.calls.put(callId, { ...intent, status: 'unknown', lastError: redact(String(error?.message ?? error)) })
        log(`release ${record.releaseId}: blocked comment failed: ${redact(String(error?.message ?? error))}`)
      }
    }
    return { state: 'blocked', reason, releaseId: record.releaseId, ...(record.tag ? { tag: record.tag } : {}) }
  }

  /**
   * Advance a tracking record from whatever step was last confirmed to a
   * finished release: resolve (merge commit, version, validation, notes),
   * then the tag, then the Release.
   */
  async function process(binding, record) {
    const forge = forgeFor(binding)
    const repository = binding.project.repository
    let current = record
    if (current.state === 'blocked' || current.state === 'released') return current
    if (!current.tag || !current.sha) {
      // Resolve the merged version.
      let sha = null
      try { sha = await forge.getMergeCommit(repository, current.prNumber) } catch (error) {
        log(`release ${current.releaseId}: merge commit lookup failed: ${redact(String(error?.message ?? error))}`)
        return await save(current, { state: 'pending', error: redact(String(error?.message ?? error)) })
      }
      if (!sha) return await save(current, { state: 'pending', error: 'merge commit is not available yet' })
      let raw = null
      try { raw = await forge.getFile(repository, VERSION_FILE, sha) } catch (error) {
        log(`release ${current.releaseId}: VERSION read failed: ${redact(String(error?.message ?? error))}`)
        return await save(current, { state: 'pending', sha, error: redact(String(error?.message ?? error)) })
      }
      const version = parseVersionFile(raw)
      if (!version) {
        const rawVersion = String(raw ?? '').trim()
        current = await save(current, { state: 'blocked', reason: 'version-invalid', prNumber: current.prNumber, sha, version: rawVersion })
        return await reportBlocked(binding, current, { pr: { number: current.prNumber }, version: rawVersion, reason: 'version-invalid' })
      }
      const tag = formatTag(version)
      let tags = []
      try { tags = await forge.listTags(repository) } catch (error) {
        log(`release ${current.releaseId}: tag list failed: ${redact(String(error?.message ?? error))}`)
        return await save(current, { state: 'pending', sha, error: redact(String(error?.message ?? error)) })
      }
      const existingTag = tags.find(item => item.name === tag)
      if (existingTag && existingTag.sha && existingTag.sha !== sha) {
        current = await save(current, { state: 'blocked', reason: 'version-already-released', prNumber: current.prNumber, sha, tag, version })
        return await reportBlocked(binding, current, { pr: { number: current.prNumber }, version, existingTag: tag, reason: 'version-already-released' })
      }
      const adopted = Boolean(existingTag && existingTag.sha === sha)
      // The same check readiness runs before the merge; a tag already at this
      // merge commit is adopted instead.
      const check = checkPreMergeVersion({ version, tags })
      if (!adopted && !check.ok) {
        current = await save(current, { state: 'blocked', reason: check.reason, prNumber: current.prNumber, sha, tag, version, existingTag: check.latestTag })
        return await reportBlocked(binding, current, { pr: { number: current.prNumber }, version, existingTag: check.latestTag, reason: check.reason })
      }
      const ticket = repo.tickets.get(ticketKey(binding.workspaceId, repository, 'pr', current.prNumber))
      const issueLink = (ticket?.links ?? []).find(link =>
        link.relation === 'implements' && repo.tickets.get(link.ticketId)?.objectType === 'issue')
      const issueTicket = issueLink ? repo.tickets.get(issueLink.ticketId) : null
      const notes = releaseNotes({
        tag,
        pr: { number: current.prNumber, title: ticket?.title ?? '', body: ticket?.body ?? '' },
        issue: issueTicket ? { number: issueTicket.number, title: issueTicket.title } : null,
      })
      current = await save(current, {
        tag, version, sha, notes, title: `Release ${tag}`,
        state: adopted ? 'tagged' : 'pending', error: undefined,
      })
    }

    // Step 1: the tag. `listTags` is the source of truth across restarts.
    let tags
    try { tags = await forge.listTags(repository) } catch (error) {
      log(`release ${current.releaseId}: tag list failed: ${redact(String(error?.message ?? error))}`)
      return await save(current, { state: current.state === 'tagged' ? 'tagged' : 'pending', error: redact(String(error?.message ?? error)) })
    }
    const existing = tags.find(tag => tag.name === current.tag)
    if (existing) {
      if (existing.sha && current.sha && existing.sha !== current.sha) {
        current = await save(current, { state: 'blocked', reason: 'version-already-released' })
        return await reportBlocked(binding, current, {
          pr: { number: current.prNumber }, version: current.version, existingTag: current.tag, reason: 'version-already-released',
        })
      }
      if (current.state === 'pending') current = await save(current, { state: 'tagged', error: undefined })
    } else {
      try {
        await forge.createTag(repository, { name: current.tag, sha: current.sha })
      } catch (error) {
        log(`release ${current.releaseId}: tag failed: ${redact(String(error?.message ?? error))}`)
        return await save(current, { state: 'pending', error: redact(String(error?.message ?? error)) })
      }
      current = await save(current, { state: 'tagged', error: undefined })
    }

    // Step 2: the Release. An existing Release for the tag is adopted.
    let release = null
    try {
      release = await forge.findRelease(repository, current.tag)
    } catch (error) {
      log(`release ${current.releaseId}: release lookup failed: ${redact(String(error?.message ?? error))}`)
    }
    if (!release) {
      try {
        release = await forge.createRelease(repository, {
          tag: current.tag, title: current.title, notes: current.notes,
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
   * Handle one merged-PR event. Idempotent: a re-delivered merge or a retry
   * of a failed record never creates a second tag or release.
   */
  async function onPrMerged(binding, event) {
    if (binding.policy?.release === false) return { state: 'skipped', reason: 'disabled' }
    if (event?.kind !== 'pr_merged' || event.objectType !== 'pr') return { state: 'skipped', reason: 'not-merged' }
    const ticket = repo.tickets.get(ticketKey(binding.workspaceId, binding.project.repository, 'pr', event.number))
    if (!ticket) return { state: 'skipped', reason: 'ticket-missing' }
    if (ticket.source?.kind !== 'run') return { state: 'skipped', reason: 'not-internal' }
    const base = binding.policy.baseBranch ?? 'main'
    const target = event.baseRef ?? ticket.baseRef ?? ''
    if (target !== base) return { state: 'skipped', reason: 'not-base-branch' }

    const prior = recordOf(binding.workspaceId, ticket.number)
    if (prior?.state === 'released') return { state: 'released', releaseId: prior.releaseId, url: prior.url ?? null }
    if (prior?.state === 'blocked') {
      return { state: 'blocked', reason: prior.reason, releaseId: prior.releaseId, ...(prior.tag ? { tag: prior.tag } : {}) }
    }
    let record = prior ?? {
      releaseId: releaseIdOf(binding.workspaceId, ticket.number),
      workspaceId: binding.workspaceId,
      repository: binding.project.repository,
      prNumber: ticket.number,
      state: 'pending',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    if (!prior) await repo.releases.put(record.releaseId, record)
    record = await process(binding, record)
    if (record.state === 'blocked') {
      // process() already reported and saved the reason; keep the shape.
      return { state: 'blocked', reason: record.reason, releaseId: record.releaseId, ...(record.tag ? { tag: record.tag } : {}) }
    }
    return { state: record.state, releaseId: record.releaseId, ...(record.tag ? { tag: record.tag } : {}), url: record.url ?? null, ...(record.error ? { error: record.error } : {}) }
  }

  /** Finish every release of a workspace that was left unresolved, pending or tagged. */
  async function retryPending(binding) {
    if (binding.policy?.release === false) return []
    const out = []
    for (const record of repo.releasesOfWorkspace(binding.workspaceId)) {
      if (record.state !== 'pending' && record.state !== 'tagged') continue
      if (record.repository !== binding.project.repository) continue
      try {
        const result = await process(binding, record)
        out.push({ releaseId: result.releaseId, state: result.state })
      } catch (error) {
        log(`release ${record.releaseId}: retry failed: ${redact(String(error?.message ?? error))}`)
      }
    }
    return out
  }

  return { onPrMerged, retryPending }
}
