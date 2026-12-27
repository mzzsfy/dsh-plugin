// dsh-maintain Client 半区:settings.section 设置页面板,版本监测 + 一键升级 + 安全重启。
// 以 DSH client-modules 自注册格式发布:__ModuleLoader__.load({id, factory}),
// factory(require) 中 require('react') 由 DSH client runtime 模块表解析;
// 浏览器半区经 webServer 路由('/api/maintain/*')访问 Host,样式随组件内联渲染。

window.__ModuleLoader__.load({
  id: '@mzzsfy/dsh-maintain',
  factory(require) {
    const React = require('react')
    const { useState, useEffect, useRef } = React

    // 面板反馈出口:公共依赖 @mzzsfy/dsh-common-tools,硬消费——装载行随本包
    // cordis.patch.yml 自带,模块表缺失即 factory 抛错,由装载层判定失败
    const commonTools = require('@mzzsfy/dsh-common-tools/client')
    const toast = commonTools.toast.show
    const Tooltip = commonTools.Tooltip

    const notify = (text, kind) => {
      toast(text, { kind: kind === 'ok' ? 'ok' : 'error' })
    }

    // 导航图标声明:交给 dsh-settings-nav-icons 统一渲染;双键 = 分区 label + 市场
    // 短名(发现页收录显示形态);该插件未就绪时入队,由其启动时排空
    const NAV_ICON = { '版本与运维': 'wrench', 'dsh-maintain': 'wrench' }
    if (window.__navicIcons !== undefined) window.__navicIcons.register(NAV_ICON)
    else if (Array.isArray(window.__navicIconQueue)) window.__navicIconQueue.push(NAV_ICON)
    else window.__navicIconQueue = [NAV_ICON]

const HEAD_HINT = '追踪 npm 新版本,查看更新内容,安全重启宿主;设置保存后即时生效。'

const CSS = [
  // ---- 色彩槽位与尺度:根作用域声明包局部 token,直接引用宿主语义别名,不写 fallback ----
  '.dm-panel { --dm-accent:var(--dsw-alias-brand-primary); --dm-accent-deep:var(--dsw-alias-button-primary-hover); --dm-accent-wash:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent); --dm-ok:var(--dsw-alias-state-success-primary); --dm-warn:var(--dsw-alias-state-warn-primary); --dm-danger:var(--dsw-alias-state-error-primary); --dm-danger-wash:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent); --dm-text:var(--dsw-alias-label-primary); --dm-text-sub:var(--dsw-alias-label-secondary); --dm-text-dim:var(--dsw-alias-label-tertiary); --dm-bg:var(--dsw-alias-bg-layer-1); --dm-bg-sub:var(--dsw-alias-bg-layer-2); --dm-bg-muted:var(--dsw-alias-bg-module-platform); --dm-card:var(--dsw-alias-bg-layer-1); --dm-card-border:var(--dsw-alias-border-l2); --dm-border:var(--dsw-alias-border-l2); --dm-border-strong:var(--dsw-alias-border-l3); --dm-hover:var(--dsw-alias-interactive-bg-hover); --dm-hover-danger:var(--dsw-alias-interactive-bg-hover-danger); --dm-skeleton:var(--dsw-alias-bg-skeleton); --dm-overlay:color-mix(in srgb,var(--dsw-alias-label-primary) 45%,transparent); --dm-radius-sm:var(--dsw-radius-sm); --dm-radius-md:var(--dsw-radius-md); --dm-radius-lg:var(--dsw-radius-lg); --dm-mono:var(--ds-font-family-code);',
  '  display:flex; flex-direction:column; gap:10px; color:var(--dm-text); font-size:14px; line-height:22px; }',
  '.dm-head { display:flex; align-items:baseline; gap:12px; flex-wrap:wrap; }',
  '.dm-head__title { font-weight:600; font-size:18px; line-height:28px; }',
  '.dm-head__hint { color:var(--dm-text-sub); font-size:13px; line-height:20px; }',
  '.dm-card { display:flex; flex-direction:column; padding:10px 12px; background:var(--dm-card); border:.5px solid var(--dm-card-border); border-radius:var(--dm-radius-md); }',
  '.dm-card__head { display:flex; align-items:center; gap:8px; flex-wrap:wrap; padding-bottom:6px; }',
  '.dm-card__title { font-weight:600; font-size:14px; line-height:22px; color:var(--dm-text); }',
  '.dm-card__actions { display:flex; align-items:center; gap:8px; margin-left:auto; }',
  '.dm-field { display:grid; grid-template-columns:120px minmax(0,1fr); gap:2px 10px; align-items:start; padding:6px 0; border-top:.5px solid var(--dm-border); }',
  '.dm-field__label { color:var(--dm-text); font-size:14px; line-height:22px; }',
  '.dm-field__main { display:flex; flex-direction:column; gap:4px; min-width:0; }',
  '.dm-field__control { display:flex; align-items:center; gap:8px; flex-wrap:wrap; min-width:0; }',
  '.dm-field__hint { color:var(--dm-text-sub); font-size:13px; line-height:20px; }',
  // 悬浮提示锚点:下划线示意可悬停,焦点环沿用宿主语义色
  '.dm-tip-target { cursor:help; text-decoration:underline dotted; text-underline-offset:3px; }',
  '.dm-tip-target:focus-visible { outline:2px solid var(--dsw-alias-state-business-primary); outline-offset:2px; }',
  '.dm-row { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }',
  '.dm-meta { color:var(--dm-text-sub); font-size:12px; line-height:18px; }',
  '.dm-unit { color:var(--dm-text-dim); font-size:11px; line-height:18px; }',
  '.dm-note { padding-left:8px; border-left:2px solid var(--dm-border-strong); color:var(--dm-text); font-size:13px; line-height:20px; }',
  '.dm-note--error { border-left-color:var(--dm-danger); }',
  '.dm-notice { padding:8px 12px; border:.5px solid var(--dm-border); border-radius:var(--dm-radius-sm); color:var(--dm-text); font-size:13px; line-height:20px; }',
  '.dm-notice--warn { border-color:var(--dm-warn); }',
  '.dm-notice--error { border-color:var(--dm-danger); }',
  '.dm-ok { color:var(--dm-ok); }',
  '.dm-warn { color:var(--dm-warn); }',
  '.dm-badge { display:inline-flex; align-items:center; height:22px; padding:0 8px; border-radius:999px; background:var(--dm-bg-muted); color:var(--dm-text-sub); font-size:12px; line-height:18px; white-space:nowrap; }',
  '.dm-badge--new { background:color-mix(in srgb,var(--dm-warn) 10%,transparent); color:var(--dm-warn); }',
  '.dm-badge--ok { background:color-mix(in srgb,var(--dm-ok) 10%,transparent); color:var(--dm-ok); }',
  '.dm-select, .dm-input { height:32px; box-sizing:border-box; padding:0 10px; font:inherit; font-size:14px; line-height:22px; color:var(--dm-text); background:var(--dm-bg); border:1px solid var(--dm-border-strong); border-radius:var(--dm-radius-sm); }',
  '.dm-input { flex:1; min-width:160px; font-family:var(--dm-mono); }',
  '.dm-select { max-width:100%; }',
  '.dm-select:focus-visible, .dm-input:focus-visible { outline:2px solid var(--dsw-alias-state-business-primary); outline-offset:2px; }',
  '.dm-select:disabled, .dm-input:disabled { opacity:.5; cursor:not-allowed; }',
  '.dm-btn { height:32px; padding:0 14px; font:inherit; font-size:14px; line-height:22px; border:1px solid var(--dm-border-strong); border-radius:var(--dm-radius-sm); background:transparent; color:var(--dm-text); cursor:pointer; transition:background .15s, border-color .15s; }',
  '.dm-btn:hover { background:var(--dm-hover); }',
  '.dm-btn--primary { background:var(--dm-accent); border-color:var(--dm-accent); color:var(--dsw-alias-bg-base); }',
  '.dm-btn--primary:hover { background:var(--dm-accent-deep); border-color:var(--dm-accent-deep); }',
  '.dm-btn--ghost { border-color:transparent; color:var(--dm-text-sub); }',
  '.dm-btn--ghost:hover { color:var(--dm-text); background:var(--dm-hover); }',
  '.dm-btn--danger { border-color:var(--dm-danger); color:var(--dm-danger); background:var(--dm-danger-wash); }',
  '.dm-btn--danger:hover { background:var(--dsw-alias-interactive-bg-hover-danger); }',
  '.dm-btn--danger-armed, .dm-btn--danger-armed:hover { background:var(--dm-danger); border-color:var(--dm-danger); color:var(--dsw-alias-bg-base); }',
  '.dm-btn:disabled { opacity:.5; cursor:not-allowed; }',
  '.dm-link { color:var(--dm-accent); font-size:13px; line-height:20px; text-decoration:underline; }',
  '.dm-link:hover { text-decoration:none; }',
  '.dm-skeleton { display:flex; flex-direction:column; gap:8px; }',
  '.dm-skeleton__row { height:16px; border-radius:var(--dm-radius-sm); background:var(--dm-skeleton); }',
  // ---- 确认弹窗:遮罩 + 居中窗体(挂在本面板树内,继承面板 token) ----
  '.dm-dialog__mask { position:fixed; inset:0; z-index:9999; display:flex; align-items:center; justify-content:center; padding:16px; background:var(--dm-overlay); }',
  '.dm-dialog { display:flex; flex-direction:column; gap:12px; width:480px; max-width:100%; max-height:80vh; overflow:auto; padding:16px; background:var(--dm-bg); border:.5px solid var(--dm-card-border); border-radius:var(--dm-radius-lg); box-shadow:var(--dsw-shadow-lv3); }',
  '.dm-dialog__title { font-weight:600; font-size:16px; line-height:24px; color:var(--dm-text); }',
  '.dm-dialog__hint { color:var(--dm-text-sub); font-size:13px; line-height:20px; }',
  '.dm-dialog__actions { display:flex; align-items:center; justify-content:flex-end; gap:8px; padding-top:4px; }',
  // ---- 更新内容弹窗:markdown+HTML 混排正文的轻量行渲染,长正文折叠 ----
  '.dm-details { border-top:.5px solid var(--dm-border); padding-top:8px; }',
  '.dm-details > summary { width:fit-content; cursor:pointer; color:var(--dm-text-sub); font-size:13px; line-height:20px; padding:4px 0; }',
  '.dm-notes { max-height:240px; overflow:auto; color:var(--dm-text-sub); font-size:13px; line-height:20px; white-space:pre-wrap; word-break:break-word; }',
  '.dm-notes__h { font-weight:600; color:var(--dm-text); margin-top:8px; }',
  '.dm-notes__li { padding-left:12px; }',
  '.dm-notes__gap { height:8px; }',
  // ---- 升级前检查:逐项状态与安全模式候选 ----
  '.dm-checks { display:flex; flex-direction:column; gap:2px; max-height:180px; overflow:auto; }',
  '.dm-check { display:flex; align-items:flex-start; gap:8px; padding:3px 0; font-size:13px; line-height:20px; }',
  '.dm-check__status { flex:none; width:44px; font-weight:600; }',
  '.dm-check__status--pass { color:var(--dm-ok); }',
  '.dm-check__status--warn { color:var(--dm-warn); }',
  '.dm-check__status--block { color:var(--dm-danger); }',
  '.dm-check__body { min-width:0; overflow-wrap:anywhere; }',
  '.dm-check__detail { color:var(--dm-text-sub); font-size:12px; line-height:18px; }',
  // ---- 升级恢复:诊断明细与状态提示 ----
  '.dm-recovery { display:flex; flex-direction:column; gap:6px; }',
  '.dm-recovery__details { margin:0; padding-left:18px; color:var(--dm-text-sub); font-size:12px; line-height:18px; overflow-wrap:anywhere; }',
  // ---- 安全模式白名单:当前插件全量勾选列表 ----
  '.dm-whitelist { display:flex; flex-direction:column; gap:1px; max-height:260px; overflow:auto; padding:6px 8px; border:.5px solid var(--dm-border); border-radius:var(--dm-radius-sm); background:var(--dm-bg-sub); }',
  '.dm-whitelist__item { display:flex; align-items:flex-start; gap:8px; padding:4px 0; font-size:13px; line-height:20px; }',
  '.dm-whitelist__item input { flex:none; margin:3px 0 0; }',
  '.dm-whitelist__body { min-width:0; overflow-wrap:anywhere; }',
  '.dm-whitelist__meta { color:var(--dm-text-sub); font-size:12px; line-height:18px; }',
  '.dm-whitelist__empty { color:var(--dm-text-sub); font-size:13px; line-height:20px; }',
  '.dm-progress { display:flex; flex-direction:column; gap:4px; }',
  '.dm-progress__meta { color:var(--dm-text-sub); font-size:12px; line-height:18px; }',
  '.dm-log { max-height:180px; overflow:auto; margin:0; padding:8px; border-radius:var(--dm-radius-sm); background:var(--dm-bg-muted); color:var(--dm-text-sub); font-family:var(--dm-mono); font-size:12px; line-height:18px; white-space:pre-wrap; overflow-wrap:anywhere; }',
  // ---- 开关:隐藏原生 checkbox,选中态 track 与 thumb 位移用过渡呈现 ----
  '.dm-switch input[type="checkbox"] { position:absolute; opacity:0; width:0; height:0; }',
  '.dm-switch { position:relative; display:inline-flex; align-items:center; cursor:pointer; gap:8px; min-height:32px; }',
  '.dm-switch__track { position:relative; width:34px; height:19px; border-radius:999px; box-sizing:border-box; flex:none;',
  '  background:var(--dm-bg-muted);',
  '  border:1px solid var(--dm-border);',
  '  transition:background .15s, border-color .15s; }',
  '.dm-switch__thumb { position:absolute; top:50%; left:2px; width:13px; height:13px; border-radius:50%;',
  '  background:var(--dm-text-dim);',
  '  transform:translateY(-50%); transition:left .15s, background .15s; }',
  '.dm-switch:not(:has(input[type="checkbox"]:disabled)):hover .dm-switch__track { border-color:var(--dm-accent); }',
  '.dm-switch input[type="checkbox"]:checked + .dm-switch__track { background:var(--dm-accent); border-color:var(--dm-accent); }',
  '.dm-switch input[type="checkbox"]:checked + .dm-switch__track .dm-switch__thumb { left:17px; background:var(--dm-bg); }',
  '.dm-switch input[type="checkbox"]:focus-visible + .dm-switch__track { outline:2px solid var(--dsw-alias-state-business-primary); outline-offset:2px; }',
  '.dm-switch input[type="checkbox"]:disabled + .dm-switch__track { opacity:.5; cursor:not-allowed; }',
  '@media (max-width:640px) { .dm-card { padding:16px; } .dm-field { grid-template-columns:1fr; gap:4px; } .dm-input { min-width:0; } }',
].join('\n')

const STATUS_URL = '/api/maintain/status'
const REFRESH_URL = '/api/maintain/refresh'
const CHANNEL_URL = '/api/maintain/channel'
const POLL_INTERVAL_URL = '/api/maintain/poll-interval'
const REGISTRY_BASE_URL = '/api/maintain/registry-base'
const SAFE_MODE_WHITELIST_URL = '/api/maintain/safe-mode-whitelist'
const PLUGINS_URL = '/api/maintain/plugins'
const UPGRADE_URL = '/api/maintain/upgrade'
const RECOVER_URL = '/api/maintain/upgrade/recover'
const RECEIPT_ACK_URL = '/api/maintain/upgrade/receipt-ack'
const PREFLIGHT_URL = '/api/maintain/preflight'
const SAFE_MODE_RESTORE_URL = '/api/maintain/safe-mode/restore'
const RESTART_URL = '/api/maintain/restart'
const RELEASE_NOTES_URL = '/api/maintain/release-notes'
const UPGRADE_RECEIPT_SEEN_KEY = 'dsh-maintain:upgrade-success-seen'
const STOPPED_WORK_WARNED_KEY = 'dsh-maintain:stopped-work-warned'
const seenUpgradeReceipts = new Set()
const UPGRADE_POLL_MS = 2 * 1000
// 升级提示浮条挂 body,脱离 React 组件树,SPA 切页不消失
const UPGRADE_FLOAT_ID = 'dsh-maintain-upgrade-float'
const UPGRADE_FLOAT_STYLE_ID = UPGRADE_FLOAT_ID + '__style'
// 与 host 侧轮询 tick(TICK_MS)同源:间隔设置的生效粒度受固定 tick 调度限制
const POLL_MIN_TICK_SECONDS = 60
// 与 host 侧默认值同源(DEFAULT_POLL_INTERVAL_SEC / DEFAULT_REGISTRY_BASE):
// 等于默认值时输入框留空以 placeholder 展示,清空保存即恢复默认
const DEFAULT_POLL_INTERVAL_SEC = 6 * 60 * 60
const DEFAULT_REGISTRY_BASE = 'https://registry.npmjs.org'
const RESTART_POLL_MS = 1 * 1000
const RESTART_POLL_TIMEOUT_MS = 5 * 1000
// 重启等待总时长:超时说明宿主未被进程管理器拉起或退出失败,退出等待态转人工处理
const RESTART_TIMEOUT_MS = 60 * 1000
// 主文档连续就绪拍数门槛:单次 200 可能落在 fallback 刚注册的瞬间,连续多次确认启动链稳定
const RESTART_READY_REQUIRED = 2
// 刷新放行后的最后缓冲:给宿主启动链一段无请求干扰的稳定期再整页刷新
const RESTART_SETTLE_DELAY_MS = 1 * 1000
// 页面就绪探测目标:与整页刷新后浏览器实际请求的主文档同资源
const INDEX_URL = '/'
const NPM_VERSIONS_URL = 'https://www.npmjs.com/package/@deepseek-ai/dsh?activeTab=versions'
// 更新内容事实源(release 上游失败时的兜底入口);host 侧 RELEASE_REPO 与此同源(parity 对拍)
const RELEASES_PAGE_URL = 'https://github.com/deepseek-ai/deepseek-harness/releases'

// abort-aware 睡眠:轮询顺序循环的拍间间隔,中止即提前唤醒
function restartSleep(ms, controller) {
  return new Promise((resolve) => {
    const done = () => {
      controller.signal.removeEventListener('abort', done)
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(done, ms)
    controller.signal.addEventListener('abort', done)
  })
}

// 错误分类:重启 POST 失败后是否应视为"宿主失联"继续等待。
// 无应答(TypeError/abort)属失联;502-504 网关错误发生在宿主退出窗口内,同样属失联——
// 只有网关可达、宿主应答的状态(409 互斥/500 能力缺失等)才是活宿主的明确回绝。
// LOGIC-BEGIN restartPostLost
function restartPostLost(error) {
  const hasStatus = error !== null && typeof error === 'object' && typeof error.status === 'number'
  if (!hasStatus) return true
  return error.status >= 502 && error.status <= 504
}
// LOGIC-END restartPostLost

// 与 host 侧常量同源:client 半区无法 import ESM,parity 对拍锁定
const VERDICT_OUTDATED = 'outdated'
const VERDICT_UP_TO_DATE = 'up-to-date'
const VERDICT_UNKNOWN = 'unknown'

// 非 2xx 应答抛带 status 与完整 payload 的错误对象:调用方据此区分"活宿主明确回绝"(有 status)
// 与"网络失联"(fetch reject TypeError/abort DOMException,无 status);payload 供活跃工作
// 409 回绝回写 items 计数
// LOGIC-BEGIN apiError
function apiError(response, payload) {
  const error = new Error(payload && payload.error ? payload.error : 'HTTP ' + response.status)
  error.status = response.status
  error.payload = payload === undefined || payload === null ? {} : payload
  return error
}
// LOGIC-END apiError

async function api(url, options) {
  const response = await fetch(url, {
    headers: { 'content-type': 'application/json' },
    ...options,
  })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw apiError(response, payload)
  return payload
}

// 状态预取:模块加载即页面加载时发起,首次进入面板不再与宿主的初始请求风暴
// (会话树全量扫描等单请求秒级负载)排队;预取只服务首次挂载,消费即置空,
// 后续挂载保持现拉,不因复用旧快照而退化
let statusPrefetch = api(STATUS_URL).catch(() => null)
// 启动告警与面板首挂共用同一次状态预取,不额外请求
const startupStatus = statusPrefetch

function post(url, body, signal) {
  return api(url, { method: 'POST', body: body === undefined ? '{}' : JSON.stringify(body), signal })
}

// 升级和启动健康复查共用一个顺序状态请求；仅升级可脱离面板继续观察。
const UPGRADE_WATCH_MAX_MS = 32 * 60 * 1000
const HEALTH_WATCH_MAX_MS = 60 * 1000
const UPGRADE_POLL_TIMEOUT_MS = 5 * 1000
const upgradeWatch = { generation: null, listeners: new Set() }

function broadcastUpgradeStatus(status) {
  for (const listener of upgradeWatch.listeners) listener(status)
}

function stopUpgradeWatch() {
  const generation = upgradeWatch.generation
  if (!generation) return
  upgradeWatch.generation = null
  clearTimeout(generation.timer)
  generation.controller.abort()
}

function subscribeUpgradeStatus(listener) {
  upgradeWatch.listeners.add(listener)
  return () => {
    upgradeWatch.listeners.delete(listener)
    if (upgradeWatch.listeners.size === 0 && upgradeWatch.generation?.operation === null) stopUpgradeWatch()
  }
}

function watchedUpgrade(snapshot) {
  const last = snapshot.upgrade.last
  return { operationId: last?.operationId, startedAt: last?.startedAt, targetVersion: last?.targetVersion }
}

function matchesWatchedUpgrade(operation, bootId, snapshot) {
  const last = snapshot?.upgrade?.last
  if (!last || !snapshot.bootId) return false
  const sameBoot = snapshot.bootId === bootId
  if (operation.operationId) {
    return last.operationId === operation.operationId && (sameBoot || snapshot.upgrade.running === false)
  }
  // 受理时布局可能尚未读完。同宿主按启动时刻与目标关联，失败也可能始终没有 ID。
  return sameBoot && last.historical !== true
    && Number.isFinite(operation.startedAt) && last.startedAt === operation.startedAt
    && last.targetVersion === operation.targetVersion
}

function promoteUpgradeWatch(generation, snapshot) {
  const wasUpgrading = generation.operation !== null
  generation.operation = watchedUpgrade(snapshot)
  generation.healthHandoff = null
  generation.bootId = snapshot.bootId
  generation.bootAt = snapshot.bootAt
  generation.deadlineAt = Date.now() + UPGRADE_WATCH_MAX_MS
  if (!wasUpgrading) showUpgradeFloat(null)
}

function ensureUpgradeWatch(snapshot, accepted = false) {
  const upgrading = snapshot?.upgrade?.running === true
  const active = upgradeWatch.generation
  if (accepted && snapshot?.upgrade?.running === false && snapshot.upgrade.last) {
    stopUpgradeWatch()
    broadcastUpgradeStatus(snapshot)
    showUpgradeFloat(snapshot.upgrade.last)
    return
  }
  if (!upgrading && (snapshot?.healthChecking !== true || !snapshot.bootId || upgradeWatch.listeners.size === 0)) return
  if (active) {
    if (upgrading && (accepted || (active.operation === null && active.healthHandoff === null))) {
      promoteUpgradeWatch(active, snapshot)
    }
    return
  }
  const operationId = snapshot.upgrade?.last?.operationId
  const generation = {
    operation: null,
    healthHandoff: !upgrading && operationId
      ? { operationId, startedAt: snapshot.upgrade.last.startedAt, previousBoots: new Set() } : null,
    bootId: snapshot.bootId,
    bootAt: snapshot.bootAt,
    deadlineAt: Date.now() + HEALTH_WATCH_MAX_MS,
    controller: new AbortController(),
    timer: null,
  }
  upgradeWatch.generation = generation
  if (upgrading) promoteUpgradeWatch(generation, snapshot)
  let pollFailures = 0
  const tick = async () => {
    if (upgradeWatch.generation !== generation) return
    if (Date.now() >= generation.deadlineAt) {
      stopUpgradeWatch()
      if (generation.operation !== null) showUpgradeFloat('unknown')
      return
    }
    const operation = generation.operation
    try {
      const requestTimeout = operation === null
        ? AbortSignal.timeout(Math.min(UPGRADE_POLL_TIMEOUT_MS, Math.max(0, generation.deadlineAt - Date.now())))
        : AbortSignal.timeout(UPGRADE_POLL_TIMEOUT_MS)
      const signal = AbortSignal.any([generation.controller.signal, requestTimeout])
      const next = await api(STATUS_URL, { signal })
      if (upgradeWatch.generation !== generation) return
      pollFailures = 0
      // 受理前的拍只释放单飞槽，不能覆盖新事务状态或触发重启接管。
      if (operation !== generation.operation) return
      if (operation === null && Date.now() >= generation.deadlineAt) {
        stopUpgradeWatch()
        return
      }
      if (operation !== null && !matchesWatchedUpgrade(operation, generation.bootId, next)) return
      const upgrade = next?.upgrade
      const healthHandoff = generation.healthHandoff
      if (healthHandoff !== null) {
        if (!next?.bootId || healthHandoff.previousBoots.has(next.bootId)) return
        const sameBoot = next.bootId === generation.bootId
        const last = upgrade?.last
        if (upgrade?.running === true) {
          // 当前宿主明确启动的新操作可接管观察。
          if (!sameBoot || !last?.operationId || last.operationId === healthHandoff.operationId
            || !Number.isFinite(last.startedAt) || !Number.isFinite(healthHandoff.startedAt)
            || last.startedAt <= healthHandoff.startedAt) return
        } else {
          if (last?.operationId !== healthHandoff.operationId) return
          if (!sameBoot) {
            if (Number.isFinite(next.bootAt) && next.bootAt < generation.bootAt) return
            healthHandoff.previousBoots.add(generation.bootId)
            generation.bootId = next.bootId
            generation.bootAt = next.bootAt
          }
        }
      }
      broadcastUpgradeStatus(next)
      if (operation === null && upgrade?.running === true) promoteUpgradeWatch(generation, next)
      if (generation.operation === null) {
        if (next?.bootId !== generation.bootId || next.healthChecking !== true) stopUpgradeWatch()
      } else if (upgrade.running === true) {
        generation.operation.operationId ||= upgrade.last?.operationId
        if (upgrade.progress) updateUpgradeFloatProgress(upgrade.progress)
      } else if (upgradeWatch.listeners.size > 0 && next.healthChecking === true && next.bootId !== generation.bootId) {
        // 健康接管仍绑定原事务，后续重启只推进 boot，沿用此处设定的截止时间。
        generation.healthHandoff = { operationId: operation.operationId, startedAt: upgrade.last.startedAt, previousBoots: new Set([generation.bootId]) }
        generation.operation = null
        generation.bootId = next.bootId
        generation.bootAt = next.bootAt
        generation.deadlineAt = Date.now() + HEALTH_WATCH_MAX_MS
        removeUpgradeFloat()
      } else {
        stopUpgradeWatch()
        showUpgradeFloat(upgrade.last)
      }
    } catch (pollError) {
      if (upgradeWatch.generation !== generation || operation !== generation.operation) return
      if (operation === null && Date.now() >= generation.deadlineAt) {
        stopUpgradeWatch()
        return
      }
      pollFailures += 1
      if (pollFailures === 1 || pollFailures % 15 === 0) {
        console.warn('[dsh-maintain] 升级状态轮询失败: ' + (pollError && pollError.message ? pollError.message : String(pollError)))
      }
    } finally {
      if (upgradeWatch.generation === generation) generation.timer = setTimeout(tick, UPGRADE_POLL_MS)
    }
  }
  void tick()
}

function ensureUpgradeFloatStyle() {
  if (document.getElementById(UPGRADE_FLOAT_STYLE_ID) !== null) return
  const style = document.createElement('style')
  style.id = UPGRADE_FLOAT_STYLE_ID
  // 自带 data-plugin:缺失时宿主 claimStyles 会把它归属给后续材质化插件,其 HMR 重建即误删
  style.setAttribute('data-plugin', '@mzzsfy/dsh-maintain')
  style.textContent = [
    '#' + UPGRADE_FLOAT_ID + ' { position:fixed; right:20px; bottom:20px; z-index:9999; display:flex; align-items:center; gap:12px;',
    '  --dm-radius-md:var(--dsw-radius-md);',
    '  max-width:360px; padding:12px 16px; border-radius:var(--dm-radius-md); border:.5px solid var(--dsw-alias-border-l2);',
    '  background:var(--dsw-alias-toast-bg); color:var(--dsw-alias-toast-label); box-shadow:var(--dsw-shadow-lv3);',
    '  font-size:13px; line-height:20px; }',
    '#' + UPGRADE_FLOAT_ID + '__close { cursor:pointer; border:0; background:transparent; color:inherit; font-size:16px; line-height:20px; padding:0 2px; opacity:.6; }',
    '#' + UPGRADE_FLOAT_ID + '__close:hover { opacity:1; }',
  ].join('\n')
  document.head.appendChild(style)
}

// LOGIC-BEGIN upgradeFinalText
function upgradeFinalText(state, inReceipt = false) {
  if (state.phase === 'indeterminate') {
    const guidance = '升级异常终止；安装目录已隔离待人工核验'
    return guidance + (inReceipt ? (state.error ? '：' + state.error : '。') : '，详情见版本与运维页')
  }
  switch (upgradeResultKind(state)) {
    case 'pending':
      if (state.exitScheduled === true) return '已切换版本链接，宿主正在退出；重启后将核验升级结果'
      if (state.error) return '已切换版本链接，但未能自动退出；请手动重启宿主'
      return '已切换版本链接；请手动重启宿主以加载目标版本'
    case 'unknown':
      return '升级结果未确认：' + (state.error || '详情见版本与运维页')
    case 'failed':
      return '升级失败：' + (state.error || state.plugins?.error || (hasPluginUpgradeFailure(state.plugins) ? '插件同步升级未完成' : '详情见版本与运维页'))
    case 'succeeded':
      return '升级完成，已运行目标版本'
  }
}
// LOGIC-END upgradeFinalText

// LOGIC-BEGIN stoppedWorkSummaryLine
function stoppedWorkSummaryLine(items) {
  const kinds = [['agent', '会话'], ['job', '后台任务'], ['terminal', '终端']]
  const known = new Set(kinds.map(([kind]) => kind))
  const list = Array.isArray(items)
    ? items.filter((item) => item && known.has(item.kind) && typeof item.id === 'string')
    : []
  if (list.length === 0) return null
  const counts = kinds
    .map(([kind, label]) => [label, list.filter((item) => item.kind === kind).length])
    .filter(([, count]) => count > 0)
    .map(([label, count]) => label + ' ' + count)
  return '升级中断 ' + list.length + ' 项工作(' + counts.join('/') + ')'
}
// LOGIC-END stoppedWorkSummaryLine

// LOGIC-BEGIN stoppedWorkWarningText
function stoppedWorkWarningText(last) {
  if (!last || last.receiptSeen === true) return null
  const line = stoppedWorkSummaryLine(last.stoppedWork)
  return line ? line + '；请检查被中断的会话、后台任务与终端后继续' : null
}
// LOGIC-END stoppedWorkWarningText

function notifyStoppedWorkWarning(last) {
  const text = stoppedWorkWarningText(last)
  if (!text) return
  const key = STOPPED_WORK_WARNED_KEY + ':' + (last.operationId ?? String(last.finishedAt ?? last.startedAt ?? 'unknown'))
  try {
    if (window.localStorage.getItem(key) === '1') return
  } catch {}
  const shown = toast(text, { kind: 'warn', sticky: true })
  if (shown === null) return
  try { window.localStorage.setItem(key, '1') } catch {}
}

// 安装确认弹窗的版本变更说明:目标=通道最新精确版本;按 未知/重装(含已装将被替换
// 提示)/升级/无法判定/回退 分支,回退表述不断言方向,判等只用字符串相等
// LOGIC-BEGIN buildInstallChangeLine
function buildInstallChangeLine(status) {
  const target = status.channelLatest
  const running = status.runningVersion
  if (!target) {
    return '通道最新版未知,请先检查更新。'
  }
  if (target === running) {
    const pending = status.installedVersion && status.installedVersion !== running
      ? ',磁盘已装 ' + status.installedVersion + ' 将被替换' : ''
    return '将重装 ' + target + ':运行版本不变' + pending + ',用于修复被破坏的本体或异常安装。'
  }
  if (status.verdict === VERDICT_OUTDATED) {
    return '将升级:运行 ' + (running || '未知') + ' → ' + target + '。'
  }
  if (status.verdict === VERDICT_UNKNOWN) {
    return '将安装到 ' + target + '(运行/目标版本无法比较,无法判定升降级)。'
  }
  return '通道目标 ' + target + ' 不高于当前运行 ' + (running || '未知') + ',宿主将回退/对齐到通道版本。'
}
// LOGIC-END buildInstallChangeLine

// state:null=进行中;对象=升级结果(last,ok 区分成败);'unknown'=观察超限状态未知
function showUpgradeFloat(state) {
  ensureUpgradeFloatStyle()
  removeUpgradeFloat()
  const text = document.createElement('span')
  text.id = UPGRADE_FLOAT_ID + '__text'
  const close = document.createElement('button')
  close.id = UPGRADE_FLOAT_ID + '__close'
  close.textContent = '×'
  close.addEventListener('click', removeUpgradeFloat)
  const box = document.createElement('div')
  box.id = UPGRADE_FLOAT_ID
  box.appendChild(text)
  box.appendChild(close)
  if (state === null) {
    text.textContent = '升级进行中,可离开本页,完成后此处提示'
  } else if (state === 'unknown') {
    text.textContent = '升级状态长时间未更新,请刷新页面查看'
  } else {
    text.textContent = upgradeFinalText(state)
  }
  document.body.appendChild(box)
}

function removeUpgradeFloat() {
  const box = document.getElementById(UPGRADE_FLOAT_ID)
  if (box !== null) box.remove()
}

// 浮条进度只更新文本,不重建节点,避免每次轮询闪烁
function updateUpgradeFloatProgress(progress) {
  if (!progress) return
  const text = document.getElementById(UPGRADE_FLOAT_ID + '__text')
  if (text === null) return
  text.textContent = '升级中:' + upgradePhaseLabel(progress) + ',已用时 ' + fmtElapsed(progress.startedAt)
}

// LOGIC-BEGIN upgradePhaseLabel
function upgradePhaseLabel(progress) {
  if (progress?.phase === 'pre-switch') return '最终核验'
  return progress?.phaseLabel || progress?.phase || '升级进行中'
}
// LOGIC-END upgradePhaseLabel

function fmtTime(ms) {
  const t = Number(ms)
  if (t !== t || !t) return null
  const d = new Date(t)
  const pad = (n) => (n < 10 ? '0' : '') + n
  return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
}

function fmtDuration(ms) {
  const seconds = Math.max(0, Math.floor((Number(ms) || 0) / 1000))
  if (seconds < 60) return seconds + ' 秒'
  if (seconds < 60 * 60) return Math.floor(seconds / 60) + ' 分 ' + (seconds % 60) + ' 秒'
  return Math.floor(seconds / (60 * 60)) + ' 小时 ' + Math.floor((seconds % (60 * 60)) / 60) + ' 分'
}

function fmtElapsed(startedAt) {
  return fmtDuration(Date.now() - startedAt)
}

function h(type, props) {
  const children = Array.prototype.slice.call(arguments, 2)
  return React.createElement.apply(React, [type, props || null].concat(children))
}

// 诊断信息脱敏:路径、令牌与网络地址在复制前打码,避免把本机隐私带出页面。
// LOGIC-BEGIN redactRecoveryDetails
function redactRecoveryDetails(lines) {
  return (Array.isArray(lines) ? lines : [])
    .filter((line) => typeof line === 'string' && line.length > 0)
    .map((line) => line
      .replace(/([A-Za-z]:\\[^\s:]+)|(\/(?:home|Users)\/[^/\s]+[^\s]*)/g, '<本机路径>')
      .replace(/\b(?:bearer|token|password|secret|api[-_]?key)\b\s*[:=]\s*\S+/gi, '<已脱敏>')
      .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '<地址>'))
}
// LOGIC-END redactRecoveryDetails

// 复制脱敏信息:优先 Clipboard API,降级 execCommand;失败返回 false。
async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {}
  try {
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.setAttribute('readonly', '')
    textarea.style.position = 'fixed'
    textarea.style.opacity = '0'
    document.body.appendChild(textarea)
    textarea.select()
    const ok = document.execCommand?.('copy') === true
    document.body.removeChild(textarea)
    return ok
  } catch {
    return false
  }
}

// 复制诊断信息按钮:复制前经脱敏函数处理,复制结果就地反馈。
function RecoveryCopyButton(props) {
  const [copied, setCopied] = useState(false)
  const recovery = props.recovery
  if (!recovery || typeof recovery !== 'object') return null
  const payload = [recovery.summary, ...redactRecoveryDetails(recovery.details)].filter(Boolean).join('\n')
  if (!payload) return null
  const onCopy = async () => {
    const ok = await copyText(payload)
    setCopied(ok)
    if (!ok && props.onCopyError) props.onCopyError()
  }
  return h('button', { className: 'dm-btn dm-btn--ghost', onClick: onCopy }, copied ? '已复制' : '复制脱敏信息')
}

// 恢复结论与详情:同一份状态同时供升级卡和预检弹窗使用。
// LOGIC-BEGIN recoveryBody
function recoveryBody(recovery, h, copyButton) {
  if (!recovery || typeof recovery !== 'object') return null
  const titles = { running: '恢复进行中', blocked: '升级恢复受阻', recoverable: '升级可恢复', recovered: '升级已恢复' }
  const details = Array.isArray(recovery.details) ? recovery.details.filter((line) => typeof line === 'string' && line.length > 0) : []
  return h('div', { className: 'dm-recovery', role: 'status', 'aria-live': 'polite' },
    h('div', { className: 'dm-field__control' },
      h('span', { className: 'dm-badge' }, titles[recovery.kind] || '升级状态'),
      recovery.operationId ? h('span', { className: 'dm-meta' }, '操作 ' + recovery.operationId) : null,
      copyButton ?? null),
    recovery.summary ? h('div', { className: 'dm-field__hint' }, recovery.summary) : null,
    details.length > 0
      ? h('details', { className: 'dm-details' },
          h('summary', null, '诊断详情'),
          h('ul', { className: 'dm-recovery__details' }, details.map((line, index) => h('li', { key: index }, line))))
      : null)
}
// LOGIC-END recoveryBody

// 升级恢复卡:仅在有恢复记录时展示;修复动作交给宿主,页面只提供明确确认。
// LOGIC-BEGIN recoveryCard
function RecoveryCard(props) {
  const recovery = props.status.recovery
  if (!recovery || typeof recovery !== 'object') return null
  const busy = Boolean(props.busy.recovery)
  const recoverable = recovery.kind === 'recoverable' && recovery.canRecover === true && !props.restarting
  const canRecover = recoverable && !busy
  return h('div', { className: 'dm-card' },
    h('div', { className: 'dm-card__head' },
      h('span', { className: 'dm-card__title' }, '升级恢复'),
      recoverable
        ? h('div', { className: 'dm-card__actions' },
            h('button', { className: 'dm-btn dm-btn--primary', disabled: !canRecover, onClick: props.onRecover },
              busy ? '恢复中…' : '确认修复'))
        : null),
    recoveryBody(recovery, h, h(RecoveryCopyButton, { recovery })),
    recoverable && !busy
      ? h('div', { className: 'dm-field__hint' }, '确认后将清理中断的升级现场，修复完成前不会开始安装。')
      : null)
}
// LOGIC-END recoveryCard
function VerdictBadge(props) {
  const status = props.status
  if (status.verdict === VERDICT_OUTDATED) {
    return h('span', { className: 'dm-badge dm-badge--new' }, '有新版本 ' + status.channelLatest)
  }
  if (status.verdict === VERDICT_UP_TO_DATE) {
    return h('span', { className: 'dm-badge dm-badge--ok' }, '已是最新')
  }
  return h('span', { className: 'dm-badge' }, '未知:' + (status.reason || '等待检查'))
}

// 可编辑设置行:左标签右控件,控件下挂单位与说明;value 为服务端当前值,key 变化即外部更新时重置输入。
function EditRow(props) {
  const inputRef = useRef(null)
  const read = () => (inputRef.current ? inputRef.current.value : '')
  return h('div', { className: 'dm-field' },
    h('span', { className: 'dm-field__label' }, props.label),
    h('div', { className: 'dm-field__main' },
      h('div', { className: 'dm-field__control' },
        h('input', {
          className: 'dm-input',
          ref: inputRef,
          key: props.value == null ? '' : props.value,
          defaultValue: props.value == null ? '' : props.value,
          placeholder: props.placeholder || '',
          disabled: props.busy || props.restarting,
          onKeyDown: (e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) props.onSave(read()) },
        }),
        props.unit ? h('span', { className: 'dm-unit' }, props.unit) : null,
        h('button', {
          className: 'dm-btn',
          disabled: props.busy || props.restarting,
          onClick: () => props.onSave(read()),
        }, props.busy ? '保存中…' : '保存')),
      props.hint ? h('div', { className: 'dm-field__hint' }, props.hint) : null,
    ),
  )
}

// 安全模式白名单:从 host 拉取当前已安装 profile 插件,勾选即保存;不可选的插件仍展示原因,
// 已保存但当前不存在的包保留为可取消的孤儿项,避免配置只能靠手改。
function WhitelistPicker(props) {
  const value = Array.isArray(props.value) ? props.value.filter((name) => typeof name === 'string') : []
  const [pending, setPending] = useState(null)
  const [plugins, setPlugins] = useState(null)
  const [loadError, setLoadError] = useState(null)
  const [attempt, setAttempt] = useState(0)
  const disabled = Boolean(props.busy || props.restarting || pending !== null)
  const selected = new Set(pending !== null ? pending : value)

  useEffect(() => {
    if (!props.busy && pending !== null) setPending(null)
  }, [props.busy, pending])

  useEffect(() => {
    let active = true
    setLoadError(null)
    api(PLUGINS_URL)
      .then((data) => {
        if (!active) return
        if (!data || data.available !== true) throw new Error(data?.reason || '插件列表不可用')
        setPlugins(Array.isArray(data.plugins) ? data.plugins : [])
      })
      .catch((error) => {
        if (active) setLoadError(error && error.message ? error.message : String(error))
      })
    return () => { active = false }
  }, [attempt])

  function toggle(name) {
    const next = new Set(selected)
    if (next.has(name)) next.delete(name)
    else next.add(name)
    setPending([...next])
    props.onSave([...next])
  }

  const rows = Array.isArray(plugins) ? plugins : []
  const known = new Set(rows.map((row) => row.name))
  const orphan = value.filter((name) => !known.has(name))
  const items = rows.map((row) => ({ ...row, orphan: false }))
    .concat(orphan.map((name) => ({ name, version: null, enabled: null, selectable: true, orphan: true })))

  return h('div', { className: 'dm-field' },
    h('span', { className: 'dm-field__label' }, '安全模式白名单'),
    h('div', { className: 'dm-field__main' },
      plugins === null && loadError === null
        ? h('div', { className: 'dm-skeleton', 'aria-busy': 'true' },
            [0, 1, 2].map((index) => h('div', { className: 'dm-skeleton__row', key: index })))
        : null,
      loadError !== null
        ? h('div', { className: 'dm-notice dm-notice--error' },
            '读取插件列表失败:' + loadError,
            h('button', { className: 'dm-btn dm-btn--ghost', disabled, onClick: () => setAttempt(attempt + 1) }, '重试'))
        : null,
      items.length > 0
        ? h('div', { className: 'dm-whitelist' }, items.map((item) => {
            const checked = selected.has(item.name)
            const notes = []
            if (item.orphan) notes.push('当前插件列表中没有此插件')
            if (item.installed === false) notes.push('未安装')
            if (item.enabled === false) notes.push('未启用')
            if (item.official) notes.push('官方插件')
            if (item.availability === 'installation') notes.push('安装内置')
            if (item.readOnly) notes.push('只读')
            if (item.protected) notes.push('默认保护')
            return h('label', { className: 'dm-whitelist__item', key: item.name },
              h('input', {
                type: 'checkbox',
                checked,
                disabled: disabled || (!item.selectable && !checked),
                onChange: () => toggle(item.name),
              }),
              h('div', { className: 'dm-whitelist__body' },
                h('div', null, item.name + (item.version ? ' ' + item.version : '')),
                notes.length > 0 ? h('div', { className: 'dm-whitelist__meta' }, notes.join(' · ')) : null))
          }))
        : plugins !== null
          ? h('div', { className: 'dm-whitelist__empty' }, '当前没有插件')
          : null,
      h('div', { className: 'dm-field__hint' },
        '安全模式升级时保留选中的插件；白名单不会豁免兼容检查。'),
      props.busy ? h('span', { className: 'dm-meta' }, '保存中…') : null,
    ),
  )
}

// 安装入口可用性:通道最新版未知或不是合法精确 semver(tags 未就绪/通道被删/远端 tag 非法)时
// 提交必被 host 400(缺省目标按 dist-tags 解析,拿不到精确版本即拒绝),入口一并禁用,
// 不留"点了必失败"的路径。busy/restarting 是瞬态门;运行版本非法不在此禁用,重装/回退照常放行
// LOGIC-BEGIN installDisabled
function installDisabled(status, busy, restarting) {
  if (!status.channelLatest || status.channelLatestValid === false) return true
  if (busy && busy.upgrade) return true
  if (restarting) return true
  return Boolean(status.upgrade && status.upgrade.running === true)
}
// LOGIC-END installDisabled

// LOGIC-BEGIN canStartInstall
function canStartInstall(status, busy, restarting, preflight, safeMode = false) {
  if (installDisabled(status, busy, restarting) || preflight?.ok !== true) return false
  return safeMode ? preflight.safeMode?.available === true && typeof preflight.safeMode.fingerprint === 'string'
    : preflight.environmentOk !== false && (preflight.pluginBlocksIgnored === true || !(preflight.pluginSummary?.block > 0))
}
// LOGIC-END canStartInstall

// LOGIC-BEGIN preflightSummaryLine
function preflightSummaryLine(preflight, safeMode = false) {
  if (!preflight) return '尚未检查'
  if (preflight.ok === true && preflight.pluginBlocksIgnored === true) return '检查通过（已忽略插件兼容阻断）'
  if (safeMode && preflight.ok === true && preflight.safeMode?.available === true) return '检查通过'
  if (preflight.environmentOk === false) return '环境检查未通过'
  if (safeMode) return preflight.safeMode?.reason || '安全模式检查未通过'
  if (preflight.pluginSummary?.block > 0) return '插件不兼容，已阻止安装；请先处理下方兼容明细。'
  return preflight.ok === true ? '检查通过' : '检查未通过'
}
// LOGIC-END preflightSummaryLine

// LOGIC-BEGIN orderPreflightChecks
// 阻断置顶,其次注意,通过置底;同级保持后端顺序
function orderPreflightChecks(checks) {
  const rank = (status) => status === 'block' ? 0 : status === 'warn' ? 1 : 2
  return checks
    .map((check, index) => ({ check, index }))
    .sort((a, b) => rank(a.check.status) - rank(b.check.status) || a.index - b.index)
    .map(({ check }) => check)
}
// LOGIC-END orderPreflightChecks

// 版本区:当前版本、通道切换、通道最新版、结论、检查时间与错误、刷新与升级。
function VersionCard(props) {
  const status = props.status
  const tags = status.tags || {}
  const tagNames = Object.keys(tags)
  const checked = fmtTime(status.checkedAt)
  const restartNotice = status.restartPending === true || status.awaitingRestart === true
  return h('div', { className: 'dm-card' },
    h('div', { className: 'dm-card__head' },
      h('span', { className: 'dm-card__title' }, '版本'),
      h('div', { className: 'dm-card__actions' },
        // 更新内容入口:通道最新版未知(tags 未就绪)时禁用
        h('button', {
          className: 'dm-btn dm-btn--ghost',
          disabled: !status.channelLatest || props.restarting,
          title: '查看 ' + (status.channelLatest || '') + ' 的更新内容',
          onClick: props.onReleaseNotes,
        }, '更新内容'),
        h('button', {
          className: 'dm-btn',
          disabled: props.busy.refresh || props.restarting,
          onClick: props.onRefresh,
        }, props.busy.refresh ? '检查中…' : '刷新'),
        h('button', {
          className: 'dm-btn dm-btn--primary',
          disabled: installDisabled(status, props.busy, props.restarting),
          title: installDisabled(status, props.busy, props.restarting)
            ? (status.channelLatest && status.channelLatestValid === false
                ? '通道最新版不是合法版本,请先检查更新'
                : '通道最新版未知,请先检查更新')
            : undefined,
          onClick: props.onUpgrade,
        }, props.busy.upgrade ? '安装中…' : '安装'))),
    h('div', { className: 'dm-field' },
      h('span', { className: 'dm-field__label' }, '当前版本'),
      h('div', { className: 'dm-field__main' },
        h('div', { className: 'dm-field__control' },
          h('span', null, '运行 ' + (status.runningVersion || '未知') + ' / 已装 ' + (status.installedVersion || '未知')),
          h(VerdictBadge, { status })),
        status.checkError ? h('div', { className: 'dm-note dm-note--error' }, status.checkError) : null)),
    h('div', { className: 'dm-field' },
      h('span', { className: 'dm-field__label' }, '追踪通道'),
      h('div', { className: 'dm-field__main' },
        h('div', { className: 'dm-field__control' },
          tagNames.length > 0
            // 持久化通道不在通道表中(registry 侧删 tag/换镜像):作为标注项保留在 select 内,
            // 保留切换出口(否则通道切换能力不可达,只能手改 settings.yaml)
            ? h('select', {
                className: 'dm-select',
                // 标注项本身(持久化通道)就是当前选中项:不在 tags 时也必须选中它,
                // 否则界面显示的是另一个通道而保存值仍是旧通道,用户看到的状态与提交不一致
                value: status.channel,
                onChange: (e) => props.onChannel(e.target.value),
                disabled: props.busy.channel || props.restarting,
              }, (tagNames.indexOf(status.channel) >= 0 ? [] : [status.channel]).concat(tagNames)
                .map((name) => h('option', { key: name, value: name }, name
                  + (name === status.channel && tagNames.indexOf(name) < 0 ? '  (不在通道表中,请重新选择)' : '')
                  + (tags[name] ? '  (' + tags[name] + ')' : ''))))
            : h('span', { className: 'dm-meta' }, status.channel + '(通道表未就绪)'),
          checked ? h('span', { className: 'dm-meta' }, '上次检查 ' + checked) : null,
          h('a', { className: 'dm-link', href: NPM_VERSIONS_URL, target: '_blank', rel: 'noreferrer' }, 'npm 版本页')))),
    restartNotice
      ? h('div', { className: 'dm-notice dm-notice--warn' },
          status.awaitingRestart === true
            ? '宿主已切换,当前暂停;重启后可用。'
            : '已装新版本 ' + (status.installedVersion || '') + ',重启宿主后生效。')
      : null,
  )
}

// 设置区:轮询间隔与 registry 基地址,保存即时生效。
function SettingsCard(props) {
  const status = props.status
  return h('div', { className: 'dm-card' },
    h('div', { className: 'dm-card__head' }, h('span', { className: 'dm-card__title' }, '设置')),
    h(EditRow, {
      label: '轮询间隔',
      unit: '秒',
      value: status.pollIntervalSec === DEFAULT_POLL_INTERVAL_SEC ? '' : status.pollIntervalSec,
      placeholder: DEFAULT_POLL_INTERVAL_SEC,
      busy: props.busy.pollInterval,
      restarting: props.restarting,
      onSave: props.onPollInterval,
      hint: '默认以灰字提示,清空保存即恢复默认;0 表示仅手动检查;最小生效粒度 ' + POLL_MIN_TICK_SECONDS + ' 秒',
    }),
    h(EditRow, {
      label: '镜像地址',
      value: status.registryBase === DEFAULT_REGISTRY_BASE ? '' : status.registryBase,
      placeholder: DEFAULT_REGISTRY_BASE,
      busy: props.busy.registryBase,
      restarting: props.restarting,
      onSave: props.onRegistryBase,
      hint: '默认以灰字提示,清空保存即恢复默认;官方源不可达时改为镜像',
    }),
    h(WhitelistPicker, {
      value: status.safeModeWhitelist,
      busy: props.busy.safeModeWhitelist,
      restarting: props.restarting,
      onSave: props.onSafeModeWhitelist,
    }),
  )
}

// 复检可能改变结果；已读只适用于同一笔升级的同一个结果。
function upgradeReceiptKey(last, result) {
  const identity = last.operationId
    ? [last.operationId, result]
    : [null, result, last.targetVersion ?? null, last.finishedAt ?? last.startedAt ?? null]
  return UPGRADE_RECEIPT_SEEN_KEY + ':' + JSON.stringify(identity)
}

function upgradeReceiptSeen(key) {
  if (!key) return false
  if (seenUpgradeReceipts.has(key)) return true
  try { return window.localStorage.getItem(key) === '1' } catch { return false }
}

function markUpgradeReceiptSeen(key) {
  if (!key) return
  seenUpgradeReceipts.add(key)
  try { window.localStorage.setItem(key, '1') } catch {}
}

// 与 managed-state 的历史插件失败口径同源。
// LOGIC-BEGIN hasPluginUpgradeFailure
function hasPluginUpgradeFailure(plugins) {
  if (!plugins) return false
  if (plugins.notRun === true || plugins.failed === true) return true
  if (typeof plugins.error === 'string' && plugins.error.length > 0) return true
  const items = Array.isArray(plugins.items) ? plugins.items : []
  return items.some((item) => item && (item.restoreFailed === true || ['failed', 'not-run', 'rolled-back'].includes(item.state)))
}
// LOGIC-END hasPluginUpgradeFailure

// LOGIC-BEGIN upgradeResultKind
function upgradeResultKind(last) {
  if (!last) return 'unknown'
  if (last.ok === false || hasPluginUpgradeFailure(last.plugins)) return 'failed'
  if (last.pending === true) return 'pending'
  if (last.ok === true && last.plugins?.incomplete !== true) return 'succeeded'
  return 'unknown'
}
// LOGIC-END upgradeResultKind

// LOGIC-BEGIN shouldAutoAckReceipt
function shouldAutoAckReceipt(last) {
  return upgradeResultKind(last) === 'succeeded' && last.exitScheduled !== false
}
// LOGIC-END shouldAutoAckReceipt

// 结果未落定时，不消费已读标记，也不允许当前确认掩盖之后的终态。
// LOGIC-BEGIN canDismissUpgradeReceipt
function canDismissUpgradeReceipt(upgrade, last, autoReceiptKey) {
  const kind = upgradeResultKind(last)
  return !upgrade.running && !autoReceiptKey && (kind === 'failed' || kind === 'succeeded')
}
// LOGIC-END canDismissUpgradeReceipt

// LOGIC-BEGIN pluginUpgradeSummaryLine
function pluginUpgradeSummaryLine(plugins) {
  if (!plugins || plugins.requested !== true) return null
  const items = Array.isArray(plugins.items) ? plugins.items : []
  const omitted = plugins.omitted ?? 0
  const total = '插件 ' + (plugins.total ?? items.length) + ' 个'
  const omittedText = omitted > 0 ? '；省略 ' + omitted + ' 条明细' : ''
  if (items.length === 0) return omittedText ? total + omittedText : null
  const count = (state) => items.filter((item) => item && item.state === state).length
  const notRun = count('not-run')
  return total + (omitted > 0 ? '（仅统计已显示的明细）:' : ':') + '更新 ' + count('updated')
    + ',失败 ' + count('failed') + ',跳过 ' + count('skipped')
    + (notRun > 0 ? ',未执行 ' + notRun : '') + omittedText
}
// LOGIC-END pluginUpgradeSummaryLine

const PLUGIN_ITEM_LABELS = Object.freeze({
  pending: ['等待', ''],
  checking: ['检查中', 'warn'],
  upgrading: ['升级中', 'warn'],
  updated: ['已更新', 'pass'],
  failed: ['失败', 'block'],
  skipped: ['跳过', 'warn'],
  'not-run': ['未执行', 'warn'],
  'rolled-back': ['已回滚', 'warn'],
})

// 历史升级回执的逐插件结果。
function PluginItemList(props) {
  const items = Array.isArray(props.items) ? props.items : []
  if (items.length === 0) return null
  return h('div', { className: 'dm-checks' }, items.map((item) => {
    const label = PLUGIN_ITEM_LABELS[item.state] || [item.state, '']
    return h('div', { className: 'dm-check', key: item.name },
      h('span', { className: 'dm-check__status' + (label[1] ? ' dm-check__status--' + label[1] : '') }, label[0]),
      h('div', { className: 'dm-check__body' },
        h('div', null, item.name + (item.from || item.to
          ? ' ' + (item.from || '未知') + (item.to ? ' → ' + item.to : '')
          : '')),
        item.error ? h('div', { className: 'dm-check__detail' }, item.error) : null,
        item.reason ? h('div', { className: 'dm-check__detail' }, item.reason) : null))
  }))
}

// 升级状态区:进行中显示宿主安装进度，结束后显示事务结果、历史插件明细与健康检查。
function UpgradeCard(props) {
  const upgrade = props.status.upgrade
  const last = upgrade && upgrade.last
  const progress = upgrade && upgrade.progress
  const health = last && last.health
  const healthFailed = health?.failed ?? []
  const healthBundleErrors = health?.bundleErrors ?? []
  const pluginUpgrade = last && last.plugins
  const pluginSummary = pluginUpgradeSummaryLine(pluginUpgrade)
  const lastStartedAt = Number(last && (last.startedAt || last.switchedAt))
  const historical = Boolean(upgrade && (upgrade.historical === true
    || (last && last.historical === true)
    || (props.status.bootAt && lastStartedAt && lastStartedAt < props.status.bootAt)))
  const pluginUpgradeWarning = hasPluginUpgradeFailure(pluginUpgrade)
  const resultKind = upgradeResultKind(last)
  const receiptKey = upgrade && !upgrade.running && (resultKind === 'failed' || resultKind === 'succeeded')
    ? upgradeReceiptKey(last, resultKind) : null
  const autoReceiptKey = shouldAutoAckReceipt(last) ? receiptKey : null
  const receiptSeen = receiptKey !== null && ((last.receiptSeen === true && last.receiptResult === resultKind) || upgradeReceiptSeen(receiptKey))
  const [, updateReceipt] = useState(0)
  function dismissReceipt() {
    if (!receiptKey || receiptSeen) return
    const markSeen = () => {
      markUpgradeReceiptSeen(receiptKey)
      updateReceipt((version) => version + 1)
    }
    if (!last.operationId || last.receiptLocalOnly === true) {
      markSeen()
      return
    }
    post(RECEIPT_ACK_URL, { operationId: last.operationId, result: resultKind }).then(markSeen).catch(() => {})
  }
  useEffect(() => {
    if (autoReceiptKey && !receiptSeen) dismissReceipt()
  }, [autoReceiptKey, receiptSeen])
  if (!upgrade || (!upgrade.running && !last) || receiptSeen) return null
  const receiptDismissible = canDismissUpgradeReceipt(upgrade, last, autoReceiptKey)
  return h('div', { className: 'dm-card' },
    h('div', { className: 'dm-card__head' },
      h('span', { className: 'dm-card__title' }, historical ? '上次升级' : '升级'),
      receiptDismissible
        ? h('div', { className: 'dm-card__actions' },
            h('button', { className: 'dm-btn dm-btn--ghost', onClick: dismissReceipt }, '知道了'))
        : null),
    upgrade.running
      ? h('div', { className: 'dm-progress' },
          h('div', { className: 'dm-field__control' },
            h('span', { className: 'dm-warn' }, upgradePhaseLabel(progress)),
            h('span', { className: 'dm-meta' }, last && last.targetVersion ? '目标 ' + last.targetVersion : ''),
            h('span', { className: 'dm-meta' }, '已用时 ' + fmtElapsed(progress ? progress.startedAt : (last ? last.startedAt : Date.now())))),
          progress && progress.phaseElapsedMs > 0
            ? h('div', { className: 'dm-progress__meta' }, '本阶段已用时 ' + fmtDuration(progress.phaseElapsedMs))
            : null,
          progress && progress.outputTail
            ? h('pre', { className: 'dm-log', 'aria-label': 'npm 输出' }, progress.outputTail)
            : h('div', { className: 'dm-progress__meta' }, '等待 npm 输出…'))
      : h('div', { className: 'dm-field' },
          h('span', { className: 'dm-field__label' }, historical ? '上次结果' : '结果'),
          h('div', { className: 'dm-field__main' },
            resultKind === 'succeeded'
              ? h('span', { className: 'dm-ok' }, upgradeFinalText(last))
              : h('div', { className: 'dm-notice ' + (resultKind === 'failed' ? 'dm-notice--error' : 'dm-notice--warn') },
                  upgradeFinalText(last, true)),
            historical
              ? h('div', { className: 'dm-dialog__hint' },
                  '来自上次宿主运行的记录'
                  + (last.targetVersion ? ' · 目标 ' + last.targetVersion : '')
                  + (fmtTime(last.switchedAt || last.startedAt || last.finishedAt) ? ' · ' + fmtTime(last.switchedAt || last.startedAt || last.finishedAt) : '')
                  + ';本次启动未发起升级')
              : null,
            last.pending === true && resultKind === 'failed'
              ? h('div', { className: 'dm-notice dm-notice--warn' }, '版本链接已切换，需重启宿主以加载目标版本。')
              : null,
            stoppedWorkSummaryLine(last.stoppedWork)
              ? h('div', { className: 'dm-notice dm-notice--warn' }, stoppedWorkSummaryLine(last.stoppedWork) + '，请检查后继续')
              : null,
            pluginUpgrade?.requested === true && (pluginSummary || pluginUpgrade.error)
              ? h('div', { className: pluginUpgradeWarning ? 'dm-notice dm-notice--warn' : 'dm-field__hint' },
                  pluginSummary,
                  pluginUpgrade.error ? h('div', null, pluginUpgrade.error) : null,
                  pluginUpgrade.items?.length > 0
                    ? h('details', { className: 'dm-details' },
                        h('summary', null, '插件明细'),
                        h(PluginItemList, { items: pluginUpgrade.items }))
                    : null)
              : null,
            health?.available === false
              ? h('div', { className: 'dm-notice dm-notice--warn' },
                  '插件健康检查不可用:' + (health.unavailableReason || '宿主未提供插件清单'))
              : null,
            health?.ok === false || healthFailed.length > 0 || healthBundleErrors.length > 0
              ? h('div', { className: 'dm-notice dm-notice--error' },
                  (health?.ok === false ? '插件健康检查未通过:' : '已发现插件异常:')
                  + '失败 ' + healthFailed.length + ' 个,插件错误 ' + healthBundleErrors.length + ' 个'
                  + (healthFailed.length > 0 ? '(' + healthFailed.map((row) => row.moduleName || row.entryId).join(', ') + ')' : '')
                  + (healthBundleErrors.length > 0 ? '(' + healthBundleErrors.map((row) => row.name + ':' + row.error).join(', ') + ')' : ''))
              : null,
            Array.isArray(last.safeModeRestoreError) && last.safeModeRestoreError.length > 0
              ? h('div', { className: 'dm-notice dm-notice--error' },
                  '安全模式恢复失败:' + last.safeModeRestoreError.map((row) => row.name).join(','))
              : null)),
  )
}

// 冷安全模式按记录逐个恢复；旧记录保留原有批量操作。
function SafeModeCard(props) {
  const record = props.status.safeMode
  if (!record || record.active !== true || !Array.isArray(record.disabled) || record.disabled.length === 0) return null
  const cold = record.kind === 'cold'
  const busy = Boolean(props.busy.safeMode)
  const disabled = busy || Boolean(props.restarting)
  const pluginBadge = (plugin) => h('span', { className: 'dm-badge', key: plugin.name }, plugin.name + (plugin.version ? ' ' + plugin.version : ''))
  return h('div', { className: 'dm-card' },
    h('div', { className: 'dm-card__head' },
      h('span', { className: 'dm-card__title' }, '安全模式'),
      !cold ? h('div', { className: 'dm-card__actions' },
        h('button', { className: 'dm-btn', disabled, onClick: () => props.onRestore() }, busy ? '恢复中…' : '恢复全部插件')) : null),
    h('div', { className: 'dm-field' },
      h('span', { className: 'dm-field__label' }, '已禁用'),
      h('div', { className: 'dm-field__main' },
        cold ? record.disabled.map((plugin) => h('div', { className: 'dm-field__control', key: plugin.name },
          pluginBadge(plugin),
          h('button', {
            className: 'dm-btn',
            disabled: disabled || record.recoverable !== true,
            'aria-label': '启用 ' + plugin.name,
            onClick: () => props.onRestore(plugin.name),
          }, busy ? '恢复中…' : '启用')))
          : h('div', { className: 'dm-field__control' }, record.disabled.map(pluginBadge)),
        h('div', { className: 'dm-field__hint' }, cold
          ? record.recoverable === true ? '这些插件在安全模式升级时被停用，可按需逐项启用。' : '目标版本尚未确认健康，暂不能启用；请核对升级状态。'
          : '这些插件在升级前被临时禁用;恢复后需重启宿主生效。'))),
  )
}

// 重启确认按钮文案:armed 且有活跃计数时改「仍要重启」,点发即带 force 越过门控
// LOGIC-BEGIN restartConfirmLabel
function restartConfirmLabel(armed, activeWorkTotal) {
  if (!armed) return '重启宿主'
  return activeWorkTotal > 0 ? '仍要重启(' + activeWorkTotal + ' 项活跃工作)' : '确认重启'
}
// LOGIC-END restartConfirmLabel

// 运维区:两段式重启 + 托管环境说明。
function OpsCard(props) {
  return h('div', { className: 'dm-card' },
    h('div', { className: 'dm-card__head' }, h('span', { className: 'dm-card__title' }, '重启')),
    h('div', { className: 'dm-field' },
      h('span', { className: 'dm-field__label' }, '宿主进程'),
      h('div', { className: 'dm-field__main' },
        h('div', { className: 'dm-field__control' },
          h('button', {
            className: 'dm-btn dm-btn--danger' + (props.armed ? ' dm-btn--danger-armed' : ''),
            disabled: props.restarting,
            onClick: props.onRestart,
          }, restartConfirmLabel(props.armed, props.activeWorkTotal))),
        h('div', { className: 'dm-field__hint' },
          '重启直接终止宿主进程,以非零退出码 75 离场;依赖进程管理器(pm2 自动拉起 / systemd 默认 Restart=on-failure / supervisor 默认 autorestart=unexpected 等托管循环)据此重启,手动终端启动的进程不会自动恢复。',
          '重启可能中断工作。即使装有自动继续插件，也不保证恢复任务。请在重启后核对会话、队列和后台任务。'),
        h('div', { className: 'dm-field__hint' }, '重启后本页自动检测宿主恢复并刷新;若长时间未恢复请手动刷新。'))),
  )
}

// 开关的 checkbox + 轨道对,checkbox 语义保留仅视觉隐藏
function switchToggle(props) {
  return [
    h('input', { type: 'checkbox', ...props }),
    h('span', { className: 'dm-switch__track' }, h('span', { className: 'dm-switch__thumb' })),
  ]
}

// 安装确认弹窗:普通和安全模式各自预检,切换后不沿用旧报表。
// LOGIC-BEGIN preflightRecoveryBlock
// 预检阻断说明与恢复入口:预检弹窗与恢复卡共用同一渲染。
function preflightRecoveryBlock(recovery, h, options) {
  if (!recovery || typeof recovery !== 'object') return null
  const busy = Boolean(options && options.busy)
  const recoverable = recovery.kind === 'recoverable' && recovery.canRecover === true && !(options && options.restarting)
  const canRecover = recoverable && !busy
  return h('div', { className: 'dm-notice dm-notice--warn' },
    h('div', { className: 'dm-field__control' },
      h('span', null, recovery.kind === 'recoverable' ? '升级已中断，修复后才能重新安装。' : recovery.kind === 'blocked' ? '升级恢复受阻，请先处理下方原因。' : recovery.kind === 'running' ? '恢复进行中，请等待完成。' : '升级已恢复，可以重新检测。'),
      recoverable
        ? h('button', { className: 'dm-btn dm-btn--primary', disabled: !canRecover, onClick: options && options.onRecover },
            busy ? '恢复中…' : '确认修复')
        : null,
      options && options.copyButton ? options.copyButton : null),
    recovery.summary ? h('div', { className: 'dm-field__hint' }, recovery.summary) : null,
    Array.isArray(recovery.details) && recovery.details.length > 0
      ? h('details', { className: 'dm-details' },
          h('summary', null, '诊断详情'),
          h('ul', { className: 'dm-recovery__details' }, recovery.details.map((line, index) => h('li', { key: index }, line))))
      : null)
}
// LOGIC-END preflightRecoveryBlock

function UpgradeDialog(props) {
  const status = props.status
  const targetVersion = status.channelLatest
  const changeLine = buildInstallChangeLine(status)
  const [autoRestart, setAutoRestart] = useState(true)
  const [intent, setIntent] = useState({ safeMode: false })
  const [ignorePluginBlocks, setIgnorePluginBlocks] = useState(false)
  const [result, setResult] = useState(null)
  const [refreshNonce, setRefreshNonce] = useState(0)
  const [optionReport, setOptionReport] = useState(null)
  const [homeTipAnchor, setHomeTipAnchor] = useState(null)
  const homeTipFrom = (event) => {
    const rect = event.currentTarget.getBoundingClientRect()
    setHomeTipAnchor({ kind: 'rect', left: rect.left, top: rect.top, width: rect.width, height: rect.height })
  }
  const options = optionReport && optionReport.targetVersion === targetVersion ? optionReport.options : null
  const safeModeSupported = status.safeModeUpgradeAvailable === true
  const safeMode = safeModeSupported && intent.safeMode
  // 恢复结论变化(如修复成功/失败)时重新预检,避免停留在旧阻断结果。
  const recoveryKey = status.recovery ? [status.recovery.kind, status.recovery.operationId, status.recovery.summary].join('\u0000') : ''
  useEffect(() => {
    const controller = new AbortController()
    const request = { targetVersion, intent, safeMode, ignorePluginBlocks, nonce: refreshNonce }
    const payload = safeMode ? { targetVersion, safeMode: true } : { targetVersion }
    if (safeMode && intent.whitelist !== undefined) payload.safeModeWhitelist = intent.whitelist
    if (ignorePluginBlocks) payload.ignorePluginBlocks = true
    setResult(null)
    post(PREFLIGHT_URL, payload, controller.signal)
      .then((report) => {
        if (controller.signal.aborted) return
        if (safeMode) setOptionReport(Array.isArray(report.safeMode?.options) ? { targetVersion, options: report.safeMode.options } : null)
        setResult({ ...request, report })
      })
      .catch((error) => {
        if (!controller.signal.aborted) setResult({ ...request, error: error?.message ?? String(error) })
      })
    return () => controller.abort()
  }, [targetVersion, safeMode, intent, ignorePluginBlocks, refreshNonce, recoveryKey])
  // 新意图首帧也必须禁提交,不能等 effect 清理旧报表。
  const current = result?.targetVersion === targetVersion && result?.intent === intent && result?.safeMode === safeMode && result?.ignorePluginBlocks === ignorePluginBlocks && result?.nonce === refreshNonce ? result : null
  const preflight = current?.report ?? null
  const preflightError = current?.error ?? null
  const recovery = preflight?.recovery ?? status.recovery ?? null
  const coldPreview = preflight?.safeMode
  const candidates = coldPreview?.candidates ?? []
  const selected = new Set(intent.whitelist ?? options?.filter(row => row.selected).map(row => row.name))
  function toggleWhitelist(name, checked) {
    setIntent(previous => {
      const next = new Set(previous.whitelist ?? selected)
      if (checked) next.add(name)
      else next.delete(name)
      return { ...previous, whitelist: [...next] }
    })
  }
  const safeModeDisabled = !safeMode && preflight !== null && coldPreview?.available !== true
  // 恢复未完成或受阻时,即使预检通过也不得越过恢复门禁开始安装(普通与安全模式均适用)。
  // LOGIC-BEGIN recoveryBlocksInstall
  function recoveryBlocksInstall(recovery) {
    return recovery !== null && typeof recovery === 'object' && ['running', 'blocked', 'recoverable'].includes(recovery.kind)
  }
  // LOGIC-END recoveryBlocksInstall
  const startDisabled = preflightError !== null
    || (safeMode && intent.whitelist !== undefined && !Array.isArray(coldPreview?.options))
    || recoveryBlocksInstall(recovery)
    || !canStartInstall(status, props.busy, props.restarting, preflight, safeMode)
  const restartAfterInstall = safeMode || autoRestart
  const finishLine = restartAfterInstall
    ? '安装完成后宿主将立即退出切换版本:托管启动时由进程管理器拉起,手动终端启动时需你重新运行宿主;页面随宿主恢复自动刷新。'
    : '安装完成后宿主继续运行当前版本,需手动重启宿主加载新版本;重启前不能再次发起升级。'
  return h('div', { className: 'dm-dialog__mask', onClick: props.onCancel },
    h('div', { className: 'dm-dialog', role: 'dialog', 'aria-modal': 'true', onClick: (e) => e.stopPropagation() },
      h('div', { className: 'dm-dialog__title' }, '确认安装'),
      h('div', { className: 'dm-dialog__hint' }, '版本变更:当前 运行 ' + (status.runningVersion || '未知') + ' / 已装 ' + (status.installedVersion || '未知')),
      h('div', { className: 'dm-notice dm-notice--warn' }, changeLine),
      h('div', { className: 'dm-notice dm-notice--warn' },
        '切换版本前会直接中断运行中的回合、后台任务和终端，即使关闭自动重启也一样。重启只针对宿主，不保证任务继续。请先保存工作。'),
      safeModeSupported ? h('label', { className: 'dm-switch' },
        ...switchToggle({ checked: safeMode, disabled: safeModeDisabled, onChange: (e) => {
           const checked = e.target.checked
           setOptionReport(null)
           setIntent({ safeMode: checked })
         } }),
        '使用安全模式升级') : null,
      safeModeSupported && safeModeDisabled && coldPreview?.reason
        ? h('div', { className: 'dm-dialog__hint' }, '安全模式不可用：' + coldPreview.reason) : null,
      safeMode && (options !== null || intent.whitelist !== undefined) ? h('div', { role: 'group', 'aria-label': '本次安全模式白名单' },
        h('div', null, '本次安全模式白名单'),
        h('div', { className: 'dm-dialog__hint' }, '勾选的第三方插件将在本次升级中保留，改动仅对本次生效。'),
        options?.length === 0 && coldPreview?.available === true
          ? h('div', { className: 'dm-whitelist__empty' }, '没有可选的第三方插件') : null,
        options?.length > 0 ? h('div', { className: 'dm-whitelist' }, options.map(row => h('label', { key: row.name, className: 'dm-switch' },
          ...switchToggle({ checked: selected.has(row.name), onChange: e => toggleWhitelist(row.name, e.target.checked) }),
          h('span', { className: 'dm-whitelist__body' }, row.name + (row.version ? ' ' + row.version : ''))))) : null,
        intent.whitelist !== undefined ? h('button', { className: 'dm-btn dm-btn--ghost', onClick: () => {
          setOptionReport(null)
          setIntent({ safeMode: true })
        } }, '恢复默认白名单') : null) : null,
      ignorePluginBlocks || preflight?.pluginCompatibilityBlocked === true
        ? h('label', { className: 'dm-switch' },
            ...switchToggle({ checked: ignorePluginBlocks, onChange: (e) => {
              setResult(null)
              setIgnorePluginBlocks(e.target.checked)
            } }),
            '忽略插件兼容阻断（强制安装）')
        : null,
      ignorePluginBlocks
        ? h('div', { className: 'dm-notice dm-notice--warn' },
            '已忽略插件兼容阻断：不兼容插件不会被停用或升级，强制安装后可能加载失败或导致宿主异常。')
        : null,
      h('div', { className: 'dm-dialog__hint', 'aria-live': 'polite' }, '升级前检查:' + preflightSummaryLine(preflight, safeMode)),
      preflightRecoveryBlock(recovery, h, { busy: props.busy?.recovery, restarting: props.restarting,
        onRecover: () => props.onRecoverRecovery && props.onRecoverRecovery(recovery?.operationId),
        copyButton: h(RecoveryCopyButton, { recovery, onCopyError: props.onCopyError }) }),
      preflightError !== null
        ? h('div', { className: 'dm-notice dm-notice--error' }, '检查失败:' + preflightError)
        : null,
      h('div', { className: 'dm-field__control' },
        h('button', {
          className: 'dm-btn',
          disabled: Boolean(props.busy?.refresh),
          onClick: () => { setResult(null); setRefreshNonce((value) => value + 1) },
        }, preflightError !== null ? '重试检测' : '重新检测')),
      preflight === null && preflightError === null
        ? h('div', { className: 'dm-skeleton', 'aria-busy': 'true' },
            [0, 1, 2].map((index) => h('div', { className: 'dm-skeleton__row', key: index })))
        : null,
      preflight !== null && Array.isArray(preflight.checks)
        ? h('div', { className: 'dm-checks' },
            orderPreflightChecks(preflight.checks).map((check) => h('div', { className: 'dm-check', key: check.id },
              h('span', { className: 'dm-check__status dm-check__status--' + check.status }, check.status === 'pass' ? '通过' : check.status === 'warn' ? '注意' : '阻断'),
              h('div', { className: 'dm-check__body' },
                h('div', null, check.label),
                check.detail ? h('div', { className: 'dm-check__detail' }, check.detail) : null))))
        : null,
      preflight !== null && Array.isArray(preflight.plugins) && preflight.plugins.length > 0
        ? h('details', { className: 'dm-details' },
            h('summary', null, '插件兼容明细(' + ((preflight.pluginSummary && preflight.pluginSummary.warn) || 0) + ' 未验证 / ' + ((preflight.pluginSummary && preflight.pluginSummary.block) || 0) + ' 不兼容)'),
            h('div', { className: 'dm-checks' }, preflight.plugins.map((plugin) => {
              const willDisable = safeMode && candidates.some(row => row.name === plugin.name)
              const finding = willDisable ? 'warn' : plugin.status
              return h('div', { className: 'dm-check', key: plugin.name },
                h('span', { className: 'dm-check__status dm-check__status--' + finding }, willDisable ? '将停用' : finding === 'ok' ? '通过' : finding === 'warn' ? '注意' : '阻断'),
                h('div', { className: 'dm-check__body' },
                  h('div', null, plugin.name + (plugin.version ? ' ' + plugin.version : '')),
                  h('div', { className: 'dm-check__detail' }, plugin.reasons.join('; '))))
            })))
        : null,
      safeMode && candidates.length > 0
        ? h('div', { className: 'dm-dialog__hint' }, '以下插件将在切换版本前临时禁用，升级后可逐项启用：',
            h('div', { className: 'dm-checks' }, candidates.map((plugin) => h('div', { className: 'dm-check__body', key: plugin.name },
              plugin.name + (plugin.version ? ' ' + plugin.version : ''))))) : null,
      h('div', { className: 'dm-dialog__hint' }, safeMode
        ? '安全模式只安装宿主，不更新插件，切换版本时立即重启。'
        : '插件同步升级不可用：当前宿主未接入离线升级控制器。本次仅安装宿主，不会更新或禁用插件。'),
      h('div', { className: 'dm-dialog__hint' }, finishLine),
      h('div', { className: 'dm-dialog__hint' },
        h('div', { className: 'dm-field__control' },
          h('span', null, '启动失败？救援命令：'),
          h('code', { className: 'dm-check__detail', style: { whiteSpace: 'nowrap', overflowX: 'auto', maxWidth: '100%' } }, status.rescueCommand || '救援命令不可用')),
        h('div', { className: 'dm-dialog__hint' }, '先在宿主终端将 DSH_HOME 设为 ',
          h('span', {
            className: 'dm-tip-target',
            tabIndex: 0,
            onMouseEnter: homeTipFrom,
            onMouseLeave: () => setHomeTipAnchor(null),
            onFocus: homeTipFrom,
            onBlur: () => setHomeTipAnchor(null),
          }, status.rescueHomeDisplay || '宿主实际用户目录（请检查启动配置）'),
          h(Tooltip, { key: 'tip', anchor: homeTipAnchor, panelSelector: '.dm-panel' },
            '实际路径:' + (status.rescueHome || '宿主实际用户目录（请检查启动配置）')),
          '。命令会清除同名救援 profile；先备份或改用不存在的名称。'),
        h('details', { className: 'dm-details' },
          h('summary', null, '展开救援说明'),
          h('div', { className: 'dm-check__detail' },
            '打开终端显示的网址进入救援界面。它不会修复原 profile，也仍会读取家目录级 cordis.patch.yml。',
            h('br'),
            '点击「开始安装」后，插件会在安装前更新 DSH 用户目录中的 rescue.txt（默认 ~/.dsh/rescue.txt）。'))),
      h('label', { className: 'dm-switch' },
        ...switchToggle({ checked: restartAfterInstall, disabled: safeMode, onChange: (e) => setAutoRestart(e.target.checked) }),
        '安装后自动重启宿主',
      ),
      h('div', { className: 'dm-dialog__actions' },
        h('button', { className: 'dm-btn', onClick: props.onCancel }, '取消'),
        h('button', {
          className: 'dm-btn dm-btn--primary',
          disabled: startDisabled,
          onClick: () => props.onConfirm(targetVersion, restartAfterInstall, safeMode, coldPreview?.fingerprint, intent.whitelist, ignorePluginBlocks),
        }, preflight === null ? '检查中…' : '开始安装'),
      ),
    ),
  )
}

// release 正文为 markdown+HTML 混排,轻量行渲染:剥 HTML 标签,标题加粗,列表缩进。
// 全部经 React 文本节点输出(自动转义),外部数据不进 innerHTML;key 用行序号,静态一次性渲染
function renderNotesBody(body) {
  const nodes = []
  let index = 0
  for (const rawLine of String(body || '').split('\n')) {
    const line = rawLine.replace(/<[^>]*>/g, '').replace(/\r$/, '')
    const base = line.trim()
    const key = 'n' + (index++)
    if (base.length === 0) {
      nodes.push(h('div', { className: 'dm-notes__gap', key }))
    } else if (/^#{1,6}\s+/.test(base)) {
      nodes.push(h('div', { className: 'dm-notes__h', key }, base.replace(/^#{1,6}\s+/, '')))
    } else if (/^[-*]\s+/.test(base)) {
      nodes.push(h('div', { className: 'dm-notes__li', key }, '• ' + base.replace(/^[-*]\s+/, '')))
    } else {
      nodes.push(h('div', { key }, line))
    }
  }
  return nodes
}

// 更新内容弹窗:按版本拉取 GitHub release 说明,展示版本、发布时间、正文与源站链接;
// 每次打开重新挂载(MaintainApp 条件渲染),拉取失败在窗内展示错误并提供重试与 releases 页兜底
function ReleaseNotesDialog(props) {
  const [state, setState] = useState({ phase: 'loading', data: null, error: null })
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let active = true
    setState({ phase: 'loading', data: null, error: null })
    api(RELEASE_NOTES_URL)
      .then((data) => { if (active) setState({ phase: 'ok', data, error: null }) })
      .catch((error) => { if (active) setState({ phase: 'error', data: null, error }) })
    return () => { active = false }
  }, [props.version, attempt])
  const data = state.phase === 'ok' ? state.data : null
  return h('div', { className: 'dm-dialog__mask', onClick: props.onClose },
    h('div', { className: 'dm-dialog', role: 'dialog', 'aria-modal': 'true', onClick: (e) => e.stopPropagation() },
      h('div', { className: 'dm-dialog__title' }, '更新内容(' + (data ? data.version : props.version) + ')'),
      state.phase === 'loading'
        ? h('div', { className: 'dm-skeleton', 'aria-busy': 'true' },
            [0, 1, 2].map((index) => h('div', { className: 'dm-skeleton__row', key: index })))
        : null,
      state.phase === 'error'
        ? h('div', { className: 'dm-notice dm-notice--error' },
            '拉取失败:' + (state.error && state.error.message ? state.error.message : String(state.error)))
        : null,
      state.phase === 'error'
        ? h('div', { className: 'dm-dialog__actions' },
            h('button', { className: 'dm-btn', onClick: () => setAttempt(attempt + 1) }, '重试'))
        : null,
      data
        ? h('div', { className: 'dm-row' },
            h('span', { className: 'dm-meta' }, '发布于 ' + (fmtTime(Date.parse(data.publishedAt)) || '未知时间')),
            data.url ? h('a', { className: 'dm-link', href: data.url, target: '_blank', rel: 'noreferrer' }, '在 GitHub 查看') : null,
          )
        : null,
      data
        ? (data.body.length > 0
            ? h('details', { className: 'dm-details', open: true },
                h('summary', null, '更新说明'),
                h('div', { className: 'dm-notes' }, renderNotesBody(data.body)))
            : h('div', { className: 'dm-meta' }, '该版本无发布说明'))
        : null,
      h('div', { className: 'dm-dialog__actions' },
        // 源站兜底入口恒在:拉取失败时仍需可直达 releases 页
        h('a', { className: 'dm-link', href: RELEASES_PAGE_URL, target: '_blank', rel: 'noreferrer' }, 'GitHub 全部版本说明'),
        h('button', { className: 'dm-btn', onClick: props.onClose }, '关闭'),
      ),
    ),
  )
}

function MaintainApp() {
  const [status, setStatus] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState({})
  const [upgradeDialogOpen, setUpgradeDialogOpen] = useState(false)
  const [restartArmed, setRestartArmed] = useState(false)
  const [restarting, setRestarting] = useState(false)
  // 更新内容弹窗的版本:非 null 即打开;重启等待态随 upgradeDialogOpenLive 同款派生关闭
  const [notesVersion, setNotesVersion] = useState(null)
  // 重启探测的跨拍状态快照 {lost,pid,bootAt,readyStreak}:lost 与 readyStreak 随拍更新,
  // pid/bootAt 保持确认时刻基线不可被拍结果覆盖,否则重启判定恒 false;null=未在等待态
  const restartPrevRef = useRef(null)
  const restartPendingRef = useRef(false)
  // 切换退出接管防重入:接管无 POST 在途语义(restartPendingRef),需独立一次性令牌
  const switchExitTakenRef = useRef(false)

  function markBusy(key, value) {
    setBusy((prev) => Object.assign({}, prev, { [key]: value }))
  }

  function load(isCurrent = () => true) {
    // 首次挂载消费预取快照(缺失/失败回退现拉),此后每次挂载现拉
    const primed = statusPrefetch
    statusPrefetch = null
    const base = primed !== null ? primed.then((snap) => (snap !== null ? snap : api(STATUS_URL))) : api(STATUS_URL)
    return base.then((next) => {
      if (!isCurrent()) return null
      setStatus(next)
      setError(null)
      return next
    }).catch((loadError) => {
      if (isCurrent()) setError('读取状态失败:' + (loadError && loadError.message ? loadError.message : String(loadError)))
      return null
    })
  }

  // 观察器快照优先于尚未完成的初始加载，两路共用切换退出接管守卫。
  useEffect(() => {
    let initialLoadCurrent = true
    const unsubscribe = subscribeUpgradeStatus((snapshot) => {
      initialLoadCurrent = false
      if (snapshot !== null) setStatus(snapshot)
      takeOverSwitchExit(snapshot)
    })
    void load(() => initialLoadCurrent).then((next) => {
      if (!initialLoadCurrent || next === null) return
      takeOverSwitchExit(next)
      ensureUpgradeWatch(next)
    })
    return () => {
      initialLoadCurrent = false
      unsubscribe()
    }
  }, [])

  // 切换退出接管守卫:快照带 exitScheduled 且未在等待/接管态时,以该快照为基线自动进入
  // 重启等待(复用 restartTick 探测,无需用户点击);switchExitTakenRef 防多拍重入
  function takeOverSwitchExit(snapshot) {
    if (snapshot === null || !snapshot.upgrade || !snapshot.upgrade.last) return
    if (snapshot.upgrade.last.exitScheduled !== true) return
    if (restartPendingRef.current === true || switchExitTakenRef.current === true) return
    switchExitTakenRef.current = true
    beginRestartWait({ lost: false, pid: snapshot.pid, bootAt: snapshot.bootAt, readyStreak: 0 })
  }

  function beginRestartWait(baseline) {
    restartPrevRef.current = baseline
    setError(null)
    setRestarting(true)
  }

  // 重启判定与 core.mjs shouldReloadAfterRestart 同源:client 半区无法 import ESM,修改需两处同步。
  // prev/next 均为 {lost,pid,bootAt} 快照:lost=经历失联(强信号);bootAt=宿主进程启动时刻,
  // 变化即重启(容器 pid 恒 1 场景的唯一可靠信号);pid 比对为 bootAt 缺失时的退化路径
  // LOGIC-BEGIN shouldReloadAfterRestart
  function shouldReloadAfterRestart(prev, next) {
    if (prev.lost) return true
    if (typeof prev.bootAt === 'number' && typeof next.bootAt === 'number') return prev.bootAt !== next.bootAt
    return typeof prev.pid === 'number' && typeof next.pid === 'number' && prev.pid !== next.pid
  }
  // LOGIC-END shouldReloadAfterRestart

  // LOGIC-BEGIN pageReady
  function pageReady(pageFetch) {
    return pageFetch.then(
      (response) => Boolean(response && response.ok)
        && /^text\/html\b/i.test(String(response.headers.get('content-type') || '')),
      () => false,
    )
  }
  // LOGIC-END pageReady

  // LOGIC-BEGIN restartTick
  // 重启等待的单拍决策:超时收尾;status 失败记失联;宿主重启判定通过后还须主文档可加载才刷新——
  // status 可达只证明 API 路由已注册,宿主页面服务的 fallback 注册晚于插件路由,
  // 该窗口期内整页刷新会拿到宿主裸 404;就绪须连续多拍确认(readyStreak 跨拍由调用方持有,
  // 任何失联/未确认/未就绪拍都清零),达标返回 reload,刷新动作由调用方延迟执行
  async function restartTick({ now, deadlineAt, prev, readyStreak, statusFetch, pageFetch }) {
    if (now >= deadlineAt) return { action: 'timeout', lost: prev.lost, readyStreak }
    let next
    try {
      next = await statusFetch()
    } catch {
      return { action: 'wait', lost: true, readyStreak: 0 }
    }
    const snapshot = { lost: false, pid: next ? next.pid : null, bootAt: next ? next.bootAt : null }
    if (!shouldReloadAfterRestart(prev, snapshot)) {
      return { action: 'wait', lost: prev.lost, readyStreak: 0 }
    }
    const ready = await pageReady(pageFetch())
    const streak = ready ? readyStreak + 1 : 0
    return { action: streak >= RESTART_READY_REQUIRED ? 'reload' : 'wait', lost: prev.lost, readyStreak: streak }
  }
  // LOGIC-END restartTick

  // 重启确认后顺序轮询(restartTick 拍决策):任意时刻至多一拍在途(settle 后排下一拍),
  // 消除 setInterval 重叠拍的失联标记回退与超时后迟到拍 reload 竞态;卸载经 AbortController 中止
  useEffect(() => {
    if (!restarting) {
      restartPrevRef.current = null
      return
    }
    const deadlineAt = Date.now() + RESTART_TIMEOUT_MS
    const controller = new AbortController()
    const probeSignal = () => AbortSignal.any([controller.signal, AbortSignal.timeout(RESTART_POLL_TIMEOUT_MS)])
    ;(async () => {
      while (!controller.signal.aborted) {
        const prev = restartPrevRef.current
        if (prev === null) return
        const tick = await restartTick({
          now: Date.now(),
          deadlineAt,
          prev,
          readyStreak: prev.readyStreak,
          statusFetch: () => api(STATUS_URL, { signal: probeSignal() }),
          pageFetch: () => fetch(INDEX_URL, { cache: 'no-store', signal: probeSignal() }),
        })
        if (controller.signal.aborted) return
        // 基线不可变契约:仅回写 lost 与 readyStreak,pid/bootAt 保持确认时刻值(见 ref 注释)
        restartPrevRef.current = { ...prev, lost: tick.lost, readyStreak: tick.readyStreak }
        if (tick.action === 'reload') {
          // 刷新放行后的最后缓冲:中止即作废本次刷新(等待态已退出,页面归用户控制)
          await restartSleep(RESTART_SETTLE_DELAY_MS, controller)
          if (controller.signal.aborted) return
          window.location.reload()
          return
        }
        if (tick.action === 'timeout') {
          setRestarting(false)
          setError('重启未在 ' + RESTART_TIMEOUT_MS / (60 * 1000) + ' 分钟内完成,宿主可能未被拉起,请检查进程管理器后手动刷新')
          return
        }
        await restartSleep(RESTART_POLL_MS, controller)
      }
    })()
    return () => controller.abort()
  }, [restarting])

  function onRefresh() {
    markBusy('refresh', true)
    post(REFRESH_URL)
      .then((next) => { setStatus(next); setError(null) })
      .catch((refreshError) => notify('检查失败:' + (refreshError && refreshError.message ? refreshError.message : String(refreshError)), 'error'))
      .then(() => markBusy('refresh', false))
  }

  function onChannel(channel) {
    markBusy('channel', true)
    post(CHANNEL_URL, { channel })
      .then((next) => { setStatus(next); setError(null) })
      .catch((channelError) => {
        notify('切换失败:' + (channelError && channelError.message ? channelError.message : String(channelError)), 'error')
        return load()
      })
      .then(() => markBusy('channel', false))
  }

  // 设置编辑公共提交链:校验通过后 POST 持久化,成功以响应快照刷新,失败回读兜底
  function submitEdit(url, body, busyKey, onSaveError) {
    markBusy(busyKey, true)
    post(url, body)
      .then((next) => { setStatus(next); setError(null) })
      .catch((saveError) => {
        notify(onSaveError(saveError), 'error')
        return load()
      })
      .then(() => markBusy(busyKey, false))
  }

  function onPollInterval(raw) {
    const text = typeof raw === 'string' ? raw.trim() : ''
    // 空输入即恢复默认:输入框留空时以 placeholder 展示默认间隔
    if (text.length === 0) {
      submitEdit(POLL_INTERVAL_URL, { seconds: DEFAULT_POLL_INTERVAL_SEC }, 'pollInterval', (error) => '保存失败:' + (error && error.message ? error.message : String(error)))
      return
    }
    const seconds = Number(text)
    if (!Number.isFinite(seconds) || seconds < 0) {
      notify('轮询间隔必须是不小于 0 的秒数', 'error')
      return
    }
    submitEdit(POLL_INTERVAL_URL, { seconds }, 'pollInterval', (error) => '保存失败:' + (error && error.message ? error.message : String(error)))
  }

  // 与 host 的 isValidRegistryBase 同源:client 半区无法 import ESM,修改需两处同步。
  // 拒绝带 query/hash 的输入:拼接 dist-tags API 路径时 search 会吞掉路径导致检查恒败
  // LOGIC-BEGIN isValidRegistryBase
  function isValidRegistryBase(value) {
    if (typeof value !== 'string') return false
    try {
      const parsed = new URL(value.trim())
      return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.search === '' && parsed.hash === ''
    } catch {
      return false
    }
  }
  // LOGIC-END isValidRegistryBase

  function onRegistryBase(raw) {
    const base = typeof raw === 'string' ? raw.trim() : ''
    // 空输入即恢复默认:输入框留空时以 placeholder 展示官方源
    if (base.length === 0) {
      submitEdit(REGISTRY_BASE_URL, { base: DEFAULT_REGISTRY_BASE }, 'registryBase', (error) => '保存失败:' + (error && error.message ? error.message : String(error)))
      return
    }
    if (!isValidRegistryBase(base)) {
      notify('registry 基地址须为 http(s) 地址且不带查询串或锚点', 'error')
      return
    }
    submitEdit(REGISTRY_BASE_URL, { base }, 'registryBase', (error) => '保存失败:' + (error && error.message ? error.message : String(error)))
  }

  function onSafeModeWhitelist(plugins) {
    const list = Array.isArray(plugins) ? plugins : []
    submitEdit(SAFE_MODE_WHITELIST_URL, { plugins: list }, 'safeModeWhitelist', (error) => '保存失败:' + (error && error.message ? error.message : String(error)))
  }

  function onUpgrade(targetVersion, autoRestart, safeMode, safeModeFingerprint, safeModeWhitelist, ignorePluginBlocks) {
    setUpgradeDialogOpen(false)
    markBusy('upgrade', true)
    const payload = safeMode ? { targetVersion, safeMode: true, autoRestart: true, safeModeFingerprint } : { targetVersion, autoRestart }
    if (safeMode && safeModeWhitelist !== undefined) payload.safeModeWhitelist = safeModeWhitelist
    if (ignorePluginBlocks === true) payload.ignorePluginBlocks = true
    post(UPGRADE_URL, payload)
      .then((next) => {
        const snapshot = next && next.status ? next.status : next
        setStatus(snapshot); setError(null)
        if (next?.rescueGuideWritten === false) notify('未能写入救援说明 rescue.txt', 'error')
        // 升级转后台执行:观察器接管状态跟踪与完成提示,页面可离开
        ensureUpgradeWatch(snapshot, true)
      })
      .catch((upgradeError) => notify('升级触发失败:' + (upgradeError && upgradeError.message ? upgradeError.message : String(upgradeError)), 'error'))
      .then(() => markBusy('upgrade', false))
  }

  function onRestoreSafeMode(name) {
    markBusy('safeMode', true)
    post(SAFE_MODE_RESTORE_URL, name === undefined ? {} : { name })
      .then((result) => {
        notify(result.restored ? '已恢复 ' + result.count + ' 个插件' + (result.requiresRestart ? '，重启宿主后生效' : '') : '插件恢复失败：' + (result.failures ?? []).map(row => row.error || row.name).join('；'), result.restored ? 'ok' : 'error')
        return load()
      })
      .catch((restoreError) => notify('恢复失败:' + (restoreError && restoreError.message ? restoreError.message : String(restoreError)), 'error'))
      .then(() => markBusy('safeMode', false))
  }

  function onRestart() {
    if (restartPendingRef.current) return
    if (!restartArmed) {
      setRestartArmed(true)
      return
    }
    setRestartArmed(false)
    setError(null)
    restartPrevRef.current = {
      lost: false,
      pid: status && typeof status.pid === 'number' ? status.pid : null,
      bootAt: status && typeof status.bootAt === 'number' ? status.bootAt : null,
      readyStreak: 0,
    }
    // 先取实时 status 修正基线(页面可能经历过一次未经面板感知的宿主重启),失败退回已有快照
    restartPendingRef.current = true
    api(STATUS_URL, { signal: AbortSignal.timeout(RESTART_POLL_TIMEOUT_MS) })
      .then((fresh) => {
        if (fresh) {
          restartPrevRef.current = {
            lost: false,
            pid: typeof fresh.pid === 'number' ? fresh.pid : restartPrevRef.current.pid,
            bootAt: typeof fresh.bootAt === 'number' ? fresh.bootAt : restartPrevRef.current.bootAt,
            readyStreak: 0,
          }
        }
      })
      .catch(() => {})
      .then(() => {
        setRestarting(true)
        return post(RESTART_URL, activeWorkTotal > 0 ? { force: true } : undefined)
      })
      .then(() => {
        // 宿主重启后内存快照归零,升级观察与浮条随重启作废;
        // 只在受理成功后移除:明确回绝(409 升级互斥)时升级仍在跑,观察器必须存活
        stopUpgradeWatch()
        removeUpgradeFloat()
      })
      .catch((restartError) => {
        if (restartPostLost(restartError)) {
          // 无应答(连接失败/网关失联/中止)不构成宿主状态证据:视为失联继续等待,
          // 由恢复探测或总时长超时收尾
          if (restartPrevRef.current !== null) restartPrevRef.current = { ...restartPrevRef.current, lost: true }
          return
        }
        // 有应答的明确回绝(409 升级互斥/500 能力缺失等):宿主未退出,不得进入等待轮询,
        // 否则会凭"活宿主 + pageReady 恒真"误判已重启而整页刷新
        setRestarting(false)
        // 活跃工作回绝:保留确认态并回写计数(下一拍确认即可带 force)
        if (restartError && restartError.payload && restartError.payload.items) {
          setRestartArmed(true)
          void load()
          notify('存在活跃工作(共 ' + restartError.payload.items.total + ' 项),已保留确认态,再次点击将以 force 重启', 'error')
          return
        }
        notify('重启失败:' + (restartError && restartError.message ? restartError.message : String(restartError)), 'error')
      })
      .then(() => { restartPendingRef.current = false })
  }

  function onRecover(operationId) {
    if (!operationId) {
      notify('缺少可恢复的升级操作标识', 'error')
      return
    }
    markBusy('recovery', true)
    post(RECOVER_URL, { operationId })
      .then((result) => {
        const recovery = result?.recovery ?? null
        setStatus((previous) => previous === null ? previous : ({ ...previous, recovery }))
        if (recovery?.kind === 'recovered') notify('升级已恢复，可重新检测后继续安装', 'ok')
        else if (recovery) notify('恢复未完成：' + (recovery.summary || '请查看诊断详情'), 'error')
        return load()
      })
      .catch((recoverError) => {
        const recovery = recoverError?.payload?.recovery
        if (recovery) setStatus((previous) => previous === null ? previous : ({ ...previous, recovery }))
        notify('恢复失败:' + (recoverError && recoverError.message ? recoverError.message : String(recoverError)), 'error')
        return load()
      })
      .then(() => markBusy('recovery', false))
  }

  if (status === null) {
    return h('div', { className: 'dm-panel' },
      h('style', { 'data-plugin': '@mzzsfy/dsh-maintain', dangerouslySetInnerHTML: { __html: CSS } }),
      h('div', { className: 'dm-head' }, h('span', { className: 'dm-head__hint' }, error !== null ? '状态读取失败' : '正在读取版本与宿主状态…')),
      h('div', { className: 'dm-card' },
        h('div', { className: 'dm-skeleton', 'aria-busy': 'true' },
          [0, 1, 2].map((index) => h('div', { className: 'dm-skeleton__row', key: index })))),
      error !== null ? h('div', { className: 'dm-notice dm-notice--error' }, error) : null)
  }

  // 升级入口不可用即关闭确认弹窗:渲染时派生,不引入 effect。
  // 仅瞬态门(升级进行中/重启中);版本状态与残留锁全放行(重装/回退场景),
  // 提交时 host 的互斥与锁等门控照常工作,拒绝原因经 toast 提示
  const upgradeUnavailable = restarting
    || (status !== null && status.upgrade && status.upgrade.running === true)
  const upgradeDialogOpenLive = upgradeDialogOpen && !upgradeUnavailable
  // 活跃工作计数:重启确认态显示计数并发 force 越过门控
  const activeWorkTotal = status !== null && status.activeWork ? status.activeWork.total : 0
  const notesOpenLive = notesVersion !== null && !restarting

  return h('div', { className: 'dm-panel' },
    h('style', { 'data-plugin': '@mzzsfy/dsh-maintain', dangerouslySetInnerHTML: { __html: CSS } }),
    h('div', { className: 'dm-head' },
      h('span', { className: 'dm-head__title' }, '版本与运维'),
      h('span', { className: 'dm-head__hint' }, HEAD_HINT),
    ),
    restarting ? h('div', { className: 'dm-notice dm-notice--warn' },
      '重启指令已发送,宿主正在退出;恢复后本页自动刷新,请勿关闭页面。') : null,
    status !== null && status.pollRunning === false ? h('div', { className: 'dm-notice dm-notice--warn' },
      '自动轮询未运行(宿主定时服务不可用);可手动点「检查更新」,其余能力不受影响。') : null,
    error !== null ? h('div', { className: 'dm-notice dm-notice--error' }, error) : null,
    h(VersionCard, {
      status,
      busy,
      restartArmed,
      restarting,
      onRefresh,
      onChannel,
      onUpgrade: () => { setRestartArmed(false); setUpgradeDialogOpen(true) },
      onReleaseNotes: () => { setRestartArmed(false); setNotesVersion(status.channelLatest) },
      onRestart,
    }),
    h(RecoveryCard, { status, busy, restarting, onRecover: () => onRecover(status.recovery?.operationId) }),
    h(UpgradeCard, { status, restartArmed, restarting, activeWorkTotal, onRestart }),
    h(SafeModeCard, { status, busy, restarting, onRestore: onRestoreSafeMode }),
    h(OpsCard, { armed: restartArmed, restarting, activeWorkTotal, onRestart }),
    h(SettingsCard, {
      status,
      busy,
      restarting,
      onPollInterval,
      onRegistryBase,
      onSafeModeWhitelist,
    }),
    upgradeDialogOpenLive ? h(UpgradeDialog, {
      status,
      busy,
      restarting,
      onCancel: () => setUpgradeDialogOpen(false),
      onConfirm: onUpgrade,
      onRecoverRecovery: (operationId) => onRecover(operationId ?? status.recovery?.operationId),
    }) : null,
    notesOpenLive ? h(ReleaseNotesDialog, {
      version: notesVersion,
      onClose: () => setNotesVersion(null),
    }) : null,
  )
}

    return {
      inject: ['slots'],
      apply(ctx) {
        void startupStatus.then((status) => notifyStoppedWorkWarning(status?.upgrade?.last))
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: 'maintain', order: 45, label: '版本与运维' },
            () => React.createElement(MaintainApp),
          ))
      },
    }
  },
})
