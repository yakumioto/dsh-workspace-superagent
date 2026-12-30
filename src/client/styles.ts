// @ts-nocheck
/**
 * Stylesheet the plugin injects once as a <style> element. The CSS is moved
 * verbatim from the old browser bundle.
 */

export const css = `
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
