import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
const here = path.dirname(new URL(import.meta.url).pathname.slice(1))

// 画布渲染只算几何, 不碰 DOM: 用假 ctx 记录画了哪些矩形, 就能验证面积占比与点选命中。
// 走 DOM 绝对定位时白缝、裁切、亚像素抖动都要靠肉眼截图才能发现, 这里直接量像素级矩形
function fakeCtx() {
  const rects = []
  const texts = []
  const state = { fillStyle: '', font: '', textAlign: '', textBaseline: '' }
  return {
    rects, texts,
    canvas: { width: 0, height: 0 },
    set fillStyle(value) { state.fillStyle = value }, get fillStyle() { return state.fillStyle },
    set font(value) { state.font = value }, get font() { return state.font },
    set textAlign(value) { state.textAlign = value }, get textAlign() { return state.textAlign },
    set textBaseline(value) { state.textBaseline = value }, get textBaseline() { return state.textBaseline },
    save() {}, restore() {}, beginPath() {}, clip() {}, scale() {}, translate() {},
    setLineDash() {}, lineWidth: 1, strokeStyle: '',
    fillRect(x, y, w, h) { rects.push({ x, y, w, h, fill: state.fillStyle }) },
    strokeRect(x, y, w, h) { rects.push({ x, y, w, h, stroke: true }) },
    fillText(text, x, y) { texts.push({ text, x, y, font: state.font, fill: state.fillStyle }) },
    measureText: text => ({ width: String(text).length * 11 }),
  }
}

function load() {
  let plugin
  const noop = () => {}
  const React = { createElement: () => null, Fragment: 'F', useState: v => [typeof v === 'function' ? v() : v, noop], useEffect: noop, useRef: v => ({ current: v }), useMemo: f => f(), useCallback: f => f(), useSyncExternalStore: (s, g) => g() }
  const window = { __ModuleLoader__: { load: entry => { plugin = entry.factory(name => name === 'react' ? React : {}) } } }
  vm.runInNewContext(readFileSync(path.join(here, '../src/client.js'), 'utf8'), { window, React, Date, Math, JSON, setTimeout: noop, clearTimeout: noop, setInterval: noop, clearInterval: noop, AbortController, crypto: globalThis.crypto, URLSearchParams, Blob: globalThis.Blob, URL: globalThis.URL, TextDecoder })
  return plugin.__testing
}

const sector = (code, name, amount, changePct, extra = {}) => ({ code, name, amount, changePct, count: 10, ...extra })
const stock = (id, name, marketCap, changePct) => ({ id, name, marketCap, changePct })

test('FC01 画布铺满: 所有矩形面积和等于画布面积', () => {
  const { layoutCloud } = load()
  const sectors = [sector('a', '甲', 5000, 1), sector('b', '乙', 3000, -1), sector('c', '丙', 2000, 2)]
  const plan = layoutCloud({ sectors, members: {}, width: 800, height: 400 })
  const sum = plan.tiles.reduce((acc, t) => acc + t.w * t.h, 0)
  assert.ok(Math.abs(sum - 800 * 400) < 1e-6, `面积和 ${sum} 应等于 ${800 * 400}`)
})

test('FC02 面积严格按成交额占比, 不设下限', () => {
  const { layoutCloud } = load()
  // 能画出来的块才单独占地方: 没有成分股的板块会并进"其他", 所以这里给两块都配上个股
  const sectors = [sector('a', '甲', 900, 1), sector('b', '乙', 100, 1)]
  const members = { a: [stock('X1', '大', 100, 1)], b: [stock('X2', '小', 100, 1)] }
  const plan = layoutCloud({ sectors, members, width: 1000, height: 500 })
  const byCode = new Map(plan.tiles.map(t => [t.code, t]))
  const ratio = (byCode.get('a').w * byCode.get('a').h) / (byCode.get('b').w * byCode.get('b').h)
  assert.ok(Math.abs(ratio - 9) < 1e-6, `面积比 ${ratio} 应等于 9`)
})

test('FC03 内层个股按市值切分且铺满所属板块', () => {
  const { layoutCloud } = load()
  const sectors = [sector('a', '甲', 1000, 1)]
  const members = { a: [stock('X1', '大票', 750, 1), stock('X2', '小票', 250, -1)] }
  const plan = layoutCloud({ sectors, members, width: 600, height: 300 })
  const cells = plan.stocks
  assert.equal(cells.length, 2, '两只票两块')
  const area = c => c.w * c.h
  assert.ok(Math.abs(area(cells[0]) / area(cells[1]) - 3) < 1e-6, '面积比等于市值比 3:1')
  assert.ok(Math.abs(area(cells[0]) + area(cells[1]) - 600 * 300) < 1e-6, '铺满板块')
})

test('FC04 没有成分股的板块不产生个股块, 板块自身仍是完整一块', () => {
  const { layoutCloud } = load()
  const plan = layoutCloud({ sectors: [sector('a', '甲', 1000, 1)], members: { a: [] }, width: 400, height: 200 })
  assert.equal(plan.stocks.length, 0)
  assert.equal(plan.tiles.length, 1)
  assert.ok(Math.abs(plan.tiles[0].w * plan.tiles[0].h - 400 * 200) < 1e-6)
})

test('FC05 点选命中: 点在谁身上就返回谁, 边界不重不漏', () => {
  const { layoutCloud, hitTest } = load()
  const sectors = [sector('a', '甲', 500, 1), sector('b', '乙', 500, -1)]
  const members = { a: [stock('X1', '票一', 100, 1)], b: [] }
  const plan = layoutCloud({ sectors, members, width: 1000, height: 400 })
  // 每个块的左上角都要命中自己
  for (const cell of [...plan.tiles, ...plan.stocks]) {
    const hit = hitTest(plan, cell.x + 0.5, cell.y + 0.5)
    assert.ok(hit, `块 ${cell.code ?? cell.id} 的左上角应命中`)
    assert.ok(hit.code === cell.code || hit.id === cell.id, `命中 ${hit.code ?? hit.id} 应为 ${cell.code ?? cell.id}`)
  }
  // 界外不命中
  assert.equal(hitTest(plan, -1, -1)?.code ?? hitTest(plan, -1, -1)?.id, undefined)
})

test('FC06 个股优先于板块: 个股块压在板块里, 点内层要拿到个股', () => {
  const { layoutCloud, hitTest } = load()
  const sectors = [sector('a', '甲', 1000, 1)]
  const members = { a: [stock('X1', '唯一的票', 100, 1)] }
  const plan = layoutCloud({ sectors, members, width: 400, height: 200 })
  const hit = hitTest(plan, 200, 100)
  assert.equal(hit?.id, 'X1', '内层个股优先')
})

test('FC07 文字只在放得下时画, 不与色块打架', () => {
  const { layoutCloud, paintCloud } = load()
  const sectors = [sector('big', '很大的行业名字', 900, 1), sector('tiny', '极小', 1, 1)]
  const members = { big: [stock('X1', '个股名', 100, 1)], tiny: [] }
  const plan = layoutCloud({ sectors, members, width: 900, height: 500 })
  const ctx = fakeCtx()
  paintCloud(ctx, plan, { theme: { up: '#f00', down: '#0a0', flat: '#999', text: '#fff', border: '#fff' } })
  const drawn = ctx.texts.map(t => t.text)
  assert.ok(drawn.includes('很大的行业名字'), '大块画行业名')
  assert.ok(!drawn.includes('极小'), '极小的块不画名')
})

test('FC08 涨跌用不同填充色, 平盘有中性色', () => {
  const { layoutCloud, paintCloud } = load()
  const sectors = [sector('up', '涨', 400, 2), sector('down', '跌', 400, -2), sector('flat', '平', 200, 0)]
  const members = { up: [stock('X1', '涨票', 100, 2)], down: [stock('X2', '跌票', 100, -2)], flat: [stock('X3', '平票', 100, 0)] }
  const plan = layoutCloud({ sectors, members, width: 1200, height: 400 })
  const ctx = fakeCtx()
  const theme = { up: '#ff0000', down: '#00aa00', flat: '#888888', text: '#ffffff', border: '#ffffff' }
  paintCloud(ctx, plan, { theme })
  const fills = new Set(ctx.rects.map(r => r.fill))
  assert.ok(fills.has(theme.up), '涨块用涨色')
  assert.ok(fills.has(theme.down), '跌块用跌色')
  assert.ok(fills.has(theme.flat), '平盘用中性色')
})

test('FC09 画布按设备像素比放大, 高分屏不糊', () => {
  const { paintCloud } = load()
  const { layoutCloud } = load()
  const plan = layoutCloud({ sectors: [sector('a', '甲', 1000, 1)], members: {}, width: 400, height: 200 })
  const ctx = fakeCtx()
  ctx.canvas = { width: 0, height: 0 }
  paintCloud(ctx, plan, { dpr: 2, theme: { up: '#f00', down: '#0a0', flat: '#999', text: '#fff', border: '#fff' } })
  assert.equal(ctx.canvas.width, 800, '画布宽按比例放大')
  assert.equal(ctx.canvas.height, 400, '画布高按比例放大')
})

test('FC10 画出纵向滚动条时不再要求恰好铺满, 但块不重叠', () => {
  const { layoutCloud } = load()
  const sectors = Array.from({ length: 49 }, (_, i) => sector(`s${i}`, `行业${i}`, 50 - i, i % 2 ? 1 : -1))
  const plan = layoutCloud({ sectors, members: {}, width: 900, height: 560 })
  const box = plan.tiles
  // 任意两块不得重叠: 重叠会让后画的块盖住前一块, 看上去像缺了一块
  for (let i = 0; i < box.length; i += 1) {
    for (let j = i + 1; j < box.length; j += 1) {
      const a = box[i], b = box[j]
      const overlapW = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
      const overlapH = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
      assert.ok(overlapW <= 1e-6 || overlapH <= 1e-6, `块 ${i} 与 ${j} 重叠了`)
    }
  }
})

// 相邻块各按浮点坐标填充, 交界处会留下半像素抗锯齿带, 混出底色就是肉眼可见的白缝。
// 这条锁住"相邻块共用同一条整数边界"
test('FC11 填充落在整数像素上, 相邻块无缝', () => {
  const { layoutCloud, paintCloud } = load()
  const sectors = [sector('a', '甲', 900, 1), sector('b', '乙', 100, 1)]
  const plan = layoutCloud({ sectors, members: {}, width: 1000, height: 333 })
  const ctx = fakeCtx()
  paintCloud(ctx, plan, { dpr: 1, theme: { up: '#f00', down: '#0a0', flat: '#999', text: '#fff', border: 'rgba(0,0,0,.3)' } })
  for (const r of ctx.rects.filter(x => !x.stroke)) {
    assert.equal(r.x, Math.round(r.x), `左边界取整: ${r.x}`)
    assert.equal(r.y, Math.round(r.y), `上边界取整: ${r.y}`)
    assert.equal(r.x + r.w, Math.round(r.x + r.w), `右边界取整: ${r.x + r.w}`)
    assert.equal(r.y + r.h, Math.round(r.y + r.h), `下边界取整: ${r.y + r.h}`)
    assert.ok(r.w > 0 && r.h > 0, '不画零宽块')
  }
})

// 文字用真实字形宽度判断: 按字数估会把中文画到块外面, 相邻块的字叠在一起
test('FC12 长名字的窄块不画字', () => {
  const { layoutCloud, paintCloud } = load()
  // 一个很窄的板块, 名字远超其宽度
  const sectors = [sector('wide', '宽', 5000, 1), sector('narrow', '一个很长很长的行业名字', 1, 1)]
  const plan = layoutCloud({ sectors, members: {}, width: 1000, height: 400 })
  const ctx = fakeCtx()
  paintCloud(ctx, plan, { dpr: 1, theme: { up: '#f00', down: '#0a0', flat: '#999', text: '#fff', border: 'rgba(0,0,0,.3)' } })
  const drawn = ctx.texts.map(t => t.text)
  assert.ok(!drawn.includes('一个很长很长的行业名字'), '窄块的名字不画')
})

// 画不出来的块不该单独占地方: 没有成分股的板块在图上只有一块纯色,
// 看不出结构也点不进下一层, 留着就是一片空网格
test('FC13 无成分股的板块并入其他, 图上每块都有内容', () => {
  const { layoutCloud, CLOUD_OTHERS } = load()
  const sectors = [sector('rich', '有票的', 500, 1), sector('poor1', '没票一', 300, 1), sector('poor2', '没票二', 200, -1)]
  const members = { rich: [stock('X1', '票', 100, 1)] }
  const plan = layoutCloud({ sectors, members, width: 800, height: 400 })
  assert.equal(plan.tiles.length, 2, '有票的一块 + 合并块')
  const others = plan.tiles.find(t => t.code === CLOUD_OTHERS)
  assert.ok(others, '没票的并进其他')
  assert.match(others.name, /2 个/, '说明并了几个')
  // 合并后面积不变
  const sum = plan.tiles.reduce((acc, t) => acc + t.w * t.h, 0)
  assert.ok(Math.abs(sum - 800 * 400) < 1e-6, '面积仍然铺满')
  // 权重和必须仍是 1, 否则面积会凭空多出来或少掉
  assert.ok(Math.abs(plan.tiles.reduce((acc, t) => acc + t.weight, 0) - 1) < 1e-9, '权重和为 1')
})
