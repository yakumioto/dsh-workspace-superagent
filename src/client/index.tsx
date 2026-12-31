/**
 * Browser half of the workspace superagent plugin: the operator configuration
 * page. It edits the plugin's own Config (workspace rows, poll interval) as one
 * complete draft and saves it through the Host's authenticated RPC channel;
 * the Host writes the profile through the Config editor and restarts the
 * plugin. Read-only state comes from the same channel: registered bindings,
 * run counts and whether each credential reference resolves.
 *
 * The plugin registers the configuration page as the `main` panel and a
 * `sidebar.panellist` row; both are registered under the same id, so the row
 * selects the panel. `scripts/build.mjs` wraps this module in the
 * `window.__ModuleLoader__.load({ id, factory })` shell the host executes.
 *
 * @module @yakumioto/dsh-workspace-superagent/client
 */

import { createElement as h } from 'react'

import { NS, PANEL_ID } from './constants.ts'

import { en } from './i18n/en.ts'
import { zh } from './i18n/zh.ts'
import { css } from './styles.ts'

import { makePage } from './page.tsx'
import { NavIcon } from './components/nav-icon.tsx'
import type { ClientContext, PanelProps } from './types.ts'

function apply(ctx: ClientContext): void {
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
  const MainPage = function WorkspaceSuperagentMainPage(props: PanelProps) {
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

export { apply }
export const inject = ['slots', 'locale', 'connection', 'remote', 'remote.models']
export const name = 'workspace-superagent'
