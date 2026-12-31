// The Run pump the service starts: one `createRunner` call owns the four pieces
// of in-memory state (`shuttingDown`, `reports`, `reportRefusals`, `toolCalls`)
// and hands them, together with the service's collaborators, to the modules of
// `./runner/` as a single `RunnerScope`.
//
// This file is the only place that assembles them: the Worker's tool entries
// (`receiveReport`, `createPrFromWorker`, `pushFromWorker`, `commentFromWorker`)
// and the Run pump (`execute`, `beginShutdown`) are exported with the service's
// contract unchanged, and nothing here is a module-level singleton — a service
// and a test in the same process each keep their own state.
import { runIdOfSession, remoteHead } from './scope.ts'
import { linkPrForRun, receiveReport as publishReport } from './report.ts'
import {
  commentFromWorker as comment, createPrFromWorker as createPr, pushFromWorker as push,
} from './intent.ts'
import { execute as pump } from './execute.ts'
import { createRunnerState } from './types.ts'
import type { Runner, RunnerOptions, RunnerScope } from './types.ts'

// The module's vocabulary travels with the assembly: `runner.ts` re-exports
// this module, so a caller keeps reading a Run's status, a call's outcome and
// the service contract from one place, exactly as the single module named them.
export * from './types.ts'

/**
 * Assemble the Run pump. Every argument is the service's own contract; the
 * defaulted ones (`forgeFor`, `log`, `finishRun`, `prompts`) read exactly as the
 * single-module version did.
 */
export function createRunner({
  ctx, repo, worktrees, forge, forgeFor = () => forge, run: runCommand,
  log = () => {}, finishRun = null, prompts = () => ({}), sessions, launcher,
}: RunnerOptions): Runner {
  const scope: RunnerScope = {
    ctx, repo, worktrees, forge, forgeFor, run: runCommand, log, finishRun, prompts, sessions, launcher,
    state: createRunnerState(),
  }
  return {
    // The tool entries resolve the calling Session to its Run first, so a tool
    // invoked outside any Run is refused with that tool's own name.
    receiveReport: (sessionId, report) =>
      publishReport(scope, sessionId, runIdOfSession(scope, sessionId, 'superagent_report'), report),
    createPrFromWorker: (sessionId, input) => createPr(scope, sessionId, input),
    pushFromWorker: sessionId => push(scope, sessionId),
    commentFromWorker: (sessionId, body) => comment(scope, sessionId, body),
    execute: (runId: string) => pump(scope, runId),
    linkPrForRun: input => linkPrForRun(scope, input),
    remoteHead: (binding, branch) => remoteHead(scope, binding, branch),
    beginShutdown: () => { scope.state.shuttingDown = true },
    hasReport: (runId: string) => scope.state.reports.has(runId),
  }
}
