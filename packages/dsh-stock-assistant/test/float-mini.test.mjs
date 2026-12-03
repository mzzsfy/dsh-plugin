import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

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
  const window = { __ModuleLoader__: { load: entry => { plugin = entry.factory(name => name === 'react' ? React : {}) } } }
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
  // 球面可见文字只有价格: 名称、涨跌与陈旧都只能在属性里
  assert.equal(html.replace(/<[^>]*>/g, '').trim(), '1680.50', '球面只留最新价')
  assert.match(html, /title="茅台 600519 1680\.50 \+1\.85%/, '名称与涨跌进 title')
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
  const drag = { movedRef: { current: false }, onPointerDown() {}, onPointerMove() {}, onPointerUp() {} }
  let expanded = 0
  const mini = FloatMini({ drag, current: items[order[0]], last: 1680.5, pct: 1.2, stale: false, error: '', onExpand: () => { expanded += 1 } })
  mini.props.onClick()
  assert.equal(expanded, 1, '没拖动的一次点击就是展开')
  assert.equal(mini.props.onPointerDown, drag.onPointerDown, '球本身就是拖动把手')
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
  const failed = FloatBall({ current: items[order[1]], last: 9.1, pct: -1, stale: false, error: '融断' })
  assert.match(failed.props['aria-label'], /更新失败：融断/)
  assert.doesNotMatch(failed.props['aria-label'], /数据已过时/, '错误态不再重复陈旧')
})

test('标题条提供缩成球的按钮, 并收起选择器', async () => {
  const { FloatHeader } = await load()
  let collapsed = 0
  const header = FloatHeader({ mode: 'list', picker: true, current: items[order[0]], picked: order, onStep() {}, onMode() {}, onPicker() {}, onClose() {}, onCollapse: () => { collapsed += 1 } })
  const button = header.props.children.filter(child => child && child.props && typeof child.props === 'object').find(child => child.props['aria-label'] === '缩小为悬浮球')
  assert.ok(button, '按钮存在')
  assert.match(button.props.title, /只显示当前标的最新价/)
  assert.equal(button.props.children?.props?.viewBox, '0 0 16 16', '缩小是自绘图标, 不再是破折号')
  button.props.onClick()
  assert.equal(collapsed, 1)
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

test('缩小形态仍按悬浮窗自己的档位标注刷新说明', async () => {
  const api = await load()
  api.__store.set('ssb-floating', JSON.stringify({ open: true, collapsed: true, ids: order, securityId: order[0] }))
  const html = markupOf(api, runtimeOf({ [order[0]]: { quote: quote(1680.5, 1650) } }))
  assert.match(html, /aria-label="悬浮盯盘（已缩小）"/)
  assert.doesNotMatch(html, /行情每 /, '球面不写刷新说明')
})