import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

// 纯函数有牙, 但调用点是裸奔的: 上一轮做了 30 个变异, 把下面这些接线改回坏写法, 全量测试仍然全绿。
// 这些 bug 都已经真实发生过一次, 所以用结构断言把它们钉住——宁可脆弱, 也不要第二次静默回归。
const client = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
// 注释里会出现「坏写法」的名字, 形态断言只看代码行
const code = client.split(/\r?\n/).filter(line => !line.trim().startsWith('//')).join('\n')

const count = re => [...client.matchAll(re)].length
const must = (re, why) => assert.match(client, re, why)
const mustNot = (re, why) => assert.doesNotMatch(client, re, why)
// 去注释后的代码行: 断言「这行代码还在」而不是「这段文字出现过」
const mustIn = (re, why) => assert.match(code, re, why)

test('建图补灌走 fillRef, 不用首帧闭包', () => {
  // 建图 effect 空依赖, 直接调 maybeFill 会用到首帧那份, 建图期间的周期/辅助线/成本全部滞后
  must(/fillRef\.current\?\.\(/, '建图回调必须经 fillRef 转发')
  mustNot(/^\s*maybeFill\(early/m, '建图回调不能直接调 maybeFill')
  must(/fillRef\.current = maybeFill/, '每帧都要更新 fillRef')
  must(/liveRef\.current = \{[^}]*period/, 'liveRef 必须带上当前周期')
})

test('重涂按主序列形态选键名, 成交量按当前蜡烛重灌', () => {
  // 面积序列用 lineColor/topColor/bottomColor, 蜡烛用 up/down; 成交量只认逐柱 color
  must(/seriesPaintPlan\(t, !!avgRef\.current\)/, '必须按已建序列判断形态, 不能用首帧的 wantTrend')
  must(/volRef\.current\?\.setData\(/, '成交量不会响应系列级配色, 必须重灌数据')
  must(/repaintChart\(readChartTheme\(/, 'MutationObserver 必须调 repaintChart')
})

// 代次淘汰与退避由真实 runtime 行为用例覆盖（client-audit、client-detail-state、review-fixes）。

test('图表价格与指标的边界处理', () => {
  // 分时的昨收不能退回前一根分钟收盘, 那会算出个假的 0.0x% 涨跌
  must(/finiteOr\(kline\?\.preClose\) \|\| \(wantTrend \? NaN :/, '分时不得回退前一根收盘')
  // 指标与蜡烛可能不同代, 越界取 time 会抛 TypeError
  must(/value == null \|\| !candles\[i\] \? null/, 'toPoints 必须防越界')
})

test('灌图的五处决策都落在调用点上', () => {
  // 手动刷新要保留用户的缩放: 恒传 fit 会把视图拽回去
  must(/maybeFill\(\{ candles: kline\?\.candles \|\| \[\], preClose: kline\?\.preClose \}, plan\.fit\)/, '必须用 plan.fit 而不是恒 true')
  // 周期及代次切换由真实图表和 client-audit 场景覆盖。
  // 分时量是每分钟增量, 取末条会让图例只剩一分钟
  must(/candles\.reduce\(\(sum, candle\) => sum \+ \(finiteOr\(candle\.volume\) \|\| 0\), 0\)/, '分时量必须累计整段')
  // 缺 avg 的分钟线要回退收盘价, 否则均价线断线
  must(/value: c\.avg \?\? c\.close/, '缺 avg 必须回退收盘价')
  must(/const axisTime = trendAxis\(result\.candles\)/, '横轴必须优先用行情自带时间')
  must(/return \(candle, index\) => candle\.at \?\? base \+ index \* 60/, '缺 at 时退回「当天零点 + 分钟偏移」')
})

test('事件处理器不许把 React 事件当业务参数透传', () => {
  // onClick: quiet(runtime.refresh) 会把 SyntheticEvent 当成 securities 发给宿主, 序列化时循环引用
  mustNot(/onClick: quiet\(runtime\./, '不能把 runtime 方法直接交给 onClick')
  must(/onClick: [^,]*runtime\.refresh\(\)/, '刷新按钮必须包一层再调')
})

test('hook 的解构参数与调用处传的键必须一致', () => {
  // 少传一个就是 effect 里的运行时 ReferenceError: React 会把整棵悬浮窗卸掉, 界面表现为凭空消失.
  // node --check 只查语法, 不跑 effect 的静态渲染也发现不了——这个错误真的漏到过一次线上
  const keysOf = text => text.split(',').map(part => part.trim().split(':')[0].trim()).filter(Boolean).sort()
  const calls = [...client.matchAll(/useFloatingPolling\(\{([^}]*)\}\)/g)].map(m => m[1])
  assert.equal(calls.length, 2, '应当只有一处定义与一处调用')
  const [definition, invocation] = calls
  assert.deepEqual(keysOf(invocation), keysOf(definition), '传参键集必须与解构键集完全一致')
  // 键集一致只保证调用与解构对齐; 参数被解构却没在函数体里用, 行为会静默消失(这个错漏到过线上)
  // 行尾可能是 CRLF: \r?\n 收尾, 否则带嵌套调用(如 useCallback)的函数体定位不到
  const body = /function useFloatingPolling\(\{([^}]*)\}\)\s*\{([\s\S]*?)\r?\n    \}\r?\n/.exec(client)
  assert.ok(body, '必须能定位 useFloatingPolling 的函数体')
  for (const key of keysOf(body[1])) {
    if (key === 'runtime' || key === 'setFetched' || key === 'setError') continue
    assert.ok(new RegExp(`\\b${key}\\b`).test(body[2]), `参数 ${key} 解构后必须在函数体里被用到`)
  }
  // 暂停必须同时出现在守卫与依赖里: 只加守卫不改依赖, 暂停后定时器还在跑
  assert.match(body[2], /if \(!open \|\| !picked\.length \|\| live === false \|\| paused\) return/, '暂停必须进轮询守卫')
  assert.match(body[2], /\}, \[[^\]]*\bpaused\b[^\]]*\]\)/, '暂停必须在 effect 依赖里')
})

test('标记线重涂按建线时记下的种类换色', () => {
  // 曾经重涂读 liveRef.marks(从未写入), 切主题后成本线与卖价线同色
  must(/markLinesRef\.current = \(list \|\| \[\]\)\.map\(mark => \(\{\s*kind: mark\.kind,/, '建线时必须记下种类')
  must(/for \(const \{ kind, line \} of markLinesRef\.current\) line\.applyOptions\(\{ color: kind === 'target'/, '重涂必须按记录的种类取色')
  mustNot(/liveRef.current.marks/, '重涂不得回读从未写入的 marks')
})

test('量副图两种形态都建, 量均线挂在量副图那一栏', () => {
  // 分时的分钟量原先只存在于十字线读数里, 图上没有柱; 只给蜡烛建量副图等于分时永远没有量
  must(/volRef\.current = chart\.addSeries\(LWC\.HistogramSeries[^\n]*\}, 1\)\r?\n\s*if \(wantTrend\)/, '量副图必须建在形态分支之前, 两种形态共用')
  must(/mavol: MAVOL_WINDOWS\.map\(\(n, i\) => chart\.addSeries\(LWC\.LineSeries, overlayOptions\(theme\.MAVOL\[i\]\), 1\)\)/, '量均线必须挂 pane 1, 与量柱同轴')
  // 量柱数据只能有一个产出点: 首灌与重涂各写一套会在换主题后量柱与量均线错位
  must(/volRef\.current\?\.setData\(volumeBarPoints\(/, '量柱必须走统一产出函数')
  must(/if \(indicatorValues && guides\.mavol\) MAVOL_WINDOWS\.forEach/, '量均线开关必须接到图例')
  must(/if \(info\.guides\?\.mavol\) MAVOL_WINDOWS\.forEach/, '量均线开关必须接到十字线读数')
})

test('指标线不得参与价格轴自适应', () => {
  // 实测: 02513 的 BOLL 下轨在急涨段算到 18.66, 让它进自适应会把轴底压到 0,
  // 末价 342.60 与 0.00 只差一个刻度, 整段跌幅看起来是平的
  must(/const overlayOptions = color => \(\{ color, lineWidth: 1, priceLineVisible: false, lastValueVisible: false, autoscaleInfoProvider: \(\) => null \}\)/, '指标序列必须挂 autoscaleInfoProvider: () => null')
  must(/const line = color => chart\.addSeries\(LWC\.LineSeries, overlayOptions\(color\), 0\)/, '日周月的指标线必须走 overlayOptions')
  must(/priceScale\('right'\)\.applyOptions\(\{ mode: priceScaleMode\(/, '对数坐标必须落在价格轴模式上')
})

test('量副图与 K 线的分隔线自己画, 不靠默认一像素', () => {
  // LWC 只画一像素的分栏线, 两个副图之间看不出来; 自绘两像素实线盖住它
  must(/panes: \{ separatorColor: theme\.separator \|\| theme\.gridLine, enableResize: false \}/, '分栏线颜色必须由主题给, 且关掉拖拽改高')
  must(/className: 'ssb-pane-divider'/, '分隔线必须是独立元素, 画在画布之上')
  must(/\.ssb-pane-divider \{ position:absolute; left:0; right:0; height:2px/, '分隔线两像素且不吃指针事件')
  must(/divider\.style\.top = `\$\{Math\.max\(height - 1, 0\)\}px`/, '分隔线位置必须取价格栏实际高度')
  must(/new ResizeObserver\(\(\) => syncDivider\(\)\)/, '面板缩放后分隔线必须跟着重算')
})

test('区间高低点跟着可视窗口走', () => {
  // 全历史极值在缩放后是错的答案: 主流工具报的是当前看到的那一段
  must(/highLow: true/, '区间高低默认打开, 否则图上看不出哪里是高低点')
  must(/subscribeVisibleLogicalRangeChange\(onRange\)/, '缩放/平移后必须重算区间高低')
  must(/const found = range && rangeExtremes\(candles, range\.from, range\.to\)/, '区间高低必须按可视窗口取极值')
  must(/pointMarkersVisible: true/, '高低点必须有图上的圆点, 只有一条横线等于没有辅助点')
  // 圆点与主线共享横轴的行为由 select-browser 的真实 vendor 用例锁定。
  must(/drawExtremes\(palette\)/, '灌图与换开关后都要重画区间高低')
})

test('价格线交互与菜单接到同一组写入函数', () => {
  // 点轴/拖动/双击与菜单按钮各自写一遍 localStorage 会得出四份口径
  must(/function createGuideInteractions\(\{ element, chart, series, lines, save, scale, drag, applyPrice \}\)/, '交互必须收成一个可测工厂')
  must(/element\.addEventListener\(name, handler, true\)/, '必须在图容器捕获阶段接管指针')
  must(/onPriceAxis\(x, \{ paneWidth, axisWidth: element\.clientWidth - paneWidth \}\)/, '点轴落线必须按图面宽度切出价格轴命中区')
  must(/drag\.current = \{ id: hit\.id, price: hit\.price \}/, '抓线拖动必须记下落点')
  must(/chart\.applyOptions\(\{ handleScroll: false, handleScale: false \}\)/, '拖线期间必须停掉图表平移缩放')
  must(/save\(addLine\(lines\(\), start\.price, scale\(\)\)\)/, '点轴落线与菜单加线必须走同一个写入')
  must(/const addGuideLine = price => saveLinesRef\.current\(addLine\(guideLines, price, item\.priceScale\)\)/, '菜单加线必须与图上落线走同一个写入')
  must(/drawGuideLines\(mainRef\.current, palette, liveRef\.current\.guideLines\)/, '灌图后必须重画手画线')
  must(/drawGuideLines\(mainRef\.current, palette, guideLines\)/, '线列表变化必须重画')
  must(/guideLinesRef\.current = \[\]/, '换形态重建 series 后必须清掉旧线引用')
})

test('悬浮窗拖动只从把手发起', () => {
  // touch-action 是路径交集: 父级 none 会废掉子元素的 pan-y, 列表就滚不动
  must(/FLOAT_DRAG_HANDLE = '\.ssb-float-head, \.ssb-float-ball'/, '把手只有标题条与悬浮球')
  must(/e\.target\.closest\(FLOAT_DRAG_HANDLE\)/, '拖动必须限定把手')
  must(/\.ssb-float \{ touch-action:pan-y; \}/, '容器要放行纵向手势')
  mustIn(/\.ssb-float-head \{[^}]*touch-action:none;/, '标题条独占拖动')
})

test('分组 tab 的保留键不会与用户标签名撞车', () => {
  // 标签名来自用户输入且只校验长度, 拿名字当 tab 键的话, 用户建一个叫「全部」的标签就会顶掉保留 tab
  must(/ALL_TAB_KEY = ['"]\\u0000/, '全部 tab 的键必须带不可见前缀')
  must(/REST_TAB_KEY = ['"]\\u0000/, '未分组 tab 的键必须带不可见前缀')
  must(/key: ALL_TAB_KEY/, '全部 tab 必须用特殊键')
  must(/key: REST_TAB_KEY/, '未分组 tab 必须用特殊键')
  assert.deepEqual([...client.matchAll(/key: (['"])(全部|未分组)/g)], [], '不能拿中文 label 当 tab 键')
})

test('持久偏好只经读写封装，页签存储只记录未确认写入身份', () => {
  const hits = [...client.matchAll(/(?:local|session)Storage\b(\.[A-Za-z]+|\[[^\]]*\])?/g)].map(m => m[0]).sort()
  assert.deepEqual(hits, ['localStorage.getItem', 'localStorage.setItem', 'sessionStorage', 'sessionStorage'])
  assert.deepEqual([...client.matchAll(/(?:readPref|writePref)\(\s*['"]/g)], [])
})

test('标记价提醒必须经通知插件桥接, 铃铛是唯一开关', () => {
  // 装了通知插件却自己闪/弹, 等于无视用户在通知插件里的开关与专注静默
  must(/window\.__dshNotify/, '必须探测跨插件通知入口')
  must(/deliverMarkAlert\(\{ alert: markAlertText\(/, '触发点必须走统一分发')
  must(/const verdict = markAlertOf\(\{ mark, price, prev: prev\.side, lastFiredAt: prev\.at, now \}\)/, '穿越判定只有一处实现')
  must(/ssb-float-bell/, '开关是悬浮窗底部的铃铛')
  must(/price = finiteOr\(entry\.quote\.last\)/, '停牌没有 last 时不能 Number(null) 成 0')
  mustNot(/readPref\(FLOAT_KEY[^)]*\)\.open \? '关闭悬浮盯盘'/, '悬浮盯盘不再藏在更多菜单里')
})

test('异动判定器按控制记录里的灵敏度建, 换档更新已有判定器', () => {
  // 灵敏度存在控制记录里(跨设备同步), 判定器必须读到它; 只在建判定器时传一次,
  // 就会让用户改完档位后仍按旧门槛判, 直到窗口重开
  must(/const jumpLevel = normalizeSensitivity\(state\.data\?\.control\?\.preferences\?\.jumpSensitivity/, '灵敏度必须从控制记录读')
  must(/createJumpDetector\(\{ \.\.\.sensitivityConfig\(jumpLevel\)/, '建判定器时必须带上这档的门槛')
  must(/\}, \[items, floatRefresh, jumpLevel\]\)/, '换档后采样回调要跟着换代')
  must(/for \(const detector of jumpDetectors\.current\.values\(\)\) detector\.setSensitivity\(jumpLevel\)\s+\}, \[jumpLevel\]\)/, '换档必须让所有已有判定器应用新档')
  must(/const floatSpacing = floatSampleSpacing\(floatRefresh\)/, '采样口径从当前刷新间隔换算')
  must(/for \(const detector of jumpDetectors\.current\.values\(\)\) detector\.setSpacing\(floatSpacing\)/, '改刷新间隔必须让已有判定器同步采样口径')
  must(/jumpSensitivity: value/, '设置页必须写这个字段')
  mustNot(/jumpSensitivity[^\n]*localStorage/, '灵敏度不进浏览器本地偏好')
})

test('悬浮盯盘入口在主导航', () => {
  must(/floating\.open \? '收起盯盘' : '悬浮盯盘'/, '主操作行必须有盯盘开关')
  must(/const \[floating, setFloating\] = usePref\(FLOAT_KEY, FLOAT_DEFAULT\)/, '入口要跟着真实偏好走')
})

test('全屏浮层层级高于宿主侧栏拖拽手柄', () => {
  // 宿主 0.2.2-rc.1 的侧栏手柄(.pI_x6G_handle, 类名哈希随宿主构建变) z-index 11 且横贯整屏;
  // 浮层更低时设置弹窗与详情抽屉横穿一条不可点带, 落在带内的下拉点了没反应
  // (2026-11-12 实测: 悬浮盯盘刷新下拉中心命中手柄). 文本断言只能防插件侧回退, 宿主改层级要靠兼容性测试兜底.
  const overlay = /\.ssb-overlay\s*\{[^}]*z-index:\s*(\d+)/.exec(client)
  assert.ok(overlay, '浮层必须显式声明层级')
  assert.ok(Number(overlay[1]) > 11, `浮层层级 ${overlay[1]} 必须高于宿主手柄 11`)
})

test('数据源保存声明保留路由草稿, 路由页保存提交整份草稿', () => {
  // 数据源页只提交实例: 若调用处不声明 keepRoutes, 市场/能力页里改了一半的路由会被整份草稿清空
  must(/runtime\.configuration\(providersOnly, \{ keepRoutes: true \}\)/, '数据源页保存必须声明保留路由草稿')
  must(/runtime\.configuration\(routesOnly\)/, '路由页保存提交整份草稿')
})

// 这些结构断言锁的是「接线」: 行为用例锁得住结果时优先用行为用例, 下面几条只能靠源码形态约束。
test('趋势更新走独立通道, 不借 patch({}) 伪造整页刷新', () => {
  // 趋势数据存在闭包里: 用 patch({}) 通知会把整个面板重渲染, 而真正要更新的是浮窗与详情
  assert.doesNotMatch(code, /patch\(\{\}\)/, '不得再靠空 patch 强制刷新')
  must(/const bumpTrend = \(\) => \{[^}]*trendRevision \+= 1[^}]*trendListeners/, 'bumpTrend 必须递增版本并通知订阅者')
  must(/subscribeTrend\(fn\) \{ trendListeners\.add\(fn\)/, '必须暴露订阅入口')
  must(/trendRevision: \(\) => trendRevision/, '快照必须是纯数字, 引用恒定')
  // 浮窗与详情分时都读闭包里的趋势, 漏订阅就整块冻结
  assert.equal(count(/useSyncExternalStore\(runtime\.subscribeTrend, runtime\.trendRevision, runtime\.trendRevision\)/g), 2, '浮窗与详情分时都要订阅')
  must(/subscribers\.clear\(\); trendListeners\.clear\(\)/, 'dispose 必须清掉趋势监听')
})

test('表格滚动位置不进响应式状态', () => {
  // 滚动每帧写 state 会把整面板重渲染一遍; 它只需要重挂载后恢复
  mustNot(/scrollTop: 0, alias/, '初始 state 不保留 scrollTop')
  must(/getScrollTop: \(\) => scrollTop/, '运行时保管滚动位置')
  must(/setScrollTop\(value\) \{ scrollTop = value \}/, '写入不触发通知')
  must(/onScroll: e => runtime\.setScrollTop\(e\.currentTarget\.scrollTop\)/, 'onScroll 不得再 patch')
  must(/ref: node => \{ const saved = runtime\.getScrollTop\(\)/, '重挂载按运行时保存的位置恢复')
})

test('标记保存成功才清草稿, 失败就地在表单里报错', () => {
  must(/runtime\.mutate\('marks', \{ securityId: item\.id, marks: \[\.\.\.marks, \{ id: crypto\.randomUUID\(\)\.slice\(0, 8\), price, kind \}\] \}\)\s*\.then\(\(\) => runtime\.updateView\(\{ markDraft: null, markError: '' \}\)\)\s*\.catch\(e => runtime\.updateView\(\{ markError: e\?\.message \|\| '标记保存失败' \}\)\)/, '必须按写入结果决定清不清草稿')
  mustNot(/applyMarks\(\[\.\.\.marks, \{ id: crypto\.randomUUID\(\)\.slice\(0, 8\), price, kind \}\]\)\(\)/, '提交不得走吞错的 quiet 包装')
})

test('搜索结果预览是按钮, 且去掉浏览器默认按钮样式', () => {
  must(/h\('button', \{ type: 'button', className: 'ssb-peek'/, '预览必须是真按钮, Enter/Space 才有语义')
  must(/\.ssb-peek \{[^}]*background:none; border:0; padding:0; font:inherit/, '按钮默认样式必须重置, 否则候选行会被撑变形')
})

test('悬浮窗夹取按视觉缩放换算, 并能在缩放变化后重新渲染', () => {
  // CSS zoom 不改 clientWidth, 只放大视觉尺寸: 只按布局 px 夹会放行越界
  must(/function clampFloatPlacement\(\{ x, y, width, height, viewport, scale = 1 \}\)/, '夹取必须接受缩放比')
  must(/visualWidth = width \* s/, '视觉尺寸 = 布局尺寸 × 缩放')
  must(/return \{ x: clamp\(x \* s, viewport\.width - visualWidth - FLOAT_MARGIN \* s\) \/ s/, '夹完要换回布局坐标')
  // 指针事件给的是视觉坐标, 夹取收布局坐标: 不换算会让缩放页里拖动跳位并写坏偏好
  must(/const \{ x, y \} = clamp\(\(drag\.left \+ e\.clientX - drag\.x\) \/ scale/, '拖动位移要先换回布局坐标')
  must(/const visualScaleOf = element => \{/, '缩放比由 rect 与 offsetWidth 之比得出')
  // 缩放不触发 resize, 只能靠观察根元素发现; 尺寸相同也要因缩放变化而重渲染
  must(/observer\?\.observe\(document\.documentElement\)/, '必须观察根元素才能感知页面缩放')
  must(/Math\.abs\(current\.scale - scale\) < SCALE_EPSILON \? current : \{ width, height, scale, shape \}/, '缩放变化必须触发重渲染')
  must(/current\.shape === shape && current\.width === width/, '量到的形状要记下来, 换形态必须重挂观察器')
  must(/onDrop\(\{ x: Math\.round\(box\.left \/ scale\), y: Math\.round\(box\.top \/ scale\), width: Math\.round\(box\.width \/ scale\) \}\)/, '落点要换算回布局坐标再保存')
})

test('悬浮球: 点击展开, 拖动只挪位置', () => {
  // 缩小形态与完整窗共用一份偏好: 缺字段时按 false 读, 旧存量不会挡着打开
  must(/const FLOAT_DEFAULT = \{[^}]*collapsed: false, ball: null, ballAnchor: null \}/, '缩小形态与球位要有默认值')
  must(/'aria-label': '缩小为悬浮球'/, '标题条要有缩小入口')
  // 图标是自绘的窗格收成球, 不再是破折号
  must(/const collapseIcon = \(\) => h\('svg', \{ viewBox: '0 0 16 16'/, '缩小按钮用自绘图标')
  must(/h\('circle', \{ cx: '11\.3', cy: '11\.2', r: '3\.1', fill: 'currentColor'/, '图标要有实心球')
  // 贴边判定: 卡片离屏幕两侧不足阈值时球贴边, 否则落在缩小按钮上
  must(/const FLOAT_EDGE_SNAP = 100/, '贴边阈值必须有唯一来源')
  must(/const anchor = left < FLOAT_EDGE_SNAP \? 'left' : viewport\.width - right < FLOAT_EDGE_SNAP \? 'right' : null/, '贴边只看卡片到屏幕两侧的距离')
  must(/const centerX = button \? \(button\.left \+ button\.width \/ 2\) \/ scale : right/, '不贴边时取缩小按钮的中心')
  // 球心存储: 贴边时按测得宽度重算, 换价格位数不会把球挤出边外
  must(/anchor === 'left' \? FLOAT_MARGIN \+ width \/ 2/, '贴左按球宽算球心')
  must(/anchor === 'right' \? viewport\.width - FLOAT_MARGIN - width \/ 2/, '贴右按球宽算球心')
  // 拖动结束浏览器仍派发 click: 不按位移区分会让拖完的球自己弹开
  must(/const FLOAT_DRAG_THRESHOLD = 3/, '位移阈值必须有唯一来源')
  must(/if \(!movedRef\.current && Math\.hypot\(e\.clientX - drag\.x, e\.clientY - drag\.y\) < FLOAT_DRAG_THRESHOLD\) return/, '阈值内的位移不算拖动')
  must(/if \(!drag\.movedRef\.current\) onExpand\(\)/, '只有没拖过的点击才展开')
  must(/onClick: \(\) => \{ if \(!drag\.movedRef\.current\)/, '展开挂在球的外壳上')
  // 球拖过就丢掉贴边锚点, 展开落到球现在的位置(而不是缩小前的旧坐标)
  must(/update\(\{ ball: \{ x: next\.x \+ next\.width \/ 2, y: next\.y \}, ballAnchor: null \}\)/, '拖球写球心并清锚点')
  must(/x: ballPlaced\.x, y: ballPlaced\.y, ball: null, ballAnchor: null/, '展开落在球现在的位置')
  // 球面只留最新价: 名称/涨跌/陈旧只进读屏文案与悬停卡片, 并给陈旧与失败留可见圆点
  must(/const signal = error \? ' ssb-float-ball-error' : stale \|\| unknown \? ' ssb-float-ball-stale' : ''/, '陈旧、未知与失败标记只取一个')
  must(/\.ssb-float-ball-stale::before \{ background:var\(--ssb-warn\); \}/, '陈旧用告警色圆点')
  // 涨跌色: 球的基础规则只有一个类名, 写在 .ssb-up 之后会把方向色压掉, 球就永远是一色
  must(/\.ssb-float-ball:not\(\.ssb-up\):not\(\.ssb-down\) \{ color:var\(--ssb-text\); \}/, '正文色只给没有涨跌的球')
  must(/className: `ssb-float-ball\$\{toneClass\(pct\)\}\$\{signal\}`/, '球的价格按涨跌取色')
  // 涨跌只由涨跌幅那一段报色, 现价留正文色; 涨跌幅独占一颗同色浅底胶囊, 一行两段各有着落
  must(/\.ssb-float-ball-price \{ color:var\(--ssb-text\);/, '现价不跟涨跌色')
  must(/\.ssb-float-ball-quote \{ display:flex; align-items:center; gap:8px; \}/, '现价与涨跌幅并排')
  must(/\.ssb-float-ball-pct \{[^}]*padding:3px 7px; border-radius:999px; background:color-mix/, '涨跌幅独占一颗浅底胶囊')
  must(/:not\(\.ssb-up\):not\(\.ssb-down\)/, '球的正文色不能盖住 .ssb-up/.ssb-down')
  // 悬停卡片与列表行同源: 缩小后仍能读到今高/今低/昨收与成本盈亏
  must(/tipLines: securityId \? quoteTipLines\(\{ quote: ballQuote, marks: items\[securityId\]\?\.marks/, '球的悬停卡片复用列表行的行情行')
  must(/dragging: \(\) => dragRef\.current !== null/, '拖动进行中要能问出来')
  must(/if \(tip \|\| drag\.dragging\?\.\(\)\) return/, '拖动途中不再叫出悬停卡片')
  must(/onPointerMove: event => \{ enter\(event\); drag\.onPointerMove\(event\) \}/, '悬停卡片只在指针真的动过之后才弹')
  must(/onPointerLeave: \(\) => onLeave\?\.\(\)/, '移出就收起卡片')
  must(/onPointerDown: event => \{ onLeave\?\.\(\); drag\.onPointerDown\(event\) \}/, '开始拖动就收起卡片')
  must(/tip && \(name \|\| tipLines\.length\) \? h\(tools\.Tooltip, \{ anchor: tip \}/, '没有名称与读数就不弹空卡片')
  // 球没有图: 分时停拍, 展开后再拉
  must(/const showTrend = open && !collapsed && mode === 'kline'/, '缩小期间不拉分时')
})

test('列表行不占代号宽度, 悬停卡片抬头补名称+代号', () => {
  // 代号平时没人看, 却要吃掉名称的宽度: 从行里移除, 改到悬停卡片抬头, 与缩小胶囊的卡片同一形态
  mustNot(/className: 'ssb-float-code' \}, item\.code/, '列表行不再渲染代号')
  assert.equal(count(/className: 'ssb-row-tip-head'/g), 2, '缩小胶囊与列表行的悬停卡片都要给名称')
  assert.equal(count(/className: 'ssb-row-tip-code'/g), 2, '两处抬头的代号都用小一号淡色')
  must(/ssb-row-tip-code \{ font-size:10px; font-weight:400; color:var\(--ssb-text-dim\); \}/, '代号比抬头小两号且取淡色')
  must(/ssb-row-tip-hint \{ margin-top:4px; font-size:6px; color:var\(--ssb-text-dim\); opacity:\.75; \}/, '「双击查看详情」压到几乎看不见的脚注')
  // portal 里的卡片拿不到插件根色板: 少补一个槽位就退回宿主正文色, 代号与提示语会跟正文一样黑
  must(/\.ssb-row-tip \{ color:var\(--ssb-text\); --ssb-text:var\(--dsw-alias-label-primary\); --ssb-text-sub:var\(--dsw-alias-label-secondary\); --ssb-text-dim:var\(--dsw-alias-label-tertiary\);/, '卡片自带正文/次要/淡色三个槽位')
  must(/className: `ssb-row-tip-quote ssb-number\$\{toneClass\(tipPct\)\}`/, '列表行卡片补与球一致的涨跌色读数')
})

test('选择器的「完成」不随行区滚动', () => {
  must(/className: 'ssb-picker-scroll'/, '标的行独立成滚动区')
  must(/\.ssb-picker-scroll \{[^}]*overflow:auto/, '滚动只发生在行区, 计数与「完成」常驻')
})

test('价格精度按证券下发, 不写死两位', () => {
  // 小币 8/12 位精度: LWC 默认两位会把报价画成 0.00, 必须由证券的 priceScale 生成 priceFormat
  // 只看代码行(去注释): client 里注释出现同样的字面量不算接线
  mustIn(/const priceFormat = \{ type: 'price', precision: priceScale, minMove: 10 \*\* -priceScale \}/, 'priceFormat 由逐证券精度生成')
  mustIn(/mainRef\.current = chart\.addSeries\(LWC\.CandlestickSeries, \{[^}]*priceFormat/, 'K线主序列带逐证券精度')
  mustIn(/mainRef\.current = chart\.addSeries\(LWC\.AreaSeries, \{[^}]*priceFormat/, '分时主序列带逐证券精度')
  mustIn(/function applyPriceFormat\(\)/, '换标的时能重新下发精度')
  mustIn(/for \(const list of Object\.values\(indicatorRef\.current\)\) for \(const series of list\) series\.applyOptions\(\{ priceFormat \}\)/, '指标序列同精度')
})

test('滚动 24h 口径在图上也不写昨收', () => {
  mustIn(/const rollingBase = !!state\.data\?\.markets\?\.\[item\.exchange\]\?\.continuous/, '按市场连续属性判定口径')
  mustIn(/const baseLabel = rollingBase \? '24h前' : '昨收'/, '参考线与图例共用同一标签')
  mustIn(/title: baseLabel/, '参考线标题不能写死昨收')
  mustNot(/title: '昨收'/, '图上不能残留写死的昨收')
})
