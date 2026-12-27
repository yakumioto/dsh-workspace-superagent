// Post-merge release flow (release-please style).
//
// A human merges internal PRs into the base branch. The first merge starts a
// short collection window (`releaseWindowMs`, default 5 minutes); when it
// closes the plugin derives the next version from the Conventional Commits
// titles of every merged internal PR since the latest `vX.Y.Z` tag (`!` is
// major, `feat` is minor, `fix` and `perf` are patch, everything else bumps
// nothing) and opens ONE **release PR** on the fixed `release/<baseBranch>`
// branch through a Worker Run. The Worker updates the repository's version
// files following that project's conventions (or only CHANGELOG.md when it has
// none) and writes the generated CHANGELOG.md entry; this core never reads a
// repository version file and never maintains per-language adapters.
//
// The release PR is continuously maintained, like release-please: while it is
// open, later business PRs merged into the base branch join the same release
// window, the target version and CHANGELOG entry are recomputed, and the SAME
// branch / release PR is updated (there is at most one active release PR per
// workspace and base branch). `releaseWindowMs` only delays the first release
// PR. A human merges that PR; before tagging, the plugin verifies that the
// merged release PR covers the complete pending scope (every business PR
// merged while it was prepared). If the scope is stale, or the tag/version was
// taken by another commit, the plugin never moves a tag and never tags a
// stale release PR: it opens a corrective release PR for the next available
// version through the same branch, bounded by `retryLimit`; at the limit the
// window becomes terminal `blocked` with its error and an operator can recover
// it (idempotently) from the control panel. The same SHA is never commented
// twice.
//
// Every external write is guarded by a durable release window record
// (open -> pending -> version_pr -> tagged -> released, or no_release /
// blocked), so a retry or restart resumes instead of duplicating a tag, a
// Release or a release PR.
import { ticketKey } from '../store/domain.js'
import { redact } from '../util/redact.js'
import { shortHash } from '../util/ids.js'

/** How long merged PRs are collected before a release is created (5 minutes). */
export const DEFAULT_RELEASE_WINDOW_MS = 5 * 60 * 1000

const VERSION_BODY = '(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)'
const VERSION_RE = new RegExp(`^${VERSION_BODY}$`)
const VERSION_LOOSE_RE = new RegExp(`^v?${VERSION_BODY}$`)

/** The baseline version when no `vX.Y.Z` tag exists. */
export const NO_TAG_BASELINE = '0.0.0'

const BUMP_LEVEL = { none: 0, patch: 1, minor: 2, major: 3 }

const RELEASE_IN_FLIGHT_STATES = new Set(['pending', 'version_pr', 'tagged'])
const RELEASE_DONE_STATES = new Set(['released', 'no_release', 'blocked', 'superseded'])
const RELEASE_PR_RESET = {
  versionPrNumber: undefined,
  versionPrRunId: undefined,
  versionPrMerged: false,
  versionPrMergeSha: undefined,
  prVersion: undefined,
  prItemPrs: undefined,
  prBaseSha: undefined,
  prHeadSha: undefined,
  frozenVersion: undefined,
  frozenTag: undefined,
  frozenItemPrs: undefined,
  mergedHeadSha: undefined,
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

export function isValidVersion(text) {
  return parseVersion(text) !== null
}

/**
 * Normalize a version token (an optional leading `v` and surrounding
 * whitespace are allowed) to strict `X.Y.Z`, or null.
 */
export function normalizeVersion(text) {
  const match = VERSION_LOOSE_RE.exec(String(text ?? '').trim())
  if (!match) return null
  return `${match[1]}.${match[2]}.${match[3]}`
}

export function formatTag(version) {
  return `v${String(version).trim()}`
}

/** The fixed branch a release PR for `baseBranch` lives on. */
export function releaseBranchFor(baseBranch) {
  const name = String(baseBranch ?? '').trim() || 'main'
  return `release/${name}`
}

/**
 * True for the release PR branch (`release/<baseBranch>`) and the legacy
 * `release/vX.Y.Z` branches. Release PRs are exempt from base sync and other
 * PR-branch automation; their branch is managed by the release flow.
 */
export function isReleaseBranch(branch) {
  const name = String(branch ?? '').trim()
  return name.startsWith('release/') && name.length > 'release/'.length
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
  const parsed = parseVersion(latestVersion ?? NO_TAG_BASELINE)
  if (!parsed) return null
  if (bump === 'major') return `${parsed.major + 1}.0.0`
  if (bump === 'minor') return `${parsed.major}.${parsed.minor + 1}.0`
  return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`
}

/**
 * The first version at or above `version` that is neither an existing tag nor
 * reserved by another open release window.
 */
export function nextAvailableVersion(version, { tags = [], reserved = [] } = {}) {
  let candidate = isValidVersion(version) ? String(version).trim() : null
  if (!candidate) return null
  const taken = new Set([...taggedVersions(tags), ...reserved.filter(value => isValidVersion(value))])
  while (taken.has(candidate)) candidate = bumpVersion(candidate, 'patch')
  return candidate
}

/** How long merged PRs of one workspace are batched (default 5 minutes). */
export function releaseWindowMsOf(binding) {
  const value = Number(binding?.policy?.releaseWindowMs)
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_RELEASE_WINDOW_MS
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

/** Conventional Commits types accepted on PR titles (issue #172). */
export const CONVENTIONAL_TYPES = ['feat', 'fix', 'docs', 'chore', 'refactor', 'perf', 'test', 'build', 'ci', 'style', 'revert']

const CONVENTIONAL_TITLE_RE = /^([A-Za-z]+)(?:\(([^()\r\n]+)\))?(!)?:\s+(.+)$/

/**
 * Parse a Conventional Commits PR title (`type(scope): summary`; a `!` after
 * the type or scope marks a breaking change). Only the title is used: a
 * `BREAKING CHANGE` footer in the PR body is NOT read, so a breaking change
 * must carry `!` in its title. Returns `{ conventional, type, scope, subject,
 * breaking }`; a non-conforming title has `conventional: false` and contributes
 * no bump.
 */
export function parseConventionalTitle(title) {
  const raw = String(title ?? '').trim().split('\n')[0]
  const match = CONVENTIONAL_TITLE_RE.exec(raw)
  if (!match) {
    return { conventional: false, type: null, scope: null, subject: raw, breaking: false }
  }
  const type = match[1].toLowerCase()
  return {
    conventional: true,
    type: CONVENTIONAL_TYPES.includes(type) ? type : null,
    scope: match[2] ?? null,
    subject: match[4].trim(),
    breaking: Boolean(match[3]),
  }
}

/**
 * The semver bump level one PR title asks for: a breaking `!` marker is
 * `major`, `feat` is `minor`, `fix` and `perf` are `patch`, and every other
 * (or non-conventional) title is `none`.
 */
export function bumpFromTitle(title) {
  const parsed = parseConventionalTitle(title)
  if (parsed.breaking) return 'major'
  if (parsed.type === 'feat') return 'minor'
  if (parsed.type === 'fix' || parsed.type === 'perf') return 'patch'
  return 'none'
}

/**
 * release-please's default `changelog-sections`: which commit type maps to
 * which section and whether that section is hidden by default.
 */
export const CHANGELOG_SECTIONS = [
  { type: 'feat', section: 'Features' },
  { type: 'fix', section: 'Bug Fixes' },
  { type: 'perf', section: 'Performance Improvements' },
  { type: 'revert', section: 'Reverts' },
  { type: 'docs', section: 'Documentation' },
  { type: 'style', section: 'Styles', hidden: true },
  { type: 'chore', section: 'Miscellaneous Chores', hidden: true },
  { type: 'refactor', section: 'Code Refactoring', hidden: true },
  { type: 'test', section: 'Tests', hidden: true },
  { type: 'build', section: 'Build System', hidden: true },
  { type: 'ci', section: 'Continuous Integration', hidden: true },
]

function changelogBullet(parsed, item) {
  const scope = parsed.scope ? `**${parsed.scope}:** ` : ''
  const pr = item.number !== undefined ? ` (#${item.number})` : ''
  return `* ${scope}${parsed.subject}${pr}`
}

/**
 * One CHANGELOG.md entry for a release: the breaking-changes section first,
 * then one section per release-please changelog section in the configured
 * order, in the order the PRs merged.
 */
export function changelogEntry({ version, date, items = [] }) {
  const parsedItems = []
  for (const item of items) {
    if (item?.number === undefined && !item?.title) continue
    parsedItems.push({ item, parsed: parseConventionalTitle(item.title) })
  }
  const lines = [`## ${version} (${date})`, '']
  const breaking = parsedItems.filter(({ parsed }) => parsed.breaking)
  if (breaking.length > 0) {
    lines.push('### ⚠ BREAKING CHANGES', '')
    for (const { parsed, item } of breaking) {
      const scope = parsed.scope ? `**${parsed.scope}:** ` : ''
      const pr = item.number !== undefined ? ` (#${item.number})` : ''
      lines.push(`* ${scope}${parsed.subject}${pr}`)
    }
    lines.push('')
  }
  for (const section of CHANGELOG_SECTIONS) {
    if (section.hidden) continue
    const matched = parsedItems.filter(({ parsed }) => parsed.type === section.type && !parsed.breaking)
    if (matched.length === 0) continue
    lines.push(`### ${section.section}`, '')
    for (const { parsed, item } of matched) lines.push(changelogBullet(parsed, item))
    lines.push('')
  }
  return lines.join('\n').trim() + '\n'
}

/**
 * @param {object} input
 * @param {object} input.repo storage repo (tickets, releases, calls, runs)
 * @param {(binding: object) => object} input.forgeFor ForgePort for a binding
 * @param {() => number} [input.now] current time in ms (tests inject a clock)
 * @param {(binding: object, record: object) => Promise<{runId: string}>} [input.startVersionRun]
 *   schedules the Worker Run that prepares or updates the release PR
 */
export function createReleaseManager({ repo, forgeFor, now = () => Date.now(), log = () => {}, startVersionRun = null }) {
  const stamp = () => new Date(now()).toISOString()
  const releaseIdOf = (workspaceId, repository, prNumber) => `release:${workspaceId}:${repository}:pr:${prNumber}`
  const sameNumbers = (left, right) => Array.isArray(left) && Array.isArray(right)
    && left.length === right.length && left.every((value, index) => value === right[index])
  // One release-state mutation at a time per workspace: an event, a tick and
  // an operator recovery all read-modify-write the same window records.
  const queues = new Map() // workspaceId -> promise chain
  function serialize(workspaceId, task) {
    const prior = queues.get(workspaceId) ?? Promise.resolve()
    const next = prior.then(task)
    queues.set(workspaceId, next.catch(() => {}))
    return next
  }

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
    // Read the latest row before merging: a concurrent writer's changes to
    // fields the patch does not name (for example a new pending PR item) must
    // not be overwritten by this caller's older copy of the record.
    const current = repo.releases.get(record.releaseId) ?? record
    const next = { ...current, ...patch, updatedAt: stamp() }
    await repo.releases.put(next.releaseId, next)
    return next
  }

  /**
   * The head SHA the release Worker's own confirmed push left on the release
   * branch for the current snapshot. A merge whose head differs from it did
   * not merge what the Worker prepared. Both plugin push tools count: a
   * `superagent_push` receipt names the branch it pushed, and a
   * `superagent_create_pr` receipt names the PR head after its own `git push`.
   * A Worker that pushed with a bare `git push` has no receipt here, so its
   * head stays unconfirmed (the merge is then corrected, never tagged).
   */
  function confirmedPushHead(record, branch) {
    if (!record.versionPrRunId || !branch) return undefined
    const pushes = repo.allCalls()
      .filter(call => call.runId === record.versionPrRunId
        && call.status === 'confirmed' && call.receipt?.headSha
        && (call.toolName === 'superagent_push' || call.toolName === 'superagent_create_pr')
        && (call.receipt?.branch ? call.receipt.branch === branch : call.expectedExternal?.branch === branch))
      .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')))
    return pushes.at(-1)?.receipt.headSha
  }

  /**
   * Record that the current release PR of `record` has been merged. The
   * target version/tag, the pending PR set and the merged head are frozen
   * here, so neither a later business PR nor a restart can change this
   * round's release scope. Called from the merge-event and the polling path
   * alike; verification happens in finishVersionPr().
   */
  async function freezeMergedReleasePr(binding, record, { number, headSha, mergeSha } = {}) {
    const current = repo.releases.get(record.releaseId) ?? record
    const prNumber = number ?? current.versionPrNumber
    const items = itemsSinceLastRelease(binding, current)
    const itemPrs = Array.isArray(current.frozenItemPrs)
      ? current.frozenItemPrs
      : items.map(item => item.prNumber)
    const pushed = confirmedPushHead(current, releaseBranchOf(binding, current))
    return await save(current, {
      ...(prNumber !== undefined ? {
        versionPrNumber: prNumber,
        versionPrNumbers: releasePrNumbersOf({ ...current, versionPrNumber: prNumber }),
      } : {}),
      versionPrMerged: true,
      ...(current.frozenVersion ? {} : {
        frozenVersion: current.version,
        frozenTag: current.tag,
        frozenItemPrs: itemPrs,
      }),
      ...(pushed ? { prHeadSha: pushed } : {}),
      ...(headSha ? { mergedHeadSha: headSha } : {}),
      ...(mergeSha ? { versionPrMergeSha: mergeSha } : {}),
      error: undefined,
    })
  }

  function issueOf(binding, ticket) {
    const link = (ticket?.links ?? []).find(item =>
      item.relation === 'implements' && repo.tickets.get(item.ticketId)?.objectType === 'issue')
    return link ? repo.tickets.get(link.ticketId) ?? null : null
  }

  /**
   * Every merged business PR from after the last released window up to and
   * including `record`, in merge order, once per PR. PRs from a window that
   * closed `no_release` (or was blocked) also belong to the next release.
   */
  function itemsSinceLastRelease(binding, record) {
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

  function itemPrsSinceLastRelease(binding, record) {
    return itemsSinceLastRelease(binding, record).map(item => item.prNumber)
  }

  function notesItems(items) {
    return items.map(item => ({
      number: item.prNumber,
      title: item.title,
      ...(item.issueNumber !== undefined
        ? { issue: { number: item.issueNumber, ...(item.issueTitle ? { title: item.issueTitle } : {}) } }
        : {}),
    }))
  }

  function renderFields(binding, record, version, tag) {
    const items = itemsSinceLastRelease(binding, record)
    const date = record.releaseDate ?? new Date(now()).toISOString().slice(0, 10)
    return {
      version, tag, title: `Release ${tag}`, releaseDate: date,
      notes: releaseNotes({ tag, items: notesItems(items) }),
      changelog: changelogEntry({
        version, date,
        items: items.map(item => ({ number: item.prNumber, title: item.title })),
      }),
    }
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

  function baseBranchOf(binding, record) {
    return record.baseBranch ?? binding.policy?.baseBranch ?? 'main'
  }

  function releaseBranchOf(binding, record) {
    return releaseBranchFor(baseBranchOf(binding, record))
  }

  /**
   * Recompute the release target of `record` from the latest tag and every
   * pending merged PR title. Returns `{ failed, record }` (a platform read
   * failure is saved and retried later) or `{ record }` with the fields saved:
   * `no_release` when nothing bumps, otherwise the target version, tag, notes
   * and CHANGELOG entry.
   */
  async function updateTarget(binding, record) {
    const forge = forgeFor(binding)
    const repository = binding.project.repository
    // A merged release PR has frozen its scope: never recompute its target
    // from the tags (the plugin's own tag must not become the next baseline).
    if (record.versionPrMerged || record.frozenVersion) return { record }
    let tags
    try {
      tags = await forge.listTags(repository)
    } catch (error) {
      log(`release ${record.releaseId}: tag list failed: ${redact(String(error?.message ?? error))}`)
      return { failed: true, record: await save(record, { error: redact(String(error?.message ?? error)) }) }
    }
    const items = itemsSinceLastRelease(binding, record)
    const bump = highestBump(items.map(item => bumpFromTitle(item.title)))
    if (bump === 'none') {
      return {
        record: await save(record, {
          items: record.items, state: 'no_release',
          version: undefined, tag: undefined, title: undefined, notes: undefined,
          changelog: undefined, releaseDate: undefined, error: undefined,
          versionPrBranch: undefined,
          ...RELEASE_PR_RESET,
        }),
      }
    }
    const version = nextVersionFor(binding, record, tags, bump)
    if (!version) {
      return { failed: true, record: await save(record, { error: 'release version could not be resolved' }) }
    }
    const tag = formatTag(version)
    const fields = renderFields(binding, record, version, tag)
    return {
      record: await save(record, {
        ...fields, baseBranch: baseBranchOf(binding, record),
        versionPrBranch: releaseBranchOf(binding, record),
        state: record.state === 'open' ? 'pending' : record.state,
        error: undefined,
      }),
    }
  }

  /** Mark an exhausted/blocked round without touching a tag or Release. */
  async function block(binding, record, reason, comment) {
    const saved = await save(record, {
      state: 'blocked', error: reason,
      ...RELEASE_PR_RESET,
      versionPrNumbers: releasePrNumbersOf(record),
    })
    if (comment?.target !== undefined && comment?.text) {
      await commentOnce(binding, saved, comment.key ?? `blocked:${comment.target}:${comment.text}`, comment.target, comment.text)
    }
    return saved
  }

  /**
   * The next version for `record` from the latest tag and every pending PR
   * title in its window scope, skipping tags already taken and versions
   * reserved by other unfinished windows.
   */
  function nextVersionFor(binding, record, tags, bump) {
    const base = bumpVersion(latestTaggedVersion(tags), bump)
    if (!base) return null
    return nextAvailableVersion(base, { tags, reserved: reservedVersionsOf(binding, record.releaseId) })
  }

  /**
   * A release PR that was merged from another head branch, into another base
   * branch or from another repository: never certify it. List the tags and
   * correct the window instead of freezing and tagging. Shared by the merge
   * event and the polling path.
   */
  async function rejectWrongTarget(binding, record, { number, headName, baseName }) {
    const forge = forgeFor(binding)
    const repository = binding.project.repository
    let tags
    try {
      tags = await forge.listTags(repository)
    } catch (error) {
      log(`release ${record.releaseId}: tag list failed: ${redact(String(error?.message ?? error))}`)
      return await save(record, { error: redact(String(error?.message ?? error)) })
    }
    return await scheduleCorrection(binding, record, tags,
      `release PR #${number} was merged from ${headName || 'an unknown head'} into ${baseName || 'an unknown base'}, not ${releaseBranchOf(binding, record)} into ${baseBranchOf(binding, record)}; refusing to tag`)
  }

  /**
   * The merged (or tag-conflicted) release PR can no longer produce the
   * intended release: prepare a corrective release PR for the version derived
   * from the complete pending PR set on the fixed release branch, bounded by
   * the retry limit. Once the limit is spent the round stops in terminal
   * `blocked` and an operator can recover it.
   */
  async function scheduleCorrection(binding, record, tags, reason) {
    const retryLimit = Math.max(1, binding.policy?.retryLimit ?? 3)
    const attempts = record.versionPrAttempts ?? 0
    const oldPr = record.versionPrNumber
    // The correction must target the complete pending set, not the version
    // frozen when the merged release PR was prepared: a breaking PR that
    // arrived before the merge event still belongs to this release.
    const items = itemsSinceLastRelease(binding, record)
    const bump = highestBump(items.map(item => bumpFromTitle(item.title)))
    const next = nextVersionFor(binding, record, tags, bump === 'none' ? 'patch' : bump)
    const tag = formatTag(next)
    const fields = renderFields(binding, record, next, tag)
    const numbers = releasePrNumbersOf(record)
    const blocked = attempts >= retryLimit
    const saved = await save(record, {
      ...fields, state: blocked ? 'blocked' : 'version_pr',
      versionPrBranch: releaseBranchOf(binding, record),
      versionPrNumbers: numbers,
      versionPrNumber: undefined,
      versionPrRunId: undefined,
      versionPrMerged: false,
      versionPrMergeSha: undefined,
      prVersion: undefined, prItemPrs: undefined, prBaseSha: undefined,
      prHeadSha: undefined, frozenVersion: undefined, frozenTag: undefined,
      frozenItemPrs: undefined, mergedHeadSha: undefined,
      error: reason,
    })
    if (oldPr !== undefined) {
      const text = blocked
        ? `Release: ${reason}. No tag was created; this release window is blocked after reaching the retry limit and can be recovered from the control panel.`
        : `Release: ${reason}. No tag was created; a corrective release PR for ${tag} will be prepared on ${saved.versionPrBranch}.`
      await commentOnce(binding, saved, `${blocked ? 'blocked' : 'corrective'}:${oldPr}:${reason}:${tag}`, oldPr, text)
    }
    if (blocked) return saved
    return await processVersionPr(binding, saved)
  }

  /**
   * The release PR was merged. Verify that it covered the complete pending
   * scope and that its version is still the next available one before tagging
   * its merge commit; otherwise prepare a corrective release PR (bounded).
   */
  async function finishVersionPr(binding, record) {
    const forge = forgeFor(binding)
    const repository = binding.project.repository
    let current = record
    if (!current.versionPrMerged || !current.frozenVersion) {
      current = await freezeMergedReleasePr(binding, current)
    }
    const frozenVersion = current.frozenVersion ?? current.version
    const frozenTag = current.frozenTag ?? formatTag(frozenVersion)
    const frozenItemPrs = Array.isArray(current.frozenItemPrs)
      ? current.frozenItemPrs
      : itemPrsSinceLastRelease(binding, current)
    let sha = record.versionPrMergeSha
    if (!sha && current.versionPrNumber) {
      try {
        sha = await forge.getMergeCommit(repository, current.versionPrNumber)
      } catch (error) {
        log(`release ${current.releaseId}: release PR merge commit lookup failed: ${redact(String(error?.message ?? error))}`)
        return await save(current, { error: redact(String(error?.message ?? error)) })
      }
    }
    if (!sha) return await save(current, { error: 'release PR merge commit is not available yet' })

    let tags
    try {
      tags = await forge.listTags(repository)
    } catch (error) {
      log(`release ${current.releaseId}: tag list failed: ${redact(String(error?.message ?? error))}`)
      return await save(current, { error: redact(String(error?.message ?? error)) })
    }

    const desiredItemPrs = itemPrsSinceLastRelease(binding, current)
    // prVersion/prItemPrs record the snapshot the Worker was asked to write.
    // It only counts as covered once the Worker Run that prepared it succeeded:
    // a PR merged while its refresh Run is still queued/running (or failed)
    // carries the older snapshot and must be corrected instead of tagged.
    const preparedRun = current.versionPrRunId ? repo.runOf(current.versionPrRunId) : null
    const snapshotConfirmed = Boolean(current.versionPrRunId) && preparedRun?.status === 'succeeded'
    // A push confirmed after the freeze (for example reconciled after a
    // restart) still pins the head the Worker actually pushed.
    const pushedHead = confirmedPushHead(current, releaseBranchOf(binding, current)) ?? current.prHeadSha
    // Missing evidence is not a match: a Worker that pushed with a bare
    // `git push` or a merge event without a head cannot certify the merge.
    const headMatches = Boolean(pushedHead && current.mergedHeadSha && pushedHead === current.mergedHeadSha)
    const covered = snapshotConfirmed && headMatches
      && current.version === frozenVersion && current.tag === frozenTag
      && current.prVersion === frozenVersion
      && sameNumbers(current.prItemPrs, frozenItemPrs)
      && sameNumbers(desiredItemPrs, frozenItemPrs)
    if (!covered) {
      const headReason = pushedHead && current.mergedHeadSha && pushedHead !== current.mergedHeadSha
        ? `release PR #${current.versionPrNumber} was merged with head ${String(current.mergedHeadSha).slice(0, 12)}, not the head the release Worker pushed (${String(pushedHead).slice(0, 12)})`
        : (!pushedHead || !current.mergedHeadSha)
          ? `release PR #${current.versionPrNumber} was merged without a confirmed head from the release Worker (merged ${String(current.mergedHeadSha ?? 'unknown').slice(0, 12)}, pushed ${String(pushedHead ?? 'unknown').slice(0, 12)}); refusing to tag`
          : null
      const scopeReason = `release PR #${current.versionPrNumber} merged without covering the pending release scope (target ${frozenVersion}, merged snapshot ${current.prVersion ?? 'unknown'})`
      const reason = snapshotConfirmed ? (headReason ?? scopeReason) : scopeReason
      return await scheduleCorrection(binding, current, tags, reason)
    }
    const existing = tags.find(item => item.name === frozenTag)
    if (existing && existing.sha && existing.sha !== sha) {
      return await scheduleCorrection(binding, current, tags,
        `tag ${frozenTag} already points at another commit; preparing the next patch version`)
    }
    const latest = latestTaggedVersion(tags)
    if (!existing && latest !== null && compareVersions(frozenVersion, latest) <= 0) {
      return await scheduleCorrection(binding, current, tags,
        `version ${frozenVersion} is not above the latest tag ${formatTag(latest)}; preparing the next patch version`)
    }
    const expected = renderFields(binding, current, frozenVersion, frozenTag)
    current = await save(current, {
      ...expected, version: frozenVersion, tag: frozenTag,
      sha, versionPrMergeSha: sha, versionPrMerged: true,
      versionPrNumbers: releasePrNumbersOf(current),
      frozenVersion, frozenTag, frozenItemPrs,
      state: existing ? 'tagged' : 'pending', error: undefined,
    })
    return await tagAndRelease(binding, current)
  }

  /** Create the platform Release for a tagged record (idempotent). */
  async function finishRelease(binding, record) {
    const forge = forgeFor(binding)
    const repository = binding.project.repository
    let current = record
    if (current.state === 'released') return current
    // The notes cover the tag range, so a record resumed after a restart is
    // refreshed here.
    const notes = releaseNotes({ tag: current.tag, items: notesItems(itemsSinceLastRelease(binding, current)) })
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
        try { release = await forge.findRelease(repository, current.tag) } catch { release = null }
        if (!release) {
          log(`release ${current.releaseId}: release failed: ${redact(String(error?.message ?? error))}`)
          return await save(current, { state: 'tagged', error: redact(String(error?.message ?? error)) })
        }
      }
    }
    const released = await save(current, { state: 'released', url: release?.url ?? current.url ?? null, error: undefined })
    await supersedeCoveredWindows(binding, released)
    return released
  }

  /**
   * Once a window's release is published, an earlier `blocked` window whose
   * every PR is part of that release can never be recovered again: recovering
   * it would publish the same PRs a second time. Mark it `superseded`.
   */
  async function supersedeCoveredWindows(binding, released) {
    const published = new Set((itemsSinceLastRelease(binding, released) ?? []).map(item => item.prNumber))
    for (const earlier of batchesOf(binding)) {
      if (earlier.releaseId === released.releaseId || earlier.state !== 'blocked') continue
      const items = earlier.items ?? []
      if (items.length === 0 || !items.every(item => published.has(item.prNumber))) continue
      await save(earlier, { state: 'superseded', error: 'superseded by a later release window' })
    }
  }

  async function tagAndRelease(binding, record) {
    const forge = forgeFor(binding)
    const repository = binding.project.repository
    let current = record
    if (current.state === 'released') return current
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
          return await scheduleCorrection(binding, current, tags,
            `tag ${current.tag} already points at another commit; preparing the next patch version`)
        }
        if (current.state === 'pending' || current.state === 'version_pr') {
          current = await save(current, { state: 'tagged', error: undefined })
        }
        break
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

  /** Start one Worker Run that creates or updates the fixed release branch. */
  async function startVersionRunFor(binding, record, { version, tag, itemPrs, baseSha }) {
    const retryLimit = Math.max(1, binding.policy?.retryLimit ?? 3)
    const attempts = record.versionPrAttempts ?? 0
    if (attempts >= retryLimit) {
      return await block(binding, record,
        record.error ?? `release PR was not prepared after ${attempts} worker run(s)`,
        { target: record.versionPrNumber, text: `Release: the release PR for ${tag} could not be prepared after ${attempts} worker run(s); this window is blocked and can be recovered from the control panel.` })
    }
    if (typeof startVersionRun !== 'function') {
      return await save(record, { error: 'release PR worker run is unavailable' })
    }
    // The previous confirmed Worker snapshot stays the fallback if this
    // dispatch fails: only a Run that actually started may replace it.
    const previous = {
      prVersion: record.prVersion, prItemPrs: record.prItemPrs, prHeadSha: record.prHeadSha,
    }
    const next = await save(record, {
      state: 'version_pr', versionPrBranch: releaseBranchOf(binding, record),
      version, tag, prVersion: version, prItemPrs: itemPrs,
      prHeadSha: undefined, frozenVersion: undefined, frozenTag: undefined,
      frozenItemPrs: undefined, mergedHeadSha: undefined,
      ...(baseSha ? { prBaseSha: baseSha } : {}),
      versionPrRunId: undefined, versionPrMerged: false, versionPrMergeSha: undefined,
    })
    try {
      const started = await startVersionRun(binding, next)
      return await save(next, { versionPrRunId: started?.runId, versionPrAttempts: attempts + 1 })
    } catch (error) {
      log(`release ${record.releaseId}: version PR run failed to start: ${redact(String(error?.message ?? error))}`)
      return await save(next, {
        error: redact(String(error?.message ?? error)), versionPrAttempts: attempts + 1,
        ...previous,
      })
    }
  }

  /**
   * Keep the fixed release branch's PR up to date with the pending scope:
   * create it when missing, update it through a Worker Run when the target
   * version/CHANGELOG is stale or the branch is behind the base, and wait
   * while it is current until a human merges it.
   */
  async function processVersionPr(binding, record) {
    const forge = forgeFor(binding)
    const repository = binding.project.repository
    const branch = releaseBranchOf(binding, record)
    let current = record
    if (current.versionPrMerged) return await finishVersionPr(binding, current)

    const activeRun = current.versionPrRunId ? repo.runOf(current.versionPrRunId) : null
    const runActive = Boolean(activeRun && (activeRun.status === 'queued' || activeRun.status === 'running'))
    const desired = { version: current.version, tag: current.tag, itemPrs: itemPrsSinceLastRelease(binding, current) }

    let list = []
    if (typeof forge.findPrForBranch === 'function') {
      try {
        const prs = await forge.findPrForBranch(repository, branch)
        list = Array.isArray(prs) ? prs : []
      } catch (error) {
        log(`release ${current.releaseId}: release PR lookup failed: ${redact(String(error?.message ?? error))}`)
        return await save(current, { error: redact(String(error?.message ?? error)) })
      }
    }
    const stateOf = pr => String(pr.state ?? '').toLowerCase()
    const isMerged = pr => pr.merged === true || stateOf(pr) === 'merged'
    const isOpen = pr => !isMerged(pr) && ['open', 'opened', ''].includes(stateOf(pr))
    const isClosed = pr => !isMerged(pr) && stateOf(pr) === 'closed'

    let pr = current.versionPrNumber ? list.find(item => item.number === current.versionPrNumber) : null
    if (!pr && current.versionPrNumber && typeof forge.viewPr === 'function') {
      try {
        const viewed = await forge.viewPr(repository, current.versionPrNumber)
        if (viewed) pr = viewed
      } catch (error) {
        log(`release ${current.releaseId}: release PR view failed: ${redact(String(error?.message ?? error))}`)
        return await save(current, { error: redact(String(error?.message ?? error)) })
      }
    }
    const openPr = pr && isOpen(pr) ? pr : list.find(item => isOpen(item)) ?? null
    pr = pr ?? openPr

    if (pr && isMerged(pr)) {
      // A release PR merged into another base branch (or from another head)
      // never certifies this window's base branch: leave the record open for
      // correction instead of freezing and tagging.
      let facts = pr
      if (typeof forge.viewPr === 'function' && (!pr.baseRefName || !pr.headRefOid)) {
        try {
          const viewed = await forge.viewPr(repository, pr.number)
          if (viewed) facts = { ...pr, ...viewed }
        } catch (error) {
          log(`release ${current.releaseId}: release PR view failed: ${redact(String(error?.message ?? error))}`)
          return await save(current, { error: redact(String(error?.message ?? error)) })
        }
      }
      const baseName = facts.baseRefName ?? ''
      const headName = facts.headRefName ?? ''
      if (baseName !== baseBranchOf(binding, current) || headName !== branch) {
        return await rejectWrongTarget(binding, current, { number: pr.number, headName, baseName })
      }
      // Same path as the merge event: keep the Worker Run id (a still-queued
      // refresh proves the merged snapshot is stale) and freeze the scope.
      current = await freezeMergedReleasePr(binding, current, {
        number: pr.number,
        headSha: pr.headRefOid ?? pr.headSha,
      })
      return await finishVersionPr(binding, current)
    }
    if (pr && isClosed(pr)) {
      if (runActive) return current
      current = await save(current, {
        ...RELEASE_PR_RESET,
        versionPrNumbers: releasePrNumbersOf(current),
        versionPrAttempts: current.versionPrAttempts ?? 0,
        error: `release PR #${pr.number} was closed without merging`,
      })
    } else if (pr && isOpen(pr)) {
      if (current.versionPrNumber !== pr.number) {
        current = await save(current, {
          versionPrNumber: pr.number,
          versionPrNumbers: releasePrNumbersOf({ ...current, versionPrNumber: pr.number }),
          error: undefined,
        })
      }
      if (runActive) return current
      let facts = null
      if (typeof forge.viewPr === 'function') {
        try { facts = await forge.viewPr(repository, pr.number) } catch { facts = null }
      }
      const lastRun = current.versionPrRunId ? repo.runOf(current.versionPrRunId) : null
      const runFailed = Boolean(lastRun && lastRun.status !== 'succeeded')
      const covered = current.prVersion === desired.version && sameNumbers(current.prItemPrs, desired.itemPrs)
      const baseMoved = Boolean(facts?.baseRefOid && current.prBaseSha && facts.baseRefOid !== current.prBaseSha)
      if (covered && !runFailed && facts?.behindBase !== true && !baseMoved) {
        // The release PR now covers the pending scope. A continuously updated
        // PR must not accumulate attempts from its successful refreshes, so a
        // covered, up-to-date PR starts the next correction with a clean
        // retry budget.
        if (current.error || (current.versionPrAttempts ?? 0) !== 0) {
          current = await save(current, { error: undefined, versionPrAttempts: 0 })
        }
        return current
      }
      return await startVersionRunFor(binding, current, {
        ...desired, baseSha: facts?.baseRefOid ?? current.prBaseSha,
      })
    }

    if (runActive) return current
    return await startVersionRunFor(binding, current, {
      ...desired, baseSha: current.prBaseSha,
    })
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
   * Advance a record from whatever step was last confirmed: recompute the
   * target version from the titles since the latest tag (a window whose titles
   * bump nothing closes `no_release`), keep the release PR current, and after
   * its merge tag the merge commit and create the Release.
   */
  async function process(binding, record) {
    let current = record
    if (current.state === 'released' || current.state === 'no_release' || current.state === 'blocked' || current.state === 'superseded') return current
    if (current.state === 'tagged') return await verifyTaggedRelease(binding, current)
    if (current.state === 'open') return current

    if (current.state === 'version_pr' || current.state === 'pending') {
      // Recompute the target from the latest tag and every pending PR title
      // first (even for a merged release PR): a business PR merged while the
      // release PR was open may have changed the intended version.
      const resolved = await updateTarget(binding, current)
      current = resolved.record
      if (resolved.failed || current.state === 'no_release' || current.state === 'blocked') return current
      if (current.versionPrMerged) return await finishVersionPr(binding, current)
      current = await save(current, { state: 'version_pr', versionPrBranch: releaseBranchOf(binding, current) })
      return await processVersionPr(binding, current)
    }
    return current
  }

  /**
   * A `tagged` record resumed after a restart first verifies the remote tag
   * against the frozen merge SHA: only a tag that still points at that commit
   * may publish a Release. A moved or conflicting tag is corrected instead,
   * and a tag that disappeared is recreated on the frozen SHA.
   */
  async function verifyTaggedRelease(binding, record) {
    const forge = forgeFor(binding)
    const repository = binding.project.repository
    let tags
    try {
      tags = await forge.listTags(repository)
    } catch (error) {
      log(`release ${record.releaseId}: tag list failed: ${redact(String(error?.message ?? error))}`)
      return await save(record, { state: 'tagged', error: redact(String(error?.message ?? error)) })
    }
    if (!record.sha) {
      log(`release ${record.releaseId}: tagged window has no frozen commit to verify ${record.tag} against`)
      return await save(record, { state: 'tagged', error: `tag ${record.tag} cannot be verified: the frozen merge commit is missing` })
    }
    const existing = tags.find(tag => tag.name === record.tag)
    if (existing && existing.sha !== record.sha) {
      return await scheduleCorrection(binding, record, tags,
        `tag ${record.tag} already points at another commit; preparing the next patch version`)
    }
    if (!existing) return await tagAndRelease(binding, record)
    return await finishRelease(binding, record)
  }

  /**
   * Handle one merged-PR event. A business PR joins the active release window
   * (or starts one when none is active); a release PR merge advances its
   * window instead of joining one. A re-delivered merge never adds a PR twice.
   */
  async function onPrMergedNow(binding, event) {
    if (event?.kind !== 'pr_merged' || event.objectType !== 'pr') return { state: 'skipped', reason: 'not-merged' }
    if (binding.policy?.release === false) return { state: 'skipped', reason: 'disabled' }
    const repository = binding.project.repository
    const ticket = repo.tickets.get(ticketKey(binding.workspaceId, repository, 'pr', event.number))
    const branch = ticket?.branch ?? event.headRef ?? ''
    const base = binding.policy.baseBranch ?? 'main'

    const branchMatches = (record) => Boolean(record.versionPrBranch) && (
      (branch && record.versionPrBranch === branch) || (event.headRef && record.versionPrBranch === event.headRef))
    // A release PR is the one this round is waiting on: its known number, or
    // an as-yet-unlearned PR on the fixed release branch while the round is
    // active (never a number already recorded as an earlier release PR).
    const isCurrentReleasePr = (record) => record.versionPrNumber === event.number ||
      (record.versionPrNumber === undefined && branchMatches(record)
        && ['pending', 'version_pr'].includes(record.state)
        && !releasePrNumbersOf(record).includes(event.number))
    const releasePrRecord = batchesOf(binding).find(record =>
      releasePrNumbersOf(record).includes(event.number) || isCurrentReleasePr(record))
    if (releasePrRecord) {
      if (!isCurrentReleasePr(releasePrRecord)) {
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
      // A release PR merged from another head branch, into another base branch
      // or repository never certifies this window: correct it instead of
      // freezing and tagging, on both the event and the polling path.
      const recordBase = baseBranchOf(binding, releasePrRecord)
      const eventBase = event.baseRef ?? ''
      const eventHead = event.headRef ?? ''
      // Missing target evidence fails closed too: the merge event must name
      // this repository and the window's release branch merged into its base
      // branch, or the PR is corrected instead of tagged.
      if (!event.repository || event.repository !== repository
        || !eventBase || eventBase !== recordBase
        || !eventHead || !releasePrRecord.versionPrBranch || eventHead !== releasePrRecord.versionPrBranch) {
        const saved = await rejectWrongTarget(binding, releasePrRecord, { number: event.number, headName: eventHead, baseName: eventBase })
        return { state: saved.state, releaseId: saved.releaseId, wrongTarget: true }
      }
      const saved = await freezeMergedReleasePr(binding, releasePrRecord, {
        number: event.number,
        headSha: event.headSha ?? event.headRefOid,
      })
      return { state: 'version-pr', releaseId: saved.releaseId, ...(saved.tag ? { tag: saved.tag } : {}) }
    }

    if (!ticket) return { state: 'skipped', reason: 'ticket-missing' }
    if (ticket.source?.kind !== 'run') return { state: 'skipped', reason: 'not-internal' }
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
    // One active release round at a time: new business PRs join the round's
    // release PR while it is open or waiting to be prepared, so the same
    // Release PR keeps covering everything since the last release.
    // A frozen (merged) release PR no longer accepts new PRs: anything merged
    // after the freeze belongs to the next window.
    const joinable = record => !record.versionPrMerged && !record.frozenVersion
    const active = batchesOf(binding).find(record => ['version_pr', 'pending'].includes(record.state) && joinable(record))
      ?? batchesOf(binding).find(record => record.state === 'open' && joinable(record))
    if (active) {
      const next = await save(active, { items: [...active.items, item] })
      return { state: 'queued', releaseId: next.releaseId, dueAt: next.dueAt }
    }
    const record = {
      releaseId: releaseIdOf(binding.workspaceId, repository, ticket.number),
      workspaceId: binding.workspaceId,
      repository,
      baseBranch: base,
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
  async function tickNow(binding) {
    if (binding.policy?.release === false) return []
    const out = []
    // A later round waits until the earlier unfinished round has been tagged
    // and released, so its version is computed from the new tag.
    let earlierActive = false
    for (const record of batchesOf(binding)) {
      if (record.state === 'released' || record.state === 'blocked' || record.state === 'no_release'
        || record.state === 'superseded') continue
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

  /**
   * Operator recovery entry for a release window stopped in terminal
   * `blocked` (for example after a merged release PR could not be corrected
   * within the retry limit). Resets the round to be recomputed from the latest
   * tag on the next tick; calling it again is a no-op.
   */
  async function recoverReleaseNow(releaseId) {
    const record = repo.releases.get(String(releaseId ?? ''))
    if (!record) return { recovered: false, reason: 'release-missing' }
    if (record.state !== 'blocked') return { recovered: false, reason: 'not-blocked', state: record.state }
    // Recomputed from the latest durable state: PRs already part of a
    // released window (their tag exists) must never be published again.
    const records = batchesOf(bindingForRecord(record))
    const published = new Set()
    for (const windowRecord of records) {
      if (windowRecord.state !== 'released' || !windowRecord.tag) continue
      // A released window's tag range includes the PRs of earlier windows
      // that ended no_release/blocked, not only the window's own items.
      for (const item of itemsSinceLastRelease(bindingForRecord(record), windowRecord)) {
        published.add(item.prNumber)
      }
    }
    const remaining = (record.items ?? []).filter(item => !published.has(item.prNumber))
    if (remaining.length === 0) {
      const saved = await save(record, {
        state: 'superseded', error: 'every PR of this window was already released by a later window',
      })
      return { recovered: false, reason: 'already-released', releaseId: saved.releaseId }
    }
    const saved = await save(record, {
      state: 'pending', error: undefined, versionPrAttempts: 0,
      items: remaining,
      ...RELEASE_PR_RESET,
      versionPrNumbers: releasePrNumbersOf(record),
      versionPrBranch: record.versionPrBranch ?? releaseBranchOf(bindingForRecord(record), record),
      versionPrMerged: false,
    })
    return { recovered: true, releaseId: saved.releaseId }
  }

  // Every public entry mutates one workspace's release records; they run on
  // one per-workspace queue so an event, a timer tick and an operator
  // recovery never interleave their read-modify-write sequences.
  function onPrMerged(binding, event) {
    return serialize(binding.workspaceId, () => onPrMergedNow(binding, event))
  }

  function tick(binding) {
    return serialize(binding.workspaceId, () => tickNow(binding))
  }

  function recoverRelease(releaseId) {
    const record = repo.releases.get(String(releaseId ?? ''))
    if (!record) return Promise.resolve({ recovered: false, reason: 'release-missing' })
    return serialize(record.workspaceId, () => recoverReleaseNow(releaseId))
  }

  function bindingForRecord(record) {
    return repo.bindingOf(record.workspaceId) ?? { policy: { baseBranch: 'main' }, project: { repository: record.repository } }
  }

  return { onPrMerged, tick, recoverRelease }
}
