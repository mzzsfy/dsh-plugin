// 读取失败提示与恢复入口的挂载行为(需求第 2 节 L68/L74/L80,第 3 节 L240 的动作表)。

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
  textOf,
  workspacesState,
} from './helpers/panel-harness.mjs'

const corruptScan = (reason, detail) => ({
  ok: false,
  code: 'config/corrupted',
  reason,
  detail,
  workspace: '/work/a',
  tasksPath: '/work/a/.vscode/tasks.json',
  supplementPath: '/work/a/.vscode/dsh-tasks.json',
})
const reloadButton = (document) => [...document.querySelectorAll('button, [role="button"]')].find((node) => (node.textContent ?? '').includes('重新加载工作区'))
const actionButtons = (document) => [...document.querySelectorAll('[data-role="read-failure-action"]')]

test('读取失败提示:文件级损坏显示原因与三个恢复动作,动作都能用', async (t) => {
  let mode = 'ok'
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return mode === 'ok' ? scanOf('/work/a', [config('c1', 1000)], [], []) : corruptScan('syntax-error', 'Unexpected token } in JSON at position 12')
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  // 先成功读一次,再让它损坏
  mode = 'corrupt'
  const opened = []
  const copied = []
  plugin.dom.window.navigator.clipboard = { writeText: async value => copied.push(value) }
  plugin.dom.window.open = (...args) => {
    opened.push(args)
    return null
  }
  await plugin.click(reloadButton(plugin.document))
  const block = plugin.document.querySelector('[data-role="read-failure"]')
  assert.ok(block !== null, '列表区出现读取失败提示')
  assert.equal(block.getAttribute('data-kind'), 'config-corrupted')
  assert.match(textOf(plugin.document), /读取工作区失败：文件语法错误/, '提示带具体原因')
  assert.equal(textOf(plugin.document).includes('暂无运行配置'), false, '不静默显示成零配置空态')
  assert.deepEqual(actionButtons(plugin.document).map((node) => (node.textContent ?? '').trim()), ['重新解析并重试', '复制文件路径', '列出出错的位置和原因'])
  // 列出出错的位置和原因
  await plugin.click(actionButtons(plugin.document)[2])
  assert.match(plugin.document.querySelector('[data-role="read-failure-detail"]')?.textContent ?? '', /Unexpected token/)
  // 39 普通浏览器只能复制宿主路径。
  await plugin.click(actionButtons(plugin.document)[1])
  assert.deepEqual(opened, [])
  assert.deepEqual(copied, ['/work/a/.vscode/tasks.json\n/work/a/.vscode/dsh-tasks.json'])
  assert.match(textOf(plugin.document), /已复制文件路径/)
  // 重新解析并重试:重新发一次 /scan
  const before = plugin.calls.filter((call) => call.path === '/scan').length
  await plugin.click(actionButtons(plugin.document)[0])
  assert.ok(plugin.calls.filter((call) => call.path === '/scan').length > before, '重试会重新读取')
})

test('39 任务文件缺失时提供重建与复制工作区路径，复制失败有反馈', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return corruptScan('tasks-file-missing', '/work/a/.vscode/tasks.json')
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  assert.match(textOf(plugin.document), /读取工作区失败：任务文件缺失/)
  assert.deepEqual(actionButtons(plugin.document).map((node) => (node.textContent ?? '').trim()), ['重新解析并重试', '重建任务文件', '复制工作区路径'])
  let path = null
  plugin.dom.window.navigator.clipboard = { writeText: async value => { path = value; throw Error('denied') } }
  await plugin.click(actionButtons(plugin.document)[2])
  assert.equal(path, '/work/a')
  assert.match(textOf(plugin.document), /复制失败/)
})

test('读取失败提示:目标不可访问只有提示与重载指引,不带三个恢复动作', async (t) => {
  let fail = false
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return fail ? { ok: false, code: 'workspace/unavailable' } : scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  fail = true
  await plugin.click(reloadButton(plugin.document))
  const block = plugin.document.querySelector('[data-role="read-failure"]')
  assert.ok(block !== null, '出现不可访问提示')
  assert.equal(block.getAttribute('data-kind'), 'target-unreachable')
  assert.match(textOf(plugin.document), /工作区目录不可访问/)
  assert.match(block.textContent ?? '', /目录恢复可访问后，执行重新加载工作区即可恢复/)
  assert.equal(actionButtons(plugin.document).length, 0, '不带三个恢复动作')
})
