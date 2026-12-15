import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MODULES } from './client-modules.mjs'

async function loadClient() {
  let plugin
  const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
  const window = { __ModuleLoader__: { load: entry => { plugin = entry.factory(name => MODULES[name] ?? {}) } } }
  vm.runInNewContext(source, { window, console, fetch: globalThis.fetch, AbortController, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval, crypto: globalThis.crypto })
  return plugin
}

// 设置页必须给出默认关闭的开关: 用户无法从别处得知存在这个工具
// 设置页按 tab 分区, 工具开关与通知一起在「其他」下(显示偏好只放配色与刷新)
function settingsHtml(plugin, preferences) {
  const settingsDraft = { tab: 'other', providers: [], routes: [] }
  const state = {
    view: { view: 'list', overlay: 'settings', settingsDraft, recommendedCheck: null, query: '', selectedId: null, sort: 'manual' },
    busy: {}, candidates: [], composing: false, undo: null, error: '', errorCode: '',
    data: {
      control: { revision: 1, routingRevision: 0, watchlist: { order: [], items: {} }, preferences, providers: [], routes: [] },
      adapters: [], providerStatus: [], catalogs: [], routeSelections: {}, suggested: { providers: [], routes: [] },
    },
  }
  const runtime = { getSnapshot: () => state, subscribe: () => () => {}, subscribeTrend: () => () => {}, trendRevision: () => 0, updateView: () => {}, preferences: () => {} }
  // 设置卡片由 Overlay 挂在页面之下, 单独渲染 SettingsView 才能只断言开关本身
  return renderToStaticMarkup(React.createElement(plugin.__testing.SettingsView, { runtime, state, layout: {} }))
}
// 从渲染结果里取出开关对应的 checkbox: 只看该开关自己的 input
function toolCheckbox(html) {
  const start = html.indexOf('启用 AI 工具')
  assert.ok(start > 0, '设置页要有工具开关')
  const window = html.slice(Math.max(0, start - 400), start)
  return [...window.matchAll(/<input[^>]*type="checkbox"[^>]*>/g)].pop()?.[0] ?? ''
}

test('TOGGLE-UI01 设置页渲染工具开关且默认关闭', async () => {
  const plugin = await loadClient()
  const html = settingsHtml(plugin, { refreshSeconds: 15, colorMode: 'red-up', floatRefreshSeconds: 10, toolEnabled: false })
  assert.match(html, /启用 AI 工具/)
  const input = toolCheckbox(html)
  assert.ok(input, '要有开关控件')
  assert.ok(!/\schecked=/.test(input), '默认关闭时 checkbox 不勾选')
})

test('TOGGLE-UI02 打开后开关处于勾选态', async () => {
  const plugin = await loadClient()
  const html = settingsHtml(plugin, { refreshSeconds: 15, colorMode: 'red-up', floatRefreshSeconds: 10, toolEnabled: true })
  const input = toolCheckbox(html)
  assert.ok(input && /\schecked=/.test(input), '开启时应勾选')
})
