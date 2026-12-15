// 移出自选的应用内确认契约:浏览器原生 confirm 阻塞主线程、样式被浏览器接管、
// 亮暗主题与浮层层级都不受控。删除自选是低频破坏动作,必须走应用内确认浮层。
// 断言只落在可观察行为:详情按钮只切浮层、不直接发写请求;确认/取消的出口正确。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MODULES } from './client-modules.mjs'

const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')

async function loadClient() {
  let plugin
  const window = { __ModuleLoader__: { load: entry => { plugin = entry.factory(name => MODULES[name] ?? {}) } } }
  vm.runInNewContext(source, { window, console, fetch: globalThis.fetch, AbortController, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval, crypto: globalThis.crypto })
  return plugin
}

const nodesOf = (node) => {
  const out = []
  const walk = (current) => {
    if (Array.isArray(current)) return current.forEach(walk)
    if (current === null || typeof current !== 'object') return
    out.push(current)
    walk(current.props?.children)
  }
  walk(node)
  return out
}
const textOf = (node) => {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node && typeof node === 'object') return textOf(node.props?.children)
  return ''
}
// vm 内创建的对象原型与测试 realm 不同, strict deepEqual 会因原型不同报失败: structuredClone 摊成本 realm 纯值且保留 undefined 字段
const plain = (value) => structuredClone(value)
const buttonOf = (tree, label) => nodesOf(tree).find((node) => typeof node.type === 'function' && textOf(node) === label && typeof node.props?.onClick === 'function')

const ITEM = { id: 'XSHG:equity:600519', officialName: '贵州茅台', alias: '', exchange: 'XSHG', code: '600519', currency: 'CNY', tags: [], marks: [], pinned: false }
const detailState = () => ({
  view: { view: 'list', overlay: 'detail', detailId: ITEM.id, selectedId: ITEM.id, sort: 'manual' },
  busy: {},
  data: {
    quotes: {},
    control: { watchlist: { order: [ITEM.id], items: { [ITEM.id]: ITEM }, preferences: {} }, providers: [] },
    adapters: [], providerStatus: [], catalogs: [], routeSelections: {}, klineReady: {},
  },
  peekQuotes: {},
})

function stubRuntime() {
  const updates = [], mutations = []
  return {
    updates,
    mutations,
    updateView: (next) => updates.push(next),
    mutate: (...args) => { mutations.push(args); return Promise.resolve({}) },
    openDetail() {},
    loadKline() { return Promise.resolve({ candles: [] }) },
  }
}

test('详情「移出自选」只打开确认浮层,不直接写盘', async () => {
  const plugin = await loadClient()
  const runtime = stubRuntime()
  const tree = plugin.__testing.Detail({ runtime, state: detailState() })
  const remove = buttonOf(tree, '移出自选')
  assert.ok(remove, '详情缺少移出自选按钮')
  remove.props.onClick()
  assert.deepEqual(plain(runtime.updates), [{ overlay: 'confirmRemove' }], '点击只切换浮层,由浮层承担确认')
  assert.equal(runtime.mutations.length, 0, '未确认前不得发写请求')
})

test('确认浮层点移出:发 remove 并清详情态', async () => {
  const plugin = await loadClient()
  const runtime = stubRuntime()
  const state = detailState()
  state.view.overlay = 'confirmRemove'
  const tree = plugin.__testing.ConfirmRemoveDialog({ runtime, state })
  assert.match(textOf(tree), /从自选移除「贵州茅台」/, '确认文案须指明对象')
  const confirm = buttonOf(tree, '移出自选')
  assert.ok(confirm, '确认浮层缺少移出按钮')
  confirm.props.onClick()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(plain(runtime.mutations), [['remove', { securityId: ITEM.id }]], '确认后发 remove')
  assert.deepEqual(plain(runtime.updates), [{ detailId: null, selectedId: null, overlay: null, focusId: null }], '确认后关闭浮层并清详情')
})

test('确认浮层点取消:回详情,不发写请求', async () => {
  const plugin = await loadClient()
  const runtime = stubRuntime()
  const state = detailState()
  state.view.overlay = 'confirmRemove'
  const tree = plugin.__testing.ConfirmRemoveDialog({ runtime, state })
  buttonOf(tree, '取消').props.onClick()
  assert.deepEqual(plain(runtime.updates), [{ overlay: 'detail' }], '取消回详情而不是整个关掉')
  assert.equal(runtime.mutations.length, 0, '取消不得写盘')
})

test('确认浮层经页面渲染出现在模态层,样式可主题化', async () => {
  const plugin = await loadClient()
  const state = detailState()
  state.view.overlay = 'confirmRemove'
  const runtime = {
    getSnapshot: () => state, subscribe: () => () => {}, subscribeTrend: () => () => {}, trendRevision: () => 0,
    updateView() {}, mutate: () => Promise.resolve({}), loadKline: () => Promise.resolve({ candles: [] }),
  }
  const html = renderToStaticMarkup(React.createElement(plugin.__testing.StockPage, { runtime, layout: {} }))
  assert.match(html, /ssb-confirm-scrim/, '确认层须有独立遮罩层')
  assert.match(html, /ssb-confirm-card/, '确认卡片有自己的样式钩子')
  assert.match(html, /从自选移除「贵州茅台」/, '渲染文案')
  assert.match(html, /class="ssb-button ssb-danger ssb-danger-solid[^"]*"[^>]*>移出自选/, '破坏性主操作为实底危险按钮')
  // 确认层是叠加而不是替换: 详情子树必须仍在, 否则取消后 K 线实例被重建、缩放与滚动位置归零
  assert.match(html, /aria-label="证券详情"/, '确认期间详情抽屉仍挂载')
  assert.match(html, /class="ssb-detail/, '确认期间详情内容不卸载')
})

test('源码门禁:client 不得再使用浏览器原生弹窗', () => {
  // 注释里出现函数名不算使用: 剥掉注释再匹配, 否则文档性注释会误报
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  // 前导字符允许 `.`(window.confirm / globalThis.confirm): 仓库内没有合法的 xxx.confirm( 方法
  assert.doesNotMatch(code, /(?:^|[^\w$])(?:confirm|alert|prompt)\s*\(/, '原生 confirm / alert / prompt 不可用')
})
