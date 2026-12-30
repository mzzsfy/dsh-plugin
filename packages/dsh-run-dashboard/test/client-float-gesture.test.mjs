// 浮窗手势的行为测试:真实 DOM + 真实 React.act 事件驱动构建产物。
// 覆盖非发起指针隔离、pointercancel / lostpointercapture / 窗口 blur 回退、
// 关闭重开保持最后提交、八向缩放、位置尺寸持久化、视口缩小时不损失已记住的几何。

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

async function mountPanel(t, { width = 1280, height = 800, initialStorage = null } = {}) {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A),
    routes,
    initialStorage,
    viewport: initialStorage === null ? null : { width, height },
  })
  t.after(() => plugin.dispose())
  await resize(plugin, width, height)
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const panel = plugin.document.querySelector('.rd-float-panel')
  assert.ok(panel !== null, '面板应已展开')
  return { plugin, panel }
}

async function mountCollapsed(t, { width = 1280, height = 800, initialStorage = null } = {}) {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A),
    routes,
    initialStorage,
    viewport: initialStorage === null ? null : { width, height },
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

function storageSnapshot(plugin) {
  const storage = plugin.dom.window.localStorage
  return Object.fromEntries(Array.from({ length: storage.length }, (_, index) => {
    const key = storage.key(index)
    return [key, storage.getItem(key)]
  }))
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
  await dragBall(plugin, ball, -1300, -300)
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

test('悬浮球:拖到右边缘附近松手后吸附右边缘', async (t) => {
  const plugin = await mountCollapsed(t, { width: 1280, height: 800 })
  const { BALL_SIZE } = plugin.exports.__testing
  const ball = plugin.document.querySelector('.rd-ball')
  await dragBall(plugin, ball, -1300, -300)
  assert.equal(Number.parseFloat(ball.style.left), -BALL_SIZE / 2)
  await dragBall(plugin, ball, 1300, 0)
  assert.equal(Number.parseFloat(ball.style.left), 1280 - BALL_SIZE / 2)
})

test('悬浮球:落点在中间时松手不吸附，自由落点持久化并在缩容时夹进视口', async (t) => {
  const plugin = await mountCollapsed(t, { width: 1280, height: 800 })
  const { BALL_SIZE, BALL_STORAGE_KEY } = plugin.exports.__testing
  const ball = plugin.document.querySelector('.rd-ball')
  const top = Number.parseFloat(ball.style.top)
  await dragBall(plugin, ball, -600, -200)
  const free = { x: 1280 - BALL_SIZE / 2 - 600, y: top - 200, side: null }
  assert.equal(Number.parseFloat(ball.style.left), free.x, '中间落点保持原地')
  assert.equal(Number.parseFloat(ball.style.top), free.y, '纵向位置保持')
  assert.equal(plugin.document.querySelector('.rd-float-panel'), null, '自由落点松手不误触展开')
  assert.deepEqual(
    JSON.parse(plugin.dom.window.localStorage.getItem(BALL_STORAGE_KEY)),
    free,
    '自由落点用空侧边写入存储',
  )

  const stored = storageSnapshot(plugin)
  await plugin.dispose()
  const reloaded = await mountCollapsed(t, { width: 1280, height: 800, initialStorage: stored })
  const reloadedBall = reloaded.document.querySelector('.rd-ball')
  assert.equal(Number.parseFloat(reloadedBall.style.left), free.x, '刷新后恢复自由横向落点')
  assert.equal(Number.parseFloat(reloadedBall.style.top), free.y, '刷新后恢复纵向位置')
  await resize(reloaded, 640, 320)
  assert.equal(Number.parseFloat(reloadedBall.style.left), 640 - BALL_SIZE, '缩容后自由落点夹进视口，不吸回边缘')
  assert.equal(Number.parseFloat(reloadedBall.style.top), 320 - BALL_SIZE, '缩容后纵向夹进视口')
  assert.deepEqual(
    JSON.parse(reloaded.dom.window.localStorage.getItem(BALL_STORAGE_KEY)),
    { x: 640 - BALL_SIZE, y: 320 - BALL_SIZE, side: null },
    '夹取后的自由落点写回存储',
  )
})

test('悬浮球:拖动松手后的派生 click 不展开，下一次点击照常展开', async (t) => {
  const plugin = await mountCollapsed(t, { width: 1280, height: 800 })
  const ball = plugin.document.querySelector('.rd-ball')
  await dragBall(plugin, ball, -1300, -300)
  await plugin.click(ball)
  assert.equal(plugin.document.querySelector('.rd-float-panel'), null, '松开后紧跟的 click 被吃掉')
  await plugin.click(ball)
  assert.ok(plugin.document.querySelector('.rd-float-panel') !== null, '下一次点击展开面板')
})

test('悬浮球:拖拽中 pointercancel 回退已提交侧边，随后缩放仍保持', async (t) => {
  const plugin = await mountCollapsed(t, { width: 1280, height: 800 })
  const { BALL_SIZE } = plugin.exports.__testing
  const ball = plugin.document.querySelector('.rd-ball')
  await dragBall(plugin, ball, -1300, 0)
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
  await dragBall(plugin, ball, -1300, 0)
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
  await dragBall(plugin, ball, -1300, 0)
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
  await dragBall(plugin, ball, -1300, 0)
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
  await dragBall(plugin, ball, -1300, 0)
  await resize(plugin, 900, 600)
  assert.equal(Number.parseFloat(ball.style.left), -BALL_SIZE / 2)
  assert.equal(Number.parseFloat(ball.style.top), 600 - BALL_SIZE)
})

test('悬浮球:拖动松手才写入位置与侧边，刷新后按存储恢复', async (t) => {
  const plugin = await mountCollapsed(t, { width: 1280, height: 800 })
  const { BALL_SIZE, BALL_STORAGE_KEY } = plugin.exports.__testing
  const storage = plugin.dom.window.localStorage
  const ball = plugin.document.querySelector('.rd-ball')
  const top = Number.parseFloat(ball.style.top)
  assert.equal(storage.getItem(BALL_STORAGE_KEY), null, '未拖动前不写存储')
  const left = Number.parseFloat(ball.style.left)
  const startX = left + 10
  const startY = top + 10
  await dispatch(plugin, ball, 'pointerdown', { pointerId: HANDLE, clientX: startX, clientY: startY })
  await dispatch(plugin, ball, 'pointermove', { pointerId: HANDLE, clientX: startX - 1300, clientY: startY - 300 })
  assert.equal(storage.getItem(BALL_STORAGE_KEY), null, '拖动中不逐帧写存储')
  await dispatch(plugin, ball, 'pointerup', { pointerId: HANDLE, clientX: startX - 1300, clientY: startY - 300, button: 0 })
  const committed = { x: -BALL_SIZE / 2, y: top - 300, side: 'left' }
  assert.deepEqual(JSON.parse(storage.getItem(BALL_STORAGE_KEY)), committed, '松手提交吸附后的坐标与侧边')

  const movedLeft = Number.parseFloat(ball.style.left)
  const movedTop = Number.parseFloat(ball.style.top)
  await dispatch(plugin, ball, 'pointerdown', { pointerId: HANDLE, clientX: movedLeft + 10, clientY: movedTop + 10 })
  await dispatch(plugin, ball, 'pointermove', { pointerId: HANDLE, clientX: movedLeft + 510, clientY: movedTop + 110 })
  await dispatch(plugin, ball, 'lostpointercapture', { pointerId: HANDLE, clientX: movedLeft + 510, clientY: movedTop + 110 })
  assert.deepEqual(JSON.parse(storage.getItem(BALL_STORAGE_KEY)), committed, '取消拖拽回到已提交位置，不写中间落点')

  const stored = storageSnapshot(plugin)
  await plugin.dispose()
  const reloaded = await mountCollapsed(t, { width: 1280, height: 800, initialStorage: stored })
  const reloadedBall = reloaded.document.querySelector('.rd-ball')
  assert.equal(Number.parseFloat(reloadedBall.style.left), committed.x, '刷新后恢复记住的左侧半隐')
  assert.equal(Number.parseFloat(reloadedBall.style.top), committed.y, '刷新后恢复记住的纵向位置')
  assert.equal(reloaded.document.querySelector('.rd-float-panel'), null, '刷新后不恢复面板展开')
})

test('悬浮球:恢复后视口缩放仍贴记住的侧边，夹取后的落点写回存储', async (t) => {
  const plugin = await mountCollapsed(t, {
    width: 1280,
    height: 800,
    initialStorage: { 'dsh-run-dashboard:ball-position': JSON.stringify({ x: 100, y: 300, side: 'left' }) },
  })
  const { BALL_SIZE, BALL_STORAGE_KEY } = plugin.exports.__testing
  const ball = plugin.document.querySelector('.rd-ball')
  assert.equal(Number.parseFloat(ball.style.left), -BALL_SIZE / 2, '恢复时按当前视口吸回记住的一侧')
  assert.equal(Number.parseFloat(ball.style.top), 300)
  assert.deepEqual(
    JSON.parse(plugin.dom.window.localStorage.getItem(BALL_STORAGE_KEY)),
    { x: -BALL_SIZE / 2, y: 300, side: 'left' },
    '恢复后写回按当前视口规范化的落点',
  )
  await resize(plugin, 900, 200)
  const clamped = { x: -BALL_SIZE / 2, y: 200 - BALL_SIZE, side: 'left' }
  assert.equal(Number.parseFloat(ball.style.top), clamped.y, '视口缩小时纵向夹进视口')
  assert.deepEqual(JSON.parse(plugin.dom.window.localStorage.getItem(BALL_STORAGE_KEY)), clamped, '夹取后的落点写回存储')
  const stored = storageSnapshot(plugin)
  await plugin.dispose()
  const reloaded = await mountCollapsed(t, { width: 900, height: 200, initialStorage: stored })
  const reloadedBall = reloaded.document.querySelector('.rd-ball')
  assert.equal(Number.parseFloat(reloadedBall.style.left), clamped.x)
  assert.equal(Number.parseFloat(reloadedBall.style.top), clamped.y)
  await resize(reloaded, 900, 800)
  assert.equal(Number.parseFloat(reloadedBall.style.top), clamped.y, '放大视口仍保持已记住的落点')
})

test('悬浮球:坏存储回默认右侧半隐，拖动后覆盖为合法落点', async (t) => {
  const plugin = await mountCollapsed(t, {
    width: 1280,
    height: 800,
    initialStorage: { 'dsh-run-dashboard:ball-position': '{bad json' },
  })
  const { BALL_SIZE, BALL_STORAGE_KEY, VIEWPORT_MARGIN } = plugin.exports.__testing
  const ball = plugin.document.querySelector('.rd-ball')
  assert.equal(Number.parseFloat(ball.style.left), 1280 - BALL_SIZE / 2)
  assert.equal(Number.parseFloat(ball.style.top), 800 - BALL_SIZE - VIEWPORT_MARGIN)
  await dragBall(plugin, ball, -1300, -300)
  assert.equal(Number.parseFloat(ball.style.left), -BALL_SIZE / 2)
  assert.deepEqual(
    JSON.parse(plugin.dom.window.localStorage.getItem(BALL_STORAGE_KEY)),
    { x: -BALL_SIZE / 2, y: 800 - BALL_SIZE - VIEWPORT_MARGIN - 300, side: 'left' },
    '拖动后坏值被合法落点覆盖',
  )
})

test('悬浮球:写入存储抛错不中断拖动与吸附', async (t) => {
  const plugin = await mountCollapsed(t, { width: 1280, height: 800 })
  const { BALL_SIZE } = plugin.exports.__testing
  const ball = plugin.document.querySelector('.rd-ball')
  const storage = plugin.dom.window.localStorage
  const proto = Object.getPrototypeOf(storage)
  const originalSetItem = proto.setItem
  proto.setItem = () => { throw new Error('quota') }
  try {
    await dragBall(plugin, ball, -1300, -300)
    assert.equal(Number.parseFloat(ball.style.left), -BALL_SIZE / 2, '存储失败仍贴左边缘')
    assert.equal(plugin.document.querySelector('.rd-float-panel'), null, '存储失败不误触展开')
  } finally {
    proto.setItem = originalSetItem
  }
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
  const resizeHandle = plugin.document.querySelector('.rd-float-resize[data-resize="se"]')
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
  const handle = plugin.document.querySelector('.rd-float-resize[data-resize="se"]')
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

test('浮窗:四边与四角都能拖动缩放', async (t) => {
  const { plugin, panel } = await mountPanel(t)
  const cases = {
    e: [-10, 0, { left: 0, top: 0, width: -10, height: 0 }],
    w: [10, 0, { left: 10, top: 0, width: -10, height: 0 }],
    s: [0, -10, { left: 0, top: 0, width: 0, height: -10 }],
    n: [0, 10, { left: 0, top: 10, width: 0, height: -10 }],
    se: [-10, -10, { left: 0, top: 0, width: -10, height: -10 }],
    sw: [10, -10, { left: 10, top: 0, width: -10, height: -10 }],
    ne: [-10, 10, { left: 0, top: 10, width: -10, height: -10 }],
    nw: [10, 10, { left: 10, top: 10, width: -10, height: -10 }],
  }
  for (const [direction, [dx, dy, delta]] of Object.entries(cases)) {
    const handle = plugin.document.querySelector(`.rd-float-resize[data-resize="${direction}"]`)
    assert.ok(handle !== null, `${direction} 把手应存在`)
    const before = geometry(panel)
    await dispatch(plugin, handle, 'pointerdown', { clientX: 100, clientY: 100 })
    await dispatch(plugin, handle, 'pointermove', { clientX: 100 + dx, clientY: 100 + dy })
    await dispatch(plugin, handle, 'pointerup', { clientX: 100 + dx, clientY: 100 + dy })
    assert.deepEqual(geometry(panel), {
      left: before.left + delta.left,
      top: before.top + delta.top,
      width: before.width + delta.width,
      height: before.height + delta.height,
    }, `${direction} 方向缩放`)
  }
})

test('浮窗:四角把手不显示角标', async (t) => {
  const { plugin, panel } = await mountPanel(t)
  const css = plugin.document.getElementById('rd-style')?.textContent ?? ''
  assert.ok(css.length > 0, '样式已注入')
  assert.equal(/\.rd-float-resize--corner\s*\{[^}]*\bbackground\b/.test(css), false, '四角把手没有斜角底纹')
  assert.equal(/\.rd-float-resize--corner:hover\s*\{/.test(css), false, '四角把手没有悬停角标')
  for (const direction of ['nw', 'ne', 'sw', 'se']) {
    const handle = panel.querySelector(`.rd-float-resize[data-resize="${direction}"]`)
    assert.ok(handle.classList.contains('rd-float-resize--corner'), `${direction} 保留角部命中区`)
  }
})

test('浮窗:位置与尺寸写入存储，重新启用和刷新后恢复', async (t) => {
  const { plugin, panel } = await mountPanel(t)
  const { PANEL_RECT_STORAGE_KEY } = plugin.exports.__testing
  const storage = plugin.dom.window.localStorage
  assert.equal(storage.getItem(PANEL_RECT_STORAGE_KEY), null, '未移动或缩放前不写存储')

  const title = plugin.document.querySelector('.rd-float-title')
  await dispatch(plugin, title, 'pointerdown', { clientX: 100, clientY: 100 })
  await dispatch(plugin, title, 'pointermove', { clientX: 80, clientY: 110 })
  assert.equal(storage.getItem(PANEL_RECT_STORAGE_KEY), null, '拖动中不逐帧写存储')
  await dispatch(plugin, title, 'pointerup', { clientX: 80, clientY: 110 })
  const moved = geometry(panel)
  assert.deepEqual(JSON.parse(storage.getItem(PANEL_RECT_STORAGE_KEY)), moved, '移动松手记录位置')

  const handle = plugin.document.querySelector('.rd-float-resize[data-resize="nw"]')
  await dispatch(plugin, handle, 'pointerdown', { clientX: 100, clientY: 100 })
  await dispatch(plugin, handle, 'pointermove', { clientX: 130, clientY: 120 })
  assert.deepEqual(JSON.parse(storage.getItem(PANEL_RECT_STORAGE_KEY)), moved, '缩放拖动中不写存储')
  await dispatch(plugin, handle, 'pointercancel', { clientX: 130, clientY: 120 })
  assert.deepEqual(geometry(panel), moved, '缩放取消回退到最后提交的几何')
  assert.deepEqual(JSON.parse(storage.getItem(PANEL_RECT_STORAGE_KEY)), moved, '缩放取消不覆盖记住的几何')

  await dispatch(plugin, handle, 'pointerdown', { clientX: 100, clientY: 100 })
  await dispatch(plugin, handle, 'pointermove', { clientX: 70, clientY: 80 })
  await dispatch(plugin, handle, 'pointerup', { clientX: 70, clientY: 80 })
  const committed = geometry(panel)
  assert.ok(committed.width > moved.width && committed.height > moved.height, 'nw 拖动放大面板')
  assert.deepEqual(JSON.parse(storage.getItem(PANEL_RECT_STORAGE_KEY)), committed, '缩放松手记录位置与尺寸')

  await plugin.React.act(async () => {
    plugin.teardown()
    plugin.exports.apply(plugin.ctx)
  })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.deepEqual(geometry(plugin.document.querySelector('.rd-float-panel')), committed, '重新启用后恢复')

  const stored = storageSnapshot(plugin)
  await plugin.dispose()
  const reloaded = await mountPanel(t, { width: 1280, height: 800, initialStorage: stored })
  assert.deepEqual(geometry(reloaded.panel), committed, '刷新打开后恢复记住的位置与尺寸')
})

test('浮窗:面板几何存储损坏时回默认位置与尺寸', async (t) => {
  const { panel } = await mountPanel(t, {
    initialStorage: { 'dsh-run-dashboard:panel-rect': '{bad json' },
  })
  const rect = geometry(panel)
  assert.equal(rect.width, 760, '宽度回默认')
  assert.equal(rect.height, 520, '高度回默认')
  assert.ok(Number.isFinite(rect.left) && Number.isFinite(rect.top), '位置回默认')
})

test('浮窗:小视口打开只收进显示，窗口放大后回到记住的几何', async (t) => {
  const stored = { left: 520, top: 280, width: 760, height: 520 }
  const { plugin, panel } = await mountPanel(t, {
    width: 500,
    height: 400,
    initialStorage: { 'dsh-run-dashboard:panel-rect': JSON.stringify(stored) },
  })
  assert.deepEqual(geometry(panel), { left: 0, top: 0, width: 500, height: 400 }, '小视口按当前视口收进显示')
  const title = plugin.document.querySelector('.rd-float-title')
  await dispatch(plugin, title, 'pointerdown', { clientX: 100, clientY: 100 })
  await dispatch(plugin, title, 'pointerup', { clientX: 100, clientY: 100 })
  assert.deepEqual(
    JSON.parse(plugin.dom.window.localStorage.getItem('dsh-run-dashboard:panel-rect')),
    stored,
    '无位移的按压不覆盖记住的几何',
  )
  await dispatch(plugin, title, 'pointerdown', { clientX: 100, clientY: 100 })
  await dispatch(plugin, title, 'pointercancel', { clientX: 100, clientY: 100 })
  assert.deepEqual(geometry(panel), { left: 0, top: 0, width: 500, height: 400 }, 'pointercancel 后仍按视口收进显示')
  assert.deepEqual(
    JSON.parse(plugin.dom.window.localStorage.getItem('dsh-run-dashboard:panel-rect')),
    stored,
    'pointercancel 不写存储',
  )
  await dispatch(plugin, title, 'pointerdown', { clientX: 100, clientY: 100 })
  await React.act(async () => {
    plugin.dom.window.dispatchEvent(new plugin.dom.window.Event('blur'))
  })
  await plugin.refresh()
  assert.deepEqual(geometry(panel), { left: 0, top: 0, width: 500, height: 400 }, 'blur 后仍按视口收进显示')
  assert.deepEqual(
    JSON.parse(plugin.dom.window.localStorage.getItem('dsh-run-dashboard:panel-rect')),
    stored,
    'blur 不写存储',
  )
  await resize(plugin, 1280, 800)
  assert.deepEqual(geometry(plugin.document.querySelector('.rd-float-panel')), stored, '窗口放大后显示记住的几何')
})

test('浮窗:小视口下纵向移动保留记住的宽度与横向位置', async (t) => {
  const stored = { left: 520, top: 280, width: 760, height: 520 }
  const { plugin, panel } = await mountPanel(t, {
    width: 500,
    height: 800,
    initialStorage: { 'dsh-run-dashboard:panel-rect': JSON.stringify(stored) },
  })
  assert.deepEqual(geometry(panel), { left: 0, top: 280, width: 500, height: 520 }, '小视口只收进显示')
  const title = plugin.document.querySelector('.rd-float-title')
  await dispatch(plugin, title, 'pointerdown', { clientX: 100, clientY: 100 })
  await dispatch(plugin, title, 'pointermove', { clientX: 100, clientY: 80 })
  assert.deepEqual(geometry(panel), { left: 0, top: 260, width: 500, height: 520 }, '拖动只改变纵向显示')
  await dispatch(plugin, title, 'pointerup', { clientX: 100, clientY: 80 })
  assert.deepEqual(
    JSON.parse(plugin.dom.window.localStorage.getItem('dsh-run-dashboard:panel-rect')),
    { left: 520, top: 260, width: 760, height: 520 },
    '未触碰的宽度与横向位置保持记住值',
  )
  await dispatch(plugin, title, 'pointerdown', { clientX: 100, clientY: 100 })
  await dispatch(plugin, title, 'pointercancel', { clientX: 100, clientY: 100 })
  assert.deepEqual(
    geometry(panel),
    { left: 0, top: 260, width: 500, height: 520 },
    '提交后取消仍按视口收进显示',
  )
  assert.deepEqual(
    JSON.parse(plugin.dom.window.localStorage.getItem('dsh-run-dashboard:panel-rect')),
    { left: 520, top: 260, width: 760, height: 520 },
    '取消不覆盖已提交的记忆',
  )
  await resize(plugin, 1280, 800)
  assert.deepEqual(
    geometry(plugin.document.querySelector('.rd-float-panel')),
    { left: 520, top: 260, width: 760, height: 520 },
    '窗口恢复后回到记住的完整几何',
  )
})

test('浮窗:小视口下单轴缩放保留另一轴记住的几何', async (t) => {
  const stored = { left: 520, top: 280, width: 760, height: 520 }
  const { plugin, panel } = await mountPanel(t, {
    width: 500,
    height: 800,
    initialStorage: { 'dsh-run-dashboard:panel-rect': JSON.stringify(stored) },
  })
  const handle = plugin.document.querySelector('.rd-float-resize[data-resize="n"]')
  await dispatch(plugin, handle, 'pointerdown', { clientX: 100, clientY: 100 })
  await dispatch(plugin, handle, 'pointermove', { clientX: 100, clientY: 120 })
  await dispatch(plugin, handle, 'pointerup', { clientX: 100, clientY: 120 })
  const committed = { left: 520, top: 300, width: 760, height: 500 }
  assert.deepEqual(
    JSON.parse(plugin.dom.window.localStorage.getItem('dsh-run-dashboard:panel-rect')),
    committed,
    '纵向缩放只更新纵向位置与高度',
  )
  await resize(plugin, 1280, 800)
  assert.deepEqual(geometry(plugin.document.querySelector('.rd-float-panel')), committed, '窗口恢复后保持完整几何')
})
