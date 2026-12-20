/**
 * Browser half of the workspace superagent plugin: the operator configuration
 * page. It edits the plugin's own Config (workspace rows, webhook paths) as one
 * complete draft and saves it through the Host's authenticated RPC channel;
 * the Host writes the profile through the Config editor and restarts the
 * plugin. Read-only state comes from the same channel: registered bindings,
 * run counts and whether each credential reference resolves.
 *
 * @module @local/dsh-workspace-superagent/client
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-workspace-superagent',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useId, useMemo, useRef, useState } = React

    const NS = 'workspace-superagent'
    const PANEL_ID = 'workspace-superagent'
    const CHANNEL = '/workspace-superagent-admin'
    const FORGES = ['github', 'gitlab', 'gitea']
    const PLATFORMS = ['dingtalk']

    const zh = {
      'nav': '工作区 SuperAgent',
      'title': '工作区 SuperAgent',
      'intro': '把 DSH 工作区绑定到 Git 仓库与 IM 机器人。Git 事件触发 Worker 打开 PR，合并始终由人完成。',
      'status.title': '运行状态',
      'status.ready': '服务已就绪',
      'status.notReady': '服务尚未就绪',
      'status.bindings': '已绑定工作区',
      'status.activeRuns': '运行中的 Run',
      'status.queuedRuns': '排队的 Run',
      'status.none': '无',
      'session': '会话 {id}',
      'status.bots': 'IM 机器人',
      'status.botStopped': '已停用',
      'refresh': '刷新',
      'tab.overview': '总览',
      'tab.config': '配置',
      'loading': '正在读取配置…',
      'loadFailed': '读取配置失败：{message}',
      'retry': '重试',
      'readOnly': '当前 profile 无法保存配置（没有配置编辑器或该插件被更高层固定）。',
      'webhooks.title': 'Webhook 路径',
      'webhooks.hint': '各 Git 平台向这些路径投递事件；保持默认即可。',
      'webhookPath': 'GitHub',
      'giteaWebhookPath': 'Gitea',
      'gitlabWebhookPath': 'GitLab',
      'workspaces.title': '工作区',
      'workspaces.empty': '还没有绑定任何工作区。点击“添加工作区”开始。',
      'workspaces.add': '添加工作区',
      'workspaces.remove': '移除',
      'workspace.name': '工作区 {n}',
      'workspace.unnamed': '未填写路径',
      'field.workspacePath': '工作区路径',
      'field.workspacePathHint': '已注册的 DSH 工作区或任意已存在的绝对目录。',
      'field.forge': 'Git 平台',
      'field.host': '主机',
      'field.hostHint': 'GitLab 与 Gitea 必填，如 git.example.com。',
      'field.apiUrl': 'API 地址',
      'field.apiUrlHint': '可选；默认 https://<host>/api/v4 或 /api/v1。',
      'field.repository': '仓库',
      'field.repositoryHint': 'owner/name（GitLab 为 namespace/project）。',
      'field.tokenRef': '平台令牌引用',
      'field.tokenRefHint': '凭据引用名或环境变量名；GitHub 使用 gh 登录时可留空。',
      'field.webhookSecretRef': 'Webhook 密钥引用',
      'field.webhookSecretRefHint': 'GitHub/Gitea HMAC 密钥的凭据引用名或环境变量名。',
      'field.webhookSigningTokenRef': 'Webhook 签名令牌引用',
      'field.webhookSigningTokenRefHint': 'GitLab Webhook signing token（whsec_…），可选。',
      'field.triggerLabels': '触发标签',
      'field.triggerLabelsHint': '逗号分隔；留空表示不设标签门槛（创建 Issue 即触发）。命中任一标签且通过准入才启动 Run。',
      'field.allowedIdentities': '允许的身份',
      'field.allowedIdentitiesHint': '逗号分隔；留空表示不限。',
      'field.maxConcurrency': '并发上限',
      'field.retryLimit': '重试上限',
      'field.agentPreset': 'Agent 预设',
      'field.baseBranch': '基础分支',
      'field.worktreeDir': 'Worktree 目录',
      'field.workerTimeoutMs': 'Worker 超时（毫秒）',
      'field.reviewExternalPr': '只读审查外部 PR',
      'field.reclaimWorktrees': '自动回收 worktree',
      'field.model': '模型',
      'field.modelHint': '留空则跟随主机默认模型。',
      'field.modelFollow': '跟随主机默认',
      'field.modelStale': '{model}（不在模型目录中）',
      'field.modelStaleHint': '当前选择的模型已不在 DSH 模型目录中，原值会保留；可以重新选择，或改为跟随主机默认。',
      'field.modelEffort': '推理强度',
      'field.modelEffortDefault': '默认',
      'field.modelCatalogLoading': '正在读取模型目录…',
      'field.modelCatalogFailed': '读取模型目录失败：{message}',
      'field.modelCatalogEmpty': '模型目录中没有可用模型。',
      'field.modelProviderAccount': 'DeepSeek 账号',
      'field.modelGroupFailed': '{name} 的模型目录读取失败：{message}',
      'bot.enable': '绑定 DingTalk 机器人',
      'bot.hint': '一个机器人只服务一个工作区。',
      'field.botId': '机器人 ID',
      'field.botPlatform': '平台',
      'field.clientIdRef': 'Client ID 引用',
      'field.clientSecretRef': 'Client Secret 引用',
      'field.allowedUsers': '允许的用户',
      'field.allowedGroups': '允许的群',
      'field.allowedUsersHint': '逗号分隔的平台用户 ID。',
      'field.allowedGroupsHint': '逗号分隔；留空表示不限群。',
      'field.botEnabled': '启用该机器人',
      'credential.configured': '已配置',
      'credential.missing': '未配置',
      'credential.source': '来源：{source}',
      'save.dirty': '有未保存的修改。',
      'save.clean': '配置已保存。',
      'save.save': '保存',
      'save.saving': '正在保存并重启插件…',
      'save.discard': '放弃修改',
      'save.saved': '已保存。插件正在按新配置重启，页面会在几秒内刷新。',
      'save.failed': '保存失败：{message}',
      'save.invalid': '配置未通过校验：',
      'save.reload': '重新载入',
      'path.invalid': '路径必须以 / 开头。',
      'general.pathHint': '改动该插件的配置会重启插件，正在运行的 Run 会按恢复流程处理。',
    }

    const en = {
      'nav': 'Workspace superagent',
      'title': 'Workspace superagent',
      'intro': 'Bind DSH workspaces to Git repositories and IM bots. Git events start Workers that open pull requests; merging stays with a human.',
      'status.title': 'Status',
      'status.ready': 'Service ready',
      'status.notReady': 'Service not ready',
      'status.bindings': 'Bound workspaces',
      'status.activeRuns': 'Active runs',
      'status.queuedRuns': 'Queued runs',
      'status.none': 'None',
      'session': 'Session {id}',
      'status.bots': 'IM bots',
      'status.botStopped': 'Stopped',
      'refresh': 'Refresh',
      'tab.overview': 'Overview',
      'tab.config': 'Configuration',
      'loading': 'Reading configuration…',
      'loadFailed': 'Could not read the configuration: {message}',
      'retry': 'Try again',
      'readOnly': 'Configuration cannot be saved in this profile (no configuration editor, or a higher layer pins this plugin).',
      'webhooks.title': 'Webhook paths',
      'webhooks.hint': 'Each Git platform delivers events to these paths; keep the defaults unless you route them differently.',
      'webhookPath': 'GitHub',
      'giteaWebhookPath': 'Gitea',
      'gitlabWebhookPath': 'GitLab',
      'workspaces.title': 'Workspaces',
      'workspaces.empty': 'No workspace is bound yet. Add one to start.',
      'workspaces.add': 'Add workspace',
      'workspaces.remove': 'Remove',
      'workspace.name': 'Workspace {n}',
      'workspace.unnamed': 'No path yet',
      'field.workspacePath': 'Workspace path',
      'field.workspacePathHint': 'A registered DSH workspace or any existing absolute directory.',
      'field.forge': 'Git platform',
      'field.host': 'Host',
      'field.hostHint': 'Required for GitLab and Gitea, e.g. git.example.com.',
      'field.apiUrl': 'API URL',
      'field.apiUrlHint': 'Optional; defaults to https://<host>/api/v4 or /api/v1.',
      'field.repository': 'Repository',
      'field.repositoryHint': 'owner/name (GitLab: namespace/project).',
      'field.tokenRef': 'Platform token reference',
      'field.tokenRefHint': 'Credential reference or environment variable; optional for GitHub with gh login.',
      'field.webhookSecretRef': 'Webhook secret reference',
      'field.webhookSecretRefHint': 'Credential reference or environment variable holding the GitHub/Gitea HMAC secret.',
      'field.webhookSigningTokenRef': 'Webhook signing token reference',
      'field.webhookSigningTokenRefHint': 'GitLab webhook signing token (whsec_…), optional.',
      'field.triggerLabels': 'Trigger labels',
      'field.triggerLabelsHint': 'Comma separated; empty means no label gate (an opened Issue starts a Run). A matching label that passes admission starts a Run.',
      'field.allowedIdentities': 'Allowed identities',
      'field.allowedIdentitiesHint': 'Comma separated; empty means anyone.',
      'field.maxConcurrency': 'Concurrency limit',
      'field.retryLimit': 'Retry limit',
      'field.agentPreset': 'Agent preset',
      'field.baseBranch': 'Base branch',
      'field.worktreeDir': 'Worktree directory',
      'field.workerTimeoutMs': 'Worker timeout (ms)',
      'field.reviewExternalPr': 'Read-only review of external PRs',
      'field.reclaimWorktrees': 'Reclaim worktrees automatically',
      'field.model': 'Model',
      'field.modelHint': 'Empty follows the host default model.',
      'field.modelFollow': 'Follow the host default',
      'field.modelStale': '{model} (not in the model catalog)',
      'field.modelStaleHint': 'The chosen model is not in the DSH model catalog right now; its value is kept. Pick another model or follow the host default.',
      'field.modelEffort': 'Reasoning effort',
      'field.modelEffortDefault': 'Default',
      'field.modelCatalogLoading': 'Reading the model catalog…',
      'field.modelCatalogFailed': 'Could not read the model catalog: {message}',
      'field.modelCatalogEmpty': 'The model catalog lists no models.',
      'field.modelProviderAccount': 'DeepSeek Account',
      'field.modelGroupFailed': 'Could not read the models of {name}: {message}',
      'bot.enable': 'Bind a DingTalk bot',
      'bot.hint': 'One bot serves exactly one workspace.',
      'field.botId': 'Bot ID',
      'field.botPlatform': 'Platform',
      'field.clientIdRef': 'Client ID reference',
      'field.clientSecretRef': 'Client Secret reference',
      'field.allowedUsers': 'Allowed users',
      'field.allowedGroups': 'Allowed groups',
      'field.allowedUsersHint': 'Comma separated platform user ids.',
      'field.allowedGroupsHint': 'Comma separated; empty means any group.',
      'field.botEnabled': 'Bot enabled',
      'credential.configured': 'Configured',
      'credential.missing': 'Not configured',
      'credential.source': 'Source: {source}',
      'save.dirty': 'You have unsaved changes.',
      'save.clean': 'Configuration saved.',
      'save.save': 'Save',
      'save.saving': 'Saving and restarting the plugin…',
      'save.discard': 'Discard changes',
      'save.saved': 'Saved. The plugin is restarting with the new configuration; this page refreshes in a few seconds.',
      'save.failed': 'Could not save: {message}',
      'save.invalid': 'The configuration did not pass validation:',
      'save.reload': 'Reload',
      'path.invalid': 'A path must start with /.',
      'general.pathHint': 'Saving restarts the plugin; runs in progress recover through the normal recovery path.',
    }

    const css = `
      .wsa-main { box-sizing: border-box; flex: 1 1 auto; min-height: 0; overflow: auto; scrollbar-gutter: stable; }
      .wsa-main .wsa-page { box-sizing: border-box; margin: 0 auto; padding: 28px clamp(24px, 4vw, 48px) 48px; }
      .wsa-page { display: flex; flex-direction: column; gap: 20px; max-width: 780px; color: var(--dsw-alias-label-primary); }
      .wsa-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
      .wsa-toolbar { display: flex; align-items: center; gap: 8px; flex: none; }
      .wsa-tabs { display: flex; gap: 20px; padding: 0; margin: 0; border-bottom: 0.5px solid var(--dsw-alias-border-l3); }
      .wsa-tab { appearance: none; border: none; background: none; padding: 6px 0 8px; margin-bottom: -0.5px; cursor: pointer;
        font: inherit; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-secondary); border-bottom: 2px solid transparent; }
      .wsa-tab:hover { color: var(--dsw-alias-label-primary); }
      .wsa-tab[aria-selected='true'] { color: var(--dsw-alias-label-primary); font-weight: 500; border-bottom-color: var(--dsw-alias-brand-primary); }
      .wsa-tab:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
      .wsa-title { margin: 0; font-size: 16px; line-height: 24px; font-weight: 500; }
      .wsa-intro { margin: 4px 0 0; font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-tertiary); }
      .wsa-section { display: flex; flex-direction: column; gap: 12px; }
      .wsa-heading { margin: 0; font-size: 13px; line-height: 20px; font-weight: 500; color: var(--dsw-alias-label-secondary); }
      .wsa-hint { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
      .wsa-card { border: 0.5px solid var(--dsw-alias-border-l3); background: var(--dsw-alias-settings-card-fill); border-radius: var(--dsw-radius-xl); padding: 14px 16px; display: flex; flex-direction: column; gap: 12px; }
      .wsa-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 16px; }
      .wsa-field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
      .wsa-field-wide { grid-column: 1 / -1; }
      .wsa-label { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
      .wsa-input, .wsa-select { box-sizing: border-box; width: 100%; min-width: 0; height: 34px; padding: 0 10px;
        border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-sm, 8px); outline: none; background: var(--dsw-alias-bg-layer-1);
        color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 20px; }
      .wsa-input:focus-visible, .wsa-select:focus-visible { box-shadow: 0 0 0 2px var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); }
      .wsa-input[aria-invalid='true'] { border-color: var(--dsw-alias-state-error-primary); }
      .wsa-check { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); }
      .wsa-check input { width: 15px; height: 15px; accent-color: var(--dsw-alias-brand-primary); }
      .wsa-rowhead { display: flex; align-items: center; gap: 8px; min-width: 0; }
      .wsa-rowname { margin: 0; flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; line-height: 22px; font-weight: 500; }
      .wsa-rowsub { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere; }
      .wsa-btn { display: inline-flex; align-items: center; justify-content: center; height: 30px; padding: 0 12px; border-radius: var(--dsw-radius-md, 10px);
        border: 0.5px solid var(--dsw-alias-border-l3); background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 20px; cursor: pointer; white-space: nowrap; }
      .wsa-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
      .wsa-btn:disabled { opacity: 0.5; cursor: not-allowed; }
      .wsa-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
      .wsa-btn-primary { border-color: transparent; background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-on-color); }
      .wsa-btn-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }
      .wsa-btn-danger { color: var(--dsw-alias-state-error-primary); }
      .wsa-btn-danger:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); }
      .wsa-savebar { position: sticky; bottom: 0; z-index: 2; display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
        padding: 12px 0; background: var(--dsw-alias-bg-base); border-top: 0.5px solid var(--dsw-alias-border-l2); }
      .wsa-savebar .wsa-hint { margin-right: auto; }
      .wsa-error { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error-primary); overflow-wrap: anywhere; }
      .wsa-notice { margin: 0; padding: 8px 12px; border-radius: var(--dsw-radius-md, 10px); font-size: 13px; line-height: 20px;
        background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent); overflow-wrap: anywhere; }
      .wsa-notice-error { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); color: var(--dsw-alias-state-error-primary); }
      .wsa-issues { margin: 0; padding-left: 20px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error-primary); }
      .wsa-stats { display: flex; flex-wrap: wrap; gap: 8px 20px; }
      .wsa-stat { display: flex; flex-direction: column; gap: 2px; min-width: 92px; }
      .wsa-stat-label { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
      .wsa-stat-value { font-size: 16px; line-height: 24px; font-weight: 500; font-variant-numeric: tabular-nums; }
      .wsa-dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; margin-right: 4px; }
      .wsa-dot-ok { background: var(--dsw-alias-state-success-primary); }
      .wsa-dot-missing { background: var(--dsw-alias-state-error-primary); }
      .wsa-cref { display: inline-flex; align-items: center; gap: 2px; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); }
      .wsa-fieldhead { display: flex; align-items: center; gap: 8px; }
      @media (max-width: 640px) { .wsa-grid { grid-template-columns: minmax(0, 1fr); } }
    `

    function makeId(prefix, ...parts) {
      return [prefix, ...parts].map(part => String(part).replace(/[^A-Za-z0-9_-]/g, '-')).join('-')
    }

    const listText = (value) => (Array.isArray(value) ? value.join(', ') : '')
    const parseList = (text) => String(text ?? '').split(',').map(item => item.trim()).filter(item => item !== '')

    // One option value carries both ids, like the DSH model selector, so a
    // provider or model id may contain anything but NUL.
    const MODEL_KEY_SEP = '\u0000'
    const modelKeyOf = (provider, model) => {
      const p = String(provider ?? '').trim()
      const m = String(model ?? '').trim()
      // A partial pair is kept as-is so a save still reports the Host's
      // "model requires both provider and model" instead of dropping it.
      return p === '' && m === '' ? '' : `${p}${MODEL_KEY_SEP}${m}`
    }
    const splitModelKey = (key) => {
      const at = String(key).indexOf(MODEL_KEY_SEP)
      return at === -1 ? ['', ''] : [key.slice(0, at), key.slice(at + 1)]
    }

    /** The catalog entry for one provider/model pair, or undefined when it is stale. */
    function findCatalogModel(catalog, provider, model) {
      for (const group of catalog?.groups ?? []) {
        if (group.id !== provider) continue
        const hit = (group.models ?? []).find(candidate => candidate.id === model)
        if (hit) return { group, model: hit }
      }
      return undefined
    }

    // Same provider order as DSH's own model selector: the two DeepSeek routes
    // first, the rest in catalog order.
    const PROVIDER_ORDER = ['deepseek-account', 'deepseek-official']
    function orderedGroups(catalog) {
      const rank = id => { const at = PROVIDER_ORDER.indexOf(id); return at === -1 ? PROVIDER_ORDER.length : at }
      return [...(catalog?.groups ?? [])].sort((a, b) => rank(a.id) - rank(b.id))
    }

    /** One workspace row in the form; every field is a string/bool so input changes are simple. */
    function fromConfig(config) {
      const rows = Array.isArray(config?.workspaces) ? config.workspaces : []
      return {
        webhookPath: config?.webhookPath ?? '/superagent/github',
        giteaWebhookPath: config?.giteaWebhookPath ?? '/superagent/gitea',
        gitlabWebhookPath: config?.gitlabWebhookPath ?? '/superagent/gitlab',
        workspaces: rows.map(row => fromWorkspace(row)),
      }
    }

    function fromWorkspace(row) {
      const bot = row.bot && typeof row.bot === 'object' && row.bot.botId ? row.bot : null
      return {
        workspacePath: row.workspacePath ?? '',
        forge: row.forge ?? 'github',
        host: row.host ?? '',
        apiUrl: row.apiUrl ?? '',
        repository: row.repository ?? '',
        tokenRef: row.tokenRef ?? '',
        webhookSecretRef: row.webhookSecretRef ?? '',
        webhookSigningTokenRef: row.webhookSigningTokenRef ?? '',
        triggerLabels: listText(row.triggerLabels ?? []),
        allowedIdentities: listText(row.allowedIdentities ?? []),
        maxConcurrency: String(row.maxConcurrency ?? 2),
        retryLimit: String(row.retryLimit ?? 3),
        agentPreset: row.agentPreset ?? 'standard',
        baseBranch: row.baseBranch ?? 'main',
        worktreeDir: row.worktreeDir ?? '.worktrees',
        workerTimeoutMs: String(row.workerTimeoutMs ?? 1800000),
        reviewExternalPr: row.reviewExternalPr !== false,
        reclaimWorktrees: row.reclaimWorktrees !== false,
        modelKey: modelKeyOf(row.model?.provider, row.model?.model),
        modelEffort: typeof row.model?.reasoningEffort === 'string' ? row.model.reasoningEffort : '',
        bot: bot !== null,
        botId: bot?.botId ?? '',
        botPlatform: bot?.platform ?? 'dingtalk',
        clientIdRef: bot?.clientIdRef ?? '',
        clientSecretRef: bot?.clientSecretRef ?? '',
        botAllowedUsers: listText(bot?.allowedUsers ?? []),
        botAllowedGroups: listText(bot?.allowedGroups ?? []),
        botEnabled: bot?.enabled !== false,
      }
    }

    function toConfig(form) {
      const out = {
        webhookPath: form.webhookPath.trim(),
        giteaWebhookPath: form.giteaWebhookPath.trim(),
        gitlabWebhookPath: form.gitlabWebhookPath.trim(),
        workspaces: form.workspaces.map(row => {
          const next = {
            workspacePath: row.workspacePath.trim(),
            forge: row.forge,
            host: row.host.trim(),
            apiUrl: row.apiUrl.trim(),
            repository: row.repository.trim(),
            tokenRef: row.tokenRef.trim(),
            webhookSecretRef: row.webhookSecretRef.trim(),
            webhookSigningTokenRef: row.webhookSigningTokenRef.trim(),
            triggerLabels: parseList(row.triggerLabels),
            allowedIdentities: parseList(row.allowedIdentities),
            maxConcurrency: row.maxConcurrency.trim() === '' ? undefined : row.maxConcurrency.trim(),
            retryLimit: row.retryLimit.trim() === '' ? undefined : row.retryLimit.trim(),
            agentPreset: row.agentPreset.trim(),
            baseBranch: row.baseBranch.trim(),
            worktreeDir: row.worktreeDir.trim(),
            workerTimeoutMs: row.workerTimeoutMs.trim() === '' ? undefined : row.workerTimeoutMs.trim(),
            reviewExternalPr: row.reviewExternalPr,
            reclaimWorktrees: row.reclaimWorktrees,
          }
          if (row.modelKey !== '') {
            const [provider, model] = splitModelKey(row.modelKey)
            // The effort field is always sent: an empty value means the
            // model's default, which must clear a previously saved effort.
            next.model = { provider, model, reasoningEffort: row.modelEffort.trim() }
          }
          if (row.bot) {
            next.bot = {
              botId: row.botId.trim(),
              platform: row.botPlatform,
              clientIdRef: row.clientIdRef.trim(),
              clientSecretRef: row.clientSecretRef.trim(),
              allowedUsers: parseList(row.botAllowedUsers),
              allowedGroups: parseList(row.botAllowedGroups),
              enabled: row.botEnabled,
            }
          }
          return next
        }),
      }
      return out
    }

    function messageOf(error) {
      if (error && typeof error === 'object' && typeof error.message === 'string') return error.message
      return String(error)
    }

    function Field({ id, label, hint, children, wide, error, credential }) {
      return h('div', { className: wide ? 'wsa-field wsa-field-wide' : 'wsa-field' },
        h('div', { className: 'wsa-fieldhead' },
          h('label', { className: 'wsa-label', htmlFor: id }, label),
          credential === undefined ? null : credential,
        ),
        children,
        hint ? h('p', { className: 'wsa-hint' }, hint) : null,
        error ? h('p', { className: 'wsa-error', role: 'alert' }, error) : null,
      )
    }

    function textInput(id, value, onChange, { invalid, placeholder, type } = {}) {
      return h('input', {
        id,
        className: 'wsa-input',
        type: type ?? 'text',
        value,
        placeholder,
        'aria-invalid': invalid ? 'true' : undefined,
        onChange: (event) => onChange(event.currentTarget.value),
      })
    }

    function selectInput(id, value, options, onChange) {
      const option = item => h('option', { key: item.value, value: item.value }, item.label)
      return h('select', {
        id,
        className: 'wsa-select',
        value,
        onChange: (event) => onChange(event.currentTarget.value),
      }, options.map(item => (Array.isArray(item.options)
        ? h('optgroup', { key: item.key ?? item.label, label: item.label }, item.options.map(option))
        : option(item))))
    }

    function checkboxInput(id, checked, onChange, label) {
      return h('label', { className: 'wsa-check', htmlFor: id },
        h('input', { id, type: 'checkbox', checked, onChange: (event) => onChange(event.currentTarget.checked) }),
        h('span', null, label),
      )
    }

    function CredentialBadge({ info, t }) {
      if (!info) return null
      const ok = info.configured === true
      return h('span', { className: 'wsa-cref', title: info.source ? t('credential.source', { source: info.source }) : undefined },
        h('span', { className: `wsa-dot ${ok ? 'wsa-dot-ok' : 'wsa-dot-missing'}` }),
        ok ? t('credential.configured') : t('credential.missing'))
    }

    function makePage(ctx) {
      // Catalog text (badges) is LocalizedText; literal strings pass through.
      const resolveText = text => (text == null ? '' : ctx.locale.resolveText(text))
      const call = async (endpoint, payload) => {
        const result = await ctx.connection.rpc.call(CHANNEL, endpoint, payload ?? {})
        if (!result.ok) throw result.error
        return result.value
      }

      return function WorkspaceSuperagentPage(props) {
        const t = props.t
        const uid = useId()
        const [phase, setPhase] = useState('loading')
        const [loadError, setLoadError] = useState(null)
        const [state, setState] = useState(null)
        const [form, setForm] = useState(null)
        const [initial, setInitial] = useState(null)
        const [saving, setSaving] = useState(false)
        const [saveError, setSaveError] = useState(null)
        const [saved, setSaved] = useState(false)
        const [tab, setTab] = useState('overview')
        const [catalogPhase, setCatalogPhase] = useState('loading')
        const [catalog, setCatalog] = useState(null)
        const [catalogError, setCatalogError] = useState(null)
        const alive = useRef(true)
        useEffect(() => () => { alive.current = false }, [])

        const loadCatalog = useCallback(async () => {
          setCatalogPhase('loading')
          setCatalogError(null)
          try {
            const result = await ctx.remote.models.catalog()
            if (!result.ok) throw result.error
            if (!alive.current) return
            setCatalog(result.value ?? { groups: [] })
            setCatalogPhase('ready')
          } catch (error) {
            if (!alive.current) return
            setCatalogError(messageOf(error))
            setCatalogPhase('failed')
          }
        }, [])

        const load = useCallback(async (attempts = 1) => {
          setLoadError(null)
          for (let i = 0; i < attempts; i += 1) {
            try {
              const value = await call('describe')
              if (!alive.current) return
              const next = fromConfig(value.config)
              setState(value)
              setForm(next)
              setInitial(next)
              setPhase('ready')
              return
            } catch (error) {
              if (i === attempts - 1) {
                if (!alive.current) return
                setLoadError(messageOf(error))
                setPhase('failed')
              } else {
                await new Promise(resolve => setTimeout(resolve, 500))
              }
            }
          }
        }, [])

        useEffect(() => { void load(); void loadCatalog() }, [load, loadCatalog])

        const dirty = useMemo(() => form !== null && initial !== null && JSON.stringify(form) !== JSON.stringify(initial), [form, initial])

        const updateGlobal = (field, value) => setForm(current => ({ ...current, [field]: value }))
        const updateRow = (index, field, value) => setForm(current => ({
          ...current,
          workspaces: current.workspaces.map((row, i) => (i === index ? { ...row, [field]: value } : row)),
        }))
        const patchRow = (index, patch) => setForm(current => ({
          ...current,
          workspaces: current.workspaces.map((row, i) => (i === index ? { ...row, ...patch } : row)),
        }))
        const addRow = () => setForm(current => ({
          ...current,
          workspaces: [...current.workspaces, fromWorkspace({})],
        }))
        const removeRow = (index) => setForm(current => ({
          ...current,
          workspaces: current.workspaces.filter((_, i) => i !== index),
        }))

        const discard = () => { setForm(initial); setSaveError(null); setSaved(false) }

        const save = async () => {
          if (saving || !dirty) return
          setSaving(true)
          setSaveError(null)
          setSaved(false)
          const sent = state.revision
          try {
            await call('save', { revision: sent, config: toConfig(form) })
          } catch (error) {
            // A business refusal (validation, conflict, read-only) is final.
            // Without a code the transport failed: saving restarts the plugin,
            // so the response can be lost while the old instance unloads.
            // Confirm against the new instance's revision before reporting it.
            if (error && typeof error === 'object' && typeof error.code === 'string') {
              if (!alive.current) return
              setSaveError(error)
              setSaving(false)
              return
            }
            let confirmed = false
            for (let i = 0; i < 8 && !confirmed; i += 1) {
              try {
                const value = await call('describe')
                if (value && value.revision !== sent) confirmed = true
                else await new Promise(resolve => setTimeout(resolve, 500))
              } catch {
                await new Promise(resolve => setTimeout(resolve, 500))
              }
            }
            if (!confirmed) {
              if (!alive.current) return
              setSaveError(error)
              setSaving(false)
              return
            }
          }
          if (!alive.current) return
          setSaved(true)
          setSaving(false)
          // The plugin restarts after a config edit; re-read its state with retries.
          await load(8)
        }

        if (phase === 'loading') {
          return h('div', { className: 'wsa-page' }, h('p', { className: 'wsa-hint' }, t('loading')))
        }
        if (phase === 'failed') {
          return h('div', { className: 'wsa-page' },
            h('p', { className: 'wsa-notice wsa-notice-error', role: 'alert' }, t('loadFailed', { message: loadError ?? '' })),
            h('button', { type: 'button', className: 'wsa-btn', onClick: () => { setPhase('loading'); void load() } }, t('retry')),
          )
        }
        if (form === null || state === null) return null

        const prefix = makeId(uid)
        const writable = state.writable === true
        const status = state.status ?? { ready: false }
        const presetItems = Array.isArray(state.options?.presets) ? state.options.presets : []
        const presetOptions = [...new Set(['standard', ...presetItems.map(item => item.id).filter(Boolean), ...form.workspaces.map(row => row.agentPreset).filter(Boolean)])]
        const credentials = state.credentials ?? {}
        const catalogGroups = orderedGroups(catalog)
        const catalogFailures = Array.isArray(catalog?.failures) ? catalog.failures : []
        const failedProviders = new Set(catalogFailures.map(failure => failure.id))
        const providerName = group => (group.id === 'deepseek-account' ? t('field.modelProviderAccount') : group.name)
        const providerNameOfId = id => (id === 'deepseek-account' ? t('field.modelProviderAccount')
          : catalogGroups.find(group => group.id === id)?.name ?? id)
        const issues = saveError?.details?.issues ?? []
        const issueMessages = issues.map(issue => issue.message).filter(Boolean)

        const credentialBadge = (ref) => {
          const trimmed = String(ref ?? '').trim()
          if (trimmed === '') return undefined
          return h(CredentialBadge, { info: credentials[trimmed], t })
        }

        const statusSection = (          h('section', { className: 'wsa-section' },
            h('h3', { className: 'wsa-heading' }, t('status.title')),
            h('div', { className: 'wsa-card' },
              h('p', { className: 'wsa-hint' }, status.ready ? t('status.ready') : t('status.notReady')),
              status.ready ? h('div', { className: 'wsa-stats' },
                h('div', { className: 'wsa-stat' },
                  h('span', { className: 'wsa-stat-label' }, t('status.bindings')),
                  h('span', { className: 'wsa-stat-value' }, String((status.bindings ?? []).filter(binding => binding.enabled !== false).length)),
                ),
                h('div', { className: 'wsa-stat' },
                  h('span', { className: 'wsa-stat-label' }, t('status.activeRuns')),
                  h('span', { className: 'wsa-stat-value' }, String(status.activeRuns ?? 0)),
                ),
                h('div', { className: 'wsa-stat' },
                  h('span', { className: 'wsa-stat-label' }, t('status.queuedRuns')),
                  h('span', { className: 'wsa-stat-value' }, String(status.queuedRuns ?? 0)),
                ),
              ) : null,
              status.ready && Array.isArray(status.bindings) && status.bindings.length > 0
                ? h('div', { className: 'wsa-section' }, status.bindings.filter(binding => binding.enabled !== false).map(binding => h('div', { key: binding.workspaceId, className: 'wsa-rowsub' },
                  `${binding.repository} · ${binding.workspacePath} · ${binding.mainSessionId ? t('session', { id: binding.mainSessionId }) : t('status.none')}`)))
                : null,
              status.ready && Array.isArray(status.bots) && status.bots.length > 0
                ? h('div', { className: 'wsa-section' },
                  h('h4', { className: 'wsa-heading' }, t('status.bots')),
                  status.bots.map(bot => h('div', { key: bot.botId, className: 'wsa-rowsub' },
                    `${bot.botId} · ${bot.status && bot.status !== 'stopped' ? bot.status : t('status.botStopped')}`)))
                : null,
            ),
          ))
        const webhooksSection = (          h('section', { className: 'wsa-section' },
            h('h3', { className: 'wsa-heading' }, t('webhooks.title')),
            h('p', { className: 'wsa-hint' }, t('webhooks.hint')),
            h('div', { className: 'wsa-card' }, h('div', { className: 'wsa-grid' },
              ['webhookPath', 'giteaWebhookPath', 'gitlabWebhookPath'].map(key => {
                const id = makeId(prefix, key)
                const value = form[key]
                const invalid = value.trim() === '' || !value.trim().startsWith('/') || value.trim() === '/'
                return h(Field, { key, id, label: t(key), error: invalid ? t('path.invalid') : undefined },
                  textInput(id, value, v => updateGlobal(key, v), { invalid }),
                )
              }),
            )),
          ))
        const workspacesSection = (          h('section', { className: 'wsa-section' },
            h('h3', { className: 'wsa-heading' }, t('workspaces.title')),
            h('p', { className: 'wsa-hint' }, t('general.pathHint')),
            catalogPhase === 'loading' ? h('p', { className: 'wsa-hint' }, t('field.modelCatalogLoading')) : null,
            catalogPhase === 'failed' ? h('p', { className: 'wsa-error', role: 'alert' }, t('field.modelCatalogFailed', { message: catalogError ?? '' })) : null,
            catalogPhase === 'ready' && catalogGroups.length === 0 && catalogFailures.length === 0
              ? h('p', { className: 'wsa-hint' }, t('field.modelCatalogEmpty')) : null,
            ...catalogFailures.map(failure => h('p', { key: failure.id, className: 'wsa-error', role: 'status' },
              t('field.modelGroupFailed', { name: providerNameOfId(failure.id), message: failure.message ?? '' }))),
            form.workspaces.length === 0 ? h('p', { className: 'wsa-hint' }, t('workspaces.empty')) : null,
            form.workspaces.map((row, index) => {
              const rowPrefix = makeId(prefix, 'w', index)
              const field = (name, label, opts = {}) => {
                const id = makeId(rowPrefix, name)
                const value = row[name]
                const hint = opts.hint
                const error = opts.error
                const credential = opts.credentialKey ? credentialBadge(row[opts.credentialKey]) : undefined
                if (opts.kind === 'select') {
                  return h(Field, { key: name, id, label, hint, error, wide: opts.wide, credential },
                    selectInput(id, value, opts.options, v => updateRow(index, name, v)))
                }
                return h(Field, { key: name, id, label, hint, error, wide: opts.wide, credential },
                  textInput(id, value, v => updateRow(index, name, v), { placeholder: opts.placeholder }))
              }
              const presetChoices = presetOptions.includes(row.agentPreset) ? presetOptions : [...presetOptions, row.agentPreset]

              const [modelProvider, modelName] = splitModelKey(row.modelKey)
              const catalogReady = catalogPhase === 'ready'
              const hit = catalogReady && row.modelKey !== '' ? findCatalogModel(catalog, modelProvider, modelName) : undefined
              // A provider whose group lookup failed is absent from groups, so
              // its saved model is unknown rather than stale.
              const stale = catalogReady && row.modelKey !== '' && hit === undefined && !failedProviders.has(modelProvider)
              const efforts = hit?.model?.reasoning?.efforts ?? []
              const modelId = makeId(rowPrefix, 'model')
              const effortId = makeId(rowPrefix, 'modelEffort')
              const modelOptions = [{ value: '', label: t('field.modelFollow') }]
              const savedLabel = `${providerNameOfId(modelProvider)} · ${modelName}`
              if (stale) {
                modelOptions.push({ value: row.modelKey, label: t('field.modelStale', { model: savedLabel }) })
              } else if (row.modelKey !== '' && (stale || hit === undefined)) {
                // The catalog is still loading, failed, or lacks this provider:
                // show the saved value as-is so the dropdown never clears it.
                modelOptions.push({ value: row.modelKey, label: savedLabel })
              }
              for (const group of catalogGroups) {
                modelOptions.push({
                  key: group.id,
                  label: providerName(group),
                  options: (group.models ?? []).map(model => ({
                    value: modelKeyOf(group.id, model.id),
                    label: model.name + (model.badge === undefined ? '' : ` · ${resolveText(model.badge.text)}`),
                  })),
                })
              }
              const effortOptions = [{ value: '', label: t('field.modelEffortDefault') }, ...efforts.map(effort => ({ value: effort.id, label: effort.name }))]
              if (row.modelEffort !== '' && !efforts.some(effort => effort.id === row.modelEffort)) {
                effortOptions.push({ value: row.modelEffort, label: row.modelEffort })
              }
              const modelHint = stale ? t('field.modelStaleHint') : t('field.modelHint')
              const modelFields = h('div', { className: 'wsa-grid' },
                h(Field, { id: modelId, label: t('field.model'), hint: modelHint },
                  selectInput(modelId, row.modelKey, modelOptions, (value) => {
                    if (value === '') {
                      patchRow(index, { modelKey: '', modelEffort: '' })
                      return
                    }
                    const [provider, model] = splitModelKey(value)
                    const chosen = findCatalogModel(catalog, provider, model)
                    patchRow(index, { modelKey: value, modelEffort: chosen?.model?.reasoning?.defaultEffort ?? '' })
                  }),
                ),
                efforts.length === 0 ? null : h(Field, { id: effortId, label: t('field.modelEffort') },
                  selectInput(effortId, row.modelEffort, effortOptions, value => updateRow(index, 'modelEffort', value)),
                ),
              )
              return h('div', { key: index, className: 'wsa-card' },
                h('div', { className: 'wsa-rowhead' },
                  h('h4', { className: 'wsa-rowname' }, row.repository || row.workspacePath ? `${row.repository || t('workspace.unnamed')} — ${row.workspacePath || t('workspace.unnamed')}` : t('workspace.name', { n: index + 1 })),
                  h('button', { type: 'button', className: 'wsa-btn wsa-btn-danger', disabled: !writable, onClick: () => removeRow(index) }, t('workspaces.remove')),
                ),
                h('div', { className: 'wsa-grid' },
                  field('workspacePath', t('field.workspacePath'), { wide: true, hint: t('field.workspacePathHint'), placeholder: '/home/mioto/workspace/project' }),
                  field('repository', t('field.repository'), { hint: t('field.repositoryHint'), placeholder: 'owner/name' }),
                  field('forge', t('field.forge'), { kind: 'select', options: FORGES.map(forge => ({ value: forge, label: forge })) }),
                  field('host', t('field.host'), { hint: t('field.hostHint'), placeholder: 'git.example.com' }),
                  field('apiUrl', t('field.apiUrl'), { hint: t('field.apiUrlHint') }),
                  field('tokenRef', t('field.tokenRef'), { hint: t('field.tokenRefHint'), credentialKey: 'tokenRef' }),
                  field('webhookSecretRef', t('field.webhookSecretRef'), { hint: t('field.webhookSecretRefHint'), credentialKey: 'webhookSecretRef' }),
                  field('webhookSigningTokenRef', t('field.webhookSigningTokenRef'), { hint: t('field.webhookSigningTokenRefHint'), credentialKey: 'webhookSigningTokenRef' }),
                  field('triggerLabels', t('field.triggerLabels'), { hint: t('field.triggerLabelsHint') }),
                  field('allowedIdentities', t('field.allowedIdentities'), { hint: t('field.allowedIdentitiesHint') }),
                  field('maxConcurrency', t('field.maxConcurrency'), {}),
                  field('retryLimit', t('field.retryLimit'), {}),
                  field('agentPreset', t('field.agentPreset'), { kind: 'select', options: presetChoices.map(id => ({ value: id, label: id })) }),
                  field('baseBranch', t('field.baseBranch'), {}),
                  field('worktreeDir', t('field.worktreeDir'), {}),
                  field('workerTimeoutMs', t('field.workerTimeoutMs'), {}),
                ),
                h('div', { className: 'wsa-grid' },
                  h('div', { className: 'wsa-field' }, checkboxInput(makeId(rowPrefix, 'reviewExternalPr'), row.reviewExternalPr, v => updateRow(index, 'reviewExternalPr', v), t('field.reviewExternalPr'))),
                  h('div', { className: 'wsa-field' }, checkboxInput(makeId(rowPrefix, 'reclaimWorktrees'), row.reclaimWorktrees, v => updateRow(index, 'reclaimWorktrees', v), t('field.reclaimWorktrees'))),
                ),
                modelFields,
                h('div', { className: 'wsa-section' },
                  checkboxInput(makeId(rowPrefix, 'bot'), row.bot, v => updateRow(index, 'bot', v), t('bot.enable')),
                  h('p', { className: 'wsa-hint' }, t('bot.hint')),
                  row.bot ? h('div', { className: 'wsa-grid' },
                    field('botId', t('field.botId'), { placeholder: 'my-dingtalk-bot' }),
                    field('botPlatform', t('field.botPlatform'), { kind: 'select', options: PLATFORMS.map(p => ({ value: p, label: p })) }),
                    field('clientIdRef', t('field.clientIdRef'), { credentialKey: 'clientIdRef' }),
                    field('clientSecretRef', t('field.clientSecretRef'), { credentialKey: 'clientSecretRef' }),
                    field('botAllowedUsers', t('field.allowedUsers'), { hint: t('field.allowedUsersHint') }),
                    field('botAllowedGroups', t('field.allowedGroups'), { hint: t('field.allowedGroupsHint') }),
                    h('div', { className: 'wsa-field wsa-field-wide' }, checkboxInput(makeId(rowPrefix, 'botEnabled'), row.botEnabled, v => updateRow(index, 'botEnabled', v), t('field.botEnabled'))),
                  ) : null,
                ),
              )
            }),
            h('div', null,
              h('button', { type: 'button', className: 'wsa-btn', onClick: addRow, disabled: !writable }, t('workspaces.add')),
            ),
          ))

        const tabBar = props.tabs === true
          ? h('div', { className: 'wsa-tabs', role: 'tablist', 'aria-label': t('title') },
            ['overview', 'config'].map(key => h('button', {
              key,
              type: 'button',
              role: 'tab',
              className: 'wsa-tab',
              'aria-selected': tab === key ? 'true' : 'false',
              'data-tab': key,
              onClick: () => setTab(key),
            }, t(key === 'overview' ? 'tab.overview' : 'tab.config'))))
          : null

        const page = h('div', { className: 'wsa-page' },
          h('header', { className: 'wsa-header' },
            h('div', null,
              h('h2', { className: 'wsa-title' }, t('title')),
              h('p', { className: 'wsa-intro' }, t('intro')),
            ),
            h('div', { className: 'wsa-toolbar' },
              h('button', { type: 'button', className: 'wsa-btn', disabled: saving, onClick: () => { void load(); void loadCatalog() } }, t('refresh')),
            ),
          ),
          !writable ? h('p', { className: 'wsa-notice', role: 'status' }, t('readOnly')) : null,
          saved ? h('p', { className: 'wsa-notice', role: 'status' }, t('save.saved')) : null,
          saveError ? h('div', { className: 'wsa-notice wsa-notice-error', role: 'alert' },
            h('p', { style: { margin: 0 } }, saveError.code === 'superagent/invalid-config' ? t('save.invalid') : t('save.failed', { message: messageOf(saveError) })),
            issueMessages.length > 0 ? h('ul', { className: 'wsa-issues' }, issueMessages.map((message, i) => h('li', { key: i }, message))) : null,
            saveError.code === 'superagent/config-conflict'
              ? h('button', { type: 'button', className: 'wsa-btn', style: { marginTop: 8 }, onClick: () => { setPhase('loading'); void load() } }, t('save.reload'))
              : null,
          ) : null,
          tabBar,
          props.tabs === true && tab === 'overview' ? statusSection : null,
          props.tabs === true && tab === 'config' ? h(React.Fragment, null, webhooksSection, workspacesSection) : null,
          props.tabs === true ? null : h(React.Fragment, null, statusSection, webhooksSection, workspacesSection),
          h('div', { className: 'wsa-savebar' },
            h('p', { className: 'wsa-hint', role: 'status' }, dirty ? t('save.dirty') : t('save.clean')),
            h('button', { type: 'button', className: 'wsa-btn', disabled: !dirty || saving, onClick: discard }, t('save.discard')),
            h('button', { type: 'button', className: 'wsa-btn wsa-btn-primary', disabled: !writable || !dirty || saving, onClick: () => { void save() } },
              saving ? t('save.saving') : t('save.save')),
          ),
        )

        return page
      }
    }

    /** Sidebar row and settings-nav icon: a shield with a check mark. */
    function NavIcon(props = {}) {
      const size = typeof props.size === 'number' ? props.size : 16
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        'aria-hidden': 'true', style: { display: 'block' },
      },
      h('path', { d: 'M8 1.6 2.8 4v4.4c0 2.6 2 4.4 5.2 6 3.2-1.6 5.2-3.4 5.2-6V4L8 1.6Z', stroke: 'currentColor', strokeWidth: 1.2, strokeLinejoin: 'round' }),
      h('path', { d: 'M5.4 8.1 7.2 9.8l3.4-3.7', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'workspace-superagent: dictionaries')
      const t = ctx.locale.bind(NS)
      ctx.effect(() => {
        const style = document.createElement('style')
        style.dataset.plugin = 'workspace-superagent'
        style.textContent = css
        document.head.appendChild(style)
        return () => { style.remove() }
      }, 'workspace-superagent: styles')
      const Page = makePage(ctx)
      // Global panel: one page shared with Settings. The sidebar row selects
      // the main panel by the same id; no Session is bound to a workspace
      // configuration page.
      const MainPage = function WorkspaceSuperagentMainPage(props) {
        return h('div', { className: 'wsa-main' }, h(Page, { ...props, tabs: true }))
      }
      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
        locale: NS,
      }, MainPage))
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 15,
        locale: NS,
        label: () => t('nav'),
      }, NavIcon))
      // Settings navigation and Plugins page: the same page.
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: PANEL_ID,
        order: 30,
        label: () => t('nav'),
        locale: NS,
      }, Page))
      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon',
        id: PANEL_ID,
        locale: NS,
      }, NavIcon))
    }

    return {
      name: 'workspace-superagent',
      inject: ['slots', 'locale', 'connection', 'remote', 'remote.models'],
      apply,
    }
  },
})
