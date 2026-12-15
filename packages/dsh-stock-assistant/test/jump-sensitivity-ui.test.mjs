import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MODULES } from './client-modules.mjs'

// 异动提醒灵敏度是设置页里唯一一个连续刻度: 用户拖动时既要知道自己在哪一档,
// 也要马上看到"这一档叫不叫、多久叫", 否则调完还是不知道该怎么调。
//   Given 用户打开设置页的「其他」
//   Then 有一个 -1…+1、步进 0.1 的滑块, 默认停在 0
//   And 下面两行写清覆盖范围与 5% 行情的叫响时机
//   When 用户拖动滑块
//   Then 上层收到 preferences 写入, 且值落在刻度上
// 显示偏好只放与"看"有关的东西: 配色、刷新、字号。通知与排障开关挪到「其他」,
// 否则想调个字号要先翻过一堆与排版无关的选项。

async function loadClient() {
  let plugin
  const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
  const window = { __ModuleLoader__: { load: entry => { plugin = entry.factory(name => MODULES[name] ?? {}) } } }
  vm.runInNewContext(source, { window, console: globalThis.console, fetch: globalThis.fetch, AbortController, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval, crypto: globalThis.crypto })
  return plugin
}

function settingsHtml(plugin, preferences = {}, tab = 'display') {
  const writes = []
  const state = {
    view: { view: 'list', overlay: 'settings', settingsDraft: { tab, providers: [], routes: [] }, recommendedCheck: null, query: '', selectedId: null, sort: 'manual' },
    busy: {}, candidates: [], composing: false, undo: null, error: '', errorCode: '',
    data: {
      control: { revision: 1, routingRevision: 0, watchlist: { order: [], items: {} }, preferences: { refreshSeconds: 15, colorMode: 'red-up', floatRefreshSeconds: 10, ...preferences }, providers: [], routes: [] },
      adapters: [], providerStatus: [], catalogs: [], routeSelections: {}, suggested: { providers: [], routes: [] },
    },
  }
  const runtime = { getSnapshot: () => state, subscribe: () => () => {}, subscribeTrend: () => () => {}, trendRevision: () => 0, updateView: () => {}, preferences: payload => writes.push(payload) }
  return { html: renderToStaticMarkup(React.createElement(plugin.__testing.SettingsView, { runtime, state, layout: {} })), writes }
}
// 从渲染结果里取出滑块自己的那一块: 只看它附近的 input 与说明文字
const sliderOf = (html, label) => {
  const start = html.indexOf(label)
  assert.ok(start > 0, `设置页要有${label}`)
  const rest = html.slice(start)
  return rest.slice(0, rest.indexOf('</div>', rest.indexOf('</div>') + 1) + 6)
}

test('设置页有四个分区, 通知与工具挪到「其他」', async () => {
  const plugin = await loadClient()
  const { html } = settingsHtml(plugin)
  for (const label of ['数据源', '市场与能力', '显示偏好', '其他']) assert.match(html, new RegExp(`>${label}<`), `缺分区 ${label}`)
  // 显示偏好只剩配色、刷新与字号
  for (const label of ['刷新间隔', '悬浮盯盘刷新', '悬浮盯盘字号', '涨跌颜色']) assert.match(html, new RegExp(label))
  for (const label of ['异动提醒灵敏度', '启用 AI 工具', '记录请求日志']) assert.doesNotMatch(html, new RegExp(label), `${label} 不该留在显示偏好`)
  const other = settingsHtml(plugin, {}, 'other').html
  for (const label of ['异动提醒灵敏度', '启用 AI 工具', '记录请求日志']) assert.match(other, new RegExp(label), `${label} 应在其他`)
  for (const label of ['涨跌颜色', '悬浮盯盘字号']) assert.doesNotMatch(other, new RegExp(label), `${label} 不该出现在其他`)
})

test('「其他」里的灵敏度滑块默认停在基准档, 两行说明覆盖范围与叫响时机', async () => {
  const plugin = await loadClient()
  const block = sliderOf(settingsHtml(plugin, {}, 'other').html, '异动提醒灵敏度')
  const input = /<input[^>]*type="range"[^>]*>/.exec(block)?.[0] ?? ''
  assert.ok(input, '要有滑块控件')
  assert.match(input, /min="0\.1"/, '刻度左端是 0.1')
  assert.match(input, /max="1"/, '刻度右端是 1')
  assert.match(input, /step="0\.1"/, '步进 0.1')
  assert.match(input, /value="0\.5"/, '默认停在刻度中点')
  assert.match(block, /偏大异动才叫（2\.2% 以上）/, '第一行说覆盖范围')
  assert.match(block, /涨跌 5%（2\.5% 以上就够），两分钟内叫/, '第二行说 5% 行情多久叫')
})

test('滑块跟着已存偏好走, 说明文字随之变化', async () => {
  const plugin = await loadClient()
  const dull = sliderOf(settingsHtml(plugin, { jumpSensitivity: 0.1 }, 'other').html, '异动提醒灵敏度')
  const sharp = sliderOf(settingsHtml(plugin, { jumpSensitivity: 1 }, 'other').html, '异动提醒灵敏度')
  assert.match(dull, /value="0\.1"/, '最保守端如实显示')
  assert.match(dull, /两分钟内叫/, '最保守一端也收在两分钟内')
  assert.match(sharp, /value="1\.0"/)
  assert.match(sharp, /一分钟内叫/)
  assert.notEqual(dull, sharp, '两档的说明文字必须不同')
})

test('拖动滑块写入 preferences, 值落在刻度上', async () => {
  const plugin = await loadClient()
  const { html, writes } = settingsHtml(plugin, {}, 'other')
  const block = sliderOf(html, '异动提醒灵敏度')
  assert.match(block, /ssb-slider__value/, '当前档位要显示成数字')
  assert.equal(writes.length, 0, '静态渲染不应产生写入')
  // 回调本身在静态渲染里拿不到, 这里直接调组件: onChange 是父层传进来的那一个, 值原样回传
  const seen = []
  const tree = plugin.__testing.Slider({ value: 0.3, min: 0.1, max: 1, step: 0.1, label: '异动提醒灵敏度', onChange: value => seen.push(value) })
  const input = React.Children.toArray(tree.props.children)[0]
  assert.equal(input.props.value, '0.3', '显示值按刻度渲染')
  input.props.onChange({ target: { value: '0.4' } })
  assert.deepEqual(seen, [0.4], '拖动把数字而非字符串交给父层')
  assert.equal(plugin.__testing.normalizeSensitivity(0.30000000000000004), 0.3, '写盘前归一, 浮点尾巴不进配置')
})
