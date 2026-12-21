// 分隔条键盘与指针交互的行为测试：跑真实 DOM、真实 React 和已构建 client 产物。
//
// 场景以 BDD 注释固定：Given 分隔条已渲染且面板已测量高度；When 用户操作分隔条；
// Then 比例和渲染后的 aria-valuenow 满足预期，取消的指针手势不留下监听或改变结果。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'

import {
  WS_A,
  WS_B,
  SESSION_A,
  config,
  loadPlugin,
  scanOf,
  sessionsState,
  workspacesState,
} from './helpers/panel-harness.mjs'
import { loadReact } from './helpers/real-dom.mjs'

const React = loadReact()

const PANEL_HEIGHT = 480
const PANEL_WIDTH = 400
const SPLITTER_HEIGHT = 8
const KEY_STEP = 8
const LIST_MIN_HEIGHT = 116
const LOG_MIN_HEIGHT = 116
const USABLE_HEIGHT = PANEL_HEIGHT - SPLITTER_HEIGHT

function percentageOf(height) {
  return Math.round((height / USABLE_HEIGHT) * 100)
}

const TOP_PERCENT = percentageOf(LIST_MIN_HEIGHT)
const BOTTOM_PERCENT = percentageOf(USABLE_HEIGHT - LOG_MIN_HEIGHT)

async function mountPanel(t, width = PANEL_WIDTH) {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  plugin.dom.window.innerWidth = width
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.refresh()
  const splitter = plugin.document.querySelector('.rd-splitter')
  assert.ok(splitter !== null, '分隔条已渲染')
  assert.equal(splitter.getAttribute('role'), 'separator', '分隔条保留 separator 语义')
  const panel = splitter.parentElement
  assert.ok(panel !== null, '分隔条的父元素必须是实际面板内容区')
  panel.getBoundingClientRect = () => ({
    top: 0,
    left: 0,
    right: PANEL_WIDTH,
    bottom: PANEL_HEIGHT,
    width: PANEL_WIDTH,
    height: PANEL_HEIGHT,
  })
  return { plugin, panel, splitter }
}

function pointerEvent(plugin, type, { clientY = 100, pointerId = 1, button = 0, isPrimary = true } = {}) {
  const view = plugin.dom.window
  const options = {
    bubbles: true,
    cancelable: true,
    button,
    buttons: type === 'pointerup' || type === 'pointercancel' ? 0 : 1,
    clientX: 20,
    clientY,
    pointerId,
    isPrimary,
    pointerType: 'mouse',
  }
  const event = typeof view.PointerEvent === 'function'
    ? new view.PointerEvent(type, options)
    : new view.MouseEvent(type, options)
  if (event.pointerId !== pointerId) Object.defineProperty(event, 'pointerId', { value: pointerId })
  if (event.isPrimary !== isPrimary) Object.defineProperty(event, 'isPrimary', { value: isPrimary })
  if (event.pointerType !== 'mouse') Object.defineProperty(event, 'pointerType', { value: 'mouse' })
  return event
}

async function dispatchPointer(plugin, target, type, options = {}) {
  const event = pointerEvent(plugin, type, options)
  await React.act(async () => {
    target.dispatchEvent(event)
  })
  await plugin.refresh()
  return event
}

function dispatchKey(plugin, splitter, key, options = {}) {
  const event = new plugin.dom.window.KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...options,
  })
  splitter.dispatchEvent(event)
  return event
}

test('宽窗双击分隔条恢复默认列宽，读出两区比例', async t => {
  const { plugin, splitter } = await mountPanel(t, 1000)
  await pressKey(plugin, splitter, 'ArrowRight')
  assert.ok(plugin.pageSession.columnSplit > 35)
  await React.act(async () => {
    splitter.dispatchEvent(new plugin.dom.window.MouseEvent('dblclick', { bubbles: true }))
  })
  assert.equal(splitter.getAttribute('aria-valuetext'), '列表 35%，日志 65%')
  assert.equal(plugin.pageSession.split, 50)
})

test('宽窗默认左树右日志，左右键调整列宽，缩窄后纵向比例独立', async t => {
  const { plugin, splitter } = await mountPanel(t, 1000)
  assert.equal(splitter.parentElement.dataset.layout, 'columns')
  assert.equal(splitter.getAttribute('aria-orientation'), 'vertical')
  assert.equal(splitter.getAttribute('aria-valuenow'), '35')
  await pressKey(plugin, splitter, 'ArrowRight')
  const width = plugin.pageSession.columnSplit
  assert.ok(width > 35)
  await React.act(async () => {
    plugin.dom.window.innerWidth = 400
    plugin.dom.window.dispatchEvent(new plugin.dom.window.Event('resize'))
  })
  assert.equal(splitter.parentElement.dataset.layout, 'rows')
  assert.equal(splitter.getAttribute('aria-orientation'), 'horizontal')
  assert.equal(splitter.getAttribute('aria-valuenow'), '50')
  await pressKey(plugin, splitter, 'ArrowDown')
  assert.ok(plugin.pageSession.split > 50)
  assert.equal(plugin.pageSession.columnSplit, width)
})

async function pressKey(plugin, splitter, key, options = {}) {
  let event
  await React.act(async () => {
    event = dispatchKey(plugin, splitter, key, options)
  })
  await plugin.refresh()
  return event
}

function renderedPercent(plugin) {
  const splitter = plugin.document.querySelector('.rd-splitter')
  assert.ok(splitter !== null, '分隔条仍在 DOM 中')
  return { splitter, percent: Number(splitter.getAttribute('aria-valuenow')) }
}

function viewListeners(plugin) {
  const view = plugin.dom.window
  return {
    pointermove: view.__testListeners?.('pointermove') ?? [],
    pointerup: view.__testListeners?.('pointerup') ?? [],
    pointercancel: view.__testListeners?.('pointercancel') ?? [],
    blur: view.__testListeners?.('blur') ?? [],
  }
}

function installViewRecorder(plugin) {
  const view = plugin.dom.window
  const originalAdd = view.addEventListener.bind(view)
  const originalRemove = view.removeEventListener.bind(view)
  const active = new Map()
  view.__testListeners = (name) => [...(active.get(name) ?? [])]
  view.addEventListener = (name, listener, options) => {
    const list = active.get(name) ?? []
    if (!list.includes(listener)) list.push(listener)
    active.set(name, list)
    originalAdd(name, listener, options)
  }
  view.removeEventListener = (name, listener, options) => {
    const list = active.get(name) ?? []
    const index = list.indexOf(listener)
    if (index >= 0) list.splice(index, 1)
    originalRemove(name, listener, options)
  }
  return () => {
    view.addEventListener = originalAdd
    view.removeEventListener = originalRemove
    delete view.__testListeners
  }
}

// Given 分隔条已通过真实 DOM 点击展开并拿到高度测量点；
// When 按方向键与 Home/End；Then 原生事件已防止默认行为且渲染比例按高度边界变化。
test('分隔条 UX：可聚焦，ArrowUp 减小、ArrowDown 加大，Home/End 到上下限', async (t) => {
  const { plugin, splitter } = await mountPanel(t)

  assert.equal(splitter.tabIndex, 0, '分隔条必须进入 Tab 顺序')
  assert.equal(splitter.getAttribute('aria-valuenow'), '50', '初始比例为 50%')

  const beforeDown = Number(splitter.getAttribute('aria-valuenow'))
  const downEvent = await pressKey(plugin, splitter, 'ArrowDown')
  assert.equal(downEvent.defaultPrevented, true, '方向键处理必须阻止页面滚动默认行为')
  const afterDown = renderedPercent(plugin)
  assert.equal(afterDown.percent, percentageOf((beforeDown / 100) * USABLE_HEIGHT + KEY_STEP), 'ArrowDown 一次按 8px 步长增加比例')

  const upEvent = await pressKey(plugin, afterDown.splitter, 'ArrowUp')
  assert.equal(upEvent.defaultPrevented, true, 'ArrowUp 处理必须阻止页面滚动默认行为')
  const afterUp = renderedPercent(plugin)
  assert.equal(afterUp.percent, beforeDown, 'ArrowUp 一次按 8px 步长减小比例')

  const homeEvent = await pressKey(plugin, afterUp.splitter, 'Home')
  assert.equal(homeEvent.defaultPrevented, true, 'Home 必须由分隔条处理')
  assert.equal(renderedPercent(plugin).percent, TOP_PERCENT, 'Home 应到列表区最小高度')

  const endEvent = await pressKey(plugin, renderedPercent(plugin).splitter, 'End')
  assert.equal(endEvent.defaultPrevented, true, 'End 必须由分隔条处理')
  assert.equal(renderedPercent(plugin).percent, BOTTOM_PERCENT, 'End 应到日志区最小高度')
})

// Given 分隔条可拖且测量了父级高度；When 右键或非主指针按下；Then 不改变比例。
test('分隔条 UX：右键不拖动，也不改变比例', async (t) => {
  const { plugin, splitter } = await mountPanel(t)
  const restoreRecorder = installViewRecorder(plugin)
  t.after(restoreRecorder)
  const before = renderedPercent(plugin).percent

  await dispatchPointer(plugin, splitter, 'pointerdown', { button: 2, isPrimary: true })
  assert.equal(viewListeners(plugin).pointermove.length, 0, '右键按下不得开始拖动')
  await dispatchPointer(plugin, plugin.dom.window, 'pointermove', { clientY: 300, button: 2 })
  await dispatchPointer(plugin, plugin.dom.window, 'pointerup', { clientY: 300, button: 2 })

  assert.equal(renderedPercent(plugin).percent, before, '右键手势不得改变分隔条比例')
  const listeners = viewListeners(plugin)
  assert.equal(listeners.pointermove.length + listeners.pointerup.length + listeners.pointercancel.length, 0, '右键不得留下 window 监听')
})

// Given 分隔条开始一次主指针拖动且已有临时比例；When 收到 pointercancel；Then 比例撤销并清掉监听。
test('分隔条 UX：pointercancel 撤销拖动并清理监听', async (t) => {
  const { plugin, splitter } = await mountPanel(t)
  const restoreRecorder = installViewRecorder(plugin)
  t.after(restoreRecorder)
  const start = renderedPercent(plugin).percent

  await dispatchPointer(plugin, splitter, 'pointerdown', { pointerId: 7, clientY: 100 })
  await dispatchPointer(plugin, plugin.dom.window, 'pointermove', { pointerId: 7, clientY: 220 })
  assert.ok(renderedPercent(plugin).percent > start, '拖动过程中比例应先变化')
  await dispatchPointer(plugin, plugin.dom.window, 'pointercancel', { pointerId: 7, clientY: 220 })

  assert.equal(renderedPercent(plugin).percent, start, 'pointercancel 必须撤销到按下前比例')
  const listeners = viewListeners(plugin)
  assert.equal(listeners.pointermove.length, 0, 'pointermove 监听必须清理')
  assert.equal(listeners.pointerup.length, 0, 'pointerup 监听必须清理')
  assert.equal(listeners.pointercancel.length, 0, 'pointercancel 监听必须清理')
  assert.equal(listeners.blur.length, 0, 'blur 监听必须清理')
})
