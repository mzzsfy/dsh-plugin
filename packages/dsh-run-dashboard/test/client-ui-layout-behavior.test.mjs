// 需求 §7/L641、L646 与 §9/L709：即时匹配、组合输入隔离、只用 Esc 关闭浮层。
import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { createSearchBar, createSearchState } from '../src/client-search-view.js'
import { enableAct, disableAct, installDom, loadReact, loadReactDom } from './helpers/real-dom.mjs'
import { WS_A, SESSION_A, config, loadPlugin, scanOf, sessionsState, workspacesState } from './helpers/panel-harness.mjs'

async function searchFixture(t) {
  enableAct()
  const dom = installDom()
  const React = loadReact()
  const root = loadReactDom().createRoot(dom.document.body)
  const SearchBar = createSearchBar({ h: React.createElement, hooks: React })
  const state = createSearchState()
  state.openBar()
  const changes = []
  let closed = 0
  const paint = () => root.render(React.createElement(SearchBar, {
    state,
    onChange(patch) {
      changes.push(patch)
      if (typeof patch.pattern === 'string') state.setPattern(patch.pattern)
      state.recount({ lines: [{ line: 1, text: 'hello hello 中文', byteStart: 0 }] })
      paint()
    },
    onClose() { closed += 1 },
  }))
  await React.act(async () => paint())
  t.after(async () => {
    await React.act(async () => root.unmount())
    dom.restore()
    disableAct()
  })
  const input = dom.document.querySelector('[data-find="input"]')
  const dispatch = async (event) => React.act(async () => { input.dispatchEvent(event) })
  const type = async (value) => {
    await React.act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(input, value)
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
  }
  const compose = (type) => dispatch(new dom.window.CompositionEvent(type, { bubbles: true }))
  return { ...dom, input, changes, type, compose, dispatch, closed: () => closed }
}

test('普通输入后立即显示命中数，无需回车或失焦', async (t) => {
  const ui = await searchFixture(t)
  await ui.type('hello')
  assert.deepEqual(ui.changes, [{ pattern: 'hello' }])
  assert.match(ui.document.querySelector('[data-find="count"]').textContent, /2/)
  await ui.type('missing')
  assert.equal(ui.changes.at(-1).pattern, 'missing')
  assert.doesNotMatch(ui.document.querySelector('[data-find="count"]').textContent, /2/)
})

test('组合输入期间不搜索，候选落定后搜索最终中文', async (t) => {
  const ui = await searchFixture(t)
  await ui.compose('compositionstart')
  await ui.type('zhong')
  assert.deepEqual(ui.changes, [])
  await ui.type('中文')
  await ui.compose('compositionend')
  assert.deepEqual(ui.changes, [{ pattern: '中文' }])
  assert.equal(ui.input.value, '中文')
})

test('组合输入不拦截候选键，落定后只用 Esc 关搜索，回车不步进', async (t) => {
  const ui = await searchFixture(t)
  await ui.compose('compositionstart')
  await ui.type('zhong')
  for (const key of ['Enter', 'Escape']) {
    await ui.dispatch(new ui.window.KeyboardEvent('keydown', { key, isComposing: true, bubbles: true, cancelable: true }))
  }
  assert.deepEqual(ui.changes, [])
  assert.equal(ui.closed(), 0)
  await ui.type('中文')
  await ui.compose('compositionend')
  for (const shiftKey of [false, true]) {
    const key = new ui.window.KeyboardEvent('keydown', { key: 'Enter', shiftKey, bubbles: true, cancelable: true })
    await ui.dispatch(key)
    assert.equal(key.defaultPrevented, false)
  }
  assert.deepEqual(ui.changes, [{ pattern: '中文' }])
  await ui.dispatch(new ui.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  assert.equal(ui.closed(), 1)
})

async function panelFixture(t, { cleared = true } = {}) {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 0)], [], [])
      if (path === '/runs') return { ok: true, runs: [{ runId: 'r1', configId: 'c1', workspace: '/work/a', state: 'running', runSeq: 1, cleared }] }
      if (path.endsWith('/log')) return { ok: true, runSeq: 1, lines: [{ line: 1, text: 'hello hello', byteStart: 0 }], lineCount: 1, atStart: true, atEnd: true }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))
  return plugin
}

async function findKey(plugin, target) {
  const event = new plugin.document.defaultView.KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true })
  await loadReact().act(async () => target.dispatchEvent(event))
  await plugin.refresh()
  return event
}

test('面板展开时宿主其他区域的 Ctrl+F 保留默认行为', async (t) => {
  const plugin = await panelFixture(t)
  const event = await findKey(plugin, plugin.document.body)
  assert.equal(event.defaultPrevented, false)
  assert.equal(plugin.document.querySelector('.rd-find'), null)
})

test('日志区不接管 Ctrl+F；日志菜单搜索打开，再次搜索全选关键词，Esc 只关查找条', async (t) => {
  const plugin = await panelFixture(t)
  const log = plugin.document.querySelector('.rd-log')
  const event = await findKey(plugin, log)
  assert.equal(event.defaultPrevented, false)
  assert.equal(plugin.document.querySelector('.rd-find'), null)
  await plugin.logMenuAction('searchLog')
  const input = plugin.document.querySelector('[data-find="input"]')
  assert.ok(input)
  await plugin.typeInto(input, 'hello')
  await plugin.logMenuAction('searchLog')
  assert.equal(plugin.document.activeElement, input)
  assert.equal(input.selectionStart, 0)
  assert.equal(input.selectionEnd, 5)
  await plugin.keyDown(input, 'Escape')
  assert.equal(plugin.document.querySelector('.rd-find'), null)
  assert.ok(plugin.document.querySelector('.rd-float-panel'))
})

test('尚无输出时 Ctrl+F 不吞默认行为、不打开搜索', async (t) => {
  const plugin = await panelFixture(t, { cleared: false })
  const target = plugin.document.querySelector('.rd-logbox') ?? plugin.document.querySelector('.rd-log-pane')
  const event = await findKey(plugin, target)
  assert.equal(event.defaultPrevented, false)
  assert.equal(plugin.document.querySelector('.rd-find'), null)
})

test('日志区没有标题栏和使已选中项丢失日志的独立关闭入口', async (t) => {
  const plugin = await panelFixture(t)
  assert.equal(plugin.document.querySelector('.rd-logbar'), null, '日志标题栏已移除')
  const close = plugin.document.querySelector('.rd-log-pane .rd-float-close')
  assert.equal(close, null, '关闭入口应从 DOM 移除，不能仅以 CSS 隐藏')
  assert.equal(plugin.document.querySelector('.rd-row[aria-selected="true"]')?.getAttribute('data-config-id'), 'c1')
  assert.ok(plugin.document.querySelector('.rd-log'))
})

test('日志正文采用不可切换的自动折行', async (t) => {
  const plugin = await panelFixture(t)
  const line = plugin.document.querySelector('.rd-log-text')
  assert.ok(line)
  assert.equal(plugin.document.defaultView.getComputedStyle(line).whiteSpace, 'pre-wrap')
})
