// @ts-nocheck
// Release tasks: a human confirms a release in an IM conversation, the plugin
// computes and freezes one target version from the latest Git tag to the
// latest base commit, a Worker opens a `release/vX.Y.Z` version PR following
// the project's AGENTS.md, and after a human merges that PR the plugin
// verifies the merge and creates the tag and platform Release.
//
// The latest `vX.Y.Z` tag is the only released-version source; the plugin
// reads no repository version file (no per-language adapter). The target
// version is derived from the conventional-commit messages of the commits
// after that tag (a `!` or `BREAKING CHANGE` is major, `feat` is minor, `fix`
// and `perf` are patch, everything else bumps nothing). Once computed the
// target version and tag stay frozen for the whole task across restarts.
//
// A task's durable record (preparing -> pr_open -> verifying -> tagged ->
// released, or paused/cancelled) guards every external write so a retry or a
// restart never recomputes the target version, never moves an existing tag and
// never tags a commit that failed verification: the version PR must belong to
// this task, be merged into the task's base branch, have a known merge SHA
// whose CI explicitly passed and the target tag must be unused.
import { redact } from '../util/redact.ts'
import { newId } from '../util/ids.ts'

/** The v0.0.0 baseline when no `vX.Y.Z` tag exists yet. */
export const NO_TAG_BASELINE = '0.0.0'

const VERSION_BODY = '(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)'
const VERSION_RE = new RegExp(`^${VERSION_BODY}$`)
const VERSION_LOOSE_RE = new RegExp(`^v?${VERSION_BODY}$`)

const BUMP_LEVEL = { none: 0, patch: 1, minor: 2, major: 3 }

/** The HTML comment markers delimiting the release-notes block in a version PR description. */
export const RELEASE_NOTES_START_MARKER = '<!-- superagent:release-notes:start -->'
export const RELEASE_NOTES_END_MARKER = '<!-- superagent:release-notes:end -->'

/** States in which a task still has work to do (it holds the project's release lock). */
const ACTIVE_STATES = new Set(['preparing', 'pr_open', 'verifying', 'tagged'])
/** States that block a new release for the same project (active or waiting for a human). */
const OPEN_STATES = new Set([...ACTIVE_STATES, 'paused'])

/** True while a release task still has external work (version PR, tag or Release) to finish. */
export function isReleaseTaskInFlight(state) {
  return ACTIVE_STATES.has(state)
}

/** True while a release task is active or paused waiting for a human decision. */
export function isReleaseTaskOpen(state) {
  return OPEN_STATES.has(state)
}

/**
 * True when a release task belongs to the given project identity (forge, host
 * and repository). Tasks written before forge/host were recorded match on the
 * repository alone.
 */
export function sameReleaseProject(task, project) {
  if (!task || task.repository !== project?.repository) return false
  if (task.forge !== undefined && task.forge !== project.forge) return false
  if (task.host !== undefined && task.host !== project.host) return false
  return true
}

/** Parse a strict X.Y.Z version (no leading `v`, prerelease or leading zeros). */
export function parseVersion(text) {
  const match = VERSION_RE.exec(String(text ?? '').trim())
  if (!match) return null
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }
}

/** Normalize a version token (optional leading `v` and whitespace allowed) to strict X.Y.Z, or null. */
export function normalizeVersion(text) {
  const match = VERSION_LOOSE_RE.exec(String(text ?? '').trim())
  if (!match) return null
  return `${match[1]}.${match[2]}.${match[3]}`
}

export function isValidVersion(text) {
  return parseVersion(text) !== null
}

export function formatTag(version) {
  return `v${String(version).trim()}`
}

/** The fixed branch a version PR for `version` is opened from. */
export function releaseBranchFor(version) {
  return `release/v${String(version).trim()}`
}

const RELEASE_BRANCH_RE = /^release\/v(\d+\.\d+\.\d+)$/

/**
 * True for a release version PR branch (`release/vX.Y.Z`). The version the
 * project's CI expects on such a branch is the one in its name.
 */
export function isReleaseVersionBranch(branch) {
  return RELEASE_BRANCH_RE.test(String(branch ?? '').trim())
}

/** The X.Y.Z version encoded by a `release/vX.Y.Z` branch, or null. */
export function targetVersionFromReleaseBranch(branch) {
  const match = RELEASE_BRANCH_RE.exec(String(branch ?? '').trim())
  return match ? match[1] : null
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

/** The highest `vX.Y.Z` tag object `{ name, version, sha? }`, or null. */
export function latestVersionTag(tags = []) {
  let best = null
  for (const tag of tags) {
    const name = String(tag?.name ?? '')
    if (!name.startsWith('v')) continue
    const version = name.slice(1)
    if (!isValidVersion(version)) continue
    if (best === null || compareVersions(version, best.version) > 0) {
      best = { name, version, ...(tag?.sha ? { sha: String(tag.sha) } : {}) }
    }
  }
  return best
}

/** Apply one bump level to `latestVersion` (null/absent starts at 0.0.0). */
export function bumpVersion(latestVersion, bump = 'patch') {
  const base = normalizeVersion(latestVersion ?? NO_TAG_BASELINE)
  if (!base) return null
  const parsed = parseVersion(base)
  if (bump === 'major') return `${parsed.major + 1}.0.0`
  if (bump === 'minor') return `${parsed.major}.${parsed.minor + 1}.0`
  return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`
}

/**
 * Parse the first line of a commit message as a Conventional Commit
 * (`type(scope): subject`, `!` after the type or scope, or a
 * `BREAKING CHANGE:`/`BREAKING-CHANGE:` footer marks a breaking change).
 */
export function parseConventionalCommit(message) {
  const text = String(message ?? '').replace(/\r\n/g, '\n')
  const lines = text.split('\n')
  const subjectLine = (lines[0] ?? '').trim()
  const match = /^([A-Za-z]+)(?:\(([^()\r\n]+)\))?(!)?:\s+(.+)$/.exec(subjectLine)
  const footer = lines.slice(1).some(line => /^BREAKING[ -]CHANGE:\s*/.test(line.trim()))
  const type = match ? match[1].toLowerCase() : null
  const subject = match ? match[4].trim() : subjectLine
  return {
    conventional: Boolean(match),
    type,
    scope: match?.[2] ?? null,
    subject,
    breaking: Boolean(match?.[3]) || footer,
  }
}

/**
 * The bump level one commit message asks for: breaking is `major`, `feat` is
 * `minor`, `fix`/`perf` are `patch`, and every other (or non-conventional)
 * message is `none`.
 */
export function bumpFromCommit(message) {
  const parsed = parseConventionalCommit(message)
  if (parsed.breaking) return 'major'
  if (parsed.type === 'feat') return 'minor'
  if (parsed.type === 'fix' || parsed.type === 'perf') return 'patch'
  return 'none'
}

/** The highest bump level among the commits' messages (major > minor > patch > none). */
export function bumpFromCommits(commits = []) {
  let best = 'none'
  for (const commit of commits) {
    const message = typeof commit === 'string' ? commit : commit?.message ?? commit?.subject ?? ''
    const bump = bumpFromCommit(message)
    if ((BUMP_LEVEL[bump] ?? 0) > BUMP_LEVEL[best]) best = bump
  }
  return best
}

/** Release notes for one release: the tag heading and every commit subject since the previous tag. */
export function releaseNotes({ tag, commits = [] }) {
  const lines = [`## ${tag}`, '']
  for (const commit of commits) {
    const message = typeof commit === 'string' ? commit : commit?.message ?? commit?.subject ?? ''
    const subject = parseConventionalCommit(message).subject || String(message).split('\n')[0].trim()
    if (subject) lines.push(`- ${subject}`)
  }
  return lines.join('\n').trim() + '\n'
}

/**
 * The release-notes block a version-PR Worker writes between the start and end
 * markers, trimmed; `null` when the markers are missing, unclosed or the block
 * is blank. Only the first complete block counts.
 */
export function extractReleaseNotes(body) {
  const text = String(body ?? '')
  const start = text.indexOf(RELEASE_NOTES_START_MARKER)
  if (start === -1) return null
  const end = text.indexOf(RELEASE_NOTES_END_MARKER, start + RELEASE_NOTES_START_MARKER.length)
  if (end === -1) return null
  const block = text.slice(start + RELEASE_NOTES_START_MARKER.length, end).trim()
  return block === '' ? null : block
}

/**
 * Merge the version PR's description into the task's release notes: a block
 * between the markers wins (`notesSource: 'pr'`); when it is missing or blank
 * the generated commit-title notes (`generatedNotes`) are kept and the
 * fallback is recorded, never blocking the release.
 */
function applyPrNotes(task, prBody, log) {
  const block = extractReleaseNotes(prBody)
  if (block) {
    if (task.notes === block && task.notesSource === 'pr' && task.notesFallback !== true) return {}
    return { notes: block, notesSource: 'pr', notesFallback: undefined }
  }
  const fallback = task.generatedNotes ?? task.notes
  const firstFallback = task.notesFallback !== true
  const patch = {
    ...(fallback !== undefined && task.notes !== fallback ? { notes: fallback } : {}),
    ...(task.notesSource !== 'commits' ? { notesSource: 'commits' } : {}),
    ...(firstFallback ? { notesFallback: true } : {}),
  }
  if (firstFallback) {
    log(`release ${task.taskId}: version PR description has no release-notes block; using generated notes`)
  }
  return patch
}

/**
 * @param {object} input
 * @param {object} input.repo storage repo (releases, calls, runs)
 * @param {(binding: object) => object} input.forgeFor ForgePort for a binding
 * @param {() => number} [input.now] current time in ms (tests inject a clock)
 * @param {(binding: object, task: object) => Promise<{runId: string}>} [input.startVersionRun]
 *   schedules the Worker Run that prepares the version PR
 * @param {(binding: object, options: {sinceSha?: string|null}) => Promise<{baseCommit?: string, commits: Array<{sha?: string, message: string}>}>} [input.listCommits]
 *   reads the commits after `sinceSha` up to the latest base commit
 */
export function createReleaseManager({
  repo, forgeFor, now = () => Date.now(), log = () => {}, startVersionRun = null, listCommits = null,
  listMergeCommits = null, cancelVersionRuns = null,
}) {
  const stamp = () => new Date(now()).toISOString()
  // One release-state mutation at a time per project (forge, host and
  // repository): two workspaces bound to the same project share the lock, so
  // concurrent confirms, ticks and retries serialize on the same identity the
  // "one task per project" check uses.
  const queues = new Map() // project key -> promise chain
  function projectKey(project) {
    return [project?.forge ?? '', project?.host ?? '', project?.repository ?? ''].join(':')
  }
  function serialize(project, work) {
    const key = projectKey(project)
    const prior = queues.get(key) ?? Promise.resolve()
    const next = prior.then(work)
    queues.set(key, next.catch(() => {}))
    return next
  }

  /** Release tasks of one workspace and project, oldest first. */
  function tasksOf(binding) {
    return repo.releaseTasksOfWorkspace(binding.workspaceId)
      .filter(task => sameReleaseProject(task, binding.project))
      .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) || String(a.taskId).localeCompare(String(b.taskId)))
  }

  async function save(task, patch) {
    const current = repo.releaseTasks.get(task.taskId) ?? task
    const next = { ...current, ...patch, updatedAt: stamp() }
    await repo.releaseTasks.put(next.taskId, next)
    return next
  }

  async function pause(binding, task, reason, resumeState) {
    return await save(task, {
      state: 'paused', resumeState: resumeState ?? task.state, error: redact(String(reason ?? 'release paused')),
    })
  }

  function summary(task) {
    return {
      taskId: task.taskId,
      state: task.state,
      currentVersion: task.currentVersion ?? NO_TAG_BASELINE,
      ...(task.currentTag ? { currentTag: task.currentTag } : {}),
      targetVersion: task.targetVersion,
      targetTag: task.targetTag,
      ...(task.bump ? { bump: task.bump } : {}),
      ...(task.versionPrBranch ? { versionPrBranch: task.versionPrBranch } : {}),
      ...(task.versionPrNumber !== undefined ? { versionPrNumber: task.versionPrNumber } : {}),
      ...(task.mergeSha ? { mergeSha: task.mergeSha } : {}),
      ...(task.releaseUrl ? { url: task.releaseUrl } : {}),
      ...(task.error ? { error: task.error } : {}),
    }
  }

  /**
   * The task that currently holds the project's release lock, if any. The
   * lock is per project (repository), not per workspace: two workspaces bound
   * to the same repository share the one in-progress release task.
   */
  function blockingTask(binding) {
    const tasks = repo.releaseTasksOfRepository(binding.project.repository)
      .filter(task => sameReleaseProject(task, binding.project))
      .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')))
    return tasks.find(task => isReleaseTaskOpen(task.state)) ?? null
  }

  /**
   * The task shown for a project on status: the open task if any, otherwise
   * the most recently created task (history).
   */
  function displayedTask(binding) {
    const tasks = tasksOf(binding)
    const blocking = blockingTask(binding)
    if (blocking) return blocking
    return tasks.at(-1) ?? null
  }

  /**
   * Ask to release: compute and freeze the target version from the latest tag
   * to the latest base commit, then start the release Worker Run.
   * Returns `{ ok: true, task }` or `{ ok: false, reason, ... }`.
   */
  function request(binding) {
    return serialize(binding.project, () => requestNow(binding))
  }

  async function requestNow(binding) {
    if (binding.policy?.release === false) return { ok: false, reason: 'disabled' }
    const blocking = blockingTask(binding)
    if (blocking) return { ok: false, reason: 'in-progress', task: summary(blocking) }
    if (typeof listCommits !== 'function') return { ok: false, reason: 'unavailable' }
    const forge = forgeFor(binding)
    const repository = binding.project.repository
    let tags
    try {
      tags = await forge.listTags(repository)
    } catch (error) {
      log(`release: tag list failed: ${redact(String(error?.message ?? error))}`)
      return { ok: false, reason: 'error', error: redact(String(error?.message ?? error)) }
    }
    const latestTag = latestVersionTag(tags)
    const latestVersion = latestTag?.version ?? NO_TAG_BASELINE
    let read
    try {
      read = await listCommits(binding, { sinceSha: latestTag?.sha ?? null, sinceTag: latestTag?.name ?? null })
    } catch (error) {
      log(`release: commit read failed: ${redact(String(error?.message ?? error))}`)
      return { ok: false, reason: 'error', error: redact(String(error?.message ?? error)) }
    }
    const commits = Array.isArray(read?.commits) ? read.commits : []
    const base = { currentVersion: latestVersion, ...(latestTag ? { currentTag: latestTag.name } : {}) }
    if (commits.length === 0) return { ok: false, reason: 'no-changes', ...base }
    const bump = bumpFromCommits(commits)
    if (bump === 'none') return { ok: false, reason: 'no-bump', ...base }
    const targetVersion = bumpVersion(latestVersion, bump)
    const targetTag = formatTag(targetVersion)
    if (!targetVersion || compareVersions(targetVersion, latestVersion) <= 0) {
      return { ok: false, reason: 'invalid-target', targetVersion, targetTag, ...base }
    }
    if (tags.some(tag => tag.name === targetTag)) {
      return { ok: false, reason: 'tag-taken', targetVersion, targetTag, ...base }
    }
    const at = stamp()
    const generatedNotes = releaseNotes({ tag: targetTag, commits })
    const task = {
      taskId: newId('release'),
      workspaceId: binding.workspaceId,
      forge: binding.project.forge,
      host: binding.project.host,
      repository,
      baseBranch: binding.policy?.baseBranch ?? 'main',
      state: 'preparing',
      currentVersion: latestVersion,
      ...(latestTag ? { currentTag: latestTag.name } : {}),
      targetVersion,
      targetTag,
      bump,
      notes: generatedNotes,
      generatedNotes,
      notesSource: 'commits',
      ...(read.baseCommit ? { baseCommit: read.baseCommit } : {}),
      versionPrBranch: releaseBranchFor(targetVersion),
      createdAt: at,
      updatedAt: at,
    }
    await repo.releaseTasks.put(task.taskId, task)
    log(`release ${task.taskId}: target ${targetTag} (${bump}) from ${latestTag?.name ?? 'no tag'}`)
    const advanced = await advanceTask(binding, task)
    return { ok: true, task: summary(advanced), record: advanced }
  }

  function isOpenPr(pr) {
    const state = String(pr?.state ?? '').toLowerCase()
    return !isMergedPr(pr) && ['open', 'opened', ''].includes(state)
  }

  function isMergedPr(pr) {
    return pr?.merged === true || String(pr?.state ?? '').toLowerCase() === 'merged'
  }

  function isClosedPr(pr) {
    return !isMergedPr(pr) && String(pr?.state ?? '').toLowerCase() === 'closed'
  }

  /** The PR head/base fields saved on the release task. */
  function prHeadFields(pr) {
    return {
      ...(pr?.headRefOid ? { versionPrHeadSha: pr.headRefOid } : {}),
      ...(pr?.headRefName ? { versionPrHead: pr.headRefName } : {}),
      ...(pr?.baseRefName ? { versionPrBase: pr.baseRefName } : {}),
    }
  }

  async function findBranchPr(binding, task) {
    const forge = forgeFor(binding)
    if (typeof forge.findPrForBranch !== 'function') return null
    let prs
    try {
      prs = await forge.findPrForBranch(binding.project.repository, task.versionPrBranch)
    } catch (error) {
      log(`release ${task.taskId}: version PR lookup failed: ${redact(String(error?.message ?? error))}`)
      return undefined
    }
    return Array.isArray(prs) ? prs : []
  }

  async function viewTaskPr(binding, task) {
    const forge = forgeFor(binding)
    if (task.versionPrNumber === undefined) return null
    if (typeof forge.viewPr !== 'function') return null
    try {
      return await forge.viewPr(binding.project.repository, task.versionPrNumber)
    } catch (error) {
      log(`release ${task.taskId}: version PR view failed: ${redact(String(error?.message ?? error))}`)
      return undefined
    }
  }

  /**
   * Heads this task's own Worker Runs were authorized to push to its version
   * PR branch, besides the creation head. Recorded on the task when a push
   * succeeds and also derived from this task's confirmed push CallIntents, so
   * a crash between the two writes still recovers the authorization.
   */
  function authorizedHeads(task) {
    const heads = new Set(pushHeads(task))
    if (task.versionPrAuthorizedHead) heads.add(task.versionPrAuthorizedHead)
    for (const call of repo.allCalls()) {
      if (call?.status !== 'confirmed' || call.toolName !== 'superagent_create_pr') continue
      if (task.versionPrNumber === undefined || call.receipt?.prNumber !== task.versionPrNumber) continue
      const run = call.runId ? repo.runOf(call.runId) : null
      if (!run || run.releaseTaskId !== task.taskId) continue
      if (call.expectedExternal?.branch !== task.versionPrBranch) continue
      const head = call.receipt?.headSha ?? call.expectedExternal?.headSha
      if (head) heads.add(head)
    }
    return heads
  }

  /** Confirmed push heads of this task's own Runs on its version PR branch. */
  function pushHeads(task) {
    const heads = []
    for (const call of repo.allCalls()) {
      if (call?.toolName !== 'superagent_push' || call.status !== 'confirmed') continue
      if (call.expectedExternal?.branch !== task.versionPrBranch) continue
      const run = call.runId ? repo.runOf(call.runId) : null
      if (!run || run.releaseTaskId !== task.taskId) continue
      const head = call.receipt?.headSha ?? call.expectedExternal?.headSha
      if (head) heads.push(head)
    }
    return heads
  }

  /** True when a task-owned push of this head has not yet recorded its receipt. */
  function headPushPending(task, head) {
    if (!head) return false
    return repo.allCalls().some(call => {
      if (call?.toolName !== 'superagent_push' || call.status !== 'intent') return false
      if (call.expectedExternal?.branch !== task.versionPrBranch) return false
      const expected = call.expectedExternal?.headSha
      if (!expected || expected !== head) return false
      const run = call.runId ? repo.runOf(call.runId) : null
      return run?.releaseTaskId === task.taskId && (run.status === 'queued' || run.status === 'running')
    })
  }

  /**
   * True only when a confirmed `superagent_create_pr` CallIntent of this
   * task's version PR Run names the PR with the same repository and target
   * branch. The creation receipt keeps proving the PR identity; the PR head
   * may be the creation commit or a commit this task's own repair Run was
   * authorized to push. A branch name, a PR ticket attributed by branch or a
   * ticket link never proves ownership on its own.
   */
  function ownsVersionPr(task, pr, binding) {
    const runId = task.versionPrRunId
    if (!runId) return false
    const call = repo.allCalls().find(call => call?.toolName === 'superagent_create_pr'
      && call.runId === runId && call.status === 'confirmed'
      && call.receipt?.prNumber === pr.number)
    if (!call) return false
    const expected = call.expectedExternal ?? {}
    const repository = binding?.project?.repository ?? task.repository
    if (expected.repository !== repository || call.receipt?.repository !== repository) return false
    if (expected.branch !== task.versionPrBranch) return false
    if (expected.base !== task.baseBranch) return false
    // A missing commit fails closed rather than adopting a PR by branch name.
    const receiptHead = call.receipt?.headSha
    if (!expected.headSha || !receiptHead || expected.headSha !== receiptHead) return false
    if (pr.headRefOid === receiptHead) return true
    if (!pr.headRefOid) return false
    if (task.versionPrHeadSha && pr.headRefOid === task.versionPrHeadSha) return true
    return authorizedHeads(task).has(pr.headRefOid)
  }

  /**
   * A PR on the same branch and target that a previous task of this project
   * proved it created (through that task's creation receipt), and that an
   * explicit new confirmation of the same version may recover: the old
   * merged or open PR is never adopted by branch name alone.
   */
  function previousOwnerFor(binding, task, pr) {
    const repository = binding?.project?.repository ?? task.repository
    const candidates = repo.releaseTasksOfRepository(repository)
      .filter(item => item.taskId !== task.taskId && sameReleaseProject(item, binding.project)
        && item.targetTag === task.targetTag && item.versionPrBranch === task.versionPrBranch
        && item.versionPrRunId && item.state !== 'released')
      .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
    for (const previous of candidates) {
      const call = repo.allCalls().find(call => call?.toolName === 'superagent_create_pr'
        && call.runId === previous.versionPrRunId && call.status === 'confirmed'
        && call.receipt?.prNumber === pr.number)
      if (!call) continue
      const expected = call.expectedExternal ?? {}
      if (expected.repository !== repository || call.receipt?.repository !== repository) continue
      if (expected.branch !== task.versionPrBranch || expected.base !== task.baseBranch) continue
      const receiptHead = call.receipt?.headSha
      if (!receiptHead) continue
      const heads = new Set([receiptHead, previous.versionPrHeadSha, previous.versionPrAuthorizedHead, ...pushHeads(previous)].filter(Boolean))
      if (pr.headRefOid && heads.has(pr.headRefOid)) return { previous, call }
    }
    return null
  }

  async function recoverFromPrevious(binding, task, pr, { previous, call }) {
    const receiptHead = call.receipt?.headSha
    const currentHead = pr.headRefOid ?? previous.versionPrHeadSha ?? previous.versionPrAuthorizedHead ?? receiptHead
    return await save(task, {
      versionPrRunId: previous.versionPrRunId,
      versionPrHeadSha: currentHead,
      ...(currentHead && currentHead !== receiptHead ? { versionPrAuthorizedHead: currentHead } : {}),
      versionPrNumber: pr.number,
      ...(pr.headRefName ? { versionPrHead: pr.headRefName } : {}),
      ...(pr.baseRefName ? { versionPrBase: pr.baseRefName } : {}),
      recoveredFromTaskId: previous.taskId,
      ...(previous.baseCommit ? { baseCommit: previous.baseCommit } : {}),
      error: undefined,
    })
  }

  /**
   * Reconcile the original version PR Run's creation call against the
   * platform. A confirmed call is the receipt; an in-flight call whose PR is
   * visible gets its receipt restored only when repository, branch, base and
   * head commit all match. Returns the effective creation state:
   * 'none' | 'intent' | 'unknown' | 'unconfirmed' | 'confirmed'.
   */
  async function reconcileCreation(binding, task, { adopt = false } = {}) {
    if (!task.versionPrRunId) return 'none'
    const calls = repo.allCalls().filter(call => call?.toolName === 'superagent_create_pr' && call.runId === task.versionPrRunId)
    if (calls.length === 0) return 'none'
    const confirmed = calls.find(call => call.status === 'confirmed')
    if (confirmed) return 'confirmed'
    const call = calls.find(item => item.status === 'intent') ?? calls[0]
    const expected = call.expectedExternal ?? {}
    const repository = binding?.project?.repository ?? task.repository
    const run = repo.runOf(task.versionPrRunId)
    const runActive = Boolean(run && (run.status === 'queued' || run.status === 'running'))
    // The creation request is still in flight: wait for its own receipt
    // instead of judging ownership from the platform list before it is written.
    // A human retry may adopt a PR that matches the recorded intent exactly.
    if (runActive && !adopt) return call.status === 'intent' ? 'intent' : 'unknown'
    const prs = await findBranchPr(binding, task)
    if (prs === undefined) return 'unknown'
    // The Run ended (for example after a restart) with its creation call still
    // unconfirmed: a PR whose repository, branch, base and head commit all
    // match the recorded intent restores the receipt, never a duplicate PR.
    const match = (prs ?? []).find(pr => pr?.number !== undefined
      && (pr.headRefName === undefined || pr.headRefName === task.versionPrBranch)
      && (pr.baseRefName === undefined || pr.baseRefName === task.baseBranch)
      && (pr.repository === undefined || pr.repository === repository)
      && Boolean(expected.headSha) && pr.headRefOid === expected.headSha)
    if (match) {
      await repo.calls.put(call.callId, {
        ...call, status: 'confirmed',
        receipt: { prNumber: match.number, url: match.url, headSha: match.headRefOid, repository, branch: expected.branch ?? task.versionPrBranch, base: expected.base ?? task.baseBranch },
      })
      return 'confirmed'
    }
    if (call.status === 'intent') return 'unconfirmed'
    return 'none'
  }

  /** State `preparing`: find or obtain this task's version PR through a Worker Run. */
  async function advancePreparing(binding, task) {
    let current = task
    // First check the original Run's creation intent/receipt: a receipt that
    // arrived late must be associated with the task, never discarded by a retry.
    const creation = await reconcileCreation(binding, current)
    const prs = await findBranchPr(binding, current)
    if (prs === undefined) return await save(current, { error: 'version PR lookup failed' })
    const open = (prs ?? []).find(pr => isOpenPr(pr))
    if (open) {
      if (ownsVersionPr(current, open, binding)) {
        current = await save(current, { ...prHeadFields(open), versionPrNumber: open.number, error: undefined, state: 'pr_open' })
        return await advancePrOpen(binding, current)
      }
      // The creation request is in flight: the PR may already be visible but
      // its receipt has not been recorded yet. Wait instead of pausing.
      if (creation === 'intent' || creation === 'unknown') {
        return await save(current, { error: 'waiting for the version PR creation receipt' })
      }
      // A previous task of this project created this PR and a new confirmation
      // of the same version is recovering it: proven by that task's receipt.
      const previous = previousOwnerFor(binding, current, open)
      if (previous) {
        current = await recoverFromPrevious(binding, current, open, previous)
        current = await save(current, { state: 'pr_open', error: undefined })
        return await advancePrOpen(binding, current)
      }
      // A PR on the branch that this task cannot prove it created (for
      // example a leftover open PR) is never adopted: its merge must not
      // certify this task's tag.
      return await pause(binding, current,
        `version PR #${open.number} on ${current.versionPrBranch} is not proven to belong to this release task`, 'preparing')
    }
    // Only merged PRs on the branch. This task's own PR (for example after a
    // restart) or a previous task's merged PR explicitly recovered by this new
    // confirmation are adopted; an unprovable historical merged PR is never
    // claimed by branch name and does not block a fresh attempt.
    const merged = (prs ?? []).filter(pr => isMergedPr(pr))
    const own = merged.find(pr => ownsVersionPr(current, pr, binding))
    if (own) {
      current = await save(current, { ...prHeadFields(own), versionPrNumber: own.number, error: undefined, state: 'pr_open' })
      return await advancePrOpen(binding, current)
    }
    for (const pr of merged) {
      const previous = previousOwnerFor(binding, current, pr)
      if (!previous) continue
      current = await recoverFromPrevious(binding, current, pr, previous)
      current = await save(current, { state: 'pr_open', error: undefined })
      return await advancePrOpen(binding, current)
    }
    if (creation === 'intent' || creation === 'unknown') {
      return await save(current, { error: 'waiting for the version PR creation receipt' })
    }
    const activeRun = current.versionPrRunId ? repo.runOf(current.versionPrRunId) : null
    const runActive = activeRun && (activeRun.status === 'queued' || activeRun.status === 'running')
    if (runActive && creation !== 'confirmed') return current
    const retryLimit = Math.max(1, binding.policy?.retryLimit ?? 3)
    const attempts = current.versionPrAttempts ?? 0
    if (attempts >= retryLimit) {
      return await pause(binding, current, current.error ?? `version PR was not created after ${attempts} worker run(s)`, 'preparing')
    }
    if (typeof startVersionRun !== 'function') {
      return await pause(binding, current, 'release worker run is unavailable', 'preparing')
    }
    try {
      const started = await startVersionRun(binding, current)
      return await save(current, { versionPrRunId: started?.runId, versionPrAttempts: attempts + 1, error: undefined })
    } catch (error) {
      log(`release ${current.taskId}: version PR run failed to start: ${redact(String(error?.message ?? error))}`)
      return await save(current, { error: redact(String(error?.message ?? error)), versionPrAttempts: attempts + 1 })
    }
  }

  /** State `pr_open`: wait for the human to merge the version PR, then freeze its merge SHA. */
  async function advancePrOpen(binding, task) {
    const forge = forgeFor(binding)
    const repository = binding.project.repository
    const pr = await viewTaskPr(binding, task)
    if (pr === undefined) return await save(task, { error: 'version PR view failed' })
    if (!pr) return task
    if (isMergedPr(pr)) {
      if (!ownsVersionPr(task, pr, binding)) {
        if (headPushPending(task, pr.headRefOid)) return await save(task, { error: 'waiting for the repair push receipt' })
        return await pause(binding, task,
          `version PR #${pr.number} on ${task.versionPrBranch} is not proven to belong to this release task`, 'verifying')
      }
      const headName = String(pr.headRefName ?? '')
      const baseName = String(pr.baseRefName ?? '')
      let sha = pr.mergeCommitSha ?? null
      if (!sha && typeof forge.getMergeCommit === 'function') {
        try {
          sha = await forge.getMergeCommit(repository, pr.number)
        } catch (error) {
          return await save(task, { error: redact(String(error?.message ?? error)) })
        }
      }
      const merged = await save(task, {
        ...(headName ? { versionPrHead: headName } : {}),
        ...(baseName ? { versionPrBase: baseName } : {}),
        ...(pr.headRefOid ? { versionPrHeadSha: pr.headRefOid } : {}),
        ...(sha ? { mergeSha: sha } : {}),
        state: 'verifying', error: undefined,
      })
      if (!sha) return await save(merged, { state: 'pr_open', error: 'version PR merge commit is not available yet' })
      return await advanceVerifying(binding, merged)
    }
    if (isClosedPr(pr)) {
      return await pause(binding, task, `version PR #${pr.number} was closed without merging`, 'preparing')
    }
    // The PR is still open: its head must be the creation commit or a commit
    // this task's own Runs were authorized to push. An unauthorized head
    // change pauses; a task-owned push whose receipt is still being written
    // waits for that receipt.
    if (pr.headRefOid && !ownsVersionPr(task, pr, binding)) {
      if (headPushPending(task, pr.headRefOid)) return await save(task, { error: 'waiting for the repair push receipt' })
      return await pause(binding, task,
        `version PR #${pr.number} head ${String(pr.headRefOid).slice(0, 12)} is not authorized by this release task`, 'pr_open')
    }
    if (pr.headRefOid && pr.headRefOid !== task.versionPrHeadSha) {
      return await save(task, { versionPrHeadSha: pr.headRefOid, error: undefined })
    }
    return task
  }

  /**
   * Prove that the merged version PR belongs to this task: its head branch is
   * the task's `release/vX.Y.Z` and its base is the task's base branch. Facts
   * recorded when the merge was seen are preferred; otherwise the PR is read
   * back. Missing facts fail closed: a PR that cannot be proven never tags.
   */
  async function proveVersionPr(binding, task) {
    let head = task.versionPrHead
    let base = task.versionPrBase
    if (head === undefined || base === undefined) {
      const pr = await viewTaskPr(binding, task)
      if (pr === undefined) return { ok: false, fetchFailed: true, reason: 'version PR view failed' }
      if (pr) {
        head = pr.headRefName ?? head
        base = pr.baseRefName ?? base
      }
    }
    if (!head || !base) return { ok: false, reason: 'the merged version PR head/base could not be verified' }
    if (head !== task.versionPrBranch) {
      return { ok: false, reason: `version PR #${task.versionPrNumber} was merged from ${head}, not ${task.versionPrBranch}` }
    }
    if (base !== task.baseBranch) {
      return { ok: false, reason: `version PR #${task.versionPrNumber} was merged into ${base}, not ${task.baseBranch}` }
    }
    return { ok: true, head, base }
  }

  /** State `verifying`: prove the merge commit and target before the tag is created. */
  async function advanceVerifying(binding, task) {
    const forge = forgeFor(binding)
    const repository = binding.project.repository
    if (binding.policy?.release === false) {
      return await pause(binding, task, 'release is disabled for this workspace', 'verifying')
    }
    let current = task
    // Re-prove ownership on every path (including a retry that resumes this
    // stage directly): the merged PR must still match the creation receipt's
    // repository, target branch and head commit.
    const mergedPr = await viewTaskPr(binding, current)
    if (mergedPr === undefined) return await save(current, { error: 'version PR view failed' })
    if (!mergedPr || !ownsVersionPr(current, mergedPr, binding)) {
      if (mergedPr && headPushPending(current, mergedPr.headRefOid)) return await save(current, { error: 'waiting for the repair push receipt' })
      return await pause(binding, current,
        `version PR #${current.versionPrNumber} is not proven to belong to this release task`, 'verifying')
    }
    if (mergedPr.headRefOid) current = await save(current, { versionPrHeadSha: mergedPr.headRefOid })
    const ownership = await proveVersionPr(binding, current)
    if (!ownership.ok) {
      if (ownership.fetchFailed) return await save(current, { error: ownership.reason })
      return await pause(binding, current, ownership.reason, 'verifying')
    }
    // Read the merged version PR's current description for the release-notes
    // block (after ownership is proven, before any tag or Release write).
    const notesPatch = applyPrNotes(current, mergedPr.body, log)
    if (Object.keys(notesPatch).length > 0) current = await save(current, notesPatch)
    if (!current.versionPrHead || !current.versionPrBase) {
      current = await save(current, {
        ...(current.versionPrHead ? {} : { versionPrHead: ownership.head }),
        ...(current.versionPrBase ? {} : { versionPrBase: ownership.base }),
      })
    }
    if (!current.mergeSha) {
      if (typeof forge.getMergeCommit !== 'function' || current.versionPrNumber === undefined) {
        return await pause(binding, current, 'version PR merge commit is unknown', 'verifying')
      }
      try {
        const sha = await forge.getMergeCommit(repository, current.versionPrNumber)
        if (!sha) return current
        current = await save(current, { mergeSha: sha })
      } catch (error) {
        return await save(current, { error: redact(String(error?.message ?? error)) })
      }
    }
    let tags
    try {
      tags = await forge.listTags(repository)
    } catch (error) {
      return await save(current, { error: redact(String(error?.message ?? error)) })
    }
    const existing = tags.find(tag => tag.name === current.targetTag)
    // The release validation for the merged commit must explicitly pass before
    // a tag or Release is created. Missing CI (`none`) is never inferred to be
    // a pass after a timeout, and a partial or failed read is `unknown` and
    // waits for a re-check; both never tag.
    const ci = await applyCiState(binding, current, 'verifying')
    if (ci.task) return ci.task
    const scope = await checkMergeRange(binding, current, 'verifying')
    if (scope) return scope
    if (existing) {
      if (!existing.sha) {
        return await pause(binding, current, `tag ${current.targetTag} already exists and its commit cannot be read`, 'verifying')
      }
      if (existing.sha !== current.mergeSha) {
        return await pause(binding, current, `tag ${current.targetTag} already points at another commit`, 'verifying')
      }
      const tagged = await save(current, { state: 'tagged', tagSha: current.mergeSha, ciState: ci.state, error: undefined, tagCreatePending: undefined })
      return await finishRelease(binding, tagged)
    }
    const latest = latestTaggedVersion(tags)
    if (latest !== null && compareVersions(current.targetVersion, latest) <= 0) {
      return await pause(binding, current, `target version ${current.targetVersion} is not above the latest tag ${formatTag(latest)}`, 'verifying')
    }
    try {
      await forge.createTag(repository, { name: current.targetTag, sha: current.mergeSha })
    } catch (error) {
      // The tag may have been created on the remote even though the response
      // was lost. Keep the task pending a remote check: the next tick or a
      // cancel must read the remote tag before deciding.
      return await save(current, {
        error: redact(String(error?.message ?? error)), tagCreatePending: true,
      })
    }
    const tagged = await save(current, {
      state: 'tagged', tagSha: current.mergeSha, ciState: ci.state, error: undefined, tagCreatePending: undefined,
    })
    return await finishRelease(binding, tagged)
  }

  /**
   * CI state of the merge commit, read fresh. Any failure is the saved task
   * with its error; 'unknown' (a partial or unparseable read) is never a pass.
   */
  async function checkCommitCi(binding, task) {
    const forge = forgeFor(binding)
    if (typeof forge.commitCiState !== 'function') {
      return { task: await pause(binding, task, 'the platform cannot report CI state for a commit', 'verifying') }
    }
    try {
      const state = await forge.commitCiState(binding.project.repository, task.mergeSha)
      if (!['pass', 'fail', 'pending', 'none', 'unknown'].includes(state)) return { state: 'unknown' }
      return { state }
    } catch (error) {
      log(`release ${task.taskId}: commit CI read failed: ${redact(String(error?.message ?? error))}`)
      return { task: await save(task, { error: redact(String(error?.message ?? error)) }) }
    }
  }

  /**
   * Read the merge commit's CI state and apply the release rule: only an
   * explicit `pass` continues; `fail`/`none` pause the task, `pending` waits
   * and an incomplete read (`unknown`) waits for a re-check. Returns the saved
   * task as `{ task }` when the stage must stop, otherwise the CI state.
   */
  async function applyCiState(binding, task, resumeState) {
    const ci = await checkCommitCi(binding, task)
    if (ci.task) return ci
    if (ci.state === 'fail') {
      return { task: await pause(binding, task, `CI failed on the version PR merge commit ${String(task.mergeSha).slice(0, 12)}`, resumeState) }
    }
    if (ci.state === 'none') {
      return { task: await pause(binding, task, 'no CI result exists for the version PR merge commit; a release requires an explicit passing CI check', resumeState) }
    }
    if (ci.state !== 'pass') {
      return { task: await save(task, { ciState: ci.state, error: ci.state === 'unknown' ? 'the CI state of the version PR merge commit could not be read completely' : undefined }) }
    }
    return ci
  }

  /**
   * The commits the merged version PR adds on top of the frozen base commit.
   * New Conventional-Commit business changes after the human confirmed the
   * target would be published under the frozen version without being reviewed
   * in the notes: pause instead of guessing. Returns the saved task on error.
   */
  async function checkMergeRange(binding, task, resumeState) {
    if (!task.baseCommit || typeof listMergeCommits !== 'function') return null
    let read
    try {
      read = await listMergeCommits(binding, { base: task.baseCommit, merge: task.mergeSha, head: task.versionPrHeadSha })
    } catch (error) {
      log(`release ${task.taskId}: merge range read failed: ${redact(String(error?.message ?? error))}`)
      return await save(task, { error: redact(String(error?.message ?? error)) })
    }
    if (!read?.ok) return await pause(binding, task, `the merged commit range could not be verified: ${read?.error ?? 'unknown error'}`, resumeState)
    const extra = read.commits ?? []
    if (extra.length > 0) {
      const sample = extra.slice(0, 3).map(commit => String(commit.message ?? '').split('\n')[0].trim()).join('; ')
      return await pause(binding, task,
        `the base branch advanced after the confirmed base ${String(task.baseCommit).slice(0, 12)} (${sample}); confirm a new release`, resumeState)
    }
    return null
  }

  /** State `tagged`: create the platform Release for the tagged commit (idempotent). */
  async function finishRelease(binding, task) {
    const forge = forgeFor(binding)
    const repository = binding.project.repository
    let current = task
    if (current.state === 'released') return current
    if (binding.policy?.release === false) {
      return await pause(binding, current, 'release is disabled for this workspace', 'tagged')
    }
    // Re-read the remote tag before every Release write: a moved or missing
    // tag pauses the task and is never recreated, moved or released.
    let tags
    try {
      tags = await forge.listTags(repository)
    } catch (error) {
      return await save(current, { error: redact(String(error?.message ?? error)) })
    }
    const remote = (tags ?? []).find(tag => tag.name === current.targetTag)
    if (!remote) {
      return await pause(binding, current, `tag ${current.targetTag} no longer exists on the remote`, 'tagged')
    }
    if (!remote.sha) {
      return await pause(binding, current, `tag ${current.targetTag} exists and its commit cannot be read`, 'tagged')
    }
    if (remote.sha !== (current.tagSha ?? current.mergeSha)) {
      return await pause(binding, current, `tag ${current.targetTag} points at another commit`, 'tagged')
    }
    const ci = await applyCiState(binding, current, 'tagged')
    if (ci.task) return ci.task
    const scope = await checkMergeRange(binding, current, 'tagged')
    if (scope) return scope
    let release = null
    try {
      release = await forge.findRelease(repository, current.targetTag)
    } catch (error) {
      log(`release ${current.taskId}: release lookup failed: ${redact(String(error?.message ?? error))}`)
    }
    if (!release) {
      try {
        release = await forge.createRelease(repository, {
          tag: current.targetTag, title: `Release ${current.targetTag}`, notes: current.notes ?? '', sha: current.mergeSha,
        })
      } catch (error) {
        try { release = await forge.findRelease(repository, current.targetTag) } catch { release = null }
        if (!release) {
          log(`release ${current.taskId}: release failed: ${redact(String(error?.message ?? error))}`)
          return await save(current, { state: 'tagged', error: redact(String(error?.message ?? error)) })
        }
      }
    }
    return await save(current, { state: 'released', releaseUrl: release?.url ?? current.releaseUrl ?? null, error: undefined })
  }

  /**
   * Take over a version PR CI failure: schedule one repair Run on the same
   * task, branch and worktree. The same failure event never schedules a
   * second Run; a failure for a head that is not the PR's authorized head is
   * left to the ownership check, which pauses the task.
   */
  function handlePrEvent(binding, event) {
    if (binding.policy?.release === false) return Promise.resolve({ ok: false, reason: 'disabled' })
    return serialize(binding.project, async () => {
      if (event?.objectType !== 'pr' || event.kind !== 'pr_check_failed') return { ok: false, reason: 'ignored' }
      const number = Number(event.number)
      if (!Number.isFinite(number)) return { ok: false, reason: 'ignored' }
      const task = tasksOf(binding).find(item => (item.state === 'pr_open' || item.state === 'preparing')
        && (item.versionPrNumber === number || (item.state === 'preparing' && event.headRef === item.versionPrBranch)))
      if (!task) return { ok: false, reason: 'no-task' }
      if (task.versionPrNumber !== number && event.headRef === task.versionPrBranch) {
        // A failure that arrives before the task has adopted this PR (or while
        // a stale PR number from a closed attempt is still on the task). Adopt
        // it first when this task owns it; otherwise leave it to the tick.
        const prs = await findBranchPr(binding, task)
        const open = (prs ?? []).find(pr => pr?.number === number && isOpenPr(pr))
        if (!open || !ownsVersionPr(task, open, binding)) return { ok: false, reason: 'no-task' }
        await save(task, { ...prHeadFields(open), versionPrNumber: open.number, state: 'pr_open', error: undefined })
      }
      const current = repo.releaseTasks.get(task.taskId)
      const pr = await viewTaskPr(binding, current)
      if (pr === undefined) return { ok: false, reason: 'pr-unreadable', task: summary(task) }
      if (!pr || pr.merged === true || String(pr.state ?? '').toLowerCase() === 'closed') {
        return { ok: false, reason: 'pr-not-open', task: summary(task) }
      }
      // Only a failure of the PR's current head asks for a repair. A failed
      // check on an older commit is recorded and ignored.
      const currentHead = pr.headRefOid ?? current.versionPrAuthorizedHead ?? current.versionPrHeadSha
      if (event.headSha && currentHead && event.headSha !== currentHead) {
        return { ok: false, reason: 'stale-head', task: summary(current) }
      }
      const heads = new Set([current.versionPrHeadSha, current.versionPrAuthorizedHead, ...authorizedHeads(current)].filter(Boolean))
      if (heads.size > 0 && currentHead && !heads.has(currentHead)) {
        return { ok: false, reason: 'unauthorized-head', task: summary(current) }
      }
      // The same failed check re-observed by a later poll (a new updated_at
      // changes its providerEventId) is still the same failure; a new commit
      // (new headSha) or another check is a different one.
      const key = `${event.headSha ?? ''}:${event.checkId ?? event.checkName ?? ''}:${event.conclusion ?? ''}`
      if (current.lastRepairEventId === key) return { ok: true, reason: 'duplicate', task: summary(current) }
      const active = repo.runsOfWorkspace(binding.workspaceId)
        .find(run => run.releaseTaskId === current.taskId && (run.status === 'queued' || run.status === 'running'))
      if (active) {
        const busy = await save(current, { lastRepairEventId: key })
        return { ok: true, reason: 'busy', task: summary(busy), runId: active.runId }
      }
      if (typeof startVersionRun !== 'function') return { ok: false, reason: 'unavailable', task: summary(current) }
      const noted = await save(current, { lastRepairEventId: key, error: undefined })
      try {
        const started = await startVersionRun(binding, noted, { repair: true, event })
        log(`release ${task.taskId}: CI failed on version PR #${number}; scheduled repair ${started?.runId ?? ''}`)
        return { ok: true, reason: 'scheduled', runId: started?.runId, task: summary(noted) }
      } catch (error) {
        log(`release ${task.taskId}: repair run failed to start: ${redact(String(error?.message ?? error))}`)
        await save(noted, { error: redact(String(error?.message ?? error)) })
        return { ok: false, reason: 'error', task: summary(noted) }
      }
    })
  }

  async function advanceTask(binding, task) {
    if (task.state === 'preparing') return await advancePreparing(binding, task)
    if (task.state === 'pr_open') return await advancePrOpen(binding, task)
    if (task.state === 'verifying') return await advanceVerifying(binding, task)
    if (task.state === 'tagged') return await finishRelease(binding, task)
    return task
  }

  /**
   * Advance every open release task of the workspace's repository. Called by
   * the service timer; returns a summary per touched task.
   */
  function tick(binding) {
    if (binding.policy?.release === false) return Promise.resolve([])
    return serialize(binding.project, async () => {
      const out = []
      for (const task of tasksOf(binding)) {
        if (!isReleaseTaskInFlight(task.state)) continue
        let result
        try {
          result = await advanceTask(binding, task)
        } catch (error) {
          log(`release ${task.taskId}: tick failed: ${redact(String(error?.message ?? error))}`)
          result = await save(task, { error: redact(String(error?.message ?? error)) })
        }
        out.push(summary(result))
      }
      return out
    })
  }

  /**
   * Resume a `paused` task. The frozen target version never changes: a
   * paused task resumes the exact stage it paused at. A human retry resets the
   * Worker retry budget for the version PR stage.
   */
  function retry(binding, taskId = null) {
    return serialize(binding.project, () => retryNow(binding, taskId))
  }

  async function retryNow(binding, taskId = null) {
    if (binding.policy?.release === false) return { ok: false, reason: 'disabled' }
    const task = taskId
      ? repo.releaseTasks.get(String(taskId))
      : tasksOf(binding).find(item => item.state === 'paused')
    if (!task || task.workspaceId !== binding.workspaceId || !sameReleaseProject(task, binding.project)) {
      return { ok: false, reason: 'not-found' }
    }
    if (task.state === 'tagged') {
      // A tag whose Release creation failed may be retried directly; the
      // remote tag and CI are re-checked before the Release is created.
      const current = await finishRelease(binding, task)
      return { ok: true, task: summary(current), record: current }
    }
    if (task.state !== 'paused') return { ok: false, reason: 'not-paused', task: summary(task) }
    const resumeState = task.resumeState ?? 'verifying'
    const patch = { state: resumeState, resumeState: undefined, error: undefined }
    if (resumeState === 'preparing') {
      // Never clear the original Run id here: the retry first reconciles that
      // Run's creation intent/receipt so a late receipt is still associated
      // with this task. Only after the original Run is proven not to have
      // created the PR does a new Worker Run start.
      patch.versionPrAttempts = 0
      // A retry keeps the original Run id (so a late receipt can still be
      // associated) but drops the stale PR facts of a closed or unproven PR;
      // the next advance re-adopts the proven PR or records the new one.
      patch.versionPrNumber = undefined
      patch.versionPrHead = undefined
      patch.versionPrBase = undefined
      patch.versionPrHeadSha = undefined
      patch.versionPrAuthorizedHead = undefined
      patch.tagCreatePending = undefined
      await reconcileCreation(binding, task, { adopt: true })
    }
    let current = await save(task, patch)
    current = await advanceTask(binding, current)
    return { ok: true, task: summary(current), record: current }
  }

  /**
   * Cancel an unfinished task. A task whose tag already exists cannot be
   * cancelled: that would leave a release half done and invite a second tag.
   */
  function cancel(binding, taskId = null) {
    return serialize(binding.project, () => cancelNow(binding, taskId))
  }

  async function cancelNow(binding, taskId = null) {
    let task = taskId
      ? repo.releaseTasks.get(String(taskId))
      : blockingTask(binding)
    if (!task || task.workspaceId !== binding.workspaceId || !sameReleaseProject(task, binding.project)) {
      return { ok: false, reason: 'not-found' }
    }
    if (task.state === 'released' || task.state === 'cancelled') return { ok: false, reason: 'not-open', task: summary(task) }
    // A task that has not created its own tag may be ended by a human at any
    // stage (including a merged version PR whose verification is stuck, for
    // example CI that never finishes). The existing tag and the error record
    // stay untouched; only a task that created its own tag is too late.
    const tagged = task.state === 'tagged' || Boolean(task.tagSha)
    if (tagged) return { ok: false, reason: 'too-late', task: summary(task) }
    if (task.tagCreatePending) {
      // The tag creation result was unknown: check the remote tag before
      // ending the task. A tag pointing at the verified merge commit means
      // the release must be completed, never cancelled or duplicated.
      const forge = forgeFor(binding)
      let tags
      try {
        tags = await forge.listTags(binding.project.repository)
      } catch (error) {
        const pending = await save(task, {
          error: redact(`tag ${task.targetTag} creation outcome is unknown and the remote tag could not be read: ${String(error?.message ?? error)}`),
        })
        return { ok: false, reason: 'tag-unverified', task: summary(pending) }
      }
      const remote = (tags ?? []).find(tag => tag.name === task.targetTag)
      if (remote?.sha && task.mergeSha && remote.sha === task.mergeSha) {
        const restored = await save(task, {
          state: 'tagged', tagSha: task.mergeSha, tagCreatePending: undefined, error: undefined,
        })
        const finished = await finishRelease(binding, restored)
        return { ok: false, reason: 'too-late', task: summary(finished), record: finished }
      }
      if (remote) {
        const conflict = await save(task, {
          state: 'paused', resumeState: task.state === 'paused' ? (task.resumeState ?? 'verifying') : 'verifying',
          tagCreatePending: undefined,
          error: redact(`tag ${task.targetTag} already points at another commit`),
        })
        return { ok: false, reason: 'tag-conflict', task: summary(conflict), record: conflict }
      }
      // The remote has no such tag: the creation did not happen and the task
      // can be cancelled safely.
      task = await save(task, { tagCreatePending: undefined })
    }
    const saved = await save(task, { state: 'cancelled', resumeState: undefined })
    if (typeof cancelVersionRuns === 'function') {
      try {
        await cancelVersionRuns(task)
      } catch (error) {
        log(`release ${task.taskId}: cancelling the version PR run failed: ${redact(String(error?.message ?? error))}`)
      }
    }
    return { ok: true, task: summary(saved), record: saved }
  }

  function status(binding) {
    const task = displayedTask(binding)
    return task ? summary(task) : null
  }

  return { request, tick, retry, cancel, status, displayedTask, blockingTask, handlePrEvent }
}
