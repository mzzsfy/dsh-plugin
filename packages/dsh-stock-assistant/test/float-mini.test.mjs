import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MODULES } from './client-modules.mjs'

// 悬浮盯盘的缩小形态:
//   Given 悬浮窗已缩小且选中一只标的
//   When 渲染
//   Then 只出现该标的最新价, 不出现标题条/列表/其它标的
//   Given 拖动过悬浮球
//   When 松手触发 click
//   Then 不展开(位移是拖动不是点击)
//   Given 没拖动
//   When 点击悬浮球
//   Then 回到完整悬浮窗
const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')

async function load() {
  let plugin
  const store = new Map()
  const localStorage = { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, String(value)) }
  const modules = { ...MODULES, react: React, '@mzzsfy/dsh-common-tools/client': { Tooltip: ({ anchor, children }) => React.createElement('div', { className: 'stub-tooltip', 'data-anchor': JSON.stringify(anchor) }, children) } }
  const window = { __ModuleLoader__: { load: entry => { plugin = entry.factory(name => modules[name] ?? {}) } } }
  vm.runInNewContext(source, { window, localStorage, console, fetch: globalThis.fetch, AbortController, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval, crypto: globalThis.crypto })
  return { ...plugin.__testing, __store: store }
}

const items = {
  'XSHG:equity:600519': { id: 'XSHG:equity:600519', code: '600519', officialName: '贵州茅台', alias: '茅台', priceScale: 2, pinned: false, tags: [] },
  'XSHG:equity:000002': { id: 'XSHG:equity:000002', code: '000002', officialName: '万科A', priceScale: 2, pinned: false, tags: [] },
}
const order = Object.keys(items)

const quote = (last, previousClose, extra = {}) => ({ last, previousClose, changePct: previousClose ? (last - previousClose) / previousClose * 100 : null, sessionState: 'open', receivedAt: '2026-12-03T02:00:00.000Z', ...extra })

function runtimeOf(quotes, trend = null) {
  const control = { revision: 1, routingRevision: 0, watchlist: { order, items }, preferences: { floatRefreshSeconds: 3, colorMode: 'red-up' } }
  const snapshot = { data: { control, quotes }, view: {}, busy: {} }
  return { getSnapshot: () => snapshot, subscribe: () => () => {}, subscribeTrend: () => () => {}, trendRevision: () => 0, trendContext: () => 'test', getTrend: () => trend, updateView() {}, openDetail() {} }
}

// 内联的样式表不属于视图结构: 去掉它才能断言根节点与各块的有无
const markupOf = (api, runtime) => renderToStaticMarkup(React.createElement(api.FloatingTicker, { runtime })).replace(/<style[\s\S]*?<\/style>/g, '')

test('缩成球只显示当前标的最新价', async () => {
  const api = await load()
  api.__store.set('ssb-floating', JSON.stringify({ open: true, collapsed: true, ids: order, securityId: order[0] }))
  const html = markupOf(api, runtimeOf({ [order[0]]: { quote: quote(1680.5, 1650) }, [order[1]]: { quote: quote(9.1, 9) } }))
  assert.match(html, /ssb-float-mini/, '缩小形态的根节点')
  assert.match(html, /ssb-float-ball/, '只有一颗球')
  assert.match(html, />1680\.50</, '当前标的最新价')
  assert.match(html, /ssb-up/, '涨跌方向仍决定价格颜色')
  assert.doesNotMatch(html, /ssb-float-head/, '不渲染标题条')
  assert.doesNotMatch(html, /ssb-float-list/, '不渲染列表')
  assert.doesNotMatch(html, /9\.10/, '不显示其它标的的价格')
  // 球面可见文字只有现价与涨跌幅: 名称、代码与陈旧都只能在属性里
  assert.equal(html.replace(/<[^>]*>/g, '').trim(), '1680.50+1.85%', '球面只留现价与涨跌幅')
  assert.match(html, /aria-label="悬浮盯盘已缩小：茅台 600519 1680\.50 \+1\.85%/, '名称与涨跌进读屏文案')
  assert.doesNotMatch(html, /title=/, '球面不给原生 title, 悬停走与列表行同一张卡片')
})

test('跌的球也是绿的, 与列表行同一套涨跌色', async () => {
  const api = await load()
  api.__store.set('ssb-floating', JSON.stringify({ open: true, collapsed: true, ids: order, securityId: order[0], ball: { x: 400, y: 200 } }))
  const html = markupOf(api, runtimeOf({ [order[0]]: { quote: quote(80, 100) } }))
  assert.match(html, /class="ssb-float-ball ssb-down/, '跌价取 .ssb-down, 交给同一套样式')
  assert.match(html, /ssb-float-ball-price/, '价格只由球的颜色表达涨跌')
})

test('叠在旧分时上的报价以报价为准, 不用停拍后的最后一根', async () => {
  const api = await load()
  api.__store.set('ssb-floating', JSON.stringify({ open: true, collapsed: true, mode: 'kline', ids: order, securityId: order[0] }))
  const trend = { candles: [{ at: Date.now(), close: 111.11 }], preClose: 100, fetchedAt: Date.now() }
  const html = markupOf(api, runtimeOf({ [order[0]]: { quote: quote(222.22, 200) } }, trend))
  assert.match(html, />222\.22</, '球面取报价最新价')
  assert.doesNotMatch(html, /111\.11/, '分时最后一根不能顶替最新价')
})

test('没有选中标的时球面给破折号, 点击仍能展开去勾选', async () => {
  const api = await load()
  api.__store.set('ssb-floating', JSON.stringify({ open: true, collapsed: true, ids: [] }))
  const html = markupOf(api, runtimeOf({}))
  assert.match(html, />—</, '无目标给破折号')
  assert.match(html, /悬浮盯盘已缩小：未选择标的/, '读屏说明当前没有目标')
})

test('点击悬浮球回到完整悬浮窗', async () => {
  const { FloatMini } = await load()
  let grabbed = 0
  const drag = { movedRef: { current: false }, onPointerDown() { grabbed += 1 }, onPointerMove() {}, onPointerUp() {} }
  let expanded = 0
  const mini = FloatMini({ drag, current: items[order[0]], last: 1680.5, pct: 1.2, stale: false, error: '', onExpand: () => { expanded += 1 } })
  mini.props.onClick()
  assert.equal(expanded, 1, '没拖动的一次点击就是展开')
  mini.props.onPointerDown({ currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 1, height: 1 }) }, pointerId: 1, clientX: 0, clientY: 0 })
  assert.equal(grabbed, 1, '球本身就是拖动把手')
  assert.equal(expanded, 1, '按下不展开')
})

test('拖动之后的 click 不展开', async () => {
  const { FloatMini } = await load()
  const drag = { movedRef: { current: true }, onPointerDown() {}, onPointerMove() {}, onPointerUp() {} }
  let expanded = 0
  const mini = FloatMini({ drag, current: items[order[0]], last: 1680.5, pct: 1.2, stale: false, error: '', onExpand: () => { expanded += 1 } })
  mini.props.onClick()
  assert.equal(expanded, 0, '拖完球不该自己弹开')
})

test('悬浮球不展示陈旧标记与错误文案, 只把它们留在读屏文案里', async () => {
  const { FloatBall } = await load()
  const stale = FloatBall({ current: items[order[1]], last: 9.1, pct: -1, stale: true, error: '' })
  assert.match(stale.props['aria-label'], /数据已过时/)
  const unknown = FloatBall({ current: items[order[1]], last: 9.1, unknown: true })
  assert.match(unknown.props['aria-label'], /价格时刻未知/)
  assert.match(unknown.props.className, /ssb-float-ball-stale/)
  const failed = FloatBall({ current: items[order[1]], last: 9.1, pct: -1, stale: true, unknown: true, error: '融断' })
  assert.match(failed.props['aria-label'], /更新失败：融断/)
  assert.doesNotMatch(failed.props['aria-label'], /数据已过时/, '错误态不再重复陈旧')
  assert.doesNotMatch(failed.props.className, /ssb-float-ball-stale/)
})

test('标题条保留一键缩小, 换形态只靠列表与返回', async () => {
  const { FloatHeader } = await load()
  const render = overrides => renderToStaticMarkup(React.createElement(FloatHeader, { mode: 'list', picker: false, current: items[order[0]], picked: order, onMode() {}, onPicker() {}, onClose() {}, onCollapse() {}, ...overrides }))
  const html = render()
  assert.match(html, /aria-label="缩小为悬浮球"/, '缩小是一键按钮, 不进二级菜单')
  assert.match(html, /只显示当前标的的现价与涨跌幅/, '悬停说清缩小后的形态')
  assert.match(html, /viewBox="0 0 16 16"/, '缩小是自绘图标')
  const pickerHtml = render({ picker: true })
  assert.match(pickerHtml, />选择观测目标</, '打开选择器时标题换成选择器身份')
  assert.doesNotMatch(pickerHtml, /ssb-float-count/, '选择器下不显示只数徽标')
  assert.doesNotMatch(pickerHtml, /返回列表/, '选择器没有返回: 出口在选择器自己的头行')
})

test('缩小后的落点: 贴左/贴右贴边, 其余落在按钮上', async () => {
  const { ballPlacement, FLOAT_MARGIN, FLOAT_EDGE_SNAP } = await load()
  const viewport = { width: 1200, height: 800 }
  // 跨 vm 的结果对象原型不同, 先摊回本域再比
  const place = args => ({ ...ballPlacement(args) })
  assert.deepEqual(place({ ball: { x: 999, y: 40 }, anchor: 'left', width: 70, viewport }), { x: FLOAT_MARGIN, y: 40 }, '贴左边时球靠左边缘')
  assert.deepEqual(place({ ball: { x: 1, y: 40 }, anchor: 'right', width: 70, viewport }), { x: viewport.width - FLOAT_MARGIN - 70, y: 40 }, '贴右边时球靠右边缘')
  assert.deepEqual(place({ ball: { x: 600, y: 40 }, anchor: null, width: 70, viewport }), { x: 600 - 35, y: 40 }, '不贴边时按缩小按钮的球心')
  assert.equal(ballPlacement({ ball: null, anchor: 'left', width: 70, viewport }), null, '没有球位就退回默认锚定')
  assert.equal(ballPlacement({ ball: { x: 1, y: 1 }, anchor: 'left', width: 70, viewport: null }), null)
  assert.equal(FLOAT_EDGE_SNAP, 100, '贴边阈值')
})

test('悬浮球的悬停卡片与列表行同源, 进入给锚点, 拖动即收起', async () => {
  const { FloatMini, quoteTipLines } = await load()
  const drag = { movedRef: { current: false }, onPointerDown() {}, onPointerMove() {}, onPointerUp() {} }
  const quote = { last: 1680.5, previousClose: 1650, open: 1655, high: 1700, low: 1640 }
  const lines = quoteTipLines({ quote, marks: [], scale: 2 })
  const event = { currentTarget: { getBoundingClientRect: () => ({ left: 900, top: 700, width: 70, height: 36 }) } }
  let anchored = null, left = 0
  const mini = FloatMini({ drag, current: items[order[0]], last: 1680.5, pct: 1.2, tip: null, tipLines: lines, onTip: anchor => { anchored = anchor }, onLeave: () => { left += 1 }, onExpand() {} })
  mini.props.onPointerMove(event)
  assert.deepEqual({ ...anchored }, { kind: 'rect', left: 900, top: 700, width: 70, height: 36 }, '锚点取球的实心区域')
  mini.props.onPointerLeave()
  assert.equal(left, 1, '移出就收起')
  mini.props.onPointerDown(event)
  assert.equal(left, 2, '开始拖动就收起卡片')
  // 卡片内容原样复用列表行的行情行: 今高/今低/今开/昨收
  // 内联样式表里也有 .ssb-row-tip 字样, 断言前先剔掉 <style>
  const bodyOf = element => renderToStaticMarkup(element).replace(/<style[\s\S]*?<\/style>/g, '')
  // 卡片顶上补名称与代码: 球面只有价格, 不写名字就不知道盯的是哪只
  const shown = bodyOf(FloatMini({ drag, current: items[order[0]], last: 1680.5, pct: 1.2, tip: { kind: 'rect', left: 1, top: 2, width: 3, height: 4 }, tipLines: lines, onExpand() {} }))
  assert.match(shown, /class="stub-tooltip"/, '卡片走公共悬浮组件')
  assert.match(shown, /ssb-row-tip/, '与列表行同一套卡片外壳')
  assert.match(shown, /class="ssb-row-tip-head">茅台 <span class="ssb-row-tip-code">600519</, '卡片顶部给名称与代码')
  assert.match(shown, /class="ssb-row-tip-quote ssb-number ssb-up"/, '现价与涨跌幅按涨跌取色')
  assert.match(shown, />1680\.50</, '卡片带现价')
  assert.match(shown, />\+1\.20%</, '卡片带涨跌幅')
  for (const text of ['今高', '今低', '今开', '昨收']) assert.match(shown, new RegExp(text), `卡片要有${text}`)
  // 没有标的读不出行情行时不弹空壳
  const empty = bodyOf(FloatMini({ drag, current: null, last: null, tip: { kind: 'rect', left: 1, top: 2, width: 3, height: 4 }, tipLines: [], onExpand() {} }))
  assert.doesNotMatch(empty, /ssb-row-tip/)
})

test('缩小形态仍按悬浮窗自己的档位标注刷新说明', async () => {
  const api = await load()
  api.__store.set('ssb-floating', JSON.stringify({ open: true, collapsed: true, ids: order, securityId: order[0] }))
  const html = markupOf(api, runtimeOf({ [order[0]]: { quote: quote(1680.5, 1650) } }))
  assert.match(html, /aria-label="悬浮盯盘（已缩小）"/)
  assert.doesNotMatch(html, /行情每 /, '球面不写刷新说明')
})
