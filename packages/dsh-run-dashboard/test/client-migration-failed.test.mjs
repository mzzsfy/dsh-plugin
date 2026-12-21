// 迁移失败态(需求 L80/L269):读取失败提示附旧文件路径与失败原因、三动作换成迁移那一份、
// 配置行照常显示、行菜单运行/重启置灰(悬停「配置尚未迁移完成」)且点击不发请求。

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

const migrationScan = () => ({
  ok: false,
  code: 'config/corrupted',
  reason: 'migration-failed',
  detail: 'legacy configs.json: Unexpected token } in JSON at position 12',
  workspace: '/work/a',
  tasksPath: '/work/a/.vscode/tasks.json',
  supplementPath: '/work/a/.vscode/dsh-tasks.json',
  legacyPath: '/work/a/.dsh/run/configs.json',
})

const reloadButton = (document) => [...document.querySelectorAll('button, [role="button"]')].find((node) => (node.textContent ?? '').includes('重新加载工作区'))
const actionButtons = (document) => [...document.querySelectorAll('[data-role="read-failure-action"]')]
const menuItem = (document, id) => document.querySelector(`[data-menu-item="${id}"]`)

test('迁移失败:读取失败提示附旧文件路径与原因,三动作换成迁移那一份', async (t) => {
  let mode = 'ok'
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return mode === 'ok' ? scanOf('/work/a', [config('c1', 1000)], [], []) : migrationScan()
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  mode = 'migration'
  await plugin.click(reloadButton(plugin.document))
  const block = plugin.document.querySelector('[data-role="read-failure"]')
  assert.ok(block !== null, '读取失败提示出现')
  assert.equal(block.getAttribute('data-kind'), 'migration', '迁移失败那一档')
  assert.match(textOf(plugin.document), /读取工作区失败：旧配置迁移失败/, '原因')
  assert.equal(block.querySelector('[data-role="read-failure-hint"]').textContent, '修复旧配置文件后执行重新加载工作区将自动重试迁移', '重试指引')
  const legacy = block.querySelector('[data-role="read-failure-legacy"]')
  assert.ok(legacy !== null, '显示旧文件路径')
  assert.match(legacy.textContent, /\/work\/a\/\.dsh\/run\/configs\.json/, '旧文件路径')
  assert.deepEqual(actionButtons(plugin.document).map((node) => (node.textContent ?? '').trim()), ['重新执行迁移', '打开两个文件', '列出解析错误'], '三动作换成迁移那一份')
  assert.equal(plugin.document.querySelectorAll('.rd-list .rd-row').length, 1, '配置行照常显示')
})

test('迁移失败:行菜单运行/重启置灰,悬停「配置尚未迁移完成」,点击不发请求也无反馈', async (t) => {
  let mode = 'ok'
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return mode === 'ok' ? scanOf('/work/a', [config('c1', 1000)], [], []) : migrationScan()
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  mode = 'migration'
  await plugin.click(reloadButton(plugin.document))
  await plugin.contextMenu(plugin.document.querySelector('.rd-list .rd-row'))
  const run = menuItem(plugin.document, 'run')
  assert.equal(run.disabled, true, '运行置灰')
  assert.equal(run.title, '配置尚未迁移完成', '悬停原因')
  const restart = menuItem(plugin.document, 'restart')
  assert.equal(restart.disabled, true, '重启置灰')
  assert.equal(restart.title, '配置尚未迁移完成')
  const writeCalls = () => plugin.calls.filter((call) => call.method !== 'GET' && call.path !== '/runs').length
  const before = writeCalls()
  const noticesBefore = plugin.document.querySelectorAll('[data-notice-kind]').length
  await plugin.click(run)
  assert.equal(writeCalls(), before, '点击置灰的运行不发请求')
  assert.equal(plugin.document.querySelectorAll('[data-notice-kind]').length, noticesBefore, '没有新反馈')
})
