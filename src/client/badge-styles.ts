/**
 * 输入框徽标的样式。
 *
 * 只服务 `TeleAgentComposerBadge`：卡片那边继续用内联样式，这里单独一份是因为
 * 按钮需要 `:hover` / `:disabled`，内联样式表达不了。类名统一 `tagx-` 前缀，
 * 颜色全部走 DSH 主题变量，每个都带兜底值。
 */

const STYLE_ID = 'dsh-teleagent-connect-badge-styles'

export const CSS = {
  root: 'tagx-badge-root',
  icon: 'tagx-icon',
  button: 'tagx-badge-button',
  buttonOpen: 'tagx-badge-button-open',
  panel: 'tagx-panel',
  head: 'tagx-panel-head',
  title: 'tagx-panel-title',
  close: 'tagx-close',
  row: 'tagx-row',
  rowLabel: 'tagx-row-label',
  rowValue: 'tagx-row-value',
  modelBox: 'tagx-model-box',
  modelName: 'tagx-model-name',
  modelMeta: 'tagx-model-meta',
  hint: 'tagx-hint',
  error: 'tagx-error',
  loading: 'tagx-loading',
  foot: 'tagx-panel-foot',
} as const

const RULES = `
.tagx-badge-root { position: relative; display: inline-flex; align-items: center; gap: 6px; }
.tagx-icon { width: 16px; height: 16px; display: block; flex: none; box-sizing: border-box; }
.tagx-badge-button {
  display: inline-flex; align-items: center; justify-content: center;
  height: 24px; width: 24px; padding: 0; border-radius: 5px; cursor: pointer;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #5c5c5c);
  font-size: 12px; font-weight: 500;
}
.tagx-badge-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.14)); }
.tagx-badge-button-open { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.14)); }
.tagx-badge-button:disabled { opacity: .5; cursor: default; }
.tagx-panel {
  position: absolute; bottom: calc(100% + 8px); right: 0; z-index: 40;
  width: 300px; padding: 12px; border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2, #ffffff);
  border: 1px solid var(--dsw-alias-border-l2, #e5e5e5);
  box-shadow: 0 8px 24px rgba(0,0,0,.28);
  color: var(--dsw-alias-label-primary, #1f1f1f);
  font-size: 12px; line-height: 1.5;
}
.tagx-panel-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
.tagx-panel-title { font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary, #1f1f1f); }
.tagx-close {
  border: none; background: transparent; cursor: pointer; padding: 2px 4px; border-radius: 4px;
  color: var(--dsw-alias-label-tertiary, #8c8c8c); font-size: 14px; line-height: 1;
}
.tagx-close:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, #f5f5f5); }
.tagx-close:disabled { opacity: .5; cursor: default; }
.tagx-row { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; padding: 3px 0; }
.tagx-row-label { color: var(--dsw-alias-label-tertiary, #8c8c8c); }
.tagx-row-value { font-weight: 600; text-align: right; word-break: break-all; color: var(--dsw-alias-label-primary, #1f1f1f); }
.tagx-model-box {
  margin-top: 8px; padding: 8px 10px; border-radius: 8px;
  background: var(--dsw-alias-bg-layer-3, #f5f5f5);
}
.tagx-model-name { font-weight: 600; color: var(--dsw-alias-label-primary, #1f1f1f); word-break: break-all; }
.tagx-model-meta { font-size: 11px; color: var(--dsw-alias-label-tertiary, #8c8c8c); margin-top: 2px; }
.tagx-hint { font-size: 11px; color: var(--dsw-alias-label-tertiary, #8c8c8c); margin: 6px 0 0; }
.tagx-error { font-size: 12px; color: var(--dsw-alias-state-error-primary, #c4314b); margin: 0; }
.tagx-loading { font-size: 12px; color: var(--dsw-alias-label-tertiary, #8c8c8c); margin: 0; }
.tagx-panel-foot { margin-top: 8px; font-size: 11px; color: var(--dsw-alias-label-tertiary, #8c8c8c); }
`

let injected = false

/**
 * 注入一次样式；重复调用无副作用。
 *
 * 已存在同名 `<style>` 时**重写内容**而不是直接返回：热重载后模块会重新求值，
 * 但页面里的旧元素还在，直接返回就会让改过的 CSS 一直不生效。
 */
export function ensureBadgeStyles(): void {
  if (injected) return
  if (typeof document === 'undefined') return
  const existing = document.getElementById(STYLE_ID)
  if (existing !== null) {
    if (existing.textContent !== RULES) existing.textContent = RULES
    injected = true
    return
  }
  const element = document.createElement('style')
  element.id = STYLE_ID
  element.textContent = RULES
  document.head.appendChild(element)
  injected = true
}
