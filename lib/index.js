// dsh-workspace-superagent — Host plugin entry.
//
// One Workspace = one Git project = one resident Main Session and at most one
// IM Bot. Git events come in on a signed webhook route; admission creates a
// Run; every Run is a brand-new Worker Session doing its work in a
// plugin-managed worktree. Final merges always remain with a human.
//
// See docs/design/workspace-superagent-design.md §1.3, §10 阶段 1.
import { Config } from './config.js'
import { createService } from './core/service.js'
import { createDingtalkAdapter } from './im/dingtalk.js'
import { parseWebhook, webhookRepository } from './forge/webhooks.js'
import { registerTools } from './tools/register.js'
import { guardDecision } from './tools/guards.js'
import { redact } from './util/redact.js'
import { ADMIN_CHANNEL, createAdmin, createAdminRpc, revisionOf } from './admin.js'
import { appendFileSync } from 'node:fs'
function require_append(path, text) { appendFileSync(path, `[${new Date().toISOString()}] ${text}\n`) }

export const name = 'workspace-superagent'
export const inject = [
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

    // Webhook routes: exact POST per platform, anonymous at the HTTP layer
    // because each platform authenticates the request itself (GitHub HMAC,
    // Gitea HMAC, GitLab token/signing token) and that is verified here.
    const routes = [
      { forge: 'github', path: config.webhookPath ?? '/superagent/github' },
      { forge: 'gitea', path: config.giteaWebhookPath ?? '/superagent/gitea' },
      { forge: 'gitlab', path: config.gitlabWebhookPath ?? '/superagent/gitlab' },
    ]
    const state = new Map() // deliveryId -> result, for idempotent responses
    const readBody = async (req) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      return Buffer.concat(chunks).toString('utf8')
    }
    const webhookHandler = (forge) => ({
      kind: 'exact',
      auth: 'anonymous',
      handler: async (req, res) => {
        const respond = (status, body) => {
          res.statusCode = status
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify(body))
        }
        if (req.method !== 'POST') return respond(405, { error: 'method not allowed' })
        try {
          const raw = await readBody(req)
          // The payload is only read to select which workspace secret applies;
          // nothing is trusted or acted on until the signature is verified.
          let preview
          try { preview = JSON.parse(raw || '{}') } catch { return respond(400, { error: 'invalid json' }) }
          const repoFullName = webhookRepository(forge, preview)
          if (!repoFullName) return respond(400, { error: 'missing repository' })
          const binding = service.repo.allBindings().find(b =>
            b.enabled && b.project.forge === forge &&
            b.project.repository.toLowerCase() === repoFullName.toLowerCase())
          if (!binding) return respond(202, { accepted: true, reason: 'repository-not-bound' })
          const row = (config.workspaces ?? []).find(w =>
            (w.forge ?? 'github') === forge && w.repository?.toLowerCase() === repoFullName.toLowerCase())
          const secret = await resolveSecret(ctx, row?.webhookSecretRef)
          const signingToken = await resolveSecret(ctx, row?.webhookSigningTokenRef)
          const parsed = parseWebhook(forge, { headers: req.headers, raw }, { secret, signingToken })
          if (!parsed.ok) return respond(parsed.status, { error: parsed.error })
          if (state.has(parsed.deliveryId)) return respond(200, { accepted: true, duplicate: true })
          state.set(parsed.deliveryId, true)
          if (state.size > 2000) state.delete(state.keys().next().value)
          if (!parsed.normalized) return respond(202, { accepted: true, ignored: 'event-not-tracked' })
          const result = await service.ingest(binding, parsed.normalized)
          respond(200, { accepted: true, ...result })
        } catch (error) {
          log(`webhook error: ${String(error?.stack ?? error)}`)
          respond(500, { error: 'internal' })
        }
      },
    })
    const offRoutes = routes.map(route => {
      try {
        return ctx.webServer.register({ ...webhookHandler(route.forge), path: route.path })
      } catch (error) {
        log(`webhook route ${route.path} failed: ${String(error?.message ?? error)}`)
        return null
      }
    })
    ctx.effect(() => () => { for (const off of offRoutes) try { off?.() } catch {} })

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
      ctx.inject(['connection'], scope => {
        scope.effect(() => scope.connection.rpc.handle(ADMIN_CHANNEL, createAdminRpc(admin, { log })), 'workspace-superagent: admin rpc')
      })
    }

    await service.start()
    log(`ready: ${service.repo.allBindings().length} workspace(s), webhooks ${routes.map(r => r.path).join(', ')}`)
  })().catch(error => {
    log(`startup failed: ${String(error?.stack ?? error)}`)
  })

  ctx.effect(() => async () => {
    disposed = true
    try { await ready } catch {}
    try { await service?.stop() } catch (error) { log(`stop failed: ${String(error?.message ?? error)}`) }
  })
}

async function resolveSecret(ctx, ref) {
  if (!ref) return undefined
  const credentials = ctx.get('credentials')
  if (credentials?.resolve) {
    try {
      const hit = await credentials.resolve(ref)
      if (hit?.value) return hit.value
    } catch {}
  }
  return process.env[ref]
}

export { Config }
