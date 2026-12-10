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
// ---- 配置管理与扫描:类型表 / 分组顺序 / 摘要与表单尺寸 ----
const CONFIGS_PATH = API_PREFIX + '/configs'
const SCAN_PATH = API_PREFIX + '/scan'
const RUNTIMES_PATH = API_PREFIX + '/runtimes'
// 扫描建议的类型顺序即配置树分组的顺序:先按工程语言,再按自定义分组,最后未分组
const KIND_ORDER = Object.freeze(['node', 'java', 'python', 'go', 'cargo', 'dotnet'])
const KIND_LABEL = Object.freeze({
  node: 'Node.js', java: 'Java', python: 'Python', go: 'Go', cargo: 'Rust / Cargo', dotnet: '.NET', shell: 'Shell', other: '其他',
})
// 命令摘要一行最多多少个字符:再长就截断,完整命令留给编辑表单
const COMMAND_SUMMARY_LIMIT = 72
// 删除确认的二次确认形态:真正的删除按钮只有在"确认删除"后被点亮
const DELETE_CONFIRM_TEXT = '确认删除'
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
.rd-overlay{--rd-accent:var(--dsw-alias-brand-primary);--rd-bg:var(--dsw-alias-bg-layer-1);--rd-bg-sub:var(--dsw-alias-bg-layer-2);--rd-bg-muted:var(--dsw-alias-bg-module-platform);--rd-border:var(--dsw-alias-border-l2);--rd-border-strong:var(--dsw-alias-border-l3);--rd-text:var(--dsw-alias-label-primary);--rd-text-sub:var(--dsw-alias-label-secondary);--rd-text-dim:var(--dsw-alias-label-tertiary);--rd-hover:var(--dsw-alias-interactive-bg-hover);--rd-ok:var(--dsw-alias-state-success-primary);--rd-warn:var(--dsw-alias-state-warn-primary);--rd-danger:var(--dsw-alias-state-error-primary);--rd-radius-sm:var(--dsw-radius-sm);--rd-radius-md:var(--dsw-radius-md);--rd-shadow:var(--dsw-shadow-lv3);--rd-size-ball:${FLOAT_BALL_SIZE}px;position:fixed;inset:0;pointer-events:none;z-index:2147483647;font-size:12px;line-height:18px;color:var(--rd-text);font-family:inherit}
.rd-overlay button{font:inherit;color:inherit;background:none;border:0;margin:0;padding:0;cursor:pointer}
.rd-overlay button:disabled{opacity:.5;cursor:not-allowed}
.rd-overlay *{box-sizing:border-box}
.rd-ball{--rd-tone:var(--rd-text-dim);position:absolute;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:0;width:var(--rd-size-ball);height:var(--rd-size-ball);border-radius:50%;background:var(--rd-tone);color:var(--dsw-alias-bg-base);border:1px solid var(--rd-tone);box-shadow:var(--rd-shadow);pointer-events:auto;touch-action:none;user-select:none;z-index:3;transition:box-shadow .12s ease}
/* 悬停环:环画在球外 3px,只画不接事件。伪元素若参与命中,命中区就被撑大 3px,
   双击球时第二下会落进刚弹出的浮层,浮层把这一下当成"点在外面"而关掉自己 */
.rd-ball::after{content:'';position:absolute;inset:-3px;border-radius:50%;box-shadow:0 0 0 3px var(--rd-bg-muted);opacity:0;pointer-events:none;transition:opacity .12s ease}
.rd-ball:hover::after{opacity:1}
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
/* ---- 配置管理面板(浮层内居中卡片,自带 token 作用域) ---- */
.rd-panel__scrim{position:fixed;inset:0;background:transparent;pointer-events:auto;z-index:4}
.rd-panel{--rd-accent:var(--dsw-alias-brand-primary);--rd-bg:var(--dsw-alias-bg-layer-1);--rd-bg-sub:var(--dsw-alias-bg-layer-2);--rd-bg-muted:var(--dsw-alias-bg-module-platform);--rd-border:var(--dsw-alias-border-l2);--rd-border-strong:var(--dsw-alias-border-l3);--rd-text:var(--dsw-alias-label-primary);--rd-text-sub:var(--dsw-alias-label-secondary);--rd-text-dim:var(--dsw-alias-label-tertiary);--rd-hover:var(--dsw-alias-interactive-bg-hover);--rd-hover-danger:var(--dsw-alias-interactive-bg-hover-danger);--rd-accent-wash:color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent);--rd-danger-wash:color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent);--rd-ok:var(--dsw-alias-state-success-primary);--rd-warn:var(--dsw-alias-state-warn-primary);--rd-danger:var(--dsw-alias-state-error-primary);--rd-radius-sm:var(--dsw-radius-sm);--rd-radius-md:var(--dsw-radius-md);--rd-radius-lg:var(--dsw-radius-lg);--rd-shadow:var(--dsw-shadow-lv3);position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);display:flex;flex-direction:column;width:560px;max-width:calc(100vw - 32px);max-height:82vh;background:var(--rd-bg);border:1px solid var(--rd-border);border-radius:var(--rd-radius-lg);box-shadow:var(--rd-shadow);pointer-events:auto;color:var(--rd-text);z-index:5}
.rd-panel__head{display:flex;align-items:center;gap:8px;min-height:40px;padding:0 12px;border-bottom:.5px solid var(--rd-border);flex:none}
.rd-panel__title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14px;line-height:20px}
.rd-panel__body{flex:1;min-height:0;display:flex;flex-direction:column;gap:8px;padding:10px 12px;overflow-y:auto}
.rd-panel__foot{display:flex;align-items:center;gap:6px;padding:8px 12px;border-top:.5px solid var(--rd-border);flex:none}
.rd-panel__foot .rd-panel__spacer{flex:1}
.rd-panel__note{color:var(--rd-text-sub);font-size:12px;line-height:18px}
.rd-panel__note--warn{color:var(--rd-warn)}
.rd-panel__note--danger{color:var(--rd-danger)}
.rd-panel__empty{padding:16px 4px;color:var(--rd-text-sub);text-align:center;font-size:13px;line-height:20px}
.rd-panel__search{display:flex;align-items:center;gap:4px;height:28px;padding:0 8px;border:.5px solid var(--rd-border-strong);border-radius:var(--rd-radius-sm);background:var(--rd-bg-sub);flex:none}
.rd-panel__search input{flex:1;min-width:0;height:22px;border:0;outline:0;background:none;color:var(--rd-text);font:inherit;font-size:12px}
.rd-panel__search:focus-within{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:0}
.rd-tree{display:flex;flex-direction:column;gap:2px}
.rd-tree__group{border:.5px solid var(--rd-border);border-radius:var(--rd-radius-sm);overflow:hidden}
.rd-tree__head{display:flex;align-items:center;gap:6px;width:100%;height:28px;padding:0 8px;background:var(--rd-bg-muted);color:var(--rd-text-sub);text-align:left}
.rd-tree__head:hover{color:var(--rd-text)}
.rd-tree__chev{flex:none;width:12px;color:var(--rd-text-dim);font-size:11px;line-height:12px}
.rd-tree__label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}
.rd-tree__count{flex:none;padding:0 6px;border-radius:999px;background:var(--rd-bg);color:var(--rd-text-dim);font-size:11px;line-height:16px;font-variant-numeric:tabular-nums}
.rd-tree__item{display:flex;align-items:center;gap:6px;min-height:36px;padding:4px 8px;border-top:.5px solid var(--rd-border)}
.rd-tree__item:hover{background:var(--rd-hover)}
.rd-tree__main{flex:1;min-width:0;display:flex;flex-direction:column;text-align:left}
.rd-tree__name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--rd-text);font-size:12px;line-height:18px}
.rd-tree__cmd{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--rd-text-dim);font-family:var(--ds-font-family-code);font-size:11px;line-height:16px}
.rd-tree__acts{display:flex;align-items:center;gap:2px;flex:none;opacity:.75}
.rd-tree__item:hover .rd-tree__acts,.rd-tree__acts:focus-within{opacity:1}
.rd-scan__group{display:flex;flex-direction:column;gap:2px}
.rd-scan__row{display:flex;align-items:flex-start;gap:8px;padding:6px 8px;border:.5px solid var(--rd-border);border-radius:var(--rd-radius-sm)}
.rd-scan__row:hover{background:var(--rd-hover)}
.rd-scan__row[data-exists="1"]{opacity:.6}
.rd-scan__main{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.rd-scan__name{color:var(--rd-text);font-size:12px;line-height:18px;overflow-wrap:anywhere}
.rd-scan__meta{color:var(--rd-text-dim);font-family:var(--ds-font-family-code);font-size:11px;line-height:16px;overflow-wrap:anywhere}
.rd-scan__tag{flex:none;padding:0 6px;border-radius:999px;background:var(--rd-bg-muted);color:var(--rd-text-sub);font-size:11px;line-height:16px}
.rd-form{display:flex;flex-direction:column;gap:10px}
.rd-field{display:flex;flex-direction:column;gap:4px}
.rd-field__label{color:var(--rd-text-sub);font-size:12px;line-height:18px}
.rd-field__hint{color:var(--rd-text-dim);font-size:11px;line-height:16px}
.rd-field__row{display:flex;gap:6px;align-items:center}
.rd-input{flex:1;min-width:0;height:28px;padding:0 8px;border:.5px solid var(--rd-border-strong);border-radius:var(--rd-radius-sm);background:var(--rd-bg-sub);color:var(--rd-text);font:inherit;font-size:12px}
.rd-input:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:0}
.rd-input--mono{font-family:var(--ds-font-family-code)}
.rd-input--number{width:96px;flex:none}
textarea.rd-input{height:auto;min-height:52px;padding:6px 8px;resize:vertical;line-height:18px}
select.rd-input{padding-right:4px}
.rd-seg{display:inline-flex;gap:2px;padding:2px;border-radius:var(--rd-radius-sm);background:var(--rd-bg-muted);flex:none}
.rd-seg__opt{height:24px;padding:0 10px;border-radius:var(--rd-radius-sm);color:var(--rd-text-sub);font-size:12px;white-space:nowrap}
.rd-seg__opt:hover{color:var(--rd-text)}
.rd-seg__opt--on{background:var(--rd-accent);color:var(--dsw-alias-bg-base)}
.rd-pairs{display:flex;flex-direction:column;gap:4px}
.rd-pairs__row{display:flex;gap:4px;align-items:center}
.rd-pairs__key{flex:none;width:140px}
.rd-task{display:flex;flex-direction:column;gap:4px;padding:8px;border:.5px solid var(--rd-border);border-radius:var(--rd-radius-sm);background:var(--rd-bg-sub)}
.rd-task__head{display:flex;align-items:center;gap:6px}
.rd-task__title{flex:1;color:var(--rd-text-sub);font-size:12px;line-height:18px}
.rd-btn--danger{color:var(--rd-danger)}
.rd-btn--danger:hover{background:var(--rd-hover-danger);color:var(--rd-danger)}
.rd-btn--confirm{background:var(--rd-danger);color:var(--dsw-alias-bg-base)}
.rd-btn--confirm:hover{background:var(--rd-danger);color:var(--dsw-alias-bg-base);opacity:.9}
.rd-confirm{display:flex;align-items:center;gap:6px;padding:8px;border-radius:var(--rd-radius-sm);background:var(--rd-danger-wash);color:var(--rd-text);font-size:12px;line-height:18px}
.rd-confirm__text{flex:1;min-width:0}
.rd-switch--inline{height:28px;gap:6px}
`
/* SBUILD-END */

/* SETTINGS-BUILD-BEGIN */
// 设置页:与 src/client-settings.js 逐字镜像。client 半区是无模块系统的单文件 IIFE,
// 不能 import ESM,所以这里内联同一份实现;parity 由 test/client-wire.test.mjs 锁住。
// 只用到时注入的 React 与 h,段内不读外层任何词法声明。
const settingsBuild = (React, h) => {
  const SETTINGS_MODULE_ID = MODULE_ID
  const SETTINGS_STYLE_ID = 'dsh-run-dashboard-settings-style'
  const SETTINGS_TABS = Object.freeze([
    Object.freeze({ key: 'concurrency', label: '并发' }),
    Object.freeze({ key: 'runtimes', label: '运行库' }),
    Object.freeze({ key: 'data', label: '数据' }),
  ])
  const SETTINGS_CSS = `
.rd-set{--rd-accent:var(--dsw-alias-brand-primary);--rd-accent-deep:var(--dsw-alias-button-primary-hover);--rd-accent-wash:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent);--rd-ok:var(--dsw-alias-state-success-primary);--rd-warn:var(--dsw-alias-state-warn-primary);--rd-danger:var(--dsw-alias-state-error-primary);--rd-danger-wash:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent);--rd-card:var(--dsw-alias-bg-layer-1);--rd-card-border:var(--dsw-alias-border-l2);--rd-bg:var(--dsw-alias-bg-layer-1);--rd-bg-sub:var(--dsw-alias-bg-layer-2);--rd-bg-muted:var(--dsw-alias-bg-module-platform);--rd-border:var(--dsw-alias-border-l2);--rd-border-strong:var(--dsw-alias-border-l3);--rd-text:var(--dsw-alias-label-primary);--rd-text-sub:var(--dsw-alias-label-secondary);--rd-text-dim:var(--dsw-alias-label-tertiary);--rd-hover:var(--dsw-alias-interactive-bg-hover);--rd-hover-danger:var(--dsw-alias-interactive-bg-hover-danger);--rd-radius-sm:var(--dsw-radius-sm);--rd-radius-md:var(--dsw-radius-md);--rd-radius-lg:var(--dsw-radius-lg);--rd-shadow:var(--dsw-shadow-lv3);display:flex;flex-direction:column;gap:16px;color:var(--rd-text);font-size:14px;line-height:22px}
.rd-set *{box-sizing:border-box}
/* 侧滑同风格:右侧贴边、无遮罩、背景可交互,不是模态。
   根节点必须自己占满浮层:内部面板是 fixed,fixed 子节点不参与父级尺寸,
   否则 aside 高度塌成 0(Playwright 与读屏都把整块判成不可见) */
.rd-set{position:absolute;inset:0;pointer-events:none}
.rd-set__panel{position:absolute;top:0;right:0;bottom:0;width:420px;max-width:92vw;display:flex;flex-direction:column;background:var(--rd-bg-sub);border-left:.5px solid var(--rd-border);box-shadow:var(--rd-shadow);pointer-events:auto;animation:rd-set-slide .16s ease-out}
@keyframes rd-set-slide{from{transform:translateX(24px);opacity:0}}
.rd-set__head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:16px;border-bottom:.5px solid var(--rd-border)}
.rd-set__title{display:grid;gap:2px;min-width:0}
.rd-set__title h2{margin:0;font-size:18px;line-height:26px;font-weight:600}
.rd-set__title p{margin:0;font-size:13px;line-height:20px;color:var(--rd-text-sub)}
.rd-set__close{flex:none;width:28px;height:28px;display:inline-flex;align-items:center;justify-content:center;border-radius:var(--rd-radius-sm);color:var(--rd-text-sub);font-size:16px;line-height:1}
.rd-set__close:hover{background:var(--rd-hover);color:var(--rd-text)}
.rd-set__body{flex:1 1 auto;min-height:0;overflow:auto;padding:16px;display:grid;gap:16px;align-content:start}
.rd-set__tabs{display:flex;gap:24px;border-bottom:.5px solid var(--rd-border)}
.rd-set__tab{padding:8px 2px;border:0;border-bottom:2px solid transparent;background:none;color:var(--rd-text-sub);font:inherit;font-size:13px;line-height:20px;cursor:pointer}
.rd-set__tab--on{color:var(--rd-text);border-bottom-color:var(--rd-accent);font-weight:600}
.rd-set__card{background:var(--rd-card);border:.5px solid var(--rd-card-border);border-radius:var(--rd-radius-md);padding:10px 16px}
.rd-set__card h3{margin:0 0 8px;font-size:14px;line-height:22px;font-weight:600}
.rd-set__hint{margin:0;font-size:13px;line-height:20px;color:var(--rd-text-sub)}
.rd-set__hint--dim{color:var(--rd-text-dim)}
.rd-set__row{display:flex;align-items:center;justify-content:space-between;gap:16px;min-height:40px;padding:8px 0;border-top:.5px solid var(--rd-border)}
.rd-set__row:first-of-type{border-top:0}
.rd-set__row-text{display:grid;gap:2px;min-width:0}
.rd-set__row-label{font-size:14px;line-height:22px}
.rd-set__row-desc{font-size:12px;line-height:18px;color:var(--rd-text-dim)}
.rd-set__field{display:inline-flex;align-items:center;gap:8px;flex:none}
.rd-set__input{width:72px;height:32px;padding:0 8px;border:1px solid var(--rd-border-strong);border-radius:var(--rd-radius-sm);background:var(--rd-bg);color:var(--rd-text);font:inherit;font-size:14px;text-align:right}
.rd-set__input:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}
.rd-set__unit{font-size:11px;line-height:16px;color:var(--rd-text-dim);white-space:nowrap}
.rd-set__btn{height:32px;padding:0 12px;border:1px solid var(--rd-border-strong);border-radius:var(--rd-radius-sm);background:transparent;color:var(--rd-text);font:inherit;font-size:13px;cursor:pointer;white-space:nowrap}
.rd-set__btn:hover:not(:disabled){background:var(--rd-hover)}
.rd-set__btn--primary{background:var(--rd-accent);border-color:var(--rd-accent);color:var(--dsw-alias-bg-base)}
.rd-set__btn--primary:hover:not(:disabled){background:var(--rd-accent-deep)}
.rd-set__btn--danger{color:var(--rd-danger)}
.rd-set__btn--danger:hover:not(:disabled){background:var(--rd-hover-danger)}
.rd-set__btn:disabled{opacity:.5;cursor:not-allowed}
.rd-set__list{display:grid;gap:2px}
.rd-set__item{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:36px;padding:6px 8px;border-radius:var(--rd-radius-sm)}
.rd-set__item:hover{background:var(--rd-hover)}
.rd-set__item--pick{cursor:pointer}
.rd-set__item-main{display:grid;gap:2px;min-width:0}
.rd-set__item-name{font-size:13px;line-height:20px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.rd-set__path{font-family:var(--ds-font-family-code);font-size:11px;line-height:16px;color:var(--rd-text-sub);word-break:break-all}
.rd-set__badge{flex:none;display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:999px;font-size:11px;line-height:16px;color:var(--rd-text-sub);background:var(--rd-bg-muted)}
.rd-set__badge--ok{color:var(--rd-ok);background:color-mix(in srgb,var(--rd-ok) 12%,transparent)}
.rd-set__badge--warn{color:var(--rd-warn);background:color-mix(in srgb,var(--rd-warn) 12%,transparent)}
.rd-set__badge--danger{color:var(--rd-danger);background:color-mix(in srgb,var(--rd-danger) 12%,transparent)}
/* 多选行内的勾选用开关形态(track 胶囊 + thumb 圆点),原生 checkbox 保留但视觉隐藏 */
.rd-set__switch{display:inline-flex;align-items:center;gap:8px;cursor:pointer}
.rd-set__switch input[type="checkbox"]{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip-path:inset(50%);border:0}
.rd-set__switch__track{position:relative;flex:none;width:34px;height:19px;border-radius:999px;background:var(--rd-bg-muted);transition:background .15s ease}
.rd-set__switch__thumb{position:absolute;top:3px;left:3px;width:13px;height:13px;border-radius:50%;background:var(--dsw-alias-bg-base);transition:transform .15s ease}
.rd-set__switch input[type="checkbox"]:checked + .rd-set__switch__track{background:var(--rd-accent)}
.rd-set__switch input[type="checkbox"]:checked + .rd-set__switch__track > .rd-set__switch__thumb{transform:translateX(15px)}
.rd-set__switch input[type="checkbox"]:focus-visible + .rd-set__switch__track{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}
.rd-set__switch input[type="checkbox"]:disabled + .rd-set__switch__track{opacity:.5}
.rd-set__switch:hover .rd-set__switch__track{box-shadow:0 0 0 3px var(--rd-bg-muted)}
.rd-set__empty{padding:16px 0;text-align:center;font-size:14px;line-height:22px;color:var(--rd-text-sub)}
.rd-set__error{margin:0;font-size:13px;line-height:20px;color:var(--rd-text)}
.rd-set__error::before{content:'';display:inline-block;width:6px;height:6px;margin-right:8px;border-radius:50%;background:var(--rd-danger);vertical-align:middle}
.rd-set__notice{margin:0;font-size:13px;line-height:20px;color:var(--rd-warn)}
.rd-set__entry{display:flex;align-items:center;justify-content:center;gap:6px;width:100%;height:28px;padding:0 8px;border:0;border-top:.5px solid var(--rd-border);background:transparent;color:var(--rd-text-sub);font:inherit;font-size:12px;cursor:pointer}
.rd-set__entry:hover{background:var(--rd-hover);color:var(--rd-text)}
/* 入口挂在浮层底栏里时跟着底栏走:去掉自身顶边框与整行宽度,与另外三个按钮同高 */
.rd-peek__foot .rd-set__entry{flex:none;width:auto;height:24px;padding:0 8px;border-top:0;border-radius:var(--rd-radius-sm);justify-content:center;margin-left:auto}
.rd-peek__foot .rd-set__entry:hover{background:var(--rd-hover)}
.rd-peek__foot .rd-set__entry[aria-expanded="true"]{background:var(--rd-bg-muted);color:var(--rd-text)}
.rd-set__health{display:flex;flex-wrap:wrap;gap:4px 12px;margin:0;padding:8px 16px;border-bottom:.5px solid var(--rd-border);font-size:11px;line-height:16px;color:var(--rd-text-dim)}
.rd-set__health b{font-weight:600;color:var(--rd-text-sub)}
`

  function ensureSettingsStyle(document) {
    const doc = document ?? (typeof window === 'undefined' ? null : window.document)
    if (!doc) return
    const existing = doc.getElementById(SETTINGS_STYLE_ID)
    if (existing !== null) {
      if (existing.textContent !== SETTINGS_CSS) existing.textContent = SETTINGS_CSS
      existing.setAttribute('data-plugin', MODULE_ID)
      return
    }
    const style = doc.createElement('style')
    style.setAttribute('data-plugin', MODULE_ID)
    style.id = SETTINGS_STYLE_ID
    style.textContent = SETTINGS_CSS
    doc.head.appendChild(style)
  }

  // REST 客户端:写方法补 JSON content-type,宿主薄闸门只接受带 JSON 的写请求
  function createSettingsApi({ base = API_PREFIX, fetchImpl } = {}) {
    const call = async (path, init = {}) => {
      const doFetch = fetchImpl ?? (typeof fetch === 'function' ? fetch : null)
      if (doFetch === null) throw new Error('当前环境没有 fetch')
      const headers = { ...(init.headers ?? {}) }
      if (init.body !== undefined) headers['content-type'] = 'application/json'
      const response = await doFetch(`${base}${path}`, { credentials: 'same-origin', ...init, headers })
      const text = await response.text()
      let body = null
      try { body = text === '' ? null : JSON.parse(text) } catch { body = text }
      if (!response.ok) {
        const error = new Error(errorTextOf(body?.error) || `请求失败: ${response.status}`)
        error.status = response.status
        error.code = body?.error?.code ?? `http/${response.status}`
        error.body = body
        throw error
      }
      return body
    }
    return {
      readHealth: () => call('/health'),
      readSettings: () => call('/settings'),
      writeSettings: (patch) => call('/settings', { method: 'POST', body: JSON.stringify(patch) }),
      readRuntimes: () => call('/runtimes'),
      detectRuntimes: () => call('/runtimes/detect?dryRun=1'),
      registerRuntime: (entry) => call('/runtimes', { method: 'POST', body: JSON.stringify(entry) }),
      removeRuntime: (kind, id) => call(`/runtimes/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
      }),
      clearHistory: () => call('/runs/history', { method: 'POST', body: '{}' }),
    }
  }

  // 范围校验与宿主同源:上下限读 /settings 的 limits,前端不另写一套
  function clampField(raw, limit) {
    const value = Number.parseInt(String(raw ?? ''), 10)
    if (!Number.isFinite(value)) return null
    return Math.min(limit.max, Math.max(limit.min, value))
  }

  function groupDetected(detected) {
    const kinds = ['node', 'java', 'python', 'dotnet']
    return kinds.map((kind) => ({
      kind,
      entries: (Array.isArray(detected?.[kind]) ? detected[kind] : []).map((entry) => ({
        kind,
        id: `${kind}${String(entry.version ?? 'unknown').split('.')[0]}`,
        label: `${kind} ${entry.version ?? 'unknown'}`,
        path: entry.path,
        version: entry.version ?? null,
      })),
    })).filter((group) => group.entries.length > 0)
  }

  function filterUnregistered(groups, pool) {
    const known = new Set()
    for (const kind of Object.keys(pool ?? {})) {
      for (const entry of pool[kind] ?? []) known.add(String(entry.path).toLowerCase())
    }
    return groups
      .map((group) => ({ ...group, entries: group.entries.filter((entry) => !known.has(String(entry.path).toLowerCase())) }))
      .filter((group) => group.entries.length > 0)
  }

  function summarizeRuns(runs) {
    const list = Array.isArray(runs) ? runs : []
    const terminal = list.filter((run) => ['stopped', 'failed', 'build_failed'].includes(run?.state))
    return { total: list.length, terminal: terminal.length, live: list.length - terminal.length }
  }

  function SettingsEntryButton({ onOpen, active = false } = {}) {
    return h('button', {
      type: 'button',
      className: 'rd-set__entry',
      'data-action': 'open-settings',
      'aria-haspopup': 'dialog',
      'aria-expanded': active ? 'true' : 'false',
      title: '并发上限、运行库池与数据目录',
      onClick: onOpen,
    }, h('span', { 'aria-hidden': 'true' }, '⚙'), h('span', null, '设置'))
  }

  /**
   * 设置面板:与侧滑窗同风格(右侧贴边、无遮罩遮罩),不是模态。
   * `onClose` 由浮层提供;`api` 与 `runs` 缺省时面板自己拉。
   */
  function SettingsPanel({ api, runs: runsProp, onClose } = {}) {
    const client = React.useMemo(() => api ?? createSettingsApi(), [api])
    const [tab, setTab] = React.useState('concurrency')
    const [loading, setLoading] = React.useState(true)
    const [error, setError] = React.useState('')
    const [notice, setNotice] = React.useState('')
    const [health, setHealth] = React.useState(null)
    const [settings, setSettings] = React.useState(null)
    const [draft, setDraft] = React.useState({ maxConcurrent: '', instanceLimit: '' })
    const [saving, setSaving] = React.useState(false)
    const [pool, setPool] = React.useState(null)
    const [detected, setDetected] = React.useState([])
    const [picked, setPicked] = React.useState({})
    const [busy, setBusy] = React.useState('')

    const load = React.useCallback(async () => {
      setLoading(true)
      setError('')
      try {
        const [healthBody, settingsBody, poolBody] = await Promise.all([
          client.readHealth().catch(() => null),
          client.readSettings(),
          client.readRuntimes().catch(() => null),
        ])
        if (healthBody !== null) setHealth(healthBody)
        setSettings(settingsBody)
        setDraft({
          maxConcurrent: String(settingsBody?.settings?.maxConcurrent ?? ''),
          instanceLimit: String(settingsBody?.settings?.instanceLimit ?? ''),
        })
        if (poolBody !== null) setPool(poolBody?.pool ?? {})
      } catch (cause) {
        setError(cause?.message ?? String(cause))
      } finally {
        setLoading(false)
      }
    }, [client])
    React.useEffect(() => { void load() }, [load])

    const save = async () => {
      if (settings === null) return
      const next = {
        maxConcurrent: clampField(draft.maxConcurrent, settings.limits.maxConcurrent),
        instanceLimit: clampField(draft.instanceLimit, settings.limits.instanceLimit),
      }
      if (next.maxConcurrent === null || next.instanceLimit === null) {
        setError('两个上限都必须是数字')
        return
      }
      setSaving(true)
      setError('')
      setNotice('')
      try {
        const body = await client.writeSettings(next)
        setSettings((prev) => ({ ...prev, ...body, settings: body.settings }))
        setDraft({ maxConcurrent: String(body.settings.maxConcurrent), instanceLimit: String(body.settings.instanceLimit) })
        setNotice(body.applied === true ? '已保存并生效' : (body.appliedError?.message ?? '已保存,重启宿主后生效'))
      } catch (cause) {
        setError(cause?.message ?? String(cause))
      } finally {
        setSaving(false)
      }
    }

    const detect = async () => {
      setBusy('detect')
      setError('')
      try {
        const body = await client.detectRuntimes()
        const groups = filterUnregistered(groupDetected(body?.detected), pool ?? {})
        setDetected(groups)
        const initial = {}
        for (const group of groups) for (const entry of group.entries) initial[`${entry.kind}/${entry.path}`] = true
        setPicked(initial)
        if (groups.length === 0) setNotice('本机没有探测到新的运行时')
      } catch (cause) {
        setError(cause?.message ?? String(cause))
      } finally {
        setBusy('')
      }
    }

    const registerPicked = async () => {
      setBusy('register')
      setError('')
      try {
        const chosen = detected.flatMap((group) => group.entries.filter((entry) => picked[`${entry.kind}/${entry.path}`] === true))
        for (const entry of chosen) {
          await client.registerRuntime({ kind: entry.kind, id: entry.id, path: entry.path, version: entry.version })
        }
        setDetected([])
        setPicked({})
        const body = await client.readRuntimes()
        setPool(body?.pool ?? {})
        setNotice(`已登记 ${chosen.length} 条`)
      } catch (cause) {
        setError(cause?.message ?? String(cause))
      } finally {
        setBusy('')
      }
    }

    const remove = async (kind, id) => {
      setBusy(`remove:${kind}/${id}`)
      setError('')
      try {
        const body = await client.removeRuntime(kind, id)
        setPool(body?.pool ?? {})
      } catch (cause) {
        setError(cause?.message ?? String(cause))
      } finally {
        setBusy('')
      }
    }

    const clearHistory = async () => {
      setBusy('history')
      setError('')
      try {
        const body = await client.clearHistory()
        setNotice(`已清空 ${body?.cleared?.length ?? 0} 条历史记录`)
      } catch (cause) {
        setError(cause?.message ?? String(cause))
      } finally {
        setBusy('')
      }
    }

    const tabBar = h('div', { className: 'rd-set__tabs', role: 'tablist', 'aria-label': '设置分区' },
      ...SETTINGS_TABS.map((item) => h('button', {
        key: item.key,
        type: 'button',
        role: 'tab',
        'data-tab': item.key,
        'aria-selected': tab === item.key ? 'true' : 'false',
        className: `rd-set__tab${tab === item.key ? ' rd-set__tab--on' : ''}`,
        onClick: () => setTab(item.key),
      }, item.label)))

    const fieldOf = (label, description, key, limit) => h('div', { className: 'rd-set__row' },
      h('div', { className: 'rd-set__row-text' },
        h('span', { className: 'rd-set__row-label' }, label),
        h('span', { className: 'rd-set__row-desc' }, description)),
      h('div', { className: 'rd-set__field' },
        h('input', {
          className: 'rd-set__input',
          type: 'number',
          min: limit.min,
          max: limit.max,
          value: draft[key],
          'data-field': key,
          'aria-label': label,
          onChange: (event) => {
            const value = event.target.value
            setDraft((prev) => ({ ...prev, [key]: value }))
          },
        }),
        h('span', { className: 'rd-set__unit' }, '个')))

    const concurrencyPane = settings === null ? null : h(React.Fragment, null,
      h('div', { className: 'rd-set__card' },
        h('h3', null, '并发上限'),
        fieldOf('全局实例上限', `同时运行的服务数上限, ${settings.limits.maxConcurrent.min}-${settings.limits.maxConcurrent.max}`, 'maxConcurrent', settings.limits.maxConcurrent),
        fieldOf('单配置实例上限', `同一配置最多几份实例, ${settings.limits.instanceLimit.min}-${settings.limits.instanceLimit.max};配置自身可覆盖`, 'instanceLimit', settings.limits.instanceLimit)),
      h('div', { className: 'rd-set__row' },
        h('div', { className: 'rd-set__row-text' },
          h('span', { className: 'rd-set__row-label', 'data-applied': settings.applied === true ? '1' : '0' }, settings.applied === true ? '当前生效值' : '尚未生效'),
          h('span', { className: 'rd-set__row-desc' }, `运行中: ${settings.active.maxConcurrent} / 已保存: ${settings.settings.maxConcurrent}`)),
        h('button', {
          type: 'button',
          className: 'rd-set__btn rd-set__btn--primary',
          'data-action': 'settings-save',
          disabled: saving,
          onClick: () => { void save() },
        }, saving ? '保存中…' : '保存')))

    const runtimeRows = (kind) => {
      const entries = Array.isArray(pool?.[kind]) ? pool[kind] : []
      if (entries.length === 0) return h('p', { className: 'rd-set__hint rd-set__hint--dim' }, '未登记')
      return h('div', { className: 'rd-set__list' }, ...entries.map((entry) => h('div', { key: `${kind}/${entry.id}`, className: 'rd-set__item', 'data-runtime': `${kind}/${entry.id}` },
        h('div', { className: 'rd-set__item-main' },
          h('span', { className: 'rd-set__item-name' }, `${entry.label ?? entry.id}${entry.version === null || entry.version === undefined ? '' : ` · ${entry.version}`}`),
          h('span', { className: 'rd-set__path' }, entry.path)),
        h('button', {
          type: 'button',
          className: 'rd-set__btn rd-set__btn--danger',
          disabled: busy !== '',
          title: '从运行库池注销',
          'aria-label': `注销 ${entry.id}`,
          onClick: () => void remove(kind, entry.id),
        }, '注销'))))
    }

    // 探测结果多选:默认全选,勾选后逐条登记
    const detectBlock = detected.length === 0 ? null : h('div', { className: 'rd-set__card', 'data-block': 'detected' },
      h('h3', null, '探测到的运行库'),
      h('p', { className: 'rd-set__hint' }, '勾选后登记进运行库池,同一路径已登记的不再列出'),
      h('div', { className: 'rd-set__list' }, ...detected.flatMap((group) => group.entries.map((entry) => {
        const key = `${entry.kind}/${entry.path}`
        return h('label', { key, className: 'rd-set__item', 'data-detected': key },
          h('div', { className: 'rd-set__item-main' },
            h('span', { className: 'rd-set__item-name' }, `${entry.kind} ${entry.version ?? ''}`),
            h('span', { className: 'rd-set__path' }, entry.path)),
          h('span', { className: 'rd-set__switch' },
            h('input', {
              type: 'checkbox',
              checked: picked[key] === true,
              'aria-label': `登记 ${entry.path}`,
              onChange: (event) => {
                const checked = event.target.checked
                setPicked((prev) => ({ ...prev, [key]: checked }))
              },
            }),
            h('span', { className: 'rd-set__switch__track', 'aria-hidden': 'true' },
              h('span', { className: 'rd-set__switch__thumb' }))))
      }))),
      h('div', { className: 'rd-set__row' }, h('span', null, ''),
        h('button', { type: 'button', className: 'rd-set__btn rd-set__btn--primary', 'data-action': 'settings-register', disabled: busy !== '', onClick: () => void registerPicked() }, '登记所选')))

    const runtimesPane = h(React.Fragment, null,
      h('div', { className: 'rd-set__card' },
        h('h3', null, '运行库池'),
        h('p', { className: 'rd-set__hint' }, '按 id 解析,解析不到就拒绝启动,不会回落 PATH'),
        ...['node', 'java', 'python', 'dotnet'].map((kind) => h('div', { key: kind, className: 'rd-set__row' },
          h('div', { className: 'rd-set__row-text' },
            h('span', { className: 'rd-set__row-label' }, kind),
            runtimeRows(kind)),
          h('span', { className: 'rd-set__badge' }, String((pool?.[kind] ?? []).length))))),
      h('div', { className: 'rd-set__card' },
        h('h3', null, '探测本机'),
        h('p', { className: 'rd-set__hint' }, '只读探测,不落盘;勾选后再登记'),
        h('div', { className: 'rd-set__row' }, h('span', null, ''),
          h('button', { type: 'button', className: 'rd-set__btn', 'data-action': 'settings-detect', disabled: busy !== '', onClick: () => void detect() }, busy === 'detect' ? '探测中…' : '探测本机'))),
      detectBlock)

    const runs = summarizeRuns(runsProp)
    const dataPane = settings === null ? null : h(React.Fragment, null,
      h('div', { className: 'rd-set__card' },
        h('h3', null, '数据目录'),
        h('p', { className: 'rd-set__path' }, String(settings.file).replace(/[\\/][^\\/]*$/u, '')),
        h('p', { className: 'rd-set__hint' }, '缺省在宿主 home 下,可用环境变量 DSH_RUN_DASHBOARD_DATA_DIR 覆盖;设置文件与运行日志都落在这里')),
      h('div', { className: 'rd-set__card' },
        h('h3', null, '运行历史'),
        h('div', { className: 'rd-set__row' },
          h('div', { className: 'rd-set__row-text' },
            h('span', { className: 'rd-set__row-label' }, `${runs.total} 条记录`),
            h('span', { className: 'rd-set__row-desc' }, `已结束 ${runs.terminal} · 在跑或排队 ${runs.live};清空只摘已结束的,落盘日志保留`)),
          h('button', { type: 'button', className: 'rd-set__btn rd-set__btn--danger', disabled: busy !== '', onClick: () => void clearHistory() }, busy === 'history' ? '清空中…' : '清空历史'))))

    const paneOf = { concurrency: concurrencyPane, runtimes: runtimesPane, data: dataPane }[tab]
    const healthText = health === null ? null : [
      health.version === undefined ? null : ['版本', health.version],
      health.workspace === undefined ? null : ['工作区', health.workspace],
      health.dataDir === undefined ? null : ['数据', health.dataDir],
    ].filter(Boolean)

    return h('aside', { className: 'rd-set', role: 'dialog', 'aria-modal': 'false', 'aria-label': '运行看板设置', 'data-slot': 'run-dashboard-settings' },
      h('div', { className: 'rd-set__panel' },
        h('div', { className: 'rd-set__head' },
          h('div', { className: 'rd-set__title' },
            h('h2', null, '设置'),
            h('p', null, '并发上限、运行库池与数据目录;改动即刻保存')),
          h('button', {
            type: 'button',
            className: 'rd-set__close',
            'data-action': 'close-settings',
            'aria-label': '关闭设置',
            onClick: () => { if (typeof onClose === 'function') onClose() },
          }, '✕')),
        healthText === null ? null : h('p', { className: 'rd-set__health', 'data-health': '1' },
          ...healthText.flatMap(([label, value]) => [h('span', { key: label }, h('b', null, label + ' '), String(value))])),
        h('div', { className: 'rd-set__body' },
          tabBar,
          loading ? h('p', { className: 'rd-set__hint' }, '加载中…') : null,
          error === '' ? null : h('p', { className: 'rd-set__error', role: 'alert', 'data-settings-error': '1' }, error),
          notice === '' ? null : h('p', { className: 'rd-set__notice', role: 'status', 'data-settings-notice': '1' }, notice),
          loading ? null : paneOf)))
  }

  return {
    SETTINGS_STYLE_ID,
    SETTINGS_TABS,
    SETTINGS_CSS,
    ensureSettingsStyle,
    createSettingsApi,
    clampField,
    groupDetected,
    filterUnregistered,
    summarizeRuns,
    SettingsEntryButton,
    SettingsPanel,
  }
}
/* SETTINGS-BUILD-END */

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

    // 设置页模块:与 src/client-settings.js 同源的 SETTINGS-BUILD 段在此实例化,
    // React 与 h 由 factory 注入,段内不读外层词法作用域
    const settingsModule = settingsBuild(React, h)
    const { SettingsEntryButton, SettingsPanel } = settingsModule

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

    // ---- 纯逻辑:配置管理与扫描结果(IDEA Run Configuration 的同构面) ----

    // 工程类型 → 中文名。扫描建议、配置树分组、编辑表单共用这一张表
    function kindLabelOf(kind) {
      return KIND_LABEL[kind] ?? (typeof kind === 'string' && kind !== '' ? kind : '其他')
    }

    // 树分组的排序键:六类工程按固定顺序,自定义类型按名字排在后面,未分类垫底
    function kindOrderOf(kind) {
      const at = KIND_ORDER.indexOf(kind)
      if (at >= 0) return at
      return typeof kind === 'string' && kind !== '' ? KIND_ORDER.length + 1 : KIND_ORDER.length
    }

    // 命令摘要:结构化命令拼成一行;整行 shellCommand 原样。超长按字符截断并加省略号
    function commandSummaryOf(run, limit = COMMAND_SUMMARY_LIMIT) {
      if (run === null || typeof run !== 'object') return ''
      const raw = typeof run.shellCommand === 'string' && run.shellCommand !== ''
        ? run.shellCommand
        : [run.command ?? '', ...(Array.isArray(run.args) ? run.args : [])].join(' ').trim()
      if (raw.length <= limit) return raw
      return raw.slice(0, limit - 1) + '…'
    }

    // 扫描结果按类型分组:顺序固定(node/java/python/go/cargo/dotnet 在前),
    // 组内保留扫描器给出的顺序。空组不出现在结果里
    function groupSuggestions(suggestions) {
      const groups = new Map()
      for (const item of Array.isArray(suggestions) ? suggestions : []) {
        const kind = typeof item?.kind === 'string' && item.kind !== '' ? item.kind : ''
        const list = groups.get(kind) ?? []
        list.push(item)
        groups.set(kind, list)
      }
      return [...groups.entries()]
        .map(([kind, items]) => ({ kind, label: kindLabelOf(kind), items }))
        // 同一位次的类型按类型名排:六类工程的位次互不相同,所以固定顺序不被打破
        .sort((left, right) => kindOrderOf(left.kind) - kindOrderOf(right.kind) || left.kind.localeCompare(right.kind))
    }

    // 勾选登记表的键:同一条建议在面板里唯一可认的身份是 id(id 冲突的重复建议由扫描器去重)
    const scanKeyOf = (suggestion) => String(suggestion?.id ?? '')

    // 面板打开时的初始勾选:一律不勾(默认全不勾是硬要求),已存在的同名项也不勾
    const initialScanSelection = () => new Set()

    // 一条建议能不能勾:已存在(同名配置已落盘)的不可勾,面板里显示"已存在"
    const isSelectable = (suggestion) => suggestion?.exists !== true && suggestion?.id !== undefined && suggestion?.id !== null

    // 勾选 → 可提交的建议列表。保持扫描器给出的顺序,过滤掉不可勾项
    function selectedSuggestions(suggestions, selection) {
      const chosen = selection instanceof Set ? selection : new Set(selection ?? [])
      return (Array.isArray(suggestions) ? suggestions : []).filter((item) => chosen.has(scanKeyOf(item)) && isSelectable(item))
    }

    // 勾选切换:不可勾项点了也不改(避免"界面上没反应"的沉默),返回新的集合
    function toggleScanSelection(selection, suggestion) {
      const next = new Set(selection instanceof Set ? selection : [])
      const key = scanKeyOf(suggestion)
      if (!isSelectable(suggestion) || key === '') return next
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    }

    // 扫描面板的状态行:统计勾选数与被扫描挡住的部分。截断是限定条件,必须说出来
    function scanSummaryText({ suggestions, selection, truncated, workspace }) {
      const list = Array.isArray(suggestions) ? suggestions : []
      const chosen = selection instanceof Set ? selection.size : 0
      const parts = [`扫描到 ${list.length} 条建议`, `已选 ${chosen}`]
      if (list.some((item) => item?.exists === true)) parts.push(`已存在 ${list.filter((item) => item.exists === true).length}`)
      const text = parts.join(' · ')
      return truncated ? `${text} · 结果被截断, 建议缩小扫描范围` : text
    }

    // 配置树:按"所属分组"折叠,组内按分组排序键与名字排序。
    // 分组优先用配置显式声明的 group,没声明时退回 type(node/java/... 之外的 type 按名字),
    // 都没有的进"未分组"。open 是折叠状态的同步投影(用于筛选时的默认展开)
    function groupConfigurations(configurations) {
      const groups = new Map()
      for (const entry of Array.isArray(configurations) ? configurations : []) {
        const group = typeof entry?.group === 'string' && entry.group !== ''
          ? entry.group
          : typeof entry?.type === 'string' && entry.type !== ''
            ? entry.type
            : ''
        const list = groups.get(group) ?? []
        list.push(entry)
        groups.set(group, list)
      }
      return [...groups.entries()]
        .map(([group, items]) => ({
          group: group === '' ? '' : group,
          label: group === '' ? '未分组' : kindLabelOf(group),
          order: group === '' ? KIND_ORDER.length + 2 : kindOrderOf(group),
          items: items.slice().sort((left, right) => String(left.name ?? left.id).localeCompare(String(right.name ?? right.id))),
        }))
        .sort((left, right) => left.order - right.order || left.label.localeCompare(right.label))
    }

    // 搜索过滤:名称、id、命令摘要三处任一命中即保留(大小写不敏感)。
    // 过滤后组内为空的整组消失,不留空壳
    function filterConfigTree(tree, query) {
      const needle = String(query ?? '').trim().toLowerCase()
      const groups = Array.isArray(tree) ? tree : []
      if (needle === '') return groups
      const hit = (entry) => [entry?.name, entry?.id, commandSummaryOf(entry?.run, COMMAND_SUMMARY_LIMIT * 2)]
        .some((field) => String(field ?? '').toLowerCase().includes(needle))
      return groups
        .map((group) => ({ ...group, items: group.items.filter(hit) }))
        .filter((group) => group.items.length > 0)
    }

    // 折叠状态:默认按分组名记住"是否展开",未记录的一律展开(新配置不该躲在折叠里)
    const isGroupOpen = (open, group) => open?.[group] !== false

    // 在折叠状态上翻转一组,返回新对象(不修改入参)。未记录视为展开,翻转即关闭
    function toggleGroupOpen(open, group) {
      const next = { ...(open ?? {}) }
      next[group] = isGroupOpen(open, group) ? false : true
      return next
    }

    // ---- 纯逻辑:点击归属 ----
    // 某个屏幕点"真的是"被点到了哪个元素。被忽略的那一个元素要先从命中测试里摘掉:
    // 它不是候选(例如窗压住球时那颗看不见的球),它在该点的覆盖只能说明"上面压着层"。
    // 局部摘除靠 visibility:hidden,元素自己的可见性读到内联值后必须还原,免得改坏渲染
    function elementAtPoint(x, y, ignore = null) {
      const doc = typeof document === 'undefined' ? null : document
      if (doc === null || typeof doc.elementFromPoint !== 'function') return null
      if (Number.isFinite(x) !== true || Number.isFinite(y) !== true) return null
      const skipped = ignore !== null && ignore !== undefined && typeof ignore.style === 'object' ? ignore : null
      const inlineVisibility = skipped === null ? '' : skipped.style.visibility
      try {
        if (skipped !== null) skipped.style.visibility = 'hidden'
        return document.elementFromPoint(x, y)
      } finally {
        if (skipped !== null) skipped.style.visibility = inlineVisibility
      }
    }

    // 真实点击落在某个元素上:命中测试的结果必须是它本身或它的后代
    const isTrueClickOn = (hit, element) => hit !== null && hit !== undefined && element !== null && element !== undefined
      && (hit === element || Boolean(hit.closest) && hit.closest('.rd-ball') === element)
    // 命令形态:整行优先(两种形态互斥),否则读结构化 command + args
    function runFormOf(run) {
      if (typeof run?.shellCommand === 'string' && run.shellCommand !== '') return { mode: 'shell', shellCommand: run.shellCommand, command: '', args: [] }
      return {
        mode: 'command',
        shellCommand: '',
        command: typeof run?.command === 'string' ? run.command : '',
        args: Array.isArray(run?.args) ? run.args.map((arg) => String(arg)) : [],
      }
    }

    // 空白表单(IDEA 新建配置的初值):名称空、整行命令形态、cwd 走 ${workspace} 投影、常驻服务
    function blankConfigurationDraft() {
      return {
        id: '',
        name: '',
        type: '',
        group: '',
        mode: 'shell',
        command: '',
        args: [],
        shellCommand: '',
        cwd: '${workspace}',
        env: [],
        runtime: '',
        readyPattern: '',
        isService: true,
        instanceLimit: '1',
        buildEnabled: false,
        build: { mode: 'command', command: '', args: [], shellCommand: '', cwd: '', timeoutMs: '', outputs: [] },
        beforeRun: [],
      }
    }

    // 配置 → 表单草稿。env 从对象转成有序键值对数组(编辑时顺序稳定),build 缺省关开关
    function draftOfConfiguration(entry) {
      const base = blankConfigurationDraft()
      if (entry === null || typeof entry !== 'object') return base
      const form = runFormOf(entry.run)
      const build = entry.build ?? null
      const buildForm = build === null ? runFormOf(null) : runFormOf(build)
      return {
        ...base,
        id: String(entry.id ?? ''),
        name: String(entry.name ?? ''),
        type: String(entry.type ?? ''),
        group: String(entry.group ?? ''),
        mode: form.mode,
        command: form.command,
        args: form.args,
        shellCommand: form.shellCommand,
        cwd: typeof entry.cwd === 'string' && entry.cwd !== '' ? entry.cwd : '${workspace}',
        env: Object.entries(entry.env ?? {}).map(([key, value]) => ({ key, value: String(value) })),
        runtime: typeof entry.runtime === 'string' ? entry.runtime : '',
        readyPattern: typeof entry.readyPattern === 'string' ? entry.readyPattern : '',
        isService: entry.isService !== false,
        instanceLimit: String(entry.instanceLimit ?? 1),
        buildEnabled: build !== null,
        build: {
          mode: buildForm.mode,
          command: buildForm.command,
          args: buildForm.args,
          shellCommand: buildForm.shellCommand,
          cwd: typeof build?.cwd === 'string' ? build.cwd : '',
          timeoutMs: build?.timeoutMs === undefined || build.timeoutMs === null ? '' : String(build.timeoutMs),
          outputs: Array.isArray(build?.outputs) ? build.outputs.map((item) => String(item)) : [],
        },
        beforeRun: (Array.isArray(entry.beforeRun) ? entry.beforeRun : []).map((task) => ({
          name: String(task?.name ?? ''),
          mode: typeof task?.shellCommand === 'string' && task.shellCommand !== '' ? 'shell' : 'command',
          command: String(task?.command ?? ''),
          args: Array.isArray(task?.args) ? task.args.map((arg) => String(arg)) : [],
          shellCommand: String(task?.shellCommand ?? ''),
          cwd: String(task?.cwd ?? ''),
          timeoutMs: task?.timeoutMs === undefined || task.timeoutMs === null ? '' : String(task.timeoutMs),
          continueOnError: task?.continueOnError === true,
        })),
      }
    }

    // 表单草稿 → 提交给 REST 的配置对象。空字段一律不写(让服务端默认值生效):
    //   - 两种命令形态互斥,按 mode 只写一种;
    //   - env 空键丢弃(用户点"+ 环境变量"留空是常态),键重复时后写的赢;
    //   - instanceLimit 必须能解析成正整数,否则不写;
    //   - build 开关关闭时不写 build;beforeRun 为空数组时不写
    function configurationFromDraft(draft) {
      const entry = { id: String(draft?.id ?? '').trim() }
      const name = String(draft?.name ?? '').trim()
      if (name !== '') entry.name = name
      const type = String(draft?.type ?? '').trim()
      if (type !== '') entry.type = type
      const group = String(draft?.group ?? '').trim()
      if (group !== '') entry.group = group
      const form = draft?.mode === 'shell'
        ? { shellCommand: String(draft?.shellCommand ?? '') }
        : { command: String(draft?.command ?? ''), args: arrayOfLines(draft?.args, { trim: false }) }
      if (form.shellCommand !== undefined) entry.run = { shellCommand: form.shellCommand }
      else entry.run = { command: form.command, args: form.args }
      const cwd = String(draft?.cwd ?? '').trim()
      if (cwd !== '') entry.cwd = cwd
      const env = {}
      for (const pair of Array.isArray(draft?.env) ? draft.env : []) {
        const key = String(pair?.key ?? '').trim()
        if (key === '') continue
        env[key] = String(pair?.value ?? '')
      }
      if (Object.keys(env).length > 0) entry.env = env
      const runtime = String(draft?.runtime ?? '').trim()
      if (runtime !== '') entry.runtime = runtime
      const readyPattern = String(draft?.readyPattern ?? '').trim()
      if (readyPattern !== '') entry.readyPattern = readyPattern
      entry.isService = draft?.isService !== false
      const limit = Number.parseInt(String(draft?.instanceLimit ?? ''), 10)
      if (Number.isInteger(limit) && limit > 0) entry.instanceLimit = limit
      if (draft?.buildEnabled === true) {
        const buildDraft = draft.build ?? {}
        const build = buildDraft.mode === 'shell'
          ? { shellCommand: String(buildDraft.shellCommand ?? '') }
          : { command: String(buildDraft.command ?? ''), args: arrayOfLines(buildDraft.args, { trim: false }) }
        const buildCwd = String(buildDraft.cwd ?? '').trim()
        if (buildCwd !== '') build.cwd = buildCwd
        const timeout = Number.parseInt(String(buildDraft.timeoutMs ?? ''), 10)
        if (Number.isInteger(timeout) && timeout > 0) build.timeoutMs = timeout
        const outputs = arrayOfLines(buildDraft.outputs)
        if (outputs.length > 0) build.outputs = outputs
        entry.build = build
      }
      const beforeRun = (Array.isArray(draft?.beforeRun) ? draft.beforeRun : []).map((task) => {
        const one = task?.mode === 'shell'
          ? { shellCommand: String(task?.shellCommand ?? '') }
          : { command: String(task?.command ?? ''), args: arrayOfLines(task?.args, { trim: false }) }
        const taskName = String(task?.name ?? '').trim()
        if (taskName !== '') one.name = taskName
        const taskCwd = String(task?.cwd ?? '').trim()
        if (taskCwd !== '') one.cwd = taskCwd
        const timeout = Number.parseInt(String(task?.timeoutMs ?? ''), 10)
        if (Number.isInteger(timeout) && timeout > 0) one.timeoutMs = timeout
        one.continueOnError = task?.continueOnError === true
        return one
      })
      if (beforeRun.length > 0) entry.beforeRun = beforeRun
      return entry
    }

    // 多行文本 → 数组:每行一项,默认去空白与空行;args 保留空白(参数里的空格有意义,但首尾不算)
    function arrayOfLines(value, { trim = true } = {}) {
      const source = Array.isArray(value) ? value : String(value ?? '').split('\n')
      return source
        .map((item) => (trim ? String(item).trim() : String(item)))
        .filter((item) => (trim ? item !== '' : item.trim() !== ''))
    }

    // 表单校验:返回第一条错误文案,空串表示可提交。规则与服务端一致,但更早、更具体地说出来。
    // 服务端仍是唯一权威(saveConfigs 内部再校验一次),这里只为了避免"点保存才报错"的往返
    function draftErrorOf(draft) {
      const id = String(draft?.id ?? '').trim()
      if (id === '') return '请填写 id'
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(id)) return 'id 只允许字母数字开头, 可含 . _ : -'
      if (draft?.mode === 'shell') {
        if (String(draft?.shellCommand ?? '').trim() === '') return '请填写命令(整行)'
      } else if (String(draft?.command ?? '').trim() === '') {
        return '请填写命令'
      }
      if (draft?.buildEnabled === true) {
        const build = draft.build ?? {}
        if (build.mode === 'shell' ? String(build.shellCommand ?? '').trim() === '' : String(build.command ?? '').trim() === '') {
          return '已开启编译段, 请填写编译命令'
        }
      }
      const env = Array.isArray(draft?.env) ? draft.env : []
      for (const pair of env) {
        const key = String(pair?.key ?? '').trim()
        const value = String(pair?.value ?? '')
        if (key === '' && value === '') continue
        if (key === '') return '环境变量缺少名称'
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) return `环境变量名不合法: ${key}`
      }
      const limit = String(draft?.instanceLimit ?? '').trim()
      if (limit !== '' && !(/^\d+$/u.test(limit) && Number(limit) > 0)) return '实例上限必须是正整数'
      const ready = String(draft?.readyPattern ?? '').trim()
      if (ready !== '') {
        try {
          new RegExp(ready)
        } catch {
          return '就绪正则不是合法表达式'
        }
      }
      for (const [index, task] of (Array.isArray(draft?.beforeRun) ? draft.beforeRun : []).entries()) {
        const filled = task?.mode === 'shell' ? String(task?.shellCommand ?? '').trim() !== '' : String(task?.command ?? '').trim() !== ''
        if (!filled) return `第 ${index + 1} 条启动前任务缺少命令`
      }
      return ''
    }

    // 复制一条配置:换一个不与现有 id 冲突的新 id 与显示名,其余字段逐字保留
    function duplicateDraftOf(configurations, entry) {
      const known = new Set((Array.isArray(configurations) ? configurations : []).map((item) => item?.id))
      const stem = String(entry?.id ?? 'config').replace(/-copy\d*$/u, '')
      let id = `${stem}-copy`
      for (let n = 2; known.has(id); n += 1) id = `${stem}-copy${n}`
      const draft = draftOfConfiguration(entry)
      return { ...draft, id, name: `${entry?.name ?? entry?.id ?? id} (副本${id === `${stem}-copy` ? '' : ` ${id.slice(stem.length + 5)}`})` }
    }

    // 保存后的提示文案:新建、改名、编辑三种结果的措辞分开,用户从提示就能确认动作生效
    function savedTextOf(draft, previousId) {
      const verb = previousId === null || previousId === undefined ? '已新建配置' : previousId === draft?.id ? '已保存配置' : '已改名并保存'
      return `${verb}: ${draft?.name || draft?.id}`
    }

    /* LOGIC-END */

    // ---- 数据面:实例列表与日志 ----

    const api = (path, init) => fetch(path, { credentials: 'same-origin', headers: { accept: 'application/json' }, ...init })
      .then(async (response) => {
        if (!response.ok) throw new Error('HTTP ' + response.status)
        return response.json()
      })

    // 写接口:同源 + JSON 是两个硬前提(route-gate 会拒绝非 JSON 的写请求)。
    // 失败时把服务端给出的结构化错误码与文案原样带出来——UI 上的错误必须能指回配置的哪一格
    async function apiSend(method, path, body) {
      const response = await fetch(path, {
        method,
        credentials: 'same-origin',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      })
      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }
      if (!response.ok || payload?.ok !== true) {
        const error = payload?.error ?? { code: 'http/' + response.status, message: 'HTTP ' + response.status }
        return { ok: false, error: typeof error === 'string' ? { code: 'http/' + response.status, message: error } : error }
      }
      return { ok: true, body: payload }
    }

    // 读接口:配置树与运行库池都是只读快照
    const apiGet = async (path) => {
      const response = await fetch(path, { credentials: 'same-origin', headers: { accept: 'application/json' } })
      const payload = await response.json().catch(() => null)
      if (!response.ok || payload?.ok !== true) {
        const error = payload?.error ?? { code: 'http/' + response.status, message: 'HTTP ' + response.status }
        return { ok: false, error }
      }
      return { ok: true, body: payload }
    }

    // 错误 → 一行可读文案:优先服务端 message,其次 code,最后兜底
    const errorTextOf = (error) => String(error?.message ?? error?.code ?? error ?? '未知错误')

    // 运行库池的扁平列表:[{ key: 'node/nodejs', kind, id, label }]。
    // 池的形状按类型分桶({ node: [...], java: [...] }),这里展开并给每条一个可选的稳定键
    function runtimeOptionsOf(pool) {
      if (pool === null || typeof pool !== 'object') return []
      const options = []
      for (const [kind, entries] of Object.entries(pool)) {
        if (!Array.isArray(entries)) continue
        for (const entry of entries) {
          if (typeof entry === 'string') {
            options.push({ key: entry, kind, id: entry, label: entry })
            continue
          }
          const id = String(entry?.id ?? entry?.name ?? '')
          if (id === '') continue
          const label = String(entry?.label ?? entry?.displayName ?? entry?.version ?? id)
          options.push({ key: id, kind, id, label: `${label} (${kind})` })
        }
      }
      return options
    }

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

    // 扫描:调扫描接口拿建议并交给面板。面板负责勾选与落盘,这里只做"扫描不可用"的降级说明
    async function scanProjects() {
      const result = await apiSend('POST', SCAN_PATH, {})
      if (!result.ok) return { ok: false, error: errorTextOf(result.error) }
      const body = result.body
      return {
        ok: true,
        suggestions: Array.isArray(body.suggestions) ? body.suggestions : [],
        summary: body.summary ?? {},
        truncated: body.truncated === true,
        existing: Array.isArray(body.existing) ? body.existing : [],
        markers: Array.isArray(body.markers) ? body.markers : [],
        workspace: body.workspace ?? '',
        limits: body.limits ?? {},
      }
    }

    // 通知:有统一 toast 就走它,否则打到控制台(悬浮层内的提示条由调用方自己管)
    function notify(message) {
      if (typeof tools?.toast?.show === 'function') tools.toast.show(message)
      else console.info(LOG_TAG + message)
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
    function QuickPeek({ runs, concurrency, now, style, onOpen, onCreate, onScan, onToggle, onConfigs, onSettings, settingsOpen, onCloseSettings }) {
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
        h('button', { type: 'button', className: 'rd-btn', onClick: onScan }, '⟳ 扫描'),
        h('button', { type: 'button', className: 'rd-btn', onClick: onConfigs ?? (() => {}) }, '☰ 配置'),
        // 设置入口与上面三个并列;浮层是纵向布局,入口自带整行底栏样式
        h(SettingsEntryButton, { onOpen: onSettings ?? (() => {}), active: settingsOpen === true })))
    }

    // ---- 配置面板:配置树(分组折叠 + 搜索 + 增删改复制)/ 扫描勾选 / 编辑表单 / 删除确认 ----

    // 开关控件:与工具条同一结构(label.switch > input + track > thumb),`data-field` 供自动化定位
    function Switch({ checked, onChange, label, disabled, field }) {
      return h('label', { className: 'rd-switch rd-switch--inline' },
        h('input', {
          type: 'checkbox',
          checked: checked === true,
          disabled: disabled === true,
          'data-field': field,
          'aria-label': label,
          onChange: (event) => onChange(event.target.checked),
        }),
        h('span', { className: 'rd-switch__track' }, h('span', { className: 'rd-switch__thumb' })),
        h('span', null, label))
    }

    // 单行输入:label 作为可见标签,data-field 供自动化定位(值只从这里写进表单状态)
    function FieldInput({ label, value, onChange, placeholder, field, hint, mono, type }) {
      return h('label', { className: 'rd-field' },
        h('span', { className: 'rd-field__label' }, label),
        h('input', {
          className: 'rd-input' + (mono ? ' rd-input--mono' : ''),
          type: type ?? 'text',
          value: value ?? '',
          placeholder: placeholder ?? '',
          'data-field': field,
          'aria-label': label,
          onChange: (event) => onChange(event.target.value),
        }),
        hint === undefined ? null : h('span', { className: 'rd-field__hint' }, hint))
    }

    // 配置树:按分组折叠渲染。每组头部显示 "分组名 + 条数",组内每条是"名称 + 命令摘要"与操作按钮
    function ConfigTree({ tree, open, query, onQuery, onToggleGroup, onStart, onEdit, onDuplicate, onDelete, onNew, onScan, busy }) {
      return h('div', { className: 'rd-tree', 'data-section': 'configs' },
        h('label', { className: 'rd-panel__search' },
          h('span', { 'aria-hidden': true }, '⌕'),
          h('input', {
            type: 'search',
            value: query ?? '',
            placeholder: '搜索配置名 / id / 命令',
            'data-field': 'config-search',
            'aria-label': '搜索配置',
            onChange: (event) => onQuery(event.target.value),
          })),
        tree.length === 0
          ? h('div', { className: 'rd-panel__empty' }, (query ?? '') === '' ? '还没有运行配置, 点「扫描」自动生成或手动新建' : '没有匹配的配置')
          : tree.map((group) => {
            const opened = isGroupOpen(open, group.group)
            return h('div', { key: group.group || '~', className: 'rd-tree__group', 'data-group': group.group || '' },
              h('button', {
                type: 'button',
                className: 'rd-tree__head',
                'aria-expanded': opened ? 'true' : 'false',
                'data-group-toggle': group.group || '',
                onClick: () => onToggleGroup(group.group),
              },
              h('span', { className: 'rd-tree__chev', 'aria-hidden': true }, opened ? '▾' : '▸'),
              h('span', { className: 'rd-tree__label' }, group.label),
              h('span', { className: 'rd-tree__count' }, String(group.items.length))),
              opened ? group.items.map((entry) => h('div', { key: entry.id, className: 'rd-tree__item', 'data-config': entry.id },
                h('button', {
                  type: 'button',
                  className: 'rd-tree__main',
                  title: `启动 ${entry.name ?? entry.id}`,
                  'data-action': 'start-config',
                  onClick: () => onStart(entry),
                },
                h('span', { className: 'rd-tree__name' }, entry.name ?? entry.id),
                h('span', { className: 'rd-tree__cmd' }, commandSummaryOf(entry.run) || '(未声明命令)')),
                h('span', { className: 'rd-tree__acts' },
                  barButton({ className: 'rd-btn--icon', label: '编辑', 'data-action': 'edit-config', onClick: () => onEdit(entry) }, '✎'),
                  barButton({ className: 'rd-btn--icon', label: '复制', 'data-action': 'duplicate-config', onClick: () => onDuplicate(entry) }, '⧉'),
                  barButton({ className: 'rd-btn--icon rd-btn--danger', label: '删除', 'data-action': 'delete-config', onClick: () => onDelete(entry) }, '✕')))) : null)
          }),
        h('div', { className: 'rd-panel__foot', style: { borderTop: 'none', padding: 0 } },
          h('button', { type: 'button', className: 'rd-btn rd-btn--primary', 'data-action': 'new-config', onClick: onNew, disabled: busy === true }, '+ 新建'),
          h('button', { type: 'button', className: 'rd-btn', 'data-action': 'scan', onClick: onScan, disabled: busy === true }, '⟳ 扫描'),
          h('span', { className: 'rd-panel__spacer' })))
    }

    // 扫描结果面板:按类型分组,每条显示"名称 + 命令 + cwd",默认全不勾,已存在的显示"已存在"且开关禁用
    function ScanPanel({ scan, selection, onToggle, onClose, onSave, onRescan, busy, error }) {
      const groups = groupSuggestions(scan.suggestions)
      const chosen = selectedSuggestions(scan.suggestions, selection)
      return h('div', { className: 'rd-panel__body', 'data-section': 'scan' },
        h('div', { className: 'rd-panel__note', 'data-scan-summary': '1' }, scanSummaryText({ suggestions: scan.suggestions, selection, truncated: scan.truncated })),
        scan.workspace === '' ? null : h('div', { className: 'rd-panel__note' }, `扫描范围: ${scan.workspace}`),
        scan.suggestions.length === 0
          ? h('div', { className: 'rd-panel__empty' }, '这个工作区里没有找到可运行的工程(需要 package.json / pom.xml / go.mod / Cargo.toml / *.csproj 等清单)')
          : groups.map((group) => h('div', { key: group.kind || '~', className: 'rd-scan__group', 'data-scan-group': group.kind || '' },
            h('div', { className: 'rd-field__label' }, `${group.label} · ${group.items.length}`),
            group.items.map((item) => h('div', {
              key: scanKeyOf(item),
              className: 'rd-scan__row',
              'data-scan-item': scanKeyOf(item),
              'data-exists': item.exists === true ? '1' : '0',
            },
            h('label', { className: 'rd-switch rd-switch--inline' },
              h('input', {
                type: 'checkbox',
                checked: selection.has(scanKeyOf(item)) && isSelectable(item),
                disabled: !isSelectable(item),
                'data-field': 'scan-check',
                'aria-label': `选择 ${item.name ?? item.id}`,
                onChange: () => onToggle(item),
              }),
              h('span', { className: 'rd-switch__track' }, h('span', { className: 'rd-switch__thumb' }))),
            h('div', { className: 'rd-scan__main' },
              h('span', { className: 'rd-scan__name' }, item.name ?? item.id),
              h('span', { className: 'rd-scan__meta' }, `命令: ${commandSummaryOf(item.run, COMMAND_SUMMARY_LIMIT * 2) || '-'}`),
              h('span', { className: 'rd-scan__meta' }, `目录: ${item.cwd ?? '-'}`)),
            item.exists === true ? h('span', { className: 'rd-scan__tag' }, '已存在') : null)))),
        error === '' ? null : h('div', { className: 'rd-panel__note rd-panel__note--danger', 'data-scan-error': '1' }, error),
        h('div', { className: 'rd-panel__foot', style: { borderTop: 'none', padding: 0 } },
          h('span', { className: 'rd-panel__spacer' }),
          h('button', { type: 'button', className: 'rd-btn', 'data-action': 'scan-close', onClick: onClose }, '关闭'),
          h('button', { type: 'button', className: 'rd-btn', 'data-action': 'scan-again', onClick: onRescan, disabled: busy === true }, '⟳ 重新扫描'),
          h('button', {
            type: 'button',
            className: 'rd-btn rd-btn--primary',
            'data-action': 'scan-save',
            disabled: busy === true || chosen.length === 0,
            onClick: onSave,
          }, busy === true ? '保存中…' : `保存选中的 ${chosen.length} 条`)))
    }

    // 键值对编辑(环境变量):每行 key=输入 + value=输入 + 删除;末尾一个"+ 添加"
    function PairEditor({ pairs, onChange, label, field }) {
      const update = (index, patch) => {
        const next = pairs.slice()
        next[index] = { ...next[index], ...patch }
        onChange(next)
      }
      return h('div', { className: 'rd-field' },
        h('span', { className: 'rd-field__label' }, label),
        h('div', { className: 'rd-pairs' },
          pairs.length === 0 ? h('span', { className: 'rd-field__hint' }, '暂无, 按需添加') : pairs.map((pair, index) => h('div', { key: index, className: 'rd-pairs__row', 'data-pair': String(index) },
            h('input', {
              className: 'rd-input rd-input--mono rd-pairs__key',
              value: pair.key ?? '',
              placeholder: 'NAME',
              'data-field': `${field}-key-${index}`,
              'aria-label': `${label}名称 ${index + 1}`,
              onChange: (event) => update(index, { key: event.target.value }),
            }),
            h('input', {
              className: 'rd-input rd-input--mono',
              value: pair.value ?? '',
              placeholder: 'value',
              'data-field': `${field}-value-${index}`,
              'aria-label': `${label}值 ${index + 1}`,
              onChange: (event) => update(index, { value: event.target.value }),
            }),
            barButton({ className: 'rd-btn--icon rd-btn--danger', label: '删除该项', 'data-action': 'pair-remove', onClick: () => onChange(pairs.filter((_, at) => at !== index)) }, '✕')))),
        h('div', null, h('button', {
          type: 'button',
          className: 'rd-btn',
          'data-action': `${field}-add`,
          onClick: () => onChange([...pairs, { key: '', value: '' }]),
        }, '+ 添加')))
    }

    // 命令形态切换:结构化(command + args)与整行(shellCommand)互斥,由 mode 决定写哪一边
    function CommandFields({ draft, onChange, prefix, allowShell = true }) {
      const seg = (mode, label) => h('button', {
        type: 'button',
        className: 'rd-seg__opt' + (draft.mode === mode ? ' rd-seg__opt--on' : ''),
        'data-action': `${prefix}-mode-${mode}`,
        'aria-pressed': draft.mode === mode ? 'true' : 'false',
        onClick: () => onChange({ mode }),
      }, label)
      return h('div', { className: 'rd-form' },
        allowShell
          ? h('div', { className: 'rd-field__row' },
            h('span', { className: 'rd-field__label', style: { flex: 'none' } }, '运行方式'),
            h('div', { className: 'rd-seg' }, seg('command', '命令 + 参数'), seg('shell', '整行命令')))
          : null,
        draft.mode === 'shell'
          ? h('label', { className: 'rd-field' },
            h('span', { className: 'rd-field__label' }, '命令(整行)'),
            h('textarea', {
              className: 'rd-input rd-input--mono',
              value: draft.shellCommand ?? '',
              placeholder: '例: npm run dev -- --port 3000',
              'data-field': `${prefix}-shell`,
              'aria-label': '命令(整行)',
              onChange: (event) => onChange({ shellCommand: event.target.value }),
            }))
          : h('div', { className: 'rd-form' },
            h(FieldInput, {
              label: '命令',
              value: draft.command ?? '',
              placeholder: '例: npm / java / ./gradlew',
              field: `${prefix}-command`,
              mono: true,
              onChange: (command) => onChange({ command }),
            }),
            h('label', { className: 'rd-field' },
              h('span', { className: 'rd-field__label' }, '参数(每行一个)'),
              h('textarea', {
                className: 'rd-input rd-input--mono',
                value: (draft.args ?? []).join('\n'),
                placeholder: 'run\n dev',
                'data-field': `${prefix}-args`,
                'aria-label': '参数(每行一个)',
                onChange: (event) => onChange({ args: event.target.value.split('\n').map((line) => line.replace(/\s+$/u, '')).filter((line) => line.trim() !== '') }),
              }))))
    }

    // 启动前任务编辑:IDEA Before launch tasks 的同构形态(串行、可声明失败是否继续)
    function BeforeRunEditor({ tasks, onChange }) {
      const update = (index, patch) => {
        const next = tasks.slice()
        next[index] = { ...next[index], ...patch }
        onChange(next)
      }
      return h('div', { className: 'rd-field' },
        h('span', { className: 'rd-field__label' }, '启动前任务(按顺序执行, 在编译之前)'),
        tasks.length === 0 ? h('span', { className: 'rd-field__hint' }, '暂无。需要先跑迁移/生成代码时再添加') : null,
        tasks.map((task, index) => h('div', { key: index, className: 'rd-task', 'data-before-task': String(index) },
          h('div', { className: 'rd-task__head' },
            h('span', { className: 'rd-task__title' }, `任务 ${index + 1}`),
            h('button', {
              type: 'button',
              className: 'rd-btn rd-btn--icon rd-btn--danger',
              'data-action': 'before-remove',
              'aria-label': `删除任务 ${index + 1}`,
              title: '删除该任务',
              onClick: () => onChange(tasks.filter((_, at) => at !== index)),
            }, '✕')),
          h(FieldInput, {
            label: '任务名(可选)',
            value: task.name ?? '',
            field: `before-name-${index}`,
            onChange: (name) => update(index, { name }),
          }),
          h(CommandFields, {
            draft: { mode: task.mode ?? 'command', command: task.command ?? '', args: task.args ?? [], shellCommand: task.shellCommand ?? '' },
            prefix: `before-${index}`,
            onChange: (patch) => update(index, patch),
          }),
          h('div', { className: 'rd-field__row' },
            h(FieldInput, {
              label: '工作目录',
              value: task.cwd ?? '',
              placeholder: '留空跟随配置 cwd',
              field: `before-cwd-${index}`,
              mono: true,
              onChange: (cwd) => update(index, { cwd }),
            }),
            h(FieldInput, {
              label: '超时(ms)',
              value: task.timeoutMs ?? '',
              placeholder: '120000',
              field: `before-timeout-${index}`,
              type: 'number',
              onChange: (timeoutMs) => update(index, { timeoutMs }),
            })),
          h(Switch, {
            checked: task.continueOnError === true,
            label: '失败也继续启动',
            field: `before-continue-${index}`,
            onChange: (checked) => update(index, { continueOnError: checked }),
          }))),
        h('div', null, h('button', {
          type: 'button',
          className: 'rd-btn',
          'data-action': 'before-add',
          onClick: () => onChange([...tasks, { name: '', mode: 'command', command: '', args: [], shellCommand: '', cwd: '', timeoutMs: '', continueOnError: false }]),
        }, '+ 添加启动前任务')))
    }

    // 新建 / 编辑表单:字段与配置 schema 一一对应,校验错误就地显示在底部
    function ConfigForm({ draft, onChange, onCancel, onSave, mode, error, busy, runtimeOptions }) {
      const set = (patch) => onChange({ ...draft, ...patch })
      return h('div', { className: 'rd-panel__body', 'data-section': 'form' },
        h('div', { className: 'rd-form' },
          h('div', { className: 'rd-field__row' },
            h(FieldInput, { label: '名称', value: draft.name, placeholder: '显示名', field: 'cfg-name', onChange: (name) => set({ name }) }),
            h(FieldInput, { label: 'id', value: draft.id, placeholder: 'run-demo', field: 'cfg-id', mono: true, onChange: (id) => set({ id }) })),
          h('div', { className: 'rd-field__row' },
            h(FieldInput, { label: '类型', value: draft.type, placeholder: 'node / java / go…', field: 'cfg-type', onChange: (type) => set({ type }) }),
            h(FieldInput, { label: '分组', value: draft.group, placeholder: '缺省按类型分组', field: 'cfg-group', onChange: (group) => set({ group }) })),
          h(CommandFields, { draft, prefix: 'cfg', onChange: (patch) => set(patch) }),
          h(FieldInput, {
            label: '工作目录(cwd)',
            value: draft.cwd,
            placeholder: '${workspace}',
            field: 'cfg-cwd',
            mono: true,
            hint: '支持 ${workspace} / ${userHome} 变量, 留空视为 ${workspace}',
            onChange: (cwd) => set({ cwd }),
          }),
          h(PairEditor, { pairs: draft.env ?? [], label: '环境变量', field: 'cfg-env', onChange: (env) => set({ env }) }),
          h('div', { className: 'rd-field' },
            h('span', { className: 'rd-field__label' }, '运行库'),
            h('select', {
              className: 'rd-input',
              value: draft.runtime ?? '',
              'data-field': 'cfg-runtime',
              'aria-label': '运行库',
              onChange: (event) => set({ runtime: event.target.value }),
            },
            h('option', { value: '' }, '(不指定, 用系统 PATH)'),
            (runtimeOptions ?? []).map((option) => h('option', { key: option.key, value: option.id }, option.label)))),
          h('div', { className: 'rd-field__row' },
            h(FieldInput, {
              label: '就绪正则',
              value: draft.readyPattern,
              placeholder: '例: Listening on',
              field: 'cfg-ready',
              mono: true,
              onChange: (readyPattern) => set({ readyPattern }),
            }),
            h('label', { className: 'rd-field' },
              h('span', { className: 'rd-field__label' }, '实例上限'),
              h('input', {
                className: 'rd-input rd-input--number',
                type: 'number',
                min: '1',
                value: draft.instanceLimit ?? '',
                'data-field': 'cfg-limit',
                'aria-label': '实例上限',
                onChange: (event) => set({ instanceLimit: event.target.value }),
              }))),
          h(Switch, { checked: draft.isService === true, label: '常驻服务', field: 'cfg-service', onChange: (checked) => set({ isService: checked }) }),
          h(Switch, { checked: draft.buildEnabled === true, label: '先编译再运行', field: 'cfg-build-on', onChange: (checked) => set({ buildEnabled: checked }) }),
          draft.buildEnabled === true
            ? h('div', { className: 'rd-form', 'data-section': 'build' },
              h(CommandFields, {
                draft: draft.build ?? { mode: 'command', command: '', args: [], shellCommand: '' },
                prefix: 'cfg-build',
                onChange: (patch) => set({ build: { ...(draft.build ?? {}), ...patch } }),
              }),
              h('div', { className: 'rd-field__row' },
                h(FieldInput, {
                  label: '编译目录',
                  value: draft.build?.cwd ?? '',
                  placeholder: '留空跟随 cwd',
                  field: 'cfg-build-cwd',
                  mono: true,
                  onChange: (cwd) => set({ build: { ...draft.build, cwd } }),
                }),
                h(FieldInput, {
                  label: '编译超时(ms)',
                  value: draft.build?.timeoutMs ?? '',
                  placeholder: '600000',
                  field: 'cfg-build-timeout',
                  type: 'number',
                  onChange: (timeoutMs) => set({ build: { ...draft.build, timeoutMs } }),
                })),
              h(FieldInput, {
                label: '产物(每行一个, 相对编译目录)',
                value: (draft.build?.outputs ?? []).join('\n'),
                placeholder: 'target/classes',
                field: 'cfg-build-outputs',
                mono: true,
                onChange: (outputs) => set({ build: { ...draft.build, outputs: arrayOfLines(outputs) } }),
              }))
            : null,
          h(BeforeRunEditor, { tasks: draft.beforeRun ?? [], onChange: (beforeRun) => set({ beforeRun }) })),
        error === '' ? null : h('div', { className: 'rd-panel__note rd-panel__note--danger', 'data-form-error': '1' }, error),
        h('div', { className: 'rd-panel__foot', style: { borderTop: 'none', padding: 0 } },
          h('span', { className: 'rd-panel__spacer' }),
          h('button', { type: 'button', className: 'rd-btn', 'data-action': 'form-cancel', onClick: onCancel }, '取消'),
          h('button', {
            type: 'button',
            className: 'rd-btn rd-btn--primary',
            'data-action': 'form-save',
            disabled: busy === true,
            onClick: onSave,
          }, busy === true ? '保存中…' : (mode === 'edit' ? '保存' : '创建'))))
    }

    // 删除确认:二次确认形态。危险按钮进入确认态后保持实心底 + 反白字
    function DeleteConfirm({ entry, onCancel, onConfirm, busy }) {
      return h('div', { className: 'rd-confirm', 'data-section': 'delete-confirm' },
        h('span', { className: 'rd-confirm__text' }, `删除配置「${entry?.name ?? entry?.id}」?这一步不可撤销`),
        h('button', { type: 'button', className: 'rd-btn', 'data-action': 'delete-cancel', onClick: onCancel, disabled: busy === true }, '取消'),
        h('button', { type: 'button', className: 'rd-btn rd-btn--confirm', 'data-action': 'delete-confirm', onClick: onConfirm, disabled: busy === true }, DELETE_CONFIRM_TEXT))
    }

    // 面板外壳:标题 + 主体 + 错误位。三种视图(树/扫描/表单)共用同一个壳,视觉一致
    function ConfigPanel({ title, onClose, children }) {
      return h('div', {
        className: 'rd-panel',
        role: 'dialog',
        'aria-label': title,
        'data-panel': 'configs',
        onPointerDown: (event) => event.stopPropagation(),
      },
      h('div', { className: 'rd-panel__head' },
        h('span', { className: 'rd-panel__title' }, title),
        h('button', { type: 'button', className: 'rd-btn rd-btn--icon', 'data-action': 'panel-close', 'aria-label': '关闭', title: '关闭', onClick: onClose }, '✕')),
      children)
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

    // 一次性提示:有统一 toast 就走它否则控制台
    function showToast(message) {
      notify(message)
    }

    // 提示条(满窗替换等一次性消息):有 toast 走统一提示,没有就退回层内的状态条
    function showNotice(message) {
      if (typeof tools?.toast?.show === 'function') {
        tools.toast.show(message)
        return null
      }
      return { key: Date.now(), text: message }
    }

    // 配置面板的初始状态。view 是面板内的三态:tree=配置树 / scan=扫描勾选 / form=新建与编辑
    const INITIAL_PANEL = Object.freeze({
      open: false,
      view: 'tree',
      busy: false,
      error: '',
      query: '',
      openGroups: {},
      configurations: [],
      configPath: '',
      runtimeOptions: [],
      scan: null,
      selection: new Set(),
      draft: null,
      editingId: null,
      draftError: '',
      pendingDelete: null,
    })

    // 打开面板时的数据:配置快照 + 运行库池(下拉选项)。两处失败都只降级不阻断
    async function loadPanelData() {
      const [configs, runtimes] = await Promise.all([apiGet(CONFIGS_PATH), apiGet(RUNTIMES_PATH)])
      return {
        configurations: configs.ok && Array.isArray(configs.body.configurations) ? configs.body.configurations : [],
        configPath: configs.ok ? String(configs.body.path ?? '') : '',
        runtimeOptions: runtimes.ok ? runtimeOptionsOf(runtimes.body.pool) : [],
        error: configs.ok ? '' : errorTextOf(configs.error),
      }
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
      // 配置面板与设置面板的开关:必须早于 onBallClick 与 Esc 监听声明。
      // 点球收起浮层时要顺手收掉设置面板,否则会留下没有入口的孤儿面板
      const [panel, setPanel] = React.useState(INITIAL_PANEL)
      const [settingsOpen, setSettingsOpen] = React.useState(false)
      // 单手势循环:球在 ① ↔ ② 之间切;③ 时点球回到 ①
      const onBallClick = () => {
        // 拖动松手后的合成 click:不改形态,标记复位即可(位置已在 settle 里落定)
        if (drag.movedRef.current) {
          drag.movedRef.current = false
          return
        }
        // 用户动手了:从此偏好以界面为准,回写闸门打开(与 setMode 同一次事件,顺序稳定)
        prefsApplied.current = true
        // ③ → ① 一律回球形态:窗口开着时点球是"收起",不能把窗口留在原地只换个形态。
        // 设置面板同理:它属于浮层,收起浮层时必须一起收,否则会留下一个没有入口的孤儿面板。
        // 更新函数必须是纯的(React 可能重复执行),所以先读当前形态再决定要不要收面板
        const nextMode = mode === 'ball' ? 'peek' : 'ball'
        if (nextMode === 'ball') setSettingsOpen(false)
        setMode(nextMode)
      }
      // 键盘:Esc 关闭浮层与侧滑窗。没有弹窗形态时不动手,免得把别的组件的 Esc 抢走
      React.useEffect(() => {
        if (mode === 'ball' && panel.open !== true && settingsOpen !== true) return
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
          // 设置面板开着时 Esc 只收设置:它是最上面的一层,收掉后浮层与侧滑窗保持原样
          if (settingsOpen) {
            setSettingsOpen(false)
            return
          }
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
      // settingsOpen 与 panel.open 必须进依赖:监听器闭包只认绑定那一刻的值,
      // 少一项就会拿旧值判断"当前开着哪一层",Esc 于是收错层
      }, [mode, settingsOpen, panel.open])
      // 球在 ③ 形态下被窗压住:此刻点球实际点到的是窗。用捕获监听把这次点击理解为
      // "回到球形态",否则点球看起来没反应,用户被迫拖开窗才能点球。
      // 判定必须看"哪一层真的在那个点上",不能只看球矩形的算数相交:窗盖住球时,
      // 窗内凡落在球矩形里的元素(日志体右下角、滚动条附近、空闲的工具条留白)都会满足
      // 坐标条件,一次正常点击就被当成点球而把窗收掉——这是"首次点击被页面状态吃掉"的根因。
      // 命中测试按覆盖标记跳过球:窗盖住球时球本来就看不见,它在该点一定被覆盖(冒烟等
      // 任何东西叠在上面也一样),此时这次点击属于上层,不属于球
      React.useEffect(() => {
        const root = rootRef.current
        if (root === null || root === undefined) return
        const listener = (event) => {
          const drawer = event.target?.closest?.('.rd-drawer')
          if (drawer === null || drawer === undefined) return
          const ballElement = ballRef.current
          if (ballElement === null || ballElement === undefined) return
          if (!isTrueClickOn(elementAtPoint(event.clientX, event.clientY, ballElement), ballElement)) return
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
          showToast(EMPTY_PAIRS.clear)
          return
        }
        clearLog(run.id)
        bumpLogs()
      }
      const exportOne = async (run) => {
        const ok = await downloadLog({ text: linesOf(run.id).join('\n'), name: exportFileName(run) })
        showToast(ok ? `已导出 ${exportFileName(run)}` : EMPTY_PAIRS.export)
      }

      // ---- 配置面板的行为:打开 / 扫描 / 保存勾选 / 新建 / 编辑 / 复制 / 删除 ----
      // 面板状态整体放一个 state:它是一组互相牵制的字段(view 决定渲染哪一块),拆成多个 state
      // 会让"关面板"这类动作漏掉某几项。(panel 与 settingsOpen 已上移到 onBallClick 之前声明)
      // 同步副本:一次事件里连续两次写面板(扫描结果 → 勾选表)时,闭包里的 panel 停在上一次渲染
      const panelRef = React.useRef(INITIAL_PANEL)
      panelRef.current = panel
      const patchPanel = (patch) => setPanel((current) => ({ ...current, ...patch }))

      // 打开配置树:先拉配置快照与运行库池,失败只显示错误不阻断(空树仍可新建)
      const openPanel = async () => {
        prefsApplied.current = true
        // 从浮层进入:面板开着时球形态保持可见(Esc 与面板关闭按钮都能退出)
        patchPanel({ ...INITIAL_PANEL, open: true, busy: true })
        const data = await loadPanelData()
        setPanel((current) => current.open
          ? { ...current, busy: false, ...data }
          : current)
      }
      const closePanel = () => {
        setPanel({ ...INITIAL_PANEL })
      }
      // 重新读配置快照(保存成功后刷新列表):不重置视图与其他状态
      const refreshConfigs = async () => {
        const data = await loadPanelData()
        setPanel((current) => ({ ...current, ...data }))
      }

      // 扫描:结果进面板的 scan 视图,默认全不勾。失败把错误写在面板底部,不弹窗
      const runScan = async () => {
        patchPanel({ busy: true, error: '' })
        const result = await scanProjects()
        if (!result.ok) {
          setPanel((current) => current.open
            ? { ...current, busy: false, view: 'scan', scan: { suggestions: [], truncated: false, workspace: '' }, selection: new Set(), error: result.error }
            : current)
          return
        }
        setPanel((current) => current.open
          ? { ...current, busy: false, view: 'scan', scan: result, selection: initialScanSelection(), error: '' }
          : current)
      }
      // 扫描入口:面板没开就先打开再扫(便捷入口与浮层里的「扫描」同一条路径)
      const scanFromPanel = async () => {
        if (panelRef.current.open !== true) await openPanel()
        await runScan()
      }
      const toggleScanItem = (item) => {
        setPanel((current) => ({ ...current, selection: toggleScanSelection(current.selection, item) }))
      }
      // 保存勾选:整批提交,同名的一律由服务端跳过;结果如实汇报"新增几条、跳过几条"
      const saveScanSelection = async () => {
        const current = panelRef.current
        const chosen = selectedSuggestions(current.scan?.suggestions ?? [], current.selection)
        if (chosen.length === 0) return
        patchPanel({ busy: true, error: '' })
        const result = await apiSend('POST', CONFIGS_PATH, { suggestions: chosen })
        if (!result.ok) {
          patchPanel({ busy: false, error: `保存失败: ${errorTextOf(result.error)}` })
          return
        }
        const added = Array.isArray(result.body.added) ? result.body.added : []
        const skipped = Array.isArray(result.body.skipped) ? result.body.skipped : []
        showToast(`已保存 ${added.length} 条配置${skipped.length > 0 ? `, 跳过 ${skipped.length} 条已存在的` : ''}`)
        await refreshConfigs()
        setPanel((view) => view.open ? { ...view, busy: false, view: 'tree', scan: null, selection: new Set() } : view)
      }

      // 新建 / 编辑:表单视图。editingId 为 null 表示新建
      const openCreate = () => {
        patchPanel({ view: 'form', draft: blankConfigurationDraft(), editingId: null, draftError: '', error: '' })
      }
      const openEdit = (entry) => {
        patchPanel({ view: 'form', draft: draftOfConfiguration(entry), editingId: entry.id, draftError: '', error: '' })
      }
      const updateDraft = (draft) => {
        patchPanel({ draft, draftError: draftErrorOf(draft) })
      }
      // 保存表单:新建走 POST /configs,编辑走 PATCH /configs/<id>(id 变了等于重命名主键)
      const saveDraft = async () => {
        const current = panelRef.current
        const draft = current.draft
        if (draft === null) return
        const invalid = draftErrorOf(draft)
        if (invalid !== '') {
          patchPanel({ draftError: invalid })
          return
        }
        const entry = configurationFromDraft(draft)
        const editingId = current.editingId
        patchPanel({ busy: true, draftError: '', error: '' })
        const result = editingId === null
          ? await apiSend('POST', CONFIGS_PATH, { configuration: entry })
          : await apiSend('PATCH', CONFIGS_PATH + '/' + encodeURIComponent(editingId), { configuration: entry })
        if (!result.ok) {
          patchPanel({ busy: false, draftError: `保存失败: ${errorTextOf(result.error)}` })
          return
        }
        showToast(savedTextOf(draft, editingId))
        await refreshConfigs()
        setPanel((view) => view.open ? { ...view, busy: false, view: 'tree', draft: null, editingId: null } : view)
      }
      // 复制:直接落盘再加一条,toast 说明新 id;失败只提示不切视图
      const duplicateConfig = async (entry) => {
        patchPanel({ busy: true, error: '' })
        const result = await apiSend('POST', CONFIGS_PATH + '/' + encodeURIComponent(entry.id), {})
        if (!result.ok) {
          patchPanel({ busy: false, error: `复制失败: ${errorTextOf(result.error)}` })
          return
        }
        showToast(`已复制为 ${result.body.configuration?.id ?? ''}`)
        await refreshConfigs()
        patchPanel({ busy: false })
      }
      // 删除是两步:先在树里选中一条(pendingDelete),再在确认条上点"确认删除"
      const askDelete = (entry) => {
        patchPanel({ pendingDelete: entry, error: '' })
      }
      const cancelDelete = () => {
        patchPanel({ pendingDelete: null })
      }
      const confirmDelete = async () => {
        const target = panelRef.current.pendingDelete
        if (target === null || target === undefined) return
        patchPanel({ busy: true })
        // DELETE 也要带 JSON 体:route-gate 的写方法只接受 application/json
        const result = await apiSend('DELETE', CONFIGS_PATH + '/' + encodeURIComponent(target.id), {})
        if (!result.ok) {
          patchPanel({ busy: false, pendingDelete: null, error: `删除失败: ${errorTextOf(result.error)}` })
          return
        }
        showToast(`已删除 ${target.name ?? target.id}`)
        await refreshConfigs()
        patchPanel({ busy: false, pendingDelete: null })
      }
      // 从树里启动一条配置:等同浮层行的启停,但只做"启动"(树里不显示停止按钮)
      const startConfig = async (entry) => {
        const started = await toggleRun({ id: '', configId: entry.id, state: 'stopped' })
        feed.refresh()
        const runId = started?.id ?? ''
        showToast(runId === '' ? `已请求启动 ${entry.name ?? entry.id}` : `已启动 ${entry.name ?? entry.id}`)
        if (runId !== '') closePanel()
      }
      const panelTree = filterConfigTree(groupConfigurations(panel.configurations), panel.query)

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
        // 面板外的点击:面板是浮层里的卡片,点卡片外即关(删除确认先撤)。放在独立容器里,
        // 由容器自身的点击处理收口,不依赖事件冒泡路径上有没有别的元素
        panel.open
          ? h('div', {
            key: 'panel-scrim',
            className: 'rd-panel__scrim',
            'aria-hidden': true,
            // 与 scrim 自己的点击不同:宿主 exporter 会在冒泡路径上合成 click,触发点可能落在面板内部,
            // 所以先用命中测试确认这一点"真的是 scrim"。composedPath 缺 indexOf 一类形状不全的
            // 环境与空路径一律按"不确定"处理:不确定就不关面板,免得把面板内的正常点击吃成关面板
            onPointerDown: (event) => {
              event.stopPropagation()
              event.preventDefault()
              if (elementAtPoint(event.clientX, event.clientY) !== event.currentTarget) return
              if (panelRef.current.pendingDelete !== null) setPanel((current) => ({ ...current, pendingDelete: null }))
              else setPanel({ ...INITIAL_PANEL })
            },
          })
          : null,
        mode === 'peek' && peekAt
          ? h('div', { key: 'peek', ref: peekRef }, h(QuickPeek, {
            runs,
            concurrency: state.concurrency,
            now,
            style: peekAt,
            onOpen: openDrawer,
            onCreate: () => { void openPanel().then(() => openCreate()) },
            onScan: () => { void scanFromPanel() },
            onToggle: (run) => { void toggleRun(run) },
            onConfigs: () => { void openPanel() },
            // 设置入口与配置面板互斥:两个右侧面板同时开会让 Escape 归属不明,
            // 打开设置先收掉配置面板
            onSettings: () => {
              setPanel({ ...INITIAL_PANEL })
              setSettingsOpen(true)
            },
            settingsOpen,
            onCloseSettings: () => setSettingsOpen(false),
          }))
          : null,
        // 设置面板:挂在浮层根内继承 --rd-* 令牌,自身右侧贴边、无遮罩,不是模态
        settingsOpen
          ? h(SettingsPanel, { key: 'settings', runs, onClose: () => setSettingsOpen(false) })
          : null,
        // 配置面板:与三态并列的第四层,关掉回到原来的形态。Esc 由下面的监听统一处理
        panel.open
          ? h(ConfigPanel, {
            title: panel.view === 'scan'
              ? '扫描结果 — 勾选后保存'
              : panel.view === 'form'
                ? (panel.editingId === null ? '新建运行配置' : `编辑配置 — ${panel.editingId}`)
                : '运行配置',
            onClose: closePanel,
          },
          panel.pendingDelete === null ? null : h(DeleteConfirm, {
            entry: panel.pendingDelete,
            busy: panel.busy,
            onCancel: cancelDelete,
            onConfirm: () => { void confirmDelete() },
          }),
          panel.view === 'scan'
            ? h(ScanPanel, {
              scan: panel.scan ?? { suggestions: [], truncated: false, workspace: '' },
              selection: panel.selection,
              busy: panel.busy,
              error: panel.error,
              onToggle: toggleScanItem,
              onClose: closePanel,
              onRescan: () => { void runScan() },
              onSave: () => { void saveScanSelection() },
            })
            : panel.view === 'form'
              ? h(ConfigForm, {
                draft: panel.draft ?? blankConfigurationDraft(),
                mode: panel.editingId === null ? 'create' : 'edit',
                error: panel.draftError,
                busy: panel.busy,
                runtimeOptions: panel.runtimeOptions,
                onChange: updateDraft,
                onCancel: () => patchPanel({ view: 'tree', draft: null, editingId: null, draftError: '' }),
                onSave: () => { void saveDraft() },
              })
              : h('div', { className: 'rd-panel__body' },
                panel.error === '' ? null : h('div', { className: 'rd-panel__note rd-panel__note--danger', 'data-panel-error': '1' }, panel.error),
                panel.busy && panel.configurations.length === 0
                  ? h('div', { className: 'rd-panel__empty' }, '加载中…')
                  : h(ConfigTree, {
                    tree: panelTree,
                    open: panel.openGroups,
                    query: panel.query,
                    busy: panel.busy,
                    onQuery: (query) => patchPanel({ query }),
                    onToggleGroup: (group) => patchPanel({ openGroups: toggleGroupOpen(panel.openGroups, group) }),
                    onStart: (entry) => { void startConfig(entry) },
                    onEdit: openEdit,
                    onDuplicate: (entry) => { void duplicateConfig(entry) },
                    onDelete: askDelete,
                    onNew: openCreate,
                    onScan: () => { void runScan() },
                  }),
                panel.configPath === '' ? null : h('div', { className: 'rd-panel__note' }, `配置文件: ${panel.configPath}`)))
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
        // 设置页样式是独立节点(独立 style id),与主样式分开注入,互不覆盖
        settingsModule.ensureSettingsStyle(document)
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
        elementAtPoint, isTrueClickOn,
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
