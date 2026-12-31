// One best-effort `gh api` read.
//
// Both the Git-commit update description and the npm Release-note lookup read
// GitHub through `gh api`, and both treat a failure the same way: log the
// short reason and hand the caller null, because a missing description must
// never fail the update check itself. This module holds that one read so the
// two callers cannot drift apart.
import { redact } from '../util/redact.ts'
import type { CommandRunner } from '../util/command.ts'
import { errorText, tail } from './payload.ts'

/** The `gh` invocation one read runs with. */
export interface GhApiRead {
  run: CommandRunner
  cwd?: string
  ghCommand: string
  log: (line: string) => void
}

/**
 * The body of one `gh api` read, or null when the command failed. Every header
 * is passed as its own `-H <header>`, so a caller can ask for the raw file
 * representation (`Accept: application/vnd.github.raw`).
 */
export async function ghApi(read: GhApiRead, path: string, headers: readonly string[] = []): Promise<string | null> {
  const { run, cwd, ghCommand, log } = read
  try {
    const argv = [ghCommand, 'api', path, ...headers.flatMap(header => ['-H', header])]
    const result = await run(argv, { cwd, timeoutMs: 30000 })
    if (result.code !== 0) throw new Error(tail(result.stderr || result.stdout) || 'gh api failed')
    return result.stdout
  } catch (error) {
    log(`update info: ${redact(tail(errorText(error)))}`)
    return null
  }
}
