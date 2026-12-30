// 行菜单复制 PID 与复制提示:复制提示使用 common-tools 的 toast,不再占用面板提示区。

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

const record = {
  runId: 'run-in',
  configId: 'c1',
  workspace: '/work/a',
  state: 'running',
  runSeq: 1,
  cleared: true,
  logPath: '/logs/run-in.log',
}

const open = async ({ pid = 4321 } = {}) => {
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [record] }
      if (path === `/runs/${record.runId}/pid`) return pid === null ? { ok: false } : { ok: true, pid }
      if (path.endsWith('/log')) return { ok: true, runId: record.runId, runSeq: 1, lines: [], first: 1, last: 0, nextByte: 0, atStart: true, atEnd: true, lossy: false, cleared: true }
      return { ok: true }
    },
  })
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  return plugin
}

test('行菜单复制 PID:成功后写剪贴板并用公共 toast 提示', async (t) => {
  const plugin = await open()
  t.after(() => plugin.dispose())
  const written = []
  Object.defineProperty(plugin.dom.window.navigator, 'clipboard', {
    value: { writeText: async (text) => { written.push(text) } },
  })
  await plugin.contextMenu(plugin.document.querySelector('.rd-row[data-run-id="run-in"]'))
  const item = plugin.document.querySelector('[data-menu-item="copyPid"]')
  assert.equal(item?.textContent, '复制 PID')
  assert.equal(item.disabled, false, '运行中的记录可复制 PID')
  await plugin.click(item)
  assert.deepEqual(written, ['4321'], '复制的是当前进程 PID')
  assert.equal(plugin.toasts.at(-1)?.text, '已复制 PID')
  assert.equal(plugin.toasts.at(-1)?.kind, 'ok')
  assert.equal(plugin.document.querySelector('.rd-float-panel')?.textContent.includes('已复制 PID'), false, '不在面板内堆叠常驻提示')
})

test('行菜单复制 PID:目标不提供 PID 时用告警 toast 说明', async (t) => {
  const plugin = await open({ pid: null })
  t.after(() => plugin.dispose())
  const written = []
  Object.defineProperty(plugin.dom.window.navigator, 'clipboard', {
    value: { writeText: async (text) => { written.push(text) } },
  })
  await plugin.contextMenu(plugin.document.querySelector('.rd-row[data-run-id="run-in"]'))
  await plugin.click(plugin.document.querySelector('[data-menu-item="copyPid"]'))
  assert.deepEqual(written, [])
  assert.equal(plugin.toasts.at(-1)?.kind, 'warn')
  assert.match(plugin.toasts.at(-1)?.text ?? '', /没有可复制的 PID/)
})
