// 配置编辑器的 Client 半区:全页遮罩模态框、左栏配置清单、右栏详情。
// client.js 只调用本文件导出的几个接线点(见回报里的接线说明),本文件不改 client.js。
//
// 契约:
//   - 样式注入自带 data-plugin(宿主 claimStyles 按此归属)
//   - 打开期间全页遮罩、阻止遮罩外交互:面板被盖住,不响应运行事件
//   - 显式保存才写盘;取消一次都不写
//   - 关闭后按编辑器绑定的工作区只做「一次读取」的第 2、3 步(不重置日志视图)
//   - placeholder 与目标下拉只作输入提示与限选:目标只能取现存目标,合法性仍由保存校验兜底

import {
  ENV_EDITOR_HELP,
  ENV_EDITOR_LABEL,
  HOOKS_HELP,
  NEW_DRAFT_KEY,
  NO_SELECTION_TEXT,
  SAVE_ACTION,
  applyEdit,
  cancelEditor,
  confirmOverwriteText,
  draftOf,
  environmentOf,
  fieldErrorOf,
  groupSections,
  linesToArgs,
  newDraft,
  openedState,
  payloadOfDraft,
  rebuildPromptOf,
  rowOf,
  saveAsVisible,
  saveFailureOf,
  selectionAfterSave,
} from './editor-page.js'
import { SELECTED_CONFLICT_HINT, isEditorBase, registerConflict, reloadOnly, resetConflicts } from './editor-util.js'
import { WINDOWS_ENGINES } from './client-docker-servers.js'
import { ORDER_STEP } from './lib/order.mjs'
import { validateReadiness } from './model/readiness.js'

export const PACKAGE_NAME = '@mzzsfy/dsh-run-dashboard'
export const STYLE_ID = 'rd-editor-style'
export const OVERLAY_ATTR = 'data-dsh-run-dashboard-editor'

const CSS = `
/* 颜色槽位跟随宿主主题。 */
.rd-editor-overlay, .rd-editor-overlay * {
  --rd-bg-panel: var(--dsw-alias-bg-layer-1);
  --rd-bg-subtle: var(--dsw-alias-bg-layer-2);
  --rd-bg-hover: var(--dsw-alias-interactive-bg-hover);
  --rd-bg-selected: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent);
  --rd-line: var(--dsw-alias-border-l2);
  --rd-line-soft: var(--dsw-alias-border-l1);
  --rd-text: var(--dsw-alias-label-primary);
  --rd-text-2: var(--dsw-alias-label-secondary);
  --rd-text-3: var(--dsw-alias-label-tertiary);
  --rd-accent: var(--dsw-alias-brand-primary);
  --rd-err: var(--dsw-alias-state-error-primary);
  --rd-warn: var(--dsw-alias-state-warn-primary);
  --rd-shadow-overlay: var(--dsw-shadow-lv3);
}
.rd-editor-overlay {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 32%, transparent);
}
.rd-editor, .rd-editor *, .rd-editor *::before, .rd-editor *::after { box-sizing: border-box; }
.rd-editor {
  position: relative;
  display: flex;
  width: min(920px, calc(100vw - 32px));
  height: min(680px, calc(100vh - 32px));
  background: var(--rd-bg-panel);
  color: var(--rd-text);
  border: 1px solid var(--rd-line);
  border-radius: var(--dsw-radius-md);
  box-shadow: var(--rd-shadow-overlay);
  overflow: hidden;
  font-size: 13px;
  line-height: 20px;
}
.rd-editor__left {
  width: clamp(218px, 27%, 252px);
  flex: 0 0 auto;
  border-right: 1px solid var(--rd-line);
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  background: var(--dsw-alias-bg-module-platform);
  overflow-x: hidden;
  gap: 2px;
}
.rd-editor__right {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
}
.rd-editor__head {
  display: flex;
  align-items: center;
  gap: 2px;
  height: 52px;
  padding: 0 8px 0 16px;
  position: sticky;
  top: 0;
  z-index: 3;
  background: inherit;
  margin-bottom: 6px;
  border-bottom: 1px solid var(--rd-line);
  flex: 0 0 auto;
}
.rd-editor__title { font-weight: 600; font-size: 14px; flex: 1 1 auto; }
.rd-editor__group { padding: 6px 10px 2px; font-size: 11px; font-weight: 500; color: var(--rd-text-3); }
.rd-editor__config-search {
  position: sticky;
  top: 52px;
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 4px;
  margin: 0 8px 4px;
  padding: 2px 0 4px;
  background: var(--dsw-alias-bg-module-platform);
}
.rd-editor__config-search-input { flex: 1 1 auto; }
.rd-editor__config-search-input::-webkit-search-cancel-button { display: none; }
.rd-editor__config-search-clear {
  flex: none;
  display: inline-grid;
  place-items: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--rd-text-3);
  cursor: pointer;
}
.rd-editor__config-search-clear:hover { background: var(--rd-bg-hover); color: var(--rd-text); }
.rd-editor__config-search-clear:focus-visible { outline: 2px solid var(--rd-accent); outline-offset: 0; }
.rd-editor__config-search-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 16px 12px;
  color: var(--rd-text-3);
  font-size: 12px;
  text-align: center;
}
.rd-editor__row {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 36px;
  flex-shrink: 0;
  padding: 0 8px;
  margin-inline: 8px;
  cursor: pointer;
  border: none;
  background: transparent;
  text-align: left;
  min-width: 0;
  color: inherit;
  font: inherit;
  border-radius: var(--dsw-radius-sm);
}
.rd-editor__row:not(.rd-editor__row--selected):hover { background: var(--rd-bg-hover); }
.rd-editor__row--selected { background: var(--rd-bg-selected); font-weight: 600; box-shadow: inset 2px 0 var(--rd-accent); }
.rd-editor__row:not([draggable=true]) .rd-editor__drag-handle { visibility: hidden; }
.rd-editor__row .rd-editor__row-label { height: 100%; }
.rd-editor__row--hidden .rd-editor__row-label { color: var(--rd-text-2); font-style: italic; }
.rd-editor__hidden { display: flex; color: var(--rd-text-2); }
.rd-editor__drag-handle { display: grid; align-items: center; flex: 0 0 12px; height: 16px; color: var(--rd-text-3); cursor: grab; }
.rd-editor__drag-handle::before {
  content: '';
  height: 2px;
  border-radius: 999px;
  background: currentColor;
  box-shadow: 0 -4px currentColor, 0 4px currentColor;
}
.rd-editor__row:hover .rd-editor__drag-handle { color: var(--rd-text-2); }
.rd-editor__drag-handle:active { cursor: grabbing; }
.rd-editor__row-label { border: 0; background: none; padding: 0; font: inherit; color: inherit; text-align: left; min-width: 0; flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; }
.rd-editor__detail-head { display: flex; align-items: center; gap: 4px; padding: 0 16px 0 20px; height: 52px; position: sticky; top: 0; z-index: 2; background: var(--rd-bg-panel); border-bottom: 1px solid var(--rd-line); }
.rd-editor__detail-title { font-weight: 600; font-size: 16px; flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rd-editor :is(.rd-editor__head,.rd-editor__detail-head) .rd-icon-button { display: inline-grid; place-items: center; width: 30px; height: 30px; padding: 0; border: 0; border-radius: var(--dsw-radius-sm); cursor: pointer; background: transparent; color: var(--rd-text-2); font: inherit; line-height: 1; flex: none; }
.rd-editor .rd-icon-button:enabled:is(:hover,[aria-expanded=true]) { background: var(--rd-bg-hover); color: var(--rd-text); }
.rd-editor .rd-icon-button:disabled { opacity: .4; cursor: not-allowed; }
.rd-editor .rd-icon-button[data-editor-action=delete]:enabled:hover { color: var(--rd-err); background: var(--dsw-alias-interactive-bg-hover-danger); }
.rd-editor__more svg { stroke-width: 2.5; }
.rd-editor :is(button,summary):focus-visible { outline: 2px solid var(--rd-accent); outline-offset: -2px; }
.rd-editor__more-menu { position: absolute; right: 52px; top: 44px; z-index: 2; min-width: 132px; padding: 4px; display: flex; flex-direction: column; background: var(--rd-bg-panel); border: 1px solid var(--rd-line); border-radius: var(--dsw-radius-md); box-shadow: var(--rd-shadow-overlay); }
.rd-editor__head .rd-editor__more-menu { right: 8px; width: min(156px, calc(100% - 16px)); max-height: calc(100dvh - 96px); overflow-y: auto; }
.rd-editor__more-menu button { display: flex; align-items: center; gap: 8px; min-height: 32px; text-align: left; padding: 6px 8px; font: inherit; border: 0; background: transparent; color: var(--rd-text); cursor: pointer; border-radius: var(--dsw-radius-sm); }
.rd-editor__more-menu button:enabled:is(:hover,:focus-visible) { background: var(--rd-bg-hover); }
.rd-editor__more-menu button:disabled { opacity: .45; cursor: not-allowed; }
.rd-editor__more-menu [data-action=delete] { color: var(--rd-err); margin-top: 4px; border-top: 1px solid var(--rd-line); }
.rd-editor__shade { position: absolute; inset: 0; z-index: 4; display: grid; place-items: center; background: color-mix(in srgb, var(--rd-text) 20%, transparent); padding: 16px; }
.rd-editor__delete { display: grid; gap: 12px; width: min(360px, 100%); max-height: 100%; overflow: auto; min-width: 0; padding: 20px; background: var(--rd-bg-panel); border: 1px solid var(--rd-line); border-radius: var(--dsw-radius-md); box-shadow: var(--rd-shadow-overlay); overflow-wrap: anywhere; }
.rd-editor__delete strong { font-size: 16px; }
.rd-editor__delete.rd-editor__leave { width: min(420px, 100%); }
.rd-editor__leave .rd-editor__discard { color: var(--rd-err); border-color: transparent; }
.rd-editor__leave .rd-editor__discard:hover:enabled { background: var(--dsw-alias-interactive-bg-hover-danger); }
.rd-editor__delete .rd-editor-close-confirm:enabled, .rd-editor__delete .rd-editor-close-confirm:hover:enabled { background: var(--rd-err); color: var(--dsw-alias-bg-base); border-color: transparent; }
.rd-editor__delete #rd-delete-note { color: var(--rd-text-2); }
.rd-editor__delete .rd-button { min-height: 32px; padding-inline: 14px; }
.rd-editor__delete [data-role=editor-delete-confirm] { color: var(--rd-err); border-color: currentColor; }
.rd-editor__delete [data-role=editor-delete-confirm]:hover:enabled { background: var(--dsw-alias-interactive-bg-hover-danger); }
.rd-editor__section { padding: 16px 20px; border-bottom: 1px solid var(--rd-line); }
.rd-editor__section-title { font-weight: 600; font-size: 14px; margin-bottom: 8px; color: var(--rd-text); }
.rd-editor__field { display: flex; flex-direction: column; gap: 4px; margin: 0; }
.rd-editor__field-label { font-size: 13px; color: var(--rd-text); }
.rd-editor__field-help { font-size: 12px; color: var(--rd-text-2); line-height: 18px; }
.rd-editor__section:not([data-section=task]) > .rd-editor__field { margin-top: 12px; }
.rd-editor__section[data-section=task] { display: grid; gap: 12px; grid-template-columns: minmax(0,1fr); }
.rd-editor__section[data-section=task] > .rd-editor__field-help { margin-top: -8px; }
.rd-editor__input, .rd-editor__textarea, .rd-editor__select {
  font: inherit;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm);
  background: var(--rd-bg-panel);
  color: var(--rd-text);
}
.rd-editor__textarea { resize: vertical; font-family: var(--ds-font-family-code); }
.rd-editor__input:focus-visible, .rd-editor__textarea:focus-visible, .rd-editor__select:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary);
  border-color: var(--rd-accent);
}
.rd-editor__field--invalid:not(.rd-editor__env) .rd-editor__input,
.rd-editor__env [aria-invalid=true],
.rd-editor__field--invalid .rd-editor__textarea,
.rd-editor__field--invalid .rd-editor__select { border-color: var(--rd-err); }
.rd-editor__field-error { color: var(--rd-text); font-size: 12px; line-height: 18px; border-inline-start: 2px solid var(--rd-err); padding-inline-start: 8px; }
.rd-editor__env-head, .rd-editor__env-add { display: flex; align-items: center; gap: 4px; }
.rd-editor__env-head { justify-content: space-between; }
.rd-editor__env-mode, .rd-editor__env-add { padding: 0 4px; background: transparent; color: var(--rd-accent); border: 0; font: inherit; min-height: 26px; border-radius: var(--dsw-radius-sm); cursor: pointer; }
.rd-editor__env :is(button:hover:enabled,button:focus-visible) { background: var(--rd-bg-hover); }
.rd-editor__env button:disabled { opacity: .5; cursor: not-allowed; }
.rd-editor__env-row { display: grid; grid-template-columns: minmax(0,2fr) auto minmax(0,3fr) 30px; align-items: center; gap: 6px; margin-bottom: 4px; color: var(--rd-text-2); }
.rd-editor__env-row .rd-icon-button { display: grid; place-items: center; width: 30px; height: 30px; padding: 0; background: transparent; color: inherit; border: 0; border-radius: var(--dsw-radius-sm); cursor: pointer; }
.rd-editor__env-row .rd-icon-button:enabled:hover { color: var(--rd-err); }
.rd-editor__env-row input { font-family: var(--ds-font-family-code); }
.rd-editor__env-row .rd-editor__field-error { grid-column: 1 / -1; }
.rd-editor__env .rd-editor__field-error { white-space: pre-line; }
.rd-editor__scan-empty > [role=status] { flex-basis: 100%; }
.rd-editor__scan-empty .rd-button { min-height: 32px; padding-inline: 14px; }
.rd-editor__banner {
  padding: 8px 12px;
  background: color-mix(in srgb, var(--rd-warn) 12%, transparent);
  color: var(--rd-text);
  border-bottom: 1px solid color-mix(in srgb, var(--rd-warn) 45%, transparent);
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}
.rd-editor__banner--error {
  background: color-mix(in srgb, var(--rd-err) 8%, transparent);
  color: var(--rd-text);
  border-bottom-color: color-mix(in srgb, var(--rd-err) 45%, transparent);
}
/* 横幅文案可换行:覆盖后果是逐条明示的多句,不能被按钮挤成一行 */
.rd-editor__banner-text { white-space: pre-line; flex: 1 1 100%; }
.rd-editor__banner-action { flex: 0 0 auto; }
.rd-editor__foot {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
  padding: 10px 12px;
  border-top: 1px solid var(--rd-line-soft);
}
.rd-button[disabled] { opacity: 0.45; cursor: not-allowed; }
.rd-editor__right, .rd-editor__field, .rd-editor__section { min-width: 0; min-height: 0; }
.rd-editor__right { overflow-wrap: anywhere; scroll-padding-block: 64px 72px; overscroll-behavior: contain; }
.rd-editor__right > * { flex-shrink: 0; }
.rd-editor__switch { display: none; }
.rd-editor__title { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.rd-editor summary { cursor: pointer; }
.rd-editor details:not([open]) summary { margin-bottom: 0; }
.rd-editor__field:has(input[type=checkbox]) { flex-direction: row; align-items: center; }
.rd-editor :is(input:not([type=checkbox]), textarea, select) { width: 100%; min-width: 0; max-width: 100%; min-height: 32px; padding: 4px 8px; font-size: 13px; }
.rd-editor__foot { position: sticky; bottom: 0; margin-top: auto; background: var(--rd-bg-panel); z-index: 1; }
.rd-editor__foot[hidden] { visibility: hidden; }
.rd-editor__foot .rd-button { min-height: 32px; min-width: 76px; padding-inline: 16px; }
.rd-editor-duplicate { order: -1; margin-inline-end: auto; }
@media (max-width: 700px) {
  .rd-editor { flex-direction: column; width: 100%; height: 100%; max-height: 100dvh; border: 0; border-radius: 0; }
  .rd-editor__left { width: 100%; border: 0; overflow: visible; }
  .rd-editor__head { height: 48px; padding-inline: 12px; }
  .rd-editor__config-search { display: none; }
  .rd-editor__config-search-empty { display: none; }
  .rd-editor__row, .rd-editor__switch + .rd-editor__title { display: none; }
  .rd-editor__section[data-section=task] { grid-template-columns: minmax(0,1fr); }
  .rd-editor__head { margin-bottom: 0; }
  .rd-editor__switch { display: block; flex: 1; background: transparent; color: var(--rd-text); border: 0; }
  .rd-editor__section { padding: 12px 16px; }
  .rd-editor__field-label { font-size: 13px; }
  .rd-editor :is(input:not([type=checkbox]), textarea, select) { font-size: 16px; min-height: 40px; }
  .rd-editor .rd-button { min-height: 38px; }
  .rd-editor__foot { padding-bottom: max(10px,env(safe-area-inset-bottom)); }
}
`

// 样式注入必须自带 data-plugin:宿主 claimStyles 按此归属,缺标记会被别的插件误收
export function ensureEditorStyle(doc) {
  if (doc === null || doc === undefined) return
  const existing = doc.getElementById(STYLE_ID)
  if (existing !== null) {
    existing.setAttribute('data-plugin', PACKAGE_NAME)
    return
  }
  const style = doc.createElement('style')
  style.id = STYLE_ID
  style.setAttribute('data-plugin', PACKAGE_NAME)
  style.textContent = CSS
  doc.head.appendChild(style)
}

export const removeEditorStyle = (doc) => {
  doc?.getElementById?.(STYLE_ID)?.remove?.()
}

// 遮罩层:一棵挂在 document.body 下的独立树,盖住整页;遮罩之外的点击一律吃掉
export function mountOverlay(doc) {
  const host = doc.createElement('div')
  host.setAttribute(OVERLAY_ATTR, '')
  host.className = 'rd-editor-overlay'
  doc.body.appendChild(host)
  return host
}

export function unmountOverlay(host) {
  if (host !== null && host !== undefined && typeof host.remove === 'function') host.remove()
}

// ---------- 打开 ----------

/**
 * 打开配置编辑器。参数:
 *   entry      'empty-state' | 'toolbar' | 'manage'
 *   configId   看板当前选中的本工作区配置
 *   request    (path, init) => Promise<object>,由 client.js 给(带会话头的 fetchJson)
 * 返回 { ok, state } 或 { ok:false, code, hover }
 */
export async function openConfigEditor({ entry, configId, request }) {
  const payload = await request('/editor')
  if (payload?.ok !== true) {
    return { ok: false, code: payload?.code ?? 'internal', reason: payload?.reason ?? null, message: payload?.message }
  }
  const state = openedState(payload, { mode: entry === 'manage' ? 'edit' : 'create' })
  // 纯层不认设置损坏标记:目标建议要靠它区分「列表为空」与「读不出来」
  const withSettings = { ...state, hostPlatform: payload.hostPlatform, settingsCorrupted: payload.settingsCorrupted === true }
  if (entry === 'manage') {
    withSettings.selectedId = state.drafts.has(configId) ? configId : state.drafts.keys().next().value ?? null
  }
  return { ok: true, state: withSettings }
}

// 取消:丢弃草稿,一次都不写盘
export function cancelEditing(state) {
  return { state: cancelEditor(state), written: false }
}

// 重新加载:丢弃草稿、冲突轮次清零(退出前由调用方接回重载)
export function reloadEditor(state) {
  return { ...state, conflict: resetConflicts() }
}

// ---------- 保存 ----------

/**
 * 保存。action 是保存的最终动作(新建 / 修改已有 / 另存为新配置)。
 * 成功:{ ok:true, result, revision, selection, close:true }
 * 失败:{ ok:false, failure }:字段级错误标红但编辑器不锁死;not-found 给「另存为新配置」
 */
export async function submitSave({ state, request, action, overwrite = false }) {
  const draft = state.drafts.get(state.selectedId) ?? null
  if (draft === null) return { ok: false, failure: { kind: 'field', parameter: 'label', reason: 'empty', locked: false } }
  const mode = action === SAVE_ACTION.SAVE_AS ? 'save-as' : action === SAVE_ACTION.CREATE ? 'create' : 'update'
  const configuration = payloadOfDraft(draft)
  if (configuration === null) return { ok: false, failure: saveFailureOf({ code: 'config/invalid', parameter: 'options.env', reason: 'invalid-env-lines' }) }
  const readiness = validateReadiness(configuration.readiness)
  if (!readiness.ok) return { ok: false, failure: saveFailureOf({ code: 'config/invalid', parameter: readiness.field, reason: readiness.reason }) }
  if (mode === 'save-as') delete configuration.configId
  const stored = state.configs?.find(item => item.configId === draft.configId)
  // 批量排序优先于单条配置。两种输入只提交一个值，不修改放弃表单时要用的拖动结果。
  const orders = mode === 'save-as' ? undefined : state.orders?.map(item => item.configId === draft.configId && draft.order != null ? { ...item, order: draft.order } : item)
  if (draft.order != null && (mode === 'save-as' || (draft.order !== stored?.order && !orders?.some(item => item.configId === draft.configId)))) configuration.order = draft.order
  // 更新时省略字段表示保留旧值，改回通用命令或解除实例必须显式清空。
  if (mode === 'update') {
    if (stored?.sdkProfileId && !draft.sdkProfileId) configuration.sdkProfileId = null
    if (draft.sdkId === null || (stored?.sdkId && configuration.sdkId === undefined)) configuration.sdkId = null
  }
  const result = await request('/editor/save', {
    method: 'POST',
    body: JSON.stringify({
      mode,
      configuration,
      orders,
      base: state.base,
      missingConfigId: mode === 'save-as' ? draft.configId : undefined,
      overwrite,
    }),
  })
  if (result?.ok !== true) return { ok: false, result, failure: saveFailureOf(result) }
  return {
    ok: true,
    result,
    revision: result.revision,
    selection: selectionAfterSave({ action, configId: result.configId, plan: null }),
    // 保存成功后模态框关闭(另存为也关闭:原对象已删,新对象已建)
    close: true,
  }
}

// 复核快照只授权本条草稿的这次明确覆盖，不能改变普通保存、复制和删除的基准。
export async function submitOverwrite({ state, request }) {
  const review = state.banner?.review
  if (!canOverwrite(state)) {
    return { ok: false, failure: { kind: 'internal', text: '覆盖确认已失效，请重新加载。' } }
  }
  const existing = new Set(review.base.ledger.configs.map(item => item.configId))
  const orders = state.orders?.filter(item => existing.has(item.configId))
  return submitSave({ state: { ...state, orders, base: review.base }, request, action: review.action, overwrite: true })
}

// 复制:立即写盘,不改变选择
export async function submitDuplicate({ state, request, configId }) {
  let result
  try {
    result = await request('/editor/duplicate', { method: 'POST', body: JSON.stringify({ configId, base: state.base }) })
  } catch {
    // 服务端可能已提交，不能继续沿用旧基准或自动重试。
    result = null
  }
  if (result?.ok === true && result.config?.configId && isEditorBase(result.base)) return { ok: true, result }
  const inconsistent = result?.inconsistent || result?.restoreFailed || result?.keptExternal
  if (result?.ok === false && !inconsistent) {
    const text = ['config/conflict', 'config/externally-modified'].includes(result.code)
      ? '配置已在其他地方修改，未复制。请先保留草稿内容，再重新打开编辑器。'
      : '复制失败，请重新打开编辑器后再试。'
    return { ok: false, result, failure: { kind: 'duplicate', text } }
  }
  const reason = inconsistent ? '复制未完成，任务和配置可能不一致'
    : result?.ok === true ? '配置已复制，但无法确认最新内容' : '无法确认复制结果'
  return { ok: false, readOnly: true, failure: { kind: 'duplicate', text: `${reason}。请先复制草稿内容，再重新打开编辑器核对。` } }
}

// 重建任务文件:二次确认之后才调用
export async function submitRebuild({ request }) {
  return request('/tasks/rebuild', { method: 'POST', body: JSON.stringify({ confirm: true }) })
}

// ---------- 结构描述 ----------

// 各编辑字段的建议文案:只提示形态,不替用户造值;键与视图字段一致
export const FIELD_PLACEHOLDER = Object.freeze({
  label: '如 dev-server',
  command: '输入或粘贴命令',
  args: '用空格分隔，含空格的参数用双引号括起',
  'options.cwd': '留空用工作区根',
  'options.env': '一行一个 KEY=VALUE',
  group: '留空为未分组',
  order: '留空排在列表末尾',
})

// 目标字段的文案按状态取,互斥顺序:损坏 > 占位/已删 > 空列表 > 常规
export const TARGET_PLACEHOLDER = Object.freeze({
  PICK: '本机 · 系统环境',
  EMPTY: '本机 · 系统环境',
  SETTINGS_CORRUPTED: '全局设置不可用，目标列表为空',
  RESELECT: '本机 · 系统环境',
})

// 这些不可运行原因都指向「目标本身没了」,要求重选现存目标
const UNAVAILABLE_TARGET_REASONS = new Set(['placeholder', 'target-deleted'])

const selectedConfigOf = (state) => {
  if (state === null || state === undefined || state.selectedId === null || state.selectedId === undefined) return null
  return (state.configs ?? []).find((config) => config.configId === state.selectedId) ?? null
}

// 目标建议:现存目标原样给出,value 是写入草稿的 targetId;损坏或空列表给空数组,不让用户猜 ID
export function targetSuggestionsOf(state) {
  const targets = state?.settingsCorrupted === true ? [] : state?.targets ?? []
  const windowsHost = state?.hostPlatform === 'win32'
  return targets
    .filter((target) => typeof target?.targetId === 'string' && target.targetId !== '')
    .filter(target => windowsHost || !['wslc', 'docker-wsl'].includes(target.type))
    .map((target) => {
      const engine = windowsHost ? WINDOWS_ENGINES.find(item => item.type === target.type) : null
      const kind = engine?.label ?? { local: '本机', 'wsl-bare': 'WSL', ssh: 'SSH 主机', 'docker-local': 'Docker', 'docker-remote': '远程 Docker' }[target.type] ?? '其他环境'
      const sdk = state.sdks?.find(item => item.sdkId === target.sdkId)
      const generated = `${target.type}-${target.targetId.slice(0, 6)}`
      const name = target.name !== target.targetId && target.name !== generated ? target.name : ''
      const parts = [name, kind, target.distro, target.endpoint ?? target.sshHost, target.image, target.sshHost && target.cwd, sdk?.name].filter(Boolean)
      return {
        value: target.targetId,
        label: [...new Set(parts)].join(' · '),
      }
  })
}

// 字段的建议文案:目标按状态算,其余查表;未知字段返回 null,视图就不挂 placeholder
export function placeholderOf(field, state = null) {
  if (field === 'order' && state?.mode === 'edit') return '留空保留当前顺序'
  if (field !== 'targetId') return FIELD_PLACEHOLDER[field] ?? null
  if (state?.settingsCorrupted === true) return TARGET_PLACEHOLDER.SETTINGS_CORRUPTED
  const selected = selectedConfigOf(state)
  if (selected !== null && selected.runnable === false && UNAVAILABLE_TARGET_REASONS.has(selected.reason)) return TARGET_PLACEHOLDER.RESELECT
  if (targetSuggestionsOf(state).length === 0) return TARGET_PLACEHOLDER.EMPTY
  return TARGET_PLACEHOLDER.PICK
}

// 目标字段的状态接线:文案与建议在这里补,fieldSectionsOf 拿不到 state
const sectionsWithTargetWiring = (sections, state) =>
  sections.map((section) => (section.kind !== 'target' ? section : {
    ...section,
    fields: section.fields.map((field) => (field.key !== 'targetId' ? field : {
      ...field,
      placeholder: placeholderOf('targetId', state),
      suggestions: targetSuggestionsOf(state),
    })),
  }))

// 编辑器结构:组件照着渲染。这里不装 React,便于在不带宿主的环境里核对结构
export function editorLayoutOf(state) {
  const sections = groupSections({ configs: state.configs, groups: state.groups })
  const rows = sections.sections.map((section) =>
    section.kind === 'group'
      ? { kind: 'group', label: section.name, rows: section.members.map(rowOf) }
      : { kind: 'row', row: rowOf(section.config) },
  )
  const selected = state.selectedId === null ? null : state.configs.find((item) => item.configId === state.selectedId) ?? null
  return {
    overlay: true,
    modal: true,
    // 打开期间全页遮罩:面板上的重新加载、运行事件都不可达
    blocksOutside: true,
    title: selected === null ? '新建配置' : '编辑配置',
    left: { sections: rows },
    right: {
      empty: selected === null,
      emptyText: NO_SELECTION_TEXT,
      sections: selected === null ? [] : sectionsWithTargetWiring(fieldSectionsOf(selected), state),
      envEditor: { label: ENV_EDITOR_LABEL, help: ENV_EDITOR_HELP },
    },
    banner: state.banner ?? null,
    fieldError: fieldErrorOf(state.saveError),
    saveAs: saveAsVisible(state),
    rebuild: rebuildPromptOf(state),
    actions: { run: false, restart: false, openLog: false, deleteInList: true },
  }
}

// 右栏的分区结构:字段与帮助文案集中在这里,组件只照着渲染
export function fieldSectionsOf(config) {
  const env = config.options?.env ?? {}
  return [
    {
      kind: 'task',
      title: '任务',
      fields: [
        { key: 'label', label: '显示名称', kind: 'text', placeholder: placeholderOf('label') },
        { key: 'command', label: '命令', kind: 'text', placeholder: placeholderOf('command') },
        { key: 'args', label: '参数', kind: 'lines', value: linesToArgs(config.args), placeholder: placeholderOf('args') },
        { key: 'cwd', label: '工作目录', kind: 'text', value: config.options?.cwd ?? '', placeholder: placeholderOf('options.cwd') },
      ],
      // 命令在 VS Code 里被改过:提示保存会按这里的值写回
      notice: config.templateOverride ? { field: 'command', text: TEMPLATE_OVERRIDE_TEXT }
        : config.reviewNotice?.reason === 'command-changed' ? { field: 'command', text: '命令在 VS Code 里被改过，保存会按这里的值写回' } : null,
    },
    {
      kind: 'env',
      title: ENV_EDITOR_LABEL,
      help: ENV_EDITOR_HELP,
      items: Object.keys(env).sort().map((key) => ({ key, value: env[key] })),
    },
    {
      kind: 'target',
      title: '运行目标',
      fields: [{ key: 'targetId', label: '目标', kind: 'select', value: config.targetId ?? '' }],
      // 不可运行的原因写在这里:目标已删除、SDK 不可用、占位目标、全局设置损坏
      notice: config.runnable === false ? { reason: config.reason, failureStage: config.failureStage ?? null } : null,
    },
    {
      kind: 'list',
      title: '列表',
      fields: [
        { key: 'group', label: '分组', kind: 'text', value: config.group ?? '', placeholder: placeholderOf('group') },
        { key: 'hidden', label: '隐藏', kind: 'toggle', value: config.hidden === true },
      ],
    },
    {
      kind: 'lifecycle',
      title: '启动前步骤',
      help: HOOKS_HELP,
      fields: [{ key: 'hooks', label: '启动前步骤', kind: 'hooks', value: config.hooks ?? [] }],
    },
  ]
}

// 工具栏上的按钮:保存、取消、复制、另存为该配置;没有运行与日志
export function toolbarOf(state) {
  return {
    save: { label: '保存', disabled: state.readOnly === true },
    cancel: { label: '取消', disabled: false },
    duplicate: { label: '复制', disabled: state.readOnly === true || state.selectedId === null },
    saveAs: saveAsVisible(state) ? { label: '另存为新配置', disabled: state.readOnly === true } : null,
    rebuild: rebuildPromptOf(state) === null ? null : { label: '重建任务文件', disabled: state.readOnly === true },
    run: null,
    openLog: null,
  }
}

// 放弃表单时保留尚未提交的拖动结果。
function originalDraft(state) {
  const draft = draftOf(state.configs.find(item => item.configId === state.selectedId))
  draft.order = state.orders?.find(item => item.configId === state.selectedId)?.order ?? draft.order
  return draft
}

const draftText = draft => JSON.stringify({
  ...draft, targetId: draft.targetId || '', sdkId: draft.sdkId ?? null,
  envLines: draft.envLines.filter(row => row.key || row.value),
})

function updatedDrafts(state) {
  const selected = state.drafts.get(state.selectedId)
  const draftDirty = !!selected && draftText(selected) !== draftText(originalDraft(state))
  return { ...state, importSuccess: 0, draftDirty, dirty: draftDirty || Boolean(state.orders?.length) }
}

export function editDraft(state, configId, patch) {
  const draft = state.selectedId === configId ? state.drafts.get(configId) : undefined
  if (draft === undefined) return state
  const edited = applyEdit(draft, patch)
  const next = updatedDrafts({ ...state, drafts: new Map(state.drafts).set(configId, edited) })
  if (state.saveError?.reason === 'invalid-env-lines' && !environmentOf(edited.envLines).errors.size) next.saveError = null
  return next
}

export function orderDrafts(state, ids) {
  const drafts = new Map()
  const orders = []
  for (const id of ids) {
    const draft = state.drafts.get(id)
    if (draft.configId == null) drafts.set(id, draft)
    else {
      const order = (orders.length + 1) * ORDER_STEP
      orders.push({ configId: id, order })
      drafts.set(id, { ...draft, order })
    }
  }
  return updatedDrafts({ ...state, drafts, orders })
}

export function switchDraft(state, selectedId) {
  const drafts = new Map(state.drafts)
  if (state.selectedId === NEW_DRAFT_KEY) drafts.delete(NEW_DRAFT_KEY)
  else if (state.selectedId != null) drafts.set(state.selectedId, originalDraft(state))
  const creating = selectedId === NEW_DRAFT_KEY
  if (creating) drafts.set(selectedId, newDraft())
  if (!drafts.has(selectedId)) return state
  return {
    ...state, drafts, selectedId, mode: creating ? 'create' : 'edit',
    draftDirty: false, dirty: Boolean(state.orders?.length), importSuccess: 0,
    saveError: state.readOnly ? state.saveError : null, conflict: resetConflicts(), banner: null,
  }
}

// 拖动的落点:编辑器里的顺序调整和其他字段一样随保存写盘,取消一并放弃
export function reorderDraft(configs, configId, toIndex) {
  const list = [...configs]
  const from = list.findIndex((item) => item.configId === configId)
  if (from < 0 || toIndex < 0 || toIndex >= list.length) return list
  const [moved] = list.splice(from, 1)
  list.splice(toIndex, 0, moved)
  return list.map((item, index) => ({ ...item, order: index }))
}

// ---------- 横幅(保存结果与外部修改) ----------

export const TEMPLATE_OVERRIDE_TEXT = '模板生成的命令或参数与 VS Code 任务不同。看板按模板运行，保存时会把模板结果写回任务。'

function canOverwrite(state) {
  const review = state.banner?.review
  return isEditorBase(review?.base) && review.selectedId === state.selectedId && !reloadOnly(state.conflict)
}

/**
 * 编辑器右栏顶上那一条横幅:一次只挂一条。
 * 保存失败按 kind 取文案与出口;冲突只显示横幅这一条(r24 L119 编辑器那一段),
 * 字段级错误照旧落在字段上、不另挂总述。
 * 返回 null 表示没有横幅;否则 { kind, text, actions }:
 *   reload     冲突出口一:丢弃草稿、从磁盘重载(二次确认由调用方做)
 *   overwrite  冲突出口二:以草稿为准覆盖;连续两次冲突之后只剩 reload
 *   save-as    config/not-found 的唯一出口:另存为新配置
 *   reselect   configId 被占用:换一条草稿再保存
 * 冲突轮次落在 state.conflict(rounds),上限由 reloadOnly 判:满轮只给 reload。
 */
export function bannerOf(state) {
  const saveError = state?.saveError
  if (saveError === null || saveError === undefined) return null
  if (saveError.kind === 'inconsistent') return { kind: 'inconsistent', text: saveError.text, actions: ['reload'] }
  if (saveError.kind === 'conflict') {
    const allowed = canOverwrite(state)
    const diff = state.banner?.diff ?? saveError.diff
    const parts = ['配置文件已被外部修改', confirmOverwriteText({ diff, canOverwrite: allowed })]
    if (state.banner?.highlightSelected) parts.push(SELECTED_CONFLICT_HINT)
    return { kind: 'conflict', text: parts.join('\n'), actions: allowed ? ['reload', 'overwrite'] : ['reload'] }
  }
  if (saveError.kind === 'not-found') {
    return { kind: 'not-found', text: saveError.text ?? '保存失败：配置已被删除', actions: ['save-as'] }
  }
  if (saveError.kind === 'corrupted') return { kind: 'corrupted', text: saveError.text ?? '保存失败', actions: [] }
  if (saveError.kind === 'duplicate') return { kind: 'duplicate', text: saveError.text, actions: [] }
  if (saveError.kind === 'internal') {
    return { kind: 'internal', text: saveError.text ?? '保存失败', actions: [] }
  }
  return null
}

// 横幅出口的按钮文案:动作名固定,不随失败原因变
export const BANNER_ACTION_LABELS = Object.freeze({
  reload: '重新加载',
  overwrite: '覆盖',
  'save-as': '另存为新配置',
  reselect: '换一条草稿',
})

// 选中了一条 configId 已被占用的新建草稿:换到第一条现存草稿,出口只让编辑器重新可用
export function reselectDraft(state) {
  const first = [...state.drafts.keys()].find((id) => id !== state.selectedId)
  if (first === undefined) return state
  return { ...state, selectedId: first, saveError: null }
}

// ---------- 冲突轮次(状态机) ----------

/**
 * 保存返回之后把失败接进状态:
 *   - 冲突:按当前轮次挂横幅(满轮只剩 reload),保存失败但轮次本身不变
 *   - 撞名(字段错误且参数是标签):这次没有写盘,也不算外部修改放弃,轮次清零
 * 返回新 state,不改原对象。
 */
export function applySaveFailure(state, failure) {
  const gone = failure?.kind === 'field' && failure.parameter === 'label'
  return { ...state, ...(failure?.locked && { readOnly: true }), saveError: failure ?? null, conflict: gone ? resetConflicts() : state.conflict, banner: null }
}

// 覆盖再次冲突时撤销原确认，不自动采信下一次外部修改。
export function applyOverwriteConflict(state, failure) {
  const previous = state.banner?.diff
  const merged = previous !== undefined && failure?.diff === undefined ? { ...failure, diff: previous } : failure
  return { ...applySaveFailure(state, merged), conflict: registerConflict(state.conflict) }
}

/**
 * 保存冲突先在锁内复核出基准 B 并展示覆盖；用户点击覆盖时只提交这份 B。
 * B 不完整时不提供覆盖，避免把未校验的磁盘内容当成确认依据。
 */
export async function reviewConflictForOverwrite({ state, request, action, nextId = null }) {
  const result = await request('/editor/recheck', { method: 'POST', body: JSON.stringify({ base: state.base }) })
  if (result?.ok !== true) return { ok: false, code: result?.code ?? 'internal', reason: result?.reason ?? null }
  if (!isEditorBase(result)) return { ok: false, code: 'internal', reason: '未取得完整的配置和任务快照，未覆盖。请重新加载后再试。' }
  const base = { ledger: result.ledger, tasks: result.tasks }
  if (Array.isArray(result.managedTaskLabels)) base.managedTaskLabels = result.managedTaskLabels
  return {
    ok: true,
    state: {
      ...state,
      conflict: registerConflict(state.conflict),
      banner: {
        kind: 'conflict',
        review: { action, base, selectedId: state.selectedId, nextId },
        diff: result.diff,
        highlightSelected: Array.isArray(result.diff?.configs) && result.diff.configs.includes(state.selectedId),
      },
    },
  }
}
