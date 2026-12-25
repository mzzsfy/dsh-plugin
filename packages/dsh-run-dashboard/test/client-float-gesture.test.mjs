// 浮窗手势的行为测试:真实 DOM + 真实 React.act 事件驱动构建产物。
// 覆盖非发起指针隔离、pointercancel / lostpointercapture / 窗口 blur 回退、
// 关闭重开保持最后提交、收起期间缩小再恢复窗口不损失面板尺寸。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'

import { loadReact } from './helpers/real-dom.mjs'
import {
  WS_A,
  SESSION_A,
  config,
  loadPlugin,
  scanOf,
  sessionsState,
  workspacesState,
} from './helpers/panel-harness.mjs'

const React = loadReact()
const HANDLE = 1
const OTHER = 2

const routes = ({ path }) => {
  if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
  if (path === '/runs') return { ok: true, runs: [] }
  return { ok: true }
}

const geometry = (node) => ({
  left: Number.parseFloat(node.style.left),
  top: Number.parseFloat(node.style.top),
  width: Number.parseFloat(node.style.width),
  height: Number.parseFloat(node.style.height),
})

function pointerEvent(plugin, type, { pointerId = HANDLE, clientX = 0, clientY = 0, button = 0, isPrimary = true } = {}) {
  const view = plugin.dom.window
  const Ctor = typeof view.PointerEvent === 'function' ? view.PointerEvent : view.MouseEvent
  const event = new Ctor(type, {
    bubbles: true,
    cancelable: true,
    button,
    buttons: type === 'pointerup' || type === 'pointercancel' ? 0 : 1,
    clientX,
    clientY,
    pointerId,
    isPrimary,
    pointerType: 'mouse',
  })
  for (const [key, value] of Object.entries({ pointerId, isPrimary, pointerType: 'mouse', clientX, clientY })) {
    if (event[key] !== value) Object.defineProperty(event, key, { value, configurable: true })
  }
  return event
}

async function dispatch(plugin, target, type, options = {}) {
  const event = pointerEvent(plugin, type, options)
  await React.act(async () => {
    target.dispatchEvent(event)
  })
  await plugin.refresh()
  return event
}

async function resize(plugin, width, height) {
  Object.defineProperty(plugin.dom.window, 'innerWidth', { value: width, configurable: true })
  Object.defineProperty(plugin.dom.window, 'innerHeight', { value: height, configurable: true })
  await React.act(async () => {
    plugin.dom.window.dispatchEvent(new plugin.dom.window.Event('resize'))
  })
  await plugin.refresh()
}

async function mountPanel(t, { width = 1280, height = 800 } = {}) {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A),
    routes,
  })
  t.after(() => plugin.dispose())
  await resize(plugin, width, height)
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const panel = plugin.document.querySelector('.rd-float-panel')
  assert.ok(panel !== null, '面板应已展开')
  return { plugin, panel }
}

async function mountCollapsed(t, { width = 1280, height = 800 } = {}) {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A),
    routes,
  })
  t.after(() => plugin.dispose())
  await resize(plugin, width, height)
  await plugin.refresh()
  return plugin
}

async function dragBall(plugin, ball, dx, dy) {
  const left = Number.parseFloat(ball.style.left)
  const top = Number.parseFloat(ball.style.top)
  // 半隐球的可见部分从视口内那一半开始，拖拽也从可见部分发起。
  const startX = Math.max(0, left) + 10
  const startY = top + 10
  await dispatch(plugin, ball, 'pointerdown', { pointerId: HANDLE, clientX: startX, clientY: startY })
  await dispatch(plugin, ball, 'pointermove', { pointerId: HANDLE, clientX: startX + dx, clientY: startY + dy })
  await dispatch(plugin, ball, 'pointerup', { pointerId: HANDLE, clientX: startX + dx, clientY: startY + dy, button: 0 })
}

test('悬浮球:初始贴右边缘只露半圆', async (t) => {
  const plugin = await mountCollapsed(t, { width: 1280, height: 800 })
  const { BALL_SIZE, VIEWPORT_MARGIN } = plugin.exports.__testing
  const ball = plugin.document.querySelector('.rd-ball')
  assert.ok(ball !== null)
  assert.equal(Number.parseFloat(ball.style.left), 1280 - BALL_SIZE / 2)
  assert.equal(Number.parseFloat(ball.style.top), 800 - BALL_SIZE - VIEWPORT_MARGIN)
})

test('悬浮球:拖到左半屏松手后吸附左边缘，且不误触展开', async (t) => {
  const plugin = await mountCollapsed(t, { width: 1280, height: 800 })
  const { BALL_SIZE } = plugin.exports.__testing
  const ball = plugin.document.querySelector('.rd-ball')
  const top = Number.parseFloat(ball.style.top)
  await dragBall(plugin, ball, -1200, -300)
  assert.equal(Number.parseFloat(ball.style.left), -BALL_SIZE / 2)
  assert.equal(Number.parseFloat(ball.style.top), top - 300)
  assert.equal(plugin.document.querySelector('.rd-float-panel'), null, '拖动松手不误触展开')
})

test('悬浮球:拖动首帧从半隐位置连续跟手', async (t) => {
  const plugin = await mountCollapsed(t, { width: 1280, height: 800 })
  const { BALL_SIZE } = plugin.exports.__testing
  const ball = plugin.document.querySelector('.rd-ball')
  const left = Number.parseFloat(ball.style.left)
  const top = Number.parseFloat(ball.style.top)
  const startX = left + 10
  const startY = top + 10
  await dispatch(plugin, ball, 'pointerdown', { pointerId: HANDLE, clientX: startX, clientY: startY })
  await dispatch(plugin, ball, 'pointermove', { pointerId: HANDLE, clientX: startX - 10, clientY: startY })
  assert.equal(Number.parseFloat(ball.style.left), left - 10, '首帧不得先跳到整球可见位置')
  await dispatch(plugin, ball, 'pointerup', { pointerId: HANDLE, clientX: startX - 10, clientY: startY, button: 0 })
  assert.equal(Number.parseFloat(ball.style.left), 1280 - BALL_SIZE / 2, '松手后仍吸在右边缘')
})

test('悬浮球:拖到右半屏松手后吸附右边缘', async (t) => {
  const plugin = await mountCollapsed(t, { width: 1280, height: 800 })
  const { BALL_SIZE } = plugin.exports.__testing
  const ball = plugin.document.querySelector('.rd-ball')
  await dragBall(plugin, ball, -1200, -300)
  assert.equal(Number.parseFloat(ball.style.left), -BALL_SIZE / 2)
  await dragBall(plugin, ball, 1200, 0)
  assert.equal(Number.parseFloat(ball.style.left), 1280 - BALL_SIZE / 2)
})

test('悬浮球:拖动松手后的派生 click 不展开，下一次点击照常展开', async (t) => {
  const plugin = await mountCollapsed(t, { width: 1280, height: 800 })
  const ball = plugin.document.querySelector('.rd-ball')
  await dragBall(plugin, ball, -1200, -300)
  await plugin.click(ball)
  assert.equal(plugin.document.querySelector('.rd-float-panel'), null, '松开后紧跟的 click 被吃掉')
  await plugin.click(ball)
  assert.ok(plugin.document.querySelector('.rd-float-panel') !== null, '下一次点击展开面板')
})

test('悬浮球:拖拽中 pointercancel 回退已提交侧边，随后缩放仍保持', async (t) => {
  const plugin = await mountCollapsed(t, { width: 1280, height: 800 })
  const { BALL_SIZE } = plugin.exports.__testing
  const ball = plugin.document.querySelector('.rd-ball')
  await dragBall(plugin, ball, -1200, 0)
  assert.equal(Number.parseFloat(ball.style.left), -BALL_SIZE / 2)
  const left = Number.parseFloat(ball.style.left)
  const top = Number.parseFloat(ball.style.top)
  await dispatch(plugin, ball, 'pointerdown', { pointerId: HANDLE, clientX: 10, clientY: top + 10 })
  await dispatch(plugin, ball, 'pointermove', { pointerId: HANDLE, clientX: 1210, clientY: top + 60 })
  await dispatch(plugin, ball, 'pointercancel', { pointerId: HANDLE, clientX: 1210, clientY: top + 60 })
  assert.equal(Number.parseFloat(ball.style.left), left, '取消后回到已提交落点')
  await resize(plugin, 900, 600)
  assert.equal(Number.parseFloat(ball.style.left), -BALL_SIZE / 2, '缩放后仍保持左侧')
})

test('悬浮球:拖拽中窗口 blur 回退已提交落点', async (t) => {
  const plugin = await mountCollapsed(t, { width: 1280, height: 800 })
  const ball = plugin.document.querySelector('.rd-ball')
  await dragBall(plugin, ball, -1200, 0)
  const left = Number.parseFloat(ball.style.left)
  const top = Number.parseFloat(ball.style.top)
  await dispatch(plugin, ball, 'pointerdown', { pointerId: HANDLE, clientX: 10, clientY: top + 10 })
  await dispatch(plugin, ball, 'pointermove', { pointerId: HANDLE, clientX: 1210, clientY: top + 60 })
  await React.act(async () => {
    plugin.dom.window.dispatchEvent(new plugin.dom.window.Event('blur'))
  })
  await plugin.refresh()
  assert.equal(Number.parseFloat(ball.style.left), left, 'blur 后回到已提交横向落点')
  assert.equal(Number.parseFloat(ball.style.top), top, 'blur 后回到已提交纵向落点')
})

test('悬浮球:拖拽中 lostpointercapture 回退已提交落点', async (t) => {
  const plugin = await mountCollapsed(t, { width: 1280, height: 800 })
  const ball = plugin.document.querySelector('.rd-ball')
  await dragBall(plugin, ball, -1200, 0)
  const left = Number.parseFloat(ball.style.left)
  const top = Number.parseFloat(ball.style.top)
  await dispatch(plugin, ball, 'pointerdown', { pointerId: HANDLE, clientX: 10, clientY: top + 10 })
  await dispatch(plugin, ball, 'pointermove', { pointerId: HANDLE, clientX: 1210, clientY: top + 60 })
  await dispatch(plugin, ball, 'lostpointercapture', { pointerId: HANDLE, clientX: 1210, clientY: top + 60 })
  assert.equal(Number.parseFloat(ball.style.left), left, 'lostpointercapture 后回到已提交横向落点')
  assert.equal(Number.parseFloat(ball.style.top), top, 'lostpointercapture 后回到已提交纵向落点')
})

test('悬浮球:左侧吸附后跨面板开合与缩放仍保持左侧', async (t) => {
  const plugin = await mountCollapsed(t, { width: 1280, height: 800 })
  const { BALL_SIZE, DRAG_CLICK_MS } = plugin.exports.__testing
  let ball = plugin.document.querySelector('.rd-ball')
  await dragBall(plugin, ball, -1200, 0)
  const top = Number.parseFloat(ball.style.top)
  assert.equal(Number.parseFloat(ball.style.left), -BALL_SIZE / 2)
  await new Promise(resolve => setTimeout(resolve, DRAG_CLICK_MS + 20))
  await plugin.click(ball)
  assert.ok(plugin.document.querySelector('.rd-float-panel') !== null, '点击半隐球展开面板')
  await plugin.click(plugin.document.querySelector('.rd-float-close'))
  assert.ok(plugin.document.querySelector('.rd-ball') !== null, '关闭后回到悬浮球')
  await resize(plugin, 900, 600)
  ball = plugin.document.querySelector('.rd-ball')
  assert.equal(Number.parseFloat(ball.style.left), -BALL_SIZE / 2, '关合与缩放后仍贴左侧')
  assert.equal(Number.parseFloat(ball.style.top), Math.min(top, 600 - BALL_SIZE), '纵向位置随视口夹取')
})

test('悬浮球:视口缩放后仍贴原侧边并夹住纵向位置', async (t) => {
  const plugin = await mountCollapsed(t, { width: 1280, height: 800 })
  const { BALL_SIZE } = plugin.exports.__testing
  const ball = plugin.document.querySelector('.rd-ball')
  await dragBall(plugin, ball, -1200, 0)
  await resize(plugin, 900, 600)
  assert.equal(Number.parseFloat(ball.style.left), -BALL_SIZE / 2)
  assert.equal(Number.parseFloat(ball.style.top), 600 - BALL_SIZE)
})

test('ACC-WS-99 顶栏空白可拖动，关闭按钮不启动拖动', async t => {
  const { plugin, panel } = await mountPanel(t)
  const bar = panel.querySelector('.rd-float-bar')
  const close = bar.querySelector('.rd-float-close')
  const style = plugin.document.defaultView.getComputedStyle(bar.querySelector('.rd-float-title'))
  assert.equal(style.cursor, 'move', '标题区域用指针而非可见点阵提示拖动')
  assert.equal([...plugin.document.querySelectorAll('style')].some(node => /\.rd-float-title::after\s*\{[^}]*radial-gradient/.test(node.textContent)), false, '名称后没有装饰点阵')
  assert.equal(style.flexGrow, '1')
  assert.equal(style.alignSelf, 'stretch')
  const initial = geometry(panel)
  for (const node of [close, bar]) {
    for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
      await dispatch(plugin, node, type, { pointerId: HANDLE, clientX: type === 'pointerdown' ? 100 : 80, clientY: 100, isPrimary: true, button: 0 })
    }
    assert.equal(geometry(panel).left, initial.left - (node === bar ? 20 : 0))
  }
  await plugin.click(close)
  assert.ok(plugin.document.querySelector('.rd-ball'))
})

// Given 面板展开且已提交一次几何; When 拖动后关闭再从悬浮球打开; Then 恢复最后提交的几何。
test('浮窗:关闭重开保持最后提交的几何', async (t) => {
  const { plugin } = await mountPanel(t)
  const title = plugin.document.querySelector('.rd-float-title')
  const initial = geometry(plugin.document.querySelector('.rd-float-panel'))

  await dispatch(plugin, title, 'pointerdown', { pointerId: HANDLE, clientX: 100, clientY: 100, isPrimary: true })
  await dispatch(plugin, title, 'pointermove', { pointerId: HANDLE, clientX: 60, clientY: 120, isPrimary: true })
  await dispatch(plugin, title, 'pointerup', { pointerId: HANDLE, clientX: 60, clientY: 120, isPrimary: true, button: 0 })

  const closePanel = plugin.document.querySelector('.rd-float-close')
  await plugin.click(closePanel)
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.deepEqual(geometry(plugin.document.querySelector('.rd-float-panel')), {
    left: Math.max(initial.left - 40, 0),
    top: Math.min(initial.top + 20, 800 - initial.height),
    width: initial.width,
    height: initial.height,
  }, '重开后恢复最后提交的几何')
})

// Given 面板展开且已有一次可提交几何; When 未跨过阈值的移动后 pointercancel; Then 回退到最后提交几何。
test('浮窗:pointercancel 回退到最后提交几何', async (t) => {
  const { plugin, panel } = await mountPanel(t)
  const title = plugin.document.querySelector('.rd-float-title')
  const initial = geometry(panel)

  await dispatch(plugin, title, 'pointerdown', { pointerId: HANDLE, clientX: 100, clientY: 100, isPrimary: true })
  await dispatch(plugin, title, 'pointermove', { pointerId: HANDLE, clientX: 140, clientY: 120, isPrimary: true })
  await dispatch(plugin, title, 'pointercancel', { pointerId: HANDLE, clientX: 140, clientY: 120, isPrimary: true })

  assert.deepEqual(geometry(plugin.document.querySelector('.rd-float-panel')), initial, 'pointercancel 后回到已提交几何')
})

// Given 面板展开且正在拖动; When 丢失指针捕获; Then 回退到最后提交几何。
test('浮窗:lostpointercapture 回退到最后提交几何', async (t) => {
  const { plugin, panel } = await mountPanel(t)
  const title = plugin.document.querySelector('.rd-float-title')
  const initial = geometry(panel)

  await dispatch(plugin, title, 'pointerdown', { pointerId: HANDLE, clientX: 100, clientY: 100, isPrimary: true })
  await dispatch(plugin, title, 'pointermove', { pointerId: HANDLE, clientX: 140, clientY: 120, isPrimary: true })
  await dispatch(plugin, title, 'lostpointercapture', { pointerId: HANDLE, clientX: 140, clientY: 120, isPrimary: true })

  assert.deepEqual(geometry(plugin.document.querySelector('.rd-float-panel')), initial, 'lostpointercapture 后回到已提交几何')
})

// Given 面板展开且正在拖动; When 窗口失去焦点; Then 回退到最后提交几何。
test('浮窗:窗口 blur 回退到最后提交几何', async (t) => {
  const { plugin, panel } = await mountPanel(t)
  const title = plugin.document.querySelector('.rd-float-title')
  const initial = geometry(panel)

  await dispatch(plugin, title, 'pointerdown', { pointerId: HANDLE, clientX: 100, clientY: 100, isPrimary: true })
  await dispatch(plugin, title, 'pointermove', { pointerId: HANDLE, clientX: 140, clientY: 120, isPrimary: true })
  await React.act(async () => {
    plugin.dom.window.dispatchEvent(new plugin.dom.window.Event('blur'))
  })
  await plugin.refresh()

  assert.deepEqual(geometry(plugin.document.querySelector('.rd-float-panel')), initial, 'blur 后回到已提交几何')
})

// Given 面板展开且已提交一次几何; When 开始下一次拖动并收到非发起指针移动、抬起; Then 不移动、不提交。
test('浮窗:非发起指针不能移动或提交', async (t) => {
  const { plugin } = await mountPanel(t)
  const title = plugin.document.querySelector('.rd-float-title')
  const initial = geometry(plugin.document.querySelector('.rd-float-panel'))

  await dispatch(plugin, title, 'pointerdown', { pointerId: HANDLE, clientX: 100, clientY: 100, isPrimary: true })
  await dispatch(plugin, title, 'pointermove', { pointerId: HANDLE, clientX: 140, clientY: 120, isPrimary: true })
  await dispatch(plugin, title, 'pointerup', { pointerId: HANDLE, clientX: 140, clientY: 120, isPrimary: true, button: 0 })
  const committed = geometry(plugin.document.querySelector('.rd-float-panel'))

  await dispatch(plugin, title, 'pointermove', { pointerId: OTHER, clientX: 500, clientY: 500, isPrimary: false })
  assert.deepEqual(geometry(plugin.document.querySelector('.rd-float-panel')), committed, '非发起指针移动不改几何')

  await dispatch(plugin, title, 'pointerup', { pointerId: OTHER, clientX: 500, clientY: 500, isPrimary: false, button: 0 })
  assert.deepEqual(geometry(plugin.document.querySelector('.rd-float-panel')), committed, '非发起指针抬起不改几何')
  await plugin.click(plugin.document.querySelector('.rd-float-close'))
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.deepEqual(geometry(plugin.document.querySelector('.rd-float-panel')), committed, '非发起指针抬起不提交')
  assert.notDeepEqual(committed, initial, '测试前先有一次已提交几何变化')
})

// Given 面板已提交一个改小后的几何; When 收起期间窗口缩小再恢复; Then 重新打开的几何不损失面板尺寸。
test('浮窗:收起期间缩小再恢复窗口不损失面板尺寸', async (t) => {
  const { plugin, panel } = await mountPanel(t, { width: 1280, height: 800 })
  const resizeHandle = plugin.document.querySelector('.rd-float-resize')
  const initial = geometry(panel)

  await dispatch(plugin, resizeHandle, 'pointerdown', { pointerId: HANDLE, clientX: 100, clientY: 100, isPrimary: true })
  await dispatch(plugin, resizeHandle, 'pointermove', { pointerId: HANDLE, clientX: 60, clientY: 80, isPrimary: true })
  await dispatch(plugin, resizeHandle, 'pointerup', { pointerId: HANDLE, clientX: 60, clientY: 80, isPrimary: true, button: 0 })

  const committed = geometry(plugin.document.querySelector('.rd-float-panel'))
  assert.ok(committed.width < initial.width && committed.height < initial.height, '先提交改小后的尺寸')

  await plugin.click(plugin.document.querySelector('.rd-float-close'))
  await resize(plugin, 360, 300)
  await resize(plugin, 1280, 800)

  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const reopened = geometry(plugin.document.querySelector('.rd-float-panel'))
  assert.deepEqual(reopened, committed, '收起期间的视口缩小再恢复不得损失已提交尺寸')
})

test('浮窗:展开期间临时缩小的窗口恢复后，面板回到最后一次提交的位置和尺寸', async t => {
  const { plugin, panel } = await mountPanel(t, { width: 1280, height: 800 })
  const { left, top, width, height } = geometry(panel)
  const handle = plugin.document.querySelector('.rd-float-resize')
  await dispatch(plugin, handle, 'pointerdown', { clientX: left + width, clientY: top + height })
  await dispatch(plugin, handle, 'pointermove', { clientX: left + width - 32, clientY: top + height - 20 })
  await dispatch(plugin, handle, 'pointerup', { clientX: left + width - 32, clientY: top + height - 20 })
  const committed = geometry(panel)
  await resize(plugin, 240, 200)
  const narrow = geometry(plugin.document.querySelector('.rd-float-panel'))
  assert.equal(narrow.width, 240)
  assert.equal(narrow.height, 200)
  assert.equal(narrow.left, 0)
  assert.equal(narrow.top, 0)
  await resize(plugin, 1280, 800)
  assert.deepEqual(geometry(plugin.document.querySelector('.rd-float-panel')), committed)
})
