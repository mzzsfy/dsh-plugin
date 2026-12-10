(() => {
// 运行看板 client 半区:宿主 shell.overlay 里注册唯一条目,条目是单一浮动根,两种形态
//   ① 球(状态色 + 计数) ──单击──► ② 展开卡片
//     ▲                                │
//     └────单击球 / Esc / 点空白处─────┘
// 展开卡片内再分两个视图:服务列表 ⇄ 单条实例的日志。切换实例只换正文,容器不动。
// 设置、运行配置、扫描结果、新建与编辑一律走模态:遮罩 + role=dialog + 焦点困住,同时只开一层。
//
// 数据面两半:用 REST `GET /runs` 拿实例列表(2s 一拍,页面隐藏时不拍),bus 的 state/log 帧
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
// 展开态卡片的尺寸契约:首帧按它夹取,量到之后按实测。展开态与球是同一个浮动根的两个形态,
// 两者共用一个落点(锚定那次点击球时的球位),所以球与卡片不能同时占位
const FLOAT_WIDTH = 360
const FLOAT_HEIGHT = 480
const FLOAT_GAP = 12
// 偏好容错时的顺序上限:展开态一次只看一条日志,历史里记下的多窗顺序只留第一项
const RUN_ORDER_LIMIT = 1
// 淡出提示的存活时长:自增序号让它可重入(连点第四次也重新计时)
const NOTICE_MS = 2400
// 字号档位:日志体的 px 与行高按 1.45 倍走,最大档不超过界面正文字号
const LOG_FONT_STEPS = Object.freeze([11, 12, 13, 14])
const LOG_FONT_DEFAULT = 1
// 列表轮询:页面可见时一拍;bus 帧到达会额外触发一拍
const RUNS_POLL_MS = 2000
// 日志体渲染上限:虚拟滚动留给 M5,这里按行数截尾,免得长跑服务把 DOM 撑爆
const LOG_LINES_LIMIT = 2000
const LOG_PAGE_LIMIT = 64
// 形态与日志子视图是 UI 偏好而非数据,存在 sessionStorage:刷新页面后照旧,关掉宿主窗口即清
const FLOAT_PREF_KEY = 'rd-float-pref'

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
// 日志工具条的空闲提示:清空、导出都要说清"现在没东西可做",不是静默失败
const EMPTY_PAIRS = Object.freeze({ clear: '没有日志可清', export: '没有日志可导出' })
// 形态:球与展开态是同一个浮动根的两个形态,互斥;展开态内部再按 view 切服务列表与日志子视图
const FLOAT_MODES = Object.freeze(['ball', 'expanded'])
const VIEWS = Object.freeze(['runs', 'log'])
// 模态层:只剩设置一层(配置编辑整块在设置页里),同一时刻至多一层
const MODALS = Object.freeze({
  settings: Object.freeze({ title: '设置', label: '运行看板设置' }),
})
// 配置项 REST:悬浮球的「新建任务」只读配置列表并提交一份草稿,编辑仍在设置页
const CONFIGS_PATH = API_PREFIX + '/configs'
// 模态外壳的根属性与关闭按钮 data 值在这里收口,模板与测试同源,改名字只改一处
const PANEL_MARK = Object.freeze({ field: 'data-panel', name: 'settings', close: 'panel-close' })
// 实例从列表消失后日志子视图的回退:先回列表,不把一个没有实例的日志面留在屏幕上
const RUN_GONE_TEXT = '实例已不在列表中'

const FORM_MARK = Object.freeze({ save: 'form-save', beforeAdd: 'before-add' })
/* LOGIC-END */

/* SBUILD-BEGIN */
// 包局部 token 层:overlay 条目脱离各栏容器, 必须自带 token;只引宿主 --dsw-alias-*,
// 不留字面 fallback,规则内不写裸色值(暗色主题靠别名自动切换)
const CSS = [
  ".rd-overlay{--rd-accent:var(--dsw-alias-brand-primary);--rd-bg:var(--dsw-alias-bg-layer-1);--rd-bg-sub:var(--dsw-alias-bg-layer-2);--rd-bg-muted:var(--dsw-alias-bg-module-platform);--rd-border:var(--dsw-alias-border-l2);--rd-border-strong:var(--dsw-alias-border-l3);--rd-text:var(--dsw-alias-label-primary);--rd-text-sub:var(--dsw-alias-label-secondary);--rd-text-dim:var(--dsw-alias-label-tertiary);--rd-hover:var(--dsw-alias-interactive-bg-hover);--rd-hover-danger:var(--dsw-alias-interactive-bg-hover-danger);--rd-ok:var(--dsw-alias-state-success-primary);--rd-warn:var(--dsw-alias-state-warn-primary);--rd-danger:var(--dsw-alias-state-error-primary);--rd-accent-wash:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent);--rd-danger-wash:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent);--rd-radius-sm:var(--dsw-radius-sm);--rd-radius-md:var(--dsw-radius-md);--rd-radius-lg:var(--dsw-radius-lg);--rd-shadow:var(--dsw-shadow-lv3);--rd-ball-size:44px;--rd-card-width:360px;--rd-card-height:480px;--rd-edge:8px;position:fixed;inset:0;pointer-events:none;z-index:2147483647;font-size:12px;line-height:18px;color:var(--rd-text);font-family:inherit}",
  ".rd-overlay button{font:inherit;color:inherit;background:none;border:0;margin:0;padding:0;cursor:pointer}",
  ".rd-overlay button:disabled{opacity:.5;cursor:not-allowed}",
  ".rd-overlay *{box-sizing:border-box}",
  "/* 唯一浮动根:球与展开态是同一元素的两个形态,由 position 与形状区分,不同时存在 */",
  ".rd-float{position:absolute;pointer-events:auto;z-index:3}",
  ".rd-float--ball{display:inline-flex;flex-direction:column;align-items:center;justify-content:center;gap:0;width:var(--rd-ball-size);height:var(--rd-ball-size);padding:0;border-radius:50%;background:var(--rd-tone);color:var(--dsw-alias-bg-base);border:1px solid var(--rd-tone);box-shadow:var(--rd-shadow);touch-action:none;user-select:none;transition:box-shadow .12s ease}",
  ".rd-float--card{display:flex;flex-direction:column;width:min(var(--rd-card-width),calc(100vw - var(--rd-edge) * 2));max-height:min(var(--rd-card-height),calc(100vh - var(--rd-edge) * 2));background:var(--rd-bg);border:1px solid var(--rd-border);border-radius:var(--rd-radius-md);box-shadow:var(--rd-shadow);overflow:hidden}",
  "/* 悬停环:环画在球外 3px,只画不接事件。伪元素若参与命中,命中区就被撑大 3px,",
  "   点球时第二下会落进刚展开的卡片,卡片把这一下当成\"点在外面\"而收起自己 */",
  ".rd-float--ball::after{content:'';position:absolute;inset:-3px;border-radius:50%;box-shadow:0 0 0 3px var(--rd-bg-muted);opacity:0;pointer-events:none;transition:opacity .12s ease}",
  ".rd-float--ball:hover::after{opacity:1}",
  ".rd-float--pending{visibility:hidden}",
  ".rd-float--ok{--rd-tone:var(--rd-ok)}",
  ".rd-float--warn{--rd-tone:var(--rd-warn)}",
  ".rd-float--danger{--rd-tone:var(--rd-danger)}",
  ".rd-float--idle{--rd-tone:var(--rd-bg-muted);background:var(--rd-bg);color:var(--rd-text-dim)}",
  "/* 键盘焦点环:浮层根是 pointer-events:none,宿主全局的焦点样式到不了这里,必须自带。",
  "   环画在球外 2px:球自己贴边摆放,内缩的环会被圆角吃掉一半 */",
  ".rd-float:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}",
  ".rd-overlay button:focus-visible,.rd-overlay [role=\"button\"]:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}",
  ".rd-ball__mark{font-size:11px;line-height:11px;white-space:nowrap}",
  ".rd-ball__count{font-size:11px;line-height:12px;font-variant-numeric:tabular-nums}",
  "/* 展开态:头部 + 当前视图 + 底栏,视图占满中间,底栏常驻 */",
  ".rd-float__head{display:flex;align-items:center;gap:6px;min-height:36px;padding:0 8px 0 10px;border-bottom:.5px solid var(--rd-border);flex:none}",
  ".rd-float__title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--rd-text);font-size:13px;line-height:20px}",
  ".rd-float__count{flex:none;padding:0 6px;border-radius:999px;background:var(--rd-bg-muted);color:var(--rd-text-sub);font-size:11px;line-height:16px;font-variant-numeric:tabular-nums}",
  ".rd-float__tools{display:flex;align-items:center;gap:2px;flex:none}",
  ".rd-float__view{flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden}",
  ".rd-float__foot{display:flex;align-items:center;gap:2px;min-height:34px;padding:4px 6px;border-top:.5px solid var(--rd-border);flex:none;flex-wrap:wrap;row-gap:2px}",
  ".rd-float__spacer{flex:1}",
  ".rd-pick{display:flex;flex-direction:column;flex:none;border-top:.5px solid var(--rd-border);max-height:180px;overflow-y:auto}",
  ".rd-pick__head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px 2px;font-size:11px;line-height:16px;color:var(--rd-text-dim)}",
  ".rd-pick__count{color:var(--rd-text-sub)}",
  ".rd-pick__list{display:flex;flex-direction:column;padding:2px 4px}",
  ".rd-pick__item{display:flex;width:100%;align-items:center;gap:6px;padding:5px 6px;border:0;border-radius:var(--rd-radius-sm);background:transparent;color:var(--rd-text);font:inherit;font-size:12px;line-height:18px;text-align:left;cursor:pointer}",
  ".rd-pick__item:hover{background:var(--rd-hover)}",
  ".rd-pick__item--on{background:var(--rd-bg-muted);box-shadow:inset 2px 0 0 var(--rd-accent)}",
  ".rd-pick__name{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
  ".rd-pick__empty{padding:10px 8px;font-size:12px;line-height:18px;color:var(--rd-text-sub)}",
  ".rd-runs{display:flex;flex-direction:column;gap:2px;padding:6px;overflow-y:auto;min-height:0}",
  ".rd-runs__row{display:flex;align-items:center;gap:6px;min-height:32px;padding:0 4px 0 6px;border-radius:var(--rd-radius-sm)}",
  ".rd-runs__row:hover{background:var(--rd-hover)}",
  ".rd-runs__open{flex:1;min-width:0;display:flex;align-items:center;gap:8px;height:32px;text-align:left}",
  ".rd-runs__name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--rd-text)}",
  ".rd-runs__dur{flex:none;color:var(--rd-text-dim);font-variant-numeric:tabular-nums;font-family:var(--ds-font-family-code)}",
  ".rd-runs__empty{padding:16px 8px;color:var(--rd-text-sub);text-align:center;font-size:13px;line-height:20px}",
  ".rd-log{display:flex;flex-direction:column;min-height:0;flex:1}",
  ".rd-log__tabs{display:flex;align-items:center;gap:2px;padding:4px 6px;border-bottom:.5px solid var(--rd-border);overflow-x:auto;flex:none}",
  ".rd-log__tab{height:24px;padding:0 8px;border-radius:var(--rd-radius-sm);color:var(--rd-text-sub);white-space:nowrap;font-size:12px;line-height:16px}",
  ".rd-log__tab:hover{background:var(--rd-hover);color:var(--rd-text)}",
  ".rd-log__tab--on{background:var(--rd-bg-muted);color:var(--rd-text)}",
  ".rd-log__bar{display:flex;align-items:center;gap:2px;min-height:32px;padding:2px 6px;border-bottom:.5px solid var(--rd-border);flex-wrap:wrap;row-gap:2px;flex:none}",
  ".rd-log__search{display:flex;align-items:center;gap:4px;flex:1;min-width:110px;height:22px;padding:0 6px;border:.5px solid var(--rd-border-strong);border-radius:var(--rd-radius-sm);background:var(--rd-bg-sub)}",
  ".rd-log__search input{flex:1;min-width:0;height:18px;border:0;outline:0;background:none;color:var(--rd-text);font-family:inherit;font-size:12px}",
  ".rd-log__search input:focus-visible{outline:none}",
  ".rd-log__search:focus-within{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:0}",
  ".rd-log__hit{flex:none;color:var(--rd-text-dim);font-variant-numeric:tabular-nums;font-size:11px}",
  ".rd-font{display:inline-flex;align-items:center;gap:2px;flex:none}",
  ".rd-switch{position:relative;display:inline-flex;align-items:center;gap:6px;height:24px;padding:0 4px;color:var(--rd-text-sub);cursor:pointer;white-space:nowrap}",
  ".rd-switch input[type=\"checkbox\"]{position:absolute;opacity:0;width:1px;height:1px;margin:0;pointer-events:none}",
  ".rd-switch__track{position:relative;flex:none;width:34px;height:19px;border-radius:999px;background:var(--rd-bg-muted);transition:background .15s ease}",
  ".rd-switch__thumb{position:absolute;top:1px;left:1px;width:13px;height:13px;border-radius:50%;background:var(--rd-bg);box-shadow:var(--rd-shadow);transition:transform .15s ease}",
  ".rd-switch input[type=\"checkbox\"]:checked + .rd-switch__track{background:var(--rd-accent)}",
  ".rd-switch input[type=\"checkbox\"]:checked + .rd-switch__track .rd-switch__thumb{transform:translateX(15px)}",
  ".rd-switch input[type=\"checkbox\"]:focus-visible + .rd-switch__track{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}",
  ".rd-switch input[type=\"checkbox\"]:disabled + .rd-switch__track{opacity:.5}",
  ".rd-switch:not(:has(input[type=\"checkbox\"]:disabled)):hover{color:var(--rd-text)}",
  ".rd-switch:has(input[type=\"checkbox\"]:disabled){opacity:.5;cursor:not-allowed}",
  ".rd-log__body{flex:1;min-height:0;margin:0;padding:8px 10px;overflow:auto;background:var(--rd-bg-sub);color:var(--rd-text);font-family:var(--ds-font-family-code);font-size:11px;line-height:16px;white-space:pre-wrap;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}",
  ".rd-log__body mark{background:color-mix(in srgb, var(--rd-warn) 40%, transparent);color:inherit;border-radius:2px}",
  ".rd-log__body [data-rd-current=\"1\"]{background:color-mix(in srgb, var(--rd-accent) 16%, transparent);outline:1px solid color-mix(in srgb, var(--rd-accent) 45%, transparent);border-radius:2px}",
  ".rd-log__empty{padding:8px 10px;color:var(--rd-text-dim)}",
  ".rd-dot{flex:none;width:8px;height:8px;border-radius:50%;background:var(--rd-text-dim)}",
  ".rd-dot--ok{background:var(--rd-ok)}",
  ".rd-dot--warn{background:var(--rd-warn)}",
  ".rd-dot--danger{background:var(--rd-danger)}",
  ".rd-btn{display:inline-flex;align-items:center;justify-content:center;gap:4px;height:24px;padding:0 8px;border-radius:var(--rd-radius-sm);color:var(--rd-text-sub);white-space:nowrap}",
  ".rd-btn:hover{background:var(--rd-hover);color:var(--rd-text)}",
  ".rd-btn--icon{width:24px;height:24px;padding:0}",
  ".rd-btn--primary{background:var(--rd-accent);color:var(--dsw-alias-bg-base)}",
  ".rd-btn--primary:hover{background:var(--dsw-alias-button-primary-hover);color:var(--dsw-alias-bg-base)}",
  ".rd-btn--on{background:var(--rd-bg-muted);color:var(--rd-text)}",
  ".rd-btn--danger{color:var(--rd-danger)}",
  ".rd-btn--danger:hover{background:var(--rd-hover-danger);color:var(--rd-danger)}",
  ".rd-btn--confirm{background:var(--rd-danger);color:var(--dsw-alias-bg-base)}",
  ".rd-btn--confirm:hover{background:var(--rd-danger);color:var(--dsw-alias-bg-base);opacity:.9}",
  ".rd-notice{position:fixed;z-index:4;right:16px;bottom:16px;max-width:360px;padding:6px 10px;border-radius:var(--rd-radius-sm);background:var(--rd-bg);border:1px solid var(--rd-border-strong);box-shadow:var(--rd-shadow);color:var(--rd-text);pointer-events:none}",
  "/* 代码详情页头部按钮:与宿主工具栏同一行,尺寸口径对齐工具条按钮(28px 高、6px 内边距) */",
  ".rd-runfile{--rd-accent:var(--dsw-alias-brand-primary);--rd-bg:var(--dsw-alias-bg-layer-1);--rd-bg-sub:var(--dsw-alias-bg-layer-2);--rd-border:var(--dsw-alias-border-l2);--rd-border-strong:var(--dsw-alias-border-l3);--rd-text:var(--dsw-alias-label-primary);--rd-text-sub:var(--dsw-alias-label-secondary);--rd-text-dim:var(--dsw-alias-label-tertiary);--rd-hover:var(--dsw-alias-interactive-bg-hover);--rd-warn:var(--dsw-alias-state-warn-primary);--rd-danger:var(--dsw-alias-state-error-primary);--rd-radius-sm:var(--dsw-radius-sm);display:inline-flex;align-items:center;gap:4px;height:28px;padding:0 8px;margin:0;border:1px solid var(--rd-border);border-radius:var(--rd-radius-sm);background:var(--rd-bg);color:var(--rd-text);font:inherit;font-size:12px;line-height:16px;white-space:nowrap;cursor:pointer}",
  ".rd-runfile:hover:not(:disabled){background:var(--rd-hover);border-color:var(--rd-border-strong);color:var(--rd-text)}",
  ".rd-runfile:focus-visible{outline:2px solid var(--rd-accent);outline-offset:1px}",
  ".rd-runfile:disabled{cursor:not-allowed;color:var(--rd-text-dim);border-color:var(--rd-border)}",
  ".rd-runfile[data-busy=\"1\"]{color:var(--rd-warn)}",
  ".rd-runfile__mark{flex:none;font-size:10px;line-height:10px}",
  "/* ---- 模态:遮罩 + 居中卡片。遮罩接指针,卡片 aria-modal=true,焦点在卡片内循环 */",
  ".rd-modal{position:fixed;inset:0;z-index:5;display:flex;align-items:center;justify-content:center;padding:24px;pointer-events:auto;background:color-mix(in srgb, var(--dsw-alias-label-primary) 45%, transparent);animation:rd-fade .15s ease-out}",
  "@keyframes rd-fade{from{opacity:0}}",
  ".rd-modal__card{display:flex;flex-direction:column;width:min(560px,calc(100vw - 32px));max-height:82vh;background:var(--rd-bg);border:1px solid var(--rd-border);border-radius:var(--rd-radius-lg);box-shadow:var(--rd-shadow);color:var(--rd-text);overflow:hidden}",
  ".rd-modal__card:focus-visible{outline:none}",
  ".rd-modal__card--wide{width:min(760px,calc(100vw - 32px))}",
  ".rd-modal__head{display:flex;align-items:center;gap:8px;min-height:40px;padding:0 12px;border-bottom:.5px solid var(--rd-border);flex:none}",
  ".rd-modal__title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14px;line-height:20px}",
  ".rd-modal__body{flex:1;min-height:0;display:flex;flex-direction:column;gap:8px;padding:10px 12px;overflow-y:auto}",
  ".rd-modal__note{color:var(--rd-text-sub);font-size:12px;line-height:18px}",
  ".rd-modal__note--warn{color:var(--rd-warn)}",
  ".rd-modal__note--danger{color:var(--rd-danger)}",
  ".rd-modal__empty{padding:16px 4px;color:var(--rd-text-sub);text-align:center;font-size:13px;line-height:20px}",
  ".rd-modal__search{display:flex;align-items:center;gap:4px;height:28px;padding:0 8px;border:.5px solid var(--rd-border-strong);border-radius:var(--rd-radius-sm);background:var(--rd-bg-sub);flex:none}",
  ".rd-modal__search input{flex:1;min-width:0;height:22px;border:0;outline:0;background:none;color:var(--rd-text);font:inherit;font-size:12px}",
  ".rd-modal__search:focus-within{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:0}",
  ".rd-tree{display:flex;flex-direction:column;gap:2px}",
  ".rd-tree__group{border:.5px solid var(--rd-border);border-radius:var(--rd-radius-sm);overflow:hidden}",
  ".rd-tree__head{display:flex;align-items:center;gap:6px;width:100%;height:28px;padding:0 8px;background:var(--rd-bg-muted);color:var(--rd-text-sub);text-align:left}",
  ".rd-tree__head:hover{color:var(--rd-text)}",
  ".rd-tree__chev{flex:none;width:12px;color:var(--rd-text-dim);font-size:11px;line-height:12px}",
  ".rd-tree__label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}",
  ".rd-tree__count{flex:none;padding:0 6px;border-radius:999px;background:var(--rd-bg);color:var(--rd-text-dim);font-size:11px;line-height:16px;font-variant-numeric:tabular-nums}",
  ".rd-tree__item{display:flex;align-items:center;gap:6px;min-height:36px;padding:4px 8px;border-top:.5px solid var(--rd-border)}",
  ".rd-tree__item:hover{background:var(--rd-hover)}",
  ".rd-tree__main{flex:1;min-width:0;display:flex;flex-direction:column;text-align:left}",
  ".rd-tree__name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--rd-text);font-size:12px;line-height:18px}",
  ".rd-tree__cmd{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--rd-text-dim);font-family:var(--ds-font-family-code);font-size:11px;line-height:16px}",
  ".rd-tree__acts{display:flex;align-items:center;gap:2px;flex:none;opacity:.75}",
  ".rd-tree__item:hover .rd-tree__acts,.rd-tree__acts:focus-within{opacity:1}",
  ".rd-scan__group{display:flex;flex-direction:column;gap:2px}",
  ".rd-scan__row{display:flex;align-items:flex-start;gap:8px;padding:6px 8px;border:.5px solid var(--rd-border);border-radius:var(--rd-radius-sm)}",
  ".rd-scan__row:hover{background:var(--rd-hover)}",
  ".rd-scan__row[data-exists=\"1\"]{opacity:.6}",
  ".rd-scan__main{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}",
  ".rd-scan__name{color:var(--rd-text);font-size:12px;line-height:18px;overflow-wrap:anywhere}",
  ".rd-scan__meta{color:var(--rd-text-dim);font-family:var(--ds-font-family-code);font-size:11px;line-height:16px;overflow-wrap:anywhere}",
  ".rd-scan__tag{flex:none;padding:0 6px;border-radius:999px;background:var(--rd-bg-muted);color:var(--rd-text-sub);font-size:11px;line-height:16px}",
  ".rd-form{display:flex;flex-direction:column;gap:10px}",
  ".rd-field{display:flex;flex-direction:column;gap:4px}",
  ".rd-field__label{color:var(--rd-text-sub);font-size:12px;line-height:18px}",
  ".rd-field__hint{color:var(--rd-text-dim);font-size:11px;line-height:16px}",
  ".rd-field__row{display:flex;gap:6px;align-items:center}",
  ".rd-input{flex:1;min-width:0;height:28px;padding:0 8px;border:.5px solid var(--rd-border-strong);border-radius:var(--rd-radius-sm);background:var(--rd-bg-sub);color:var(--rd-text);font:inherit;font-size:12px}",
  ".rd-input:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:0}",
  ".rd-input--mono{font-family:var(--ds-font-family-code)}",
  ".rd-input--number{width:96px;flex:none}",
  "textarea.rd-input{height:auto;min-height:52px;padding:6px 8px;resize:vertical;line-height:18px}",
  "select.rd-input{padding-right:4px}",
  ".rd-seg{display:inline-flex;gap:2px;padding:2px;border-radius:var(--rd-radius-sm);background:var(--rd-bg-muted);flex:none}",
  ".rd-seg__opt{height:24px;padding:0 10px;border-radius:var(--rd-radius-sm);color:var(--rd-text-sub);font-size:12px;white-space:nowrap}",
  ".rd-seg__opt:hover{color:var(--rd-text)}",
  ".rd-seg__opt--on{background:var(--rd-accent);color:var(--dsw-alias-bg-base)}",
  ".rd-pairs{display:flex;flex-direction:column;gap:4px}",
  ".rd-pairs__row{display:flex;gap:4px;align-items:center}",
  ".rd-pairs__key{flex:none;width:140px}",
  ".rd-task{display:flex;flex-direction:column;gap:4px;padding:8px;border:.5px solid var(--rd-border);border-radius:var(--rd-radius-sm);background:var(--rd-bg-sub)}",
  ".rd-task__head{display:flex;align-items:center;gap:6px}",
  ".rd-task__title{flex:1;color:var(--rd-text-sub);font-size:12px;line-height:18px}",
  ".rd-confirm{display:flex;align-items:center;gap:6px;padding:8px;border-radius:var(--rd-radius-sm);background:var(--rd-danger-wash);color:var(--rd-text);font-size:12px;line-height:18px}",
  ".rd-confirm__text{flex:1;min-width:0}",
  ".rd-switch--inline{height:28px;gap:6px}",
  ".rd-panel{display:flex;flex-direction:column;gap:8px;min-height:0;flex:1}",
  ".rd-panel__search{display:flex;align-items:center;gap:6px;flex:none;height:28px;padding:0 8px;border:.5px solid var(--rd-border-strong);border-radius:var(--rd-radius-sm);background:var(--rd-bg-sub);color:var(--rd-text-dim)}",
  ".rd-panel__search input{flex:1;min-width:0;height:24px;border:0;background:transparent;color:var(--rd-text);font:inherit;font-size:12px}",
  ".rd-panel__search input:focus-visible{outline:none}",
  ".rd-panel__search:focus-within{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:0}",
  ".rd-panel__empty{padding:16px 4px;color:var(--rd-text-sub);text-align:center;font-size:13px;line-height:20px}",
  ".rd-panel__note{color:var(--rd-text-sub);font-size:12px;line-height:18px}",
  ".rd-panel__note--danger{color:var(--rd-danger)}",
  ".rd-panel__foot{display:flex;align-items:center;gap:6px;flex:none;padding-top:6px}",
  ".rd-panel__spacer{flex:1}",
].join(String.fromCharCode(10))
/* SBUILD-END */

/* SETTINGS-BUILD-BEGIN */
// 设置页:与 src/client-settings.js 逐字镜像(parity 由 test/client-wire.test.mjs 锁住)。
// client 半区是无模块系统的单文件 IIFE,不能 import ESM,所以这里内联同一份实现;
// 段内的标识符一律带 SET_ 前缀,避免与外层悬浮球的组件名与常量撞名,
// 且只读注入的 React 与顶部常量 MODULE_ID / API_PREFIX——不读外层任何其他词法声明。
const settingsBuild = (React, MODULE_ID, API_PREFIX) => {
  const h = (type, props, ...children) => React.createElement(type, props || null, ...children)
  const SETTINGS_MODULE_ID = MODULE_ID
  const SETTINGS_STYLE_ID = 'dsh-run-dashboard-settings-style'


const SETTINGS_TABS = Object.freeze([
  Object.freeze({ key: 'environments', label: '运行环境' }),
  Object.freeze({ key: 'runtime', label: '运行配置' }),
  Object.freeze({ key: 'configs', label: '运行配置项' }),
  Object.freeze({ key: 'data', label: '数据' }),
])

// 运行环境的种类顺序与文案。字段面必须与 src/lib/config.mjs 的 validateEnvironment 一一对应:
//   容器类(image/workdir/memory/volumes/ports/env + docker-remote 的 host + 容器名 / 停止即删)
//   wsl-bare(distro/user/cwd/env)
//   本地(只有命令,cwd / env 属于运行配置本身)
const ENVIRONMENT_KINDS = Object.freeze(['local', 'wslc', 'wsl-bare', 'docker-local', 'docker-remote'])
const SET_KIND_META = Object.freeze({
  local: Object.freeze({
    label: '本机',
    hint: '在宿主上直接跑,命令与参数原样交给 PTY,路径就是宿主路径',
  }),
  wslc: Object.freeze({
    label: 'WSL 容器 (wslc)',
    hint: '经 wslc 起一个容器再执行,镜像与容器都在 WSL 会话里',
  }),
  'wsl-bare': Object.freeze({
    label: 'WSL 发行版 (裸机)',
    hint: 'wsl.exe 直接在发行版里执行,用发行版里已装好的工具链;没有镜像、挂载与内存概念',
  }),
  'docker-local': Object.freeze({
    label: '本机 Docker',
    hint: '用本机 docker CLI 起容器,命令与挂载都是本机语义',
  }),
  'docker-remote': Object.freeze({
    label: '远程 Docker (ssh)',
    hint: '经 ssh 在远端主机上执行 docker,本机只需要 ssh 客户端;挂载源是远端机器上的路径',
  }),
})
// 各 kind 自己的字段面:一个字段归谁由这张表唯一决定,界面与序列化都读它
const SET_KIND_FIELDS = Object.freeze({
  local: Object.freeze([]),
  wslc: Object.freeze(['image', 'workdir', 'memory', 'volumes', 'ports', 'env']),
  'wsl-bare': Object.freeze(['distro', 'user', 'cwd', 'env']),
  'docker-local': Object.freeze(['image', 'workdir', 'memory', 'volumes', 'ports', 'env']),
  'docker-remote': Object.freeze(['host', 'image', 'workdir', 'memory', 'volumes', 'ports', 'env']),
})
const SET_DEFAULT_ENV_KIND = 'local'
// 缺省值与服务端归一化同值(normalizeEnvironment 的 DEFAULT_*):这里只是表单初值,不参与校验
const SET_DEFAULT_WORKDIR = '/src'
const SET_DEFAULT_MEMORY = '400m'
// 远端 docker 的 ssh 主机地址;与 config.mjs 的 SSH_HOST_ADDRESS 同形
const SET_SSH_HOST_PATTERN = /^(ssh:\/\/)?([A-Za-z0-9_][A-Za-z0-9._-]*@)?[A-Za-z0-9_][A-Za-z0-9._-]*(:\d{1,5})?$/u

// 与宿主别名同值的局部令牌:值只引用别名,不写 fallback
const SETTINGS_CSS = [
  ".rd-set{--rd-accent:var(--dsw-alias-brand-primary);--rd-accent-deep:var(--dsw-alias-button-primary-hover);--rd-accent-wash:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent);--rd-ok:var(--dsw-alias-state-success-primary);--rd-warn:var(--dsw-alias-state-warn-primary);--rd-danger:var(--dsw-alias-state-error-primary);--rd-danger-wash:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent);--rd-card:var(--dsw-alias-bg-layer-1);--rd-card-border:var(--dsw-alias-border-l2);--rd-bg:var(--dsw-alias-bg-layer-1);--rd-bg-sub:var(--dsw-alias-bg-layer-2);--rd-bg-muted:var(--dsw-alias-bg-module-platform);--rd-border:var(--dsw-alias-border-l2);--rd-border-strong:var(--dsw-alias-border-l3);--rd-text:var(--dsw-alias-label-primary);--rd-text-sub:var(--dsw-alias-label-secondary);--rd-text-dim:var(--dsw-alias-label-tertiary);--rd-hover:var(--dsw-alias-interactive-bg-hover);--rd-hover-danger:var(--dsw-alias-interactive-bg-hover-danger);--rd-radius-sm:var(--dsw-radius-sm);--rd-radius-md:var(--dsw-radius-md);--rd-radius-lg:var(--dsw-radius-lg);--rd-shadow:var(--dsw-shadow-lv3);display:flex;flex-direction:column;gap:16px;color:var(--rd-text);font-size:14px;line-height:22px}",
  ".rd-set *{box-sizing:border-box}",
  "/* 模态内容:外壳(遮罩 + 卡片 + 焦点困住)由 client.js 的 ModalShell 提供,",
  "   这里只负责卡片内部的骨架——分区页签与滚动主体 */",
  ".rd-set{flex:1 1 auto;min-height:0}",
  ".rd-set__note{margin:0;padding:12px 16px 0;font-size:13px;line-height:20px;color:var(--rd-text-sub)}",
  ".rd-set__body{flex:1 1 auto;min-height:0;overflow:auto;padding:16px;display:grid;gap:16px;align-content:start}",
  ".rd-set__tabs{display:flex;gap:24px;border-bottom:.5px solid var(--rd-border);overflow-x:auto}",
  ".rd-set__tab{padding:8px 2px;border:0;border-bottom:2px solid transparent;background:none;color:var(--rd-text-sub);font:inherit;font-size:13px;line-height:20px;cursor:pointer;white-space:nowrap}",
  ".rd-set__tab--on{color:var(--rd-text);border-bottom-color:var(--rd-accent);font-weight:600}",
  ".rd-set__card{background:var(--rd-card);border:.5px solid var(--rd-card-border);border-radius:var(--rd-radius-md);padding:10px 16px}",
  ".rd-set__card h3{margin:0 0 8px;font-size:14px;line-height:22px;font-weight:600}",
  ".rd-set__hint{margin:0;font-size:13px;line-height:20px;color:var(--rd-text-sub)}",
  ".rd-set__hint--dim{color:var(--rd-text-dim)}",
  ".rd-set__row{display:flex;align-items:center;justify-content:space-between;gap:16px;min-height:40px;padding:8px 0;border-top:.5px solid var(--rd-border)}",
  ".rd-set__row:first-of-type{border-top:0}",
  ".rd-set__row-text{display:grid;gap:2px;min-width:0}",
  ".rd-set__row-label{font-size:14px;line-height:22px}",
  ".rd-set__row-desc{font-size:12px;line-height:18px;color:var(--rd-text-dim)}",
  ".rd-set__field{display:inline-flex;align-items:center;gap:8px;flex:none}",
  ".rd-set__input{width:96px;height:32px;padding:0 8px;border:1px solid var(--rd-border-strong);border-radius:var(--rd-radius-sm);background:var(--rd-bg);color:var(--rd-text);font:inherit;font-size:14px;text-align:right}",
  ".rd-set__input:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}",
  ".rd-set__unit{font-size:11px;line-height:16px;color:var(--rd-text-dim);white-space:nowrap}",
  ".rd-set__btn{height:32px;padding:0 12px;border:1px solid var(--rd-border-strong);border-radius:var(--rd-radius-sm);background:transparent;color:var(--rd-text);font:inherit;font-size:13px;cursor:pointer;white-space:nowrap}",
  ".rd-set__btn:hover:not(:disabled){background:var(--rd-hover)}",
  ".rd-set__btn--primary{background:var(--rd-accent);border-color:var(--rd-accent);color:var(--dsw-alias-bg-base)}",
  ".rd-set__btn--primary:hover:not(:disabled){background:var(--rd-accent-deep)}",
  ".rd-set__btn--danger{color:var(--rd-danger)}",
  ".rd-set__btn--danger:hover:not(:disabled){background:var(--rd-hover-danger)}",
  ".rd-set__btn:disabled{opacity:.5;cursor:not-allowed}",
  ".rd-set__list{display:grid;gap:2px}",
  ".rd-set__item{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:36px;padding:6px 8px;border-radius:var(--rd-radius-sm)}",
  ".rd-set__item:hover{background:var(--rd-hover)}",
  ".rd-set__item--pick{cursor:pointer}",
  ".rd-set__item-main{display:grid;gap:2px;min-width:0;flex:1;text-align:left}",
  ".rd-set__item-name{font-size:13px;line-height:20px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
  ".rd-set__path{font-family:var(--ds-font-family-code);font-size:11px;line-height:16px;color:var(--rd-text-sub);word-break:break-all}",
  ".rd-set__badge{flex:none;display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:999px;font-size:11px;line-height:16px;color:var(--rd-text-sub);background:var(--rd-bg-muted)}",
  ".rd-set__badge--ok{color:var(--rd-ok);background:color-mix(in srgb,var(--rd-ok) 12%,transparent)}",
  ".rd-set__badge--warn{color:var(--rd-warn);background:color-mix(in srgb,var(--rd-warn) 12%,transparent)}",
  ".rd-set__badge--danger{color:var(--rd-danger);background:color-mix(in srgb,var(--rd-danger) 12%,transparent)}",
  "/* 多选行内的勾选用开关形态(track 胶囊 + thumb 圆点),原生 checkbox 保留但视觉隐藏 */",
  ".rd-set__switch{display:inline-flex;align-items:center;gap:8px;cursor:pointer}",
  ".rd-set__switch input[type=\"checkbox\"]{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip-path:inset(50%);border:0}",
  ".rd-set__switch__track{position:relative;flex:none;width:34px;height:19px;border-radius:999px;background:var(--rd-bg-muted);transition:background .15s ease}",
  ".rd-set__switch__thumb{position:absolute;top:3px;left:3px;width:13px;height:13px;border-radius:50%;background:var(--dsw-alias-bg-base);transition:transform .15s ease}",
  ".rd-set__switch input[type=\"checkbox\"]:checked + .rd-set__switch__track{background:var(--rd-accent)}",
  ".rd-set__switch input[type=\"checkbox\"]:checked + .rd-set__switch__track > .rd-set__switch__thumb{transform:translateX(15px)}",
  ".rd-set__switch input[type=\"checkbox\"]:focus-visible + .rd-set__switch__track{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}",
  ".rd-set__switch input[type=\"checkbox\"]:disabled + .rd-set__switch__track{opacity:.5}",
  ".rd-set__switch:hover .rd-set__switch__track{box-shadow:0 0 0 3px var(--rd-bg-muted)}",
  ".rd-set__empty{padding:16px 0;text-align:center;font-size:14px;line-height:22px;color:var(--rd-text-sub)}",
  ".rd-set__error{margin:0;font-size:13px;line-height:20px;color:var(--rd-text)}",
  ".rd-set__error::before{content:'';display:inline-block;width:6px;height:6px;margin-right:8px;border-radius:50%;background:var(--rd-danger);vertical-align:middle}",
  ".rd-set__notice{margin:0;font-size:13px;line-height:20px;color:var(--rd-warn)}",
  ".rd-set__entry{display:flex;align-items:center;justify-content:center;gap:6px;width:100%;height:28px;padding:0 8px;border:0;background:transparent;color:var(--rd-text-sub);font:inherit;font-size:12px;cursor:pointer}",
  ".rd-set__entry:hover{background:var(--rd-hover);color:var(--rd-text)}",
  "/* 入口挂在展开卡片的底栏里:与另外几个按钮同高,模态打开时保持按下的视觉 */",
  ".rd-float__foot .rd-set__entry{flex:none;width:auto;height:24px;padding:0 8px;border-radius:var(--rd-radius-sm);justify-content:center}",
  ".rd-float__foot .rd-set__entry:hover{background:var(--rd-hover)}",
  ".rd-float__foot .rd-set__entry[aria-expanded=\"true\"]{background:var(--rd-bg-muted);color:var(--rd-text)}",
  ".rd-set__health{display:flex;flex-wrap:wrap;gap:4px 12px;margin:0;padding:8px 16px;border-bottom:.5px solid var(--rd-border);font-size:11px;line-height:16px;color:var(--rd-text-dim)}",
  ".rd-set__health b{font-weight:600;color:var(--rd-text-sub)}",
  "/* 运行环境:kind 选择是一行分段控件,字段区按 kind 整体替换(不同 kind 的字段面不同,不并排铺开) */",
  ".rd-set__kinds{display:flex;flex-wrap:wrap;gap:4px}",
  ".rd-set__kinds .rd-set__btn{height:28px;padding:0 10px;font-size:12px}",
  ".rd-set__kinds .rd-set__btn[aria-pressed=\"true\"]{background:var(--rd-accent);border-color:var(--rd-accent);color:var(--dsw-alias-bg-base)}",
  "/* 运行配置项:配置树与表单在页面里同宽排布,行内操作按钮靠右 */",
  ".rd-set__group{display:grid;gap:2px}",
  ".rd-set__group-head{display:flex;align-items:center;gap:6px;min-height:30px;padding:0 8px;border-radius:var(--rd-radius-sm);background:var(--rd-bg-muted);color:var(--rd-text-sub);font-size:12px}",
  ".rd-set__group-head button{flex:1;min-width:0;text-align:left;font-size:12px}",
  ".rd-set__acts{display:flex;align-items:center;gap:2px;flex:none}",
  ".rd-set__search{display:flex;align-items:center;gap:6px;height:32px;padding:0 10px;border:1px solid var(--rd-border-strong);border-radius:var(--rd-radius-sm);background:var(--rd-bg)}",
  ".rd-set__search input{flex:1;min-width:0;height:26px;border:0;outline:0;background:none;color:var(--rd-text);font:inherit;font-size:13px}",
  ".rd-set__search:focus-within{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:0}",
  ".rd-set__form{display:grid;gap:10px}",
  ".rd-set__grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px}",
  ".rd-set__label{display:grid;gap:4px;min-width:0}",
  ".rd-set__label-text{font-size:12px;line-height:18px;color:var(--rd-text-sub)}",
  ".rd-set__label-hint{font-size:11px;line-height:16px;color:var(--rd-text-dim)}",
  ".rd-set__control{width:100%;height:32px;padding:0 8px;border:1px solid var(--rd-border-strong);border-radius:var(--rd-radius-sm);background:var(--rd-bg);color:var(--rd-text);font:inherit;font-size:13px}",
  ".rd-set__control:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:0}",
  ".rd-set__control--mono{font-family:var(--ds-font-family-code)}",
  "textarea.rd-set__control{height:auto;min-height:60px;padding:6px 8px;resize:vertical;line-height:20px}",
  ".rd-set__pair{display:grid;grid-template-columns:minmax(0,140px) minmax(0,1fr) auto;gap:4px;align-items:center}",
  "/* 删除确认:实心红底,与取消按钮拉开差别 */",
  ".rd-set__confirm{display:flex;align-items:center;gap:8px;padding:10px 12px;border-radius:var(--rd-radius-sm);background:var(--rd-danger-wash);font-size:13px;line-height:20px}",
  ".rd-set__confirm-text{flex:1;min-width:0}",
  ".rd-set__confirm .rd-set__btn--danger{background:var(--rd-danger);border-color:var(--rd-danger);color:var(--dsw-alias-bg-base)}",
  ".rd-set__confirm .rd-set__btn--danger:hover:not(:disabled){background:var(--rd-danger);opacity:.9}",
].join(String.fromCharCode(10))

// 样式注入:按 id 幂等复用,并始终补 data-plugin(宿主 rebuilt 时按标记整批清理)
function ensureSettingsStyle(documentLike) {
  const doc = documentLike ?? (typeof document === 'undefined' ? null : document)
  if (doc === null) return
  // 复用路径先读属性 schema 再补标记:属性可能被别处整批清掉,
  // 只在属性存在时才刷新值,才能保证"旧代残留"补得回来
  const existing = doc.getElementById(SETTINGS_STYLE_ID) ?? null
  if (existing !== null) {
    if (existing.textContent !== SETTINGS_CSS) existing.textContent = SETTINGS_CSS
    existing.setAttribute('data-plugin', SETTINGS_MODULE_ID)
    return
  }
  // 新建路径的两步分开写:真实 DOM 里改 id 会同步 attributes,替身节点不会,
  // 所以标记必须在 append 之前显式打上,别依赖 id 赋值顺带生效
  const style = doc.createElement('style')
  style.setAttribute('data-plugin', SETTINGS_MODULE_ID)
  style.id = SETTINGS_STYLE_ID
  style.textContent = SETTINGS_CSS
  doc.head.appendChild(style)
}

/**
 * 设置 REST 客户端。所有请求带 cookie(宿主会话),写请求补 JSON content-type——
 * 宿主薄闸门对写方法要求 JSON,漏了就是 400。
 * 配置接口与「运行」面共用同一批 REST:配置在设置页改完,悬浮球读到的是同一份磁盘配置。
 * @param options - { base, fetchImpl };base 缺省 /api/run-dashboard
 */
function createSettingsApi({ base = API_PREFIX, fetchImpl } = {}) {
  const call = async (path, init = {}) => {
    const doFetch = fetchImpl ?? (typeof fetch === 'function' ? fetch : null)
    if (doFetch === null) throw new Error('当前环境没有 fetch')
    const headers = { ...(init.headers ?? {}) }
    if (init.body !== undefined) headers['content-type'] = 'application/json'
    const response = await doFetch(base + path, { credentials: 'same-origin', ...init, headers })
    const text = await response.text()
    let body = null
    try { body = text === '' ? null : JSON.parse(text) } catch { body = text }
    if (!response.ok) {
      const error = new Error(body?.error?.message ?? "请求失败: " + response.status)
      error.status = response.status
      error.code = body?.error?.code ?? "http/" + response.status
      error.body = body
      throw error
    }
    return body
  }
  const idPath = (id) => "/configs/" + (encodeURIComponent(id))
  return {
    readHealth: () => call('/health'),
    readSettings: () => call('/settings'),
    writeSettings: (patch) => call('/settings', { method: 'POST', body: JSON.stringify(patch) }),
    readRuntimes: () => call('/runtimes'),
    detectRuntimes: () => call('/runtimes/detect?dryRun=1'),
    registerRuntime: (entry) => call('/runtimes', { method: 'POST', body: JSON.stringify(entry) }),
    removeRuntime: (kind, id) => call("/runtimes/" + (encodeURIComponent(kind)) + "/" + (encodeURIComponent(id)), {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
    }),
    clearHistory: () => call('/runs/history', { method: 'POST', body: '{}' }),
    // ---- 配置项:读 / 新建 / 改 / 删 / 复制 / 扫描 / 批量落盘 ----
    readConfigs: () => call('/configs'),
    createConfig: (configuration) => call('/configs', { method: 'POST', body: JSON.stringify({ configuration }) }),
    updateConfig: (id, configuration) => call(idPath(id), { method: 'PATCH', body: JSON.stringify({ configuration }) }),
    // DELETE 同样要带 JSON 体:宿主闸门的写方法只接受 application/json
    deleteConfig: (id) => call(idPath(id), { method: 'DELETE', body: '{}' }),
    duplicateConfig: (id) => call(idPath(id), { method: 'POST', body: '{}' }),
    scan: () => call('/scan', { method: 'POST', body: '{}' }),
    saveSuggestions: (suggestions) => call('/configs', { method: 'POST', body: JSON.stringify({ suggestions }) }),
    // ---- 运行环境:工具链可用性、发行版清单、镜像清单、远端主机连通性 ----
    readEnvironments: () => call('/environments'),
    readImages: (bin, host = '') => call('/environments/images?bin=' + encodeURIComponent(bin) + (host === '' ? '' : '&host=' + encodeURIComponent(host))),
    testHosts: (hosts) => call('/environments/test', { method: 'POST', body: JSON.stringify({ hosts }) }),
  }
}

// ---- 纯逻辑:设置项 ----

// 范围校验与宿主同源:不在前端另写一套上下限,直接读 /settings 的 limits。
// 越界的值原样提交(不夹取):服务端会以 settings/range 明确拒绝,静默改成边界值会让"我改了却没效果"无解
function SET_clampField(raw, limit) {
  const value = Number.parseInt(String(raw ?? ''), 10)
  if (!Number.isFinite(value)) return null
  return Math.min(limit.max, Math.max(limit.min, value))
}

// 字节数 → 人能读的尺寸:设置项按字节存,界面按 KiB/MiB 说
function SET_formatBytes(bytes) {
  const value = Number(bytes)
  if (!Number.isFinite(value) || value < 0) return '-'
  const kibi = 1024
  const mebi = kibi * kibi
  if (value >= mebi) return (Math.round((value / mebi) * 10) / 10) + " MiB"
  if (value >= kibi) return (Math.round((value / kibi) * 10) / 10) + " KiB"
  return value + " B"
}

// 运行配置分区要编辑的字段:文案、单位与区间全部来自服务端 limits,前端不复制字面量
function SET_settingsFieldList(limits) {
  // 服务端读失败时 limits 可能整个缺席,也可能个别项是 null(实测保存失败会把整块换成错误体),
  // 两种情况都退回 1-1 的占位区间,让这一页仍然渲染得出来
  const of = (key) => limits?.[key] ?? { min: 1, max: 1, default: 1 }
  return [
    Object.freeze({
      key: 'maxConcurrent',
      label: '全局实例上限',
      unit: '个',
      hint: "同时运行的服务数上限, " + (of('maxConcurrent').min) + "-" + (of('maxConcurrent').max),
    }),
    Object.freeze({
      key: 'instanceLimit',
      label: '单配置实例上限',
      unit: '个',
      hint: "同一配置最多几份实例, " + (of('instanceLimit').min) + "-" + (of('instanceLimit').max) + ";配置自身可覆盖",
    }),
    Object.freeze({
      key: 'logBufferBytes',
      label: '单实例日志缓冲',
      unit: '字节',
      hint: "每条实例在内存里保留的日志字节数, " + (SET_formatBytes(of('logBufferBytes').min)) + "-" + (SET_formatBytes(of('logBufferBytes').max)) + ";"
        + '改值只对之后新建的实例生效,已运行的实例保持原容量(中途换缓冲会丢已有日志)',
    }),
  ]
}

// 设置补丁:按字段表取出可提交的键,缺项不提交(部分更新),非法数字在这里变成错误而不是 NaN
function SET_settingsPatchOf(draft, fields) {
  const patch = {}
  for (const field of fields) {
    const raw = String(draft?.[field.key] ?? '').trim()
    if (raw === '') continue
    const value = Number.parseInt(raw, 10)
    if (!Number.isInteger(value)) return { ok: false, error: field.label + "必须是整数" }
    patch[field.key] = value
  }
  return { ok: true, value: patch }
}

// ---- 纯逻辑:运行环境 ----

// 表单初值:kind 缺省的本地环境;字段按 kind 从零开始,不让上一个 kind 的残留字段带过去
function SET_blankEnvironmentDraft(kind = SET_DEFAULT_ENV_KIND) {
  const fields = SET_KIND_FIELDS[kind] ?? SET_KIND_FIELDS[SET_DEFAULT_ENV_KIND]
  const draft = { kind, image: '', workdir: SET_DEFAULT_WORKDIR, memory: SET_DEFAULT_MEMORY, host: '', distro: '', user: '', cwd: '', volumes: [], ports: [], env: [] }
  // 只留当前 kind 的字段面,其余一律清空:切 kind 时旧字段不该跟着落盘
  const keep = new Set(fields)
  return Object.fromEntries(Object.entries(draft).map(([key, value]) => [key, key === 'kind' || keep.has(key) ? value : (Array.isArray(value) ? [] : '')]))
}

// 已存环境 → 表单草稿(编辑配置时回填)。kind 不在册的按本地处理,与服务端归一化同口径
function SET_environmentDraftOf(environment) {
  const kind = ENVIRONMENT_KINDS.includes(environment?.kind) ? environment.kind : SET_DEFAULT_ENV_KIND
  const base = SET_blankEnvironmentDraft(kind)
  if (environment === null || typeof environment !== 'object') return base
  return {
    ...base,
    image: SET_str(environment.image),
    workdir: SET_str(environment.workdir) || SET_DEFAULT_WORKDIR,
    memory: SET_str(environment.memory) || SET_DEFAULT_MEMORY,
    host: SET_str(environment.host),
    distro: SET_str(environment.distro),
    user: SET_str(environment.user),
    cwd: SET_str(environment.cwd),
    volumes: (Array.isArray(environment.volumes) ? environment.volumes : []).map((volume) => ({
      host: SET_str(volume?.host), container: SET_str(volume?.container), readonly: volume?.readonly === true,
    })),
    ports: (Array.isArray(environment.ports) ? environment.ports : []).map((port) => ({
      host: port?.host === undefined || port?.host === null ? '' : String(port.host),
      container: port?.container === undefined || port?.container === null ? '' : String(port.container),
    })),
    env: Object.entries(environment.env ?? {}).map(([key, value]) => ({ key, value: String(value) })),
  }
}

const SET_str = (value) => (typeof value === 'string' ? value : '')
const SET_nonEmpty = (value) => typeof value === 'string' && value.trim() !== ''

// 切换 kind:保留两个 kind 共有的字段,其余清空
function SET_switchEnvironmentKind(draft, kind) {
  const next = SET_blankEnvironmentDraft(kind)
  const keep = new Set(SET_KIND_FIELDS[kind] ?? [])
  for (const key of Object.keys(next)) {
    if (key === 'kind') continue
    if (!keep.has(key) || draft?.[key] === undefined) continue
    next[key] = draft[key]
  }
  return next
}

// 表单草稿 → 提交给 REST 的 environment。空字段一律不写(让服务端默认值生效),
// 不可见的 kind 专属字段也不写:本地环境不接受任何容器字段,写了会被服务端整条拒绝
function SET_environmentFromDraft(draft) {
  const kind = ENVIRONMENT_KINDS.includes(draft?.kind) ? draft.kind : SET_DEFAULT_ENV_KIND
  if (kind === SET_DEFAULT_ENV_KIND) return { kind }
  const fields = new Set(SET_KIND_FIELDS[kind])
  const entry = { kind }
  if (fields.has('host') && SET_nonEmpty(draft?.host)) entry.host = draft.host.trim()
  if (fields.has('image') && SET_nonEmpty(draft?.image)) entry.image = draft.image.trim()
  if (fields.has('workdir') && SET_nonEmpty(draft?.workdir)) entry.workdir = draft.workdir.trim()
  if (fields.has('memory') && SET_nonEmpty(draft?.memory)) entry.memory = draft.memory.trim()
  if (fields.has('distro') && SET_nonEmpty(draft?.distro)) entry.distro = draft.distro.trim()
  if (fields.has('user') && SET_nonEmpty(draft?.user)) entry.user = draft.user.trim()
  if (fields.has('cwd') && SET_nonEmpty(draft?.cwd)) entry.cwd = draft.cwd.trim()
  if (fields.has('volumes')) {
    const volumes = (Array.isArray(draft?.volumes) ? draft.volumes : [])
      .filter((volume) => SET_nonEmpty(volume?.host) || SET_nonEmpty(volume?.container))
      .map((volume) => ({ host: SET_str(volume.host).trim(), container: SET_str(volume.container).trim(), ...(volume.readonly === true ? { readonly: true } : {}) }))
    if (volumes.length > 0) entry.volumes = volumes
  }
  if (fields.has('ports')) {
    const ports = (Array.isArray(draft?.ports) ? draft.ports : [])
      .filter((port) => String(port?.host ?? '').trim() !== '' || String(port?.container ?? '').trim() !== '')
      .map((port) => ({ host: Number.parseInt(String(port.host), 10), container: Number.parseInt(String(port.container), 10) }))
    if (ports.length > 0) entry.ports = ports
  }
  if (fields.has('env')) {
    const env = {}
    for (const pair of Array.isArray(draft?.env) ? draft.env : []) {
      const key = SET_str(pair?.key).trim()
      if (key === '') continue
      env[key] = SET_str(pair?.value)
    }
    if (Object.keys(env).length > 0) entry.env = env
  }
  return entry
}

// 环境校验:只校验当前 kind 的字段面,与服务端 validateEnvironment 同口径(服务端仍是权威)
function SET_environmentErrorOf(draft) {
  const kind = ENVIRONMENT_KINDS.includes(draft?.kind) ? draft.kind : SET_DEFAULT_ENV_KIND
  const fields = new Set(SET_KIND_FIELDS[kind])
  const portOf = (value) => {
    const text = String(value ?? '').trim()
    return /^\d+$/u.test(text) && Number(text) > 0 && Number(text) <= 65535
  }
  if (fields.has('host')) {
    const host = SET_str(draft?.host).trim()
    if (host === '') return '远程 Docker 必须填写 ssh 主机地址'
    if (!SET_SSH_HOST_PATTERN.test(host)) return 'ssh 主机地址形如 user@server 或 ssh://user@server:端口'
  }
  if (fields.has('image') && !SET_nonEmpty(draft?.image)) return (SET_KIND_META[kind].label) + " 环境必须填写镜像"
  if (fields.has('workdir') && SET_nonEmpty(draft?.workdir) && !/^\/[^/]/u.test(SET_str(draft.workdir).trim())) return '容器工作目录必须是容器内绝对路径(如 /src)'
  if (fields.has('memory') && SET_nonEmpty(draft?.memory) && /\s/u.test(SET_str(draft.memory).trim())) return '内存限额不能含空白(如 400m / 2g)'
  if (fields.has('cwd') && SET_nonEmpty(draft?.cwd)) {
    const cwd = SET_str(draft.cwd).trim()
    if (/^[\\/]{2}/u.test(cwd)) return '发行版内路径不能是 UNC'
    if (!cwd.startsWith('/') && !/^[A-Za-z]:[\\/]/u.test(cwd)) return 'cwd 必须是发行版内绝对路径(/home/app)或 Windows 盘符路径(C:\\work)'
  }
  if (fields.has('volumes')) {
    for (const volume of Array.isArray(draft?.volumes) ? draft.volumes : []) {
      const host = SET_str(volume?.host).trim()
      const container = SET_str(volume?.container).trim()
      if (host === '' && container === '') continue
      if (host === '') return '挂载缺少宿主机路径'
      if (!/^\/[^/]/u.test(container)) return '挂载目标必须是容器内绝对路径'
    }
  }
  if (fields.has('ports')) {
    for (const port of Array.isArray(draft?.ports) ? draft.ports : []) {
      const host = String(port?.host ?? '').trim()
      const container = String(port?.container ?? '').trim()
      if (host === '' && container === '') continue
      if (!portOf(host) || !portOf(container)) return '端口取 1-65535 的整数'
    }
  }
  if (fields.has('env')) {
    for (const pair of Array.isArray(draft?.env) ? draft.env : []) {
      const key = SET_str(pair?.key).trim()
      const value = SET_str(pair?.value)
      if (key === '' && value === '') continue
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) return "环境变量名不合法: " + (key || '(空)')
    }
  }
  return ''
}

// 字段面:当前 kind 在这一格界面上要渲染哪些字段。kind 切换后字段跟着变,靠的就是这一张表
function SET_environmentFieldSpec(kind, { distros = [] } = {}) {
  const fields = new Set(SET_KIND_FIELDS[kind] ?? [])
  return [
    { key: 'host', label: 'ssh 主机', placeholder: 'user@host:22', shown: fields.has('host'), hint: 'ssh 目标;远端 docker 命令经它执行' },
    { key: 'image', label: '镜像', placeholder: 'node:22-alpine', shown: fields.has('image'), hint: '容器镜像,必须是本地或可拉取的完整名' },
    { key: 'workdir', label: '容器工作目录', placeholder: SET_DEFAULT_WORKDIR, shown: fields.has('workdir'), hint: '容器内绝对路径;未声明挂载时工作区挂到这里' },
    { key: 'memory', label: '内存限额', placeholder: SET_DEFAULT_MEMORY, shown: fields.has('memory'), hint: 'docker 的 --memory,如 400m / 2g' },
    { key: 'distro', label: '发行版', placeholder: 'Ubuntu', shown: fields.has('distro'), hint: 'wsl -l -q 里的名字;留空用默认发行版', options: distros },
    { key: 'user', label: '发行版用户', placeholder: 'root', shown: fields.has('user'), hint: '留空用发行版默认用户' },
    { key: 'cwd', label: '发行版内 cwd', placeholder: '/home/app', shown: fields.has('cwd'), hint: '留空用发行版默认目录;可写 Windows 盘符路径' },
  ].filter((field) => field.shown)
}

// 容器字段分组:挂载 / 端口 / 环境变量三项只在容器类 kind 出现
function SET_environmentLists(kind) {
  const fields = new Set(SET_KIND_FIELDS[kind] ?? [])
  return { volumes: fields.has('volumes'), ports: fields.has('ports'), env: fields.has('env') }
}

// 工具可用性 → 徽标:每一行说明"这个 kind 现在能不能跑",缺失时给出装什么
function SET_toolRows(tools) {
  const rows = []
  const one = (key, label, hint) => rows.push({ key, label, ok: tools?.[key] === true, hint: tools?.[key] === true ? '' : hint })
  one('wslc', 'wslc', '未找到 wslc:安装 WSL 后再试')
  one('wsl', 'wsl.exe', '未找到 wsl.exe:运行 wsl --install 安装 WSL')
  one('docker', 'docker CLI', '未找到 docker:本机 Docker 环境需要它')
  one('ssh', 'ssh', '未找到 ssh:远程 docker 环境需要 OpenSSH 客户端')
  const distros = Array.isArray(tools?.distros) ? tools.distros : []
  rows.push({ key: 'distros', label: '发行版', ok: distros.length > 0, hint: distros.length > 0 ? distros.join(' / ') : '一个发行版都没装' })
  return rows
}

// ---- 纯逻辑:运行库池 ----

// 探测结果按类型分组:面板上每一类一段,pending 勾选默认全选(用户点"登记"才落盘)
function groupDetected(detected) {
  const kinds = ['node', 'java', 'python', 'dotnet']
  return kinds.map((kind) => ({
    kind,
    entries: (Array.isArray(detected?.[kind]) ? detected[kind] : []).map((entry) => ({
      kind,
      // 探测结果没有 id:登记时按 kind + 版本主号生成,与宿主 mergeDetected 的命名口径一致
      id: kind + (String(entry.version ?? 'unknown').split('.')[0]),
      label: kind + " " + (entry.version ?? 'unknown'),
      path: entry.path,
      version: entry.version ?? null,
    })),
  })).filter((group) => group.entries.length > 0)
}

// 检测结果里已经登记过的条目:按路径比对(宿主也按路径判重)
function filterUnregistered(groups, pool) {
  const known = new Set()
  for (const kind of Object.keys(pool ?? {})) {
    for (const entry of pool[kind] ?? []) known.add(String(entry.path).toLowerCase())
  }
  return groups
    .map((group) => ({ ...group, entries: group.entries.filter((entry) => !known.has(String(entry.path).toLowerCase())) }))
    .filter((group) => group.entries.length > 0)
}

// 运行库池的扁平列表:[{ key, kind, id, label }]。池按类型分桶,这里展开供配置表单的下拉用
function SET_runtimeOptionsOf(pool) {
  if (pool === null || typeof pool !== 'object') return []
  const options = []
  for (const [kind, entries] of Object.entries(pool)) {
    if (!Array.isArray(entries)) continue
    for (const entry of entries) {
      if (typeof entry === 'string') {
        options.push({ key: kind + "/" + entry, kind, id: entry, label: entry + " (" + kind + ")" })
        continue
      }
      const id = String(entry?.id ?? entry?.name ?? '')
      if (id === '') continue
      const label = String(entry?.label ?? entry?.displayName ?? entry?.version ?? id)
      options.push({ key: kind + "/" + id, kind, id, label: label + " (" + kind + ")" })
    }
  }
  return options
}

// 运行历史条数:面板上只展示终态与前缀,这里给出可直接渲染的摘要
function summarizeRuns(runs) {
  const list = Array.isArray(runs) ? runs : []
  const terminal = list.filter((run) => ['stopped', 'failed', 'build_failed'].includes(run?.state))
  return { total: list.length, terminal: terminal.length, live: list.length - terminal.length }
}

// ---- 纯逻辑:配置项(原悬浮球侧的配置管理,整块迁到这里) ----

// 工程类型 → 中文名。扫描建议、配置树分组、编辑表单共用这一张表
const SET_KIND_ORDER = Object.freeze(['node', 'java', 'python', 'go', 'cargo', 'dotnet'])
const SET_KIND_LABEL = Object.freeze({
  node: 'Node.js', java: 'Java', python: 'Python', go: 'Go', cargo: 'Rust / Cargo', dotnet: '.NET', shell: 'Shell', other: '其他',
})
// 命令摘要一行最多多少个字符:再长就截断,完整命令留给编辑表单
const SET_COMMAND_SUMMARY_LIMIT = 72
// 删除确认的二次确认形态:真正的删除按钮只有在"确认删除"后被点亮
const SET_DELETE_CONFIRM_TEXT = '确认删除'

// 工程类型 → 中文名。扫描建议、配置树分组、编辑表单共用这一张表
function SET_kindLabelOf(kind) {
  return SET_KIND_LABEL[kind] ?? (typeof kind === 'string' && kind !== '' ? kind : '其他')
}

// 树分组的排序键:六类工程按固定顺序,自定义类型按名字排在后面,未分类垫底
function SET_kindOrderOf(kind) {
  const at = SET_KIND_ORDER.indexOf(kind)
  if (at >= 0) return at
  return typeof kind === 'string' && kind !== '' ? SET_KIND_ORDER.length + 1 : SET_KIND_ORDER.length
}

// 命令摘要:结构化命令拼成一行;整行 shellCommand 原样。超长按字符截断并加省略号
function SET_commandSummaryOf(run, limit = SET_COMMAND_SUMMARY_LIMIT) {
  if (run === null || typeof run !== 'object') return ''
  const raw = typeof run.shellCommand === 'string' && run.shellCommand !== ''
    ? run.shellCommand
    : [run.command ?? '', ...(Array.isArray(run.args) ? run.args : [])].join(' ').trim()
  if (raw.length <= limit) return raw
  return (raw.slice(0, limit - 1)) + "…"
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
    .map(([kind, items]) => ({ kind, label: SET_kindLabelOf(kind), items }))
    // 同一位次的类型按类型名排:六类工程的位次互不相同,所以固定顺序不被打破
    .sort((left, right) => SET_kindOrderOf(left.kind) - SET_kindOrderOf(right.kind) || left.kind.localeCompare(right.kind))
}

// 勾选登记表的键:同一条建议在面板里唯一可认的身份是 id(id 冲突的重复建议由扫描器去重)
const scanKeyOf = (suggestion) => String(suggestion?.id ?? '')
// 面板打开时的初始勾选:一律不勾(默认全不勾是硬要求),已存在的同名项也不勾
const initialScanSelection = () => new Set()
// 一条建议能不能勾:已存在(同名配置已落盘)的不可勾,面板里标为已存在
const isSelectable = (suggestion) => suggestion?.exists !== true && suggestion?.id !== undefined && suggestion?.id !== null

// 勾选 → 可提交的建议列表。保持扫描器给出的顺序,过滤掉不可勾项
function selectedSuggestions(suggestions, selection) {
  const chosen = selection instanceof Set ? selection : new Set(selection ?? [])
  return (Array.isArray(suggestions) ? suggestions : []).filter((item) => chosen.has(scanKeyOf(item)) && isSelectable(item))
}

// 勾选切换:不可勾项点了也不改(避免界面上没反应的沉默),返回新的集合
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
  const parts = ["扫描到 " + list.length + " 条建议", "已选 " + chosen]
  if (list.some((item) => item?.exists === true)) parts.push("已存在 " + (list.filter((item) => item.exists === true).length))
  const text = parts.join(' · ')
  return truncated ? text + " · 结果被截断, 建议缩小扫描范围" : text
}

// 配置树:按所属分组折叠,组内按分组排序键与名字排序。
// 分组优先用配置显式声明的 group,没声明时退回 type,都没有的进未分组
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
      group,
      label: group === '' ? '未分组' : SET_kindLabelOf(group),
      order: group === '' ? SET_KIND_ORDER.length + 2 : SET_kindOrderOf(group),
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
  const hit = (entry) => [entry?.name, entry?.id, SET_commandSummaryOf(entry?.run, SET_COMMAND_SUMMARY_LIMIT * 2)]
    .some((field) => String(field ?? '').toLowerCase().includes(needle))
  return groups
    .map((group) => ({ ...group, items: group.items.filter(hit) }))
    .filter((group) => group.items.length > 0)
}

// 折叠状态:默认按分组名记住是否展开,未记录的一律展开(新配置不该躲在折叠里)
const isGroupOpen = (open, group) => open?.[group] !== false

// 在折叠状态上翻转一组,返回新对象(不修改入参)。未记录视为展开,翻转即关闭
function toggleGroupOpen(open, group) {
  const next = { ...(open ?? {}) }
  next[group] = !isGroupOpen(open, group)
  return next
}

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

// 空白表单(IDEA 新建配置的初值):名称空、整行命令形态、cwd 走 ${workspace} 投影、常驻服务、本地环境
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
    environment: SET_blankEnvironmentDraft(),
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
    environment: SET_environmentDraftOf(entry.environment),
    buildEnabled: build !== null,
    build: {
      mode: buildForm.mode,
      command: buildForm.command,
      args: buildForm.args,
      shellCommand: buildForm.shellCommand,
      cwd: typeof build?.cwd === 'string' ? build.cwd : '',
      timeoutMs: build?.timeoutMs === undefined || build?.timeoutMs === null ? '' : String(build.timeoutMs),
      outputs: Array.isArray(build?.outputs) ? build.outputs.map((item) => String(item)) : [],
    },
    beforeRun: (Array.isArray(entry.beforeRun) ? entry.beforeRun : []).map((task) => ({
      name: String(task?.name ?? ''),
      mode: typeof task?.shellCommand === 'string' && task.shellCommand !== '' ? 'shell' : 'command',
      command: String(task?.command ?? ''),
      args: Array.isArray(task?.args) ? task.args.map((arg) => String(arg)) : [],
      shellCommand: String(task?.shellCommand ?? ''),
      cwd: String(task?.cwd ?? ''),
      timeoutMs: task?.timeoutMs === undefined || task?.timeoutMs === null ? '' : String(task.timeoutMs),
      continueOnError: task?.continueOnError === true,
    })),
  }
}

// 表单草稿 → 提交给 REST 的配置对象。空字段一律不写(让服务端默认值生效):
//   - 两种命令形态互斥,按 mode 只写一种;
//   - env 空键丢弃(用户点新增环境变量后留空是常态),键重复时后写的赢;
//   - instanceLimit 必须能解析成正整数,否则不写;
//   - build 开关关闭时不写 build;beforeRun 为空数组时不写;
//   - environment 按 kind 只写该 kind 的字段面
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
  // 本地环境只写 kind:服务端对 local 不接受任何容器字段与 wsl-bare 字段
  entry.environment = SET_environmentFromDraft(draft?.environment ?? SET_blankEnvironmentDraft())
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
// 服务端仍是唯一权威(保存时再校验一次),这里只为了避免点保存才报错的那一次往返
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
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) return "环境变量名不合法: " + key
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
    if (!filled) return "第 " + (index + 1) + " 条启动前任务缺少命令"
  }
  return SET_environmentErrorOf(draft?.environment ?? SET_blankEnvironmentDraft())
}

// 复制一条配置:换一个不与现有 id 冲突的新 id 与显示名,其余字段逐字保留
function duplicateDraftOf(configurations, entry) {
  const known = new Set((Array.isArray(configurations) ? configurations : []).map((item) => item?.id))
  const stem = String(entry?.id ?? 'config').replace(/-copy\d*$/u, '')
  let id = stem + "-copy"
  for (let n = 2; known.has(id); n += 1) id = stem + "-copy" + n
  const copyOrder = id === stem + "-copy" ? '' : " " + (id.slice(stem.length + 5))
  const draft = draftOfConfiguration(entry)
  return { ...draft, id, name: (entry?.name ?? entry?.id ?? id) + " (副本" + copyOrder + ")" }
}

// 保存后的提示文案:新建、改名、编辑三种结果的措辞分开,用户从提示就能确认动作生效
function savedTextOf(draft, previousId) {
  const verb = previousId === null || previousId === undefined ? '已新建配置' : previousId === draft?.id ? '已保存配置' : '已改名并保存'
  return verb + ": " + (draft?.name || draft?.id)
}

// ---- 组件(React 由调用方注入,本文件不自带 React) ----

/**
 * 快速浮层底部的设置入口。
 * @param props - { h, React, onOpen, active };h 是 createElement 包装(缺省用 React.createElement)
 */
function SET_SettingsEntryButton({ h, onOpen, active = false } = {}) {
  return h('button', {
    type: 'button',
    className: 'rd-set__entry',
    'data-action': 'settings',
    'aria-haspopup': 'dialog',
    'aria-expanded': active ? 'true' : 'false',
    title: '运行环境、运行配置与配置项',
    onClick: onOpen,
  }, h('span', { 'aria-hidden': 'true' }, '⚙'), h('span', null, '设置'))
}

// 开关控件:label > input[type=checkbox] + track > thumb,原生 checkbox 视觉隐藏
function SET_Switch({ create, checked, onChange, label, disabled, field }) {
  return create('label', { className: 'rd-set__switch' },
    create('input', {
      type: 'checkbox',
      checked: checked === true,
      disabled: disabled === true,
      'data-field': field,
      'aria-label': label,
      onChange: (event) => onChange(event.target.checked),
    }),
    create('span', { className: 'rd-set__switch__track', 'aria-hidden': 'true' }, create('span', { className: 'rd-set__switch__thumb' })),
    create('span', null, label))
}

// 单行输入:label 作为可见标签,data-field 供自动化定位
function SET_FieldInput({ create, label, value, onChange, placeholder, field, hint, mono, type }) {
  return create('label', { className: 'rd-set__label' },
    create('span', { className: 'rd-set__label-text' }, label),
    create('input', {
      className: "rd-set__control" + (mono === true ? ' rd-set__control--mono' : ''),
      type: type ?? 'text',
      value: value ?? '',
      placeholder: placeholder ?? '',
      'data-field': field,
      'aria-label': label,
      onChange: (event) => onChange(event.target.value),
    }),
    hint === undefined ? null : create('span', { className: 'rd-set__label-hint' }, hint))
}

// 键值对编辑(环境变量 / 容器端口 / 挂载):每行若干格 + 删除,末尾一个添加入口
function SET_PairEditor({ create, pairs, onChange, label, field, columns, blank, addText }) {
  const update = (index, patch) => {
    const next = pairs.slice()
    next[index] = { ...next[index], ...patch }
    onChange(next)
  }
  return create('div', { className: 'rd-set__label' },
    create('span', { className: 'rd-set__label-text' }, label),
    pairs.length === 0
      ? create('span', { className: 'rd-set__label-hint' }, '暂无, 按需添加')
      : pairs.map((pair, index) => create('div', { key: index, className: 'rd-set__pair', 'data-pair': String(index) },
        ...columns.map((column) => create('input', {
          key: column.key,
          className: 'rd-set__control rd-set__control--mono',
          value: pair?.[column.key] ?? '',
          placeholder: column.placeholder,
          'data-field': field + "-" + column.key + "-" + index,
          'aria-label': label + " " + column.label + " " + (index + 1),
          onChange: (event) => update(index, { [column.key]: event.target.value }),
        })),
        create('button', {
          type: 'button',
          className: 'rd-set__btn rd-set__btn--danger',
          'data-action': field + "-remove",
          'aria-label': "删除" + label + " " + (index + 1),
          onClick: () => onChange(pairs.filter((_, at) => at !== index)),
        }, '删'))),
    create('div', null, create('button', {
      type: 'button',
      className: 'rd-set__btn',
      'data-action': field + "-add",
      onClick: () => onChange([...pairs, blank()]),
    }, addText)))
}

// 命令形态:结构化(命令 + 参数)与整行命令互斥,mode 决定写哪一边
function SET_CommandFields({ create, draft, onChange, prefix, allowShell = true }) {
  const seg = (mode, label) => create('button', {
    type: 'button',
    className: "rd-set__btn" + (draft.mode === mode ? ' rd-set__btn--primary' : ''),
    'data-action': prefix + "-mode-" + mode,
    'aria-pressed': draft.mode === mode ? 'true' : 'false',
    onClick: () => onChange({ mode }),
  }, label)
  return create('div', { className: 'rd-set__form' },
    allowShell === true
      ? create('div', { className: 'rd-set__kinds' }, seg('command', '命令 + 参数'), seg('shell', '整行命令'))
      : null,
    draft.mode === 'shell'
      ? create('label', { className: 'rd-set__label' },
        create('span', { className: 'rd-set__label-text' }, '命令(整行)'),
        create('textarea', {
          className: 'rd-set__control rd-set__control--mono',
          value: draft.shellCommand ?? '',
          placeholder: '例: npm run dev -- --port 3000',
          'data-field': prefix + "-shell",
          'aria-label': '命令(整行)',
          onChange: (event) => onChange({ shellCommand: event.target.value }),
        }))
      : create('div', { className: 'rd-set__form' },
        create(SET_FieldInput, {
          create,
          label: '命令',
          value: draft.command ?? '',
          placeholder: '例: npm / java / ./gradlew',
          field: prefix + "-command",
          mono: true,
          onChange: (command) => onChange({ command }),
        }),
        create('label', { className: 'rd-set__label' },
          create('span', { className: 'rd-set__label-text' }, '参数(每行一个)'),
          create('textarea', {
            className: 'rd-set__control rd-set__control--mono',
            value: (draft.args ?? []).join(String.fromCharCode(10)),
            placeholder: "run" + (String.fromCharCode(10)) + "dev",
            'data-field': prefix + "-args",
            'aria-label': '参数(每行一个)',
            onChange: (event) => onChange({ args: arrayOfLines(event.target.value, { trim: false }) }),
          }))))
}

// 启动前任务:串行执行,可声明失败是否继续
function SET_BeforeRunEditor({ create, tasks, onChange }) {
  const update = (index, patch) => {
    const next = tasks.slice()
    next[index] = { ...next[index], ...patch }
    onChange(next)
  }
  return create('div', { className: 'rd-set__label' },
    create('span', { className: 'rd-set__label-text' }, '启动前任务(按顺序执行, 在编译之前)'),
    tasks.length === 0 ? create('span', { className: 'rd-set__label-hint' }, '暂无。需要先跑迁移/生成代码时再添加') : null,
    tasks.map((task, index) => create('div', { key: index, className: 'rd-set__group', 'data-before-task': String(index) },
      create('div', { className: 'rd-set__row' },
        create('span', { className: 'rd-set__row-label' }, "任务 " + (index + 1)),
        create('button', {
          type: 'button',
          className: 'rd-set__btn rd-set__btn--danger',
          'data-action': 'before-remove',
          'aria-label': "删除任务 " + (index + 1),
          onClick: () => onChange(tasks.filter((_, at) => at !== index)),
        }, '删除')),
      create(SET_FieldInput, {
        create,
        label: '任务名(可选)',
        value: task.name ?? '',
        field: "before-name-" + index,
        onChange: (name) => update(index, { name }),
      }),
      create(SET_CommandFields, {
        create,
        draft: { mode: task.mode ?? 'command', command: task.command ?? '', args: task.args ?? [], shellCommand: task.shellCommand ?? '' },
        prefix: "before-" + index,
        onChange: (patch) => update(index, patch),
      }),
      create('div', { className: 'rd-set__grid' },
        create(SET_FieldInput, {
          create,
          label: '工作目录',
          value: task.cwd ?? '',
          placeholder: '留空跟随配置 cwd',
          field: "before-cwd-" + index,
          mono: true,
          onChange: (cwd) => update(index, { cwd }),
        }),
        create(SET_FieldInput, {
          create,
          label: '超时(ms)',
          value: task.timeoutMs ?? '',
          placeholder: '120000',
          field: "before-timeout-" + index,
          type: 'number',
          onChange: (timeoutMs) => update(index, { timeoutMs }),
        })),
      create(SET_Switch, {
        create,
        checked: task.continueOnError === true,
        label: '失败也继续启动',
        field: "before-continue-" + index,
        onChange: (checked) => update(index, { continueOnError: checked }),
      }))),
    create('div', null, create('button', {
      type: 'button',
      className: 'rd-set__btn',
      'data-action': 'before-add',
      onClick: () => onChange([...tasks, { name: '', mode: 'command', command: '', args: [], shellCommand: '', cwd: '', timeoutMs: '', continueOnError: false }]),
    }, '+ 添加启动前任务')))
}

// 运行环境表单:kind 一行选,字段区只渲染当前 kind 的字段面。切换 kind 由调用方处理(字段整体换)
function SET_EnvironmentEditor({ create, draft, onChange, distros }) {
  const kind = ENVIRONMENT_KINDS.includes(draft?.kind) ? draft.kind : SET_DEFAULT_ENV_KIND
  const spec = SET_environmentFieldSpec(kind, { distros })
  const lists = SET_environmentLists(kind)
  const setEnv = (patch) => onChange({ ...draft, ...patch })
  return create('div', { className: 'rd-set__form', 'data-section': 'environment' },
    create('div', { className: 'rd-set__kinds', role: 'group', 'aria-label': '运行环境种类' },
      ...ENVIRONMENT_KINDS.map((item) => create('button', {
        key: item,
        type: 'button',
        className: 'rd-set__btn',
        'data-action': "env-kind-" + item,
        'aria-pressed': kind === item ? 'true' : 'false',
        onClick: () => onChange(SET_switchEnvironmentKind(draft, item)),
      }, SET_KIND_META[item].label))),
    create('p', { className: 'rd-set__hint', 'data-env-hint': kind }, SET_KIND_META[kind].hint),
    spec.length === 0 ? null : create('div', { className: 'rd-set__grid' }, ...spec.map((field) => (
      field.options === undefined || field.options.length === 0
        ? create(SET_FieldInput, {
          key: field.key,
          create,
          label: field.label,
          value: draft?.[field.key] ?? '',
          placeholder: field.placeholder,
          field: "env-" + field.key,
          hint: field.hint,
          mono: true,
          onChange: (value) => setEnv({ [field.key]: value }),
        })
        : create('label', { key: field.key, className: 'rd-set__label' },
          create('span', { className: 'rd-set__label-text' }, field.label),
          create('select', {
            className: 'rd-set__control',
            value: draft?.[field.key] ?? '',
            'data-field': "env-" + field.key,
            'aria-label': field.label,
            onChange: (event) => setEnv({ [field.key]: event.target.value }),
          },
          create('option', { value: '' }, '(默认发行版)'),
          ...field.options.map((option) => create('option', { key: option, value: option }, option))),
          create('span', { className: 'rd-set__label-hint' }, field.hint))))),
    lists.volumes
      ? create(SET_PairEditor, {
        create,
        pairs: draft?.volumes ?? [],
        label: '挂载(宿主机 → 容器)',
        field: 'env-volumes',
        addText: '+ 添加挂载',
        blank: () => ({ host: '', container: '', readonly: false }),
        columns: [{ key: 'host', label: '宿主机路径', placeholder: '${workspace}' }, { key: 'container', label: '容器路径', placeholder: '/src' }],
        onChange: (volumes) => setEnv({ volumes }),
      })
      : null,
    lists.ports
      ? create(SET_PairEditor, {
        create,
        pairs: draft?.ports ?? [],
        label: '端口(宿主 → 容器)',
        field: 'env-ports',
        addText: '+ 添加端口',
        blank: () => ({ host: '', container: '' }),
        columns: [{ key: 'host', label: '宿主端口', placeholder: '3000' }, { key: 'container', label: '容器端口', placeholder: '3000' }],
        onChange: (ports) => setEnv({ ports }),
      })
      : null,
    lists.env
      ? create(SET_PairEditor, {
        create,
        pairs: draft?.env ?? [],
        label: '容器环境变量',
        field: 'env-env',
        addText: '+ 添加环境变量',
        blank: () => ({ key: '', value: '' }),
        columns: [{ key: 'key', label: '名称', placeholder: 'NODE_ENV' }, { key: 'value', label: '值', placeholder: 'production' }],
        onChange: (env) => setEnv({ env }),
      })
      : null)
}

// 配置表单:字段与配置 schema 一一对应,校验错误就地显示在底栏上方
function SET_ConfigForm({ create, draft, onChange, onCancel, onSave, mode, error, busy, runtimeOptions, distros }) {
  const set = (patch) => onChange({ ...draft, ...patch })
  return create('div', { className: 'rd-set__form', 'data-section': 'form' },
    create('div', { className: 'rd-set__grid' },
      create(SET_FieldInput, { create, label: '名称', value: draft.name, placeholder: '显示名', field: 'cfg-name', onChange: (name) => set({ name }) }),
      create(SET_FieldInput, { create, label: 'id', value: draft.id, placeholder: 'run-demo', field: 'cfg-id', mono: true, onChange: (id) => set({ id }) }),
      create(SET_FieldInput, { create, label: '类型', value: draft.type, placeholder: 'node / java / go…', field: 'cfg-type', onChange: (type) => set({ type }) }),
      create(SET_FieldInput, { create, label: '分组', value: draft.group, placeholder: '缺省按类型分组', field: 'cfg-group', onChange: (group) => set({ group }) })),
    create(SET_CommandFields, { create, draft, prefix: 'cfg', onChange: (patch) => set(patch) }),
    create(SET_FieldInput, {
      create,
      label: '工作目录(cwd)',
      value: draft.cwd,
      placeholder: '${workspace}',
      field: 'cfg-cwd',
      mono: true,
      hint: '支持 ${workspace} / ${userHome} 变量, 留空视为 ${workspace}',
      onChange: (cwd) => set({ cwd }),
    }),
    create(SET_PairEditor, {
      create,
      pairs: draft.env ?? [],
      label: '环境变量',
      field: 'cfg-env',
      addText: '+ 添加',
      blank: () => ({ key: '', value: '' }),
      columns: [{ key: 'key', label: '名称', placeholder: 'NAME' }, { key: 'value', label: '值', placeholder: 'value' }],
      onChange: (env) => set({ env }),
    }),
    create('div', { className: 'rd-set__grid' },
      create('label', { className: 'rd-set__label' },
        create('span', { className: 'rd-set__label-text' }, '运行库'),
        create('select', {
          className: 'rd-set__control',
          value: draft.runtime ?? '',
          'data-field': 'cfg-runtime',
          'aria-label': '运行库',
          onChange: (event) => set({ runtime: event.target.value }),
        },
        create('option', { value: '' }, '(不指定, 用系统 PATH)'),
        ...(runtimeOptions ?? []).map((option) => create('option', { key: option.key, value: option.id }, option.label)))),
      create(SET_FieldInput, {
        create,
        label: '就绪正则',
        value: draft.readyPattern,
        placeholder: '例: Listening on',
        field: 'cfg-ready',
        mono: true,
        onChange: (readyPattern) => set({ readyPattern }),
      }),
      create(SET_FieldInput, {
        create,
        label: '实例上限',
        value: draft.instanceLimit ?? '',
        placeholder: '1',
        field: 'cfg-limit',
        type: 'number',
        onChange: (instanceLimit) => set({ instanceLimit }),
      })),
    create('div', { className: 'rd-set__row' },
      create(SET_Switch, { create, checked: draft.isService === true, label: '常驻服务', field: 'cfg-service', onChange: (checked) => set({ isService: checked }) }),
      create(SET_Switch, { create, checked: draft.buildEnabled === true, label: '先编译再运行', field: 'cfg-build-on', onChange: (checked) => set({ buildEnabled: checked }) })),
    // 运行环境:在配置里就地声明,字段按 kind 变
    create('div', { className: 'rd-set__card' },
      create('h3', null, '运行环境'),
      create('p', { className: 'rd-set__hint' }, '这条配置在哪跑;缺省本机。容器类的挂载、端口与内存只对该容器生效'),
      create(SET_EnvironmentEditor, {
        create,
        draft: draft.environment ?? SET_blankEnvironmentDraft(),
        distros,
        onChange: (environment) => set({ environment }),
      })),
    draft.buildEnabled === true
      ? create('div', { className: 'rd-set__card', 'data-section': 'build' },
        create('h3', null, '编译段'),
        create(SET_CommandFields, {
          create,
          draft: draft.build ?? { mode: 'command', command: '', args: [], shellCommand: '' },
          prefix: 'cfg-build',
          onChange: (patch) => set({ build: { ...(draft.build ?? {}), ...patch } }),
        }),
        create('div', { className: 'rd-set__grid' },
          create(SET_FieldInput, {
            create,
            label: '编译目录',
            value: draft.build?.cwd ?? '',
            placeholder: '留空跟随 cwd',
            field: 'cfg-build-cwd',
            mono: true,
            onChange: (cwd) => set({ build: { ...draft.build, cwd } }),
          }),
          create(SET_FieldInput, {
            create,
            label: '编译超时(ms)',
            value: draft.build?.timeoutMs ?? '',
            placeholder: '600000',
            field: 'cfg-build-timeout',
            type: 'number',
            onChange: (timeoutMs) => set({ build: { ...draft.build, timeoutMs } }),
          })),
        create(SET_FieldInput, {
          create,
          label: '产物(每行一个, 相对编译目录)',
          value: (draft.build?.outputs ?? []).join(String.fromCharCode(10)),
          placeholder: 'target/classes',
          field: 'cfg-build-outputs',
          mono: true,
          onChange: (outputs) => set({ build: { ...draft.build, outputs: arrayOfLines(outputs) } }),
        }))
      : null,
    create(SET_BeforeRunEditor, { create, tasks: draft.beforeRun ?? [], onChange: (beforeRun) => set({ beforeRun }) }),
    error === '' || error === undefined ? null : create('p', { className: 'rd-set__error', role: 'alert', 'data-form-error': '1' }, error),
    create('div', { className: 'rd-set__row' },
      create('span', { className: 'rd-set__row-desc' }, mode === 'edit' ? "编辑 " + draft.id : '新建配置'),
      create('div', { className: 'rd-set__field' },
        create('button', { type: 'button', className: 'rd-set__btn', 'data-action': 'form-cancel', onClick: onCancel }, '取消'),
        create('button', {
          type: 'button',
          className: 'rd-set__btn rd-set__btn--primary',
          'data-action': 'form-save',
          disabled: busy === true,
          onClick: onSave,
        }, busy === true ? '保存中…' : (mode === 'edit' ? '保存' : '创建')))))
}

// 删除确认:两步。点删除先进入确认态,再点才真删;取消不改数据
function SET_DeleteConfirm({ create, entry, onCancel, onConfirm, busy }) {
  return create('div', { className: 'rd-set__confirm', 'data-section': 'delete-confirm' },
    create('span', { className: 'rd-set__confirm-text' }, "删除配置「" + (entry?.name ?? entry?.id) + "」? 这一步不可撤销"),
    create('button', { type: 'button', className: 'rd-set__btn', 'data-action': 'delete-cancel', disabled: busy === true, onClick: onCancel }, '取消'),
    create('button', { type: 'button', className: 'rd-set__btn rd-set__btn--danger', 'data-action': 'delete-confirm', disabled: busy === true, onClick: onConfirm }, SET_DELETE_CONFIRM_TEXT))
}

// 配置树:按分组折叠,组内每条"名称 + 命令摘要"与编辑 / 复制 / 删除。启动不在这里做(那是悬浮球的职责)
function SET_ConfigTree({ create, tree, open, query, onQuery, onToggleGroup, onEdit, onDuplicate, onDelete, onNew, onScan, busy }) {
  return create('div', { className: 'rd-set__form', 'data-section': 'configs' },
    create('div', { className: 'rd-set__row' },
      create('label', { className: 'rd-set__search' },
        create('span', { 'aria-hidden': 'true' }, '⌕'),
        create('input', {
          type: 'search',
          value: query ?? '',
          placeholder: '搜索配置名 / id / 命令',
          'data-field': 'config-search',
          'aria-label': '搜索配置',
          onChange: (event) => onQuery(event.target.value),
        })),
      create('div', { className: 'rd-set__field' },
        create('button', { type: 'button', className: 'rd-set__btn rd-set__btn--primary', 'data-action': 'new-config', disabled: busy === true, onClick: onNew }, '+ 新建配置'),
        create('button', { type: 'button', className: 'rd-set__btn', 'data-action': 'scan', disabled: busy === true, onClick: onScan }, '⟳ 扫描'))),
    tree.length === 0
      ? create('div', { className: 'rd-set__empty' }, (query ?? '') === '' ? '还没有运行配置, 点「扫描」自动生成或手动新建' : '没有匹配的配置')
      : tree.map((group) => {
        const opened = isGroupOpen(open, group.group)
        return create('div', { key: group.group || '~', className: 'rd-set__group', 'data-group': group.group || '' },
          create('div', { className: 'rd-set__group-head' },
            create('button', {
              type: 'button',
              'data-group-toggle': group.group || '',
              'aria-expanded': opened ? 'true' : 'false',
              onClick: () => onToggleGroup(group.group),
            }, (opened ? '▾' : '▸') + " " + group.label),
            create('span', { className: 'rd-set__badge' }, String(group.items.length))),
          opened
            ? group.items.map((entry) => create('div', { key: entry.id, className: 'rd-set__item', 'data-config': entry.id },
              create('div', { className: 'rd-set__item-main' },
                create('span', { className: 'rd-set__item-name' }, entry.name ?? entry.id),
                create('span', { className: 'rd-set__path' }, (SET_commandSummaryOf(entry.run) || '(未声明命令)') + " · " + (SET_KIND_META[entry.environment?.kind]?.label ?? SET_KIND_META[SET_DEFAULT_ENV_KIND].label))),
              create('div', { className: 'rd-set__acts' },
                create('button', { type: 'button', className: 'rd-set__btn', 'aria-label': "编辑 " + entry.id, title: '编辑', 'data-action': 'edit-config', onClick: () => onEdit(entry) }, '编辑'),
                create('button', { type: 'button', className: 'rd-set__btn', 'aria-label': "复制 " + entry.id, title: '复制', 'data-action': 'duplicate-config', onClick: () => onDuplicate(entry) }, '复制'),
                create('button', { type: 'button', className: 'rd-set__btn rd-set__btn--danger', 'aria-label': "删除 " + entry.id, title: '删除', 'data-action': 'delete-config', onClick: () => onDelete(entry) }, '删除'))))
            : null)
      }))
}

// 扫描结果:按类型分组,默认全不勾,已存在的显示"已存在"且开关禁用
function SET_ScanPanel({ create, scan, selection, onToggle, onClose, onSave, onRescan, busy, error }) {
  const groups = groupSuggestions(scan.suggestions)
  const chosen = selectedSuggestions(scan.suggestions, selection)
  return create('div', { className: 'rd-set__form', 'data-section': 'scan' },
    create('p', { className: 'rd-set__hint', 'data-scan-summary': '1' }, scanSummaryText({ suggestions: scan.suggestions, selection, truncated: scan.truncated })),
    scan.workspace === '' ? null : create('p', { className: 'rd-set__hint rd-set__hint--dim' }, "扫描范围: " + scan.workspace),
    scan.suggestions.length === 0
      ? create('div', { className: 'rd-set__empty' }, '这个工作区里没有找到可运行的工程(需要 package.json / pom.xml / go.mod / Cargo.toml / *.csproj 等清单)')
      : groups.map((group) => create('div', { key: group.kind || '~', className: 'rd-set__group', 'data-scan-group': group.kind || '' },
        create('div', { className: 'rd-set__group-head' }, create('span', null, group.label + " · " + group.items.length)),
        ...group.items.map((item) => create('div', {
          key: scanKeyOf(item),
          className: 'rd-set__item',
          'data-scan-item': scanKeyOf(item),
          'data-exists': item.exists === true ? '1' : '0',
        },
        create('label', { className: 'rd-set__switch' },
          create('input', {
            type: 'checkbox',
            checked: selection.has(scanKeyOf(item)) && isSelectable(item),
            disabled: !isSelectable(item),
            'data-field': 'scan-check',
            'aria-label': "选择 " + (item.name ?? item.id),
            onChange: () => onToggle(item),
          }),
          create('span', { className: 'rd-set__switch__track', 'aria-hidden': 'true' }, create('span', { className: 'rd-set__switch__thumb' }))),
        create('div', { className: 'rd-set__item-main' },
          create('span', { className: 'rd-set__item-name' }, item.name ?? item.id),
          create('span', { className: 'rd-set__path' }, "命令: " + (SET_commandSummaryOf(item.run, SET_COMMAND_SUMMARY_LIMIT * 2) || '-')),
          create('span', { className: 'rd-set__path' }, "目录: " + (item.cwd ?? '-'))),
        item.exists === true ? create('span', { className: 'rd-set__badge' }, '已存在') : null)))),
    error === '' || error === undefined ? null : create('p', { className: 'rd-set__error', role: 'alert', 'data-scan-error': '1' }, error),
    create('div', { className: 'rd-set__row' },
      create('button', { type: 'button', className: 'rd-set__btn', 'data-action': 'scan-close', onClick: onClose }, '关闭'),
      create('div', { className: 'rd-set__field' },
        create('button', { type: 'button', className: 'rd-set__btn', 'data-action': 'scan-again', onClick: onRescan, disabled: busy === true }, '⟳ 重新扫描'),
        create('button', {
          type: 'button',
          className: 'rd-set__btn rd-set__btn--primary',
          'data-action': 'scan-save',
          disabled: busy === true || chosen.length === 0,
          onClick: onSave,
        }, busy === true ? '保存中…' : "保存选中的 " + chosen.length + " 条"))))
}

/**
 * 设置面板的内容:由调用方的 ModalShell 套进遮罩与 dialog 卡片里,
 * 因此这里既不带遮罩也不带 aria-modal(那一层由外壳承担)。
 *
 * 数据只有一份:配置项由本面板从 REST 读、写,再经 onDraftChange 把"正在编辑的草稿"报给宿主。
 * 悬浮球的「新建任务」据此列出可选配置 —— 两边不各自请求一份互相打架的列表。
 *
 * @param props - { h, React, api, runs, onDraftChange }
 *   - api:缺省 createSettingsApi()
 *   - runs:悬浮球当前的实例列表(数据分区展示历史摘要)
 *   - onDraftChange(draft|null):正在编辑的配置草稿或 null,宿主据此开/关「新建任务」
 */
function SET_SettingsPanel({ h, React, api, runs, onDraftChange } = {}) {
  const create = h
  const client = React.useMemo(() => api ?? createSettingsApi(), [api])
  const [tab, setTab] = React.useState(SETTINGS_TABS[0].key)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [health, setHealth] = React.useState(null)
  const [settings, setSettings] = React.useState(null)
  // 设置项草稿与配置表单草稿是两件事:前者是数字字符串,后者是一整份配置。共用一个 state 会让关表单把设置项一起清空
  const [settingsDraft, setSettingsDraft] = React.useState({})
  const [saving, setSaving] = React.useState(false)
  const [pool, setPool] = React.useState(null)
  const [detected, setDetected] = React.useState([])
  const [picked, setPicked] = React.useState({})
  const [busy, setBusy] = React.useState('')
  const [environments, setEnvironments] = React.useState(null)
  // 配置项:配置快照 + 面板内三态(tree / scan / form)+ 编辑对象与删除确认
  const [configs, setConfigs] = React.useState([])
  const [configPath, setConfigPath] = React.useState('')
  const [view, setView] = React.useState('tree')
  const [query, setQuery] = React.useState('')
  const [openGroups, setOpenGroups] = React.useState({})
  const [draft, setDraft] = React.useState(null)
  const [editingId, setEditingId] = React.useState(null)
  const [draftError, setDraftError] = React.useState('')
  const [pendingDelete, setPendingDelete] = React.useState(null)
  const [scan, setScan] = React.useState(null)
  const [selection, setSelection] = React.useState(() => initialScanSelection())
  const panelRef = React.useRef({})
  panelRef.current = { view, draft, editingId, scan, selection, configs, pendingDelete }

  // 草稿对外广播:宿主用它决定「新建任务」是否可用;卸载时收回,免得悬浮球停在一份过期的草稿上
  const notifyDraft = React.useCallback((next) => {
    if (typeof onDraftChange === 'function') onDraftChange(next)
  }, [onDraftChange])
  React.useEffect(() => () => {
    if (typeof onDraftChange === 'function') onDraftChange(null)
  }, [onDraftChange])

  // 配置快照:设置页保存后立刻重读,悬浮球随后一拍拿到同一份磁盘配置
  const loadConfigs = React.useCallback(async () => {
    const body = await client.readConfigs()
    setConfigs(Array.isArray(body?.configurations) ? body.configurations : [])
    setConfigPath(String(body?.path ?? ''))
  }, [client])

  const load = React.useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const [healthBody, settingsBody, poolBody, envBody] = await Promise.all([
        client.readHealth().catch(() => null),
        client.readSettings(),
        client.readRuntimes().catch(() => null),
        client.readEnvironments().catch(() => null),
      ])
      if (healthBody !== null) setHealth(healthBody)
      setSettings(settingsBody)
      setSettingsDraft(Object.fromEntries(SET_settingsFieldList(settingsBody?.limits).map((field) => [
        field.key,
        String(settingsBody?.settings?.[field.key] ?? ''),
      ])))
      if (poolBody !== null) setPool(poolBody?.pool ?? {})
      if (envBody !== null) setEnvironments(envBody)
      await loadConfigs().catch((cause) => setError(cause?.message ?? String(cause)))
    } catch (cause) {
      setError(cause?.message ?? String(cause))
    } finally {
      setLoading(false)
    }
  }, [client, loadConfigs])

  React.useEffect(() => { void load() }, [load])

  const saveSettings = async () => {
    if (settings === null) return
    const patch = SET_settingsPatchOf(settingsDraft, SET_settingsFieldList(settings.limits))
    if (!patch.ok) {
      setError(patch.error)
      return
    }
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const body = await client.writeSettings(patch.value)
      // 只取认得的字段:整块展开会把 active / limits / settings 一起抹成 undefined,
      // 下一帧读 active.maxConcurrent 就把整块 overlay 掀掉
      setSettings((prev) => ({
        ...prev,
        settings: body.settings ?? prev?.settings,
        defaults: body.defaults ?? prev?.defaults,
        active: body.active ?? prev?.active,
        applied: body.applied ?? prev?.applied,
        limits: body.limits ?? prev?.limits,
        file: body.file ?? prev?.file,
      }))
      setSettingsDraft(Object.fromEntries(SET_settingsFieldList((body.limits ?? settings?.limits)).map((field) => [field.key, String((body.settings ?? settings?.settings)?.[field.key] ?? '')])))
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
      for (const group of groups) for (const entry of group.entries) initial[entry.kind + "/" + entry.path] = true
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
      const chosen = detected.flatMap((group) => group.entries.filter((entry) => picked[entry.kind + "/" + entry.path] === true))
      for (const entry of chosen) {
        await client.registerRuntime({ kind: entry.kind, id: entry.id, path: entry.path, version: entry.version })
      }
      setDetected([])
      setPicked({})
      const body = await client.readRuntimes()
      setPool(body?.pool ?? {})
      setNotice("已登记 " + chosen.length + " 条")
    } catch (cause) {
      setError(cause?.message ?? String(cause))
    } finally {
      setBusy('')
    }
  }

  const removeRuntime = async (kind, id) => {
    setBusy("remove:" + kind + "/" + id)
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
      setNotice("已清空 " + (body?.cleared?.length ?? 0) + " 条历史记录")
    } catch (cause) {
      setError(cause?.message ?? String(cause))
    } finally {
      setBusy('')
    }
  }

  // ---- 配置项:新建 / 编辑 / 保存 / 复制 / 删除 / 扫描 ----
  const openCreate = () => {
    const next = blankConfigurationDraft()
    setView('form')
    setEditingId(null)
    setDraftError('')
    setError('')
    setPendingDelete(null)
    panelRef.current = { ...panelRef.current, view: 'form', draft: next, editingId: null }
    notifyDraft(next)
  }
  const openEdit = (entry) => {
    const next = draftOfConfiguration(entry)
    setView('form')
    setEditingId(entry.id)
    setDraft(next)
    setDraftError('')
    setError('')
    setPendingDelete(null)
    panelRef.current = { ...panelRef.current, view: 'form', draft: next, editingId: entry.id }
    notifyDraft(next)
  }
  const updateDraft = (next) => {
    setDraft(next)
    setDraftError(draftErrorOf(next))
    panelRef.current = { ...panelRef.current, draft: next }
    notifyDraft(next)
  }
  const closeForm = () => {
    setView('tree')
    setDraft(null)
    setEditingId(null)
    setDraftError('')
    panelRef.current = { ...panelRef.current, view: 'tree', draft: null, editingId: null }
    notifyDraft(null)
  }
  const saveDraft = async () => {
    const current = panelRef.current
    const form = current.draft
    if (form === null || form === undefined) return
    const invalid = draftErrorOf(form)
    if (invalid !== '') {
      setDraftError(invalid)
      return
    }
    const entry = configurationFromDraft(form)
    const previousId = current.editingId
    setBusy('save')
    setDraftError('')
    setError('')
    try {
      if (previousId === null || previousId === undefined) await client.createConfig(entry)
      else await client.updateConfig(previousId, entry)
      const body = await client.readConfigs()
      setConfigs(Array.isArray(body?.configurations) ? body.configurations : [])
      setConfigPath(String(body?.path ?? ''))
      setNotice(savedTextOf(form, previousId))
      closeForm()
    } catch (cause) {
      setDraftError("保存失败: " + (cause?.message ?? String(cause)))
    } finally {
      setBusy('')
    }
  }
  const duplicate = async (entry) => {
    setBusy('duplicate')
    setError('')
    try {
      const body = await client.duplicateConfig(entry.id)
      await loadConfigs()
      setNotice("已复制为 " + (body?.configuration?.id ?? ''))
    } catch (cause) {
      setError("复制失败: " + (cause?.message ?? String(cause)))
    } finally {
      setBusy('')
    }
  }
  const confirmDelete = async () => {
    const target = panelRef.current.pendingDelete
    if (target === null || target === undefined) return
    setBusy('delete')
    setError('')
    try {
      await client.deleteConfig(target.id)
      await loadConfigs()
      setNotice("已删除 " + (target.name ?? target.id))
      setPendingDelete(null)
      panelRef.current = { ...panelRef.current, pendingDelete: null }
    } catch (cause) {
      setError("删除失败: " + (cause?.message ?? String(cause)))
    } finally {
      setBusy('')
    }
  }
  const runScan = async () => {
    setBusy('scan')
    setError('')
    try {
      const body = await client.scan()
      setScan({
        suggestions: Array.isArray(body?.suggestions) ? body.suggestions : [],
        truncated: body?.truncated === true,
        workspace: body?.workspace ?? '',
      })
      setSelection(initialScanSelection())
      setView('scan')
      panelRef.current = { ...panelRef.current, view: 'scan' }
      notifyDraft(null)
    } catch (cause) {
      setScan({ suggestions: [], truncated: false, workspace: '' })
      setView('scan')
      setError(cause?.message ?? String(cause))
    } finally {
      setBusy('')
    }
  }
  const saveScan = async () => {
    const chosen = selectedSuggestions(panelRef.current.scan?.suggestions ?? [], panelRef.current.selection)
    if (chosen.length === 0) return
    setBusy('save-scan')
    setError('')
    try {
      const body = await client.saveSuggestions(chosen)
      const added = Array.isArray(body?.added) ? body.added : []
      const skipped = Array.isArray(body?.skipped) ? body.skipped : []
      setNotice('已保存 ' + added.length + ' 条配置' + (skipped.length > 0 ? ', 跳过 ' + skipped.length + ' 条已存在的' : ''))
      await loadConfigs()
      setView('tree')
      setScan(null)
      setSelection(initialScanSelection())
    } catch (cause) {
      setError("保存失败: " + (cause?.message ?? String(cause)))
    } finally {
      setBusy('')
    }
  }

  const tabBar = create('div', { className: 'rd-set__tabs', role: 'tablist', 'aria-label': '设置分区' },
    ...SETTINGS_TABS.map((item) => create('button', {
      key: item.key,
      type: 'button',
      role: 'tab',
      'data-tab': item.key,
      'aria-selected': tab === item.key ? 'true' : 'false',
      className: "rd-set__tab" + (tab === item.key ? ' rd-set__tab--on' : ''),
      onClick: () => setTab(item.key),
    }, item.label)))

  // 分区一:运行环境(工具链可用性 + 五种 kind 的字段面说明 + 远端主机连通性)
  const runtimesAll = SET_runtimeOptionsOf(pool ?? {})
  const environmentsPane = create(React.Fragment, null,
    create('div', { className: 'rd-set__card', 'data-section': 'env-kinds' },
      create('h3', null, '运行环境'),
      create('p', { className: 'rd-set__hint' }, '每条运行配置在「运行配置项」里选一种环境;同一种环境在不同配置里的镜像与挂载可以不同,这里给出每种环境要填哪些字段'),
      ...ENVIRONMENT_KINDS.map((kind) => create('div', { key: kind, className: 'rd-set__row', 'data-env-kind': kind },
        create('div', { className: 'rd-set__row-text' },
          create('span', { className: 'rd-set__row-label' }, SET_KIND_META[kind].label),
          create('span', { className: 'rd-set__row-desc' }, SET_KIND_META[kind].hint),
          create('span', { className: 'rd-set__row-desc' }, SET_KIND_FIELDS[kind].length === 0 ? '字段: 只用配置自己的命令' : "字段: " + (SET_KIND_FIELDS[kind].join(' / ')))))),
    create('div', { className: 'rd-set__card', 'data-section': 'env-tools' },
      create('h3', null, '工具链'),
      create('p', { className: 'rd-set__hint' }, '本机探测结果;缺失的工具只影响对应的环境,不影响本机环境'),
      ...SET_toolRows(environments?.tools ?? {}).map((row) => create('div', { key: row.key, className: 'rd-set__row', 'data-tool': row.key },
        create('div', { className: 'rd-set__row-text' },
          create('span', { className: 'rd-set__row-label' }, row.label),
          row.ok ? null : create('span', { className: 'rd-set__row-desc' }, row.hint)),
        create('span', { className: "rd-set__badge " + (row.ok ? 'rd-set__badge--ok' : 'rd-set__badge--warn') }, row.ok ? '可用' : '缺失'))),
      create('div', { className: 'rd-set__row' },
        create('span', { className: 'rd-set__row-desc' }, '探测只读,不改任何配置'),
        create('button', {
          type: 'button',
          className: 'rd-set__btn',
          'data-action': 'env-refresh',
          disabled: loading,
          onClick: () => {
            void client.readEnvironments()
              .then((body) => setEnvironments(body))
              .catch((cause) => setError(cause?.message ?? String(cause)))
          },
        }, '重新探测')))))

  // 分区二:运行配置(全局并发、单配置上限、日志缓冲)+ 运行库池
  const runtimeRows = (kind) => {
    const entries = Array.isArray(pool?.[kind]) ? pool[kind] : []
    if (entries.length === 0) return create('p', { className: 'rd-set__hint rd-set__hint--dim' }, '未登记')
    return create('div', { className: 'rd-set__list' }, ...entries.map((entry) => create('div', { key: kind + "/" + entry.id, className: 'rd-set__item', 'data-runtime': kind + "/" + entry.id },
      create('div', { className: 'rd-set__item-main' },
        create('span', { className: 'rd-set__item-name' }, (entry.label ?? entry.id) + (entry.version === null || entry.version === undefined ? '' : ' · ' + entry.version)),
        create('span', { className: 'rd-set__path' }, entry.path)),
      create('button', {
        type: 'button',
        className: 'rd-set__btn rd-set__btn--danger',
        disabled: busy !== '',
        title: '从运行库池注销',
        'aria-label': "注销 " + entry.id,
        onClick: () => void removeRuntime(kind, entry.id),
      }, '注销'))))
  }
  const detectBlock = detected.length === 0 ? null : create('div', { className: 'rd-set__card', 'data-block': 'detected' },
    create('h3', null, '探测到的运行库'),
    create('p', { className: 'rd-set__hint' }, '勾选后登记进运行库池,同一路径已登记的不再列出'),
    create('div', { className: 'rd-set__list' }, ...detected.flatMap((group) => group.entries.map((entry) => {
      const key = entry.kind + "/" + entry.path
      return create('label', { key, className: 'rd-set__item', 'data-detected': key },
        create('div', { className: 'rd-set__item-main' },
          create('span', { className: 'rd-set__item-name' }, entry.kind + " " + (entry.version ?? '')),
          create('span', { className: 'rd-set__path' }, entry.path)),
        create('span', { className: 'rd-set__switch' },
          create('input', {
            type: 'checkbox',
            checked: picked[key] === true,
            'aria-label': "登记 " + entry.path,
            onChange: (event) => {
              const checked = event.target.checked
              setPicked((prev) => ({ ...prev, [key]: checked }))
            },
          }),
          create('span', { className: 'rd-set__switch__track', 'aria-hidden': 'true' }, create('span', { className: 'rd-set__switch__thumb' }))))
    }))),
    create('div', { className: 'rd-set__row' }, create('span', null, ''),
      create('button', { type: 'button', className: 'rd-set__btn rd-set__btn--primary', disabled: busy !== '', onClick: () => void registerPicked() }, '登记所选')))

  // 数据缺省一律给空对象:设置在读失败时是 null,这里再按"有没有值"分支判断会漏掉字段映射那一步
  const settingsView = settings ?? {}
  const limitOf = (key) => settingsView.limits?.[key] ?? { min: 1, max: 1, default: 1 }
  const savedOf = (key) => settingsView.settings?.[key] ?? ''
  const activeOf = (key) => settingsView.active?.[key] ?? ''
  const draftOf = (key) => settingsDraft?.[key] ?? ''
  const runtimePane = settings === null ? create('p', { className: 'rd-set__hint' }, '设置读取失败,运行配置这一页暂时没有可改的项') : create(React.Fragment, null,
    create('div', { className: 'rd-set__card', 'data-section': 'settings' },
      create('h3', null, '运行配置'),
      ...SET_settingsFieldList(settingsView.limits).map((field) => create('div', { key: field.key, className: 'rd-set__row' },
        create('div', { className: 'rd-set__row-text' },
          create('span', { className: 'rd-set__row-label' }, field.label),
          create('span', { className: 'rd-set__row-desc' }, field.hint)),
        create('div', { className: 'rd-set__field' },
          create('input', {
            className: 'rd-set__input',
            type: 'number',
            min: limitOf(field.key).min,
            max: limitOf(field.key).max,
            value: draftOf(field.key),
            'data-field': field.key,
            'aria-label': field.label,
            onChange: (event) => {
              const value = event.target.value
              setSettingsDraft((prev) => ({ ...prev, [field.key]: value }))
            },
          }),
          create('span', { className: 'rd-set__unit' }, field.unit === '字节' ? SET_formatBytes(draftOf(field.key)) : field.unit)))),
      create('div', { className: 'rd-set__row' },
        create('div', { className: 'rd-set__row-text' },
          create('span', { className: 'rd-set__row-label', 'data-applied': settingsView.applied === true ? '1' : '0' }, settingsView.applied === true ? '当前生效值' : '尚未生效'),
          create('span', { className: 'rd-set__row-desc' }, "运行中: " + activeOf('maxConcurrent') + " / 已保存: " + savedOf('maxConcurrent'))),
        create('button', {
          type: 'button',
          className: 'rd-set__btn rd-set__btn--primary',
          'data-action': 'settings-save',
          disabled: saving,
          onClick: () => { void saveSettings() },
        }, saving ? '保存中…' : '保存'))),
    create('div', { className: 'rd-set__card', 'data-section': 'runtimes' },
      create('h3', null, '运行库池'),
      create('p', { className: 'rd-set__hint' }, '按 id 解析,解析不到就拒绝启动,不会回落 PATH'),
      ...['node', 'java', 'python', 'dotnet'].map((kind) => create('div', { key: kind, className: 'rd-set__row' },
        create('div', { className: 'rd-set__row-text' },
          create('span', { className: 'rd-set__row-label' }, kind),
          runtimeRows(kind)),
        create('span', { className: 'rd-set__badge' }, String((pool?.[kind] ?? []).length)))),
      create('p', { className: 'rd-set__hint rd-set__hint--dim' }, "已登记 " + runtimesAll.length + " 条"),
      create('div', { className: 'rd-set__row' }, create('span', null, ''),
        create('button', { type: 'button', className: 'rd-set__btn', 'data-action': 'settings-detect', disabled: busy !== '', onClick: () => void detect() }, busy === 'detect' ? '探测中…' : '探测本机'))),
    detectBlock)

  // 分区三:运行配置项(配置树 / 扫描 / 表单 / 删除确认)
  const distros = Array.isArray(environments?.distros) ? environments.distros : []
  const tree = filterConfigTree(groupConfigurations(configs), query)
  const configsPane = create(React.Fragment, null,
    view === 'form'
      ? create('div', { className: 'rd-set__card' },
        create('h3', null, editingId === null ? '新建运行配置' : "编辑配置 — " + editingId),
        create(SET_ConfigForm, {
          create,
          draft: draft ?? blankConfigurationDraft(),
          mode: editingId === null ? 'create' : 'edit',
          error: draftError,
          busy: busy === 'save',
          runtimeOptions: runtimesAll,
          distros,
          onChange: updateDraft,
          onCancel: closeForm,
          onSave: () => { void saveDraft() },
        }))
      : view === 'scan'
        ? create('div', { className: 'rd-set__card' },
          create('h3', null, '扫描结果 — 勾选后保存'),
          create(SET_ScanPanel, {
            create,
            scan: scan ?? { suggestions: [], truncated: false, workspace: '' },
            selection,
            busy: busy === 'save-scan',
            error: '',
            onToggle: (item) => setSelection((current) => toggleScanSelection(current, item)),
            onClose: () => setView('tree'),
            onRescan: () => { void runScan() },
            onSave: () => { void saveScan() },
          }))
        : create('div', { className: 'rd-set__card' },
          create(SET_ConfigTree, {
            create,
            tree,
            open: openGroups,
            query,
            busy: busy !== '',
            onQuery: setQuery,
            onToggleGroup: (group) => setOpenGroups((current) => toggleGroupOpen(current, group)),
            onEdit: openEdit,
            onDuplicate: (entry) => { void duplicate(entry) },
            onDelete: (entry) => {
              setPendingDelete(entry)
              panelRef.current = { ...panelRef.current, pendingDelete: entry }
            },
            onNew: openCreate,
            onScan: () => { void runScan() },
          }),
          pendingDelete === null ? null : create(SET_DeleteConfirm, {
            create,
            entry: pendingDelete,
            busy: busy === 'delete',
            onCancel: () => {
              setPendingDelete(null)
              panelRef.current = { ...panelRef.current, pendingDelete: null }
            },
            onConfirm: () => { void confirmDelete() },
          }),
          configPath === '' ? null : create('p', { className: 'rd-set__hint rd-set__hint--dim' }, "配置文件: " + configPath)))

  // 分区四:数据目录、运行历史、健康信息
  const history = summarizeRuns(runs)
  const dataPane = create(React.Fragment, null,
    create('div', { className: 'rd-set__card', 'data-section': 'data' },
      create('h3', null, '数据目录'),
      create('p', { className: 'rd-set__path' }, String(settingsView.file ?? '').replace(/[\\/][^\\/]*$/u, '')),
      create('p', { className: 'rd-set__hint' }, '缺省在宿主 home 下,可用环境变量 DSH_RUN_DASHBOARD_DATA_DIR 覆盖;设置文件与运行日志都落在这里')),
    create('div', { className: 'rd-set__card', 'data-section': 'history' },
      create('h3', null, '运行历史'),
      create('div', { className: 'rd-set__row' },
        create('div', { className: 'rd-set__row-text' },
          create('span', { className: 'rd-set__row-label' }, history.total + " 条记录"),
          create('span', { className: 'rd-set__row-desc' }, "已结束 " + history.terminal + " · 在跑或排队 " + history.live + ";清空只摘已结束的,落盘日志保留")),
        create('button', { type: 'button', className: 'rd-set__btn rd-set__btn--danger', disabled: busy !== '', onClick: () => void clearHistory() }, busy === 'history' ? '清空中…' : '清空历史'))))

  const paneOf = { environments: environmentsPane, runtime: runtimePane, configs: configsPane, data: dataPane }[tab]
  const healthText = health === null ? null : [
    health.platform === undefined ? null : ['平台', health.platform],
    health.workspace === undefined ? null : ['工作区', health.workspace],
    health.dataDir === undefined ? null : ['数据', health.dataDir],
  ].filter(Boolean)

  return create('div', { className: 'rd-set', 'data-slot': 'run-dashboard-settings' },
    // 标题与关闭按钮由模态外壳给,这里只保留一句说明,免得同一个模态出现两层表头
    create('p', { className: 'rd-set__note' }, '运行环境、运行配置与配置项都在这里改;悬浮球只管运行与查看'),
    healthText === null ? null : create('p', { className: 'rd-set__health', 'data-health': '1' },
      ...healthText.flatMap(([label, value]) => [create('span', { key: label }, create('b', null, label + " "), String(value))])),
    create('div', { className: 'rd-set__body' },
      tabBar,
      loading ? create('p', { className: 'rd-set__hint' }, '加载中…') : null,
      error === '' ? null : create('p', { className: 'rd-set__error', role: 'alert', 'data-settings-error': '1' }, error),
      notice === '' ? null : create('p', { className: 'rd-set__notice', role: 'status', 'data-settings-notice': '1' }, notice),
      loading ? null : paneOf))
}

  return {
    SETTINGS_TABS,
    SETTINGS_CSS,
    ensureSettingsStyle,
    createSettingsApi,
    SettingsEntryButton: SET_SettingsEntryButton,
    SettingsPanel: SET_SettingsPanel,
    // 悬浮球挑配置时要用命令摘要做 tooltip:设置模块已经是唯一实现,这里只把它递出去
    commandSummaryOf: SET_commandSummaryOf,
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
    // React、createElement 包装与两个顶层常量都由 factory 注入,段内不读外层词法作用域
    const settingsModule = settingsBuild(React, h, MODULE_ID, API_PREFIX)
    const { SettingsEntryButton, SettingsPanel, createSettingsApi, commandSummaryOf } = settingsModule
    // 设置页的数据层在这里实例化:镜像段内 get 不到模块顶层常量,默认基址必须从外层显式传进去,
    // 否则相对路径会让请求落到插件静态资源前缀上(实测 POST 到 /<包名>/configs 得 405)
    const settingsApi = createSettingsApi({ base: API_PREFIX })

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
      if (hours > 0) return hours + ':' + pad(minutes) + ':' + pad(seconds)
      if (minutes > 0) return minutes + ':' + pad(seconds)
      return seconds + 's'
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

    // ---- 纯逻辑:单容器形态 ----
    // 一个浮动根,两个形态互斥:球(collapsed)与展开卡片。展开卡片里再按 view 切两个视图:
    // 服务列表(runs)与某条实例的日志(log)。日志是展开态的子视图,不是第二扇窗

    // 偏好容错:坏字段逐项回落默认,不让一个坏条目拖垮整块界面。
    // 历史偏好里的多窗顺序只保留第一项——同时只开一条日志是单容器的不变式
    function normalizeFloatPref(raw) {
      const ids = Array.isArray(raw?.order) ? raw.order.filter((id) => typeof id === 'string' && id !== '') : []
      const order = [...new Set(ids)].slice(0, RUN_ORDER_LIMIT)
      const floatX = Number(raw?.floatX)
      const floatY = Number(raw?.floatY)
      return {
        order,
        autoScroll: raw?.autoScroll !== false,
        fontSize: Number.isFinite(raw?.fontSize) ? stepFontSize(raw.fontSize) : LOG_FONT_DEFAULT,
        float: Number.isFinite(floatX) && Number.isFinite(floatY) ? { x: floatX, y: floatY } : null,
      }
    }

    // 偏好原文 → 首帧形态。展开态要求"记着的实例还在列表里"由调用方在数据到位后复核,
    // 这里只做形状归一:历史遗留的 drawer 一律收成展开态
    function floatModeOf(raw) {
      if (raw?.mode === 'expanded' || raw?.mode === 'drawer') return 'expanded'
      if (raw?.mode === 'peek') return 'expanded'
      return FLOAT_MODES[0]
    }

    // 展开态内部看哪个视图:有记着的实例才进日志,否则就是服务列表
    function viewOf(openId) {
      return typeof openId === 'string' && openId !== '' ? VIEWS[1] : VIEWS[0]
    }

    // 把"展开态此刻该看哪条实例"收敛到一条:记着的那条不在列表里(重启换了新实例/超出历史保留)时,
    // 换成同 configId 的最新实例;再找不到就回服务列表,不把空日志面留在屏幕上
    function resolveOpenRun(openId, mode, runs) {
      if (mode !== 'expanded') return { view: VIEWS[0], runId: null }
      const wanted = typeof openId === 'string' && openId !== '' ? openId : null
      if (wanted === null) return { view: VIEWS[0], runId: null }
      const records = Array.isArray(runs) ? runs.map((run) => String(run?.id ?? '')) : []
      if (records.includes(wanted)) return { view: VIEWS[1], runId: wanted }
      const configId = wanted.split('#')[0]
      const newest = (Array.isArray(runs) ? runs : [])
        .filter((run) => typeof run?.id === 'string' && run.configId === configId && run.id.startsWith(configId + '#'))
        .sort((left, right) => (right?.createdAt ?? 0) - (left?.createdAt ?? 0))[0]
      return newest === undefined ? { view: VIEWS[0], runId: null } : { view: VIEWS[1], runId: newest.id }
    }

    // 球 → 展开卡片:卡片落在球的落点上,再按卡片尺寸夹进视口(球贴右下角时卡片向左上展开)。
    // 球的落点只有坐标,右缘要由尺寸算,所以宽度单独传。
    // 上下方向按球心决定:球在下半屏就向上长,免得卡片顶到视口底部被压成一条
    function expandPlacement({ ball, ballWidth, width, height, viewport, gap = FLOAT_GAP }) {
      if (!ball || !viewport || !(width > 0) || !(height > 0) || !(ballWidth > 0)) return null
      const below = ball.y + gap
      const above = ball.y - gap - height
      const fitsBelow = below + height <= viewport.height - FLOAT_MARGIN
      const raw = {
        x: ball.x + ballWidth - width,
        y: !fitsBelow && above >= FLOAT_MARGIN ? above : below,
      }
      return clampFloatPlacement({ x: raw.x, y: raw.y, width, height, viewport })
    }

    // ---- 纯逻辑:工具条(导出 / 搜索 / 字号) ----

    // 导出文件名里要替换掉的字符:文件系统不接受的那几个,外加空白
    const UNSAFE_FILE_CHARS = new RegExp('[\\\\/:*?"<>|\\s]+', 'gu')

    // 导出文件名:文件系统不接受的字符换成下划线,首尾的点与下划线去掉
    function exportFileName(run) {
      const raw = String(run?.name ?? run?.configId ?? run?.id ?? 'run')
      const safe = raw.replace(UNSAFE_FILE_CHARS, '_').replace(/^[._]+/u, '').replace(/[._]+$/u, '').slice(0, 80)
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

    // 日志行渲染:命中片段换成 mark,其余原样。只切一次,同一行的第一处命中先亮起来
    function highlightedLine(line, query) {
      return splitMatches(line, query).map((part, index) => (part.hit ? h('mark', { key: index }, part.text) : part.text))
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

    // ---- 纯逻辑:点击归属 ----
    // 某个屏幕点真正落在哪个元素上。被忽略的那一个元素要先从命中测试里摘掉:
    // 它不是候选(例如窗压住球时那颗看不见的球),它在该点的覆盖只能说明上面压着层。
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
    //   - env 空键丢弃(用户点新增环境变量后留空是常态),键重复时后写的赢;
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
    // 服务端仍是唯一权威(保存时再校验一次),这里只为了避免点保存才报错的那一次往返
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
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) return '环境变量名不合法: ' + key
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
        if (!filled) return '第 ' + (index + 1) + ' 条启动前任务缺少命令'
      }
      return ''
    }

    // 复制一条配置:换一个不与现有 id 冲突的新 id 与显示名,其余字段逐字保留
    function duplicateDraftOf(configurations, entry) {
      const known = new Set((Array.isArray(configurations) ? configurations : []).map((item) => item?.id))
      const stem = String(entry?.id ?? 'config').replace(/-copy\d*$/u, '')
      let id = stem + '-copy'
      for (let n = 2; known.has(id); n += 1) id = stem + '-copy' + n
      const copyOrder = id === stem + '-copy' ? '' : ' ' + id.slice(stem.length + 5)
      const draft = draftOfConfiguration(entry)
      return { ...draft, id, name: (entry?.name ?? entry?.id ?? id) + ' (副本' + copyOrder + ')' }
    }

    // 保存后的提示文案:新建、改名、编辑三种结果的措辞分开,用户从提示就能确认动作生效
    function savedTextOf(draft, previousId) {
      const verb = previousId === null || previousId === undefined ? '已新建配置' : previousId === draft?.id ? '已保存配置' : '已改名并保存'
      return verb + ': ' + (draft?.name || draft?.id)
    }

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
      // 在途请求:重复触发复用同一个 promise,调用方 await 它就能等到这次拉取真的落到快照上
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
        // 等待这次拉取落地再返回:重启等需要看新实例的动作必须在拿到新快照之后才能判定
        refresh: () => load(),
        dispose() {
          disposed = true
          if (timer !== null) clearInterval(timer)
          timer = null
          listeners.clear()
        },
      }
    }

    // 日志缓存:每个 run 一份已收到的最大字节游标与已渲染文本。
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

    // 一段文本里字节数不超过 skipBytes 的最长前缀对应的 UTF-16 长度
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
    // 游标留在已收到的最大字节位置,之后的帧接着它拼,不会把已清的内容再灌回来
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

    // 通知:有统一 toast 就走它,否则打到控制台(悬浮层内的提示条由调用方自己管)
    function notify(message) {
      if (typeof tools?.toast?.show === 'function') tools.toast.show(message)
      else console.info(LOG_TAG + message)
    }

    const dot = (state) => h('span', { className: 'rd-dot rd-dot--' + toneOf(state), 'aria-hidden': true })

    // ① 球:状态色 + 计数,兼作拖动把手;点一下把同一个浮动根展开成卡片
    function FloatBall({ summary, drag, style, pending, ballRef, onClick }) {
      const { tone, count, live } = summary
      // 字面文案要说清三件事:失败的数、在跑的数、以及点下去会发生什么
      const label = tone === 'idle'
        ? '没有实例在跑, 点击打开'
        : tone === 'danger'
          ? count + ' 个实例失败, ' + live + ' 个实例在跑, 点击打开'
          : live + ' 个实例在跑, 点击打开'
      return h('button', {
        type: 'button',
        // role 落在浮动根上:球与卡片是同一个元素的两个形态,无障碍树里只有它一个
        className: 'rd-float rd-float--ball rd-float--' + tone + (pending ? ' rd-float--pending' : ''),
        style: { left: style.x + 'px', top: style.y + 'px' },
        ref: ballRef,
        'aria-label': '运行看板: ' + label,
        'aria-expanded': 'false',
        title: '运行看板 · ' + label.split(', 点击打开')[0],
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

    // 展开态头部:返回(只在日志子视图出现)+ 标题 + 服务计数 + 设置 / 收起 / 关闭
    function FloatHeader({ view, runName, total, concurrency, settingsOpen, onBack, onSettings, onCollapse, onClose }) {
      const title = view === 'log' ? (runName ?? '日志') : '运行看板'
      const count = view === 'log' ? null : String(total)
      return h('div', { className: 'rd-float__head' },
        view === 'log' ? h('button', { type: 'button', className: 'rd-btn rd-btn--icon rd-float__back', 'data-action': 'back', 'aria-label': '返回服务列表', title: '返回服务列表', onClick: onBack }, '‹') : null,
        h('span', { className: 'rd-float__title', title }, title),
        count === null ? null : h('span', { className: 'rd-float__count', 'data-count': count }, count),
        concurrency?.queued > 0 ? h('span', { className: 'rd-float__count' }, '排队 ' + concurrency.queued) : null,
        concurrency ? h('span', { className: 'rd-float__count', title: '运行中的实例 / 并发上限' }, concurrency.running + '/' + concurrency.limit) : null,
        h('div', { className: 'rd-float__tools' },
          h(SettingsEntryButton, { h, onOpen: onSettings, active: settingsOpen }),
          h('button', { type: 'button', className: 'rd-btn rd-btn--icon', 'data-action': 'collapse', 'aria-label': '收起为悬浮球', title: '收起为悬浮球', onClick: onCollapse }, '▾'),
          h('button', { type: 'button', className: 'rd-btn rd-btn--icon', 'data-action': 'close-float', 'aria-label': '关闭运行看板', title: '关闭', onClick: onClose }, '✕')))
    }

    // 展开态的主体之一:服务列表。每行名称 + 状态点 + 时长 + 启停,点名称进这条实例的日志
    function FloatRuns({ runs, emptyText, now, onOpen, onToggle }) {
      const ordered = orderRuns(runs)
      if (ordered.length === 0) return h('div', { className: 'rd-float__view' }, h('div', { className: 'rd-runs' }, h('div', { className: 'rd-runs__empty', 'data-empty': '1' }, emptyText)))
      return h('div', { className: 'rd-float__view' },
        h('div', { className: 'rd-runs', role: 'list', 'aria-label': '服务列表' }, ...ordered.map((run) => {
          const alive = ALIVE_STATES.includes(run.state)
          const name = run.name ?? run.configId
          return h('div', { key: run.id, className: 'rd-runs__row', role: 'listitem', 'data-run': run.id },
            h('button', {
              type: 'button',
              className: 'rd-runs__open',
              'data-action': 'open-log',
              title: name + ' · ' + (STATE_TEXT[run.state] ?? run.state) + ' · 点击查看日志',
              onClick: () => onOpen(run.id),
            },
            dot(run.state),
            h('span', { className: 'rd-runs__name' }, name),
            h('span', { className: 'rd-runs__dur' }, formatDuration(durationOfRun(run, now)))),
            h('button', {
              type: 'button',
              className: 'rd-btn rd-btn--icon' + (alive ? ' rd-btn--on' : ''),
              'data-action': alive ? 'stop-run' : 'start-run',
              'aria-label': alive ? '停止 ' + name : '启动 ' + name,
              title: alive ? '停止' : '启动',
              onClick: () => onToggle(run),
            }, alive ? '■' : '▶'))
        })))
    }

    // 当前命中行的选择器:命中跳转只管这一条,标记由渲染时写在 data-rd-current 上
    const CURRENT_HIT_QUERY = '[data-rd-current]'

    // 展开态的主体之二:日志子视图。实例切换器 + 工具条(停止 / 重启 / 清空 / 导出 /
    // 搜索上下跳 / 自动滚动 / 字号)+ 日志体。切换实例只换一份正文,不新增容器
    function FloatLog({
      runs, runId, text, autoScroll, query, hit, fontSize, now,
      onSelect, onToggle, onRestart, onClear, onExport, onAutoScroll, onQuery, onHit, onFont,
    }) {
      const logRef = React.useRef(null)
      const run = runs.find((entry) => entry.id === runId) ?? null
      const body = text ?? ''
      const lines = React.useMemo(() => (body === '' ? [] : body.split('\n')), [body])
      // 命中行号表:搜索、跳转与命中计数共用这一份
      const hits = React.useMemo(() => searchLog(lines, query).rows, [lines, query])
      // 跳转到当前命中期间挂起吸底:否则日志一刷就把视图拽回底部,跳过去的位置立刻丢掉
      const hitLine = hit >= 0 && hit < hits.length ? hits[hit] : -1
      const followSuspended = hitLine >= 0
      // 吸底:只有用户没把日志滚上去时才跟着尾巴走;开关关掉或已经被拖离底部即不跟
      React.useLayoutEffect(() => {
        const element = logRef.current
        if (element === null || autoScroll !== true || followSuspended) return
        const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 4
        if (!atBottom) return
        element.scrollTop = element.scrollHeight
      }, [lines.length, autoScroll, followSuspended, runId])
      // 跳转到第几条命中:命中行滚动到日志体中上部,并打上当前命中的标记
      React.useLayoutEffect(() => {
        if (!followSuspended) return
        const element = logRef.current
        const target = element?.querySelector(CURRENT_HIT_QUERY)
        if (element === null || target === null || target === undefined) return
        element.scrollTop = Math.max(0, target.offsetTop - element.clientHeight / 3)
      }, [hit, hits.length, query, followSuspended, runId])
      const alive = run !== null && ALIVE_STATES.includes(run.state)
      const name = run?.name ?? run?.configId ?? runId
      // 工具条按钮:props 先展开再落基础类名,调用方追加的类不能把 rd-btn 的尺寸口径顶掉
      const barButton = (props, text) => h('button', {
        ...props,
        type: 'button',
        className: 'rd-btn' + (props.className === undefined ? '' : ' ' + props.className),
      }, text)
      return h('div', { className: 'rd-log', 'data-run-view': runId },
        // 实例切换器:实例多于一个时才出现,切换只换正文
        runs.length > 1
          ? h('div', { className: 'rd-log__tabs', role: 'tablist', 'aria-label': '切换实例' }, ...runs.map((entry) => h('button', {
            key: entry.id,
            type: 'button',
            role: 'tab',
            className: 'rd-log__tab' + (entry.id === runId ? ' rd-log__tab--on' : ''),
            'data-run-tab': entry.id,
            'aria-selected': entry.id === runId ? 'true' : 'false',
            onClick: () => onSelect(entry.id),
          }, dot(entry.state), h('span', null, entry.name ?? entry.configId))))
          : null,
        h('div', { className: 'rd-log__bar' },
          barButton({ label: '停止', 'data-action': 'stop-run', disabled: !alive, onClick: run === null ? null : () => onToggle(run) }, '停止'),
          barButton({ label: '重启', 'data-action': 'restart', onClick: run === null ? null : () => onRestart(run) }, '重启'),
          barButton({ label: '清空', 'data-action': 'clear-log', onClick: run === null ? null : () => onClear(run) }, '清空'),
          barButton({ label: '导出', 'data-action': 'export-log', onClick: run === null ? null : () => onExport(run) }, '导出'),
          h('label', { className: 'rd-log__search' },
            h('span', { 'aria-hidden': true }, '⌕'),
            h('input', {
              type: 'search',
              value: query,
              placeholder: '搜索日志',
              'data-field': 'log-search',
              'aria-label': '搜索日志',
              onChange: (event) => onQuery(event.target.value),
              onKeyDown: (event) => {
                if (event.key !== 'Enter') return
                event.preventDefault()
                onHit(event.shiftKey ? -1 : 1)
              },
            }),
            query !== '' ? h('span', { className: 'rd-log__hit' }, String(hits.length)) : null),
          barButton({ className: 'rd-btn--icon', label: '上一处命中', 'data-action': 'hit-prev', disabled: hits.length === 0, onClick: () => onHit(-1) }, '↑'),
          barButton({ className: 'rd-btn--icon', label: '下一处命中', 'data-action': 'hit-next', disabled: hits.length === 0, onClick: () => onHit(1) }, '↓'),
          h('label', { className: 'rd-switch' },
            h('input', { type: 'checkbox', checked: autoScroll === true, 'data-field': 'auto-scroll', 'aria-label': '自动滚动', onChange: (event) => onAutoScroll(event.target.checked) }),
            h('span', { className: 'rd-switch__track' }, h('span', { className: 'rd-switch__thumb' })),
            h('span', null, '自动滚动')),
          h('span', { className: 'rd-font' },
            barButton({ className: 'rd-btn--icon', label: '字号变小', 'data-action': 'font-smaller', onClick: () => onFont(-1) }, 'A-'),
            barButton({ className: 'rd-btn--icon', label: '字号变大', 'data-action': 'font-larger', onClick: () => onFont(1) }, 'A+'))),
        h('pre', {
          className: 'rd-log__body',
          ref: logRef,
          'data-font-size': fontSize,
          'aria-label': name + ' 的日志',
          style: { fontSize: LOG_FONT_STEPS[fontSize] + 'px', lineHeight: Math.round(LOG_FONT_STEPS[fontSize] * 1.45) + 'px' },
        },
        lines.length === 0
          ? h('span', { className: 'rd-log__empty' }, '暂无输出')
          : lines.map((line, index) => h('span', {
            key: index,
            className: 'rd-log__line',
            'data-rd-current': hitLine === index ? '1' : undefined,
          }, highlightedLine(line, query), '\n'))),
        run === null ? h('div', { className: 'rd-modal__empty' }, RUN_GONE_TEXT) : null,
        h('div', { className: 'rd-log__bar' },
          h('span', { className: 'rd-log__hit', 'data-state': run?.state }, STATE_TEXT[run?.state] ?? (run === null ? '' : String(run.state))),
          run === null ? null : h('span', { className: 'rd-log__hit' }, formatDuration(durationOfRun(run, now)))))
    }

    // 展开态底栏:新建任务 / 已保存配置的启动入口。配置本身在设置页里改,这里不做任何编辑
    // pickerOpen 为真时底栏换成候选列表的取消/启动:底栏永远只属于卡片,不进滚动区
    function FloatFoot({ busy, hasDraft, draftName, onCreate, onStartDraft, onPicker, pickerOpen, pickedId, onPickCancel, onPickStart }) {
      if (pickerOpen === true) {
        return h('div', { className: 'rd-float__foot' },
          h('button', { type: 'button', className: 'rd-btn', 'data-action': 'picker-close', onClick: onPickCancel }, '取消'),
          h('button', { type: 'button', className: 'rd-btn rd-btn--primary', 'data-action': 'picker-start', disabled: pickedId === '', onClick: onPickStart }, '启动'),
          h('span', { className: 'rd-float__spacer' }))
      }
      return h('div', { className: 'rd-float__foot' },
        h('button', { type: 'button', className: 'rd-btn rd-btn--primary', 'data-action': 'new-task', disabled: busy === true, onClick: onCreate }, '+ 新建任务'),
        // 设置页正在编辑一份可启动的草稿时才出现:它有 id 与命令,能直接跑
        hasDraft
          ? h('button', {
            type: 'button',
            className: 'rd-btn',
            'data-action': 'start-draft',
            disabled: busy === true,
            title: '保存并启动: ' + (draftName ?? ''),
            onClick: onStartDraft,
          }, '▶ 启动草稿')
          : null,
        h('button', { type: 'button', className: 'rd-btn', 'data-action': 'pick-config', disabled: busy === true, onClick: onPicker }, '已有配置'),
        h('span', { className: 'rd-float__spacer' }))
    }

    // 候选列表:从已保存的配置里挑一条启动。这里只读 id 与名字,命令摘要用于辨认
    // 只负责滚动内容:底栏归外层的 FloatFoot,否则会被 rd-pick 的 max-height 当成滚动内容裁掉
    function FloatPicker({ candidates, pickedId, onPick }) {
      const total = (candidates ?? []).length
      return h('div', { className: 'rd-pick', 'data-section': 'picker' },
        h('div', { className: 'rd-pick__head' },
          h('span', null, '启动已有配置'),
          total > 0 ? h('span', { className: 'rd-pick__count' }, String(total)) : null),
        candidates === null
          ? h('div', { className: 'rd-pick__empty' }, '加载中…')
          : total === 0
            ? h('div', { className: 'rd-pick__empty' }, '还没有配置。到设置页的「运行配置项」里新建或扫描导入')
            : h('div', { className: 'rd-pick__list', role: 'listbox', 'aria-label': '运行配置' }, ...candidates.map((entry) => h('button', {
              key: entry.id,
              type: 'button',
              role: 'option',
              className: 'rd-pick__item' + (entry.id === pickedId ? ' rd-pick__item--on' : ''),
              'aria-selected': entry.id === pickedId ? 'true' : 'false',
              'data-config': entry.id,
              title: commandSummaryOf(entry.run),
              onClick: () => onPick(entry.id),
            }, h('span', { className: 'rd-pick__name' }, entry.name ?? entry.id)))))
    }

    function ModalShell({ scope, title, wide, busy, onClose, children }) {
      const cardRef = React.useRef(null)
      const restoreRef = React.useRef(null)
      const closeRef = React.useRef(onClose)
      closeRef.current = onClose
      React.useEffect(() => {
        restoreRef.current = typeof document === 'undefined' ? null : document.activeElement
        // 卡片挂载后把焦点移进来:aria-modal 的焦点困住从这里起算
        const frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => cardRef.current?.focus?.({ preventScroll: true })) : null
        return () => {
          if (frame !== null) cancelAnimationFrame(frame)
          restoreRef.current?.focus?.({ preventScroll: true })
        }
      }, [])
      React.useEffect(() => {
        const listener = (event) => {
          if (event.key === 'Escape') {
            // 只关这一层:拦在捕获阶段并停止传播,免得宿主的 Esc 处理把下层界面一起收掉
            event.preventDefault()
            event.stopPropagation()
            closeRef.current()
            return
          }
          if (event.key !== 'Tab') return
          const card = cardRef.current
          if (card === null || card === undefined) return
          const focusables = [...card.querySelectorAll(FOCUSABLE_QUERY)]
            .filter((node) => node.disabled !== true && node.offsetParent !== null)
          if (focusables.length === 0) return
          const first = focusables[0]
          const last = focusables[focusables.length - 1]
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault()
            last.focus()
            return
          }
          if (!event.shiftKey && (document.activeElement === last || document.activeElement === card)) {
            event.preventDefault()
            first.focus()
          }
        }
        document.addEventListener('keydown', listener, true)
        return () => document.removeEventListener('keydown', listener, true)
      }, [])
      const meta = MODALS[scope] ?? MODALS.settings
      return h('div', {
        className: 'rd-modal',
        'data-modal': scope,
        'data-scrim': '1',
        // 遮罩自身接指针:命中测试确认是遮罩本身才关,卡片内的点击一律不关
        onPointerDown: (event) => {
          if (event.target !== event.currentTarget) return
          if (elementAtPoint(event.clientX, event.clientY) !== event.currentTarget) return
          onClose()
        },
      },
      h('div', {
        className: 'rd-modal__card' + (wide ? ' rd-modal__card--wide' : ''),
        role: 'dialog',
        'aria-modal': 'true',
        'aria-busy': busy === true ? 'true' : 'false',
        'aria-label': title ?? meta.label,
        tabIndex: -1,
        'data-scope': scope,
        [PANEL_MARK.field]: PANEL_MARK.name,
        onPointerDown: (event) => event.stopPropagation(),
      },
      h('div', { className: 'rd-modal__head' },
        h('span', { className: 'rd-modal__title' }, title ?? meta.title),
        h('button', { type: 'button', className: 'rd-btn rd-btn--icon', 'data-action': PANEL_MARK.close, 'aria-label': '关闭', title: '关闭', onClick: onClose }, '✕')),
      children))
    }

    // 模态里可聚焦的控件集合:焦点困住的 Tab 循环只在这批节点里走。
    // 除末位的 tabindex 例外外一律用双引号,免得选择器里混两种引号
    const FOCUSABLE_QUERY = ['button', 'input', 'select', 'textarea', 'a[href]', '[tabindex]'].join(', ')
    const isFocusable = (node) => node.getAttribute?.('tabindex') !== '-1'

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

    // 偏好读与写:坏数据一律当没存过,sessionStorage 不可用只是丢了刷新后的形态
    function readFloatPref() {
      try {
        const parsed = JSON.parse(window.sessionStorage.getItem(FLOAT_PREF_KEY) ?? 'null')
        return { mode: floatModeOf(parsed), ...normalizeFloatPref(parsed) }
      } catch {
        return { mode: FLOAT_MODES[0], ...normalizeFloatPref(null) }
      }
    }

    // 只存形态、日志子视图看的是哪条实例与工具条偏好;球位另存 localStorage
    function writeFloatPref(mode, openId, autoScroll, fontSize) {
      try {
        window.sessionStorage.setItem(FLOAT_PREF_KEY, JSON.stringify({ mode, order: openId === null ? [] : [openId], autoScroll, fontSize }))
      } catch {
        // 存储不可用:形态只在本次会话内生效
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
      // 唯一浮动根的两个形态:ball / expanded。刷新页面后回到同一形态,关掉宿主窗口才清
      const pref = React.useMemo(() => readFloatPref(), [])
      const [mode, setMode] = React.useState(pref.mode)
      // 日志子视图看的是哪条实例;null 表示停在服务列表
      const [openId, setOpenId] = React.useState(pref.order[0] ?? null)
      // 视图由 openId 派生:有实例就进日志,没有就回列表,不需要第三个布尔位
      const view = viewOf(openId)
      const [autoScroll, setAutoScroll] = React.useState(pref.autoScroll)
      const [fontSize, setFontSize] = React.useState(pref.fontSize)
      const [query, setQuery] = React.useState('')
      const [hit, setHit] = React.useState(0)
      // 提示条:自增键让重复提示可重入,计时到点自动消失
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
      const [now, setNow] = React.useState(() => Date.now())
      const [, setLogTick] = React.useState(0)
      // 拖动进行中的实时落点与落定后的落点:拖动结束前 DOM 由指针处理直接写,
      // 结束后改由 React 状态驱动,两者交接在 settle 里完成
      const liveRef = React.useRef(null)
      const movedBoxRef = React.useRef(null)
      const [ballAt, setBallAt] = React.useState(null)
      const rootRef = React.useRef(null)
      const ballRef = React.useRef(null)
      const cardRef = React.useRef(null)
      // 帧指向这个 feed:bus 状态帧到达时触发一拍刷新
      feedRef = feed

      const runs = state.runs
      const alive = runs.some((run) => ALIVE_STATES.includes(run.state))
      // 秒表:球上或展开态里有活着的实例就走动,全关时停拍
      const clockOn = alive || mode !== FLOAT_MODES[0]
      React.useEffect(() => {
        if (!clockOn) return
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [clockOn])
      // 偏好回写门:这是本次挂载读到的偏好,实例列表还没到时别拿中间状态回写
      const prefsApplied = React.useRef(false)
      React.useEffect(() => {
        if (!prefsApplied.current) {
          if (state.status !== 'ok') return
          prefsApplied.current = true
        }
        writeFloatPref(mode, openId, autoScroll, fontSize)
      }, [mode, openId, autoScroll, fontSize, state.status])
      // 日志缓存变化:代次计数驱动重渲染
      React.useEffect(() => {
        const listener = () => setLogTick((tick) => tick + 1)
        logVersion.listeners.add(listener)
        return () => { logVersion.listeners.delete(listener) }
      }, [])
      React.useEffect(() => () => {
        if (feedRef === feed) feedRef = null
      }, [feed])
      // 提示条与没有可清可导日志的提示:到点自动消失
      React.useEffect(() => {
        if (notice === null) return
        const timer = setTimeout(() => setNotice(null), NOTICE_MS)
        return () => clearTimeout(timer)
      }, [notice])
      // 记着的那条实例已经不在列表里(超出历史保留):实例列表到位后回服务列表,不留空日志面
      const resumedRef = React.useRef(false)
      React.useEffect(() => {
        if (resumedRef.current || state.status !== 'ok') return
        if (!runs.some((run) => run !== null && run !== undefined)) return
        resumedRef.current = true
        if (openId !== null && runs.every((run) => run.id !== openId)) setOpenId(null)
      }, [state.status, runs.length, openId])
      // 当前视图真的要看的实例:记着的那条被重启代换了就换成同配置的最新一代
      const resolved = resolveOpenRun(openId, mode, runs)
      const openRun = resolved.runId === null ? null : runs.find((run) => run.id === resolved.runId) ?? null
      // 日志补齐:进入某条实例的日志视图时补齐历史日志,之后由 bus 增量接续
      React.useEffect(() => {
        if (openRun === null) return
        let cancelled = false
        catchUp(openRun.id)
          .then(() => { if (!cancelled) bumpLogs() })
          .catch((error) => console.warn(LOG_TAG + '日志补齐失败', error))
        return () => { cancelled = true }
      }, [openRun?.id])
      // 测量:球的真实尺寸进 state,视口每次渲染现读,缩窗口后落点立刻生效。
      // 卡片不测量:它的落点只由契约尺寸与球的落点决定,量它会让高度与落点互为因果
      React.useEffect(() => {
        if (mode !== FLOAT_MODES[0]) return
        const measure = () => {
          const node = ballRef.current
          if (node === null || node === undefined) return
          const width = node.offsetWidth || FLOAT_BALL_SIZE
          const height = node.offsetHeight || FLOAT_BALL_SIZE
          setBox((current) => (current && current.width === width && current.height === height ? current : { width, height }))
        }
        // 首帧的 ref 还没挂上:先排一帧再量,量不到就一直没有尺寸
        measure()
        const frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(measure) : null
        const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
        if (observer) {
          if (ballRef.current) observer.observe(ballRef.current)
          observer.observe(document.documentElement)
        }
        window.addEventListener('resize', measure)
        return () => {
          if (frame !== null) cancelAnimationFrame(frame)
          observer?.disconnect()
          window.removeEventListener('resize', measure)
        }
      }, [mode])
      // 视口变化后靠重渲染重新落位;除 window resize 外还跟 documentElement 的 ResizeObserver 走
      React.useEffect(() => {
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
        // 落定后的位置是用户亲手放的:只贴边吸附这一步,不再重新贴象限、也不吃视口夹取
        const snapped = viewport ? snapToEdgesOnly(body) : body
        const placed = snapped
        ballElement.style.left = placed.x + 'px'
        ballElement.style.top = placed.y + 'px'
        movedBoxRef.current = placed
        setBallAt(placed)
        // 这条轴到底真的贴边没有:归一化坐标落进贴边带就分不清贴边与边缘中部,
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
      const pending = !measured && saved !== null && ballAt === null
      // 球位:有归一化坐标就按当前视口反解,没有就贴右下角(与 DESIGN 的初值一致)
      const restore = saved === null || viewport === null ? null : denormalizePlacement({ ratio: saved, width: ballSize.width, height: ballSize.height, viewport })
      // 这次落位要把归一化坐标写回去吗:没有偏好(首帧或用户清过存储)时补记一次
      const persistRef = React.useRef(saved === null)
      // 本标签页写进存储的原文:用来认掉自己写出去的回声
      const storedRef = React.useRef(null)
      // 拖动落点是否由本次拖动直接写入:拖动中的每帧由指针处理写 DOM,松手后 settle 写落点
      const liveDragRef = React.useRef(false)
      // 上一次拖动落定时这条轴的贴边事实:归一化坐标落进贴边带后无法自证是贴边还是边缘中部
      const placeRecordRef = React.useRef(null)
      const record = placeRecordRef.current !== null && viewport !== null
        && placeRecordRef.current.viewportWidth === viewport.width
        && placeRecordRef.current.viewportHeight === viewport.height
        ? placeRecordRef.current
        : null
      const ballAnchor = saved === null || viewport === null
        ? { x: (viewport?.width ?? 0) - FLOAT_MARGIN - ballSize.width, y: (viewport?.height ?? 0) - FLOAT_MARGIN - ballSize.height }
        : restore
      // 视口变了(窗口缩放)而用户没拖动过:按归一化坐标的象限把球贴回那条边;
      // 拖动落定后的落点以像素为准,不再重贴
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
      // 展开态落在球的落点上。卡片尺寸只取契约值:实测高度会让落点喂回自己(高度变→落点变→高度变),
      // 落点必须由不随渲染变化的输入决定
      const cardAt = ballBox === null || viewport === null
        ? null
        : expandPlacement({ ball: ballBox, ballWidth: ballSize.width, width: FLOAT_WIDTH, height: FLOAT_HEIGHT, viewport })

      const summary = ballSummary(runs)
      // 设置模态:配置编辑的唯一入口,同一时刻至多一层
      const [settingsOpen, setSettingsOpen] = React.useState(false)
      // 设置页正在编辑的配置草稿(null = 没在编辑):「新建任务」据此列出候选并给出启动入口
      const [draft, setDraft] = React.useState(null)
      // 新建任务:展开的候选列表与被选中的配置 id
      const [pickerOpen, setPickerOpen] = React.useState(false)
      const [pickedId, setPickedId] = React.useState('')

      const expand = () => {
        prefsApplied.current = true
        setMode(FLOAT_MODES[1])
      }
      const collapse = () => {
        prefsApplied.current = true
        setMode(FLOAT_MODES[0])
        setOpenId(null)
        setQuery('')
      }
      // 点球:球形态 → 展开;展开态里点球(球被卡片盖住时的捕获路径)是收起
      const onBallClick = () => {
        // 拖动松手后的合成 click:不改形态,标记复位即可(位置已在 settle 里落定)
        if (drag.movedRef.current) {
          drag.movedRef.current = false
          return
        }
        if (mode === FLOAT_MODES[0]) expand()
        else collapse()
      }
      // 从服务列表点进某条实例的日志:只换视图,不新增容器
      const openLog = (runId) => {
        prefsApplied.current = true
        setOpenId(runId)
        setQuery('')
        setHit(0)
      }
      // 日志视图的实例切换器:同一份正文换一条,容器不动
      const selectLog = (runId) => {
        prefsApplied.current = true
        setOpenId(runId)
        setQuery('')
        setHit(0)
      }
      const backToRuns = () => {
        prefsApplied.current = true
        setOpenId(null)
        setQuery('')
      }
      // 球在展开卡片下被压住时,点球位直接收成球形态:卡片盖住球,点击落在卡片上,
      // 但用户的意图是"收起来"。判定用命中测试(摘掉球之后这一点上是不是它),不做矩形相交
      React.useEffect(() => {
        const root = rootRef.current
        if (root === null || root === undefined) return
        const listener = (event) => {
          if (event.target?.closest?.('.rd-float--card') === null || event.target?.closest?.('.rd-float--card') === undefined) return
          const ballElement = ballRef.current
          if (ballElement === null || ballElement === undefined) return
          if (!isTrueClickOn(elementAtPoint(event.clientX, event.clientY, ballElement), ballElement)) return
          prefsApplied.current = true
          setMode(FLOAT_MODES[0])
        }
        root.addEventListener('pointerdown', listener, true)
        return () => root.removeEventListener('pointerdown', listener, true)
      }, [])
      // 展开态下点空白处收起成球。球自身与卡片内的点击不算空白;模态打开时点空白由遮罩处理。
      // 命中判定用 elementFromPoint:看这一层上到底是什么,不做矩形四点比较
      React.useEffect(() => {
        if (mode !== FLOAT_MODES[1]) return
        const listener = (event) => {
          if (settingsOpen === true) return
          const target = event.target
          if (target === null || target === undefined) return
          if (typeof target.closest === 'function' && (target.closest('.rd-float--card') !== null || target.closest('.rd-float--ball') !== null)) return
          if (typeof target.closest === 'function' && target.closest('.rd-modal') !== null) return
          const hit = elementAtPoint(event.clientX, event.clientY)
          if (hit === null) return
          if (typeof hit.closest === 'function' && (hit.closest('.rd-float') !== null && hit.closest('.rd-float') !== undefined)) return
          if (typeof hit.closest === 'function' && hit.closest('.rd-modal') !== null) return
          prefsApplied.current = true
          setMode(FLOAT_MODES[0])
          setOpenId(null)
        }
        document.addEventListener('pointerdown', listener, true)
        return () => document.removeEventListener('pointerdown', listener, true)
      }, [mode, settingsOpen])
      // 键盘:Esc 收展开态或候选列表。模态开着时由 ModalShell 自己在捕获阶段拦下并停止传播,这里收不到
      React.useEffect(() => {
        if (mode !== FLOAT_MODES[1]) return
        const listener = (event) => {
          if (event.key !== 'Escape' || event.defaultPrevented) return
          // 日志视图里正在输入搜索词:Escape 先交给输入框自己(它原生会清空输入)
          if (event.target?.closest?.('.rd-log__search') !== null && event.target?.closest?.('.rd-log__search') !== undefined) return
          // 只有焦点明确落在宿主某个控件里时才让出去,免得抢走别人的 Esc
          const active = document.activeElement
          const focusElsewhere = active !== null && active !== document.body && !active.closest?.('.rd-overlay')
          if (focusElsewhere) return
          event.preventDefault()
          event.stopPropagation()
          // 候选列表先收,再按一次才收整个展开态
          setPickerOpen((current) => {
            if (current) return false
            prefsApplied.current = true
            setMode(FLOAT_MODES[0])
            setOpenId(null)
            return false
          })
        }
        document.addEventListener('keydown', listener)
        return () => document.removeEventListener('keydown', listener)
      }, [mode, settingsOpen, pickerOpen])

      const restart = async (run) => {
        // 先停:停下来的实例落终态后才能用同一个 configId 再启。
        // 服务端拒绝旧实例还活着时重启,所以这里要等列表里它真的不在运行时态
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
        // 重启产生新实例:日志视图跟着换过去,视图与容器都不动
        setOpenId((current) => (current === run.id ? next.id : current))
        // 上一代实例已结束,清掉它的日志与游标,新实例从 0 号字节重新补齐
        logs.delete(run.id)
        cursors.delete(run.id)
        bumpLogs()
      }
      // 日志行拆分:渲染与搜索共用同一份口径。缓存保留行尾换行(增量拼接的边界),
      // 这里统一收掉尾部空白,免得尾部多出一个只含空白的行把命中与行号算进去
      const linesOf = (runId) => {
        const text = trimLogTail(logs.get(runId) ?? '')
        return text === '' ? [] : text.split('\n')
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
      // 搜索跳转的行号表:只算当前这条实例,展开态一次只看一条日志
      const needle = String(query ?? '').toLowerCase()
      const hitRows = openRun === null || needle === '' ? [] : searchLog(linesOf(openRun.id), needle).rows
      const stepSearch = (delta) => {
        if (hitRows.length === 0) return
        // 命中表会随新日志变长或变短,越界值由 stepHit 归位后再走一步
        setHit((current) => Math.max(0, stepHit(hitRows.length, current, delta)))
      }
      const onQuery = (value) => {
        setQuery(value)
        setHit(0)
      }
      const ballTip = mode === FLOAT_MODES[0] ? { kind: 'rect', left: ballBox.x, top: ballBox.y, width: ballSize.width, height: ballSize.height } : null
      const noRunsTip = state.status === 'error' ? '运行列表不可用: ' + state.error : runs.length === 0 ? '还没有实例,点球打开看板' : ''
      // 首次落位后补记归一化坐标:球真正上场(尺寸已量到)且没有偏好时才写,之后不再覆盖用户拖动结果
      React.useEffect(() => {
        if (!persistRef.current || ballBox === null || !measured) return
        persistRef.current = false
        const ratio = normalizePlacement({ ...ballBox, width: ballSize.width, height: ballSize.height, viewport })
        if (ratio === null) return
        storedRef.current = serializePlacement(ratio)
        placeRecordRef.current = null
        setSaved(ratio)
        try {
          window.localStorage.setItem(PLACEMENT_KEY, serializePlacement(ratio))
        } catch {
          // 存储不可用:本次会话内仍按默认锚定工作
        }
      }, [ballBox, measured, ballSize.width, ballSize.height, viewport?.width, viewport?.height])
      // 多标签同看板:球位存 localStorage,别的标签拖了球,本标签按同一份归一化坐标跟着落位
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
          placeRecordRef.current = null
          setSaved(ratio)
          setBallAt(null)
          movedBoxRef.current = null
        }
        window.addEventListener('storage', read)
        return () => window.removeEventListener('storage', read)
      }, [])

      // ---- 设置模态与「新建任务」 ----
      // 设置页是配置编辑的唯一入口;悬浮球只负责运行时动作,因此这里只保留:
      // 打开设置、从设置页草稿直接启动、从候选列表启动一条已保存的配置。
      const openSettings = (assignCallback = null) => {
        prefsApplied.current = true
        setPickerOpen(false)
        setSettingsOpen(true)
        // 设置页已存在就不重挂载:它自己维护正在编辑的那份配置,重挂载会把用户填了一半的表单丢掉
        if (typeof assignCallback === 'function') {
          void fetch(CONFIGS_PATH, { credentials: 'same-origin', headers: { accept: 'application/json' } })
            .then((response) => response.json())
            .then((body) => {
              const list = Array.isArray(body?.configurations) ? body.configurations : []
              assignCallback(blankConfigurationDraft(list))
            })
            .catch((error) => console.warn(LOG_TAG + '新建任务取配置失败', error))
        }
      }
      const closeSettings = () => {
        setSettingsOpen(false)
        setDraft(null)
        setPickerOpen(false)
      }
      // 设置页回报正在编辑的草稿:悬浮球的「新建任务」用它作为待启动的那份
      const onSettingsDraft = React.useCallback((next) => {
        setDraft(next)
        if (next === null) setPickerOpen(false)
      }, [])

      // 启动一份草稿:后端只认已落盘的配置 id,所以先保存再启动,
      // 否则用户会拿到一个"已保存但没启动"的结果。保存是幂等的 PATCH / POST,不产生重复配置
      const startDraft = async (form) => {
        const invalid = draftErrorOf(form)
        if (invalid !== '') {
          showToast('配置还不能启动: ' + invalid)
          return
        }
        const entry = configurationFromDraft(form)
        let saved = null
        try {
          const response = await fetch(CONFIGS_PATH + '/' + encodeURIComponent(entry.id), {
            method: 'PATCH',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ configuration: entry }),
          })
          if (response.status === 404) {
            const created = await fetch(CONFIGS_PATH, {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json', accept: 'application/json' },
              body: JSON.stringify({ configuration: entry }),
            })
            const body = await created.json().catch(() => null)
            if (!created.ok) throw new Error(body?.error?.message ?? 'HTTP ' + created.status)
            saved = body?.configuration ?? entry
          } else {
            const body = await response.json().catch(() => null)
            if (!response.ok) throw new Error(body?.error?.message ?? 'HTTP ' + response.status)
            saved = body?.configuration ?? entry
          }
        } catch (error) {
          showToast('保存失败: ' + String(error?.message ?? error))
          return
        }
        const started = await toggleRun({ id: '', configId: saved.id, state: 'stopped' })
        showToast(started === undefined ? '已请求启动 ' + saved.id : '已启动 ' + (saved.name ?? saved.id))
        setPickerOpen(false)
      }

      // 候选列表:按配置 id 加载一次,选中后启动。列表本身归设置页维护,
      // 这里不缓存,每次打开现读,新建的配置立刻可见
      const [candidates, setCandidates] = React.useState(null)
      const openPicker = () => {
        setPickerOpen((current) => {
          if (current) return false
          setCandidates(null)
          void fetch(CONFIGS_PATH, { credentials: 'same-origin', headers: { accept: 'application/json' } })
            .then((response) => response.json())
            .then((body) => setCandidates(Array.isArray(body?.configurations) ? body.configurations : []))
            .catch((error) => {
              setCandidates([])
              showToast('配置列表不可用: ' + String(error?.message ?? error))
            })
          return true
        })
      }
      const startCandidate = async () => {
        const entry = (candidates ?? []).find((item) => item.id === pickedId)
        if (entry === undefined) {
          showToast('请先选一条配置')
          return
        }
        const started = await toggleRun({ id: '', configId: entry.id, state: 'stopped' })
        showToast(started === undefined ? '已请求启动 ' + entry.id : '已启动 ' + (entry.name ?? entry.id))
        setPickerOpen(false)
      }

      // 唯一浮动根:球与卡片二选一渲染,同一时刻页面上只有一个浮动体
      const floating = mode === FLOAT_MODES[0]
        ? (ballBox
          ? h(FloatBall, { key: 'ball', summary, drag, style: ballBox, pending, ballRef, onClick: onBallClick })
          : null)
        : (cardAt
          ? h('div', {
            key: 'card',
            className: 'rd-float rd-float--card',
            'data-mode': 'expanded',
            'data-view': view,
            style: { left: cardAt.x + 'px', top: cardAt.y + 'px' },
            ref: cardRef,
            role: 'dialog',
            'aria-modal': 'false',
            'aria-label': '运行看板',
            'data-float': 'expanded',
            onPointerDown: (event) => event.stopPropagation(),
          },
          h(FloatHeader, {
            view,
            runName: openRun === null ? null : (openRun.name ?? openRun.configId),
            total: runs.length,
            concurrency: state.concurrency,
            settingsOpen,
            onBack: backToRuns,
            onSettings: () => openSettings(),
            onCollapse: collapse,
            onClose: collapse,
          }),
          view === 'log' && openRun !== null
            ? h(FloatLog, {
              runs: orderRuns(runs),
              runId: openRun.id,
              text: linesOf(openRun.id).join('\n'),
              autoScroll,
              query,
              hit,
              fontSize,
              now,
              onSelect: selectLog,
              onToggle: (target) => { void toggleRun(target) },
              onRestart: (target) => { void restart(target) },
              onClear: clearOne,
              onExport: (target) => { void exportOne(target) },
              onAutoScroll: setAutoScroll,
              onQuery,
              onHit: stepSearch,
              onFont: (delta) => setFontSize((current) => stepFontSize(current, delta)),
            })
            : h(FloatRuns, {
              runs,
              now,
              emptyText: state.status === 'error' ? '运行列表不可用: ' + state.error : '还没有实例。底部「新建任务」开始,配置在设置页里改。',
              onOpen: openLog,
              onToggle: (target) => { void toggleRun(target) },
            }),
          pickerOpen ? h(FloatPicker, { candidates, pickedId, onPick: setPickedId }) : null,
          h(FloatFoot, {
            busy: settingsOpen,
            hasDraft: draft !== null,
            draftName: draft === null ? null : (draft.name || draft.id),
            onCreate: () => openSettings((blank) => setDraft(blank)),
            onStartDraft: draft === null ? null : () => { void startDraft(draft) },
            onPicker: openPicker,
            pickerOpen,
            pickedId,
            onPickCancel: () => setPickerOpen(false),
            onPickStart: () => { void startCandidate() },
          }))
          : null)

      // 模态:同一时刻至多一层。外壳给遮罩、aria-modal 与焦点困住,内容由设置面板提供。
      // scope 取 'settings',模态标题与关闭按钮归外壳,面板只负责正文
      const modal = settingsOpen
        ? h(ModalShell, {
          key: 'settings',
          scope: 'settings',
          title: MODALS.settings.title,
          wide: true,
          busy: false,
          onClose: closeSettings,
        }, [h(SettingsPanel, { h, React, api: settingsApi, runs, onDraftChange: onSettingsDraft })])
        : null

      return h('div', { className: 'rd-overlay', 'data-slot': OVERLAY_SLOT, ref: rootRef },
        floating,
        modal,
        notice === null ? null : h('div', { key: notice.key + '', className: 'rd-notice', role: 'status', 'aria-live': 'polite' }, notice.text),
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

    // bus 装配:common-tools 缺 client 半区时退化为只走 REST 补齐,不抛错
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

    /*
     * 详情页头部的运行按钮。props 由宿主按 list 槽契约给:
     * owner.absolutePath(执行环境内的绝对路径)与 scope=session 的 sessionId。
     * 语言不认识时按钮仍在场但禁用,title 说明原因:为什么点不了必须能自证。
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
        visualScaleOf, clampFloatPlacement, snapToEdges, ballPlacement, ballOf, isDragMoved,
        normalizePlacement, denormalizePlacement, parsePlacement, serializePlacement,
        normalizeFloatPref, floatModeOf, viewOf, resolveOpenRun, expandPlacement,
        searchLog, stepHit, stepFontSize, renderLog, exportFileName,
        elementAtPoint, isTrueClickOn,
        extensionOf, fileLanguageOf, FileAction: RunCurrentFileAction, startFileRun,
        constants: {
          FLOAT_MARGIN, FLOAT_EDGE_SNAP, FLOAT_DRAG_THRESHOLD,
          FLOAT_WIDTH, FLOAT_HEIGHT, FLOAT_GAP, PLACEMENT_KEY, FLOAT_PREF_KEY, RUN_ORDER_LIMIT,
          DOCUMENT_ACTIONS_SLOT, FILE_LANGUAGES,
        },
      },
    }
  }
}
})()
