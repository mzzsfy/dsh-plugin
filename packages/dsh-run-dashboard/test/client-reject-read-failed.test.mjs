// r24 L31: 提示生命周期按一次读取的结束结算，失败不是尚未结算。
import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import {
  WS_A,
  SESSION_A,
  config,
  loadPlugin,
  scanOf,
  sessionsState,
  workspacesState,
} from './helpers/panel-harness.mjs'

test('显式重新读取失败时清除旧运行提示并保留新的读取失败状态', async t => {
  let scanFails = false
  const beacon = '显式失败前后拒绝已过目'
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A),
    routes: ({ path, method }) => {
      if (path === '/scan') return scanFails
        ? { ok: false, code: 'config/corrupted', reason: 'syntax-error', detail: 'JSON 语法错误', workspace: '/work/a', tasksPath: '/work/a/.vscode/tasks.json', supplementPath: '/work/a/.vscode/dsh-tasks.json' }
        : scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs' && method === 'POST') return { ok: false, code: 'run/conflict', reason: beacon }
      if (path === '/runs') return { ok: true, runs: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  const screen = () => plugin.document.body.textContent ?? ''
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))
  await plugin.click(plugin.document.querySelector('.rd-row--selected [data-action="run"]'))
  assert.equal(plugin.pageSession.rejected?.reason, beacon)

  scanFails = true
  await plugin.click(plugin.document.querySelector('[data-role="reload"]'))

  assert.equal(plugin.pageSession.state.staleError, 'syntax-error')
  assert.equal(plugin.pageSession.state.loadFailure, 'syntax-error')
  assert.equal(plugin.pageSession.rejected, null)
  assert.equal(plugin.pageSession.notices.some(note => note.kind === 'reject'), false)
  assert.doesNotMatch(plugin.document.querySelector('.rd-float')?.textContent ?? '', /显式失败前后拒绝已过目|run\/conflict/, '读取完成后当前界面不再展示旧拒绝')
  assert.ok(plugin.calls.filter(call => call.path === '/scan' && call.method === 'GET').length >= 2)
})
