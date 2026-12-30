// @ts-nocheck
// Run a child process and return its exit facts. Prefers the host's
// `ctx.subprocess` seam (the execution world and its termination ladder), and
// falls back to node:child_process for unit tests without a host context.
export function createCommandRunner(ctx, root) {
  const subprocess = ctx?.get?.('subprocess')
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
        return { code: -1, stdout: '', stderr: String(error?.message ?? error) }
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
    return runLocal(argv, { cwd: cwd ?? root, input, timeoutMs, env })
  }
}

async function runLocal(argv, { cwd, input, timeoutMs, env }) {
  const { spawn } = await import('node:child_process')
  return await new Promise((resolve) => {
    let child
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        ...(env === undefined ? {} : { env: { ...process.env, ...env } }),
      })
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: String(error?.message ?? error) })
      return
    }
    let stdout = ''
    let stderr = ''
    const timer = timeoutMs ? setTimeout(() => child.kill('SIGKILL'), timeoutMs) : undefined
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ code: -1, stdout, stderr: String(error?.message ?? error) })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? -1, stdout, stderr })
    })
    if (input === undefined) child.stdin.end()
    else child.stdin.end(input)
  })
}

/** Parse `git rev-parse --short` style output: trimmed, or null for failure. */
export function okText(result) {
  return result.code === 0 ? result.stdout.trim() : null
}
