// @ts-nocheck
// Config to durable bindings: the operator's workspace rows become the bindings, bots and
// policies the rest of the service reads.
import { normalizeHost } from '../util/host.ts'
import { normalizeProxy } from '../util/proxy.ts'
import { redact } from '../util/redact.ts'

/** What the assembly root hands this module. */
export interface BindingsDeps {
  adapters: any
  ctx: any
  forge: any
  log: any
  repo: any
  runtime: any
  state: any
  api: any
}

export function createBindings({ adapters, ctx, forge, log, repo, runtime, state, api }: BindingsDeps) {
  const firstText = (...values) => {
    for (const value of values) {
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
    }
    return ''
  }

  // ---- config -> durable bindings ---------------------------------------
  /**
   * The policy a binding stores: the operator's runtime parameters for this
   * workspace, plus the row's binding fields that the runtime reads from the
   * policy (`worktreeDir`, `baseBranch`, `ghCommand`, `proxy`).
   */
  function policyForRow(row) {
    let proxy
    try {
      proxy = normalizeProxy(row.proxy)
    } catch (error) {
      log(`workspace ${row.workspacePath}: ignoring invalid proxy: ${redact(String(error?.message ?? error))}`)
    }
    return {
      triggerLabels: row.triggerLabels ?? [],
      allowedIdentities: row.allowedIdentities ?? [],
      ...runtime.policyFor(row),
      worktreeDir: row.worktreeDir ?? '.worktrees',
      baseBranch: row.baseBranch ?? 'main',
      ...(row.ghCommand && row.ghCommand !== 'gh' ? { ghCommand: row.ghCommand } : {}),
      ...(proxy ? { proxy } : {}),
    }
  }

  async function syncBindings() {
    // The config rows are the operator's source of truth: a binding that is
    // no longer configured is disabled (kept for its tickets and history,
    // never dispatched, never started). A bot that is no longer configured is
    // deleted, together with its workspace's authorization grants and codes;
    // a renamed bot replaces the old record and keeps them.
    const configuredWorkspaces = new Set()
    const wantedBots = new Map() // workspaceId -> bot
    const seenBotKeys = new Map() // platform|botId -> workspaceId
    for (const row of runtime.workspaces()) {
      const ws = await ctx.workspaceRegistry.create(row.workspacePath)
      const workspaceId = String(ws.id)
      const existing = repo.bindingOf(workspaceId)
      const policy = policyForRow(row)
      const forgeName = row.forge ?? 'github'
      const rawHost = row.host || (forgeName === 'github' ? 'github.com' : forgeName === 'gitlab' ? 'gitlab.com' : '')
      const host = normalizeHost(rawHost)
      if (host === null) throw new Error(`workspace ${row.workspacePath}: invalid host "${rawHost}" (use host[:port][/path] with an optional http:// or https:// scheme)`)
      if (!host) throw new Error(`workspace ${row.workspacePath}: forge "${forgeName}" requires a host (e.g. git.example.com)`)
      const project = {
        forge: forgeName,
        host,
        repository: row.repository,
        ...(row.apiUrl ? { apiUrl: row.apiUrl } : {}),
        ...(row.tokenRef ? { tokenRef: row.tokenRef } : {}),
      }
      const binding = {
        workspaceId,
        workspacePath: row.workspacePath,
        project,
        enabled: true,
        policy,
        createdAt: existing?.createdAt ?? new Date().toISOString(),
      }
      await repo.bindings.put(workspaceId, binding)
      configuredWorkspaces.add(workspaceId)
      if (row.bot && row.bot.botId) {
        const bot = {
          botId: row.bot.botId,
          platform: row.bot.platform ?? 'dingtalk',
          workspaceId,
          // Direct credential values. Legacy configs stored the same values
          // under clientIdRef/clientSecretRef; read them as clientId/clientSecret.
          clientId: firstText(row.bot.clientId, row.bot.clientIdRef),
          clientSecret: firstText(row.bot.clientSecret, row.bot.clientSecretRef),
          enabled: row.bot.enabled !== false,
        }
        // A Bot serves exactly one Workspace: reject a duplicate binding.
        const botKey = `${bot.platform}|${bot.botId}`
        const boundElsewhere = [...repo.bots.entries()]
          .map(([, b]) => b)
          .find(b => b.botId === bot.botId && b.platform === bot.platform && b.workspaceId !== workspaceId)
        if (boundElsewhere || seenBotKeys.has(botKey)) {
          log(`bot ${bot.botId}: already bound to workspace ${boundElsewhere?.workspaceId ?? seenBotKeys.get(botKey)}; refusing duplicate binding`)
          continue
        }
        seenBotKeys.set(botKey, workspaceId)
        wantedBots.set(workspaceId, bot)
      }
    }
    for (const binding of repo.allBindings()) {
      if (binding.enabled && !configuredWorkspaces.has(binding.workspaceId)) {
        await repo.bindings.put(binding.workspaceId, { ...binding, enabled: false })
        log(`workspace ${binding.workspacePath}: no longer configured; binding disabled`)
      }
    }
    state.imByBot.clear()
    const botWorkspaces = new Set([...repo.bots.entries()].map(([, b]) => b.workspaceId))
    for (const workspaceId of new Set([...botWorkspaces, ...wantedBots.keys()])) {
      const wanted = wantedBots.get(workspaceId)
      const existing = repo.botsOfWorkspace(workspaceId)
      if (!wanted) {
        for (const bot of existing) {
          await stopBot(bot)
          await forgetBotConversations(bot)
          await repo.bots.delete(bot.botId)
          log(`bot ${bot.botId}: no longer configured; removed`)
        }
        await api.purgeAuthorization(workspaceId)
        continue
      }
      for (const bot of existing) {
        if (bot.botId !== wanted.botId || bot.platform !== wanted.platform) {
          await stopBot(bot)
          await forgetBotConversations(bot)
          await repo.bots.delete(bot.botId)
          log(`bot ${bot.botId}: renamed to ${wanted.botId}; authorization kept`)
        }
      }
      await repo.bots.put(wanted.botId, wanted)
      state.imByBot.set(wanted.botId, { bot: wanted, adapter: adapters.get(wanted.platform) })
    }
  }

  async function stopBot(bot) {
    try { await adapters.get(bot.platform)?.stop(bot.botId) } catch {}
  }

  /** A removed or renamed bot no longer protects its old conversation Sessions from auto-archive. */
  async function forgetBotConversations(bot) {
    for (const item of repo.imConversationsOfBot(bot.workspaceId, bot.platform, bot.botId)) {
      await repo.imConversations.delete(item.conversationKey)
    }
  }

  return { firstText, forgetBotConversations, policyForRow, stopBot, syncBindings }
}
