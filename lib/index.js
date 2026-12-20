// dsh-workspace-superagent — Host plugin entry.
//
// One Workspace = one Git project = one resident Main Session and at most one
// IM Bot. Git events are discovered by the plugin polling the platform API
// (no inbound route); admission creates a Run, and every Run is a brand-new
// Worker Session doing its work in a
// plugin-managed worktree. Final merges always remain with a human.
//
// See docs/design/workspace-superagent-design.md §1.3, §10 阶段 1.
import { Config } from './config.js'
import { createService } from './core/service.js'
import { createDingtalkAdapter } from './im/dingtalk.js'
import { registerTools } from './tools/register.js'
import { guardDecision } from './tools/guards.js'
import { redact } from './util/redact.js'
import { ADMIN_CHANNEL, createAdmin, createAdminRpc, revisionOf } from './admin.js'
import { appendFileSync } from 'node:fs'
function require_append(path, text) { appendFileSync(path, `[${new Date().toISOString()}] ${text}\n`) }

export const name = 'workspace-superagent'
export const inject = [
  // webServer is not used for any route of our own, but connection.rpc
  // registration reads it from the owning Context to mount the admin channel.
  'webServer', 'sessionController', 'agents', 'storageDomain', 'workingDirectory', 'tools', 'agentPresets', 'workspaceRegistry',
]

export function apply(ctx, config) {
  const logText = (message) => {
    const line = `[workspace-superagent] ${message}`
    try { ctx.logger?.info?.(line) } catch {}
  }
  const log = (message) => {
    const text = redact(message)
    logText(text)
    if (process.env.DSH_WORKSPACE_SUPERAGENT_DEBUG_LOG) {
      try { require_append(process.env.DSH_WORKSPACE_SUPERAGENT_DEBUG_LOG, text) } catch {}
    }
  }
  let service
  let disposed = false

  const ready = (async () => {
    const adapters = new Map()
    const dingtalk = createDingtalkAdapter({
      loadCredentials: bot => service.loadCredentials(bot),
      log,
    })
    adapters.set('dingtalk', dingtalk)

    service = await createService({ ctx, config: config ?? {}, log, adapters })
    if (disposed) return

    // Tool surface: Main Session tools + Worker tools.
    const offTools = registerTools(ctx, {
      reply: service.tool.reply,
      searchIssues: service.tool.searchIssues,
      createIssue: service.tool.createIssue,
      getTicket: service.tool.getTicket,
      report: service.tool.report,
      push: service.tool.push,
      createPr: service.tool.createPr,
      comment: service.tool.comment,
    })
    ctx.effect(() => () => offTools())

    // Guard: a Worker may not merge, force-push, rebase, or open PRs outside the plugin tool.
    const offGuard = ctx.on('tools/pre-execute', async (exec, next) => {
      const sessionId = String(exec.agent?.id ?? '')
      const ws = service.workspaceOfSession(sessionId)
      const decision = guardDecision(exec.name, exec.arguments, ws?.role)
      if (decision) {
        log(`guard denied ${exec.name} for ${sessionId} (${decision.reason})`)
        return decision
      }
      return next()
    })
    ctx.effect(() => () => { offGuard?.() })

    // Programmatic surface for operators and automated tests (no UI yet):
    // status snapshot, inbound IM message injection and event ingestion.
    const disposeSurface = ctx.provide('workspaceSuperagent', {
      status: () => service.status(),
      inbound: message => service.handleInbound(message),
      ingest: (workspaceId, event) => service.ingestById(workspaceId, event),
    })
    if (typeof disposeSurface === 'function') ctx.effect(() => disposeSurface)

    // Authenticated operator RPC: the configuration page reads the effective
    // config, the registered workspaces and credential presence, and saves a
    // complete config through the Host's config editor. Optional so profiles
    // without a Web connection still load the plugin.
    if (typeof ctx.inject === 'function') {
      const admin = createAdmin({
        config: config ?? {},
        rawConfig: () => ctx.fiber?.entry?.options?.config ?? config ?? {},
        revision: () => revisionOf(ctx.fiber?.entry?.options?.config ?? config ?? {}),
        isWritable: () => {
          const editor = ctx.get('configEditor')
          return editor !== undefined && ctx.fiber?.entry !== undefined
        },
        service: () => service,
        saveConfig: async (change) => {
          const editor = ctx.get('configEditor')
          const entry = ctx.fiber?.entry
          if (editor === undefined || entry === undefined) {
            throw new Error('Configuration cannot be saved in this profile')
          }
          await editor.edit(entry, current => change(current))
        },
        workspaces: () => {
          try { return ctx.workspaceRegistry.list() } catch { return [] }
        },
        presets: async () => {
          try { return await ctx.agentPresets.list() } catch { return [] }
        },
        credentials: async (ref) => {
          const credentials = ctx.get('credentials')
          if (!credentials?.describe) return undefined
          try { return await credentials.describe(ref) } catch { return undefined }
        },
      })
      // connection.rpc.handle mounts the channel on the WebServer of the
      // Context that reads `rpc`; the scope must therefore also provide it.
      ctx.inject(['connection', 'webServer'], scope => {
        scope.effect(() => {
          try {
            return scope.connection.rpc.handle(ADMIN_CHANNEL, createAdminRpc(admin, { log }))
          } catch (error) {
            log(`admin rpc handle failed: ${String(error?.stack ?? error)}`)
            throw error
          }
        }, 'workspace-superagent: admin rpc')
      })
    }

    await service.start()
    log(`ready: ${service.repo.allBindings().length} workspace(s), poll every ${config.pollIntervalMs ?? 60000}ms`)
  })().catch(error => {
    log(`startup failed: ${String(error?.stack ?? error)}`)
  })

  ctx.effect(() => async () => {
    disposed = true
    try { await ready } catch {}
    try { await service?.stop() } catch (error) { log(`stop failed: ${String(error?.message ?? error)}`) }
  })
}

export { Config }
