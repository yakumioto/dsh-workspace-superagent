// Run a child process and return its exit facts. Prefers the host's
// `ctx.subprocess` seam (the execution world and its termination ladder), and
// falls back to node:child_process for unit tests without a host context.

/** The exit facts of one command. */
export interface CommandResult {
  code: number
  stdout: string
  stderr: string
}

/** Options one command runs with. */
export interface CommandOptions {
  cwd?: string
  input?: string
  timeoutMs?: number
  graceMs?: number
  env?: Record<string, string | undefined>
}

/** Run one argv. */
export type CommandRunner = (argv: readonly string[], options?: CommandOptions) => Promise<CommandResult>

/** One collected stream of the host subprocess seam. */
interface CollectedStream {
  readFrom(offset: number): { text: string } | undefined
}

/** The handle the host subprocess seam returns. */
interface SpawnHandle {
  done: Promise<{ exitCode?: number | null }>
  collected: { stdout?: CollectedStream; stderr?: CollectedStream }
}

/** The `ctx.subprocess` service as far as this runner uses it. */
interface SubprocessService {
  spawn(request: {
    argv: string[]
    cwd: string
    stdio: {
      stdin: 'ignore' | { data: string }
      stdout: { maxBytes: number }
      stderr: { maxBytes: number }
    }
    graceMs?: number
    signal: AbortSignal
    env?: Record<string, string | undefined>
  }): SpawnHandle
}

/** The slice of the DSH context this module reads. */
export interface CommandContext {
  get?(name: 'subprocess'): unknown
}

function subprocessOf(ctx: CommandContext | undefined): SubprocessService | undefined {
  const service = ctx?.get?.('subprocess')
  if (service === null || service === undefined) return undefined
  return typeof (service as SubprocessService).spawn === 'function' ? service as SubprocessService : undefined
}

function messageOf(error: unknown): string {
  return String((error as { message?: unknown } | null)?.message ?? error)
}

export function createCommandRunner(ctx: CommandContext | undefined, root: string): CommandRunner {
  const subprocess = subprocessOf(ctx)
  return async function run(argv, options = {}) {
    const { cwd, input, timeoutMs = 120_000, graceMs = 2000, env } = options
    if (subprocess?.spawn) {
      const controller = new AbortController()
      const timer = timeoutMs ? setTimeout(() => controller.abort(), timeoutMs) : undefined
      try {
        const handle = subprocess.spawn({
          argv: [...argv],
          cwd: cwd ?? root,
          stdio: { stdin: input === undefined ? 'ignore' : { data: input }, stdout: { maxBytes: 1 << 20 }, stderr: { maxBytes: 1 << 20 } },
          graceMs,
          signal: controller.signal,
          ...(env === undefined ? {} : { env }),
        })
        const outcome = await handle.done
        return {
          code: outcome.exitCode ?? -1,
          stdout: handle.collected.stdout?.readFrom(0)?.text ?? '',
          stderr: handle.collected.stderr?.readFrom(0)?.text ?? '',
        }
      } catch (error) {
        return { code: -1, stdout: '', stderr: messageOf(error) }
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
    return runLocal(argv, { cwd: cwd ?? root, input, timeoutMs, env })
  }
}

async function runLocal(
  argv: readonly string[],
  { cwd, input, timeoutMs, env }: Pick<CommandOptions, 'input' | 'timeoutMs' | 'env'> & { cwd: string },
): Promise<CommandResult> {
  const { spawn } = await import('node:child_process')
  return await new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(argv[0] ?? '', argv.slice(1), {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        ...(env === undefined ? {} : { env: { ...process.env, ...env } }),
      })
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: messageOf(error) })
      return
    }
    let stdout = ''
    let stderr = ''
    const timer = timeoutMs ? setTimeout(() => child.kill('SIGKILL'), timeoutMs) : undefined
    child.stdout?.on('data', (chunk: unknown) => { stdout += chunk })
    child.stderr?.on('data', (chunk: unknown) => { stderr += chunk })
    child.on('error', (error: unknown) => {
      clearTimeout(timer)
      resolve({ code: -1, stdout, stderr: messageOf(error) })
    })
    child.on('close', (code: number | null) => {
      clearTimeout(timer)
      resolve({ code: code ?? -1, stdout, stderr })
    })
    if (input === undefined) child.stdin?.end()
    else child.stdin?.end(input)
  })
}

/** Parse `git rev-parse --short` style output: trimmed, or null for failure. */
export function okText(result: Pick<CommandResult, 'code' | 'stdout'>): string | null {
  return result.code === 0 ? result.stdout.trim() : null
}
