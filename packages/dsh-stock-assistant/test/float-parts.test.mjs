import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MODULES } from './client-modules.mjs'

// 悬浮窗拆分后的各块:
//   Given 自选横跨多个标签且含置顶
//   When 打开选择器
//   Then 平铺全部标的(多标签下按段会重复列同一只票), 顶部给计数与全选
//   Given 一只都没勾
//   Then 列表给出引导文案, 刷新按钮不可用
const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')

async function load() {
  let plugin
  const store = new Map()
  const localStorage = { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, String(value)) }
  const window = { __ModuleLoader__: { load: entry => { plugin = entry.factory(name => MODULES[name] ?? {}) } } }
  vm.runInNewContext(source, { window, localStorage, console, fetch: globalThis.fetch, AbortController, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval, crypto: globalThis.crypto })
  return { ...plugin.__testing, __store: store }
}

const items = {
  'XSHG:equity:000001': { id: 'XSHG:equity:000001', code: '000001', officialName: '上证指数', priceScale: 2, pinned: true, tags: [] },
  'XSHG:equity:600519': { id: 'XSHG:equity:600519', code: '600519', officialName: '贵州茅台', priceScale: 2, tags: ['白酒', '核心'] },
  'XSHG:equity:000002': { id: 'XSHG:equity:000002', code: '000002', officialName: '万科A', priceScale: 2, tags: [] },
}
const order = Object.keys(items)

test('选择器平铺全部标的, 顶部给计数与全选', async () => {
  const { FloatPicker } = await load()
  const html = renderToStaticMarkup(React.createElement(FloatPicker, { order, items, picked: [order[0]], onPicked() {} }))
  assert.match(html, /已选 1\/3/, '顶部计数')
  assert.match(html, /全选/, '还没选满时给全选')
  assert.match(html, />跟随自选页手动排序</, '说明顺序来源')
  for (const name of ['上证指数', '贵州茅台', '万科A']) assert.ok(html.includes(name), `${name} 要平铺列出`)
  assert.ok(!html.includes('白酒 · '), '不再按标签分段, 否则多标签的票会重复出现')
  assert.ok(!html.includes('未分组 · '), '未分组段同样取消')
  assert.match(html, /ssb-switch/, '多选行用开关')
})

test('全部选中时给全不选', async () => {
  const { FloatPicker } = await load()
  const html = renderToStaticMarkup(React.createElement(FloatPicker, { order, items, picked: order, onPicked() {} }))
  assert.match(html, /全不选/)
  assert.match(html, /已选 3\/3/)
})

// 自选长过浮窗高度时, 头部跟着滚走就要勾完最后一只再滚回顶部点「完成」
test('选择器的计数与「完成」常驻, 只有标的行随列表滚动', async () => {
  const { FloatPicker } = await load()
  const picker = FloatPicker({ order, items, picked: [], onPicked() {}, onDone() {} })
  const [head, body] = picker.props.children
  assert.equal(head.props.className, 'ssb-picker-head')
  assert.equal(body.props.className, 'ssb-picker-scroll', '标的行独立成滚动容器')
  assert.ok(head.props.children.some(node => node?.props?.['aria-label'] === '完成选择'), '「完成」留在不滚动的头部')
  assert.equal(body.props.children.length, order.length + 1, '说明行与全部标的行都在滚动区')
  assert.ok(!body.props.children.some(node => node?.props?.['aria-label'] === '完成选择'), '滚动区里没有第二个出口')
})

test('一只都没勾时列表给引导, 刷新按钮不可用', async () => {
  const { FloatList, FloatFoot } = await load()
  const list = renderToStaticMarkup(React.createElement(FloatList, { picked: [], items, securityId: null, entryOf: () => null, onPick() {}, onTip() {}, onLeave() {}, onScroll() {} }))
  assert.match(list, /未选择标的，点 ⋯ 勾选/)
  const foot = renderToStaticMarkup(React.createElement(FloatFoot, { mode: 'list', securityId: null, picked: [], current: null, stamp: null, stale: false, alertOn: false, error: '', liveOn: true, refresh: 15, onBell() {}, onLive() {}, onDetail() {} }))
  assert.match(foot, /aria-label="自动刷新不可用"/)
  assert.match(foot, /disabled=""/, '没有目标时刷新按钮必须禁用')
  assert.match(foot, /停|刷新/, '禁用态仍要说明原因')
})

test('面板暂停采集时底部如实说明且不提供无效的恢复按钮', async () => {
  const { FloatFoot } = await load()
  const foot = renderToStaticMarkup(React.createElement(FloatFoot, { mode: 'list', securityId: order[0], picked: order, current: items[order[0]], stamp: Date.now(), stale: false, alertOn: false, error: '', liveOn: true, paused: true, refresh: 3, onBell() {}, onLive() {}, onDetail() {} }))
  assert.match(foot, /面板已暂停采集/)
  assert.doesNotMatch(foot, /行情每 3 秒自动刷新/, '暂停时不能再宣称在自动刷新')
  assert.match(foot, /aria-label="面板已暂停采集"/)
  assert.match(foot, /disabled=""/, '暂停由面板恢复, 浮窗按钮不再可点')
})

test('底部文案用悬浮盯盘自己的间隔', async () => {
  const { FloatFoot } = await load()
  const foot = renderToStaticMarkup(React.createElement(FloatFoot, { mode: 'list', securityId: order[0], picked: order, current: items[order[0]], stamp: Date.now(), stale: false, alertOn: false, error: '', liveOn: true, refresh: 3, onBell() {}, onLive() {}, onDetail() {} }))
  assert.match(foot, /行情每 3 秒自动刷新/)
})

// 接线: 面板读的是 preferences.floatRefreshSeconds 而不是列表 refreshSeconds
test('悬浮窗底部取独立偏好, 不借列表间隔', async () => {
  const api = await load()
  api.__store.set('ssb-floating', JSON.stringify({ open: true, live: true, mode: 'list', ids: order, securityId: null, x: null, y: null }))
  const control = { revision: 1, routingRevision: 0, watchlist: { order, items }, preferences: { refreshSeconds: 60, colorMode: 'red-up', floatRefreshSeconds: 3 } }
  const runtime = { getSnapshot: () => ({ data: { control, quotes: {} }, view: {}, busy: {} }), subscribe: () => () => {}, subscribeTrend: () => () => {}, trendRevision: () => 0, trendContext: () => 'test', getTrend: () => null, updateView() {}, openDetail() {} }
  const html = renderToStaticMarkup(React.createElement(api.FloatingTicker, { runtime }))
  assert.match(html, /行情每 3 秒自动刷新/, '底部取悬浮偏好')
  assert.ok(!html.includes('行情每 60 秒'), '列表间隔不参与')
})

test('自选手动顺序改变后，悬浮列表按新顺序显示已选标的', async () => {
  const api = await load()
  api.__store.set('ssb-floating', JSON.stringify({ open: true, mode: 'list', ids: [...order, 'removed'] }))
  const quotes = { [order[1]]: { quote: { changePct: '2' } }, [order[2]]: { quote: { changePct: '1' } } }
  const snapshot = { data: { control: { watchlist: { order: [order[2], order[1], order[0]], items }, preferences: {} }, quotes }, view: { sort: 'desc' } }
  const runtime = { getSnapshot: () => snapshot, subscribe: () => () => {}, subscribeTrend: () => () => {}, trendRevision: () => 0, trendContext: () => 'test', getTrend: () => null }
  const html = renderToStaticMarkup(React.createElement(api.FloatingTicker, { runtime })).split('</style>').at(-1)
  assert.deepEqual(Array.from(html.matchAll(/class="ssb-float-row-name">([^<]+)/g), match => match[1]), ['上证指数', '万科A', '贵州茅台'])
})

test('标题条只留身份与一键动作, 形态切换不占按钮', async () => {
  const { FloatHeader } = await load()
  const htmlFor = mode => renderToStaticMarkup(React.createElement(FloatHeader, { mode, picker: false, current: items[order[1]], picked: order, onMode() {}, onPicker() {}, onClose() {}, onCollapse() {} }))
  const kline = htmlFor('kline'), list = htmlFor('list')
  assert.match(kline, /class="ssb-float-id"/, '身份区独占剩余宽度, 名称才不会被挤出省略号')
  assert.doesNotMatch(kline, /ssb-float-mode/, '不再有列表/图切换按钮')
  assert.match(kline, /返回列表/, '图形模式给返回')
  assert.match(kline, />贵州茅台</)
  assert.match(kline, />600519</, '图形模式带代码')
  assert.doesNotMatch(list, /返回列表/, '列表模式没有返回')
  assert.match(list, />盯盘</)
  assert.match(list, /ssb-float-count/, '列表模式用徽标给只数, 不挤占名称')
  assert.doesNotMatch(list, /class="ssb-float-code"/, '列表模式不显示单只代码')
  // 菜单入口两个模式都在, 且展开态是独立类: 与铃铛的开启态分开
  for (const [mode, html] of [['kline', kline], ['list', list]]) {
    assert.match(html, /aria-label="盯盘菜单"/, `${mode} 模式有菜单入口`)
    assert.match(html, /aria-haspopup="menu"/)
    assert.match(html, /aria-expanded="false"/, '未展开时如实报收起')
    assert.doesNotMatch(html, /ssb-float-menu-open/, '未展开不挂展开态')
  }
})

test('选择器空态也给出口, 不必回菜单退出', async () => {
  const { FloatPicker } = await load()
  let done = 0
  const empty = renderToStaticMarkup(React.createElement(FloatPicker, { order: [], items, picked: [], onPicked() {}, onDone: () => { done += 1 } }))
  assert.match(empty, /自选为空/)
  assert.equal((empty.match(/aria-label="完成选择"/g) || []).length, 1, '空态恰好一个出口')
  const picker = FloatPicker({ order: [], items, picked: [], onPicked() {}, onDone: () => { done += 1 } })
  const exit = picker.props.children.filter(child => child && child.props && child.props.className === 'ssb-picker-head ssb-picker-exit')
  assert.equal(exit.length, 1)
  exit[0].props.children.props.onClick()
  assert.equal(done, 1, '出口接 onDone')
})

test('二级菜单与底栏各自接父层回调', async () => {
  const { FloatMenu, FloatFoot } = await load()
  const step = () => {}, bell = () => {}, jump = () => {}, live = () => {}, detail = () => {}
  const pick = () => {}, close = () => {}
  // 二级菜单只放低频动作: 缩小留在标题条一键可达, 不能被收进来
  const menu = FloatMenu({ picker: false, picked: order, onPicker: pick, onClose: close })
  const menuItems = menu.props.children.filter(child => child && child.props && child.props.role === 'menuitem')
  assert.deepEqual(menuItems.map(item => item.props.children[1]), ['选择观测目标', '关闭悬浮盯盘'])
  assert.equal(menuItems[0].props.onClick, pick, '选目标接父层')
  assert.equal(menuItems[1].props.onClick, close, '关闭接父层')
  // 收起菜单与归还焦点由标题条的 dismiss 负责, 菜单本身只是按钮: 展开态与 Esc/点外面由浏览器用例守
  const done = FloatMenu({ picker: true, picked: order, onPicker: () => {}, onClose: () => {} })
  assert.equal(done.props.children.filter(child => child.props?.role === 'menuitem')[0].props.children[1], '完成选择', '选择器开着时首项改成完成')
  const foot = FloatFoot({ mode: 'kline', securityId: order[1], picked: order, current: items[order[1]], stamp: Date.now(), stale: false, alertOn: false, jumpOn: false, error: '', liveOn: true, refresh: 15, onBell: bell, onJump: jump, onLive: live, onDetail: detail, onStep: step })
  const [nav, bellButton, jumpButton, liveButton, detailButton] = foot.props.children
  assert.equal(bellButton.props.onClick, bell)
  assert.equal(jumpButton.props.onClick, jump, '暴涨暴跌开关接父层回调')
  assert.match(jumpButton.props['aria-label'], /暴涨暴跌通知/, '开关自带可读名称')
  assert.equal(liveButton.props.onClick, live, '播放/暂停按钮接的是父层回调')
  assert.equal(detailButton.props.onClick, detail)
  assert.equal(nav.props.children[0].props['aria-label'], '上一只', '翻页贴着序号的左端')
  assert.match(nav.props.children[1].props.className, /ssb-float-stamp/, '中间是序号与时刻')
  assert.equal(nav.props.children[2].props['aria-label'], '下一只')
  const listFoot = FloatFoot({ mode: 'list', securityId: order[1], picked: order, current: items[order[1]], stamp: null, stale: false, alertOn: false, jumpOn: false, error: '', liveOn: true, refresh: 15, onBell: bell, onJump: jump, onLive: live, onDetail: detail, onStep: step })
  const listNav = listFoot.props.children[0].props.children.filter(Boolean)
  assert.equal(listNav.length, 1, '列表模式没有翻页')
  assert.match(listNav[0].props.className, /ssb-float-stamp/)
})
