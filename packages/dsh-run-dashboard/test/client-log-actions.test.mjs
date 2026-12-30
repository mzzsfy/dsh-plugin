// 日志区的入口调整:标题与标题栏动作移除,搜索/清空显示进入日志页右键菜单和「更多」菜单。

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

const record = (patch = {}) => ({
  runId: 'run-in',
  configId: 'c1',
  workspace: '/work/a',
  state: 'running',
  runSeq: 3,
  cleared: true,
  logPath: '/logs/run-in.log',
  ...patch,
})

const linesOf = (texts) => texts.map((text, index) => ({
  line: index + 1,
  at: 1000 + index * 100,
  stream: 'stdout',
  text,
}))

const pluginWithRows = (lineRows, patch = {}, logFields = {}, initialStorage = null) => loadPlugin({
  sessions: sessionsState(SESSION_A),
  workspaces: workspacesState(WS_A, WS_B),
  initialStorage,
  routes: ({ path }) => {
    if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
    if (path === '/runs') return { ok: true, runs: [record(patch)] }
    if (path.endsWith('/log')) {
      const last = lineRows.at(-1)
      const nextByte = last === undefined
        ? 0
        : last.byteStart + Buffer.byteLength(String(last.text ?? ''), 'utf8') + (last.ended === false ? 0 : 1)
      return {
        ok: true,
        runId: 'run-in',
        runSeq: 3,
        lines: lineRows,
        first: 1,
        last: lineRows.length,
        nextByte,
        atStart: true,
        atEnd: true,
        lossy: false,
        cleared: true,
        ...logFields,
      }
    }
    return { ok: true }
  },
})

const pluginOf = (lines, patch = {}, initialStorage = null) => pluginWithRows(linesOf(lines), patch, {}, initialStorage)

const openLog = async (plugin) => {
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-row[data-run-id="run-in"]'))
}

test('日志区去掉标题与标题栏按钮，搜索和清空显示从右键与更多菜单可用', async (t) => {
  const plugin = await pluginOf(['hello world', 'second line'])
  t.after(() => plugin.dispose())
  await openLog(plugin)
  const doc = plugin.document

  assert.equal(doc.querySelector('.rd-logbar'), null, '日志标题栏已移除')
  assert.equal(doc.querySelector('.rd-logbar__title'), null, '日志标题已移除')
  assert.equal(doc.querySelector('.rd-logview [aria-label="搜索"]'), null, '标题栏搜索按钮不再存在')
  assert.equal(doc.querySelector('.rd-logview [data-role="clear-display"]'), null, '标题栏清空按钮不再存在')

  const more = doc.querySelector('.rd-more')
  assert.ok(more !== null, '更多菜单存在')
  await plugin.click(more.querySelector('summary'))
  assert.equal(more.querySelector('[data-menu-item="searchLog"]')?.textContent, '搜索日志', '更多菜单有搜索日志')
  assert.equal(more.querySelector('[data-menu-item="clearDisplay"]')?.textContent, '清空显示', '更多菜单有清空显示')

  await plugin.click(more.querySelector('[data-menu-item="searchLog"]'))
  assert.ok(doc.querySelector('[data-find="input"]') !== null, '更多菜单搜索打开查找条')
  await plugin.click(doc.querySelector('[data-find="close"]'))

  await plugin.contextMenu(doc.querySelector('.rd-logview'))
  const menu = doc.querySelector('[data-role="row-menu"]')
  assert.ok(menu !== null, '日志页右键出现菜单')
  assert.equal(menu.querySelector('[data-menu-item="searchLog"]')?.textContent, '搜索日志', '右键菜单有搜索日志')
  assert.equal(menu.querySelector('[data-menu-item="clearDisplay"]')?.textContent, '清空显示', '右键菜单有清空显示')
  await plugin.click(menu.querySelector('[data-menu-item="searchLog"]'))
  assert.ok(doc.querySelector('[data-find="input"]') !== null, '右键搜索打开查找条')
  await plugin.click(doc.querySelector('[data-find="close"]'))

  await plugin.contextMenu(doc.querySelector('.rd-logview'))
  await plugin.click(doc.querySelector('[data-menu-item="clearDisplay"]'))
  assert.equal(doc.querySelectorAll('.rd-log .rd-log-line').length, 0, '清空显示后不再渲染日志行')
  assert.match(doc.querySelector('.rd-empty')?.textContent ?? '', /已清空显示/, '清空显示有可见提示')

  await plugin.click(doc.querySelector('.rd-more summary'))
  assert.equal(doc.querySelector('.rd-more [data-menu-item="clearDisplay"]')?.textContent, '恢复显示', '更多菜单状态跟随清空态')
  await plugin.click(doc.querySelector('.rd-more summary'))

  await plugin.contextMenu(doc.querySelector('.rd-logview'))
  const restore = doc.querySelector('[data-menu-item="clearDisplay"]')
  assert.equal(restore?.textContent, '恢复显示', '右键菜单同一项切换为恢复显示')
  await plugin.click(restore)
  assert.match(doc.querySelector('.rd-log')?.textContent ?? '', /hello world/, '恢复显示后日志行回来')

  await plugin.click(doc.querySelector('.rd-more summary'))
  assert.equal(doc.querySelector('.rd-more [data-menu-item="clearDisplay"]')?.textContent, '清空显示', '更多菜单状态也随恢复态更新')
})

test('日志页不渲染 Node DEP0190 警告与 trace 提示，浅搜索也不统计它们', async (t) => {
  const warning = '(node:11648) [DEP0190] DeprecationWarning: Passing args to a child process with shell option true can lead to security vulnerabilities, as the arguments are not escaped, only concatenated.'
  const traceHint = '(Use `node --trace-deprecation ...` to show where the warning was created)'
  const plugin = await pluginOf([warning, traceHint, 'server started', 'a normal line'])
  t.after(() => plugin.dispose())
  await openLog(plugin)
  const doc = plugin.document

  const logText = doc.querySelector('.rd-log')?.textContent ?? ''
  assert.equal(logText.includes('DEP0190'), false, '警告不显示')
  assert.equal(logText.includes('trace-deprecation'), false, 'trace 提示不显示')
  assert.match(logText, /server started/, '正常输出照常显示')

  await plugin.contextMenu(doc.querySelector('.rd-logview'))
  await plugin.click(doc.querySelector('[data-menu-item="searchLog"]'))
  const input = doc.querySelector('[data-find="input"]')
  await plugin.typeInto(input, 'DEP0190')
  assert.match(doc.querySelector('[data-find="count"]')?.textContent ?? '', /无匹配/, '隐藏的警告不进入搜索统计')
  await plugin.typeInto(input, 'server')
  assert.equal(doc.querySelector('[data-find="count"]')?.textContent, '已加载区间内匹配 1 处', '正常输出仍可被搜索')
})

test('尚无输出的日志不提供日志菜单，更多只保留隐藏配置开关', async (t) => {
  const plugin = await pluginWithRows([], { cleared: false }, { cleared: false })
  t.after(() => plugin.dispose())
  await openLog(plugin)
  await plugin.refresh()
  const doc = plugin.document

  assert.ok(doc.querySelector('.rd-logview') !== null, '日志区仍渲染')
  await plugin.contextMenu(doc.querySelector('.rd-logview'))
  assert.equal(doc.querySelector('[data-role="row-menu"]'), null, '没有可用的日志动作时右键不拦截')
  const more = doc.querySelector('.rd-more')
  assert.ok(more !== null, '有配置时更多菜单保留隐藏配置开关')
  assert.equal(more.querySelector('[data-menu-item="searchLog"]'), null, '更多里不出现日志搜索')
  assert.equal(more.querySelector('[data-menu-item="clearDisplay"]'), null, '更多里不出现清空显示')
  assert.ok(more.querySelector('input[type="checkbox"]') !== null, '隐藏配置开关仍在')
})

test('经过清空点但尚无行的日志仍提供日志菜单', async (t) => {
  const plugin = await pluginWithRows([], { cleared: true }, { cleared: true })
  t.after(() => plugin.dispose())
  await openLog(plugin)
  await plugin.refresh()
  const doc = plugin.document

  assert.match(doc.querySelector('.rd-empty')?.textContent ?? '', /尚无输出/)
  await plugin.contextMenu(doc.querySelector('.rd-logview'))
  const menu = doc.querySelector('[data-role="row-menu"]')
  assert.equal(menu?.querySelector('[data-menu-item="searchLog"]')?.textContent, '搜索日志')
  assert.equal(menu?.querySelector('[data-menu-item="clearDisplay"]')?.textContent, '清空显示')
})

test('日志自动换行开关:默认开启,关闭后日志区不折行,再开恢复', async (t) => {
  const plugin = await pluginOf(['a very long line', 'second line'])
  t.after(() => plugin.dispose())
  await openLog(plugin)
  const doc = plugin.document
  const toggle = () => doc.querySelector('.rd-more [data-role="log-wrap"]')
  const log = () => doc.querySelector('.rd-log')
  assert.ok(toggle() !== null, '更多菜单提供自动换行开关')
  assert.equal(toggle().checked, true, '默认开启自动换行')
  assert.equal(log().classList.contains('rd-log--nowrap'), false, '默认日志正文折行')
  await plugin.click(toggle())
  assert.equal(toggle().checked, false, '开关可关闭')
  assert.equal(log().classList.contains('rd-log--nowrap'), true, '关闭后日志正文不折行')
  await plugin.click(toggle())
  assert.equal(toggle().checked, true, '开关可再开启')
  assert.equal(log().classList.contains('rd-log--nowrap'), false, '重新开启后恢复折行')
})

test('日志自动换行开关:关闭后重新启用和刷新页面仍保持关闭', async (t) => {
  const plugin = await pluginOf(['a very long line'])
  t.after(() => plugin.dispose())
  await openLog(plugin)
  const { LOG_WRAP_STORAGE_KEY } = plugin.exports.__testing
  const toggle = () => plugin.document.querySelector('.rd-more [data-role="log-wrap"]')
  await plugin.click(toggle())
  assert.equal(toggle().checked, false)
  const saved = plugin.dom.window.localStorage.getItem(LOG_WRAP_STORAGE_KEY)
  assert.equal(saved, 'false', '关闭后写入本机偏好')
  await plugin.React.act(async () => {
    plugin.teardown()
    plugin.exports.apply(plugin.ctx)
  })
  await openLog(plugin)
  assert.equal(toggle().checked, false, '重新启用后保留关闭')
  assert.equal(plugin.document.querySelector('.rd-log').classList.contains('rd-log--nowrap'), true, '重新启用后仍不折行')
  await plugin.dispose()
  const reloaded = await pluginOf(['a very long line'], {}, { [LOG_WRAP_STORAGE_KEY]: saved })
  t.after(() => reloaded.dispose())
  await openLog(reloaded)
  assert.equal(reloaded.document.querySelector('.rd-more [data-role="log-wrap"]').checked, false, '刷新后保留关闭')
  assert.equal(reloaded.document.querySelector('.rd-log').classList.contains('rd-log--nowrap'), true, '刷新后仍不折行')
})

test('日志自动换行开关:重新开启后写入偏好并在刷新后保持开启', async (t) => {
  const plugin = await pluginOf(['a very long line'])
  t.after(() => plugin.dispose())
  await openLog(plugin)
  const { LOG_WRAP_STORAGE_KEY } = plugin.exports.__testing
  const toggle = () => plugin.document.querySelector('.rd-more [data-role="log-wrap"]')
  await plugin.click(toggle())
  assert.equal(plugin.dom.window.localStorage.getItem(LOG_WRAP_STORAGE_KEY), 'false')
  await plugin.click(toggle())
  assert.equal(plugin.dom.window.localStorage.getItem(LOG_WRAP_STORAGE_KEY), 'true', '重新开启写入偏好')
  const saved = plugin.dom.window.localStorage.getItem(LOG_WRAP_STORAGE_KEY)
  await plugin.dispose()
  const reloaded = await pluginOf(['a very long line'], {}, { [LOG_WRAP_STORAGE_KEY]: saved })
  t.after(() => reloaded.dispose())
  await openLog(reloaded)
  assert.equal(reloaded.document.querySelector('.rd-more [data-role="log-wrap"]').checked, true, '刷新后保持开启')
  assert.equal(reloaded.document.querySelector('.rd-log').classList.contains('rd-log--nowrap'), false, '刷新后恢复折行')
})

test('日志页右键不抢查找输入框与已选正文的原生复制菜单', async (t) => {
  const plugin = await pluginOf(['hello world'])
  t.after(() => plugin.dispose())
  await openLog(plugin)
  const doc = plugin.document

  await plugin.logMenuAction('searchLog')
  const input = doc.querySelector('[data-find="input"]')
  await plugin.contextMenu(input)
  assert.equal(doc.querySelector('[data-role="row-menu"]'), null, '查找输入框保留原生右键菜单')
  await plugin.click(doc.querySelector('[data-find="close"]'))

  const textNode = doc.querySelector('.rd-log-text').firstChild
  const range = doc.createRange()
  range.selectNodeContents(textNode)
  const selection = doc.defaultView.getSelection()
  selection.removeAllRanges()
  selection.addRange(range)
  const event = new plugin.dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true })
  await plugin.React.act(async () => {
    doc.querySelector('.rd-logview').dispatchEvent(event)
  })
  assert.equal(event.defaultPrevented, false, '正文有选区时保留浏览器复制菜单')
  assert.equal(doc.querySelector('[data-role="row-menu"]'), null, '有选区时不弹日志菜单')
  selection.removeAllRanges()
  await plugin.contextMenu(doc.querySelector('.rd-logview'))
  assert.ok(doc.querySelector('[data-role="row-menu"]') !== null, '清除选区后日志菜单恢复')
})

test('隐藏 DEP0190 行不会吞掉写失败空洞提示', async (t) => {
  const warning = '(node:11648) [DEP0190] DeprecationWarning: Passing args to a child process with shell option true can lead to security vulnerabilities, as the arguments are not escaped, only concatenated.'
  const plugin = await pluginWithRows([
    { line: 1, byteStart: 0, text: 'hello\n', ended: true, stream: 'stdout' },
    { line: 2, byteStart: 20, text: `${warning}\n`, ended: true, stream: 'stderr' },
    { line: 3, byteStart: 100, text: 'tail\n', ended: true, stream: 'stdout' },
  ])
  t.after(() => plugin.dispose())
  await openLog(plugin)
  await plugin.refresh()
  const source = plugin.selectedSources().at(-1)
  await plugin.deliverRaw(source, 'message', {
    data: JSON.stringify({ kind: 'state', runId: 'run-in', runSeq: 3, state: 'running', droppedBytesNow: 14, holeStartByte: 6, holeEndByte: 20 }),
  })
  const doc = plugin.document
  assert.deepEqual([...doc.querySelectorAll('.rd-log .rd-log-gap')].map((node) => node.textContent), ['14 字节的输出因写入失败被丢弃'])
  const logText = doc.querySelector('.rd-log')?.textContent ?? ''
  assert.equal(logText.includes('DEP0190'), false, '被隐藏的警告仍不显示')
  assert.match(logText, /hello[\s\S]*tail/, '空洞两侧的正常行仍在')
})
