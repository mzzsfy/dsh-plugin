// 运行看板 Client 半区:悬浮球、面板、徽章、启停按钮、日志视图。
// 以 DSH client-modules 自注册格式发布:__ModuleLoader__.load({id, factory}),
// factory(require) 中 require('react') 由 DSH client runtime 模块表解析。
//
// 入口形态按第 1 节:悬浮球是主入口,不提供主页导航入口。
// 球与面板挂在 document.body 下的独立容器里,不占用宿主的 main / sidebar 槽位
// 宿主设置里的独立分区是管理入口,由 index.js 侧注册。
// 任务数据走 HTTP 路由 /api/dsh-run-dashboard/*，工具运行提示走公共总线。

import * as editorHalf from './client-editor.js'
import { isEditorBase } from './editor-util.js'
import { createEditorView } from './client-editor-view.js'
import { visibleLogLinesOf } from './client-log-noise.js'
import {
  createDeepSearchModal,
  createSearchBar,
  createSearchState,
  hitsOfLine,
} from './client-search-view.js'
import {
  TARGET_FIELD_LABELS,
  TARGET_FIELDS,
  TARGET_TYPES,
  createSettingsSection,
  targetPayloadOf,
} from './client-settings-view.js'
import { afterDuplicate, closedEditorPlan, NEW_DRAFT_KEY, newDraft, REBUILD_CONFIRM_TEXT, saveFailureOf } from './editor-page.js'
import {
  defaultSelectedKeys,
  scanFailureText,
  scanImportFailureText,
  scanRetryFailureText,
  scanSelectableKeys,
  scanVisibleSelectableKeys,
  selectedKeysAfterRescan,
} from './model/scan-view.js'
import {
  batchAbandonResultText,
  badgeClassOfRun,
  badgeTextOfRun,
  cleanupFailureReason,
  clearDeletedFailureText,
  failureTitleOf,
  IDLE_PREFIX,
  isIdleRunId,
  listText,
  orphanLabelOf,
  undoTextOf,
} from './client-list/format.js'
import { nextSelection, rejectOf, selectionOf } from './client-list/state.js'
import { anomalyOf, buttonTableOf, grayReasonsOf, groupHeaderMenuOf, isRecordLevel, logMenuOf, rowMenuOf } from './client-list/menu.js'
import { createListState, listPlanOf, orphanCleanupOf, packNotices } from './client-list/state.js'
import { ANOMALY } from './client-list/visibility.js'
import { createListView } from './client-list/view.js'
import { detailLinesOf, exitCodeTextOf } from './client-list/detail.js'
import { dropEndNotice, endNoticeOf, packEndNotices, pruneEndNotices, recordEndNotice } from './client-list/end-notice.js'
import { noticeAreasOf } from './client-list/notices.js'
import { readFailureOf } from './client-list/read-failure.js'
import { draggableOf } from './client-list/drop.js'
import { beginListDrag } from './client-list/drag.js'
import { isConfirmedTerminal } from './lib/state.mjs'
import { applyOrderBatch } from './lib/order.mjs'
import { applyRunFrame, readRunsResponse, readScanResponse } from './model/readout.js'
import { issueRowsOf, readinessLabel } from './client-run-status.js'
import { ballBadgeOf, countsMatch, isRunCounts, readPanelSnapshot } from './client-run-counts.js'
import { countedRun, countSnapshot, RUN_COUNTS_INTERVAL_MS } from './shared/run-counts.js'
import { applyOnceFrame, createOnceReads, findOnce, isOnceRunId } from './model/once.js'
import { configSearchTextOf, createListSearch, recordSearchTextOf } from './model/list-search.js'
import {
  applyReadResult,
  applyRunsResult,
  createSessionState,
  hostSwitchNotice,
  loadedRows,
  planTargetRead,
  beginReload,
} from './model/session.js'
import { reduceSequence } from './model/list.js'
import { AI_RUN_NOTIFY_TYPE } from './shared/run-events.js'

window.__ModuleLoader__.load({
  id: '@mzzsfy/dsh-run-dashboard',
  factory(require) {
    const React = require('react')
    const ReactDOMClient = require('react-dom/client')
    const commonTools = require('@mzzsfy/dsh-common-tools/client')
    const { useState, useEffect, useRef, useCallback, useMemo, useReducer } = React
    const h = (type, props, ...children) => React.createElement(type, props ?? null, ...children)
    const writeClipboard = async text => {
      try {
        if (!text || !window.navigator?.clipboard?.writeText) return false
        await window.navigator.clipboard.writeText(text)
        return true
      } catch {
        return false
      }
    }
    function CorruptedStore({ path }) {
      const [feedback, setFeedback] = useState(null)
      return h('div', { className: 'rd-empty rd-empty--error', 'data-role': 'store-corrupted' },
        '运行记录文件损坏',
        path && h('div', { className: 'rd-read-failure__detail', 'data-role': 'store-path' }, path),
        path && h('button', {
          type: 'button', className: 'rd-button', 'data-role': 'store-copy-path',
          onClick: async () => setFeedback(await writeClipboard(path) ? '已复制运行记录文件路径' : '复制失败，请手动复制上方路径'),
        }, '复制路径'),
        feedback && h('div', { role: 'status' }, feedback))
    }
    const toolPaths = {
      console: 'M2 2.5h12v11H2zM4.5 6 7 8l-2.5 2M8.5 10h3',
      more: 'M3 8h.5M7.75 8h.5M12.5 8h.5',
      targets: 'M2 2h12v9H2zM8 11v3M5 14h6M6 5l3 1.5L6 8z',
      sdks: 'M8 1.5 14 5v6l-6 3.5L2 11V5zM2 5l6 3.5L14 5M8 8.5v6M5 3.25l6 3.5',
      other: 'M1.5 3.5h13M1.5 8h13M1.5 12.5h13M4.5 2v3M11 6.5v3M6.5 11v3',
      environment: 'M1 8h3l2-5 4 10 2-5h3',
      trash: 'M2 4h12M6 4V2h4v2M4 4l1 10h6l1-10M7 7v4m2-4v4',
      star: 'M8 1.5l2 4.2 4.6.6-3.3 3.3.8 4.6L8 12l-4.1 2.2.8-4.6-3.3-3.3L6 5.7z',
      add: 'M8 2v12M2 8h12',
      configs: 'M1.5 4.5h3m3 0h7M1.5 11.5h7m3 0h3M4.5 3h3v3h-3zM8.5 10h3v3h-3z',
      remove: 'M2 8h12',
      copy: 'M5 5h9v9H5zM2 11V2h9',
      hidden: 'M2 2l12 12M6 4a7 7 0 0 1 9 4l-2 2M3 5 1 8a8 8 0 0 0 10 4M6 7a2 2 0 0 0 3 3',
      visible: 'M1 8Q8 -2 15 8 8 18 1 8ZM10 8a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
      save: 'M2 2h9l3 3v9H2zM5 2v4h5V2M5 14V9h6v5',
      search: 'M11 6.5a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0ZM10 10l4 4',
      reload: 'M14 8a6 6 0 1 1-6-6c1.68 0 3.29.67 4.49 1.83L14 5.33M14 2v3.33h-3.33',
      close: 'M3 3l10 10M13 3 3 13',
    }
    const toolIcon = (name, className) => h('svg', {
      className,
      width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
      strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
    }, h('path', { d: toolPaths[name] }))

    const PACKAGE_NAME = '@mzzsfy/dsh-run-dashboard'
    const API_PREFIX = '/api/dsh-run-dashboard'
    const PANEL_ID = 'run-dashboard'
    const PANEL_LABEL = '运行看板'
    const STYLE_ID = 'rd-style'
    // 悬浮根节点的标记:重载插件时按它清理上一个根,不留两份
    const ROOT_ATTR = 'data-dsh-run-dashboard-root'

    // 日志自动换行的本机显示偏好
    const LOG_WRAP_STORAGE_KEY = 'dsh-run-dashboard:log-wrap'
    const LOG_WRAP_DEFAULT = true
    const PANEL_RECT_STORAGE_KEY = 'dsh-run-dashboard:panel-rect'
    function browserStorageOf(win) {
      try {
        const host = win === undefined ? (typeof window === 'undefined' ? null : window) : win
        return host?.localStorage ?? null
      } catch {
        return null
      }
    }
    function readLogWrap(storage) {
      if (!storage || typeof storage.getItem !== 'function') return LOG_WRAP_DEFAULT
      try {
        const raw = storage.getItem(LOG_WRAP_STORAGE_KEY)
        if (typeof raw !== 'string') return LOG_WRAP_DEFAULT
        const saved = JSON.parse(raw)
        return typeof saved === 'boolean' ? saved : LOG_WRAP_DEFAULT
      } catch {
        return LOG_WRAP_DEFAULT
      }
    }
    function writeLogWrap(storage, enabled) {
      if (!storage || typeof storage.setItem !== 'function') return false
      try {
        storage.setItem(LOG_WRAP_STORAGE_KEY, JSON.stringify(enabled === true))
        return true
      } catch {
        return false
      }
    }
    function readPanelRect(storage) {
      if (!storage || typeof storage.getItem !== 'function') return null
      try {
        const raw = storage.getItem(PANEL_RECT_STORAGE_KEY)
        if (typeof raw !== 'string') return null
        const saved = JSON.parse(raw)
        if (saved === null || typeof saved !== 'object' || Array.isArray(saved)) return null
        const { left, top, width, height } = saved
        if (![left, top, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null
        return { left, top, width, height }
      } catch {
        return null
      }
    }
    function writePanelRect(storage, rect) {
      if (!storage || typeof storage.setItem !== 'function' || rect === null) return false
      try {
        const { left, top, width, height } = rect
        storage.setItem(PANEL_RECT_STORAGE_KEY, JSON.stringify({ left, top, width, height }))
        return true
      } catch {
        return false
      }
    }

    // 球与面板的几何(第 13 节)
    const BALL_SIZE = 44
    const BALL_SIDE = { LEFT: 'left', RIGHT: 'right' }
    const VIEWPORT_MARGIN = 16
    // 松手落点距左右边缘不超过该距离才自动贴边
    const BALL_SNAP_THRESHOLD = 10
    const PANEL_WIDTH = 760
    const LIST_MIN_WIDTH = 220
    const LOG_MIN_WIDTH = 340
    const WIDE_SPLIT = 35
    const PANEL_HEIGHT = 520
    const PANEL_MIN_WIDTH = 320
    const PANEL_BAR_HEIGHT = 40
    // 顶栏左右留白给上角缩放把手，避免压住刷新与关闭按钮
    const PANEL_BAR_PADDING = 8
    const PANEL_BAR_PADDING_COMPACT = 4
    const PANEL_RESIZE_EDGE = 4
    const PANEL_RESIZE_CORNER = 14
    const PANEL_RESIZE_CORNER_TOP = PANEL_BAR_PADDING
    const PANEL_BORDER = 1
    // 分隔条默认比例与拖动范围:列表区与日志区各自至少要留下的百分比
    const DEFAULT_SPLIT = 50
    const SPLIT_MIN = 20
    const SPLIT_MAX = 80
    // 分隔条只占内容区；浮窗最小外框另计顶栏和上下边框。
    const SPLITTER_HEIGHT = 8
    const LIST_MIN_HEIGHT = 116
    const LOG_MIN_HEIGHT = 116
    const BODY_MIN_HEIGHT = LIST_MIN_HEIGHT + LOG_MIN_HEIGHT + SPLITTER_HEIGHT
    const PANEL_MIN_HEIGHT = BODY_MIN_HEIGHT + PANEL_BAR_HEIGHT + 2 * PANEL_BORDER
    const DRAG_THRESHOLD = 3
    // 拖动结束后浏览器补发的 click 落在这个窗口内才算同一次手势
    const DRAG_CLICK_MS = 250
    const BALL_SHAKE_MS = 600
    const BALL_SHAKE_FRAMES = [0, -4, 4, -4, 4, -2, 2, 0].map(x => ({
      transform: x === 0 ? 'none' : `translateX(${x}px) rotate(${x}deg)`,
    }))
    // 各缩放把手改变的边:水平/垂直到端边或起边
    const PANEL_RESIZE_HANDLES = {
      se: { horizontal: 'end', vertical: 'end' },
      sw: { horizontal: 'start', vertical: 'end' },
      ne: { horizontal: 'end', vertical: 'start' },
      nw: { horizontal: 'start', vertical: 'start' },
      n: { horizontal: null, vertical: 'start' },
      s: { horizontal: null, vertical: 'end' },
      e: { horizontal: 'end', vertical: null },
      w: { horizontal: 'start', vertical: null },
    }

    // 导航只替换 SVG 内部，因此将图形及描边的属性放在同一组内。
    const MARK_VIEW = 16
    const MARK_INNER = `<g fill="none" stroke="currentColor" stroke-width="1.15" stroke-linecap="round" stroke-linejoin="round">
      <rect x="1.5" y="2.75" width="13" height="10.5" rx="2.5"/>
      <path d="M4.35 5.85L8.05 8L4.35 10.15Z" fill="currentColor" stroke-width="0.5"/>
      <path d="M10 6.75H12.1 M10 9.25H11.35"/>
    </g>`
    const NAV_ICON = {
      [PANEL_LABEL]: `<svg xmlns="http://www.w3.org/2000/svg" width="${MARK_VIEW}" height="${MARK_VIEW}" viewBox="0 0 ${MARK_VIEW} ${MARK_VIEW}" aria-hidden="true">${MARK_INNER}</svg>`,
    }
    if (window.__navicIcons !== undefined) window.__navicIcons.register(NAV_ICON)
    else if (Array.isArray(window.__navicIconQueue)) window.__navicIconQueue.push(NAV_ICON)
    else window.__navicIconQueue = [NAV_ICON]
    const BALL_MARK_SIZE = 26
    // 球面角标:大于 0 才出现,数字取「运行中」的记录数。盒宽按最宽的 99+ 定死,尺寸同时喂给 CSS 与位置计算
    const BADGE_FONT_SIZE = 11
    const BADGE_HEIGHT = 18
    // 一位数与两位数共用一个 18px 盒;99+ 按正文字宽加宽,两种宽度都同时喂给 CSS 与位置计算
    const BADGE_WIDTH = 18
    const BADGE_WIDE_WIDTH = 23
    // 角标底色是宿主成功色,文字取它压暗后的同色系
    const BADGE_TEXT_MIX = '18%'
    // 徽章挂在球面内侧时距球边多远:避开圆周描边,又不压住中间 26px 的图案
    const BADGE_INSET = 3
    // 球外框的描边宽度:定位子元素(角标)的包含块是球的边框盒,换算成子元素偏移时要扣掉
    const BALL_BORDER = 1

    // 面板可见时的刷新周期:已移除。列表、徽章、按钮只由全局运行记录事件驱动,
    // 日志只由选中记录的事件驱动;面板任何路径都不轮询(见 client/bus.js)

    // 首次打开和恢复重拉读末尾；向上翻页与向后补读各自使用独立的批量。
    const LOG_TAIL_LINES = 100
    // 日志视图里保留的最大字符数,超出只留末尾
    // 前端保留的行数上限:超过就丢最早的,用户重新加载即可回来
    const LOG_MAX_LINES = 5_000
    // 向上加载的阶梯:一次连续阅读内逐级翻倍,到顶停在最后一档
    const LOG_STEPS = [200, 400, 800, 1600, 3200]
    // 滚到距顶部这个距离以内就触发向上加载
    const LOG_LOAD_TRIGGER_PX = 40
    // 断线恢复:补读每页行数;每次补读的页数上界只防无休止补读,不是行数承诺
    const LOG_RECOVER_PAGE_LINES = 200
    const LOG_RECOVER_MAX_PAGES = 64
    // 由帧触发的自动恢复连续失败到这个次数就停手,等用户重新打开日志;连接事件触发的恢复不计数
    const LOG_RECOVER_MAX_FAILURES = 3
    const FRAME_RETRY_MIN_MS = 1000
    const FRAME_RETRY_MAX_MS = 30 * FRAME_RETRY_MIN_MS
    const ONCE_REFRESH_MIN_MS = 1000
    // 一跳时补读定位某一行行首的扫描块大小
    const LINE_SCAN_CHUNK = 64 * 1024

    // 十四个状态的说明,与 state.mjs 一一对应
    const STATE_LABEL = {
      queued: '排队中',
      building: '编译中',
      starting: '启动中',
      running: '运行中',
      stopping: '停止处理中',
      restarting: '重启中',
      'stop-unconfirmed-live': '停止未确认',
      'stop-unconfirmed-cleanup': '停止清理未确认',
      exited: '已退出',
      stopped: '已停止',
      'failed-spawn': '启动失败',
      'failed-beforeRun': '前置失败',
      'failed-build': '编译失败',
      'failed-exit': '异常退出',
    }

    // 局部槽位直接跟随宿主主题;根选择器可为逗号分隔列表。
    const RD_TOKENS = (root) => `
${root} {
  --rd-bg-panel: var(--dsw-alias-bg-layer-1);
  --rd-bg-subtle: var(--dsw-alias-bg-layer-2);
  --rd-bg-muted: var(--dsw-alias-bg-module-platform);
  --rd-bg-hover: var(--dsw-alias-interactive-bg-hover);
  --rd-bg-selected: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent);
  --rd-line: var(--dsw-alias-border-l2);
  --rd-line-soft: var(--dsw-alias-border-l1);
  --rd-text: var(--dsw-alias-label-primary);
  --rd-text-2: var(--dsw-alias-label-secondary);
  --rd-text-3: var(--dsw-alias-label-tertiary);
  --rd-accent: var(--dsw-alias-brand-primary);
  --rd-ok: var(--dsw-alias-state-success-primary);
  --rd-warn: var(--dsw-alias-state-warn-primary);
  --rd-err: var(--dsw-alias-state-error-primary);
  --rd-shadow-overlay: var(--dsw-shadow-lv3);
}
`
    // 语言分类识别色：仅用于区分语言身份，不承载状态语义，随宿主亮暗主题切换。
    const SCAN_KIND_TONES = [
      ['node', 142, 70, 38, 64],
      ['deno', 168, 70, 38, 64],
      ['python', 214, 72, 42, 68],
      ['go', 195, 72, 38, 64],
      ['rust', 18, 72, 36, 58],
      ['java', 356, 72, 42, 66],
      ['dotnet', 264, 72, 42, 66],
      ['php', 288, 71, 42, 66],
      ['ruby', 334, 72, 42, 66],
      ['elixir', 310, 70, 42, 66],
      ['scala', 238, 70, 42, 66],
      ['dart', 72, 70, 34, 54],
      ['swift', 40, 72, 36, 58],
    ]
    const scanKindTokens = (dark) => SCAN_KIND_TONES
      .map(([kind, hue, saturation, light, darkLight]) =>
        `  --rd-scan-kind-${kind}: hsl(${hue} ${saturation}% ${dark ? darkLight : light}%);`)
      .join('\n')
    const SCAN_KIND_TONE_RULES = SCAN_KIND_TONES
      .map(([kind]) =>
        `.rd-editor__scan-group[data-group-type="language"][data-kind="${kind}"] { --rd-scan-tone: var(--rd-scan-kind-${kind}); }`)
      .join('\n')

    const CSS = `
${RD_TOKENS('.rd-float-panel')}
${RD_TOKENS('.rd-ball, .rd-settings, .rd-settings-block, .rd-menu')}
${RD_TOKENS('.rd-editor-overlay')}
${RD_TOKENS('.rd-search-modal, .rd-deep')}
/* 扫描结果的分类识别色与选中蓝：语言色只标识语言，选中蓝不改写主操作按钮色。 */
.rd-editor-overlay {
${scanKindTokens(false)}
  --rd-scan-tone: var(--dsw-alias-label-tertiary);
  --rd-scan-active: var(--dsw-alias-state-business-primary);
}
[data-ds-dark-theme] .rd-editor-overlay {
${scanKindTokens(true)}
}
${SCAN_KIND_TONE_RULES}
/* ---------- 悬浮球:44px 固定,hairline 描边 + 双层柔和阴影 ---------- */
.rd-ball {
  position: fixed;
  z-index: 900;
  width: ${BALL_SIZE}px;
  height: ${BALL_SIZE}px;
  /* 四周有边距时用内框位置,贴边半藏的球按外框算,视觉位置才一致 */
  box-sizing: border-box;
  border-radius: 50%;
  border: 1px solid var(--rd-line);
  background: var(--rd-bg-panel);
  color: var(--rd-text);
  box-shadow: var(--dsw-shadow-lv3);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: grab;
  padding: 0;
  touch-action: none;
}
.rd-ball:hover {
  border-color: var(--rd-text-3);
}
.rd-ball:active { cursor: grabbing; }
.rd-ball:focus-visible {
  outline: 2px solid var(--rd-accent);
  outline-offset: 2px;
}
/* 标志 22px 居中,取次要文本色:球面安静,只有 hover 时转主文本色 */
.rd-mark {
  display: block;
  width: 22px;
  height: 22px;
  color: var(--rd-text-2);
  transition: color 120ms;
}
.rd-ball:hover .rd-mark { color: var(--rd-text); }
/* 角标盒按最宽内容定死在 CSS 里,位置交给 JS 按同一个宽度算,渲染时不做宽度回流 */
.rd-ball-badge {
  position: absolute;
  box-sizing: border-box;
  width: ${BADGE_WIDTH}px;
  height: ${BADGE_HEIGHT}px;
  padding: 0;
  border-radius: ${BADGE_HEIGHT / 2}px;
  background: var(--rd-ok);
  /* 徽章文字压深到可读,底色 Ring 用面板底色,把数字从日志等花底上隔开 */
  color: color-mix(in srgb, var(--rd-ok) 18%, black);
  box-shadow: 0 0 0 2px var(--rd-bg-panel);
  font-size: ${BADGE_FONT_SIZE}px;
  font-weight: 600;
  line-height: ${BADGE_HEIGHT}px;
  text-align: center;
  white-space: nowrap;
  pointer-events: none;
  font-variant-numeric: tabular-nums;
}
/* 角标挂到球面内侧,四角按球的实盒与视口边缘选定;具体位置由 badgePlacementOf 算好写进行内样式 */
.rd-ball-badge--top-left,
.rd-ball-badge--top-right,
.rd-ball-badge--bottom-left,
.rd-ball-badge--bottom-right { top: 0; left: 0; }
.rd-ball-badge--wide { width: ${BADGE_WIDE_WIDTH}px; }
/* ---------- 面板外壳:工具窗形态,flat 底 + hairline + 一层大而轻的阴影 ---------- */
.rd-float-panel *, .rd-settings, .rd-settings * { box-sizing: border-box; }
.rd-float-panel {
  container: rd-panel / inline-size;
  position: fixed;
  z-index: 900;
  display: flex;
  flex-direction: column;
  background: var(--rd-bg-panel);
  color: var(--rd-text);
  border: 1px solid var(--rd-line);
  border-radius: var(--dsw-radius-md);
  box-shadow: var(--rd-shadow-overlay);
  overflow: hidden;
  font-size: 12px;
  line-height: 1.45;
  /* 内联宽高就是外框尺寸:content-box 会让边框把它撑大,贴边时越出视口 */
  box-sizing: border-box;
}
/* 顶行只有两端控件与空白专用拖拽条。 */
.rd-float-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: ${PANEL_BAR_HEIGHT}px;
  padding: 0 ${PANEL_BAR_PADDING}px;
  border-bottom: 1px solid var(--rd-line);
  background: var(--rd-bg-panel);
  flex: 0 0 auto;
  user-select: none;
  flex-shrink: 0;
}
.rd-float-resize {
  position: absolute;
  z-index: 2;
  touch-action: none;
}
.rd-float-resize--edge:hover { background: var(--rd-line-soft); }
.rd-float-resize[data-resize="n"] {
  top: 0;
  left: 0;
  right: 0;
  height: ${PANEL_RESIZE_EDGE}px;
  cursor: ns-resize;
}
.rd-float-resize[data-resize="s"] {
  bottom: 0;
  left: 0;
  right: 0;
  height: ${PANEL_RESIZE_EDGE}px;
  cursor: ns-resize;
}
.rd-float-resize[data-resize="e"] {
  top: 0;
  right: 0;
  bottom: 0;
  width: ${PANEL_RESIZE_EDGE}px;
  cursor: ew-resize;
}
.rd-float-resize[data-resize="w"] {
  top: 0;
  left: 0;
  bottom: 0;
  width: ${PANEL_RESIZE_EDGE}px;
  cursor: ew-resize;
}
.rd-float-resize[data-resize="nw"],
.rd-float-resize[data-resize="ne"] {
  width: ${PANEL_RESIZE_CORNER_TOP}px;
  height: ${PANEL_RESIZE_CORNER_TOP}px;
}
.rd-float-resize[data-resize="sw"],
.rd-float-resize[data-resize="se"] {
  width: ${PANEL_RESIZE_CORNER}px;
  height: ${PANEL_RESIZE_CORNER}px;
}
.rd-float-resize--corner {
  z-index: 3;
}
.rd-float-resize[data-resize="nw"] { top: 0; left: 0; cursor: nwse-resize; }
.rd-float-resize[data-resize="ne"] { top: 0; right: 0; cursor: nesw-resize; }
.rd-float-resize[data-resize="sw"] { bottom: 0; left: 0; cursor: nesw-resize; }
.rd-float-resize[data-resize="se"] { bottom: 0; right: 0; cursor: nwse-resize; }
.rd-float-title { align-self: stretch; cursor: move; touch-action: none; display: flex; align-items: center; padding-inline: 6px; }
.rd-more { position: relative; }
.rd-more > summary { list-style: none; cursor: pointer; }
.rd-more > summary::-webkit-details-marker { display: none; }
.rd-more > summary svg { stroke-width: 2.5; }
.rd-more[open] > summary, .rd-more:has([data-role="previous-run"]:checked) > summary { color: var(--rd-accent); background: var(--rd-bg-hover); }
.rd-more > .rd-listbar { position: absolute; inset: calc(100% + 3px) 0 auto auto; z-index: 50; width: max-content; padding: 10px 12px; background: var(--rd-bg-panel); border: 1px solid var(--rd-line); border-radius: var(--dsw-radius-md); flex-direction: column; align-items: stretch; gap: 4px; overflow-y: auto; overscroll-behavior: contain; }
/* 命中整行输入框，避免按下标签时焦点先落到面板而收起菜单。 */
.rd-more .rd-listbar__switch { position: relative; min-height: 26px; }
.rd-more .rd-listbar__switch > input { inset: 0; z-index: 1; width: 100%; height: 100%; margin: 0; cursor: pointer; }
.rd-more .rd-listbar__switch:has(input[type="checkbox"]:disabled) { opacity: 0.5; }
.rd-more .rd-listbar__switch > input[type="checkbox"]:disabled { cursor: not-allowed; }
.rd-more .rd-history { justify-content: space-between; padding: 4px; }
.rd-more .rd-history__summary { font-size: 12px; line-height: 18px; color: var(--rd-text-2); }
.rd-more .rd-history__summary time { display: block; }
.rd-more__log-actions { display: flex; flex-direction: column; gap: 2px; padding-top: 4px; border-top: 1px solid var(--rd-line-soft); }
.rd-float-close {
  border: none;
  background: transparent;
  color: var(--rd-text-2);
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
  padding: 0;
  width: 24px;
  height: 24px;
  border-radius: var(--dsw-radius-sm);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.rd-float-close:hover { background: var(--rd-bg-hover); color: var(--rd-text); }
.rd-float-reload {
  border: none;
  background: transparent;
  color: var(--rd-text-2);
  width: 24px;
  height: 24px;
  border-radius: var(--dsw-radius-sm);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 15px;
  line-height: 1;
  padding: 0;
}
.rd-float-reload:hover { background: var(--rd-bg-hover); color: var(--rd-text); }
.rd-float-reload .rd-refresh-glyph {
  transform-box: view-box;
  transform-origin: center;
}
.rd-float-reload[data-refresh-hint="true"] .rd-refresh-glyph {
  animation: rd-refresh-attention 2.4s linear infinite;
}
@keyframes rd-refresh-attention {
  from { transform: rotate(0turn); }
  to { transform: rotate(1turn); }
}
@media (prefers-reduced-motion: reduce) {
  .rd-float-reload[data-refresh-hint="true"] .rd-refresh-glyph { animation: none; color: var(--rd-accent); }
}
/* 标题栏按 IDEA 工具窗口标题取形态:标题占满左侧并省略,动作区贴右 */
.rd-float-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rd-float-actions { display: flex; align-items: center; gap: 2px; flex: 0 0 auto; }
.rd-float-bar :is(.rd-float-reload,.rd-float-close) { width: 28px; height: 28px; flex: none; }
.rd-float-bar .rd-toolbar-new { width: auto; padding-inline: 8px; gap: 4px; color: var(--rd-text); background: var(--dsw-alias-bg-module-platform); border: 1px solid var(--rd-line); font: inherit; font-weight: 500; }
.rd-float-bar .rd-toolbar-new:hover:enabled { background: var(--rd-bg-hover); border-color: var(--dsw-alias-border-l3); }
.rd-float-bar .rd-toolbar-new:disabled { opacity: .5; cursor: not-allowed; }
.rd-float-bar .rd-toolbar-new svg { width: 14px; height: 14px; }
@container rd-panel (max-width: 480px) {
  .rd-float-bar { padding-inline: ${PANEL_BAR_PADDING_COMPACT}px; }
  .rd-float-resize[data-resize="nw"],
  .rd-float-resize[data-resize="ne"] { width: ${PANEL_BAR_PADDING_COMPACT}px; }
  .rd-float-bar .rd-toolbar-new { width: 28px; padding: 0; background: transparent; border: none; }
  .rd-toolbar-new span { position: absolute; clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden; }
}
.rd-float-title .rd-workspace__title { flex: 0 1 auto; font-size: 13px; }
.rd-workspace__picker {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: 0 1 auto;
  min-width: 0;
  min-height: 28px;
  padding-inline: 4px;
  border-radius: var(--dsw-radius-sm);
}
.rd-workspace__picker:hover { background: var(--rd-bg-hover); }
.rd-workspace__picker:has(.rd-workspace__picker__select:focus-visible) { outline: 2px solid var(--rd-accent); outline-offset: -2px; }
.rd-workspace__picker__arrow {
  flex: none;
  display: inline-grid;
  place-items: center;
  width: 12px;
  height: 16px;
  color: var(--rd-text-3);
}
.rd-workspace__picker__arrow::before {
  content: '';
  width: 5px;
  height: 5px;
  border-right: 1.5px solid currentColor;
  border-bottom: 1.5px solid currentColor;
  transform: translateY(-1px) rotate(45deg);
}
.rd-workspace__picker__select {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  padding: 0;
  border: 0;
  opacity: 0;
  cursor: pointer;
  font: inherit;
}
.rd-workspace__picker__select:disabled { cursor: not-allowed; }
.rd-workspace__picker:has(.rd-workspace__picker__select:disabled):hover { background: transparent; }
.rd-float-title:has(.rd-log-source) .rd-workspace__title { max-width: 34%; }
.rd-log-source {
  display: inline-flex; align-items: center; gap: 6px; min-width: 0; max-width: 100%;
  margin-inline-start: 8px; padding: 3px 7px; border-radius: var(--dsw-radius-sm);
  background: var(--rd-bg-subtle); border: 1px solid var(--rd-line); color: var(--rd-text);
  font: inherit; cursor: pointer;
}
.rd-log-source:hover { background: var(--rd-bg-hover); }
.rd-log-source__name { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.rd-log-source__mode { flex: none; color: var(--rd-text-2); }
@container rd-panel (max-width: 480px) {
  .rd-float-title:has(.rd-log-source) { flex-direction: column; align-items: stretch; justify-content: center; }
  .rd-float-title:has(.rd-log-source) .rd-workspace__title { max-width: none; font-size: 11px; line-height: 14px; color: var(--rd-text-2); }
  .rd-log-source { padding: 0; line-height: 19px; margin: 0; background: transparent; border: none; }
}
.rd-float-actions .rd-float-close { margin-inline-start: 6px; }
.rd-float-bar :is(button,summary):focus-visible { outline: 2px solid var(--rd-accent); outline-offset: -2px; }
/* body 是唯一内容容器:块级默认会让 rd-panel 的 flex:1 失效塌陷,必须自己是列 flex */
.rd-float-body { flex: 1 1 auto; overflow: auto; min-height: 0; background: var(--rd-bg-panel); display: flex; flex-direction: column; }
.rd-float-body > .rd-panel { flex: 1 1 auto; min-height: 0; }
/* ---------- 通用控件:按钮 24px 高 / hairline / 4px 圆角;输入 24px ---------- */
.rd-button {
  border: 1px solid var(--rd-line);
  background: var(--rd-bg-panel);
  color: var(--rd-text);
  border-radius: var(--dsw-radius-sm);
  padding: 3px 10px;
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
  line-height: 16px;
  height: 24px;
}
.rd-button:hover:not(:disabled) { background: var(--rd-bg-hover); }
.rd-button:disabled { opacity: 0.45; cursor: default; }
.rd-button--danger { color: var(--rd-err); border-color: color-mix(in srgb, var(--rd-err) 35%, transparent); }
.rd-button--danger:hover:not(:disabled) { background: color-mix(in srgb, var(--rd-err) 8%, transparent); }
/* 主按钮:面板里唯一的填充 accent(保存容量 / 保存目标 / 保存 SDK / 空态新建) */
.rd-button-primary:not(:disabled) {
  background: var(--rd-accent);
  border-color: transparent;
  color: var(--dsw-alias-bg-base);
}
.rd-button-primary:hover:not(:disabled) { background: color-mix(in srgb, var(--rd-accent) 88%, black); }
.rd-button-primary { align-self: flex-start; }
/* IDEA 运行工具条的方形图标按钮:24px 方块、14px 图形居中、hover 色带 */
.rd-icon-button {
  width: 24px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  line-height: 1;
}
.rd-icon-button svg { display: block; }
/* 详情运行三钮的语义色:运行绿、停止红、重启中性(IDEA 运行条同款) */
.rd-icon--run { color: var(--rd-ok); }
.rd-icon--stop { color: var(--rd-err); }
.rd-input {
  font: inherit;
  font-size: 12px;
  padding: 3px 8px;
  border: 1px solid var(--rd-line);
  border-radius: var(--dsw-radius-sm);
  background: var(--rd-bg-panel);
  color: var(--rd-text);
  height: 24px;
  min-width: 0;
  box-sizing: border-box;
}
.rd-input:focus-visible { outline: none; border-color: var(--rd-accent); }
.rd-input::placeholder { color: var(--rd-text-3); opacity: 1; }
.rd-accessible-label { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.rd-field-label { font-size: 11px; color: var(--rd-text-2); }
/* ---------- 面板主体:上下两区,分隔条 hairline,分区靠背景差与 hairline ---------- */
.rd-panel {
  display: flex;
  flex-direction: column;
  gap: 0;
  padding: 0;
  font-size: 12px;
  color: var(--rd-text);
  /* 深搜模态框按它定位:盖住整个面板而不是整页 */
  position: relative;
  min-height: 0;
  flex: 1 1 auto;
}
/* 列表区:自身滚动;flex-basis 0 让 flexGrow 按分隔条比例精确分配(与 splitDragOf 同一口径) */
.rd-list-pane {
  display: flex;
  flex-direction: column;
  gap: 0;
  min-height: 0;
  overflow: auto;
  padding: 8px 8px 4px;
  flex-basis: 0;
  flex-shrink: 1;
}
/* 列表筛选与操作共用更多菜单。 */
.rd-listbar { display: flex; align-items: center; gap: 8px; padding: 2px 4px 6px; }
/* 配置列表搜索:吸在列表区顶部,滚动长列表时仍可马上改词 */
.rd-list-search {
  position: sticky;
  top: 0;
  z-index: 4;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 2px 4px 6px;
  margin-bottom: 2px;
  background: var(--rd-bg-panel);
  border-bottom: 1px solid var(--rd-line-soft);
}
.rd-list-search__row { position: relative; display: flex; align-items: center; }
.rd-list-search__icon {
  position: absolute;
  left: 8px;
  display: inline-flex;
  color: var(--rd-text-3);
  pointer-events: none;
}
.rd-list-search__icon svg { display: block; width: 14px; height: 14px; }
.rd-list-search__input { width: 100%; height: 28px; padding: 0 32px; }
.rd-list-search__input::-webkit-search-cancel-button { display: none; }
.rd-list-search__clear {
  position: absolute;
  right: 2px;
  display: inline-grid;
  place-items: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--rd-text-3);
  cursor: pointer;
}
.rd-list-search__clear:hover { background: var(--rd-bg-hover); color: var(--rd-text); }
.rd-list-search__clear:focus-visible { outline: 2px solid var(--rd-accent); outline-offset: 0; }
.rd-list-search__clear svg { display: block; width: 14px; height: 14px; }
.rd-list-search__summary { color: var(--rd-text-3); font-size: 11px; line-height: 16px; padding-inline: 4px; }
.rd-list-search-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 16px 8px;
  color: var(--rd-text-3);
  font-size: 12px;
}
/* 工作区行:32px、12.5px/600 标题、底部 hairline 与列表主体隔开 */
.rd-workspace {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 4px 8px;
  border-bottom: 1px solid var(--rd-line-soft);
  margin-bottom: 4px;
}
.rd-workspace__title { flex: 1 1 auto; font-weight: 600; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rd-workspace__actions { display: flex; align-items: center; gap: 6px; flex: 0 0 auto; }
/* 开关:26×14 轨道,选中转 accent */
.rd-switch {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--rd-text-2);
  cursor: pointer;
  user-select: none;
}
.rd-switch input { position: absolute; opacity: 0; width: 1px; height: 1px; }
.rd-switch__track {
  position: relative;
  width: 26px;
  height: 14px;
  border-radius: 999px;
  background: var(--rd-text-3);
  opacity: 0.55;
  transition: background 120ms;
  flex: 0 0 auto;
}
.rd-switch__thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--dsw-alias-bg-base);
  transition: transform 120ms;
}
.rd-switch input:checked + .rd-switch__track { background: var(--rd-accent); opacity: 1; }
.rd-switch input:checked + .rd-switch__track .rd-switch__thumb { transform: translateX(12px); }
.rd-switch input:focus-visible + .rd-switch__track { outline: 2px solid var(--rd-accent); outline-offset: 1px; }
/* ---------- 列表行:IDEA 树行形态——无边框,28px,hover 色带,选中 accent 浅底+左指示条 ---------- */
.rd-list { display: flex; flex-direction: column; gap: 2px; }
.rd-list-pane .rd-list { padding-block: 6px; min-width: 0; flex-shrink: 0; }
.rd-list .rd-row__spacer { display: none; }
.rd-row {
  --rd-ok: color-mix(in srgb, var(--dsw-alias-state-success-primary) 60%, var(--rd-text));
  --rd-err: color-mix(in srgb, var(--dsw-alias-state-error-primary) 80%, var(--rd-text));
  --rd-warn: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 60%, var(--rd-text));
  display: flex;
  align-items: center;
  gap: 8px;
  height: 28px;
  padding: 0 8px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  position: relative;
  cursor: pointer;
  min-width: 0;
}
/* 分组展开后的子行:缩进并用浅底表明从属关系 */
.rd-row--grouped { background: var(--rd-bg-subtle); }
.rd-row__label {
  font-weight: 400;
  color: var(--rd-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
  flex: 1;
}
.rd-row__spacer { flex: 1 1 auto; min-width: 4px; }
/* 选中态:accent 14% 填充 + 左侧 2px accent 指示条 */
.rd-row--selected { background: var(--rd-bg-selected); }
.rd-row--selected::before {
  content: '';
  position: absolute;
  left: 0;
  top: 3px;
  bottom: 3px;
  width: 2px;
  border-radius: 1px;
  background: var(--rd-accent);
}
/* 悬停与键盘焦点:悬停窄色带不盖选中,焦点画 1px accent 内描边 */
.rd-row:hover:not(.rd-row--selected) { background: var(--rd-bg-hover); }
.rd-row:focus-visible { outline: 1px solid var(--rd-accent); outline-offset: -1px; }
.rd-row--temp { box-shadow: inset 0 0 0 1px var(--rd-accent); }
.rd-row--hidden .rd-row__label { opacity: 0.6; }
.rd-row__failed { color: var(--rd-err); font-weight: 700; flex: 0 0 auto; }
/* 辅助标记(停止处理中/停止未确认等那一句):11px 3 级色,不参与挤压 */
.rd-row__aux { font-size: 11px; color: var(--rd-text-3); white-space: nowrap; flex: 0 0 auto; }
/* 状态徽章:8px 状态点 + 11px 次级文字,不铺底色(IDEA Services 的行内状态) */
.rd-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  flex-shrink: 0;
  color: var(--rd-text-2);
  white-space: nowrap;
}
/* 运行状态使用通行交通色：绿=活动，灰=正常停止，红=异常或未确认，不跟随主题的通用状态槽位。 */
.rd-dot { display: block; width: 8px; height: 8px; flex: none; border-radius: 50%; background: var(--rd-err); }
.rd-badge--preparing .rd-dot, .rd-row[data-state="stopping"] .rd-dot { background: var(--rd-ok); border-radius: 0; }
.rd-badge--running .rd-dot { background: var(--rd-ok); }
.rd-row[data-state="stop-unconfirmed-live"] .rd-dot { background: var(--rd-warn); border-radius: 0; }
.rd-badge--normal-stop .rd-dot { background: var(--rd-text-3); }
.rd-badge--idle .rd-dot { width: 10px; height: 10px; background: transparent; border: 1.5px solid var(--rd-text-3); }
.rd-muted { color: var(--rd-text-2); font-size: 12px; }
.rd-warn { color: var(--rd-warn); font-size: 12px; }
.rd-row__logfile {
  border: none;
  background: transparent;
  color: var(--rd-text-2);
  cursor: pointer;
  font-size: 13px;
  padding: 0;
  width: 24px;
  height: 24px;
  border-radius: var(--dsw-radius-sm);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.rd-row__logfile:hover:not(:disabled) { background: var(--rd-bg-hover); color: var(--rd-text); }
.rd-row__logslot { display: flex; align-items: center; gap: 4px; position: relative; flex: 0 0 auto; }
.rd-row__logfail {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--rd-err);
  white-space: nowrap;
  max-width: 160px;
}
.rd-row__logfail-text { overflow: hidden; text-overflow: ellipsis; }
.rd-row__logfail .rd-button { height: 20px; padding: 1px 6px; font-size: 11px; line-height: 16px; }
.rd-button__wrap { display: inline-flex; }
/* ---------- 分组头:24px,caret 靠文字字符,标题 12px/500 次级色 ---------- */
.rd-group {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 24px;
  padding: 0 8px;
  border-radius: var(--dsw-radius-sm);
  cursor: pointer;
  user-select: none;
  font-size: 12px;
  font-weight: 500;
  color: var(--rd-text-2);
}
.rd-group:hover { background: var(--rd-bg-hover); }
.rd-group__title { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rd-group[aria-busy="true"] { opacity: 0.6; cursor: progress; }
.rd-group--other { flex: none; border: 0; background: transparent; text-align: start; font-family: inherit; }
.rd-group--other:focus-visible { outline: 2px solid var(--rd-accent); outline-offset: -2px; }
.rd-row__origin { display: flex; flex-direction: column; min-width: 0; flex: 1; }
.rd-row__origin .rd-row__label { flex: none; line-height: 18px; }
.rd-row__workspace { font-size: 11px; line-height: 16px; color: var(--rd-text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rd-group__caret { width: 12px; flex: 0 0 auto; font-size: 11px; color: var(--rd-text-3); text-align: center; }
.rd-group__count { font-size: 11px; color: var(--rd-text-3); font-variant-numeric: tabular-nums; }
.rd-row .rd-row__more { order: 4; margin-left: auto; flex: 0 0 28px; height: 28px; padding: 0; background: transparent; border: none; border-radius: var(--dsw-radius-sm); color: var(--rd-text-2); font: 600 16px/1 system-ui; cursor: pointer; }
.rd-row .rd-row__more:hover { background: var(--rd-bg-hover); color: var(--rd-text); }
.rd-row .rd-badge { order: 0; flex: 0 0 18px; justify-content: center; }
.rd-row .rd-badge__text { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.rd-row .rd-detail__actions { order: 3; min-width: 32px; overflow-x: auto; flex-wrap: nowrap; scrollbar-width: thin; margin-inline-start: auto; }
.rd-row .rd-detail__actions > .rd-button__wrap { flex-shrink: 0; }
.rd-list .rd-row { gap: 4px; padding-inline: 6px 2px; height: 34px; font-size: 13px; }
.rd-list--other .rd-row { height: 40px; }
.rd-list-pane .rd-row--grouped { padding-left: 24px; }
.rd-row--selected .rd-row__label { font-weight: 600; }
.rd-row .rd-detail__actions .rd-icon-button:enabled { color: var(--rd-ok); }
.rd-row .rd-detail__actions [data-action=stop]:enabled { color: var(--rd-err); }
.rd-row :is(.rd-row__more,.rd-icon-button):focus-visible { outline: 2px solid var(--rd-accent); outline-offset: -2px; }
@media (pointer: coarse), (max-width: 570px) {
  .rd-list .rd-row { height: 38px; }
  .rd-row .rd-row__more, .rd-row .rd-detail__actions .rd-button { min-width: 32px; height: 34px; }
}
.rd-menu-log .rd-menu__item { width: 100%; }
.rd-row--selected { gap: 3px; }
.rd-row .rd-detail__actions .rd-button { border: 0; background: transparent; }
.rd-detail__actions { display: inline-flex; align-items: center; gap: 4px; flex: 0 1 auto; }
/* ---------- 提示区:无胶囊边框,按语义分层 ---------- */
.rd-notice {
  padding: 5px 8px;
  border-radius: var(--dsw-radius-sm);
  background: var(--rd-bg-subtle);
  color: var(--rd-text-2);
  font-size: 12px;
  line-height: 1.45;
  display: flex;
  align-items: baseline;
  gap: 8px;
}
.rd-list-pane > .rd-notice { margin: 0 0 2px; }
/* 异常态提示:err 语义——浅 err 底 + 左 3px err 竖线 */
.rd-notice--error,
.rd-notice[data-notice-kind="error"] {
  background: color-mix(in srgb, var(--rd-err) 8%, transparent);
  color: var(--rd-text);
  box-shadow: inset 3px 0 0 0 var(--rd-err);
  border-radius: 0 4px 4px 0;
}
/* 结束提示:subtle 底 + 查看详情链接钮 */
.rd-notice--end { color: var(--rd-text-2); }
.rd-notice__action {
  border: none;
  background: transparent;
  color: var(--rd-accent);
  font-size: 12px;
  cursor: pointer;
  padding: 0;
  flex: 0 0 auto;
}
.rd-notice__action:hover { text-decoration: underline; }
/* 「还有 N 条」收纳条:链接样式,不占一整块 */
.rd-notice--more,
.rd-notice--end-more {
  border: none;
  font-family: inherit;
  min-height: 24px;
  background: transparent;
  color: var(--rd-accent);
  cursor: pointer;
  padding: 3px 8px;
  user-select: none;
}
.rd-notice--more:hover,
.rd-notice--end-more:hover { text-decoration: underline; }
.rd-read-failure { flex-direction: column; align-items: stretch; gap: 6px; }
.rd-read-failure__hint { font-size: 12px; }
.rd-read-failure__actions { display: flex; flex-wrap: wrap; gap: 6px; }
.rd-read-failure__detail { font-size: 12px; white-space: pre-wrap; word-break: break-word; color: var(--rd-text-2); }
/* ---------- 空态:不是大片空白加居中文案,是工具窗的浅指引 ---------- */
.rd-empty {
  padding: 20px 12px;
  text-align: center;
  color: var(--rd-text-3);
  font-size: 12px;
}
.rd-empty--error { color: var(--rd-err); }
.rd-empty--guide { display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 24px 16px; }
.rd-empty__desc { max-width: 520px; color: var(--rd-text-2); font-size: 14px; line-height: 22px; }
.rd-list-pane--empty > .rd-list { margin-block: auto; }
.rd-empty__actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 8px; margin-top: 4px; }
.rd-empty__actions .rd-button-primary { align-self: auto; }
.rd-empty-new, .rd-empty-scan { margin: 0; }
/* 从项目添加运行配置:盖住整个编辑器,结果区自己滚动 */
.rd-editor__scan { position: absolute; inset: 0; z-index: 5; display: flex; flex-direction: column; background: var(--rd-bg-panel); color: var(--rd-text); outline: none; }
.rd-editor__scan > .rd-editor__detail-head { flex: none; }
.rd-editor__scan-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 16px 20px; display: flex; flex-direction: column; gap: 12px; }
.rd-editor__scan-subtitle, .rd-editor__scan-status, .rd-editor__scan-notice { color: var(--rd-text-2); font-size: 12px; line-height: 18px; }
.rd-editor__scan-progress { color: var(--rd-text-2); font-size: 12px; line-height: 18px; white-space: pre-wrap; overflow-wrap: anywhere; }
.rd-editor__scan-search { display: flex; align-items: center; gap: 8px; }
.rd-editor__scan-filter { flex: 1 1 auto; width: auto; height: 32px; }
.rd-editor__scan-filter:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary);
  outline-offset: 1px;
  border-color: var(--dsw-alias-state-business-primary);
}
.rd-editor__scan .rd-button { min-height: 32px; flex: 0 0 auto; white-space: nowrap; }
.rd-editor__scan-search .rd-button, .rd-editor__scan-toolbar .rd-button { min-height: 32px; padding-inline: 12px; }
.rd-editor__scan-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  min-width: 0;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-sm);
  background: color-mix(in srgb, var(--rd-scan-active) 6%, transparent);
}
.rd-editor__scan-hints { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; }
.rd-editor__scan-filter-scope, .rd-editor__scan-collapse-scope { color: var(--rd-text-2); font-size: 12px; }
.rd-editor__scan-group-options { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; min-width: 0; margin-left: auto; }
.rd-editor__scan-group-option { font-size: 12px; color: var(--rd-text-2); }
.rd-editor__scan-group-option .rd-switch__track { width: 34px; height: 19px; }
.rd-editor__scan-group-option .rd-switch__thumb { top: 3px; left: 3px; width: 13px; height: 13px; }
.rd-editor__scan-group-option input:checked + .rd-switch__track .rd-switch__thumb { transform: translateX(15px); }
.rd-editor__scan-group-option input:checked + .rd-switch__track { background: var(--rd-scan-active); opacity: 1; }
.rd-editor__scan-group-option input:focus-visible + .rd-switch__track { outline: 2px solid var(--rd-scan-active); outline-offset: 1px; }
.rd-editor__scan-group-option input:disabled + .rd-switch__track { opacity: 0.5; }
.rd-editor__scan-group-option-label { color: var(--rd-text); }
.rd-editor .rd-editor__scan :is(button, summary):focus-visible { outline-color: var(--rd-scan-active); }
.rd-editor__scan-error {
  color: var(--rd-text);
  font-size: 12px;
  white-space: pre-line;
  padding: 8px 10px;
  border: 1px solid color-mix(in srgb, var(--rd-err) 45%, transparent);
  border-radius: var(--dsw-radius-sm);
  background: color-mix(in srgb, var(--rd-err) 8%, transparent);
}
.rd-editor__scan-empty { display: flex; flex-flow: row wrap; align-items: center; justify-content: center; gap: 8px; padding: 24px 0; text-align: center; color: var(--rd-text-2); font-size: 14px; line-height: 22px; }
.rd-editor__scan-group { display: flex; flex-direction: column; gap: 0; min-width: 0; }
.rd-editor__scan-group-head { display: flex; align-items: flex-start; gap: 8px; min-width: 0; }
.rd-editor__scan-group-select {
  position: relative;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  margin-top: 2px;
  border-radius: var(--dsw-radius-sm);
  cursor: pointer;
}
.rd-editor__scan-group-select--space { cursor: default; }
.rd-editor__scan-group-checkbox {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  opacity: 0;
  cursor: pointer;
}
.rd-editor__scan-group-box {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  box-sizing: border-box;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: 2px; /* 方形选框的图形圆角 */
  background: transparent;
  color: var(--dsw-alias-bg-base);
  pointer-events: none;
  transition: background 120ms, border-color 120ms;
}
.rd-editor__scan-group-box::after { content: ''; position: absolute; opacity: 0; }
.rd-editor__scan-group-checkbox:checked + .rd-editor__scan-group-box,
.rd-editor__scan-group-checkbox:indeterminate + .rd-editor__scan-group-box {
  background: var(--rd-scan-active);
  border-color: var(--rd-scan-active);
}
.rd-editor__scan-group-checkbox:checked + .rd-editor__scan-group-box::after {
  width: 4px;
  height: 8px;
  border-right: 2px solid currentColor;
  border-bottom: 2px solid currentColor;
  transform: translateY(-1px) rotate(45deg);
  opacity: 1;
}
.rd-editor__scan-group-checkbox:indeterminate + .rd-editor__scan-group-box::after {
  width: 8px;
  height: 2px;
  background: currentColor;
  opacity: 1;
}
.rd-editor__scan-group-checkbox:focus-visible + .rd-editor__scan-group-box {
  outline: 2px solid var(--rd-scan-active);
  outline-offset: 2px;
}
.rd-editor__scan-group-checkbox:disabled { cursor: not-allowed; }
.rd-editor__scan-group-checkbox:disabled + .rd-editor__scan-group-box { opacity: 0.5; }
.rd-editor__scan-group-toggle {
  display: flex;
  align-items: flex-start;
  flex: 1 1 auto;
  gap: 8px;
  min-width: 0;
  min-height: 28px;
  padding: 4px 8px;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--rd-text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.rd-editor__scan-group-toggle:hover { background: var(--rd-bg-hover); }
.rd-editor__scan-group[data-group-type="language"] > .rd-editor__scan-group-head {
  background: color-mix(in srgb, var(--rd-scan-tone) 7%, transparent);
  border-radius: var(--dsw-radius-sm);
}
.rd-editor__scan-group[data-group-type="language"] > .rd-editor__scan-group-head:hover {
  background: color-mix(in srgb, var(--rd-scan-tone) 11%, transparent);
}
.rd-editor__scan-group[data-group-type="language"] > .rd-editor__scan-group-head > .rd-editor__scan-group-toggle:hover { background: transparent; }
.rd-editor__scan-group-arrow { flex: none; display: inline-grid; place-items: center; width: 14px; height: 24px; color: var(--rd-text-2); }
.rd-editor__scan-group-arrow::before {
  content: '';
  width: 6px;
  height: 6px;
  border-right: 1.5px solid currentColor;
  border-bottom: 1.5px solid currentColor;
  transform: translateY(-1px) rotate(45deg);
  transition: transform 120ms ease;
}
.rd-editor__scan-group-toggle[aria-expanded="false"] .rd-editor__scan-group-arrow::before { transform: rotate(-45deg); }
.rd-editor__scan-group-glyph {
  flex: none;
  display: inline-grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: var(--dsw-radius-sm);
  color: var(--rd-text-3);
}
.rd-editor__scan-group-glyph svg { display: block; width: 16px; height: 16px; }
.rd-editor__scan-group-glyph--space { visibility: hidden; }
.rd-editor__scan-group[data-group-type="language"] > .rd-editor__scan-group-head > .rd-editor__scan-group-toggle > .rd-editor__scan-group-glyph {
  background: color-mix(in srgb, var(--rd-scan-tone) 12%, transparent);
  color: color-mix(in srgb, var(--rd-scan-tone) 88%, var(--rd-text));
}
.rd-editor__scan-group-label { display: flex; flex: 1 1 auto; flex-direction: column; gap: 2px; min-width: 0; padding-top: 2px; }
.rd-editor__scan-group-name { min-width: 0; font-size: 13px; font-weight: 600; line-height: 20px; overflow-wrap: anywhere; }
.rd-editor__scan-body > .rd-editor__scan-group > .rd-editor__scan-group-head .rd-editor__scan-group-name { font-size: 14px; }
.rd-editor__scan-group-meta { color: var(--rd-text-2); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.rd-editor__scan-group-count {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 28px;
  min-height: 20px;
  padding: 0 8px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--rd-text-2);
  font-size: 12px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  margin-top: 2px;
}
.rd-editor__scan-group-items { display: flex; flex-direction: column; gap: 6px; padding-top: 8px; }
.rd-editor__scan-group-items[hidden] { display: none; }
.rd-editor__scan-group-children {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  padding-left: 8px;
}
.rd-editor__scan-group-children::before {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  border-left: 1px solid var(--rd-line);
  pointer-events: none;
}
.rd-editor__scan-group-children--capped { padding-left: 0; }
.rd-editor__scan-group-children--capped::before { display: none; }
.rd-editor__scan-item { display: flex; align-items: flex-start; gap: 8px; padding: 8px 10px; border: 0; border-radius: var(--dsw-radius-sm); background: color-mix(in srgb, var(--rd-bg-muted) 70%, var(--rd-bg-panel)); color: var(--rd-text); font-size: 12px; }
label.rd-editor__scan-item { cursor: pointer; }
label.rd-editor__scan-item:hover { background: var(--rd-bg-hover); }
label.rd-editor__scan-item:has(.rd-editor__scan-item-checkbox:disabled) { cursor: not-allowed; }
.rd-editor__scan-item-check {
  position: relative;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 20px;
  border-radius: var(--dsw-radius-sm);
  cursor: pointer;
}
.rd-editor__scan-item-check--space { cursor: default; }
.rd-editor__scan-item-checkbox {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  opacity: 0;
  cursor: pointer;
}
.rd-editor__scan-item-box {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  box-sizing: border-box;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: 2px; /* 方形选框的图形圆角 */
  background: transparent;
  color: var(--dsw-alias-bg-base);
  pointer-events: none;
  transition: background 120ms, border-color 120ms;
}
.rd-editor__scan-item-box::after { content: ''; position: absolute; opacity: 0; }
.rd-editor__scan-item-checkbox:checked + .rd-editor__scan-item-box { background: var(--rd-scan-active); border-color: var(--rd-scan-active); }
.rd-editor__scan-item-checkbox:checked + .rd-editor__scan-item-box::after {
  width: 4px;
  height: 8px;
  border-right: 2px solid currentColor;
  border-bottom: 2px solid currentColor;
  transform: translateY(-1px) rotate(45deg);
  opacity: 1;
}
.rd-editor__scan-item-checkbox:focus-visible + .rd-editor__scan-item-box { outline: 2px solid var(--rd-scan-active); outline-offset: 2px; }
.rd-editor__scan-item-checkbox:disabled { cursor: not-allowed; }
.rd-editor__scan-item-checkbox:disabled + .rd-editor__scan-item-box { opacity: 0.5; }
.rd-editor__scan-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 auto; }
.rd-editor__scan-head { display: flex; align-items: center; gap: 6px; min-width: 0; }
.rd-editor__scan-label { font-weight: 500; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rd-editor__scan-badge { flex: none; padding: 0 6px; border: 1px solid var(--rd-line); border-radius: 999px; color: var(--rd-text-2); font-size: 11px; line-height: 16px; }
.rd-editor__scan-command-row { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
.rd-editor__scan-command-prefix { flex: none; color: var(--rd-text-3); font-size: 11px; }
.rd-editor__scan-command { font-family: var(--ds-font-family-code); font-size: 12px; color: var(--rd-text-2); white-space: pre-wrap; overflow-wrap: anywhere; }
.rd-editor__scan-meta { display: flex; flex-wrap: wrap; gap: 4px 12px; color: var(--rd-text-2); font-size: 12px; overflow-wrap: anywhere; }
.rd-editor__scan-foot { flex: 0 0 auto; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 10px 12px; border-top: 1px solid var(--rd-line-soft); background: var(--rd-bg-panel); }
.rd-editor__scan-foot-hint { flex: 1 1 240px; min-width: 0; color: var(--rd-text-2); font-size: 12px; line-height: 18px; }
.rd-editor__scan-foot-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px; margin-left: auto; }
.rd-editor__scan-foot .rd-button { min-height: 32px; min-width: 76px; padding-inline: 16px; }
.rd-editor .rd-editor__banner--success {
  background: color-mix(in srgb, var(--rd-ok) 12%, transparent);
  border-bottom-color: color-mix(in srgb, var(--rd-ok) 45%, transparent);
}
.rd-editor .rd-editor__banner--success:focus-visible { outline: 2px solid var(--rd-ok); outline-offset: -2px; }
.rd-editor__scan-entry { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; padding: 8px 12px 4px; }
.rd-editor__scan-entry-button { display: inline-flex; align-items: center; gap: 6px; min-height: 32px; }
.rd-editor__scan-entry-reason { color: var(--rd-text-3); font-size: 12px; line-height: 18px; }
@media (prefers-reduced-motion: reduce) {
  .rd-editor__scan-group-arrow::before,
  .rd-editor__scan-group-box,
  .rd-editor__scan-item-box { transition: none; }
}
@media (max-width: 700px) {
  .rd-editor__scan-body { padding: 12px 16px; }
  .rd-editor__scan-foot { padding-bottom: max(10px, env(safe-area-inset-bottom)); }
  .rd-editor__scan-foot-actions { width: 100%; margin-left: 0; }
}
/* 右键菜单:radius 6px、4px 内边距、项 24px */
.rd-menu {
  box-sizing: border-box;
  width: min(196px, calc(100vw - 8px));
  max-height: calc(100dvh - 8px);
  max-width: calc(100vw - 8px);
  overflow: auto;
  position: fixed;
  z-index: 950;
  display: flex;
  flex-direction: column;
  overscroll-behavior: contain;
  padding: 4px;
  border: 1px solid var(--rd-line);
  border-radius: var(--dsw-radius-md);
  background: var(--rd-bg-panel);
  box-shadow: var(--rd-shadow-overlay);
}
.rd-menu__item {
  border: none;
  background: transparent;
  color: var(--rd-text);
  text-align: left;
  font: inherit;
  font-size: 13px;
  min-height: 28px;
  flex: none;
  gap: 8px;
  padding: 4px 10px;
  border-radius: var(--dsw-radius-sm);
  cursor: pointer;
  display: flex;
  align-items: center;
}
.rd-menu__item:is(:hover, [aria-expanded="true"]):not(:disabled) { background: var(--rd-bg-hover); }
.rd-menu[data-role="group-menu"] { z-index: 951; }
.rd-menu__item:disabled { opacity: 0.45; cursor: default; }
.rd-menu__item[data-menu-item="back"] { font-weight: 600; }
.rd-menu__item[data-menu-item="manageGroup"]::after, .rd-menu__item[data-menu-item="back"]::before {
  content: ''; width: 6px; height: 6px; border: solid var(--rd-text-2); border-width: 1.5px 1.5px 0 0; transform: rotate(45deg); margin-inline-start: auto;
}
.rd-menu__item[data-menu-item="back"]::before { transform: rotate(-135deg); margin-inline-start: 2px; }
.rd-menu__item[aria-checked="true"] { opacity: 1; color: var(--rd-accent); background: var(--rd-bg-selected); }
.rd-menu__item[aria-checked="true"]::after { content: ''; width: 5px; height: 10px; margin-inline-start: auto; border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: rotate(45deg); flex: none; }
.rd-menu__name { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.rd-menu__item[data-menu-item="clear"]:is(:hover,:focus-visible):enabled,
.rd-menu__item[data-menu-item="clearDeleted"]:is(:hover,:focus-visible):enabled,
.rd-menu__item[data-menu-item="batchAbandon"]:is(:hover,:focus-visible):enabled { color: var(--rd-err); background: var(--dsw-alias-interactive-bg-hover-danger); }
/* 菜单的键盘焦点项:与悬停同一底色,由方向键移动 */
.rd-menu__item:focus-visible { background: var(--rd-bg-hover); outline: none; }
/* 分组之间的分隔线:项按操作组排开 */
.rd-menu__sep { height: 1px; margin: 4px 2px; background: var(--rd-line-soft); flex: 0 0 auto; }
/* 二次确认:小模态形态,标题半粗、note 次级色、按钮右对齐 */
html:has(dialog.rd-confirm[open]) { overflow: hidden; }
.rd-confirm::backdrop { background: color-mix(in srgb, var(--dsw-alias-label-primary) 32%, transparent); }
.rd-confirm :is(button, input):focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
.rd-confirm[open] {
  position: fixed;
  inset: 0;
  margin: auto;
  color: var(--rd-text);
  font: inherit;
  overscroll-behavior: contain;
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: min(360px, calc(100vw - 24px));
  max-width: calc(100vw - 24px);
  max-height: calc(100dvh - 24px);
  overflow: auto;
  overflow-wrap: anywhere;
  padding: 16px;
  border: 1px solid var(--rd-line);
  border-radius: var(--dsw-radius-md);
  background: var(--rd-bg-panel);
  box-shadow: var(--rd-shadow-overlay);
}
.rd-confirm__text { font-size: 14px; font-weight: 600; }
.rd-confirm__note { font-size: 13px; color: var(--rd-text-2); }
.rd-confirm:has(.rd-confirm__choices) { width: min(440px, calc(100vw - 24px)); }
.rd-confirm__choices {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: min(40dvh, 280px);
  padding: 4px;
  overflow: auto;
  border: 1px solid var(--rd-line-soft);
  border-radius: var(--dsw-radius-sm);
  background: var(--rd-bg-panel);
}
.rd-confirm__choice {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 5px 6px;
  border-radius: var(--dsw-radius-sm);
  cursor: pointer;
}
.rd-confirm__choice:hover { background: var(--rd-bg-hover); }
.rd-confirm__choice--all { border-bottom: 1px solid var(--rd-line-soft); border-radius: var(--dsw-radius-sm) var(--dsw-radius-sm) 0 0; font-weight: 600; }
.rd-confirm__choice input { flex: none; margin: 2px 0 0; accent-color: var(--rd-err); }
.rd-confirm__choice-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; font-size: 13px; }
.rd-confirm__choice-label { overflow-wrap: anywhere; }
.rd-confirm__choice-detail { color: var(--rd-text-2); font-size: 12px; overflow-wrap: anywhere; }
.rd-confirm__actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; margin-top: 8px; }
.rd-confirm .rd-button { min-height: 32px; padding-inline: 14px; }
.rd-confirm .rd-button--danger, .rd-confirm .rd-button--danger:hover:not(:disabled) { background: var(--rd-err); color: var(--dsw-alias-bg-base); }
.rd-confirm .rd-input { width: 100%; min-height: 32px; }
/* 拖放指示:插入线 2px accent;禁落区降透明 */
.rd-row--drop-before { box-shadow: 0 -2px 0 0 var(--rd-accent); }
.rd-row--drop-after { box-shadow: 0 2px 0 0 var(--rd-accent); }
.rd-row--drop-forbidden, .rd-group--drop-forbidden { opacity: 0.55; }
.rd-list-pane:has(.rd-row--drop-forbidden, .rd-group--drop-forbidden),
.rd-list-pane:has(.rd-row--drop-forbidden, .rd-group--drop-forbidden) * { cursor: not-allowed; }
.rd-row--dragging { opacity: 0.6; }
.rd-sort-grip {
  flex: none; display: grid; place-items: center; width: 28px; height: 28px; padding: 0;
  border: 0; border-radius: var(--dsw-radius-sm); color: var(--rd-text-2); background: transparent;
  touch-action: none; user-select: none; cursor: grab;
}
.rd-sort-grip::before {
  content: ''; width: 12px; height: 2px; border-radius: 999px;
  background: currentColor; box-shadow: 0 -4px currentColor, 0 4px currentColor;
}
.rd-sort-grip:hover { color: var(--rd-text); background: var(--rd-bg-hover); }
.rd-sort-grip:active { cursor: grabbing; }
.rd-sort-grip:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: -2px; }
@media (pointer: coarse) { .rd-sort-grip { width: 44px; height: 44px; } }
.rd-group--drop-inside { outline: 2px dashed var(--rd-accent); outline-offset: -2px; border-radius: var(--dsw-radius-sm); }
/* 分隔条:1px hairline 居中在 8px 命中区里,hover/拖时转 accent 提示可拖 */
.rd-splitter {
  flex: 0 0 auto;
  height: 8px;
  cursor: row-resize;
  touch-action: none;
  background: linear-gradient(var(--rd-line), var(--rd-line)) center / 100% 1px no-repeat;
}
.rd-splitter { display: grid; place-items: center; }
.rd-splitter::after { content: ''; width: 32px; height: 3px; border-radius: 2px; background: var(--rd-text-3); }
.rd-splitter:is(:hover, :focus-visible, :active)::after { background: var(--rd-accent); }
.rd-splitter:is(:hover, :focus-visible, :active) { background: linear-gradient(var(--rd-accent), var(--rd-accent)) center / 100% 1px no-repeat; }
.rd-panel[data-layout="columns"] { flex-direction: row; }
.rd-panel[data-layout="columns"] > :is(.rd-list-pane, .rd-log-pane) { min-width: 0; padding: 0; }
.rd-panel[data-layout="columns"] > .rd-list-pane { background: var(--dsw-alias-bg-module-platform); }
.rd-float-body > .rd-panel[data-layout="rows"] { min-height: ${BODY_MIN_HEIGHT}px; }
.rd-panel[data-layout="rows"] > .rd-list-pane { padding: 0 6px; }
.rd-panel[data-layout="rows"] > .rd-log-pane { padding: 0; }
.rd-panel[data-layout="columns"] .rd-workspace { padding: 0 6px 0 12px; min-height: 28px; border-color: var(--rd-line); }
.rd-panel[data-layout="columns"] .rd-listbar { padding-inline: 12px; }
.rd-panel[data-layout="columns"] .rd-list { padding-inline: 8px; }
.rd-panel[data-layout="columns"] .rd-group--other { margin-inline: 8px; }
.rd-splitter[aria-orientation="vertical"] { width: 8px; height: auto; cursor: col-resize; background-size: 1px 100%; }
.rd-splitter[aria-orientation="vertical"]::after { width: 3px; height: 32px; }
.rd-splitter:focus-visible::after { outline: 2px solid var(--rd-accent); outline-offset: 2px; }
.rd-panel .rd-log-pane > .rd-empty { margin: auto; }
.rd-log-pane .rd-log-guide { text-align: center; overflow-wrap: anywhere; }
.rd-log-guide > svg { display: block; margin: 0 auto 12px; width: 32px; height: 32px; color: var(--rd-text-3); stroke-width: 1; }
.rd-logview .rd-logbox > .rd-log-guide { margin: auto; text-align: center; padding: 8px; }
.rd-log-pane .rd-logbox { border: none; border-radius: 0; overflow: auto; }
.rd-log-pane { container: rd-console / size; }
@container rd-console (max-height: 156px) {
  .rd-log-guide > svg { display: none; }
  .rd-logview .rd-logbox > .rd-log-guide { padding-block: 2px; }
}
.rd-log-pane .rd-log-guide strong { display: block; font-size: 13px; font-weight: 600; color: var(--rd-text); margin-bottom: 4px; }
.rd-log-pane .rd-log-guide span { color: var(--rd-text-2); line-height: 1.5; }
/* ---------- 设置页:分区卡片 = subtle 底 + hairline + 8px 圆角 ---------- */
.rd-settings { container-type: inline-size; display: flex; flex-direction: column; gap: 16px; font-size: 14px; line-height: 22px; padding: 12px; min-width: 0; width: 100%; max-width: 560px; color: var(--rd-text); }
.rd-settings [hidden] { display: none !important; }
.rd-settings > h2 { margin: 0; font: inherit; font-size: 18px; font-weight: 600; }
/* L1 设置类:pill 容器 + 选中 wash 底,与宿主设置页同一语言 */
.rd-settings-tabs { display: flex; gap: 2px; padding: 4px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-module-platform); overflow-x: auto; }
.rd-settings-tab { flex: 1 0 auto; flex-basis: 0; min-width: max-content; border: 0; background: transparent; cursor: pointer; padding: 0 8px; height: 32px; border-radius: var(--dsw-radius-sm); font: inherit; font-size: 13px; line-height: 20px; color: var(--rd-text-2); white-space: nowrap; }
.rd-settings-tab:hover { background: var(--rd-bg-hover); color: var(--rd-text); }
.rd-settings-tab, .rd-settings .rd-button:not([hidden]) { display: inline-flex; align-items: center; justify-content: center; gap: 6px; }
.rd-settings .rd-button-primary { align-self: auto; }
.rd-settings .rd-field-label { font-size: 13px; color: var(--rd-text-2); }
/* 纵向表单里 rd-field 不吃 120px 高度 basis(那是横向 field-row 的宽度 basis) */
.rd-settings .rd-field { flex: 0 1 auto; }
.rd-settings .rd-field-row > .rd-field { flex: 1 1 152px; }
.rd-settings .rd-field-row > .rd-field-row { flex: 1 1 100%; min-width: 0; }
.rd-settings .rd-input, .rd-settings .rd-button:not(.rd-icon-button) { min-height: 36px; font-size: 14px; padding-inline: 12px; }
.rd-settings .rd-button:focus-visible, .rd-settings summary:focus-visible { outline: 2px solid var(--rd-accent); outline-offset: 2px; }
.rd-settings :is(button, input, select):disabled { opacity: 0.5; cursor: not-allowed; }
.rd-settings .rd-warn { overflow-wrap: anywhere; }
.rd-settings .rd-input { border-color: var(--dsw-alias-border-l3); }
.rd-settings .rd-input:focus-visible { outline: 2px solid var(--rd-bg-selected); border-color: var(--rd-accent); }
.rd-settings .rd-new-target { gap: 12px; }
.rd-settings .rd-empty { padding: 8px 0; font-size: 13px; text-align: start; color: var(--rd-text-2); }
.rd-settings svg { flex: none; }
.rd-settings .rd-icon-button { width: 28px; height: 28px; padding: 0; background: transparent; border: none; color: var(--rd-text-2); }
.rd-settings .rd-icon-button:hover:not(:disabled) { color: var(--rd-accent); background: var(--rd-bg-hover); }
.rd-settings .rd-delete:hover:not(:disabled) { color: var(--rd-err); }
.rd-settings .rd-icon-button:focus-visible { outline: 2px solid var(--rd-accent); outline-offset: -2px; }
@container (max-width: 420px) {
  .rd-settings .rd-settings-tab { flex-direction: column; height: 48px; padding: 0 4px; gap: 2px; font-size: 12px; }
}
.rd-settings-tab[aria-selected="true"] { background: var(--rd-bg-selected); color: var(--rd-text); font-weight: 600; }
.rd-settings-tab:focus-visible, .rd-settings-panel:focus-visible { outline: 2px solid var(--rd-accent); outline-offset: -2px; }
/* 二级分组 tab:与顶层页签同一 pill 语言,密度低一档 */
.rd-settings-subtabs { display: flex; justify-self: start; gap: 2px; padding: 2px; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-module-platform); max-width: 100%; overflow-x: auto; }
.rd-settings-subtab { border: 0; background: transparent; cursor: pointer; padding: 0 12px; height: 28px; border-radius: var(--dsw-radius-sm); font: inherit; font-size: 13px; color: var(--rd-text-2); white-space: nowrap; }
.rd-settings-subtab:hover { background: var(--rd-bg-hover); color: var(--rd-text); }
.rd-settings-subtab[aria-selected="true"] { background: var(--rd-bg-selected); color: var(--rd-text); font-weight: 600; }
.rd-settings-subtab:focus-visible { outline: 2px solid var(--rd-accent); outline-offset: -2px; }
.rd-settings-panel:not([hidden]) { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.rd-settings-panel[hidden] { display: none; }
.rd-settings-block, .rd-settings-management > section {
  border: 1px solid var(--rd-line);
  border-radius: var(--dsw-radius-md);
  background: var(--rd-bg-panel);
  padding: 12px 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.rd-settings-management, .rd-settings-block { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; align-items: start; }
.rd-settings-section-head, .rd-settings-editor__head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.rd-settings-heading { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
.rd-settings-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.rd-settings-count { display: inline-flex; align-items: center; min-height: 20px; padding: 0 8px; border: 1px solid var(--rd-line-soft); border-radius: var(--dsw-radius-sm); background: var(--rd-bg-subtle); color: var(--rd-text-2); font-size: 12px; line-height: 18px; white-space: nowrap; }
.rd-settings-editor__title { margin: 0; font-size: 14px; font-weight: 600; line-height: 22px; color: var(--rd-text); }
.rd-settings-management > .rd-settings-editor { gap: 12px; background: var(--rd-bg-subtle); border-color: var(--rd-line-soft); }
.rd-settings-card { gap: 10px; }
.rd-settings-card > .rd-settings-section-head { padding-bottom: 4px; }
.rd-settings-editor__actions { padding-top: 12px; border-top: 1px solid var(--rd-line-soft); justify-content: flex-end; }
.rd-sdk-profile-form { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.rd-settings-column { display: flex; flex-direction: column; min-width: 0; gap: 10px; }
.rd-settings-column .rd-input { width: 100%; min-width: 0; box-sizing: border-box; }
.rd-settings-disclosure { border: 1px solid var(--rd-line); border-radius: var(--dsw-radius-md); background: var(--rd-bg-panel); padding: 12px 16px; }
.rd-settings-disclosure > summary { cursor: pointer; font-weight: 600; color: var(--rd-text); }
.rd-settings-disclosure[open] > summary { margin-bottom: 8px; }
.rd-sdk-profiles { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; padding-top: 12px; }
.rd-sdk-profiles .rd-settings-list { max-height: min(36vh, 320px); overflow-y: auto; }
.rd-sdk-profiles .rd-settings-item { padding-block: 0; }
.rd-sdk-profile-pick { padding: 8px 12px; background: transparent; border: 0; font: inherit; text-align: start; cursor: pointer; }
.rd-sdk-profile-pick:focus-visible { outline: 2px solid var(--rd-accent); outline-offset: -2px; }
.rd-settings summary { cursor: pointer; font-weight: 500; }
.rd-settings summary + .rd-field { margin-top: 8px; }
.rd-sdk-profiles fieldset { min-width: 0; margin: 0; padding: 0; border: 0; }
.rd-sdk-field { position: relative; display: flex; flex-direction: column; gap: 8px; padding-block: 12px; border-top: 1px solid var(--rd-line); }
.rd-sdk-field > .rd-button { align-self: flex-start; }
.rd-sdk-field:has(> .rd-sort-grip) { padding-inline-start: 36px; }
.rd-sdk-field > .rd-sort-grip { position: absolute; inset-inline-start: 0; top: 12px; }
@media (pointer: coarse) { .rd-sdk-field:has(> .rd-sort-grip) { padding-inline-start: 52px; } }
.rd-settings-hint { overflow-wrap: anywhere; }
.rd-settings .rd-field-row { align-items: end; }
@media (pointer: coarse), (max-width: 570px) {
  .rd-settings .rd-input, .rd-settings .rd-button, .rd-menu .rd-menu__item { min-height: 36px; font-size: 14px; }
  .rd-menu { max-height: min(72dvh, 520px); }
}
.rd-settings-column .rd-field-row:empty { display: none; }
.rd-settings-title { font-weight: 600; font-size: 14px; margin: 0; color: var(--rd-text); }
.rd-settings-hint { color: var(--rd-text-2); font-size: 13px; line-height: 1.5; }
.rd-settings-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 0; border-top: 1px solid var(--rd-line-soft); }
.rd-settings-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  min-height: 36px;
  border-bottom: 1px solid var(--rd-line-soft);
  padding: 6px 2px;
}
.rd-settings-name { flex: 1 1 110px; min-width: 0; overflow-wrap: anywhere; color: var(--rd-text); }
.rd-sdk-instance-name { flex: 0 1 9em; min-width: 0; overflow-wrap: anywhere; font-weight: 500; }
.rd-settings-item:hover { background: var(--rd-bg-hover); }
.rd-settings-item[aria-current="true"] { background: var(--rd-bg-selected); box-shadow: inset 2px 0 var(--rd-accent); }
.rd-settings-tag { color: var(--rd-text-2); font-size: 12px; overflow-wrap: anywhere; }
.rd-settings-item .rd-row__actions { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-inline-start: auto; }
.rd-server-head, .rd-server-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; justify-content: space-between; }
.rd-settings .rd-server-head .rd-button { font-size: 13px; min-height: 28px; padding-inline: 8px; }
.rd-server-list { padding-top: 8px; gap: 4px; }
.rd-server-row { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 40px; padding: 8px 12px; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; cursor: pointer; color: var(--rd-text); font: inherit; text-align: start; }
.rd-server-row svg { color: var(--rd-text-2); }
.rd-server-name { min-width: 0; font-weight: 500; overflow-wrap: anywhere; }
.rd-server-row .rd-settings-tag { margin-inline-start: auto; min-width: 0; font-size: 13px; }
.rd-server-row:hover:not(:disabled) { background: var(--rd-bg-hover); }
.rd-server-row[aria-current="true"] { background: var(--rd-bg-selected); box-shadow: inset 2px 0 var(--rd-accent); }
.rd-server-row:focus-visible { outline: 2px solid var(--rd-accent); outline-offset: -2px; }
.rd-server-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.rd-server-fields:not([data-auth="password"]) .rd-field:has([data-settings="docker-server-username"]),
.rd-server-fields .rd-field:only-child, .rd-server-fields .rd-field:has([data-settings="docker-server-ssh-host"]):last-child { grid-column: 1 / -1; }
.rd-server-switch { font-size: 14px; color: var(--rd-text); gap: 8px; min-height: 32px; align-self: flex-start; }
.rd-server-switch .rd-switch__track { width: 34px; height: 19px; }
.rd-server-switch .rd-switch__thumb { width: 13px; height: 13px; top: 3px; left: 3px; }
.rd-server-switch input:checked + .rd-switch__track .rd-switch__thumb { transform: translateX(15px); }
.rd-server-actions { justify-content: flex-end; padding-top: 12px; border-top: 1px solid var(--rd-line-soft); }
.rd-server-actions .rd-delete { margin-inline-end: auto; background: transparent; border-color: transparent; color: var(--rd-err); }
.rd-server-actions .rd-delete:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger); }
.rd-server-confirm span { flex: 1 1 160px; overflow-wrap: anywhere; }
.rd-server-confirm .rd-button:last-child, .rd-server-confirm .rd-button:last-child:hover:enabled { background: var(--rd-err); border-color: transparent; color: var(--dsw-alias-bg-base); }
@container (max-width: 420px) {
  .rd-server-fields { grid-template-columns: minmax(0, 1fr); }
  .rd-settings-subtab { padding-inline: 8px; }
  .rd-settings .rd-server-actions .rd-button { padding-inline: 8px; font-size: 13px; }
  .rd-server-actions { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .rd-server-actions .rd-delete { margin-inline-end: 0; }
  .rd-server-actions .rd-delete[hidden] + button, .rd-server-confirm span { grid-column: 1 / -1; }
  .rd-server-row { flex-wrap: wrap; gap: 4px 8px; }
  .rd-server-row .rd-settings-tag { flex-basis: 100%; padding-inline-start: 24px; }
}
.rd-environments .rd-settings-item { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 2fr); }
.rd-environments .rd-settings-tag { text-align: end; }
.rd-new-target { display: flex; flex-direction: column; gap: 8px; }
.rd-field-row { display: flex; flex-wrap: wrap; gap: 8px; }
.rd-field { display: flex; flex-direction: column; gap: 2px; flex: 1 1 120px; min-width: 0; }
/* 勾选行:横排,checkbox 取 accent,不再跟随 rd-field 的纵向字段布局 */
label.rd-field:has(> input[type="checkbox"]) { flex-direction: row; align-items: center; gap: 8px; flex: 1 1 auto; }
label.rd-field:has(> input[type="checkbox"]) input[type="checkbox"] { width: 14px; height: 14px; margin: 0; accent-color: var(--rd-accent); }
/* 工具行与行内标题:工作区行右侧的按钮组、列表头的大标题(结构保留,样式并入 rd-workspace) */
.rd-toolbar { display: flex; align-items: center; gap: 8px; }
.rd-title { font-size: 12px; font-weight: 600; margin-right: auto; }
/* ---------- 浅搜索条:IDEA 控制台内嵌查找条(A 组已做暗色适配,保持) ---------- */
.rd-find {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px 6px;
  border: none;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  border-radius: 0;
  background: var(--dsw-alias-bg-layer-2);
  flex-wrap: wrap;
  flex: 0 0 auto;
}
.rd-find__input {
  flex: 1 1 160px;
  min-width: 120px;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm);
  padding: 2px 8px;
  height: 22px;
  font-size: 12px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  box-sizing: border-box;
}
.rd-find__input:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: -2px; }
/* 日志框内嵌查找条(暗色适配):与日志底色同一稿,输入框/按钮用 IDE 暗色 */
.rd-logbox .rd-find {
  position: relative;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  border: none;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  border-radius: 0;
  padding: 4px 36px 4px 6px;
  gap: 2px;
}
.rd-logbox .rd-find__input {
  flex: 1 1 84px;
  min-width: 84px;
  height: 24px;
  padding: 2px 8px;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  caret-color: currentColor;
  outline: none;
}
.rd-logbox .rd-find__input:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: -2px; }
.rd-logbox .rd-find .rd-button {
  height: 24px;
  min-width: 24px;
  padding: 0 4px;
  border: 1px solid transparent;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}
.rd-logbox .rd-find .rd-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.rd-logbox .rd-find .rd-button:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: -2px; }
.rd-logbox .rd-find .rd-button:disabled { opacity: 0.5; cursor: not-allowed; }
.rd-logbox .rd-find .rd-find__toggle--on {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent);
  color: var(--dsw-alias-label-primary);
  border-color: var(--dsw-alias-brand-primary);
  font-weight: 600;
}
.rd-logbox .rd-find .rd-find__toggle--on:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 20%, transparent); }
.rd-logbox .rd-find__count { color: var(--dsw-alias-label-secondary); font-size: 12px; font-variant-numeric: tabular-nums; padding: 0 4px; }
.rd-logbox .rd-find .rd-find__close { position: absolute; top: 4px; right: 6px; font-size: 16px; width: 24px; padding: 0; }
.rd-logbox .rd-find + .rd-log { border-top: none; }
.rd-find__toggle--on { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent); color: var(--dsw-alias-label-primary); font-weight: 600; }
.rd-find__count { flex: 0 0 auto; white-space: nowrap; }
.rd-find .rd-button { height: 22px; padding: 2px 8px; }
.rd-find__close { border: none; background: transparent; width: 24px; padding: 0; color: var(--dsw-alias-label-secondary); }
.rd-find__close:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover); }
/* 命中高亮:行内自己成段,不改日志文本本身;当前命中按 IDEA 的当前处颜色加深 */
.rd-find-hit { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 22%, transparent); color: inherit; border-radius: 2px; }
.rd-log .rd-find-hit { background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 22%, transparent); color: inherit; }
.rd-log .rd-find-hit--current { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 40%, var(--dsw-alias-bg-layer-1)); color: var(--dsw-alias-label-primary); outline: 1px solid var(--dsw-alias-state-warn-primary); }
/* ---------- 深搜模态框:盖住面板,头部 hairline、列表行 hover 色带 ---------- */
.rd-deep {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  background: var(--rd-bg-panel);
  z-index: 20;
  border-radius: inherit;
}
.rd-deep__head {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 36px;
  padding: 0 8px 0 12px;
  border-bottom: 1px solid var(--rd-line-soft);
  flex: 0 0 auto;
}
.rd-deep__title { flex: 0 0 auto; font-weight: 600; font-size: 12px; }
.rd-deep__close {
  margin-left: auto;
  border: none;
  background: transparent;
  color: var(--rd-text-2);
  width: 24px;
  height: 24px;
  padding: 0;
  border-radius: var(--dsw-radius-sm);
  font-size: 16px;
  line-height: 1;
}
.rd-deep__close:hover { background: var(--rd-bg-hover); color: var(--rd-text); }
.rd-deep__list { flex: 1 1 auto; overflow-y: auto; padding: 4px 0; min-height: 0; }
.rd-deep__item {
  display: flex;
  gap: 8px;
  width: 100%;
  text-align: left;
  border: none;
  background: transparent;
  color: var(--rd-text);
  padding: 2px 12px;
  font-size: 12px;
  cursor: pointer;
  border-radius: 0;
}
.rd-deep__item:hover { background: var(--rd-bg-hover); }
.rd-deep__summary { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rd-deep__detail { border-top: 1px solid var(--rd-line-soft); max-height: 50%; overflow-y: auto; padding: 6px 12px; font-size: 12px; color: var(--rd-text-2); }
.rd-deep { overflow: auto; }
.rd-deep__controls { display: grid; grid-template-columns: minmax(0,1fr) auto; padding: 6px 10px; gap: 6px; }
.rd-deep__controls input { min-width: 0; background: var(--rd-bg-panel); color: var(--rd-text); border: 1px solid var(--rd-line); border-radius: var(--dsw-radius-md); padding: 5px 8px; font: inherit; }
.rd-deep__flags, .rd-deep__controls small { grid-column: 1 / -1; display: flex; gap: 5px; flex-wrap: wrap; overflow-wrap: anywhere; }
.rd-deep__flags [aria-pressed=true] { background: var(--rd-bg-selected); color: var(--rd-accent); border-color: currentColor; }
.rd-deep__list { min-height: 64px; }
.rd-deep__context { padding: 4px 0; overflow: auto; flex: 0 0 40%; }
.rd-deep__context-line { display: flex; gap: 8px; padding: 1px 12px; font-size: 12px; color: var(--rd-text); }
.rd-deep__context-line--hit { background: var(--rd-bg-selected); }
.rd-deep__pager {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 6px 12px;
  border-top: 1px solid var(--rd-line-soft);
  flex: 0 0 auto;
}
.rd-deep .rd-log-error { margin: 12px; }
.rd-deep .rd-empty { padding: 16px; }
/* 日志控制台沿用宿主主题与等宽字体,按 L3 密度显示。 */
.rd-log {
  flex: 0 1 auto;
  min-height: 0;
  overflow: auto;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  border: none;
  border-radius: var(--dsw-radius-sm);
  padding: 6px 0 10px;
  font-family: var(--ds-font-family-code);
  font-variant-ligatures: none;
  font-size: 12px;
  line-height: 18px;
  tab-size: 4;
  cursor: default;
}
.rd-log:has(.rd-log-line) { flex-grow: 1; }
.rd-log *,
.rd-log *::before,
.rd-log *::after { box-sizing: border-box; }
.rd-log::selection,
.rd-log *::selection { background: var(--dsw-alias-brand-primary); color: var(--dsw-alias-bg-base); }
.rd-log::-webkit-scrollbar { width: 8px; height: 8px; }
.rd-log::-webkit-scrollbar-track { background: transparent; }
.rd-log::-webkit-scrollbar-thumb { background: var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-sm); }
.rd-log::-webkit-scrollbar-thumb:hover { background: var(--dsw-alias-label-tertiary); }
.rd-log::-webkit-scrollbar-corner { background: transparent; }
/* 贴底时日志区取得焦点:IDEA 控制台的焦点态是顶部一条强调线 */
.rd-log:focus { outline: none; }
.rd-log:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: -2px; }
/* 每行是「行号列 + 正文」两段,长行折成多行时行号只标在第一折 */
.rd-log-line { display: flex; align-items: flex-start; padding: 0 12px 0 0; }
.rd-log-tail { color: var(--rd-text-2); padding-inline-end: 12px; white-space: pre-wrap; overflow-wrap: anywhere; }
.rd-log-tail :is([data-item="failure"], [data-item="log-write-failed"], [data-item="rejected"]) { color: color-mix(in srgb, var(--rd-err) 75%, var(--rd-text)); }
.rd-log-line:hover { background: var(--dsw-alias-interactive-bg-hover); }
.rd-log-text {
  flex: 1 1 auto;
  min-width: 0;
  padding-right: 4px;
  /* 默认自动换行:长行折成多行,行号只标在第一折 */
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-all;
}
/* 关闭自动换行:正文按原样横向延伸,由日志区横向滚动 */
.rd-log--nowrap .rd-log-line { width: max-content; min-width: 100%; }
.rd-log--nowrap .rd-log-text { white-space: pre; overflow-wrap: normal; word-break: normal; }
/* 异常/错误输出按 IDEA 控制台的错误色 */
.rd-log-text--error { color: var(--dsw-alias-state-error-primary); }
/* 日志视图:「查找条 + 控制台」同处一个框内,对齐 IDEA 控制台内嵌查找条 */
.rd-logview { position: relative; display: flex; flex-direction: column; gap: 0; min-height: 0; flex: 1 1 auto; }
.rd-logbox { display: flex; flex-direction: column; min-height: 0; flex: 1 1 auto; background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); overflow: hidden; }
.rd-log-pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
  padding: 0 8px 8px;
  flex-basis: 0;
  flex-shrink: 1;
}
/* 瞬时提示:悬浮不占位、不拦截点击,5 秒自消 */
.rd-toast {
  position: absolute;
  top: 62px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 3;
  pointer-events: none;
  padding: 4px 12px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l2);
  box-shadow: var(--dsw-shadow-lv3);
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-primary);
  white-space: nowrap;
}
/* 已到开头:日志流顶部的小字标记,不可点 */
.rd-log-start { color: var(--dsw-alias-label-tertiary); font-size: 11px; font-style: italic; padding: 2px 12px 4px 52px; user-select: none; }
/* 缺口分隔条:在行流里的分隔条,上方是已显示的旧行,下方是重拉读到的行 */
.rd-log-gap {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 2px 12px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  white-space: nowrap;
  user-select: none;
}
.rd-log-gap::before,
.rd-log-gap::after {
  content: '';
  flex: 1 1 auto;
  border-top: 1px dashed var(--dsw-alias-border-l3);
}
/* 新输出提示固定于日志视图右下角。 */
.rd-log-new {
  position: absolute;
  right: 14px;
  bottom: 12px;
  z-index: 2;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 12px;
  border: none;
  background: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-bg-base);
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  cursor: pointer;
  box-shadow: var(--dsw-shadow-lv3);
}
.rd-log-new:hover { background: var(--dsw-alias-button-primary-hover); }
.rd-log-new:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 1px; }
.rd-log-error {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  overflow-wrap: anywhere;
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 1.5;
  padding: 6px 10px;
  border-left: 2px solid var(--dsw-alias-state-error-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent);
}
.rd-log .rd-log-error,
.rd-logbox .rd-log-error { margin: 6px 8px 0; }
.rd-log-error > button { margin-inline-start: auto; }
/* 行号列始终显示,窄到放不下时自身横向滚动;行内容靠折行 */
.rd-log-no {
  flex: 0 0 auto;
  min-width: 4em;
  max-width: 6em;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
  white-space: nowrap;
  padding: 0 10px 0 12px;
  text-align: right;
  color: var(--dsw-alias-label-tertiary);
  user-select: none;
  border-right: 1px solid var(--dsw-alias-border-l2);
  margin-right: 10px;
  font-variant-numeric: tabular-nums;
}
.rd-log-no::-webkit-scrollbar { display: none; }
/* 空态:在暗色控制台框内左对齐小字;未选中/无记录等框外空态仍沿用面板空态色 */
.rd-logbox .rd-empty { padding: 20px 16px; text-align: left; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
.rd-logbox .rd-empty .rd-muted { color: var(--dsw-alias-label-tertiary); font-size: 12px; margin-top: 2px; }
.rd-log-pane > .rd-empty { padding: 20px 12px; text-align: center; color: var(--dsw-alias-label-tertiary); font-size: 12px; }
/* 深搜列表里的行号:在浅底模态框里,分隔线与文字用 rd token */
.rd-deep .rd-log-no {
  min-width: 3em;
  color: var(--dsw-alias-label-tertiary);
  border-right: none;
  margin-right: 0;
  overflow-x: visible;
  font-variant-numeric: tabular-nums;
}
/* 查找条内嵌时日志控制台的上角收平,两段拼成同一个框 */
.rd-logbox .rd-find + .rd-log { border-top-left-radius: 0; border-top-right-radius: 0; }
`

    // 样式注入必须自带 data-plugin:宿主 claimStyles 按此归属,缺标记会被别的插件误收
    const ensureStyle = (doc) => {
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

    // ---------- 面板标识 ----------

    // 深搜接口的请求头:它决定「同一个面板最多四个快照」归到哪个桶里,缺它所有面板共用一个桶
    const PANEL_HEADER = 'x-dsh-panel-id'

    // 面板标识:每个面板一个,当前页面会话内稳定,随页面刷新变化。
    // 它同时是 SSE 订阅的 clientId 与一次性的计划用值,不跨页面复用
    function panelIdOf(randomId) {
      const hex = String(randomId()).replace(/[^0-9a-z]/gi, '')
      return `${PANEL_ID}-${hex.slice(0, 16)}`
    }

    // 整页生命周期内唯一:插件重载、面板重新展开都还是它,页面刷新换新的
    const PANEL_ID_VALUE = panelIdOf(
      () => globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}${Math.random().toString(36)}`,
    )

    // 一次读取带出去的身份:宿主当前会话 + **这一次要读的那个**工作区 ID。
    // 工作区 ID 必须由调用方显式给:面板同时可能有「目标 B」与「已加载 A」两个身份,
    // 拿一个全局变量做「当前工作区」会让旧列表上的动作打到 B 上
    const WORKSPACE_HEADER = 'x-dsh-workspace-id'

    // workspaceId:这一次请求属于哪个工作区;null 表示身份未知(读取失败时不猜)
    // 代次查询格:只有拿到整数代次才拼,缺代次时宁可不拼也不拼出 undefined
    const seqQuery = (runSeq) => (Number.isInteger(runSeq) && runSeq > 0 ? `&runSeq=${runSeq}` : '')

    const requestHeaders = (init, workspaceId = null) => {
      const headers = { 'content-type': 'application/json', ...(init?.headers ?? {}) }
      // 带上宿主当前会话:服务端靠它解析工作区。面板标识跟随每个请求
      if (currentSessionId !== null) headers[SESSION_HEADER] = currentSessionId
      if (typeof workspaceId === 'string' && workspaceId !== '') headers[WORKSPACE_HEADER] = workspaceId
      headers[PANEL_HEADER] = PANEL_ID_VALUE
      return headers
    }

    const fetchJson = async (path, init, workspaceId = null) => {
      const response = await fetch(`${API_PREFIX}${path}`, { ...init, headers: requestHeaders(init, workspaceId) })
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status}`)
        error.status = response.status
        throw error
      }
      return response.json()
    }

    // 扫描响应可能是 NDJSON 进度流;旧服务仍回普通 JSON,按 content-type 兼容两条路径
    const fetchScanJson = async (path, init, workspaceId = null, onProgress = null) => {
      const headers = requestHeaders(init, workspaceId)
      headers.accept = 'application/x-ndjson'
      const response = await fetch(`${API_PREFIX}${path}`, { ...init, headers })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const contentType = typeof response.headers?.get === 'function'
        ? response.headers.get('content-type') ?? ''
        : ''
      if (!contentType.toLowerCase().includes('application/x-ndjson')) return response.json()
      if (response.body === null || typeof response.body?.getReader !== 'function') {
        throw new Error('流式识别响应不可读取')
      }
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let finalResult
      let hasResult = false
      let done = false
      const consumeLine = (line) => {
        const text = line.trim()
        if (text === '') return
        const frame = JSON.parse(text)
        if (frame?.kind === 'progress') {
          onProgress?.(frame.progress ?? null)
          return
        }
        if (frame?.kind === 'result') {
          finalResult = frame.result
          hasResult = true
        }
      }
      try {
        while (!hasResult) {
          const step = await reader.read()
          done = step.done
          if (done) break
          buffer += decoder.decode(step.value, { stream: true })
          let newline = buffer.indexOf('\n')
          while (newline >= 0) {
            const line = buffer.slice(0, newline)
            buffer = buffer.slice(newline + 1)
            consumeLine(line)
            if (hasResult) break
            newline = buffer.indexOf('\n')
          }
        }
        if (!hasResult) {
          buffer += decoder.decode()
          if (buffer.trim() !== '') consumeLine(buffer)
        }
        if (!hasResult) throw new Error('流式识别响应缺少结果帧')
        if (!done) await reader.cancel().catch(() => {})
        return finalResult
      } catch (error) {
        await reader.cancel().catch(() => {})
        throw error
      } finally {
        reader.releaseLock()
      }
    }

    // 帧通道地址。
    //   runId 为空:面板展开时订阅全局状态与终结帧，日志正文和计数通知不进这条连接
    //   runId 非空:选中记录的日志订阅,带订阅位置(代次与已显示内容末尾字节)与面板标识
    // EventSource 重连时按地址重发,所以每次断开后重建它,位置才是这一刻的
    function frameStreamUrl({ runId = null, runSeq = null, atByte = null, workspaceId = null }) {
      const params = new URLSearchParams({ clientId: PANEL_ID_VALUE })
      if (typeof runId === 'string' && runId !== '') params.set('runId', runId)
      if (workspaceId !== null) params.set('workspaceId', workspaceId)
      if (typeof runSeq === 'number') params.set('seq', String(runSeq))
      if (typeof atByte === 'number') params.set('at', String(atByte))
      return `${API_PREFIX}/events?${params.toString()}`
    }

    // 全局订阅只收这两种:输出帧即使被别的宿主版本推过来也不进列表
    const GLOBAL_FRAME_KINDS = ['state', 'end']
    function acceptsOnGlobal(frame) {
      return frame !== null && typeof frame === 'object' && GLOBAL_FRAME_KINDS.includes(frame.kind)
    }

    // 结束提示的一次推进(状态帧/终结帧):
    //   before  处理前的运行记录;next  applyRunFrame 之后的运行记录
    //   configOf configId → 配置 | null;anomaly 已加载工作区此刻的异常态
    // 返回 { notices, shown } | null(没变化);shown 是「已经提示过的 runId」集合
    function endNoticeStep({ frame, before, next, configOf, showHidden, anomaly, loadedPath, notices, shown }) {
      const runId = frame?.runId
      if (typeof runId !== 'string' || runId === '') return null
      const prior = before.find((row) => row.runId === runId) ?? null
      const after = next.find((row) => row.runId === runId) ?? null
      // 记录被清理或删除:提示一并丢掉,已提示记录也清掉
      if (after === null) {
        if (prior === null && (notices ?? []).some((item) => item.runId === runId) === false && shown.has(runId) === false) return null
        const nextShown = new Set(shown)
        nextShown.delete(runId)
        return { notices: dropEndNotice(notices, runId), shown: nextShown }
      }
      // 离开已确认终态(被再次运行、重试清理、放弃确认):同一轮的提示作废,再落终态照给
      if (CONFIRMED_TERMINAL.has(after.state) === false) {
        if (prior !== null && CONFIRMED_TERMINAL.has(prior.state) === true) {
          const nextShown = new Set(shown)
          nextShown.delete(runId)
          return { notices: dropEndNotice(notices, runId), shown: nextShown }
        }
        return null
      }
      // 落进已确认终态:之前那一刻可见、之后不可见才给;同一 runId 一轮只提示一次
      if (shown.has(runId) === true) return null
      const notice = endNoticeOf({
        before: prior,
        after,
        config: configOf(after.configId) ?? null,
        showHidden,
        anomaly,
        loadedPath,
      })
      if (notice === null) return null
      const nextShown = new Set(shown)
      nextShown.add(runId)
      return { notices: recordEndNotice(notices, notice), shown: nextShown }
    }

    // 面板状态流优先用原生重连，永久关闭时与选中日志流共用恢复逻辑。日志续传需重算游标。
    function openFrameStream(urlOf, handlers, selected = false) {
      const Factory = globalThis.EventSource
      if (typeof Factory !== 'function') return () => {}
      let active, timer, disposed = false
      let delay = FRAME_RETRY_MIN_MS
      const reconnect = () => {
        active?.close()
        active = null
        timer = setTimeout(() => connect(true), delay)
        delay = Math.min(FRAME_RETRY_MAX_MS, delay * 2)
      }
      const connect = reconnecting => {
        if (disposed) return
        const url = urlOf()
        if (!url) return
        let source
        try { source = new Factory(url) } catch {
          handlers.error()
          if (!disposed) reconnect()
          return
        }
        active = source
        source.addEventListener('message', event => {
          if (active !== source) return
          let frame
          try { frame = JSON.parse(String(event.data)) } catch { return }
          if (!selected || frame?.kind === 'output') delay = FRAME_RETRY_MIN_MS
          handlers.frame(frame)
        })
        source.addEventListener('error', () => {
          if (active !== source) return
          handlers.error()
          if (!disposed && (selected || source.readyState === 2)) reconnect()
        })
        source.addEventListener('open', () => {
          if (active === source) handlers.open(reconnecting)
        })
      }
      connect(false)
      return () => {
        disposed = true
        clearTimeout(timer)
        active?.close()
        active = null
      }
    }

    // ---------- 日志行与缺口分隔条 ----------

    // 帧文本从 startByte 处按行并入区间:首段接在最后一行末尾,后续每段各成一行(行号顺延),
    // 每行的行首字节由位置推出。区间为空时第一行从 startByte 起
    const utf8BytesOf = (text) => new TextEncoder().encode(String(text ?? '')).length

    // 读取协议不把 LF 放进正文。按源字节边界判定末行是否写完，保留 CRLF 的真实宽度。
    function rowsOfPage(page) {
      const source = page?.lines ?? []
      const cuts = Array.isArray(page?.truncated) ? page.truncated : []
      return source.map((line, index) => {
        const byteEnd = source[index + 1]?.byteStart ?? page.nextByte
        const truncated = cuts.find(cut => cut?.byteOffset === line.byteStart)
        return {
          line: line.line,
          // 切口的 CR 仍是行内正文，不能当作 CRLF 去掉。
          text: truncated ? line.text : stripTrailingCr(line.text),
          ...(truncated && { truncated }),
          byteStart: line.byteStart,
          byteEnd,
          ended: line.ended ?? (index + 1 < source.length || String(line.text).endsWith('\n') || byteEnd > line.byteStart + utf8BytesOf(line.text)),
          stream: line.stream === 'stderr' ? 'stderr' : (line.stream === 'stdout' ? 'stdout' : null),
        }
      })
    }

    // 超预算的同一行会分多页返回。只拼接字节连续的未完行，保留末段的结束位置和截短状态；重读整行仍以新页为准。
    function joinByLine(previous, next) {
      const byLine = new Map()
      const add = row => {
        const prefix = byLine.get(row.line)
        const contiguous = prefix?.ended === false && typeof prefix.byteEnd === 'number' && prefix.byteEnd === row.byteStart
        byLine.set(row.line, contiguous ? { ...row, byteStart: prefix.byteStart, text: prefix.text + row.text } : row)
      }
      previous?.forEach(add)
      next?.forEach(add)
      return [...byLine.values()].sort((left, right) => left.line - right.line)
    }

    // 只留行号在 (lower, upper) 之间的行:与已显示内容重叠的、与重拉结果重叠的一律不要
    const betweenLines = (rows, lower, upper) =>
      (rows ?? []).filter((row) => row.line > lower && (upper === null || row.line < upper))

    // ---------- 断线恢复 ----------

    // 补读进度:整个断线恢复流程只有这一个状态,回到「空闲」就是恢复结束
    const RECOVER = { idle: '空闲', retry: '重拉中', catchup: '补读中' }
    // 重拉读出这几种就是记录在断线期间没了:不补读,按选择消失表处理
    const RECOVER_GONE = ['log/deleted', 'run/not-found']

    const recoveryState = (progress = RECOVER.idle) => ({
      progress,
      anchor: null,
      // 补读终点:重拉结果第一行的行号;重拉结果为空时是「读到末尾」
      untilLine: null,
      // 暂存区:恢复期间到达的输出帧,由「当前输出帧」判断入口不需要它
      staged: [],
      failures: 0,
    })

    // 锚点:已加载区间最后一行。区间为空时没有锚点(记 null)
    function anchorOf(lines, runSeq) {
      const last = (lines ?? [])[(lines ?? []).length - 1]
      if (last === undefined) return null
      return {
        runSeq,
        line: last.line,
        lineStart: last.byteStart,
        endByte: tailPositionOf(lines),
      }
    }

    // 第 1 步:记下锚点(浅拷贝,之后区间怎么变都不影响它),进度置「重拉中」
    function recoveryOnDisconnect(state, lines, runSeq) {
      return { ...state, progress: RECOVER.retry, anchor: anchorOf(lines, runSeq) }
    }

    // 重拉结果与锚点比对:判断断线期间发生了什么,决定下一步
    function retryOutcomeOf({ page, anchor, confirmedBytes = anchor?.endByte }) {
      if (page?.ok === false) {
        if (RECOVER_GONE.includes(page.code)) return { step: 'gone', code: page.code }
        return { step: 'failed', code: page.code ?? 'log/unreadable' }
      }
      const pageSeq = page?.runSeq
      if (anchor === null) return { step: 'same-generation', truncated: false }
      // 只按代次判清空:行号不连续本身不说明清空
      if (anchor.runSeq !== pageSeq) return { step: 'switched', runSeq: pageSeq }
      // 文件被外部截短或重写:锚点行没了,按重新打开日志的语义整个换掉
      const rows = page?.lines ?? []
      if (typeof page?.totalBytes === 'number' && page.totalBytes < confirmedBytes) {
        return { step: 'truncated', runSeq: pageSeq }
      }
      const anchorRow = rows.find((row) => row.line === anchor.line) ?? null
      if (anchorRow !== null && anchorRow.byteStart !== anchor.lineStart) return { step: 'truncated', runSeq: pageSeq }
      const firstRow = rows[0] ?? null
      if (firstRow === null) return { step: 'same-generation', truncated: false }
      // 即使行号相邻，断线前的半行也可能多出一截，不能把缺失的字节当作已读。
      if (firstRow.line > anchor.line + 1 || firstRow.byteStart > anchor.endByte) return { step: 'catchup', untilLine: firstRow.line }
      return { step: 'same-generation', truncated: false }
    }

    // 补读的一页是否已经与重拉结果接上:行号不小于重拉结果第一行就算接上
    function catchupReachesPage(rows, untilLine) {
      if (untilLine === null) return true
      return (rows ?? []).some((row) => row.line >= untilLine)
    }

    // 补读遇到缺口:只看窗口起点是否越过锚点行末尾。请求区间有一部分早于窗口起点不算
    function catchupHoleOf(page, anchorByte) {
      const windowStart = page?.windowStart
      if (typeof windowStart?.byte === 'number' && windowStart.byte > anchorByte) return true
      if (windowStart === undefined && page?.lossy === true) return true
      return false
    }

    // 补读里只保留锚点行之后、重拉结果第一行之前的行。首页若是锚点行的续接片段就接回那一行末尾
    // 补读里只保留锚点行之后、重拉结果第一行之前的行。
    // 首页若从锚点行内部起,它的首行就是锚点行的续接片段,接回那一行末尾而不另起一行
    function pickCatchupRows({ rows, anchor, untilLine, pageFirstByte }) {
      const kept = []
      let continuation = null
      for (let index = 0; index < (rows ?? []).length; index += 1) {
        const row = rows[index]
        if (index === 0 && row.line === anchor.line && row.byteStart === pageFirstByte) {
          continuation = row
          continue
        }
        if (row.line > anchor.line && (untilLine === null || row.line < untilLine)) kept.push(row)
      }
      return { rows: kept, continuation }
    }

    // 补读是否结束:接上、遇到缺口、满页数上界,三种以外都继续
    function catchupEndOf({ reached, hole, pages }) {
      if (hole) return { done: true, reason: 'hole' }
      if (reached) return { done: true, reason: 'joined' }
      if (pages >= LOG_RECOVER_MAX_PAGES) return { done: true, reason: 'cap' }
      return { done: false, reason: null }
    }

    // 这一帧该不该在进度空闲时立刻发起恢复:空区间上代次刚换、打开日志在途时属于正常情况
    function recoverTriggerOf({ cursor, startByte, opening, progress, flow, failures }) {
      if (startByte <= cursor) return 'none'
      if (opening) return 'none'
      if (progress !== RECOVER.idle || flow) return 'none'
      // 连续失败已达上限:帧直接丢弃,不入暂存区、不给缺口提示,等用户重新打开日志
      if (failures >= LOG_RECOVER_MAX_FAILURES) return 'none'
      return 'start'
    }

    // 这次恢复算不算失败:只有重拉失败与补读失败两种,超时同。空页不是失败
    const recoveryCounts = (outcome) => outcome?.step === 'failed' || outcome?.step === 'catchup-failed'

    // 连续失败只由帧触发的恢复累加;连接事件触发的那一次不受上限约束,也不计入
    function recoveryAfterFailure(state, triggeredBy = 'frame') {
      const failures = state?.failures ?? 0
      return { ...recoveryState(), failures: triggeredBy === 'connection' ? failures : failures + 1 }
    }

    // 暂存与放出:恢复期间属于当前记录、当前代次的输出帧直接暂存
    // 放到屏上时先比记录与代次,再比游标
    function stageFrame(state, frame, { runId, runSeq }) {
      if (frame?.runId !== runId) return state
      if (typeof runSeq === 'number' && frame.runSeq !== runSeq) return state
      if (frame?.kind !== 'output') return state
      return { ...state, staged: [...state.staged, frame] }
    }

    function releaseStaged(state, { runId, runSeq, cursor }) {
      const kept = []
      let position = cursor
      for (const frame of state?.staged ?? []) {
        if (frame.runId !== runId) continue
        if (typeof runSeq === 'number' && frame.runSeq !== runSeq) continue
        // 放出过程本身不触发新的恢复:起点越过游标的帧一律丢弃
        if (typeof frame.startByte === 'number' && frame.startByte > position) continue
        kept.push(frame)
        if (typeof frame.endByte === 'number' && frame.endByte > position) position = frame.endByte
      }
      return { frames: kept, cursor: position }
    }

    // ---------- 缺口分隔条 ----------

    // 一条分隔条固定两个文案:上面是被淘汰的内容,下面是还缺着的一段
    const GAP_LEFT = '上面的内容已不在保留窗口里'
    const GAP_RIGHT = '其后还有一段未显示'

    // 缺口提示一共四种来源:向上翻页缺口、补读缺口、补读满页数上界、写失败空洞。
    // 前三种是区间首尾的分隔条,写失败空洞按行号定位:afterLine 之后、beforeLine 之前。
    // tailLine 是区间最后一行,末尾分隔条排在它之后
    function gapBar(address, kind, tailLine = null) {
      if (kind === 'up') return { key: 'up', kind, where: 'head', afterLine: null, beforeLine: null, text: GAP_LEFT }
      if (kind === 'catchup') return { key: 'catchup', kind, where: 'between', afterLine: address.afterLine, beforeLine: address.beforeLine, text: GAP_LEFT }
      if (kind === 'cap') return { key: 'cap', kind, where: 'tail', afterLine: tailLine, beforeLine: null, text: GAP_RIGHT }
      const key = `hole:${address.startByte}:${address.endByte}`
      return { key, kind: 'hole', where: 'between', afterLine: address.afterLine, beforeLine: address.beforeLine, text: GAP_LEFT }
    }

    function upsertGap(bars, bar) {
      return [...(bars ?? []).filter((item) => item.key !== bar.key), bar]
    }

    // 同一位置的两条分隔条合并成一条,文案取后到的这一条(满页数上界之后到达的写失败空洞)
    function mergeGapBars(previous, next) {
      if (isRelative(previous, next)) return { ...next, key: previous.key }
      return next
    }

    // 两条分隔条在同一位置:前后都没有行,或都落在同一对相邻行之间
    const isRelative = (left, right) => left.afterLine === right.afterLine && left.beforeLine === right.beforeLine

    // 区间顶端的分隔条:向上翻页那一页 lossy 且 atEnd,或者一页都没给到
    function headGapOf(bars) {
      return (bars ?? []).find((bar) => bar.where === 'head') ?? null
    }

    // 区间末尾的分隔条:满页数上界;与它相邻的写失败空洞合成它
    function tailGapOf(bars) {
      return (bars ?? []).find((bar) => bar.where === 'tail') ?? null
    }

    // 空洞按行号定位:插在 holeStartByte 所在行之后、holeEndByte 所在行之前。
    // 两端都不在已加载区间里时分隔条不显示,向上翻页重新覆盖它时再出现
    function holeBarsOf(holes, lines) {
      const rows = lines ?? []
      const bars = []
      for (const hole of holes ?? []) {
        let afterLine = null
        let beforeLine = null
        for (const row of rows) {
          const end = row.byteEnd ?? (row.byteStart + utf8BytesOf(row.text) + (row.ended === false ? 0 : 1))
          if (row.byteStart < hole.startByte && hole.startByte <= end) afterLine = row.line
          if (beforeLine === null && row.byteStart >= hole.endByte) beforeLine = row.line
        }
        if (afterLine === null) continue
        const bar = gapBar({ ...hole, afterLine, beforeLine }, 'hole')
        if (hole.droppedBytesNow > 0) bar.text = `${hole.droppedBytesNow} 字节的输出因写入失败被丢弃`
        bars.push(bar)
      }
      return bars
    }

    // 缺口分隔条与它所在的行:同一条分隔条只出现一次,相邻时取后者的文案
    // 缺口分隔条:区间首尾各一条,按行号定位的空洞插在它前后两行之间。
    // 同一位置(同一对相邻行)只留一条,后到的空洞覆盖先到的末尾分隔条并取它的文案
    function gapBarsOf({ lines, upGap, catchupGap, capGap, holes }) {
      let bars = []
      const tailLine = (lines ?? []).length === 0 ? null : lines[lines.length - 1].line
      if (upGap === true) bars = upsertGap(bars, gapBar({}, 'up'))
      if (catchupGap != null) bars = upsertGap(bars, gapBar(catchupGap, 'catchup'))
      if (capGap === true) bars = upsertGap(bars, gapBar({}, 'cap', tailLine))
      for (const bar of holeBarsOf(holes, lines)) {
        const previous = bars.find((item) => isRelative(item, bar))
        if (previous === undefined) {
          bars = upsertGap(bars, bar)
          continue
        }
        // 相邻时合并成一条、文案取后到的;取代的是那一条,不能两条都留
        bars = [...bars.filter((item) => item.key !== previous.key), mergeGapBars(previous, bar)]
      }
      return bars
    }

    // 一行之前要画的分隔条:区间首部的向下画在第一条之前,按行号定位的画在它前面那一行之后
    function gapBarsBeforeLine(bars, row, index) {
      const drawn = []
      if (index === 0) drawn.push(...(bars ?? []).filter((bar) => bar.where === 'head'))
      return [...drawn, ...(bars ?? []).filter((bar) => bar.where === 'between' && bar.beforeLine === row.line)]
    }

    // 区间末尾要画的分隔条:满页数上界,以及 beforeLine 为空(其后还没有行)的按行号定位的那些
    function gapBarsAtTail(bars) {
      return (bars ?? []).filter((bar) => bar.where === 'tail' || (bar.where === 'between' && bar.beforeLine === null))
    }

    // ---------- 宿主当前会话 ----------    // 服务端按 x-dsh-session-id 解析工作区;不带这个头就只能回落到装配期目录,
    // 「跟随宿主当前会话」这整个语义就断了。
    const SESSION_HEADER = 'x-dsh-session-id'
    let currentSessionId = null

    // 官方 mainSessionId 同构:mainView 引用大于零的会话即浏览器当前会话
    function mainSessionIdOf(sessionsState) {
      const byId = sessionsState?.byId ?? {}
      for (const row of Object.values(byId)) {
        if (row?.retainedBy !== undefined && (row.retainedBy.mainView ?? 0) > 0) return row.id
      }
      return null
    }

    // ---------- 帧模型 ----------

    // 三种帧都带 runId 与 runSeq。返回值 null 表示不是帧。
    // 帧的到达路径只有订阅(见 client/bus.js):全局那条只收状态帧与终结帧,选中日志那条带 runId
    function frameSourceOf(frame) {
      if (frame === null || typeof frame !== 'object') return null
      if (typeof frame.runId !== 'string' || frame.runId === '') return null
      if (Number.isInteger(frame.runSeq) === false || frame.runSeq < 1) return null
      if (frame.kind === 'state') return 'state'
      if (frame.kind === 'output') return 'output'
      if (frame.kind === 'end') return 'end'
      return null
    }

    // 第一层:先比代次。帧的代次大于当前显示代次就换代,这一帧不再往下走;小于的丢弃
    function seqOrderOf(frameSeq, currentSeq) {
      if (typeof frameSeq !== 'number') return 'ignore'
      if (currentSeq === null || currentSeq === undefined) return 'ignore'
      if (frameSeq > currentSeq) return 'switch'
      if (frameSeq < currentSeq) return 'stale'
      return 'same'
    }

    // 空洞登记:droppedBytesNow 为 0 不登记,右端点相同的合并,最多留最近 10 条
    function registerHole(holes, frame) {
      // 规则:droppedBytesNow 为 0 不登记(单测已锁);漏登时按游标分支补读,不在此处静默放行
      if (frame?.droppedBytesNow === 0) return [...(holes ?? [])]
      if (typeof frame?.holeEndByte !== 'number') return [...(holes ?? [])]
      const kept = (holes ?? []).filter((hole) => hole.endByte !== frame.holeEndByte)
      kept.push({ startByte: frame.holeStartByte, endByte: frame.holeEndByte, droppedBytesNow: frame.droppedBytesNow })
      return kept.slice(-10)
    }
    // 命中登记的帧整帧追加并把游标跳到它的起点;命中一次就消耗掉那条登记
    function matchHole(holes, startByte) {
      const index = (holes ?? []).findIndex((hole) => hole.endByte === startByte)
      if (index < 0) return { hit: false, holes: [...(holes ?? [])] }
      return { hit: true, holes: holes.filter((_, at) => at !== index) }
    }

    // 输出帧与已显示内容重叠时掐掉重叠段:切点落在多字节字符中间就退到该字符起点
    function codeUnitSafeCut(text, cutBytes) {
      const value = String(text ?? '')
      if (!(cutBytes > 0)) return value
      const bytes = new TextEncoder().encode(value)
      if (cutBytes >= bytes.length) return ''
      while (cutBytes > 0 && (bytes[cutBytes] & 0xc0) === 0x80) cutBytes--
      return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes.subarray(cutBytes))
    }

    // 已显示内容的末尾字节位置:末行还没写完时是正文末尾,写完时是换行之后
    function tailPositionOf(lines) {
      const rows = lines ?? []
      const last = rows[rows.length - 1]
      if (last === undefined) return 0
      if (typeof last.byteEnd === 'number') return last.byteEnd
      const end = last.byteStart + utf8BytesOf(last.text)
      return last.ended === false ? end : end + 1
    }

    // 只在坏字节帧上逐码点计算：按源字节去重，并把每一行的实际终点交给追加逻辑。
    function cutInvalidFrame(frame, cut) {
      const literals = new Set(frame.literalReplacements)
      const ends = []
      let offset = 0, index = 0, start = 0
      for (const char of frame.text) {
        const cp = char.codePointAt(0)
        offset += char === '\ufffd' && !literals.has(index) ? 1 : cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4
        index += char.length
        if (offset <= cut) start = index
        else if (char === '\n') ends.push(frame.startByte + offset)
      }
      ends.push(frame.endByte)
      return { text: frame.text.slice(start), ends }
    }

    // 帧边界不等于行边界。连续帧续写半行，换行或空洞后才另起一行。
    function appendLogText(lines, text, startByte = null, ends = null) {
      const merged = [...(lines ?? [])]
      const parts = String(text ?? '').split('\n')
      const previousEnd = tailPositionOf(merged)
      let position = startByte ?? previousEnd
      let line = merged.at(-1)?.line ?? 0
      for (let index = 0; index < parts.length; index += 1) {
        const part = parts[index]
        const ended = index < parts.length - 1
        if (!ended && !part) break
        const tail = index === 0 && position === previousEnd && merged.at(-1)?.ended === false
          ? merged.pop() : { line: ++line, text: '', byteStart: position }
        position = ends?.[index] ?? position + utf8BytesOf(part) + Number(ended)
        const value = tail.text + part
        // 空行也占用行号和源字节；只在展示层过滤，不能丢弃下一帧与断线恢复的锚点。
        merged.push({ ...tail, text: ended ? stripTrailingCr(value) : value, byteEnd: position, ended })
      }
      return merged.length > LOG_MAX_LINES ? merged.slice(-LOG_MAX_LINES) : merged
    }

    // ---------- 组件 ----------

    // 一行去掉结尾的全部 \r。文本带着行尾换行符,先去掉换行,再去掉换行之前的 \r:
    // 行中间的 \r 不是行尾,要保留。
    const stripTrailingCr = (text) => {
      if (typeof text !== 'string') return ''
      const withoutNewline = text.replace(/\n$/, '')
      return withoutNewline.replace(/\r+$/, '')
    }

    // 合并新到达的行:同一起始字节只留一条,超出上限丢最早的
    function mergeLogLines(previous, fresh, limit = LOG_MAX_LINES) {
      const seen = new Set(previous.map((line) => line.byteStart))
      const merged = [...previous]
      for (const line of fresh) {
        if (seen.has(line.byteStart)) continue
        seen.add(line.byteStart)
        merged.push(line)
      }
      return merged.length > limit ? merged.slice(-limit) : merged
    }

    // 向上加载阶梯:一次连续阅读内 200、400、800、1600、3200 递进,到顶后停在 3200
    function nextStep(step) {
      const index = LOG_STEPS.indexOf(step)
      if (index < 0) return LOG_STEPS[0]
      return LOG_STEPS[Math.min(index + 1, LOG_STEPS.length - 1)]
    }

    // ---------- 日志区:显示形态与判定 ----------

    // 五种互斥的显示形态,名字固定;「加载中」「0 行」「读取失败」是「日志内容」的附属形态,不算第五种
    const LOG_DISPLAY = {
      unselected: '未选中',
      noRecord: '配置尚无记录',
      noOutput: '尚无输出',
      cleared: '已清空',
      content: '日志内容',
    }
    // 日志动作与搜索条只在两种形态下可用
    const LOG_ACTION_DISPLAYS = new Set([LOG_DISPLAY.content, LOG_DISPLAY.cleared])
    // 已确认终态:徽章为「已停止」且不是未确认态,日志区据此决定「0 行」还是「尚无输出」
    const CONFIRMED_TERMINAL = new Set(['exited', 'stopped', 'failed-spawn', 'failed-beforeRun', 'failed-build', 'failed-exit'])
    // 记录已在离开已清空态之前落到已确认终态:之后再点「恢复显示」不按正文重置跟随
    const FOLLOW_ON_RESTORE_STATES = new Set(['cleared'])

    // 唯一一处按已清空态做分支的显隐判断:正文是否显示已加载区间
    const displaysContent = (state) => state?.clearedView !== true && state?.mode !== LOG_DISPLAY.cleared
    // 瞬时提示的可见时长
    const TRANSIENT_MS = 5 * 1000
    // 日志区纵向滚动条与文字行高的余量:贴底判据之外再留这么多像素仍算在底部
    const PX_PER_LINE = 18

    // 瞬时提示文案:全文只有这四条,同时最多一条,后到覆盖先到。标点一律全角
    const transientText = {
      cleared: () => '日志已清空',
      replaced: () => '日志文件已被外部替换',
      ended: () => '日志流已结束',
      residue: (id) => `目标内可能有残留进程，标识 ${id}`,
    }

    // 显示判定:按固定顺序命中即停。返回缺失的键只在测试里用来区分是哪一步命中的。
    function displayModeOf(state) {
      const loaded = state?.loaded ?? null
      if (state?.corrupted === true) return { mode: LOG_DISPLAY.content, missing: 'corrupted' }
      if (state?.selection == null) return { mode: LOG_DISPLAY.unselected, missing: 'selection' }
      if (state?.selectionKind === 'config') return { mode: LOG_DISPLAY.noRecord, missing: 'record' }
      if (state?.clearedView === true) return { mode: LOG_DISPLAY.cleared, missing: null }
      if (state?.cleared !== true) return { mode: LOG_DISPLAY.noOutput, missing: 'cleared' }
      if (state?.loading === true) return { mode: LOG_DISPLAY.content, missing: 'loading' }
      if (state?.readFailure != null) return { mode: LOG_DISPLAY.content, missing: 'readFailure' }
      if ((loaded?.lines ?? []).length === 0) {
        return { mode: LOG_DISPLAY.content, missing: CONFIRMED_TERMINAL.has(state?.state) ? 'zeroLines' : 'noOutput' }
      }
      return { mode: LOG_DISPLAY.content, missing: null }
    }

    function logActionsVisibleOf(displayMode) {
      return LOG_ACTION_DISPLAYS.has(displayMode)
    }

    // 「清空显示 / 恢复显示」菜单项的可用状态;已清空态是同一项的另一种文案
    function clearDisplayOf(displayMode, clearedView) {
      if (displayMode === LOG_DISPLAY.cleared) return { label: listText.menu.restoreDisplay, disabled: false }
      if (displayMode === LOG_DISPLAY.content && clearedView !== true) return { label: listText.menu.clearDisplay, disabled: false }
      return { label: listText.menu.clearDisplay, disabled: true }
    }

    // 已清空态转换:清空入口只在「日志内容」且未清空时打开;恢复与矩阵替换是它的出口。
    // 只有「恢复显示」把跟随置假(贴到新底部但不再自动跟);区间替换那一行按矩阵取值。
    function nextClearedView(clearedView, action) {
      const current = clearedView === true ? 'cleared' : 'shown'
      const next = {
        'shown:clear': 'cleared',
        'cleared:clear': 'cleared',
        'shown:restore': 'shown',
        'cleared:restore': 'shown',
        'shown:reset': 'shown',
        'cleared:reset': 'shown',
        'shown:keep': 'shown',
        'cleared:keep': 'cleared',
      }[`${current}:${action}`]
      return {
        clearedView: next === 'cleared',
        followable: FOLLOW_ON_RESTORE_STATES.has(next),
        recomputeHits: action === 'restore' || action === 'reset',
        restores: action === 'restore',
      }
    }

    // 进已清空态:停止跟随;命中清零而关键词与选项保留
    const enterCleared = (state) => ({ ...state, clearedView: true, follow: false, currentHit: 0 })

    // 出已清空态:内容立刻显示,跟随置假并贴到新底部(恢复显示)或随区间替换先自零点
    const leaveCleared = (state, action) => ({
      ...state,
      clearedView: false,
      follow: nextClearedView(true, action).followable ? state.follow : false,
      currentHit: 0,
      viewBottom: true,
    })

    // 瞬时提示浮层:同时最多一条,后到的替换先到的
    function pushTransient(previous, id, text) {
      return { id, text }
    }

    // ---------- 原始日志入口:两次点击与失败原因 ----------
    // 倒计时从首次点击那一刻算起,按单调时钟量;只有时钟给不出数时退回墙钟
    const OPEN_LOG_ARM_MS = 3 * 1000
    const OPEN_LOG_ICON = '▤'

    // 倒计时计时器用单调时钟(performance.now 就是单调时钟,与 lib/clock.mjs 同一口径)
    function openLogNow() {
      try {
        return performance.now()
      } catch {
        return Date.now()
      }
    }

    // 复位事件:失焦、移出面板、打开模态框只复位倒计时,不清失败原因
    const openLogResetCountdown = (pageSession) => {
      const state = pageSession.logOpen
      // 打开请求在途时不做复位:这次打开的成败按它落定
      if (state?.pending === true) return state
      return openLogReset(state)
    }

    const openLogInitial = () => ({ armedAt: null, failure: null, pending: false })

    // 入口状态属于哪一条选择:runId 或 idle:<configId>;键变了整份清掉
    function keepLogOpen(pageSession, key) {
      if (pageSession.logOpenKey === key) return
      pageSession.logOpenKey = key
      pageSession.logOpen = openLogInitial()
    }

    // 复位只复位倒计时,不清失败原因(失败原因只随它的清除时机走)
    const openLogReset = (state) => (state?.armedAt === null || state?.armedAt === undefined ? state : { ...state, armedAt: null })
    // 切换实例、重新加载工作区、收起再展开、记录被清理或删除、代次切换:连失败原因一起清
    const openLogClearFailure = (state) => (state?.failure === null || state?.failure === undefined ? state : { ...state, failure: null })

    // 再次点击打开日志在 3 秒内才算数:计时从首次点击开始
    const openLogClick = (state, now) => {
      const armedAt = state?.armedAt ?? null
      if (armedAt !== null && now - armedAt < OPEN_LOG_ARM_MS) {
        return { action: 'open', state: { armedAt: null, failure: state?.failure ?? null, pending: true } }
      }
      return { action: 'arm', state: { armedAt: now, failure: state?.failure ?? null, pending: false } }
    }

    // 超时复位:已过 3 秒才点,那一次点击只算新的一次「首次点击」
    const openLogExpired = (state, now) => state?.armedAt !== null && state?.armedAt !== undefined && now - state.armedAt >= OPEN_LOG_ARM_MS

    // 倒计时与按钮的显示形态:过期那一刻起就不再算 armed;打开请求在途时按钮不可点
    const openLogArmedOf = (state, now = null) => typeof state?.armedAt === 'number'
      && state?.pending !== true
      && (now === null || now - state.armedAt < OPEN_LOG_ARM_MS)

    // 打开请求落定:成功回图标,失败留原因;迟到的结果不属于当前记录就丢掉
    const openLogSettle = (state, outcome) => {
      if (outcome?.ok === true) return { armedAt: null, failure: null, pending: false }
      return { armedAt: state?.armedAt ?? null, failure: { reason: String(outcome?.reason ?? 'unknown') }, pending: false }
    }

    function logOpenButtonShape({ path, armed }) {
      const title = typeof path === 'string' && path !== '' ? `打开原始日志文件:${path}` : '打开原始日志文件'
      if (armed === true) return { text: '再次点击打开日志', title, aria: '再次点击打开日志' }
      return { text: OPEN_LOG_ICON, title, aria: '打开原始日志文件' }
    }
    // 页面在后台待过之后补显示的那一条:按真实到达时刻算已经不剩时长的提示不再补显示
    function pendingTransientOf(queue, now, shownAt) {
      if ((queue ?? []).length === 0) return null
      if (now - (shownAt ?? now) >= TRANSIENT_MS) return null
      return queue[queue.length - 1]
    }

    // 跟随与新输出只有三种情形:跟随为真贴底不提示;跟随为假且不在底部不滚动并提示
    // 跟随为假而恰在底部保持在底部不提示。已清空态不提示。
    function captureLogAnchor(box) {
      if (!box) return null
      if (box.scrollHeight - box.scrollTop - box.clientHeight <= PX_PER_LINE) return { bottom: true }
      const viewport = box.getBoundingClientRect()
      for (const row of box.querySelectorAll('[data-log-line]')) {
        const rect = row.getBoundingClientRect()
        if (rect.bottom <= viewport.top) continue
        if (rect.top >= viewport.bottom) break
        return { line: row.dataset.logLine, offset: rect.top - viewport.top }
      }
      return null
    }

    function restoreLogAnchor(box, anchor) {
      if (!box || !anchor) return
      if (anchor.bottom) {
        box.scrollTop = box.scrollHeight
        return
      }
      const row = box.querySelector(`[data-log-line="${anchor.line}"]`)
      if (row) box.scrollTop += row.getBoundingClientRect().top - box.getBoundingClientRect().top - anchor.offset
    }

    function followOutput(previous, viewport) {
      const follow = previous?.follow === true
      const shown = previous?.clearedView !== true
      const stuck = viewport?.atBottom !== false
      const paint = follow || (shown && !follow && stuck)
      const notice = shown && !follow && !stuck
      return { follow, paint, pinBottom: shown && paint, notice }
    }

    // 滚动只改跟随这一件事:浏览器标记为用户触发、容器有高度、且没在已清空态下才可能改
    function followOnScroll(previous, viewport, userTriggered) {
      if (previous?.clearedView === true) return previous?.follow === true
      if (!userTriggered) return previous?.follow === true
      if (Number(viewport?.height ?? 0) <= 0) return previous?.follow === true
      return viewport?.atBottom === true && viewport?.hasSelection !== true
    }

    // 尺寸变化那一刻:日志区重新有高度(或被压矮)而跟随为真时程序化贴底一次
    function followOnResize(previous) {
      if (previous?.clearedView === true) return false
      return previous?.follow === true && Number(previous?.height ?? 0) > 0
    }

    // 「已到开头」静态提示与缺口分隔条可同时出现,两者互不避让
    const startNoticeOf = (state) => state?.atStart === true

    // 加载标记:任何一个在途的读取请求都算,但补读与断线恢复的重拉不算
    function loadingOf(requests) {
      return (requests ?? []).some((request) => request?.kind === 'read' && request?.inFlight === true)
    }

    // 向上加载的结果只是一页:它不会「到开头」,「已到开头」只认上行页与打开日志两条来路
    function atStartOf(page) {
      return page?.atStart === true
    }

    function logReadError(page) {
      if (page.code !== 'log/unreadable') return page.code
      const reason = page.reason === 'file-missing' ? '找不到日志文件'
        : page.reason === 'permission-denied' ? '没有读取日志文件的权限' : '无法读取日志文件'
      return `${reason}（${page.code}）`
    }

    // 日志区。搜索与清空显示/恢复显示入口由日志页右键菜单和顶栏「更多」菜单提供
    // 正文按显示判定取值;瞬时提示、「已到开头」、「有新输出」各占一层。
    // 浅搜索条与深搜模态框:渲染与手势都在独立文件里,这里只负责挂载与状态持有
    const SearchBar = createSearchBar({ h, hooks: { useState, useRef, useEffect } })
    const DeepSearchModal = createDeepSearchModal({ h, hooks: { useState, useEffect, useRef } })
    // 编辑器视图必须在这里建一次:放进 Panel 里会在每次渲染生成新的组件类型,
    // React 把它当成另一个组件整棵重建,正在输入的字段每敲一个字符就丢焦点
    const EditorView = createEditorView(h, { useState, useEffect, useRef, toolIcon })

    const LogView = ({
      runId,
      workspaceId,
      generation = null,
      record,
      searchState,
      tail,
      corrupted,
      noRecord = false,
      onDeepOpen = null,
      deepOpenRef = null,
      wrap = true,
      onGeneration,
      actionsRef = null,
      onActionsChange = null,
      onOpenMenu = null,
    }) => {
      // 按行存:每行带它自己在文件里的绝对行号,行号不参与复制
      const [lines, setLines] = useState([])
      const [error, setError] = useState(null)
      const archived = record?.archived === true
      const [follow, setFollow] = useState(!archived)
      const terminalSeq = useRef(null)
      const stopped = () => typeof terminalSeq.current === 'number' && terminalSeq.current === seqRef.current
      // 已到开头:为真时不再发向上加载,顶部压一行不可点的灰字
      const [atStart, setAtStart] = useState(false)
      // 当前显示代次:与帧和响应里的 runSeq 比,不同就换代
      const [runSeq, setRunSeq] = useState(record?.runSeq ?? null)
      // 打开日志响应里的 cleared(未随记录摘要到达时的兜底,随 runId 重开而变化)
      const openedClearedRef = useRef(false)
      const openedStateRef = useRef(null)
      // 首次清空不换代；选中流可能先于全局摘要证实文件已就绪。
      const [streamReady, setStreamReady] = useState(false)
      const waitingForLog = record?.cleared === false && !streamReady && !openedClearedRef.current
      // 是否已有可显示的内容(用来区分「尚无输出」与「0 行」)
      const [loaded, setLoaded] = useState(false)
      const cursor = useRef(0)
      // HTTP 已读到的文件长度与提前到达的实时帧游标不能混用。
      const confirmedBytes = useRef(0)
      const logRevision = useRef(0)
      // 代次也放 ref:它只在比较时用,不进依赖,免得每来一代就重建定时器。
      // 向上翻页与断线补读必须带上这一代:后端对带游标的读取严格校验代次
      const seqRef = useRef(runSeq)
      // 同义的别名:读页 URL 用 runSeq 这个名字,和查询参数对齐
      const runSeqRef = seqRef
      const stepRef = useRef(LOG_STEPS[0])
      const upInFlight = useRef(false)
      const atStartRef = useRef(false)
      // 行列表的 ref:向上加载要读第一条的行号,但它不进依赖
      const linesRef = useRef([])
      // 写失败空洞登记:属于当前代,代次切换与区间替换时一并清空
      const [holes, setHoles] = useState([])
      const pendingHoles = useRef([])
      const resetHoles = useCallback(() => {
        pendingHoles.current = []
        setHoles([])
      }, [])
      // 断线恢复进度:补读中时屏上不压加载标记,它自己表达
      const recoveryRef = useRef(null)
      recoveryRef.current ??= recoveryState()
      // 缺口分隔条:区间首尾的由这两格表达,按行号定位的由空洞登记派生出
      const [headGap, setHeadGap] = useState(false)
      const [catchupGap, setCatchupGap] = useState(null)
      const [capGap, setCapGap] = useState(false)
      // 恢复流程在跑:帧到达时不能另起一次恢复,进度只有在「空闲」时才发起
      const flowRef = useRef(null)
      // 打开类读取在途落了帧:等它返回再决定那几帧算不算漏掉
      const pendingFrames = useRef([])
      // 打开与重连都读取日志末尾，旧打开请求不得覆盖后来的恢复结果。
      const openingRef = useRef(null)
      const goneRef = useRef(false)
      const aliveRef = useRef(true)
      // 浅搜索:关键词、三个选项与当前命中活在同一个状态对象里,跨「已清空」与内容变化保留,
      // 只有切换记录才整份重建
      const searchRef = useRef(searchState)
      const [searchSeq, setSearchSeq] = useState(0)
      // 定位视图与实时缓冲区分开，返回实时不重连、不丢掉期间收到的帧。
      const [location, setLocation] = useState(null)
      const revealHit = useRef(false)
      // 再次点击搜索时将焦点带回输入框并全选。
      const [searchFocusReq, setSearchFocusReq] = useState(0)
      const logboxRef = useRef(null)
      useEffect(() => {
        if (searchFocusReq === 0 || searchRef.current?.open !== true) return
        const input = logboxRef.current?.querySelector?.('.rd-find__input')
        if (input === null || input === undefined) return
        input.focus?.()
        input.select?.()
      }, [searchFocusReq])
      const showTransientRef = useRef(null)
      const scheduleRecoveryRef = useRef(() => {})
      const onGenerationRef = useRef(onGeneration)
      onGenerationRef.current = onGeneration

      // 区间被整体替换或清空时,挂在旧位置上的缺口分隔条与空洞登记一起作废
      const clearGaps = useCallback(() => {
        setHeadGap(false)
        setCatchupGap(null)
        setCapGap(false)
      }, [])

      // 进度不是「空闲」时就暂存,不立刻追加;放出由恢复流程负责
      const stageOrDeliver = useCallback(
        (frame) => {
          recoveryRef.current = stageFrame(recoveryRef.current, frame, { runId, runSeq: seqRef.current })
        },
        [runId],
      )
      // 全局流再次断开时，当前补读请求仍可迟到，但它不再拥有本轮恢复的提交权。
      // 暂存帧与锚点保留，选中流重建后从新的重拉开始。
      useEffect(() => {
        const cancel = () => { flowRef.current = null }
        pageSession.cancelSelectedRecovery = cancel
        return () => {
          if (pageSession.cancelSelectedRecovery === cancel) pageSession.cancelSelectedRecovery = null
        }
      }, [])

      // 终结只在收帧入口拦截。此前接纳的在途输出仍按同一游标去重，不能被较早的尾页截断。
      const takeOutput = useCallback((frame) => {
        const before = cursor.current
        if (typeof frame.endByte === 'number' && frame.endByte <= before) return
        // 帧与已显示内容重叠时只在游标处切一刀,切点按码点退
        const cut = Math.max(0, before - frame.startByte)
        const invalid = frame.text?.includes('\ufffd') && Number.isInteger(frame.endByte) && frame.endByte - frame.startByte !== utf8BytesOf(frame.text)
          ? cutInvalidFrame(frame, cut) : null
        const text = invalid?.text ?? codeUnitSafeCut(frame.text, cut)
        if (text === '') return
        const fromCursor = frame.startByte <= before
        cursor.current = typeof frame.endByte === 'number' ? frame.endByte : before + utf8BytesOf(text)
        setLines((previous) => appendLogText(previous, text, fromCursor ? before : frame.startByte, invalid?.ends))
      }, [])

      const cancelOpening = useCallback(() => {
        if (!openingRef.current) return
        openingRef.current.abort()
        openingRef.current = null
        setInFlight(count => count - 1)
      }, [])
      const reload = useCallback(async () => {
        // 选中的是没有记录的配置:日志区显示「配置尚无记录」,没有任何可读的内容
        if (noRecord === true) return
        // 全局对账没完成前不补读:重放一结束 effect 会重跑,那时再按锚点恢复
        if (!archived && pageSession.replayPending === true) return
        // 打开日志:不带游标,读末尾一百行。它是矩阵事件,阶梯与「已到开头」一起重置
        cancelOpening()
        const opening = new AbortController()
        openingRef.current = opening
        setInFlight((count) => count + 1)
        let result
        try {
          result = await fetchJson(`/runs/${encodeURIComponent(runId)}/log?limitLines=${LOG_TAIL_LINES}`, { signal: opening.signal }, workspaceId)
        } catch (error) {
          if (opening.signal.aborted) return
          result = { ok: false, code: String(error?.message ?? error) }
        } finally {
          if (openingRef.current === opening) {
            openingRef.current = null
            setInFlight(count => count - 1)
          }
        }
        if (opening.signal.aborted || !aliveRef.current || seqOrderOf(result.runSeq, seqRef.current) === 'stale') return
        const pending = pendingFrames.current
        pendingFrames.current = []
        const flushPending = () => {
          for (const frame of pending) if (frame.runSeq === seqRef.current) takeOutput(frame)
        }
        if (result.ok === false) {
          if (RECOVER_GONE.includes(result.code)) {
            goneRef.current = true
            // 记录没了:区间清空,不再发任何读取,也不留旧内容
            linesRef.current = []
            setLines([])
            clearGaps()
            resetHoles()
          } else flushPending()
          setError(logReadError(result))
          return
        }
        setError(null)
        openedClearedRef.current = result.cleared === true
        openedStateRef.current = result.state ?? null
        setLoaded(true)
        const end = result.nextByte ?? 0
        const confirmed = result.totalBytes ?? end
        // 重试读到的同代文件可能落后于实时帧；只有已确认的文件长度回退才算截短。
        if (result.runSeq === seqRef.current && end < cursor.current && confirmed >= confirmedBytes.current) {
          confirmedBytes.current = confirmed
          flushPending()
          return
        }
        if (Number.isInteger(result.runSeq)) {
          setRunSeq(result.runSeq)
          seqRef.current = result.runSeq
        }
        // 打开是矩阵事件:阶梯、已到开头、空洞登记、缺口分隔条、连续失败一起重置
        stepRef.current = LOG_STEPS[0]
        atStartRef.current = false
        setAtStart(false)
        resetHoles()
        clearGaps()
        recoveryRef.current = recoveryState()
        const rows = rowsOfPage(result)
        linesRef.current = rows
        setLines(rows)
        cursor.current = end
        confirmedBytes.current = confirmed
        logRevision.current += 1
        // 首帧:打开响应到达且行写进区间后,下一条 effect 把视口贴到末尾(IDEA 控制台打开即停在最新输出)
        firstFrameRef.current = true
        // 这次打开在途时到达的帧不算漏掉:它们的起点落在读到的末尾之后就是新内容,接上去
        flushPending()
      }, [runId, workspaceId, noRecord, clearGaps, takeOutput, cancelOpening, archived])

      // 向上加载一页:只有在途没有别的向上加载、且没到开头时才发
      const loadEarlier = useCallback(async () => {
        if (upInFlight.current || atStartRef.current) return
        const first = linesRef.current[0]
        if (first === undefined) return
        upInFlight.current = true
        const revision = logRevision.current
        setInFlight((count) => count + 1)
        try {
          const want = stepRef.current
          const result = await fetchJson(
            `/runs/${encodeURIComponent(runId)}/log?beforeLine=${first.line}&limitLines=${want}${seqQuery(runSeqRef.current)}`,
            null, workspaceId,
          )
          if (!aliveRef.current || revision !== logRevision.current || seqOrderOf(result.runSeq, seqRef.current) === 'stale') return
          if (result.ok === false) {
            setError(result.code)
            return
          }
          const fresh = rowsOfPage(result)
          // 「已到开头」只由读取结果写入:向上加载返回的那一页说了算
          if (atStartOf(result)) {
            atStartRef.current = true
            setAtStart(true)
          }
          // 阶梯只在「返回了行、且不是缺口页」时前进
          if (fresh.length > 0 && result.lossy !== true) stepRef.current = nextStep(want)
          // 缺口提示是区间第一条之前的分隔条:页 lossy 且到此为止,或者一页都没给到
          const gap = result.lossy === true && (result.atEnd === true || fresh.length === 0)
          if (fresh.length || gap) prependAnchor.current = captureLogAnchor(boxRef.current)
          setHeadGap(gap)
          if (fresh.length > 0) {
            setLines((previous) => {
              const head = fresh.filter((line) => (previous[0]?.line ?? Infinity) > line.line)
              return head.length === 0 ? previous : [...head, ...previous]
            })
          }
        } catch (caught) {
          if (revision === logRevision.current) setError(String(caught?.message ?? caught))
        } finally {
          upInFlight.current = false
          setInFlight((count) => Math.max(0, count - 1))
        }
      }, [runId, workspaceId])

      // 行列表同步到 ref:向上加载读第一条行号,但不该因此重建回调
      useEffect(() => {
        linesRef.current = lines
      }, [lines])

      // 补读一页:从 fromByte 起往后读,只留锚点行之后、重拉结果之前的行
      const catchupPage = useCallback(
        async (fromByte) => {
          return fetchJson(
            `/runs/${encodeURIComponent(runId)}/log?afterByte=${fromByte}&limitLines=${LOG_RECOVER_PAGE_LINES}${seqQuery(runSeqRef.current)}`,
            null, workspaceId,
          )
        },
        [runId, workspaceId],
      )

      // 断线恢复:重拉、补读到末尾,第 7 步的三件事在同一个同步流程里做完。
      // 触发方式决定这次算不算连续失败:帧触发计,连接事件触发不计
      const runRecovery = useCallback(
        async (token, triggeredBy, fromConnection) => {
          const current = () => aliveRef.current && flowRef.current === token
          if (!current()) return
          const flushStaged = () => {
            const released = releaseStaged(recoveryRef.current, { runId, runSeq: seqRef.current, cursor: cursor.current })
            for (const frame of released.frames) takeOutput(frame)
          }
          const failed = (code) => {
            if (!current()) return
            if (recoveryRef.current.progress === RECOVER.retry) flushStaged()
            setError(code ?? 'log/unreadable')
            recoveryRef.current = recoveryAfterFailure(recoveryRef.current, triggeredBy)
          }
          try {
            // 第 1 步:锚点取已加载区间最后一行,进度置「重拉中」
            recoveryRef.current = recoveryOnDisconnect(recoveryRef.current, linesRef.current, seqRef.current)
            // 已经读过的空日志有明确断点；首次打开尚未返回时则只需要读尾页。
            const anchor = recoveryRef.current.anchor ?? (loaded ? { runSeq: seqRef.current, line: 0, lineStart: 0, endByte: 0 } : null)
            const partial = linesRef.current.at(-1)?.ended === false
            let page
            try {
              page = await fetchJson(`/runs/${encodeURIComponent(runId)}/log?limitLines=${LOG_TAIL_LINES}`, null, workspaceId)
            } catch (caught) {
              failed(String(caught?.message ?? caught))
              return
            }
            if (!current() || seqOrderOf(page.runSeq, seqRef.current) === 'stale') return
            const outcome = retryOutcomeOf({ page, anchor, confirmedBytes: confirmedBytes.current })
            // 记录在断线期间被清理或删除:进度置空闲,不发补读,留下的那一帧让选择消失表处理
            if (outcome.step === 'gone') {
              goneRef.current = true
              recoveryRef.current = recoveryState()
              return
            }
            if (outcome.step === 'failed') {
              failed(outcome.code)
              return
            }
            if (outcome.step === 'switched') {
              recoveryRef.current = recoveryState()
              // 换流前清空旧代区间与暂存帧。
              seqRef.current = outcome.runSeq
              setRunSeq(outcome.runSeq)
              linesRef.current = []
              setLines([])
              cursor.current = 0
              confirmedBytes.current = 0
              pendingFrames.current = []
              terminalSeq.current = null
              setClearedView(false)
              clearedRef.current = false
              showTransientRef.current?.('cleared', transientText.cleared())
              await reload()
              return
            }
            let rows = rowsOfPage(page)
            const end = typeof page.nextByte === 'number' ? page.nextByte : cursor.current
            if (outcome.step === 'catchup') {
              // 第 5 步:补读锚点行之后、重拉结果第一行之前的那一段
              recoveryRef.current = { ...recoveryRef.current, progress: RECOVER.catchup, untilLine: outcome.untilLine }
              const inserted = []
              // 从普通半行中间请求会被服务端顺延到下一行；从行首重读并按行号替换。
              let from = partial ? anchor.lineStart : anchor.endByte
              let pages = 0
              let hole = false
              let joined = false
              for (;;) {
                let caught
                try {
                  caught = await catchupPage(from)
                } catch (caughtError) {
                  failed(String(caughtError?.message ?? caughtError))
                  return
                }
                if (!current()) return
                if (caught.ok === false) {
                  if (RECOVER_GONE.includes(caught.code)) {
                    goneRef.current = true
                    recoveryRef.current = recoveryState()
                    return
                  }
                  failed(caught.code)
                  return
                }
                pages += 1
                const pageRows = rowsOfPage(caught)
                hole = catchupHoleOf(caught, anchor.endByte)
                joined = catchupReachesPage(pageRows, outcome.untilLine)
                const picked = pickCatchupRows({
                  rows: pageRows,
                  anchor,
                  untilLine: outcome.untilLine,
                  pageFirstByte: caught.firstLineByte,
                })
                if (picked.continuation !== null) inserted.push(picked.continuation)
                inserted.push(...picked.rows)
                const stop = catchupEndOf({ reached: joined, hole, pages })
                if (stop.done) {
                  if (stop.reason === 'hole') setCatchupGap({ afterLine: anchor.line, beforeLine: outcome.untilLine })
                  if (stop.reason === 'cap') setCapGap(true)
                  break
                }
                const advanced = typeof caught.nextByte === 'number' ? caught.nextByte : from
                if (advanced <= from) break
                from = advanced
              }
              rows = joinByLine(inserted, rows)
            }
            // 第 7 步:先显示重拉结果与补读行,再放出暂存帧,最后清失败标记。同步流程里做完
            // 运行中的文件快照可能落后于已送达的缓冲区输出，不能用旧尾行回退游标。
            if (outcome.step === 'truncated') {
              // 同代重写直接换入已取到的尾页，随后从新游标释放重拉期间的暂存帧。
              logRevision.current += 1
              stepRef.current = LOG_STEPS[0]
              atStartRef.current = false
              setAtStart(false)
              clearGaps()
              resetHoles()
              linesRef.current = []
              cursor.current = 0
            }
            confirmedBytes.current = page.totalBytes ?? end
            const shown = end < cursor.current ? linesRef.current : joinByLine(linesRef.current, rows)
            linesRef.current = shown
            setLines(shown)
            cursor.current = Math.max(cursor.current, end)
            openedClearedRef.current = page.cleared === true || openedClearedRef.current
            setLoaded(true)
            flushStaged()
            recoveryRef.current = { ...recoveryState(), failures: fromConnection ? 0 : recoveryRef.current.failures }
            setError(null)
          } finally {
            if (flowRef.current === token) flowRef.current = null
          }
        },
        [runId, workspaceId, catchupPage, reload, takeOutput, loaded, clearGaps, resetHoles],
      )

      const [viewBottom, setViewBottom] = useState(true)
      // 已清空态:内容照常写进区间,只是不显示
      const [clearedView, setClearedView] = useState(false)
      // 瞬时提示:队列与浮层里那一条同时存在,后台期间攒下的多条切回来只显示最后一条
      const [toastQueue, setToastQueue] = useState([])
      const toastQueueRef = useRef([])
      const [toast, setToast] = useState(null)
      // 跟随为假而新输出到来时的右下角提示
      const [newOutput, setNewOutput] = useState(false)
      // 在途的读取请求数:加载标记只看它,补读与断线恢复的重拉不算
      const [inFlight, setInFlight] = useState(0)
      const followRef = useRef(!archived)
      // 首帧贴底的开关:打开响应写入后由下方的首帧 effect 消费一次
      const firstFrameRef = useRef(false)
      const clearedRef = useRef(false)
      const boxRef = useRef(null)
      // 切换换行前是否贴底:换行改变内容高度后仍要贴底
      const atBottomRef = useRef(true)
      const prependAnchor = useRef(null)
      const prepended = useRef(false)
      React.useLayoutEffect(() => {
        prepended.current = prependAnchor.current !== null
        restoreLogAnchor(boxRef.current, prependAnchor.current)
        prependAnchor.current = null
      }, [lines, headGap])
      // 打开日志的响应本身携带 cleared 与 runSeq:记录摘要未拉到或迟到时以打开结果为准,
      // 不让已有输出的日志区停在「尚无输出」。摘要一到以摘要为最新,这里只在摘要缺字段时兜底
      const openedCleared = openedClearedRef.current === true
      const openedState = openedStateRef.current
      // 打开日志的响应本身证明记录已通过清空点:记录摘要未拉到(或迟到)时以它为准,
      // 不让已有输出的日志区停在「尚无输出」
      // 显示判定要用的状态:判定函数只看这些,组件里各处复用同一份
      const displayState = {
        corrupted,
        selection: runId,
        // 选中配置而没有记录:日志区按「配置尚无记录」取值
        selectionKind: noRecord === true ? 'config' : 'record',
        clearedView,
        cleared: record?.cleared === true || streamReady || openedCleared || (record?.cleared == null && error !== null),
        state: record?.state ?? openedState,
        loading: inFlight > 0,
        readFailure: error,
        loaded,
      }
      const display = displayModeOf(displayState)
      const displayMode = display.mode
      const logActionsVisible = logActionsVisibleOf(displayMode)
      const clearDisplay = clearDisplayOf(displayMode, clearedView)
      // 正文层与「有新输出」共用同一个显隐判断
      const showsContent = displaysContent({ clearedView, mode: displayMode })
      const displayed = location?.lines ?? lines
      const visibleLines = useMemo(() => location?.lines ?? visibleLogLinesOf(lines), [location, lines])
      const visibleLineSet = useMemo(() => new Set(visibleLines), [visibleLines])

      // 瞬时提示入队:后到覆盖先到,浮层里同时只放最后一条;上屏那一刻起算 5 秒
      // 瞬时提示入队:后到覆盖先到,浮层里同时只放最后一条;上屏那一刻起算 5 秒
      const showTransient = useCallback((id, text) => {
        toastQueueRef.current = [pushTransient(toastQueueRef.current[toastQueueRef.current.length - 1], id, text)]
        setToastQueue(toastQueueRef.current)
        setToast({ text, shownAt: Date.now() })
      }, [])
      const stopFollow = useCallback(() => {
        followRef.current = false
        setFollow(false)
      }, [])
      const locate = useCallback(target => {
        if (target.runSeq !== seqRef.current || !searchRef.current.locate(target)) return false
        revealHit.current = true
        stopFollow()
        setClearedView(false)
        clearedRef.current = false
        setLocation(target)
        setSearchSeq(value => value + 1)
        return true
      }, [stopFollow])
      React.useLayoutEffect(() => {
        if (!revealHit.current) return
        revealHit.current = false
        boxRef.current?.querySelector('.rd-find-hit--current')?.scrollIntoView?.({ block: 'center', inline: 'nearest' })
      }, [searchSeq])
      const onJumpBottom = useCallback(() => {
        if (!stopped() && clearedRef.current) {
          showTransient('ended', transientText.ended())
          return
        }
        const box = boxRef.current
        if (box !== null) box.scrollTop = box.scrollHeight
        atBottomRef.current = true
        setNewOutput(false)
        setViewBottom(true)
        if (archived || stopped()) return
        if (clearedRef.current) return
        if (String(globalThis.getSelection?.() ?? '') !== '') return
        followRef.current = true
        setFollow(true)
      }, [showTransient, archived])
      showTransientRef.current = showTransient
      const findOriginRef = useRef(null)
      const openFindHere = useCallback(() => {
        if (logActionsVisible === false || deepOpenRef?.current === true) return false
        if (!searchRef.current.open) {
          const box = logboxRef.current
          const origin = box?.ownerDocument.activeElement
          findOriginRef.current = box?.closest('.rd-logview')?.contains(origin) ? origin : box
        }
        searchRef.current.openBar()
        setSearchSeq((value) => value + 1)
        setSearchFocusReq((value) => value + 1)
        return true
      }, [logActionsVisible, deepOpenRef])


      // 浮层里那条提示 5 秒后自己消失,不提供手动关闭
      useEffect(() => {
        if (toast === null) return undefined
        const wait = Math.max(0, TRANSIENT_MS - (Date.now() - toast.shownAt))
        const timer = setTimeout(() => setToast(null), wait)
        return () => clearTimeout(timer)
      }, [toast])

      // 视口读数:贴底只看纵向,高度为 0 时贴底与否没有意义
      const readViewport = (box) => ({
        height: box?.clientHeight ?? 0,
        atBottom: (box?.scrollHeight ?? 0) - (box?.scrollTop ?? 0) - (box?.clientHeight ?? 0) <= PX_PER_LINE,
        hasSelection: String(globalThis.getSelection?.() ?? '') !== '',
      })

      // 用户自己触发的滚动才可能改跟随:上滚离开底部即退出,滚到底且没有选区才恢复
      const onScroll = useCallback(
        (event) => {
          const box = event.currentTarget
          if (location) return
          const viewport = readViewport(box)
          atBottomRef.current = viewport.atBottom
          const terminal = archived || stopped()
          setViewBottom(viewport.atBottom && !terminal)
          const next = followOnScroll(
            { clearedView: clearedRef.current, follow: followRef.current },
            terminal ? { ...viewport, atBottom: false } : viewport,
            event.isTrusted === true,
          )
          if (next !== followRef.current) {
            followRef.current = next
            setFollow(next)
          }
          if (next) setNewOutput(false)
          // 已清空态下上滚不触发任何读取,也不引起任何追加
          if (clearedRef.current) return
          if (atStartRef.current) return
          if (box.scrollTop > LOG_LOAD_TRIGGER_PX) return
          void loadEarlier()
        },
        [loadEarlier, location, archived],
      )

      // 尺寸变化那一刻:日志区重新有高度或被压矮而跟随为真时程序化贴底一次
      useEffect(() => {
        const box = boxRef.current
        if (box === null || typeof globalThis.ResizeObserver !== 'function') return undefined
        const observer = new globalThis.ResizeObserver(() => {
          if (followOnResize({
            clearedView: clearedRef.current,
            follow: followRef.current && !stopped(),
            height: box.clientHeight,
          })) {
            box.scrollTop = box.scrollHeight
          }
          const viewport = readViewport(box)
          atBottomRef.current = viewport.atBottom
          setViewBottom(viewport.atBottom && !stopped())
        })
        observer.observe(box)
        return () => observer.disconnect()
      }, [displayMode === LOG_DISPLAY.cleared])

      // ref 与状态同步:滚动与追加都是同步读它们,不能等渲染
      useEffect(() => {
        if (stopped() && follow) {
          followRef.current = false
          setFollow(false)
          return
        }
        followRef.current = follow
      }, [follow, runSeq])
      useEffect(() => {
        clearedRef.current = clearedView
      }, [clearedView])

      // 运行说明跟随最后一行滚动，不加入原始字节、行号和搜索区间。
      const visibleTail = !location && !clearedView && !corrupted && (noRecord || record?.runSeq === runSeq) ? tail : []
      const tailText = visibleTail.map(item => item.text).join('\n')
      // 新输出到来:跟随为真(或跟随为假却恰在底部)程序化贴底,否则挂「有新输出」
      useEffect(() => {
        if (archived || prepended.current || location) return
        const box = boxRef.current
        const viewport = box === null ? { atBottom: true, height: 0 } : readViewport(box)
        const terminal = stopped()
        const view = terminal ? { ...viewport, atBottom: false } : viewport
        const plan = followOutput({ follow: followRef.current, clearedView: clearedRef.current }, view)
        if (plan.pinBottom && box !== null) box.scrollTop = box.scrollHeight
        setNewOutput(plan.notice)
      }, [lines, tailText, location, archived])

      // 首帧贴底:打开响应写入后一次贴到底部(IDEA 控制台打开即停在最新输出),放在新输出效果之后;
      // 不动第 9 项跟随:跟随仍由滚动事件与代次切换效果决定,这里只把视口放到末尾
      useEffect(() => {
        if (firstFrameRef.current !== true || loaded !== true) return
        firstFrameRef.current = false
        if (location) return
        const box = boxRef.current
        if (box === null) return
        box.scrollTop = box.scrollHeight
        atBottomRef.current = true
        setViewBottom(true)
      }, [lines, loaded, location])

      // 换行切换会改变内容高度:切换前已贴底就继续贴底,否则保持当前阅读位置
      const wrapRef = useRef(wrap)
      useEffect(() => {
        if (wrapRef.current === wrap) return
        wrapRef.current = wrap
        const box = boxRef.current
        if (box === null || atBottomRef.current !== true || location) return
        box.scrollTop = box.scrollHeight
        setViewBottom(!stopped())
      }, [wrap])

      // 「清空显示 / 恢复显示」:同一个菜单项。清空停止跟随;
      // 恢复显示另把视口贴到新底部并重算命中
      const onToggleClear = useCallback(() => {
        setLocation(null)
        const wasCleared = clearedRef.current
        const change = nextClearedView(wasCleared, wasCleared ? 'restore' : 'clear')
        // 只取消点击前在途的恢复。之后即使隐藏内容，新的断线仍应补读。
        if (!wasCleared && (flowRef.current !== null || recoveryRef.current.progress !== RECOVER.idle)) {
          flowRef.current = null
          recoveryRef.current = recoveryState()
        }
        setClearedView(change.clearedView)
        clearedRef.current = change.clearedView
        if (change.restores === false || !stopped()) {
          followRef.current = false
          setFollow(false)
        }
        setNewOutput(false)
        // 清空只清第 7 项,关键词与选项保留
        searchRef.current.resetHits()
        setSearchSeq((value) => value + 1)
        if (change.restores === false) return
        const box = boxRef.current
        if (box !== null) box.scrollTop = box.scrollHeight
        atBottomRef.current = true
        setViewBottom(true)
      }, [])

      // 标题栏已移除:把搜索/清空显示与它们的可用状态交给面板菜单。
      useEffect(() => {
        if (actionsRef === null) return undefined
        const actions = {
          runId,
          generation,
          searchable: logActionsVisible,
          clearLabel: clearDisplay.label,
          clearDisabled: clearDisplay.disabled,
          search: openFindHere,
          clear: onToggleClear,
          locate,
        }
        actionsRef.current = actions
        onActionsChange?.({
          runId,
          generation,
          searchable: actions.searchable,
          clearLabel: actions.clearLabel,
          clearDisabled: actions.clearDisabled,
        })
        return () => {
          if (actionsRef.current === actions) actionsRef.current = null
        }
      }, [actionsRef, onActionsChange, runId, generation, logActionsVisible, clearDisplay.label, clearDisplay.disabled, openFindHere, onToggleClear, locate])

      // 帧通道:面板自己订阅 SSE,帧交给下面的分发入口。
      // 第一层先比代次;恢复帧只登记空洞;输出帧在进度空闲时按游标三分支追加,否则暂存。
      const handleFrame = useCallback(
        (frame) => {
          if (frame?.runId !== runId) return
          if (goneRef.current) return
          const kind = frameSourceOf(frame)
          if (kind === null) return
          if (seqRef.current === null) return
          const order = seqOrderOf(frame.runSeq, seqRef.current)
          if (order === 'stale') return
          if (order !== 'same') {
            onGenerationRef.current(frame.runSeq, kind, frame)
            return
          }
          if (kind === 'output' && stopped()) return
          if (waitingForLog && (frame.cleared === true || kind === 'output')) setStreamReady(true)
          // 终结帧结束的是这一代的输出帧流
          if (kind === 'end') {
            if (['cleared', 'cancelled', 'interrupted'].includes(frame.reason) && !frame.instanceId) {
              onGenerationRef.current(frame.runSeq, kind, frame)
              return
            }
            terminalSeq.current = frame.runSeq
            if (frame.reason === 'abandoned') stopFollow()
            if (typeof frame.instanceId === 'string' && frame.instanceId !== '') {
              // 队列取消、准备中断:目标里可能有残留进程,把标识交给用户去清理
              showTransient('residue', transientText.residue(frame.instanceId))
              return
            }
            showTransient('ended', transientText.ended())
            return
          }
          // 恢复帧:登记空洞;输出帧到达时按登记的右端点整帧追加,不触发断线恢复
          if (frame.holeStartByte !== undefined) {
            if (frame.droppedBytesNow > 0) {
              pendingHoles.current = registerHole(pendingHoles.current, frame)
              setHoles((holes) => registerHole(holes, frame))
            }
            return
          }
          if (kind !== 'output') return
          // 打开类读取在途时先攒着:它的内容有打开响应带回来,这几帧不当作漏掉
          if (waitingForLog || openingRef.current !== null) {
            pendingFrames.current.push(frame)
            return
          }
          if (recoveryRef.current.progress !== RECOVER.idle) {
            stageOrDeliver(frame)
            return
          }
          const known = matchHole(pendingHoles.current, frame.startByte)
          if (known.hit) {
            pendingHoles.current = known.holes
            takeOutput(frame)
            return
          }
          const trigger = recoverTriggerOf({
            cursor: cursor.current,
            startByte: frame.startByte,
            opening: openingRef.current !== null,
            progress: recoveryRef.current.progress,
            flow: flowRef.current !== null,
            failures: recoveryRef.current.failures,
          })
          if (trigger === 'none' && frame.startByte <= cursor.current) {
            takeOutput(frame)
            return
          }
          if (trigger === 'start') {
            // 帧起点越过游标:这一段没收到,立刻按断线处理,补读结束后它在放出的暂存帧里
            if (recoveryRef.current.progress === RECOVER.idle) {
              recoveryRef.current = recoveryOnDisconnect(recoveryRef.current, linesRef.current, seqRef.current)
            }
            scheduleRecoveryRef.current('frame')
            stageOrDeliver(frame)
            return
          }
          takeOutput(frame)
        },
        [runId, stageOrDeliver, takeOutput, showTransient, stopFollow, waitingForLog],
      )
      const handleFrameRef = useRef(handleFrame)
      handleFrameRef.current = handleFrame

      // 同步接收本轮剩余帧后才开始恢复。旧请求完成时不能解锁或覆盖下一次恢复。
      scheduleRecoveryRef.current = (triggeredBy, fromConnection = false) => {
        if (waitingForLog || goneRef.current || flowRef.current !== null) return
        if (fromConnection && openingRef.current) {
          cancelOpening()
          for (const frame of pendingFrames.current) stageOrDeliver(frame)
          pendingFrames.current = []
        }
        const token = Symbol()
        flowRef.current = token
        void Promise.resolve().then(() => runRecovery(token, triggeredBy, fromConnection))
      }

      // 订阅选中记录的帧流,位置带当前代次与已显示内容末尾字节。
      // 原生重连会复用旧地址。选中流单独退避，每次重建都用当前游标。
      const seqForStream = typeof runSeq === 'number' ? runSeq : null
      // 全局对账没完成前不建选中流:重放期间列表与代次都可能变,先连上只会拿旧位置补读。
      // 闸门对象挂在页面会话上,重放一结束(无论成败)就换新对象,这个 effect 重跑一次、只建一条连接
      const gate = pageSession.replayGate
      useEffect(() => {
        if (archived || pageSession.replayPending || noRecord) return undefined
        const drop = openFrameStream(() => {
          if (pageSession.replayPending || gate !== pageSession.replayGate || goneRef.current) return null
          return frameStreamUrl({ runId, runSeq: seqForStream, atByte: cursor.current, workspaceId })
        }, {
          frame: frame => handleFrameRef.current(frame),
          open: reconnecting => { if (reconnecting) scheduleRecoveryRef.current('connection', true) },
          error: () => { flowRef.current = null },
        }, true)
        pageSession.dropSelected = drop
        return () => {
          drop()
          if (pageSession.dropSelected === drop) pageSession.dropSelected = null
        }
      }, [runId, noRecord, archived, seqForStream, gate, workspaceId])

      // 打开日志:进入面板、切换记录、代次切换都走这一条,它也是矩阵事件
      useEffect(() => {
        aliveRef.current = true
        goneRef.current = false
        cursor.current = 0
        confirmedBytes.current = 0
        linesRef.current = []
        terminalSeq.current = null
        pendingFrames.current = []
        followRef.current = !archived
        setFollow(!archived)
        setLines([])
        setLoaded(false)
        setError(null)
        clearGaps()
        resetHoles()
        recoveryRef.current = recoveryState()
        return () => {
          aliveRef.current = false
          openingRef.current?.abort()
        }
      }, [runId, noRecord, reload, clearGaps, archived])

      // 首次就绪与断线对账可以同时完成，只读一次。其后换闸门才按锚点补读。
      const lastGate = useRef(null)
      useEffect(() => {
        if (noRecord || waitingForLog || (!archived && pageSession.replayPending)) return
        if (lastGate.current === null) void reload()
        else if (!archived && lastGate.current !== gate) scheduleRecoveryRef.current('connection', true)
        lastGate.current = gate
      }, [gate, noRecord, archived, waitingForLog, reload])

      // 打开了记录但记录消失:丢掉旧区间,剩下的交给选择消失表
      useEffect(() => {
        if (goneRef.current !== true) return
        linesRef.current = []
        setLines([])
      }, [error])

      // 记录摘要每次拉回都刷新记录对象(record 引用变),行没变时不应把已有搜索命中清空
      // 只在显示形态切换时按最新行与清空态重算一次(行变化由下面的 lines 重算接住)
      const searchModeRef = useRef(null)
      useEffect(() => {
        if (searchModeRef.current === displayMode) return
        searchModeRef.current = displayMode
        searchRef.current.recount({ lines: visibleLogLinesOf(linesRef.current), clearedView })
        setSearchSeq((value) => value + 1)
      }, [displayMode, clearedView])

      // 已加载区间或清空显示一变就重算,重算本身不滚动视口
      useEffect(() => {
        searchRef.current.recount({ lines: visibleLines, clearedView })
        setSearchSeq((value) => value + 1)
      }, [visibleLines, clearedView])

      // 搜索条一次手势一次回调:先把第 6 项并进去,再在新区间上重算,最后按方向步进
      const onSearchChange = useCallback((patch) => {
        const search = searchRef.current
        if (typeof patch?.pattern === 'string') search.setPattern(patch.pattern)
        for (const key of ['caseSensitive', 'wholeWord', 'regex']) {
          if (typeof patch?.[key] === 'boolean') search.setOption(key, patch[key])
        }
        search.recount({ lines: visibleLines, clearedView: clearedRef.current })
        if (patch?.step !== undefined && search.step(patch.step).hit) {
          stopFollow()
          revealHit.current = true
        }
        setSearchSeq((value) => value + 1)
      }, [visibleLines, stopFollow])

      // 正文层:已清空态与三种附属形态都在这一层里,「已清空显示」标记画在正文层、错误层之下
      let body = null
      if (displayMode === LOG_DISPLAY.unselected) body = h('div', { className: 'rd-empty' }, LOG_DISPLAY.unselected)
      else if (displayMode === LOG_DISPLAY.noRecord) body = h('div', { className: 'rd-empty rd-log-guide' },
        toolIcon('console'), h('strong', null, LOG_DISPLAY.noRecord), h('span', null, '运行后，输出会显示在这里'))
      else if (displayMode === LOG_DISPLAY.noOutput) body = h('div', { className: 'rd-empty' }, LOG_DISPLAY.noOutput)
      else if (displayMode === LOG_DISPLAY.cleared) {
        body = h(
          'div',
          { className: 'rd-empty' },
          h('div', null, '已清空显示'),
          error === null ? null : h('div', { className: 'rd-muted' }, '上次读取失败'),
        )
      // 已到区间内容:摘要没拉到(record 缺失)时 missing 也会取 zeroLines/noOutput,
      // 但打开日志的响应已经给出 cleared=true 且有行,不能因此盖一层「尚无输出」
      } else if (display.missing === 'zeroLines' && visibleLines.length === 0) body = h('div', { className: 'rd-empty' }, '0 行')
      else if (display.missing === 'noOutput' && visibleLines.length === 0) body = h('div', { className: 'rd-empty' }, LOG_DISPLAY.noOutput)

      // 缺口分隔条:区间首尾各一条,按行号定位的空洞插在它前后两行之间。
      // 它属于已加载区间,跟着区间走,不悬浮
      const bars = useMemo(() => location ? [] : gapBarsOf({ lines, upGap: headGap, catchupGap, capGap, holes }), [location, lines, headGap, catchupGap, capGap, holes])
      const barRow = (bar) => h('div', { key: bar.key, className: 'rd-log-gap' }, bar.text)
      // 一行按命中区间切片:命中段包 <mark>,其余原样。区间已换算回原文坐标,直接切 line.text。
      // 当前命中(第 7 项)单独上色,与 IDEA/VS Code 查找条一致
      const textRowOf = (line) => {
        const spans = hitsOfLine(searchRef.current, line.line)
        if (showsContent === false || spans.length === 0) return line.text
        const parts = []
        let at = 0
        for (const span of spans) {
          if (span.start > at) parts.push(line.text.slice(at, span.start))
          parts.push(h('mark', { key: `hit-${span.start}`, className: span.current === true ? 'rd-find-hit rd-find-hit--current' : 'rd-find-hit' }, line.text.slice(span.start, span.end)))
          at = span.end
        }
        if (at < line.text.length) parts.push(line.text.slice(at))
        return parts
      }
      const rowsWithGaps = []
      // 已清空态下不画已加载区间(容器保留,恢复显示后才有地方贴底)
      if (showsContent) {
        displayed.forEach((line, index) => {
          for (const bar of gapBarsBeforeLine(bars, line, index)) rowsWithGaps.push(barRow(bar))
          if (visibleLineSet.has(line) === false) return
          // 错误输出(stream 为 stderr)上 IDEA 控制台的错误色;没有 stream 的旧响应不上色
          const errorRow = line.stream === 'stderr'
          rowsWithGaps.push(
            h(
              'div',
              { key: `${line.line}:${line.byteStart}`, className: 'rd-log-line', 'data-log-line': line.line },
              h('span', { className: errorRow ? 'rd-log-text rd-log-text--error' : 'rd-log-text' }, textRowOf(line)),
              line.truncated === undefined
                ? null
                : h('span', {
                  className: 'rd-warn',
                  'data-role': 'log-truncated',
                }, `已截短：字节偏移 ${line.truncated.byteOffset}，保留 ${line.truncated.shownBytes} / ${line.truncated.totalBytes} 字节`),
            ),
          )
        })
      }
      if (showsContent) for (const bar of gapBarsAtTail(bars)) rowsWithGaps.push(barRow(bar))

      // 内容层:逐行渲染,行号列不参与复制,行内容已去掉结尾全部 \r。
      // 已清空态不画已加载区间,但滚动容器仍在,恢复显示后才有地方贴底
      const content = h(
        'div',
        {
          className: wrap === false ? 'rd-log rd-log--nowrap' : 'rd-log',
          ref: boxRef,
              onScroll,
            },
        !location && showsContent && displayMode === LOG_DISPLAY.content && atStart ? h('div', { className: 'rd-log-start' }, '已到日志开头') : null,
        ...rowsWithGaps,
        visibleTail.length ? h('div', { className: 'rd-log-tail', 'data-for': record?.runId ?? runId.slice(IDLE_PREFIX.length), role: 'status' },
          visibleTail.map(({ key, text }, index) => h('div', { key: `${key}-${index}`, 'data-item': key }, text))) : null,
        showsContent && displayState.loading ? h('div', { className: 'rd-muted' }, '加载中…') : null,
        !location && showsContent && newOutput && viewBottom === false && !searchRef.current.hit.hit
          ? h('button', { type: 'button', className: 'rd-log-new', onClick: onJumpBottom }, '有新输出')
          : null,
      )

      return h(
        'div',
        { className: 'rd-panel rd-logview', onContextMenu: onOpenMenu ?? undefined },
        // 查找条与日志区同处一个框内:查找条贴日志区顶部内嵌(IDEA 控制台查找条),
        // 深搜模态框按 rd-panel 定位,盖住整个面板;日志区是它之下的兄弟
        h(
          'div',
          { className: 'rd-logbox', ref: logboxRef, tabIndex: -1 },
          searchRef.current.open
            ? h(SearchBar, {
                state: searchRef.current,
                onChange: onSearchChange,
                // 深搜入口是另一条路径:只落定关键词,不挪动第 7 项。
                // 模态框由外层面板渲染(遮罩要盖住整个面板),这里只上报冻结参数
                onDeep: (patch) => {
                  if (typeof patch?.pattern === 'string' && patch.pattern !== searchRef.current.pattern) {
                    searchRef.current.setPattern(patch.pattern)
                    searchRef.current.recount({ lines: visibleLines, clearedView: clearedRef.current })
                  }
                  onDeepOpen?.(patch?.deep ?? { pattern: searchRef.current.pattern, options: searchRef.current.options })
                  setSearchSeq((value) => value + 1)
                },
                onClose: () => {
                  searchRef.current.closeBar()
                  setSearchSeq((value) => value + 1)
                  const origin = findOriginRef.current
                  findOriginRef.current = null
                  const target = origin?.isConnected && !origin.disabled ? origin : logboxRef.current
                  target?.focus({ preventScroll: true })
                },
                deepDisabled: displayState.cleared !== true,
              })
            : null,
          showsContent && (location || (!archived && !follow && searchRef.current.hit.hit && !stopped()))
            ? h('div', { className: 'rd-listbar' },
              h('span', { className: 'rd-muted', role: 'status' }, location ? `搜索快照 · 第 ${location.item.line} 行` : '已暂停跟随'),
              h('button', { className: 'rd-button', type: 'button', 'data-role': 'resume-log', onClick: () => {
                setLocation(null)
                searchRef.current.resetHits()
                setSearchSeq(value => value + 1)
                firstFrameRef.current = true
                onJumpBottom()
              } }, archived || stopped() || CONFIRMED_TERMINAL.has(record?.state) ? '返回日志末尾' : '恢复实时跟随')) : null,
          content,
          visibleTail.length ? null : body,
        ),
        // 顶部叠放:瞬时提示 > 损坏错误 > 读取失败 > 已到开头 > 加载标记
        toast === null ? null : h('div', { className: 'rd-toast' }, toast.text),
        corrupted ? h('div', { className: 'rd-log-error' }, '运行记录文件损坏') : null,
        !corrupted && error !== null && displayMode === LOG_DISPLAY.content ? h('div', { className: 'rd-log-error', role: 'alert' },
          h('span', null, `读取失败：${error}`),
          RECOVER_GONE.includes(error) ? null : h('button', {
            type: 'button', className: 'rd-button', disabled: inFlight > 0 || (!archived && pageSession.replayPending),
            onClick: () => {
              if (!openingRef.current && !upInFlight.current && !flowRef.current && !goneRef.current) void reload()
            },
          }, '重试读取')) : null,
      )
    }

      // ---------- 页面会话级状态 ----------
      //
      // 目标/已加载工作区、列表、选择、分隔条比例都活在页面会话里:
      // 收起再展开沿用,刷新或宿主重载后从零开始。这里用模块级单例承载,组件只做渲染。

    // 页面会话的初值:同一 factory 对象会被宿主多次 apply(禁用再启用),
    // 每次启用都必须是干净的一份,否则上一次的选择、折叠、编辑器草稿会漏到下一次
    function emptyPageSession() {
      return {
        listScrollTop: 0,
        state: createSessionState(),
        // 宿主当前会话给出的工作区身份(每次读取重取)
        hostWorkspace: null,
        // 宿主服务:会话(当前会话是谁)与工作区(当前会话归属哪个工作区)
        sessions: null,
        workspaces: null,
        // 宿主工作区导航服务;旧宿主不提供时保留静态工作区名称
        uiWorkspace: null,
        uiWorkspaceActivation: null,
        // 分隔条比例(百分比),页面会话内保留,刷新回默认
        split: DEFAULT_SPLIT,
        columnSplit: WIDE_SPLIT,
        // 最近一次读取的序号:晚到的响应按它丢弃
        readToken: 0,
        tasksRebuild: null,
        // 当前选中与正在看的日志。选择存的是「工作区路径 + runId」二元组(r24 L498):
        // runId 为 null 表示选中的是一条配置(还没有记录)
        selectedRunId: null,
        selectedWorkspacePath: null,
        selectedConfigId: null,
        selectedDisplay: null,
        displayRows: new Map(),
        displayReads: new Map(),
        openLogRunId: null,
        archiveId: null,
        // 行操作被拒的原因:只给当前选中对象那一条,保留到下一次重新读取(r24 L522)
        rejected: null,
        // 列表区顶部的操作反馈(含「本次操作已撤销」):{ kind, configId, text },被拒原因型按配置去重
        notices: [],
        // 深搜模态框:开合与冻结参数在面板层持有,遮罩盖住整个面板(需求 L709)
        deepOpen: false,
        deepGeneration: null,
        deepFrozen: null,
        // 四类提示各自的收纳条展开状态(按类 key);属于页面会话,重新读取保留
        noticeExpanded: new Map(),
        // 结束提示(需求第 2 节):新→旧;endShown 是这个页面会话里已经提示过的 runId;
        // endExpanded 是「还有 N 条已结束」收纳条的展开状态。面板每次展开都另起一份
        endNotices: [],
        endShown: new Set(),
        endExpanded: false,
        // 右键菜单、删除/清理的二次确认:同一时刻最多一个
        menu: null,
        confirm: null,
        clearingOnce: new Set(),
        onceReads: createOnceReads(),
        // 首次读取成功前不把连上当作重连
        runsReady: false,
        // 重放进行中:到达的状态帧只记残留,重放完成后再按序并入
        replayPending: false,
        replayResidue: [],
        // 重放闸门:每次重放结束换一个新对象并唤醒等待者,选中流据此只重建一次
        replayGate: {},
        // 重放序号:晚到的旧重放结果按它丢弃
        replayToken: 0,
        // 当前工作区的用户分组折叠另走账本持久化
        list: createListState(),
        // 当前工作区的配置列表搜索词;切换已加载工作区时清空
        listQuery: '',
        listSearchWorkspace: null,
        // 日志正文自动换行:本机浏览器保留的显示偏好
        logWrap: readLogWrap(browserStorageOf()),
        // 已加载工作区分组折叠写入串行队列:按工作区路径
        groupWriteQueue: new Map(),
        // 正在提交的组:键是「工作区路径:组名」,提交期间禁用该组
        groupWriteBusy: new Set(),
        // 配置编辑器:状态、遮罩根与忙碌标记。绑定工作区在打开那一刻定死
        editorState: null,
        editorHost: null,
        editorRoot: null,
        editorBusy: false,
        editorOpening: null,
        editorScan: null,
        // 原始日志入口状态:倒计时起点 + 失败原因,只属于当前选中的记录(键是 runId)
        logOpen: openLogInitial(),
        logOpenKey: null,
        // 读取失败提示上的「列出出错的位置和原因」是否展开
        readFailureDetailOpen: false,
        // 列表行拖动排序的手势态:null = 没有手势在拖;非 null = 按下后的累计位移与是否已跨过阈值
        rowDrag: null,
        // 刚跨过阈值的拖动手势在松手后短窗内消费 click,防止浏览器补发的 click 变成选中/展开
        rowClickGuard: false,
      }
    }
    // 页面会话号:每次 apply 换一个新号,关闭时再前进一次。
    // 只增不减,任何一轮的在途响应都拿它跟当前号比,对不上就整份丢弃。
    // 它必须活在 pageSession 之外:会话对象是同一个常量被重置,拿对象身份或对象内的标记
    // 都挡不住「禁用再启用后旧响应才回来」这条路径
    let pageGeneration = 0
    const pageSession = emptyPageSession()
    function disposeEditor() {
      pageSession.editorOpening?.abort()
      pageSession.editorRoot?.unmount()
      pageSession.editorRoot = null
      editorHalf.unmountOverlay(pageSession.editorHost)
      pageSession.editorHost = null
    }
    function workspaceOfSession(workspacesState, sessionId) {
      if (sessionId === null) return null
      const items = workspacesState?.items ?? []
      const owner = items.find((item) => (item.sessionIds ?? []).includes(sessionId)) ?? null
      if (owner === null) return null
      return { id: owner.workspaceId, path: owner.path, title: owner.title }
    }
    function readTargetWorkspace() {
      const sessionId = currentSessionId
      const workspace = workspaceOfSession(pageSession.workspaces?.list?.getSnapshot?.(), sessionId)
      if (workspace === null) return { target: null, hint: { workspaceId: null } }
      return { target: { ...workspace, workspaceId: workspace.id }, hint: { workspaceId: workspace.id, title: workspace.title } }
    }
    const { MenuToggle, OtherTasks, Row, Menu, Confirm, menuAnchor } = createListView({ React })
    const Panel = ({ barProps, dragTitle, closePanel, width, height, onCounts, badgeRuns }) => {
      const [version, bump] = useReducer((value) => value + 1, 0)
      const [logActions, setLogActions] = useState(null)
      const logActionsRef = useRef(null)
      const [busy, setBusy] = useState(false)
      const [workspaceSwitching, setWorkspaceSwitching] = useState(false)
      // 优雅停止可能等待进程退出，不锁整个看板；同一实例仅允许升级一次强停。
      const pendingStops = useMemo(() => new Map(), [])
      const forceStopOf = record => record?.state === 'stopping' || record?.state === 'stop-unconfirmed-live'
      const stopPending = record => {
        const pending = pendingStops.get(record?.runId)
        return !!pending && (pending.force || !forceStopOf(record))
      }
      const state = pageSession.state
      const activeRun = pageSession.openLogRunId === null ? null : isOnceRunId(pageSession.openLogRunId)
        ? findOnce(state, pageSession.openLogRunId) : state.runs.find(run => run.runId === pageSession.openLogRunId) ?? null
      const workspaceOf = record => pageSession.workspaces?.list?.getSnapshot?.()?.items?.find(item => item.path === record.workspace)?.workspaceId
      const history = activeRun?.previous
      const previous = history?.archived && history.runId && history.runId !== activeRun.runId && history.configId === activeRun.configId
        && (!activeRun.archiveRunId || activeRun.archiveRunId === history.runId)
        && history.workspace === activeRun.workspace ? history : null
      // 左侧选择始终指向当前配置；历史被替换或切行时不能自动打开另一份历史。
      const archived = previous !== null && previous.runId === pageSession.archiveId
      if (!archived) pageSession.archiveId = null
      const openLogRun = archived ? previous : activeRun
      const logId = openLogRun?.runId ?? pageSession.openLogRunId
      const logWorkspaceId = archived ? workspaceOf(previous) : isOnceRunId(logId) ? state.loaded.id : null
      const openLogGeneration = logId === null ? null : `${logId}:${openLogRun?.runSeq ?? 'idle'}`
      const invokeLogAction = useCallback((id) => {
        const actions = logActionsRef.current
        if (actions === null) return
        if (id === 'searchLog') actions.search?.()
        else if (id === 'clearDisplay') actions.clear?.()
      }, [])
      const openLogMenu = useCallback((event) => {
        if (event.defaultPrevented === true) return
        if (event.target?.closest?.('input, textarea, select, [contenteditable="true"]')) return
        const selection = event.currentTarget?.ownerDocument?.defaultView?.getSelection?.()
        if (selection !== null && selection !== undefined && selection.isCollapsed === false && event.currentTarget.contains(selection.anchorNode) === true) return
        const actions = logActionsRef.current
        if (actions === null || actions.generation !== openLogGeneration) return
        const items = logMenuOf(actions)
        if (items.some((item) => item.enabled === true) === false) return
        event.preventDefault()
        event.stopPropagation()
        pageSession.menu = {
          x: event.clientX ?? 0,
          y: event.clientY ?? 0,
          target: { kind: 'log', runId: actions.runId, generation: actions.generation },
          items,
        }
        bump()
      }, [bump, openLogGeneration])
      // 仅在归档编号变化且用户查看该行时补读。初次运行与主命令换代都不额外发请求。
      const pendingArchive = previous ? null : activeRun?.archiveRunId
      const ownerId = activeRun?.runId
      useEffect(() => {
        if (!pendingArchive) return undefined
        const controller = new AbortController()
        void fetchJson('/runs', { signal: controller.signal }, state.loaded?.id).then(body => {
          if (controller.signal.aborted || !body?.ok) return
          const previous = body.runs?.find(item => item.runId === ownerId)?.previous
          if (previous?.runId !== pendingArchive) return
          const current = pageSession.state
          const owner = current.runs.find(item => item.runId === ownerId && item.archiveRunId === pendingArchive)
          if (!owner) return
          pageSession.state = { ...current, runs: current.runs.map(item => item === owner ? { ...owner, previous } : item) }
          bump()
        }).catch(() => {})
        return () => controller.abort()
      }, [ownerId, pendingArchive, state.loaded?.id, bump])
      useEffect(() => () => pageSession.rowDrag?.cancel(), [])
      // 重载、行回读和受理请求可重叠，各自只重放在途的状态与终结帧。
      const pendingRunReads = useMemo(() => new Map(), [])
      // 工作区扫描和全局运行列表分别结算。重连只更新运行列表，不能使在途配置读取失效。
      const runReads = useRef({ issued: 0, applied: 0, replay: 0 })
      const scanReads = useRef({ issued: 0, applied: 0 })
      const replayRequest = useRef(null)
      const queuedCounts = useRef(false)
      const beforeTerminal = useMemo(() => new Map(), [])
      function reconcileBufferedFrames(snapshot) {
        // 只消除通知到达前与它冲突的暂存帧，后续增量仍按到达顺序重放。
        const active = new Map(snapshot.runs.map(run => [run.runId, run]))
        const reconcile = frames => {
          let keep = 0
          for (const frame of frames) {
            const row = active.get(frame.runId)
            if (row ? row.runSeq === frame.runSeq && row.state === frame.state : !countedRun(frame)) frames[keep++] = frame
          }
          frames.length = keep
        }
        reconcile(pageSession.replayResidue)
        for (const [frames, snapshot] of pendingRunReads) if (snapshot) reconcile(frames)
      }
      function checkedRuns(body, hint, frames, sequence) {
        if (sequence < runReads.current.applied) return null
        runReads.current.applied = sequence
        const read = readRunsResponse(body, hint)
        if (!read.ok) return read
        if (queuedCounts.current) {
          const latest = badgeRuns.current
          const runs = frames.reduce(applyRunFrame, read.runs)
          if (!latest || !countsMatch({ runsLoaded: true, runs }, countSnapshot({ ok: true, runs: latest }))) {
            return { ok: false, corrupted: latest === null, superseded: true }
          }
        }
        // 只有真正接管列表的快照才会重放自己的在途帧；失败不能吞掉旧重放积压的增量。
        if (pageSession.replayPending && sequence > runReads.current.replay) pageSession.replayResidue.length = 0
        return read
      }
      function finishRunRead(frames) {
        pendingRunReads.delete(frames)
        if (!queuedCounts.current) return
        // 读期间只留最后一次通知，列表落地后连同其后收到的状态帧再核对一次。
        queueMicrotask(() => {
          if (!onceRefresh.active || !queuedCounts.current) return
          const runs = badgeRuns.current
          onCounts.current?.(countSnapshot({ ok: runs !== null, runs }))
        })
      }
      // 面板可沿用上次的行；角标只接受最新通知、已确认的整份读取，以及其后的增量。
      const badgeRead = useRef(null)
      function confirmBadge(source, result) {
        if (!onceRefresh.active || source !== badgeRead.current) return
        badgeRead.current = null
        if (result?.ok) badgeRuns.current = pageSession.state.runs
        else if (result?.corrupted) badgeRuns.current = null
      }
      const panelRead = (path, workspaceId, request) => readPanelSnapshot(fetchJson, path, workspaceId, request)
      function beginRunRead({ snapshot = true } = {}) {
        const frames = []
        if (snapshot) badgeRead.current = frames
        pendingRunReads.set(frames, snapshot)
        return frames
      }
      function noteRunFrame(frame) {
        if (badgeRuns.current) badgeRuns.current = applyRunFrame(badgeRuns.current, frame)
        for (const frames of pendingRunReads.keys()) frames.push(frame)
      }
      const { onceReads, displayReads, displayRows } = pageSession
      const onceRefresh = useMemo(() => ({ pending: null, timer: null, earliest: 0, missing: new Set(), reconcile: false }), [])
      function cancelOnceRefresh() {
        onceRefresh.pending?.abort()
        onceRefresh.pending = null
        clearTimeout(onceRefresh.timer)
        onceRefresh.timer = null
        onceRefresh.earliest = 0
        onceRefresh.reconcile = false
        onceRefresh.missing.clear()
      }
      useEffect(() => {
        onceRefresh.active = true
        return () => {
          onceRefresh.active = false
          // 收起只作废请求，不把尚未查明的行判为已删除。
          for (const id of displayReads.keys()) displayReads.set(id, null)
          cancelOnceRefresh()
        }
      }, [])
      function mergeOnce(read, next, body, scan) {
        const snapshot = body?.ok && body.once?.workspace === next.loaded?.path ? body.once : scan?.ok ? scan : null
        pageSession.state = onceReads.merge(read, pageSession.state, next, snapshot)
        const loaded = pageSession.state.loaded
        if (read.workspaceId !== loaded?.id) return
        for (const frame of read.frames.values()) {
          if (frame.kind === 'state' && frame.workspace === loaded.path && !findOnce(pageSession.state, frame.runId)) {
            onceRefresh.missing.add(frame.runId)
          }
        }
        refreshMissingOnce()
      }
      // 状态帧没有命令与日志路径。首次补读失败后，后续终态帧也能触发补读。
      async function refreshMissingOnce() {
        const refresh = onceRefresh
        const { loaded } = pageSession.state
        if (!refresh.active || !loaded || refresh.pending || refresh.timer !== null) return
        for (const id of refresh.missing) if (findOnce(pageSession.state, id)) refresh.missing.delete(id)
        if (!refresh.reconcile && !refresh.missing.size) return
        const wait = refresh.earliest - Date.now()
        if (wait > 0) {
          refresh.timer = setTimeout(() => {
            refresh.timer = null
            void refreshMissingOnce()
          }, wait)
          return
        }
        refresh.missing.clear()
        refresh.reconcile = false
        const request = new AbortController()
        refresh.pending = request
        refresh.earliest = Date.now() + ONCE_REFRESH_MIN_MS
        const read = onceReads.begin(loaded.id)
        try {
          const body = await fetchJson('/scan?once=1', { signal: request.signal }, loaded.id).catch(() => null)
          if (request.signal.aborted || !sameLoaded(loaded) || !body?.ok) return
          mergeOnce(read, pageSession.state, null, body)
          if (isOnceRunId(pageSession.selectedRunId)) correctSelection()
          bump()
        } finally {
          onceReads.cancel(read)
          if (refresh.pending === request) {
            refresh.pending = null
            void refreshMissingOnce()
          }
        }
      }
      function receiveOnce(frame) {
        if (frame.runSeq !== 1 || (frame.kind !== 'state' && frame.kind !== 'end')) return
        onceReads.note(frame)
        const { loaded } = pageSession.state
        if (frame.kind === 'end') onceRefresh.missing.delete(frame.runId)
        if (frame.kind === 'state' && (!loaded || frame.workspace !== loaded.path)) return
        if (frame.kind === 'state' && !findOnce(pageSession.state, frame.runId)) {
          onceRefresh.missing.add(frame.runId)
          void refreshMissingOnce()
          return
        }
        const next = applyOnceFrame(pageSession.state, frame)
        if (next === pageSession.state) return
        pageSession.state = next
        if (frame.kind === 'end') {
          const focused = listPaneRef.current?.ownerDocument.activeElement
          if (focused?.closest('.rd-row, .rd-menu') && focused.closest('.rd-float-panel')) returnFocus.current = true
          pageSession.notices = pageSession.notices.filter(item => item.configId !== frame.runId)
          if (pageSession.selectedRunId === frame.runId) correctSelection()
        }
        bump()
      }
      const reportGeneration = useCallback((runSeq, kind, frame) => {
        const id = pageSession.openLogRunId
        if (id === null || frame.runId !== id || !Number.isInteger(runSeq)) return
        if (isOnceRunId(id)) return receiveOnce(frame)
        const before = pageSession.state.runs
        const current = before.find(run => run.runId === id)
        if (!current || current.runSeq > runSeq) return
        // 高代的输出或终结仅推进代次，日志按新代重开；只有同代终结能删除记录。
        const switched = current.runSeq !== runSeq
        const update = switched && kind !== 'state' ? { kind: 'state', runId: id, runSeq } : frame
        const next = applyRunFrame(before, update)
        if (next === before) return
        noteRunFrame(update)
        pageSession.state = { ...pageSession.state, runs: next }
        if (switched) {
          pageSession.dropSelected?.()
          if (pageSession.runsReady === true) pageSession.requestReplay?.()
        } else correctSelection()
        bump()
      }, [])
      const reload = useCallback(async (boundWorkspace = null, { clearFeedback = true, probe = false, rejectToken = pageSession.rejectToken } = {}) => {
        if (!onceRefresh.active) return
        beforeTerminal.clear()
        pageSession.rowDrag?.cancel()
        pageSession.menu = null
        if (pageSession.editorScan !== null && pageSession.editorScan !== undefined) {
          pageSession.editorScan = null
          renderEditorOverlayRef.current()
        }
        // 会话号与读取序号一起捕获:序号会被新一轮 apply 复位,单看序号挡不住跨会话碰撞
        const generation = pageGeneration
        const token = ++pageSession.readToken
        const priorRuns = pageSession.state.runsLoaded ? pageSession.state.runs : badgeRuns.current ?? []
        const readFrames = beginRunRead()
        let onceRead
        const current = () => onceRefresh.active && generation === pageGeneration && token === pageSession.readToken
        setBusy(true)
        try {
          const probeTarget = readTargetWorkspace()
          const probed = boundWorkspace === null ? probeTarget : { target: boundWorkspace, hint: { workspaceId: boundWorkspace.workspaceId ?? boundWorkspace.id, title: boundWorkspace.title } }
          if (generation !== pageGeneration) return
          const hinted = boundWorkspace ?? probed.target ?? (probeTarget.target === null ? pageSession.hostWorkspace : null)
          const target = hinted === null ? null : { id: hinted.workspaceId ?? hinted.id, path: hinted.path, title: hinted.title }
          // 绑定读取只更新看板内容，不把编辑器的工作区当作宿主当前会话。
          if (boundWorkspace === null) pageSession.hostWorkspace = target === null ? null : { ...target, workspaceId: target.id, staleRefresh: pageSession.hostWorkspace?.staleRefresh === true }
          const plan = planTargetRead({ target, loaded: pageSession.state.loaded })
          if (plan.action !== 'read') {
            const sequence = ++runReads.current.issued
            if (!pageSession.runsReady && !pageSession.state.loaded) onceRefresh.loading = onceRead = {}
            const body = pageSession.state.loaded === null ? await panelRead('/runs') : null
            if (current()) {
              if (channelUnavailable(body)) return
              const globalRuns = body === null && pageSession.state.loaded ? null : checkedRuns(body, probed.hint, readFrames, sequence)
              pageSession.state = applyReadResult(pageSession.state, { target: probed.target, scan: null, runs: globalRuns })
              if (globalRuns?.ok) {
                pageSession.state = { ...pageSession.state, runs: readFrames.reduce(applyRunFrame, pageSession.state.runs) }
                pageSession.runsReady = true
                correctSelection()
                if (onceRead?.reconcile) pageSession.requestReplay()
              }
              confirmBadge(readFrames, globalRuns)
              bump()
            }
            return
          }
          const readId = probed.hint.workspaceId ?? target?.id ?? null
          onceRead = onceReads.begin(readId)
          onceRefresh.loading = onceRead
          // 仅展开与手动重载要求探测；先等当前工作区的探测结束，再读取运行快照。
          const scanSequence = ++scanReads.current.issued
          const scanBody = await panelRead(probe === true ? '/scan?probe=1' : '/scan', readId)
          if (current() === false || channelUnavailable(scanBody)) return
          // 扫描期间的帧可能比重连快照还早，不重放到随后发出的运行快照上。
          readFrames.length = 0
          const sequence = ++runReads.current.issued
          const [runsBody, settingsBody] = await Promise.all([
            panelRead('/runs', readId),
            panelRead('/settings'),
          ])
          if (current() === false || channelUnavailable(runsBody) || channelUnavailable(settingsBody)) return
          const settingsCorrupted = settingsBody?.code === 'store/corrupted' && settingsBody.store === 'settings'
          const settingsPath = settingsCorrupted && typeof settingsBody.path === 'string' && settingsBody.path !== ''
            ? settingsBody.path
            : null
          const readSettings = settingsBody?.ok === true || settingsCorrupted
          const runs = checkedRuns(runsBody, { workspaceId: readId, title: target?.title ?? null }, readFrames, sequence)
          const keepScan = scanSequence < scanReads.current.applied && sameLoaded(target)
          if (!keepScan) scanReads.current.applied = scanSequence
          const scan = keepScan ? null : readScanResponse(scanBody, { workspaceId: readId, title: target?.title ?? null })
          const beforeMerge = pageSession.state.runs
          const next = keepScan ? applyRunsResult(pageSession.state, runs) : applyReadResult(pageSession.state, {
            target,
            scan: { ...scan, ...(readSettings ? { settingsCorrupted, settingsPath } : {}) },
            runs,
          })
          if (pageSession.state.loaded?.id !== next.loaded?.id || pageSession.state.loaded?.path !== next.loaded?.path) cancelOnceRefresh()
          // 首读中断时队列可能从无到有，必须对账完整快照（含临时任务）。切区已做过全局对账，只补目标区临时任务。
          const reconcileRuns = onceRead.reconcile && !pageSession.runsReady
          if (onceRead.reconcile && !reconcileRuns && next.loaded?.id === readId) onceRefresh.reconcile = true
          mergeOnce(onceRead, next, runsBody, scanBody)
          if (runs) pageSession.state = { ...pageSession.state, runs: readFrames.reduce(applyRunFrame, pageSession.state.runs) }
          settleDisplay(scan, priorRuns, beforeMerge)
          confirmBadge(readFrames, runs)
          if (isOnceRunId(pageSession.selectedRunId) || (pageSession.state.loadState === 'ok' && !pageSession.state.targetUnreachable)) correctSelection()
          // 重新读取只丢弃已经不成立的结束提示,不补发(需求第 2 节)
          pageSession.endNotices = pruneEndNotices(pageSession.endNotices, {
            runs: pageSession.state.runs,
            loadedPath: pageSession.state.loaded?.path ?? null,
          })
          // 动作未受理时刷新只核对记录，操作反馈留到另一次重新读取
          if (clearFeedback === true) pageSession.notices = boundWorkspace ? pageSession.notices.filter(item => item.kind === 'clearDeleted') : []
          else pageSession.notices = pageSession.notices.filter(item => item.kind === 'reject' && item.rejectId !== rejectToken)
          if (clearFeedback === true || pageSession.rejectToken === rejectToken) pageSession.rejected = null
          pageSession.runsReady = true
          pageSession.logOpen = openLogClearFailure(openLogReset(pageSession.logOpen))
          if (reconcileRuns) pageSession.requestReplay()
          bump()
        } finally {
          if (onceRefresh.loading === onceRead) onceRefresh.loading = null
          onceReads.cancel(onceRead)
          finishRunRead(readFrames)
          if (current()) setBusy(false)
        }
      }, [])
      // 完整扫描是配置列表的基准。增量中新见的记录先补取显示摘要；失败和在途都不是删除证据。
      function settleDisplay(scan, priorRuns, beforeMerge) {
        const { loaded, runs, configs } = pageSession.state
        if (!loaded) return
        // /scan 在读配置之后才探测运行。只有发起扫描前已有的编号可据此确认删除。
        const full = scan?.ok && scan.workspace
        const known = new Set((full ? priorRuns : beforeMerge).map(run => run.runId))
        const listed = new Set(configs.map(config => config.configId))
        const ids = new Set()
        for (const run of runs) {
          if (run.workspace === loaded.path && !known.has(run.runId) && !run.configLabel && !listed.has(run.configId)) ids.add(run.runId)
        }
        if (full) {
          for (const id of displayRows.keys()) if (!ids.has(id)) displayRows.delete(id)
          for (const id of displayReads.keys()) if (!ids.has(id)) displayReads.delete(id)
        }
        readMissingDisplay(runs, ids)
      }
      function readMissingDisplay(records, ids) {
        const { loaded, configs } = pageSession.state
        if (!loaded) return
        // 重连或计数校准也会收到删除时冻结的名称；它比已有摘要和在途请求更新。
        for (const { runId, configLabel } of records) {
          if (configLabel) {
            displayRows.delete(runId)
            displayReads.delete(runId)
          }
        }
        if (!ids.size) return
        const known = new Set(configs.map(config => config.configId))
        for (const { workspace, runId, configId, configLabel } of records) {
          if (!ids.has(runId) || workspace !== loaded.path || !configId || configLabel || known.has(configId)
            || isOnceRunId(runId) || displayRows.has(runId) || displayReads.get(runId)) continue
          const request = Symbol()
          displayReads.set(runId, request)
          void fetchJson(`/runs/${encodeURIComponent(runId)}/display`, {}, loaded.id).catch(() => null).then(result => {
            if (displayReads.get(runId) !== request) return
            displayReads.delete(runId)
            if (!onceRefresh.active || !sameLoaded(loaded)
              || !pageSession.state.runs.some(run => run.runId === runId && run.configId === configId && run.workspace === workspace)) return
            if (result?.ok && (result.config === null || result.config?.configId === configId)) displayRows.set(runId, result.config)
            else displayReads.set(runId, null)
            bump()
          })
        }
      }
      useEffect(() => {
        let disconnected = false
        let retryAfter = 0
        let backoff = RUN_COUNTS_INTERVAL_MS
        // 帧处理时维护结束提示:需要当前异常态、开关与配置,所以从页面会话现值取
        const noteEndNotice = (frame, before, next) => {
          const state = pageSession.state
          const prior = beforeTerminal.get(frame.runId)
          if (prior && frame.runSeq >= prior.runSeq) beforeTerminal.delete(frame.runId)
          const anomaly = anomalyOf({
            storeCorrupted: state.storeCorrupted,
            loadFailure: state.loadFailure,
            targetUnreachable: state.targetUnreachable,
            notWritable: state.notWritable,
          })
          const step = endNoticeStep({
            frame,
            before: prior?.runSeq === frame.runSeq && CONFIRMED_TERMINAL.has(frame.state) ? [prior] : before,
            next,
            configOf: (configId) => state.configs.find((config) => config.configId === configId)
              ?? next.map((run) => pageSession.displayRows?.get(run.runId))
                .find((config) => config?.configId === configId) ?? null,
            showHidden: pageSession.list.showHidden === true,
            anomaly,
            loadedPath: pageSession.state.loaded?.path ?? null,
            notices: pageSession.endNotices,
            shown: pageSession.endShown,
          })
          if (step === null) return
          pageSession.endNotices = step.notices
          pageSession.endShown = step.shown
        }
        onCounts.current = async snapshot => {
          badgeRead.current = null
          badgeRuns.current = snapshot.ok ? snapshot.runs : null
          queuedCounts.current = !!replayRequest.current || [...pendingRunReads.values()].some(Boolean)
          if (snapshot.ok && queuedCounts.current) reconcileBufferedFrames(snapshot)
          if (queuedCounts.current || pageSession.state.staleError === 'subprocess-unavailable') return
          const state = pageSession.state
          if (!snapshot.ok) {
            if (!state.storeCorrupted) {
              pageSession.state = applyRunsResult(state, { corrupted: true })
              bump()
            }
            return
          }
          if (countsMatch(state, snapshot)) {
            retryAfter = 0
            backoff = RUN_COUNTS_INTERVAL_MS
            return
          }
          if (Date.now() < retryAfter) return
          // 公共通知不依赖状态流是否连通。只有列表确有差异或不可信时才补读。
          const read = await replayRuns(++pageSession.replayToken, true)
          if (read?.ok === false) {
            backoff = Math.min(backoff * 2, 8 * RUN_COUNTS_INTERVAL_MS)
            retryAfter = Date.now() + backoff
          }
        }
        const close = openFrameStream(() => frameStreamUrl({}), {
          frame: (frame) => {
            if (!acceptsOnGlobal(frame)) return
            if (isOnceRunId(frame.runId)) return receiveOnce(frame)
            noteRunFrame(frame)
            if (pageSession.replayPending === true) {
              pageSession.replayResidue.push(frame)
              return
            }
            const before = pageSession.state.runs
            const next = applyRunFrame(before, frame)
            pageSession.state = { ...pageSession.state, runs: next }
            if (frame.kind === 'state' && (displayReads.has(frame.runId) || !before.some(run => run.runId === frame.runId))) {
              readMissingDisplay(next, new Set([frame.runId]))
            }
            noteEndNotice(frame, before, next)
            if (next !== before) correctSelection()
            bump()
          },
          error: () => {
            disconnected = true
            beforeTerminal.clear()
            replayRequest.current?.abort()
            pageSession.replayPending = pageSession.runsReady === true
            pageSession.replayToken += 1
            pageSession.cancelSelectedRecovery?.()
            pageSession.dropSelected?.()
            if (pageSession.replayPending === true) bump()
          },
          open: () => {
            const reconnecting = disconnected && pageSession.runsReady === true
            // 首次读取未结束时没有重放；切区期间重放的也仍是旧区。新列表落地时补齐这段断线窗口。
            const loading = onceRefresh.loading
            if (disconnected && loading && (!reconnecting || loading.workspaceId !== pageSession.state.loaded?.id)) {
              loading.reconcile = true
            }
            disconnected = false
            retryAfter = 0
            backoff = RUN_COUNTS_INTERVAL_MS
            if (reconnecting === false) return
            void replayRuns(++pageSession.replayToken)
          }
        })
        return () => {
          close()
          onCounts.current = null
          badgeRead.current = null
          replayRequest.current?.abort()
          pageSession.replayToken += 1
          pageSession.replayPending = false
          pageSession.replayResidue = []
        }
      }, [])
      const replayRef = useRef(null)
      pageSession.requestReplay = () => { void replayRef.current?.(++pageSession.replayToken) }
      const replayRuns = useCallback(async (token, calibrating = false) => {
        const loaded = pageSession.state.loaded
        const readToken = pageSession.readToken
        // 与读取序号同理:重放序号会在新一轮 apply 复位,必须再按会话号判一次
        const generation = pageGeneration
        const current = () => generation === pageGeneration && token === pageSession.replayToken
        if (current() === false) return
        // 在线校准不关闭选中流，也不阻塞增量；断线重放才需要拦住日志与列表帧。
        const readFrames = calibrating ? beginRunRead() : null
        if (!calibrating) {
          // 同号可能先升代再清理。旧连接只结算明确的删除，不把旧状态带进下一次重放。
          const frames = pageSession.replayResidue
          if (frames.length) {
            const runs = pageSession.state.runs
            const seq = new Map(runs.map(run => [run.runId, run.runSeq]))
            const cleared = new Set()
            for (const frame of frames) {
              if (frame.kind === 'state' && frame.runSeq > seq.get(frame.runId)) seq.set(frame.runId, frame.runSeq)
              if (frame.reason === 'cleared' && frame.runSeq === seq.get(frame.runId)) cleared.add(frame.runId)
            }
            if (cleared.size) pageSession.state = { ...pageSession.state, runs: runs.filter(run => !cleared.has(run.runId)) }
            pageSession.replayResidue = frames.filter(frame => frame.kind === 'end' && frame.reason === 'cleared')
          }
          pageSession.replayPending = true
        }
        const onceRead = loaded && onceReads.begin(loaded.id)
        replayRequest.current?.abort()
        const request = replayRequest.current = new AbortController()
        badgeRead.current = request
        const sequence = ++runReads.current.issued
        if (!calibrating) runReads.current.replay = sequence
        const body = await panelRead('/runs', loaded?.id, request)
        if (replayRequest.current === request) replayRequest.current = null
        // 本轮校准失败时继续遵守补读退避，不用在途重复通知立刻重试。
        if (calibrating && current() && !body?.ok && badgeRuns.current) queuedCounts.current = false
        finishRunRead(readFrames)
        if (!current() || (calibrating && (readToken !== pageSession.readToken || !sameLoaded(loaded)))) return onceReads.cancel(onceRead)
        if (!calibrating) {
          pageSession.replayPending = false
          pageSession.replayGate = {}
        }
        const residue = readFrames ?? pageSession.replayResidue.splice(0)
        const read = checkedRuns(body, { workspaceId: loaded?.id, title: loaded?.title }, residue, sequence)
        const older = new Map(pageSession.state.runs.map(run => [run.runId, run]))
        if (!read) onceReads.cancel(onceRead)
        else if (onceRead) mergeOnce(onceRead, pageSession.state, body)
        if (read?.ok === true) {
          pageSession.runsReady = true
          const pendingEnds = new Map(beforeTerminal)
          beforeTerminal.clear()
          pageSession.state = applyRunsResult(pageSession.state, { ...read, runs: read.runs.map(record => {
            const live = older.get(record.runId)
            // 校准可能先于在线终态帧。只保留同一代次的前态供该帧判断，补读本身不发提示。
            const prior = pendingEnds.get(record.runId) ?? live
            if (calibrating && !pageSession.replayPending && prior && prior.runSeq === record.runSeq
                && !CONFIRMED_TERMINAL.has(prior.state) && CONFIRMED_TERMINAL.has(record.state)) {
              beforeTerminal.set(record.runId, prior)
            }
            return Number.isInteger(live?.runSeq) && live.runSeq > (record.runSeq ?? 0) ? live : record
          }) })
          // 重放也算一种重新读取:只丢弃已经不成立的结束提示,不补发
          pageSession.endNotices = pruneEndNotices(pageSession.endNotices, {
            runs: pageSession.state.runs,
            loadedPath: pageSession.state.loaded?.path ?? null,
          })
        } else pageSession.state = applyRunsResult(pageSession.state, read)
        for (const frame of residue) {
          pageSession.state = { ...pageSession.state, runs: applyRunFrame(pageSession.state.runs, frame) }
        }
        const missing = new Set(pageSession.state.runs.filter(run => !older.has(run.runId) || displayReads.has(run.runId)).map(run => run.runId))
        readMissingDisplay(pageSession.state.runs, missing)
        confirmBadge(request, read)
        if (read?.ok || residue.length) correctSelection()
        bump()
        if (read && !read.superseded) return read
      }, [])
      replayRef.current = replayRuns
      useEffect(() => {
        void reloadRef.current(null, { probe: true })
        const sessionList = pageSession.sessions?.list
        const workspaceList = pageSession.workspaces?.list
        if (typeof sessionList?.subscribe !== 'function') return undefined
        const follow = () => {
          const watched = readTargetWorkspace().target
          pageSession.hostWorkspace = watched === null ? null : { ...watched, workspaceId: watched.id, staleRefresh: pageSession.hostWorkspace?.staleRefresh === true }
          // 宿主会话切换时,面板同步目标工作区(无工作区时清空目标,不覆盖已加载列表)
          pageSession.state = { ...pageSession.state, targetWorkspace: watched }
          bump()
        }
        const offSession = sessionList.subscribe(follow)
        const offWorkspace = workspaceList?.subscribe?.(follow)
        return () => {
          offSession?.()
          offWorkspace?.()
        }
      }, [])
      function channelUnavailable(body) {
        if (body?.ok !== false || body.reason !== 'subprocess-unavailable') return false
        pageSession.state = { ...pageSession.state, notice: body.message, staleError: body.reason }
        bump()
        return true
      }
      const reloadRef = useRef(reload)
      reloadRef.current = reload
      const moreRef = useRef(null)
      useEffect(() => {
        const dismiss = event => {
          const more = moreRef.current
          if (!more?.open) return
          if (event.type === 'keydown') {
            if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
            event.preventDefault()
            event.stopPropagation()
            more.querySelector('summary').focus()
          } else if (more.contains(event.target)) return
          more.open = false
        }
        const events = ['pointerdown', 'focusin', 'keydown']
        for (const name of events) document.addEventListener(name, dismiss, true)
        return () => { for (const name of events) document.removeEventListener(name, dismiss, true) }
      }, [])
      // 面板收起再展开算新的页面会话:结束提示与「已提示过的记录」清空
      useEffect(() => {
        pageSession.endNotices = []
        pageSession.endShown = new Set()
        pageSession.endExpanded = false
      }, [])
      const hostSwitched = hostSwitchNotice({ state, hostWorkspace: pageSession.hostWorkspace }) !== null
      const refreshHint = hostSwitched || pageSession.hostWorkspace?.staleRefresh === true
      const collapsedOf = (unit) => {
        if (unit.meta?.ephemeral === true) return pageSession.list.ephemeralCollapsed.has(unit.group)
        const workspace = unit.meta?.workspace ?? null
        if (workspace !== null && workspace !== state.loaded?.path) {
          return pageSession.list.wsCollapsed.get(workspace)?.has(unit.group) === true
        }
        return unit.meta?.collapsed === true
      }
      const toggleGroup = async (unit) => {
        const workspace = unit.meta?.workspace ?? state.loaded?.path ?? null
        const next = collapsedOf(unit) === false
        if (unit.meta?.ephemeral === true) {
          const ephemeralCollapsed = new Set(pageSession.list.ephemeralCollapsed)
          if (next) ephemeralCollapsed.add(unit.group)
          else ephemeralCollapsed.delete(unit.group)
          pageSession.list = { ...pageSession.list, ephemeralCollapsed }
          bump()
          return
        }
        if (workspace !== state.loaded?.path) {
          const set = new Set(pageSession.list.wsCollapsed.get(workspace) ?? [])
          if (next) set.add(unit.group)
          else set.delete(unit.group)
          const wsCollapsed = new Map(pageSession.list.wsCollapsed)
          wsCollapsed.set(workspace, set)
          pageSession.list = { ...pageSession.list, wsCollapsed }
          bump()
          return
        }
        // 分组折叠要写配置文件，不可写时不发请求。
        if (grayReasonsOf({ anomaly }).plan !== null) return
        const generation = pageGeneration
        const queues = pageSession.groupWriteQueue
        const queue = queues.get(workspace) ?? Promise.resolve()
        const task = queue.then(() => {
          if (generation === pageGeneration && sameLoaded(state.loaded)) return writeGroupCollapsed(workspace, unit.group, next)
        })
        queues.set(workspace, task.catch(() => {}))
        await task
      }
      const writeGroupCollapsed = async (workspace, name, collapsed) => {
        const loadedId = state.loaded?.id ?? null
        const before = pageSession.state.groups.find((group) => group.name === name)?.collapsed === true
        const applyLocal = (value) => {
          pageSession.state = {
            ...pageSession.state,
            groups: pageSession.state.groups.map((group) => group.name === name ? { ...group, collapsed: value } : group),
          }
          bump()
        }
        const pending = pageSession.groupWriteBusy
        pending.add(`${workspace}:${name}`)
        applyLocal(collapsed)
        const optimistic = pageSession.state.groups.find(group => group.name === name)
        let body
        try {
          body = await fetchJson('/groups', {
            method: 'PATCH',
            body: JSON.stringify({ name, collapsed, expectedRevision: pageSession.state.revision ?? undefined })
          }, loadedId)
        } catch (error) {
          body = { ok: false, code: 'network', reason: String(error?.message ?? error) }
        } finally {
          pending.delete(`${workspace}:${name}`)
        }
        if (pending !== pageSession.groupWriteBusy || !sameLoaded(state.loaded)) return
        if (!optimistic || !pageSession.state.groups.includes(optimistic)) return bump()
        if (body?.ok === true) {
          pageSession.state = {
            ...pageSession.state,
            groups: pageSession.state.groups.map((group) => group.name === name ? { ...group, collapsed: body.group?.collapsed === true } : group),
            revision: typeof body.revision === 'number' ? body.revision : pageSession.state.revision,
            staleError: null,
          }
          bump()
          return
        }
        pageSession.state = {
          ...pageSession.state,
          groups: pageSession.state.groups.map((group) => group.name === name ? { ...group, collapsed: before } : group),
          staleError: body?.reason ?? body?.code ?? 'config/invalid',
        }
        pushNotice(listText.undo(undoTextOf(body)))
        bump()
      }
      const openEditorScanRef = useRef(null)
      // 扫描与导入沿用编辑器入口的禁用口径:有草稿、只读或写入中都不发起
      const skippedCountOf = (value) => Array.isArray(value)
        ? value.length
        : typeof value === 'number' && value > 0 ? Math.floor(value) : 0
      const runEditorScan = async ({ keepPrevious = false } = {}) => {
        const current = pageSession.editorState
        if (current === null || current.dirty === true || current.readOnly === true || pageSession.editorBusy === true) return
        if (pageSession.editorScan?.loading === true || pageSession.editorScan?.busy === true) return
        const bound = current.boundWorkspace
        if (!bound) return
        const generation = pageGeneration
        const previous = pageSession.editorScan
        const filter = keepPrevious === true && typeof previous?.filter === 'string' ? previous.filter : ''
        const scan = { loading: true, result: null, selected: new Set(), busy: false, error: null, notice: null, filter, progress: null }
        pageSession.editorScan = scan
        renderEditorOverlayRef.current()
        let result
        try {
          result = await fetchScanJson('/configs/scan', { method: 'POST' }, bound.id, (progress) => {
            if (generation !== pageGeneration || pageSession.editorScan !== scan) return
            const latest = pageSession.editorState
            if (latest === null || latest.boundWorkspace?.id !== bound.id) return
            scan.progress = progress
            renderEditorOverlayRef.current()
          })
        } catch (error) {
          result = { ok: false, code: 'network', reason: String(error?.message ?? error) }
        }
        if (generation !== pageGeneration || pageSession.editorScan !== scan) return
        const latest = pageSession.editorState
        if (latest === null || latest.boundWorkspace?.id !== bound.id) {
          pageSession.editorScan = null
          renderEditorOverlayRef.current()
          return
        }
        const selectedKeys = keepPrevious === true
          ? selectedKeysAfterRescan(previous?.result ?? null, previous?.selected ?? null, result)
          : defaultSelectedKeys(result)
        const retryFailed = keepPrevious === true && previous?.result !== null && previous?.result !== undefined
        pageSession.editorScan = result?.ok === true
          ? { ...scan, loading: false, progress: null, result, selected: new Set(selectedKeys), error: null, notice: null }
          : {
            ...scan,
            loading: false,
            progress: null,
            result: retryFailed ? previous.result : null,
            selected: new Set(retryFailed ? previous.selected ?? [] : []),
            error: retryFailed ? scanRetryFailureText(result) : scanFailureText(result),
            notice: null,
          }
        renderEditorOverlayRef.current()
      }
      const openEditorScan = () => runEditorScan()
      const rescanEditorScan = () => runEditorScan({ keepPrevious: true })
      openEditorScanRef.current = openEditorScan
      const closeEditorScan = () => {
        const scan = pageSession.editorScan
        if (scan === null || scan === undefined || scan.busy === true) return
        pageSession.editorScan = null
        renderEditorOverlayRef.current()
      }
      const toggleEditorScan = (key, checked) => {
        const scan = pageSession.editorScan
        if (scan === null || scan === undefined || scan.loading === true || scan.busy === true) return
        if (typeof key !== 'string' || key === '') return
        if (!(scan.result?.suggestions ?? []).some(item => item?.key === key && item.existing !== true)) return
        const selected = new Set(scan.selected ?? [])
        if (checked === true) selected.add(key)
        else selected.delete(key)
        pageSession.editorScan = { ...scan, selected, notice: null }
        renderEditorOverlayRef.current()
      }
      const toggleAllEditorScan = (checked) => {
        const scan = pageSession.editorScan
        if (scan === null || scan === undefined || scan.loading === true || scan.busy === true) return
        const keys = scanVisibleSelectableKeys(scan.result, scan.filter)
        if (keys.length === 0) return
        const selected = new Set(scan.selected ?? [])
        for (const key of keys) {
          if (checked === true) selected.add(key)
          else selected.delete(key)
        }
        pageSession.editorScan = { ...scan, selected, notice: null }
        renderEditorOverlayRef.current()
      }
      const toggleGroupEditorScan = (keys, checked) => {
        const scan = pageSession.editorScan
        if (scan === null || scan === undefined || scan.loading === true || scan.busy === true) return
        if (!Array.isArray(keys)) return
        const selectable = new Set(scanSelectableKeys(scan.result))
        const selected = new Set(scan.selected ?? [])
        const targets = new Set()
        for (const key of keys) {
          if (typeof key !== 'string' || key === '' || targets.has(key) || !selectable.has(key)) continue
          targets.add(key)
        }
        if (targets.size === 0) return
        for (const key of targets) {
          if (checked === true) selected.add(key)
          else selected.delete(key)
        }
        pageSession.editorScan = { ...scan, selected, notice: null }
        renderEditorOverlayRef.current()
      }
      const filterEditorScan = (value) => {
        const scan = pageSession.editorScan
        if (scan === null || scan === undefined || scan.loading === true || scan.busy === true) return
        const filter = typeof value === 'string' ? value : ''
        if (scan.filter === filter) return
        pageSession.editorScan = { ...scan, filter }
        renderEditorOverlayRef.current()
      }
      const importEditorScan = async () => {
        const scan = pageSession.editorScan
        const current = pageSession.editorState
        if (scan === null || scan === undefined || scan.loading === true || scan.busy === true) return
        if (current === null || current.readOnly === true || pageSession.editorBusy === true) return
        const bound = current.boundWorkspace
        if (!bound) return
        const selectable = new Set((scan.result?.suggestions ?? [])
          .filter(item => item !== null && typeof item === 'object' && typeof item.key === 'string' && item.existing !== true)
          .map(item => item.key))
        const keys = [...(scan.selected ?? [])].filter(key => selectable.has(key))
        if (keys.length === 0) return
        const generation = pageGeneration
        const busyScan = { ...scan, busy: true, error: null, notice: null }
        pageSession.editorScan = busyScan
        renderEditorOverlayRef.current()
        let result
        try {
          result = await fetchJson('/configs/import', { method: 'POST', body: JSON.stringify({ keys }) }, bound.id)
        } catch (error) {
          result = { ok: false, code: 'network', reason: String(error?.message ?? error) }
        }
        if (generation !== pageGeneration || pageSession.editorScan !== busyScan) return
        const latest = pageSession.editorState
        if (latest === null || latest.boundWorkspace?.id !== bound.id) {
          pageSession.editorScan = null
          renderEditorOverlayRef.current()
          return
        }
        const added = typeof result?.added === 'number' && result.added > 0 ? Math.floor(result.added) : 0
        let replaced = null
        if (added > 0) {
          const configIds = Array.isArray(result?.configIds) ? result.configIds : []
          const configId = typeof configIds[0] === 'string' ? configIds[0] : undefined
          let opened = null
          try {
            opened = await editorHalf.openConfigEditor({
              entry: 'manage',
              configId,
              request: (path, init) => fetchJson(path, init, bound.id),
            })
          } catch {
            opened = null
          }
          if (generation !== pageGeneration || pageSession.editorScan !== busyScan) return
          const after = pageSession.editorState
          if (after === null || after.boundWorkspace?.id !== bound.id) {
            pageSession.editorScan = null
            renderEditorOverlayRef.current()
            return
          }
          if (opened?.ok === true) replaced = { ...opened.state, boundWorkspace: bound }
        }
        if (result?.ok === true) {
          if (added > 0) {
            if (replaced !== null) {
              pageSession.editorState = { ...replaced, importSuccess: added }
              pageSession.editorScan = null
            } else {
              pageSession.editorScan = { ...busyScan, busy: false, error: `已添加 ${added} 个运行配置，但重新打开编辑器失败，请重新打开编辑器` }
            }
            renderEditorOverlayRef.current()
            return
          }
          const skipped = skippedCountOf(result?.skipped)
          pageSession.editorScan = { ...busyScan, busy: false, notice: skipped > 0 ? `没有新增配置，已跳过 ${skipped} 条` : '没有新增配置' }
          renderEditorOverlayRef.current()
          return
        }
        if (replaced !== null) pageSession.editorState = replaced
        pageSession.editorScan = { ...busyScan, busy: false, error: scanImportFailureText(result) }
        renderEditorOverlayRef.current()
      }
      const renderEditorOverlayRef = useRef(() => {
      })
      const switchEditorDraft = id => {
        const now = pageSession.editorState
        if (!now || pageSession.editorBusy || (now.readOnly && id === NEW_DRAFT_KEY)) return
        pageSession.editorState = editorHalf.switchDraft(now, id)
        renderEditorOverlayRef.current()
      }
      renderEditorOverlayRef.current = () => {
        const host = pageSession.editorHost
        const current = pageSession.editorState
        if (host === null || host === undefined) return
        if (current === null) {
          disposeEditor()
          returnFocus.current = true
          bump()
          return
        }
        if (pageSession.editorRoot === null) {
          try {
            pageSession.editorRoot = ReactDOMClient.createRoot(host)
          } catch {
            return
          }
        }
        pageSession.editorRoot.render(h(EditorView, {
          state: current,
          busy: pageSession.editorBusy === true,
          scan: pageSession.editorScan,
          onScanOpen: () => void openEditorScan(),
          onScanRescan: () => void rescanEditorScan(),
          onScanClose: closeEditorScan,
          onScanToggle: toggleEditorScan,
          onScanToggleAll: toggleAllEditorScan,
          onScanGroupToggle: toggleGroupEditorScan,
          onScanFilter: filterEditorScan,
          onScanImport: () => void importEditorScan(),
          onProjectMapping: body => fetchJson('/editor/project', { method: 'POST', body: JSON.stringify(body) }, current.boundWorkspace.id),
          onRefreshCatalog: async () => {
            const generation = pageGeneration
            const payload = await fetchJson('/editor', undefined, current.boundWorkspace.id)
            const latest = pageSession.editorState
            if (generation !== pageGeneration || !latest || latest.boundWorkspace !== current.boundWorkspace) return
            if (!payload?.ok || payload.settingsCorrupted) throw new Error('无法读取运行环境')
            // 只换候选目录，不重新打开编辑器或移动草稿的磁盘基线。
            pageSession.editorState = { ...latest, targets: payload.targets ?? [], sdks: payload.sdks ?? [], sdkProfiles: payload.sdkProfiles ?? [], settingsCorrupted: false }
            renderEditorOverlayRef.current()
          },
          onCreate: () => switchEditorDraft(NEW_DRAFT_KEY),
          onDelete: deleteEditorConfig,
          onEdit: (configId, patch) => {
            const now = pageSession.editorState
            if (!now || pageSession.editorBusy || now.readOnly) return
            pageSession.editorState = editorHalf.editDraft(now, configId, patch)
            renderEditorOverlayRef.current()
          },
          onSelect: switchEditorDraft,
          onSave: (action, nextId) => void submitEditorSave(action, nextId),
          onReorder: (source, target, after) => {
            const now = pageSession.editorState
            if (source === target || now?.drafts.get(source)?.configId == null || now.drafts.get(target)?.configId == null) return
            const ids = [...now.drafts.keys()].filter(id => id !== source)
            ids.splice(ids.indexOf(target) + Number(after), 0, source)
            pageSession.editorState = editorHalf.orderDrafts(now, ids)
            pageSession.editorRenderQueued = false
            renderEditorOverlayRef.current()
          },
          onCancel: () => {
            const now = pageSession.editorState
            if (now === null) return
            const cancelled = editorHalf.cancelEditing(now).state
            if ((cancelled.drafts?.size ?? 0) === 0) {
              void closeEditorRef.current()
              return
            }
            pageSession.editorState = { ...cancelled, boundWorkspace: now.boundWorkspace }
            scheduleOverlayRender()
          },
          onDuplicate: (configId) => void duplicateConfig(configId),
          onOverwrite: () => void submitEditorSave(null, current.banner?.review?.nextId, true),
          onReload: () => {
            const now = pageSession.editorState
            if (now === null) return
            const bound = now.boundWorkspace ?? null
            pageSession.editorState = null
            pageSession.editorScan = null
            renderEditorOverlayRef.current()
            if (bound !== null) void reloadRef.current(bound)
          },
          onReselect: () => {
            const now = pageSession.editorState
            if (now === null) return
            pageSession.editorState = editorHalf.reselectDraft({ ...now, saveError: { kind: 'field', parameter: 'configId' } })
            scheduleOverlayRender()
          },
          onClose: () => void closeEditorRef.current(),
        }))
      }
      const overlayQueuedRef = useRef(false)
      const scheduleOverlayRender = () => {
        if (overlayQueuedRef.current) return
        overlayQueuedRef.current = true
        void Promise.resolve().then(() => {
          overlayQueuedRef.current = false
          renderEditorOverlayRef.current()
        })
      }
      const closeEditorRef = useRef(() => {
      })
      const closeEditorAfterWrite = async (bound, generation, selection) => {
        if (generation !== pageGeneration) return
        const plan = closedEditorPlan({
          workspace: bound,
          reachable: true,
          hostWorkspace: pageSession.hostWorkspace,
          loadedWorkspace: pageSession.state.loaded
        })
        if (plan.read !== true) return
        await reloadRef.current(plan.workspace)
        if (generation !== pageGeneration || !sameLoaded(bound)) return
        if (selection?.configId && pageSession.state.configs.some(config => config.configId === selection.configId)) {
          pageSession.selectedWorkspacePath = bound.path
          pageSession.selectedConfigId = selection.configId
          pageSession.selectedRunId = null
          correctSelection()
        }
        bump()
      }
      const submitEditorSave = async (action, nextId = null, overwrite = false) => {
        let current = pageSession.editorState
        const bound = current?.boundWorkspace ?? null
        if (current === null || bound === null || current.readOnly || pageSession.editorBusy) return
        const generation = pageGeneration
        const request = (path, init) => fetchJson(path, init, bound.id)
        pageSession.editorBusy = true
        renderEditorOverlayRef.current()
        try {
          const result = overwrite
            ? await editorHalf.submitOverwrite({ state: current, request })
            : await editorHalf.submitSave({ state: current, action, request })
          if (generation !== pageGeneration) return
          if (result.ok !== true) {
            const failure = result.failure ?? result.result ?? null
            if (failure?.kind === 'conflict' && overwrite) {
              pageSession.editorState = editorHalf.applyOverwriteConflict(current, failure)
              return
            }
            const failed = editorHalf.applySaveFailure(current, failure)
            if (failure?.kind === 'conflict') {
              const reviewed = await editorHalf.reviewConflictForOverwrite({ state: failed, request, action, nextId })
              if (generation !== pageGeneration) return
              if (!reviewed.ok) {
                pageSession.editorState = editorHalf.applySaveFailure(failed, {
                  kind: 'internal', text: reviewed.reason ?? '保存失败，请重新加载后再试。',
                })
                return
              }
              pageSession.editorState = reviewed.state
              return
            }
            pageSession.editorState = failed
            return
          }
          if (nextId !== null) {
            // 保存回执不含完整基准，不能把下一次修改建立在旧任务快照上。
            const opened = await editorHalf.openConfigEditor({
              entry: nextId === NEW_DRAFT_KEY ? 'toolbar' : 'manage', configId: nextId, request,
            }).catch(() => null)
            if (generation !== pageGeneration) return
            if (!opened?.ok || !isEditorBase(opened.state.base) || opened.state.selectedId !== nextId) {
              pageSession.editorState = editorHalf.applySaveFailure({ ...current, readOnly: true, dirty: false, draftDirty: false }, {
                kind: 'internal', text: '当前配置已保存，但无法切换。请关闭并重新打开编辑器。',
              })
              return
            }
            pageSession.editorState = { ...opened.state, boundWorkspace: bound, cleanupNotice: current.cleanupNotice }
            return
          }
          pageSession.editorState = null
          pageSession.editorScan = null
          await closeEditorAfterWrite(bound, generation, result.selection)
        } catch {
          if (generation !== pageGeneration || !pageSession.editorState) return
          pageSession.editorState = editorHalf.applySaveFailure(current, { kind: 'internal', text: '保存失败，请检查连接后重试。' })
        } finally {
          if (generation === pageGeneration) {
            pageSession.editorBusy = false
            renderEditorOverlayRef.current()
          }
        }
      }
      const deleteEditorConfig = async (id) => {
        const current = pageSession.editorState
        const host = pageSession.editorHost
        const bound = current?.boundWorkspace
        const draft = current?.drafts.get(id)
        if (!bound || !draft || current.selectedId !== id || current.readOnly || pageSession.editorBusy) return '当前配置不能删除'
        const generation = pageGeneration
        pageSession.editorBusy = true
        renderEditorOverlayRef.current()
        try {
          let result = null
          if (draft.configId != null) {
            const params = new URLSearchParams({ configId: draft.configId, editor: 'true' })
            if (Number.isInteger(current.revision)) params.set('expectedRevision', String(current.revision))
            result = await fetchJson(`/configs?${params}`, { method: 'DELETE', body: JSON.stringify({ base: current.base }) }, bound.id)
              if (generation !== pageGeneration) return null
              if (result?.ok !== true) {
                const failure = saveFailureOf(result)
                if (failure.kind === 'inconsistent') {
                  const latest = pageSession.editorState
                  if (pageSession.editorHost === host && latest?.boundWorkspace === bound && latest.selectedId === id) {
                    pageSession.editorState = editorHalf.applySaveFailure({ ...latest, readOnly: true }, failure)
                  }
                  return null
                }
                if (['config/conflict', 'config/externally-modified'].includes(result?.code)) return '配置已在其他地方修改，未删除。请重新打开编辑器后再试。'
              return `删除失败：${result?.detail || result?.reason || result?.code || '请重试'}`
            }
          }
          // 上传设置刷新只替换环境目录，仍属于同一编辑器和同一删除目标。
          const latest = pageSession.editorState
          if (pageSession.editorHost !== host || latest?.boundWorkspace !== bound || latest.selectedId !== id) return null
          const drafts = new Map(latest.drafts)
          const index = [...drafts.keys()].indexOf(id)
          drafts.delete(id)
          if (drafts.size === 0) drafts.set(NEW_DRAFT_KEY, newDraft())
          const selectedId = [...drafts.keys()][Math.min(index, drafts.size - 1)]
          const orders = latest.orders?.filter(item => item.configId !== id)
          let cleanupNotice = latest.cleanupNotice
          if (result?.cleanupFailures?.length) {
            const failures = result.cleanupFailures.map(item => {
              if (item.runId) {
                const live = pageSession.state.runs.find(run => run.runId === item.runId && run.workspace === bound.path && run.configId === draft.configId)
                const batch = !pageSession.onlyIssues && !pageSession.state.runsFailed && isConfirmedTerminal(live?.state)
                const hint = batch ? '也可在看板「更多」中选择「清理已删除配置」。' : ''
                return `${item.runId}（${cleanupFailureReason(item)}）。请用 runner_run 的 run.clear 指定该运行编号并确认清理。${hint}`
              }
              const query = new URLSearchParams({ configId: item.configId ?? draft.configId, confirm: 'true' })
              return `上次运行（归档不可读）。修复归档存储后，在原工作区调用 runner_run，action="run.clear"，query="${query}"，不传 id。`
            })
            cleanupNotice = `配置已删除，以下运行记录未清理：${failures.join(' ')}`
            pushNotice(cleanupNotice, { kind: 'clearDeleted' })
          }
          pageSession.editorState = {
            ...latest, drafts, selectedId, orders, draftDirty: false, dirty: Boolean(orders?.length), cleanupNotice,
            mode: drafts.get(selectedId).configId == null ? 'create' : 'edit',
            configs: latest.configs.filter(item => item.configId !== id), saveError: null, banner: null,
            revision: result?.revision ?? latest.revision, base: result?.base ?? latest.base,
          }
          return null
        } catch (error) {
          return `删除失败：${error?.message || '请重试'}`
        } finally {
          if (generation === pageGeneration) {
            pageSession.editorBusy = false
            renderEditorOverlayRef.current()
          }
        }
      }
      const duplicateConfig = async (configId) => {
        const current = pageSession.editorState
        const bound = current?.boundWorkspace ?? null
        if (!bound || current.readOnly || pageSession.editorBusy) return
        const generation = pageGeneration
        pageSession.editorBusy = true
        renderEditorOverlayRef.current()
        try {
          const result = await editorHalf.submitDuplicate({
            state: current,
            configId,
            request: (path, init) => fetchJson(path, init, bound.id)
          })
          if (generation !== pageGeneration) return
          if (result.ok !== true) {
            pageSession.editorState = editorHalf.applySaveFailure(result.readOnly ? { ...current, readOnly: true } : current, result.failure)
            return
          }
          pageSession.editorState = afterDuplicate(current, result.result)
        } finally {
          // 旧一轮回来时不能清新会话的忙碌标记,也不能替它重绘
          if (generation === pageGeneration) {
            pageSession.editorBusy = false
            renderEditorOverlayRef.current()
          }
        }
      }
      const openEditor = useCallback(async (entry, configId) => {
        const loaded = pageSession.state.loaded
        if (loaded === null || pageSession.editorBusy || pageSession.editorState) return
        const generation = pageGeneration
        const opening = new AbortController()
        pageSession.editorOpening = opening
        pageSession.editorScan = null
        pageSession.editorBusy = true
        bump()
        try {
          const opened = await editorHalf.openConfigEditor({
            entry: entry === 'row' ? 'manage' : entry,
            configId,
            request: path => fetchJson(path, { signal: opening.signal }, loaded.id)
              .catch(() => ({ ok: false, code: 'editor/open-failed' }))
          })
          if (generation !== pageGeneration || opening.signal.aborted || !sameLoaded(loaded)) return
          if (opened.ok !== true) {
            if (channelUnavailable(opened)) return
            pushNotice('无法读取运行配置，请重新加载工作区后重试。')
            pageSession.state = { ...pageSession.state, staleError: opened.reason ?? opened.code ?? 'editor/open-failed' }
            return
          }
          // 顶部管理入口可默认打开首行，行菜单只能打开指定配置。
          if (entry === 'row' && opened.state.selectedId !== configId) {
            pushNotice('配置已不存在，请重新加载工作区。')
            return
          }
          const doc = globalThis.document
          if (doc !== undefined) editorHalf.ensureEditorStyle(doc)
          const host = pageSession.editorHost ?? editorHalf.mountOverlay(doc)
          pageSession.editorHost = host
          pageSession.editorState = { ...opened.state, boundWorkspace: loaded }
        } finally {
          // 旧一轮回来时不能清新会话的忙碌标记,也不能替它重绘
          if (generation === pageGeneration && pageSession.editorOpening === opening) {
            pageSession.editorOpening = null
            pageSession.editorBusy = false
            renderEditorOverlayRef.current()
            bump()
          }
        }
      }, [])
      const closeEditor = useCallback(async () => {
        const opened = pageSession.editorState
        pageSession.editorState = null
        pageSession.editorScan = null
        renderEditorOverlayRef.current()
        if (opened === null) return
        const plan = closedEditorPlan({
          workspace: opened.boundWorkspace ?? null,
          reachable: true,
          hostWorkspace: pageSession.hostWorkspace,
          loadedWorkspace: pageSession.state.loaded
        })
        if (plan.read !== true) return
        await reloadRef.current(plan.workspace)
        bump()
      }, [])
      closeEditorRef.current = closeEditor
      // ---------- 行操作 ----------
      // 记录级操作被拒不改变选择与日志,只把原因记在发起对象上并给列表区一条反馈;
      // 写盘类操作失败即回滚显示,列表区显示「本次操作已撤销」和原因。
      const pushNotice = (text3, meta = {}) => {
        const item = { kind: meta.kind ?? 'event', configId: meta.configId ?? null, text: text3, ...(meta.rejectId ? { rejectId: meta.rejectId } : {}) }
        const current = pageSession.notices ?? []
        // 事件型按文本合并(同一条显示着时不再重复);被拒原因型按配置去重,新的覆盖旧的
        const kept = current.filter((old) => {
          if (item.kind === 'reject') return !(old.kind === 'reject' && old.configId === item.configId)
          return old.kind === 'reject' || old.text !== item.text
        })
        pageSession.notices = [...kept, item]
      }
      const reject = ({ configId, label }, result) => {
        const current = pageSession.state.loaded
        pageSession.rejected = { ...rejectOf({ configId, label, result }), workspacePath: current?.path ?? null }
        pageSession.rejectToken = (pageSession.rejectToken ?? 0) + 1
        const name = label ?? configId ?? null
        pushNotice(
          name === null ? `运行被拒：${pageSession.rejected.text}` : `${name} 的运行被拒：${pageSession.rejected.text}`,
          { kind: 'reject', configId: configId ?? null, rejectId: pageSession.rejectToken }
        )
      }
      const sameLoaded = (before) => before === null ? pageSession.state.loaded === null :
        pageSession.state.loaded?.id === before.id && pageSession.state.loaded?.path === before.path
      // 当前记录按用户确认的清理范围提交，null 指没有上次运行；单独清历史或临时任务不带此字段。
      const archiveOf = record => record.archiveRunId ?? record.previous?.runId ?? null
      const deleteRun = (runId, workspaceId, expectedArchiveRunId) => fetchJson(`/runs/${encodeURIComponent(runId)}`, {
        method: 'DELETE', body: JSON.stringify({ confirm: true, expectedArchiveRunId }),
      }, workspaceId)
      const clearOnce = async ({ runId, workspace }) => {
        const record = findOnce(pageSession.state, runId)
        const pending = pageSession.clearingOnce
        if (!sameLoaded(workspace) || !CONFIRMED_TERMINAL.has(record?.state) || pending.has(runId)) return bump()
        pending.add(runId)
        bump()
        const result = await deleteRun(runId, workspace.id).catch(error => error.status
          ? { code: 'http', status: error.status } : { code: 'network' })
        pending.delete(runId)
        if (pending !== pageSession.clearingOnce || !sameLoaded(workspace)) return
        if (result?.ok === true) {
          receiveOnce({ kind: 'end', reason: 'cleared', runId, runSeq: record.runSeq })
        } else if (findOnce(pageSession.state, runId)) {
          pageSession.notices = pageSession.notices.filter(item => item.configId !== runId)
          pushNotice(`清理日志失败：${cleanupFailureReason(result)}，请重试。`, { configId: runId })
          bump()
        }
      }
      const fetchBoth = async (before) => Promise.all([
        panelRead('/runs', before?.id),
        before && panelRead('/scan', before.id),
      ])
      // 记录操作后的全局快照也要合入在途帧。无工作区时不读取配置。
      const rowRead = useRef(0)
      const settleRows = async (before, { reread = false, rejectToken = pageSession.rejectToken } = {}) => {
        if (!onceRefresh.active) return
        const generation = pageGeneration
        const readToken = pageSession.readToken
        const token = ++rowRead.current
        const scanSequence = ++scanReads.current.issued
        const onceRead = before && onceReads.begin(before.id)
        const priorRuns = pageSession.state.runs
        const readFrames = beginRunRead()
        const sequence = ++runReads.current.issued
        const [runsBody, scanBody] = await fetchBoth(before)
        finishRunRead(readFrames)
        if (!onceRefresh.active || generation !== pageGeneration || !sameLoaded(before) || readToken !== pageSession.readToken || token !== rowRead.current) {
          return onceReads.cancel(onceRead)
        }
        const hint = { workspaceId: before?.id, title: before?.title }
        const runs = checkedRuns(runsBody, hint, readFrames, sequence)
        const scan = before && readScanResponse(scanBody, hint)
        const current = pageSession.state
        // 旧区仍可停止任务；其回读不能清掉切换目标的损坏提示，也不能把列表切换到其他工作区。
        const applyScan = scan && scanSequence >= scanReads.current.applied && sameLoaded(current.target) && (!scan.workspace || sameLoaded(scan.workspace))
        if (applyScan) scanReads.current.applied = scanSequence
        const next = applyScan
          ? applyReadResult(current, { target: current.target, scan, runs })
          : applyRunsResult(current, runs)
        if (runs?.ok === true) {
          const byId = new Map(current.runs.map(run => [run.runId, run]))
          const snapshot = runs.runs.map(record => {
            const live = byId.get(record.runId)
            return Number.isInteger(live?.runSeq) && live.runSeq > (record.runSeq ?? 0) ? live : record
          })
          next.runs = readFrames.reduce(applyRunFrame, snapshot)
        }
        if (onceRead) mergeOnce(onceRead, next, runsBody, scanBody)
        else pageSession.state = next
        settleDisplay(applyScan ? scan : null, priorRuns, current.runs)
        confirmBadge(readFrames, runs)
        if (reread === true) {
          pageSession.notices = pageSession.notices.filter(item => item.kind === 'reject' && item.rejectId !== rejectToken)
          if (pageSession.rejectToken === rejectToken) pageSession.rejected = null
        }
        pageSession.endNotices = pruneEndNotices(pageSession.endNotices, {
          runs: pageSession.state.runs,
          loadedPath: pageSession.state.loaded?.path ?? null,
        })
        correctSelection()
        bump()
      }
      const runAction = async (action, args = {}) => {
        const before = pageSession.state.loaded
        const revision = pageSession.state.revision
        const readToken = pageSession.readToken
        const rejectToken = pageSession.rejectToken
        const cancellingRestart = action === 'restart' && args.cancelRestart === true
        if (before === null && !cancellingRestart && !['stop', 'abandon', 'clear'].includes(action)) return { ok: false, code: 'workspace/unavailable' }
        const generation = pageGeneration
        if (action === 'stop') {
          pendingStops.set(args.runId, args)
          bump()
        } else setBusy(true)
        try {
          let result = null
          let startFrames
          if (action === 'start') {
            // 等待启动回执时也要接收校准，不能把提交操作当成运行列表读取。
            startFrames = beginRunRead({ snapshot: false })
            try {
              result = await fetchJson('/runs', { method: 'POST', body: JSON.stringify({ configId: args.configId }) }, before.id)
            } finally {
              pendingRunReads.delete(startFrames)
            }
          } else if (action === 'restart') {
            // 重启回执只预告新编号。退出前仍由旧实例接受控制，按状态帧或快照切换。
            result = await fetchJson(`/runs/${encodeURIComponent(args.runId)}/restart`, { method: 'POST', body: JSON.stringify({ cancelRestart: cancellingRestart }) }, before?.id)
          } else if (action === 'stop') {
            result = await fetchJson(`/runs/${encodeURIComponent(args.runId)}/stop`, { method: 'POST', body: JSON.stringify({ force: args.force === true }) }, before?.id)
          } else if (action === 'abandon') {
            result = await fetchJson(`/runs/${encodeURIComponent(args.runId)}/abandon`, { method: 'POST', body: JSON.stringify({ confirm: true }) }, before?.id)
          } else if (action === 'clear') {
            result = await deleteRun(args.runId, args.workspaceId ?? before?.id, args.expectedArchiveRunId)
          } else if (action === 'setMeta') {
            result = await fetchJson('/configs/meta', {
              method: 'PATCH',
              body: JSON.stringify({ configId: args.configId, patch: args.patch, expectedRevision: pageSession.state.revision ?? undefined })
            }, before.id)
          } else if (action === 'setGroup') {
            result = await fetchJson('/configs/group', {
              method: 'PATCH',
              body: JSON.stringify({ configId: args.configId, group: args.group ?? null, expectedRevision: args.expectedRevision ?? pageSession.state.revision ?? undefined })
            }, before.id)
          } else if (action === 'setOrder') {
            result = await fetchJson('/configs/order', {
              method: 'POST',
              body: JSON.stringify(args)
            }, before.id)
          } else if (action === 'createGroup') {
            result = await fetchJson('/groups', {
              method: 'POST',
              body: JSON.stringify({ name: args.name, expectedRevision: pageSession.state.revision ?? undefined })
            }, before.id)
          } else if (action === 'removeGroup') {
            result = await fetchJson(`/groups?name=${encodeURIComponent(args.name)}${pageSession.state.revision === null ? '' : `&expectedRevision=${pageSession.state.revision}`}`, { method: 'DELETE' }, before.id)
          }
          if (generation !== pageGeneration || !sameLoaded(before) || (action === 'stop' && pendingStops.get(args.runId) !== args)) return result
          const reassign = action === 'setMeta' || action === 'setOrder' || action === 'removeGroup'
          if (reassign && result?.ok === true && readToken === pageSession.readToken && pageSession.state.revision === revision) {
            const current = pageSession.state
            const patch = action === 'setOrder' ? applyOrderBatch(current, args)
              : action === 'removeGroup' ? { groups: current.groups.filter(group => group.name !== args.name) }
                : { configs: current.configs.map(item => item.configId === args.configId ? { ...item, ...args.patch } : item) }
            pageSession.state = { ...current, ...patch, revision: result.revision ?? revision }
            correctSelection()
            bump()
          }
          if (result?.ok !== true) {
            if (channelUnavailable(result)) return result
            if (WRITE_ACTIONS.has(action) === false) {
              reject({ configId: args.configId, label: args.label }, result ?? { code: 'internal' })
            }
            bump()
            return result
          }
          // 受理回包可晚于排队取消、下一次启动或主命令拉起，不能覆盖已经收到的实况。
          if (startFrames && typeof result.runId === 'string') {
            const configId = args.configId
            const runs = pageSession.state.runs
            const live = runs.find(run => run.workspace === before.path && run.configId === configId)
            if (!live || (live.runId === args.runId && live.runId !== result.runId)) {
              const accepted = { runId: result.runId, configId, workspace: before.path, state: result.state,
                runSeq: result.runSeq, cleared: result.cleared, logOriginUnknown: true }
              const records = startFrames.filter(frame => frame.runId === result.runId).reduce(applyRunFrame, [accepted])
              pageSession.state = { ...pageSession.state, runs: [...runs.filter(run => run !== live), ...records] }
            }
            pageSession.selectedWorkspacePath = before.path
            pageSession.selectedRunId = result.runId
            pageSession.selectedConfigId = configId
            pageSession.rejected = null
            correctSelection()
            bump()
          }
          const rowAction = action === 'start' || action === 'restart' || action === 'stop' || action === 'abandon' || action === 'clear'
          const reread = action === 'createGroup' || action === 'setGroup'
          if (rowAction) await settleRows(before, { reread: true, rejectToken })
          if (reread || (!rowAction && reassign === false)) {
            if (reread) await reloadRef.current(before)
            else await reloadRef.current(null, { clearFeedback: result?.ok === true, rejectToken })
          }
          return result
        } catch (error) {
          if (generation === pageGeneration && sameLoaded(before) && !WRITE_ACTIONS.has(action) && (action !== 'stop' || pendingStops.get(args.runId) === args)) {
            reject({ configId: args.configId, label: args.label }, { code: 'network', reason: String(error?.message ?? error) })
            bump()
          }
          return { ok: false, code: 'network' }
        } finally {
          if (action === 'stop') {
            if (pendingStops.get(args.runId) === args) pendingStops.delete(args.runId)
            if (generation === pageGeneration) bump()
          } else if (generation === pageGeneration) setBusy(false)
        }
      }
      // 写盘类操作:失败时该次操作回滚显示并给「本次操作已撤销」
      const WRITE_ACTIONS = new Set(['setMeta', 'setGroup', 'setOrder', 'createGroup', 'removeGroup'])
      const commitConfig = async (action, args) => {
        const generation = pageGeneration
        const before = pageSession.state.loaded
        const readToken = pageSession.readToken
        const result = await runAction(action, args)
        if (result?.ok !== true && WRITE_ACTIONS.has(action) && generation === pageGeneration
          && before !== null && sameLoaded(before) && readToken === pageSession.readToken) {
          pushNotice(listText.undo(undoTextOf(result)))
          bump()
        }
        return result
      }
      // 复核最新配置与记录中仍可清理的孤儿;清理接口不校验配置归属,校验与 DELETE 之间
      // 仍有其他会话恢复配置的极小窗口,故每条 DELETE 前都重新读取一次
      const readClearableOrphans = async (before, generation) => {
        const [runsBody, scanBody] = await fetchBoth(before)
        if (generation !== pageGeneration || !sameLoaded(before)) return { kind: 'stale-workspace' }
        const runs = readRunsResponse(runsBody, { workspaceId: before.id, title: before.title })
        if (runs.ok !== true) {
          return { kind: 'unreadable', result: { code: runs.corrupted === true ? 'store/corrupted' : 'state/read-failed' } }
        }
        const scan = readScanResponse(scanBody, { workspaceId: before.id, title: before.title })
        if (scan.ok !== true || scan.workspace === null || scan.workspace.id !== before.id || scan.workspace.path !== before.path) {
          return { kind: 'unreadable', result: { code: scan.corrupted === true ? 'config/corrupted' : 'state/read-failed' } }
        }
        const orphans = listPlanOf({
          loaded: before,
          configs: scan.configs,
          runs: runs.runs,
          anomaly: ANOMALY.NONE,
          list: pageSession.list,
          selected: null,
        }).orphans
        return { kind: 'ok', archives: clearableArchives(orphans) }
      }
      function clearableArchives(orphans) {
        const archives = new Map()
        for (const { record } of orphans) {
          if (CONFIRMED_TERMINAL.has(record.state)) archives.set(record.runId, archiveOf(record))
        }
        return archives
      }
      // 已删除配置的批量清理:逐条复用单条记录清理接口,结束后统一对账
      const clearDeletedConfigs = async (confirm) => {
        const generation = pageGeneration
        const before = pageSession.state.loaded
        if (before === null || !sameLoaded(confirm.workspace)) {
          pushNotice(listText.clearDeletedSwitched)
          bump()
          return
        }
        const runIds = [...confirm.archives.keys()]
        if (runIds.length === 0) return
        returnFocus.current = true
        setBusy(true)
        try {
          let cleared = 0
          let failed = 0
          let failure = null
          const replaceNotice = (text) => {
            pageSession.notices = (pageSession.notices ?? []).filter((item) => item.kind !== 'clearDeleted')
            if (text !== null) pushNotice(text, { kind: 'clearDeleted' })
          }
          const preflight = await readClearableOrphans(before, generation)
          if (preflight.kind === 'stale-workspace') return
          if (preflight.kind === 'unreadable') {
            await settleRows(before)
            if (generation !== pageGeneration || !sameLoaded(before)) return
            replaceNotice(clearDeletedFailureText({ cleared: 0, failed: runIds.length, result: preflight.result }))
            bump()
            return
          }
          if (runIds.some(runId => preflight.archives.get(runId) !== confirm.archives.get(runId))) {
            await settleRows(before)
            if (generation !== pageGeneration || !sameLoaded(before)) return
            replaceNotice(listText.clearDeletedStateChanged)
            bump()
            return
          }
          for (let index = 0; index < runIds.length; index += 1) {
            const runId = runIds[index]
            if (index > 0) {
              const check = await readClearableOrphans(before, generation)
              if (check.kind === 'stale-workspace') return
              if (check.kind === 'unreadable' || check.archives.get(runId) !== confirm.archives.get(runId)) {
                failed = runIds.length - cleared
                failure = failure ?? (check.kind === 'unreadable' ? check.result : { reason: 'not-clearable' })
                break
              }
            }
            try {
              const result = await deleteRun(runId, before.id, confirm.archives.get(runId))
              if (generation !== pageGeneration) return
              if (result?.ok === true || result?.code === 'run/not-found') {
                cleared += 1
                continue
              }
              failed += 1
              failure = failure ?? result
            } catch (error) {
              failed += 1
              failure = failure ?? (Number.isInteger(error?.status)
                ? { code: 'http', status: error.status, reason: `HTTP ${error.status}` }
                : { code: 'network', reason: String(error?.message ?? error) })
            }
          }
          if (generation !== pageGeneration || !sameLoaded(before)) return
          await settleRows(before)
          if (generation !== pageGeneration || !sameLoaded(before)) return
          replaceNotice(failed > 0 ? clearDeletedFailureText({ cleared, failed, result: failure }) : null)
          bump()
        } finally {
          if (generation === pageGeneration) setBusy(false)
        }
      }
      // 批量放弃:逐条复用单条放弃接口,先核对当前状态,结束后统一对账
      const batchAbandonTasks = async (confirm) => {
        const generation = pageGeneration
        const before = pageSession.state.loaded
        if (before === null || !sameLoaded(confirm.workspace)) {
          pushNotice(listText.batchAbandonSwitched)
          bump()
          return
        }
        const selectedIds = confirm.selected instanceof Set ? confirm.selected : new Set()
        const choices = (confirm.choices ?? []).filter(choice => selectedIds.has(choice.id))
        if (choices.length === 0) return
        returnFocus.current = true
        setBusy(true)
        try {
          let abandoned = 0
          let failed = 0
          let failure = null
          const replaceNotice = (text) => {
            pageSession.notices = (pageSession.notices ?? []).filter(item => item.kind !== 'batchAbandon')
            if (text !== null) pushNotice(text, { kind: 'batchAbandon' })
          }
          for (const choice of choices) {
            if (generation !== pageGeneration || !sameLoaded(before)) return
            const current = pageSession.state.runs.find(run => run.runId === choice.runId)
            if (current?.workspace !== choice.workspace || current?.configId !== choice.configId
              || current?.runSeq !== choice.runSeq || current?.state !== 'stop-unconfirmed-live') {
              failed += 1
              failure = failure ?? { code: 'run/abandon-rejected', reason: 'not-unconfirmed-live' }
              continue
            }
            try {
              const result = await fetchJson(`/runs/${encodeURIComponent(choice.runId)}/abandon`, {
                method: 'POST', body: JSON.stringify({ confirm: true }),
              }, before.id)
              if (generation !== pageGeneration) return
              if (result?.ok === true) {
                abandoned += 1
                continue
              }
              failed += 1
              failure = failure ?? result
            } catch (error) {
              failed += 1
              failure = failure ?? (Number.isInteger(error?.status)
                ? { code: 'http', status: error.status, reason: `HTTP ${error.status}` }
                : { code: 'network', reason: String(error?.message ?? error) })
            }
          }
          if (generation !== pageGeneration || !sameLoaded(before)) return
          await settleRows(before)
          if (generation !== pageGeneration || !sameLoaded(before)) return
          replaceNotice(batchAbandonResultText({ abandoned, failed, result: failure }))
          bump()
        } finally {
          if (generation === pageGeneration) setBusy(false)
        }
      }
      const cancelRestartForPanel = async (record, label) => {
        return await commitConfig('restart', { runId: record.runId, configId: record.configId, label, cancelRestart: true })
      }
      // 重读、重放和实时帧共用同一张选择表。只记住被选配置的展示名和归属，不跨工作区借用同 ID。
      function correctSelection() {
        const { workspacePath, runId, configId } = selectionOf(pageSession)
        const { runs, configs, loaded, storeCorrupted, loadState } = pageSession.state
        if (isOnceRunId(runId)) {
          if (!findOnce(pageSession.state, runId)) {
            pageSession.deepOpen = false
            pageSession.deepFrozen = null
            clearSelection()
          }
          return
        }
        if (storeCorrupted || (runId === null && configId === null)) return
        if (workspacePath === loaded?.path && loadState === 'ok') {
          rememberDisplay(workspacePath, configs.find(item => item.configId === configId))
        }
        const display = selectedDisplay()
        const next = nextSelection({
          workspacePath, runId, configId,
          runs: runs.filter(run => run.workspace === workspacePath),
          configIds: new Set(display ? [configId] : []),
        })
        if (next === null) return clearSelection()
        pageSession.selectedRunId = next.runId
        pageSession.selectedConfigId = next.configId
        pageSession.openLogRunId = next.runId === null ? `${IDLE_PREFIX}${next.configId}` : next.runId
      }
      function clearSelection() {
        pageSession.selectedWorkspacePath = null
        pageSession.selectedRunId = null
        pageSession.selectedConfigId = null
        pageSession.selectedDisplay = null
        pageSession.openLogRunId = null
      }
      function rememberDisplay(workspace, config) {
        pageSession.selectedDisplay = config ? { workspace, configId: config.configId, label: config.label ?? config.name ?? config.configId } : null
      }
      function selectedDisplay() {
        const entry = pageSession.selectedDisplay
        return entry?.workspace === pageSession.selectedWorkspacePath && entry?.configId === pageSession.selectedConfigId ? entry : null
      }
      // 点一行就是选中并打开日志;再点当前正选中的那一行不执行矩阵任何一行
      const selectRow = (row) => {
        const loaded = pageSession.state.loaded
        if (loaded === null && row.kind !== 'other') return
        // 其他工作区的行:它自己的记录按记录选,不改主列表的选择语义
        if (row.kind === 'other' && row.record !== null) {
          selectRecord(row.record)
          return
        }
        // 孤儿行:配置已删,configId 从记录上取
        const configId = row.config?.configId ?? row.record?.configId ?? null
        if (displayReads.has(row.record?.runId)) readMissingDisplay([row.record], new Set([row.record.runId]))
        const same = pageSession.selectedWorkspacePath === loaded.path
          && (row.record !== null
            ? pageSession.selectedRunId !== null && pageSession.selectedRunId === row.record.runId
            : pageSession.selectedRunId === null && pageSession.selectedConfigId === configId)
        if (same) return
        pageSession.selectedWorkspacePath = loaded.path
        pageSession.selectedConfigId = configId
        rememberDisplay(loaded.path, row.config)
        if (row.record !== null) {
          pageSession.selectedRunId = row.record.runId
          pageSession.openLogRunId = row.record.runId
        } else {
          pageSession.selectedRunId = null
          pageSession.openLogRunId = `${IDLE_PREFIX}${configId}`
        }
        pageSession.rejected = null
        bump()
      }
      // 菜单可以属于未选中的行。仅切换选择、实例消失或换代才使该行的打开反馈失效。
      const lastSelection = useRef(openLogGeneration)
      const selectedChanged = lastSelection.current !== openLogGeneration
      lastSelection.current = openLogGeneration
      if (pageSession.logOpenKey !== null && (selectedChanged || (!state.runs.some(run => run.runId === pageSession.logOpenKey && run.runSeq === pageSession.logOpenSeq)
        && !findOnce(state, pageSession.logOpenKey) && pageSession.logOpenKey !== previous?.runId))) {
        keepLogOpen(pageSession, null)
      }
      // 倒计时:armed 状态 3 秒内没有第二次点击就自动复位
      let logOpenDue = null
      if (typeof pageSession.logOpen?.armedAt === 'number' && pageSession.logOpen?.pending !== true) {
        const armedAt = pageSession.logOpen.armedAt
        if (openLogNow() - armedAt >= OPEN_LOG_ARM_MS) {
          pageSession.logOpen = openLogReset(pageSession.logOpen)
        } else {
          logOpenDue = armedAt + OPEN_LOG_ARM_MS
        }
      }
      const logOpenRecordId = logOpenDue === null ? null : pageSession.logOpenKey
      useEffect(() => {
        if (logOpenRecordId === null || logOpenDue === null) return undefined
        const wait = Math.max(0, logOpenDue - openLogNow())
        const timer = setTimeout(() => {
          if (pageSession.logOpenKey !== logOpenRecordId) return
          const state = pageSession.logOpen
          if (typeof state?.armedAt !== 'number' || state.armedAt !== logOpenDue - OPEN_LOG_ARM_MS) return
          pageSession.logOpen = openLogReset(state)
          bump()
        }, wait)
        return () => clearTimeout(timer)
      }, [logOpenRecordId, logOpenDue])

      // 仅在菜单需要时补齐实时到达的记录。迟到的响应不能改写新一代的归属或状态。
      const resolveMenuLog = async menu => {
        const { runId, runSeq } = menu.target.record
        const generation = pageGeneration
        const reply = readRunsResponse(await fetchJson('/runs').catch(() => null))
        if (generation !== pageGeneration || pageSession.menu !== menu) return
        const latest = pageSession.state.runs.find(run => run.runId === runId && run.runSeq === runSeq)
        const origin = reply.runs?.find(run => run.runId === runId && run.runSeq === runSeq)
        if (!latest || !origin?.logPath) {
          menu.target = { ...menu.target, record: { ...menu.target.record, logOriginFailed: true } }
        } else {
          const record = { ...latest, logOriginUnknown: false, remoteLog: origin.remoteLog === true, logPath: origin.logPath }
          pageSession.state = { ...pageSession.state, runs: pageSession.state.runs.map(item => item === latest ? record : item) }
          menu.target = { ...menu.target, record }
        }
        bump()
      }
      // 选择按配置跟随，菜单和确认只对打开时的工作区、实例和动作有效。
      function currentTarget(target, workspace) {
        if (target.kind === 'log') return target.generation === openLogGeneration
        if (!sameLoaded(workspace)) return false
        if (target.kind === 'group') return true
        const { record, config } = target
        const live = pageSession.state.runs
        if (target.kind === 'config' && !pageSession.state.configs.some(item => item.configId === config.configId)
          && pageSession.displayRows?.get(record?.runId)?.configId !== config.configId) return false
        if (!record) return !live.some(run => run.workspace === workspace?.path && run.configId === config?.configId)
        if (isOnceRunId(record.runId)) return !!findOnce(pageSession.state, record.runId)
        if (record.archived) return archived && previous.runId === record.runId && previous.runSeq === record.runSeq
        const run = live.find(item => item.runId === record.runId)
        return !!run && run.runSeq === record.runSeq && run.state === record.state && run.restartTransaction === record.restartTransaction
      }
      const menu = pageSession.menu
      const currentMenu = menu => currentTarget(menu.target, menu.workspace)
        && (menu.anomaly === undefined || menu.anomaly === anomalyOf(pageSession.state))
      if (menu && !currentMenu(menu)) {
        pageSession.menu = null
        keepLogOpen(pageSession, null)
      } else if (isOnceRunId(menu?.target.record?.runId)) {
        const menuRun = findOnce(state, menu.target.record.runId)
        menu.target.record = menuRun
        menu.items = rowMenuOf({ ephemeral: true, state: menuRun.state, clearing: pageSession.clearingOnce.has(menuRun.runId) }).map(guardAction)
      }
      function currentConfirm(confirm) {
        const current = pageSession.state
        if (confirm.kind === 'rebuildTasks') return current.target === confirm.boundWorkspace && current.loadFailure === 'tasks-file-missing'
        if (!sameLoaded(confirm.workspace)) return false
        if (current.runsFailed && ['clear', 'clearOnce', 'clearDeleted', 'batchAbandon', 'abandon'].includes(confirm.kind)) return false
        if (confirm.kind === 'batchAbandon') return current.storeCorrupted !== true
        if (confirm.kind === 'abandon') return currentTarget(confirm.row, confirm.workspace)
        if (confirm.kind === 'clearOnce') return !!findOnce(current, confirm.runId)
        if (confirm.kind === 'clear' && confirm.archived) return archived && previous.runId === confirm.runId && logWorkspaceId === confirm.workspaceId
        if (confirm.kind === 'clear') return current.runs.some(run => run.runId === confirm.runId
          && CONFIRMED_TERMINAL.has(run.state) && archiveOf(run) === confirm.expectedArchiveRunId)
        return true
      }
      if (pageSession.confirm && !currentConfirm(pageSession.confirm)) pageSession.confirm = null
      if (pageSession.deepOpen && pageSession.deepGeneration !== openLogGeneration) {
        pageSession.deepOpen = false
        pageSession.deepFrozen = null
      }
      const onLogFile = (row) => {
        const record = row.record ?? null
        const runId = record?.runId ?? null
        if (record?.logOriginUnknown || runId === null || typeof record?.logPath !== 'string' || record.logPath === '') return
        if (record.remoteLog) return copyText(record.logPath, '已复制远程日志路径')
        keepLogOpen(pageSession, runId)
        pageSession.logOpenSeq = record.runSeq
        const now = openLogNow()
        const state = pageSession.logOpen
        if (state?.armedAt !== null && state?.armedAt !== undefined && openLogExpired(state, now)) {
          pageSession.logOpen = openLogReset(state)
        }
        // 下一次点击:倒计时重新开始,旧的失败原因清掉
        const step = openLogClick(pageSession.logOpen, now)
        pageSession.logOpen = step.action === 'arm' ? openLogClearFailure(step.state) : step.state
        if (step.action !== 'open') {
          bump()
          return
        }
        // 第二次点击一经发出,这次打开不受之后的失焦、移出影响:结果按成败回写,不属于当前记录就丢掉
        const workspaceId = workspaceOf(record)
        const settle = (outcome) => {
          if (pageSession.logOpenKey === runId) pageSession.logOpen = openLogSettle(pageSession.logOpen, outcome)
          if (outcome.ok === false) pushNotice(outcome.reason)
          bump()
        }
        if (!workspaceId) return settle({ ok: false, reason: '所属工作区未注册，无法打开日志，请复制完整路径' })
        const path = `${API_PREFIX}/runs/${encodeURIComponent(runId)}/raw?${new URLSearchParams({ workspaceId })}`
        const opener = typeof window.open === 'function' ? window.open : null
        if (opener === null) {
          settle({ ok: false, reason: '宿主没有打开文件的能力,只能复制完整路径' })
          return
        }
        try {
          const opened = opener.call(window, path, '_blank')
          if (opened == null) return settle({ ok: false, reason: '新窗口被拦截，请允许弹窗或复制完整路径' })
        } catch {
          settle({ ok: false, reason: '宿主没有打开文件的能力,只能复制完整路径' })
          return
        }
        settle({ ok: true })
      }

      const selectRecord = (record) => {
        if (pageSession.selectedRunId === record.runId && pageSession.selectedWorkspacePath === record.workspace) return
        pageSession.selectedWorkspacePath = record.workspace
        pageSession.selectedConfigId = typeof record.configId === 'string' ? record.configId : null
        pageSession.selectedRunId = record.runId
        pageSession.openLogRunId = record.runId
        pageSession.rejected = null
        if (record.workspace !== pageSession.state.loaded?.path && record.configId) {
          // 清理先到时立即卸载旧日志，暂用记录摘要；改选再选也会产生新的摘要对象。
          rememberDisplay(record.workspace, { configId: record.configId, label: record.configLabel })
          const pending = selectedDisplay()
          const generation = pageGeneration
          void fetchJson(`/runs/${encodeURIComponent(record.runId)}/display`, {}, pageSession.state.loaded?.id).then(result => {
            if (generation !== pageGeneration || selectedDisplay() !== pending || pageSession.state.loaded?.path === record.workspace) return
            if (pageSession.selectedRunId !== null && pageSession.selectedRunId !== record.runId) return
            if (!result?.ok || (result.config !== null && result.config?.configId !== record.configId)) return
            rememberDisplay(record.workspace, result.config)
            correctSelection()
            bump()
          }).catch(() => {})
        } else {
          rememberDisplay(record.workspace, pageSession.state.configs.find(item => item.configId === record.configId))
        }
        bump()
      }
      // 结束提示的「查看详情」:选择切到这条记录、日志按打开流程加载、这一行临时显示,提示随之移除
      const viewEndNotice = (runId) => {
        const record = pageSession.state.runs.find((run) => run.runId === runId) ?? null
        pageSession.endNotices = dropEndNotice(pageSession.endNotices, runId)
        if (record !== null) selectRecord(record)
        bump()
      }
      const copyText = async (text, done) => {
        const generation = pageGeneration
        const copied = await writeClipboard(text)
        if (generation !== pageGeneration) return
        commonTools.toast.show(copied ? done : '复制失败，请允许访问剪贴板后重试', { kind: copied ? 'ok' : 'error' })
      }
      const copyPid = async (record) => {
        if (record === null || record === undefined) return
        const generation = pageGeneration
        let result = null
        try {
          result = await fetchJson(`/runs/${encodeURIComponent(record.runId)}/pid`, {}, workspaceOf(record))
        } catch {
          result = null
        }
        if (generation !== pageGeneration) return
        if (!Number.isInteger(result?.pid)) {
          commonTools.toast.show('没有可复制的 PID（仅本机运行中的任务提供）', { kind: 'warn' })
          return
        }
        return copyText(String(result.pid), '已复制 PID')
      }
      // ---------- 列表模型 ----------
      const rows = loadedRows(state)
      const knownConfigs = new Set(rows.configs.map(config => config.configId))
      const extra = rows.runs.map(run => pageSession.displayRows?.get(run.runId))
        .filter(config => config && !knownConfigs.has(config.configId))
      const displayConfigs = rows.configs.concat(extra)
      if (hostSwitched && pageSession.list.showHidden === true) {
        pageSession.list = { ...pageSession.list, showHidden: false }
      }
      const listSearchWorkspace = state.loaded === null ? null : `${state.loaded.id ?? ''}\n${state.loaded.path ?? ''}`
      if (pageSession.listSearchWorkspace !== listSearchWorkspace) {
        pageSession.listSearchWorkspace = listSearchWorkspace
        pageSession.listQuery = ''
        pageSession.onlyIssues = false
        pageSession.list = {
          ...pageSession.list,
          showHidden: false,
          ephemeralCollapsed: new Set(),
        }
      }
      const listQuery = typeof pageSession.listQuery === 'string' ? pageSession.listQuery : ''
      const setListQuery = (value) => {
        const next = typeof value === 'string' ? value : ''
        if (pageSession.listQuery === next) return
        pageSession.listQuery = next
        bump()
      }
      const clearListSearch = () => setListQuery('')
      const anomaly = anomalyOf({
        storeCorrupted: state.storeCorrupted,
        loadFailure: state.loadFailure,
        targetUnreachable: state.targetUnreachable,
        notWritable: state.notWritable,
      })
      // 读取失败提示:标题 + 具体原因 + 恢复入口(第 2/3/5 节)
      const readFailure = readFailureOf({ anomaly, loadFailure: state.loadFailure, detail: state.loadDetail, paths: state.loadPaths })
      // 记录传全局的那一份:listPlanOf 自己按已加载工作区路径分成主列表与「其他工作区」
      const plan = listPlanOf({
        loaded: state.loaded,
        configs: displayConfigs,
        runs: state.runs,
        anomaly,
        list: pageSession.list,
        selected: selectionOf(pageSession),
      })
      const orphanName = record => displayReads.has(record.runId)
        ? `${record.configLabel ?? record.configId}（配置状态未知）` : orphanLabelOf(record)
      const issueRows = issueRowsOf(plan, state.runs, state.loaded?.path, orphanName)
      const onlyIssues = pageSession.onlyIssues === true && !state.storeCorrupted
      // 搜索条不可用时不能暗中用旧查询过滤列表
      const showListSearch = !onlyIssues && state.loaded !== null
        && state.storeCorrupted === false
        && (displayConfigs.length > 0 || plan.orphans.length > 0)
      const listSearch = createListSearch(showListSearch ? listQuery : '')
      // 列表区顶部四类提示:固定顺序 异常态 → 计数 → 对账 → 操作反馈,同类 5 条上限与收纳
      const noticeAreas = noticeAreasOf({
        state,
        switchNotice: null,
        missingCount: plan.missingCount + (state.droppedCount ?? 0),
        feedback: pageSession.notices ?? [],
        readFailure,
      })
      const noticeExpanded = pageSession.noticeExpanded ?? new Map()
      const packedNotices = packNotices(noticeAreas.map((area) => ({ key: area.key, texts: area.items })), { expanded: noticeExpanded })
      const toggleNoticeArea = (key) => {
        const next = new Map(pageSession.noticeExpanded ?? new Map())
        if (next.get(key) === true) next.delete(key)
        else next.set(key, true)
        pageSession.noticeExpanded = next
        bump()
      }
      // 文件路径来自宿主文件系统，浏览器只能复制，不能作为网页地址打开。
      const readFailureDetailOpen = pageSession.readFailureDetailOpen === true
      const onReadFailureAction = (id) => {
        if (id === 'retry') {
          void reload()
          return
        }
        if (id === 'rebuild-tasks') {
          const boundWorkspace = state.target
          if (!boundWorkspace || state.loadFailure !== 'tasks-file-missing' || busy || pageSession.tasksRebuild) return
          pageSession.confirm = {
            kind: 'rebuildTasks',
            boundWorkspace,
            text: REBUILD_CONFIRM_TEXT,
            notes: [`工作区：${boundWorkspace.path}`],
            okText: '重建任务文件',
          }
          bump()
          return
        }
        if (id === 'list-detail') {
          pageSession.readFailureDetailOpen = pageSession.readFailureDetailOpen !== true
          bump()
          return
        }
        const paths = pageSession.state.loadPaths
        if (id === 'copy-files') void copyText([paths.tasks, paths.supplement].filter(Boolean).join('\n'), '已复制文件路径')
        if (id === 'copy-dir') void copyText(paths.workspace, '已复制工作区路径')
      }
      // 结束提示:位置在列表区顶部那四类提示的最下面,自己的收纳规则单独一套
      const endPacked = packEndNotices(pageSession.endNotices, { expanded: pageSession.endExpanded === true })
      const endToggle = pageSession.endNotices.length > 0 && (endPacked.expanded === true || endPacked.hiddenCount > 0)
      const logWorkspace = openLogRun?.workspace ?? pageSession.selectedWorkspacePath
      const foreignLog = logWorkspace !== null && logWorkspace !== state.loaded?.path
      // 空闲配置的详情必须取当前工作区最新完整配置；selectedDisplay 只保留标题摘要，
      // 不能用于 settings-corrupted / command-missing 等可运行性行。
      const idleLogConfig = isIdleRunId(pageSession.openLogRunId)
        ? (foreignLog
          ? selectedDisplay()
          : displayConfigs.find(config => config.configId === pageSession.selectedConfigId) ?? selectedDisplay())
        : null
      const openLogConfig = openLogRun === null || foreignLog ? null : displayConfigs.find((config) => config.configId === openLogRun.configId) ?? null
      const openLogLabel = openLogRun === null
        ? idleLogConfig?.label ?? null
        : openLogConfig?.label ?? (openLogRun.configLabel ?? openLogRun.configId ?? null)
      const columns = width >= LIST_MIN_WIDTH + LOG_MIN_WIDTH + SPLITTER_HEIGHT + 2
      const splitKey = columns ? 'columnSplit' : 'split'
      const usableWidth = width - SPLITTER_HEIGHT - 2
      const adjustSplit = (start, delta, height) => columns
        ? Math.max(LIST_MIN_WIDTH, Math.min(usableWidth - LOG_MIN_WIDTH, usableWidth * start / 100 + delta)) * 100 / usableWidth
        : splitDragOf(start, delta, height)
      const bodyHeight = Math.max(BODY_MIN_HEIGHT, height - PANEL_BAR_HEIGHT - 2 * PANEL_BORDER)
      const split = adjustSplit(pageSession[splitKey], 0, bodyHeight)
      const selectionHit = (record) =>
        record !== null && pageSession.selectedRunId !== null && pageSession.selectedRunId === record.runId

      // 这一行是不是当前选中的对象:记录行比 runId,配置行比 configId(都在各自工作区下)
      const selectedRowOf = (row) => {
        if (row.kind === 'other') return pageSession.selectedRunId !== null && pageSession.selectedRunId === row.record?.runId
        if (pageSession.selectedWorkspacePath !== state.loaded?.path) return false
        if (row.record !== null && row.record !== undefined) return pageSession.selectedRunId !== null && pageSession.selectedRunId === row.record.runId
        return pageSession.selectedRunId === null && pageSession.selectedConfigId !== null && pageSession.selectedConfigId === row.config?.configId
      }
      function guardAction(item) {
        return state.runsFailed && isRecordLevel(item.id) ? { ...item, enabled: false, title: '运行状态未知，请先重试读取' } : item
      }
      // 行的展示:标签、徽章、辅助标记、三个按钮、是否带原始日志图标
      const rowModelOf = (row) => {
        const state3 = row.record?.state ?? 'idle'
        const ephemeral = row.config?.ephemeral === true
        const gray = grayReasonsOf({ anomaly, belongsOther: row.kind === 'other' })
        const buttons = ephemeral || row.record?.archived || (archived && row.record === activeRun) ? [] : buttonTableOf({
          state: state3,
          gray,
          cancelRestart: row.record?.state === 'stopping' && row.record?.restartTransaction === 'stopping',
        }).map((button) => guardAction({ ...button, enabled: button.enabled && !busy && !stopPending(row.record) }))
        const hasRecord = row.record !== null && row.record !== undefined
        const logPath = String(row.record?.logPath ?? '')
        const isSelectedRun = pageSession.logOpenKey !== null && pageSession.logOpenKey === row.record?.runId
        const logOpen = (() => {
          if (row.record?.logOriginUnknown) {
            const label = row.record.logOriginFailed ? '路径不可用，请重新打开菜单' : '正在读取日志路径…'
            return { pending: true, label, title: label, aria: label }
          }
          if (row.record?.remoteLog) return { copyOnly: true, title: `复制远程日志路径：${logPath}`, aria: '复制远程日志路径' }
          const shape = logOpenButtonShape({ path: logPath, armed: isSelectedRun && openLogArmedOf(pageSession.logOpen, openLogNow()) })
          const failure = isSelectedRun ? pageSession.logOpen?.failure ?? null : null
          return {
            ...shape,
            armed: isSelectedRun && openLogArmedOf(pageSession.logOpen, openLogNow()),
            pending: isSelectedRun && pageSession.logOpen?.pending === true,
            failureTitle: failure === null ? null : failure.reason,
            failureText: failure === null ? null : `打不开原始日志文件：${failure.reason}`,
            pathCopyTitle: failure === null ? null : '复制完整路径',
          }
        })()
        return {
          ...row,
          selected: row.selected === true || selectedRowOf(row),
          record: row.record ?? null,
          labelTitle: row.config ? row.config.configId : row.record?.configId ?? '',
          hidden: row.hidden === true,
          badgeText: badgeTextOfRun(state3),
          unknown: state.runsFailed && !hasRecord,
          badgeClass: badgeClassOfRun(state3),
          // 辅助标记并进徽章文字之后,行上不再单列一格
          badge: true,
          aux: ephemeral ? listText.ephemeral : state.runsFailed && hasRecord ? '快照已过期' : readinessLabel(row.record),
          failureTitle: failureTitleOf(state3),
          queued: row.record?.queued === true,
          logWriteFailed: row.record?.logWriteFailed === true,
          hasRecord: hasRecord && isIdleRunId(row.record.runId) === false,
          logOpen,
          refuseText: pageSession.rejected !== null
            && pageSession.rejected.workspacePath === state.loaded?.path
            && pageSession.rejected.configId === (row.config?.configId ?? row.record?.configId)
            && row.selected === true
            ? pageSession.rejected.text
            : null,
          buttons,
        }
      }
      // 同一实例换日志时保留搜索偏好，新实例从空白搜索开始。
      const logSearch = useMemo(() => createSearchState(), [logId])
      const logTail = pageSession.openLogRunId === null ? [] : detailLinesOf({
        record: openLogRun,
        config: archived ? null : idleLogConfig ?? openLogConfig,
        label: openLogLabel,
        notes: archived || foreignLog ? [] : state.notes,
        rejected: archived || foreignLog ? null : pageSession.rejected,
        configDeleted: openLogRun !== null && !foreignLog && openLogConfig === null && !displayReads.has(activeRun?.runId),
        preparing: state.runs.find(run => run.preparing)?.preparing ?? null,
        settingsPath: foreignLog ? null : state.settingsPath,
      }).lines.filter(line => !['name', 'badge', 'vscode-diff', 'log-path'].includes(line.key))
      const openArchiveMenu = event => {
        if (!archived || !logWorkspaceId || busy) return
        event.preventDefault()
        const anchor = menuAnchor(event)
        if (moreRef.current) moreRef.current.open = false
        pageSession.menu = {
          ...anchor,
          items: [
            { id: 'copyRunId', text: listText.menu.copyRunId, enabled: true },
            guardAction({ id: 'clear', text: '清理上次运行', enabled: true }),
          ],
          workspace: state.loaded, target: { kind: 'archive', record: previous, label: openLogLabel },
        }
        bump()
      }
      const switchHistory = value => {
        pageSession.archiveId = value ? previous.runId : null
        pageSession.menu = null
        keepLogOpen(pageSession, null)
        bump()
      }
      const rowNodeOf = (row) => h(Row, {
        key: row.key ?? `row-${row.record?.runId ?? row.config?.configId}`,
        row: rowModelOf(row),
        onRowPointerDown: onlyIssues || listSearch.active || row.config?.ephemeral === true ? null : onRowPointerDown,
        suppressClick,
        onSelect: () => selectRow(row),
        onAction: onRowAction,
        onMenu: (event) => {
          if (archived && row.record === activeRun) return openArchiveMenu(event)
          if (busy || stopPending(row.record) || !currentTarget(row, state.loaded)) return
          // 打开模态框(行菜单)只复位倒计时,不清失败原因
          const reset = openLogResetCountdown(pageSession)
          if (reset !== pageSession.logOpen) pageSession.logOpen = reset
          pageSession.menu = {
            ...menuAnchor(event),
            items: rowMenuOf({
              kind: row.kind === 'config' && row.record ? 'record' : row.kind,
              state: row.record?.state ?? 'idle',
              hidden: row.config?.hidden === true,
              anomaly,
              belongsOther: row.kind === 'other',
              temp: row.temp === true,
              cancelRestart: row.record?.state === 'stopping' && row.record?.restartTransaction === 'stopping',
              ephemeral: row.config?.ephemeral === true,
            }).map(guardAction),
            groups: sequence.filter(unit => unit.kind === 'group' && unit.meta?.ephemeral !== true).map(unit => unit.meta),
            anomaly,
            workspace: state.loaded,
            target: row,
          }
          if (row.record?.logOriginUnknown) void resolveMenuLog(pageSession.menu)
          bump()
        },
      })
      // 记录级项点下去才把选择切到这一行;配置级项不改变选择
      const onRowAction = (row, button) => {
        if (pageSession.state.runsFailed || button?.enabled !== true || busy || stopPending(row.record) || !currentTarget(row, state.loaded)) return
        const record = row.record ?? null
        const configId = row.config?.configId ?? record?.configId ?? null
        const label = row.label
        if (button.id === 'run') {
          void commitConfig('start', { configId, runId: record?.runId, label })
          return
        }
        if (button.id === 'restart') {
          if (record !== null) selectRecord(record)
          void commitConfig('restart', { runId: record?.runId, configId, label })
          return
        }
        if (button.id === 'stop' || button.id === 'retryCleanup') {
          if (record !== null) selectRecord(record)
          const restartStopping = record?.state === 'stopping' && record?.restartTransaction === 'stopping'
          if (restartStopping) return void cancelRestartForPanel(record, label)
          void commitConfig('stop', {
            runId: record?.runId,
            force: forceStopOf(record),
            configId,
            label,
          })
        }
      }
      const onMenuPick = (item) => {
        const menu = pageSession.menu
        pageSession.menu = null
        if (menu === null || item.enabled !== true || !currentMenu(menu) || (pageSession.state.runsFailed && isRecordLevel(item.id))) {
          bump()
          return
        }
        const target = menu.target
        if (target?.kind === 'log') {
          if (target.generation === logActionsRef.current?.generation) invokeLogAction(item.id)
          bump()
          return
        }
        if (target === null || target.kind === 'group') {
          // 分组头菜单只有「移除空分组」:它改补充文件的 groups 段
          if (target?.kind === 'group' && item.id === 'removeEmptyGroup') {
            const name = target.groupName
            const members = (pageSession.state.configs ?? []).filter((config) => (config.group ?? null) === name).length
            if (members > 0) {
              pushNotice(listText.removeGroupUnavailable)
              bump()
              return
            }
            pageSession.confirm = {
              kind: 'removeGroup',
              workspace: menu.workspace,
              name,
              text: listText.removeGroupConfirm(name),
              notes: [],
              okText: listText.menu.removeEmptyGroup,
            }
            bump()
            return
          }
          bump()
          return
        }
        const row = target
        const record = row.record ?? null
        const configId = row.config?.configId ?? record?.configId ?? null
        const label = row.label
        if (['run', 'restart', 'stop', 'retryCleanup'].includes(item.id)) return onRowAction(row, item)
        if (isRecordLevel(item.id) && record !== null && !record.archived) selectRecord(record)
        if (item.id === 'abandon') {
          pageSession.confirm = {
            kind: 'abandon', workspace: menu.workspace, row,
            text: `放弃确认「${label ?? configId}」的停止状态？`,
            notes: [`工作区：${record.workspace}，运行编号：${record.runId}`,
              '看板会将这次运行记为异常退出，不会终止原进程。请先核实进程状态，避免重复启动。'],
            okText: '确认放弃',
          }
          return bump()
        }
        if (item.id === 'clear') {
          pageSession.confirm = record?.archived ? {
            kind: 'clear', archived: true, workspace: menu.workspace, workspaceId: logWorkspaceId, runId: record.runId,
            text: `清理「${label ?? configId}」的上次运行？`,
            notes: [`工作区：${record.workspace}，运行编号：${record.runId}`, '删除上次运行记录及其日志文件，不影响当前运行。'],
            okText: '清理上次运行',
          } : row.config?.ephemeral ? {
            kind: 'clearOnce', runId: record.runId, workspace: pageSession.state.loaded,
            text: listText.clearOnceConfirm(label ?? configId),
            notes: [listText.clearOnceWarning], okText: listText.menu.clearOnce,
          } : {
            kind: 'clear',
            workspace: menu.workspace,
            runId: record?.runId,
            expectedArchiveRunId: archiveOf(record),
            text: listText.clearConfirm(label ?? configId),
            notes: [
              listText.clearConfirmLogFile,
              archiveOf(record) ? '上次运行记录及其日志文件也将一并清理。' : null,
              record?.cleared === true ? null : listText.clearConfirmPrevious,
            ].filter((note) => note !== null),
            okText: listText.menu.clear,
          }
          bump()
          return
        }
        if (item.id === 'editConfig') {
          if (!menu.workspace || !sameLoaded(menu.workspace)) {
            pushNotice('工作区已切换，请重新选择要编辑的配置。')
            bump()
            return
          }
          return void openEditor('row', configId)
        }
        if (item.id === 'hide') return void commitConfig('setMeta', { configId, label, patch: { hidden: true } })
        if (item.id === 'moveOutGroup') return void commitConfig('setGroup', { configId, label, group: null })
        if (item.id === 'moveToGroup') return void commitConfig('setGroup', { configId, label, group: item.name })
        if (item.id === 'moveToNewGroup') {
          pageSession.confirm = {
            kind: 'moveToNewGroup',
            configId,
            workspace: pageSession.state.loaded,
            text: listText.newGroupPrompt(label ?? configId),
            input: { placeholder: listText.newGroupName, value: '' },
            okText: '新建并移入',
          }
          bump()
          return
        }
        if (item.id === 'copyConfigId') return copyText(String(configId ?? ''), '已复制 configId')
        if (item.id === 'copyRunId') return copyText(String(record?.runId ?? ''), '已复制 runId')
        if (item.id === 'copyPid') return copyPid(record)
        bump()
      }
      const onConfirmInput = (value) => {
        if (pageSession.confirm === null) return
        pageSession.confirm = { ...pageSession.confirm, value }
        bump()
      }
      const onConfirmChoice = (id, checked) => {
        const confirm = pageSession.confirm
        if (confirm?.kind !== 'batchAbandon') return
        const selected = new Set(confirm.selected ?? [])
        if (checked) selected.add(id)
        else selected.delete(id)
        pageSession.confirm = { ...confirm, selected }
        bump()
      }
      const onConfirmChoiceAll = (checked) => {
        const confirm = pageSession.confirm
        if (confirm?.kind !== 'batchAbandon') return
        const selected = checked ? new Set((confirm.choices ?? []).map(choice => choice.id)) : new Set()
        pageSession.confirm = { ...confirm, selected }
        bump()
      }
      const onConfirmOk = () => {
        const confirm = pageSession.confirm
        if (confirm === null) return
        if (confirm.kind === 'rebuildTasks' && (busy || pageSession.tasksRebuild !== null)) return
        if (confirm.kind === 'batchAbandon' && (confirm.selected?.size ?? 0) === 0) return
        pageSession.confirm = null
        if (!currentConfirm(confirm)) return bump()
        if (confirm.kind === 'batchAbandon') return void batchAbandonTasks(confirm)
        if (confirm.kind === 'abandon') {
          const { record, label } = confirm.row
          return void commitConfig('abandon', { runId: record.runId, configId: record.configId, label })
        }
        if (confirm.kind === 'clear') {
          returnFocus.current = true
          return void commitConfig('clear', confirm)
        }
        if (confirm.kind === 'clearOnce') return void clearOnce(confirm)
        if (confirm.kind === 'clearDeleted') return void clearDeletedConfigs(confirm)
        if (confirm.kind === 'moveToNewGroup') {
          const name = String(confirm.value ?? '').trim()
          if (name === '') {
            pageSession.confirm = { ...confirm, notes: [listText.newGroupName + '不能为空'] }
            bump()
            return
          }
          if (!confirm.workspace || !sameLoaded(confirm.workspace)) {
            pushNotice('工作区已切换，请重新选择要移动的配置')
            bump()
            return
          }
          const generation = pageGeneration
          return void (async () => {
            const created = await commitConfig('createGroup', { name })
            if (!created?.ok || generation !== pageGeneration || !sameLoaded(confirm.workspace)) return
            // 创建和移动是两个事务。只接受第一步提交的版本，不能以较新的扫描结果覆盖并发修改。
            if (!Number.isSafeInteger(created.revision)) {
              pushNotice('分组已创建，但未取得版本，配置未移动。请重新加载工作区。')
              bump()
              return
            }
            const moved = await commitConfig('setGroup', { configId: confirm.configId, group: name, expectedRevision: created.revision })
            if (!moved?.ok && generation === pageGeneration && sameLoaded(confirm.workspace)) {
              pushNotice(`已创建分组「${name}」，配置未移入。`)
              bump()
            }
          })()
        }
        if (confirm.kind === 'removeGroup') return void commitConfig('removeGroup', { name: confirm.name })
        if (confirm.kind === 'rebuildTasks') {
          pageSession.tasksRebuild = confirm
          const boundWorkspace = confirm.boundWorkspace
          const generation = pageGeneration
          const readToken = pageSession.readToken
          const current = () => generation === pageGeneration && readToken === pageSession.readToken && currentConfirm(confirm)
          void (async () => {
            setBusy(true)
            try {
              const result = await editorHalf.submitRebuild({ request: (path, init) => fetchJson(path, init, boundWorkspace.id) })
              if (!current()) return
              if (result?.ok === true) await reload(boundWorkspace)
              else {
                pushNotice(result?.inconsistent || result?.restoreFailed || result?.keptExternal
                  ? `重建未完成，任务和配置可能不一致。${result.keptExternal ? '已保留外部修改。' : ''}请核对两份文件并重新加载工作区。`
                  : result?.ok === false ? result.detail ?? `重建任务文件失败：${result.reason ?? result.code ?? '未知原因'}`
                  : '重建请求已发送，但未取得明确结果。请重新读取确认是否恢复。', { kind: 'event' })
                bump()
              }
            } catch (error) {
              if (current()) {
                pushNotice(`重建任务文件失败：${error?.message ?? error}`, { kind: 'event' })
                bump()
              }
            } finally {
              if (pageSession.tasksRebuild === confirm) pageSession.tasksRebuild = null
              if (generation === pageGeneration && readToken === pageSession.readToken) setBusy(false)
            }
          })()
          return
        }
        bump()
      }
      const openGroupMenu = (event, { groupName = null, members = 0 } = {}) => {
        event?.preventDefault?.()
        if (busy || !sameLoaded(state.loaded)) return
        const anomaly2 = anomalyOf({
          storeCorrupted: pageSession.state.storeCorrupted,
          loadFailure: pageSession.state.loadFailure,
          targetUnreachable: pageSession.state.targetUnreachable,
          notWritable: pageSession.state.notWritable,
        })
        const gray = grayReasonsOf({ anomaly: anomaly2, belongsOther: false })
        pageSession.menu = {
          ...menuAnchor(event),
          items: groupHeaderMenuOf({ members, writableGray: gray.newConfig }),
          workspace: state.loaded,
          target: { kind: 'group', groupName },
        }
        bump()
      }

      // ---------- 列表行拖动排序 ----------
      const startDrag = (event, dragId) => {
        if (listSearch.active || pageSession.rowDrag || event.button !== 0 || event.isPrimary === false) return
        pageSession.rowClickGuard = false
        if (!dragId || busy || anomaly !== ANOMALY.NONE || pageSession.editorState || pageSession.editorBusy) return
        const dragState = {
          ...state,
          configs: state.configs.filter((item) => item.ephemeral !== true),
          groups: state.groups.filter((group) => group.ephemeral !== true),
        }
        pageSession.rowDrag = beginListDrag(event, dragId, dragState, (dragged, batch) => {
          pageSession.rowDrag = null
          pageSession.rowClickGuard = dragged
          const current = pageSession.state
          if (!batch || current.loaded !== state.loaded || current.revision !== state.revision
            || anomalyOf(current) !== ANOMALY.NONE || pageSession.editorState || pageSession.editorBusy) return
          void commitConfig('setOrder', { ...batch, expectedRevision: state.revision })
        })
      }
      const onRowPointerDown = (row, event) => {
        const configId = row.config?.configId
        const allowed = draggableOf({ ...row, kind: row.kind === 'config' && row.record ? 'record' : row.kind })
        startDrag(event, allowed.draggable && state.configs.some(item => item.configId === configId) ? { kind: 'config', configId } : null)
      }
      const onGroupPointerDown = (event, unit, writing) => {
        if (unit.meta?.ephemeral === true) return
        startDrag(event, writing ? null : { kind: 'group', name: unit.group })
      }
      const suppressClick = event => {
        const suppress = pageSession.rowClickGuard && event.type === 'click'
        pageSession.rowClickGuard = false
        return suppress
      }
      // ---------- 渲染 ----------
      // 分隔条拖动:pointerdown 定起点,后续 move/up 挂在元素所在文档的 window 上。
      // 面板还没测量出高度时用最小值兜底:除以 0 会得到 NaN,clamp 之后拖不动
      const resetSplit = (event) => {
        event.preventDefault()
        event.stopPropagation()
        pageSession[splitKey] = adjustSplit(columns ? WIDE_SPLIT : DEFAULT_SPLIT, 0, event.currentTarget.parentElement.getBoundingClientRect().height)
        bump()
      }
      const onSplitKey = (event) => {
        if (event.altKey || event.ctrlKey || event.metaKey) return
        const step = 8
        const delta = { [columns ? 'ArrowLeft' : 'ArrowUp']: -step, [columns ? 'ArrowRight' : 'ArrowDown']: step, Home: -Infinity, End: Infinity }[event.key]
        if (typeof delta !== 'number') return
        event.preventDefault()
        event.stopPropagation()
        pageSession[splitKey] = adjustSplit(split, delta, event.currentTarget.parentElement.getBoundingClientRect().height)
        bump()
      }
      const onSplitDown = (event) => {
        if (event.button > 0 || event.isPrimary === false) return
        const axis = columns ? 'clientX' : 'clientY'
        const start = event[axis]
        const startSplit = split
        const measured = event.currentTarget.parentElement?.getBoundingClientRect?.().height ?? 0
        const captured = event.currentTarget
        const view = captured.ownerDocument?.defaultView
        const pointerId = event.pointerId
        try { captured.setPointerCapture?.(pointerId) } catch {}
        const move = (moveEvent) => {
          if (moveEvent.pointerId !== event.pointerId) return
          pageSession[splitKey] = adjustSplit(startSplit, moveEvent[axis] - start, measured)
          bump()
        }
        const up = (end) => {
          if (end.type !== 'blur' && end.pointerId !== event.pointerId) return
          view.removeEventListener('pointermove', move)
          view.removeEventListener('pointerup', up)
          view.removeEventListener('pointercancel', up)
          view.removeEventListener('blur', up)
          try { captured.releasePointerCapture?.(pointerId) } catch {}
          // 按下阶段已捕获；若结束事件未给出旧指针则以按下时指针释放捕获
          if (end.type !== 'pointerup') {
            pageSession[splitKey] = startSplit
            bump()
          }
        }
        view.addEventListener('pointercancel', up)
        view.addEventListener('blur', up)
        view.addEventListener('pointermove', move)
        view.addEventListener('pointerup', up)
      }
      // 列表主体:用户分组与未分组配置按序列混排;其他工作区分组在列表最下方
      const sequence = reduceSequence({ configs: displayConfigs, groups: state.groups })
      const rowByConfig = new Map(plan.configRows.map((row) => [row.config.configId, row]))
      const groupNames = new Set(state.groups.map(group => group.name))
      const listSearchTextOf = (row) => row.kind === 'orphan'
        ? [row.label, row.inGroup ?? '', recordSearchTextOf(row.record)].join('\n')
        : [row.label ?? '', configSearchTextOf(row.config), state.runsFailed && !row.record ? '状态未知' : recordSearchTextOf(row.record ?? { state: 'idle' })].join('\n')
      const visibleConfigRows = plan.configRows.filter((row) => row.visible === true)
      const matchedConfigRows = listSearch.active
        ? new Set(visibleConfigRows.filter((row) => listSearch.matches(listSearchTextOf(row))))
        : new Set(visibleConfigRows)
      const orphanRows = plan.orphans
        .map((orphan) => ({
          kind: 'orphan',
          key: `orphan-${orphan.record.runId}`,
          record: orphan.record,
          config: null,
          label: orphanName(orphan.record),
          hidden: false,
          temp: false,
          inGroup: groupNames.has(orphan.record.group) ? orphan.record.group : null,
          selected: selectionHit(orphan.record),
        }))
        .filter((row) => listSearch.active === false || listSearch.matches(listSearchTextOf(row)))
      const searchTotalCount = visibleConfigRows.length + plan.orphans.length
      const searchMatchCount = matchedConfigRows.size + orphanRows.length
      const orphansByGroup = new Map()
      for (const row of orphanRows) {
        if (!orphansByGroup.has(row.inGroup)) orphansByGroup.set(row.inGroup, [])
        orphansByGroup.get(row.inGroup).push(row)
      }
      const orphansOfGroup = name => orphansByGroup.get(name) ?? []
      // 孤儿只参与展示顺序，不参与分组键、拖动或新配置的序号计算。
      const flatOrphans = orphansOfGroup(null).map(row => ({
        kind: 'orphan', key: row.record.order ?? Number.POSITIVE_INFINITY, row,
      }))
      const displaySequence = flatOrphans.length === 0 ? sequence : [...sequence, ...flatOrphans].sort((a, b) =>
        (a.key ?? Number.NEGATIVE_INFINITY) - (b.key ?? Number.NEGATIVE_INFINITY))
      const sequenceNodes = onlyIssues ? issueRows.map(rowNodeOf) : displaySequence.flatMap((unit) => {
        if (unit.kind === 'orphan') return [rowNodeOf(unit.row)]
        if (unit.kind === 'group') {
          const collapsed = collapsedOf(unit)
          const writing = pageSession.groupWriteBusy.has(`${state.loaded?.path}:${unit.group}`)
          const members = unit.members
            .map((config) => rowByConfig.get(config.configId))
            .filter((row) => row !== undefined && matchedConfigRows.has(row))
          const orphans = orphansOfGroup(unit.group)
          if (listSearch.active && members.length === 0 && orphans.length === 0) return []
          // 组内有被临时显示的记录:显示上的展开,不改补充文件里的折叠状态
          const tempInside = members.some((row) => row.temp === true)
          const effectiveCollapsed = listSearch.active ? false : collapsed && tempInside === false
          const toggle = () => {
            if (writing || listSearch.active) return
            void toggleGroup(unit)
          }
          const head = h(
            'div',
            {
              key: `group-${unit.group}`,
              className: 'rd-group',
              'data-group-name': unit.group,
              role: 'button',
              tabIndex: 0,
              'aria-expanded': effectiveCollapsed === false,
              'aria-busy': writing === true,
              title: listSearch.active ? '搜索时自动展开' : writing ? '正在保存折叠状态' : effectiveCollapsed ? '展开分组' : '收起分组',
              onClick: (event) => {
                if (pageSession.rowClickGuard === true) {
                  pageSession.rowClickGuard = false
                  event?.stopPropagation?.()
                  return
                }
                toggle()
              },
              onPointerDown: listSearch.active ? undefined : (event) => onGroupPointerDown(event, unit, writing),
              onContextMenu: unit.meta?.ephemeral === true
                ? undefined
                : (event) => openGroupMenu(event, { groupName: unit.group, members: unit.members.length }),
              onKeyDown: (event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return
                event.preventDefault()
                toggle()
              },
            },
            h('span', { className: 'rd-group__caret', 'aria-hidden': 'true' }, effectiveCollapsed ? '▸' : '▾'),
            h('span', { className: 'rd-group__title' }, unit.title),
            h('span', { className: 'rd-group__count' }, String(listSearch.active ? members.length + orphans.length : unit.members.length)),
          )
          if (effectiveCollapsed) return [head]
          const rows = [...members, ...orphans].sort((a, b) =>
            (a.config?.order ?? a.record?.order ?? Infinity) - (b.config?.order ?? b.record?.order ?? Infinity))
          return [head, ...rows.map(row => rowNodeOf({ ...row, grouped: true }))]
        }
        const row = rowByConfig.get(unit.config.configId)
        return row === undefined || matchedConfigRows.has(row) === false ? [] : [rowNodeOf(row)]
      })
      const storeCorrupted = state.storeCorrupted === true
      // 损坏时「新建配置」入口如果本来该出现(零配置)就留着但置灰,悬停新文案(L82);
      // 零配置空态标题不显示
      const emptyState = displayConfigs.length === 0 && state.loaded !== null && anomaly !== ANOMALY.CONFIG_CORRUPTED
      const { newConfig: newBlocked, editConfig: editBlocked } = grayReasonsOf({ anomaly })
      const batchCandidates = []
      if (state.loaded !== null && state.storeCorrupted !== true && state.runsFailed !== true) {
        const seen = new Set()
        const addCandidate = (record, label) => {
          if (record?.state !== 'stop-unconfirmed-live' || record.archived === true) return
          const runId = record.runId
          if (typeof runId !== 'string' || runId === '' || isOnceRunId(runId) || seen.has(runId)) return
          if (typeof record.workspace !== 'string' || record.workspace === '') return
          seen.add(runId)
          batchCandidates.push({
            id: runId,
            runId,
            configId: record.configId,
            workspace: record.workspace,
            runSeq: record.runSeq,
            label,
            detail: `${record.workspace} · ${runId}`,
          })
        }
        for (const row of plan.configRows) {
          if (row.config?.ephemeral !== true) addCandidate(row.record, row.label)
        }
        for (const row of plan.orphans) addCandidate(row.record, orphanName(row.record))
        for (const group of plan.others) {
          for (const item of group.records) addCandidate(item.record, item.record.configLabel ?? item.record.configId)
        }
      }
      const showBatchAbandon = batchCandidates.length > 0
      const showHiddenToggle = hostSwitched === false && state.loaded !== null && displayConfigs.length > 0 && state.storeCorrupted === false
      const listSearchEmpty = showListSearch && listSearch.active && searchMatchCount === 0
      const emptyProject = emptyState && anomaly === ANOMALY.NONE && !onlyIssues && !listSearchEmpty
        && state.runsLoaded && !state.runsFailed && plan.orphans.length === 0 && plan.others.length === 0
        && pageSession.openLogRunId === null
      const listSearchBar = showListSearch
        ? h('div', { className: 'rd-list-search', 'data-role': 'list-search', role: 'search' }, [
          h('div', { key: 'row', className: 'rd-list-search__row' }, [
            h('span', { key: 'icon', className: 'rd-list-search__icon', 'aria-hidden': 'true' }, toolIcon('search')),
            h('input', {
              key: 'input',
              type: 'search',
              className: 'rd-input rd-list-search__input',
              value: listQuery,
              placeholder: '搜索配置名称、命令、分组或状态',
              'aria-label': '搜索当前工作区的运行配置',
              'data-role': 'list-search-input',
              autoComplete: 'off',
              spellCheck: false,
              onChange: (event) => setListQuery(event.currentTarget.value),
              onKeyDown: (event) => {
                if (
                  event.key !== 'Escape'
                  || event.isComposing === true
                  || event.nativeEvent?.isComposing === true
                  || event.keyCode === 229
                ) return
                event.preventDefault()
                event.stopPropagation()
                if (listQuery !== '') setListQuery('')
                else event.currentTarget.blur()
              },
            }),
            listQuery === ''
              ? null
              : h('button', {
                key: 'clear',
                type: 'button',
                className: 'rd-list-search__clear',
                'data-role': 'list-search-clear',
                title: '清除搜索',
                'aria-label': '清除搜索',
                onClick: clearListSearch,
              }, toolIcon('close')),
          ]),
          listSearch.active
            ? h('div', {
              key: 'count',
              className: 'rd-list-search__summary',
              'data-role': 'list-search-count',
              role: 'status',
            }, `匹配 ${searchMatchCount} / ${searchTotalCount} 项`)
            : null,
        ])
        : null
      const currentLogActions = logActions !== null && logActions.generation === openLogGeneration ? logActions : null
      const logMenuItems = currentLogActions === null ? [] : logMenuOf(currentLogActions)
      const logMenuVisible = logMenuItems.some((item) => item.enabled === true)
      // 配置读取可信时才判定孤儿;损坏/迁移/不可访问下配置列表不可信,不能据此删除记录
      const confirmedOrphans = plan.orphans.filter(({ record }) => !displayReads.has(record.runId))
      const orphanCleanup = anomaly === ANOMALY.NONE || anomaly === ANOMALY.NOT_WRITABLE
        ? orphanCleanupOf(confirmedOrphans)
        : { clearableRunIds: [], blocked: 0, total: 0 }
      const showOrphanCleanup = orphanCleanup.total > 0 && !onlyIssues && !state.runsFailed
      const orphanCleanupEnabled = orphanCleanup.clearableRunIds.length > 0 && busy === false
      const orphanCleanupTitle = busy === true
        ? listText.clearDeletedBusy
        : orphanCleanup.clearableRunIds.length === 0
          ? listText.clearDeletedUnavailable
          : listText.clearDeletedTitle(orphanCleanup.clearableRunIds.length)
      const showIssuesToggle = !storeCorrupted && (issueRows.length > 0 || onlyIssues)
      // 自动换行只作用于日志视图,选中记录时提供开关
      const showLogWrap = pageSession.openLogRunId !== null
      const moreVisible = showHiddenToggle || showIssuesToggle || previous !== null || logMenuVisible || showOrphanCleanup || showBatchAbandon || showLogWrap
      const historyUnavailable = previous && !archived && !workspaceOf(previous)
      const resetLogOpenCountdown = () => {
        // 复位事件:失焦、移出面板、打开模态框只复位倒计时,不清失败原因
        const next = openLogResetCountdown(pageSession)
        if (next === pageSession.logOpen) return
        pageSession.logOpen = next
        bump()
      }
      // 选中行时若详情区不完整可见,列表区滚动一次让它可见(r24 L77)。
      // 只在选中的对象变了那一刻做一次:后续输出/帧带来的重渲染不再动滚动位置
      const selectedKeyOf = () => `${pageSession.selectedWorkspacePath ?? ''}|${pageSession.selectedRunId ?? ''}|${pageSession.selectedConfigId ?? ''}`
      const selectionKeyRef = useRef(selectedKeyOf())
      const listPaneRef = useRef(null)
      const returnFocus = useRef(false)
      React.useLayoutEffect(() => {
        if (!returnFocus.current || busy) return
        returnFocus.current = false
        const pane = listPaneRef.current
        const doc = pane?.ownerDocument
        if (!doc || doc.activeElement !== doc.body) return
        const selected = pane.querySelector('.rd-row--selected')
        const fallback = pane.closest('.rd-float-panel')?.querySelector('[data-role="reload"]')
        ;(selected ?? fallback)?.focus({ preventScroll: true })
      })
      React.useLayoutEffect(() => {
        const pane = listPaneRef.current
        if (!pane) return
        pane.scrollTop = pageSession.listScrollTop
        const generation = pageGeneration
        return () => {
          if (generation === pageGeneration) pageSession.listScrollTop = pane.scrollTop
        }
      }, [])
      // 深搜模态框在面板层渲染，打开时不再展开查找条。
      const deepOpenRef = useRef(pageSession.deepOpen === true)
      deepOpenRef.current = pageSession.deepOpen === true
      useEffect(() => {
        const key = selectedKeyOf()
        if (selectionKeyRef.current === key) return
        selectionKeyRef.current = key
        if (pageSession.selectedRunId === null && pageSession.selectedConfigId === null) return
        const pane = listPaneRef.current
        const selected = pane?.querySelector('.rd-row--selected')
        if (!selected) return
        const paneRect = pane.getBoundingClientRect()
        const rect = selected.getBoundingClientRect()
        if (paneRect.height <= 0 || rect.height <= 0) return
        const visibleTop = Math.max(0, rect.top - paneRect.top)
        const visibleBottom = Math.max(0, paneRect.bottom - rect.bottom)
        if (visibleTop >= 0 && visibleBottom >= 0 && rect.top >= paneRect.top && rect.bottom <= paneRect.bottom) return
        // 详情区比列表区高:对齐顶部;否则滚到刚好完整可见
        const delta = rect.height >= paneRect.height
          ? rect.top - paneRect.top
          : (rect.bottom > paneRect.bottom ? rect.bottom - paneRect.bottom : rect.top - paneRect.top)
        if (delta !== 0) pane.scrollTop += delta
      }, [version])

      // 筛选不换选中对象。仅在来源不明显时占用标题余量，保持日志视口与滚动位置不变。
      const filteredOut = logId !== null && (onlyIssues
        ? !issueRows.some(selectedRowOf)
        : listSearch.active && !foreignLog && !matchedConfigRows.has(rowByConfig.get(pageSession.selectedConfigId)) && !orphanRows.some(selectedRowOf))
      const sourceMode = archived ? '上次运行' : onlyIssues ? '不在异常列表' : '已被筛选隐藏'
      const sourceAction = archived ? '返回当前运行' : onlyIssues ? '关闭只看异常' : '清除筛选'
      const sourceName = openLogLabel || logId
      const sourceTitle = `${sourceName} · ${sourceMode}，${sourceAction}`
      const workspaceItems = pageSession.workspaces?.list?.getSnapshot?.()?.items ?? []
      const workspacePickerVisible = typeof pageSession.uiWorkspace?.openWorkspace === 'function' && workspaceItems.length > 0
      const currentWorkspaceId = state.loaded?.id ?? ''
      const currentWorkspaceMissing = currentWorkspaceId !== '' && workspaceItems.some(item => item.workspaceId === currentWorkspaceId) === false
      const workspaceEntries = workspacePickerVisible
        ? currentWorkspaceMissing
          ? [{ workspaceId: currentWorkspaceId, title: state.loaded?.title, path: state.loaded?.path, disabled: true }, ...workspaceItems]
          : workspaceItems
        : []
      const workspaceTitleCounts = new Map()
      for (const item of workspaceEntries) {
        const title = item.title ?? item.path ?? item.workspaceId
        workspaceTitleCounts.set(title, (workspaceTitleCounts.get(title) ?? 0) + 1)
      }
      const workspaceOptionLabel = item => {
        const title = item.title ?? item.path ?? item.workspaceId
        return (workspaceTitleCounts.get(title) ?? 0) > 1 ? `${title} · ${item.path ?? item.workspaceId}` : title
      }
      const workspaceSwitchBlocked = () => (pageSession.editorState !== null && pageSession.editorState !== undefined)
        || pageSession.editorBusy === true
        || pageSession.deepOpen === true
        || (pageSession.confirm !== null && pageSession.confirm !== undefined)
      const workspaceSwitchDisabled = workspaceSwitchBlocked() || workspaceSwitching
      async function chooseWorkspace(nextWorkspaceId) {
        if (workspaceSwitchDisabled || nextWorkspaceId === currentWorkspaceId) return
        if (workspaceItems.some(item => item.workspaceId === nextWorkspaceId) === false) return
        const uiWorkspace = pageSession.uiWorkspace
        if (typeof uiWorkspace?.openWorkspace !== 'function') return
        setWorkspaceSwitching(true)
        try {
          // 宿主当前会话已在目标工作区时只重载看板,不额外切会话。
          if (pageSession.hostWorkspace?.id !== nextWorkspaceId) {
            try {
              await uiWorkspace.openWorkspace(nextWorkspaceId)
            } catch {
              // 宿主切换失败时自己会提示;此处保持看板原状。
              return
            }
          }
          if (workspaceSwitchBlocked()) return
          await reload(null, { probe: true })
        } finally {
          setWorkspaceSwitching(false)
        }
      }
      const workspaceTitle = h('span', {
        className: 'rd-workspace__title',
        title: state.loaded?.path ?? '',
        'aria-hidden': workspacePickerVisible ? 'true' : undefined,
      }, state.loaded?.title ?? '没有工作区')
      const workspaceTitleContent = workspacePickerVisible ? h('span', { className: 'rd-workspace__picker' },
        workspaceTitle,
        h('span', { className: 'rd-workspace__picker__arrow', 'aria-hidden': 'true' }),
        h('select', {
          className: 'rd-workspace__picker__select',
          'data-role': 'workspace-picker',
          title: '切换工作区',
          'aria-label': '切换工作区',
          value: currentWorkspaceId,
          disabled: workspaceSwitchDisabled,
          onChange: event => void chooseWorkspace(event.target.value),
        },
          currentWorkspaceId === '' ? h('option', { value: '', disabled: true }, '选择工作区') : null,
          ...workspaceEntries.map(item => h('option', {
            key: item.workspaceId,
            value: item.workspaceId,
            disabled: item.disabled === true,
          }, workspaceOptionLabel(item))))) : workspaceTitle
      const header = h('div', { ...barProps, onPointerDown: event => {
        if (event.target.closest('button, details, input, select, a')) return
        dragTitle(event)
      } },
        h('button', {
          type: 'button', className: 'rd-float-reload', 'data-role': 'reload', title: '重新加载工作区', 'aria-label': '重新加载工作区',
          'data-refresh-hint': String(refreshHint), 'aria-busy': false,
          onClick: () => {
            if (pageSession.editorState || pageSession.editorBusy || pageSession.deepOpen || pageSession.confirm) return
            void reload(null, { probe: true })
          },
        }, toolIcon('reload', 'rd-refresh-glyph'), h('span', { className: 'rd-accessible-label' }, '重新加载工作区')),
        h('span', { className: 'rd-float-title' },
          workspaceTitleContent,
          archived || filteredOut ? h('button', {
            type: 'button', className: 'rd-log-source', 'data-role': 'log-source', title: sourceTitle, 'aria-label': sourceTitle,
            onClick: () => {
              returnFocus.current = true
              if (archived) switchHistory(false)
              else if (onlyIssues) { pageSession.onlyIssues = false; bump() }
              else clearListSearch()
            },
          }, h('span', { className: 'rd-log-source__name' }, sourceName),
          h('span', { className: 'rd-log-source__mode' }, `· ${sourceMode} ×`)) : null),
        h('div', { className: 'rd-float-actions' },
          emptyState || state.loaded === null ? null : h('button', {
            type: 'button', className: 'rd-float-reload rd-toolbar-new', 'data-role': 'open-configs',
            disabled: busy || pageSession.editorBusy || editBlocked !== null, title: editBlocked ?? '运行配置', 'aria-label': '运行配置', 'aria-haspopup': 'dialog',
            onClick: () => void openEditor('manage', pageSession.selectedWorkspacePath === state.loaded.path ? pageSession.selectedConfigId : null),
          }, toolIcon('configs'), h('span', null, '运行配置')),
          moreVisible ? h('details', { className: 'rd-more', ref: moreRef },
            h('summary', { className: 'rd-float-reload', title: archived ? '更多 · 正在查看上次运行' : '更多', 'aria-label': archived ? '更多 · 正在查看上次运行' : '更多' }, toolIcon('more')),
            h('div', { className: 'rd-listbar', style: { maxHeight: height - PANEL_BAR_HEIGHT - 2 * PANEL_BORDER } },
              showHiddenToggle ? h(MenuToggle, {
                label: listText.showHidden, role: 'show-hidden',
                checked: pageSession.list.showHidden === true,
                onChange: value => {
                  pageSession.list = { ...pageSession.list, showHidden: value }
                  bump()
                },
              }) : null,
              showIssuesToggle ? h(MenuToggle, {
                label: `只看异常（${issueRows.length}）`, role: 'only-issues', checked: onlyIssues,
                onChange: value => { pageSession.onlyIssues = value; pageSession.menu = null; bump() },
              }) : null,
              previous ? h(MenuToggle, {
                label: '上次运行', role: 'previous-run', checked: archived, onChange: switchHistory,
                disabled: historyUnavailable, title: historyUnavailable ? '所属工作区未注册，无法查看上次运行' : undefined,
              }) : null,
              archived ? h('button', {
                type: 'button', className: 'rd-menu__item rd-history', 'data-role': 'history-more',
                'aria-haspopup': 'menu', title: '原始日志与清理',
                disabled: busy || !logWorkspaceId, onClick: openArchiveMenu,
              }, h('span', { className: 'rd-accessible-label' }, '上次运行更多操作：'),
              h('span', { className: 'rd-history__summary', 'data-role': 'history' },
                badgeTextOfRun(previous.state), ` · ${exitCodeTextOf(previous)}`,
                previous.startedAt ? h('time', null, new Date(previous.startedAt).toLocaleString()) : null), toolIcon('more')) : null,
              showOrphanCleanup ? h('button', {
                type: 'button',
                className: 'rd-menu__item',
                'data-role': 'clear-deleted',
                'data-menu-item': 'clearDeleted',
                disabled: orphanCleanupEnabled === false,
                title: orphanCleanupTitle,
                onClick: () => {
                  if (moreRef.current !== null) moreRef.current.open = false
                  if (orphanCleanupEnabled === false) return
                  moreRef.current?.querySelector('summary')?.focus({ preventScroll: true })
                  const archives = clearableArchives(confirmedOrphans)
                  pageSession.confirm = {
                    kind: 'clearDeleted',
                    workspace: state.loaded,
                    archives,
                    text: listText.clearDeletedConfirm(archives.size),
                    notes: [
                      listText.clearConfirmLogFile,
                      [...archives.values()].some(Boolean)
                        ? '这些配置的上次运行记录及其日志文件也将一并清理。' : null,
                      orphanCleanup.blocked > 0 ? listText.clearDeletedRemaining(orphanCleanup.blocked) : null,
                    ].filter((note) => note !== null),
                    okText: listText.menu.clearDeleted,
                  }
                  bump()
                },
              }, listText.menu.clearDeleted) : null,
              showBatchAbandon ? h('button', {
                type: 'button',
                className: 'rd-menu__item',
                'data-role': 'batch-abandon',
                'data-menu-item': 'batchAbandon',
                disabled: busy,
                title: busy ? '正在处理' : `选择并放弃停止未确认的任务（${batchCandidates.length} 个可选）`,
                onClick: () => {
                  if (moreRef.current !== null) moreRef.current.open = false
                  if (busy) return
                  moreRef.current?.querySelector('summary')?.focus({ preventScroll: true })
                  pageSession.confirm = {
                    kind: 'batchAbandon',
                    workspace: state.loaded,
                    text: listText.batchAbandonConfirm(batchCandidates.length),
                    notes: [listText.batchAbandonNote, listText.batchAbandonWarning],
                    okText: '放弃所选',
                    choices: batchCandidates,
                    selected: new Set(),
                  }
                  bump()
                },
              }, listText.batchAbandon) : null,
              showLogWrap ? h(MenuToggle, {
                label: '自动换行', role: 'log-wrap',
                checked: pageSession.logWrap !== false,
                onChange: value => {
                  pageSession.logWrap = value
                  writeLogWrap(browserStorageOf(), value)
                  bump()
                },
              }) : null,
              logMenuVisible ? h('div', { className: 'rd-more__log-actions' },
                ...logMenuItems.map((item) => h('button', {
                  key: item.id,
                  type: 'button',
                  className: 'rd-menu__item',
                  'data-menu-item': item.id,
                  disabled: item.enabled !== true,
                  onClick: () => {
                    if (moreRef.current !== null) moreRef.current.open = false
                    invokeLogAction(item.id)
                  },
                }, item.text))) : null)) : null,
          h('button', { type: 'button', className: 'rd-float-close', title: '收起', 'aria-label': '收起运行看板', onClick: closePanel }, toolIcon('close'))))
      return h(React.Fragment, null, header, h('div', { className: 'rd-float-body' }, h(
        'div',
        {
          className: 'rd-panel',
          'data-layout': columns ? 'columns' : 'rows',
          onMouseLeave: resetLogOpenCountdown,
          onBlur: resetLogOpenCountdown,
        },
        h(
          'div',
          { ref: listPaneRef, className: emptyProject ? 'rd-list-pane rd-list-pane--empty' : 'rd-list-pane', style: { flexGrow: `${split}` } },
          state.runsFailed ? h('div', { className: 'rd-notice', role: 'alert' },
            state.runsLoaded ? '读取运行记录失败，上次快照已过期。' : '读取运行记录失败，运行状态未知。',
            h('button', { type: 'button', className: 'rd-notice__action', 'data-role': 'retry-runs', disabled: busy || pageSession.replayPending,
              onClick: () => { pageSession.menu = null; void reload(state.loaded) } }, '重试')) : null,
          readFailure === null
            ? null
            : h('div', { className: 'rd-notice rd-read-failure', 'data-role': 'read-failure', 'data-kind': readFailure.kind },
              readFailure.hint === null ? null : h('div', { className: 'rd-read-failure__hint', 'data-role': 'read-failure-hint' }, readFailure.hint),
              readFailure.actions.length === 0
                ? null
                : h('div', { className: 'rd-read-failure__actions' }, readFailure.actions.map((action) => h('button', {
                  key: action.id,
                  type: 'button',
                  className: 'rd-button rd-read-failure__action',
                  'data-role': 'read-failure-action',
                  'data-action': action.id,
                  disabled: action.id === 'rebuild-tasks' && (busy || !state.target || !!pageSession.tasksRebuild),
                  onClick: (event) => {
                    event.preventDefault()
                    if (action.id === 'rebuild-tasks') event.currentTarget.focus({ preventScroll: true })
                    onReadFailureAction(action.id)
                  },
                }, action.label))),
              readFailureDetailOpen
                ? h('div', { className: 'rd-read-failure__detail', 'data-role': 'read-failure-detail' }, readFailure.detail ?? '')
                : null
            ),
          ...packedNotices.flatMap((area) => {
            const nodes = area.items.map((item, index) => h('div', {
              key: `notice-${area.key}-${index}`,
              className: 'rd-notice',
              'data-notice-kind': area.key,
              'data-role': item.role ?? 'notice',
            }, item.text))
            if (area.expanded === true || area.hiddenCount > 0) {
              nodes.push(h('button', {
                key: `notice-${area.key}-more`,
                className: 'rd-notice rd-notice--more',
                'data-role': 'notice-more',
                'data-notice-kind': area.key,
                type: 'button',
                'aria-expanded': area.expanded === true,
                onClick: () => toggleNoticeArea(area.key),
              }, area.expanded === true ? '收起' : `还有 ${area.hiddenCount} 条`))
            }
            return nodes
          }),
          ...endPacked.shown.map((item) => h(
            'div',
            { key: `end-${item.runId}`, className: 'rd-notice rd-notice--end', 'data-role': 'end-notice', 'data-run-id': item.runId },
            item.text,
            h('button', {
              type: 'button',
              className: 'rd-notice__action',
              'data-role': 'end-notice-view',
              'data-run-id': item.runId,
              onClick: () => viewEndNotice(item.runId),
            }, '查看详情')
          )),
          endToggle
            ? h('button', {
              className: 'rd-notice rd-notice--end-more',
              'data-role': 'end-notice-more',
              type: 'button',
              'aria-expanded': endPacked.expanded === true,
              onClick: () => {
                pageSession.endExpanded = pageSession.endExpanded !== true
                bump()
              },
            }, endPacked.expanded ? endPacked.lessText : endPacked.moreText)
            : null,
            listSearchBar,
            h(
              'div',
              { className: 'rd-list', role: 'listbox' },
            storeCorrupted ? h(CorruptedStore, { key: state.storePath, path: state.storePath }) : null,
            onlyIssues && issueRows.length === 0 ? h('div', { className: 'rd-empty' }, state.runsFailed ? '运行状态未知' : '没有异常任务') : null,
            !onlyIssues && state.loaded === null && state.staleError !== 'subprocess-unavailable'
              ? h('div', { className: 'rd-empty', 'data-role': 'no-workspace' }, '打开一个工作区后点重新加载')
              : null,
            listSearchEmpty
              ? h('div', { className: 'rd-empty rd-list-search-empty', 'data-role': 'list-search-empty' }, [
                h('div', { key: 'text' }, '没有匹配的运行配置'),
                h('button', {
                  key: 'clear',
                  type: 'button',
                  className: 'rd-button',
                  'data-role': 'list-search-reset',
                  onClick: clearListSearch,
                }, '清除搜索'),
              ])
              : null,
            storeCorrupted || listSearchEmpty ? null : sequenceNodes,
            !onlyIssues && emptyState && listSearchEmpty !== true
              ? h('div', { className: 'rd-empty rd-empty--guide', 'data-role': 'empty-guide' }, [
                storeCorrupted ? null : h('div', { key: 'desc', className: 'rd-empty__desc' }, '还没有运行配置。'),
                h('div', { key: 'actions', className: 'rd-empty__actions' }, [
                  h('button', {
                    key: 'empty-scan',
                    type: 'button',
                    className: 'rd-button rd-button-primary rd-empty-scan',
                    'data-role': 'empty-scan',
                    disabled: newBlocked !== null,
                    title: newBlocked ?? '自动识别当前项目并批量添加运行配置',
                    onClick: () => {
                      void (async () => {
                        await openEditor('empty-state')
                        if (pageSession.editorState !== null) await openEditorScanRef.current?.()
                      })()
                    }
                  }, toolIcon('search'), '自动识别项目'),
                  h('button', {
                    key: 'empty-new',
                    type: 'button',
                    className: 'rd-button rd-empty-new',
                    'data-role': 'empty-new',
                    disabled: newBlocked !== null,
                    title: newBlocked ?? undefined,
                    onClick: () => void openEditor('empty-state')
                  }, toolIcon('add'), '手动新建'),
                ]),
              ])
              : null,
          ),
          !onlyIssues && !storeCorrupted && plan.others.length > 0
            ? h(OtherTasks, {
              key: listSearchWorkspace,
              groups: plan.others,
              counts: plan.otherCounts,
              workspaces: pageSession.workspaces?.list?.getSnapshot?.()?.items ?? [],
              rowNodeOf,
            })
            : null,
        ),
        emptyProject ? null : h('div', {
          className: 'rd-splitter',
          role: 'separator',
          tabIndex: 0,
          title: `${columns ? '拖动调整列表和日志宽度' : '拖动调整列表和日志高度'}，双击恢复默认比例`,
          onDoubleClick: resetSplit,
          'aria-valuetext': `列表 ${Math.round(split)}%，日志 ${100 - Math.round(split)}%`,
          'aria-label': columns ? '调整列表和日志宽度' : '调整列表和日志高度',
          onKeyDown: onSplitKey,
          'aria-orientation': columns ? 'vertical' : 'horizontal',
          'aria-valuenow': Math.round(split),
          onPointerDown: onSplitDown
        }),
        emptyProject ? null : h(
          'div',
          { className: 'rd-log-pane', style: { flexGrow: `${100 - split}` } },
          pageSession.openLogRunId === null
            ? h('div', { className: 'rd-empty rd-log-guide' },
                toolIcon('console'),
                h('strong', null, '未选中运行记录'),
                h('span', null, '选择一条运行记录，在这里查看日志'))
            : state.runsFailed && idleLogConfig ? h('div', { className: 'rd-empty' }, '运行状态未知，请重试读取运行记录')
            : archived && !logWorkspaceId ? h('div', { className: 'rd-empty' }, '所属工作区未注册，无法读取上次运行')
            : h(LogView, {
              key: openLogGeneration,
              runId: logId,
              workspaceId: logWorkspaceId,
              generation: openLogGeneration,
              searchState: logSearch,
              record: openLogRun,
              tail: logTail,
              corrupted: storeCorrupted,
              onGeneration: reportGeneration,
              noRecord: idleLogConfig !== null,
              actionsRef: logActionsRef,
              onActionsChange: setLogActions,
              onOpenMenu: openLogMenu,
              wrap: pageSession.logWrap !== false,
              // 深搜模态框在面板这一层渲染:遮罩盖住整个面板,不只是日志区(需求 L709)
              onDeepOpen: (frozen) => {
                pageSession.deepGeneration = openLogGeneration
                pageSession.deepFrozen = frozen
                pageSession.deepOpen = true
                deepOpenRef.current = true
                bump()
              },
              deepOpenRef,
            })
        ),
        h(Menu, {
          menu: pageSession.menu,
          editBusy: busy || pageSession.editorBusy,
          logRow: pageSession.menu?.target?.record ? rowModelOf(pageSession.menu.target) : null,
          onLogFile: () => onLogFile(pageSession.menu.target),
          onLogCopy: () => copyText(String(pageSession.menu.target.record?.logPath ?? ''), '已复制原始日志文件路径'),
          onPick: onMenuPick,
          onClose: () => {
            if (pageSession.menu === null) return
            pageSession.menu = null
            bump()
          },
        }),
        h(Confirm, {
          prompt: pageSession.confirm === null
            ? null
            : {
              text: pageSession.confirm.text,
              notes: pageSession.confirm.notes,
              okText: pageSession.confirm.okText,
              choices: pageSession.confirm.choices,
              selected: pageSession.confirm.selected,
              input: pageSession.confirm.input === undefined
                ? undefined
                : { placeholder: pageSession.confirm.input.placeholder, value: pageSession.confirm.value ?? pageSession.confirm.input.value },
            },
          onInput: onConfirmInput,
          onChoice: onConfirmChoice,
          onChoiceAll: onConfirmChoiceAll,
          onCancel: () => {
            pageSession.confirm = null
            bump()
          },
          onConfirm: onConfirmOk,
        }),
        // 深搜模态框:面板层的绝对定位浮层,遮罩盖住整个面板(需求 L709);
      )),
        // 深搜覆盖整个浮动面板，包括顶部工具栏
        pageSession.deepOpen === true && pageSession.openLogRunId !== null
          ? h(DeepSearchModal, {
              runId: logId,
              pattern: pageSession.deepFrozen?.pattern ?? '',
              options: pageSession.deepFrozen?.options ?? {},
              fetchJson: (path, init) => fetchJson(path, init, logWorkspaceId),
              onLocate: location => logActionsRef.current?.generation === openLogGeneration && logActionsRef.current.locate(location),
              onClose: () => {
                deepOpenRef.current = false
                pageSession.deepOpen = false
                pageSession.deepFrozen = null
                bump()
              },
            })
          : null,
      )
    }
    const BallMark = () => h('svg', {
      className: 'rd-mark',
      width: BALL_MARK_SIZE,
      height: BALL_MARK_SIZE,
      viewBox: `0 0 ${MARK_VIEW} ${MARK_VIEW}`,
      'aria-hidden': 'true',
      dangerouslySetInnerHTML: { __html: MARK_INNER }
    })
    function defaultBallPosition() {
      const viewport = { width: window.innerWidth, height: window.innerHeight }
      return snapBall({
        x: viewport.width,
        y: viewport.height - BALL_SIZE - VIEWPORT_MARGIN,
      }, viewport, BALL_SIDE.RIGHT)
    }
    function clampBall(pos, viewport = null) {
      const width = viewport === null ? window.innerWidth : viewport.width
      const height = viewport === null ? window.innerHeight : viewport.height
      const half = BALL_SIZE / 2
      const minX = width < half ? 0 : -half
      const maxX = width < half ? 0 : width - half
      return {
        x: Math.min(Math.max(minX, pos.x), maxX),
        y: Math.min(Math.max(0, pos.y), Math.max(0, height - BALL_SIZE)),
      }
    }
    function snapSideOf(pos, viewport = null) {
      const width = viewport === null ? window.innerWidth : viewport.width
      return pos.x + BALL_SIZE / 2 < width / 2 ? BALL_SIDE.LEFT : BALL_SIDE.RIGHT
    }
    function snapBall(pos, viewport = null, side = null) {
      const width = Math.max(0, viewport === null ? window.innerWidth : viewport.width)
      const height = Math.max(0, viewport === null ? window.innerHeight : viewport.height)
      const half = BALL_SIZE / 2
      const target = side ?? snapSideOf(pos, { width, height })
      const x = width < half ? 0 : target === BALL_SIDE.LEFT ? -half : width - half
      const y = Math.min(Math.max(0, pos.y), Math.max(0, height - BALL_SIZE))
      return { x, y }
    }
    function settleBall(pos, viewport = null) {
      const width = Math.max(0, viewport === null ? window.innerWidth : viewport.width)
      const height = Math.max(0, viewport === null ? window.innerHeight : viewport.height)
      const clamped = clampBall(pos, { width, height })
      const leftGap = clamped.x
      const rightGap = width - (clamped.x + BALL_SIZE)
      const nearLeft = leftGap <= BALL_SNAP_THRESHOLD
      const nearRight = rightGap <= BALL_SNAP_THRESHOLD
      if (nearLeft === false && nearRight === false) return { ball: clamped, side: null }
      const side = nearLeft === true && nearRight === true
        ? snapSideOf(clamped, { width, height })
        : nearLeft === true ? BALL_SIDE.LEFT : BALL_SIDE.RIGHT
      return { ball: snapBall(clamped, { width, height }, side), side }
    }
    function refitBall(pos, viewport = null) {
      const width = viewport === null ? window.innerWidth : viewport.width
      const height = viewport === null ? window.innerHeight : viewport.height
      const x = Math.min(Math.max(pos.x, 0), Math.max(0, width - BALL_SIZE))
      const y = Math.min(Math.max(pos.y, 0), Math.max(0, height - BALL_SIZE))
      return { x, y }
    }
    function badgeSideOf(ball, width = BADGE_WIDTH) {
      const viewWidth = window.innerWidth
      const viewHeight = window.innerHeight
      const box = { left: ball.x, top: ball.y, right: ball.x + BALL_SIZE, bottom: ball.y + BALL_SIZE }
      const fitsLeft = box.right >= width
      const fitsRight = box.left <= viewWidth - width
      const fitsTop = box.bottom >= BADGE_HEIGHT
      const fitsBottom = box.top <= viewHeight - BADGE_HEIGHT
      const vertical = fitsTop === true && fitsBottom === true ? box.top < BADGE_INSET ? 'bottom' : 'top' : fitsTop === true ? 'top' : 'bottom'
      const horizontal = fitsRight === true && fitsLeft === true ? box.right > viewWidth - BADGE_INSET ? 'left' : 'right' : fitsLeft === true ? 'left' : 'right'
      return `${vertical}-${horizontal}`
    }
    function badgePlacementOf(ball, text3) {
      // 宽角标:超过两位(99+)
      const wide = text3.length > 2
      const width = wide === true ? BADGE_WIDE_WIDTH : BADGE_WIDTH
      const corner = badgeSideOf(ball, width)
      const right = corner.endsWith('right')
      const bottom = corner.startsWith('bottom')
      const left = right === true ? ball.x + BALL_SIZE - BADGE_INSET - width : ball.x + BADGE_INSET
      const top = bottom === true ? ball.y + BALL_SIZE - BADGE_INSET - BADGE_HEIGHT : ball.y + BADGE_INSET
      const keep = (value, limit) => Math.min(Math.max(0, value), Math.max(0, limit))
      return { corner, wide, left: keep(left, window.innerWidth - width), top: keep(top, window.innerHeight - BADGE_HEIGHT) }
    }
    function defaultPanelRect(ball) {
      const fitsAbove = ball.y >= PANEL_HEIGHT && ball.x + BALL_SIZE >= PANEL_WIDTH
      if (fitsAbove) {
        return { left: ball.x + BALL_SIZE - PANEL_WIDTH, top: ball.y - PANEL_HEIGHT, width: PANEL_WIDTH, height: PANEL_HEIGHT }
      }
      const fitsLeft = ball.x >= PANEL_WIDTH && window.innerHeight >= PANEL_HEIGHT
      if (fitsLeft) {
        return { left: ball.x - PANEL_WIDTH, top: window.innerHeight - PANEL_HEIGHT, width: PANEL_WIDTH, height: PANEL_HEIGHT }
      }
      const width = Math.min(PANEL_WIDTH, Math.max(0, window.innerWidth))
      const height = Math.min(PANEL_HEIGHT, Math.max(0, window.innerHeight))
      return {
        left: Math.max(0, window.innerWidth - width),
        top: Math.max(0, window.innerHeight - height),
        width,
        height,
      }
    }
    // 像素模型:两区各有最小高度,一区到底就停住(r24 L34);实测高度为 0 时退回百分比钳制
    const splitDragOf = (startSplit, deltaPx, paneHeight) => {
      if (!(paneHeight > 0)) return Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, startSplit + (deltaPx / PANEL_MIN_HEIGHT) * 100))
      const usable = paneHeight - SPLITTER_HEIGHT
      if (usable < LIST_MIN_HEIGHT + LOG_MIN_HEIGHT) return LIST_MIN_HEIGHT / (LIST_MIN_HEIGHT + LOG_MIN_HEIGHT) * 100
      const listHeight = Math.min(usable - LOG_MIN_HEIGHT, Math.max(LIST_MIN_HEIGHT, (startSplit / 100) * usable + deltaPx))
      return (listHeight / usable) * 100
    }
    const badgeTextOf = (count) => count > 99 ? '99+' : String(count)
    const BALL_PHASE = { INITIAL: 'initial', PLACED: 'placed' }
    function ballOnResize(phase, current, side = BALL_SIDE.RIGHT) {
      if (phase === BALL_PHASE.INITIAL) return defaultBallPosition()
      return side === null ? refitBall(current) : snapBall(current, null, side)
    }
    function ballOnGesture(phase) {
      return phase === BALL_PHASE.INITIAL ? BALL_PHASE.PLACED : phase
    }
    const BALL_STORAGE_KEY = 'dsh-run-dashboard:ball-position'
    function ballStorageOf(win) {
      return browserStorageOf(win)
    }
    function readBallPlacement(storage) {
      if (!storage || typeof storage.getItem !== 'function') return null
      try {
        const raw = storage.getItem(BALL_STORAGE_KEY)
        if (typeof raw !== 'string') return null
        const saved = JSON.parse(raw)
        if (saved === null || typeof saved !== 'object' || Array.isArray(saved)) return null
        if (saved.side !== null && saved.side !== BALL_SIDE.LEFT && saved.side !== BALL_SIDE.RIGHT) return null
        if (!Number.isFinite(saved.x) || !Number.isFinite(saved.y)) return null
        return { x: saved.x, y: saved.y, side: saved.side }
      } catch {
        return null
      }
    }
    function restoreBallPlacement(storage, viewport) {
      const saved = readBallPlacement(storage)
      if (saved === null) return null
      if (saved.side === null) return { ball: refitBall(saved, viewport), side: null }
      return { ball: snapBall(saved, viewport, saved.side), side: saved.side }
    }
    function writeBallPlacement(storage, ball, side) {
      if (!storage || typeof storage.setItem !== 'function') return false
      try {
        storage.setItem(BALL_STORAGE_KEY, JSON.stringify({ x: ball.x, y: ball.y, side }))
        return true
      } catch {
        return false
      }
    }
    function badgeElementOf(ball, text3) {
      const place = badgePlacementOf(ball, text3)
      const className = ['rd-ball-badge', `rd-ball-badge--${place.corner}`, place.wide === true ? 'rd-ball-badge--wide' : ''].filter((name) => name !== '').join(' ')
      const offset = { left: place.left - ball.x - BALL_BORDER, top: place.top - ball.y - BALL_BORDER }
      return h('span', { className, 'aria-hidden': 'true', style: { left: `${offset.left}px`, top: `${offset.top}px` } }, text3)
    }
    function RunDashboardRoot({ bus } = {}) {
      const ballBootRef = useRef(null)
      if (ballBootRef.current === null) {
        const viewport = { width: window.innerWidth, height: window.innerHeight }
        const restored = restoreBallPlacement(ballStorageOf(), viewport)
        ballBootRef.current = restored === null
          ? { ball: defaultBallPosition(), side: BALL_SIDE.RIGHT, placed: false }
          : { ball: restored.ball, side: restored.side, placed: true }
      }
      const ballBoot = ballBootRef.current
      const panelBootRef = useRef(null)
      if (panelBootRef.current === null) {
        panelBootRef.current = { rect: readPanelRect(browserStorageOf()) }
      }
      const [expanded, setExpanded] = useState(false)
      const [ball, setBall] = useState(ballBoot.ball)
      const [panelRect, setPanelRect] = useState(null)
      const ballRef = useRef(ballBoot.ball)
      const panelRef = useRef(panelRect)
      const panelCommittedRef = useRef(panelBootRef.current.rect)
      const ballCommittedRef = useRef(ballBoot.ball)
      const ballPhaseRef = useRef(ballBoot.placed ? BALL_PHASE.PLACED : BALL_PHASE.INITIAL)
      const ballSideRef = useRef(ballBoot.side)
      const suppressClickRef = useRef(0)
      const onCounts = useRef(null)
      const shake = useRef(null)
      const [runningCount, setRunningCount] = useState()
      const badgeRuns = useRef(null)
      const ballButton = useRef(null)
      const panelElement = useRef(null)
      const wasExpanded = useRef(false)
      React.useLayoutEffect(() => {
        if (expanded) panelElement.current?.querySelector('[data-role="reload"]')?.focus({ preventScroll: true })
        else if (wasExpanded.current) ballButton.current?.focus({ preventScroll: true })
        wasExpanded.current = expanded
      }, [expanded])
      const dragRef = useRef(null)
      const panelDragRef = useRef(null)
      // 面板内 Panel 挂上来的重新加载入口:标题栏按钮经它调用
      ballRef.current = ball
      panelRef.current = panelRect
      useEffect(() => bus?.subscribe(payload => {
        if (isRunCounts(payload)) return onCounts.current?.(payload)
        if (payload?.type !== AI_RUN_NOTIFY_TYPE || !ballButton.current) return
        shake.current?.cancel()
        if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
        shake.current = ballButton.current.animate?.(BALL_SHAKE_FRAMES, { duration: BALL_SHAKE_MS })
      }), [bus])
      useEffect(() => {
        if (expanded === true) return undefined
        const request = new AbortController()
        const show = runs => {
          badgeRuns.current = runs
          setRunningCount(ballBadgeOf({ ok: runs !== null, runs }))
        }
        show(badgeRuns.current)
        onCounts.current = snapshot => {
          request.abort()
          show(snapshot.ok ? snapshot.runs : null)
        }
        void fetchJson('/runs', { signal: request.signal }).catch(() => null).then(data => {
          if (request.signal.aborted) return
          if (data?.ok === true && Array.isArray(data.runs)) show(data.runs)
          else if (data?.code === 'store/corrupted' || !badgeRuns.current) show(null)
        })
        return () => {
          request.abort()
          onCounts.current = null
          shake.current?.cancel()
          shake.current = null
        }
      }, [expanded])
      useEffect(() => {
        if (ballPhaseRef.current !== BALL_PHASE.PLACED) return
        writeBallPlacement(ballStorageOf(), ballCommittedRef.current, ballSideRef.current)
      }, [])
      const cancelGesture = useCallback((pointerId = null) => {
        if (dragRef.current && (pointerId === null || dragRef.current.pointerId === pointerId)) {
          dragRef.current = null
          ballRef.current = ballCommittedRef.current
          setBall(ballRef.current)
        }
        if (panelDragRef.current && (pointerId === null || panelDragRef.current.pointerId === pointerId)) {
          panelDragRef.current = null
          const remembered = panelCommittedRef.current
          panelRef.current = remembered === null ? null : fitPanelRect(remembered)
          setPanelRect(panelRef.current)
        }
      }, [])
      useEffect(() => {
        const onBlur = () => cancelGesture()
        const onResize = () => {
          cancelGesture()
          if (ballPhaseRef.current === BALL_PHASE.INITIAL) ballSideRef.current = BALL_SIDE.RIGHT
          const previous = ballCommittedRef.current
          const next = ballOnResize(ballPhaseRef.current, previous, ballSideRef.current)
          ballCommittedRef.current = next
          ballRef.current = next
          setBall(next)
          if (ballPhaseRef.current === BALL_PHASE.PLACED && (next.x !== previous.x || next.y !== previous.y)) {
            writeBallPlacement(ballStorageOf(), next, ballSideRef.current)
          }
          if (!expanded || !panelCommittedRef.current) return
          // 视口临时变窄只影响显示，恢复后仍使用用户最后一次拖放的位置与尺寸。
          panelRef.current = fitPanelRect(panelCommittedRef.current)
          setPanelRect(panelRef.current)
        }
        window.addEventListener('resize', onResize)
        window.addEventListener('blur', onBlur)
        return () => {
          window.removeEventListener('resize', onResize)
          window.removeEventListener('blur', onBlur)
        }
      }, [expanded, cancelGesture])
      const closePanel = () => {
        if (pageSession.deepOpen === true || pageSession.editorState !== null) return
        if (pageSession.editorOpening) {
          pageSession.editorOpening.abort()
          pageSession.editorOpening = null
          pageSession.editorBusy = false
        }
        cancelGesture()
        setExpanded(false)
      }
      // Esc 一律作用于最上层:菜单、搜索条、模态框开着时归它们,没收到时才收起面板。
      // 面板本身不一定持有焦点,所以挂在文档捕获阶段先判一层,命中浮层就不收面板
      useEffect(() => {
        if (expanded !== true) return undefined
        const doc = globalThis.document
        const onDocKey = (event) => {
          if (event?.key !== 'Escape') return
          if (event.defaultPrevented === true || doc.querySelector('.rd-more[open]')) return
          if (event.isComposing === true || event.keyCode === 229) return
          // 列表搜索框的 Esc 由输入框自己的 keydown 清空/失焦,文档捕获层不能抢着收起面板
          if (event.target?.getAttribute?.('data-role') === 'list-search-input') return
          if (doc.querySelector('[data-role="row-menu"], .rd-editor-overlay, .rd-deep-root')) return
          if (event.target?.closest?.('dialog[open], [role="dialog"], [role="alertdialog"]:not([data-role="confirm"])')) return
          const dismiss = doc.querySelector('.rd-float-panel [data-role="confirm-cancel"]') ?? doc.querySelector('.rd-find [data-find="close"]')
          event.preventDefault()
          event.stopPropagation()
          if (dismiss) return dismiss.click()
          closePanel()
        }
        doc?.addEventListener?.('keydown', onDocKey, true)
        return () => doc?.removeEventListener?.('keydown', onDocKey, true)
      }, [expanded])
      const openPanel = useCallback(() => {
        const anchor = refitBall(ballRef.current)
        const remembered = panelCommittedRef.current
        const restored = fitPanelRect(remembered ?? defaultPanelRect(anchor))
        if (remembered === null) panelCommittedRef.current = restored
        setPanelRect(restored)
        setExpanded(true)
      }, [])
      const onPointerDown = useCallback(
        (event) => {
          if (event.button !== 0 || event.isPrimary === false || dragRef.current) return
          suppressClickRef.current = 0
          dragRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            originX: ball.x,
            originY: ball.y,
            moved: false,
            viewport: { width: window.innerWidth, height: window.innerHeight }
          }
          try {
            event.currentTarget.setPointerCapture?.(event.pointerId)
          } catch {
          }
        },
        [ball]
      )
      const onPointerMove = useCallback((event) => {
        const drag = dragRef.current
        if (!drag || drag.pointerId !== event.pointerId) return
        const dx = event.clientX - drag.startX
        const dy = event.clientY - drag.startY
        if (Math.abs(dx) > DRAG_THRESHOLD || Math.abs(dy) > DRAG_THRESHOLD) drag.moved = true
        if (drag.moved === false) return
        const next = clampBall({ x: drag.originX + dx, y: drag.originY + dy }, drag.viewport)
        setBall(next)
        ballRef.current = next
      }, [])
      const onPointerUp = useCallback((event) => {
        const drag = dragRef.current
        if (!drag || drag.pointerId !== event.pointerId) return
        dragRef.current = null
        if (!drag.moved) return
        ballPhaseRef.current = ballOnGesture(ballPhaseRef.current)
        const viewport = { width: window.innerWidth, height: window.innerHeight }
        const settled = settleBall(ballRef.current, viewport)
        ballSideRef.current = settled.side
        ballRef.current = settled.ball
        ballCommittedRef.current = settled.ball
        setBall(settled.ball)
        writeBallPlacement(ballStorageOf(), settled.ball, settled.side)
        suppressClickRef.current = Date.now()
      }, [])
      const onBallClick = useCallback(() => {
        const suppressedAt = suppressClickRef.current
        if (suppressedAt !== 0 && Date.now() - suppressedAt <= DRAG_CLICK_MS) {
          suppressClickRef.current = 0
          return
        }
        suppressClickRef.current = 0
        openPanel()
      }, [openPanel])
      const onPanelBarDown = useCallback((event) => {
        if (event.button !== 0 || event.isPrimary === false || panelDragRef.current) return
        const hit = event.target
        if (typeof hit?.closest === 'function' && hit.closest('.rd-float-close, .rd-float-reload') !== null) return
        const rect = panelRef.current
        if (rect === null) return
        panelDragRef.current = { pointerId: event.pointerId, mode: 'move', startX: event.clientX, startY: event.clientY, origin: rect, moved: false }
        event.currentTarget.setPointerCapture?.(event.pointerId)
        event.preventDefault()
      }, [])
      const onResizeDown = useCallback((event) => {
        if (event.button !== 0 || event.isPrimary === false || panelDragRef.current) return
        event.stopPropagation()
        const rect = panelRef.current
        if (rect === null) return
        const direction = event.currentTarget?.getAttribute?.('data-resize')
        if (Object.hasOwn(PANEL_RESIZE_HANDLES, direction) !== true) return
        panelDragRef.current = { pointerId: event.pointerId, mode: 'resize', direction, startX: event.clientX, startY: event.clientY, origin: rect, moved: false }
        event.currentTarget.setPointerCapture?.(event.pointerId)
        event.preventDefault()
      }, [])
      const onPanelPointerMove = useCallback((event) => {
        const drag = panelDragRef.current
        if (!drag || drag.pointerId !== event.pointerId) return
        const dx = event.clientX - drag.startX
        const dy = event.clientY - drag.startY
        const next = drag.mode === 'move'
          ? clampPosition({ ...drag.origin, left: drag.origin.left + dx, top: drag.origin.top + dy })
          : resizePanelRect(drag.origin, drag.direction, dx, dy, { width: window.innerWidth, height: window.innerHeight })
        drag.moved = drag.moved || next.left !== drag.origin.left || next.top !== drag.origin.top || next.width !== drag.origin.width || next.height !== drag.origin.height
        panelRef.current = next
        setPanelRect(next)
      }, [])
      const onPanelPointerUp = useCallback((event) => {
        const drag = panelDragRef.current
        if (!drag || drag.pointerId !== event.pointerId) return
        panelDragRef.current = null
        if (drag.moved !== true) return
        const committed = panelRef.current
        if (committed === null) return
        const remembered = mergePanelGesture(panelCommittedRef.current, drag.origin, committed)
        panelCommittedRef.current = remembered
        writePanelRect(browserStorageOf(), remembered)
      }, [])
      const onPanelPointerCancel = useCallback((event) => {
        cancelGesture(event.pointerId)
      }, [cancelGesture])
      const onPointerCancel = useCallback((event) => {
        cancelGesture(event.pointerId)
      }, [cancelGesture])
      if (expanded) {
        const rect = panelRect ?? defaultPanelRect(refitBall(ball))
        return h(
          'div',
          { className: 'rd-float-panel', ref: panelElement, tabIndex: -1, style: { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` } },
          h(Panel, { width: rect.width, height: rect.height, closePanel, dragTitle: onPanelBarDown, onCounts, badgeRuns,
            barProps: { className: 'rd-float-bar', onPointerMove: onPanelPointerMove, onPointerUp: onPanelPointerUp, onPointerCancel: onPanelPointerCancel, onLostPointerCapture: onPanelPointerCancel },
          }),
          ...Object.entries(PANEL_RESIZE_HANDLES).map(([direction, axes]) => h('div', {
            key: direction,
            className: `rd-float-resize ${axes.horizontal !== null && axes.vertical !== null ? 'rd-float-resize--corner' : 'rd-float-resize--edge'}`,
            'data-resize': direction,
            title: '调整大小',
            onPointerDown: onResizeDown,
            onPointerMove: onPanelPointerMove,
            onPointerUp: onPanelPointerUp,
            onPointerCancel: onPanelPointerCancel,
            onLostPointerCapture: onPanelPointerCancel,
          }))
        )
      }
      return h(
        'button',
        {
          type: 'button',
          ref: ballButton,
          className: 'rd-ball',
          title: PANEL_LABEL,
          'aria-label': PANEL_LABEL,
          style: { left: `${ball.x}px`, top: `${ball.y}px` },
          onPointerDown,
          onPointerMove,
          onPointerUp,
          onPointerCancel,
          onLostPointerCapture: onPointerCancel,
          onClick: onBallClick
        },
        h(BallMark, {}),
        runningCount > 0 ? badgeElementOf(ball, badgeTextOf(runningCount)) : null
      )
    }
    function clampSize(rect) {
      const maxWidth = Math.max(0, window.innerWidth)
      const maxHeight = Math.max(0, window.innerHeight)
      const width = Math.min(Math.max(PANEL_MIN_WIDTH, rect.width), maxWidth)
      const height = Math.min(Math.max(PANEL_MIN_HEIGHT, rect.height), maxHeight)
      return { ...rect, width, height }
    }
    function clampPosition(rect) {
      const left = Math.min(Math.max(0, rect.left), Math.max(0, window.innerWidth - rect.width))
      const top = Math.min(Math.max(0, rect.top), Math.max(0, window.innerHeight - rect.height))
      return { ...rect, left, top }
    }
    function fitPanelRect(rect) {
      return clampPosition(clampSize(rect))
    }
    function resizePanelAxis(position, size, delta, edge, limit, minimum) {
      if (edge === 'end') {
        const available = Math.max(0, limit - position)
        return {
          position,
          size: Math.min(Math.max(size + delta, Math.min(minimum, available)), available),
        }
      }
      if (edge === 'start') {
        const end = Math.min(position + size, limit)
        const next = Math.min(Math.max(size - delta, Math.min(minimum, end)), end)
        return { position: end - next, size: next }
      }
      return { position, size }
    }
    function resizePanelRect(origin, direction, dx, dy, viewport) {
      const axes = PANEL_RESIZE_HANDLES[direction]
      if (axes === undefined) return origin
      const horizontal = resizePanelAxis(origin.left, origin.width, dx, axes.horizontal, viewport.width, PANEL_MIN_WIDTH)
      const vertical = resizePanelAxis(origin.top, origin.height, dy, axes.vertical, viewport.height, PANEL_MIN_HEIGHT)
      return { left: horizontal.position, top: vertical.position, width: horizontal.size, height: vertical.size }
    }
    function mergePanelGesture(remembered, origin, next) {
      const base = remembered ?? origin
      return {
        left: next.left !== origin.left ? next.left : base.left,
        top: next.top !== origin.top ? next.top : base.top,
        width: next.width !== origin.width ? next.width : base.width,
        height: next.height !== origin.height ? next.height : base.height,
      }
    }
    // 设置区在独立文件里:执行目标、执行环境与 SDK 三块共用面板的 rd-* 样式
    const SettingsSection = createSettingsSection({
      h,
      toolIcon,
      hooks: { useState, useEffect, useCallback, useRef },
      request: (path, init) => fetchJson(path, init),
      copyText: writeClipboard,
    })
    const mountRoot = (bus) => {
      const body = globalThis.document?.body
      if (!body) return () => {
      }
      for (const stale of body.querySelectorAll(`[${ROOT_ATTR}]`)) stale.remove()
      const host = body.ownerDocument.createElement('div')
      host.setAttribute(ROOT_ATTR, '')
      body.appendChild(host)
      let root = null
      try {
        root = ReactDOMClient.createRoot(host)
      } catch {
        host.remove()
        return () => {
        }
      }
      root.render(h(RunDashboardRoot, { bus }))
      return () => {
        try {
          root.unmount()
        } catch {
        }
        host.remove()
      }
    }
    return {
      // workspaces 参与注入:它是同批挂载的 client 服务,不写进 inject 会拿到空 scope
      inject: ['slots', 'sessions', 'workspaces'],
      apply(ctx) {
        ensureStyle(globalThis.document)
        const bus = commonTools.setupCommonTools?.(ctx)
        // 禁用再启用:结束上一轮页面会话,一切从初值开始,并换一个新会话号
        pageGeneration += 1
        disposeEditor()
        Object.assign(pageSession, emptyPageSession())
        const sessions = ctx.get('sessions') ?? null
        const workspaces = ctx.get('workspaces') ?? null
        pageSession.sessions = sessions
        pageSession.workspaces = workspaces
        const activation = Symbol('run-dashboard uiWorkspace')
        if (typeof ctx.inject === 'function') {
          ctx.inject(['uiWorkspace'], navigationCtx => {
            const uiWorkspace = navigationCtx.get('uiWorkspace') ?? null
            pageSession.uiWorkspace = uiWorkspace
            pageSession.uiWorkspaceActivation = activation
            navigationCtx.effect(() => () => {
              if (pageSession.uiWorkspaceActivation !== activation) return
              pageSession.uiWorkspace = null
              pageSession.uiWorkspaceActivation = null
            }, 'run-dashboard ui workspace')
          })
        }
        const sessionList = sessions?.list
        const stopSessionWatch = typeof sessionList?.subscribe === 'function' ? sessionList.subscribe(() => {
          currentSessionId = mainSessionIdOf(sessionList.getSnapshot())
        }) : () => {}
        currentSessionId = mainSessionIdOf(sessionList?.getSnapshot?.())
        let disposeRoot = null
        ctx.effect(() => {
          disposeRoot = mountRoot(bus)
          return () => {
            // 先作废这一轮:会话号前进后,在途响应回来时一律对不上
            pageGeneration += 1
            disposeEditor()
            disposeRoot?.()
            disposeRoot = null
            globalThis.document?.getElementById(STYLE_ID)?.remove()
          }
        }, 'run-dashboard floating ball')
        ctx.effect(
          () => () => {
            stopSessionWatch()
          },
          'run-dashboard session watch'
        )
        ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register(
          { name: 'settings.section', id: PANEL_ID, order: 60, label: () => PANEL_LABEL },
          () => h(SettingsSection)
        )), 'run-dashboard settings section')
        ctx.effect(() => {
          editorHalf.ensureEditorStyle(globalThis.document)
          return () => editorHalf.removeEditorStyle(globalThis.document)
        }, 'run-dashboard editor style')
      },
      // 配置编辑器半区:同一次自注册交出,面板打开编辑器时直接用这一份,不再有第二个 exports 子路径
      editor: editorHalf,
      // 纯函数给测试用:不碰 DOM,不需要挂载组件
      __testing: {
        // 真实悬浮根与面板:DOM 测试挂生产入口(点球展开),不再复刻布局
        RunDashboardRoot,
        Panel,
        pageSession,
        createSessionState,
        mainSessionIdOf,
        badgeTextOf,
        ballBadgeOf,
        // 行徽章:按状态取文字与配色,失败态仍是「已停止」
        badgeTextOfRun,
        badgeClassOfRun,
        failureTitleOf,
        clampSize,
        clampPosition,
        fitPanelRect,
        resizePanelRect,
        mergePanelGesture,
        defaultPanelRect,
        defaultBallPosition,
        LOG_WRAP_STORAGE_KEY,
        readLogWrap,
        writeLogWrap,
        PANEL_RECT_STORAGE_KEY,
        readPanelRect,
        writePanelRect,
        BALL_STORAGE_KEY,
        ballStorageOf,
        readBallPlacement,
        restoreBallPlacement,
        writeBallPlacement,
        clampBall,
        snapSideOf,
        snapBall,
        settleBall,
        refitBall,
        badgeSideOf,
        badgePlacementOf,
        splitDragOf,
        SPLITTER_HEIGHT,
        LIST_MIN_HEIGHT,
        LOG_MIN_HEIGHT,
        BALL_PHASE,
        ballOnResize,
        ballOnGesture,
        DRAG_CLICK_MS,
        BALL_SIZE,
        BALL_SNAP_THRESHOLD,
        VIEWPORT_MARGIN,
        BADGE_WIDTH,
        BADGE_WIDE_WIDTH,
        BADGE_HEIGHT,
        BADGE_INSET,
        BALL_BORDER,
        BADGE_TEXT_MIX,
        PANEL_MIN_WIDTH,
        PANEL_MIN_HEIGHT,
        BODY_MIN_HEIGHT,
        TARGET_TYPES,
        TARGET_FIELDS,
        TARGET_FIELD_LABELS,
        targetPayloadOf,
        SettingsSection,
        stripTrailingCr,
        mergeLogLines,
        nextStep,
        LOG_STEPS,
        // 日志区:显示判定、已清空态、瞬时提示、跟随规则
        LOG_DISPLAY,
        CONFIRMED_TERMINAL,
        TRANSIENT_MS,
        transientText,
        displayModeOf,
        logActionsVisibleOf,
        clearDisplayOf,
        nextClearedView,
        enterCleared,
        leaveCleared,
        pushTransient,
        pendingTransientOf,
        followOutput, captureLogAnchor, restoreLogAnchor,
        followOnScroll,
        followOnResize,
        startNoticeOf,
        loadingOf,
        displaysContent,
        atStartOf,
        visibleLogLinesOf,
        appendLogText,
        applyRunFrame,
        frameSourceOf,
        acceptsOnGlobal,
        GLOBAL_FRAME_KINDS,
        seqOrderOf,
        registerHole,
        matchHole,
        codeUnitSafeCut,
        // 面板标识与帧订阅
        PANEL_HEADER,
        PANEL_ID_VALUE,
        panelIdOf,
        frameStreamUrl,
        // 帧文本并入区间
        utf8BytesOf,
        rowsOfPage,
        joinByLine,
        betweenLines,
        // 断线恢复
        RECOVER,
        LOG_RECOVER_PAGE_LINES,
        LOG_RECOVER_MAX_PAGES,
        LOG_RECOVER_MAX_FAILURES,
        recoveryState,
        anchorOf,
        recoveryOnDisconnect,
        retryOutcomeOf,
        catchupReachesPage,
        catchupHoleOf,
        pickCatchupRows,
        catchupEndOf,
        recoverTriggerOf,
        recoveryCounts,
        recoveryAfterFailure,
        stageFrame,
        releaseStaged,
        // 缺口分隔条
        GAP_LEFT,
        GAP_RIGHT,
        gapBarsOf,
        holeBarsOf,
        mergeGapBars,
        gapBarsBeforeLine,
        gapBarsAtTail,
        headGapOf,
        tailGapOf
      }
    }
  }
})
