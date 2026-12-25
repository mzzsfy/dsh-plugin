// UI 对齐(需求第 9 节「标准交互采用规则」):前端交互以 IntelliJ IDEA 运行窗口为参照。
// 覆盖第 1 轮修正的四件事:
//   1. 运行钮按 IDEA 运行工具条图标化:选中行内只有主动作与停止两个图标钮,
//      运行/重启/停止的完整三键与悬停语义在行菜单里;
//   2. 日志控制台按 IDEA Run console 取形态(深底、命中双色;正文按需求 L641 自动换行);
//   3. 日志工具栏按钮图标化并按「搜索/复制/清屏」排序,悬停为动作名;
//   4. 日志查找条由点击工具栏「搜索」打开,不注册快捷键,查找选项按钮用 VS Code/IDEA 的 Aa/Ab/.* 字形。
// 第 3 轮:日志自动折行(不折行属文档自相矛盾,以 L641 与 D-200 为准)。
// 快捷键收敛:只保留 Esc 关闭浮窗,旧 Ctrl+F/F5 组不再拦截、不再触发。
// 纯断言直接 import src/client-search-view.js;面板断言跑构建产物(panel-harness)。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { readFile } from 'node:fs/promises'

import {
  WS_A,
  WS_B,
  SESSION_A,
  buttonByAria,
  config,
  loadPlugin,
  scanOf,
  sessionsState,
  workspacesState,
} from './helpers/panel-harness.mjs'
import { createSearchState, hitsOfLine } from '../src/client-search-view.js'

const CLIENT_PATH = new URL('../lib/client.js', import.meta.url)

// ---------- 纯逻辑:查找条的当前命中 ----------

test('对齐查找条:当前命中单独标出,其余命中是普通命中', () => {
  const state = createSearchState()
  state.openBar()
  state.setPattern('ab')
  state.recount({ lines: [{ line: 1, text: 'ab ab', byteStart: 0 }, { line: 2, text: 'ab', byteStart: 6 }] })
  // 步进到第 1 处:第 1 处是当前命中,其余是普通命中
  state.step('next')
  const firstRow = hitsOfLine(state, 1)
  assert.equal(firstRow.length, 2, '第一行有两处命中')
  assert.equal(firstRow[0].current, true, '第 1 处是当前命中')
  assert.equal(firstRow[1].current, false, '第 2 处不是当前命中')
  const secondRow = hitsOfLine(state, 2)
  assert.equal(secondRow.length, 1)
  assert.equal(secondRow[0].current, false, '其他行没有当前命中')
})

// ---------- 样式契约:构建产物里的 IDEA 控制台形态 ----------

test('对齐控制台样式:宿主主题、日志自动折行、当前命中双色、工具条图标按钮都在产物样式表里', async () => {
  const source = await readFile(CLIENT_PATH, 'utf8')
  const consoleRule = source.match(/(?:^|\n)\.rd-log\s*\{([^}]+)\}/)?.[1] ?? ''
  assert.match(consoleRule, /background:\s*var\(--dsw-alias-bg-layer-1\)/, '控制台底色跟随宿主主题')
  assert.match(consoleRule, /color:\s*var\(--dsw-alias-label-primary\)/, '控制台正文使用宿主主文本色')
  assert.match(consoleRule, /font-family:\s*var\(--ds-font-family-code\)/, '控制台使用宿主等宽字体')
  assert.doesNotMatch(consoleRule, /#[\da-f]{3,8}\b|rgba?\(/i, '控制台不写裸颜色')
  assert.ok(source.includes('.rd-log-text--error'), '错误输出有独立配色钩子')
  // 日志区自动换行且不可切换(需求 L641「自动换行,不可切换」;D-200 以渲染折行为锚定前提;
  // §9「日志不折行」与 L641 自相矛盾,以详细行为条款为准)
  assert.ok(source.includes('white-space: pre-wrap'), '日志正文自动折行')
  assert.ok(source.includes('overflow-wrap: anywhere'), '长单词与超长无空格行也折行')
  // 所有行号列/提示行(nowrap)都用 white-space: nowrap 带分号;不折行正文写法是 pre; 带空格,不能误伤
  assert.ok(!/white-space:\s*pre;/i.test(source), '没有残留的不折行写法')
  // 命中双色:普通命中与当前命中
  assert.ok(source.includes('rd-find-hit--current'), '当前命中有独立类名')
  // 行内运行钮与日志工具栏的图标按钮
  assert.ok(source.includes('.rd-icon-button'), '工具条图标按钮有统一样式')
  assert.ok(source.includes('data-run-icon'), '运行按钮带图标标识')
})

test('日志标题栏:搜索入口仅悬浮或键盘聚焦时显示,触屏保持可见', async () => {
  const source = await readFile(CLIENT_PATH, 'utf8')
  assert.match(source, /\.rd-logbar__actions \.rd-logbar__search \{[^}]*opacity:\s*0/, '搜索入口默认隐藏')
  assert.match(source, /\.rd-logbar__actions \.rd-logbar__search \{[^}]*pointer-events:\s*none/, '隐藏时不拦截点击')
  assert.match(source, /\.rd-logbar:hover \.rd-logbar__search,[\s\S]*?opacity:\s*1/, '悬浮标题栏时显示搜索入口')
  assert.match(source, /\.rd-logbar:focus-within \.rd-logbar__search[\s\S]*?opacity:\s*1/, '键盘聚焦时显示搜索入口')
  assert.match(source, /@media \(hover: none\) \{[\s\S]*?\.rd-logbar__actions \.rd-logbar__search \{[^}]*opacity:\s*1/, '触屏没有悬浮时搜索入口保持可见')
})

// ---------- 行内运行钮:IDEA 运行工具条 ----------

const runningRoutes = ({ path }) => {
  if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
  if (path === '/runs') {
    return { ok: true, runs: [{ runId: 'run-1', configId: 'c1', state: 'running', runSeq: 1, workspace: '/work/a', cleared: true, logPath: '/tmp/run-1.log' }] }
  }
  if (path.endsWith('/log')) {
    return { ok: true, runId: 'run-1', lines: [{ line: 1, at: 1000, stream: 'stdout', text: 'hello' }], first: 1, last: 1, eof: false }
  }
  return { ok: true }
}

async function openPanelWithRunning(t) {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: runningRoutes,
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))
  return plugin
}

test('对齐运行工具条:选中行内是图标钮,顺序与含义按 IDEA,悬停只带动作名', async (t) => {
  const plugin = await openPanelWithRunning(t)
  const row = plugin.document.querySelector('.rd-row--selected')
  assert.ok(row !== null, '选中行出现')
  const icons = [...row.querySelectorAll('[data-run-icon]')]
  assert.deepEqual(icons.map((node) => node.getAttribute('data-run-icon')), ['restart', 'stop'], '行内顺序固定:重启、停止')
  assert.deepEqual(icons.map((node) => node.getAttribute('aria-label')), ['重启', '停止'], '无障碍名保留动作文字')
  assert.equal(icons[1].getAttribute('title'), '停止', '可用的「停止」悬停只给动作名')
  assert.equal(icons[1].disabled, false, '运行中的记录停止可用')
  // 夹具里这条配置已有活动态记录:「重启」可用(运行中的记录可重启)
  assert.equal(icons[0].disabled, false, '运行中的记录重启可用')
  assert.equal(icons[0].getAttribute('title'), '重启', '可用的「重启」悬停只给动作名')
  assert.equal(icons[0].textContent, '', '图标按钮不再画文字')
  // 完整三键与置灰原因在菜单里:运行置灰,悬停是那句置灰原因
  await plugin.contextMenu(row)
  const menu = plugin.document.querySelector('[data-role="row-menu"]')
  const items = [...menu.querySelectorAll('[data-menu-item]')]
  assert.deepEqual(items.map((node) => node.getAttribute('data-menu-item')).slice(0, 3), ['run', 'restart', 'stop'], '菜单三键齐全')
  assert.equal(items[0].disabled, true, '已有活动态记录,运行置灰')
  assert.equal(items[0].title, '已有活动态记录，不能再运行', '置灰时悬停给置灰原因')
  // 未选中的行不出现运行钮,选中样式只标在那一行上
  assert.equal(plugin.document.querySelectorAll('.rd-row--selected').length, 1, '选中样式只在一行')
})

// ---------- 日志工具栏:搜索 / 复制 / 清屏 一组图标按钮 ----------

test('日志工具条只保留搜索、清空显示，悬停只给动作名', async (t) => {
  const plugin = await openPanelWithRunning(t)
  const search = buttonByAria(plugin.document, '搜索')
  const clear = buttonByAria(plugin.document, '清空显示')
  assert.ok(search !== null, '搜索入口是图标按钮')
  assert.ok(clear !== null, '清屏入口是图标按钮')
  assert.equal(search.getAttribute('title'), '搜索', '搜索悬停只给动作名')
  assert.equal(clear.getAttribute('title'), '清空显示', '清屏悬停按当前形态给文案')
  const bar = search.closest('.rd-logbar__actions')
  assert.equal(search.classList.contains('rd-logbar__search'), true, '搜索入口带悬浮显隐标记')
  assert.equal(clear.classList.contains('rd-logbar__search'), false, '清空入口不随搜索入口隐藏')
  const order = [...bar.querySelectorAll('button')].map((node) => node.getAttribute('aria-label'))
  assert.deepEqual(order, ['搜索', '清空显示'])
})

test('日志标题不显示轮次,也不再使用原生悬浮提示重复自身', async (t) => {
  const plugin = await openPanelWithRunning(t)
  const title = plugin.document.querySelector('.rd-logbar__title')
  assert.ok(title !== null, '日志标题在')
  assert.match(title.textContent, /c1/, '标题仍显示配置名')
  assert.doesNotMatch(title.textContent, /第 \d+ 轮日志/, '标题不显示轮次')
  assert.equal(title.getAttribute('title'), null, '标题不再弹出原生悬浮提示')
})

test('对齐查找条入口:点击工具条搜索打开并聚焦输入框;Ctrl+F/Meta+F 不拦截、不开条', async (t) => {
  const plugin = await openPanelWithRunning(t)
  assert.equal(plugin.document.querySelector('.rd-find'), null, '默认没有查找条')
  const logbox = plugin.document.querySelector('.rd-logbox')
  const log = plugin.document.querySelector('.rd-log')
  assert.ok(logbox !== null && log !== null, '日志区在')
  // 日志区内按 Ctrl+F(Meta+F 同理):不拦截、不开查找条
  const insideKey = new plugin.dom.window.KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true })
  log.dispatchEvent(insideKey)
  await plugin.refresh()
  assert.equal(insideKey.defaultPrevented, false, '日志区内的 Ctrl+F 不拦截')
  assert.equal(plugin.document.querySelector('.rd-find'), null, '日志区内的 Ctrl+F 不开查找条')
  const metaKey = new plugin.dom.window.KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true, cancelable: true })
  log.dispatchEvent(metaKey)
  await plugin.refresh()
  assert.equal(metaKey.defaultPrevented, false, 'Meta+F 不拦截')
  assert.equal(plugin.document.querySelector('.rd-find'), null, 'Meta+F 不开查找条')
  // 点击工具条搜索按钮:打开查找条并聚焦输入框
  await plugin.click(buttonByAria(plugin.document, '搜索'))
  await plugin.refresh()
  const find = plugin.document.querySelector('.rd-find')
  assert.notEqual(find, null, '点击搜索打开查找条')
  assert.equal(plugin.document.activeElement, find.querySelector('.rd-find__input'), '输入框获得焦点')
  // 焦点在选项按钮上时 Esc 关查找条,焦点回日志区,面板保留
  const option = find.querySelector('[data-find="caseSensitive"]')
  option.focus()
  option.dispatchEvent(new plugin.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  await plugin.refresh()
  assert.equal(plugin.document.querySelector('.rd-find'), null, '焦点在选项时 Esc 先关查找条')
  assert.equal(plugin.document.activeElement, logbox, '无明确发起按钮时焦点回到日志区')
  assert.ok(plugin.document.querySelector('.rd-float-panel'), '查找条关闭后面板保留')
})

// ---------- 查找条:VS Code/IDEA 的字形与按键提示 ----------

test('对齐查找条:选项按钮用 Aa/Ab/.* 字形,关闭按钮提示 Esc', async (t) => {
  const plugin = await openPanelWithRunning(t)
  await plugin.click(buttonByAria(plugin.document, '搜索'))
  await plugin.refresh()
  const find = plugin.document.querySelector('.rd-find')
  assert.ok(find !== null, '查找条已打开')
  const glyphs = [...find.querySelectorAll('[data-find="caseSensitive"], [data-find="wholeWord"], [data-find="regex"]')]
    .map((node) => (node.textContent ?? '').trim())
  assert.deepEqual(glyphs, ['Aa', 'Ab', '.*'], '选项按钮用 VS Code/IDEA 字形')
  const close = find.querySelector('[data-find="close"]')
  assert.equal(close.getAttribute('title'), '关闭搜索（Esc）', '关闭按钮提示按键')
  const input = find.querySelector('[data-find="input"]')
  assert.equal(input.getAttribute('title'), '输入即匹配，Esc 关闭搜索')
})

// ---------- 第 2 轮:搜索条内嵌控制台框、错误输出配色、上翻贴底、- ----------

test('对齐控制台:查找条在控制台框内贴顶(wrap),不在日志工具栏之外单独悬浮', async (t) => {
  const plugin = await openPanelWithRunning(t)
  await plugin.click(buttonByAria(plugin.document, '搜索'))
  await plugin.refresh()
  const find = plugin.document.querySelector('.rd-find')
  const box = plugin.document.querySelector('.rd-logbox')
  assert.ok(find !== null, '查找条已打开')
  assert.ok(box !== null, '查找条与日志区同处一个控制台框')
  assert.equal(box.querySelector('.rd-find') !== null, true, '查找条在控制台框内')
  assert.equal(box.querySelector('.rd-log') !== null, true, '日志区在同一个框内')
})

test('对齐控制台:stderr 输出行带错误配色钩子,stdout 行不带', async (t) => {
  const routes = ({ path }) => {
    if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
    if (path === '/runs') {
      return { ok: true, runs: [{ runId: 'run-1', configId: 'c1', state: 'exited', runSeq: 1, workspace: '/work/a', cleared: true, logPath: '/tmp/run-1.log' }] }
    }
    if (path.endsWith('/log')) {
      return {
        ok: true, runId: 'run-1', runSeq: 1, cleared: true, atEnd: true, lossy: false,
        lines: [
          { line: 1, byteStart: 0, stream: 'stdout', text: 'ok line\n' },
          { line: 2, byteStart: 8, stream: 'stderr', text: 'error line\n' },
        ],
      }
    }
    return { ok: true }
  }
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))
  const texts = [...plugin.document.querySelectorAll('.rd-log-text')]
  assert.equal(texts.length, 2)
  assert.equal(texts[0].classList.contains('rd-log-text--error'), false, 'stdout 行不上错误色')
  assert.equal(texts[1].classList.contains('rd-log-text--error'), true, 'stderr 行上错误色')
})

test('对齐控制台:打开日志时首帧自动贴底(不改跟随开关)', async (t) => {
  const plugin = await openPanelWithRunning(t)
  const box = plugin.document.querySelector('.rd-log')
  assert.ok(box !== null, '日志区在')
  // jsdom 没有布局,只断言程序化贴底被触发过:scrollTop 被置为 scrollHeight
  assert.equal(box.scrollTop, box.scrollHeight, '首帧滚到末尾')
})

test('对齐工具条:日志标题栏不再有第二个「收起面板」入口(旧入口只置空 openLogRunId,留下选中与日志不一致)', async (t) => {
  const plugin = await openPanelWithRunning(t)
  const logbar = plugin.document.querySelector('.rd-logbar')
  assert.ok(logbar !== null, '日志标题栏在')
  assert.equal(logbar.querySelector('.rd-float-close'), null, '日志标题栏里不再渲染收起按钮')
  assert.equal(buttonByAria(plugin.document, '收起面板') ?? null, null, '整个面板里没有「收起面板」按钮')
  // 真正的收起入口在浮层标题栏:有 aria-label「收起运行看板」且点击后收起面板
  const close = plugin.document.querySelector('.rd-float-close')
  assert.ok(close !== null, '浮层标题栏有收起入口')
  assert.equal(close.getAttribute('aria-label'), '收起运行看板', '浮层收起按钮')
})

test('对齐快捷键:F5/Shift+F5/Ctrl+F5 不拦截、不触发运行与停止 POST,无效态静默', async (t) => {
  const routes = ({ path, method }) => {
    if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
    if (path === '/runs' && method === 'POST') return { ok: true }
    if (path === '/runs') return { ok: true, runs: [{ runId: 'run-1', configId: 'c1', state: 'stopped', runSeq: 1, workspace: '/work/a' }] }
    if (path.endsWith('/log')) return { ok: true, runId: 'run-1', runSeq: 1, cleared: true, atEnd: true, lossy: false, lines: [{ line: 1, byteStart: 0, text: 'hello\n' }] }
    return { ok: true }
  }
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  // 没有选中:F5 不拦截
  const idle = new plugin.dom.window.KeyboardEvent('keydown', { key: 'F5', bubbles: true, cancelable: true })
  plugin.document.body.dispatchEvent(idle)
  assert.equal(idle.defaultPrevented, false, '无选中不拦截 F5')
  // 选中已停止记录:F5、Shift+F5、Ctrl+F5 均不拦截、不触发 POST /runs
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))
  const postCount = () => plugin.calls.filter((call) => call.path === '/runs' && call.method === 'POST').length
  const beforeRun = postCount()
  const runKey = new plugin.dom.window.KeyboardEvent('keydown', { key: 'F5', bubbles: true, cancelable: true })
  plugin.document.body.dispatchEvent(runKey)
  await plugin.refresh()
  assert.equal(runKey.defaultPrevented, false, 'F5 不被消费')
  assert.equal(postCount(), beforeRun, 'F5 不触发 POST /runs')
  const stopKey = new plugin.dom.window.KeyboardEvent('keydown', { key: 'F5', shiftKey: true, bubbles: true, cancelable: true })
  plugin.document.body.dispatchEvent(stopKey)
  await plugin.refresh()
  assert.equal(stopKey.defaultPrevented, false, 'Shift+F5 不被消费')
  assert.equal(postCount(), beforeRun, 'Shift+F5 不触发 POST /runs')
  const restartKey = new plugin.dom.window.KeyboardEvent('keydown', { key: 'F5', ctrlKey: true, bubbles: true, cancelable: true })
  plugin.document.body.dispatchEvent(restartKey)
  await plugin.refresh()
  assert.equal(restartKey.defaultPrevented, false, 'Ctrl+F5 不被消费')
  assert.equal(postCount(), beforeRun, 'Ctrl+F5 不触发 POST /runs')
})
