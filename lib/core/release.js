// Post-merge release window: a human merges internal PRs into the base
// branch; the plugin collects every merged internal PR in a configurable
// window (default 5 minutes) and then creates ONE `vX.Y.Z` tag and ONE
// platform Release for the whole window.
//
// Each merged PR declares its intended version bump in the top-level `VERSION`
// file at its merge commit (the v0.0.0 rule: strict `X.Y.Z`, an optional
// leading `v` and surrounding whitespace are normalized). The window's bump
// type is the highest declared level among the merged PRs (major > minor >
// patch), applied once to the latest existing `vX.Y.Z` tag. The tag is created
// at the last merged PR's merge commit; the Release notes list every PR and
// its linked Issue. A missing or invalid `VERSION` at one PR's merge commit is
// reported on that PR once and counts as a patch bump. Every external write is
// guarded by a durable release-window record, so a retry or a restart resumes
// (resolve → tag → release) instead of duplicating a tag or a release.
import { ticketKey } from '../store/domain.js'
import { redact } from '../util/redact.js'
import { shortHash } from '../util/ids.js'

/** The top-level repository file that holds the release version. */
export const VERSION_FILE = 'VERSION'

/** How long merged PRs are collected before a release is created (5 minutes). */
export const DEFAULT_RELEASE_WINDOW_MS = 5 * 60 * 1000

const VERSION_BODY = '(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)'
const VERSION_RE = new RegExp(`^${VERSION_BODY}$`)
const VERSION_FILE_RE = new RegExp(`^v?${VERSION_BODY}$`)

const BUMP_LEVEL = { patch: 1, minor: 2, major: 3 }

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
  const baseParts = parseVersion(parseVersionFile(latestVersion ?? '0.0.0') ?? '0.0.0')
  if (!declared || !baseParts) return 'patch'
  if (declared.major > baseParts.major) return 'major'
  if (declared.major === baseParts.major && declared.minor > baseParts.minor) return 'minor'
  return 'patch'
}

/** The highest bump level among `bumps` (major > minor > patch); patch when empty. */
export function highestBump(bumps = []) {
  let best = 'patch'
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
 * PR that fails this check still releases: the window treats it as a patch
 * bump.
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
    .filter(line => !/^\s*(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+(?:[\w.-]+\/[\w.-]+)?#\d+\s*$/i.test(line))
    .join('\n')
    .trim()
}

/** Comment posted on a PR whose version check failed before merging. */
export function preMergeVersionComment({ version, latestTag, reason }) {
  if (reason === 'version-invalid') {
    return `Version check failed: \`VERSION\` at the PR head has no valid version (expected X.Y.Z, with an optional leading v, for the v0.0.0 rule). The top-level \`VERSION\` file is the only version source; add or fix it before merging, otherwise the release window counts this PR as a patch bump.`
  }
  return `Version check failed: \`VERSION\` version is ${version} but the latest tag is ${latestTag ?? '(none)'}. A merged PR should raise the version (v0.0.0 rule) so its release window carries the intended bump. Bump \`VERSION\` before merging; otherwise the release window falls back to a patch bump for this PR.`
}

/**
 * @param {object} input
 * @param {object} input.repo storage repo (tickets, releases, calls)
 * @param {(binding: object) => object} input.forgeFor ForgePort for a binding
 * @param {() => number} [input.now] current time in ms (tests inject a clock)
 */
export function createReleaseManager({ repo, forgeFor, now = () => Date.now(), log = () => {} }) {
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

  function notesOf(tag, items) {
    return releaseNotes({
      tag,
      items: items.map(item => ({
        number: item.prNumber,
        title: item.title,
        ...(item.issueNumber !== undefined
          ? { issue: { number: item.issueNumber, ...(item.issueTitle ? { title: item.issueTitle } : {}) } }
          : {}),
      })),
    })
  }

  /**
   * Report a missing or invalid `VERSION` at one PR's merge commit on that PR
   * once. Guarded by the CallIntent ledger keyed by (PR, merge commit), so a
   * retry or a restart never posts the same comment twice.
   */
  async function reportInvalidVersion(binding, record, item) {
    const callId = `release:invalid-version:${binding.workspaceId}:${record.repository}:${item.prNumber}:${item.sha}`
    if (repo.calls.get(callId)) return
    const text = `Release window: \`VERSION\` at the merge commit of PR #${item.prNumber} has no valid version (expected strict X.Y.Z, with an optional leading v, for the v0.0.0 rule). The top-level \`VERSION\` file is the only version source; this PR counts as a patch bump in its release window. Fix \`VERSION\` in a follow-up PR.`
    const intent = {
      callId, workspaceId: binding.workspaceId, runId: 'system',
      toolName: 'superagent_release_comment', argumentsDigest: shortHash(text),
      expectedExternal: { number: item.prNumber, bodyDigest: shortHash(text) },
      status: 'intent', createdAt: stamp(),
    }
    await repo.calls.put(callId, intent)
    try {
      const forge = forgeFor(binding)
      const posted = typeof forge.comment === 'function'
        ? await forge.comment(binding.project.repository, item.prNumber, text, { objectType: 'pr' })
        : null
      await repo.calls.put(callId, { ...intent, status: 'confirmed', receipt: { commentId: posted?.id ?? null, url: posted?.url ?? null } })
    } catch (error) {
      // Never retried: a lost response could mean the comment is already
      // there, and a second identical comment is worse than none.
      await repo.calls.put(callId, { ...intent, status: 'unknown', lastError: redact(String(error?.message ?? error)) })
      log(`release ${record.releaseId}: invalid-version comment failed: ${redact(String(error?.message ?? error))}`)
    }
  }

  /**
   * Resolve every item of a window to its merge commit and declared version,
   * then compute the window's single release version, tag and notes. Returns
   * the saved record (still pending) or the record with an error when a
   * platform read failed and a later retry must continue.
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
      if (!item.bump) {
        let raw = null
        try {
          raw = await forge.getFile(repository, VERSION_FILE, sha)
        } catch (error) {
          log(`release ${record.releaseId}: VERSION read failed: ${redact(String(error?.message ?? error))}`)
          return await save(record, { state: 'pending', error: redact(String(error?.message ?? error)) })
        }
        const declared = parseVersionFile(raw)
        if (!declared) {
          resolved.push({ ...item, sha, bump: 'patch', invalidVersion: true })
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
      ...(item.bump ? {} : { bump: classifyBump(item.declaredVersion, latest) }),
    }))
    for (const item of items) {
      if (item.invalidVersion) await reportInvalidVersion(binding, record, item)
    }
    const bump = highestBump(items.map(item => item.bump))
    const version = bumpVersion(latest, bump)
    if (!version) return await save(record, { state: 'pending', error: 'release version could not be resolved' })
    const tag = formatTag(version)
    const sha = items[items.length - 1].sha
    return await save(record, {
      items, version, tag, sha,
      title: `Release ${tag}`,
      notes: notesOf(tag, items),
      state: 'pending',
      error: undefined,
    })
  }

  /**
   * Advance a closed window record from whatever step was last confirmed to a
   * finished release: resolve (merge commits, declared bumps, version, notes),
   * then the tag, then the Release.
   */
  async function process(binding, record) {
    const forge = forgeFor(binding)
    const repository = binding.project.repository
    let current = record
    if (current.state === 'released') return current
    if (!current.version || !current.tag || !current.sha) {
      current = await resolveRecord(binding, current)
      if (!current.version || !current.tag || !current.sha) return current
    }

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
          // creating the tag: move to the next patch version.
          const version = bumpVersion(current.version, 'patch')
          const tag = formatTag(version)
          current = await save(current, {
            version, tag, title: `Release ${tag}`, notes: notesOf(tag, current.items ?? []),
            state: 'pending', error: undefined,
          })
          continue
        }
        if (current.state === 'pending') current = await save(current, { state: 'tagged', error: undefined })
        break
      }
      try {
        await forge.createTag(repository, { name: current.tag, sha: current.sha })
        current = await save(current, { state: 'tagged', error: undefined })
        break
      } catch (error) {
        log(`release ${current.releaseId}: tag failed: ${redact(String(error?.message ?? error))}`)
        current = await save(current, { state: 'pending', error: redact(String(error?.message ?? error)) })
      }
    }
    if (current.state !== 'tagged' && current.state !== 'released') return current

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

  function summary(record) {
    return {
      releaseId: record.releaseId,
      state: record.state,
      ...(record.tag ? { tag: record.tag } : {}),
      ...(record.state === 'released' ? { url: record.url ?? null } : {}),
      ...(record.error ? { error: record.error } : {}),
    }
  }

  /**
   * Handle one merged-PR event by adding it to the workspace's open release
   * window (or starting one). The window closes `releaseWindowMs` after its
   * first merge; a re-delivered merge never adds the PR twice.
   */
  async function onPrMerged(binding, event) {
    if (binding.policy?.release === false) return { state: 'skipped', reason: 'disabled' }
    if (event?.kind !== 'pr_merged' || event.objectType !== 'pr') return { state: 'skipped', reason: 'not-merged' }
    const repository = binding.project.repository
    const ticket = repo.tickets.get(ticketKey(binding.workspaceId, repository, 'pr', event.number))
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
    for (const record of batchesOf(binding)) {
      if (record.state === 'released') continue
      if (record.state === 'open') {
        const due = Date.parse(record.dueAt)
        if (Number.isFinite(due) && now() < due) continue
        const closed = await save(record, { state: 'pending', error: undefined })
        out.push(summary(await process(binding, closed)))
        continue
      }
      if (record.state === 'pending' || record.state === 'tagged') {
        out.push(summary(await process(binding, record)))
      }
    }
    return out
  }

  return { onPrMerged, tick }
}
