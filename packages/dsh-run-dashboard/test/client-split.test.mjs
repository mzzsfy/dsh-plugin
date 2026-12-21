// 分隔条:两区各有最小高度,一区到底后分隔条停住(r24 L34,ACC-ENTRY-04/05)。
// 纯函数 splitDragOf 在 jsdom 里直接喂高度;DOM 用例把 .rd-panel 的高度打桩。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { readFile } from 'node:fs/promises'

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

const CLIENT_PATH = new URL('../lib/client.js', import.meta.url)

async function loadClient() {
  const source = await readFile(CLIENT_PATH, 'utf8')
  let entry = null
  const windowStub = globalThis.window ?? {}
  windowStub.__ModuleLoader__ = { load: (value) => (entry = value) }
  const documentStub = {
    head: { appendChild () {}, removeChild () {} },
    getElementById () { return null },
    createElement () { return { textContent: '', id: '', setAttribute () {}, remove () {} } },
    documentElement: { setAttribute () {}, removeAttribute () {} },
  }
  const fn = new Function('window', 'document', 'require', 'exports', 'module', source)
  const module = { exports: {} }
  fn(windowStub, documentStub, () => ({}), module.exports, module)
  return { tests: entry.factory(() => ({})).__testing, storage: new Map() }
}

test('分隔条:往下拖先压缩日志区到最小高度,再压缩列表区,到下限停住(纯函数)', async () => {
  const { tests } = await loadClient()
  const panelHeight = tests.BODY_MIN_HEIGHT * 2
  const usable = panelHeight - tests.SPLITTER_HEIGHT
  // 从默认 50% 往下拖:列表区变大,日志区变小
  const down = tests.splitDragOf(50, 60, panelHeight)
  assert.ok(down > 50, '往下拖列表区变大')
  // 一直往下拖:列表区到上限 = usable - LOG_MIN_HEIGHT,日志区恰为 LOG_MIN_HEIGHT
  const bottom = tests.splitDragOf(50, 100000, panelHeight)
  assert.equal(Math.round(bottom / 100 * usable), usable - tests.LOG_MIN_HEIGHT, '日志区缩到最小高度就停住')
  // 一直往上拖:列表区到 LIST_MIN_HEIGHT 停住
  const top = tests.splitDragOf(50, -100000, panelHeight)
  assert.equal(Math.round(top / 100 * usable), tests.LIST_MIN_HEIGHT, '列表区缩到最小高度就停住')
  // 最小面板尺寸:两区同时到下限,分隔条拖不动
  const minPanel = tests.BODY_MIN_HEIGHT
  assert.ok(tests.PANEL_MIN_HEIGHT > minPanel, '浮窗外框另计顶栏与边框')
  assert.equal(tests.splitDragOf(50, 100000, minPanel), 50, '最小面板往下拖不动')
  assert.equal(tests.splitDragOf(50, -100000, minPanel), 50, '最小面板往上拖不动')
  // 未测量到高度(jsdom):退回百分比钳制
  assert.equal(tests.splitDragOf(50, 1000, 0), 80, '无高度时退回百分比上限')
  assert.equal(tests.splitDragOf(50, -1000, 0), 20, '无高度时退回百分比下限')
})

test('分隔条 DOM:面板高度实测时拖到下限停住,aria-valuenow 反映', async (t) => {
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
  plugin.dom.window.innerWidth = 400
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const splitter = plugin.document.querySelector('.rd-splitter')
  assert.ok(splitter !== null, '分隔条在')
  const panel = splitter.parentElement
  panel.getBoundingClientRect = () => ({ top: 0, left: 0, right: 400, bottom: 480, width: 400, height: 480 })
  const usable = 480 - plugin.exports.__testing.SPLITTER_HEIGHT
  // 往下拖超过日志区下限:停在日志区最小高度
  const before = Number(plugin.document.querySelector('.rd-splitter').getAttribute('aria-valuenow'))
  await plugin.dragSplitter(splitter, +100000)
  const bottomPct = Number(plugin.document.querySelector('.rd-splitter').getAttribute('aria-valuenow'))
  assert.ok(bottomPct !== before)
  assert.equal(bottomPct, Math.round(((usable - plugin.exports.__testing.LOG_MIN_HEIGHT) / usable) * 100), '日志区到最小高度后停住')
  assert.ok(bottomPct < 80, '不再固定停在 80% 的比例钳制')
  // 往上拖超过列表区下限
  const splitter2 = plugin.document.querySelector('.rd-splitter')
  await plugin.dragSplitter(splitter2, -100000)
  const topPct = Number(plugin.document.querySelector('.rd-splitter').getAttribute('aria-valuenow'))
  assert.equal(topPct, Math.round((plugin.exports.__testing.LIST_MIN_HEIGHT / usable) * 100), '列表区到最小高度后停住')
  splitter2.focus()
  await plugin.keyDown(splitter2, 'Enter')
  assert.equal(Number(splitter2.getAttribute('aria-valuenow')), topPct, '不绑定回车重置')
  await plugin.keyDown(splitter2, 'End')
  assert.equal(Number(splitter2.getAttribute('aria-valuenow')), bottomPct)
  await plugin.keyDown(splitter2, 'ArrowUp')
  assert.ok(Number(splitter2.getAttribute('aria-valuenow')) < bottomPct)
  assert.equal(plugin.document.activeElement, splitter2)
  // 面板缩到最小尺寸:两区同时到下限,拖不动
  const panel2 = plugin.document.querySelector('.rd-splitter').parentElement
  panel2.getBoundingClientRect = () => ({ top: 0, left: 0, right: 400, bottom: plugin.exports.__testing.BODY_MIN_HEIGHT, width: 400, height: plugin.exports.__testing.BODY_MIN_HEIGHT })
  await plugin.dragSplitter(plugin.document.querySelector('.rd-splitter'), 200)
  assert.equal(Math.round(plugin.pageSession.split), 50, '最小面板尺寸时两区都到下限,拖不动(停在 50%)')
})

test('分隔条 DOM:同一个指针捕获并结束释放', async (t) => {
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
  await plugin.refresh()
  plugin.dom.window.innerWidth = 400
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const splitter = plugin.document.querySelector('.rd-splitter')
  const panel = splitter.parentElement
  panel.getBoundingClientRect = () => ({ top: 0, left: 0, right: 400, bottom: 480, width: 400, height: 480 })
  const propName = Object.keys(splitter).find(key => key.startsWith('__reactProps$'))
  const onDownEvent = { currentTarget: splitter, pointerId: 7, clientY: 100, isPrimary: true, button: 0 }
  let calls = 0
  splitter.setPointerCapture = (id) => { calls += 1; assert.equal(id, 7) }
  splitter.releasePointerCapture = (id) => { calls += 1; assert.equal(id, 7) }
  splitter[propName].onPointerDown(onDownEvent)
  assert.equal(calls, 1, `真实指针事件后捕获次数 ${calls}`)
  const before = plugin.pageSession.split
  const pointerId = 7
  assert.equal(typeof before, 'number')
  const seenMove = event => seenMove.calls.push(event)
  seenMove.calls = []
  plugin.dom.window.addEventListener('pointermove', seenMove)
  plugin.dom.window.addEventListener('pointerup', seenMove)
  const onMoveEvent = new plugin.dom.window.Event('pointermove')
  Object.defineProperty(onMoveEvent, 'pointerId', { value: 7 })
  Object.defineProperty(onMoveEvent, 'clientY', { value: 120 })
  plugin.dom.window.dispatchEvent(onMoveEvent)
  assert.equal(seenMove.calls.length, 1)
  assert.equal(plugin.pageSession.split > before, true, `before=${before}, after=${plugin.pageSession.split}, calls=${calls}`)
  const up = new plugin.dom.window.Event('pointerup')
  Object.defineProperty(up, 'pointerId', { value: 7 })
  plugin.dom.window.dispatchEvent(up)
  plugin.dom.window.removeEventListener('pointermove', seenMove)
  plugin.dom.window.removeEventListener('pointerup', seenMove)
  assert.equal(seenMove.calls.length, 2)
  assert.equal(calls, 2, `捕获与结束释放事件数量，值=${calls}`)
})
