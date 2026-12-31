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
//
// This module is the release task's public entry. The modules beside it hold
// one responsibility each: `state.ts` the pure version, bump and task-state
// decisions, `notes.ts` the release notes, `pr-identity.ts` the proof that a
// version PR belongs to a task, `version-pr.ts` the preparing/pr_open stages,
// `publish.ts` the verifying/tagged stages, and `manager.ts` the assembly, the
// per-project serialization queue and the command surface. `release.ts` stays
// as the compatibility entry that re-exports this file (ADR 0041 item 6).

export {
  NO_TAG_BASELINE,
  bumpFromCommit,
  bumpFromCommits,
  bumpVersion,
  compareVersions,
  formatTag,
  isReleaseTaskInFlight,
  isReleaseTaskOpen,
  isReleaseVersionBranch,
  isValidVersion,
  latestTaggedVersion,
  latestVersionTag,
  normalizeVersion,
  parseConventionalCommit,
  parseVersion,
  releaseBranchFor,
  sameReleaseProject,
  targetVersionFromReleaseBranch,
} from './state.ts'

export {
  RELEASE_NOTES_END_MARKER,
  RELEASE_NOTES_START_MARKER,
  extractReleaseNotes,
  releaseNotes,
} from './notes.ts'

export { createReleaseManager } from './manager.ts'
export type { ReleaseManager } from './manager.ts'

export type {
  ReleaseBinding,
  ReleaseCommitRead,
  ReleaseCommitReader,
  ReleaseDeps,
  ReleaseForge,
  ReleaseMergeRangeRead,
  ReleaseMergeRangeReader,
  ReleaseProjectRef,
  ReleaseReply,
  ReleaseRunOptions,
  ReleaseRunStarter,
  ReleaseTaskSummary,
} from './shared.ts'
