// The `dsh` CLI invocation to spawn for a `dsh plugin` command.
//
// The updater either runs `update <name>` for a Git source or `add
// <name>@<version> --save-exact` for an npm one; both are handed to the DSH CLI
// that is already running this plugin, so the child updates the same profile
// with the same package manager. Finding that CLI is the whole job here: the
// answer depends on how this process was started, and on Windows a bare `dsh`
// resolves to an npm `.cmd` shim that a direct spawn cannot start.
import { resolve } from 'node:path'

/**
 * The DSH CLI invocation to spawn for a `dsh plugin` command. When this
 * process was started through the DSH entry (`.../lib/bin.js`, `bin` or
 * `dsh`), run that same entry with `process.execPath`: on Windows the Node
 * executable plus an absolute script path is spawnable, while a bare `dsh`
 * would resolve to an npm `.cmd` shim that a direct spawn cannot start.
 */
export function defaultDshCommand(
  argv: readonly string[] = process.argv,
  platform: string = process.platform,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const entry = argv[1]
  if (typeof entry === 'string' && /(?:^|[\\/])(?:bin\.js|bin|dsh)$/.test(entry)) {
    return [process.execPath, resolve(entry)]
  }
  // DSH Desktop starts its host from .../dsh-desktop-host/lib/index.js inside
  // the application. The installation ships a CLI beside it (lib/cli.js) that
  // is the carrier allowed to manage Desktop's reserved profile and that runs
  // with the bundled package manager; launch it through the Electron
  // executable in Node mode, as Desktop's own `dsh` launcher does.
  if (typeof entry === 'string') {
    const desktopHost = /^(.*[\\/]node_modules[\\/]@deepseek-ai[\\/]dsh-desktop-host[\\/]lib[\\/])(?:index|cli)\.js$/.exec(entry)
    if (desktopHost) return [process.execPath, '--expose-internals', `${desktopHost[1]}cli.js`]
  }
  // On Windows a bare `dsh` is an npm `.cmd` shim that a direct spawn cannot
  // start; let cmd.exe resolve it instead.
  if (platform === 'win32') return [env.ComSpec || 'cmd.exe', '/d', '/s', '/c', 'dsh']
  return ['dsh']
}
