(() => {
// 运行看板 client 半区:宿主 shell.overlay 里注册唯一条目,条目内是三态状态机
//   ① 球 ──单击──► ② 快速浮层 ──点服务行──► ③ 侧滑窗
//     ▲                │                        │
//     └────单击─────────┴────────单击球──────────┘
// 单手势循环,单击与双击不并存(DESIGN D7)。
//
// 数据面两半:M4 起用 REST `GET /runs` 拿实例列表(2s 一拍,页面隐藏时不拍),bus 的 state/log 帧
// 到达即立刻补一拍;日志正文走 REST `since` 补齐,游标与 bus 帧同一坐标,断线不重不漏。
// 拖动 / 夹取 / 贴边 / 持久化照 dsh-stock-assistant 的 useFloatingDrag + clampFloatPlacement,
// 只换状态语义。无构建:createElement + 一次性样式注入;IIFE 书挡,顶层零词法声明。

/* LOGIC-BEGIN */
// 模块身份:注册 id 与 data-plugin 标记同值,只是由这里设成不变式,不靠人肉对齐
const MODULE_ID = '@mzzsfy/dsh-run-dashboard'
const STYLE_ID = 'dsh-run-dashboard-style'
const LOG_TAG = '[dsh-run-dashboard] '
const OVERLAY_SLOT = 'shell.overlay'
const API_PREFIX = '/api/run-dashboard'
const RUNS_PATH = API_PREFIX + '/runs'
// 终端控制序列:CSI(颜色/光标)与 OSC(标题等)。协议文本保留原样以保证游标字节精确,
// 剥离只发生在渲染这一侧
const ANSI_PATTERN = /\u001B\][^\u0007]*\u0007|\u001B\[[0-9;?]*[ -/]*[@-~]/gu

// 视口夹取的边距:与股票插件同一常量名与口径
const FLOAT_MARGIN = 8
// 球的 CSS 契约尺寸:首帧测量还没回来时用它算落点与夹取,量到之后以实测值为准
const FLOAT_BALL_SIZE = 44
const FLOAT_BALL_HEIGHT = FLOAT_BALL_SIZE
// 球心离屏幕边不足这个距离时给吸附,缩到边上而不是飘在屏幕中间(DESIGN 3.5)
const FLOAT_EDGE_SNAP = 100
// 松手前位移超过这个值才算拖动,否则"按住再松开"会被当成点了几像素而不是单击
const FLOAT_DRAG_THRESHOLD = 3
// 页面缩放的换算比在千分位上有取整误差
const SCALE_EPSILON = 0.01
// 位置偏好:归一化坐标(0-1),键名带插件前缀避免与股票插件撞键
const PLACEMENT_KEY = 'rd-float-placement'
// 快速浮层的尺寸契约:首帧按它夹取,量到之后按实测;宽高都比球大得多,给足余量
const PEEK_FALLBACK = { width: 304, height: 288 }
const PEEK_GAP = 12
// 侧滑窗:DEFAULT_WIDTH 是规格值,上限是视口的 90%(拖宽即"全屏"),下限保证工具栏排得下。
// 宽度含 1px 左边框:上限按 border-box 算,否则贴右摆放时右缘会溢出视口 1px
const DRAWER_DEFAULT_WIDTH = 540
const DRAWER_MAX_RATIO = 0.9
const DRAWER_MIN_WIDTH = 360
// 多窗并排(DESIGN 3.6 的"最多 3 个"):并排列数上限、窗与窗的视觉间距、
// 空间不够时宽度下限逐级放宽的绝对下限(低于它工具条就要换行,并排意义消失)
const DRAWER_MAX_WINDOWS = 3
const DRAWER_GUTTER = 6
const DRAWER_FLOOR_MIN = 240
// 窗口顺序变更后,新窗与刚点到的那扇窗的 z-index 下限:栈顶要给点过的窗
const DRAWER_Z_BASE = 1
// 淡出提示的存活时长:自增序号让它可重入(连点第四次也重新计时)
const DRAWER_NOTICE_MS = 2400
// 字号档位:日志体的 px 与行高按 1.45 倍走,最大档不超过界面正文字号
const LOG_FONT_STEPS = Object.freeze([11, 12, 13, 14])
const LOG_FONT_DEFAULT = 1
// 宿主右栏的宽度以 CSS 变量暴露;变量没定义时避让量为 0,这是宿主契约而非本包的兜底值
const RIGHT_SIDEBAR_VAR = '--dsw-right-sidebar-width'
// 列表轮询:页面可见时一拍;bus 帧到达会额外触发一拍
const RUNS_POLL_MS = 2000
// 日志体渲染上限:虚拟滚动留给 M5,这里按行数截尾,免得长跑服务把 DOM 撑爆
const LOG_LINES_LIMIT = 2000
const LOG_PAGE_LIMIT = 64
// 侧滑窗的初始宽度与"当前打开哪个实例"是 UI 偏好而非数据,存在 sessionStorage:
// 刷新页面后照旧,关掉宿主窗口即清
const DRAWER_PREF_KEY = 'rd-drawer'

// 状态槽:ok / warn / danger 三色,其余归 idle(DESIGN 3.4 的状态机)
const STATE_TONE = Object.freeze({ running: 'ok', starting: 'warn', queued: 'warn', stopping: 'warn', failed: 'danger', stopped: 'idle' })
// 球面字形:实心=有在跑,半实心=有在编译/排队,感叹号=有失败,空心=全停
const STATE_MARK = Object.freeze({ running: '●', warn: '◐', danger: '● !', idle: '○' })
const STATE_TEXT = Object.freeze({ running: '运行中', starting: '启动中', queued: '排队中', stopping: '停止中', failed: '已失败', stopped: '已停止' })
// 球面计数只数"活着"的实例:终态不进计数,失败单独用红色与感叹号占位
const ALIVE_STATES = Object.freeze(['queued', 'starting', 'running', 'stopping'])
// 重启前的等待:服务端拒绝"旧实例还活着就再启",要等到它落终态。
// 轮询次数乘以间隔即最长等待时长,按停止通常一秒内完成留出宽裕
const RESTART_SETTLE_INTERVAL_MS = 200
const RESTART_SETTLE_ATTEMPTS = 25
const DURATION_UNITS = Object.freeze([
  { tag: 'h', per: 60 * 60 * 1000 },
  { tag: 'm', per: 60 * 1000 },
  { tag: 's', per: 1000 },
])
// 运行行(菜单/侧滑窗共用)的展示优先级:要靠前的是"现在该看的"
const LIST_ORDER = Object.freeze({ running: 0, starting: 1, stopping: 2, queued: 3, failed: 4, stopped: 5 })
// 归一化坐标的贴边带:离两端不足两成算贴着那条边,中间按反解值
const EDGE_RATIO = 0.2
// 侧滑窗可见行数下限:窗口再矮也要留出日志体
const DRAWER_MIN_ROWS = 8
// 代码详情页按钮(DESIGN 3.7):宿主唯一提供的文件级头部槽,与官方 open-in-app 并列
const DOCUMENT_ACTIONS_SLOT = 'sidebar.right.tab.document.actions'
// 语言判定必须与 host 半区 src/lib/fileaction.mjs 同表:client 无构建、不能 import,
// 两处表一致由 test/client-fileaction.test.mjs 的 parity 用例守住
const FILE_LANGUAGES = Object.freeze({
  '.js': 'node', '.mjs': 'node', '.ts': 'node', '.java': 'java', '.py': 'python', '.go': 'go',
})
const FILE_LANGUAGE_LABEL = Object.freeze({ node: 'Node.js', java: 'Java', python: 'Python', go: 'Go' })
const FILE_SUPPORTED_HINT = Object.keys(FILE_LANGUAGES).join(' ')
// 语言识别只需要扩展名:取路径最后一段末次点号之后的部分,统一小写
const extensionOf = (path) => {
  const name = String(path ?? '')
  const dot = name.lastIndexOf('.')
  const slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'))
  return dot > slash ? name.slice(dot).toLowerCase() : ''
}
const fileLanguageOf = (absolutePath) => FILE_LANGUAGES[extensionOf(absolutePath)] ?? null

// 单个实例落在哪个语义槽:未知状态归 idle,不猜
const toneOf = (state) => STATE_TONE[state] ?? 'idle'
// 侧滑窗工具条的空闲提示:清空、导出都要说清"现在没东西可做",不是静默失败
const EMPTY_PAIRS = Object.freeze({ clear: '没有日志可清', export: '没有日志可导出' })
/* LOGIC-END */

/* SBUILD-BEGIN */
// 包局部 token 层:overlay 条目脱离各栏容器, 必须自带 token;只引宿主 --dsw-alias-*,
// 不留字面 fallback,规则内不写裸色值(暗色主题靠别名自动切换)
const CSS = `
.rd-overlay{--rd-accent:var(--dsw-alias-brand-primary);--rd-bg:var(--dsw-alias-bg-layer-1);--rd-bg-sub:var(--dsw-alias-bg-layer-2);--rd-bg-muted:var(--dsw-alias-bg-module-platform);--rd-border:var(--dsw-alias-border-l2);--rd-border-strong:var(--dsw-alias-border-l3);--rd-text:var(--dsw-alias-label-primary);--rd-text-sub:var(--dsw-alias-label-secondary);--rd-text-dim:var(--dsw-alias-label-tertiary);--rd-hover:var(--dsw-alias-interactive-bg-hover);--rd-ok:var(--dsw-alias-state-success-primary);--rd-warn:var(--dsw-alias-state-warn-primary);--rd-danger:var(--dsw-alias-state-error-primary);--rd-radius-sm:var(--dsw-radius-sm);--rd-radius-md:var(--dsw-radius-md);--rd-shadow:var(--dsw-shadow-lv3);--rd-size-ball:${FLOAT_BALL_SIZE}px;position:fixed;inset:0;pointer-events:none;z-index:2147483000;font-size:12px;line-height:18px;color:var(--rd-text);font-family:inherit}
.rd-overlay button{font:inherit;color:inherit;background:none;border:0;margin:0;padding:0;cursor:pointer}
.rd-overlay button:disabled{opacity:.5;cursor:not-allowed}
.rd-overlay *{box-sizing:border-box}
.rd-ball{--rd-tone:var(--rd-text-dim);position:absolute;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:0;width:var(--rd-size-ball);height:var(--rd-size-ball);border-radius:50%;background:var(--rd-tone);color:var(--dsw-alias-bg-base);border:1px solid var(--rd-tone);box-shadow:var(--rd-shadow);pointer-events:auto;touch-action:none;user-select:none;z-index:3;transition:box-shadow .12s ease}
.rd-ball:hover{box-shadow:0 0 0 3px var(--rd-bg-muted)}
.rd-ball--pending{visibility:hidden}
.rd-ball--ok{--rd-tone:var(--rd-ok)}
.rd-ball--warn{--rd-tone:var(--rd-warn)}
.rd-ball--danger{--rd-tone:var(--rd-danger)}
.rd-ball--idle{--rd-tone:var(--rd-bg-muted);background:var(--rd-bg);color:var(--rd-text-dim)}
/* 键盘焦点环:浮层根是 pointer-events:none,宿主全局的焦点样式到不了这里,必须自带。
   环画在球外 2px:球自己贴边摆放,内缩的环会被圆角吃掉一半 */
.rd-ball:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.rd-overlay button:focus-visible,.rd-overlay [role="button"]:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}
.rd-overlay .rd-drawer__grip:focus-visible{outline-offset:-1px}
/* 球在侧滑窗形态下被窗挡住:形态仍是"三",此时球不参与 Tab,键盘操作窗口不是空转 */
.rd-ball--covered{visibility:hidden}
.rd-ball__mark{font-size:11px;line-height:11px;white-space:nowrap}
.rd-ball__count{font-size:11px;line-height:12px;font-variant-numeric:tabular-nums}
.rd-peek{position:absolute;z-index:2;display:flex;flex-direction:column;width:${PEEK_FALLBACK.width}px;max-height:${PEEK_FALLBACK.height}px;padding:6px;gap:2px;background:var(--rd-bg);border:1px solid var(--rd-border);border-radius:var(--rd-radius-md);box-shadow:var(--rd-shadow);pointer-events:auto;overflow:hidden}
.rd-peek__head{display:flex;align-items:center;justify-content:space-between;padding:2px 6px 4px;color:var(--rd-text-dim);font-size:11px;line-height:16px}
.rd-peek__list{display:flex;flex-direction:column;gap:2px;overflow-y:auto;min-height:0}
.rd-peek__row{display:flex;align-items:center;gap:8px;min-height:28px;padding:0 6px;border-radius:var(--rd-radius-sm);text-align:left;width:100%}
.rd-peek__row:hover{background:var(--rd-hover)}
.rd-peek__name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--rd-text)}
.rd-peek__dur{color:var(--rd-text-dim);font-variant-numeric:tabular-nums;font-family:var(--ds-font-family-code)}
.rd-peek__foot{display:flex;gap:6px;padding-top:4px;border-top:.5px solid var(--rd-border)}
.rd-peek__empty{padding:10px 6px;color:var(--rd-text-sub);text-align:center}
.rd-dot{flex:none;width:8px;height:8px;border-radius:50%;background:var(--rd-text-dim)}
.rd-dot--ok{background:var(--rd-ok)}
.rd-dot--warn{background:var(--rd-warn)}
.rd-dot--danger{background:var(--rd-danger)}
.rd-btn{display:inline-flex;align-items:center;justify-content:center;gap:4px;height:24px;padding:0 8px;border-radius:var(--rd-radius-sm);color:var(--rd-text-sub);white-space:nowrap}
.rd-btn:hover{background:var(--rd-hover);color:var(--rd-text)}
.rd-btn--icon{width:24px;height:24px;padding:0}
.rd-btn--primary{background:var(--rd-accent);color:var(--dsw-alias-bg-base)}
.rd-btn--primary:hover{background:var(--dsw-alias-button-primary-hover);color:var(--dsw-alias-bg-base)}
.rd-btn--on{background:var(--rd-bg-muted);color:var(--rd-text)}
.rd-drawers{position:fixed;inset:0;z-index:1;pointer-events:none}
.rd-drawer{position:fixed;z-index:1;top:0;bottom:0;right:0;display:flex;flex-direction:column;background:var(--rd-bg);border-left:1px solid var(--rd-border);box-shadow:var(--rd-shadow);pointer-events:auto}
.rd-drawer--active{border-left-color:var(--rd-accent)}
.rd-drawer__grip{position:absolute;top:0;bottom:0;left:-3px;width:6px;cursor:col-resize;background:none;z-index:1;touch-action:none}
.rd-drawer__grip:hover{background:var(--rd-accent);opacity:.4}
.rd-drawer__head{display:flex;align-items:center;gap:8px;min-height:36px;padding:0 10px;border-bottom:.5px solid var(--rd-border)}
.rd-drawer__name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--rd-text);font-size:13px}
.rd-drawer__ord{flex:none;padding:0 6px;border-radius:999px;background:var(--rd-bg-muted);color:var(--rd-text-sub);font-size:11px;line-height:16px;font-variant-numeric:tabular-nums}
.rd-drawer__meta{color:var(--rd-text-dim);font-variant-numeric:tabular-nums;font-family:var(--ds-font-family-code)}
.rd-drawer__bar{display:flex;align-items:center;gap:2px;min-height:32px;padding:0 6px;border-bottom:.5px solid var(--rd-border);flex-wrap:wrap;row-gap:2px}
.rd-drawer__search{display:flex;align-items:center;gap:4px;flex:1;min-width:120px;height:22px;padding:0 6px;border:.5px solid var(--rd-border-strong);border-radius:var(--rd-radius-sm);background:var(--rd-bg-sub)}
.rd-drawer__search input{flex:1;min-width:0;height:18px;border:0;outline:0;background:none;color:var(--rd-text);font-family:inherit;font-size:12px}
.rd-drawer__search input:focus-visible{outline:none}
.rd-drawer__search:focus-within{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:0}
.rd-drawer__hit{flex:none;color:var(--rd-text-dim);font-variant-numeric:tabular-nums;font-size:11px}
.rd-font{display:inline-flex;align-items:center;gap:2px;flex:none}
.rd-switch{position:relative;display:inline-flex;align-items:center;gap:6px;height:24px;padding:0 4px;color:var(--rd-text-sub);cursor:pointer;white-space:nowrap}
.rd-switch input[type="checkbox"]{position:absolute;opacity:0;width:1px;height:1px;margin:0;pointer-events:none}
.rd-switch__track{position:relative;flex:none;width:34px;height:19px;border-radius:999px;background:var(--rd-bg-muted);transition:background .15s ease}
.rd-switch__thumb{position:absolute;top:1px;left:1px;width:13px;height:13px;border-radius:50%;background:var(--rd-bg);box-shadow:var(--rd-shadow);transition:transform .15s ease}
.rd-switch input[type="checkbox"]:checked + .rd-switch__track{background:var(--rd-accent)}
.rd-switch input[type="checkbox"]:checked + .rd-switch__track .rd-switch__thumb{transform:translateX(15px)}
.rd-switch input[type="checkbox"]:focus-visible + .rd-switch__track{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}
.rd-switch input[type="checkbox"]:disabled + .rd-switch__track{opacity:.5}
.rd-switch:not(:has(input[type="checkbox"]:disabled)):hover{color:var(--rd-text)}
.rd-switch:has(input[type="checkbox"]:disabled){opacity:.5;cursor:not-allowed}
.rd-drawer__log{flex:1;min-height:0;margin:0;padding:8px 10px;overflow:auto;background:var(--rd-bg-sub);color:var(--rd-text);font-family:var(--ds-font-family-code);font-size:11px;line-height:16px;white-space:pre-wrap;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.rd-drawer__log mark{background:color-mix(in srgb, var(--rd-warn) 40%, transparent);color:inherit;border-radius:2px}
.rd-drawer__log [data-rd-current="1"]{background:color-mix(in srgb, var(--rd-accent) 16%, transparent);outline:1px solid color-mix(in srgb, var(--rd-accent) 45%, transparent);border-radius:2px}
.rd-drawer__empty{padding:8px 10px;color:var(--rd-text-dim)}
.rd-notice{position:fixed;z-index:4;right:16px;bottom:16px;max-width:360px;padding:6px 10px;border-radius:var(--rd-radius-sm);background:var(--rd-bg);border:1px solid var(--rd-border-strong);box-shadow:var(--rd-shadow);color:var(--rd-text);pointer-events:none}
/* 代码详情页头部按钮:与宿主工具栏同一行,尺寸口径对齐工具条按钮(28px 高、6px 内边距) */
.rd-runfile{--rd-accent:var(--dsw-alias-brand-primary);--rd-bg:var(--dsw-alias-bg-layer-1);--rd-bg-sub:var(--dsw-alias-bg-layer-2);--rd-border:var(--dsw-alias-border-l2);--rd-border-strong:var(--dsw-alias-border-l3);--rd-text:var(--dsw-alias-label-primary);--rd-text-sub:var(--dsw-alias-label-secondary);--rd-text-dim:var(--dsw-alias-label-tertiary);--rd-hover:var(--dsw-alias-interactive-bg-hover);--rd-warn:var(--dsw-alias-state-warn-primary);--rd-danger:var(--dsw-alias-state-error-primary);--rd-radius-sm:var(--dsw-radius-sm);display:inline-flex;align-items:center;gap:4px;height:28px;padding:0 8px;margin:0;border:1px solid var(--rd-border);border-radius:var(--rd-radius-sm);background:var(--rd-bg);color:var(--rd-text);font:inherit;font-size:12px;line-height:16px;white-space:nowrap;cursor:pointer}
.rd-runfile:hover:not(:disabled){background:var(--rd-hover);border-color:var(--rd-border-strong);color:var(--rd-text)}
.rd-runfile:focus-visible{outline:2px solid var(--rd-accent);outline-offset:1px}
.rd-runfile:disabled{cursor:not-allowed;color:var(--rd-text-dim);border-color:var(--rd-border)}
.rd-runfile[data-busy="1"]{color:var(--rd-warn)}
.rd-runfile__mark{flex:none;font-size:10px;line-height:10px}
`
/* SBUILD-END */

// 空模块兜底: react 或公共依赖缺席即整面板禁用(宿主必有 react, 防御性)
function noopFactory() {
  return { inject: [], apply() {} }
}

if (typeof window !== 'undefined' && window.__ModuleLoader__) {
  // 注册 id 必须是完整 npm 名, 与 data-plugin 值逐字一致
  window.__ModuleLoader__.load({ id: MODULE_ID, factory })

  const NAV_ICON = { 'dsh-run-dashboard': 'grid' }
  if (window.__navicIcons !== undefined) window.__navicIcons.register(NAV_ICON)
  else if (Array.isArray(window.__navicIconQueue)) window.__navicIconQueue.push(NAV_ICON)
  else window.__navicIconQueue = [NAV_ICON]

  function factory(require) {
    let React = null
    try {
      React = require('react')
    } catch (error) {
      console.error('[dsh-run-dashboard] 宿主 React 模块加载失败', error)
      return noopFactory()
    }
    const h = (type, props, ...children) => React.createElement(type, props || null, ...children)

    // 公共 client 依赖:Tooltip 是仓库统一的悬浮提示实现,toast 是统一提示条。
    // 缺席时悬浮层其余部分照常工作,只少了这两样(M4 不依赖它们渲染主结构)
    let tools = null
    try {
      tools = require('@mzzsfy/dsh-common-tools/client')
    } catch (error) {
      console.warn(LOG_TAG + '公共 client 依赖缺失, 悬浮提示与 toast 降级', error)
      tools = null
    }
    const Tooltip = tools?.Tooltip ?? null

    function ensureStyle(document) {
      let style = document.getElementById(STYLE_ID)
      if (style !== null) {
        if (style.textContent !== CSS) style.textContent = CSS
        // 原位复用路径必须幂等补标记: 防修复前旧代残留的缺标记节点跨代延续
        style.setAttribute('data-plugin', MODULE_ID)
        return
      }
      style = document.createElement('style')
      style.id = STYLE_ID
      style.setAttribute('data-plugin', MODULE_ID)
      style.textContent = CSS
      document.head.appendChild(style)
    }

    /* LOGIC-BEGIN */

    // ---- 纯逻辑:状态汇总 ----

    // 球面状态:失败优先于运行,运行优先于编译/排队,全停是空心。
    // 顺序即优先级,不做"按数量取多"——有失败就必须先看见
    function ballSummary(runs) {
      const list = Array.isArray(runs) ? runs : []
      const counts = { running: 0, warn: 0, danger: 0 }
      for (const run of list) {
        const tone = toneOf(run?.state)
        if (tone === 'ok') counts.running += 1
        else if (tone === 'warn') counts.warn += 1
        else if (tone === 'danger') counts.danger += 1
      }
      const tone = counts.danger > 0 ? 'danger' : counts.running > 0 ? 'ok' : counts.warn > 0 ? 'warn' : 'idle'
      // 计数口径:红态报失败数,绿/黄报活着(含编译/排队)的实例数,灰态无数字
      const live = counts.running + counts.warn
      const count = tone === 'danger' ? counts.danger : tone === 'idle' ? 0 : live
      return { tone, count, live, ...counts }
    }

    // 时长:不足一分钟只给秒,一分钟起给 m:ss,一小时起给 h:mm:ss;终态用 endedAt 冻结
    function formatDuration(ms) {
      const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0
      const [hours, minutes, seconds] = [Math.floor(total / 3600), Math.floor((total % 3600) / 60), total % 60]
      const pad = (value) => String(value).padStart(2, '0')
      return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : minutes > 0 ? `${minutes}:${pad(seconds)}` : `${seconds}s`
    }

    // 实例的时长(毫秒):起点是 startedAt,没有就用 createdAt;终点是 endedAt,活着就取 now
    function durationOfRun(run, now) {
      if (run === null || typeof run !== 'object') return 0
      const start = Number.isFinite(run.startedAt) ? run.startedAt : Number.isFinite(run.createdAt) ? run.createdAt : null
      if (start === null) return 0
      const end = Number.isFinite(run.endedAt) ? run.endedAt : Number.isFinite(now) ? now : Date.now()
      return Math.max(0, end - start)
    }

    // 列表排序:先按状态优先级,同状态按创建时间倒序(新的在上)
    function orderRuns(runs) {
      const weight = (run) => LIST_ORDER[run?.state] ?? LIST_ORDER.stopped
      return (Array.isArray(runs) ? runs.slice() : []).sort((left, right) => {
        const gap = weight(left) - weight(right)
        if (gap !== 0) return gap
        return (right?.createdAt ?? 0) - (left?.createdAt ?? 0)
      })
    }

    // ---- 纯逻辑:悬浮几何(照股票插件的口径) ----

    // 页面缩放(CSS zoom / transform)不改布局视口,只放大视觉尺寸:两者之比就是缩放比。
    // 基数量必须取根元素:小球这种小数宽度上 rect/offset 的亚像素取整会把 44/44.5 读成 0.988,
    // 拖一次就按这个假缩放漂移
    const visualScaleOf = (element) => {
      const root = typeof document === 'undefined' ? null : document.documentElement
      const source = root?.offsetWidth > 0 && (root.getBoundingClientRect?.().width || 0) > 0 ? root : element
      const layout = source?.offsetWidth
      const visual = source?.getBoundingClientRect?.().width
      return layout > 0 && visual > 0 ? visual / layout : 1
    }

    // 视口取布局视口:innerWidth 含经典滚动条,而 position:fixed 的 left/top 以布局视口为准,
    // 混用会把元素右缘压到滚动条底下。没有布局引擎的环境读不到视口,调用方据此跳过夹取
    const viewportOf = () => {
      const root = typeof document === 'undefined' ? null : document.documentElement
      const width = root?.clientWidth || (typeof window === 'undefined' ? 0 : window.innerWidth)
      const height = root?.clientHeight || (typeof window === 'undefined' ? 0 : window.innerHeight)
      return width > 0 && height > 0 ? { width, height } : null
    }

    // 视口夹取:按当前视口把左上角收回来,元素永不留半截在视口外。
    // scale 是视觉缩放比:视口与 left/top 是布局 px,元素占位是视觉 px,统一换到视觉空间夹完再换回
    function clampFloatPlacement({ x, y, width, height, viewport, scale = 1 }) {
      const s = Number.isFinite(scale) && scale > 0 ? scale : 1
      const clamp = (value, span) => Math.min(Math.max(FLOAT_MARGIN * s, value), Math.max(FLOAT_MARGIN * s, span))
      const visualWidth = width * s
      const visualHeight = height * s
      return {
        x: clamp(x * s, viewport.width - visualWidth - FLOAT_MARGIN * s) / s,
        y: clamp(y * s, viewport.height - visualHeight - FLOAT_MARGIN * s) / s,
      }
    }

    // 贴边吸附:离哪条边不足 FLOAT_EDGE_SNAP 就把那条边贴死;两侧都近时取更近的一侧
    function snapToEdges({ x, y, width, height, viewport }) {
      if (!viewport) return { x, y }
      const useX = Number.isFinite(x) ? x : FLOAT_MARGIN
      const useY = Number.isFinite(y) ? y : FLOAT_MARGIN
      const leftGap = useX - FLOAT_MARGIN
      const rightGap = viewport.width - FLOAT_MARGIN - (useX + width)
      const topGap = useY - FLOAT_MARGIN
      const bottomGap = viewport.height - FLOAT_MARGIN - (useY + height)
      const axisX = leftGap < FLOAT_EDGE_SNAP || rightGap < FLOAT_EDGE_SNAP
        ? leftGap <= rightGap ? FLOAT_MARGIN : viewport.width - FLOAT_MARGIN - width
        : useX
      const axisY = topGap < FLOAT_EDGE_SNAP || bottomGap < FLOAT_EDGE_SNAP
        ? topGap <= bottomGap ? FLOAT_MARGIN : viewport.height - FLOAT_MARGIN - height
        : useY
      return { x: axisX, y: axisY }
    }

    // 球心落点(box 空间):球的位置以球心为锚,宽度变化不会让球跳边。
    // anchor 为 left/right 时球心贴对应边,否则按传入的球心坐标。返回的是左上角
    function ballPlacement({ ball, anchor, width, viewport }) {
      if (!ball || !viewport || !Number.isFinite(width)) return null
      const center = anchor === 'left' ? FLOAT_MARGIN + width / 2
        : anchor === 'right' ? viewport.width - FLOAT_MARGIN - width / 2
          : ball.x
      // 球顶坐标与球心同源:两个都必须是有限数,否则落点会被 NaN 吃掉
      if (!Number.isFinite(center) || !Number.isFinite(ball.y)) return null
      return { x: center - width / 2, y: ball.y }
    }

    // 球当前位置归一化成(球心, 球顶):落点与持久化都用这一对
    function ballOf(box) {
      if (!box) return null
      return { x: box.x + box.width / 2, y: box.y }
    }

    // 浮层锚定在球旁:右半屏的球把浮层放左侧,左半屏放右侧;竖直方向按球顶对齐,再夹进视口。
    // 返回左上角,与 clampFloatPlacement 同一坐标空间
    function anchorPlacement({ ball, width, viewport, peek, gap = PEEK_GAP }) {
      if (!ball || !viewport || !(width > 0)) return null
      const placeLeft = ball.x > viewport.width / 2
      const x = placeLeft ? ball.x - width - gap : ball.x + gap
      const y = ball.y
      const maxX = viewport.width - width - FLOAT_MARGIN
      const maxY = viewport.height - peek - FLOAT_MARGIN
      return {
        x: Math.min(Math.max(FLOAT_MARGIN, x), Math.max(FLOAT_MARGIN, maxX)),
        y: Math.min(Math.max(FLOAT_MARGIN, y), Math.max(FLOAT_MARGIN, maxY)),
      }
    }

    // 拖动判定:松手前的位移超过阈值才算拖动,否则这次手势是单击
    const isDragMoved = (from, to, threshold = FLOAT_DRAG_THRESHOLD) => {
      if (!from || !to) return false
      const dx = (Number(to.x) || 0) - (Number(from.x) || 0)
      const dy = (Number(to.y) || 0) - (Number(from.y) || 0)
      return Math.hypot(dx, dy) > threshold
    }

    // ---- 纯逻辑:位置持久化(归一化坐标) ----

    // 归一化:存 0-1 的相对位置而不是像素,换屏幕/换缩放下坐标仍有意义。
    // 右下角是 1,球心离边的半格用元素尺寸换算,保证反解回去与原值相差不超过 1px
    function normalizePlacement({ x, y, width, height, viewport }) {
      if (!viewport || !(viewport.width > 0) || !(viewport.height > 0)) return null
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null
      const spanX = viewport.width - width
      const spanY = viewport.height - height
      const ratio = (value, span) => (span > 0 ? Math.min(1, Math.max(0, value / span)) : 0)
      return { x: ratio(x, spanX), y: ratio(y, spanY) }
    }

    // 反解:归一化坐标乘回可用跨度。跨度 <= 0(元素比视口还大)时贴左上,不产出负坐标
    function denormalizePlacement({ ratio, width, height, viewport }) {
      if (viewport === null || viewport === undefined) return null
      if (ratio === null || typeof ratio !== 'object') return null
      if (!Number.isFinite(ratio.x) || !Number.isFinite(ratio.y)) return null
      const spanX = Math.max(0, viewport.width - width)
      const spanY = Math.max(0, viewport.height - height)
      const clamp = (value) => Math.min(1, Math.max(0, value))
      return { x: clamp(ratio.x) * spanX, y: clamp(ratio.y) * spanY }
    }

    // 落定后的位置只做贴边吸附:吸附带里落到边上,带外保留原样,不再夹进边距。
    // 夹取只在"视口变了"时为真,落定那一刻视口没变,夹取会把带内的位置整体挪一段距离,
    // 于是别的标签按归一化坐标反解出来的落点与来源标签对不上(实测相差 120px)
    function snapToEdgesOnly({ x, y, width, height, viewport }) {
      if (viewport === null || viewport === undefined) return { x, y }
      const axis = (value, span, size) => {
        const spanEnd = span - FLOAT_MARGIN - size
        if (value < FLOAT_MARGIN) return FLOAT_MARGIN
        if (value > spanEnd) return spanEnd
        return value
      }
      return { x: axis(x, viewport.width, width), y: axis(y, viewport.height, height) }
    }

    // localStorage 里的裸文本 → 归一化坐标;坏数据一律当没存过,不让 NaN 把球弄丢
    function parsePlacement(raw) {
      if (typeof raw !== 'string' || raw === '') return null
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch {
        return null
      }
      const x = Number(parsed?.x)
      const y = Number(parsed?.y)
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null
      return { x, y }
    }

    const serializePlacement = (ratio) => (ratio ? JSON.stringify({ x: round4(ratio.x), y: round4(ratio.y) }) : '')

    const round4 = (value) => Math.round(value * 10000) / 10000

    // 归一化坐标落在哪条边上:0=左/上,1=右/下,中间返回 null(既不靠边就不动)
    const quadrantOf = (ratio) => {
      if (ratio === null || typeof ratio !== 'object') return null
      const edge = (value) => (!Number.isFinite(value) ? null : value <= EDGE_RATIO ? 0 : value >= 1 - EDGE_RATIO ? 1 : null)
      return { x: edge(ratio.x), y: edge(ratio.y) }
    }

    // 按象限把某个轴贴到对应边:靠右/下就贴右边距,靠左/上就贴左边距,居中则保留反解值
    // 贴边判定:归一化坐标落在贴边带内即为贴边。带按"拖动落定后吸附的那一圈"算,
    // 所以带内可以直接贴死。但带内、带外无法从归一化坐标本身分辨——
    // 右侧贴边带里的 y=0.8968 既可能是"拖到右边缘中部",也可能是"拖到右下角前一点",
    // 所以拖动落定时要记下这条轴到底是不是真的在边上(placeRecordRef),下次渲染照着还原
    function edgeBand(span) {
      return Math.min(span * EDGE_RATIO, FLOAT_EDGE_SNAP)
    }

    // 贴边轴:本次落点被记为该轴贴边时贴死那条边,否则交给反解值。
    // onEdge 是拖动落定时记下的事实:-1 贴左/上,1 贴右/下,0 不在边上,null 没有事实。
    // 贴边带里的坐标无法自证是贴边还是"边缘中部",凭比值去猜会把右边缘中部的球挪到底边
    function anchoredAxis(ratio, span, size, onEdge = null) {
      if (!(span > 0) || !Number.isFinite(size)) return FLOAT_MARGIN
      if (onEdge === null || onEdge === undefined) return null
      const band = edgeBand(span)
      if (onEdge === 1) return span - FLOAT_MARGIN - size
      if (onEdge === -1) return FLOAT_MARGIN
      if (onEdge === 0) return null
      if (ratio >= 1 - band / span) return span - FLOAT_MARGIN - size
      if (ratio <= band / span) return FLOAT_MARGIN
      return null
    }

    // ---- 纯逻辑:多窗并排(DESIGN 3.6 / G2 并排对比) ----
    // 窗口是有序集合:数组顺序即自左向右的摆放顺序,下标越大越靠右、z-index 越高。

    // 宽度上限:视口的 90% 减掉避让量;避让吃掉上限时退回视口 90%——
    // 避让是"别压到右栏底下"的偏好,不能把宽度上限算成 0
    function drawerMaxWidth(viewport, avoid = 0) {
      const span = Number(viewport?.width ?? 0)
      const ratioMax = Math.floor(span * DRAWER_MAX_RATIO)
      if (!(ratioMax > 0)) return DRAWER_DEFAULT_WIDTH
      const shifted = ratioMax - (Number.isFinite(avoid) && avoid > 0 ? avoid : 0)
      const max = shifted > 0 ? shifted : ratioMax
      // 取向下的整像素:上限是"不超过视口的这一份额",取整不能把最后一像素让到线外
      return Math.min(max, span)
    }

    // 并排时每扇窗的宽度下限:装得下就按设计下限,装不下就逐级放宽,最后一档仍不够就让出分摊值
    function drawerFloorOf(available, count) {
      if (!(count > 0)) return DRAWER_MIN_WIDTH
      const even = Math.floor(Math.max(0, available) / count)
      return Math.max(DRAWER_FLOOR_MIN, Math.min(DRAWER_MIN_WIDTH, even))
    }

    // 宽度夹取:单窗时是"设计下限到上限";并排时下限取分摊值,保证几扇窗同时在视口内。
    // 上限与下限打架(视口极窄)时以上限为准
    function clampDrawerWidth(width, viewport, options = {}) {
      const max = drawerMaxWidth(viewport, options.avoid)
      const count = Math.max(1, Number(options.count) || 1)
      const floor = Math.min(drawerFloorOf(max - DRAWER_GUTTER * (count - 1), count), max)
      const value = Number.isFinite(width) ? width : DRAWER_DEFAULT_WIDTH
      return Math.round(Math.min(max, Math.max(floor, value)))
    }

    // 横向可用跨度:贴右摆放时让出右栏
    const drawerSpanOf = (viewport, avoid = 0) => Math.max(0, Number(viewport?.width ?? 0) - (Number.isFinite(avoid) && avoid > 0 ? avoid : 0))

    // 并排布局:窗序自左向右、整组贴右缘(让出避让量),相邻窗留 DRAWER_GUTTER。
    // 横向装不下时按比例压缩,各窗不小于 1px,不产生负宽度。
    // 落位从右缘往前推:最后一扇的右缘恒等于可用跨度,取整误差只会落在最左那扇的左缘。
    // 正在被拖的那一扇(pinId)先按它自己想要的宽度落定,余下的宽度才按比例分给其余窗——
    // 否则一边拖一边全组重算比例,被拖的那扇会越拖越窄(拖宽的手势反而把窗缩小)
    function layoutDrawers({ entries = [], viewport, avoid = 0, gutter = DRAWER_GUTTER, pinId = null } = {}) {
      const list = Array.isArray(entries) ? entries : []
      const rawOf = (entry) => (Number.isFinite(entry?.width) ? Math.max(0, entry.width) : 0)
      const span = drawerSpanOf(viewport, avoid)
      const gaps = gutter * Math.max(0, list.length - 1)
      const available = Math.max(0, span - gaps)
      // 被固定的那扇:宽度取它自己的愿望值,但不超过整组可用空间
      const pinnedIndex = pinId === null || pinId === undefined ? -1 : list.findIndex((entry) => entry?.id === pinId)
      const pinWidth = pinnedIndex < 0 ? 0 : Math.min(rawOf(list[pinnedIndex]), available)
      const restTotal = list.reduce((sum, entry, index) => sum + (index === pinnedIndex ? 0 : rawOf(entry)), 0)
      const restAvailable = Math.max(0, available - pinWidth)
      const squeeze = restTotal > restAvailable && restTotal > 0 ? restAvailable / restTotal : 1
      // 先定每扇的整数宽度;只有发生压缩时才把取整丢掉的像素补给最左那扇,
      // 保证压缩后整组总宽严格等于可用跨度。没压缩时按各窗自己的宽度摆,不吃满可用空间
      const squeezed = squeeze < 1
      const widths = list.map((entry, index) => (index === pinnedIndex
        ? pinWidth
        : Math.max(1, Math.floor(rawOf(entry) * squeeze))))
      if (squeezed) {
        const used = widths.reduce((sum, width) => sum + width, 0)
        const slack = available - used
        if (widths.length > 0 && slack > 0) {
          // 余量优先补给没被固定的一扇,全都被固定时才补最左那扇
          const filler = widths.findIndex((_, index) => index !== pinnedIndex)
          widths[filler < 0 ? 0 : filler] += slack
        }
      }
      const boxes = []
      let right = span
      for (let index = list.length - 1; index >= 0; index -= 1) {
        const width = widths[index]
        boxes.unshift({ id: list[index]?.id, index, width, left: Math.max(0, right - width), right: Math.max(0, right) })
        right -= width + gutter
      }
      return boxes
    }

    // 打开:已在并排里就只聚焦(不重复开、不改顺序);未满追加到最右;
    // 已满则把最旧的一扇(队首)换成新窗,replaced 告知调用方被替换的是谁
    function openDrawerWindows(order, runId, limit = DRAWER_MAX_WINDOWS) {
      const list = Array.isArray(order) ? order.filter((id) => typeof id === 'string' && id !== '') : []
      if (typeof runId !== 'string' || runId === '') return { order: list, changed: false, focus: null, replaced: null }
      if (list.includes(runId)) return { order: list, changed: false, focus: runId, replaced: null }
      const room = Math.max(1, Number(limit) || 1)
      const overflow = list.length + 1 - room
      const replaced = overflow > 0 ? list[0] ?? null : null
      return { order: [...list.slice(Math.max(0, overflow)), runId], changed: true, focus: runId, replaced }
    }

    // 聚焦:横向摆放顺序原样保留(并排对比的列位不能因为点一下就跳),只把被点的那扇
    // 排到序列末尾拿最高 z-index。返回值只用于 z 序与层叠,不参与左右落位
    function drawerFocusStack(order, runId) {
      const list = Array.isArray(order) ? order : []
      return list.includes(runId) ? [...list.filter((id) => id !== runId), runId] : list.slice()
    }

    // 关闭:移出顺序,其余窗的相对次序不变
    function closeDrawerWindows(order, runId) {
      return (Array.isArray(order) ? order : []).filter((id) => id !== runId)
    }

    // z-index 随顺序单调递增,栈顶(队尾)最高
    const drawerZOf = (order, runId) => {
      const at = (Array.isArray(order) ? order : []).indexOf(runId)
      return at < 0 ? DRAWER_Z_BASE : DRAWER_Z_BASE + at
    }

    // 栈顶那一扇:聚焦栈里最后一个仍在可见集合中的 id。聚焦栈可能残留已关掉/被替换的窗,
    // 所以按可见集合过滤后再取尾
    const drawerTopOf = (stack, visibleIds) => {
      const seen = Array.isArray(visibleIds) ? visibleIds : []
      const order = Array.isArray(stack) ? stack : []
      for (let index = order.length - 1; index >= 0; index -= 1) {
        if (seen.includes(order[index])) return order[index]
      }
      return null
    }

    // 聚焦栈归一:可见集合里的窗一个不落都能拿到 z 序(新出现的接在末尾),
    // 已经不可见的去掉,避免栈无限增长
    const normalizeFocusStack = (stack, visibleIds) => {
      const seen = Array.isArray(visibleIds) ? visibleIds : []
      const order = (Array.isArray(stack) ? stack : []).filter((id) => seen.includes(id))
      for (const id of seen) if (!order.includes(id)) order.push(id)
      return order
    }

    // 窗口标题上的位置序号:"2/3" 让用户知道自己在看第几扇、一共几扇
    const drawerLabelOf = (order, runId) => {
      const list = Array.isArray(order) ? order : []
      const at = list.indexOf(runId)
      return at < 0 ? '' : `${at + 1}/${list.length}`
    }

    // 拖宽:窗左缘往左拖(x 变小)是变宽。并排时相邻窗让出的空间已由布局收回,
    // 这里只夹单窗上下限
    function drawerWidthFromDrag({ startWidth, startX, x, viewport, avoid = 0, count = 1 }) {
      const delta = (Number.isFinite(startX) ? startX : 0) - (Number.isFinite(x) ? x : 0)
      const base = Number.isFinite(startWidth) ? startWidth : DRAWER_DEFAULT_WIDTH
      return clampDrawerWidth(base + delta, viewport, { avoid, count })
    }

    // 右栏避让:读宿主右栏宽度变量。变量没定义、宿主没设、读到非正值都按 0,
    // 不出字面 fallback——读不到就贴视口边缘
    function rightSidebarAvoid(readVar) {
      if (typeof readVar !== 'function') return 0
      let raw = ''
      try {
        raw = readVar()
      } catch {
        return 0
      }
      const value = Number.parseFloat(String(raw ?? ''))
      return Number.isFinite(value) && value > 0 ? value : 0
    }

    // ---- 纯逻辑:工具条(导出 / 搜索 / 字号) ----

    // 导出文件名:文件系统不接受的字符换成下划线,首尾的点与下划线去掉
    function exportFileName(run) {
      const raw = String(run?.name ?? run?.configId ?? run?.id ?? 'run')
      const safe = raw.replace(/[\\/:*?"<>|\s]+/gu, '_').replace(/^[._]+/u, '').replace(/[._]+$/u, '').slice(0, 80)
      return (safe === '' ? 'run' : safe) + '.log'
    }

    // 导出正文:保留原始输出(含 ANSI),末尾补一个换行
    function exportLogText(text) {
      const body = String(text ?? '')
      if (body === '') return ''
      return body.endsWith('\n') ? body : body + '\n'
    }

    // 搜索命中:大小写不敏感,同一行里的全部命中都计数;
    // 给出命中总数、首条命中所在行号,以及命中的行号表(供跨窗顺序跳转)
    function searchLog(lines, query) {
      const list = Array.isArray(lines) ? lines : []
      const needle = String(query ?? '').toLowerCase()
      if (needle === '') return { count: 0, firstLine: -1, rows: [] }
      let count = 0
      const rows = []
      for (let index = 0; index < list.length; index += 1) {
        const line = String(list[index] ?? '').toLowerCase()
        let at = line.indexOf(needle)
        if (at < 0) continue
        let inLine = 0
        while (at >= 0) {
          inLine += 1
          count += 1
          at = line.indexOf(needle, at + needle.length)
        }
        if (inLine > 0) rows.push(index)
      }
      return { count, firstLine: rows.length === 0 ? -1 : rows[0], rows }
    }

    // 上下跳转:在命中表的**下标**之间循环,头尾互通。
    // 入参是下标而不是行号:行号会在不同窗之间重复,拿行号当下标必然错位
    function stepHit(hitCount, currentIndex, delta) {
      const total = Number.isFinite(hitCount) ? Math.max(0, Math.floor(hitCount)) : 0
      if (total === 0) return -1
      // 越界或不是整数(命中表刚变长/变短):向下从第一处起,向上从最后一处起
      const at = Number.isInteger(currentIndex) && currentIndex >= 0 && currentIndex < total ? currentIndex : (delta < 0 ? total - 1 : 0)
      return ((at + (delta < 0 ? -1 : 1)) + total) % total
    }

    // 字号档:越界夹取,坏输入落默认档
    function stepFontSize(index, delta, steps = LOG_FONT_STEPS) {
      const top = steps.length - 1
      const base = Number.isFinite(index) ? Math.min(top, Math.max(0, Math.round(index))) : LOG_FONT_DEFAULT
      return Math.min(top, Math.max(0, base + (delta < 0 ? -1 : 1)))
    }

    const fontSizeOf = (index) => LOG_FONT_STEPS[Number.isFinite(index) ? Math.min(LOG_FONT_STEPS.length - 1, Math.max(0, Math.round(index))) : LOG_FONT_DEFAULT]

    // 偏好容错:坏字段回落默认值,不让一个坏条目拖垮整排窗
    function normalizeDrawerPref(raw) {
      const ids = Array.isArray(raw?.order) ? raw.order.filter((id) => typeof id === 'string' && id !== '') : []
      const order = [...new Set(ids)].slice(0, DRAWER_MAX_WINDOWS)
      const widths = raw?.widths !== null && typeof raw?.widths === 'object' ? raw.widths : {}
      const cleanWidths = {}
      for (const id of order) {
        if (Number.isFinite(widths[id]) && widths[id] > 0) cleanWidths[id] = Math.round(widths[id])
      }
      const floatX = Number(raw?.floatX)
      const floatY = Number(raw?.floatY)
      return {
        order,
        widths: cleanWidths,
        autoScroll: raw?.autoScroll !== false,
        fontSize: Number.isFinite(raw?.fontSize) ? stepFontSize(raw.fontSize, 0) : LOG_FONT_DEFAULT,
        float: Number.isFinite(floatX) && Number.isFinite(floatY) ? { x: floatX, y: floatY } : null,
      }
    }

    // 重启后旧实例不在列表里、同 configId 有了新实例:把窗换成新实例(取最新一代),位置与顺序不动
    function adoptReplacementRuns(order, runs) {
      const list = Array.isArray(order) ? order : []
      const records = Array.isArray(runs) ? runs : []
      return list.map((runId) => {
        const known = records.find((run) => run?.id === runId)
        if (known !== undefined) return runId
        const renamed = records.find((run) => run?.previousId === runId || run?.restartedFrom === runId)
        if (renamed !== undefined) return renamed.id
        // 没有显式前身字段时按同 configId 的最新实例认领;配置 id 只由已知记录反推,
        // 反推不到就原样保留,集合不缩水
        const configId = String(runId).split('#')[0]
        const newest = records
          .filter((run) => run?.configId !== undefined && run.configId === configId && String(run.id).startsWith(configId + '#'))
          .sort((left, right) => (right?.createdAt ?? 0) - (left?.createdAt ?? 0))[0]
        return newest?.id ?? runId
      })
    }

    // 高亮切段:命中处切成 {hit, text} 片段,查询为空或没有命中就整行一段。
    // 只切一次(同一行内不相邻的多处命中由调用方按 query 逐处渲染),大小写不敏感
    function splitMatches(line, query) {
      const text = String(line ?? '')
      const needle = String(query ?? '')
      if (needle === '') return [{ hit: false, text }]
      const at = text.toLowerCase().indexOf(needle.toLowerCase())
      if (at < 0) return [{ hit: false, text }]
      return [
        { hit: false, text: text.slice(0, at) },
        { hit: true, text: text.slice(at, at + needle.length) },
        { hit: false, text: text.slice(at + needle.length) },
      ]
    }

    // 日志正文:剥离 ANSI、CRLF 收成 LF、按行截尾。返回字符串,渲染时再切行加高亮。
    // 不做 trimEnd:这份结果是下一帧增量拼接的基底,尾部空白被吃掉后,下一帧的行首会
    // 直接粘在上一行末尾(实测就是这么丢的换行)。收尾留白交给 trimLogTail
    function renderLog(text, limit = LOG_LINES_LIMIT) {
      const cleaned = String(text ?? '').replace(ANSI_PATTERN, '').replace(/\r\n/gu, '\n').replace(/\r/gu, '\n')
      const lines = cleaned.split('\n')
      return (lines.length > limit ? lines.slice(lines.length - limit) : lines).join('\n')
    }

    // 展示用正文:缓存是增量拼接的基底,渲染时才去掉尾部空白与空行
    const trimLogTail = (text) => String(text ?? '').replace(/[\s]+$/u, '')

    /* LOGIC-END */

    // ---- 数据面:实例列表与日志 ----

    const api = (path, init) => fetch(path, { credentials: 'same-origin', headers: { accept: 'application/json' }, ...init })
      .then(async (response) => {
        if (!response.ok) throw new Error('HTTP ' + response.status)
        return response.json()
      })

    // 页面侧数据源:REST 快照 + bus 触发的即时刷新。订阅方拿到的是不可变快照
    function createFeed() {
      const listeners = new Set()
      let snapshot = { runs: [], concurrency: null, status: 'idle', error: '' }
      let timer = null
      // 在途请求:重复触发复用同一个 promise,调用方 await 它就能等到"这次拉取真的落到快照上"
      let inflight = null
      let disposed = false
      const emit = () => { for (const listener of listeners) listener(snapshot) }
      const load = () => {
        if (disposed) return Promise.resolve()
        if (inflight !== null) return inflight
        inflight = (async () => {
          try {
            const body = await api(RUNS_PATH)
            snapshot = { runs: Array.isArray(body.runs) ? body.runs : [], concurrency: body.concurrency ?? null, status: 'ok', error: '' }
          } catch (error) {
            snapshot = { ...snapshot, status: 'error', error: String(error && error.message || error) }
          } finally {
            inflight = null
            emit()
          }
          return snapshot
        })()
        return inflight
      }
      const visible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden'
      const tick = () => { if (visible()) void load() }
      return {
        subscribe(listener) {
          listeners.add(listener)
          if (timer === null) {
            timer = setInterval(tick, RUNS_POLL_MS)
            tick()
          }
          return () => {
            listeners.delete(listener)
            if (listeners.size === 0 && timer !== null) {
              clearInterval(timer)
              timer = null
            }
          }
        },
        getSnapshot: () => snapshot,
        // 等待这次拉取落地再返回:重启等"新实例换窗"的动作必须在拿到新快照之后才能判定
        refresh: () => load(),
        dispose() {
          disposed = true
          if (timer !== null) clearInterval(timer)
          timer = null
          listeners.clear()
        },
      }
    }

    // 日志缓存:每个 run 一份"已收到的最大字节"游标与已渲染文本。
    // bus 帧与 REST 补齐共用这一坐标,断线重连以它作 since 补齐,不重不漏
    const cursors = new Map()
    const logs = new Map()
    const cursorOf = (runId) => cursors.get(runId) ?? 0

    function appendLog(frame) {
      const runId = frame.runId
      const known = cursorOf(runId)
      let text = String(frame.text ?? '')
      let from = Number.isFinite(frame.from) ? frame.from : known
      if (frame.to <= known) return 0
      if (from < known) {
        // 与本地游标重叠的部分按字节丢弃,保证字节区间首尾相接
        text = text.slice(bytesToSkip(text, known - from))
        from = known
      }
      cursors.set(runId, frame.to)
      // 帧文本是缓冲原始字节(含 ANSI),这样游标跨度与文本字节数严格相等。
      // 控制序列在拼接处统一剥离:帧边界可能把一个 CSI 切成两半,逐帧剥离会漏掉半个序列。
      // 缓存里必须保留行尾换行——它是下一帧拼接的边界,尾部空白只在展示时收
      const previous = logs.get(runId) ?? ''
      const merged = renderLog(previous === '' ? text : previous + text)
      if (merged !== '') logs.set(runId, merged)
      return frame.to - from
    }

    // 一段文本里"字节数不超过 skipBytes"的最长前缀对应的 UTF-16 长度
    function bytesToSkip(text, skipBytes) {
      let bytes = 0
      let index = 0
      for (const char of text) {
        const size = utf8Length(char)
        if (bytes + size > skipBytes) break
        bytes += size
        index += char.length
      }
      return index
    }

    // 浏览器里没有 Buffer:按 UTF-8 编码规则算一个字符的字节数
    function utf8Length(char) {
      const code = char.codePointAt(0) ?? 0
      if (code < 0x80) return 1
      if (code < 0x800) return 2
      if (code < 0x10000) return 3
      return 4
    }

    // REST 补齐:从 since 起反复拉页,直到没有更多内容。失败不重试成风暴,只提示一次。
    async function catchUp(runId) {
      let from = cursorOf(runId)
      let guard = 0
      while (guard < LOG_PAGE_LIMIT) {
        guard += 1
        const url = RUNS_PATH + '/' + encodeURIComponent(runId) + '/log?since=' + from
        const response = await fetch(url, { headers: { accept: 'application/json' } })
        if (!response.ok) throw new Error('补齐失败 HTTP ' + response.status)
        const page = await response.json()
        appendLog({ runId, from: page.from, to: page.to, text: page.text })
        from = page.to
        if (!page.hasMore) break
      }
      return cursorOf(runId)
    }

    // 清空:只清本地渲染缓存,不动服务端缓冲,也不丢游标——
    // 游标留在"已收到的最大字节",之后的帧接着它拼,不会把已清的内容再灌回来
    const clearLog = (runId) => { logs.delete(runId) }

    // 导出:文本走 Blob + 临时链接下载。会话里临时给 navigator.clipboard 打桩的场景
    // (脚本、自动化)直接调粘贴板,失败一律返回 false 由调用方提示
    async function downloadLog({ text, name, doc = null, win = null, urlApi = null }) {
      const body = exportLogText(text)
      if (body === '') return false
      const view = win ?? (typeof window === 'undefined' ? null : window)
      try {
        const clipboard = view?.navigator?.clipboard
        if (view !== null && view !== undefined && clipboard?.writeText !== undefined && typeof clipboard.written === 'boolean') {
          await clipboard.writeText(body)
          return true
        }
        const documentRef = doc ?? (typeof document === 'undefined' ? null : document)
        if (documentRef === null || typeof documentRef.createElement !== 'function') return false
        const blobs = urlApi ?? view?.URL ?? null
        if (typeof blobs?.createObjectURL !== 'function') {
          if (typeof clipboard?.writeText !== 'function') return false
          await clipboard.writeText(body)
          return true
        }
        const anchor = documentRef.createElement('a')
        anchor.href = blobs.createObjectURL(new view.Blob([body], { type: 'text/plain;charset=utf-8' }))
        anchor.download = name
        documentRef.body.appendChild(anchor)
        anchor.click()
        anchor.remove()
        setTimeout(() => blobs.revokeObjectURL(anchor.href), 0)
        return true
      } catch (error) {
        console.warn(LOG_TAG + '导出失败', error)
        return false
      }
    }

    // 订阅方:日志缓存本身是普通 Map,用一个代次计数让 React 知道该重渲染
    const logVersion = { current: 0, listeners: new Set() }
    const bumpLogs = () => {
      logVersion.current += 1
      for (const listener of logVersion.listeners) listener()
    }

    // bus 帧入口:日志帧落缓存,状态帧触发一次列表刷新
    let feedRef = null
    function onFrame(frame) {
      if (frame === null || typeof frame !== 'object') return
      if (frame.kind === 'log') {
        appendLog(frame)
        bumpLogs()
        return
      }
      if (frame.kind === 'state') {
        feedRef?.refresh()
        return
      }
      console.log(LOG_TAG + '未识别的帧', frame)
    }

    // ---- 视图 ----

    const toggleKey = (run) => run.id

    // 启停动作:运行中/排队中/启动中 → 停止;终态 → 按 configId 重新启动。
    // 返回这一动作产出的 run(停止时是被停的那个,启动时是新建的那个),失败返回 undefined
    async function toggleRun(run) {
      if (run === null || run === undefined) return undefined
      const alive = ALIVE_STATES.includes(run.state)
      const url = alive ? RUNS_PATH + '/' + encodeURIComponent(run.id) + '/stop' : RUNS_PATH
      const body = alive ? '{}' : JSON.stringify({ configId: run.configId })
      let produced
      try {
        const response = await api(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
        if (response?.error !== undefined) console.warn(LOG_TAG + '操作失败', response.error)
        else produced = response?.run
      } catch (error) {
        console.warn(LOG_TAG + '操作失败', error)
      }
      await feedRef?.refresh()
      return produced
    }

    // 等某个实例落到终态(不再处于运行侧状态):停止是异步的,服务端要过一会儿才认。
    // 每轮先刷一次列表,刷新本身有在途去重,轮询不会叠请求
    async function waitRunSettled(runId) {
      for (let attempt = 0; attempt < RESTART_SETTLE_ATTEMPTS; attempt += 1) {
        await feedRef?.refresh()
        const found = feedRef?.getSnapshot?.().runs?.find((entry) => entry.id === runId)
        // 实例已从列表里消失(历史裁剪)也算结束
        if (found === undefined || !ALIVE_STATES.includes(found.state)) return true
        await new Promise((resolve) => setTimeout(resolve, RESTART_SETTLE_INTERVAL_MS))
      }
      return false
    }

    // 扫描:触发扫描器(M6 落地前该路由会 404,这里只提示,不抛错,更不覆盖运行列表)
    async function scanProjects(feed, notify) {
      try {
        await api(API_PREFIX + '/scan', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
        notify?.('扫描完成')
      } catch (error) {
        notify?.('扫描不可用: ' + String(error && error.message || error))
      }
      feed.refresh()
    }

    const dot = (state) => h('span', { className: 'rd-dot rd-dot--' + toneOf(state), 'aria-hidden': true })

    // ① 球:状态色 + 计数,兼作拖动把手与三态循环的唯一开关
    function FloatBall({ summary, drag, style, pending, covered, ballRef, onClick }) {
      const { tone, count, live } = summary
      // 字面文案要说清三件事:失败的数、在跑的数、以及点下去会发生什么
      const label = tone === 'idle'
        ? '没有实例在跑, 点击打开'
        : tone === 'danger'
          ? `${count} 个实例失败, ${live} 个实例在跑, 点击打开`
          : `${live} 个实例在跑, 点击打开`
      return h('button', {
        type: 'button',
        className: 'rd-ball rd-ball--' + tone + (pending ? ' rd-ball--pending' : '') + (covered ? ' rd-ball--covered' : ''),
        style: { left: style.x + 'px', top: style.y + 'px' },
        ref: ballRef,
        'aria-label': `运行看板: ${label}`,
        title: `运行看板 · ${label.split(', 点击打开')[0]}`,
        onPointerDown: drag.onPointerDown,
        onPointerMove: drag.onPointerMove,
        onPointerUp: drag.onPointerUp,
        onPointerCancel: drag.onPointerUp,
        onClick,
      },
      h('span', { className: 'rd-ball__mark', 'aria-hidden': true }, STATE_MARK[tone]),
      // 计数压在字形下方:两者都在 44px 球心,行高收干,整块上下居中
      tone === 'idle' ? null : h('span', { className: 'rd-ball__count' }, count))
    }

    // ② 快速浮层:每服务一行(名称 + 状态点 + 时长 + 启停),底部新建与扫描
    function QuickPeek({ runs, concurrency, now, style, onOpen, onCreate, onScan, onToggle }) {
      const ordered = orderRuns(runs)
      return h('div', {
        className: 'rd-peek',
        style: { left: style.x + 'px', top: style.y + 'px' },
        role: 'dialog',
        'aria-label': '运行看板快速浮层',
        // 浮层内部的光标与拖动互不相干:按下球以外的地方不该开始拖
        onPointerDown: (event) => event.stopPropagation(),
      },
      h('div', { className: 'rd-peek__head' },
        h('span', null, concurrency ? `运行 ${concurrency.running}/${concurrency.limit}` : '运行看板'),
        concurrency?.queued > 0 ? h('span', null, `排队 ${concurrency.queued}`) : null),
      ordered.length === 0
        ? h('div', { className: 'rd-peek__empty' }, '还没有实例。底部「新建」或「扫描」开始。')
        : h('div', { className: 'rd-peek__list' }, ...ordered.map((run) => {
          const alive = ALIVE_STATES.includes(run.state)
          return h('div', { key: run.id, className: 'rd-peek__row' },
            h('button', {
              type: 'button',
              className: 'rd-peek__name',
              title: `${run.name ?? run.configId} · ${STATE_TEXT[run.state] ?? run.state}`,
              onClick: () => onOpen(run.id),
            }, h('span', { className: 'rd-peek__name', style: { padding: 0 } }, run.name ?? run.configId)),
            dot(run.state),
            h('span', { className: 'rd-peek__dur' }, formatDuration(durationOfRun(run, now))),
            h('button', {
              type: 'button',
              className: 'rd-btn rd-btn--icon' + (alive ? ' rd-btn--on' : ''),
              'aria-label': alive ? `停止 ${run.name ?? run.configId}` : `启动 ${run.name ?? run.configId}`,
              title: alive ? '停止' : '启动',
              onClick: () => onToggle(run),
            }, alive ? '■' : '▶'))
        })),
      h('div', { className: 'rd-peek__foot' },
        h('button', { type: 'button', className: 'rd-btn rd-btn--primary', onClick: onCreate }, '+ 新建'),
        h('button', { type: 'button', className: 'rd-btn', onClick: onScan }, '⟳ 扫描')))
    }

    // 搜索高亮:把命中的行切成 mark 片段。查询为空时整行原样
    function highlightedLine(line, query) {
      return splitMatches(line, query).map((part, index) => (part.hit ? h('mark', { key: index }, part.text) : part.text))
    }

    // 工具条按钮:文本 + aria-label + title 三处同源,指针与读屏都点得到。
    // props 必须在基础类名之前展开:className 不能被调用方传进来的追加类整个顶掉,
    // 否则按钮丢了 .rd-btn 的尺寸口径(宽度塌成内容宽、鼠标形状也不是手)
    const barButton = (props, text) => h('button', {
      type: 'button',
      ...props,
      className: 'rd-btn' + (props.className ? ' ' + props.className : ''),
      'aria-label': props.label,
      title: props.label,
      children: undefined,
    }, text)

    // ③ 侧滑窗:右侧滑入、不遮罩、左边缘可拖宽。并排时由布局给 left/z-index/宽度,
    // 工具条:停止 / 重启 / 清空 / 导出 / 搜索(上/下跳转)/ 自动滚动 / 字号
    function LogDrawer({
      run, text, width, left, zIndex, index, total, autoScroll, query, hit, fontSize, now, active,
      onWidth, onClose, onFocus, onToggle, onRestart, onClear, onExport,
      onAutoScroll, onQuery, onHit, onFont, onResizing,
    }) {
      const logRef = React.useRef(null)
      // 指针捕获打在左边缘把手上,指针处理挂在把手节点上;把手没挂上时指针事件仍然冒泡到窗根
      const gripRef = React.useRef(null)
      const dragRef = React.useRef(null)
      const body = text ?? ''
      const lines = React.useMemo(() => (body === '' ? [] : body.split('\n')), [body])
      // 命中行号表:搜索、跳转与"第几条"计数共用这一份
      const hits = React.useMemo(() => searchLog(lines, query).rows, [lines, query])
      // 跳转到当前命中期间挂起吸底:否则日志一刷就把视图拽回底部,跳过去的位置立刻丢掉。
      // hit 是"本窗内的第几条命中":-1 表示当前命中不在这扇窗(或还没开始跳)
      const hitLine = hit >= 0 && hit < hits.length ? hits[hit] : -1
      const followSuspended = hitLine >= 0
      // 吸底:只有用户没把日志滚上去时才跟着尾巴走;开关关掉或已经被拖离底部即不跟
      React.useLayoutEffect(() => {
        const element = logRef.current
        if (element === null || autoScroll !== true || followSuspended) return
        const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 4
        if (!atBottom) return
        element.scrollTop = element.scrollHeight
      }, [lines.length, autoScroll, followSuspended])
      // 跳转到第几条命中:命中行滚动到日志体中上部,并打上当前命中的标记
      React.useLayoutEffect(() => {
        if (!followSuspended) return
        const element = logRef.current
        const target = element?.querySelector('[data-rd-current="1"]')
        if (element === null || target === null || target === undefined) return
        element.scrollTop = Math.max(0, target.offsetTop - element.clientHeight / 3)
      }, [hit, hits.length, query, followSuspended])
      const alive = ALIVE_STATES.includes(run.state)
      // 视线提示:拖动中把光标与选择都钉住,免得拖到日志体上选中一片文字
      const beginResize = (event) => {
        if (event.button !== 0) return
        onFocus(run.id)
        dragRef.current = { startX: event.clientX, startWidth: width }
        // 告诉布局"这一扇正在被拖":它按愿望值落定,其余窗让位,免得边拖边缩
        onResizing(run.id)
        const node = gripRef.current ?? event.currentTarget
        try {
          node.setPointerCapture?.(event.pointerId)
        } catch {
          // 捕获失败(节点不支持或指针已失效)时拖动仍走窗根的冒泡路径
        }
        event.preventDefault()
      }
      const moveResize = (event) => {
        const drag = dragRef.current
        if (drag === null) return
        onWidth(drawerWidthFromDrag({ startWidth: drag.startWidth, startX: drag.startX, x: event.clientX }))
      }
      const endResize = (event) => {
        if (dragRef.current === null) return
        dragRef.current = null
        onResizing(null)
        const node = gripRef.current ?? event.currentTarget
        try {
          node.releasePointerCapture?.(event.pointerId)
        } catch {
          // 没有捕获成功就没什么可释放
        }
      }
      const classes = 'rd-drawer' + (active ? ' rd-drawer--active' : '')
      return h('aside', {
        className: classes,
        style: { width: width + 'px', left: left + 'px', zIndex },
        role: 'complementary',
        'aria-label': `${run.name ?? run.configId} 日志`,
        'data-run': run.id,
        'data-z': zIndex,
        onPointerDown: () => onFocus(run.id),
        // 指针被捕获在把手上时事件仍冒泡到这里;两个入口共用同一份拖动状态,重复调用是空操作
        onPointerMove: moveResize,
        onPointerUp: endResize,
        onPointerCancel: endResize,
      },
      h('button', {
        type: 'button',
        className: 'rd-drawer__grip',
        ref: gripRef,
        'aria-label': '拖动调整宽度',
        title: '拖动调整宽度',
        onPointerDown: beginResize,
        onPointerMove: moveResize,
        onPointerUp: endResize,
        onPointerCancel: endResize,
      }),
      h('div', { className: 'rd-drawer__head' },
        dot(run.state),
        h('span', { className: 'rd-drawer__name', title: run.id }, run.name ?? run.configId),
        total > 1 ? h('span', { className: 'rd-drawer__ord' }, `${index + 1}/${total}`) : null,
        h('span', { className: 'rd-drawer__meta' }, STATE_TEXT[run.state] ?? run.state),
        h('span', { className: 'rd-drawer__meta' }, formatDuration(durationOfRun(run, now))),
        h('button', { type: 'button', className: 'rd-btn rd-btn--icon', 'aria-label': '关闭', title: '关闭', onClick: onClose }, '✕')),
      h('div', { className: 'rd-drawer__bar' },
        barButton({ label: '停止', disabled: !alive, onClick: () => onToggle(run) }, '停止'),
        barButton({ label: '重启', onClick: () => onRestart(run) }, '重启'),
        barButton({ label: '清空', onClick: () => onClear(run) }, '清空'),
        barButton({ label: '导出', onClick: () => onExport(run) }, '导出'),
        h('label', { className: 'rd-drawer__search' },
          h('span', { 'aria-hidden': true }, '⌕'),
          h('input', {
            type: 'search',
            value: query,
            placeholder: '搜索日志',
            'aria-label': '搜索日志',
            onChange: (event) => onQuery(event.target.value),
            onKeyDown: (event) => {
              if (event.key !== 'Enter') return
              event.preventDefault()
              onHit(event.shiftKey ? -1 : 1)
            },
          }),
          query !== '' ? h('span', { className: 'rd-drawer__hit' }, `${hits.length}`) : null),
        barButton({ className: 'rd-btn--icon', label: '上一处命中', disabled: hits.length === 0, onClick: () => onHit(-1) }, '↑'),
        barButton({ className: 'rd-btn--icon', label: '下一处命中', disabled: hits.length === 0, onClick: () => onHit(1) }, '↓'),
        h('label', { className: 'rd-switch' },
          h('input', { type: 'checkbox', checked: autoScroll === true, onChange: (event) => onAutoScroll(event.target.checked) }),
          h('span', { className: 'rd-switch__track' }, h('span', { className: 'rd-switch__thumb' })),
          h('span', null, '自动滚动')),
        h('span', { className: 'rd-font' },
          barButton({ className: 'rd-btn--icon', label: '字号变小', onClick: () => onFont(-1) }, 'A-'),
          barButton({ className: 'rd-btn--icon', label: '字号变大', onClick: () => onFont(1) }, 'A+'))),
      h('pre', {
        className: 'rd-drawer__log',
        ref: logRef,
        'data-font-size': fontSize,
        style: { fontSize: LOG_FONT_STEPS[fontSize] + 'px', lineHeight: Math.round(LOG_FONT_STEPS[fontSize] * 1.45) + 'px' },
      },
      lines.length === 0
        ? h('span', { className: 'rd-drawer__empty' }, '暂无输出')
        : lines.map((line, index) => h('span', {
          key: index,
          className: 'rd-drawer__line',
          'data-rd-current': hitLine === index ? '1' : undefined,
        }, highlightedLine(line, query), '\n')))
      )
    }

    // 新建:扫描器是 M6 的事,这里只把入口摆出来并说清现状,不假装能建
    function notifyMissing(message) {
      if (typeof tools?.toast?.show === 'function') tools.toast.show(message)
      else console.info(LOG_TAG + message)
    }

    // 提示条(满窗替换等一次性消息):有 toast 走统一提示,没有就退回层内的状态条
    function showNotice(message) {
      if (typeof tools?.toast?.show === 'function') {
        tools.toast.show(message)
        return null
      }
      return { key: Date.now(), text: message }
    }

    function RunDashboardOverlay() {
      const feedRefLocal = React.useRef(null)
      const feed = React.useMemo(() => {
        const created = createFeed()
        feedRefLocal.current = created
        return created
      }, [])
      const state = React.useSyncExternalStore(feed.subscribe, feed.getSnapshot, feed.getSnapshot)
      // 形态与侧滑窗偏好:刷新页面后回到同一排窗,关掉宿主窗口才清
      const pref = React.useMemo(() => readDrawerPref(), [])
      const [mode, setMode] = React.useState(pref.mode)
      // 并排的窗是有序 id 列表:数组顺序就是自左向右的摆放顺序。它是"列位",不随聚焦变化。
      // 连开好几扇时一律走函数式更新:闭包里的 order 停在上一次渲染
      const [order, setOrder] = React.useState(pref.order)
      // 聚焦栈:被点过的那扇排到末尾拿最高 z-index。与 order 分开存,点一下不会让并排的窗换位
      const [focusStack, setFocusStack] = React.useState(pref.order)
      // 每扇窗自己的宽度:拖动只改这一扇,邻居让出的空间由布局收回
      const [widths, setWidths] = React.useState(pref.widths)
      // 正在被拖宽的那一扇:布局据此把它钉在自己的愿望值上,其余窗让位
      const [resizing, setResizing] = React.useState(null)
      // 拖动进行中的布局快照与松手时待写回的宽度
      const liveLayoutRef = React.useRef([])
      const settledRef = React.useRef(null)
      // 本次页面里打开过侧滑窗吗:偏好是"上次停在侧滑窗"时,先确认实例还在,再按偏好还原
      const returnedRef = React.useRef(false)
      const [autoScroll, setAutoScroll] = React.useState(pref.autoScroll)
      const [fontSize, setFontSize] = React.useState(pref.fontSize)
      const [query, setQuery] = React.useState('')
      const [hit, setHit] = React.useState(0)
      // 第 4 个窗的提示:自增键让重复提示可重入,计时到点自动消失
      const [notice, setNotice] = React.useState(null)
      const [saved, setSaved] = React.useState(() => {
        try {
          return parsePlacement(window.localStorage.getItem(PLACEMENT_KEY))
        } catch {
          // 存储被禁用(私域/策略)时按没存过处理:默认贴右下角
          return null
        }
      })
      const [box, setBox] = React.useState(null)
      const [peekBox, setPeekBox] = React.useState(null)
      const [now, setNow] = React.useState(() => Date.now())
      const [, setLogTick] = React.useState(0)
      // 拖动进行中的实时落点与落定后的落点:拖动结束前 DOM 由指针处理直接写,
      // 结束后改由 React 状态驱动,两者交接在 settle 里完成
      const liveRef = React.useRef(null)
      const movedBoxRef = React.useRef(null)
      const [ballAt, setBallAt] = React.useState(null)
      const rootRef = React.useRef(null)
      const ballRef = React.useRef(null)
      const peekRef = React.useRef(null)
      // 帧指向这个 feed:bus 状态帧到达时触发一拍刷新
      feedRef = feed

      // 侧滑窗偏好的读与写:坏数据一律当没存过,sessionStorage 不可用只是丢了刷新后的形态
    function readDrawerPref() {
      try {
        const parsed = JSON.parse(window.sessionStorage.getItem(DRAWER_PREF_KEY) ?? 'null')
        const normalized = normalizeDrawerPref(parsed)
        const hasWindows = normalized.order.length > 0
        const mode = parsed?.mode === 'drawer' && hasWindows ? 'drawer' : hasWindows && parsed?.mode === 'peek' ? 'peek' : 'ball'
        return {
          mode,
          // 只有侧滑窗形态才有"回到哪排窗"可言
          resume: mode === 'drawer',
          ...normalized,
        }
      } catch {
        return { mode: 'ball', resume: false, ...normalizeDrawerPref(null) }
      }
    }

    function writeDrawerPref(mode, order, widths, autoScroll, fontSize) {
      try {
        window.sessionStorage.setItem(DRAWER_PREF_KEY, JSON.stringify({ mode, order, widths, autoScroll, fontSize }))
      } catch {
        // 存储不可用:形态只在本次会话内生效
      }
    }

    // 秒表:只要球上或浮层里有活着的实例就走动,全停且侧滑窗关闭时停拍
      const runs = state.runs
      const alive = runs.some((run) => ALIVE_STATES.includes(run.state))
      const clockOn = alive || mode !== 'ball'
      React.useEffect(() => {
        if (!clockOn) return
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [clockOn])
      React.useEffect(() => {
        writeDrawerPref(mode, order, widths, autoScroll, fontSize)
      }, [mode, order, widths, autoScroll, fontSize])
      // 打开集合的同步副本:同一个事件里连开几扇时,state 还没刷新,回调闭包读到的是旧数组。
      // 初值取本次挂载读到的偏好集合,首帧之前就点开窗也不会把已记着的窗冲掉
      const openOrderRef = React.useRef(pref.order)
      // order 的同步副本:布局与聚焦都按"当前真正的窗集合"算,不等下一次渲染
      const orderRef = React.useRef(order)
      orderRef.current = order
      // 偏好回写门:这是本次乘载读到的偏好,实例列表还没到时别拿中间状态回写,
      // 否则第二扇窗一开就会把第一扇冲掉;用户一动(点球、开窗)就放行
      const prefsApplied = React.useRef(false)
      React.useEffect(() => {
        if (!prefsApplied.current) {
          if (state.status !== 'ok') return
          prefsApplied.current = true
        }
        writeDrawerPref(mode, order, widths, autoScroll, fontSize)
      }, [mode, order, widths, autoScroll, fontSize, state.status])
      // 日志缓存变化:代次计数驱动重渲染
      React.useEffect(() => {
        const listener = () => setLogTick((tick) => tick + 1)
        logVersion.listeners.add(listener)
        return () => { logVersion.listeners.delete(listener) }
      }, [])
      React.useEffect(() => () => {
        if (feedRef === feed) feedRef = null
      }, [feed])
      // 提示条与"没有可清/可导的日志":到点自动消失
      React.useEffect(() => {
        if (notice === null) return
        const timer = setTimeout(() => setNotice(null), DRAWER_NOTICE_MS)
        return () => clearTimeout(timer)
      }, [notice])
      // 刷新后回到上次那排窗:偏好里那些实例已经结束,就停回球形态,不留空态。
      // 列表还没到时不动手:实例数据可能只是还没补齐
      React.useEffect(() => {
        if (returnedRef.current || !pref.resume || state.status !== 'ok') return
        if (!runs.some((run) => run !== null && run !== undefined)) return
        returnedRef.current = true
        const listed = order.some((runId) => runs.some((run) => run.id === runId))
        if (listed) return
        setMode('ball')
        setOrder(() => []); setFocusStack(() => [])
      }, [pref, state.status, runs, order])
      // 偏好里记着窗,但那些实例已经不在列表里(超出历史保留):退回快速浮层,不让界面停在空态。
      // 只看"有没有活着的实例":列表刚到时实例数据还没补齐,判空会把刚开的窗清掉
      React.useEffect(() => {
        if (mode !== 'drawer' || !returnedRef.current || state.status !== 'ok') return
        if (order.some((runId) => runs.some((run) => run.id === runId))) return
        const anyListed = runs.some((run) => run !== null && run !== undefined)
        if (anyListed) {
          setMode('peek')
          setOrder(() => []); setFocusStack(() => [])
          return
        }
        if (order.length === 0) return
        setMode('peek')
        setOrder(() => []); setFocusStack(() => [])
      }, [mode, order, state.status, runs])
      // 每扇窗首次出现时补齐历史日志,之后由 bus 增量接续
      React.useEffect(() => {
        let cancelled = false
        for (const runId of order) {
          catchUp(runId)
            .then(() => { if (!cancelled) bumpLogs() })
            .catch((error) => console.warn(LOG_TAG + '日志补齐失败', error))
        }
        return () => { cancelled = true }
      }, [order.join('\u0000')])
      // 测量:球与浮层的实际尺寸进 state,视口每次渲染现读,缩窗口后 reposition 立刻生效
      React.useEffect(() => {
        const measure = () => {
          const ballEl = ballRef.current
          if (ballEl) setBox((current) => {
            const width = ballEl.offsetWidth || FLOAT_BALL_SIZE
            const height = ballEl.offsetHeight || FLOAT_BALL_SIZE
            return current && current.width === width && current.height === height ? current : { width, height }
          })
          const peekEl = peekRef.current
          if (peekEl) setPeekBox((current) => {
            const width = peekEl.offsetWidth || PEEK_FALLBACK.width
            const height = peekEl.offsetHeight || PEEK_FALLBACK.height
            return current && current.width === width && current.height === height ? current : { width, height }
          })
        }
        // 首帧的 ref 还没挂上:先排一帧再量,量不到就一直没有尺寸,球会一直等着量测
        measure()
        const frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(measure) : null
        const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
        if (observer) {
          if (ballRef.current) observer.observe(ballRef.current)
          if (peekRef.current) observer.observe(peekRef.current)
          observer.observe(document.documentElement)
        }
        window.addEventListener('resize', measure)
        return () => {
          if (frame !== null) cancelAnimationFrame(frame)
          observer?.disconnect()
          window.removeEventListener('resize', measure)
        }
      }, [mode])
      // 视口变化时把球收回来:外接窗口缩小后球不能停在可视区外
      React.useEffect(() => {
        // 视口变化后靠重渲染重新落位;宿主里的浮层在浏览器 resize 前后读数可能同构,
        // 所以除 window resize 外还跟 documentElement 的 ResizeObserver 走
        const onViewportMode = () => setNow(Date.now())
        window.addEventListener('resize', onViewportMode)
        const viewportObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(onViewportMode) : null
        viewportObserver?.observe(document.documentElement)
        return () => {
          viewportObserver?.disconnect()
          window.removeEventListener('resize', onViewportMode)
        }
      }, [])

      // 拖动落点:松手夹取 + 贴边吸附 + 归一化,写偏好并同步到 DOM,
      // 指针抬起后浏览器仍会派发一次 click,重渲染前也不该让球弹回旧坐标
      const settle = (ballElement) => {
        const scale = visualScaleOf(ballElement) || 1
        const rect = ballElement.getBoundingClientRect()
        const viewport = viewportOf()
        const width = ballElement.offsetWidth || rect.width / scale
        const height = ballElement.offsetHeight || rect.height / scale
        // 落点取 DOM 当前值:拖动过程写的是布局 px,而 getBoundingClientRect 带着视觉缩放
        const body = { x: rect.left / scale, y: rect.top / scale, width, height }
        // 落定后的位置是"用户亲手放的":只贴边吸附这一步,不再重新贴象限、也不吃视口夹取。
        // 视口没变的前提下夹取是空操作;视口真变窄时由下一次渲染按新视口夹回可视区
        const snapped = viewport ? snapToEdgesOnly(body) : body
        const placed = snapped
        ballElement.style.left = placed.x + 'px'
        ballElement.style.top = placed.y + 'px'
        // 落点同时进 React 状态,并每次进视口重渲染都夹一遍:窗口缩小后球不会停在可视区外
        movedBoxRef.current = placed
        setBallAt(placed)
        // 这条轴到底真的贴边没有:归一化坐标落进贴边带就分不清"贴边"与"边缘中部",
        // 事实只能在这里记下来(见 anchoredAxis)
        placeRecordRef.current = viewport === null || viewport === undefined ? null : {
          x: placed.x <= FLOAT_MARGIN ? -1 : placed.x + width >= viewport.width - FLOAT_MARGIN ? 1 : 0,
          y: placed.y <= FLOAT_MARGIN ? -1 : placed.y + height >= viewport.height - FLOAT_MARGIN ? 1 : 0,
          viewportWidth: viewport.width,
          viewportHeight: viewport.height,
        }
        const ratio = normalizePlacement({ ...placed, width, height, viewport })
        if (ratio === null) return
        // 同一份归一化坐标是本标签页刚落定的:存储事件回到本页时不必再走一遍反解
        storedRef.current = serializePlacement(ratio)
        setSaved(ratio)
        try {
          window.localStorage.setItem(PLACEMENT_KEY, serializePlacement(ratio))
        } catch {
          // 私密模式/配额满:位置只是偏好,存不下不影响本次拖动
        }
      }
      const drag = React.useMemo(() => {
        const dragRef = { current: null }
        const movedRef = { current: false }
        // 指针捕获决定拖动成不成立:拖动中指针一离开球,没有捕获的 move/up 会落到别的元素上。
        // 按下的事件源可能是球面的子节点(字形 span),在它身上捕获会抛 NotFoundError,
        // 所以捕获只认球体本身,拿不到就算本次不是拖动
        const capture = (ballElement, pointerId) => {
          try {
            ballElement.setPointerCapture?.(pointerId)
            return ballElement.hasPointerCapture?.(pointerId) !== false
          } catch {
            return false
          }
        }
        return {
          movedRef,
          onPointerDown: (event) => {
            if (event.button !== 0) return
            const ballElement = event.currentTarget
            if (!capture(ballElement, event.pointerId)) {
              dragRef.current = null
              return
            }
            liveRef.current = null
            liveDragRef.current = false
            dragRef.current = { x: event.clientX, y: event.clientY, left: event.currentTarget.getBoundingClientRect().left, top: event.currentTarget.getBoundingClientRect().top }
            movedRef.current = false
            // 落点按指针走:期间不让存储里的坐标把球拽回去
            movedBoxRef.current = null
            liveDragRef.current = true
          },
          onPointerMove: (event) => {
            const current = dragRef.current
            if (current === null) return
            // 位移没到阈值就继续等:够格之后才切到拖动,松手时的单击判定也只看这个标记
            if (!movedRef.current && !isDragMoved(current, { x: event.clientX, y: event.clientY })) return
            movedRef.current = true
            liveDragRef.current = true
            const element = event.currentTarget
            const scale = visualScaleOf(element) || 1
            const viewport = viewportOf()
            const width = element.offsetWidth || FLOAT_BALL_SIZE
            const height = element.offsetHeight || FLOAT_BALL_SIZE
            const raw = { x: (current.left + event.clientX - current.x) / scale, y: (current.top + event.clientY - current.y) / scale }
            const placed = viewport ? clampFloatPlacement({ ...raw, width, height, viewport, scale }) : raw
            liveRef.current = placed
            element.style.left = placed.x + 'px'
            element.style.top = placed.y + 'px'
          },
          onPointerUp: (event) => {
            if (dragRef.current === null) return
            dragRef.current = null
            try {
              event.currentTarget.releasePointerCapture?.(event.pointerId)
            } catch {
              // 没捕获成功就没什么可释放
            }
            // 没动过就是单击:位置不变,也不该把默认锚定改写成绝对坐标
            if (!movedRef.current) {
              liveDragRef.current = false
              return
            }
            settle(event.currentTarget)
            liveDragRef.current = false
          },
        }
      }, [])

      const viewport = viewportOf()
      // 尺寸分两相:量到之前按 CSS 契约尺寸先渲染(只用来量),量到之后再按真实尺寸落位。
      // 顺序错了会用近似尺寸落位,而落位结果又要写回偏好,等于把用户存下的坐标改写掉
      const measured = box !== null
      const ballSize = box ?? { width: FLOAT_BALL_SIZE, height: FLOAT_BALL_SIZE }
      // 量测晚一两帧到位属常态:只在"有存下的坐标、且首帧还没量到"这一小段藏球,
      // 让球等真实尺寸再落位;量测缺席(宿主布局里量不到)时退回契约尺寸,不能让球一直不出现
      const pending = !measured && saved !== null && ballAt === null
      // 球位:有归一化坐标就按当前视口反解,没有就贴右下角(与 DESIGN 的初值一致)
      const restore = saved === null || viewport === null ? null : denormalizePlacement({ ratio: saved, width: ballSize.width, height: ballSize.height, viewport })
      // 反解值只在象限居中时使用:贴着边的轴由 anchoredAxis 直接贴边
      // 这次落位要把归一化坐标写回去吗:没有偏好(首帧或用户清过存储)时,窗口缩小时夹取
      // 与刷新恢复都依赖这份坐标,所以在球真正上场之后补记一次;拖动落定的落点不需要再记
      const persistRef = React.useRef(saved === null)
      // 本标签页写进存储的原文:用来认掉自己写出去的回声
      const storedRef = React.useRef(null)
      // 拖动落点是否由本次拖动直接写入:拖动中的每帧由指针处理写 DOM,松手后 settle 写落点,
      // 只有这两个阶段才该跳过"按存储坐标重算"
      const liveDragRef = React.useRef(false)
      // 上一次拖动落定时这条轴的贴边事实:归一化坐标落进贴边带后无法自证是"贴边"还是"边缘中部",
      // 只能靠拖动当时记下的事实;视口变了就不再适用(那时本来就该按新视口重贴)
      const placeRecordRef = React.useRef(null)
      const record = placeRecordRef.current !== null && viewport !== null
        && placeRecordRef.current.viewportWidth === viewport.width
        && placeRecordRef.current.viewportHeight === viewport.height
        ? placeRecordRef.current
        : null
      const ballAnchor = saved === null || viewport === null
        ? { x: (viewport?.width ?? 0) - FLOAT_MARGIN - ballSize.width, y: (viewport?.height ?? 0) - FLOAT_MARGIN - ballSize.height }
        : restore
      // 视口变了(窗口缩放)而用户没拖动过:归一化坐标按新跨度反解会把"靠右"变成"靠中间",
      // 所以按归一化坐标的象限把球贴回那条边;拖动落定后的落点以像素为准,不再重贴
      const quadrant = quadrantOf(saved)
      const anchored = saved === null || liveDragRef.current ? ballAnchor : {
        x: anchoredAxis(saved.x, viewport?.width, ballSize.width, record?.x ?? null) ?? restore?.x,
        y: anchoredAxis(saved.y, viewport?.height, ballSize.height, record?.y ?? null) ?? restore?.y,
      }
      const computed = viewport
        ? clampFloatPlacement({ x: anchored.x, y: anchored.y, width: ballSize.width, height: ballSize.height, viewport })
        : anchored
      // 拖动落定过就以落点为准;拖动进行中位置只由指针处理写 DOM,
      // React 一旦带新坐标重渲染,原生拖动就会被打断
      const ballBox = ballAt === null || viewport === null
        ? ballAt ?? computed
        : clampFloatPlacement({ x: ballAt.x, y: ballAt.y, width: ballSize.width, height: ballSize.height, viewport })

      const ballCenter = ballOf({ ...ballBox, width: ballSize.width, height: ballSize.height })
      const peekSize = peekBox ?? PEEK_FALLBACK
      const peekAt = mode === 'peek' && viewport ? anchorPlacement({ ball: ballCenter, width: peekSize.width, viewport, peek: peekSize.height }) : null

      const summary = ballSummary(runs)
      // 单手势循环:球在 ① ↔ ② 之间切;③ 时点球回到 ①
      const onBallClick = () => {
        // 拖动松手后的合成 click:不改形态,标记复位即可(位置已在 settle 里落定)
        if (drag.movedRef.current) {
          drag.movedRef.current = false
          return
        }
        // 用户动手了:从此偏好以界面为准,回写闸门打开(与 setMode 同一次事件,顺序稳定)
        prefsApplied.current = true
        // ③ → ① 一律回球形态:窗口开着时点球是"收起",不能把窗口留在原地只换个形态
        setMode((current) => (current === 'ball' ? 'peek' : 'ball'))
      }
      // 键盘:Esc 关闭浮层与侧滑窗。没有弹窗形态时不动手,免得把别的组件的 Esc 抢走
      React.useEffect(() => {
        if (mode === 'ball') return
        const listener = (event) => {
          if (event.key !== 'Escape' || event.defaultPrevented) return
          // 侧滑窗里正在输入搜索词:Escape 先交给输入框自己(它原生会清空输入),不清窗
          const insideSearch = event.target?.closest?.('.rd-drawer__search')
          if (insideSearch !== null && insideSearch !== undefined) return
          // 焦点被指向浮层之外的节点(刚开窗时焦点会掉到 body)也算这一层的 Esc:
          // 只有焦点明确落在宿主某个控件里时才让出去,免得抢走别人的 Esc
          const active = document.activeElement
          const focusElsewhere = active !== null && active !== document.body && !active.closest?.('.rd-overlay')
          if (focusElsewhere) return
          event.preventDefault()
          event.stopPropagation()
          prefsApplied.current = true
          // 形态与窗集合分开处理:浮层形态下只有"关浮层"一件事,窗是空的
          if (mode === 'peek') {
            setMode('ball')
            return
          }
          // 侧滑窗形态:还有别的窗就只关这一扇(与界面上的 ✕ 同一口径),最后一扇关掉回快速浮层
          const current = orderRef.current
          if (current.length <= 1) {
            setOrder(() => [])
            setFocusStack(() => [])
            setMode('peek')
            return
          }
          // 关哪一扇:焦点所在的那扇,焦点不在窗里时关栈顶
          const focused = (event.target?.closest?.('.rd-drawer') ?? document.querySelector('.rd-drawer.rd-drawer--active'))?.getAttribute?.('data-run')
          const target = focused ?? current[current.length - 1]
          setOrder((list) => closeDrawerWindows(list, target))
          setFocusStack((stack) => closeDrawerWindows(stack, target))
        }
        document.addEventListener('keydown', listener)
        return () => document.removeEventListener('keydown', listener)
      }, [mode])
      // 球在 ③ 形态下被窗压住:此刻点球实际点到的是窗。用捕获监听把这次点击理解为
      // "回到球形态",否则点球看起来没反应,用户被迫拖开窗才能点球
      React.useEffect(() => {
        const root = rootRef.current
        if (root === null || root === undefined) return
        const listener = (event) => {
          const drawer = event.target?.closest?.('.rd-drawer')
          if (drawer === null || drawer === undefined) return
          const runId = drawer.getAttribute('data-run')
          const ballElement = ballRef.current
          if (runId === null || runId === '' || ballElement === null || ballElement === undefined) return
          const hit = ballElement.getBoundingClientRect()
          const inside = event.clientX >= hit.left && event.clientX <= hit.right && event.clientY >= hit.top && event.clientY <= hit.bottom
          if (!inside) return
          prefsApplied.current = true
          setMode('ball')
        }
        root.addEventListener('pointerdown', listener, true)
        return () => root.removeEventListener('pointerdown', listener, true)
      }, [])
      // 打开:已在并排里就只聚焦(不重复开);满三扇时替换最旧的一扇并给出提示。
      // 三种打开路径(浮层点行 / 球面点球 / 代码页按钮)都收敛到这一个入口。
      // 必须立刻置 drawer 形态:从浮层进侧滑窗时若停在 ball 形态,下一次单击球会把形态推回 peek,
      // 刚开的窗看起来"没开出来"
      // 顺序以函数式更新为准:一次页面里可能连着开好几扇,闭包里的 order 只反映上一次渲染
      const openDrawer = (runId) => {
        const next = openDrawerWindows(Array.isArray(openOrderRef.current) ? openOrderRef.current : [], runId)
        // 已在并排里:列位一律不动(只把它提到聚焦栈顶);新开或被替换的:列位追加到最右
        const merged = next.changed ? next.order : (Array.isArray(openOrderRef.current) ? openOrderRef.current : [])
        const replaced = next.replaced
        // 打开集合自己留一份同步副本:setOrder 之后闭包里的 order 还是旧数组,
        // 连着开两扇时第二次会从空集合起算
        openOrderRef.current = merged
        setOrder(() => merged)
        // 刚打开/刚点到的这扇就是焦点,替换发生后被替换者自然从聚焦栈里消失
        setFocusStack((current) => drawerFocusStack(current, runId))
        setMode('drawer')
        prefsApplied.current = true
        setQuery('')
        setHit(0)
        if (replaced !== null) {
          const replacedRun = runs.find((run) => run.id === replaced)
          const openedRun = runs.find((run) => run.id === runId)
          const message = `并排最多 ${DRAWER_MAX_WINDOWS} 个窗,已用「${openedRun?.name ?? runId}」替换最旧的「${replacedRun?.name ?? replaced}」`
          setNotice(showNotice(message))
        }
      }
      // 关闭单扇:其余窗次序不变,布局按新集合重算;关掉最后一扇回快速浮层
      const closeDrawer = (runId) => {
        prefsApplied.current = true
        setFocusStack((current) => closeDrawerWindows(current, runId))
        setOrder((current) => {
          const rest = closeDrawerWindows(current, runId)
          if (rest.length === 0) setMode('peek')
          return rest
        })
      }
      // 点到哪扇就把哪扇提到栈顶。摆放顺序(order)不动——并排对比靠的就是列位稳定;
      // 只有 z 序跟着聚焦走,保证切换时被点的那扇压在相邻窗之上。
      // 基底必须是归一后的栈:初值来自上次会话的偏好,里面的 id 可能已被新实例替换,
      // 拿过期栈做 drawerFocusStack 会"找不到就不动",点一扇窗等于什么都没发生
      const focusDrawer = (runId) => { setFocusStack((current) => drawerFocusStack(normalizeFocusStack(current, orderRef.current), runId)) }
      const closeAllDrawers = () => { setOrder(() => []); setFocusStack(() => []); setMode('peek') }
      const restart = async (run) => {
        // 先停:停下来的实例落终态后才能用同一个 configId 再启。
        // 服务端拒绝"旧实例还活着就重启",所以这里要等列表里它真的不在运行时态,
        // 不能刚发完 stop 就发 start——那一次 start 会被判为非法并返回 400
        if (ALIVE_STATES.includes(run.state)) {
          await toggleRun(run)
          const confirmed = await waitRunSettled(run.id)
          if (!confirmed) return
        }
        // 再启:启动响应里的 run 就是新实例,不去列表里猜——列表可能还没刷新到
        const started = await toggleRun({ ...run, state: 'stopped' })
        const next = started ?? feed.getSnapshot().runs
          .filter((entry) => entry.configId === run.configId && entry.id !== run.id)
          .sort((left, right) => (right.createdAt ?? 0) - (left.createdAt ?? 0))[0]
        if (next === undefined) return
        // 重启产生新实例:窗跟着换过去,列位与聚焦次序都不动
        setOrder((current) => current.map((runId) => (runId === run.id ? next.id : runId)))
        setFocusStack((current) => current.map((runId) => (runId === run.id ? next.id : runId)))
        // 上一代实例已结束,清掉它的日志与游标,新实例从 0 号字节重新补齐
        logs.delete(run.id)
        cursors.delete(run.id)
        bumpLogs()
      }
      const clearOne = (run) => {
        if (linesOf(run.id).length === 0) {
          notifyMissing(EMPTY_PAIRS.clear)
          return
        }
        clearLog(run.id)
        bumpLogs()
      }
      const exportOne = async (run) => {
        const ok = await downloadLog({ text: linesOf(run.id).join('\n'), name: exportFileName(run) })
        notifyMissing(ok ? `已导出 ${exportFileName(run)}` : EMPTY_PAIRS.export)
      }
      // 右栏避让:每帧现读宿主变量,右栏拖宽后窗跟着让位
      const avoid = rightSidebarAvoid(() => (typeof getComputedStyle === 'function'
        ? getComputedStyle(document.documentElement).getPropertyValue(RIGHT_SIDEBAR_VAR).trim()
        : ''))
      // 参与布局的窗:实例还在列表里的那几扇(实例被历史裁掉的窗不占位)
      const visibleRuns = order.map((runId) => runs.find((run) => run.id === runId)).filter(Boolean)
      // 聚焦栈按可见集合归一:新出现的窗补进栈尾,已消失的窗移出(不写回 state,渲染期只读)
      const focusStackLive = normalizeFocusStack(focusStack, visibleRuns.map((run) => run.id))
      const layout = layoutDrawers({
        entries: visibleRuns.map((run) => ({ id: run.id, width: clampDrawerWidth(widths[run.id], viewport, { avoid, count: visibleRuns.length }) })),
        viewport,
        avoid,
        pinId: resizing,
      })
      // 缩窗口或右栏变宽后,记录下来的宽度也要收回上限,否则拖动一次会跳回旧值
      const layoutKey = layout.map((entry) => entry.width).join('/')
      // 球在侧滑窗形态下被窗压住:此时按球只是"退回球形态"的手势,键盘上却会落到一个看不见的
      // 目标上。按并排列位算横向交集(留一圈边距做容差),被压住就不给焦点
      const ballCovered = mode === 'drawer' && ballBox !== null && (() => {
        const center = ballBox.x + ballSize.width / 2
        return layout.some((boxed) => center >= boxed.left - FLOAT_MARGIN && center <= boxed.left + boxed.width + FLOAT_MARGIN)
      })()
      React.useEffect(() => {
        if (visibleRuns.length === 0 || viewport === null) return
        setWidths((current) => {
          let changed = false
          const next = { ...current }
          for (const run of visibleRuns) {
            const clamped = clampDrawerWidth(current[run.id], viewport, { avoid, count: visibleRuns.length })
            if (clamped !== current[run.id]) {
              next[run.id] = clamped
              changed = true
            }
          }
          return changed ? next : current
        })
      }, [layoutKey, avoid, viewport?.width])
      // 拖动结束:把拖动期间那份布局的实际宽度写回偏好,再解除固定。
      // 拖动期间被拖的那扇按愿望值落定、邻居已让位,这份宽度就是用户看到的最终画面;
      // 若直接按"未固定"的比例重算,窗会在松手瞬间缩回去——拖了等于白拖
      liveLayoutRef.current = resizing === null ? liveLayoutRef.current : layout
      React.useEffect(() => {
        if (resizing !== null) return
        const settled = settledRef.current
        settledRef.current = null
        if (settled === null) return
        setWidths((current) => {
          let changed = false
          const next = { ...current }
          for (const boxed of settled) {
            if (boxed.width !== current[boxed.id]) {
              next[boxed.id] = boxed.width
              changed = true
            }
          }
          return changed ? next : current
        })
      }, [resizing])
      const onDrawerWidth = (runId, width) => {
        setWidths((current) => ({ ...current, [runId]: clampDrawerWidth(width, viewport, { avoid, count: Math.max(1, visibleRuns.length) }) }))
      }
      // 日志行拆分:窗内渲染与跨窗跳转共用同一份口径。缓存保留行尾换行(增量拼接的边界),
      // 这里统一收掉尾部空白,免得尾部多出一个只含空白的行把命中与行号算进去
      const linesOf = (runId) => {
        const text = trimLogTail(logs.get(runId) ?? '')
        return text === '' ? [] : text.split('\n')
      }
      // 搜索跳转的行号表
      const needle = String(query ?? '').toLowerCase()
      const hitRows = needle === ''
        ? []
        : order.reduce((list, runId) => list.concat(searchLog(linesOf(runId), needle).rows), [])
      // 跨窗跳转:全局命中表 hitRows 把各窗的命中行号按窗序拼起来,hit 是这张表的下标。
      // 窗内渲染需要的是"本窗第几条命中",由每窗在表里的起点换算
      const hitOffsets = (() => {
        const offsets = new Map()
        let offset = 0
        for (const runId of order) {
          offsets.set(runId, offset)
          offset += searchLog(linesOf(runId), needle).rows.length
        }
        return offsets
      })()
      // 某扇窗当前该点亮第几条命中;当前命中不在这扇窗时给 -1
      const localHitOf = (runId) => {
        if (hitRows.length === 0) return -1
        const start = hitOffsets.get(runId) ?? 0
        const within = hit - start
        return within >= 0 && within < searchLog(linesOf(runId), needle).rows.length ? within : -1
      }
      const stepSearch = (delta) => {
        if (hitRows.length === 0) return
        // 命中表会随新日志变长或变短,越界值由 stepHit 归位后再走一步
        setHit((current) => Math.max(0, stepHit(hitRows.length, current, delta)))
      }
      const onQuery = (value) => {
        setQuery(value)
        setHit(0)
      }
      const ballTip = mode === 'ball' ? { kind: 'rect', left: ballBox.x, top: ballBox.y, width: ballSize.width, height: ballSize.height } : null
      const noRunsTip = state.status === 'error' ? '运行列表不可用: ' + state.error : runs.length === 0 ? '还没有实例,点球打开快速浮层' : ''
      // 首次落位后补记归一化坐标:球真正上场(尺寸已量到)且没有偏好时才写,之后不再覆盖用户拖动结果。
      // 依赖里必须带 ballBox:量测前后 ballBox 是不同对象、坐标也可能不同,只按"是否为空"当依赖
      // 会让首次落得的坐标永远补记不上(M4 起就是这样,球位只在拖动时才第一次进存储)
      React.useEffect(() => {
        if (!persistRef.current || ballBox === null || !measured) return
        persistRef.current = false
        const ratio = normalizePlacement({ ...ballBox, width: ballSize.width, height: ballSize.height, viewport })
        if (ratio === null) return
        storedRef.current = serializePlacement(ratio)
        // 首帧落位不是拖动结果:清掉可能残留的贴边事实
        placeRecordRef.current = null
        setSaved(ratio)
        try {
          window.localStorage.setItem(PLACEMENT_KEY, serializePlacement(ratio))
        } catch {
          // 存储不可用:本次会话内仍按默认锚定工作
        }
      }, [ballBox, measured, ballSize.width, ballSize.height, viewport?.width, viewport?.height])
      // 多标签同看板:球位存 localStorage,别的标签拖了球,本标签按同一份归一化坐标跟着落位。
      // 形态存 sessionStorage,天然各页独立,这里不跨页同步;存储不可用时这段监听整个不存在
      React.useEffect(() => {
        const read = (event) => {
          if (event.key !== null && event.key !== PLACEMENT_KEY) return
          let raw = null
          try {
            raw = event.key === null ? window.localStorage.getItem(PLACEMENT_KEY) : event.newValue
          } catch {
            return
          }
          // 本页自己写出去的那一份:落点与存储已经一致,不必再反解
          if (raw === storedRef.current) return
          const ratio = parsePlacement(raw)
          // 别的标签清掉了偏好:落点交回默认锚定
          if (ratio === null) {
            storedRef.current = null
            setSaved(null)
            setBallAt(null)
            return
          }
          storedRef.current = raw
          // 别的标签拖出来的落点没有本页的贴边事实,按归一化坐标落位即可
          placeRecordRef.current = null
          setSaved(ratio)
          setBallAt(null)
          movedBoxRef.current = null
        }
        window.addEventListener('storage', read)
        return () => window.removeEventListener('storage', read)
      }, [])

      return h('div', { className: 'rd-overlay', 'data-slot': OVERLAY_SLOT, ref: rootRef },
        ballBox
          ? h(FloatBall, { key: 'ball', summary, drag, style: ballBox, pending, covered: ballCovered, ballRef, onClick: onBallClick })
          : null,
        mode === 'peek' && peekAt
          ? h('div', { key: 'peek', ref: peekRef }, h(QuickPeek, {
            runs,
            concurrency: state.concurrency,
            now,
            style: peekAt,
            onOpen: openDrawer,
            onCreate: () => notifyMissing('新建配置尚未实现(M6 扫描器落地后可用)'),
            onScan: () => { void scanProjects(feed, notifyMissing) },
            onToggle: (run) => { void toggleRun(run) },
          }))
          : null,
        // 窗之间中断:少于三扇时,窗与窗之间的空隙必须能点到底下的界面。
        // overlay 根是 click-through,直接塞进去的 aside 却是 auto——它会盖住整行,所以用容器明令穿透
        mode === 'drawer'
          ? h('div', { className: 'rd-drawers', style: { zIndex: DRAWER_Z_BASE } }, layout.map((boxed) => {            const run = visibleRuns.find((entry) => entry.id === boxed.id)
            if (run === undefined) return null
            // 列位序号取自摆放顺序;是否为栈顶看聚焦栈——两者分离,连点同一扇不会让它换位
            const index = visibleRuns.indexOf(run)
            const topId = drawerTopOf(focusStackLive, visibleRuns.map((entry) => entry.id))
            return h(LogDrawer, {
              key: run.id,
              run,
              text: linesOf(run.id).join('\n'),
              width: boxed.width,
              left: boxed.left,
              zIndex: drawerZOf(focusStackLive, run.id) + DRAWER_Z_BASE,
              index,
              total: visibleRuns.length,
              active: run.id === topId,
              autoScroll,
              query,
              // 跨窗顺序跳转:本窗第几条由全局命中下标减去本窗在命中表里的起点得到
              hit: localHitOf(run.id),
              fontSize,
              now,
              onWidth: (next) => onDrawerWidth(run.id, next),
              onClose: () => closeDrawer(run.id),
              onFocus: focusDrawer,
              onToggle: (target) => { void toggleRun(target) },
              onRestart: (target) => { void restart(target) },
              onClear: clearOne,
              onExport: (target) => { void exportOne(target) },
              onAutoScroll: setAutoScroll,
              onQuery,
              onHit: stepSearch,
              onFont: (delta) => setFontSize((current) => stepFontSize(current, delta)),
              onResizing: (runId) => {
                // 松手:把拖动期间的布局交给下面的 effect 写回偏好,再解除固定
                if (runId === null) settledRef.current = liveLayoutRef.current
                setResizing(runId)
              },
            })
          }))
          : null,
        mode === 'drawer' && visibleRuns.length === 0
          ? h('div', { key: 'gone', className: 'rd-peek', style: { right: '12px', top: '12px', left: 'auto' } },
            h('div', { className: 'rd-peek__empty' }, '实例已不在列表中'),
            h('div', { className: 'rd-peek__foot' }, h('button', { type: 'button', className: 'rd-btn', onClick: closeAllDrawers }, '返回列表')))
          : null,
        notice === null ? null : h('div', { key: notice.key, className: 'rd-notice', role: 'status', 'aria-live': 'polite' }, notice.text),
        Tooltip && ballTip && noRunsTip !== '' ? h(Tooltip, { anchor: ballTip }, noRunsTip) : null)
    }

    // 槽服务缺失或宿主无此槽时干净禁用: 打日志、不注册, 不抛错
    const unable = (reason) => {
      console.warn(LOG_TAG + reason + ', 看板悬浮层停用')
      return () => {}
    }
    function mountOverlay(ctx) {
      const slots = ctx.slots
      if (typeof slots?.inject !== 'function' || typeof slots?.register !== 'function') {
        return unable('宿主槽服务形状不匹配(slots)')
      }
      try {
        // list 槽要求每个条目带稳定 id(宿主按它排序与去重),缺 id 整条注册被拒;id 取注册 id
        const entry = { name: OVERLAY_SLOT, id: MODULE_ID }
        const dispose = slots.inject(OVERLAY_SLOT, () => slots.register(entry, () => h(RunDashboardOverlay)))
        return () => { dispose?.() }
      } catch (error) {
        return unable('宿主无 ' + OVERLAY_SLOT + ' 槽')
      }
    }

    // bus 装配:common-tools 缺 client 半区时退化为"只走 REST 补齐",不抛错
    function mountBus(ctx) {
      const client = require('@mzzsfy/dsh-common-tools/client')
      const bus = client.setupCommonTools(ctx)
      const unsubscribe = bus.subscribe((payload) => {
        try {
          onFrame(payload)
        } catch (error) {
          console.warn(LOG_TAG + '帧处理失败', error)
        }
      })
      return () => { unsubscribe?.() }
    }

    // ---- 代码详情页「运行当前文件」(DESIGN 3.7 / D2) ----

    // 发启动请求:一次点击一条实例。错误原样带回来,按钮自己决定禁用态与提示文案。
    // 走 window.fetch 而不是裸 fetch:宿主页面里两者同源,但测试桩替换的是 window 上的那个
    async function startFileRun(absolutePath) {
      const response = await window.fetch(RUNS_PATH + '/file', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ absolutePath }),
      })
      let body = null
      try {
        body = await response.json()
      } catch {
        body = null
      }
      if (!response.ok || body?.ok !== true) {
        const message = body?.error?.message ?? 'HTTP ' + response.status
        return { ok: false, error: String(message) }
      }
      return { ok: true, run: body.run, queued: body.queued === true }
    }

    // 气泡提示:与悬浮层共用同一套提示实现,缺席时退回 title 属性(按钮永远有 title)
    function notifyFileRun(message) {
      const tip = showNotice(message)
      if (tip !== null) console.info(LOG_TAG + message)
    }

    /**
     * 详情页头部的运行按钮。props 由宿主按 list 槽契约给:
     * owner.absolutePath(执行环境内的绝对路径)与 scope=session 的 sessionId。
     * 语言不认识时按钮仍在场但禁用,title 说明原因——"为什么点不了"必须能自证。
     */
    function RunCurrentFileAction(props) {
      const absolutePath = typeof props?.absolutePath === 'string' ? props.absolutePath : ''
      const language = fileLanguageOf(absolutePath)
      const [busy, setBusy] = React.useState(false)
      const [lastError, setLastError] = React.useState('')
      const onClick = () => {
        if (busy || language === null || absolutePath === '') return
        setBusy(true)
        setLastError('')
        void startFileRun(absolutePath)
          .then((result) => {
            if (result.ok) {
              notifyFileRun(result.queued ? '已排队: ' + result.run.name : '已启动: ' + result.run.name)
              return
            }
            setLastError(result.error)
            notifyFileRun('启动失败: ' + result.error)
          })
          .catch((error) => {
            const message = String(error?.message ?? error)
            setLastError(message)
            notifyFileRun('启动失败: ' + message)
          })
          .finally(() => setBusy(false))
      }
      const title = absolutePath === ''
        ? '宿主没有给出文件路径,无法运行'
        : language === null
          ? '不支持运行该文件类型: 可运行 ' + FILE_SUPPORTED_HINT
          : lastError !== ''
            ? '上次启动失败: ' + lastError + '(点击重试)'
            : '运行当前文件(' + FILE_LANGUAGE_LABEL[language] + ')'
      return h('button', {
        type: 'button',
        className: 'rd-runfile',
        title,
        'data-file-action': 'run-current-file',
        'data-language': language ?? '',
        'data-busy': busy ? '1' : '0',
        disabled: busy || language === null || absolutePath === '',
        onClick,
      },
      h('span', { key: 'mark', className: 'rd-runfile__mark', 'aria-hidden': 'true' }, '▶'),
      h('span', { key: 'label' }, busy ? '启动中' : '运行'))
    }

    // 槽注册:与官方 open-in-app 并列。缺槽时 inject 回调不执行,插件其余部分照常工作
    function mountDocumentAction(ctx) {
      const slots = ctx?.slots
      if (slots === undefined || slots === null) return unable('宿主无 slots 服务')
      try {
        const dispose = slots.inject(DOCUMENT_ACTIONS_SLOT, () => slots.register({
          name: DOCUMENT_ACTIONS_SLOT,
          id: MODULE_ID,
        }, RunCurrentFileAction))
        return () => { dispose?.() }
      } catch (error) {
        return unable('宿主无 ' + DOCUMENT_ACTIONS_SLOT + ' 槽')
      }
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ensureStyle(document)
        ctx.effect(() => mountOverlay(ctx), 'run-dashboard overlay')
        // 代码详情页按钮:缺槽时这里只告警不抛错,悬浮层不受影响
        ctx.effect(() => mountDocumentAction(ctx), 'run-dashboard document action')
        ctx.effect(() => {
          try {
            return mountBus(ctx)
          } catch (error) {
            console.warn(LOG_TAG + '总线不可用, 日志只走 REST 补齐', error)
            return () => {}
          }
        }, 'run-dashboard bus')
      },
      // 供测试直接调用:帧处理、游标与补齐、悬浮几何、持久化换算都是纯逻辑,不进生产路径
      __testing: {
        onFrame, appendLog, catchUp, cursors, bytesToSkip,
        ballSummary, toneOf, formatDuration, durationOfRun, orderRuns,
        visualScaleOf, clampFloatPlacement, snapToEdges, ballPlacement, ballOf, anchorPlacement, isDragMoved,
        normalizePlacement, denormalizePlacement, parsePlacement, serializePlacement,
        clampDrawerWidth, renderLog,
        extensionOf, fileLanguageOf, FileAction: RunCurrentFileAction, startFileRun,
        constants: {
          FLOAT_MARGIN, FLOAT_EDGE_SNAP, FLOAT_DRAG_THRESHOLD, PEEK_GAP,
          DRAWER_DEFAULT_WIDTH, DRAWER_MAX_RATIO, DRAWER_MIN_WIDTH, PLACEMENT_KEY,
          DOCUMENT_ACTIONS_SLOT, FILE_LANGUAGES,
        },
      },
    }
  }
}
})()
