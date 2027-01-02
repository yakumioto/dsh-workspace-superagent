// dsh-workspace-superagent — Host plugin entry.
//
// One Workspace = one Git project = at most one IM Bot, and one long-lived
// Session per IM conversation (Workspace x Bot x Conversation). Git events
// are discovered by the plugin polling the platform API (no inbound route);
// admission creates a Run, and a follow-up Run may resume the development
// Session of an open internal PR. Final merges always remain with a human.
//
// See docs/design/workspace-superagent-design.md §1.3, §10 阶段 1.
import { Config } from './config.ts'
import type { PluginContext } from './host/plugin-context.ts'
import type { RuntimeConfigInput } from './host/core/runtime-config.ts'
import type { ServiceHandle } from './host/core/service.ts'
import type { PluginUpdater } from './host/update/index.ts'
import type { IlinkQrLogin } from './host/im/ilink-qr.ts'
import type { AgentToolRegistry } from './host/tools/register.ts'
import type { ImAdapter } from './host/im/types.ts'
import { createService } from './host/core/service.ts'
import { classifyConfigChange, createRuntimeConfig } from './host/core/runtime-config.ts'
import { openDatabase } from './host/store/database.ts'
import { openSettings } from './host/store/settings.ts'
import { storageLayout } from './host/store/paths.ts'
import { createDingtalkAdapter } from './host/im/dingtalk.ts'
import { createIlinkAdapter } from './host/im/ilink.ts'
import { createIlinkQrLogin } from './host/im/ilink-qr.ts'
import { createAgentToolRegistry, registerTools } from './host/tools/register.ts'
import { registeredWorkspaces } from './host/util/workspace-path.ts'
import { redact } from './host/util/redact.ts'
import { errorText } from './host/core/session-host.ts'
import { createCommandRunner } from './host/util/command.ts'
import { ADMIN_CHANNEL, createAdmin, createAdminRpc, registerAdminChannel, revisionOf } from './host/admin.ts'
import type { AdminCredentialInfo, AdminUpdaterPort } from './host/admin.ts'
import { PACKAGE_NAME, createPluginUpdater, defaultDshCommand, parseSource, profileSource } from './host/update.ts'
import { appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
function requireAppend(path: string, text: string): void { appendFileSync(path, `[${new Date().toISOString()}] ${text}\n`) }

/**
 * The Harness home this plugin keeps its storage under.
 *
 * The host's own profile layer names it (`profileContext.home`), which is the
 * only value that is right for a profile started with a non-default home. A
 * Context that does not expose one (a test, an embedded host) falls back to the
 * `DSH_HOME` convention, then to `~/.dsh`, which is what the host itself does.
 */
function harnessHomeOf(ctx: PluginContext): string {
  const home = typeof ctx.get === 'function' ? ctx.get('profileContext')?.home : undefined
  if (typeof home === 'string' && home !== '') return home
  const fromEnvironment = process.env.DSH_HOME
  if (typeof fromEnvironment === 'string' && fromEnvironment !== '') return fromEnvironment
  return join(homedir(), '.dsh')
}

/** A thrown value's stack when it has one, else its text (a log line's detail). */
function stackText(error: unknown): string {
  const stack = typeof error === 'object' && error !== null ? (error as { stack?: unknown }).stack : undefined
  return typeof stack === 'string' && stack !== '' ? stack : errorText(error)
}

/**
 * The updater, as the admin surface declares it. The plugin's own updater
 * answers the same three verbs with richer result types; the port names only
 * what the page reads.
 */
function updaterOf(updater: PluginUpdater | undefined): AdminUpdaterPort | undefined {
  return updater as AdminUpdaterPort | undefined
}

export const name = 'workspace-superagent'
export const inject = [
  // webServer is not used for any route of our own, but connection.rpc
  // registration reads it from the owning Context to mount the admin channel.
  'webServer', 'sessionController', 'agents', 'workingDirectory', 'tools', 'agentPresets', 'workspaceRegistry',
]

/**
 * Apply the plugin to a Context.
 *
 * The Harness row the plugin is installed through carries no configuration: the
 * plugin reads its own `settings.json` (see `host/store/paths.ts`), so this
 * function takes no config argument and a row config is never consulted.
 */
export function apply(ctx: PluginContext): void {
  const logText = (message: string): void => {
    const line = `[workspace-superagent] ${message}`
    try { ctx.logger?.info?.(line) } catch {}
  }
  const log = (message: string): void => {
    const text = redact(message)
    logText(text)
    if (process.env.DSH_WORKSPACE_SUPERAGENT_DEBUG_LOG) {
      try { requireAppend(process.env.DSH_WORKSPACE_SUPERAGENT_DEBUG_LOG, text) } catch {}
    }
  }
  let service: ServiceHandle | undefined
  let updater: PluginUpdater | undefined
  let ilinkQr: IlinkQrLogin | undefined
  let disposed = false

  /**
   * The plugin's own storage, under the Harness home: `settings.json` holds the
   * operator's configuration and `superagent.db` the business records. Both are
   * this plugin's, so a save is applied in place and never restarts anything.
   *
   * The settings object is created before the service because the service reads
   * the live configuration it exposes; `load()` seeds it from disk.
   */
  const layout = storageLayout(harnessHomeOf(ctx))
  const settings = openSettings(layout.settings)
  let liveConfig: RuntimeConfigInput
  try {
    liveConfig = settings.load()
  } catch (error) {
    // A settings file the schema refuses must not silently become "no
    // workspaces": the operator has to see which field is wrong.
    log(`cannot start: ${errorText(error)}`)
    throw error
  }
  const runtime = createRuntimeConfig(liveConfig)

  /**
   * Apply one saved configuration in place. The settings file is written first
   * (a refused write leaves the running configuration untouched), then the
   * service is told what the change costs: a retune re-arms timers and policies,
   * a rebind re-derives the workspaces, their bots and their adapters.
   *
   * Once the file is written the save has happened: its answer must not turn
   * into a failure because the in-place apply came up against something (a Host
   * service refusing a workspace). The file is what the next start reads, so a
   * failed apply is logged for the operator instead of being reported as a
   * refused save that would contradict the file now holding the new document.
   */
  const applySavedConfig = async (previous: unknown): Promise<void> => {
    const next = settings.live
    if (service === undefined) return
    try {
      await service.applyRuntimeConfig(classifyConfigChange(previous, next) === 'rebind' ? 'rebind' : 'retune')
    } catch (error) {
      log(`the saved configuration was written but could not be applied in place: ${redact(errorText(error))}`)
    }
  }

  /**
   * The live service, for the two adapters that are built before it exists.
   * Their callbacks only ever run once `start()` has assigned it, so asking for
   * credentials without a service is a programming error: it fails loudly here
   * rather than answering with an empty credential set that would look like a
   * misconfigured bot.
   */
  const startedService = (): ServiceHandle => {
    if (service === undefined) throw new Error('workspace-superagent: the service is not running yet')
    return service
  }

  const ready = (async () => {
    const adapters = new Map<string, ImAdapter>()
    const dingtalk = createDingtalkAdapter({
      loadCredentials: bot => startedService().loadCredentials(bot),
      log,
    })
    adapters.set('dingtalk', dingtalk)
    const ilink = createIlinkAdapter({
      loadCredentials: bot => startedService().loadCredentials(bot),
      log,
    })
    adapters.set('ilink', ilink)
    ilinkQr = createIlinkQrLogin({ log })

    // Per-Agent tool surface: every plugin Session is granted these tools for
    // the turn it runs; a GUI Session never is (the registry is included but
    // lists its tools only for granted Agent objects).
    const agentTools: AgentToolRegistry = createAgentToolRegistry()
    service = await createService({
      ctx, config: liveConfig, log, adapters, agentTools,
      // Opening the store is the entry point's job: only it knows the Harness
      // home, and the store must exist before the service reads a record.
      openStore: () => openDatabase({ path: layout.database }),
    })
    if (disposed) return

    // Tool surface: IM-message tools + Worker tools.
    const offTools = registerTools(ctx, {
      reply: service.tool.reply,
      searchIssues: service.tool.searchIssues,
      createIssue: service.tool.createIssue,
      updateIssue: service.tool.updateIssue,
      getTicket: service.tool.getTicket,
      report: service.tool.report,
      push: service.tool.push,
      createPr: service.tool.createPr,
      comment: service.tool.comment,
      startTask: service.tool.startTask,
      cancelTask: service.tool.cancelTask,
      release: service.tool.release,
      epicPlan: service.tool.epicPlan,
      epicReview: service.tool.epicReview,
      epicMerge: service.tool.epicMerge,
      epicSub: service.tool.epicSub,
    }, agentTools)
    ctx.effect(() => () => offTools())

    // Programmatic surface for operators and automated tests (no UI yet):
    // status snapshot, inbound IM message injection and event ingestion.
    const bound = service
    const disposeSurface = ctx.provide('workspaceSuperagent', {
      status: () => bound.status(),
      inbound: (message: unknown) => bound.handleInbound(message),
      ingest: (workspaceId: string, event: unknown) => bound.ingestById(workspaceId, event),
    })
    if (typeof disposeSurface === 'function') ctx.effect(() => disposeSurface)

    // Plugin self-update: a profile installed from a floating Git source is
    // checked against the remote HEAD, and an npm install against the registry's
    // latest version, periodically; either can be updated from the configuration
    // page. A linked or commit-pinned install is unsupported.
    const profile = typeof ctx.get === 'function' ? ctx.get('profileContext') : undefined
    if (profile?.dir) {
      const profileDir = profile.dir
      const profileName = profile.name ?? 'web'
      const source = profileSource(profileDir, PACKAGE_NAME)
      const parsed = parseSource(source)
      const repository = parsed?.kind === 'git' ? parsed.label : undefined
      const workspace = runtime.workspaces()
        .find(row => repository && row?.repository === repository)
      const ghCommand = typeof workspace?.ghCommand === 'string' && workspace.ghCommand.trim() !== ''
        ? workspace.ghCommand.trim()
        : undefined
      updater = createPluginUpdater({
        name: PACKAGE_NAME,
        source,
        profileDir,
        profileName,
        dshHome: profile.home,
        dshCommand: defaultDshCommand(),
        ghCommand,
        // A getter: the registry is read at each metadata read, so a saved
        // change applies to the next check without a reload.
        registry: () => runtime.updateRegistry(),
        run: createCommandRunner(ctx, profileDir),
        isBusy: () => service?.isBusy() === true,
        waitForIdle: () => service?.waitForIdle() ?? Promise.resolve(),
        reload: async () => {
          const hmr = ctx.get('hmr')
          if (typeof hmr?.runExclusive === 'function' && typeof hmr?.reconcileProfile === 'function') {
            // Bound once: the guard proved both verbs exist, so the calls below
            // need no second check.
            const reconcileProfile = hmr.reconcileProfile.bind(hmr)
            const result = await hmr.runExclusive(async () => {
              // Re-check inside the exclusive section: a Run or turn may have
              // started after the updater saw the idle window. Reloading now
              // would cancel it, so defer instead.
              if (service?.isBusy() === true) return { deferred: true }
              return await reconcileProfile()
            })
            if (result?.deferred === true) return { deferred: true }
            if (result?.restartReason !== undefined || (result?.pending?.length ?? 0) > 0) {
              return { reloaded: false, restartRequired: true }
            }
            return { reloaded: true }
          }
          return { reloaded: false, restartRequired: true }
        },
        log: line => log(line),
      })
      ctx.effect(() => () => updater?.stop())
    }

    // Authenticated operator RPC: the configuration page reads the effective
    // config, the registered workspaces and credential presence, and saves a
    // complete config by writing this plugin's own settings file. Optional so a
    // profile without a Web connection still loads the plugin.
    if (typeof ctx.inject === 'function') {
      const admin = createAdmin({
        config: settings.live,
        rawConfig: () => settings.live,
        revision: () => revisionOf(settings.live),
        service: () => service,
        saveConfig: async (change) => {
          const previous = structuredClone(settings.live)
          const next = change(structuredClone(settings.live))
          settings.save(next as Record<string, unknown>)
          await applySavedConfig(previous)
        },
        workspaces: () => registeredWorkspaces(ctx.workspaceRegistry),
        presets: async () => {
          try { return await ctx.agentPresets.list?.() ?? [] } catch { return [] }
        },
        credentials: async (ref): Promise<AdminCredentialInfo | undefined> => {
          const credentials = ctx.get('credentials')
          if (!credentials?.describe) return undefined
          try {
            // The host owns this shape; the plugin only forwards it to the page,
            // so whatever `describe` answers is what the page receives.
            return await credentials.describe(ref) as AdminCredentialInfo | undefined
          } catch { return undefined }
        },
        updater: (): AdminUpdaterPort | undefined => updaterOf(updater),
        ilinkQr,
      })
      // connection.rpc.handle mounts the channel on the WebServer of the
      // Context that reads `rpc`; the scope must therefore also provide it.
      ctx.inject(['connection', 'webServer'], scope => {
        scope.effect((): () => void => {
          try {
            // `registerAdminChannel` answers the RPC handle, which is the
            // disposer the host calls on teardown; the admin module keeps that
            // answer opaque, so the shape is asserted here.
            return registerAdminChannel(scope, ADMIN_CHANNEL, createAdminRpc(admin, { log })) as () => void
          } catch (error) {
            log(`admin rpc handle failed: ${stackText(error)}`)
            throw error
          }
        }, 'workspace-superagent: admin rpc')
      })
    }

    await service.start()
    updater?.start()
    log(`ready: ${service.repo.allBindings().length} workspace(s), poll every ${runtime.pollIntervalMs()}ms`)
  })().catch(error => {
    log(`startup failed: ${String(error?.stack ?? error)}`)
  })

  ctx.effect(() => async () => {
    disposed = true
    updater?.stop()
    try { await ready } catch {}
    try { await service?.stop() } catch (error) { log(`stop failed: ${errorText(error)}`) }
    ilinkQr?.dispose()
  })
}

export { Config }
