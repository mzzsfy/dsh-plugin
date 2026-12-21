// ACC-SETTINGS-06:调小后已加载的行不从界面消失;调大后已有的缺口提示不自动消失。
//
// 真实 React 面板 + 真实设置区(生产产物 lib/client.js + 真实 react-dom + jsdom):
// 设置页保存容量,面板日志区经真实滚动向上翻页到缺口,再调大容量,已加载行与缺口提示都在。
// 数据面按当前 settings 模拟后端 log 的分档:窗口起点之后的才可读,起点之前向上翻页 lossy。
// 断言只看渲染出来的 DOM 节点与文字,不碰内部实现。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'

import {
  SESSION_A,
  WS_A,
  WS_B,
  config,
  loadPlugin,
  scanOf,
  sessionsState,
  workspacesState,
} from './helpers/panel-harness.mjs'

const MIB = 1024 * 1024
const RUN_ID = 'run-live'
const RUN_SEQ = 3
// 行文本每条 40 字符(含换行),窗口起点后移一行,行号 1 起
const LINE_BODY = 'x'.repeat(39)
const TOTAL_BYTES = 400 * 40
const WINDOW_LINE = 300
const WINDOW_BYTE = (WINDOW_LINE - 1) * 40
const GAP_TEXT = '上面的内容已不在保留窗口里'

// 一行日志:文本含或不含换行,由末尾 \n 决定 ended 与字节偏移
const rowOf = (line, withNewline = true) => {
  const text = `${String(line).padStart(4, '0')}-${LINE_BODY}${withNewline ? '\n' : ''}`
  return { line, text, byteStart: (line - 1) * 40 }
}

// 数据面:设置读写 + 按当前容量算保留窗口的日志读取
function routesOf(state) {
  return ({ path, search, method, body }) => {
    if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
    if (path === '/runs') {
      return { ok: true, runs: [{ runId: RUN_ID, configId: 'c1', state: 'running', runSeq: RUN_SEQ, workspace: '/work/a' }] }
    }
    if (path === '/settings' && method === 'POST') {
      const payload = JSON.parse(String(body ?? '{}'))
      state.saves.push(payload)
      state.settings = { ...state.settings, logMemoryLimitMiB: payload.logMemoryLimitMiB }
      return { ok: true, settings: { ...state.settings } }
    }
    if (path === '/settings') return { ok: true, settings: { ...state.settings } }
    if (path === `/runs/${RUN_ID}/log`) {
      const query = new URLSearchParams(search)
      const limit = Number(query.get('limitLines'))
      const capacity = state.settings.logMemoryLimitMiB * MIB
      const beforeLine = query.get('beforeLine')
      if (beforeLine !== null) {
        // 向上翻页只读 [max(窗口起点, 1), beforeLine) 这一页,起点之前不可读
        const startLine = Math.max(query.get('runSeq') === String(RUN_SEQ) ? WINDOW_LINE : 1, 1)
        const from = Math.max(startLine, Number(beforeLine) - limit)
        const lines = []
        for (let line = from; line < Number(beforeLine); line += 1) lines.push(rowOf(line))
        const atWindowHead = from <= startLine
        // 与后端正向读页相同的形状:落到窗口起点时 lossy 且 atEnd 为真
        return { ok: true, runSeq: RUN_SEQ, lines, firstLine: lines[0]?.line ?? Number(beforeLine), lineCount: 400, nextLine: null, atEnd: atWindowHead, lossy: atWindowHead && startLine > 1, windowStart: { byte: capacity >= TOTAL_BYTES ? 0 : WINDOW_BYTE, line: capacity >= TOTAL_BYTES ? 1 : WINDOW_LINE } }
      }
      // 打开只拿末尾 100 行
      const lines = []
      for (let line = Math.max(1, 401 - limit); line < 401; line += 1) lines.push(rowOf(line))
      return { ok: true, runSeq: RUN_SEQ, lines, firstLine: lines[0].line, lineCount: 400, nextLine: lines.at(-1).line, atEnd: true, lossy: false, windowStart: null }
    }
    return { ok: true }
  }
}

const mountedRows = (document) => [...document.querySelectorAll('.rd-log .rd-log-line')].map((row) => (row.querySelector('.rd-log-text')?.textContent ?? ''))
const gapBars = (document) => [...document.querySelectorAll('.rd-log .rd-log-gap')].map((bar) => bar.textContent)

async function openPanel(t) {
  // 先登记子根的卸载，再由面板夹具登记关闭窗口。
  let unmountSettings
  t.after(() => unmountSettings?.())
  const state = {
    settings: { logMemoryLimitMiB: 16, min: 1, max: 256, default: 16 },
    saves: [],
  }
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: routesOf(state),
  })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))
  // jsdom 里容器没有高度,滚动事件不能区分「用户滚动」与程序化贴底:
  // 给日志区一个真实高度,首帧贴底时 scrollTop 才落在非零位置
  const box = plugin.document.querySelector('.rd-log')
  assert.ok(box !== null, '日志区在')
  Object.defineProperty(box, 'clientHeight', { value: 300, configurable: true })
  Object.defineProperty(box, 'scrollHeight', { value: 4000, configurable: true })
  const adapters = await import('./helpers/real-dom.mjs')
  const React = adapters.loadReact()
  const ReactDOM = adapters.loadReactDom()
  const entry = plugin.slots.entries.find((item) => item.spec.name === 'settings.section')
  assert.ok(entry !== undefined, '必须注册 settings.section')
  const container = plugin.document.createElement('div')
  container.setAttribute('data-test-settings', '')
  plugin.document.body.appendChild(container)
  const root = ReactDOM.createRoot(container)
  unmountSettings = () => React.act(async () => root.unmount())
  await React.act(async () => {
    root.render(entry.render())
    for (let index = 0; index < 10; index += 1) await new Promise((done) => setTimeout(done, 0))
  })
  await plugin.refresh()
  return { plugin, state, settingsRoot: container, React }
}

async function saveCapacity({ plugin, settingsRoot, React }, value) {
  const input = settingsRoot.querySelector('[data-settings="log-memory-input"]')
  assert.ok(input !== null, '容量输入框在')
  await React.act(async () => {
    const setter = Object.getOwnPropertyDescriptor(plugin.dom.window.HTMLInputElement.prototype, 'value')?.set
    setter?.call(input, String(value))
    input.dispatchEvent(new plugin.dom.window.Event('input', { bubbles: true }))
  })
  await plugin.refresh()
  await React.act(async () => settingsRoot.querySelector('[data-settings="log-memory-save"]').click())
  await plugin.refresh()
}

test('ACC-SETTINGS-06:调小后已加载的行不从界面消失', async (t) => {
  const view = await openPanel(t)
  const { plugin, state } = view
  // 打开日志时是 16 MiB 默认容量:末尾 100 行内容已在界面上
  assert.equal(state.settings.logMemoryLimitMiB, 16)
  const opened = mountedRows(plugin.document)
  assert.equal(opened.length, 100, '打开日志渲染出末尾 100 行')
  assert.equal(opened[0], '0301-' + LINE_BODY)
  assert.equal(opened.at(-1), '0400-' + LINE_BODY, '末行是绝对行号 400')
  // 调小到 1 MiB:设置保存成功
  await saveCapacity(view, 1)
  assert.equal(state.settings.logMemoryLimitMiB, 1, 'POST /settings 已按 1 MiB 落定')
  // 已加载的行原样留在界面上,一个不少
  assert.deepEqual(mountedRows(plugin.document), opened, '调小容量后已加载的行不从界面消失')
})

test('ACC-SETTINGS-06:调大后已有的缺口提示不自动消失', async (t) => {
  const view = await openPanel(t)
  const { plugin, state } = view
  // 打开日志时是 16 MiB 默认容量:窗口起点行 300
  assert.equal(state.settings.logMemoryLimitMiB, 16)
  assert.deepEqual(gapBars(plugin.document), [], '未翻页前没有缺口提示')
  // 调小到 1 MiB:窗口起点行 300 不变,重新打开的读取仍按新容量算
  await saveCapacity(view, 1)
  assert.equal(state.settings.logMemoryLimitMiB, 1, 'POST /settings 已按 1 MiB 落定')
  // 滚到顶部向上翻页后,视口停在顶部;后续调大容量不改变已加载区间
  await plugin.scrollLog(0)
  assert.deepEqual(gapBars(plugin.document), [GAP_TEXT], '向上翻页碰到窗口起点后画出缺口提示')
  const rowsWithGap = mountedRows(plugin.document)
  assert.deepEqual(rowsWithGap, Array.from({ length: 101 }, (_, i) => `0${300 + i}-${LINE_BODY}`), '窗口起点只补入第 300 行，原有行连续且不重复')
  assert.equal(gapBars(plugin.document)[0], GAP_TEXT)
  // 调大容量到 64 MiB:设置页保存成功
  await saveCapacity(view, 64)
  assert.equal(state.settings.logMemoryLimitMiB, 64, 'POST /settings 已按 64 MiB 落定')
  // 缺口提示仍在,行也仍在:调大不触发重新打开,缺口不自动消失
  assert.deepEqual(gapBars(plugin.document), [GAP_TEXT], '调大容量后已有的缺口提示不自动消失')
  assert.deepEqual(mountedRows(plugin.document), rowsWithGap, '调大容量后已加载的行仍在')
})
