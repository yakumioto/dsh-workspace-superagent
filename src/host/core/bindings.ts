// Config to durable bindings: the operator's workspace rows become the bindings, bots and
// policies the rest of the service reads.
import { normalizeHost } from '../util/host.ts'
import { normalizeProxy } from '../util/proxy.ts'
import { redact } from '../util/redact.ts'
import { errorText } from './session-host.ts'
import type { ForgePort } from '../forge/index.ts'
import type { ImAdapter } from '../im/types.ts'
import type { Binding, BotBinding, ImConversation } from './records.ts'
import type { PolicyOverride, RuntimeConfig } from './runtime-config.ts'
import type { ServiceState } from './service-state.ts'
import type { WorkspaceProxy } from './worktrees.ts'
import type { AssemblyApi } from './assembly.ts'

/** What the assembly root hands this module. */
export interface BindingsDeps {
  /** The IM adapters of this process, keyed by platform. */
  adapters: AdapterLookup
  ctx: BindingsContext
  forge: ForgePort
  log: (message: string) => void
  repo: BindingsStore
  runtime: Pick<RuntimeConfig, 'policyFor' | 'workspaces'>
  state: Pick<ServiceState, 'imByBot'>
  api: Pick<AssemblyApi, 'purgeAuthorization'>
}

/**
 * The adapters a bot is served by: a platform with no adapter installed answers
 * `undefined`, and `stopBot` then has nothing to stop. `undefined` is accepted
 * because `stop()` looks an adapter up by the platform of a bot record that may
 * be gone, which a `Map` answers with `undefined` rather than throwing.
 */
export interface AdapterLookup {
  get(platform: string | undefined): ImAdapter | undefined
}

/**
 * The host Context this module reads. A configured workspace path may not be
 * registered with the host yet, so `create` is what makes the Workspace this
 * module's bindings are keyed by.
 *
 * The assembly root hands this module its Context narrowed to the one service
 * verb below: `workspaceRegistry` is a host service carrying far more than the
 * plugin needs, and `util/workspace-path.ts` names only its read side for the
 * configuration page, so the write this module makes is declared here rather
 * than repeated in a shared port (`ports.ts` stays the place for what several
 * modules call).
 */
export interface BindingsContext {
  workspaceRegistry: WorkspaceRegistration
}

/** The one workspace-registry verb this module calls. */
export interface WorkspaceRegistration {
  create(path: string): Promise<{ id: string | number }>
}

/**
 * The storage this module writes: the bindings and bots the config rows become,
 * plus the conversation bindings a removed bot leaves behind.
 */
export interface BindingsStore {
  bindings: {
    put(key: string, value: Binding): Promise<void>
  }
  bots: {
    entries(): IterableIterator<[string, BotBinding]>
    put(key: string, value: BotBinding): Promise<void>
    delete(key: string): Promise<boolean>
  }
  imConversations: {
    delete(key: string): Promise<boolean>
  }
  bindingOf(workspaceId: string): Binding | undefined
  allBindings(): Binding[]
  botsOfWorkspace(workspaceId: string): BotBinding[]
  imConversationsOfBot(workspaceId: string, platform: string, botId: string): ImConversation[]
}

/**
 * One config row as this module reads it. `RuntimeConfig.workspaces()` answers
 * the runtime vocabulary (`WorkspaceRow`), whose fields are `unknown` because a
 * hand-written config may carry anything; `src/config.ts` is what types these
 * binding fields (a required `workspacePath` and `repository`, string lists for
 * the labels, a string for each directory) and the admin normalizer is what
 * writes them, so the row is read through the shape the schema guarantees.
 */
export interface BindingRow extends PolicyOverride {
  workspacePath: string
  repository: string
  forge?: string
  host?: string
  apiUrl?: string
  tokenRef?: string
  triggerLabels?: string[]
  allowedIdentities?: string[]
  worktreeDir?: string
  baseBranch?: string
  ghCommand?: string
  proxy?: unknown
  bot?: BindingRowBot
}

/** The bot half of one config row, as `src/config.ts` declares it. */
export interface BindingRowBot {
  botId?: string
  platform?: string
  clientId?: string
  clientSecret?: string
  clientIdRef?: string
  clientSecretRef?: string
  enabled?: boolean
}

/**
 * The policy a binding stores. It is the schema's policy plus the row's
 * `proxy`, which the schema deliberately does not name (see `WorktreeBinding` in
 * `worktrees.ts`, which declares the same extra field at the read side, and
 * `admin/normalize.ts`, which writes it on the config row).
 */
export type BindingPolicyRecord = Binding['policy'] & { proxy?: WorkspaceProxy }

/** The binding verbs the service exposes to the root, the lifecycle and the tools. */
export interface Bindings {
  firstText(...values: unknown[]): string
  policyForRow(row: BindingRow): BindingPolicyRecord
  syncBindings(): Promise<void>
  stopBot(bot: BotBinding): Promise<void>
  forgetBotConversations(bot: BotBinding): Promise<void>
}

export function createBindings({ adapters, ctx, forge, log, repo, runtime, state, api }: BindingsDeps): Bindings {
  const firstText = (...values: unknown[]): string => {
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
  function policyForRow(row: BindingRow): BindingPolicyRecord {
    let proxy: WorkspaceProxy | undefined
    try {
      proxy = normalizeProxy(row.proxy)
    } catch (error) {
      log(`workspace ${row.workspacePath}: ignoring invalid proxy: ${redact(errorText(error))}`)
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

  async function syncBindings(): Promise<void> {
    // The config rows are the operator's source of truth: a binding that is
    // no longer configured is disabled (kept for its tickets and history,
    // never dispatched, never started). A bot that is no longer configured is
    // deleted, together with its workspace's authorization grants and codes;
    // a renamed bot replaces the old record and keeps them.
    const configuredWorkspaces = new Set<string>()
    const wantedBots = new Map<string, BotBinding>() // workspaceId -> bot
    const seenBotKeys = new Map<string, string>() // platform|botId -> workspaceId
    // `WorkspaceRow` types every field beyond the runtime vocabulary as
    // `unknown`; the config schema is what types the binding fields.
    for (const row of runtime.workspaces() as readonly BindingRow[]) {
      const ws = await ctx.workspaceRegistry.create(row.workspacePath)
      const workspaceId = String(ws.id)
      const existing = repo.bindingOf(workspaceId)
      const policy = policyForRow(row)
      const forgeName = (row.forge ?? 'github') as Binding['project']['forge']
      const rawHost = row.host || (forgeName === 'github' ? 'github.com' : forgeName === 'gitlab' ? 'gitlab.com' : '')
      const host = normalizeHost(rawHost)
      if (host === null) throw new Error(`workspace ${row.workspacePath}: invalid host "${rawHost}" (use host[:port][/path] with an optional http:// or https:// scheme)`)
      if (!host) throw new Error(`workspace ${row.workspacePath}: forge "${forgeName}" requires a host (e.g. git.example.com)`)
      const project: Binding['project'] = {
        forge: forgeName,
        host,
        repository: row.repository,
        ...(row.apiUrl ? { apiUrl: row.apiUrl } : {}),
        ...(row.tokenRef ? { tokenRef: row.tokenRef } : {}),
      }
      const binding: Binding = {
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
        const bot: BotBinding = {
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

  async function stopBot(bot: BotBinding): Promise<void> {
    try { await adapters.get(bot.platform)?.stop(bot.botId) } catch {}
  }

  /** A removed or renamed bot no longer protects its old conversation Sessions from auto-archive. */
  async function forgetBotConversations(bot: BotBinding): Promise<void> {
    for (const item of repo.imConversationsOfBot(bot.workspaceId, bot.platform, bot.botId)) {
      await repo.imConversations.delete(item.conversationKey)
    }
  }

  return { firstText, forgetBotConversations, policyForRow, stopBot, syncBindings }
}
