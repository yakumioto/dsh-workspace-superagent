/**
 * Browser half of the workspace superagent plugin: the operator configuration
 * page. It edits the plugin's own Config (workspace rows, poll interval) as one
 * complete draft and saves it through the Host's authenticated RPC channel;
 * the Host writes the profile through the Config editor and restarts the
 * plugin. Read-only state comes from the same channel: registered bindings,
 * run counts and whether each credential reference resolves.
 *
 * @module @yakumioto/dsh-workspace-superagent/client
 */
window.__ModuleLoader__.load({
  id: '@yakumioto/dsh-workspace-superagent',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const {
      Button, StateDot, Switch, Tag, IconChevronDownOutlineRegular, IconChevronRightOutlineRegular,
      IconFolderCloseRegular, IconPlusOutlineRegular, IconRefreshOutlineRegular, IconCheckCircleOutlineRegular,
    } = require('@deepseek-ai/dsh-client-ui-primitives')
    const { useCallback, useEffect, useId, useMemo, useRef, useState } = React

    const NS = 'workspace-superagent'
    const PANEL_ID = 'workspace-superagent'
    const CHANNEL = '/workspace-superagent-admin'
    const FORGES = ['github', 'gitlab', 'gitea', 'gitee']
    const PLATFORMS = ['dingtalk', 'ilink']

    const zh = {
      'inbox.title': '待跟进',
      'inbox.heading': '待办事项',
      'inbox.filter': '筛选待办事项',
      'inbox.all': '全部类型',
      'inbox.approve': '待审批',
      'inbox.external': '等待反馈',
      'inbox.empty': '暂无待办事项',
      'inbox.filtered': '此分类暂无待办',
      'panel.projects': '工作区状态',
      'panel.bot': 'IM 机器人',
      'panel.configure': '配置 {name}',
      'panel.network': '网络与凭据',
      'panel.rules': '触发与审批',
      'panel.execution': '模型与执行',
      'panel.release': '清理与发布',
      'panel.refreshError': '刷新状态失败，请重试。',
      'nav': '工作区 SuperAgent',
      'title': '工作区 SuperAgent',
      'status.title': '运行状态',
      'status.ready': '服务已就绪',
      'status.notReady': '服务尚未就绪',
      'status.bindings': '已绑定工作区',
      'status.activeRuns': '运行中',
      'status.queuedRuns': '排队中',
      'status.noBot': '未绑定 IM 机器人',
      'status.botStopped': '已停用',
      'status.botStarting': '启动中',
      'status.botRunning': '运行中',
      'status.botFailed': '异常',
      'status.platform.dingtalk': '钉钉',
      'status.platform.ilink': '微信 iLink',
      'status.workspaceRuns': '运行中 {active} · 排队 {queued}',
      'status.needsHuman': '需人工核对',
      'status.requeue': '重新排队',
      'status.requeueNeedsHuman': '该 Ticket 需要人工核对平台上的副作用。确认已核对并重新排队？',
      'status.requeueFailed': '重新排队失败：{message}',
      'status.approve': '批准开发',
      'status.reject': '拒绝',
      'status.approvalFailed': '审批操作失败：{message}',
      'status.approvalNoTriage': '尚无分诊结论',
      'status.approvalIssue': '查看 Issue',
      'status.rejectConfirm': '拒绝这个 Issue 的开发？之后新的评论或重新打开只会再做一次只读分诊。',
      'epic.title': 'Epic 计划',
      'epic.issue': 'Epic Issue',
      'epic.pr': 'Epic PR',
      'epic.sub.heading': '子任务',
      'epic.sub.none': '无依赖',
      'epic.sub.deps': '依赖',
      'epic.sub.attempts': '尝试次数',
      'epic.state.planning': '规划中',
      'epic.state.running': '开发中',
      'epic.state.pr_open': '待合并',
      'epic.state.done': '已完成',
      'epic.state.needs_human': '需人工核对',
      'epic.state.cancelled': '已取消',
      'epic.state.pending': '等待开始',
      'epic.state.awaiting_review': '待评审',
      'epic.state.rework': '返工中',
      'epic.state.merged': '已合并',
      'epic.state.abandoned': '已放弃',
      'epic.state.blocked': '受阻',
      'refresh': '刷新',
      'tab.overview': '总览',
      'tab.workspaces': '工作区',
      'tab.settings': '设置',
      'update.title': '插件更新',
      'update.hint': '从安装来源检查更新，升级后会重新加载插件。',
      'update.current': '当前提交',
      'update.latest': '最新提交',
      'update.currentVersion': '当前版本',
      'update.latestVersion': '最新版本',
      'update.available': '发现新版本。',
      'update.newVersion': '新版本',
      'update.notes': '更新内容',
      'update.commitSummary': '提交摘要',
      'update.upToDate': '已是最新版本。',
      'update.unknown': '尚未检查更新。',
      'update.currentUnknown': '无法确定当前安装的提交（lockfile 中没有记录）。',
      'update.currentVersionUnknown': '无法确定当前安装的版本（lockfile 与已安装包中都没有记录）。',
      'update.unsupported': '该安装既不是 Git 来源也不是 npm 版本（例如本地链接），无法在此升级。',
      'update.check': '检查更新',
      'update.checking': '正在检查…',
      'update.apply': '立即升级',
      'update.applying': '正在升级并重新加载…',
      'update.applied': '已升级，插件正在重新加载，页面稍后刷新。',
      'update.restartRequired': '已升级，需要重启 DSH 才能加载新版本。',
      'update.failed': '升级失败：{message}',
      'update.checkFailed': '检查更新失败：{message}',
      'update.checkFailedHint': '可稍后重试，或在终端用 dsh plugin --profile <profile> add @yakumioto/dsh-workspace-superagent@latest --save-exact 手工升级。',
      'update.checkFailedHintGit': '可稍后重试，或在终端用 dsh plugin --profile <profile> update @yakumioto/dsh-workspace-superagent 手工升级。',
      'update.dirty': '请先保存或放弃未保存的修改，再升级插件。',
      'update.checkedAt': '上次检查：{time}',
      'update.pendingReload': '已安装 {version}，等待当前运行结束后重载。',
      'loading': '正在读取配置…',
      'loadFailed': '读取配置失败：{message}',
      'retry': '重试',
      'readOnly': '当前 profile 无法保存配置（没有配置编辑器或该插件被更高层固定）。',
      'poll.title': 'Git 事件轮询',
      'poll.hint': '定期向 Git 平台检查新事件。可写 30s、1m、1h，不带单位按毫秒；0 表示关闭轮询。',
      'poll.interval': '轮询间隔',
      'duration.invalid': '请输入时长，例如 30s、5m、1h、24h（不带单位按毫秒）。',
      'duration.tooSmall': '时长至少为 {min} 毫秒。',
      'autoArchive.title': '自动归档',
      'autoArchive.hint': '每小时检查一次，只归档本插件创建且已空闲超过 24 小时的会话。消息和日志会保留，可随时取消归档。',
      'autoArchive.enable': '自动归档空闲会话',
      'prompts.title': '提示词',
      'prompts.variables': '可用占位符',
      'prompts.hint': '按任务类型编辑提示词，保存后生效。清空可恢复内置默认值。',
      'prompts.worker': 'Worker 提示词',
      'prompts.workerHint': '工作 Run（Issue / 内部 PR）的指令部分。',
      'prompts.review': 'Review 提示词',
      'prompts.reviewHint': '外部 PR 审查 Run 的指令部分。',
      'prompts.triage': '分诊提示词',
      'prompts.triageHint': '外部 Issue 只读分诊 Run 的指令部分。分诊 Run 没有分支和开发 worktree，只读一份 base 分支快照；结论由插件从 report 生成一条 Issue 评论。',
      'prompts.task': '任务提示词',
      'prompts.taskHint': 'IM 发起的一次性任务 Run 的指令部分。任务 Run 在发起对话的工作区自己的分支 worktree 中工作，没有平台 Ticket；任务不受项目或 git 仓库限制，结果会把报告带回原 IM 对话。',
      'prompts.release': '发布提示词',
      'prompts.releaseHint': '发布版本 PR Run 的指令部分。Worker 按项目 AGENTS.md 的发布说明把版本声明改成已锁定的目标版本、在 PR 描述的发布说明块（`<!-- superagent:release-notes:start -->` 与 `<!-- superagent:release-notes:end -->` 之间）撰写本次发布的说明并运行发布校验；插件在 PR 合并后读取该说明块作为 Release notes，缺少或为空时退回按提交标题生成的说明。不得自行计算或更改目标版本，不得创建 tag 或 Release。',
      'prompts.im': 'IM 消息提示词',
      'prompts.imHint': 'IM 对话 Session 回答用户消息的指令部分；同一对话复用同一个 Session，历史由 DSH 原生 Session 机制保留，不再另行注入历史块。留空时的默认提示词已包含「不得修改代码或文件、提出开发需求时先用自己的话复述你理解的目标与要解决的问题并等待确认、用 superagent_create_issue 建单、用 superagent_update_issue 更新已有 Issue 并回复 Issue 链接」的约束；用户可发送 /new 开启全新对话。',
      'prompts.epic': 'Epic 提示词',
      'prompts.epicHint': 'Epic 会话每一轮的指令部分。Epic 复用同一个长期 Session，每轮只做一件事：用 superagent_epic_plan 拆分并记录计划、用 superagent_epic_review 与 superagent_epic_merge 评审并合入子 PR、用 superagent_epic_sub 决定返工或放弃，或确认 Epic 自己的 PR 后报告。子 PR 合入 Epic 分支由 Epic 会话执行，Epic 分支合入 base 分支始终由人完成。',
      'prompts.placeholder': '留空使用默认',
      'prompts.reset': '恢复默认',
      'prompts.expand': '展开提示词',
      'prompts.collapse': '折叠提示词',
      'workspaces.title': '工作区',
      'workspaces.empty': '还没有绑定任何工作区。点击“添加工作区”开始。',
      'workspaces.add': '添加工作区',
      'workspaces.remove': '移除',
      'workspaces.expand': '展开工作区',
      'workspaces.collapse': '折叠工作区',
      'workspace.name': '工作区 {n}',
      'workspace.unnamed': '未选择工作区',
      'field.workspacePath': 'DSH 工作区',
      'field.workspacePathHint': '从 DSH 已注册的工作区中选择。',
      'field.workspacePathPlaceholder': '选择工作区',
      'field.workspacePathMissing': '{path}（不在 DSH 工作区中）',
      'field.forge': 'Git 平台',
      'field.host': '主机',
      'field.hostHint': 'GitLab、Gitea 与 Gitee 必填，可写 git.example.com、http://host:8080/ 或带子路径的 https://x/gitlab；API 地址按平台自动推导（如 http://x/gitlab → http://x/gitlab/api/v4）。',
      'field.hostInvalid': '主机应是 host[:port][/路径] 形式，可带 http:// 或 https:// 开头。',
      'field.proxy': '工作区代理',
      'field.proxyHint': '可选；该工作区的 Git 平台 API 与 git/gh 子进程经此代理访问，例如 http://127.0.0.1:7890（HTTP 代理，HTTPS 目标也经它）或 socks5://127.0.0.1:1080。留空沿用环境变量或直连。',
      'field.proxyPlaceholder': 'http://127.0.0.1:7890 或 socks5://127.0.0.1:1080',
      'field.proxyNoProxy': '不走代理的地址',
      'field.proxyNoProxyHint': '逗号分隔的主机名或域名后缀，如 localhost,.internal.example。',
      'field.proxyNoProxyPlaceholder': 'localhost,.internal.example',
      'field.repository': '仓库',
      'field.repositoryHint': 'owner/name（GitLab 为 namespace/project）。',
      'field.tokenRef': '平台令牌',
      'field.tokenRefHint': '平台令牌（如 glpat-…、Gitee 私人令牌）或凭据引用名/环境变量名；GitHub 使用 gh 登录时可留空。',
      'field.triggerLabels': '触发标签',
      'field.triggerLabelsHint': '逗号分隔；留空表示不设标签门槛（创建 Issue 即触发）。命中任一标签且通过准入才启动 Run。',
      'field.allowedIdentities': '允许的身份',
      'field.allowedIdentitiesHint': '逗号分隔；留空表示不限。',
      'field.maxConcurrency': '并发上限',
      'field.retryLimit': '重试上限',
      'field.agentPreset': 'Agent 预设',
      'field.baseBranch': '基础分支',
      'field.worktreeDir': 'Worktree 目录',
      'field.sessionTimeoutMs': 'Session 超时',
      'field.sessionTimeoutMsHint': '所有 Session 通用的轮次超时，默认 24 小时（24h）。可写 1s、5m、1h、24h，不带单位按毫秒；最小 1 毫秒。',
      'field.reviewExternalPr': '只读审查外部 PR',
      'field.approveExternalIssues': '外部 Issue 需先分诊并审批',
      'field.approveExternalIssuesHint': '默认开启。创建者不是仓库 owner/maintainer 的外部 Issue 只先做一次只读分诊并等待在面板批准，批准后才启动 work Run；创建者为 owner/maintainer、来自 IM 授权用户或插件创建的 Issue 直接进入 work Run。关闭后外部 Issue 恢复直接开发。',
      'field.maxAwaitingApproval': '待审批数量上限',
      'field.maxAwaitingApprovalHint': '待审批 Issue 达到该数量后，新的外部 Issue 不再启动分诊 Run（分诊本身也消耗 LLM 调用）；批准或拒绝后恢复。0 表示不限制。默认 20。',
      'field.reclaimWorktrees': '自动回收 worktree',
      'field.release': '允许在 IM 中确认发布',
      'field.releaseHint': '用户在 IM 对话中确认提升版本后，插件按最新 Git tag 到最新基础分支提交的差异计算并锁定目标版本，由 Worker 按项目 AGENTS.md 创建发布版本 PR（release/vX.Y.Z）；人工合并且校验通过后由插件打 tag 并创建 Release。同一项目同时只允许一个进行中的发布任务。默认开启。',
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
      'bot.enable': '绑定 IM 机器人',
      'bot.hint': '一个机器人只服务一个工作区。',
      'field.botId': '机器人 ID',
      'field.botPlatform': '平台',
      'field.clientId': 'Client ID（AppKey）',
      'field.clientIdIlink': 'ilink_bot_id（微信 iLink 机器人 ID）',
      'field.clientSecret': 'Client Secret（AppSecret）',
      'field.clientSecretIlink': 'bot_token（微信 iLink 机器人令牌）',
      'field.platformHint.dingtalk': '钉钉企业内部应用机器人（Stream 模式，支持单聊与群聊）。',
      'field.platformHint.ilink': '微信 iLink 机器人（点“扫码绑定微信”得到 ilink_bot_id 与 bot_token；仅单聊、仅文本）。',
      'field.botEnabled': '启用该机器人',
      'ilink.qrStart': '扫码绑定微信',
      'ilink.qrHint': '用手机微信扫描二维码完成绑定，成功后会自动填入 ilink_bot_id 与 bot_token。',
      'ilink.qrScan': '请用微信扫描二维码',
      'ilink.qrScanned': '已扫码，请在手机上确认。',
      'ilink.qrOpen': '在手机上打开二维码链接',
      'ilink.qrCodePlaceholder': '手机微信显示的数字',
      'ilink.qrVerify': '提交验证码',
      'ilink.qrVerifyHint': '请输入手机微信上显示的数字以继续连接。',
      'ilink.qrCancel': '取消扫码',
      'ilink.qrConfirmed': '已绑定 {botId}，保存配置后生效。',
      'ilink.qrFailed': '扫码绑定失败：{message}',
      'ilink.qrStatus.expired': '二维码已过期，请重新扫码。',
      'ilink.qrStatus.verify_code_blocked': '验证码错误次数过多，请重新扫码。',
      'ilink.qrStatus.binded_redirect': '该微信已绑定到别的实例，无需重复扫码。',
      'ilink.qrStatus.failed': '扫码绑定未完成，请重新扫码。',
      'field.botRemove': '移除机器人',
      'auth.title': '授权',
      'auth.hint': '该工作区未授权的会话会收到一次性授权码；输入授权码即可授权该工作区内的用户或群。授权只对所属工作区生效。',
      'auth.code': '授权码',
      'auth.codePlaceholder': 'XXXXXX',
      'auth.add': '添加授权',
      'auth.adding': '正在添加…',
      'auth.added': '已授权。',
      'auth.failed': '授权失败：{message}',
      'auth.grants': '已授权的用户与群',
      'auth.noGrants': '还没有授权任何用户或群。',
      'auth.expand': '展开授权',
      'auth.collapse': '折叠授权',
      'auth.saveFirst': '保存并绑定该工作区后，才能管理它的授权。',
      'auth.notReady': '服务尚未就绪，暂时无法管理授权。',
      'auth.type.user': '用户',
      'auth.type.group': '群',
      'auth.remove': '移除',
      'auth.removed': '已移除授权。',
      'auth.removeFailed': '移除授权失败：{message}',
      'credential.configured': '已配置',
      'credential.missing': '未配置',
      'credential.source': '来源：{source}',
      'save.dirty': '有未保存的修改。运行参数保存后立即生效；改动工作区或其绑定信息会重启插件。',
      'save.clean': '配置已保存。',
      'save.save': '保存',
      'save.saving': '正在保存…',
      'save.discard': '放弃修改',
      'save.saved': '已保存。插件正在按新配置重启，页面会在几秒内刷新。',
      'save.savedLive': '已保存，配置已立即生效，插件未重启。',
      'save.failed': '保存失败：{message}',
      'save.invalid': '配置未通过校验：',
      'save.reload': '重新载入',
      'path.invalid': '路径必须以 / 开头。',
      'general.pathHint': '轮询、归档、提示词与工作区的并发、重试、超时、预设、模型等运行参数保存后立即生效；改动工作区路径、仓库、凭据等绑定信息会重启插件，正在运行的任务将按恢复流程处理。',
    }

    const en = {
      'inbox.title': 'To follow up',
      'inbox.heading': 'Inbox',
      'inbox.filter': 'Filter inbox',
      'inbox.all': 'All types',
      'inbox.approve': 'Approval',
      'inbox.external': 'Waiting for input',
      'inbox.empty': 'You’re all caught up',
      'inbox.filtered': 'No items in this category',
      'panel.projects': 'Workspace status',
      'panel.bot': 'IM bot',
      'panel.configure': 'Configure {name}',
      'panel.network': 'Network and credentials',
      'panel.rules': 'Triggers and approval',
      'panel.execution': 'Model and execution',
      'panel.release': 'Cleanup and release',
      'panel.refreshError': 'Could not refresh status. Try again.',
      'nav': 'Workspace superagent',
      'title': 'Workspace superagent',
      'status.title': 'Status',
      'status.ready': 'Service ready',
      'status.notReady': 'Service not ready',
      'status.bindings': 'Bound workspaces',
      'status.activeRuns': 'Active runs',
      'status.queuedRuns': 'Queued runs',
      'status.noBot': 'No IM bot bound',
      'status.botStopped': 'Stopped',
      'status.botStarting': 'Starting',
      'status.botRunning': 'Running',
      'status.botFailed': 'Failed',
      'status.platform.dingtalk': 'DingTalk',
      'status.platform.ilink': 'WeChat iLink',
      'status.workspaceRuns': 'Active {active} · Queued {queued}',
      'status.needsHuman': 'Needs a human',
      'status.requeue': 'Requeue',
      'status.requeueNeedsHuman': 'This ticket needs a human to verify its side effects on the platform. Requeue it now?',
      'status.requeueFailed': 'Could not requeue: {message}',
      'status.approve': 'Approve development',
      'status.reject': 'Reject',
      'status.approvalFailed': 'Approval action failed: {message}',
      'status.approvalNoTriage': 'No triage conclusion yet',
      'status.approvalIssue': 'View Issue',
      'status.rejectConfirm': 'Reject development of this Issue? A later comment or reopen will only run another read-only triage.',
      'epic.title': 'Epic plans',
      'epic.issue': 'Epic Issue',
      'epic.pr': 'Epic PR',
      'epic.sub.heading': 'Sub Issues',
      'epic.sub.none': 'no deps',
      'epic.sub.deps': 'deps',
      'epic.sub.attempts': 'attempts',
      'epic.state.planning': 'Planning',
      'epic.state.running': 'Running',
      'epic.state.pr_open': 'PR open',
      'epic.state.done': 'Done',
      'epic.state.needs_human': 'Needs a human',
      'epic.state.cancelled': 'Cancelled',
      'epic.state.pending': 'Pending',
      'epic.state.awaiting_review': 'Awaiting review',
      'epic.state.rework': 'Rework',
      'epic.state.merged': 'Merged',
      'epic.state.abandoned': 'Abandoned',
      'epic.state.blocked': 'Blocked',
      'refresh': 'Refresh',
      'tab.overview': 'Overview',
      'tab.workspaces': 'Workspaces',
      'tab.settings': 'Settings',
      'update.title': 'Plugin update',
      'update.hint': 'Check the installation source for updates. Upgrading reloads the plugin.',
      'update.current': 'Current commit',
      'update.latest': 'Latest commit',
      'update.currentVersion': 'Current version',
      'update.latestVersion': 'Latest version',
      'update.available': 'A newer version is available.',
      'update.newVersion': 'New version',
      'update.notes': 'Update notes',
      'update.commitSummary': 'Commit summary',
      'update.upToDate': 'Up to date.',
      'update.unknown': 'Not checked yet.',
      'update.currentUnknown': 'Could not determine the installed commit (no record in the lockfile).',
      'update.currentVersionUnknown': 'Could not determine the installed version (no record in the lockfile or installed package).',
      'update.unsupported': 'This install is from neither Git nor an npm version (for example a local link) and cannot update from here.',
      'update.check': 'Check for updates',
      'update.checking': 'Checking…',
      'update.apply': 'Update now',
      'update.applying': 'Updating and reloading…',
      'update.applied': 'Updated. The plugin is reloading; the page refreshes shortly.',
      'update.restartRequired': 'Updated. Restart DSH to load the new version.',
      'update.failed': 'Update failed: {message}',
      'update.checkFailed': 'Update check failed: {message}',
      'update.checkFailedHint': 'Try again later, or upgrade from a terminal: dsh plugin --profile <profile> add @yakumioto/dsh-workspace-superagent@latest --save-exact',
      'update.checkFailedHintGit': 'Try again later, or upgrade from a terminal: dsh plugin --profile <profile> update @yakumioto/dsh-workspace-superagent',
      'update.dirty': 'Save or discard your unsaved changes before updating the plugin.',
      'update.checkedAt': 'Last checked: {time}',
      'update.pendingReload': 'Installed {version}; waiting for active Runs and Session turns to end before reloading.',
      'loading': 'Reading configuration…',
      'loadFailed': 'Could not read the configuration: {message}',
      'retry': 'Try again',
      'readOnly': 'Configuration cannot be saved in this profile (no configuration editor, or a higher layer pins this plugin).',
      'poll.title': 'Git event polling',
      'poll.hint': 'Check the Git platform for new events. Write 30s, 1m or 1h; a plain number is milliseconds. 0 turns polling off.',
      'poll.interval': 'Poll interval',
      'duration.invalid': 'Enter a duration such as 30s, 5m, 1h or 24h (a plain number is milliseconds).',
      'duration.tooSmall': 'A duration must be at least {min} ms.',
      'autoArchive.title': 'Automatic archiving',
      'autoArchive.hint': 'Checks hourly for plugin sessions idle for over 24 hours. Messages and logs are retained. You can unarchive sessions at any time.',
      'autoArchive.enable': 'Archive idle sessions automatically',
      'prompts.title': 'Prompts',
      'prompts.variables': 'Available placeholders',
      'prompts.hint': 'Edit the prompt for each task type and save to apply. Clear the text to restore the default.',
      'prompts.worker': 'Worker prompt',
      'prompts.workerHint': 'The instruction part for a work Run (Issue or internal PR).',
      'prompts.review': 'Review prompt',
      'prompts.reviewHint': 'The instruction part for an external-PR review Run.',
      'prompts.triage': 'Triage prompt',
      'prompts.triageHint': 'The instruction part for the read-only triage Run of an external Issue. A triage Run has no branch and no development worktree; it reads a base-branch snapshot and the plugin posts one Issue comment from its report.',
      'prompts.task': 'Task prompt',
      'prompts.taskHint': 'The instruction part for a one-off task Run started from IM. A task Run works in the conversation\'s own workspace on its own branch and has no platform Ticket; the task is not limited to a project or git repository, and its report is delivered back to the originating IM conversation.',
      'prompts.release': 'Release prompt',
      'prompts.releaseHint': 'The instruction part for a release version PR Run. The Worker follows the project AGENTS.md release instructions to update version declarations to the frozen target version, writes the release notes in the PR description between `<!-- superagent:release-notes:start -->` and `<!-- superagent:release-notes:end -->` and runs the release validation; the plugin reads that block after the PR merges and uses it as the Release notes, falling back to generated commit titles when it is missing or blank. It must not calculate or change the target version and must not create tags or Releases.',
      'prompts.im': 'IM message prompt',
      'prompts.imHint': 'The instruction part for the IM conversation Session answering a user message; one conversation reuses one Session, and history stays in the native DSH Session instead of an injected history block. The default used when empty forbids editing code or files, asks the Session to restate a development request in its own words and wait for the user to confirm before acting, and requires creating an Issue with superagent_create_issue, updating existing Issues with superagent_update_issue and replying with the Issue link; the user can send /new to start a fresh conversation.',
      'prompts.epic': 'Epic prompt',
      'prompts.epicHint': 'The instruction part for one turn of an Epic Session. An Epic reuses one long-lived Session and each turn does exactly one thing: split the Issue and record the plan with superagent_epic_plan, review and merge sub pull requests with superagent_epic_review and superagent_epic_merge, rework or abandon with superagent_epic_sub, or confirm the Epic\'s own pull request and report. The Epic Session merges sub pull requests into the Epic branch; merging the Epic branch into the base branch is always left to a human.',
      'prompts.placeholder': 'Empty uses the default',
      'prompts.reset': 'Restore default',
      'prompts.expand': 'Expand prompt',
      'prompts.collapse': 'Collapse prompt',
      'workspaces.title': 'Workspaces',
      'workspaces.empty': 'No workspace is bound yet. Add one to start.',
      'workspaces.add': 'Add workspace',
      'workspaces.remove': 'Remove',
      'workspaces.expand': 'Expand workspace',
      'workspaces.collapse': 'Collapse workspace',
      'workspace.name': 'Workspace {n}',
      'workspace.unnamed': 'No workspace selected',
      'field.workspacePath': 'DSH workspace',
      'field.workspacePathHint': 'Choose one of the workspaces registered in DSH.',
      'field.workspacePathPlaceholder': 'Choose a workspace',
      'field.workspacePathMissing': '{path} (not a DSH workspace)',
      'field.forge': 'Git platform',
      'field.host': 'Host',
      'field.hostHint': 'Required for GitLab, Gitea and Gitee: git.example.com, http://host:8080/ or a subpath such as https://x/gitlab; the API URL is derived per platform (e.g. http://x/gitlab → http://x/gitlab/api/v4).',
      'field.hostInvalid': 'Host must be host[:port][/path] with an optional http:// or https:// scheme.',
      'field.proxy': 'Workspace proxy',
      'field.proxyHint': 'Optional; this workspace\'s Git API and git/gh subprocesses use this proxy, e.g. http://127.0.0.1:7890 (HTTP proxy, HTTPS targets included) or socks5://127.0.0.1:1080. Empty keeps the environment variables or direct connection.',
      'field.proxyPlaceholder': 'http://127.0.0.1:7890 or socks5://127.0.0.1:1080',
      'field.proxyNoProxy': 'Hosts without proxy',
      'field.proxyNoProxyHint': 'Comma-separated hosts or domain suffixes, e.g. localhost,.internal.example.',
      'field.proxyNoProxyPlaceholder': 'localhost,.internal.example',
      'field.repository': 'Repository',
      'field.repositoryHint': 'owner/name (GitLab: namespace/project).',
      'field.tokenRef': 'Platform token',
      'field.tokenRefHint': 'Platform token (e.g. glpat-…) or credential reference / environment variable; optional for GitHub with gh login.',
      'field.triggerLabels': 'Trigger labels',
      'field.triggerLabelsHint': 'Comma separated; empty means no label gate (an opened Issue starts a Run). A matching label that passes admission starts a Run.',
      'field.allowedIdentities': 'Allowed identities',
      'field.allowedIdentitiesHint': 'Comma separated; empty means anyone.',
      'field.maxConcurrency': 'Concurrency limit',
      'field.retryLimit': 'Retry limit',
      'field.agentPreset': 'Agent preset',
      'field.baseBranch': 'Base branch',
      'field.worktreeDir': 'Worktree directory',
      'field.sessionTimeoutMs': 'Session timeout',
      'field.sessionTimeoutMsHint': 'Turn timeout used by every Session; default 24 hours (24h). Write 1s, 5m, 1h or 24h; a plain number is milliseconds; minimum 1 ms.',
      'field.reviewExternalPr': 'Read-only review of external PRs',
      'field.approveExternalIssues': 'External Issues need triage and approval',
      'field.approveExternalIssuesHint': 'On by default. An external Issue (its creator is not the repository owner/maintainer) gets one read-only triage Run and then waits for approval in the panel before any work Run; an Issue created by the owner/maintainer, from an authorized IM user, or by the plugin goes straight to a work Run. Turning this off restores direct development of external Issues.',
      'field.maxAwaitingApproval': 'Awaiting-approval limit',
      'field.maxAwaitingApprovalHint': 'Once this many Issues await approval, a new external Issue starts no triage Run (triage itself costs LLM calls) until one is approved or rejected. 0 means unlimited. Default 20.',
      'field.reclaimWorktrees': 'Reclaim worktrees automatically',
      'field.release': 'Allow releases confirmed in IM',
      'field.releaseHint': 'After a user confirms a version bump in an IM conversation, the plugin computes and freezes the target version from the latest Git tag to the latest base commit, a Worker follows the project AGENTS.md to open a release version PR (release/vX.Y.Z), and the plugin creates the tag and Release once a human merges it and verification passes. One release task per project at a time. On by default.',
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
      'bot.enable': 'Bind an IM bot',
      'bot.hint': 'One bot serves exactly one workspace.',
      'field.botId': 'Bot ID',
      'field.botPlatform': 'Platform',
      'field.clientId': 'Client ID (AppKey)',
      'field.clientIdIlink': 'ilink_bot_id (WeChat iLink bot ID)',
      'field.clientSecret': 'Client Secret (AppSecret)',
      'field.clientSecretIlink': 'bot_token (WeChat iLink bot token)',
      'field.platformHint.dingtalk': 'DingTalk internal-app bot (Stream mode; direct and group chats).',
      'field.platformHint.ilink': 'WeChat iLink bot (use “Bind with WeChat QR” for ilink_bot_id and bot_token; direct text chats only).',
      'field.botEnabled': 'Bot enabled',
      'ilink.qrStart': 'Bind with WeChat QR',
      'ilink.qrHint': 'Scan the QR code with WeChat to bind the bot; ilink_bot_id and bot_token are filled in automatically.',
      'ilink.qrScan': 'Scan the QR code with WeChat',
      'ilink.qrScanned': 'Scanned. Confirm on your phone.',
      'ilink.qrOpen': 'Open the QR link on your phone',
      'ilink.qrCodePlaceholder': 'Number shown in WeChat',
      'ilink.qrVerify': 'Submit code',
      'ilink.qrVerifyHint': 'Enter the number shown in WeChat to continue.',
      'ilink.qrCancel': 'Cancel QR login',
      'ilink.qrConfirmed': 'Bound {botId}. Save the configuration to apply.',
      'ilink.qrFailed': 'QR binding failed: {message}',
      'ilink.qrStatus.expired': 'The QR code expired. Start again.',
      'ilink.qrStatus.verify_code_blocked': 'Too many wrong codes. Start again.',
      'ilink.qrStatus.binded_redirect': 'This WeChat is already bound to the bot; no need to scan again.',
      'ilink.qrStatus.failed': 'QR binding did not finish. Start again.',
      'field.botRemove': 'Remove bot',
      'auth.title': 'Authorization',
      'auth.hint': 'Unauthorized conversations of this workspace receive a one-time authorization code; enter it to authorize that user or group in this workspace. A grant applies only to its workspace.',
      'auth.code': 'Authorization code',
      'auth.codePlaceholder': 'XXXXXX',
      'auth.add': 'Add authorization',
      'auth.adding': 'Adding…',
      'auth.added': 'Authorized.',
      'auth.failed': 'Authorization failed: {message}',
      'auth.grants': 'Authorized users and groups',
      'auth.noGrants': 'No user or group is authorized yet.',
      'auth.expand': 'Expand authorization',
      'auth.collapse': 'Collapse authorization',
      'auth.saveFirst': 'Save and bind this workspace before managing its authorization.',
      'auth.notReady': 'The service is not ready; authorization cannot be managed right now.',
      'auth.type.user': 'User',
      'auth.type.group': 'Group',
      'auth.remove': 'Remove',
      'auth.removed': 'Authorization removed.',
      'auth.removeFailed': 'Could not remove the authorization: {message}',
      'credential.configured': 'Configured',
      'credential.missing': 'Not configured',
      'credential.source': 'Source: {source}',
      'save.dirty': 'You have unsaved changes. Runtime settings take effect immediately; changing a workspace or its binding fields restarts the plugin.',
      'save.clean': 'Configuration saved.',
      'save.save': 'Save',
      'save.saving': 'Saving…',
      'save.discard': 'Discard changes',
      'save.saved': 'Saved. The plugin is restarting with the new configuration; this page refreshes in a few seconds.',
      'save.savedLive': 'Saved. The change took effect immediately; the plugin did not restart.',
      'save.failed': 'Could not save: {message}',
      'save.invalid': 'The configuration did not pass validation:',
      'save.reload': 'Reload',
      'path.invalid': 'A path must start with /.',
      'general.pathHint': 'Runtime settings — poll intervals, archiving, prompt overrides, and each workspace’s concurrency, retries, timeout, preset and model — take effect immediately. Changing a workspace path, repository or credential restarts the plugin, and active runs follow the normal recovery process.',
    }

    const css = `
      .wsa-main { flex: 1 1 auto; min-width: 0; min-height: 0; overflow: auto; container-type: inline-size;
        background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font: 14px/22px var(--dsw-font-family, sans-serif); }
      .wsa-page, .wsa-page * { box-sizing: border-box; }
      .wsa-page [hidden] { display: none; }
      .wsa-page { display: flex; flex-direction: column; gap: 20px; padding-bottom: 48px; }
      .wsa-page > :not(.wsa-header) { width: min(960px, 100% - 40px); margin-inline: auto; min-width: 0; }
      .wsa-page :is(button,input,textarea,select) { font-family: inherit; }
      .wsa-page :is(button,summary,select):not(:disabled) { cursor: pointer; }
      .wsa-page :is(button,summary,a):focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
      .wsa-page svg { flex: none; }
      .wsa-header { position: sticky; top: 0; z-index: 3; display: flex; align-items: center; justify-content: space-between;
        gap: 12px; min-height: 52px; padding: 8px 16px 8px 20px; background: var(--dsw-alias-bg-base); border-bottom: .5px solid var(--dsw-alias-border-l3); }
      :is([data-platform='darwin'][data-sidebar-collapsed], [data-platform='darwin'] [data-sidebar-collapsed]) .wsa-header { padding-inline-start: calc(var(--dsh-frame-leading-clearance, 0px) + 8px); }
      .wsa-tabs, .wsa-toolbar, .wsa-decisions, .wsa-health, .wsa-meta, .wsa-cap, .wsa-line, .wsa-summary, .wsa-summary span, .wsa-bots > span { display: flex; align-items: center; gap: 6px; }
      .wsa-tabs { gap: 22px; margin-left: -6px; }
      .wsa-tab { position: relative; flex: none; border: none; padding: 0 6px; height: 36px; min-width: 44px;
        background: transparent; color: var(--dsw-alias-label-tertiary); font-size: 15px; line-height: 22px; font-weight: 400; }
      .wsa-tab[aria-selected=true] { color: var(--dsw-alias-label-primary); font-weight: 500; }
      .wsa-tab[aria-selected=true]::after { content: ''; position: absolute; inset: auto 0 -8px; height: 2px; background: currentColor; }
      .wsa-toolbar { gap: 12px; }
      .wsa-toolbar .wsa-refresh { padding: 0; width: 32px; }
      .wsa-dashboard, .wsa-preferences { display: flex; flex-direction: column; gap: 24px; }
      .wsa-summary { flex-wrap: wrap; gap: 12px 24px; min-height: 32px; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-tertiary); }
      .wsa-summary .wsa-health { margin-right: auto; color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 22px; }
      .wsa-summary strong, .wsa-count { font-weight: 500; color: var(--dsw-alias-label-primary); font-variant-numeric: tabular-nums; }
      .wsa-section, .wsa-stack, .wsa-card { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
      .wsa-card, .wsa-list { padding: 0 16px; background: var(--dsw-alias-settings-card-fill);
        border: .5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4)); border-radius: var(--dsw-radius-xl); }
      .wsa-card { padding-block: 14px; }
      .wsa-cap { min-height: 24px; justify-content: space-between; }
      .wsa-heading, .wsa-cap h3 { margin: 0; color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 22px; font-weight: 500; }
      .wsa-cap h3 span { color: var(--dsw-alias-label-tertiary); font-weight: 400; padding-left: 6px; }
      .wsa-filter { position: relative; display: flex; gap: 6px; align-items: center; padding: 3px 8px; margin-right: -8px;
        font-size: 13px; line-height: 20px; border-radius: var(--dsw-radius-sm); color: var(--dsw-alias-label-secondary); }
      .wsa-filter select { position: absolute; inset: 0; width: 100%; opacity: 0; }
      .wsa-filter:focus-within { outline: 2px solid var(--dsw-alias-state-business-primary); }
      .wsa-list > * + *, .wsa-preferences .wsa-card > .wsa-field + .wsa-field { border-top: .5px solid var(--dsw-alias-border-l2); }
      .wsa-list article.wsa-rowhead { gap: 22px; padding-block: 14px; overflow-wrap: anywhere; }
      .wsa-subs { display: grid; gap: 4px; margin: 8px 0 0; padding: 0; list-style: none; }
      .wsa-sub { display: grid; grid-template-columns: auto minmax(0,1fr) auto auto auto auto;
        align-items: center; gap: 4px 10px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
      .wsa-sub-key { font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-secondary); font-weight: 500; }
      .wsa-sub-title { color: var(--dsw-alias-label-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .wsa-sub a { color: inherit; text-decoration: underline; text-underline-offset: 2px; }
      .wsa-copy { flex: 1; min-width: 0; }
      .wsa-line, .wsa-meta { flex-wrap: wrap; gap: 4px 8px; }
      .wsa-line h4 { font-size: 14px; line-height: 22px; font-weight: 500; margin: 0; }
      .wsa-copy p { margin: 3px 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-secondary); white-space: pre-wrap; }
      .wsa-meta, .wsa-bots, .wsa-columns, .wsa-hint, .wsa-rowsub, .wsa-label { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere; }
      .wsa-meta a { color: inherit; text-decoration: underline; text-underline-offset: 2px; }
      .wsa-decisions { flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
      .wsa-empty { display: flex; align-items: center; gap: 8px; color: var(--dsw-alias-label-tertiary); padding: 16px 0; margin: 0; font-size: 13px; line-height: 20px; }
      .wsa-projects { --columns: minmax(0,1.4fr) minmax(0,1fr) 78px 78px 16px; }
      .wsa-projects .wsa-cap, .wsa-status-workspace button { display: grid; grid-template-columns: var(--columns); align-items: center; gap: 12px; }
      .wsa-projects .wsa-cap { padding-inline: 17px; }
      .wsa-projects .wsa-cap h3 { margin-left: -17px; }
      .wsa-status-workspace button { width: calc(100% + 16px); margin: 4px -8px; padding: 8px; font: inherit;
        color: inherit; text-align: left; border: 0; border-radius: var(--dsw-radius-lg); background: transparent; }
      .wsa-project { display: grid; grid-template-columns: 18px minmax(0,1fr); column-gap: 10px; align-items: center; min-width: 0; }
      .wsa-project svg { grid-row: 1 / 3; color: var(--dsw-alias-label-secondary); }
      .wsa-project > span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
      .wsa-project .wsa-rowsub { color: var(--dsw-alias-label-primary); font-weight: 500; font-size: 14px; line-height: 22px; }
      .wsa-bots { display: grid; gap: 4px; }
      .wsa-count, .wsa-columns { text-align: center; }
      .wsa-count { font-size: 14px; line-height: 22px; }
      .wsa-count[data-empty=true], .wsa-chevron { color: var(--dsw-alias-label-tertiary); }
      .wsa-rowhead { display: flex; align-items: center; gap: 8px; min-width: 0; }
      .wsa-rowname { margin: 0; flex: 1; min-width: 0; font-size: 14px; line-height: 22px; font-weight: 500; }
      .wsa-rowtoggle { display: flex; align-items: center; gap: 8px; width: 100%; padding: 0; border: none; background: none;
        color: inherit; font: inherit; text-align: left; scroll-margin-top: 80px; min-height: 28px; }
      .wsa-rowtitle { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .wsa-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
      .wsa-hint { margin: 0; }
      .wsa-stack, .wsa-config .wsa-grid { gap: 14px 20px; }
      .wsa-config details, .wsa-config .wsa-stack > .wsa-section { border-top: .5px solid var(--dsw-alias-border-l2); padding-top: 12px; }
      .wsa-config summary { display: flex; align-items: center; gap: 8px; list-style: none; font-size: 14px; line-height: 22px; }
      .wsa-config summary::-webkit-details-marker { display: none; }
      .wsa-config details[open] summary { margin-bottom: 14px; }
      .wsa-config details[open] summary svg { transform: rotate(90deg); }
      .wsa-grid { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 12px 16px; }
      .wsa-field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
      .wsa-field-wide { grid-column: 1/-1; }
      .wsa-label { color: var(--dsw-alias-label-secondary); }
      .wsa-input, .wsa-select { width: 100%; min-width: 0; height: 32px; padding: 0 8px; border: .5px solid var(--dsw-alias-border-l4);
        border-radius: var(--dsw-radius-md); outline: none; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 22px; }
      .wsa-select { height: 36px; }
      .wsa-input:focus, .wsa-select:focus { border-color: var(--dsw-alias-state-business-primary); }
      .wsa-input[aria-invalid=true] { border-color: var(--dsw-alias-state-error-primary); }
      .wsa-page .wsa-textarea { height: auto; min-height: 96px; padding: 8px 10px; resize: vertical; font: 13px/20px var(--ds-font-family-code, monospace); }
      .wsa-check { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 32px; font-size: 14px; line-height: 22px; }
      .wsa-preferences .wsa-card > .wsa-field + .wsa-field { padding-top: 10px; }
      .wsa-poll .wsa-grid { display: block; }
      .wsa-poll .wsa-field { display: grid; grid-template-columns: 1fr minmax(90px, 24%); align-items: center; }
      .wsa-poll .wsa-label { font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-primary); }
      .wsa-poll .wsa-error { grid-column: 1/-1; }
      .wsa-savebar { position: sticky; z-index: 2; bottom: 0; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 12px 0;
        border-top: .5px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-base); }
      .wsa-savebar .wsa-hint { margin-right: auto; }
      .wsa-page .wsa-danger { color: var(--dsw-alias-state-error-primary); }
      @media (hover: hover) {
        .wsa-tab:hover, .wsa-meta a:hover { color: var(--dsw-alias-label-primary); }
        .wsa-status-workspace button:hover:not(:disabled), .wsa-filter:hover { background: var(--dsw-alias-interactive-bg-hover); }
      }
      @media (pointer: coarse) { .wsa-input, .wsa-select, .wsa-filter select, .wsa-page .wsa-textarea { font-size: 16px; line-height: 24px; } }
      @container (max-width: 760px) {
        .wsa-summary { gap: 6px 16px; }
        .wsa-summary .wsa-health { width: 100%; }
        .wsa-projects { --columns: minmax(0, 1fr) 58px 58px 14px; }
        .wsa-bots { grid-row: 2; grid-column: 1/-1; padding-left: 28px; }
        .wsa-projects .wsa-cap, .wsa-status-workspace button { gap: 4px; }
        .wsa-bot-label { display: none; }
        .wsa-grid { grid-template-columns: minmax(0,1fr); }
        .wsa-list article.wsa-rowhead { flex-direction: column; align-items: stretch; gap: 10px; }
        .wsa-sub { grid-template-columns: auto minmax(0,1fr) auto; gap: 4px 8px; }
        .wsa-tabs { gap: 12px; }
        .wsa-header { padding-inline: 14px; }
        .wsa-toolbar { gap: 4px; }
        .wsa-auth-row, .wsa-fieldhead, .wsa-card .wsa-rowhead { flex-wrap: wrap; }
      }
      @container (max-width: 520px) {
        .wsa-page > :not(.wsa-header) { width: calc(100% - 28px); }
        .wsa-page .wsa-add { width: 32px; padding: 0; }
        .wsa-add-label { display: none; }
        .wsa-tabs { gap: 6px; }
        .wsa-tabs button { font-size: 14px; line-height: 20px; padding: 0 4px; }
        .wsa-projects { --columns: minmax(0, 1fr) 46px 46px 12px; }
        .wsa-card, .wsa-list { padding-inline: 12px; }
        .wsa-projects .wsa-cap { padding-inline: 13px; }
        .wsa-projects .wsa-cap h3 { margin-left: -13px; }
        .wsa-summary { font-size: 12px; line-height: 18px; gap: 6px 12px; }
        .wsa-summary span { gap: 4px; }
      }
      .wsa-update-info { display: flex; flex-direction: column; gap: 6px; }
      .wsa-update-notes { margin: 0; padding: 8px 10px; border-radius: var(--dsw-radius-md); border: 0.5px solid var(--dsw-alias-border-l3);
        background: var(--dsw-alias-bg-layer-1); font-size: 12px; line-height: 18px; white-space: pre-wrap; overflow-wrap: anywhere;
        max-height: 260px; overflow: auto; }
      .wsa-error { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error-primary); overflow-wrap: anywhere; }
      .wsa-notice { margin: 0; padding: 8px 12px; border-radius: var(--dsw-radius-md); font-size: 13px; line-height: 20px;
        background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent); overflow-wrap: anywhere; }
      .wsa-notice-error { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); color: var(--dsw-alias-state-error-primary); }
      .wsa-issues { margin: 0; padding-left: 20px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error-primary); }
      .wsa-dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; margin-right: 4px; }
      .wsa-dot-ok { background: var(--dsw-alias-state-success-primary); }
      .wsa-dot-missing { background: var(--dsw-alias-state-error-primary); }
      .wsa-cref { display: inline-flex; align-items: center; gap: 2px; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); }
      .wsa-fieldhead { display: flex; align-items: center; gap: 8px; }
      .wsa-prompt-tools { display: flex; justify-content: flex-end; }
      .wsa-auth-row { display: flex; align-items: center; gap: 8px; }
      .wsa-auth-row .wsa-input { flex: 1 1 auto; width: auto; min-width: 0; }
      .wsa-ilink-qr-image { display: block; width: 220px; height: 220px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-label-on-color); padding: 6px; box-sizing: border-box; }
      .wsa-ilink-qr-link a { color: var(--dsw-alias-brand-primary); overflow-wrap: anywhere; }
    `

    function makeId(prefix, ...parts) {
      return [prefix, ...parts].map(part => String(part).replace(/[^A-Za-z0-9_-]/g, '-')).join('-')
    }

    const listText = (value) => (Array.isArray(value) ? value.join(', ') : '')
    const parseList = (text) => String(text ?? '').split(',').map(item => item.trim()).filter(item => item !== '')

    // Duration fields (poll interval, Session timeout) accept
    // `30s`, `5m`, `1h`, `24h`, `1h30m` or a plain number of milliseconds.
    // The browser bundle cannot import lib/, so this mirrors
    // lib/util/duration.js; test/duration.test.mjs keeps the two in step.
    // BEGIN duration helpers
    const DURATION_UNITS = { ms: 1, s: 1000, m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 }
    const DURATION_PARTS = [
      ['h', DURATION_UNITS.h],
      ['m', DURATION_UNITS.m],
      ['s', DURATION_UNITS.s],
      ['ms', DURATION_UNITS.ms],
    ]
    function parseDuration(value) {
      if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null
      if (typeof value !== 'string') return null
      const text = value.trim().toLowerCase()
      if (text === '') return null
      if (/^\d+$/.test(text)) {
        const ms = Number(text)
        return Number.isSafeInteger(ms) ? ms : null
      }
      let total = 0
      let rest = text
      while (rest !== '') {
        const match = /^(\d+)(ms|s|m|h|d)/.exec(rest)
        if (match === null) return null
        const ms = Number(match[1]) * DURATION_UNITS[match[2]]
        if (!Number.isSafeInteger(ms) || !Number.isSafeInteger(total + ms)) return null
        total += ms
        rest = rest.slice(match[0].length)
      }
      return total
    }
    function formatDuration(ms) {
      if (!Number.isSafeInteger(ms) || ms < 0) return String(ms)
      if (ms === 0) return '0'
      let rest = ms
      let out = ''
      for (const [unit, size] of DURATION_PARTS) {
        const amount = Math.floor(rest / size)
        if (amount === 0) continue
        out += `${amount}${unit}`
        rest -= amount * size
      }
      return out
    }
    /** Field-level error text for one duration input, or undefined when valid. */
    function durationError(text, min, t) {
      const ms = parseDuration(text)
      if (ms === null) return t('duration.invalid')
      if (ms < min) return t('duration.tooSmall', { min })
      return undefined
    }
    // END duration helpers

    // The browser bundle cannot import lib/, so this mirrors
    // lib/util/host.js; test/host.test.mjs keeps the two in step.
    // BEGIN host helpers
    const HOST_SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:\/\//i
    const HOST_ANY_SCHEME = /^[a-z][a-z0-9+.-]*:(.*)$/i
    function normalizeHost(value) {
      if (typeof value !== 'string') return null
      const text = value.trim()
      if (text === '') return ''
      if (text.startsWith('/') || /\s/.test(text)) return null
      const colon = HOST_ANY_SCHEME.exec(text)
      if (colon && !HOST_SCHEME_PREFIX.test(text) && !/^\d+([/?#]|$)/.test(colon[1])) return null
      const hasScheme = HOST_SCHEME_PREFIX.test(text)
      let url
      try {
        url = new URL(hasScheme ? text : `https://${text}`)
      } catch {
        return null
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
      if (url.username !== '' || url.password !== '') return null
      if (url.search !== '' || url.hash !== '') return null
      if (url.hostname === '') return null
      const path = url.pathname.replace(/\/+$/, '')
      return hasScheme ? `${url.protocol}//${url.host}${path}` : `${url.host}${path}`
    }
    function hostError(value, t) {
      return normalizeHost(value) === null ? t('field.hostInvalid') : undefined
    }
    // END host helpers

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
    // A prompt that is unset or blank is shown with its built-in default so the
    // operator can see and edit the effective text. A value equal to the
    // default is not persisted as a custom override (see toConfig).
    function fromConfig(config, defaultPrompts) {
      const rows = Array.isArray(config?.workspaces) ? config.workspaces : []
      const promptOf = role => {
        const value = config?.prompts?.[role]
        if (typeof value === 'string' && value.trim() !== '') return value
        return typeof defaultPrompts?.[role] === 'string' ? defaultPrompts[role] : ''
      }
      return {
        pollIntervalMs: formatDuration(Number(config?.pollIntervalMs ?? 60000)),
        autoArchiveSessions: config?.autoArchiveSessions === true,
        prompts: {
          worker: promptOf('worker'),
          review: promptOf('review'),
          triage: promptOf('triage'),
          task: promptOf('task'),
          im: promptOf('im'),
          release: promptOf('release'),
          epic: promptOf('epic'),
        },
        workspaces: rows.map(row => fromWorkspace(row)),
      }
    }

    function fromWorkspace(row) {
      const bot = row.bot && typeof row.bot === 'object' && row.bot.botId ? row.bot : null
      const proxy = row.proxy
      return {
        workspacePath: row.workspacePath ?? '',
        forge: row.forge ?? 'github',
        host: row.host ?? '',
        proxyUrl: typeof proxy === 'string' ? proxy : (typeof proxy?.url === 'string' ? proxy.url : ''),
        proxyNoProxy: proxy && typeof proxy === 'object' && typeof proxy.noProxy === 'string' ? proxy.noProxy : '',
        repository: row.repository ?? '',
        tokenRef: row.tokenRef ?? '',
        triggerLabels: listText(row.triggerLabels ?? []),
        allowedIdentities: listText(row.allowedIdentities ?? []),
        maxConcurrency: String(row.maxConcurrency ?? 2),
        retryLimit: String(row.retryLimit ?? 3),
        agentPreset: row.agentPreset ?? 'standard',
        baseBranch: row.baseBranch ?? 'main',
        worktreeDir: row.worktreeDir ?? '.worktrees',
        sessionTimeoutMs: formatDuration(Number(row.sessionTimeoutMs ?? 86400000)),
        reviewExternalPr: row.reviewExternalPr !== false,
        approveExternalIssues: row.approveExternalIssues !== false,
        maxAwaitingApproval: String(row.maxAwaitingApproval ?? 20),
        reclaimWorktrees: row.reclaimWorktrees !== false,
        release: row.release !== false,
        modelKey: modelKeyOf(row.model?.provider, row.model?.model),
        modelEffort: typeof row.model?.reasoningEffort === 'string' ? row.model.reasoningEffort : '',
        bot: bot !== null,
        botId: bot?.botId ?? '',
        botPlatform: bot?.platform ?? 'dingtalk',
        clientId: bot?.clientId ?? bot?.clientIdRef ?? '',
        clientSecret: bot?.clientSecret ?? bot?.clientSecretRef ?? '',
        botEnabled: bot?.enabled !== false,
      }
    }

    function toConfig(form, defaultPrompts) {
      // A valid duration is saved as its millisecond integer; anything else is
      // passed through unchanged so the Host rejects it with a field error
      // instead of the panel silently storing NaN or a default.
      const durationValue = (text) => {
        const ms = parseDuration(text)
        return ms === null ? String(text ?? '').trim() : ms
      }
      const prompts = {}
      for (const role of ['worker', 'review', 'triage', 'task', 'im', 'release', 'epic']) {
        const value = form.prompts?.[role]
        if (typeof value !== 'string' || value.trim() === '') continue
        // The displayed default is not a custom override; omit it (and a
        // cleared prompt) so the runtime and future plugin versions keep using
        // the built-in default.
        if (value === defaultPrompts?.[role]) continue
        prompts[role] = value
      }
      const out = {
        pollIntervalMs: durationValue(form.pollIntervalMs),
        autoArchiveSessions: form.autoArchiveSessions === true,
        ...(Object.keys(prompts).length > 0 ? { prompts } : {}),
        workspaces: form.workspaces.map(row => {
          const next = {
            workspacePath: row.workspacePath.trim(),
            forge: row.forge,
            host: row.host.trim(),
            repository: row.repository.trim(),
            tokenRef: row.tokenRef.trim(),
            triggerLabels: parseList(row.triggerLabels),
            allowedIdentities: parseList(row.allowedIdentities),
            maxConcurrency: row.maxConcurrency.trim() === '' ? undefined : row.maxConcurrency.trim(),
            retryLimit: row.retryLimit.trim() === '' ? undefined : row.retryLimit.trim(),
            agentPreset: row.agentPreset.trim(),
            baseBranch: row.baseBranch.trim(),
            worktreeDir: row.worktreeDir.trim(),
            sessionTimeoutMs: durationValue(row.sessionTimeoutMs),
            reviewExternalPr: row.reviewExternalPr,
            approveExternalIssues: row.approveExternalIssues,
            maxAwaitingApproval: row.maxAwaitingApproval.trim() === '' ? undefined : row.maxAwaitingApproval.trim(),
            reclaimWorktrees: row.reclaimWorktrees,
            release: row.release,
          }
          if (row.proxyUrl.trim() !== '') {
            next.proxy = {
              url: row.proxyUrl.trim(),
              ...(row.proxyNoProxy.trim() !== '' ? { noProxy: row.proxyNoProxy.trim() } : {}),
            }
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
              clientId: row.clientId.trim(),
              clientSecret: row.clientSecret.trim(),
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

    function textareaInput(id, value, onChange, { placeholder, rows, ariaLabel } = {}) {
      return h('textarea', {
        id,
        className: 'wsa-input wsa-textarea',
        value,
        rows: rows ?? 4,
        placeholder,
        'aria-label': ariaLabel,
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

    function switchRow(id, checked, onChange, label) {
      return h('div', { className: 'wsa-check', id },
        h('span', null, label),
        h(Switch, { checked, onChange, label }),
      )
    }

    function CredentialBadge({ info, t }) {
      if (!info) return null
      const ok = info.configured === true
      return h('span', { className: 'wsa-cref', title: info.source ? t('credential.source', { source: info.source }) : undefined },
        h('span', { className: `wsa-dot ${ok ? 'wsa-dot-ok' : 'wsa-dot-missing'}` }),
        ok ? t('credential.configured') : t('credential.missing'))
    }

    function AuthorizationSection({ id, workspaceId, state, authState, call, t, alive, expanded, onToggle, panelId }) {
      const [code, setCode] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      const [notice, setNotice] = useState(null)
      const authKey = authState.map(g => g.grantId).join('|')
      const [local, setLocal] = useState({ key: authKey, grants: authState })
      // Derive from the fresh describe result unless local edits match its key.
      const grants = local.key === authKey ? local.grants : authState
      const update = (next) => setLocal({ key: authKey, grants: next })

      const add = async () => {
        if (busy || code.trim() === '') return
        setBusy(true); setError(null); setNotice(null)
        try {
          const value = await call('authorize', { code: code.trim(), workspaceId })
          if (!alive.current) return
          const grant = value?.grant
          if (grant) update([...grants.filter(g => g.grantId !== grant.grantId), grant])
          setCode('')
          setNotice(t('auth.added'))
        } catch (err) {
          if (!alive.current) return
          setError(t('auth.failed', { message: messageOf(err) }))
        } finally {
          if (alive.current) setBusy(false)
        }
      }
      const remove = async (grantId) => {
        setError(null); setNotice(null)
        try {
          await call('revokeGrant', { grantId, workspaceId })
          if (!alive.current) return
          update(grants.filter(g => g.grantId !== grantId))
          setNotice(t('auth.removed'))
        } catch (err) {
          if (!alive.current) return
          setError(t('auth.removeFailed', { message: messageOf(err) }))
        }
      }
      const canManage = state.writable === true
      const headingId = makeId(id, 'auth-heading')
      return h('div', { className: 'wsa-section' },
        h('div', { className: 'wsa-rowhead' },
          h('h4', { className: 'wsa-rowname wsa-rowname-toggle' },
            h('button', {
              type: 'button',
              className: 'wsa-rowtoggle',
              'data-toggle': 'auth',
              'aria-expanded': expanded ? 'true' : 'false',
              'aria-controls': panelId,
              onClick: onToggle,
            },
              h(expanded ? IconChevronDownOutlineRegular : IconChevronRightOutlineRegular, { size: 14, className: 'wsa-chevron' }),
              h('span', { id: headingId, className: 'wsa-rowtitle' }, t('auth.title')),
              h('span', { className: 'wsa-sr' }, t(expanded ? 'auth.collapse' : 'auth.expand')),
            ),
          ),
        ),
        h('div', { id: panelId, className: 'wsa-stack', role: 'group', 'aria-labelledby': headingId, hidden: !expanded },
          h('p', { className: 'wsa-hint' }, t('auth.hint')),
          h('div', { className: 'wsa-field' },
            h('label', { className: 'wsa-label', htmlFor: makeId(id, 'auth-code') }, t('auth.code')),
            h('div', { className: 'wsa-auth-row' },
              textInput(makeId(id, 'auth-code'), code, setCode, { placeholder: t('auth.codePlaceholder') }),
              h(Button, { id: makeId(id, 'auth-add'), size: 'sm', variant: 'primary', disabled: !canManage || busy || code.trim() === '', onClick: () => { void add() } },
                busy ? t('auth.adding') : t('auth.add')),
            ),
          ),
          notice ? h('p', { className: 'wsa-notice', role: 'status' }, notice) : null,
          error ? h('p', { className: 'wsa-notice wsa-notice-error', role: 'alert' }, error) : null,
          h('h4', { className: 'wsa-heading' }, t('auth.grants')),
          grants.length === 0
            ? h('p', { className: 'wsa-hint' }, t('auth.noGrants'))
            : grants.map(grant => h('div', { key: grant.grantId, className: 'wsa-rowhead' },
              h('span', { className: 'wsa-rowsub' },
                `${t(grant.type === 'group' ? 'auth.type.group' : 'auth.type.user')} · ${grant.label && grant.label !== grant.targetId ? `${grant.label} (${grant.targetId})` : grant.targetId}`),
              h(Button, { size: 'sm', variant: 'ghost', className: 'wsa-danger', disabled: !canManage, onClick: () => { void remove(grant.grantId) } }, t('auth.remove')),
            )),
        ),
      )
    }

    /** WeChat iLink QR-code login: shows the QR, waits for the phone PIN, fills credentials. */
    function IlinkQrLogin({ id, call, t, alive, onConfirmed }) {
      const [session, setSession] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      const [code, setCode] = useState('')
      const timer = useRef(null)
      const activeSession = useRef(null)

      const stopTimer = () => {
        if (timer.current !== null) { clearTimeout(timer.current); timer.current = null }
      }
      // Unmounting the component (platform switch, page reload) ends the Host's polling loop.
      useEffect(() => () => {
        stopTimer()
        const id = activeSession.current
        activeSession.current = null
        if (id) { void call('ilinkQrCancel', { sessionId: id }).catch(() => {}) }
      }, [])
      const apply = (value) => {
        if (!alive.current || !value) return
        activeSession.current = value.sessionId ?? null
        setSession(value)
        if (value.status === 'confirmed' && value.ilinkBotId) {
          stopTimer()
          activeSession.current = null
          onConfirmed({ ilinkBotId: value.ilinkBotId, botToken: value.botToken ?? '' })
          return
        }
        if (value.status === 'wait' || value.status === 'scaned') {
          stopTimer()
          timer.current = setTimeout(() => { void refresh(value.sessionId) }, 1500)
          if (timer.current?.unref) timer.current.unref()
        }
        if (value.status !== 'wait' && value.status !== 'scaned' && value.status !== 'need_verifycode') {
          activeSession.current = null
        }
      }
      const refresh = async (sessionId) => {
        try {
          const value = await call('ilinkQrStatus', { sessionId })
          apply(value)
        } catch (err) {
          if (!alive.current) return
          stopTimer()
          setError(t('ilink.qrFailed', { message: messageOf(err) }))
        }
      }
      const start = async () => {
        if (busy) return
        setBusy(true); setError(null)
        const previous = session
        stopTimer()
        if (previous) {
          setSession(null)
          try { await call('ilinkQrCancel', { sessionId: previous.sessionId }) } catch {}
        }
        try {
          const value = await call('ilinkQrStart')
          if (!alive.current) return
          setCode('')
          apply(value)
          if (value?.sessionId) await refresh(value.sessionId)
        } catch (err) {
          if (!alive.current) return
          setError(t('ilink.qrFailed', { message: messageOf(err) }))
        } finally {
          if (alive.current) setBusy(false)
        }
      }
      const verify = async () => {
        if (busy || !session || code.trim() === '') return
        setBusy(true); setError(null)
        try {
          await call('ilinkQrVerify', { sessionId: session.sessionId, code: code.trim() })
          if (!alive.current) return
          setCode('')
          await refresh(session.sessionId)
        } catch (err) {
          if (!alive.current) return
          setError(t('ilink.qrFailed', { message: messageOf(err) }))
        } finally {
          if (alive.current) setBusy(false)
        }
      }
      const cancel = async () => {
        const current = session
        stopTimer()
        activeSession.current = null
        setSession(null); setCode(''); setError(null)
        if (!current) return
        try { await call('ilinkQrCancel', { sessionId: current.sessionId }) } catch {}
      }

      const status = session?.status
      return h('div', { className: 'wsa-field wsa-field-wide wsa-ilink-qr' },
        h('div', { className: 'wsa-rowhead' },
          h(Button, {
            id: makeId(id, 'ilinkQrStart'), size: 'sm', variant: 'primary',
            disabled: busy, onClick: () => { void start() },
          }, t('ilink.qrStart')),
          session && status !== 'confirmed'
            ? h(Button, { id: makeId(id, 'ilinkQrCancel'), size: 'sm', variant: 'outline', onClick: () => { void cancel() } }, t('ilink.qrCancel'))
            : null,
        ),
        h('p', { className: 'wsa-hint' }, t('ilink.qrHint')),
        session?.image
          ? h('img', { className: 'wsa-ilink-qr-image', src: session.image, alt: t('ilink.qrScan'), width: 220, height: 220 })
          : null,
        session?.qrcodeUrl
          ? h('p', { className: 'wsa-rowsub wsa-ilink-qr-link' }, h('a', { href: session.qrcodeUrl, target: '_blank', rel: 'noreferrer' }, t('ilink.qrOpen')))
          : null,
        status === 'wait' || status === 'scaned'
          ? h('p', { className: 'wsa-hint', role: 'status' }, t(status === 'scaned' ? 'ilink.qrScanned' : 'ilink.qrScan'))
          : null,
        status === 'need_verifycode'
          ? h('div', { className: 'wsa-auth-row' },
            textInput(makeId(id, 'ilinkQrCode'), code, setCode, { placeholder: t('ilink.qrCodePlaceholder') }),
            h(Button, {
              id: makeId(id, 'ilinkQrVerify'), size: 'sm', variant: 'primary',
              disabled: busy || code.trim() === '', onClick: () => { void verify() },
            }, t('ilink.qrVerify')),
          )
          : null,
        status === 'need_verifycode' ? h('p', { className: 'wsa-hint' }, t('ilink.qrVerifyHint')) : null,
        status === 'confirmed'
          ? h('p', { className: 'wsa-notice', role: 'status' }, t('ilink.qrConfirmed', { botId: session.ilinkBotId }))
          : null,
        ['expired', 'verify_code_blocked', 'binded_redirect'].includes(status)
          ? h('p', { className: 'wsa-notice wsa-notice-error', role: 'alert' }, t(`ilink.qrStatus.${status}`))
          : status === 'failed'
            ? h('p', { className: 'wsa-notice wsa-notice-error', role: 'alert' }, t('ilink.qrStatus.failed'))
            : null,
        error ? h('p', { className: 'wsa-error', role: 'alert' }, error) : null,
      )
    }

    // The check reports these two values when the network check succeeded but
    // the local installed record could not be read; they are not failures.
    function isCheckFailure(error) {
      if (error === null || error === undefined || error === '') return false
      return error !== 'installed-commit-unknown' && error !== 'installed-version-unknown'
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
        // 'runtime' when the save took effect in place, 'reload' when the
        // plugin restarted, null while there is nothing to report.
        const [saved, setSaved] = useState(null)
        const [requeueError, setRequeueError] = useState(null)
        const [requeueing, setRequeueing] = useState(null)
        const [approvalError, setApprovalError] = useState(null)
        const [approving, setApproving] = useState(null)
        const [updating, setUpdating] = useState(null)
        const [updateError, setUpdateError] = useState(null)
        const [updateNotice, setUpdateNotice] = useState(null)
        const [tab, setTab] = useState('overview')
        const [filter, setFilter] = useState('all')
        const [refreshing, setRefreshing] = useState(false)
        const [refreshFailed, setRefreshFailed] = useState(false)
        const [rowKeys, setRowKeys] = useState([])
        const [expandedRows, setExpandedRows] = useState(() => new Set())
        const [expandedAuth, setExpandedAuth] = useState(() => new Set())
        const [expandedPrompts, setExpandedPrompts] = useState(() => new Set())
        const rowKeySeq = useRef(0)
        const nextRowKey = () => {
          rowKeySeq.current += 1
          return `r${rowKeySeq.current}`
        }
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
              const next = fromConfig(value.config, value.defaultPrompts)
              setState(value)
              setForm(next)
              setInitial(next)
              setUpdating(null)
              setRowKeys(next.workspaces.map(() => nextRowKey()))
              setExpandedRows(new Set())
              setExpandedAuth(new Set())
              setExpandedPrompts(new Set())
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

        // A deferred reload happens once the active Runs / turns end: poll the
        // update snapshot so the pending notice clears without a manual refresh.
        const pendingReload = state?.update?.pendingReload != null
        useEffect(() => {
          if (!pendingReload) return undefined
          let cancelled = false
          let timer = null
          const check = async () => {
            try {
              const value = await call('describe')
              if (cancelled || !alive.current) return
              setState(current => (current === null ? current : { ...current, update: value?.update ?? current.update }))
              if (value?.update?.pendingReload == null) return
            } catch {}
            if (!cancelled) {
              timer = setTimeout(() => { void check() }, 5000)
              timer.unref?.()
            }
          }
          timer = setTimeout(() => { void check() }, 5000)
          timer.unref?.()
          return () => {
            cancelled = true
            if (timer !== null) clearTimeout(timer)
          }
        }, [pendingReload])

        const dirty = useMemo(() => form !== null && initial !== null && JSON.stringify(form) !== JSON.stringify(initial), [form, initial])

        const updateGlobal = (field, value) => setForm(current => ({ ...current, [field]: value }))
        const updatePrompt = (role, value) => setForm(current => ({ ...current, prompts: { ...current.prompts, [role]: value } }))
        const updateRow = (index, field, value) => setForm(current => ({
          ...current,
          workspaces: current.workspaces.map((row, i) => (i === index ? { ...row, [field]: value } : row)),
        }))
        const patchRow = (index, patch) => setForm(current => ({
          ...current,
          workspaces: current.workspaces.map((row, i) => (i === index ? { ...row, ...patch } : row)),
        }))
        const focusWorkspace = index => {
          if (typeof window.requestAnimationFrame !== 'function') return
          window.requestAnimationFrame(() => {
            const toggle = document.getElementById(makeId(uid, 'w', index, 'toggle'))
            toggle?.focus({ preventScroll: true })
            toggle?.scrollIntoView({ block: 'start', container: 'nearest' })
          })
        }
        const addRow = () => {
          setTab('workspaces')
          focusWorkspace(form.workspaces.length)
          const key = nextRowKey()
          setForm(current => ({
            ...current,
            workspaces: [...current.workspaces, fromWorkspace({})],
          }))
          setRowKeys(current => [...current, key])
          setExpandedRows(current => new Set(current).add(key))
        }
        const removeRow = (index) => {
          const key = rowKeys[index]
          setForm(current => ({
            ...current,
            workspaces: current.workspaces.filter((_, i) => i !== index),
          }))
          setRowKeys(current => current.filter((_, i) => i !== index))
          setExpandedRows(current => {
            if (key === undefined || !current.has(key)) return current
            const next = new Set(current)
            next.delete(key)
            return next
          })
        }
        const toggleRow = (key) => setExpandedRows(current => {
          const next = new Set(current)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
        const toggleAuth = (key) => setExpandedAuth(current => {
          const next = new Set(current)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
        const togglePrompt = (role) => setExpandedPrompts(current => {
          const next = new Set(current)
          if (next.has(role)) next.delete(role)
          else next.add(role)
          return next
        })

        const discard = () => {
          setForm(initial)
          setRowKeys(initial.workspaces.map(() => nextRowKey()))
          setExpandedRows(new Set())
          setExpandedAuth(new Set())
          setExpandedPrompts(new Set())
          setSaveError(null)
          setSaved(null)
        }

        // Ticket actions must not reset edits made on another tab or advance
        // the revision that guards those edits against concurrent changes.
        const refreshStatus = async () => {
          try {
            const value = await call('describe')
            if (!alive.current) return
            setRefreshFailed(false)
            setState(current => ({ ...current, status: value.status, writable: value.writable }))
          } catch {
            if (alive.current) setRefreshFailed(true)
          }
        }

        const requeue = async (ticketId) => {
          if (requeueing !== null) return
          setRequeueing(ticketId)
          setRequeueError(null)
          try {
            await call('requeue', { ticketId })
            if (alive.current) await refreshStatus()
          } catch (error) {
            if (alive.current) setRequeueError(messageOf(error))
          } finally {
            if (alive.current) setRequeueing(null)
          }
        }

        const decideApproval = async (ticketId, action) => {
          if (approving !== null) return
          setApproving(ticketId)
          setApprovalError(null)
          try {
            await call(action, { ticketId })
            if (alive.current) await refreshStatus()
          } catch (error) {
            if (alive.current) setApprovalError(messageOf(error))
          } finally {
            if (alive.current) setApproving(null)
          }
        }

        const updateInfo = state?.update ?? { supported: false, available: false }

        const checkUpdate = async () => {
          if (updating !== null) return
          setUpdating('checking')
          setUpdateError(null)
          setUpdateNotice(null)
          try {
            const value = await call('checkUpdate')
            if (!alive.current) return
            setState(current => (current === null ? current : { ...current, update: value }))
            setUpdateNotice(t(value?.available ? 'update.available' : 'update.upToDate'))
          } catch (error) {
            if (!alive.current) return
            setUpdateError(t('update.checkFailed', { message: messageOf(error) }))
          } finally {
            if (alive.current) setUpdating(null)
          }
        }

        const applyUpdate = async () => {
          if (updating !== null || dirty) return
          setUpdating('applying')
          setUpdateError(null)
          setUpdateNotice(null)
          const appliedNotice = (reload) => {
            // A deferred reload is shown by the update snapshot's pendingReload
            // notice, not duplicated in the transient notice.
            if (reload && reload.pending === true) return null
            if (reload && reload.reloaded === false && reload.restartRequired === true) return t('update.restartRequired')
            return t('update.applied')
          }
          try {
            const value = await call('updatePlugin')
            if (!alive.current) return
            setState(current => (current === null ? current : { ...current, update: value?.status ?? current.update }))
            if (value?.updated === true) {
              setUpdateNotice(appliedNotice(value.reload))
              await load(8)
            } else {
              setUpdateNotice(t('update.upToDate'))
            }
          } catch (error) {
            // The update reloads this plugin, so the response can be lost while
            // the old instance unloads. Confirm against the new instance's commit.
            if (error && typeof error === 'object' && typeof error.code === 'string') {
              if (!alive.current) return
              setUpdateError(t('update.failed', { message: messageOf(error) }))
              return
            }
            let confirmed = false
            for (let i = 0; i < 8 && !confirmed; i += 1) {
              try {
                const value = await call('describe')
                if (value?.update?.current === updateInfo.latest) confirmed = true
                else await new Promise(resolve => setTimeout(resolve, 500))
              } catch {
                await new Promise(resolve => setTimeout(resolve, 500))
              }
            }
            if (!alive.current) return
            if (confirmed) {
              setUpdateNotice(t('update.applied'))
              await load(8)
            } else {
              setUpdateError(t('update.failed', { message: messageOf(error) }))
            }
          } finally {
            if (alive.current) setUpdating(null)
          }
        }

        const save = async () => {
          if (saving || !dirty) return
          setSaving(true)
          setSaveError(null)
          setSaved(null)
          const sent = state.revision
          // How the save landed: the server reports whether the change took
          // effect in place or reloads the plugin to apply it.
          let applied = 'reload'
          try {
            const value = await call('save', { revision: sent, config: toConfig(form, state.defaultPrompts) })
            if (value?.applied === 'runtime') applied = 'runtime'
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
          setSaved(applied)
          setSaving(false)
          // A reloading save restarts the plugin, so re-read its state with
          // retries; an in-place save needs only a fresh revision and status.
          await load(applied === 'reload' ? 8 : 1)
        }

        if (phase === 'loading') {
          return h('div', { className: 'wsa-page' }, h('p', { className: 'wsa-hint' }, t('loading')))
        }
        if (phase === 'failed') {
          return h('div', { className: 'wsa-page' },
            h('p', { className: 'wsa-notice wsa-notice-error', role: 'alert' }, t('loadFailed', { message: loadError ?? '' })),
            h(Button, { size: 'sm', variant: 'outline', onClick: () => { setPhase('loading'); void load() } }, t('retry')),
          )
        }
        if (form === null || state === null) return null

        const prefix = makeId(uid)
        const writable = state.writable === true
        const status = state.status ?? { ready: false }
        const statusBindings = Array.isArray(status.bindings) ? status.bindings : []
        // The binding records the config row's workspace path, so the card's
        // row maps to its workspaceId and that workspace's grants.
        const bindingOfPath = (path) => {
          const trimmed = String(path ?? '').trim()
          if (trimmed === '') return undefined
          return statusBindings.find(binding => String(binding.workspacePath ?? '').trim() === trimmed)
        }
        const presetItems = Array.isArray(state.options?.presets) ? state.options.presets : []
        const presetOptions = [...new Set(['standard', ...presetItems.map(item => item.id).filter(Boolean), ...form.workspaces.map(row => row.agentPreset).filter(Boolean)])]
        const workspaceTitleByPath = new Map((Array.isArray(state.options?.workspaces) ? state.options.workspaces : [])
          .filter(item => typeof item?.path === 'string' && item.path !== '')
          .map(item => [item.path, typeof item.title === 'string' && item.title !== '' ? item.title : item.path]))
        const workspaceChoices = [...workspaceTitleByPath].map(([value, label]) => ({ value, label }))
        const workspaceTitleOf = (path) => {
          const key = String(path ?? '')
          return key === '' ? '' : workspaceTitleByPath.get(key) ?? key
        }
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

        const botStatusKey = status => {
          if (status === 'running') return 'status.botRunning'
          if (status === 'starting') return 'status.botStarting'
          if (status === 'failed') return 'status.botFailed'
          if (status === 'stopped' || status === undefined || status === null) return 'status.botStopped'
          return null
        }
        const botLine = bot => {
          const platformLabel = PLATFORMS.includes(bot.platform)
            ? t(`status.platform.${bot.platform}`)
            : String(bot.platform ?? '')
          const labelKey = botStatusKey(bot.status)
          const label = labelKey ? t(labelKey) : String(bot.status)
          return [bot.botId, platformLabel, label].filter(part => part !== '').join(' · ')
        }
        const enabledBindings = status.ready && Array.isArray(status.bindings)
          ? status.bindings.filter(binding => binding.enabled !== false) : []
        const botsByWorkspace = new Map()
        for (const bot of Array.isArray(status.bots) ? status.bots : []) {
          if (typeof bot.workspaceId !== 'string') continue
          const list = botsByWorkspace.get(bot.workspaceId) ?? []
          list.push(bot)
          botsByWorkspace.set(bot.workspaceId, list)
        }
        const botsOf = workspaceId => botsByWorkspace.get(workspaceId) ?? []
        const approvals = Array.isArray(status.awaitingApproval) ? status.awaitingApproval : []
        const waiting = Array.isArray(status.waitingTickets) ? status.waitingTickets : []
        const tickets = [
          ...approvals.map(ticket => ({ ticket, kind: 'approval' })),
          ...waiting.map(ticket => ({ ticket, kind: ticket.state === 'needs_human' ? 'human' : 'external' })),
        ]
        const categories = {
          all: t('inbox.all'), approval: t('inbox.approve'),
          human: t('status.needsHuman'), external: t('inbox.external'),
        }
        const visible = tickets.filter(item => filter === 'all' || item.kind === filter)
        const busy = requeueing !== null || approving !== null || saving || refreshing
        const renderTicket = ({ ticket, kind }) => {
          const approval = kind === 'approval'
          const ref = (ticket.objectType === 'pr' ? 'PR' : 'Issue') + ' #' + ticket.number
          return h('article', { key: ticket.ticketId, className: 'wsa-rowhead' },
            h('div', { className: 'wsa-copy' },
              h('div', { className: 'wsa-line' },
                h('h4', null, ticket.title || ref),
                h(Tag, { tone: kind === 'human' ? 'warning' : approval ? 'neutral' : 'outline' }, categories[kind]),
              ),
              h('p', null, approval ? ticket.triage?.summary || t('status.approvalNoTriage') : ticket.waitReason),
              h('div', { className: 'wsa-meta' },
                h('span', null, ticket.repository),
                approval && ticket.url
                  ? h('a', { href: ticket.url, title: t('status.approvalIssue'), target: '_blank', rel: 'noreferrer' }, ref)
                  : h('span', null, ref),
                approval && ticket.author ? h('span', null, '@' + ticket.author) : null,
              ),
            ),
            h('div', { className: 'wsa-decisions' },
              approval ? h(React.Fragment, null,
                h(Button, {
                  size: 'sm', variant: 'outline', disabled: busy || refreshFailed,
                  onClick: () => {
                    if (typeof window.confirm === 'function' && !window.confirm(t('status.rejectConfirm'))) return
                    void decideApproval(ticket.ticketId, 'reject')
                  },
                }, t('status.reject')),
                h(Button, {
                  size: 'sm', variant: 'primary', disabled: busy || refreshFailed,
                  onClick: () => { void decideApproval(ticket.ticketId, 'approve') },
                }, t('status.approve')),
              ) : h(Button, {
                size: 'sm', variant: 'outline', disabled: busy || refreshFailed,
                onClick: () => {
                  if (kind === 'human' && typeof window.confirm === 'function'
                    && !window.confirm(t('status.requeueNeedsHuman'))) return
                  void requeue(ticket.ticketId)
                },
              }, t('status.requeue')),
            ),
          )
        }
        const renderWorkspace = binding => {
          const bots = botsOf(binding.workspaceId)
          const index = form.workspaces.findIndex(row => String(row.workspacePath ?? '').trim() === String(binding.workspacePath ?? '').trim())
          const title = workspaceTitleOf(binding.workspacePath) || binding.repository || t('workspace.unnamed')
          const runs = { active: binding.activeRuns ?? 0, queued: binding.queuedRuns ?? 0 }
          return h('div', { key: binding.workspaceId, className: 'wsa-status-workspace' },
            h('button', {
              type: 'button', disabled: index < 0,
              title: index < 0 ? binding.repository : t('panel.configure', { name: binding.repository }),
              onClick: () => {
                setExpandedRows(new Set([rowKeys[index]]))
                setTab('workspaces')
                focusWorkspace(index)
              },
            },
              h('span', { className: 'wsa-project' },
                h(IconFolderCloseRegular, { size: 18 }),
                h('span', { className: 'wsa-rowsub' }, title),
                h('span', { className: 'wsa-hint' }, binding.repository),
              ),
              h('span', { className: 'wsa-bots' }, bots.length > 0
                ? bots.map(bot => h('span', { key: bot.botId },
                    h(StateDot, { state: bot.status === 'running' ? 'done' : bot.status === 'failed' ? 'error'
                      : bot.status === 'starting' ? 'ongoing' : 'idle' }),
                    botLine(bot)))
                : t('status.noBot')),
              h('span', { className: 'wsa-sr' }, t('status.workspaceRuns', runs)),
              h('span', { className: 'wsa-count', 'aria-hidden': true, 'data-empty': !runs.active }, runs.active),
              h('span', { className: 'wsa-count', 'aria-hidden': true, 'data-empty': !runs.queued }, runs.queued),
              index < 0 ? null : h(IconChevronRightOutlineRegular, { size: 14, className: 'wsa-chevron' }),
            ),
          )
        }
        // One label per Epic and sub state, in the same shape as the IM-bot
        // statuses: a known state gets its dictionary label, an unknown one is
        // shown verbatim rather than dropped.
        const EPIC_STATES = {
          planning: 'epic.state.planning', running: 'epic.state.running', pr_open: 'epic.state.pr_open',
          done: 'epic.state.done', needs_human: 'epic.state.needs_human', cancelled: 'epic.state.cancelled',
          pending: 'epic.state.pending', awaiting_review: 'epic.state.awaiting_review', rework: 'epic.state.rework',
          merged: 'epic.state.merged', abandoned: 'epic.state.abandoned', blocked: 'epic.state.blocked',
        }
        const stateLabel = (state) => {
          const labelKey = EPIC_STATES[String(state ?? '')]
          return labelKey ? t(labelKey) : String(state ?? '')
        }
        const stateTone = (state) => {
          if (state === 'done' || state === 'merged') return 'success'
          if (state === 'needs_human' || state === 'blocked') return 'warning'
          if (state === 'cancelled' || state === 'abandoned') return 'danger'
          if (state === 'running' || state === 'awaiting_review' || state === 'rework' || state === 'pr_open') return 'info'
          return 'outline'
        }
        // The Epic section is only rendered when the workspace has one: an empty
        // list says nothing an operator can act on.
        const epics = Array.isArray(status.epics) ? status.epics : []
        const renderSub = (sub) => {
          const deps = Array.isArray(sub.dependsOn) && sub.dependsOn.length > 0
            ? sub.dependsOn.join(', ') : t('epic.sub.none')
          return h('li', { key: sub.key, className: 'wsa-sub' },
            h('span', { className: 'wsa-sub-key' }, String(sub.key ?? '')),
            h('span', { className: 'wsa-sub-title' }, sub.title ?? ''),
            h(Tag, { tone: stateTone(sub.state) }, stateLabel(sub.state)),
            h('span', null, `${t('epic.sub.deps')}: ${deps}`),
            h('span', null, `${t('epic.sub.attempts')}: ${sub.attempts ?? 0}`),
            sub.prUrl
              ? h('a', { href: sub.prUrl, title: `${t('epic.pr')} #${sub.prNumber ?? ''}`, target: '_blank', rel: 'noreferrer' },
                  `#${sub.prNumber ?? ''}`)
              : null,
          )
        }
        const renderEpic = (epic) => {
          const ref = (epic.number === undefined || epic.number === null ? '' : ` #${epic.number}`)
          return h('article', { key: epic.epicId, className: 'wsa-rowhead wsa-epic' },
            h('div', { className: 'wsa-copy' },
              h('div', { className: 'wsa-line' },
                h('h4', null, epic.title || `${t('epic.issue')}${ref}`),
                h(Tag, { tone: stateTone(epic.state) }, stateLabel(epic.state)),
              ),
              h('div', { className: 'wsa-meta' },
                h('span', null, epic.repository),
                epic.url
                  ? h('a', { href: epic.url, title: t('epic.issue'), target: '_blank', rel: 'noreferrer' },
                      `${t('epic.issue')}${ref}`)
                  : h('span', null, `${t('epic.issue')}${ref}`),
                epic.branch ? h('span', null, String(epic.branch)) : null,
                epic.prUrl
                  ? h('a', { href: epic.prUrl, title: t('epic.pr'), target: '_blank', rel: 'noreferrer' },
                      `${t('epic.pr')} #${epic.prNumber ?? ''}`)
                  : null,
              ),
              h('ul', { className: 'wsa-subs', 'aria-label': t('epic.sub.heading') },
                (Array.isArray(epic.subs) ? epic.subs : []).map(renderSub)),
            ),
          )
        }
        const statusSection = !status.ready
          ? h('p', { className: 'wsa-notice', role: 'status' }, t('status.notReady'))
          : h('section', { className: 'wsa-dashboard', 'aria-label': t('status.title') },
            h('div', { className: 'wsa-summary' },
              h('div', { className: 'wsa-health' }, h(StateDot, { state: 'done' }), h('span', null, t('status.ready'))),
              [
                ['status.activeRuns', status.activeRuns ?? 0],
                ['status.queuedRuns', status.queuedRuns ?? 0],
                ['inbox.title', tickets.length],
                ['status.bindings', enabledBindings.length],
              ].map(([label, count]) => h('span', { key: label }, t(label), h('strong', null, count))),
            ),
            h('section', { className: 'wsa-section wsa-inbox' },
              h('div', { className: 'wsa-cap' },
                h('h3', null, t('inbox.heading'), h('span', null, visible.length)),
                h('label', { className: 'wsa-filter' },
                  categories[filter], h(IconChevronDownOutlineRegular, { size: 14 }),
                  h('select', { 'aria-label': t('inbox.filter'), value: filter, onChange: e => setFilter(e.currentTarget.value) },
                    Object.entries(categories).map(([value, label]) => h('option', { key: value, value }, label))),
                ),
              ),
              requeueError ? h('p', { className: 'wsa-error', role: 'alert' }, t('status.requeueFailed', { message: requeueError })) : null,
              approvalError ? h('p', { className: 'wsa-error', role: 'alert' }, t('status.approvalFailed', { message: approvalError })) : null,
              h('div', { className: 'wsa-list' }, visible.length ? visible.map(renderTicket)
                : h('div', { className: 'wsa-empty', role: 'status' },
                    h(IconCheckCircleOutlineRegular, { size: 16 }), t(tickets.length ? 'inbox.filtered' : 'inbox.empty'))),
            ),
            h('section', { className: 'wsa-section wsa-projects' },
              h('div', { className: 'wsa-cap' },
                h('h3', null, t('panel.projects')),
                h('span', { className: 'wsa-hint wsa-bot-label' }, t('panel.bot')),
                h('span', { className: 'wsa-columns' }, t('status.activeRuns')),
                h('span', { className: 'wsa-columns' }, t('status.queuedRuns')),
              ),
              h('div', { className: 'wsa-list' }, enabledBindings.length ? enabledBindings.map(renderWorkspace)
                : h('p', { className: 'wsa-empty' }, t('workspaces.empty'))),
            ),
            epics.length > 0
              ? h('section', { className: 'wsa-section wsa-epics' },
                h('div', { className: 'wsa-cap' },
                  h('h3', null, t('epic.title'), h('span', null, epics.length)),
                ),
                h('div', { className: 'wsa-list' }, epics.map(renderEpic)),
              )
              : null,
          )
        const pollSection = (
          h('section', { className: 'wsa-section wsa-poll' },
            h('h3', { className: 'wsa-heading' }, t('poll.title')),
            h('p', { className: 'wsa-hint' }, t('poll.hint')),
            h('div', { className: 'wsa-card' }, h('div', { className: 'wsa-grid' },
              (() => {
                const id = makeId(prefix, 'pollIntervalMs')
                const value = form.pollIntervalMs
                const error = durationError(value, 0, t)
                const invalid = error !== undefined
                return h(Field, { id, label: t('poll.interval'), error },
                  textInput(id, value, v => updateGlobal('pollIntervalMs', v), { invalid }),
                )
              })(),
            )),
          ))
        const autoArchiveSection = (
          h('section', { className: 'wsa-section' },
            h('h3', { className: 'wsa-heading' }, t('autoArchive.title')),
            h('p', { className: 'wsa-hint' }, t('autoArchive.hint')),
            h('div', { className: 'wsa-card' },
              h('div', { className: 'wsa-field wsa-field-wide' },
                switchRow(makeId(prefix, 'autoArchiveSessions'), form.autoArchiveSessions, v => updateGlobal('autoArchiveSessions', v), t('autoArchive.enable')))),
          ))
        const updateSection = (
          h('section', { className: 'wsa-section' },
            h('h3', { className: 'wsa-heading' }, t('update.title')),
            h('p', { className: 'wsa-hint' }, t('update.hint')),
            h('div', { className: 'wsa-card' },
              !updateInfo.supported
                ? h('p', { className: 'wsa-hint' }, t('update.unsupported'))
                : h(React.Fragment, null,
                  h('div', { className: 'wsa-rowsub' },
                    updateInfo.kind === 'npm'
                      ? `${t('update.currentVersion')}: ${updateInfo.current ?? '—'}`
                        + (updateInfo.latest ? ` · ${t('update.latestVersion')}: ${updateInfo.latest}` : '')
                      : `${t('update.current')}: ${updateInfo.current ? updateInfo.current.slice(0, 12) : '—'}`
                        + (updateInfo.latest ? ` · ${t('update.latest')}: ${updateInfo.latest.slice(0, 12)}` : '')),
                  h('p', { className: 'wsa-hint' }, updateInfo.error
                    ? t(updateInfo.error === 'installed-commit-unknown'
                      ? 'update.currentUnknown'
                      : updateInfo.error === 'installed-version-unknown'
                        ? 'update.currentVersionUnknown'
                        : 'update.checkFailed', { message: updateInfo.error })
                    : updateInfo.available
                      ? t('update.available')
                      : updateInfo.checkedAt
                        ? t('update.upToDate')
                        : t('update.unknown')),
                  isCheckFailure(updateInfo.error)
                    ? h('p', { className: 'wsa-hint' }, t(updateInfo.kind === 'npm' ? 'update.checkFailedHint' : 'update.checkFailedHintGit'))
                    : null,
                  updateInfo.available && (updateInfo.tag || updateInfo.version || updateInfo.notes)
                    ? h('div', { className: 'wsa-update-info' },
                        updateInfo.tag || updateInfo.version
                          ? h('p', { className: 'wsa-rowsub' }, `${t('update.newVersion')}: ${updateInfo.kind === 'npm' ? updateInfo.version : updateInfo.tag || `v${updateInfo.version}`}`)
                          : null,
                        updateInfo.notes
                          ? h(React.Fragment, null,
                              h('p', { className: 'wsa-label' }, t(updateInfo.notesSource === 'commits' ? 'update.commitSummary' : 'update.notes')),
                              h('div', { className: 'wsa-update-notes' }, updateInfo.notes))
                          : null)
                    : null,
                  updateInfo.pendingReload
                    ? h('p', { className: 'wsa-notice', role: 'status' }, t('update.pendingReload', {
                        version: updateInfo.pendingReload.installed
                          ? (updateInfo.kind === 'npm' ? updateInfo.pendingReload.installed : updateInfo.pendingReload.installed.slice(0, 12))
                          : t('update.newVersion'),
                      }))
                    : null,
                  updateInfo.checkedAt
                    ? h('p', { className: 'wsa-hint' }, t('update.checkedAt', { time: updateInfo.checkedAt }))
                    : null,
                  h('div', { className: 'wsa-rowhead' },
                    h(Button, {
                      size: 'sm', variant: 'outline', disabled: updating !== null,
                      onClick: () => { void checkUpdate() },
                    }, updating === 'checking' ? t('update.checking') : t('update.check')),
                    h(Button, {
                      size: 'sm', variant: 'primary',
                      disabled: updating !== null || !updateInfo.available || dirty,
                      title: dirty ? t('update.dirty') : undefined,
                      onClick: () => { void applyUpdate() },
                    }, updating === 'applying' ? t('update.applying') : t('update.apply')),
                  ),
                ),
              updateNotice ? h('p', { className: 'wsa-notice', role: 'status' }, updateNotice) : null,
              updateError ? h('p', { className: 'wsa-notice wsa-notice-error', role: 'alert' }, updateError) : null,
            ),
          ))
        const promptsSection = (
          h('section', { className: 'wsa-section' },
            h('h3', { className: 'wsa-heading' }, t('prompts.title')),
            h('p', { className: 'wsa-hint' }, t('prompts.hint')),
            h('div', { className: 'wsa-card' }, ['worker', 'review', 'triage', 'task', 'im', 'release', 'epic'].map(role => {
              const id = makeId(prefix, 'prompt', role)
              const panelId = makeId(prefix, 'prompt', role, 'panel')
              const defaultText = typeof state.defaultPrompts?.[role] === 'string' ? state.defaultPrompts[role] : ''
              const value = form.prompts[role] ?? ''
              const expanded = expandedPrompts.has(role)
              return h('div', { key: role, className: 'wsa-field wsa-field-wide' },
                h('div', { className: 'wsa-rowhead' },
                  h('h4', { className: 'wsa-rowname wsa-rowname-toggle' },
                    h('button', {
                      type: 'button',
                      className: 'wsa-rowtoggle',
                      'aria-expanded': expanded ? 'true' : 'false',
                      'aria-controls': panelId,
                      onClick: () => togglePrompt(role),
                    },
                      h(expanded ? IconChevronDownOutlineRegular : IconChevronRightOutlineRegular, { size: 14, className: 'wsa-chevron' }),
                      h('span', { className: 'wsa-rowtitle' }, t(`prompts.${role}`)),
                      h('span', { className: 'wsa-sr' }, t(expanded ? 'prompts.collapse' : 'prompts.expand')),
                    ),
                  ),
                ),
                h('div', { id: panelId, className: 'wsa-stack', hidden: !expanded },
                  h('div', { className: 'wsa-prompt-tools' },
                    h(Button, {
                      id: `${id}-reset`, size: 'sm', variant: 'outline',
                      disabled: !writable || defaultText === '' || value === defaultText,
                      onClick: () => updatePrompt(role, defaultText),
                    }, t('prompts.reset')),
                  ),
                  textareaInput(id, value, v => updatePrompt(role, v), {
                    placeholder: t('prompts.placeholder'), rows: 5, ariaLabel: t(`prompts.${role}`),
                  }),
                  h('p', { className: 'wsa-hint' }, t(`prompts.${role}Hint`)),
                  h('p', { className: 'wsa-hint' }, t('prompts.variables'),
                    ' · {repository} {baseBranch} {worktreePath} {branch} {runId} {ticketId} {ticketNumber} {ticketTitle} {eventKind}',
                    role === 'im' ? ' {platform} {conversationType} {conversationId} {sender} {replyTargetRef} {text}' : null,
                    role === 'release' ? ' {targetVersion} {targetTag} {currentVersion} {currentTag} {compareUrl}' : null),
                ),
              )
            })),
          ))
        const workspacesSection = (
          h('section', { className: 'wsa-section wsa-config' },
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
                const error = opts.durationMin !== undefined ? durationError(value, opts.durationMin, t)
                  : name === 'host' ? hostError(value, t)
                    : undefined
                const credential = opts.credentialKey ? credentialBadge(row[opts.credentialKey]) : undefined
                if (opts.kind === 'select') {
                  return h(Field, { key: name, id, label, hint, error, wide: opts.wide, credential },
                    selectInput(id, value, opts.options, v => updateRow(index, name, v)))
                }
                return h(Field, { key: name, id, label, hint, error, wide: opts.wide, credential },
                  textInput(id, value, v => updateRow(index, name, v), { placeholder: opts.placeholder, invalid: error !== undefined, type: opts.kind === 'secret' ? 'password' : undefined }))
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
              const key = rowKeys[index]
              const expanded = key !== undefined && expandedRows.has(key)
              const authExpanded = key !== undefined && expandedAuth.has(key)
              const panelId = makeId(rowPrefix, 'panel')
              const authPanelId = makeId(rowPrefix, 'auth-panel')
              const binding = bindingOfPath(row.workspacePath)
              const workspaceId = typeof binding?.workspaceId === 'string' ? binding.workspaceId : ''
              const authGrants = Array.isArray(binding?.grants) ? binding.grants : []
              const workspaceLabel = row.workspacePath === '' ? '' : workspaceTitleOf(row.workspacePath)
              const title = row.repository || row.workspacePath ? `${row.repository || t('workspace.unnamed')} — ${workspaceLabel || t('workspace.unnamed')}` : t('workspace.name', { n: index + 1 })
              const detailsGroup = (label, children) => h('details', null,
                h('summary', null, h(IconChevronRightOutlineRegular, { size: 14, className: 'wsa-chevron' }), label),
                h('div', { className: 'wsa-grid' }, children))
              const switchField = (name, label) => h('div', { className: 'wsa-field' },
                switchRow(makeId(rowPrefix, name), row[name], v => updateRow(index, name, v), label))
              const pathChoices = [{ value: '', label: t('field.workspacePathPlaceholder') }, ...workspaceChoices]
              if (row.workspacePath !== '' && !workspaceTitleByPath.has(row.workspacePath)) {
                pathChoices.push({ value: row.workspacePath, label: t('field.workspacePathMissing', { path: row.workspacePath }) })
              }
              return h('div', { key, className: 'wsa-card' },
                h('div', { className: 'wsa-rowhead' },
                  h('h4', { className: 'wsa-rowname wsa-rowname-toggle' },
                    h('button', {
                      type: 'button',
                      className: 'wsa-rowtoggle',
                      'aria-expanded': expanded ? 'true' : 'false',
                      'aria-controls': panelId,
                      id: makeId(rowPrefix, 'toggle'),
                      onClick: () => toggleRow(key),
                    },
                      h(expanded ? IconChevronDownOutlineRegular : IconChevronRightOutlineRegular, { size: 14, className: 'wsa-chevron' }),
                      h('span', { className: 'wsa-rowtitle' }, title),
                      h('span', { className: 'wsa-sr' }, t(expanded ? 'workspaces.collapse' : 'workspaces.expand')),
                    ),
                  ),
                  h(Button, { size: 'sm', variant: 'ghost', className: 'wsa-danger', disabled: !writable, onClick: () => removeRow(index) }, t('workspaces.remove')),
                ),
                h('div', { id: panelId, className: 'wsa-stack', hidden: !expanded },
                h('div', { className: 'wsa-grid' },
                  field('workspacePath', t('field.workspacePath'), { wide: true, hint: t('field.workspacePathHint'), kind: 'select', options: pathChoices }),
                  field('repository', t('field.repository'), { hint: t('field.repositoryHint'), placeholder: 'owner/name' }),
                  field('forge', t('field.forge'), { kind: 'select', options: FORGES.map(forge => ({ value: forge, label: forge })) }),
                  field('baseBranch', t('field.baseBranch'), {}),
                  field('host', t('field.host'), { hint: t('field.hostHint'), placeholder: 'git.example.com' }),
                ),
                detailsGroup(t('panel.network'), [
                  field('tokenRef', t('field.tokenRef'), { hint: t('field.tokenRefHint'), credentialKey: 'tokenRef', kind: 'secret' }),
                  field('proxyUrl', t('field.proxy'), { hint: t('field.proxyHint'), placeholder: t('field.proxyPlaceholder') }),
                  field('proxyNoProxy', t('field.proxyNoProxy'), { hint: t('field.proxyNoProxyHint'), placeholder: t('field.proxyNoProxyPlaceholder') }),
                ]),
                detailsGroup(t('panel.rules'), [
                  field('triggerLabels', t('field.triggerLabels'), { hint: t('field.triggerLabelsHint') }),
                  field('allowedIdentities', t('field.allowedIdentities'), { hint: t('field.allowedIdentitiesHint') }),
                  switchField('reviewExternalPr', t('field.reviewExternalPr')),
                  switchField('approveExternalIssues', t('field.approveExternalIssues')),
                  field('maxAwaitingApproval', t('field.maxAwaitingApproval'), { hint: t('field.maxAwaitingApprovalHint') }),
                  h('p', { className: 'wsa-hint', style: { gridColumn: '1 / -1' } }, t('field.approveExternalIssuesHint')),
                ]),
                detailsGroup(t('panel.execution'), [
                  field('maxConcurrency', t('field.maxConcurrency'), {}),
                  field('retryLimit', t('field.retryLimit'), {}),
                  field('agentPreset', t('field.agentPreset'), { kind: 'select', options: presetChoices.map(id => ({ value: id, label: id })) }),
                  field('sessionTimeoutMs', t('field.sessionTimeoutMs'), { hint: t('field.sessionTimeoutMsHint'), durationMin: 1 }),
                  field('worktreeDir', t('field.worktreeDir'), {}),
                  h('div', { className: 'wsa-field-wide' }, modelFields),
                ]),
                detailsGroup(t('panel.release'), [
                  switchField('reclaimWorktrees', t('field.reclaimWorktrees')),
                  switchField('release', t('field.release')),
                  h('p', { className: 'wsa-hint', style: { gridColumn: '1 / -1' } }, t('field.releaseHint')),
                ]),
                h('div', { className: 'wsa-section' },
                  h('div', { className: 'wsa-rowhead' },
                    h('div', { style: { flex: '1 1 auto' } }, switchRow(makeId(rowPrefix, 'bot'), row.bot, v => updateRow(index, 'bot', v), t('bot.enable'))),
                    row.bot ? h(Button, { size: 'sm', variant: 'ghost', className: 'wsa-danger', disabled: !writable, onClick: () => updateRow(index, 'bot', false) }, t('field.botRemove')) : null,
                  ),
                  h('p', { className: 'wsa-hint' }, t('bot.hint')),
                  row.bot ? h('div', { className: 'wsa-grid' },
                    field('botId', t('field.botId'), { placeholder: 'my-dingtalk-bot' }),
                    field('botPlatform', t('field.botPlatform'), { kind: 'select', options: PLATFORMS.map(p => ({ value: p, label: p })) }),
                    field('clientId', t(row.botPlatform === 'ilink' ? 'field.clientIdIlink' : 'field.clientId'), { hint: t(`field.platformHint.${row.botPlatform === 'ilink' ? 'ilink' : 'dingtalk'}`) }),
                    field('clientSecret', t(row.botPlatform === 'ilink' ? 'field.clientSecretIlink' : 'field.clientSecret'), { kind: 'secret' }),
                    h('div', { className: 'wsa-field wsa-field-wide' }, switchRow(makeId(rowPrefix, 'botEnabled'), row.botEnabled, v => updateRow(index, 'botEnabled', v), t('field.botEnabled'))),
                    row.botPlatform === 'ilink'
                      ? h(IlinkQrLogin, {
                        id: rowPrefix, call, t, alive,
                        onConfirmed: ({ ilinkBotId, botToken }) => patchRow(index, { clientId: ilinkBotId, clientSecret: botToken }),
                      })
                      : null,
                  ) : null,
                ),
                workspaceId !== ''
                  ? h(AuthorizationSection, {
                    id: rowPrefix, workspaceId, state, authState: authGrants, call, t, alive,
                    expanded: authExpanded, panelId: authPanelId,
                    onToggle: () => { if (key !== undefined) toggleAuth(key) },
                  })
                  : h('p', { className: 'wsa-hint' }, t(status.ready === true ? 'auth.saveFirst' : 'auth.notReady')),
                ),
              )
            }),
          ))

        const tabBar = h('div', { className: 'wsa-tabs', role: 'tablist', 'aria-label': t('title') },
          ['overview', 'workspaces', 'settings'].map(key => h('button', {
            key,
            type: 'button',
            role: 'tab',
            className: 'wsa-tab',
            'aria-selected': tab === key ? 'true' : 'false',
            'data-tab': key,
            onClick: event => {
              setTab(key)
              const main = event?.currentTarget?.closest('.wsa-main')
              if (main) main.scrollTop = 0
            },
          }, t(`tab.${key}`))))

        // Refresh only reads status when the draft is dirty or on Overview, so
        // edits and the revision guarding them survive; a clean form is
        // reloaded together with the model catalog.
        const refresh = async () => {
          setRefreshing(true)
          setRefreshFailed(false)
          try {
            if (dirty || tab === 'overview') await refreshStatus()
            else { await load(); await loadCatalog() }
          } finally {
            if (alive.current) setRefreshing(false)
          }
        }
        const page = h('div', { className: 'wsa-page' },
          h('header', { className: 'wsa-header' },
            h('h2', { className: 'wsa-sr' }, t('title')),
            tabBar,
            h('div', { className: 'wsa-toolbar' },
              h(Button, { variant: 'ghost', className: 'wsa-refresh', disabled: busy, onClick: refresh,
                title: t('refresh'), 'aria-label': t('refresh'), 'aria-busy': refreshing },
                h(IconRefreshOutlineRegular, { size: 18 })),
              tab !== 'settings' ? h(Button, { variant: 'outline', className: 'wsa-add',
                title: t('workspaces.add'), 'aria-label': t('workspaces.add'), onClick: addRow, disabled: !writable || busy },
                h(IconPlusOutlineRegular, { size: 16 }), h('span', { className: 'wsa-add-label' }, t('workspaces.add'))) : null,
            ),
          ),
          refreshFailed ? h('p', { className: 'wsa-error', role: 'alert' }, t('panel.refreshError')) : null,
          !writable ? h('p', { className: 'wsa-notice', role: 'status' }, t('readOnly')) : null,
          saved ? h('p', { className: 'wsa-notice', role: 'status' }, saved === 'runtime' ? t('save.savedLive') : t('save.saved')) : null,
          saveError ? h('div', { className: 'wsa-notice wsa-notice-error', role: 'alert' },
            h('p', { style: { margin: 0 } }, saveError.code === 'superagent/invalid-config' ? t('save.invalid') : t('save.failed', { message: messageOf(saveError) })),
            issueMessages.length > 0 ? h('ul', { className: 'wsa-issues' }, issueMessages.map((message, i) => h('li', { key: i }, message))) : null,
            saveError.code === 'superagent/config-conflict'
              ? h(Button, { size: 'sm', variant: 'outline', style: { marginTop: 8 }, onClick: () => { setPhase('loading'); void load() } }, t('save.reload'))
              : null,
          ) : null,
          tab === 'overview' ? statusSection : null,
          tab === 'workspaces' ? workspacesSection : null,
          tab === 'settings'
            ? h('div', { className: 'wsa-preferences' }, pollSection, autoArchiveSection, promptsSection, updateSection) : null,
          h('div', { className: 'wsa-savebar', hidden: !dirty && !saving },
            h('p', { className: 'wsa-hint', role: 'status' }, dirty ? t('save.dirty') : t('save.clean')),
            h(Button, { size: 'sm', variant: 'outline', disabled: !dirty || saving, onClick: discard }, t('save.discard')),
            h(Button, { size: 'sm', variant: 'primary', disabled: !writable || !dirty || busy, onClick: () => { void save() } },
              saving ? t('save.saving') : t('save.save')),
          ),
        )

        return page
      }
    }

    /** Sidebar row icon: a shield with a check mark. */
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
      // The sidebar row is the only entry: it selects the main panel by the
      // same id. No Session is bound to a workspace configuration page.
      const MainPage = function WorkspaceSuperagentMainPage(props) {
        return h('div', { className: 'wsa-main' }, h(Page, props))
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
    }

    return {
      name: 'workspace-superagent',
      inject: ['slots', 'locale', 'connection', 'remote', 'remote.models'],
      apply,
    }
  },
})
