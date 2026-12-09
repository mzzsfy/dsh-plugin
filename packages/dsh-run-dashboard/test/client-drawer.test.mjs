// M5 侧滑窗多开并排的纯逻辑单测:从 client.js 的 LOGIC 段求值,不起 DOM、不装 React。
// 覆盖:并排宽度分配(等分/缩放/避让/上限)、窗口集合的增删与栈顶(z-index)、打开即聚焦与满窗替换、
// 拖宽与相邻窗的联动、右栏避让、日志导出文件名与正文、搜索命中/跳转/高亮分段、字号档、
// 偏好容错,以及源码守卫(多窗渲染、工具条每一项、开关结构、样式只用宿主槽位)。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import assert from 'node:assert/strict'

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT = join(PKG_ROOT, 'src', 'client.js')
const source = readFileSync(CLIENT, 'utf8')

// 求值 client.js 的两段 LOGIC(顶层常量段 + factory 内纯函数段)。
// 末尾显式列出导出名:新增纯函数必须同步登记,漏登记即拿不到引用
const EXPORTS = [
  'DRAWER_DEFAULT_WIDTH', 'DRAWER_MAX_RATIO', 'DRAWER_MIN_WIDTH', 'DRAWER_MAX_WINDOWS',
  'DRAWER_GUTTER', 'DRAWER_FLOOR_MIN', 'DRAWER_Z_BASE', 'LOG_FONT_STEPS', 'LOG_FONT_DEFAULT',
  'EMPTY_PAIRS', 'LOG_LINES_LIMIT',
  'drawerMaxWidth', 'drawerFloorOf', 'clampDrawerWidth', 'drawerSpanOf', 'layoutDrawers',
  'openDrawerWindows', 'drawerFocusStack', 'drawerTopOf', 'normalizeFocusStack', 'closeDrawerWindows', 'drawerZOf', 'drawerLabelOf',
  'drawerWidthFromDrag', 'rightSidebarAvoid',
  'exportFileName', 'exportLogText', 'searchLog', 'stepHit', 'stepFontSize', 'fontSizeOf',
  'normalizeDrawerPref', 'adoptReplacementRuns', 'splitMatches', 'renderLog',
]

function loadLogic() {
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
  return new Function(`${segments.join('\n')}\nreturn { ${EXPORTS.join(', ')} }`)()
}

const L = loadLogic()
const VIEWPORT = { width: 1280, height: 800 }

const sumWidths = (boxes) => boxes.reduce((sum, box) => sum + box.width, 0)
// 相邻窗之间不留重叠:左侧窗的右缘 <= 右侧窗的左缘
const noOverlap = (boxes) => boxes.every((box, index) => index === 0 || boxes[index - 1].right <= box.left + 0)
// 整组贴右缘:最后一扇的右缘等于可用跨度
const flushRight = (boxes, span) => Math.abs((boxes[boxes.length - 1]?.right ?? 0) - span) <= 1

// ---- 并排宽度分配 ----

test('layoutDrawers:三扇同宽并排,自左向右互不重叠且整组贴右缘', () => {  const boxes = L.layoutDrawers({
    entries: [{ id: 'a', width: 360 }, { id: 'b', width: 360 }, { id: 'c', width: 360 }],
    viewport: VIEWPORT,
  })
  assert.deepEqual(boxes.map((box) => box.id), ['a', 'b', 'c'], '顺序必须与传入一致')
  assert.equal(sumWidths(boxes), 360 * 3)
  assert.ok(noOverlap(boxes), '三扇窗互不遮挡')
  assert.ok(flushRight(boxes, VIEWPORT.width), '整组贴右缘')
  // 相邻窗之间的空隙正好是 gutter
  assert.equal(boxes[1].left - boxes[0].right, L.DRAWER_GUTTER)
  assert.equal(boxes[2].left - boxes[1].right, L.DRAWER_GUTTER)
})

test('layoutDrawers:各窗宽度不同时左缘依次前移,总宽等于各窗之和加间距', () => {
  const boxes = L.layoutDrawers({
    entries: [{ id: 'a', width: 300 }, { id: 'b', width: 540 }, { id: 'c', width: 200 }],
    viewport: VIEWPORT,
  })
  assert.equal(boxes[0].right, boxes[1].left - L.DRAWER_GUTTER)
  assert.equal(boxes[1].right, boxes[2].left - L.DRAWER_GUTTER)
  assert.ok(flushRight(boxes, VIEWPORT.width))
  assert.equal(boxes[1].left, 1280 - 540 - 200 - L.DRAWER_GUTTER)
  assert.equal(boxes[2].left, 1280 - 200)
  assert.ok(noOverlap(boxes))
})

test('layoutDrawers:单窗等价于贴右摆放,没有间距', () => {
  const boxes = L.layoutDrawers({ entries: [{ id: 'a', width: 540 }], viewport: VIEWPORT })
  assert.deepEqual(boxes[0], { id: 'a', index: 0, width: 540, right: 1280, left: 740 })
})

test('layoutDrawers:横向装不下时按比例压缩,不产生负宽度也不越出视口', () => {
  const boxes = L.layoutDrawers({
    entries: [{ id: 'a', width: 1152 }, { id: 'b', width: 1152 }, { id: 'c', width: 1152 }],
    viewport: VIEWPORT,
  })
  assert.ok(boxes.every((box) => box.width > 0 && box.left >= 0), JSON.stringify(boxes))
  // 按比例压缩到可用跨度内(取整最多差几像素),不会越出视口
  assert.ok(sumWidths(boxes) + L.DRAWER_GUTTER * 2 <= VIEWPORT.width)
  assert.ok(boxes[2].right <= VIEWPORT.width)
  assert.ok(noOverlap(boxes))
})

test('layoutDrawers:被拖的那一扇钉在自己的宽度上,拖宽不会被比例压缩吃掉', () => {
  // 实测暴露的缺陷:三扇并排时拖最右那扇的左缘,记录宽度从 540 涨到 640,
  // 但按比例全组重算后它自己反而从 422 缩到 413——"往上拖反而变窄"
  const before = L.layoutDrawers({
    entries: [{ id: 'a', width: 540 }, { id: 'b', width: 540 }, { id: 'c', width: 540 }],
    viewport: VIEWPORT,
  })
  const after = L.layoutDrawers({
    entries: [{ id: 'a', width: 540 }, { id: 'b', width: 540 }, { id: 'c', width: 640 }],
    viewport: VIEWPORT,
    pinId: 'c',
  })
  const beforeC = before.find((box) => box.id === 'c')
  const afterC = after.find((box) => box.id === 'c')
  assert.ok(afterC.width > beforeC.width, `拖宽后应更宽:${beforeC.width} → ${afterC.width}`)
  assert.equal(afterC.width, 640, '被固定的一扇按自己的愿望值落定')
  // 其余两扇让出空间,但仍在视口内、互不重叠、整组贴右缘
  assert.ok(noOverlap(after), JSON.stringify(after))
  assert.ok(flushRight(after, VIEWPORT.width), JSON.stringify(after))
  assert.ok(after.every((box) => box.width >= 1))
})

test('layoutDrawers:固定的那一扇超出整组可用空间时按可用空间封顶', () => {
  const boxes = L.layoutDrawers({
    entries: [{ id: 'a', width: 300 }, { id: 'b', width: 5000 }],
    viewport: VIEWPORT,
    pinId: 'b',
  })
  const pinned = boxes.find((box) => box.id === 'b')
  assert.equal(pinned.width, L.drawerSpanOf(VIEWPORT, 0) - L.DRAWER_GUTTER, '不超过可用跨度,仍给邻居留出间距')
  assert.ok(boxes.every((box) => box.width >= 1 && box.left >= 0), JSON.stringify(boxes))
})

test('layoutDrawers:贴右时按避让量让出右栏', () => {  const boxes = L.layoutDrawers({ entries: [{ id: 'a', width: 400 }, { id: 'b', width: 400 }], viewport: VIEWPORT, avoid: 300 })
  assert.equal(L.drawerSpanOf(VIEWPORT, 300), 980)
  assert.equal(boxes[1].right, 980)
  assert.ok(flushRight(boxes, 980))
})

test('layoutDrawers:空集合与坏输入返回空数组', () => {
  assert.deepEqual(L.layoutDrawers({ entries: [], viewport: VIEWPORT }), [])
  assert.deepEqual(L.layoutDrawers({ entries: null, viewport: VIEWPORT }), [])
  assert.deepEqual(L.layoutDrawers(), [])
  // 宽度缺失的条目按 0 处理,压缩后仍不小于 1px
  const boxes = L.layoutDrawers({ entries: [{ id: 'x' }, { id: 'y', width: 100 }], viewport: VIEWPORT })
  assert.ok(boxes[0].width >= 1)
})

test('layoutDrawers:三扇窗分配后每扇都在视口内(与 clampDrawerWidth 的 count 一致)', () => {
  const count = 3
  const widths = ['a', 'b', 'c'].map(() => L.clampDrawerWidth(L.DRAWER_DEFAULT_WIDTH, VIEWPORT, { count }))
  const boxes = L.layoutDrawers({ entries: widths.map((width, index) => ({ id: String(index), width })), viewport: VIEWPORT })
  assert.ok(boxes.every((box) => box.left >= 0 && box.right <= VIEWPORT.width))
  assert.equal(new Set(widths).size, 1, '同宽偏好下各窗等宽')
})

test('layoutDrawers:压缩后整组右缘精确落在可用跨度上(取整丢的像素补给最左扇)', () => {
  // 三扇各 540 装不下 1280:压缩后总宽必须严格等于可用跨度,否则右缘留 1-2px 缝
  const viewport = { width: 1280, height: 800 }
  const widths = ['a', 'b', 'c'].map(() => L.clampDrawerWidth(540, viewport, { count: 3 }))
  const boxes = L.layoutDrawers({ entries: widths.map((width, index) => ({ id: String(index), width })), viewport })
  assert.equal(boxes.at(-1).right, viewport.width, '压缩后整组必须精确贴右缘')
  assert.equal(boxes[0].left, 0, '压缩后最左扇贴左缘')
  assert.equal(sumWidths(boxes) + L.DRAWER_GUTTER * 2, viewport.width)
  assert.ok(noOverlap(boxes))
})

test('layoutDrawers:未压缩时各窗按自己的宽度摆,不吃满可用空间', () => {
  const boxes = L.layoutDrawers({ entries: [{ id: 'a', width: 300 }, { id: 'b', width: 200 }], viewport: VIEWPORT })
  assert.deepEqual(boxes.map((box) => box.width), [300, 200], '宽度必须原样保留')
  assert.equal(boxes[1].right, VIEWPORT.width, '整组贴右缘')
  assert.equal(boxes[0].left, VIEWPORT.width - 200 - L.DRAWER_GUTTER - 300)
})

test('layoutDrawers:避让量同样精确反映在右缘上', () => {
  const boxes = L.layoutDrawers({
    entries: [{ id: 'a', width: 540 }, { id: 'b', width: 540 }, { id: 'c', width: 540 }],
    viewport: VIEWPORT,
    avoid: 320,
  })
  assert.equal(boxes.at(-1).right, VIEWPORT.width - 320, '右缘让出右栏宽度')
  assert.ok(noOverlap(boxes))
})

// ---- 宽度上下限与下限阶梯 ----
test('drawerMaxWidth:视口 90% 减避让,避让吃掉上限时退回 90%', () => {
  assert.equal(L.drawerMaxWidth(VIEWPORT, 0), Math.floor(1280 * L.DRAWER_MAX_RATIO))
  assert.equal(L.drawerMaxWidth(VIEWPORT, 300), Math.floor(1280 * L.DRAWER_MAX_RATIO) - 300)
  assert.equal(L.drawerMaxWidth(VIEWPORT, 5000), Math.floor(1280 * L.DRAWER_MAX_RATIO))
  assert.equal(L.drawerMaxWidth(null), L.DRAWER_DEFAULT_WIDTH)
})

test('drawerFloorOf:装得下按 360,装不下按分摊,底线 240', () => {
  assert.equal(L.drawerFloorOf(1280, 3), L.DRAWER_MIN_WIDTH)
  // 可用 600,三扇均分 200:低于底线,按底线 240
  assert.equal(L.drawerFloorOf(600, 3), L.DRAWER_FLOOR_MIN)
  // 可用 900,三扇均分 300
  assert.equal(L.drawerFloorOf(900, 3), 300)
  // 可用 1050,三扇均分 350
  assert.equal(L.drawerFloorOf(1050, 3), 350)
  assert.equal(L.drawerFloorOf(0, 0), L.DRAWER_MIN_WIDTH)
})

test('clampDrawerWidth:三窗并排时下限按分摊,不再把每扇都顶到 360', () => {
  const one = L.clampDrawerWidth(540, VIEWPORT, { count: 1 })
  assert.equal(one, 540, '单窗不受分摊影响')
  // 上限仍是 90% 视口(1280 下三扇 360 装得下,分摊下限仍是 360)
  assert.equal(L.clampDrawerWidth(9999, VIEWPORT, { count: 3 }), Math.floor(1280 * L.DRAWER_MAX_RATIO))
  assert.equal(L.clampDrawerWidth(10, VIEWPORT, { count: 3 }), L.DRAWER_MIN_WIDTH)
})

test('clampDrawerWidth:窄视口下三扇必须同时装得下(下限降到分摊值)', () => {
  const narrow = { width: 760, height: 600 }
  // 三扇 540 = 1632 > 760,夹取后必须收到装得下的宽度
  const three = L.clampDrawerWidth(540, narrow, { count: 3 })
  assert.equal(three, 540, '760 宽下三扇等分为 600:540 仍在上下限内')
  // 极窄视口:上限 84px 已低于设计下限,三扇分摊 20px,夹取必须把它压到分摊值而不是顶回 360
  const tiny = { width: 100, height: 500 }
  const squeezed = L.clampDrawerWidth(540, tiny, { count: 3 })
  assert.ok(squeezed < L.DRAWER_MIN_WIDTH, '100 宽塞三扇 360 装不下,下限必须放宽')
  assert.ok(squeezed <= L.drawerMaxWidth(tiny), '夹取结果不超过上限')
  // 下限有 240 的底线,上限更小时以上限为准
  assert.equal(squeezed, Math.min(L.drawerMaxWidth(tiny), L.drawerFloorOf(L.drawerMaxWidth(tiny) - L.DRAWER_GUTTER * 2, 3)))
  // 单窗在同一个窄视口里仍按原宽(上限与分摊都容许)
  assert.equal(L.clampDrawerWidth(540, narrow, { count: 1 }), 540)
})

test('clampDrawerWidth:并排时避让量同步收窄上限', () => {
  assert.equal(L.clampDrawerWidth(5000, VIEWPORT, { avoid: 200 }), Math.floor(1280 * L.DRAWER_MAX_RATIO) - 200)
})

// ---- 窗口集合:打开 / 聚焦 / 替换 / 关闭 / z 序 ----

test('openDrawerWindows:顺序追加到最右,未满三扇不替换', () => {
  const first = L.openDrawerWindows([], 'a#1')
  assert.deepEqual(first.order, ['a#1'])
  assert.equal(first.changed, true)
  assert.equal(first.focus, 'a#1')
  assert.equal(first.replaced, null)
  const third = L.openDrawerWindows(['a#1', 'b#1'], 'c#1')
  assert.deepEqual(third.order, ['a#1', 'b#1', 'c#1'])
})

test('openDrawerWindows:同一 run 再次打开只聚焦,不重复开也不改顺序', () => {
  const again = L.openDrawerWindows(['a#1', 'b#1'], 'a#1')
  assert.equal(again.changed, false)
  assert.equal(again.focus, 'a#1')
  assert.deepEqual(again.order, ['a#1', 'b#1'], '已打开时顺序不动')
})

test('openDrawerWindows:满三扇时替换最旧的一扇,并报出被替换者', () => {
  const full = L.openDrawerWindows(['a#1', 'b#1', 'c#1'], 'd#1')
  assert.deepEqual(full.order, ['b#1', 'c#1', 'd#1'])
  assert.equal(full.replaced, 'a#1')
  assert.equal(full.focus, 'd#1')
  // 连开第四、第五个:始终保留最近三扇
  const fifth = L.openDrawerWindows(full.order, 'e#1')
  assert.deepEqual(fifth.order, ['c#1', 'd#1', 'e#1'])
  assert.equal(fifth.replaced, 'b#1')
})

test('openDrawerWindows:坏 runId 不改动集合,上限可配', () => {
  assert.deepEqual(L.openDrawerWindows(['a#1'], ''), { order: ['a#1'], changed: false, focus: null, replaced: null })
  assert.deepEqual(L.openDrawerWindows(['a#1'], null), { order: ['a#1'], changed: false, focus: null, replaced: null })
  assert.deepEqual(L.openDrawerWindows(['a#1', 'b#1'], 'c#1', 2).order, ['b#1', 'c#1'])
})

test('drawerFocusStack:聚焦只改 z 序栈,不动横向摆放顺序', () => {
  const order = ['a#1', 'b#1', 'c#1']
  // 点最左那扇:a 只被移到栈尾拿最高 z-index
  assert.deepEqual(L.drawerFocusStack(order, 'a#1'), ['b#1', 'c#1', 'a#1'])
  // 原数组不被改写(列位复用同一份状态)
  assert.deepEqual(order, ['a#1', 'b#1', 'c#1'], '入参不得被原地改写')
  // 点栈顶那扇:集合不变
  assert.deepEqual(L.drawerFocusStack(order, 'c#1'), order)
  // 不在集合里的 id:原样返回
  assert.deepEqual(L.drawerFocusStack(order, 'zzz'), order)
  assert.deepEqual(L.drawerFocusStack(null, 'a'), [])
})

test('drawerTopOf:取聚焦栈里最后一个仍可见的窗', () => {
  assert.equal(L.drawerTopOf(['b#1', 'c#1', 'a#1'], ['a#1', 'b#1', 'c#1']), 'a#1')
  // 栈尾那扇已经关掉:退到仍在可见集合里的最后一个
  assert.equal(L.drawerTopOf(['b#1', 'c#1'], ['a#1', 'b#1']), 'b#1')
  assert.equal(L.drawerTopOf([], ['a#1']), null)
  assert.equal(L.drawerTopOf(null, null), null)
})

test('normalizeFocusStack:可见集合一个不落、已消失的移出', () => {
  // 新出现的窗接在栈尾
  assert.deepEqual(L.normalizeFocusStack(['a#1'], ['a#1', 'b#1']), ['a#1', 'b#1'])
  // 已消失的窗移出,相对次序保留
  assert.deepEqual(L.normalizeFocusStack(['b#1', 'gone#1', 'a#1'], ['a#1', 'b#1']), ['b#1', 'a#1'])
  assert.deepEqual(L.normalizeFocusStack([], []), [])
})

test('归一后再聚焦:偏好里留的是上一代实例 id 时,点新窗仍然生效', () => {
  // 这是实测暴露过的缺陷:focusStack 初值来自上次会话的偏好,id 已被新实例替换;
  // 直接拿过期栈做 drawerFocusStack 会"找不到就不动",点窗等于什么都没发生
  const stale = ['svc-alpha#1', 'svc-beta#1', 'svc-gamma#1']
  const live = ['svc-alpha#2', 'svc-beta#2', 'svc-gamma#2']
  assert.deepEqual(L.drawerFocusStack(stale, 'svc-alpha#2'), stale, '不归一时:过期栈里没有新 id,聚焦空转')
  const base = L.normalizeFocusStack(stale, live)
  assert.deepEqual(L.drawerFocusStack(base, 'svc-alpha#2'), ['svc-beta#2', 'svc-gamma#2', 'svc-alpha#2'], '归一后:被点的窗提到栈顶')
})

test('closeDrawerWindows:移出单扇,其余相对次序不变', () => {
  assert.deepEqual(L.closeDrawerWindows(['a#1', 'b#1', 'c#1'], 'b#1'), ['a#1', 'c#1'])
  assert.deepEqual(L.closeDrawerWindows(['a#1'], 'a#1'), [])
  assert.deepEqual(L.closeDrawerWindows(null, 'a#1'), [])
})

test('drawerZOf:z-index 随顺序单调递增,栈顶最高;不在集合里给基准', () => {
  const order = ['a#1', 'b#1', 'c#1']
  assert.equal(L.drawerZOf(order, 'a#1'), L.DRAWER_Z_BASE)
  assert.equal(L.drawerZOf(order, 'c#1'), L.DRAWER_Z_BASE + 2)
  assert.ok(L.drawerZOf(order, 'c#1') > L.drawerZOf(order, 'b#1'))
  assert.equal(L.drawerZOf(order, 'gone'), L.DRAWER_Z_BASE)
})

test('drawerLabelOf:给出"第几扇/共几扇"', () => {
  assert.equal(L.drawerLabelOf(['a#1', 'b#1', 'c#1'], 'b#1'), '2/3')
  assert.equal(L.drawerLabelOf(['a#1'], 'a#1'), '1/1')
  assert.equal(L.drawerLabelOf(['a#1'], 'x'), '')
})

// ---- 拖宽与并排联动 ----

test('drawerWidthFromDrag:向左拖变宽、向右拖变窄,夹在上下限内', () => {
  const base = { startWidth: 400, startX: 700, viewport: VIEWPORT, count: 3 }
  assert.equal(L.drawerWidthFromDrag({ ...base, x: 600 }), 500)
  assert.equal(L.drawerWidthFromDrag({ ...base, x: 800 }), L.DRAWER_MIN_WIDTH, '变窄到设计下限停住')
  // 越过上限
  assert.equal(L.drawerWidthFromDrag({ ...base, x: -5000 }), Math.floor(1280 * L.DRAWER_MAX_RATIO))
  // 越过下限(三窗分摊下限)
  const floor = L.clampDrawerWidth(0, VIEWPORT, { count: 3 })
  assert.equal(L.drawerWidthFromDrag({ ...base, x: 5000 }), floor)
})

test('拖宽一扇窗后:布局重算,邻居让出空间但自身宽度不变', () => {
  const before = L.layoutDrawers({
    entries: [{ id: 'a', width: 300 }, { id: 'b', width: 300 }, { id: 'c', width: 300 }],
    viewport: VIEWPORT,
  })
  const widened = L.drawerWidthFromDrag({ startWidth: 300, startX: before[0].left, x: before[0].left - 200, viewport: VIEWPORT, count: 3 })
  const after = L.layoutDrawers({
    entries: [{ id: 'a', width: widened }, { id: 'b', width: 300 }, { id: 'c', width: 300 }],
    viewport: VIEWPORT,
  })
  assert.equal(widened, 500, '拖宽 200px')
  assert.equal(after[0].width, 500, '拖宽的那扇变宽')
  assert.ok(after[0].left < before[0].left, '左缘左移')
  assert.equal(after[1].width, 300, '相邻窗宽度不变')
  assert.equal(after[2].left, VIEWPORT.width - 300, '最右窗不动')
  assert.ok(noOverlap(after))
  // 拖宽到 90% 视口后:三扇仍互不遮挡(总宽超出时由布局按比例压缩)
  const huge = L.drawerWidthFromDrag({ startWidth: 300, startX: before[0].left, x: -5000, viewport: VIEWPORT, count: 3 })
  const squeezed = L.layoutDrawers({
    entries: [{ id: 'a', width: huge }, { id: 'b', width: 300 }, { id: 'c', width: 300 }],
    viewport: VIEWPORT,
  })
  assert.ok(noOverlap(squeezed))
  assert.ok(squeezed[2].right <= VIEWPORT.width)
})

test('rightSidebarAvoid:读到正数就避让,缺席/非法/非正值一律 0', () => {
  assert.equal(L.rightSidebarAvoid(() => '320px'), 320)
  assert.equal(L.rightSidebarAvoid(() => ' 288 '), 288)
  assert.equal(L.rightSidebarAvoid(() => ''), 0)
  assert.equal(L.rightSidebarAvoid(() => 'auto'), 0)
  assert.equal(L.rightSidebarAvoid(() => '-40px'), 0)
  assert.equal(L.rightSidebarAvoid(null), 0)
  assert.equal(L.rightSidebarAvoid(() => { throw new Error('boom') }), 0)
})

// ---- 导出 ----

test('exportFileName:不合法的字符换下划线,尾缀 .log', () => {
  assert.equal(L.exportFileName({ name: 'demo (Spring Boot)' }), 'demo_(Spring_Boot).log')
  assert.equal(L.exportFileName({ name: 'a/b:c*d?e"f<g>h|i' }), 'a_b_c_d_e_f_g_h_i.log')
  assert.equal(L.exportFileName({ name: '  .  ' }), 'run.log')
  assert.equal(L.exportFileName({ configId: 'svc-alpha' }), 'svc-alpha.log')
  assert.equal(L.exportFileName(null), 'run.log')
})

test('exportLogText:保留原始内容(不剥 ANSI),末尾补一个换行', () => {
  assert.equal(L.exportLogText('a\u001B[31mb'), 'a\u001B[31mb\n')
  assert.equal(L.exportLogText('a\n'), 'a\n')
  assert.equal(L.exportLogText(''), '')
  assert.equal(L.exportLogText(undefined), '')
})

// ---- 搜索 ----

const LINES = ['alpha ready', 'tick 1 ALPHA', 'beta tick', 'alpha and alpha again']

test('searchLog:大小写不敏感,同一行多处命中分别计数,给出行号表', () => {
  const found = L.searchLog(LINES, 'alpha')
  assert.equal(found.count, 4)
  assert.equal(found.firstLine, 0)
  assert.deepEqual(found.rows, [0, 1, 3])
  assert.deepEqual(L.searchLog(LINES, 'ALPHA').rows, [0, 1, 3], '查询大小写不影响结果')
})

test('searchLog:空查询与无命中', () => {
  assert.deepEqual(L.searchLog(LINES, ''), { count: 0, firstLine: -1, rows: [] })
  assert.deepEqual(L.searchLog(LINES, 'zzz'), { count: 0, firstLine: -1, rows: [] })
  assert.deepEqual(L.searchLog(null, 'a'), { count: 0, firstLine: -1, rows: [] })
})

test('stepHit:命中下标之间上下循环,头尾互通', () => {
  // 入参是"共几处命中"与"当前第几处"下标,不是行号——行号在跨窗时重复,当下标用必然错位
  assert.equal(L.stepHit(3, 0, 1), 1)
  assert.equal(L.stepHit(3, 1, 1), 2)
  assert.equal(L.stepHit(3, 2, 1), 0, '最后一处再往下回到第一处')
  assert.equal(L.stepHit(3, 0, -1), 2, '第一处再往上回到最后一处')
  // 越界值(命中表刚变短)先归位再走一步:向下从第一处起、向上从最后一处起
  assert.equal(L.stepHit(3, 9, 1), 1, '越界向下:归到第一处再走一步')
  assert.equal(L.stepHit(3, -1, 1), 1)
  assert.equal(L.stepHit(3, -1, -1), 1, '越界向上:归到最后一处再走一步')
  assert.equal(L.stepHit(0, 0, 1), -1)
  assert.equal(L.stepHit(Number.NaN, 0, 1), -1)
})

test('splitMatches:命中处切成三段,空查询整行一段', () => {
  assert.deepEqual(L.splitMatches('tick ALPHA now', 'alpha'), [
    { hit: false, text: 'tick ' },
    { hit: true, text: 'ALPHA' },
    { hit: false, text: ' now' },
  ])
  assert.deepEqual(L.splitMatches('nothing', 'alpha'), [{ hit: false, text: 'nothing' }])
  assert.deepEqual(L.splitMatches('x', ''), [{ hit: false, text: 'x' }])
  assert.deepEqual(L.splitMatches(undefined, 'a'), [{ hit: false, text: '' }])
})

// ---- 字号 ----

test('fontSizeOf / stepFontSize:四档区间,越界夹取,坏输入落默认档', () => {
  assert.deepEqual(L.LOG_FONT_STEPS, [11, 12, 13, 14])
  assert.equal(L.fontSizeOf(0), 11)
  assert.equal(L.fontSizeOf(L.LOG_FONT_DEFAULT), 12)
  assert.equal(L.fontSizeOf(99), 14)
  assert.equal(L.fontSizeOf(Number.NaN), 12)
  assert.equal(L.stepFontSize(1, 1), 2)
  assert.equal(L.stepFontSize(1, -1), 0)
  assert.equal(L.stepFontSize(0, -1), 0, '最小档不再变小')
  assert.equal(L.stepFontSize(3, 1), 3, '最大档不再变大')
  assert.equal(L.stepFontSize(Number.NaN, 1), 2)
})

// ---- 偏好容错与实例替换 ----

test('normalizeDrawerPref:坏数据回落默认,去重并截到上限,宽度只留整数正数', () => {
  const clean = L.normalizeDrawerPref({
    order: ['a#1', 'a#1', 'b#1', 'c#1', 'd#1', ''],
    widths: { 'a#1': 500.6, 'b#1': -1, 'c#1': 'x' },
    autoScroll: false,
    fontSize: 9,
    floatX: 0.5,
    floatY: 0.25,
  })
  assert.deepEqual(clean.order, ['a#1', 'b#1', 'c#1'])
  assert.deepEqual(clean.widths, { 'a#1': 501 })
  assert.equal(clean.autoScroll, false)
  assert.equal(clean.fontSize, L.LOG_FONT_STEPS.length - 1, '字号越界夹到最大档')
  assert.deepEqual(clean.float, { x: 0.5, y: 0.25 })
})

test('normalizeDrawerPref:null / 非对象给空集与默认值', () => {
  const empty = L.normalizeDrawerPref(null)
  assert.deepEqual(empty.order, [])
  assert.deepEqual(empty.widths, {})
  assert.equal(empty.autoScroll, true)
  assert.equal(empty.float, null)
  assert.deepEqual(L.normalizeDrawerPref('x').order, [])
})

test('adoptReplacementRuns:旧实例不在了且有同 configId 的新实例就换过去', () => {
  const runs = [
    { id: 'a#2', configId: 'a', createdAt: 200 },
    { id: 'a#1', configId: 'a', createdAt: 100 },
    { id: 'b#1', configId: 'b', createdAt: 100 },
  ]
  // a#1 还在列表里就不动
  assert.deepEqual(L.adoptReplacementRuns(['a#1', 'b#1'], runs), ['a#1', 'b#1'])
  // a#1 已被历史裁掉:a 的最新一代是 a#2
  const alive = runs.filter((run) => run.id !== 'a#1')
  assert.deepEqual(L.adoptReplacementRuns(['a#1', 'b#1'], alive), ['a#2', 'b#1'])
  // 认显式的前身字段
  assert.deepEqual(L.adoptReplacementRuns(['x#1'], [{ id: 'x#2', configId: 'x', createdAt: 1, previousId: 'x#1' }]), ['x#2'])
  // 找不到替代就原样保留,集合不缩水
  assert.deepEqual(L.adoptReplacementRuns(['gone#1'], [{ id: 'z#1', configId: 'z' }]), ['gone#1'])
})

// ---- 源码守卫:多窗渲染与工具条 ----

test('client.js 侧滑窗按并排布局渲染多扇,不是单扇', () => {
  assert.match(source, /layout\.map\(\(boxed\) => \{/, '窗必须按布局集合渲染')
  assert.match(source, /zIndex: drawerZOf\(/, 'z-index 必须由窗口顺序算出')
  assert.match(source, /left: boxed\.left/, '横向落点必须由布局给出')
  assert.match(source, /width: boxed\.width/, '宽度必须由布局给出')
  assert.match(source, /DRAWER_MAX_WINDOWS = 3/, '并排上限必须是 3')
})

test('client.js 打开侧滑窗的入口收敛到 openDrawer(去重、聚焦、替换)', () => {
  assert.match(source, /const openDrawer = \(runId\) => \{[\s\S]{0,300}openDrawerWindows\(/, '开窗必须经纯函数算新集合')
  assert.match(source, /onOpen: openDrawer/, '快速浮层点行走同一入口')
  // 同一 run 再次打开:列位不动,只更新聚焦栈(z 序)
  assert.match(source, /next\.changed \? next\.order : \(Array\.isArray\(openOrderRef\.current\)/, '无变化时列位原样保留')
  // 满窗替换时给可见提示
  assert.match(source, /if \(replaced !== null\) \{[\s\S]{0,400}setNotice\(/)
  // 顺序改动一律函数式更新:闭包里的 order 停在上一轮渲染,连开几扇会互相覆盖
  assert.doesNotMatch(source, /setOrder\((?!\()/, 'setOrder 只接受函数式更新')
})

test('client.js 聚焦与横向摆放解耦:点一扇窗不得改写列位 order', () => {
  // 聚焦只写聚焦栈,且基底必须是归一后的栈(初值可能带上次会话的旧实例 id)
  assert.match(source, /const focusDrawer = \(runId\) => \{ setFocusStack\(\(current\) => drawerFocusStack\(normalizeFocusStack\(current, orderRef\.current\), runId\)\) \}/, '聚焦必须只改聚焦栈,并以归一栈为基底')
  // 源码里不得再有"提到队尾"的旧路径驱动 order
  assert.doesNotMatch(source, /setOrder\(\(current\) => promoteDrawerWindows/, '聚焦不得再改写摆放顺序')
  // 列位序号取自 visibleRuns 下标,z 序取自聚焦栈
  assert.match(source, /const index = visibleRuns\.indexOf\(run\)/, '列位序号必须取自摆放顺序')
  assert.match(source, /zIndex: drawerZOf\(focusStackLive, run\.id\)/, 'z 序必须取自聚焦栈')
  assert.match(source, /active: run\.id === topId/, '激活态必须由聚焦栈顶决定')
})

test('client.js 日志缓存不得在拼接链上 trim:行尾换行是下一帧的边界', () => {
  // renderLog 是增量拼接的基底,尾部空白被吃掉后下一帧会把行粘在一起(实测丢失换行)
  const body = source.slice(source.indexOf('function renderLog('), source.indexOf('// 展示用正文'))
  assert.doesNotMatch(body, /trimEnd\(\)/, 'renderLog 不得 trimEnd:换行属于拼接边界')
  assert.match(source, /const trimLogTail = /, '收尾留白必须有独立的一步')
  // 展示面统一走 linesOf(它内部 trimLogTail),不再直接读 logs
  assert.match(source, /const text = trimLogTail\(logs\.get\(runId\) \?\? ''\)/, '行拆分必须收掉尾部空白')
  assert.doesNotMatch(source, /text: logs\.get\(run\.id\) \?\? ''/, '渲染正文不得直读未收尾的缓存')
})

test('client.js 工具条七项齐全:停止/重启/清空/导出/搜索/自动滚动/字号', () => {
  for (const label of ['停止', '重启', '清空', '导出', '上一处命中', '下一处命中', '字号变小', '字号变大']) {
    assert.ok(source.includes(`label: '${label}'`), `工具条缺少 ${label}`)
  }
  // 自动滚动必须是带包前缀的开关结构:label.rd-switch > input[type=checkbox] + track > thumb
  assert.match(source, /className: 'rd-switch' \},\s*\n\s*h\('input', \{ type: 'checkbox', checked: autoScroll/)
  assert.match(source, /rd-switch__track' \}, h\('span', \{ className: 'rd-switch__thumb' \}\)\)/)
  assert.ok(/\.rd-switch input\[type="checkbox"\]/.test(source), '开关状态选择器必须以 input[type="checkbox"] 锚定')
})

test('client.js 侧滑窗不再引用单窗字段,偏好按集合存', () => {
  assert.doesNotMatch(source, /openRunId/, '单窗的 openRunId 必须彻底移除')
  assert.match(source, /JSON\.stringify\(\{ mode, order, widths, autoScroll, fontSize \}\)/, '偏好必须按集合持久化')
})

test('client.js 重启前必须等旧实例落终态,否则再启会被服务端判为非法', () => {
  // 实测暴露过:stop 发完立刻 POST start,服务端返回 400("旧实例还活着")
  assert.match(source, /async function waitRunSettled\(runId\)/, '要有一个"等落终态"的等待')
  assert.match(source, /if \(ALIVE_STATES\.includes\(run\.state\)\) \{\s*\n\s*await toggleRun\(run\)\s*\n\s*const confirmed = await waitRunSettled\(run\.id\)/, 'restart 先停再等终态')
  assert.match(source, /if \(!confirmed\) return/, '等不到终态就不启,不硬发一次注定失败的请求')
  // 轮询口径:用运行侧状态集合判断,不是硬编码状态名
  assert.match(source, /!ALIVE_STATES\.includes\(found\.state\)/)
})

test('client.js 拖宽只改被拖的那扇窗,夹取带上并排数量', () => {
  assert.match(source, /drawerWidthFromDrag\(\{ startWidth: drag\.startWidth, startX: drag\.startX, x: event\.clientX \}\)/)
  assert.match(source, /setWidths\(\(current\) => \(\{ \.\.\.current, \[runId\]: clampDrawerWidth\(width, viewport, \{ avoid, count:/)
  // 拖动中的窗必须告诉布局,否则它会被全组比例压缩吃掉(拖宽反而变窄)
  assert.match(source, /onResizing\(run\.id\)/, '拖动开始要登记"正在拖这一扇"')
  assert.match(source, /onResizing\(null\)/, '拖动结束要撤销登记')
  assert.match(source, /pinId: resizing/, '布局必须收到被拖的那一扇')
})

test('client.js 右栏避让只读宿主变量,没有字面 fallback', () => {
  assert.match(source, /RIGHT_SIDEBAR_VAR = '--dsw-right-sidebar-width'/)
  assert.match(source, /rightSidebarAvoid\(\(\) =>/)
  assert.doesNotMatch(source, /getPropertyValue\(RIGHT_SIDEBAR_VAR\)\s*\|\|/, '读不到不得回落字面量')
})

test('client.js 新增样式同样只用宿主槽位,无裸色值与 var() fallback', () => {
  const css = source.slice(source.indexOf('const CSS = `'), source.indexOf('/* SBUILD-END */'))
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, '禁止裸 hex')
  assert.doesNotMatch(css, /\brgba?\(/, '禁止裸 rgb')
  assert.doesNotMatch(css, /var\([^)]*,[^)]*\)/, 'var() 内禁止字面 fallback')
  assert.ok(css.includes('.rd-notice{'), '提示条样式必须在注入的样式表里')
  assert.ok(/\.rd-drawer__log \[data-rd-current="1"\]\{[^}]*var\(--rd-accent\)/.test(css), '当前命中必须用包内 token 高亮')
})

test('client.js 搜索与跳转、导出与清空的入口都接在同一处', () => {
  assert.match(source, /onKeyDown:[\s\S]{0,200}onHit\(event\.shiftKey \? -1 : 1\)/, 'Enter / Shift+Enter 跳转')
  assert.match(source, /const exportOne = async \(run\) => \{[\s\S]{0,200}downloadLog\(/, '导出走下载')
  assert.match(source, /const clearOne = \(run\) => \{/, '清空走单窗处理')
  assert.match(source, /EMPTY_PAIRS\.clear/, '清空空态要给提示')
  assert.match(source, /EMPTY_PAIRS\.export/, '导出空态要给提示')
})
