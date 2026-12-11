// M4 悬浮球 + M6 单容器展开态的纯逻辑单测:从 client.js 的 LOGIC 标记段求值,不起 DOM、不装 React。
// 覆盖:状态汇总与计数、时长格式化、排序;视口夹取、贴边吸附、球心落点、展开卡片落点、
// 拖动位移判定;localStorage 归一化坐标的双向换算与坏数据容忍;日志渲染。
// 另外几条守卫:client.js 顶层只在 IIFE 书挡内声明,拖动/单击必须靠 movedRef 区分(单手势循环)。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import assert from 'node:assert/strict'

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT = join(PKG_ROOT, 'src', 'client.js')
const source = readFileSync(CLIENT, 'utf8')

// 求值 client.js 的纯逻辑段。段内是字面量 + 函数声明,不含 IIFE,直接用 Function 构造:
// 末尾显式列出要导出的名字,新增纯函数必须同步登记,漏登记即拿不到引用
const EXPORTS = [
  'FLOAT_MARGIN', 'FLOAT_EDGE_SNAP', 'FLOAT_DRAG_THRESHOLD', 'FLOAT_WIDTH', 'FLOAT_HEIGHT', 'FLOAT_GAP', 'FLOAT_BALL_SIZE',
  'RUN_ORDER_LIMIT', 'LOG_LINES_LIMIT', 'LOG_FONT_STEPS', 'LOG_FONT_DEFAULT',
  'ALIVE_STATES', 'FLOAT_MODES', 'VIEWS',
  'toneOf', 'ballSummary', 'formatDuration', 'durationOfRun', 'orderRuns',
  'visualScaleOf', 'viewportOf', 'clampFloatPlacement', 'snapToEdges', 'ballPlacement', 'ballOf',
  'expandPlacement', 'isDragMoved',
  'EDGE_RATIO', 'quadrantOf', 'anchoredAxis', 'edgeBand',
  'normalizePlacement', 'denormalizePlacement', 'parsePlacement', 'serializePlacement', 'snapToEdgesOnly',
  'normalizeFloatPref', 'floatModeOf', 'viewOf', 'resolveOpenRun', 'stepFontSize', 'renderLog',
  'isScrolledToBottom', 'runLabels', 'STATE_SHORT', 'STATE_TEXT', 'mainSessionOf',
]

function loadLogic() {
  // 文件里有两段 LOGIC:顶层常量段(视口/阈值/键名)与 factory 内的纯函数段,
  // 按出现顺序全部收集并按序拼接求值——只取第一段会丢掉全部函数
  const segments = []
  let at = 0
  for (;;) {
    const begin = source.indexOf('/* LOGIC-BEGIN */', at)
    if (begin < 0) break
    const end = source.indexOf('/* LOGIC-END */', begin)
    assert.ok(end > begin, 'LOGIC-BEGIN 缺少配对的 LOGIC-END')
    segments.push(source.slice(begin, end))
    at = end
  }
  assert.ok(segments.length >= 2, 'client.js 应有顶层常量段与 factory 内纯函数段两段 LOGIC')
  const body = segments.join('\n')
  const factory = new Function(`${body}\nreturn { ${EXPORTS.join(', ')} }`)
  return factory()
}

const L = loadLogic()
const VIEWPORT = { width: 1280, height: 800 }

const makeRun = (patch = {}) => ({
  id: 'demo#1', configId: 'demo', name: 'demo', state: 'running',
  createdAt: 1000, startedAt: 2000, endedAt: null, ...patch,
})

// ---- 状态汇总 ----

test('ballSummary:运行中给绿与运行数', () => {
  const summary = L.ballSummary([makeRun({ id: 'a#1' }), makeRun({ id: 'b#1' })])
  assert.equal(summary.tone, 'ok')
  assert.equal(summary.count, 2)
  assert.equal(summary.running, 2)
})

test('ballSummary:编译中/排队中算黄,计数含它们', () => {
  const summary = L.ballSummary([
    makeRun({ id: 'a#1', state: 'starting' }),
    makeRun({ id: 'b#1', state: 'queued' }),
    makeRun({ id: 'c#1', state: 'running' }),
  ])
  assert.equal(summary.tone, 'ok')
  assert.equal(summary.count, 3)
  assert.equal(summary.warn, 2)
})

test('ballSummary:只有编译/排队没有运行也是黄', () => {
  assert.equal(L.ballSummary([makeRun({ state: 'starting' })]).tone, 'warn')
  assert.equal(L.ballSummary([makeRun({ state: 'queued' })]).tone, 'warn')
})

test('ballSummary:失败压过运行,计数报失败数', () => {
  const summary = L.ballSummary([
    makeRun({ id: 'a#1' }),
    makeRun({ id: 'b#1', state: 'failed' }),
    makeRun({ id: 'c#1', state: 'failed' }),
  ])
  assert.equal(summary.tone, 'danger')
  assert.equal(summary.count, 2)
  assert.equal(summary.danger, 2)
})

test('ballSummary:全停是灰且无计数,空列表同样', () => {
  assert.deepEqual(L.ballSummary([makeRun({ state: 'stopped', endedAt: 3000 })]).tone, 'idle')
  assert.equal(L.ballSummary([makeRun({ state: 'stopped' })]).count, 0)
  assert.equal(L.ballSummary([]).tone, 'idle')
  assert.equal(L.ballSummary(null).tone, 'idle')
})

test('toneOf:未知状态归 idle,不猜', () => {
  assert.equal(L.toneOf('running'), 'ok')
  assert.equal(L.toneOf('stopping'), 'warn')
  assert.equal(L.toneOf('failed'), 'danger')
  assert.equal(L.toneOf('nonsense'), 'idle')
  assert.equal(L.toneOf(undefined), 'idle')
})

// ---- 时长 ----

test('formatDuration:分秒/时分秒/不足一分钟', () => {
  assert.equal(L.formatDuration(0), '0s')
  assert.equal(L.formatDuration(-5), '0s')
  assert.equal(L.formatDuration(59_000), '59s')
  assert.equal(L.formatDuration(65_000), '1:05')
  assert.equal(L.formatDuration(3_600_000), '1:00:00')
  assert.equal(L.formatDuration(3_723_000), '1:02:03')
})

test('durationOfRun:活着取 now,终态取 endedAt,缺 startedAt 用 createdAt', () => {
  assert.equal(L.durationOfRun(makeRun(), 10_000), 8_000)
  assert.equal(L.durationOfRun(makeRun({ state: 'stopped', endedAt: 5_000 }), 99_000), 3_000)
  assert.equal(L.durationOfRun(makeRun({ startedAt: null }), 4_000), 3_000)
  assert.equal(L.durationOfRun(null, 1), 0)
})

// ---- 排序 ----

test('orderRuns:运行在前、同状态新实例在前,不改原数组', () => {
  const input = [
    makeRun({ id: 'x#1', state: 'stopped', createdAt: 10 }),
    makeRun({ id: 'y#1', state: 'running', createdAt: 20 }),
    makeRun({ id: 'z#1', state: 'failed', createdAt: 30 }),
    makeRun({ id: 'w#1', state: 'running', createdAt: 40 }),
  ]
  const ordered = L.orderRuns(input)
  assert.deepEqual(ordered.map((run) => run.id), ['w#1', 'y#1', 'z#1', 'x#1'])
  assert.equal(input[0].id, 'x#1', '排序必须是拷贝,不能改调用方数组')
})

// ---- 视口夹取 ----

test('clampFloatPlacement:右上越界被收回到边距内', () => {
  const placed = L.clampFloatPlacement({ x: 5000, y: 5000, width: 300, height: 200, viewport: VIEWPORT })
  assert.equal(placed.x, VIEWPORT.width - 300 - L.FLOAT_MARGIN)
  assert.equal(placed.y, VIEWPORT.height - 200 - L.FLOAT_MARGIN)
})

test('clampFloatPlacement:负坐标收到左上边距', () => {
  const placed = L.clampFloatPlacement({ x: -50, y: -50, width: 300, height: 200, viewport: VIEWPORT })
  assert.equal(placed.x, L.FLOAT_MARGIN)
  assert.equal(placed.y, L.FLOAT_MARGIN)
})

test('clampFloatPlacement:元素比视口还大时贴左边距,不产出反向坐标', () => {
  const placed = L.clampFloatPlacement({ x: 10, y: 10, width: 2000, height: 1200, viewport: VIEWPORT })
  assert.equal(placed.x, L.FLOAT_MARGIN)
  assert.equal(placed.y, L.FLOAT_MARGIN)
})

test('clampFloatPlacement:缩放页在视觉空间夹完再换回布局坐标', () => {
  const scale = 1.5
  const placed = L.clampFloatPlacement({ x: 1000, y: 700, width: 300, height: 200, viewport: VIEWPORT, scale })
  // 视觉右缘 is 1500+450,视口 1280 装不下,布局右缘应收到 1280-450-12 除以 1.5
  assert.ok(Math.abs(placed.x - (VIEWPORT.width - 300 * scale - L.FLOAT_MARGIN * scale) / scale) < 1e-9)
  assert.ok(placed.x * scale + 300 * scale <= VIEWPORT.width - L.FLOAT_MARGIN * scale + 1e-6)
})

test('clampFloatPlacement:退化缩放比(0/NaN/Infinity)按 1 处理而不产出 NaN', () => {
  for (const scale of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const placed = L.clampFloatPlacement({ x: 10, y: 10, width: 100, height: 100, viewport: VIEWPORT, scale })
    assert.ok(Number.isFinite(placed.x) && Number.isFinite(placed.y), `scale=${scale}`)
  }
})

// ---- 贴边吸附 ----

test('snapToEdges:离右边不足 100px 时贴右', () => {
  const snapped = L.snapToEdges({ x: 1280 - 44 - 8 - 60, y: 300, width: 44, height: 44, viewport: VIEWPORT })
  assert.equal(snapped.x, VIEWPORT.width - L.FLOAT_MARGIN - 44)
  assert.equal(snapped.y, 300, '纵向不贴边时保持原位')
})

test('snapToEdges:离左边近时贴左,离上边近时贴上', () => {
  const snapped = L.snapToEdges({ x: 30, y: 20, width: 44, height: 44, viewport: VIEWPORT })
  assert.equal(snapped.x, L.FLOAT_MARGIN)
  assert.equal(snapped.y, L.FLOAT_MARGIN)
})

test('snapToEdges:离两边都超过阈值时不动', () => {
  const snapped = L.snapToEdges({ x: 500, y: 300, width: 44, height: 44, viewport: VIEWPORT })
  assert.deepEqual(snapped, { x: 500, y: 300 })
})

test('snapToEdges:两边都在阈值内时取更近的一侧', () => {
  // 视口宽 200:左侧 8+44=52,右侧 200-8-44=148。x=60 离左 52 近
  const viewport = { width: 200, height: 800 }
  assert.equal(L.snapToEdges({ x: 60, y: 10, width: 44, height: 44, viewport }).x, L.FLOAT_MARGIN)
  assert.equal(L.snapToEdges({ x: 120, y: 10, width: 44, height: 44, viewport }).x, 200 - L.FLOAT_MARGIN - 44)
})

test('snapToEdges:无视口时原样返回', () => {
  assert.deepEqual(L.snapToEdges({ x: 1, y: 2, width: 10, height: 10, viewport: null }), { x: 1, y: 2 })
})

// ---- 球心落点 ----

test('ballPlacement:锚左/锚右/无锚三种落点', () => {
  const viewport = VIEWPORT
  const ball = { x: 600, y: 300 }
  assert.deepEqual(L.ballPlacement({ ball, anchor: 'left', width: 44, viewport }), { x: L.FLOAT_MARGIN, y: 300 })
  assert.deepEqual(L.ballPlacement({ ball, anchor: 'right', width: 44, viewport }), { x: viewport.width - L.FLOAT_MARGIN - 44, y: 300 })
  assert.deepEqual(L.ballPlacement({ ball, anchor: null, width: 44, viewport }), { x: 578, y: 300 })
})

test('ballPlacement:缺球、缺视口、非数值宽度都返回 null', () => {
  assert.equal(L.ballPlacement({ ball: null, anchor: null, width: 44, viewport: VIEWPORT }), null)
  assert.equal(L.ballPlacement({ ball: { x: 1, y: 1 }, anchor: null, width: 44, viewport: null }), null)
  assert.equal(L.ballPlacement({ ball: { x: 1, y: 1 }, anchor: null, width: Number.NaN, viewport: VIEWPORT }), null)
  assert.equal(L.ballPlacement({ ball: { x: 1, y: 'a' }, anchor: null, width: 44, viewport: VIEWPORT }), null)
})

test('ballOf:落点换算成(球心, 球顶)', () => {
  assert.deepEqual(L.ballOf({ x: 10, y: 20, width: 44, height: 44 }), { x: 32, y: 20 })
  assert.equal(L.ballOf(null), null)
})

// ---- 展开卡片落点:同一个浮动根换形状,卡片右缘与球对齐 ----

test('expandPlacement:卡片右缘与球右缘对齐,球在上半屏时向下展开', () => {
  const ball = { x: 1200, y: 200 }
  const placed = L.expandPlacement({ ball, ballWidth: L.FLOAT_BALL_SIZE, width: L.FLOAT_WIDTH, height: L.FLOAT_HEIGHT, viewport: VIEWPORT })
  assert.equal(placed.x, ball.x + L.FLOAT_BALL_SIZE - L.FLOAT_WIDTH)
  assert.equal(placed.y, ball.y + L.FLOAT_GAP)
})

test('expandPlacement:球的落点只带坐标,不带尺寸也能算(球宽单独传)', () => {
  // 回归:曾经读 ball.width,而 clampFloatPlacement 产出的落点只有 {x, y},
  // 于是 x 算成 NaN,浏览器丢掉 left,卡片落到视口最左边
  const placed = L.expandPlacement({ ball: { x: 1000, y: 100 }, ballWidth: L.FLOAT_BALL_SIZE, width: L.FLOAT_WIDTH, height: L.FLOAT_HEIGHT, viewport: VIEWPORT })
  assert.ok(Number.isFinite(placed.x), 'x 必须是有限数')
  assert.ok(Number.isFinite(placed.y), 'y 必须是有限数')
})

test('expandPlacement:球贴左上时卡片被夹进边距,不越出视口', () => {
  const ball = { x: 0, y: 0 }
  const placed = L.expandPlacement({ ball, ballWidth: L.FLOAT_BALL_SIZE, width: L.FLOAT_WIDTH, height: L.FLOAT_HEIGHT, viewport: VIEWPORT })
  assert.equal(placed.x, L.FLOAT_MARGIN)
  assert.ok(placed.y >= L.FLOAT_MARGIN)
  assert.ok(placed.x + L.FLOAT_WIDTH <= VIEWPORT.width - L.FLOAT_MARGIN)
})

test('expandPlacement:球在底部时卡片向上展开,不压到视口底边', () => {
  const viewport = { width: 1280, height: 800 }
  const ball = { x: 1000, y: 748 }
  const placed = L.expandPlacement({ ball, ballWidth: L.FLOAT_BALL_SIZE, width: L.FLOAT_WIDTH, height: L.FLOAT_HEIGHT, viewport })
  assert.ok(placed.y >= L.FLOAT_MARGIN, '不越过上边距')
  assert.ok(placed.y + L.FLOAT_HEIGHT <= viewport.height - L.FLOAT_MARGIN, '整张卡片留在视口内')
  assert.ok(placed.y < ball.y, '球在底部时卡片向上长')
  assert.ok(placed.x >= L.FLOAT_MARGIN && placed.x + L.FLOAT_WIDTH <= viewport.width - L.FLOAT_MARGIN)
})

test('expandPlacement:缺输入返回 null,不猜落点', () => {
  assert.equal(L.expandPlacement({ ball: null, ballWidth: L.FLOAT_BALL_SIZE, width: 360, height: 480, viewport: VIEWPORT }), null)
  assert.equal(L.expandPlacement({ ball: { x: 0, y: 0 }, ballWidth: L.FLOAT_BALL_SIZE, width: 360, height: 480, viewport: null }), null)
  assert.equal(L.expandPlacement({ ball: { x: 0, y: 0 }, ballWidth: L.FLOAT_BALL_SIZE, width: 0, height: 480, viewport: VIEWPORT }), null)
  assert.equal(L.expandPlacement({ ball: { x: 0, y: 0 }, ballWidth: 0, width: 360, height: 480, viewport: VIEWPORT }), null, '不知道球宽就算不出右缘')
})

// ---- 拖动判定 ----

test('isDragMoved:阈值 3px,等于阈值不算拖动', () => {
  const from = { x: 100, y: 100 }
  assert.equal(L.isDragMoved(from, { x: 103, y: 100 }), false)
  assert.equal(L.isDragMoved(from, { x: 104, y: 100 }), true)
  assert.equal(L.isDragMoved(from, { x: 100, y: 97 }), false)
  assert.equal(L.isDragMoved(from, { x: 102, y: 102 }), false, '对角 2.83px 仍在阈值内')
  assert.equal(L.isDragMoved(from, { x: 103, y: 103 }), true, '对角 4.24px 超过阈值')
})

test('isDragMoved:缺坐标视为未拖动', () => {
  assert.equal(L.isDragMoved(null, { x: 10, y: 10 }), false)
  assert.equal(L.isDragMoved({ x: 0, y: 0 }, undefined), false)
})

// ---- 偏好容错:形态 + 日志子视图看的实例 + 工具条偏好 ----

test('normalizeFloatPref:坏数据一律给默认值,顺序只留一条', () => {
  assert.deepEqual(L.normalizeFloatPref(null), { order: [], autoScroll: true, fontSize: L.LOG_FONT_DEFAULT, float: null })
  assert.deepEqual(L.normalizeFloatPref({ order: ['a#1', 'b#1'] }).order, ['a#1'], '展开态一次只看一条日志,顺序只留第一项')
  assert.deepEqual(L.normalizeFloatPref({ order: ['a#1', 'b#1'] }).order.length, L.RUN_ORDER_LIMIT)
  assert.equal(L.normalizeFloatPref({ autoScroll: false }).autoScroll, false)
  assert.equal(L.normalizeFloatPref({ fontSize: 99 }).fontSize, L.LOG_FONT_STEPS.length - 1, '字号越界夹到最大档')
  assert.equal(L.normalizeFloatPref({ fontSize: -3 }).fontSize, L.LOG_FONT_DEFAULT, '坏字号回默认档,不越界')
})

test('floatModeOf:只有明确的球形态回到球,历史形态一律展开', () => {
  assert.equal(L.floatModeOf(null), 'ball')
  assert.equal(L.floatModeOf({ mode: 'ball' }), 'ball')
  assert.equal(L.floatModeOf({ mode: 'expanded' }), 'expanded')
  assert.equal(L.floatModeOf({ mode: 'drawer' }), 'expanded', '历史的并排形态按展开态还原')
  assert.equal(L.floatModeOf({ mode: 'peek' }), 'expanded')
  assert.deepEqual([...L.FLOAT_MODES], ['ball', 'expanded'])
})

test('viewOf:有实例就进日志视图,没有就停在服务列表', () => {
  assert.equal(L.viewOf(null), 'runs')
  assert.equal(L.viewOf('a#1'), 'log')
  assert.deepEqual([...L.VIEWS], ['runs', 'log'])
})

test('resolveOpenRun:实例还在就照旧,被重启代换则换到同配置最新一代', () => {
  const runs = [
    makeRun({ id: 'a#2', configId: 'a', createdAt: 3000 }),
    makeRun({ id: 'a#1', configId: 'a', state: 'stopped', createdAt: 1000 }),
    makeRun({ id: 'b#1', configId: 'b' }),
  ]
  assert.deepEqual(L.resolveOpenRun('b#1', 'expanded', runs), { view: 'log', runId: 'b#1' })
  assert.deepEqual(L.resolveOpenRun('a#1', 'expanded', runs), { view: 'log', runId: 'a#1' }, '记着的那条还在就不能换')
  assert.deepEqual(L.resolveOpenRun('a#9', 'expanded', runs), { view: 'log', runId: 'a#2' }, '被代换时跟到同配置最新一代')
  assert.deepEqual(L.resolveOpenRun('a#9', 'ball', runs), { view: 'runs', runId: null }, '球形态不看日志')
  assert.deepEqual(L.resolveOpenRun(null, 'expanded', runs), { view: 'runs', runId: null })
  assert.deepEqual(L.resolveOpenRun('x#9', 'expanded', runs), { view: 'runs', runId: null }, '同配置一条都没有就回列表')
})

test('normalize/denormalize:往返误差不超过 1px', () => {
  const width = 44, height = 44
  for (const [x, y] of [[8, 8], [600, 300], [1280 - 44 - 8, 800 - 44 - 8], [123, 456]]) {
    const ratio = L.normalizePlacement({ x, y, width, height, viewport: VIEWPORT })
    const back = L.denormalizePlacement({ ratio, width, height, viewport: VIEWPORT })
    assert.ok(Math.abs(back.x - x) <= 1, `x ${x} -> ${back.x}`)
    assert.ok(Math.abs(back.y - y) <= 1, `y ${y} -> ${back.y}`)
  }
})

test('normalizePlacement:右下角归一为 1,左上角归一为 0', () => {
  const width = 44, height = 44
  assert.deepEqual(L.normalizePlacement({ x: 0, y: 0, width, height, viewport: VIEWPORT }), { x: 0, y: 0 })
  assert.deepEqual(L.normalizePlacement({ x: VIEWPORT.width - width, y: VIEWPORT.height - height, width, height, viewport: VIEWPORT }), { x: 1, y: 1 })
})

test('normalizePlacement:视口缩小后仍有值,反解不越界', () => {
  const width = 44, height = 44
  const ratio = L.normalizePlacement({ x: 1200, y: 700, width, height, viewport: VIEWPORT })
  const back = L.denormalizePlacement({ ratio, width, height, viewport: { width: 800, height: 600 } })
  assert.ok(back.x >= 0 && back.x <= 800 - width)
  assert.ok(back.y >= 0 && back.y <= 600 - height)
})

test('normalizePlacement:越界与坏输入钳到 0-1 或返回 null', () => {
  const width = 44, height = 44
  const ratio = L.normalizePlacement({ x: -100, y: 5000, width, height, viewport: VIEWPORT })
  assert.deepEqual(ratio, { x: 0, y: 1 })
  assert.equal(L.normalizePlacement({ x: Number.NaN, y: 1, width, height, viewport: VIEWPORT }), null)
  assert.equal(L.normalizePlacement({ x: 1, y: 1, width, height, viewport: null }), null)
})

test('denormalizePlacement:元素比视口大时贴左上,负坐标钳回', () => {
  const back = L.denormalizePlacement({ ratio: { x: 1, y: 1 }, width: 2000, height: 2000, viewport: VIEWPORT })
  assert.deepEqual(back, { x: 0, y: 0 })
  const clampBack = L.denormalizePlacement({ ratio: { x: -2, y: 3 }, width: 44, height: 44, viewport: VIEWPORT })
  assert.deepEqual(clampBack, { x: 0, y: VIEWPORT.height - 44 })
})

test('parsePlacement:坏数据一律当没存过', () => {
  assert.equal(L.parsePlacement(''), null)
  assert.equal(L.parsePlacement(undefined), null)
  assert.equal(L.parsePlacement('not json'), null)
  assert.equal(L.parsePlacement('{"x":"a","y":0}'), null)
  assert.equal(L.parsePlacement('{"y":0.5}'), null)
  assert.deepEqual(L.parsePlacement('{"x":0.25,"y":0.5}'), { x: 0.25, y: 0.5 })
})

test('serializePlacement:保留四位小数,与 parsePlacement 互逆', () => {
  const ratio = { x: 0.123456789, y: 0.987654321 }
  const text = L.serializePlacement(ratio)
  const back = L.parsePlacement(text)
  assert.ok(Math.abs(back.x - ratio.x) < 1e-3)
  assert.ok(Math.abs(back.y - ratio.y) < 1e-3)
  assert.equal(L.serializePlacement(null), '')
})

// ---- 源码守卫:落位管线的入参必须齐全 ----

test('settle 只做贴边吸附:不再夹取,否则多标签之间落点相差整整一段吸附距离', () => {
  // D14 实测:拖动落定后再夹取,会把贴边位置改写成带边距的位置(在 8px/44px/100px 吸附带里),
  // 而别的标签按归一化坐标反解又算出另一个值,两边相差 120px。落定结果必须是"用户亲手放的位置"
  const start = source.indexOf('const settle = (ballElement) => {')
  assert.ok(start > 0, '缺少 settle')
  const body = source.slice(start, source.indexOf('const drag = React.useMemo', start))
  assert.match(body, /snapToEdgesOnly\(body\)/, '落定必须经过贴边吸附')
  assert.doesNotMatch(body, /clampFloatPlacement/, '落定不得再夹取:视口变化由渲染期统一夹回')
  // 渲染期仍然要夹:窗口缩小后球不能停在可视区外
  assert.match(source, /clampFloatPlacement\(\{ x: ballAt\.x, y: ballAt\.y, width: ballSize\.width, height: ballSize\.height, viewport \}\)/u)
})

test('拖动落点由 DOM 当前值决定,并且每次渲染都夹一遍视口', () => {
  const lines = source.split(String.fromCharCode(10))
  const at = lines.findIndex((line) => line.includes('const body = { x: rect.left / scale'))
  assert.ok(at > 0, '落点必须取自 DOM 当前值')
  assert.match(lines[at], /rect\.left \/ scale/u)
  // 拖动落定后的落点不能绕过夹取:窗口缩小后仍要收进可视区
  assert.match(source, /clampFloatPlacement\(\{ x: ballAt\.x, y: ballAt\.y, width: ballSize\.width, height: ballSize\.height, viewport \}\)/u)
})

test('ballSummary 单独给出在跑数:红态也照样报,字面文案要能同时说失败与在跑', () => {
  const summary = L.ballSummary([{ state: 'failed' }, { state: 'running' }, { state: 'starting' }, { state: 'stopped' }])
  assert.equal(summary.tone, 'danger')
  assert.equal(summary.live, 2)
  const idle = L.ballSummary([{ state: 'stopped' }])
  assert.equal(idle.live, 0)
})

// ---- 贴边象限 ----

test('quadrantOf:两端各占两成,中间为 null', () => {
  assert.deepEqual(L.quadrantOf({ x: 1, y: 0 }), { x: 1, y: 0 })
  assert.deepEqual(L.quadrantOf({ x: 0.9, y: 0.1 }), { x: 1, y: 0 })
  assert.deepEqual(L.quadrantOf({ x: 0.5, y: 0.5 }), { x: null, y: null })
  assert.deepEqual(L.quadrantOf(null), null)
})

test('anchoredAxis:按落定事实决定贴哪条边,没有事实就不贴', () => {
  // 事实来自拖动落定:1 贴右/下,-1 贴左/上,0 在带内但不在边上,null 没有事实
  assert.equal(L.anchoredAxis(1, 1280, 44, 1), 1280 - L.FLOAT_MARGIN - 44)
  assert.equal(L.anchoredAxis(1, 720, 44, 1), 720 - L.FLOAT_MARGIN - 44, '窗口缩到 720 后仍贴右下')
  assert.equal(L.anchoredAxis(0, 1280, 44, -1), L.FLOAT_MARGIN)
  assert.equal(L.anchoredAxis(0.5, 1280, 44, 0), null, '带内但不在边上:交给反解值')
  // 贴边带宽 = min(EDGE_RATIO * 跨度, 吸附带)
  assert.equal(L.edgeBand(1280), Math.min(1280 * L.EDGE_RATIO, L.FLOAT_EDGE_SNAP))
  // 实测回归:0.144 * (1280-44) = 178px,不能被认成"贴左边"挪到 8px;
  // 0.8968 只说明"落在贴边带里",事实为 0 时也不能被认成"贴底"(实测 B 标签被挪了 70px)
  assert.equal(L.anchoredAxis(0.144, 1280, 44), null)
  assert.equal(L.anchoredAxis(0.8968, 800, 44, 0), null)
  assert.equal(L.anchoredAxis(0.8968, 800, 44, 1), 800 - L.FLOAT_MARGIN - 44)
  // 没有事实时一律不贴:跨标签来的坐标没有落定事实
  assert.equal(L.anchoredAxis(1, 1280, 44), null)
  assert.equal(L.anchoredAxis(0.5, 1280, 44), null)
})

// ---- 字号档 ----

test('stepFontSize:按档位走,两端停住不绕回', () => {
  assert.equal(L.stepFontSize(L.LOG_FONT_DEFAULT, 1), L.LOG_FONT_DEFAULT + 1)
  assert.equal(L.stepFontSize(L.LOG_FONT_DEFAULT, -1), L.LOG_FONT_DEFAULT - 1)
  assert.equal(L.stepFontSize(L.LOG_FONT_STEPS.length - 1, 1), L.LOG_FONT_STEPS.length - 1, '最大档再点不动')
  assert.equal(L.stepFontSize(0, -1), 0, '最小档再点不动')
  assert.equal(L.stepFontSize(99, 0), L.LOG_FONT_STEPS.length - 1, '越界值先归位')
})

// ---- 日志渲染 ----

test('renderLog:剥离 ANSI 与 CRLF,空输入为空串', () => {
  assert.equal(L.renderLog(''), '')
  assert.equal(L.renderLog(undefined), '')
  assert.equal(L.renderLog('\u001B[31mred\u001B[0m text\r\nline2'), 'red text\nline2')
})

// PTY 首屏是终端初始化序列,只认 CSI 会漏掉单字符 ESC 与字符集切换,残余的 ESC 会显示成可见字符
test('renderLog:剥离单字符 ESC 序列与字符集切换', () => {
  const cases = [
    ['\u001B7', ''],
    ['\u001B8', ''],
    ['\u001B=', ''],
    ['\u001B>', ''],
    ['\u001BM', ''],
    ['\u001B(0', ''],
    ['\u001B)0', ''],
    ['a\u001B7b\u001B8c', 'abc'],
    ['\u001B[?1004h\u001B[?9001h\u001B[?7ltext', 'text'],
  ]
  for (const [input, expected] of cases) assert.equal(L.renderLog(input), expected, JSON.stringify(input))
})

test('renderLog:任意 ESC 残留都会被清掉', () => {
  const noisy = '\u001B[1t\u001B[c\u001B[?1004h\u001B[?9001h\u001B[?7l\u001B[1;1H\u001B7\u001B8\u001B(0\u001B[32mtick 1\u001B[0m'
  assert.equal(L.renderLog(noisy).includes('\u001B'), false)
})

// PTY 清屏是"定位 + 灌满空格", 剥掉控制序列后只剩整行空格, 不该占着日志开头
test('renderLog:纯空白行折叠成空行, 行内缩进保留', () => {
  assert.equal(L.renderLog('\u001B[1;1H' + ' '.repeat(200) + '\ntick 1'), '\ntick 1')
  assert.equal(L.renderLog('     \n   \ntick 2'), '\n\ntick 2')
  assert.equal(L.renderLog('  indented  '), '  indented  ', '行内有内容时不动空白')
})

// 吸底判定: 只看"当前是否贴底"这件事本身, 与何时调用无关
test('isScrolledToBottom:贴底、差一点、离开底部', () => {
  const base = { scrollHeight: 4000, clientHeight: 300 }
  assert.equal(L.isScrolledToBottom({ ...base, scrollTop: 3700 }), true, '恰好贴底')
  assert.equal(L.isScrolledToBottom({ ...base, scrollTop: 3699 }), true, '容差范围内')
  assert.equal(L.isScrolledToBottom({ ...base, scrollTop: 3690 }), false, '超出容差')
  assert.equal(L.isScrolledToBottom({ scrollHeight: 4000, clientHeight: 300, scrollTop: 0 }), false, '在顶部')
  assert.equal(L.isScrolledToBottom({ scrollHeight: 200, clientHeight: 300, scrollTop: 0 }), true, '内容不足一屏')
})

// 同一配置并存多个实例时只显示配置名会让两行完全一样, 无法指认
test('runLabels:重名实例补 #序号, 单实例保持原名', () => {
  const single = [{ id: 'a#1', name: '甲' }, { id: 'b#1', name: '乙' }]
  assert.deepEqual([...L.runLabels(single).values()], ['甲', '乙'], '不同名不加序号')

  const dup = [{ id: 'api#1', name: '接口' }, { id: 'api#2', name: '接口' }, { id: 'web#1', name: '前端' }]
  const labels = L.runLabels(dup)
  assert.equal(labels.get('api#1'), '接口 #1')
  assert.equal(labels.get('api#2'), '接口 #2')
  assert.equal(labels.get('web#1'), '前端', '唯一的那个不加序号')
})

test('runLabels: id 尾段不是数字时不硬凑序号', () => {
  const weird = [{ id: 'x', name: '同名' }, { id: 'y', name: '同名' }]
  const labels = L.runLabels(weird)
  assert.equal(labels.get('x'), '同名')
  assert.equal(labels.get('y'), '同名')
})

test('runLabels: 空与非法输入不抛错', () => {
  assert.equal(L.runLabels(undefined).size, 0)
  assert.equal(L.runLabels([]).size, 0)
})

// 状态不能只靠 8px 圆点的颜色表达
test('STATE_SHORT 覆盖全部状态且与 STATE_TEXT 一一对应', () => {
  assert.deepEqual(Object.keys(L.STATE_SHORT).sort(), Object.keys(L.STATE_TEXT).sort())
  for (const value of Object.values(L.STATE_SHORT)) assert.ok(value.length > 0)
})

// 主视图会话 = 被主视图持有的那条; 悬浮层与设置分区都是全局槽, 只能靠它认出发起方
test('mainSessionOf:只认 retainedBy.mainView 大于零的那条', () => {
  const state = {
    byId: {
      a: { id: 'a', retainedBy: { mainView: 0 } },
      b: { id: 'b', retainedBy: { mainView: 2 } },
      c: { id: 'c', retainedBy: { sidebar: 1 } },
    },
  }
  assert.equal(L.mainSessionOf(state), 'b')
})

test('mainSessionOf:没有主视图会话或语料异常时返回 null, 不猜', () => {
  assert.equal(L.mainSessionOf({ byId: { a: { id: 'a', retainedBy: { mainView: 0 } } } }), null)
  assert.equal(L.mainSessionOf({ byId: {} }), null)
  assert.equal(L.mainSessionOf(undefined), null)
  assert.equal(L.mainSessionOf({ byId: null }), null)
  assert.equal(L.mainSessionOf({ byId: { a: null } }), null)
})

test('renderLog:超过行数上限只留尾巴', () => {
  const body = Array.from({ length: 10 }, (_, index) => `l${index}`).join('\n')
  const rendered = L.renderLog(body, 3)
  assert.equal(rendered, 'l7\nl8\nl9')
})

// ---- 源码守卫 ----

test('client.js 被 IIFE 书挡包裹,顶层零词法声明', () => {
  const trimmed = source.trim()
  assert.ok(trimmed.startsWith('(() => {'), '必须以 IIFE 书挡开头')
  assert.ok(trimmed.endsWith('})()'), '必须以 IIFE 书挡结尾')
})

test('client.js 单击与拖动靠 movedRef 区分,拖动阈值走 isDragMoved', () => {
  // Given 球上只有一种手势:单击循环、拖动移位
  // When 源码里的球点击处理入口 / Then 必须检查 movedRef 才切换形态,否则拖完球会弹浮层
  assert.match(source, /const onBallClick = \(\) => \{[\s\S]{0,200}drag\.movedRef\.current/, '单击处理必须先认 movedRef')
  // 拖动标记只在指针移动里置位,且置位前必须过 isDragMoved(阈值判定只有一个来源)
  const dragStart = source.indexOf('onPointerMove: (event) => {')
  const dragEnd = source.indexOf('onPointerUp: (event) => {', dragStart)
  assert.ok(dragStart > 0 && dragEnd > dragStart, '缺少拖动指针处理')
  const dragBody = source.slice(dragStart, dragEnd)
  assert.match(dragBody, /isDragMoved\(current, \{ x: event\.clientX, y: event\.clientY \}\)/, '拖动标记必须由 isDragMoved 决定')
  assert.match(dragBody, /movedRef\.current = true/, '拖动标记必须在指针移动里置位')
  assert.match(source, /FLOAT_DRAG_THRESHOLD = 3/, '阈值常量必须落在 3px')
})

test('client.js 落点管线:球位夹取后展开卡片按球落点排,展开不复用球的拖动把手', () => {
  assert.match(source, /const cardAt = ballBox === null \|\| viewport === null/u, '展开态落点必须由球的落点派生')
  assert.match(source, /expandPlacement\(\{ ball: ballBox, ballWidth: ballSize\.width/u, '球宽单独传:球的落点只有坐标')
  assert.match(source, /clampFloatPlacement\(\{ x: ballAt\.x, y: ballAt\.y, width: ballSize\.width, height: ballSize\.height, viewport \}\)/u, '球形态落点必须夹取')
  assert.match(source, /normalizePlacement\(\{ \.\.\.placed/, '落点必须归一化后持久化')
  assert.match(source, /localStorage\.setItem\(PLACEMENT_KEY/, '位置必须写入 localStorage')
  assert.match(source, /PLACEMENT_KEY = 'rd-float-placement'/, '键名必须带插件前缀')
  // 卡片落点不许读自己的实测尺寸:高度变→落点变→高度变,是闭环
  assert.doesNotMatch(source, /cardBox/u, '卡片尺寸测量必须删除,落点只由契约尺寸与球的落点决定')
})

test('client.js 单容器:整个浮层只有球与展开卡片两个形状,没有并排窗', () => {
  // Given 一个浮动根两种形状/XOR 渲染
  assert.match(source, /const floating = mode === FLOAT_MODES\[0\]/, '形态分流只有球与展开两支')
  assert.match(source, /className: 'rd-float rd-float--card'/, '展开态是同一个浮动根的卡片形状')
  assert.match(source, /className: 'rd-float rd-float--ball rd-float--' \+ tone/, '球形态复用同一个浮动根类名')
  // Then 旧三窗实现的类名与函数全部消失,不留兼容层
  assert.doesNotMatch(source, /rd-drawers?\b/, '侧滑窗类名必须彻底移除')
  assert.doesNotMatch(source, /class name: 'rd-peek'|'rd-peek'/, '快速浮层类名必须彻底移除')
  assert.doesNotMatch(source, /function QuickPeek\(|function LogDrawer\(|function ConfigPanel\(/, '旧组件必须删除')
  assert.doesNotMatch(source, /layoutDrawers|openDrawerWindows|closeDrawerWindows|drawerFocusStack|clampDrawerWidth/, '旧布局函数必须删除')
  // overlay 根在地面层,规则里必须显式关掉指针事件;规则体到第一个换行(单行规则)为止
  const overlayStart = source.indexOf('.rd-overlay{')
  const overlayRule = source.slice(overlayStart, source.indexOf('\n', overlayStart))
  assert.ok(overlayRule.includes('--rd-accent'), 'overlay 根规则必须自带包局部 token')
  assert.ok(overlayRule.includes('pointer-events:none'), 'overlay 根必须 click-through')
  // 元素自身必须重新打开指针事件,否则 overlay 根的 none 会一路继承下去,浮层点不到
  assert.ok(/\.rd-float\{[^\n]*pointer-events:auto/.test(source), '浮动根自己接管指针事件')
  // 模态遮罩已随设置页离开悬浮窗而删除:这一层不剩任何接管指针事件的叠加层
  assert.ok(!/\.rd-modal\{/.test(source), '模态遮罩样式必须删干净')
})

// ---- 实测暴露的四个缺陷:D14 键盘 / 多标签 / 工具条类名 / 窄屏宽度(2026-12-09 隔离宿主实测) ----

test('client.js 键盘焦点环:球与浮层里的控件都必须自带可见焦点样式', () => {
  // 浮层根是 pointer-events:none 的独立层,宿主全局的焦点样式到不了这里;不加自带规则,
  // Tab 到球时只有浏览器默认环(实测为空),键盘用户看不出焦点在哪
  assert.match(source, /\.rd-float:focus-visible\{outline:2px solid var\(--dsw-alias-state-business-primary\)/, '球必须有焦点环')
  assert.match(source, /\.rd-overlay button:focus-visible[^{]*\{outline:2px solid var\(--dsw-alias-state-business-primary\)/, '浮层内按钮必须有焦点环')
  // 球是真实按钮:原生 Tab/Enter/Space 可激活,不许改成 div + 手写 role
  assert.match(source, /function FloatBall\(\{[\s\S]{0,1600}return h\('button', \{/, '球必须是真实 button')
})

test('client.js Esc:先收候选列表,再收展开态;焦点在宿主设置页时让出去', () => {
  // 设置页不再是这一层的模态(Esc 不再有"先收模态"这一步):模态外壳随设置页离开而删除
  assert.doesNotMatch(source, /function ModalShell\(/, '模态外壳必须删干净')
  // 展开态的 Esc 监听:按也要看形态分流,依赖数组必须带 mode;候选列表开着时先收它
  const start = source.indexOf("if (event.key !== 'Escape' || event.defaultPrevented) return")
  assert.ok(start > 0, '缺少展开态的 Esc 处理')
  const body = source.slice(start, start + 900)
  assert.match(body, /setMode\(FLOAT_MODES\[0\]\)/, '展开态 Esc 回球形态')
  assert.match(source, /setPickerOpen\(\(current\) => \{/, '候选列表开着时 Esc 先收列表')
  // 设置页不在这一层:
  // settingsOpen 随设置页离开悬浮窗而删除,依赖只剩形态与候选列表开关
  assert.match(source, /\}, \[mode, pickerOpen\]\)/, 'Esc 监听的 effect 必须依赖 mode / pickerOpen')
  assert.doesNotMatch(source, /\[mode, settingsOpen, pickerOpen\]/, 'settingsOpen 必须从依赖里删掉')
  // 搜索框里按 Esc 先给输入框(原生清空),不收起浮层
  assert.match(body, /rd-log__search/, '搜索框内的 Esc 不得被抢走')
})

test('client.js 工具条按钮的类名不能被调用方传进来的追加类顶掉', () => {
  const start = source.indexOf('const barButton = (props, text)')
  const body = source.slice(start, start + 400)
  const spread = body.indexOf('...props')
  const className = body.indexOf("className: 'rd-btn'")
  assert.ok(spread >= 0 && className > spread, 'props 必须在基础类名之前展开,否则 rd-btn 尺寸口径丢失')
})

test('client.js 球位跨标签同步:localStorage 的 storage 事件要能让本页按同一份坐标落位', () => {
  // 实测:两个标签共用归一化坐标,但 B 标签不刷新就停在旧位置,storage 事件到了却没人听
  assert.match(source, /addEventListener\('storage', read\)/, '必须监听 storage 事件')
  assert.match(source, /storedRef\.current = serializePlacement\(ratio\)/, '自己写出去的那一份要登记,免得回声重算')
  assert.match(source, /if \(raw === storedRef\.current\) return/, '自己写出去的回声必须忽略')
  // 形态存 sessionStorage:各标签独立,不跨页同步
  assert.match(source, /sessionStorage\.setItem\(FLOAT_PREF_KEY/, '形态偏好必须存 sessionStorage')
  assert.doesNotMatch(source, /localStorage\.setItem\(FLOAT_PREF_KEY/, '形态偏好不得写进 localStorage(会跨标签串形态)')
})

test('snapToEdgesOnly:吸附带外原样保留,带内贴边,只有越出视口的才收回', () => {
  // 落定后的位置必须能原样反解回来:否则来源标签停在 x=178,别的标签按归一化坐标反解成 x=8
  const viewport = { width: 1280, height: 800 }
  const spot = { x: 178, y: 178, width: 44, height: 44 }
  assert.deepEqual(L.snapToEdgesOnly({ ...spot, viewport }), { x: 178, y: 178 }, '带外的位置必须原样保留')
  // 落点贴边(用户就是拖到边上)同样原样保留,不再被夹进边距
  assert.deepEqual(L.snapToEdgesOnly({ x: 8, y: 8, width: 44, height: 44, viewport }), { x: 8, y: 8 })
  // 越出视口的才收回:拖动中松手可能在视口外
  assert.deepEqual(L.snapToEdgesOnly({ x: 5000, y: -40, width: 44, height: 44, viewport }), { x: 1280 - 8 - 44, y: 8 })
  // 吸附:距边在吸附带内就把那条边贴死;带外一格不动
  assert.deepEqual(L.snapToEdges({ x: 60, y: 60, width: 44, height: 44, viewport }), { x: 8, y: 8 }, '距边 52px 在 100px 吸附带内,贴到边距')
  assert.deepEqual(L.snapToEdges({ x: 300, y: 300, width: 44, height: 44, viewport }), { x: 300, y: 300 }, '带外不动')
  // 归一化往返:落定(吸附后)的坐标必须能由存储值 1px 内反解回来
  const ratio = L.normalizePlacement({ ...spot, viewport })
  const back = L.denormalizePlacement({ ratio, width: 44, height: 44, viewport })
  assert.ok(Math.abs(back.x - spot.x) <= 1 && Math.abs(back.y - spot.y) <= 1, '反解必须与落点一致')
})

test('候选列表的底栏不进滚动区:rd-pick 有 max-height,底栏塞进去会被裁掉看不到「启动」', () => {
  // 实测缺陷:FloatPicker 自带一份 rd-float__foot 塞在 rd-pick 内,而 rd-pick 是
  // max-height:180px 的滚动容器,底栏随滚动内容一起被卡片 overflow:hidden 裁掉 118px,
  // 用户打开「已有配置」根本看不到「启动」按钮。底栏必须只属于卡片。
  const picker = source.slice(source.indexOf('function FloatPicker'), source.indexOf('function ModalShell'))
  assert.ok(picker.length > 0, '必须能定位 FloatPicker')
  assert.ok(!picker.includes('rd-float__foot'), 'FloatPicker 内不得再出现底栏')
  assert.ok(picker.includes("className: 'rd-pick'"), 'FloatPicker 根节点仍是滚动容器 rd-pick')

  const foot = source.slice(source.indexOf('function FloatFoot'), source.indexOf('function FloatPicker'))
  assert.ok(foot.includes('pickerOpen'), '底栏必须知道 picker 是否打开')
  assert.ok(foot.includes("'data-action': 'picker-start'"), 'picker 模式下底栏提供启动按钮')
  assert.ok(foot.includes("'data-action': 'picker-close'"), 'picker 模式下底栏提供取消按钮')
  // rd-pick 仍在卡片内、且不再包含底栏
  const card = source.slice(source.indexOf('pickerOpen ? h(FloatPicker'), source.indexOf('h(FloatFoot,'))
  assert.ok(!card.includes('rd-float__foot'), '卡片里 picker 与底栏必须是兄弟关系')
})
