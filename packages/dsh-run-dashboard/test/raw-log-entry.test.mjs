// 原始日志入口与宿主事件的包内测试。
//
// 原始日志入口是行上的图标(`data-role="open-log-file"`):悬停写明功能与保存路径;
// 首次点击变成「再次点击打开日志」按钮,3 秒内第二次点击才走 window.open 尝试打开;
// 状态机细节见 raw-log-open-state.test.mjs。右键菜单的「打开原始日志文件所在目录」
// 仍只复制 logPath。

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

const record = (runId, configId, state, patch = {}) => ({
  runId,
  configId,
  workspace: '/work/a',
  state,
  runSeq: 1,
  logPath: `/data/logs/${configId}.log`,
  ...patch,
})

// 装好剪贴板桩,记下每次写入的文本,返回读回函数
const spyClipboard = (plugin) => {
  const written = []
  Object.defineProperty(plugin.dom.window.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text) => written.push(text) },
  })
  return written
}

const rowOf = (plugin, runId) => plugin.document.querySelector(`.rd-row[data-run-id="${runId}"]`)

test('RAW-04/07:记录行有原始日志入口图标,配置行没有;首次点击变「再次点击打开日志」,3 秒内第二次点击才打开', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path, method }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000), config('c2', 2000)], [], [])
      if (path === '/runs' && method === 'POST') return { ok: true, runId: 'run-new' }
      if (path === '/runs') return { ok: true, runs: [record('run-1', 'c1', 'stopped')] }
      if (path.endsWith('/log')) return { ok: true, runSeq: 1, lines: [], nextByte: 0, atEnd: true, lossy: false }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))

  await plugin.click(rowOf(plugin, 'run-1').querySelector('[data-role="row-more"]'))
  const buttons = plugin.document.querySelectorAll('[data-role="open-log-file"]')
  assert.equal(buttons.length, 1, '只有带记录的 c1 行有原始日志入口')
  const button = buttons[0]
  assert.equal(button.getAttribute('title'), '打开原始日志文件:/data/logs/c1.log', '悬停写明入口功能与保存路径')
  assert.equal(button.getAttribute('aria-label'), '打开原始日志文件')

  const opened = []
  plugin.dom.window.open = (...args) => {
    opened.push(args)
    return null
  }
  const written = spyClipboard(plugin)
  await plugin.click(button)
  assert.match(button.textContent ?? '', /再次点击打开日志/, '首次点击只变成再次点击按钮')
  assert.deepEqual(opened, [], '首次点击不打开文件')
  assert.deepEqual(written, [], '首次点击不复制路径')
  await plugin.click(button)
  assert.deepEqual(opened, [[`/api/dsh-run-dashboard/runs/run-1/raw?workspaceId=${WS_A.workspaceId}`, '_blank']], '第二次点击才尝试打开')
  assert.equal(button.textContent, '打开原始日志文件')
})

test('RAW-07:记录清理后该行退化为配置行,原始日志入口与查看日志菜单项都不出现', async (t) => {
  // 夹具:确认清理就切到空列表(harness 的 fakeFetch 固定 method='GET',不能按 DELETE 分支)
  let cleared = false
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: cleared ? [] : [record('run-1', 'c1', 'stopped')] }
      if (path.endsWith('/log')) return { ok: true, runSeq: 1, lines: [], nextByte: 0, atEnd: true, lossy: false }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(rowOf(plugin, 'run-1').querySelector('[data-role="row-more"]'))
  assert.equal(plugin.document.querySelectorAll('[data-role="open-log-file"]').length, 1, '清理前入口在')

  // 右键记录行:清理,确认后该行只剩配置
  await plugin.contextMenu(rowOf(plugin, 'run-1'))
  await plugin.click(plugin.document.querySelector('[data-menu-item="clear"]'))
  cleared = true
  await plugin.click(plugin.document.querySelector('[data-role="confirm-ok"]'))
  assert.equal(plugin.document.querySelectorAll('[data-role="open-log-file"]').length, 0, '记录清理后入口不出现')
  assert.equal(plugin.document.querySelector('.rd-row')?.getAttribute('data-kind'), 'config', '退化为配置行')

  // 配置行右键:没有「查看日志」也没有「打开原始日志文件所在目录」
  await plugin.contextMenu(plugin.document.querySelector('.rd-list .rd-row'))
  const menu = plugin.document.querySelector('[data-role="row-menu"]')
  assert.ok(menu !== null, '配置行右键有菜单')
  assert.equal(menu.querySelector('[data-menu-item="viewLog"]'), null, '没有记录就没有「查看日志」')
  assert.equal(menu.querySelector('[data-menu-item="openLogDir"]'), null, '没有记录就没有「打开原始日志文件所在目录」')
})

test('RAW-07:面板没有下载或导出按钮', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [record('run-1', 'c1', 'running')] }
      if (path.endsWith('/log')) return { ok: true, runSeq: 1, lines: [], nextByte: 0, atEnd: true, lossy: false }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))
  const labels = [...plugin.document.querySelectorAll('button')].map((node) => (node.textContent ?? '').trim())
  assert.equal(labels.some((text) => /下载|导出/.test(text)), false, '面板按钮里没有下载或导出')
})

test('RAW-04:右键记录行只留打开原始文件，打开失败时仍可复制路径', async (t) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [record('run-1', 'c1', 'stopped')] }
      if (path.endsWith('/log')) return { ok: true, runSeq: 1, lines: [], nextByte: 0, atEnd: true, lossy: false }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  const written = spyClipboard(plugin)
  plugin.dom.window.open = undefined
  await plugin.contextMenu(rowOf(plugin, 'run-1'))
  const menu = plugin.document.querySelector('[data-role="row-menu"]')
  assert.doesNotMatch(menu.textContent, /查看日志|所在目录/)
  const open = menu.querySelector('[data-role="open-log-file"]')
  await plugin.click(open)
  await plugin.click(open)
  await plugin.click(menu.querySelector('[data-role="copy-log-path"]'))
  assert.deepEqual(written, ['/data/logs/c1.log'])
})
